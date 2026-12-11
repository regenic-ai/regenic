import { measureIngest, type IngestMeasurement } from "./ingest";
import type { SampleOptions } from "@regenic/bench-kit";

export interface ThrottledMeasurement extends IngestMeasurement {
  throttle_every: number;
}

export async function measureThrottled(
  streams: number,
  options: SampleOptions & {
    recordsPerPage: number;
    pagesPerStream: number;
    throttleEvery?: number;
  },
): Promise<ThrottledMeasurement> {
  const throttleEvery = options.throttleEvery ?? 4;
  const ingest = await measureIngest(streams, { ...options, throttleEvery });
  return { ...ingest, throttle_every: throttleEvery };
}
