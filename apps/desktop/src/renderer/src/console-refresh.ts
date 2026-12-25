import type { PersonalEngineView } from "./types";

/**
 * Coalesces overlapping refreshes. A caller that arrives mid-flight waits until
 * the current pass and the follow-up it requested have both finished.
 */
export function createRefreshJoin(): {
  requestAgain(): void;
  beginPass(): void;
  passRequested(): boolean;
  run(work: () => Promise<void>): Promise<void>;
} {
  let inFlight = false;
  let again = false;
  let tail: Promise<void> = Promise.resolve();

  const join = {
    requestAgain() {
      again = true;
    },
    beginPass() {
      again = false;
    },
    passRequested() {
      return again;
    },
    run(work: () => Promise<void>): Promise<void> {
      if (inFlight) {
        again = true;
        return tail.then(() => (again && !inFlight ? join.run(work) : undefined));
      }
      const job = (async () => {
        inFlight = true;
        try {
          await work();
        } finally {
          inFlight = false;
        }
      })();
      tail = job.then(() => undefined, () => undefined);
      return job;
    },
  };
  return join;
}

export function engineRevision(
  engine: PersonalEngineView | null,
  detailed: boolean,
): string {
  if (!engine) {
    return "";
  }
  const installs = engine.installations
    .map(
      (item) =>
        `${item.id}:${item.status}:${item.last_attempt?.status ?? ""}:${item.last_hard_failure?.id ?? ""}:${item.last_push_at ?? ""}:${item.last_checked_at ?? ""}:${item.label}:${item.channel_label ?? ""}:${item.sync?.discovered ?? ""}:${item.sync?.bootstrap_pending ?? ""}:${item.sync?.steady ?? ""}:${item.sync?.catalog_complete ? 1 : 0}:${item.sync?.catalog_scanning ? 1 : 0}`,
    )
    .join(",");
  const catalog = (engine.catalog ?? [])
    .map((item) =>
      [
        item.connector_type,
        item.installed ? 1 : 0,
        item.setup_ready ? 1 : 0,
        item.title,
        item.credential_hint,
        (item.setup_steps ?? []).map((step) => step.title).join("/"),
        (item.fields ?? []).map((field) => field.label).join("/"),
        (item.prerequisites ?? []).map((row) =>
          [row.label, row.hint, row.ready, row.phase, row.required_version, row.found_version].join(":"),
        ).join("/"),
      ].join(":"),
    )
    .join(",");
  const executors = (engine.executor_installations ?? [])
    .map((item) => `${item.id}:${item.label}:${item.detail ?? ""}`)
    .join(",");
  const executorCatalog = (engine.executor_catalog ?? [])
    .map((item) =>
      (item.fields ?? [])
        .flatMap((field) => (field.options ?? []).map((option) => option.label))
        .join("/"),
    )
    .join(",");
  const readiness = engine.sync_readiness
    ? `${engine.sync_readiness.freshness_ms ?? ""}:${engine.sync_readiness.eta?.low_ms ?? ""}:${engine.sync_readiness.eta?.high_ms ?? ""}:${engine.sync_readiness.throttle_reason ?? ""}`
    : "";
  const syncRuns = (engine.sync_runs ?? [])
    .map(
      (run) =>
        `${run.id}:${run.status}:${run.completed_work}:${run.failed_work}:${run.total_work}:${run.accepted_count}:${run.last_error ?? ""}`,
    )
    .join(",");
  return `${engine.kernel}|${engine.inbox_count}|${engine.inbox_hidden_count ?? 0}|${engine.pull?.phase ?? ""}|${engine.pull?.catching_up_count ?? 0}|${engine.pull?.last_error ?? ""}|${engine.pull?.last_error_hint ?? ""}|${engine.pull?.network?.kind ?? ""}|${pullStreamRevision(engine)}|${installs}|${catalog}|${executors}|${executorCatalog}|${readiness}|${syncRuns}${
    detailed ? `|${engine.pull?.last_tick_at ?? ""}` : ""
  }`;
}

function pullStreamRevision(engine: PersonalEngineView): string {
  return (engine.pull?.streams ?? [])
    .map(
      (item) =>
        `${item.thread_id ?? item.stream_key}:${item.phase}:${item.work ?? ""}:${item.label ?? ""}`,
    )
    .join(",");
}
