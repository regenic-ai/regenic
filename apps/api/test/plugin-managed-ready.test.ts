import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { LocalExecutorPluginRegistry } from "@regenic/domain";
import { createChannelDriverRegistry } from "../src/channel-plugins.ts";
import { PersonalPluginService } from "../src/personal-plugin.service.ts";

describe("plugin manager readiness", () => {
  it("does not report installed plugins until the manager attaches after listen", async () => {
    const pluginDir = await mkdtemp(path.join(tmpdir(), "regenic-managed-ready-"));
    const env = { REGENIC_PLUGIN_DIR: pluginDir, REGENIC_LEGACY_PLUGINS: "off" };
    const plugins = new PersonalPluginService(
      createChannelDriverRegistry(env),
      new LocalExecutorPluginRegistry(),
    );
    try {
      const early = await plugins.managedState();
      assert.equal(early.available, false);
      assert.deepEqual(early.plugins, {});
      let attached = false;
      const ready = plugins.whenManaged().then(() => {
        attached = true;
      });
      await Promise.resolve();
      assert.equal(attached, false);
      plugins.startAfterListen(env);
      await ready;
      const state = await plugins.managedState();
      assert.equal(state.available, true);
    } finally {
      plugins.onModuleDestroy();
      for (let attempt = 0; attempt < 20; attempt += 1) {
        try {
          await rm(pluginDir, { recursive: true, force: true });
          break;
        } catch (error) {
          const code = error && typeof error === "object" && "code" in error ? error.code : "";
          if (code !== "ENOTEMPTY" || attempt === 19) throw error;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      }
    }
  });
});
