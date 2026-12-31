import {
  ACTIVE_WORK_STATUSES, AgentPoolRouter,
  type AgentPool, type AgentStartFailure, type ExecutorCatalogEntry,
} from "@regenic/domain";
import type { ExecutorStartObserver } from "./personal-work-dispatch";
import type { ParsedAppRunCreate } from "./personal-app-runs";
import { PersonalConnectorError } from "./personal-errors";
import type { PersonalExecutorService } from "./personal-executor.service";
import type { PersonalRuntimeService } from "./personal-runtime.service";

function invalid(message: string): never {
  throw new PersonalConnectorError("invalid_config", message, 400);
}

function poolKey(id: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(id)) invalid("Invalid agent pool id");
  return "agent_pool_v1:" + id;
}

function pinnedAgent(entry?: ExecutorCatalogEntry) {
  return entry?.kind === "local_connector" && entry.agent === true && entry.source && entry.installation_id;
}

export function startFailureSignal(error: unknown): AgentStartFailure | undefined {
  const fault = error as {
    agent_start_failure?: AgentStartFailure; code?: string; retryAfterMs?: number; cause?: { code?: string };
  } | null;
  const signal = fault?.agent_start_failure;
  if (signal && ["credentials", "configuration", "transient", "throttled"].includes(signal.kind)) return signal;
  // Compatibility with existing structured connector errors. Never parse error messages.
  switch (fault?.code ?? fault?.cause?.code) {
    case "unauthorized": case "missing_credentials": return { kind: "credentials" };
    case "wrong_target": case "helper_outdated": return { kind: "configuration" };
    case "throttled": return { kind: "throttled", retry_after_ms: fault?.retryAfterMs };
    case "ECONNRESET": case "ETIMEDOUT": case "ECONNREFUSED": case "unavailable":
      return { kind: "transient" };
    default: return undefined;
  }
}

export class PersonalAgentPools {
  private readonly router = new AgentPoolRouter();

  constructor(private readonly runtime: PersonalRuntimeService, private readonly executors: PersonalExecutorService) {}

  async save(id: string, body: unknown) {
    const key = poolKey(id);
    const rows = (body as { members?: unknown })?.members;
    if (!Array.isArray(rows) || rows.length > 32) invalid("Expected up to 32 agent pool members");
    const catalog = await this.executors.listCatalog();
    const seen = new Set<string>();
    const pool: AgentPool = { source: "", members: [] };
    for (const row of rows) {
      const entry = catalog.find(e => e.executor_type === row?.executor_id);
      if (!entry || !pinnedAgent(entry) || !entry.installation_id || !entry.source ||
          (pool.source && pool.source !== entry.source) || seen.has(entry.installation_id)) {
        invalid("Select distinct installation-bound Agents of one source");
      }
      const max = row.max_active ?? 1;
      if (!Number.isSafeInteger(max) || max < 1 || max > 100 ||
          (row.draining !== undefined && typeof row.draining !== "boolean")) invalid("Invalid member limits");
      seen.add(entry.installation_id);
      pool.source = entry.source;
      pool.members.push({
        executor_id: entry.executor_type, installation_id: entry.installation_id,
        max_active: max, draining: row.draining === true,
      });
    }
    await this.runtime.requireHost().get("authority").putUiPref(
      this.runtime.orgId(), key, JSON.stringify(pool), new Date().toISOString(),
    );
    return { id, ...pool };
  }

  private async read(id: string): Promise<AgentPool> {
    const raw = await this.runtime.requireHost().get("authority").getUiPref(this.runtime.orgId(), poolKey(id));
    if (!raw) throw new PersonalConnectorError("not_found", "Agent pool not configured", 404);
    return JSON.parse(raw);
  }

  private async candidates(pool: AgentPool, catalog: ExecutorCatalogEntry[], request?: ParsedAppRunCreate) {
    const host = this.runtime.requireHost();
    const store = host.get("authority");
    const org = this.runtime.orgId();
    const items = await store.listWorkItems(org, { statuses: ACTIVE_WORK_STATUSES });
    const runs = await store.listWorkRunsByIds(org, items.flatMap(i => i.current_run_id ? [i.current_run_id] : []));
    const byId = new Map(catalog.map(e => [e.executor_type, e]));
    const load = new Map<string, number>();
    for (const run of runs) {
      const pin = byId.get(run.executor_type)?.installation_id;
      if (pin) load.set(pin, (load.get(pin) ?? 0) + 1);
    }
    return pool.members.map(member => {
      const entry = byId.get(member.executor_id);
      const live = host.get("executors").get(member.executor_id);
      return {
        ...member, active: load.get(member.installation_id) ?? 0,
        available: !!(entry && pinnedAgent(entry) && entry.source === pool.source &&
          entry.installation_id === member.installation_id && live?.capabilities().start &&
          live.catalog().installation_id === member.installation_id &&
          (request?.mode !== "interactive" || entry.capabilities?.interactive) &&
          (!request?.clientTools?.length || entry.capabilities?.client_tools)),
      };
    });
  }

  async inspect(id: string) {
    const pool = await this.read(id);
    const members = await this.candidates(pool, await this.executors.listCatalog());
    return { id, source: pool.source, members: members.map(m => this.router.inspect(this.runtime.orgId(), m)) };
  }

  async reset(id: string, executor: string) {
    const member = (await this.read(id)).members.find(m => m.executor_id === executor);
    if (!member) throw new PersonalConnectorError("not_found", "Unknown pool member", 404);
    if (!this.router.reset(this.runtime.orgId(), member.installation_id)) {
      throw new PersonalConnectorError("executor_busy", "An Agent start is pending", 409);
    }
    return this.inspect(id);
  }

  async acquire(id: string, catalog: ExecutorCatalogEntry[], input: ParsedAppRunCreate) {
    const candidates = await this.candidates(await this.read(id), catalog, input);
    const lease = this.router.acquire(this.runtime.orgId(), candidates);
    if (!lease) throw new PersonalConnectorError("agent_pool_unavailable", "No available Agent in this pool", 409);
    const observe: ExecutorStartObserver = result => lease.finish(
      result.accepted ? { kind: "accepted" } : startFailureSignal(result.error),
    );
    return { member: lease.member, observe, release: () => lease.finish() };
  }
}
