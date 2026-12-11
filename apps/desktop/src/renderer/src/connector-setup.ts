import {
  connectorFieldInvalid,
  connectorFieldMissing,
  connectorFormPayload,
  initialConnectorValues,
} from "./connector-form.ts";
import { catalogInstallConfirm, matchesCatalogFieldWhen } from "./connector-install-guard.ts";
import type { ConnectorCatalogItem, ConnectorSetupStep } from "./types.ts";

export type ConnectionSetupPlan =
  | { action: "install"; config: Record<string, unknown> }
  | { action: "guide"; steps: ConnectorSetupStep[] };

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
    .some((item) => item.required && !item.ready);
  const needsAck = catalogInstallConfirm(kind, values) !== undefined;
  const steps = (kind.setup_steps ?? []).filter((step) =>
    matchesCatalogFieldWhen(step.visible_when, values),
  );
  if (!missing && !invalid && !blocked && !needsAck) {
    return { action: "install", config: connectorFormPayload(kind.fields, values) };
  }
  return { action: "guide", steps };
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
