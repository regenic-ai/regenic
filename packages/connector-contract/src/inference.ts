import type { ConnectorInstallation } from "./ingest";

/** Provider-normalized limits for one model. Unknown access never grants eligibility. */
export interface InferenceCapacity {
  /** Optional observed budget and rate, both in the same provider unit. */
  meter?: {
    unit: string;
    remaining: number | null;
    rate: number | null;
    per: "token" | "request";
  };
  access: "allowed" | "denied" | "unknown";
  requests: number | "unlimited" | null;
  tokens?: number | null;
}

/** Opt-in extension for executors. Ordinary message drivers need no inference API. */
export interface AgentInferenceSource {
  readonly inferenceBilling: "included" | "paid";
  inferenceCapacity(installation: ConnectorInstallation, model: string): Promise<InferenceCapacity>;
}
