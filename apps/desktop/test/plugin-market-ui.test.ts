import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  appPurpose,
  fixKind,
  friendlyActionError,
  humanizeChange,
  isAdded,
  isDevLinked,
  latestChange,
  localizedAppList,
  localizedAppText,
  pickSetupFields,
  primaryAction,
  shouldRestartAfterAdd,
  showAppInTab,
  waitUntil,
} from "../src/renderer/src/plugin-market-ui.ts";

describe("appPurpose", () => {
  it("groups chat connectors by publisher metadata", () => {
    assert.equal(appPurpose({
      id: "@regenicapi/feishu-connector",
      name: "Feishu",
      description: "sync chats",
      kind: "connector",
      categories: ["chat"],
    }), "chat");
    assert.equal(appPurpose({
      id: "@regenicapi/dingtalk-connector",
      name: "DingTalk",
      description: "",
      kind: "connector",
      categories: ["messaging"],
    }), "chat");
  });

  it("groups app modules as dashboards", () => {
    assert.equal(appPurpose({
      id: "@regenicapi/regenic-insights",
      name: "Insights",
      description: "",
      kind: "app",
      keywords: ["dashboard"],
    }), "board");
  });

  it("groups agent tools separately", () => {
    assert.equal(appPurpose({
      id: "@regenicapi/cursor-connector",
      name: "Cursor",
      description: "open a local Cursor agent",
      kind: "connector",
    }), "tools");
  });
});

describe("primaryAction", () => {
  it("is add until the app is present", () => {
    assert.equal(primaryAction({ added: false, enabled: false, compatible: true }), "add");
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

describe("helpers", () => {
  it("treats linked directories as in-development", () => {
    assert.equal(isDevLinked({ type: "directory", mode: "link" }), true);
    assert.equal(isDevLinked({ type: "npm" }), false);
  });

  it("ignores uninstalled leftovers", () => {
    assert.equal(isAdded({ uninstalled: true }), false);
    assert.equal(isAdded({ uninstalled: false }), true);
  });

  it("prefers the newest changelog line", () => {
    assert.equal(latestChange(
      [{ version: "0.2.0", changelog: "Faster sync." }, { version: "0.1.0", changelog: "First." }],
      [{ subject: "git subject" }],
    ), "Faster sync.");
  });
});

describe("humanizeChange", () => {
  it("drops kernel and npm packaging notes", () => {
    assert.equal(humanizeChange("首个独立发布版本：从 Regenic 内核拆出，通过应用市场按 npm 包安装。"), null);
    assert.equal(humanizeChange("插件 ID 是 `@regenicapi/regenic-insights`。"), null);
  });

  it("keeps a user-facing improvement", () => {
    const line = humanizeChange("- 重建数据时仍显示看板标签和筛选，不再先白屏再出现两个空胶囊。");
    assert.equal(line?.includes("看板"), true);
    assert.equal(/插件|内核|npm/.test(line ?? ""), false);
  });
});

describe("showAppInTab", () => {
  it("keeps Discover for apps that are not added yet", () => {
    assert.equal(showAppInTab("discover", false, false), true);
    assert.equal(showAppInTab("discover", true, false), false);
    assert.equal(showAppInTab("discover", true, true), true);
    assert.equal(showAppInTab("mine", true, false), true);
    assert.equal(showAppInTab("mine", false, true), false);
  });
});

describe("friendly copy", () => {
  it("hides kernel errors from the form", () => {
    assert.equal(friendlyActionError("Cannot register plugin with the kernel", "再试一次"), "再试一次");
    assert.equal(friendlyActionError("密码不对", "再试一次"), "密码不对");
  });
});
