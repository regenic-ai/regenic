import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { canAddConnectorInstallation, cliPhase, connectionSetupPlan, setupTerminalScript, visibleSetupSteps } from "../src/renderer/src/connector-setup.ts";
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

  it("installs the default web connection without the CLI-only setup step", () => {
    const plan = connectionSetupPlan(kind({
      fields: [
        { key: "transport", label: "Transport", required: true, default: "web" },
      ],
      prerequisites: [
        {
          kind: "local_service",
          key: "dsh-cli",
          label: "dsh",
          required: true,
          ready: false,
          phase: "missing",
          visible_when: { field: "transport", value: "cli" },
        },
        {
          kind: "local_service",
          key: "dsh-web",
          label: "web",
          required: false,
          ready: false,
          visible_when: { field: "transport", value: "web" },
        },
      ],
      setup_steps: [
        {
          title: "Install dsh",
          command: "npm install -g @deepseek-ai/dsh@0.2.2-rc.5",
          when_service: "dsh-cli",
          when_phase: "missing",
        },
        {
          title: "Start web",
          command: "dsh web --port 3080",
          visible_when: { field: "transport", value: "web" },
        },
      ],
    }));
    assert.equal(plan.action, "install");
    if (plan.action !== "install") return;
    assert.equal(plan.config.transport, "web");
  });

  it("keeps the CLI install step when that transport is selected", () => {
    const plan = connectionSetupPlan(kind({
      fields: [
        { key: "transport", label: "Transport", required: true, default: "cli" },
      ],
      prerequisites: [
        {
          kind: "local_service",
          key: "dsh-cli",
          label: "dsh",
          required: true,
          ready: false,
          phase: "missing",
          visible_when: { field: "transport", value: "cli" },
        },
      ],
      setup_steps: [
        {
          title: "Install dsh",
          command: "npm install -g @deepseek-ai/dsh@0.2.2-rc.5",
          when_service: "dsh-cli",
          when_phase: "missing",
        },
      ],
    }));
    assert.equal(plan.action, "guide");
    if (plan.action !== "guide") return;
    assert.deepEqual(plan.steps.map((step) => step.title), ["Install dsh"]);
  });

  it("shows a port warning without suggesting a start, upgrade or token change", () => {
    const plan = connectionSetupPlan(kind({
      prerequisites: ["web", "token"].map((key) => ({
        kind: "local_service", key, label: key, required: false, ready: false, phase: "wrong_target",
      })),
      setup_steps: [
        { title: "Start", when_service: "web", command: "dsh web" },
        { title: "Update", when_service: "web", when_phase: "outdated" },
        { title: "Token", when_service: "token", when_phase: "signed_out" },
      ],
    }));
    assert.deepEqual(plan, { action: "guide", steps: [] });
  });

  it("opens the form when DSH still needs a token", () => {
    const plan = connectionSetupPlan(kind({
      fields: [
        { key: "transport", label: "Transport", required: true, default: "web" },
        { key: "token", label: "Token", required: false, secret: true },
      ],
      prerequisites: [
        { kind: "local_service", key: "dsh-cli", label: "dsh", required: false, ready: true, phase: "ready" },
        { kind: "local_service", key: "dsh-token", label: "token", required: false, ready: false, phase: "signed_out" },
      ],
      setup_steps: [
        { title: "Install dsh", command: "npm install -g @deepseek-ai/dsh@0.2.2-rc.5", when_service: "dsh-cli", when_phase: "missing" },
        { title: "Add the token", when_service: "dsh-token", when_phase: "signed_out" },
      ],
    }));
    assert.equal(plan.action, "guide");
    if (plan.action !== "guide") return;
    assert.deepEqual(plan.steps.map((step) => step.title), ["Add the token"]);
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

  it("installs the CLI when it is missing, and checks login once it is installed", () => {
    const steps = [
      { title: "Install dws", command: "npm install -g dingtalk-workspace-cli" },
      { title: "Sign in", command: "dws auth login" },
      { title: "Choose conversations" },
    ];
    const missing = visibleSetupSteps(steps, {}, "missing").map((step) => step.title);
    const signedOut = visibleSetupSteps(steps, {}, "signed_out").map((step) => step.title);
    const ready = visibleSetupSteps(steps, {}, "ready").map((step) => step.title);
    assert.deepEqual(missing, ["Install dws", "Choose conversations"]);
    assert.deepEqual(signedOut, ["Sign in", "Choose conversations"]);
    assert.deepEqual(ready, ["Choose conversations"]);
    assert.equal(cliPhase([{ kind: "local_service", key: "dws", label: "dws", required: true, ready: false, phase: "missing" }]), "missing");
    assert.equal(cliPhase([{ kind: "local_service", key: "dws", label: "dws", required: true, ready: false, phase: "signed_out" }]), "signed_out");
    assert.equal(cliPhase([{ kind: "local_service", key: "dws", label: "dws", required: true, ready: true, phase: "ready" }]), "ready");
    const declared = [
      { title: "Install dws", command: "npm install -g dingtalk-workspace-cli", when_service: "dws", when_phase: "missing" as const },
      { title: "Sign in", command: "dws auth login", when_service: "dws", when_phase: "signed_out" as const },
      { title: "Install dsh", when_service: "dsh-cli", when_phase: "missing" as const },
    ];
    const dws = (phase: "missing" | "signed_out" | "ready") => [{ kind: "local_service" as const, key: "dws", label: "dws", required: true, ready: phase === "ready", phase }];
    const dsh = (phase: "missing" | "ready") => [{ kind: "local_service" as const, key: "dsh-cli", label: "dsh", required: true, ready: phase === "ready", phase }];
    assert.deepEqual(visibleSetupSteps(declared, {}, dws("missing")).map((step) => step.title), ["Install dws"]);
    assert.deepEqual(visibleSetupSteps(declared, {}, dws("signed_out")).map((step) => step.title), ["Sign in"]);
    assert.deepEqual(visibleSetupSteps(declared, {}, dsh("missing")).map((step) => step.title), ["Install dsh"]);
    assert.deepEqual(visibleSetupSteps(declared, {}, dsh("ready")).map((step) => step.title), []);
    const start = [{
      title: "Start web",
      command: "dsh web --port 3080",
      when_service: "dsh-web",
      visible_when: { field: "transport", value: "web" },
    }];
    const web = (ready: boolean, phase?: "missing" | "signed_out" | "ready") => [{
      kind: "local_service" as const,
      key: "dsh-web",
      label: "web",
      required: false,
      ready,
      phase,
      visible_when: { field: "transport", value: "web" },
    }];
    const values = { transport: "web" };
    assert.deepEqual(visibleSetupSteps(start, values, web(false)).map((step) => step.title), ["Start web"]);
    assert.deepEqual(visibleSetupSteps(start, values, web(true, "ready")).map((step) => step.title), []);
    assert.deepEqual(visibleSetupSteps(start, values, web(false, "signed_out")).map((step) => step.title), []);
  });

  it("quotes the setup file for Terminal", () => {
    const line = appleDoScript("/tmp/regenic setup/setup.sh");
    assert.match(line, /tell application "Terminal" to do script/);
    assert.match(line, /bash '\/tmp\/regenic setup\/setup\.sh'/);
  });
});


describe("installation cardinality", () => {
  it("honors declared singleton without treating disabled rows as absent", () => {
    assert.equal(canAddConnectorInstallation({ singleton: true }, 0), true);
    assert.equal(canAddConnectorInstallation({ singleton: true }, 1), false);
    assert.equal(canAddConnectorInstallation({ singleton: false }, 2), true);
  });
});

it("offers the binding form before creating an isolated connection even with valid defaults", () => {
  assert.equal(connectionSetupPlan(kind({ identity: { mode: "isolated" } })).action, "guide");
});
