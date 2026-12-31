import type { AgentStartFailure } from "@regenic/connector-contract";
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

interface MemberState {
  starting: number;
  failures: number;
  retryAt: number;
  blocked?: "credentials" | "configuration";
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
    return { ...member, starting, status, ...(retry ? { retry_at: retry } : {}) };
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
            retry && Number.isFinite(retry) ? retry : 0,
          ));
        }
      },
    };
  }
}
