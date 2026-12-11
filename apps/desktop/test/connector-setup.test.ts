import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { connectionSetupPlan, setupTerminalScript } from "../src/renderer/src/connector-setup.ts";
import { appleDoScript } from "../src/shared/terminal-script.ts";
import type { ConnectorCatalogItem } from "../src/renderer/src/types.ts";

function kind(patch: Partial<ConnectorCatalogItem>): ConnectorCatalogItem {
  return {
    connector_type: "sample",
    source: "sample",
    title: "Sample",
    description: "",
    fields: [],
    prerequisites: [],
    setup_steps: [],
    unit_kinds: [],
    docs: [],
    ...patch,
  } as ConnectorCatalogItem;
}

describe("connection setup", () => {
  it("installs with defaults when required checks already pass", () => {
    const plan = connectionSetupPlan(kind({
      fields: [
        { key: "transport", label: "Transport", required: true, default: "web" },
        { key: "base_url", label: "Address", required: false, default: "http://127.0.0.1:3080" },
        { key: "session_id", label: "Session", required: false },
      ],
      prerequisites: [
        { kind: "local_service", key: "dsh-web", label: "dsh web", required: false, ready: false },
      ],
      setup_steps: [{ title: "Start", command: "dsh web --port 3080" }],
    }));
    assert.equal(plan.action, "install");
    if (plan.action !== "install") return;
    assert.equal(plan.config.transport, "web");
    assert.equal(plan.config.base_url, "http://127.0.0.1:3080");
    assert.equal("session_id" in plan.config, false);
  });

  it("guides with the setup commands when a required check is not ready", () => {
    const plan = connectionSetupPlan(kind({
      fields: [
        { key: "selection", label: "Selection", required: true, default: "recent" },
      ],
      prerequisites: [
        { kind: "local_service", key: "lark-cli", label: "lark-cli", required: true, ready: false },
      ],
      setup_steps: [
        { title: "Install", command: "npx @larksuite/cli@latest install" },
        { title: "Sign in", command: "lark-cli auth login --recommend" },
      ],
    }));
    assert.equal(plan.action, "guide");
    if (plan.action !== "guide") return;
    const script = setupTerminalScript(plan.steps, "Return to Regenic.");
    assert.match(script ?? "", /npx @larksuite\/cli@latest install/);
    assert.match(script ?? "", /lark-cli auth login --recommend/);
    assert.match(script ?? "", /Return to Regenic/);
  });

  it("asks for the form when a required field has no default and there is no command", () => {
    const plan = connectionSetupPlan(kind({
      fields: [{ key: "base_url", label: "Address", required: true }],
      setup_steps: [{ title: "Enter the address" }],
    }));
    assert.equal(plan.action, "guide");
    if (plan.action !== "guide") return;
    assert.equal(setupTerminalScript(plan.steps, "done"), null);
  });

  it("does not install when the default values need an acknowledgement", () => {
    const plan = connectionSetupPlan(kind({
      fields: [{ key: "selection", label: "Selection", required: true, default: "all" }],
      install_confirm: { when: { field: "selection", value: "all" }, warning: "wide", ack: "I know" },
    }));
    assert.equal(plan.action, "guide");
  });

  it("quotes the setup file for Terminal", () => {
    const line = appleDoScript("/tmp/regenic setup/setup.sh");
    assert.match(line, /tell application "Terminal" to do script/);
    assert.match(line, /bash '\/tmp\/regenic setup\/setup\.sh'/);
  });
});
