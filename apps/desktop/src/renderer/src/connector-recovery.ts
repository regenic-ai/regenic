import type { ConnectorAnomaly } from "./connector-anomalies.ts";

export type StreamRelease = {
  installationId: string;
  streamKey: string;
  detail: string | null;
};

/** Streams the operator can stop. Does not choose banner copy or read the engine. */
export function releasableStreams(
  anomalies: readonly ConnectorAnomaly[],
): StreamRelease[] {
  const releases: StreamRelease[] = [];
  const seen = new Set<string>();
  for (const anomaly of anomalies) {
    if (anomaly.kind !== "resource_gone" || !anomaly.streamKey || !anomaly.installationId) {
      continue;
    }
    const key = `${anomaly.installationId}|${anomaly.streamKey}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    releases.push({
      installationId: anomaly.installationId,
      streamKey: anomaly.streamKey,
      detail: anomaly.detail,
    });
  }
  return releases;
}
