import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import { MemoryConnectorRuntimeStore, SyncMetricsRegistry } from "@regenic/domain";

const T0 = "2026-09-21T00:00:00.000Z";
const T_RENEW = "2026-09-21T00:00:01.000Z";
const T_EXPIRED = "2026-09-21T00:00:32.000Z";
const LEASE_MS = 30_000;

export interface RenewMeasurement {
  streams: number;
  renew: LatencyStats;
  renewed: number;
  renewal_errors: number;
  control_renewed: number;
  control_errors: number;
}

export async function measureRenew(
  streams: number,
  options: SampleOptions,
): Promise<RenewMeasurement> {
  const renew = await measureSamples(() => renewOnce(streams), options);
  const control = await renewOnce(0);
  return {
    streams,
    renew: renew.latency,
    renewed: renew.last.renewed,
    renewal_errors: renew.last.renewal_errors,
    control_renewed: control.renewed,
    control_errors: control.renewal_errors,
  };
}

async function renewOnce(
  streams: number,
): Promise<{ renewed: number; renewal_errors: number }> {
  const store = new MemoryConnectorRuntimeStore();
  const metrics = new SyncMetricsRegistry();
  await store.createInstallation({
    id: "install-1",
    org_id: "org-1",
    connector_type: "fake",
    status: "enabled",
    config: {},
    created_at: T0,
  });
  let renewed = 0;
  let renewal_errors = 0;
  for (let index = 0; index < streams; index += 1) {
    const stream_key = `channel:C${index}`;
    const lease = await store.acquireLease({
      installation_id: "install-1",
      stream_key,
      lease_owner: "worker-a",
      now: T0,
      lease_duration_ms: LEASE_MS,
    });
    if (!lease) continue;
    const ok = await store.renewLease({
      installation_id: "install-1",
      stream_key,
      lease_owner: lease.lease_owner,
      claim_token: lease.claim_token,
      now: T_RENEW,
      lease_duration_ms: LEASE_MS,
    });
    if (ok) renewed += 1;
    const wrongOwner = await store.renewLease({
      installation_id: "install-1",
      stream_key,
      lease_owner: "worker-b",
      claim_token: lease.claim_token,
      now: T_RENEW,
      lease_duration_ms: LEASE_MS,
    });
    if (!wrongOwner) {
      renewal_errors += 1;
      metrics.record({
        name: "lease_renewal_errors",
        value: 1,
        labels: { source: "bench", status: "wrong_owner" },
      });
    }
    const expired = await store.renewLease({
      installation_id: "install-1",
      stream_key,
      lease_owner: lease.lease_owner,
      claim_token: lease.claim_token,
      now: T_EXPIRED,
      lease_duration_ms: LEASE_MS,
    });
    if (!expired) {
      renewal_errors += 1;
      metrics.record({
        name: "lease_renewal_errors",
        value: 1,
        labels: { source: "bench", status: "expired" },
      });
    }
  }
  const series = metrics.snapshot().filter((row) => row.name === "lease_renewal_errors");
  const recorded = series.reduce((sum, row) => sum + row.sum, 0);
  return { renewed, renewal_errors: Math.max(renewal_errors, recorded) };
}
