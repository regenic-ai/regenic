import type { InferenceCapacity } from "@regenic/connector-contract";
import {
  previewInference, withDeadline,
  type InferenceDemand, type InferenceOption,
} from "@regenic/domain";
import { PersonalConnectorError } from "./personal-errors";

interface PreviewInput extends InferenceDemand {
  ids: string[];
  model: string;
  pin?: string;
  allow_paid?: boolean;
  allow_unknown?: boolean;
}

function validate(value: unknown): asserts value is PreviewInput {
  const input = value as Partial<PreviewInput> | null;
  const integer = (n: unknown, min = 1) => typeof n === "number" && Number.isSafeInteger(n) && n >= min;
  if (!input || !Array.isArray(input.ids) || !input.ids.length || input.ids.length > 8 ||
      input.ids.some(id => typeof id !== "string" || !id || id.length > 512) ||
      new Set(input.ids).size !== input.ids.length ||
      (input.pin !== undefined && !input.ids.includes(input.pin)) ||
      typeof input.model !== "string" || !input.model.trim() || input.model.length > 200 ||
      !integer(input.requests) || !integer(input.tokens) ||
      (input.cost !== undefined && !integer(input.cost)) ||
      (input.budget !== undefined && !integer(input.budget, 0)) ||
      (input.reserved !== undefined && !integer(input.reserved, 0)) ||
      [input.allow_paid, input.allow_unknown].some(v => v !== undefined && typeof v !== "boolean")) {
    throw new PersonalConnectorError("invalid_config", "Invalid inference scenario", 400);
  }
}

export interface Resource {
  id: string;
  label: string;
  kind: "agent" | "api";
  billing: InferenceOption["billing"];
  read(model: string): Promise<InferenceCapacity>;
}

const unknown: InferenceCapacity = { access: "unknown", requests: null };

export async function runInferencePreview(
  org: string,
  body: unknown,
  resolve: (ids: ReadonlySet<string>) => Promise<Resource[]>,
) {
  validate(body);
  const ids = body.pin ? [body.pin] : body.ids;
  const resources = await resolve(new Set(ids));
  const selected = ids.map(id => {
    const matches = resources.filter(item => item.id === id);
    if (matches.length !== 1) {
      throw new PersonalConnectorError("not_found", "Inference resource unavailable", 404);
    }
    return matches[0];
  });
  const options = await Promise.all(selected.map(async item => {
    const { id, billing, read } = item;
    let capacity = unknown;
    try {
      const sample = await withDeadline(read(body.model.trim()), 12_000, "Inference preview");
      const count = (n: unknown) => n === null || (typeof n === "number" && Number.isSafeInteger(n) && n >= 0);
      const meter = sample.meter;
      const amount = (v: unknown) => v === null || (typeof v === "number" && Number.isFinite(v) && v >= 0 && v < 1e12);
      if (meter !== undefined && (!meter || typeof meter.unit !== "string" ||
          !/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/.test(meter.unit) ||
          !amount(meter.remaining) || !amount(meter.rate) ||
          (meter.per !== "request" && meter.per !== "token"))) return { id, billing, capacity: unknown };
      if (["allowed", "denied", "unknown"].includes(sample.access) &&
          (sample.requests === "unlimited" || count(sample.requests)) &&
          (sample.tokens === undefined || count(sample.tokens))) capacity = sample;
    } catch {
      // A failed probe must not disclose provider errors or grant access.
    }
    return { id, billing, capacity };
  }));
  return previewInference({
    org_id: org, pinned_account_id: body.pin, allow_paid: body.allow_paid, allow_unknown: body.allow_unknown,
  }, body, options);
}
