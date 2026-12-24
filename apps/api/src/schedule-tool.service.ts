import { Inject, Injectable } from "@nestjs/common";
import type { AgentContextScope } from "./personal-agent-context-access.service";
import { ScheduleCommandService } from "./schedule-command.service";
import { ScheduleOperationService } from "./schedule-operation.service";
import { ScheduleQueryService } from "./schedule-query.service";
import {
  SCHEDULE_READ_TOOLS,
  SCHEDULE_TOOLS_CAPABILITY,
  SCHEDULE_WRITE_TOOLS,
  digestArgs,
  isScheduleToolName,
  isScheduledOccurrence,
  newOperationId,
  operationIdForCall,
  originFromRun,
  type ScheduleToolName,
  type ScheduleToolReceipt,
} from "./schedule-tools";

@Injectable()
export class ScheduleToolService {
  constructor(
    @Inject(ScheduleOperationService)
    private readonly operations: ScheduleOperationService,
    @Inject(ScheduleQueryService)
    private readonly queries: ScheduleQueryService,
    @Inject(ScheduleCommandService)
    private readonly commands: ScheduleCommandService,
  ) {}

  capability() {
    return {
      capability: SCHEDULE_TOOLS_CAPABILITY,
      tools: [
        "list_schedules",
        "create_schedule",
        "update_schedule",
        "pause_schedule",
        "resume_schedule",
        "run_schedule",
        "get_schedule_history",
        "retarget_schedule",
      ],
    };
  }

  async getOperation(operationId: string): Promise<ScheduleToolReceipt | null> {
    const stored = await this.operations.readOp(operationId);
    if (!stored) return null;
    return (await this.operations.recover(stored)).receipt;
  }

  async listOperations(runId?: string): Promise<ScheduleToolReceipt[]> {
    const stored = await this.operations.listStored(runId);
    const receipts: ScheduleToolReceipt[] = [];
    for (const row of stored) {
      receipts.push((await this.operations.recover(row)).receipt);
    }
    return receipts;
  }

  async resolveProposal(
    proposalId: string,
    input: { decision?: unknown; version?: unknown },
  ): Promise<ScheduleToolReceipt> {
    const proposal = await this.operations.readProposal(proposalId);
    if (!proposal) {
      return {
        status: "rejected",
        operation_id: newOperationId(),
        tool: "create_schedule",
        message: "This proposal is unknown or expired",
      };
    }
    if (typeof input.version !== "number" || input.version !== proposal.version) {
      return {
        status: "conflict",
        operation_id: proposal.operation_id,
        proposal_id: proposal.proposal_id,
        tool: proposal.tool,
        version: proposal.version,
        message: "The proposal changed. Review the new choices.",
      };
    }
    if (proposal.status === "expired") {
      return {
        status: "rejected",
        operation_id: proposal.operation_id,
        proposal_id: proposal.proposal_id,
        tool: proposal.tool,
        message: "This proposal expired. Nothing was created.",
      };
    }
    if (proposal.status !== "open") {
      const stored = await this.operations.readOp(proposal.operation_id);
      if (!stored) {
        return {
          status: "rejected",
          operation_id: proposal.operation_id,
          tool: proposal.tool,
          message: "This proposal is no longer open",
        };
      }
      return (await this.operations.recover(stored)).receipt;
    }
    const decision = typeof input.decision === "string" ? input.decision : "";
    if (decision !== "create" && decision !== "confirm" && decision !== "keep" && decision !== "resume" && decision !== "edit" && decision !== "cancel" && decision !== "decline") {
      return {
        status: "needs_confirmation",
        operation_id: proposal.operation_id,
        proposal_id: proposal.proposal_id,
        tool: proposal.tool,
        version: proposal.version,
        message: "Choose keep, resume, edit, create or cancel.",
      };
    }
    const claimed = await this.operations.claimProposal(proposal, decision);
    if (!claimed) {
      const stored = await this.operations.readOp(proposal.operation_id);
      if (!stored) {
        return {
          status: "rejected",
          operation_id: proposal.operation_id,
          proposal_id: proposal.proposal_id,
          tool: proposal.tool,
          message: "This proposal is no longer open",
        };
      }
      return (await this.operations.recover(stored)).receipt;
    }
    if (decision === "cancel" || decision === "decline") {
      const receipt: ScheduleToolReceipt = {
        status: "rejected",
        operation_id: claimed.operation_id,
        proposal_id: claimed.proposal_id,
        tool: claimed.tool,
        message: "The proposal was cancelled. Nothing was created.",
      };
      await this.operations.finish(claimed.operation_id, receipt);
      await this.operations.settleProposal(claimed, "declined");
      return receipt;
    }
    if (decision === "keep") {
      const receipt = await this.keptScheduleReceipt(claimed);
      await this.operations.finish(claimed.operation_id, receipt);
      await this.operations.settleProposal(
        claimed,
        receipt.status === "committed" || receipt.status === "checking" ? "accepted" : "declined",
      );
      return receipt;
    }
    if (decision === "resume" || decision === "edit") {
      const receipt = await this.applyExistingChoice(claimed, decision);
      await this.operations.finish(claimed.operation_id, receipt);
      await this.operations.settleProposal(
        claimed,
        receipt.status === "committed" || receipt.status === "checking" ? "accepted" : "declined",
      );
      return receipt;
    }
    const receipt = await this.commands.commitCreate(claimed.run_id, claimed.operation_id, {
      ...claimed.args,
      confirm_create: true,
    }, claimed.origin);
    const finished = { ...receipt, proposal_id: claimed.proposal_id };
    await this.operations.finish(claimed.operation_id, finished);
    await this.operations.settleProposal(
      claimed,
      finished.status === "committed" || finished.status === "checking" ? "accepted" : "declined",
    );
    return finished;
  }

  async call(
    scope: AgentContextScope,
    name: string,
    args: Record<string, unknown>,
    callId?: string,
  ): Promise<ScheduleToolReceipt> {
    if (!isScheduleToolName(name)) {
      return {
        status: "unsupported",
        operation_id: newOperationId(),
        tool: "list_schedules",
        message: `Unknown tool: ${name}`,
      };
    }
    const occurrence = isScheduledOccurrence({
      trigger_kind: scope.run.trigger_kind,
      executor_config: scope.run.executor_config as Record<string, unknown> | undefined,
      unattended: scope.run.run_mode === "unattended",
    });
    if (occurrence && SCHEDULE_WRITE_TOOLS.has(name)) {
      return {
        status: "unsupported",
        operation_id: newOperationId(),
        tool: name,
        message: "An unattended or scheduled run cannot create or change schedules.",
      };
    }
    if (name === "create_schedule") delete args.confirm_create;
    delete args.call_id;
    const digest = digestArgs({ name, args });
    const stableCall = typeof callId === "string" ? callId.trim() : "";
    const readTool = SCHEDULE_READ_TOOLS.has(name);
    if (!readTool && stableCall) {
      const operationId = operationIdForCall(scope.run.id, stableCall, name);
      const existing = await this.operations.readOp(operationId);
      if (existing) {
        if (existing.tool === name && existing.digest === digest) {
          return (await this.operations.recover(existing)).receipt;
        }
        return {
          status: "rejected",
          operation_id: operationId,
          tool: isScheduleToolName(name) ? name : "list_schedules",
          message: "The same tool call changed its arguments.",
        };
      }
    }
    // A later pause can reuse the same arguments after the task was resumed.
    // Replay a write only for the same call identity, or for a create retry that
    // arrived without a call id.
    if (!readTool && !stableCall && name === "create_schedule") {
      const replay = await this.operations.replay(scope.run.id, digest);
      if (replay) return replay;
    }

    const operationId = stableCall
      ? operationIdForCall(scope.run.id, stableCall, name)
      : newOperationId();
    if (!(readTool && await this.operations.readOp(operationId))) {
      await this.operations.begin(scope.run.id, operationId, name, digest, args);
    }

    try {
      const receipt = await this.dispatch(scope, name, args, operationId);
      await this.operations.finish(operationId, receipt);
      return receipt;
    } catch (error) {
      const receipt: ScheduleToolReceipt = {
        status: "rejected",
        operation_id: operationId,
        tool: name,
        message: error instanceof Error ? error.message : "Schedule tool failed",
      };
      await this.operations.finish(operationId, receipt);
      return receipt;
    }
  }

  private async applyExistingChoice(
    proposal: {
      operation_id: string;
      proposal_id: string;
      tool: ScheduleToolName;
      args: Record<string, unknown>;
      origin: { app_id: string; session_id: string; request_id?: string };
    },
    decision: "resume" | "edit",
  ): Promise<ScheduleToolReceipt> {
    const stored = await this.operations.readOp(proposal.operation_id);
    const scheduleId = typeof proposal.args.similar_id === "string"
      ? proposal.args.similar_id
      : stored?.schedule_id ?? stored?.receipt.schedule_id;
    if (!scheduleId) {
      return {
        status: "rejected",
        operation_id: proposal.operation_id,
        proposal_id: proposal.proposal_id,
        tool: proposal.tool,
        message: "The existing schedule is no longer available.",
      };
    }
    const version = typeof proposal.args.target_version === "number"
      ? proposal.args.target_version
      : null;
    if (version === null) {
      return {
        status: "conflict",
        operation_id: proposal.operation_id,
        proposal_id: proposal.proposal_id,
        tool: proposal.tool,
        schedule_id: scheduleId,
        message: "The selected schedule version was not captured. Please retry.",
      };
    }
    const receipt = decision === "resume"
      ? await this.commands.setEnabled(proposal.operation_id, { ref: scheduleId, version }, true, proposal.origin)
      : await this.commands.update(proposal.operation_id, {
        ref: scheduleId,
        version,
        ...(typeof proposal.args.title === "string" ? { title: proposal.args.title } : {}),
        ...(typeof proposal.args.instruction === "string" ? { instruction: proposal.args.instruction } : {}),
        ...(proposal.args.schedule !== undefined ? { schedule: proposal.args.schedule } : {}),
      }, proposal.origin);
    return { ...receipt, proposal_id: proposal.proposal_id };
  }

  private async keptScheduleReceipt(proposal: {
    operation_id: string;
    proposal_id: string;
    tool: ScheduleToolName;
    origin: { app_id: string; session_id: string; request_id?: string };
  }): Promise<ScheduleToolReceipt> {
    const stored = await this.operations.readOp(proposal.operation_id);
    const scheduleId = stored?.schedule_id ?? stored?.receipt.schedule_id;
    const recipe = scheduleId ? await this.operations.recipe(scheduleId) : null;
    if (!recipe) {
      return {
        status: "committed",
        operation_id: proposal.operation_id,
        proposal_id: proposal.proposal_id,
        tool: proposal.tool,
        kept: true,
        message: "The existing schedule was kept.",
      };
    }
    return {
      ...await this.operations.writeReceipt(
        proposal.operation_id,
        proposal.tool,
        recipe,
        await this.operations.versionOf(recipe.id),
        proposal.origin,
      ),
      proposal_id: proposal.proposal_id,
      kept: true,
      message: "The existing schedule was kept.",
    };
  }

  private async dispatch(
    scope: AgentContextScope,
    name: ScheduleToolName,
    args: Record<string, unknown>,
    operationId: string,
  ): Promise<ScheduleToolReceipt> {
    const origin = originFromRun({
      executor_config: scope.run.executor_config as Record<string, unknown> | undefined,
      recipe_id: scope.run.recipe_id,
    });
    if (name === "list_schedules") return this.queries.list(operationId, args, origin);
    if (name === "get_schedule_history") return this.queries.history(operationId, args);
    if (name === "create_schedule") {
      if (typeof args.notify === "string" && args.notify !== "always") {
        return {
          status: "unsupported",
          operation_id: operationId,
          tool: name,
          message: "Notify on change is not supported. Use always, or omit notify.",
        };
      }
      if (!origin) {
        return {
          status: "needs_input",
          operation_id: operationId,
          tool: name,
          question: "Which conversation should receive the report?",
          message: "The current conversation is not bound.",
        };
      }
      return this.commands.create(scope, operationId, args, origin);
    }
    if (!origin && (name === "update_schedule" || name === "pause_schedule" || name === "resume_schedule" || name === "retarget_schedule")) {
      return {
        status: "rejected",
        operation_id: operationId,
        tool: name,
        message: "The current conversation is not bound.",
      };
    }
    if (name === "update_schedule") return this.commands.update(operationId, args, origin);
    if (name === "pause_schedule") return this.commands.setEnabled(operationId, args, false, origin);
    if (name === "resume_schedule") return this.commands.setEnabled(operationId, args, true, origin);
    if (name === "retarget_schedule") return this.commands.retarget(operationId, args, origin!);
    if (name === "run_schedule") return this.commands.trial(operationId, args, origin);
    return {
      status: "unsupported",
      operation_id: operationId,
      tool: name,
      message: `Unsupported tool: ${name}`,
    };
  }
}
