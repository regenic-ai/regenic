import type { ConnectionObservation } from "@regenic/connector-contract";
import { randomUUID } from "node:crypto";
import {
  agentHealthMatches, AgentPoolRouter, agentPoolRetryDelay, agentPoolTarget, agentSourceTarget, pinnedAgent, ruleAgentIds,
  type AgentCandidate, type AgentHealth, type AgentPool, type AgentStartFailure, type ExecutorCatalogEntry, type Recipe, type WorkItem,
} from "@regenic/domain";
import type { ExecutorStartObserver } from "./personal-work-dispatch";
import type { ParsedAppRunCreate } from "./personal-app-runs";
import { PersonalConnectorError } from "./personal-errors";
import type { PersonalExecutorService } from "./personal-executor.service";
import type { PersonalRuntimeService } from "./personal-runtime.service";

function invalid(message: string): never {
  throw new PersonalConnectorError("invalid_config", message, 400);
}

const prefix = "agent_pool_v1:";
type Requirements = Partial<Pick<ParsedAppRunCreate, "mode" | "clientTools" | "workspace">> & { requireTools?: boolean };
type ActiveLoad = { active: number; blockingRuns: NonNullable<AgentCandidate["blocking_runs"]> };
// Separate service instances in one process must not recover each other's live work.
const processActivity = new Map<string, number>();
function trackActivity(key: string) {
  processActivity.set(key, (processActivity.get(key) ?? 0) + 1);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    const remaining = (processActivity.get(key) ?? 1) - 1;
    if (remaining) processActivity.set(key, remaining);
    else processActivity.delete(key);
  };
}
function poolKey(id: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(id)) invalid("Invalid agent pool id");
  return prefix + id;
}

export function startFailureSignal(error: unknown): AgentStartFailure | undefined {
  const fault = error as {
    agent_start_failure?: AgentStartFailure; code?: string; retryAfterMs?: number; retry_after_ms?: number; cause?: { code?: string };
  } | null;
  const signal = fault?.agent_start_failure;
  if (signal && ["credentials", "configuration", "transient", "throttled"].includes(signal.kind)) return signal;
  // Compatibility with existing structured connector errors. Never parse error messages.
  switch (fault?.code ?? fault?.cause?.code) {
    case "unauthorized": case "missing_credentials": return { kind: "credentials" };
    case "wrong_target": case "helper_outdated": return { kind: "configuration" };
    case "rate_limited": case "throttled":
      return { kind: "throttled", retry_after_ms: fault?.retry_after_ms ?? fault?.retryAfterMs };
    case "ECONNRESET": case "ETIMEDOUT": case "ECONNREFUSED": case "unavailable":
      return { kind: "transient" };
    default: return undefined;
  }
}

export class PersonalAgentPools {
  private readonly router = new AgentPoolRouter();

  constructor(
    private readonly runtime: PersonalRuntimeService,
    private readonly executors: PersonalExecutorService,
    private readonly observeConnection?: (installation: string) => Promise<ConnectionObservation | null>,
  ) {}

  // Share a single read per installation. A slow connector cannot stall the entire pool.
  private readonly reads = new Map<string, Promise<ConnectionObservation | undefined>>();
  private async observation(installation: string) {
    if (!this.observeConnection) return;
    const key = JSON.stringify([this.runtime.orgId(), installation]);
    const unknown = { authorization: "unknown" as const };
    let read = this.reads.get(key);
    if (!read) {
      const end = trackActivity(key);
      read = Promise.resolve().then(() => this.observeConnection!(installation)).then(value => value ?? undefined, () => unknown)
        .finally(() => { this.reads.delete(key); end(); });
      this.reads.set(key, read);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([read, new Promise<typeof unknown>(resolve => {
        timer = setTimeout(() => resolve(unknown), 3000);
      })]);
    } finally { clearTimeout(timer); }
  }

  private readonly hydrated = new Map<string, Promise<void>>();
  private readonly writes = new Map<string, Promise<void>>();
  private readonly failedWrites = new Set<string>();
  private readonly uncertainTransient = new Set<string>();
  private readonly observationGuards = new Set<string>();

  private locallyActive(org: string, installation: string) {
    const key = JSON.stringify([org, installation]);
    return (processActivity.get(key) ?? 0) > 0 || this.writes.has(key) || this.router.hasPendingStart(org, installation);
  }

  async memberForRecovery(id: string, executor: string) {
    const member = (await this.read(id)).members.find(m => m.executor_id === executor);
    if (!member) throw new PersonalConnectorError("not_found", "Unknown pool member", 404);
    if (this.locallyActive(this.runtime.orgId(), member.installation_id)) {
      throw new PersonalConnectorError("executor_busy", "This process still has an active observation or start.", 409);
    }
    return member;
  }

  private hydrate(installation: string) {
    const org = this.runtime.orgId();
    const key = JSON.stringify([org, installation]);
    let loaded = this.hydrated.get(key);
    if (!loaded) {
      loaded = this.runtime.requireHost().get("authority")
        .getUiPref(org, "agent_health_v1:" + installation)
        .then(raw => { if (raw) this.router.restore(org, installation, JSON.parse(raw)); })
        .catch(error => { this.hydrated.delete(key); throw error; });
      this.hydrated.set(key, loaded);
    }
    return loaded;
  }

  private persist(org: string, installation: string, before: AgentHealth, conservative: boolean, failure?: AgentStartFailure) {
    const key = JSON.stringify([org, installation]);
    const pref = "agent_health_v1:" + installation;
    const store = this.runtime.requireHost().get("authority");
    const next = this.router.health(org, installation);
    const revision = this.router.revision(org, installation);
    const write = (this.writes.get(key) ?? Promise.resolve()).catch(() => undefined).then(async () => {
      try {
        for (let i = 0; i < 8; i++) {
          const raw = await store.getUiPref(org, pref);
          const matched = agentHealthMatches(raw, before);
          if (!matched && !conservative) {
            const remote = raw ? JSON.parse(raw) as AgentHealth : { failures: 0, retryAt: 0 };
            // An earlier failed write may contain a newer local fault. A stale
            // success must not replace that uncommitted isolation with storage.
            if (!this.failedWrites.has(key) && this.router.reload(org, installation, remote, revision)) this.failedWrites.delete(key);
            else this.failedWrites.add(key);
            throw new PersonalConnectorError("agent_health_conflict", "Agent health changed concurrently. Refresh and retry.", 409);
          }
          let desired = next;
          if (!matched) {
            const remote = raw ? JSON.parse(raw) as AgentHealth : { failures: 0, retryAt: 0 };
            if (!agentHealthMatches(raw, remote)) throw new Error("Invalid Agent health snapshot");
            const blocked = remote.blocked === "configuration" || next.blocked === "configuration" ? "configuration"
              : remote.blocked || next.blocked ? "credentials" : undefined;
            if (remote.checking && next.checking && remote.checking !== next.checking) throw new Error("Conflicting Agent observation owners");
            const checking = remote.checking ?? next.checking;
            const exhausted = [...new Set([...(remote.exhausted ?? []), ...(next.exhausted ?? [])])].sort();
            // Each failed start is a separate event, even when two processes started
            // from the same snapshot. Preserve both increments on a CAS conflict.
            const increment = failure ? Math.max(0, next.failures - before.failures) : 0;
            const failures = Math.max(next.failures, Math.min(Number.MAX_SAFE_INTEGER, remote.failures + increment));
            const retryAt = Math.max(remote.retryAt, next.retryAt,
              failure?.kind === "transient" && increment && failures >= 2
                ? Date.now() + agentPoolRetryDelay(failures, Math.random()) : 0);
            desired = { failures, retryAt,
              ...(blocked ? { blocked } : {}), ...(checking ? { checking } : {}), ...(exhausted.length ? { exhausted } : {}) };
          }
          // A failed write may already have committed, so the stored count could
          // represent either this fault or another process's fault. Do not invent
          // a count; briefly cool down before admitting a recovery trial instead.
          if (this.uncertainTransient.has(key) && raw && (JSON.parse(raw) as AgentHealth).failures > 0 &&
              !desired.blocked && desired.retryAt <= Date.now()) {
            desired = { ...desired, retryAt: Date.now() + agentPoolRetryDelay(Math.max(1, desired.failures), Math.random()) };
          }
          if (await store.compareAndSetUiPref(org, pref, raw, JSON.stringify(desired), new Date().toISOString())) {
            this.router.reload(org, installation, desired, revision);
            this.failedWrites.delete(key);
            this.uncertainTransient.delete(key);
            return;
          }
        }
        throw new Error("Agent health changed repeatedly");
      } catch (error) {
        if (!(error instanceof PersonalConnectorError && error.code === "agent_health_conflict")) {
          this.failedWrites.add(key);
          if (failure?.kind === "transient" && next.failures > before.failures && !next.retryAt) {
            this.uncertainTransient.add(key);
          }
        }
        throw error;
      }
    });
    this.writes.set(key, write);
    return write.finally(() => { if (this.writes.get(key) === write) this.writes.delete(key); });
  }

  private async reconcileHealth(org: string, installation: string) {
    const key = JSON.stringify([org, installation]);
    await this.writes.get(key)?.catch(() => undefined);
    if (this.failedWrites.has(key)) {
      await this.persist(org, installation, this.router.health(org, installation), true);
    }
  }

  async list() {
    const keys = await this.runtime.requireHost().get("authority").listUiPrefKeys(this.runtime.orgId(), prefix);
    const catalog = await this.executors.listCatalog();
    const agents = catalog.filter(pinnedAgent).map(entry => ({
      executor_id: entry.executor_type, installation_id: entry.installation_id, source: entry.source, label: entry.label,
    }));
    const load = keys.length ? await this.activeLoad(catalog) : new Map<string, ActiveLoad>();
    const pools = await Promise.all(keys.map(async key => {
      const id = key.slice(prefix.length);
      const pool = await this.read(id);
      const members = await this.candidates(pool, catalog, undefined, load);
      return { id, target: agentPoolTarget(id), source: pool.source, source_target: agentSourceTarget(pool.source),
        members: members.map(m => this.router.inspect(this.runtime.orgId(), m)) };
    }));
    return { agents, pools, unpinned: await this.executors.unpinnedAgents(catalog) };
  }

  async poolForSource(source: string): Promise<string> {
    const keys = await this.runtime.requireHost().get("authority").listUiPrefKeys(this.runtime.orgId(), prefix);
    const pools = await Promise.all(keys.map(async key => ({ id: key.slice(prefix.length), pool: await this.read(key.slice(prefix.length)) })));
    const matches = pools.filter(entry => entry.pool.source === source);
    if (matches.length !== 1) throw new PersonalConnectorError("agent_pool_unavailable",
      matches.length ? "More than one pool is configured for this Agent source" : "No pool configured for this Agent source", 409);
    return matches[0].id;
  }

  async save(id: string, body: unknown) {
    const key = poolKey(id);
    const rows = (body as { members?: unknown })?.members;
    if (!Array.isArray(rows) || rows.length > 32) invalid("Expected up to 32 agent pool members");
    const catalog = await this.executors.listCatalog();
    const raw = await this.runtime.requireHost().get("authority").getUiPref(this.runtime.orgId(), key);
    const prior: AgentPool | undefined = raw ? JSON.parse(raw) : undefined;
    const seen = new Set<string>();
    const pool: AgentPool = { source: prior?.source ?? "", members: [] };
    for (const row of rows) {
      const entry = catalog.find(e => e.executor_type === row?.executor_id);
      const saved = prior?.members.find(m => m.executor_id === row?.executor_id);
      const pin = entry ? pinnedAgent(entry) && entry.installation_id : saved?.installation_id;
      const source = entry?.source ?? prior?.source;
      if (!pin || !source || (saved && saved.installation_id !== pin) ||
          (pool.source && pool.source !== source) || seen.has(pin)) {
        invalid("Select distinct installation-bound Agents of one source");
      }
      const max = row.max_active ?? 1;
      if (!Number.isSafeInteger(max) || max < 1 || max > 100 ||
          (row.draining !== undefined && typeof row.draining !== "boolean")) invalid("Invalid member limits");
      seen.add(pin);
      pool.source = source;
      pool.members.push({
        executor_id: row.executor_id, installation_id: pin,
        max_active: max, draining: row.draining === true,
      });
    }
    await this.runtime.requireHost().get("authority").putUiPref(
      this.runtime.orgId(), key, JSON.stringify(pool), new Date().toISOString(),
    );
    return { id, ...pool };
  }

  async read(id: string): Promise<AgentPool> {
    const raw = await this.runtime.requireHost().get("authority").getUiPref(this.runtime.orgId(), poolKey(id));
    if (!raw) throw new PersonalConnectorError("not_found", "Agent pool not configured", 404);
    return JSON.parse(raw);
  }

  private async activeLoad(catalog: ExecutorCatalogEntry[]) {
    const host = this.runtime.requireHost();
    const store = host.get("authority");
    const org = this.runtime.orgId();
    const items = await store.listWorkItems(org, { statuses: ["running", "waiting_human"] });
    const [active, dismissedActive] = await Promise.all([
      store.listWorkRunsByIds(org, items.flatMap(i => i.current_run_id ? [i.current_run_id] : [])),
      store.listDismissedActiveWorkRuns(org),
    ]);
    const dismissedIds = new Set(dismissedActive.map(run => run.id));
    // An item can be dismissed between the two reads; count its run once.
    const runs = [...new Map([...active, ...dismissedActive.filter(run => typeof run.executor_config?.agent_pool_id === "string")]
      .filter(run => run.status === "running" || run.status === "waiting_human")
      .map(run => [run.id, run])).values()];
    const byId = new Map(catalog.map(e => [e.executor_type, e]));
    const load = new Map<string, ActiveLoad>();
    for (const run of runs) {
      const saved = run.executor_config?.agent_pool_installation_id;
      const pin = typeof saved === "string" ? saved : byId.get(run.executor_type)?.installation_id;
      if (pin) {
        const previous = load.get(pin);
        const blockingRuns = [...(previous?.blockingRuns ?? [])];
        if (typeof run.executor_config?.agent_pool_id === "string" &&
            (run.start_state === "pending" || run.start_state === "uncertain" || dismissedIds.has(run.id))) {
          blockingRuns.push({ run_id: run.id, work_item_id: run.work_item_id, run_version: run.version ?? 0,
            start_state: run.start_state ?? "running", can_resolve: run.start_state === "uncertain" && run.status === "waiting_human" &&
              !run.external_run_id && !run.agent_thread_id,
            can_recover: run.start_state === "pending" && run.status === "running" });
        }
        load.set(pin, { active: (previous?.active ?? 0) + 1, blockingRuns });
      }
    }
    return load;
  }

  private async candidates(pool: AgentPool, catalog: ExecutorCatalogEntry[], request?: Requirements, counts?: Map<string, ActiveLoad>) {
    const host = this.runtime.requireHost();
    const byId = new Map(catalog.map(e => [e.executor_type, e]));
    const load = counts ?? await this.activeLoad(catalog);
    const unreadable = new Set<string>();
    await Promise.all(pool.members.map(async m => {
      try {
        await this.hydrate(m.installation_id);
        const org = this.runtime.orgId();
        const key = JSON.stringify([org, m.installation_id]);
        await this.writes.get(key)?.catch(() => undefined);
        // A failed local isolation write must not be replaced by older durable state.
        if (this.failedWrites.has(key)) return;
        const revision = this.router.revision(org, m.installation_id);
        const raw = await host.get("authority").getUiPref(org, "agent_health_v1:" + m.installation_id);
        this.router.reload(org, m.installation_id, raw ? JSON.parse(raw) : { failures: 0, retryAt: 0 }, revision);
      } catch (error) {
        // Unknown health is not healthy. Fence only this installation and retry
        // its read on the next preview or dispatch.
        unreadable.add(m.installation_id);
        console.error("Agent health read failed", error);
      }
    }));
    return pool.members.map(member => {
      const entry = byId.get(member.executor_id);
      const live = host.get("executors").get(member.executor_id);
      const uncommitted = this.failedWrites.has(JSON.stringify([this.runtime.orgId(), member.installation_id]));
      return {
        ...member, active: load.get(member.installation_id)?.active ?? 0,
        ...(load.get(member.installation_id)?.blockingRuns.length ? {
          recovery_pending: true, blocking_runs: load.get(member.installation_id)!.blockingRuns,
        } : {}),
        available: !!(!uncommitted && !unreadable.has(member.installation_id) && entry && pinnedAgent(entry) && entry.source === pool.source &&
          entry.installation_id === member.installation_id && live?.capabilities().start &&
          live.catalog().installation_id === member.installation_id &&
          (!request?.workspace || entry.capabilities?.worktree === true) &&
          (request?.mode !== "interactive" || entry.capabilities?.interactive) &&
          (!(request?.requireTools || request?.clientTools?.length) || entry.capabilities?.client_tools)),
      };
    });
  }

  private async guardedObservation(org: string, member: AgentCandidate, revision: number): Promise<AgentCandidate> {
    const store = this.runtime.requireHost().get("authority");
    const pref = "agent_health_v1:" + member.installation_id;
    const key = JSON.stringify([org, member.installation_id]);
    let endGuard: (() => void) | undefined;
    try {
      const raw = await store.getUiPref(org, pref);
      const before = this.router.health(org, member.installation_id);
      if (before.checking || !agentHealthMatches(raw, before)) return { ...member, available: false };
      const marked = JSON.stringify({ ...before, checking: randomUUID() });
      if (this.observationGuards.has(key)) return { ...member, available: false };
      this.observationGuards.add(key);
      endGuard = trackActivity(key);
      if (!await store.compareAndSetUiPref(org, pref, raw, marked, new Date().toISOString())) {
        return { ...member, available: false };
      }
      const observation = await this.observation(member.installation_id);
      // A timed-out connector call is still running and may later report a
      // denial. Keep the durable fence until the old observer is stopped.
      if (this.reads.has(key)) return { ...member, available: false };
      const evaluated = new AgentPoolRouter();
      evaluated.restore(org, member.installation_id, before);
      evaluated.observe(org, { ...member, observation });
      const after = evaluated.health(org, member.installation_id);
      // Only the owner may release this exact snapshot. A conflicting fault or
      // an ambiguous write leaves the durable marker in place, never stale data.
      if (!await store.compareAndSetUiPref(org, pref, marked, JSON.stringify(after), new Date().toISOString())) {
        return { ...member, available: false };
      }
      if (!this.router.reload(org, member.installation_id, after, revision)) return { ...member, available: false };
      return { ...member, observation };
    } catch (error) {
      this.failedWrites.add(key);
      console.error("Agent observation guard failed", error);
      return { ...member, available: false };
    } finally {
      if (endGuard) { this.observationGuards.delete(key); endGuard(); }
    }
  }

  async resolveObservation(id: string, executor: string, guard: unknown, stopped: unknown, ready: unknown) {
    if (typeof guard !== "string" || !/^[a-f0-9-]{36}$/.test(guard) || stopped !== true || ready !== true) {
      throw new PersonalConnectorError("invalid_confirmation", "Confirm the previous observers are stopped and the account is ready.", 400);
    }
    const member = (await this.read(id)).members.find(m => m.executor_id === executor);
    if (!member) throw new PersonalConnectorError("not_found", "Unknown pool member", 404);
    const org = this.runtime.orgId();
    const key = JSON.stringify([org, member.installation_id]);
    if (this.locallyActive(org, member.installation_id)) {
      throw new PersonalConnectorError("executor_busy", "This process still has an active observation or start.", 409);
    }
    await this.reconcileHealth(org, member.installation_id);
    if (this.locallyActive(org, member.installation_id)) {
      throw new PersonalConnectorError("executor_busy", "This process still has an active observation or start.", 409);
    }
    const store = this.runtime.requireHost().get("authority");
    const pref = "agent_health_v1:" + member.installation_id;
    const raw = await store.getUiPref(org, pref);
    let health: AgentHealth;
    try {
      health = raw ? JSON.parse(raw) as AgentHealth : { failures: 0, retryAt: 0 };
      if (!agentHealthMatches(raw, health)) throw new Error("Invalid Agent health snapshot");
    } catch {
      throw new PersonalConnectorError("agent_health_conflict", "Agent health is invalid. Refresh and inspect it.", 409);
    }
    if (health.checking !== guard) {
      throw new PersonalConnectorError("agent_health_conflict", "Agent observation changed. Refresh and inspect it.", 409);
    }
    const { checking: _checking, ...remaining } = health;
    const revision = this.router.revision(org, member.installation_id);
    if (!await store.compareAndSetUiPref(org, pref, raw, JSON.stringify(remaining), new Date().toISOString())) {
      throw new PersonalConnectorError("agent_health_conflict", "Agent observation changed. Refresh and inspect it.", 409);
    }
    this.router.reload(org, member.installation_id, remaining, revision);
    return this.inspect(id);
  }

  private async assessed(id: string, catalog: ExecutorCatalogEntry[], input: Requirements, eligible?: Set<string>, guarded = false) {
    const pool = await this.read(id);
    const all = await this.candidates(pool, catalog, input);
    return Promise.all(all.filter(m => !eligible || eligible.has(m.executor_id)).map(async member => {
      if (!this.router.shouldObserve(this.runtime.orgId(), member)) return member;
      const org = this.runtime.orgId();
      const revision = this.router.revision(org, member.installation_id);
      if (guarded && this.observeConnection) return this.guardedObservation(org, member, revision);
      const observation = await this.observation(member.installation_id);
      // A slow read cannot reopen a member that changed while the request was in flight.
      if (revision !== this.router.revision(org, member.installation_id)) return { ...member, available: false };
      return { ...member, observation };
    }));
  }

  async preview(id: string, mode?: string, tools?: string) {
    if (mode && mode !== "interactive" && mode !== "unattended") invalid("Invalid Agent mode");
    if (tools && tools !== "true" && tools !== "false") invalid("Invalid client tools flag");
    const candidates = await this.assessed(id, await this.executors.listCatalog(), {
      mode: mode === "interactive" ? mode : "unattended", requireTools: tools === "true",
    });
    return { id, ...this.router.preview(this.runtime.orgId(), candidates) };
  }

  async inspect(id: string) {
    const pool = await this.read(id);
    const members = await this.candidates(pool, await this.executors.listCatalog());
    return { id, source: pool.source, members: members.map(m => this.router.inspect(this.runtime.orgId(), m)) };
  }

  async reset(id: string, executor: string) {
    const member = (await this.read(id)).members.find(m => m.executor_id === executor);
    if (!member) throw new PersonalConnectorError("not_found", "Unknown pool member", 404);
    const org = this.runtime.orgId();
    const key = JSON.stringify([org, member.installation_id]);
    const pref = "agent_health_v1:" + member.installation_id;
    const store = this.runtime.requireHost().get("authority");
    await this.writes.get(key)?.catch(() => undefined);
    const raw = await store.getUiPref(org, pref);
    let valid = true;
    try {
      const validator = new AgentPoolRouter();
      validator.restore(org, member.installation_id, raw ? JSON.parse(raw) : { failures: 0, retryAt: 0 });
    } catch { valid = false; }
    if (!valid) {
      if (this.failedWrites.has(key)) {
        throw new PersonalConnectorError("agent_health_conflict", "Uncommitted Agent health must be reconciled before reset.", 409);
      }
      if (this.router.hasPendingStart(org, member.installation_id)) {
        throw new PersonalConnectorError("executor_busy", "An Agent start is pending", 409);
      }
      const revision = this.router.revision(org, member.installation_id);
      const healthy = { failures: 0, retryAt: 0 };
      if (!await store.compareAndSetUiPref(org, pref, raw, JSON.stringify(healthy), new Date().toISOString())) {
        throw new PersonalConnectorError("agent_health_conflict", "Agent health changed concurrently. Refresh and retry.", 409);
      }
      // A start or fault may have happened while the compare-and-set was in flight.
      this.router.reload(org, member.installation_id, healthy, revision);
      this.hydrated.delete(key);
      return this.inspect(id);
    }
    await this.hydrate(member.installation_id);
    await this.reconcileHealth(org, member.installation_id);
    const before = this.router.health(org, member.installation_id);
    if (!this.router.reset(org, member.installation_id)) {
      throw new PersonalConnectorError("executor_busy", "An Agent start is pending", 409);
    }
    await this.persist(org, member.installation_id, before, false);
    return this.inspect(id);
  }

  async acquireRule(id: string, item: WorkItem, recipe: Recipe, allowed?: ReadonlySet<string>) {
    const host = this.runtime.requireHost();
    const runs = await host.get("authority").listWorkRuns(item.org_id, item.id);
    const catalog = await this.executors.listCatalog();
    const eligible = ruleAgentIds(id, recipe, catalog, runs);
    if (allowed) for (const id of eligible) if (!allowed.has(id)) eligible.delete(id);
    const lease = await this.acquire(id, catalog, {}, eligible);
    const executor = host.get("executors").get(lease.member.executor_id);
    if (!executor || executor.catalog().installation_id !== lease.member.installation_id) {
      await lease.release();
      throw new PersonalConnectorError("agent_pool_unavailable", "Agent installation changed", 409);
    }
    return { ...lease, executor, poolId: id };
  }

  async acquire(id: string, catalog: ExecutorCatalogEntry[], input: Requirements, eligible?: Set<string>) {
    // Reconcile unsaved local health only on dispatch, never during a preview.
    // Merge conservatively because an earlier failed write may have committed.
    const org = this.runtime.orgId();
    const pool = await this.read(id);
    await Promise.all(pool.members.map(async member => {
      try {
        await this.reconcileHealth(org, member.installation_id);
      } catch (error) {
        console.error("Agent health reconciliation failed", error);
      }
    }));
    const candidates = await this.assessed(id, catalog, input, eligible, true);
    const changed = candidates.flatMap(member => {
      const before = this.router.health(org, member.installation_id);
      return this.router.observe(org, member) ? [{ member, before }] : [];
    });
    await Promise.all(changed.map(async ({ member, before }) => {
      try {
        await this.persist(org, member.installation_id, before, true);
      } catch (error) {
        // The failed member remains fenced by failedWrites. Other installations
        // can still be selected without accepting stale health for this one.
        console.error("Agent health observation persistence failed", error);
      }
    }));
    // A member may have been drained or filled while reading an external account.
    const key = poolKey(id);
    const value = await this.runtime.requireHost().get("authority").getUiPref(org, key);
    if (!value) throw new PersonalConnectorError("agent_pool_unavailable", "Agent pool unavailable", 409);
    const current = await this.candidates(JSON.parse(value) as AgentPool, catalog, input);
    const assessed = new Map<string, AgentCandidate>(candidates
      .filter(m => "observation" in m).map(m => [m.executor_id, m]));
    const lease = this.router.acquire(org, current.flatMap(member => {
      const prior = assessed.get(member.executor_id);
      if (!prior?.available || prior.installation_id !== member.installation_id) return [];
      return [{ ...member, observation: prior.observation }];
    }));
    if (!lease) throw new PersonalConnectorError("agent_pool_unavailable", "No available Agent in this pool", 409);
    const leaseKey = JSON.stringify([org, lease.member.installation_id]);
    const endLease = trackActivity(leaseKey);
    let saved: Promise<boolean> | undefined;
    const observe: ExecutorStartObserver = result => {
      const signal = result.accepted ? { kind: "accepted" } as const : startFailureSignal(result.error);
      const before = this.router.health(org, lease.member.installation_id);
      lease.finish(signal);
      if (signal && (signal.kind !== "accepted" || before.failures || before.blocked || before.retryAt)) {
        // Accounting for a start must never turn a delivered task into a retry.
        saved = this.persist(org, lease.member.installation_id, before, signal.kind !== "accepted", signal.kind === "accepted" ? undefined : signal)
          .then(() => true, error => { console.error("Agent health persistence failed", error); return false; });
        return saved;
      }
      return true;
    };
    let released: Promise<void> | undefined;
    return { member: lease.member, expectedPool: { key, value, installation_id: lease.member.installation_id, max_active: lease.member.max_active, health: this.router.health(org, lease.member.installation_id), recovery_probe: lease.member.status === "probe", executor_ids: catalog.filter(e => pinnedAgent(e) && e.installation_id === lease.member.installation_id).map(e => e.executor_type) }, observe, release: () => released ??= (async () => {
      try { lease.finish(); await saved; }
      finally { endLease(); }
    })() };
  }
}
