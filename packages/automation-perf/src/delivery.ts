import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import {
  WORK_DELIVERY_LEASE_MS,
  WORK_DELIVERY_MAX_ATTEMPTS,
  WORK_DELIVERY_RETRY_DELAYS_MS,
  deliveryAcked,
  deliveryClaimSend,
  deliveryRetryNow,
  deliverySendTimedOut,
  deliveryWriteBackFailed,
  enqueueWriteBack,
  isDeadLetter,
  shouldFlushDelivery,
  shouldWriteBackHandle,
} from "@regenic/domain";

const NOW = "2026-09-21T00:00:00.000Z";
const AFTER_RETRY = new Date(Date.parse(NOW) + WORK_DELIVERY_RETRY_DELAYS_MS[0]).toISOString();
const AFTER_LEASE = new Date(Date.parse(NOW) + WORK_DELIVERY_LEASE_MS + 1_000).toISOString();

export interface DeliveryMeasurement {
  items: number;
  delivery: LatencyStats;
  acked: number;
  duplicates: number;
  failed: number;
  timed_out: number;
  skipped: number;
  retried: number;
  dead: number;
}

export async function measureDelivery(
  itemCount: number,
  options: SampleOptions,
): Promise<DeliveryMeasurement> {
  const delivery = await measureSamples(() => deliverAll(itemCount), options);
  return {
    items: itemCount,
    delivery: delivery.latency,
    acked: delivery.last.acked,
    duplicates: delivery.last.duplicates,
    failed: delivery.last.failed,
    timed_out: delivery.last.timed_out,
    skipped: delivery.last.skipped,
    retried: delivery.last.retried,
    dead: delivery.last.dead,
  };
}

function deliverAll(itemCount: number): {
  acked: number;
  duplicates: number;
  failed: number;
  timed_out: number;
  skipped: number;
  retried: number;
  dead: number;
} {
  let acked = 0;
  let duplicates = 0;
  let failed = 0;
  let timed_out = 0;
  let skipped = 0;
  let retried = 0;
  let dead = 0;
  if (!shouldWriteBackHandle({ status: "completed", result: { summary: "ok", kind: "message" } }, false)) {
    skipped += itemCount;
  }
  for (let index = 0; index < itemCount; index += 1) {
    const queued = enqueueWriteBack({
      org_id: "automation-perf",
      work_item_id: `work-${index}`,
      recipe_id: "recipe-delivery",
      kind: "push",
      unit_key: `event-${index}`,
      event_id: `event-${index}`,
      payload: { summary: "ok" },
      now: NOW,
    });
    const again = enqueueWriteBack({
      org_id: queued.org_id,
      work_item_id: queued.work_item_id,
      recipe_id: queued.recipe_id,
      kind: queued.kind,
      unit_key: queued.unit_key,
      event_id: queued.event_id,
      payload: queued.payload!,
      now: NOW,
      existing: queued,
    });
    if (again.id !== queued.id) duplicates += 1;
    const outcome = index % 32 === 1
      ? "dead"
      : index % 16 === 0
        ? "timeout"
        : index % 8 === 0
          ? "fail"
          : "ack";
    if (outcome === "ack") {
      const sent = deliveryAcked(deliveryClaimSend(queued, NOW), "sent", NOW);
      if (sent.status === "acked") acked += 1;
      continue;
    }
    if (outcome === "dead") {
      if (isDeadLetter(failUntilDead(queued))) dead += 1;
      continue;
    }
    if (outcome === "fail") {
      const claimed = deliveryClaimSend(queued, NOW);
      const broken = deliveryWriteBackFailed(claimed, "send failed", NOW);
      failed += 1;
      if (shouldFlushDelivery(broken, AFTER_RETRY)) retried += 1;
      continue;
    }
    const claimed = deliveryClaimSend(queued, NOW);
    const uncertain = deliverySendTimedOut(claimed, AFTER_LEASE);
    if (uncertain.status === "uncertain") timed_out += 1;
  }
  return { acked, duplicates, failed, timed_out, skipped, retried, dead };
}

function failUntilDead(queued: ReturnType<typeof enqueueWriteBack>) {
  let current = queued;
  let atMs = Date.parse(NOW);
  for (let attempt = 0; attempt < WORK_DELIVERY_MAX_ATTEMPTS; attempt += 1) {
    const at = new Date(atMs).toISOString();
    const ready = attempt === 0 ? current : deliveryRetryNow(current, at);
    current = deliveryWriteBackFailed(deliveryClaimSend(ready, at), "send failed", at);
    atMs += WORK_DELIVERY_RETRY_DELAYS_MS[Math.min(attempt, WORK_DELIVERY_RETRY_DELAYS_MS.length - 1)] ?? 30_000;
  }
  return current;
}
