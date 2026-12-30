import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  appPurpose,
  connectionReady,
  directSetupType,
  fixKind,
  canRestartPluginKernel,
  friendlyActionError,
  hasMarketUpdate,
  marketUpdateVisible,
  historyReleases,
  installedMarketDescription,
  catalogRecheckDelay,
  nextCatalogRecheckWait,
  CATALOG_RECHECK_RETRY_MS,
  sameMarketPlugin,
  CatalogLoad,
  catalogReloadWaits,
  marketListNotice,
  staleMarketNames,
  isAdded,
  isDevLinked,
  latestReleaseSummary,
  localizedAppList,
  localizedAppText,
  pickSetupFields,
  primaryAction,
  applyOutcomeMessageKey,
  installNotLiveOutcome,
  pluginApplyStatusKey,
  shouldRestartAfterAdd,
  showAppInTab,
  waitUntil,
} from "../src/renderer/src/plugin-market-ui.ts";

describe("market updates", () => {
  it("marks a saved official list as not the current npm result", () => {
    assert.equal(marketListNotice("live"), null);
    assert.equal(marketListNotice("seed", false, true), null);
    const load = new CatalogLoad();
    const first = load.begin();
    assert.equal(catalogReloadWaits(true), true);
    const second = load.begin();
    assert.equal(load.isCurrent(first), false);
    assert.equal(catalogReloadWaits(true), true);
    assert.equal(load.isCurrent(second), true);
    load.retire();
    assert.equal(load.isCurrent(second), false);
    assert.equal(marketListNotice("cached"), "stale");
    assert.equal(marketListNotice("seed"), "stale");
    assert.equal(marketListNotice("mixed"), "partial");
    assert.equal(marketListNotice(undefined, true), "unavailable");
    assert.equal(staleMarketNames(
      [{ id: "@regenic-ai/cursor-connector", name: "Cursor" }],
      ["@regenic-ai/cursor-connector", "@regenicapi/missing"],
      "、",
    ), "Cursor、@regenicapi/missing");
  });

  it("keeps a newer catalog release visible", () => {
    assert.equal(hasMarketUpdate({
      added: true,
      catalogVersion: "0.1.3",
      installedVersion: "0.1.2",
    }), true);
  });

  it("hides the update after it is staged, before the recorded version catches up", () => {
    assert.equal(hasMarketUpdate({
      added: true,
      catalogVersion: "0.1.3",
      installedVersion: "0.1.2",
      stagedVersion: "0.1.3",
    }), false);
  });

  it("keeps the running version in history when the catalog list is behind", () => {
    assert.deepEqual(
      historyReleases(
        [{ version: "1.0.0" }],
        "1.1.0",
        { version: "1.1.0" },
      ).map((release) => release.version),
      ["1.1.0", "1.0.0"],
    );
    assert.deepEqual(
      historyReleases(
        [{ version: "1.1.0" }, { version: "1.0.0" }],
        "1.1.0",
        { version: "1.1.0" },
      ).map((release) => release.version),
      ["1.1.0", "1.0.0"],
    );
  });

  it("keeps a linked checkout off the registry update and shows commits on that checkout", () => {
    assert.equal(marketUpdateVisible({
      source: { type: "directory", mode: "link" },
      added: true,
      catalogVersion: "0.2.0",
      installedVersion: "0.1.0",
    }), false);
    assert.equal(marketUpdateVisible({
      source: { type: "directory", mode: "link" },
      added: true,
      catalogVersion: "0.1.0",
      installedVersion: "0.1.0",
      behind: 2,
    }), true);
    assert.equal(marketUpdateVisible({
      source: { type: "directory" },
      added: true,
      catalogVersion: "0.1.0",
      installedVersion: "0.1.0",
      behind: 2,
      stagedVersion: "0.1.1",
    }), false);
    assert.equal(marketUpdateVisible({
      source: { type: "npm", mode: "copy" },
      added: true,
      catalogVersion: "0.2.0",
      installedVersion: "0.1.0",
    }), true);
  });

  it("does not offer an update for an app that is not added", () => {
    assert.equal(hasMarketUpdate({
      added: false,
      catalogVersion: "0.1.3",
      installedVersion: "0.1.0",
    }), false);
  });

  it("treats a package name and its extension id as the same app", () => {
    assert.equal(sameMarketPlugin(
      { id: "@regenic-ai/regenic-agent", aliases: ["regenic.agent"] },
      { id: "regenic.agent" },
    ), true);
    assert.equal(sameMarketPlugin(
      { id: "@regenic-ai/regenic-agent", aliases: ["regenic.agent"] },
      { id: "@regenicapi/regenic-agent", aliases: ["@regenic-ai/regenic-agent"] },
    ), true);
    assert.equal(sameMarketPlugin(
      { id: "@regenic-ai/regenic-agent", aliases: ["regenic.agent"] },
      { id: "@regenicapi/other" },
    ), false);
    assert.equal(sameMarketPlugin(
      { id: "@regenic-ai/regenic-agent" },
      { id: "regenic.agent" },
    ), false);
  });

  it("rereads the catalog when the kernel says the registry check is due", () => {
    const at = 1_700_000_000_000;
    assert.equal(catalogRecheckDelay(at, at - 90_000), 90_000);
    assert.equal(catalogRecheckDelay(at, at), 0);
    assert.equal(catalogRecheckDelay(at, at + 1), 0);
    assert.equal(catalogRecheckDelay(undefined, at), null);
    assert.equal(nextCatalogRecheckWait(at, at - 90_000), 90_000);
    assert.equal(nextCatalogRecheckWait(at, at + 1), CATALOG_RECHECK_RETRY_MS);
    assert.equal(nextCatalogRecheckWait(undefined, at), null);
  });

  it("shows the installed package summary when the market row is not attached", () => {
    assert.equal(installedMarketDescription({
      summaries: { zh: "交代任务，并在个人工作区查看进展。" },
      description: "A personal agent app",
    }, "zh"), "交代任务，并在个人工作区查看进展。");
    assert.equal(installedMarketDescription({
      description: "A personal agent app",
    }, "zh"), "A personal agent app");
    assert.equal(installedMarketDescription(null, "zh"), "");
  });
});

describe("appPurpose", () => {
  it("uses the publisher-declared purpose without inspecting app copy", () => {
    assert.equal(appPurpose({ purpose: "chat" }), "chat");
    assert.equal(appPurpose({ purpose: "board" }), "board");
    assert.equal(appPurpose({ purpose: "tasks" }), "tasks");
    assert.equal(appPurpose({}), "tools");
  });
});

describe("connection readiness", () => {
  it("supports apps that require any, all, or no connector types", () => {
    assert.equal(connectionReady({ mode: "none", connectorTypes: [], installedTypes: [] }), true);
    assert.equal(connectionReady({
      mode: "any",
      connectorTypes: ["inbound", "outbound"],
      installedTypes: ["outbound"],
    }), true);
    assert.equal(connectionReady({
      mode: "all",
      connectorTypes: ["inbound", "outbound"],
      installedTypes: ["outbound"],
    }), false);
  });

  it("does not choose an arbitrary driver for a multi-driver app", () => {
    assert.equal(directSetupType(["inbound", "outbound"]), null);
    assert.equal(directSetupType(["inbound", "outbound"], "outbound"), "outbound");
    assert.equal(directSetupType(["inbound"]), "inbound");
  });
});

describe("primaryAction", () => {
  it("opens accounts only for ready connectors and preserves app navigation", () => {
    const ready = { added: true, enabled: true, compatible: true, kind: "connector" };
    assert.equal(primaryAction(ready), "accounts");
    assert.equal(primaryAction({ ...ready, kind: "app" }), "open");
    assert.equal(primaryAction({ ...ready, kind: "app", appStatus: "starting" }), "starting");
    assert.equal(primaryAction({ ...ready, kind: "app", appStatus: "unavailable" }), "unavailable");
    assert.equal(primaryAction({ ...ready, kind: "app", appStatus: "ready" }), "open");
    assert.equal(primaryAction({ ...ready, needsSetup: true }), "setup");
    assert.equal(primaryAction({ ...ready, needsAttention: true }), "fix");
  });

  it("is add until the app is present", () => {
    assert.equal(primaryAction({ added: false, enabled: false, compatible: true }), "add");
  });

  it("keeps a remote connector installable and explains a page that only opens locally", () => {
    assert.equal(primaryAction({
      added: false,
      enabled: false,
      compatible: true,
      blocked: null,
      localOnly: false,
    }), "add");
    assert.equal(primaryAction({
      added: false,
      enabled: false,
      compatible: true,
      blocked: "这个应用要打开页面",
      localOnly: true,
    }), "local_only");
    assert.equal(primaryAction({
      added: true,
      enabled: true,
      compatible: true,
      blocked: "这个应用要打开页面",
      localOnly: true,
      needsSetup: true,
    }), "local_only");
  });

  it("explains server directory sources before an install or update", () => {
    const directory = { compatible: true, blocked: "Run folder actions on the core", machineOnly: true };
    assert.equal(primaryAction({ ...directory, added: false, enabled: false }), "machine_only");
    assert.equal(primaryAction({ ...directory, added: true, enabled: true }), "open");
    assert.equal(primaryAction({ ...directory, added: true, enabled: true, needsSetup: true }), "setup");
    assert.equal(primaryAction({ ...directory, added: true, enabled: false }), "fix");
    assert.equal(primaryAction({ added: false, enabled: false, compatible: true,
      blocked: null, machineOnly: true }), "add");
  });

  it("asks for setup when a connector has no account yet", () => {
    assert.equal(primaryAction({
      added: true,
      enabled: true,
      compatible: true,
      needsSetup: true,
    }), "setup");
  });

  it("opens when ready, even if an update is waiting", () => {
    assert.equal(primaryAction({
      added: true,
      enabled: true,
      compatible: true,
    }), "open");
  });

  it("repairs a disabled or failed app", () => {
    assert.equal(primaryAction({
      added: true,
      enabled: false,
      compatible: true,
    }), "fix");
    assert.equal(primaryAction({
      added: true,
      enabled: true,
      compatible: true,
      runtimeFailed: true,
    }), "fix");
  });

  it("requires a restart before anything else on a pending kernel change", () => {
    assert.equal(primaryAction({
      added: true,
      enabled: true,
      compatible: true,
      restartPending: true,
      needsSetup: true,
    }), "restart");
  });

  it("repairs an account that needs attention", () => {
    assert.equal(primaryAction({
      added: true,
      enabled: true,
      compatible: true,
      needsAttention: true,
    }), "fix");
  });
});

describe("fixKind", () => {
  it("maps each fault to one recovery", () => {
    assert.equal(fixKind({ enabled: false }), "enable");
    assert.equal(fixKind({ enabled: true, runtimeFailed: true }), "reload");
    assert.equal(fixKind({ enabled: true, needsSetup: true }), "setup");
    assert.equal(fixKind({ enabled: true, needsAttention: true }), "retry");
    assert.equal(fixKind({ enabled: true, restartPending: true, needsSetup: true }), "restart");
  });
});

describe("pickSetupFields", () => {
  it("keeps three basic fields and hides the rest", () => {
    const split = pickSetupFields([
      { key: "a" },
      { key: "b" },
      { key: "c" },
      { key: "d" },
      { key: "adv", advanced: true },
    ]);
    assert.deepEqual(split.shown.map((field) => field.key), ["a", "b", "c"]);
    assert.deepEqual(split.extra.map((field) => field.key), ["d", "adv"]);
  });
});

describe("waitUntil", () => {
  it("returns once the check passes", async () => {
    let n = 0;
    assert.equal(await waitUntil(async () => {
      n += 1;
      return n >= 2;
    }, { timeoutMs: 1000, intervalMs: 1 }), true);
  });
});

describe("localized app copy", () => {
  it("uses publisher-authored copy with locale fallbacks", () => {
    const summaries = { en: "Sync chats.", zh: "同步聊天。" };
    assert.equal(localizedAppText(summaries, "zh-CN", "fallback"), "同步聊天。");
    assert.equal(localizedAppText(summaries, "fr", "fallback"), "Sync chats.");
    assert.equal(localizedAppText(undefined, "zh", "fallback"), "fallback");
    assert.deepEqual(
      localizedAppList({ zh: ["同步聊天", "发送回复", "读取附件", "忽略"] }, "zh"),
      ["同步聊天", "发送回复", "读取附件"],
    );
  });
});

describe("shouldRestartAfterAdd", () => {
  it("skips restart when a new app is already live", () => {
    assert.equal(shouldRestartAfterAdd({
      wasAdded: false,
      restartRequired: true,
      runtimeReady: true,
    }), false);
  });

  it("restarts a new app that never became live", () => {
    assert.equal(shouldRestartAfterAdd({
      wasAdded: false,
      restartRequired: false,
      runtimeReady: false,
    }), true);
  });

  it("restarts an update that cannot hot-replace the loaded driver", () => {
    assert.equal(shouldRestartAfterAdd({
      wasAdded: true,
      restartRequired: true,
      runtimeReady: true,
    }), true);
    assert.equal(shouldRestartAfterAdd({
      wasAdded: true,
      restartRequired: false,
      runtimeReady: true,
    }), false);
  });
});

describe("installNotLiveOutcome", () => {
  it("keeps a successful install off the add-failed path", () => {
    assert.equal(installNotLiveOutcome({ mode: "manual", restartPending: false }), "manual");
    assert.equal(installNotLiveOutcome({ mode: "unavailable", restartPending: true }), "unavailable");
    assert.equal(installNotLiveOutcome({ mode: "automatic", restartPending: true }), "apply");
    assert.equal(installNotLiveOutcome({ mode: "automatic", restartPending: false }), "installed");
  });
});

describe("plugin apply copy", () => {
  it("uses one status sentence and keeps server text out of the headline", () => {
    assert.equal(pluginApplyStatusKey("automatic"), "plugins.applyPrepared");
    assert.equal(pluginApplyStatusKey("unavailable"), "plugins.applyUnavailable");
    assert.equal(pluginApplyStatusKey("manual"), "plugins.remoteRestartHint");
    assert.equal(applyOutcomeMessageKey({ phase: "rolled_back", error: "Update failed; the previous plugin configuration was restored." }), "plugins.applyRolledBack");
    assert.equal(applyOutcomeMessageKey({ phase: "cancelled", error: "Work is still active. Apply changes after it finishes." }), "plugins.applyCancelledWork");
    assert.equal(applyOutcomeMessageKey({ phase: "failed", error: "Core restart did not complete within its recovery budget." }), "plugins.applyFailedBudget");
    assert.equal(applyOutcomeMessageKey({ phase: "failed", error: "something internal" }), "plugins.actionFailed");
  });
});

describe("helpers", () => {
  it("treats linked directories as in-development", () => {
    assert.equal(isDevLinked({ type: "directory", mode: "link" }), true);
    assert.equal(isDevLinked({ type: "npm" }), false);
  });

  it("ignores uninstalled leftovers", () => {
    assert.equal(isAdded({ uninstalled: true }), false);
    assert.equal(isAdded({ uninstalled: false }), true);
  });

  it("uses the publisher-authored release summary", () => {
    assert.equal(latestReleaseSummary(
      [
        { version: "0.2.0", summaries: { en: "Faster sync.", zh: "同步更快。" } },
        { version: "0.1.0", summaries: { en: "First." } },
      ],
      "zh",
    ), "同步更快。");
  });
});

describe("showAppInTab", () => {
  it("keeps Discover for apps that are not added yet", () => {
    assert.equal(showAppInTab("discover", false, false), true);
    assert.equal(showAppInTab("discover", true, false), false);
    assert.equal(showAppInTab("discover", true, true), true);
    assert.equal(showAppInTab("mine", true, false), true);
    assert.equal(showAppInTab("mine", false, true), false);
    assert.equal(showAppInTab("mine", false, false, true), true);
    assert.equal(showAppInTab("discover", false, false, true), false);
  });
});

describe("friendly copy", () => {
  it("hides kernel errors from the form", () => {
    assert.equal(friendlyActionError("Cannot register plugin with the kernel", "再试一次"), "再试一次");
    assert.equal(friendlyActionError("密码不对", "再试一次"), "密码不对");
  });
});

describe("remote plugin restart policy", () => {
  it("only restarts a desktop-owned local kernel", () => {
    assert.equal(canRestartPluginKernel("local", "local"), true);
    assert.equal(canRestartPluginKernel("server", "local"), false);
    assert.equal(canRestartPluginKernel("server", "custom"), false);
    assert.equal(canRestartPluginKernel("local", "custom"), false);
    assert.equal(canRestartPluginKernel(undefined, "local"), false);
  });

  it("shows pending remote changes without offering a local restart", () => {
    assert.equal(primaryAction({ added: true, enabled: true, compatible: true,
      restartPending: true, restartRemote: true }), "restart_remote");
    assert.equal(primaryAction({ added: true, enabled: true, compatible: true,
      restartPending: true, restartRemote: false }), "restart");
  });

  it("keeps a disabled remote connector enableable while restart is pending", () => {
    assert.equal(primaryAction({ added: true, enabled: false, compatible: true,
      restartPending: true, restartRemote: true }), "fix");
    assert.equal(fixKind({ enabled: false, restartPending: false }), "enable");
  });
});
