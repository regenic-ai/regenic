import type { Recipe, WorkRun } from "./work";
import type { AgentStartFailure, ExecutorCatalogEntry } from "@regenic/connector-contract";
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
  blocked?: "credentials" | "configuration";
}

interface MemberState extends AgentHealth {
  starting: number;
  last: number;
}

export interface AgentCandidate extends AgentPoolMember {
  active: number;
  available: boolean;
}

/** One host owns pending starts. Durable active runs are supplied by the work store. */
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
    const { failures, retryAt, blocked } = health;
    if (!Number.isSafeInteger(failures) || failures < 0 || !Number.isSafeInteger(retryAt) ||
        retryAt < 0 || (blocked !== undefined && blocked !== "configuration" && blocked !== "credentials")) {
      throw new Error("Invalid Agent health snapshot");
    }
    this.states.set(key, { failures, retryAt, blocked, last: 0, starting: 0 });
  }

  health(org: string, installation: string): AgentHealth {
    const state = this.states.get(this.key(org, installation));
    return { failures: state?.failures ?? 0, retryAt: state?.retryAt ?? 0, blocked: state?.blocked };
  }

  reset(org: string, installation: string) {
    const state = this.states.get(this.key(org, installation));
    if (state && !state.starting) this.states.delete(this.key(org, installation));
    return !state?.starting;
  }

  inspect(org: string, member: AgentCandidate) {
    const state = this.states.get(this.key(org, member.installation_id));
    const starting = state?.starting ?? 0;
    const load = member.active + starting;
    const retry = state?.retryAt ?? 0;
    const status = !member.available ? "unavailable" : member.draining ? "draining"
      : state?.blocked ? state.blocked : retry > this.now() ? "cooldown"
      : load >= member.max_active || (retry && starting) ? "busy"
      : retry ? "probe" : "ready";
    return { ...member, starting, status, failures: state?.failures ?? 0, ...(retry ? { retry_at: retry } : {}) };
  }

  acquire(org: string, candidates: AgentCandidate[]) {
    const choices = candidates.map(member => {
      const key = this.key(org, member.installation_id);
      const state = this.states.get(key) ??
        { starting: 0, failures: 0, retryAt: 0, last: 0 };
      const view = this.inspect(org, member);
      return { key, state, view, load: (view.active + view.starting) / view.max_active };
    }).filter(({ view }) => view.status === "ready" || view.status === "probe");
    choices.sort((a, b) => a.load - b.load || a.state.last - b.state.last);
    const choice = choices[0];
    if (!choice) return;
    const { state, key, view } = choice;
    this.states.set(key, state);
    state.starting++;
    state.last = ++this.turn;
    const probe = view.status === "probe";
    let finished = false;
    return {
      member: view,
      finish: (signal?: AgentStartSignal) => {
        if (finished) return;
        finished = true;
        state.starting--;
        if (!signal || state.blocked) return;
        if (signal.kind === "credentials" || signal.kind === "configuration") {
          state.blocked = signal.kind;
          state.retryAt = 0;
        } else if (signal.kind === "accepted") {
          if (probe || !state.retryAt) state.retryAt = state.failures = 0;
        } else {
          state.failures++;
          if (signal.kind === "transient" && state.failures < 2) return;
          const delay = Math.min(300_000, 5000 * 2 ** Math.min(6, state.failures - 1));
          const retry = signal.kind === "throttled" ? signal.retry_after_ms : undefined;
          state.retryAt = Math.max(state.retryAt, this.now() + Math.max(
            Math.ceil(delay * (0.5 + this.random() / 2)),
            retry && Number.isFinite(retry) ? Math.min(8.64e15 - this.now(), Math.ceil(retry)) : 0,
          ));
        }
      },
    };
  }
}
