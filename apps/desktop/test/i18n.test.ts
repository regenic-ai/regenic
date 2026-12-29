import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { loadDesktopPreference } from "../src/main/kernel-settings.ts";
import { statusSummary } from "../src/renderer/src/shell-status.ts";
import type { ShellStatus } from "../src/renderer/src/shell-status.ts";
import {
  bootLocale,
  DEFAULT_LOCALE,
  parseLocale,
  preferredLocale,
  resolveLocale,
} from "../src/shared/locale.ts";
import { messageKeyInError, translate } from "../src/shared/messages.ts";

describe("desktop locale", () => {
  it("defaults unknown values to English", () => {
    assert.equal(parseLocale(undefined), "en");
    assert.equal(parseLocale("fr"), "en");
    assert.equal(parseLocale("zh"), "zh");
    assert.equal(DEFAULT_LOCALE, "en");
  });

  it("translates a semantic install failure wrapped by Electron IPC", () => {
    const wrapped = "Error invoking remote method 'regenic:set-kernel-settings': Error: semantic.installFirst";
    assert.equal(messageKeyInError(wrapped), "semantic.installFirst");
    assert.equal(messageKeyInError("semantic.installFirst"), "semantic.installFirst");
    assert.equal(messageKeyInError("kernel refused the connection"), undefined);
    assert.equal(translate("zh", "settings.semanticNeedsInstall"), "已切换到本机。下载并安装语义模型后即可使用语义搜索。");
  });

  it("keeps language-option copy on the selected catalog", () => {
    assert.equal(translate("en", "settings.title"), "Settings");
    assert.equal(translate("en", "settings.english"), "English");
    assert.equal(translate("zh", "settings.title"), "设置");
    assert.equal(translate("zh", "settings.english"), "English");
    assert.equal(translate("zh", "settings.chinese"), "中文");
  });

  it("keeps English as the default catalog", () => {
    assert.equal(translate("en", "settings.language"), "Language");
    assert.equal(translate("zh", "settings.language"), "语言");
    assert.equal(translate("en", "nav.recipes"), "Automations");
    assert.equal(translate("zh", "nav.recipes"), "自动化");
    assert.equal(translate("en", "nav.engine"), "Connected Apps");
    assert.equal(translate("zh", "nav.engine"), "连接应用");
    assert.equal(translate("en", "recipes.goEngine"), "Add an Agent in Apps");
    assert.equal(translate("zh", "recipes.startersTitle"), "从模板开始");
    assert.equal(translate("en", "recipes.scopeTasksConfirm"), "This covers tasks from all apps. Continue?");
    assert.equal(translate("zh", "recipes.scopeSource"), "一个应用");
    assert.equal(translate("zh", "recipes.source"), "应用");
    assert.equal(translate("zh", "recipes.openLastRun"), "打开上次运行");
    assert.equal(translate("en", "recipes.previewTitle"), "Matches now");
    assert.equal(translate("zh", "recipes.previewMany", { count: 3 }), "工作台中约有 3 个会话符合。");
    assert.equal(translate("zh", "recipes.params"), "调用参数");
    assert.equal(translate("en", "recipes.prompt"), "Prompt");
    assert.equal(translate("zh", "recipes.includeContextCheck"), "包含会话上下文");
    assert.equal(translate("en", "recipes.includeContextCheck"), "Include conversation context");
    assert.equal(translate("zh", "recipes.unattendedCheck"), "无人值守完成");
    assert.equal(translate("en", "recipes.unattendedCheck"), "Finish unattended");
    assert.equal(translate("zh", "recipes.maxConcurrent"), "最多同时运行");
    assert.equal(translate("en", "recipes.maxConcurrentUnlimited"), "No limit");
    assert.equal(translate("zh", "recipes.triggerPull"), "定时运行");
    assert.equal(translate("en", "recipes.triggerPush"), "On a new message");
    assert.equal(translate("en", "recipes.triggerRow"), "Trigger");
    assert.equal(translate("zh", "recipes.result"), "结果");
    assert.equal(translate("en", "work.dead"), "Not sent");
    assert.equal(translate("zh", "work.resultExpand"), "展开");
    assert.equal(translate("en", "work.resultCollapse"), "Show less");
    assert.equal(translate("zh", "work.queued"), "发送中");
    assert.equal(translate("zh", "thread.retryDelivery"), "重新发送");
    assert.equal(translate("en", "thread.copy"), "Copy");
    assert.equal(translate("zh", "thread.copied"), "已复制");
    assert.equal(translate("zh", "thread.forwardedFrom", { channel: "飞书" }), "转发自 飞书");
    assert.equal(translate("zh", "thread.forwardedTo", { channel: "DSH" }), "已转发到 DSH");
    assert.equal(translate("en", "thread.forwardedTo", { channel: "DSH" }), "Forwarded to DSH");
    assert.equal(translate("en", "edit.copy"), "Copy");
    assert.equal(translate("en", "thread.forward"), "Forward");
    assert.equal(translate("zh", "thread.forwardConversation"), "转发会话");
    assert.equal(translate("en", "thread.contextHistory"), "Saved history");
    assert.equal(translate("zh", "thread.contextHistory"), "已保存的历史");
    assert.equal(translate("en", "thread.contextHistoryRetry"), "Retry");
    assert.equal(translate("zh", "thread.contextHistoryRetry"), "重试");
    assert.equal(
      translate("en", "thread.contextCompareResult", {
        added: 1,
        removed: 2,
        changed: 3,
        unchanged: 4,
      }),
      "1 added · 2 removed · 3 changed · 4 unchanged",
    );
    assert.equal(translate("zh", "thread.contextCompare"), "对比");
    assert.equal(
      translate("en", "thread.contextHistoryEntry", { date: "today", id: "snapshot-123" }),
      "today · Snapshot snapshot-123",
    );
    assert.equal(translate("en", "thread.contextHistoryLoadMore"), "Load older snapshots");
    assert.equal(translate("zh", "thread.contextHistoryLoadMore"), "加载更早的快照");
    assert.equal(translate("en", "thread.startRun"), "Handle now");
    assert.match(translate("en", "work.hint.running"), /doesn’t mean it’s finished/);
    assert.equal(translate("en", "work.hint.running").includes("DSH"), false);
    assert.equal(translate("zh", "recipes.nextRunDue"), "即将运行");
    assert.equal(translate("en", "recipes.paused"), "Paused");
    assert.equal(translate("en", "preview.image"), "Image preview");
    assert.equal(translate("zh", "preview.close"), "关闭预览");
    assert.equal(translate("zh", "preview.counter", { current: 2, total: 5 }), "2 / 5");
    assert.equal(translate("en", "tray.workCount", { count: 3 }), "3 open");
    assert.equal(translate("zh", "tray.workCount", { count: 3 }), "3 条进行中");
    assert.equal(translate("zh", "inbox.shown"), "显示");
    assert.equal(translate("zh", "inbox.hidden"), "已隐藏");
    assert.equal(translate("en", "inbox.shown"), "Showing");
    assert.equal(translate("en", "inbox.filtered", { count: 2 }), "2 filters on");
    assert.equal(translate("zh", "inbox.filtered", { count: 4 }), "已启用 4 个筛选条件");
    assert.equal(translate("en", "inbox.loadingList"), "Loading conversations…");
    assert.equal(translate("zh", "inbox.loadingList"), "正在加载会话…");
    assert.equal(translate("en", "inbox.searchPlaceholder"), "Search conversations");
    assert.equal(translate("zh", "inbox.previous"), "上一条会话");
    assert.equal(translate("en", "inbox.hide"), "Hide");
    assert.equal(translate("en", "settings.store"), "Local data");
    assert.equal(translate("zh", "settings.store"), "本机数据");
    assert.equal(translate("zh", "settings.storeClear"), "清理本机数据");
    assert.equal(translate("en", "settings.dataDir"), "Data directory");
    assert.equal(translate("zh", "settings.dataDirBrowse"), "浏览");
    assert.match(translate("zh", "settings.dataDirLead"), /Regenic 文件夹/);
    assert.equal(
      translate("zh", "settings.dataDirNested", { path: "/data/projects/Regenic" }),
      "会在所选文件夹中使用 /data/projects/Regenic。",
    );
    assert.equal(translate("zh", "settings.dataDirAdopt"), "使用已有数据");
    assert.equal(
      translate("zh", "settings.dataDirReasonHeld"),
      "另一个本机服务正在使用此数据库。请先退出它，再更改数据目录。",
    );
    assert.match(
      translate("zh", "settings.dataDirCheckout", {
        checkout: "/repo",
        product: "/home/ada/.regenic",
      }),
      /开发检出/,
    );
    assert.equal(
      translate("zh", "settings.dataDirReasonNotStore"),
      "此文件夹中的 regenic.db 不是 SQLite 数据库",
    );
    assert.match(translate("zh", "settings.dataDirSplit"), /指向不同的文件夹/);
    assert.match(translate("zh", "settings.dataDirMigrateLead", { path: "/data" }), /释放空间/);
    assert.equal(translate("en", "settings.dataDirReclaimKeep"), "Keep the copy");
    assert.equal(
      translate("zh", "settings.dataDirReclaimRemove", { size: "4.2 GB" }),
      "释放 4.2 GB",
    );
    assert.match(
      translate("zh", "settings.dataDirFollowed", {
        path: "/data/new",
        from: "/home/ada/.regenic",
      }),
      /仍保留/,
    );
    assert.equal(translate("zh", "connector.import"), "导入文件");
    assert.equal(translate("zh", "docs.connector"), "文档");
    assert.equal(translate("en", "connector.setup"), "Set up");
    assert.equal(translate("zh", "connector.setupTitle", { title: "飞书" }), "设置 飞书");
    assert.equal(translate("zh", "connector.setupSteps"), "准备步骤");
    assert.equal(translate("en", "docs.executor"), "Executor spec");
    assert.equal(
      translate("zh", "connector.importSummary", {
        completed: 2,
        total: 3,
        accepted: 5,
        duplicates: 2,
        invalid: 0,
      }),
      "已导入 2/3 个文件 · 新增 5 · 重复 2 · 无效 0 行",
    );
    assert.match(translate("zh", "chrome.sendTimedOut"), /仍在发送这条/);
    assert.match(translate("en", "chrome.sendTimedOut"), /still sending/);
    assert.equal(translate("zh", "error.connector.feishuConversation"), "请至少选择一个会话，或改为同步全部会话。");
    assert.equal(translate("zh", "connector.noOptions"), "还没有可选项");
    assert.equal(translate("zh", "connector.loadingOptions"), "正在加载会话…");
  });

  it("follows the system language until a choice is saved", () => {
    assert.equal(resolveLocale(undefined, "zh-CN"), "zh");
    assert.equal(resolveLocale(null, "zh_TW"), "zh");
    assert.equal(resolveLocale("", "zh-Hant"), "zh");
    assert.equal(resolveLocale(undefined, "en-US"), "en");
    assert.equal(resolveLocale(undefined, "ja-JP"), "en");
    assert.equal(resolveLocale("en", "zh-CN"), "en");
    assert.equal(resolveLocale("zh", "en-GB"), "zh");
    assert.equal(resolveLocale("fr", "zh-CN"), "en");
    assert.equal(bootLocale(undefined, "zh-Hans"), "zh");
    assert.equal(bootLocale("en", "zh-CN"), "en");
    assert.equal(preferredLocale(["zh-Hans-CN", "en-US"]), "zh");
    assert.equal(preferredLocale(["ja-JP", "en-US"]), "en");
    assert.equal(preferredLocale(["fr-FR"], "zh-CN"), "zh");
    assert.equal(preferredLocale([], "en-US"), "en");
    assert.equal(preferredLocale([], undefined), "en");
    assert.equal(bootLocale(undefined, ["ja-JP", "zh-Hant", "en-US"]), "zh");
    assert.equal(
      translate("en", "settings.languageLead"),
      "Applies immediately. New installs use your system language, or English if it isn’t translated.",
    );
    assert.equal(
      translate("zh", "settings.languageLead"),
      "立即生效。首次安装时使用系统语言；如无对应翻译则使用英文。",
    );
    assert.equal(translate("en", "settings.languageLead").includes("Default is English"), false);
  });

  it("keeps a saved language ahead of the system language", () => {
    const dir = mkdtempSync(join(tmpdir(), "regenic-locale-"));
    const file = join(dir, "settings.json");
    const quiet: ShellStatus = {
      chip: "running",
      tone: "ok",
      syncing: false,
      rows: [],
      meta: [],
      hints: [],
      errors: [],
      alerts: [],
    };
    try {
      assert.equal(loadDesktopPreference(file, "zh-CN").locale, "zh");
      writeFileSync(file, JSON.stringify({ mode: "local" }));
      assert.equal(loadDesktopPreference(file, "zh-Hans").locale, "zh");
      writeFileSync(file, JSON.stringify({ mode: "local", locale: "en" }));
      assert.equal(loadDesktopPreference(file, "zh-CN").locale, "en");
      assert.equal(
        statusSummary(quiet, (key) => translate("zh", key)),
        "运行正常",
      );
      assert.equal(
        statusSummary({ ...quiet, syncing: true }, (key) => translate("en", key)),
        "Syncing",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
