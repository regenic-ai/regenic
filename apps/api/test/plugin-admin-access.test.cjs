const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { mkdtemp, writeFile, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { PluginAdminController } = require("../dist/plugin-admin.controller.js");
const { PluginMarketService } = require("../dist/plugin-market.service.js");
const { PersonalApiGuard } = require("../dist/personal-api.guard.js");

const key = "owner-secret";
function setup(headers = {}, peer = "127.0.0.1") {
  const calls = [];
  const plugins = { deployment: () => "server", cliToken: async () => "cli-secret" };
  const market = { disableAllNonBuiltin: async () => calls.push("disabled") };
  const keys = { expectedKey: () => key };
  const controller = new PluginAdminController(keys, plugins, market);
  return { controller, plugins, keys, calls, headers, request: {
    socket: { remoteAddress: peer }, path: "/v1/admin/plugins/disable-all",
    get: (name) => headers[name],
  } };
}
const forbidden = (error) => error.getStatus() === 403;

describe("server plugin write access", () => {
  it("rejects unauthenticated proxy writes even when the loopback guard allows them", async () => {
    const previous = { ...process.env };
    try {
      process.env.LISTEN_HOST = "127.0.0.1";
      process.env.REGENIC_PERSONAL_API = "1";
      process.env.REGENIC_KERNEL_MODE = "server";
      for (const provided of [undefined, "wrong-key"]) {
        const ctx = setup({ host: "core.example.com", "x-forwarded-for": "203.0.113.7",
          ...(provided ? { "x-regenic-personal-key": provided } : {}) });
        const guard = new PersonalApiGuard({}, ctx.keys);
        assert.equal(await guard.canActivate({ switchToHttp: () => ({ getRequest: () => ctx.request }) }), true);
        await assert.rejects(ctx.controller.disableAll(ctx.request, ctx.headers, ctx.headers.host), forbidden);
        assert.deepEqual(ctx.calls, []);
      }
    } finally { process.env = previous; }
  });

  it("does not grant server write access when no owner key is configured", async () => {
    const ctx = setup();
    ctx.keys.expectedKey = () => null;
    await assert.rejects(ctx.controller.disableAll(ctx.request, ctx.headers), forbidden);
    ctx.plugins.deployment = () => "local";
    await ctx.controller.disableAll(ctx.request, ctx.headers);
    assert.deepEqual(ctx.calls, ["disabled"]);
  });

  it("allows the owner's remote package writes but rejects directory writes", async () => {
    const ctx = setup({ "x-regenic-personal-key": key, "x-forwarded-for": "203.0.113.7" });
    await ctx.controller.disableAll(ctx.request, ctx.headers);
    assert.deepEqual(ctx.calls, ["disabled"]);
    ctx.plugins.installDirectory = async () => assert.fail("directory install must not run");
    await assert.rejects(ctx.controller.installDirectory(ctx.request, ctx.headers, undefined, { path: "/core/source" }), forbidden);
  });

  it("keeps the loopback CLI working and rejects a copied remote CLI token", async () => {
    const local = setup({ "x-regenic-cli-token": "cli-secret" });
    await local.controller.disableAll(local.request, local.headers);
    assert.deepEqual(local.calls, ["disabled"]);
    const remote = setup({ "x-regenic-cli-token": "cli-secret" }, "203.0.113.7");
    await assert.rejects(remote.controller.disableAll(remote.request, remote.headers), forbidden);
    const proxy = setup({ "x-regenic-cli-token": "cli-secret", "x-forwarded-for": "203.0.113.7" });
    await assert.rejects(proxy.controller.disableAll(proxy.request, proxy.headers), forbidden);
  });

  it("gates directory sources resolved through the market install endpoint", async () => {
    const ctx = setup({ "x-regenic-personal-key": key }, "203.0.113.7");
    const market = new PluginMarketService(ctx.plugins, {});
    market.catalog = async () => ({ plugins: [{ id: "test-connector", kind: "connector", legacy_ids: [], source: { type: "directory", path: "/core/source" } }] });
    ctx.plugins.installDirectory = async () => assert.fail("directory install must not run");
    ctx.controller.market = market;
    await assert.rejects(ctx.controller.install(ctx.request, ctx.headers, undefined, { id: "test-connector" }), forbidden);
    await assert.rejects(market.install("test-connector"), forbidden);
    const directory = await mkdtemp(join(tmpdir(), "regenic-directory-access-"));
    try {
      await writeFile(join(directory, "package.json"), JSON.stringify({ name: "test-connector", version: "1.0.0", regenic: { plugin: true, kind: "connector" } }));
      assert.ok((await market.directoryPlugin(directory)).install_blocked);
      market.catalog = async () => ({ plugins: [{ id: "test-connector", kind: "connector", legacy_ids: [], source: { type: "directory", path: directory } }] });
      ctx.plugins.installDirectory = async (path, mode) => {
        assert.equal(path, directory);
        assert.equal(mode, "link");
        return { version: "1.0.0", kind: "connector" };
      };
      ctx.plugins.managedPluginDirectory = () => null;
      ctx.plugins.runtime = () => ({ status: "loaded" });
      const cli = setup({ "x-regenic-cli-token": "cli-secret" });
      cli.controller.market = market;
      assert.equal((await cli.controller.install(cli.request, cli.headers, undefined, { id: "test-connector" })).version, "1.0.0");
      ctx.plugins.deployment = () => "local";
      assert.equal((await market.directoryPlugin(directory)).install_blocked, null);
      assert.equal((await market.install("test-connector")).version, "1.0.0");
      ctx.plugins.deployment = () => "server";
    } finally { await rm(directory, { recursive: true, force: true }); }
    market.catalog = async () => ({ plugins: [{ id: "test-connector", kind: "connector", legacy_ids: [], source: { type: "npm" } }] });
    market.installFromMarket = async () => ({ id: "test-connector", version: "1.0.0" });
    assert.equal((await ctx.controller.install(ctx.request, ctx.headers, undefined, { id: "test-connector" })).version, "1.0.0");
  });
});
