import type { Recipe, WorkRun } from "./work";
import type { ConnectionObservation, AgentStartFailure, ExecutorCatalogEntry } from "@regenic/connector-contract";
export { AgentStartError, type AgentStartFailure } from "@regenic/connector-contract";

/** Pool membership is explicit. An installation, never an alias, owns the load. */
export interface AgentPoolMember {
  executor_id: string;
  installation_id: string;
  max_active: number;
  draining: boolean;
}

export interface AgentPool {
  source: string;
  members: AgentPoolMember[];
}

/** Signals describe a start handshake, never a task's answer or exit status. */
export type AgentStartSignal = { kind: "accepted" } | AgentStartFailure;

/** Rules store this logical target. Runs store the concrete executor instead. */
export const agentPoolTarget = (id: string) => "agent-pool:" + id;
export const agentSourceTarget = (source: string) => "agent-source:" + source;
export function agentSourceId(target: string) {
  return target.startsWith("agent-source:") ? target.slice("agent-source:".length) : undefined;
}
export function agentPoolId(target: string) {
  return target.startsWith("agent-pool:") ? target.slice("agent-pool:".length) : undefined;
}

export function pinnedAgent(entry: ExecutorCatalogEntry): entry is ExecutorCatalogEntry & {
  installation_id: string; source: string;
} {
  return entry.kind === "local_connector" && entry.agent === true && !!entry.source && !!entry.installation_id;
}

/** A rule can choose a pool, but a retry may only use its original member. */
export function ruleAgentIds(
  pool: string,
  recipe: Recipe,
  catalog: ExecutorCatalogEntry[],
  runs: WorkRun[],
) {
  const previous = runs.filter(r => r.recipe_id === recipe.id && r.executor_config?.agent_pool_id);
  const eligible = catalog.filter(pinnedAgent).filter(entry =>
    previous.every(run => run.executor_config?.agent_pool_id === pool &&
      run.executor_type === entry.executor_type && run.executor_config.agent_pool_installation_id === entry.installation_id) &&
    entry.fields.every(field => {
      if (!field.required || field.key === "prompt" || field.key === "instruction") return true;
      const value = recipe.executor_config[field.key];
      return typeof value === "string" && value.trim();
    }));
  return new Set(eligible.map(entry => entry.executor_type));
}

export interface AgentHealth {
  failures: number;
  retryAt: number;
  exhausted?: string[];
  blocked?: "credentials" | "configuration";
  /** Durable owner token for an account observation in progress. */
  checking?: string;
}

interface MemberState extends AgentHealth {
  starting: number;
  last: number;
  revision: number;
}

export interface AgentCandidate extends AgentPoolMember {
  active: number;
  available: boolean;
  recovery_pending?: boolean;
  blocking_runs?: Array<{ run_id: string; work_item_id: string; run_version: number;
    start_state: "pending" | "uncertain" | "submitted" | "running"; can_resolve: boolean; can_recover: boolean }>;
  observation?: ConnectionObservation;
}

// A quota for a model or another operation is informational unless the driver
// explicitly declares it a limit on every Agent start on this installation.
function capacity(member: AgentCandidate, starting: number, now: number, previous: string[] = []) {
  const observation = member.observation;
  const windows = observation?.quotas?.filter(q => q.scope === "agent_start" && !q.unlimited) ?? [];
  const empty = windows.filter(q => q.remaining != null ? q.remaining === 0 : q.remaining_percent === 0);
  const restored = new Set(observation?.quotas?.filter(q => q.scope === "agent_start" &&
    (q.unlimited || (q.remaining ?? q.remaining_percent ?? 0) > 0)).map(q => q.kind));
  const exhausted = [...new Set([...previous.filter(kind => !restored.has(kind)), ...empty.map(q => q.kind)])].sort();
  const reset = empty.map(q => Date.parse(q.reset_at ?? ""));
  const retry = Date.parse(observation?.agent_retry_at ?? "");
  const remaining = windows.flatMap(q => q.remaining != null && q.limit && q.limit > 0
    ? [q.remaining / q.limit] : q.remaining_percent != null ? [q.remaining_percent / 100] : []);
  return {
    unauthorized: observation?.authorization === "unauthenticated",
    limited: retry > now ? retry : 0,
    exhausted,
    reset: reset.length && reset.every(t => t > now) ? Math.max(...reset) : 0,
    reserved: windows.some(q => q.unit === "requests" && q.remaining != null && q.remaining <= starting),
    fraction: remaining.length ? Math.min(1, ...remaining) : undefined,
  };
}

/** One host owns pending starts. Durable active runs are supplied by the work store. */
/** Jittered backoff shared by local and concurrently merged start failures. */
export function agentPoolRetryDelay(failures: number, random: number): number {
  const delay = Math.min(300_000, 5000 * 2 ** Math.min(6, failures - 1));
  return Math.ceil(delay * (0.5 + random / 2));
}

export class AgentPoolRouter {
  private readonly states = new Map<string, MemberState>();
  private turn = 0;

  constructor(private readonly now = Date.now, private readonly random = Math.random) {}

  private key(org: string, installation: string) {
    return JSON.stringify([org, installation]);
  }

  // Process-local starts and tie-breaking order never survive a restart.
  restore(org: string, installation: string, health: AgentHealth) {
    const key = this.key(org, installation);
    if (this.states.has(key)) return;
    const { failures, retryAt, blocked, checking } = health;
    if (health.exhausted !== undefined && (!Array.isArray(health.exhausted) ||
        !health.exhausted.every(k => typeof k === "string" && /^[a-zA-Z0-9_.-]{1,80}$/.test(k)))) {
      throw new Error("Invalid Agent quota snapshot");
    }
    if (!Number.isSafeInteger(failures) || failures < 0 || !Number.isSafeInteger(retryAt) ||
        retryAt < 0 || (blocked !== undefined && blocked !== "configuration" && blocked !== "credentials") ||
        (checking !== undefined && (typeof checking !== "string" || !/^[a-f0-9-]{36}$/.test(checking)))) {
      throw new Error("Invalid Agent health snapshot");
    }
    this.states.set(key, { failures, retryAt, blocked, checking, exhausted: health.exhausted, last: 0, starting: 0, revision: 0 });
  }

  /** Refresh persisted state only when no local start is in flight. */
  reload(org: string, installation: string, health: AgentHealth, revision: number): boolean {
    const key = this.key(org, installation);
    const current = this.states.get(key);
    if ((current?.starting ?? 0) > 0 || (current?.revision ?? 0) !== revision) return false;
    const checked = new AgentPoolRouter();
    checked.restore(org, installation, health);
    const next = checked.health(org, installation);
    if (JSON.stringify(next) === JSON.stringify(this.health(org, installation))) return true;
    this.states.set(key, { ...next, starting: 0, last: current?.last ?? 0, revision: revision + 1 });
    return true;
  }

  health(org: string, installation: string): AgentHealth {
    const state = this.states.get(this.key(org, installation));
    return { failures: state?.failures ?? 0, retryAt: state?.retryAt ?? 0, blocked: state?.blocked,
      ...(state?.checking ? { checking: state.checking } : {}), ...(state?.exhausted?.length ? { exhausted: [...state.exhausted] } : {}) };
  }

  revision(org: string, installation: string) {
    return this.states.get(this.key(org, installation))?.revision ?? 0;
  }

  hasPendingStart(org: string, installation: string) {
    return (this.states.get(this.key(org, installation))?.starting ?? 0) > 0;
  }

  reset(org: string, installation: string) {
    const state = this.states.get(this.key(org, installation));
    if (state && !state.starting && !state.checking) this.states.set(this.key(org, installation), {
      starting: 0, failures: 0, retryAt: 0, last: 0, revision: state.revision + 1,
    });
    return !state?.starting && !state?.checking;
  }

  /** Retain explicit denials across an inconclusive read. A preview never commits evidence. */
  observe(org: string, member: AgentCandidate) {
    const key = this.key(org, member.installation_id);
    const state: MemberState = this.states.get(key) ??
      { starting: 0, failures: 0, retryAt: 0, last: 0, revision: 0 };
    const account = capacity(member, 0, this.now(), state.exhausted);
    const blocked = account.unauthorized && !state.blocked ? "credentials" : state.blocked;
    // Replenishment permits one trial. Keep that gate across restarts until a start succeeds.
    const replenished = !!state.exhausted?.length && !account.exhausted.length;
    const retryAt = Math.max(state.retryAt, account.limited, replenished ? this.now() : 0);
    const { exhausted } = account;
    if (blocked === state.blocked && retryAt === state.retryAt && exhausted.join() === (state.exhausted ?? []).join()) return false;
    Object.assign(state, { blocked, retryAt, exhausted });
    state.revision++;
    this.states.set(key, state);
    return true;
  }

  inspect(org: string, member: AgentCandidate) {
    const state = this.states.get(this.key(org, member.installation_id));
    const starting = state?.starting ?? 0;
    const load = member.active + starting;
    const now = this.now();
    const account = capacity(member, starting, now, state?.exhausted);
    const retry = Math.max(state?.retryAt ?? 0, account.limited);
    const credentials = state?.blocked === "credentials";
    const trial = !!(retry || credentials || state?.exhausted?.length);
    const status = !member.available ? "unavailable" : member.draining ? "draining" : state?.checking ? "busy"
      : state?.blocked === "configuration" ? "configuration"
      : account.unauthorized || (credentials && (member.observation?.authorization !== "authenticated" ||
        (state?.retryAt ?? 0) > now)) ? "credentials"
      : account.limited ? "rate_limited" : retry > now ? "cooldown"
      : account.exhausted.length ? "exhausted"
      : member.recovery_pending || load >= member.max_active || account.reserved || (trial && starting) ? "busy"
      : trial ? "probe" : "ready";
    const deadline = status === "exhausted" ? account.reset : retry;
    return { ...member, starting, status, failures: state?.failures ?? 0,
      ...(state?.checking ? { observation_pending: true, observation_guard: state.checking } : {}),
      ...(account.fraction !== undefined ? { remaining_fraction: account.fraction } : {}),
      ...(deadline ? { retry_at: deadline } : {}) };
  }

  shouldObserve(org: string, member: AgentCandidate) {
    const { status, retry_at } = this.inspect(org, member);
    return status === "ready" || status === "probe" || status === "exhausted" ||
      (status === "credentials" && (!retry_at || retry_at <= this.now()));
  }

  preview(org: string, candidates: AgentCandidate[]) {
    const members = candidates.map(m => this.inspect(org, m));
    const choices = members.filter(m => m.status === "ready" || m.status === "probe").map(view => ({
      view, load: (view.active + view.starting) / view.max_active,
      last: this.states.get(this.key(org, view.installation_id))?.last ?? 0,
    }));
    // Only compare headroom when every tied member reports a comparable ratio.
    const lowest = Math.min(...choices.map(c => c.load));
    const tied = choices.filter(c => c.load === lowest);
    const compareQuota = tied.every(c => c.view.remaining_fraction !== undefined && c.view.status !== "probe");
    tied.sort((a, b) => (compareQuota ? b.view.remaining_fraction! - a.view.remaining_fraction! : 0)
      || a.last - b.last);
    return { members, selected_executor_id: tied[0]?.view.executor_id ?? null };
  }

  acquire(org: string, candidates: AgentCandidate[]) {
    const { members, selected_executor_id } = this.preview(org, candidates);
    const view = members.find(m => m.executor_id === selected_executor_id);
    if (!view) return;
    const key = this.key(org, view.installation_id);
    const state: MemberState = this.states.get(key) ??
      { starting: 0, failures: 0, retryAt: 0, last: 0, revision: 0 };
    this.states.set(key, state);
    state.starting++;
    state.last = ++this.turn;
    const probe = view.status === "probe";
    const retryAt = state.retryAt;
    const revision = state.revision;
    let finished = false;
    return {
      member: view,
      finish: (signal?: AgentStartSignal) => {
        if (finished) return;
        finished = true;
        state.starting--;
        if (!signal) return;
        // A success observed before a newer fault cannot heal that fault.
        if (signal.kind === "accepted" && state.revision !== revision) return;
        if (probe && signal.kind === "accepted" && state.blocked === "credentials") state.blocked = undefined;
        if (signal.kind !== "accepted") state.revision++;
        if (signal.kind === "credentials" || signal.kind === "configuration") {
          if (state.blocked !== "configuration" || signal.kind === "configuration") state.blocked = signal.kind;
          state.retryAt = signal.kind === "credentials" ? Math.max(state.retryAt, this.now() + 30_000) : 0;
        } else if (signal.kind === "accepted") {
          if ((probe && state.retryAt === retryAt) || !state.retryAt) state.retryAt = state.failures = 0;
        } else {
          if (state.blocked === "configuration") return;
          state.failures++;
          if (signal.kind === "transient" && !probe && state.failures < 2) return;
          const retry = signal.kind === "throttled" ? signal.retry_after_ms : undefined;
          state.retryAt = Math.max(state.retryAt, this.now() + Math.max(
            agentPoolRetryDelay(state.failures, this.random()),
            retry && Number.isFinite(retry) ? Math.min(8.64e15 - this.now(), Math.ceil(retry)) : 0,
          ));
        }
      },
    };
  }
}

/** Validate the member selected for an atomic work reservation. */
export function validAgentPoolReservation(input: import("./work").WorkRunStartClaim): boolean {
  const expected = input.expected_agent_pool;
  if (!expected) return true;
  if (!expected.key.startsWith("agent_pool_v1:") || !Number.isSafeInteger(expected.max_active) || expected.max_active < 1 ||
      !expected.executor_ids.includes(input.run.executor_type) ||
      input.run.executor_config?.agent_pool_installation_id !== expected.installation_id ||
      input.run.executor_config?.agent_pool_id !== expected.key.slice("agent_pool_v1:".length) ||
      (input.run.executor_config?.agent_pool_probe === true) !== (expected.recovery_probe === true)) return false;
  try {
    const pool: AgentPool = JSON.parse(expected.value);
    return Array.isArray(pool.members) && pool.members.some(member =>
      member.executor_id === input.run.executor_type && member.installation_id === expected.installation_id &&
      member.max_active === expected.max_active && member.draining === false);
  } catch { return false; }
}

/** Fail closed on persisted isolation until an explicitly selected recovery trial. */
export function agentHealthAllowsReservation(raw: string | null, probe: boolean, now: number): boolean {
  if (!raw) return true;
  try {
    const router = new AgentPoolRouter();
    router.restore("org", "installation", JSON.parse(raw));
    const health = router.health("org", "installation");
    if (health.checking || health.blocked === "configuration" || health.exhausted?.length) return false;
    if (health.retryAt > now) return false;
    return !health.blocked && !health.retryAt || probe;
  } catch { return false; }
}

/** Compare the durable health observed during selection with the reservation snapshot. */
export function agentHealthMatches(raw: string | null, expected: AgentHealth | undefined): boolean {
  if (!expected) return true;
  try {
    const persisted = new AgentPoolRouter();
    const selected = new AgentPoolRouter();
    persisted.restore("org", "installation", raw ? JSON.parse(raw) : { failures: 0, retryAt: 0 });
    selected.restore("org", "installation", expected);
    return JSON.stringify(persisted.health("org", "installation")) === JSON.stringify(selected.health("org", "installation"));
  } catch { return false; }
}
