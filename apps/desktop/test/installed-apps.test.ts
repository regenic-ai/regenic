import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { appIsOnKernel, kernelSurfaces } from "../src/renderer/src/installed-apps.ts";

describe("kernel surfaces", () => {
  it("keeps a kernel connection that the market list does not cover", () => {
    assert.equal(appIsOnKernel(["feishu"], new Set(["feishu"])), true);
    const surfaces = kernelSurfaces({
      installations: [
        { id: "inst-1", connectorType: "crm", label: "Orders", status: "enabled" },
        { id: "inst-2", connectorType: "feishu", label: "Feishu", status: "needs_attention" },
      ],
      catalog: [{ connectorType: "feishu", title: "飞书" }],
      coveredTypes: new Set(["feishu"]),
    });
    assert.deepEqual(surfaces.map((item) => item.name), ["Orders"]);
    assert.equal(surfaces[0]?.connectorType, "crm");
    assert.deepEqual(surfaces[0]?.installationIds, ["inst-1"]);
  });

  it("does not list a loaded plugin that has no connection", () => {
    const surfaces = kernelSurfaces({
      installations: [],
      catalog: [{ connectorType: "feishu-chat", title: "Feishu" }],
      coveredTypes: new Set(),
    });
    assert.deepEqual(surfaces, []);
  });
});
