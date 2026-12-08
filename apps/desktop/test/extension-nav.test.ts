import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extensionNavLabel,
  extensionPageNav,
  readExtensionNavLabels,
} from "../src/shared/extension-nav.ts";

describe("extension navigation labels", () => {
  it("keeps exact interface languages and drops names that cannot be shown", () => {
    assert.deepEqual(readExtensionNavLabels({ en: " Reports ", zh: "报表" }), {
      en: "Reports",
      zh: "报表",
    });
    assert.equal(readExtensionNavLabels(null), undefined);
    assert.equal(readExtensionNavLabels("Reports"), undefined);
    assert.equal(readExtensionNavLabels(["Reports"]), undefined);
    assert.equal(readExtensionNavLabels({}), undefined);
    assert.equal(readExtensionNavLabels({ en: "  ", zh: 1, fr: "Rapports" }), undefined);
  });

  it("folds regional tags into the interface language and prefers an exact key", () => {
    assert.deepEqual(
      readExtensionNavLabels({ "en-US": "Insights", "zh_CN": "统计", EN: "Reports" }),
      { en: "Reports", zh: "统计" },
    );
    assert.deepEqual(
      readExtensionNavLabels({ en: "Reports", "en-US": "Insights", "zh-Hans": "统计" }),
      { en: "Reports", zh: "统计" },
    );
    assert.deepEqual(readExtensionNavLabels({ "en-GB": "A", "en-US": "B" }), { en: "A" });
    assert.deepEqual(readExtensionNavLabels({ en: "  ", "en-US": "Reports" }), { en: "Reports" });
  });

  it("uses the current language, then the default name, then the other language", () => {
    const labels = { en: "Insights", zh: "统计" };
    assert.equal(extensionNavLabel("报表", labels, "en"), "Insights");
    assert.equal(extensionNavLabel("报表", labels, "zh"), "统计");
    assert.equal(extensionNavLabel(" 报表 ", { zh: "统计" }, "en"), "报表");
    assert.equal(extensionNavLabel("  ", { zh: "统计" }, "en"), "统计");
    assert.equal(extensionNavLabel(undefined, undefined, "en"), "");
    assert.equal(extensionNavLabel(12, undefined, "zh"), "");
  });

  it("publishes a trimmed page and skips one that cannot appear in the sidebar", () => {
    assert.deepEqual(
      extensionPageNav({
        id: "main",
        nav_label: " 统计 ",
        nav_labels: { "en-US": "Insights", "zh-CN": "统计" },
        path: "/",
      }),
      { id: "main", label: "统计", labels: { en: "Insights", zh: "统计" } },
    );
    assert.deepEqual(extensionPageNav({ id: "main", nav_label: "报表", path: "/" }), {
      id: "main",
      label: "报表",
    });
    assert.equal(extensionPageNav({ id: "main", nav_label: "  ", path: "/" }), undefined);
    assert.equal(extensionPageNav({ id: " ", nav_label: "报表" }), undefined);
    assert.equal(extensionPageNav(null), undefined);
  });
});
