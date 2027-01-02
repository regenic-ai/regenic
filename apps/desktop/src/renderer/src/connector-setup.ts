import {
  connectorFieldInvalid,
  connectorFieldMissing,
  connectorFormPayload,
  initialConnectorValues,
} from "./connector-form.ts";
import { catalogInstallConfirm, matchesCatalogFieldWhen } from "./connector-install-guard.ts";
import type { ConnectorCatalogItem, ConnectorPrerequisite, ConnectorSetupStep } from "./types.ts";

export type CliPhase = "missing" | "signed_out" | "ready" | "outdated";

export type ConnectionSetupPlan =
  | { action: "install"; config: Record<string, unknown> }
  | { action: "guide"; steps: ConnectorSetupStep[] };

/** A singleton restricts installation count, independent of credential identity. */
export function canAddConnectorInstallation(kind: Pick<ConnectorCatalogItem, "singleton">, count: number): boolean {
  return !kind.singleton || count === 0;
}

/** Default config is enough when every visible required field and check already passes. */
export function connectionSetupPlan(kind: ConnectorCatalogItem): ConnectionSetupPlan {
  const values = initialConnectorValues(kind.fields);
  const visibleFields = kind.fields.filter((field) =>
    matchesCatalogFieldWhen(field.visible_when, values),
  );
  const missing = visibleFields.some((field) => connectorFieldMissing(field, values[field.key]));
  const invalid = visibleFields.some((field) => connectorFieldInvalid(field, values[field.key]));
  const blocked = (kind.prerequisites ?? [])
    .filter((item) => matchesCatalogFieldWhen(item.visible_when, values))
    .some((item) => (item.required && !item.ready) || item.phase === "wrong_target" || item.phase === "outdated");
  const needsAck = catalogInstallConfirm(kind, values) !== undefined;
  const steps = visibleSetupSteps(kind.setup_steps ?? [], values, kind.prerequisites ?? []);
  const waiting = steps.some((step) =>
    step.when_phase === "missing" || step.when_phase === "signed_out" || step.when_phase === "outdated",
  );
  if (kind.identity?.mode !== "isolated" && !missing && !invalid && !blocked && !needsAck && !waiting) {
    return { action: "install", config: connectorFormPayload(kind.fields, values) };
  }
  return { action: "guide", steps };
}

/** Install the CLI only while it is missing. Once it is installed, keep the sign-in step until login succeeds. */
export function cliPhase(items: ConnectorPrerequisite[]): CliPhase | undefined {
  const local = items.filter((item) => item.kind === "local_service" && item.phase);
  if (local.some((item) => item.phase === "missing")) return "missing";
  if (local.some((item) => item.phase === "outdated")) return "outdated";
  if (local.some((item) => item.phase === "signed_out")) return "signed_out";
  if (local.length > 0 && local.every((item) => item.phase === "ready")) return "ready";
  return undefined;
}

export function visibleSetupSteps(
  steps: ConnectorSetupStep[],
  values: Record<string, unknown>,
  phaseOrPrerequisites?: CliPhase | ConnectorPrerequisite[],
): ConnectorSetupStep[] {
  const prerequisites = Array.isArray(phaseOrPrerequisites)
    ? phaseOrPrerequisites.filter((item) => matchesCatalogFieldWhen(item.visible_when, values))
    : [];
  const fallback = Array.isArray(phaseOrPrerequisites) ? cliPhase(prerequisites) : phaseOrPrerequisites;
  return steps.filter((step) => {
    if (!matchesCatalogFieldWhen(step.visible_when, values)) return false;
    if (step.when_service) {
      const item = prerequisites.find((entry) => entry.key === step.when_service);
      if (!item || item.phase === "wrong_target") return false;
      if (!step.when_phase) {
        // A start step tied to a service stays hidden once that service is up,
        // including when it is up but still waiting for a token.
        return item.ready !== true && item.phase !== "signed_out" && item.phase !== "outdated";
      }
      return !item.phase || item.phase === step.when_phase;
    }
    const phase = fallback;
    if (step.when_phase) {
      return !phase || phase === step.when_phase;
    }
    const role = setupCommandRole(step.command);
    if (!role) return true;
    if (phase === "ready") return false;
    if (phase === "missing" || phase === "outdated") return role === "install";
    if (phase === "signed_out") return role === "login";
    return true;
  });
}

/** Version fact for a helper the connector marked outdated. Absent when the card should keep its own hint. */
export function helperVersionFact(item: {
  phase?: string;
  required_version?: string;
  found_version?: string;
}): { required: string; found: string | null } | null {
  if (item.phase !== "outdated") return null;
  const required = item.required_version?.trim() ?? "";
  if (!required) return null;
  const found = item.found_version?.trim() ?? "";
  if (!found || found === required) return { required, found: null };
  return { required, found };
}

function setupCommandRole(command: string | undefined): "install" | "login" | null {
  const text = command?.trim() ?? "";
  if (!text) return null;
  if (/\bauth login\b/.test(text)) return "login";
  if (/\b(?:npm|npx|pnpm|yarn|brew)\b/.test(text) && /\binstall\b/.test(text)) return "install";
  return null;
}

export function setupTerminalScript(steps: ConnectorSetupStep[], done: string): string | null {
  const lines = ["set -e"];
  let commands = 0;
  steps.forEach((step, index) => {
    const title = step.title.replace(/[\r\n\0]/g, " ").trim();
    if (title) lines.push(`printf '%s\\n' ${shellSingle(`${index + 1}. ${title}`)}`);
    const command = step.command?.trim();
    if (!command || /[\r\n\0]/.test(command)) return;
    lines.push(command);
    commands += 1;
  });
  if (commands === 0) return null;
  const closing = done.replace(/[\r\n\0]/g, " ").trim();
  if (closing) lines.push(`printf '%s\\n' ${shellSingle(closing)}`);
  return lines.join("\n");
}

function shellSingle(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
