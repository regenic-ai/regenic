import { Inject, Injectable } from "@nestjs/common";
import {
  flowConfigFromRecipe,
  type Recipe,
  type ScheduleToolOperationRecord,
  type ScheduleToolProposalRecord,
} from "@regenic/domain";
import { PersonalRuntimeService } from "./personal-runtime.service";
import {
  destinationRelation,
  newProposalId,
  originFromRun,
  proposalTtlMs,
  scheduleDstFields,
  scheduleFromRecipe,
  type ScheduleOrigin,
  type ScheduleToolName,
  type ScheduleToolReceipt,
} from "./schedule-tools";

export interface StoredOperation {
  operation_id: string;
  proposal_id?: string;
  tool: ScheduleToolName;
  run_id: string;
  digest: string;
  schedule_id?: string;
  args: Record<string, unknown>;
  receipt: ScheduleToolReceipt;
  created_at: string;
  updated_at: string;
}

export interface StoredProposal {
  proposal_id: string;
  operation_id: string;
  version: number;
  tool: ScheduleToolName;
  run_id: string;
  args: Record<string, unknown>;
  origin: ScheduleOrigin;
  status: "open" | "accepted" | "declined" | "expired";
}

@Injectable()
export class ScheduleOperationService {
  constructor(
    @Inject(PersonalRuntimeService)
    private readonly runtime: PersonalRuntimeService,
  ) {}

  async recipe(id: string): Promise<Recipe | null> {
    return this.runtime.requireHost().get("authority").getRecipe(this.runtime.orgId(), id);
  }

  async versionOf(id: string): Promise<number> {
    const authority = this.runtime.requireHost().get("authority");
    const stored = await authority.getScheduleToolVersion(this.runtime.orgId(), id);
    if (stored > 1) return stored;
    const raw = await authority.getUiPref(this.runtime.orgId(), versionKey(id));
    const value = raw ? Number(raw) : stored;
    return Number.isInteger(value) && value > 0 ? value : 1;
  }

  async bumpVersion(id: string): Promise<number> {
    const next = (await this.versionOf(id)) + 1;
    await this.runtime.requireHost().get("authority").putScheduleToolVersion(
      this.runtime.orgId(),
      id,
      next,
      new Date().toISOString(),
    );
    return next;
  }

  async versionConflict(
    id: string,
    version: unknown,
    operationId: string,
    tool: ScheduleToolName,
  ): Promise<ScheduleToolReceipt | undefined> {
    const current = await this.versionOf(id);
    if (typeof version !== "number") {
      return {
        status: "needs_input",
        operation_id: operationId,
        tool,
        schedule_id: id,
        version: current,
        question: "Pass the schedule version from list_schedules.",
      };
    }
    if (version === current) return undefined;
    return {
      status: "conflict",
      operation_id: operationId,
      tool,
      schedule_id: id,
      version: current,
      message: "The schedule changed. Review the new version.",
    };
  }

  async claimVersion(
    id: string,
    version: unknown,
    operationId: string,
    tool: ScheduleToolName,
  ): Promise<{ version: number } | { receipt: ScheduleToolReceipt }> {
    if (typeof version !== "number") {
      return {
        receipt: (await this.versionConflict(id, version, operationId, tool))!,
      };
    }
    const current = await this.versionOf(id);
    if (version !== current) {
      return {
        receipt: {
          status: "conflict",
          operation_id: operationId,
          tool,
          schedule_id: id,
          version: current,
          message: "The schedule changed. Review the new version.",
        },
      };
    }
    const claimed = await this.runtime.requireHost().get("authority").claimScheduleToolVersion(
      this.runtime.orgId(),
      id,
      version,
      new Date().toISOString(),
    );
    if (claimed !== null) return { version: claimed };
    return {
      receipt: {
        status: "conflict",
        operation_id: operationId,
        tool,
        schedule_id: id,
        version: await this.versionOf(id),
        message: "The schedule changed. Review the new version.",
      },
    };
  }

  async rememberCall(
    runId: string,
    operationId: string,
    tool: ScheduleToolName,
    digest: string,
    args: Record<string, unknown>,
    receipt: ScheduleToolReceipt,
  ): Promise<void> {
    if (await this.readOp(operationId)) return;
    const now = new Date().toISOString();
    await this.writeOp({
      operation_id: operationId,
      tool,
      run_id: runId,
      digest,
      args,
      receipt,
      ...(receipt.proposal_id ? { proposal_id: receipt.proposal_id } : {}),
      ...(receipt.schedule_id ? { schedule_id: receipt.schedule_id } : {}),
      created_at: now,
      updated_at: now,
    });
  }

  async replay(runId: string, digest: string): Promise<ScheduleToolReceipt | undefined> {
    for (const stored of await this.listStored(runId)) {
      if (stored.digest !== digest) continue;
      const recovered = await this.recover(stored);
      return recovered.receipt;
    }
    return undefined;
  }

  async begin(
    runId: string,
    operationId: string,
    tool: ScheduleToolName,
    digest: string,
    args: Record<string, unknown>,
  ): Promise<void> {
    const now = new Date().toISOString();
    await this.writeOp({
      operation_id: operationId,
      tool,
      run_id: runId,
      digest,
      args,
      receipt: { status: "checking", operation_id: operationId, tool },
      created_at: now,
      updated_at: now,
    });
  }

  async finish(operationId: string, receipt: ScheduleToolReceipt): Promise<void> {
    const stored = await this.readOp(operationId);
    if (!stored) return;
    stored.receipt = receipt;
    stored.updated_at = new Date().toISOString();
    if (receipt.proposal_id) stored.proposal_id = receipt.proposal_id;
    if (receipt.schedule_id) stored.schedule_id = receipt.schedule_id;
    await this.writeOp(stored);
  }

  async noteSchedule(operationId: string, scheduleId: string): Promise<void> {
    const stored = await this.readOp(operationId);
    if (!stored) return;
    stored.schedule_id = scheduleId;
    stored.updated_at = new Date().toISOString();
    await this.writeOp(stored);
  }

  async recover(stored: StoredOperation): Promise<StoredOperation> {
    if (stored.tool === "run_schedule" || stored.tool === "list_schedules" || stored.tool === "get_schedule_history") {
      return stored;
    }
    const status = stored.receipt.status;
    if (status !== "checking" && status !== "needs_confirmation" && status !== "needs_input") {
      return stored;
    }
    let kept = false;
    if (status === "needs_confirmation" || status === "needs_input") {
      const proposal = stored.proposal_id ? await this.readProposal(stored.proposal_id) : null;
      if (proposal?.status === "expired") {
        return (await this.readOp(stored.operation_id)) ?? stored;
      }
      if (!proposal || proposal.status !== "accepted") return stored;
      const decision = typeof proposal.args.decision === "string" ? proposal.args.decision : "";
      if (decision === "cancel" || decision === "decline") {
        const recovered = {
          ...stored,
          receipt: {
            ...stored.receipt,
            status: "rejected" as const,
            schedule_id: undefined,
            message: "The proposal was cancelled. Nothing was created.",
          },
        };
        await this.finish(stored.operation_id, recovered.receipt);
        await this.settleProposal(proposal, "declined");
        return recovered;
      }
      const similarId = typeof proposal.args.similar_id === "string"
        ? proposal.args.similar_id
        : stored.receipt.similar_id ?? stored.receipt.schedule_id;
      if ((decision === "create" || decision === "confirm")
        && (!stored.schedule_id || stored.schedule_id === similarId)) {
        const recovered = checkingOperation(stored);
        await this.finish(stored.operation_id, recovered.receipt);
        return recovered;
      }
      if (decision === "edit" || decision === "resume") {
        const recovered = checkingOperation(stored);
        await this.finish(stored.operation_id, recovered.receipt);
        return recovered;
      }
      kept = decision === "keep";
    }
    if (!stored.schedule_id) return stored;
    const recipe = await this.recipe(stored.schedule_id);
    if (!recipe) return stored;
    const run = await this.runtime.requireHost().get("authority").getWorkRun(this.runtime.orgId(), stored.run_id);
    const origin = originFromRun({
      executor_config: run?.executor_config as Record<string, unknown> | undefined,
      recipe_id: run?.recipe_id,
    });
    const receipt = {
      ...await this.writeReceipt(
        stored.operation_id,
        stored.tool,
        recipe,
        await this.versionOf(recipe.id),
        origin,
        recipe.next_run_at,
      ),
      ...(stored.proposal_id ? { proposal_id: stored.proposal_id } : {}),
      ...(kept ? { kept: true, message: "The existing schedule was kept." } : {}),
    };
    await this.finish(stored.operation_id, receipt);
    return { ...stored, receipt };
  }

  async writeReceipt(
    operationId: string,
    tool: ScheduleToolName,
    recipe: Recipe,
    version: number,
    origin: ScheduleOrigin | undefined,
    nextRunAt?: string,
  ): Promise<ScheduleToolReceipt> {
    const flow = flowConfigFromRecipe(recipe);
    const originalThread = flow.scope.kind === "new_messages"
      ? flow.scope.match.thread_id
      : flow.scope.kind === "conversation" ? flow.scope.thread_id : undefined;
    const schedule = scheduleFromRecipe(recipe);
    return {
      status: "committed",
      operation_id: operationId,
      tool,
      schedule_id: recipe.id,
      title: recipe.name,
      version,
      enabled: recipe.enabled !== false,
      ...(flow.trigger.timezone ? { timezone: flow.trigger.timezone } : {}),
      ...(nextRunAt || recipe.next_run_at ? { next_run_at: nextRunAt || recipe.next_run_at } : {}),
      ...(schedule && (nextRunAt || recipe.next_run_at)
        ? scheduleDstFields(schedule, nextRunAt || recipe.next_run_at)
        : {}),
      destination: destinationRelation(flow.report_to, origin, originalThread),
      report_to: flow.report_to ?? null,
      ...(schedule ? { schedule } : {}),
    };
  }

  async openProposal(
    runId: string,
    operationId: string,
    tool: ScheduleToolName,
    args: Record<string, unknown>,
    origin: ScheduleOrigin,
  ): Promise<StoredProposal> {
    const proposal: StoredProposal = {
      proposal_id: newProposalId(),
      operation_id: operationId,
      version: 1,
      tool,
      run_id: runId,
      args: {
        ...args,
        expires_at: new Date(Date.now() + proposalTtlMs()).toISOString(),
      },
      origin,
      status: "open",
    };
    await this.writeProposal(proposal);
    return proposal;
  }

  async listStored(runId?: string): Promise<StoredOperation[]> {
    const authority = this.runtime.requireHost().get("authority");
    const orgId = this.runtime.orgId();
    const rows = (await authority.listScheduleToolOperations(orgId, runId)).map(fromOperationRecord);
    const seen = new Set(rows.map((row) => row.operation_id));
    const legacyIds = runId
      ? parseIds(await authority.getUiPref(orgId, runKey(runId)))
      : parseIds(await authority.getUiPref(orgId, "schedule-tool-ops"));
    for (const id of legacyIds) {
      if (seen.has(id)) continue;
      const legacy = await this.readOp(id);
      if (legacy) rows.push(legacy);
    }
    return rows;
  }

  async readOp(id: string): Promise<StoredOperation | null> {
    const authority = this.runtime.requireHost().get("authority");
    const stored = await authority.getScheduleToolOperation(this.runtime.orgId(), id);
    if (stored) return fromOperationRecord(stored);
    const legacy = parseJson<StoredOperation>(
      await authority.getUiPref(this.runtime.orgId(), opKey(id)),
    );
    if (!legacy) return null;
    await this.writeOp(legacy);
    return legacy;
  }

  async writeOp(stored: StoredOperation): Promise<void> {
    await this.runtime.requireHost().get("authority").putScheduleToolOperation(
      this.runtime.orgId(),
      toOperationRecord(stored),
    );
  }

  async readProposal(id: string): Promise<StoredProposal | null> {
    const authority = this.runtime.requireHost().get("authority");
    const stored = await authority.getScheduleToolProposal(this.runtime.orgId(), id);
    if (stored) return this.expireIfNeeded(fromProposalRecord(stored));
    const legacy = parseJson<StoredProposal>(
      await authority.getUiPref(this.runtime.orgId(), proposalKey(id)),
    );
    if (!legacy) return null;
    await this.writeProposal(legacy);
    return this.expireIfNeeded(legacy);
  }

  async expireIfNeeded(proposal: StoredProposal): Promise<StoredProposal> {
    if (proposal.status !== "open") return proposal;
    const expires = typeof proposal.args.expires_at === "string" ? Date.parse(proposal.args.expires_at) : NaN;
    if (!Number.isFinite(expires) || expires > Date.now()) return proposal;
    const expired = { ...proposal, status: "expired" as const };
    await this.writeProposal(expired);
    const stored = await this.readOp(proposal.operation_id);
    if (stored && (stored.receipt.status === "needs_confirmation" || stored.receipt.status === "needs_input")) {
      await this.finish(proposal.operation_id, {
        status: "rejected",
        operation_id: proposal.operation_id,
        proposal_id: proposal.proposal_id,
        tool: proposal.tool,
        message: "This proposal expired. Nothing was created.",
      });
    }
    return expired;
  }

  async writeProposal(proposal: StoredProposal): Promise<void> {
    await this.runtime.requireHost().get("authority").putScheduleToolProposal(
      this.runtime.orgId(),
      toProposalRecord(proposal),
    );
  }

  async claimProposal(
    proposal: StoredProposal,
    decision: string,
  ): Promise<StoredProposal | null> {
    const record = await this.runtime.requireHost().get("authority").claimScheduleToolProposal(
      this.runtime.orgId(),
      proposal.proposal_id,
      proposal.version,
      { ...proposal.args, decision },
      new Date().toISOString(),
    );
    return record ? fromProposalRecord(record) : null;
  }

  async settleProposal(
    proposal: StoredProposal,
    status: "accepted" | "declined",
  ): Promise<void> {
    await this.writeProposal({ ...proposal, status });
  }
}

function opKey(id: string): string {
  return `schedule-tool-op:${id}`;
}

function proposalKey(id: string): string {
  return `schedule-tool-proposal:${id}`;
}

function runKey(id: string): string {
  return `schedule-tool-run:${id}`;
}

function versionKey(id: string): string {
  return `schedule-tool-ver:${id}`;
}

function parseIds(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const value = JSON.parse(raw) as unknown;
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function checkingOperation(stored: StoredOperation): StoredOperation {
  return {
    ...stored,
    receipt: {
      ...stored.receipt,
      status: "checking",
      schedule_id: undefined,
      message: "The confirmed schedule change is still being verified.",
    },
  };
}

function parseJson<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function toOperationRecord(stored: StoredOperation): ScheduleToolOperationRecord {
  return {
    operation_id: stored.operation_id,
    proposal_id: stored.proposal_id ?? null,
    tool: stored.tool,
    run_id: stored.run_id,
    digest: stored.digest,
    schedule_id: stored.schedule_id ?? stored.receipt.schedule_id ?? null,
    args: stored.args,
    receipt: stored.receipt as unknown as Record<string, unknown>,
    created_at: stored.created_at,
    updated_at: stored.updated_at,
  };
}

function fromOperationRecord(record: ScheduleToolOperationRecord): StoredOperation {
  return {
    operation_id: record.operation_id,
    ...(record.proposal_id ? { proposal_id: record.proposal_id } : {}),
    tool: record.tool as ScheduleToolName,
    run_id: record.run_id,
    digest: record.digest,
    ...(record.schedule_id ? { schedule_id: record.schedule_id } : {}),
    args: record.args,
    receipt: record.receipt as unknown as ScheduleToolReceipt,
    created_at: record.created_at,
    updated_at: record.updated_at,
  };
}

function toProposalRecord(proposal: StoredProposal): ScheduleToolProposalRecord {
  return {
    proposal_id: proposal.proposal_id,
    operation_id: proposal.operation_id,
    version: proposal.version,
    tool: proposal.tool,
    run_id: proposal.run_id,
    args: proposal.args,
    origin: proposal.origin as unknown as Record<string, unknown>,
    status: proposal.status,
    updated_at: new Date().toISOString(),
  };
}

function fromProposalRecord(record: ScheduleToolProposalRecord): StoredProposal {
  return {
    proposal_id: record.proposal_id,
    operation_id: record.operation_id,
    version: record.version,
    tool: record.tool as ScheduleToolName,
    run_id: record.run_id,
    args: record.args,
    origin: record.origin as unknown as ScheduleOrigin,
    status: record.status,
  };
}
