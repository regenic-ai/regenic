const assert = require("node:assert/strict");
const { join } = require("node:path");
const { describe, it } = require("node:test");
const { lockKey, readLockHolder } = require("@regenic/plugin-manager");
const { PersonalPluginService } = require("../dist/personal-plugin.service");
const { createRoot, startPersonalApi } = require("./personal-api-harness.cjs");

describe("plugin manager lifecycle", () => {
  it("releases the kernel lock when the API closes during manager startup", async () => {
    const root = await createRoot();
    const started = await startPersonalApi(join(root, "authority.db"), join(root, "blobs"));
    const pluginDir = join(root, ".regenic", "plugins");
    const key = lockKey(pluginDir, "kernel");

    await started.app.close();
    assert.equal(await readLockHolder(key), null);

    const restarted = await startPersonalApi(join(root, "authority.db"), join(root, "blobs"));
    const plugins = restarted.app.get(PersonalPluginService);
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline && (await plugins.managedState()).available !== true) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const state = await plugins.managedState();
    assert.equal(state.available, true, state.error ?? "plugin manager did not restart");
    await restarted.app.close();
    assert.equal(await readLockHolder(key), null);
  });
});
