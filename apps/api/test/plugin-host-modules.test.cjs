const assert = require("node:assert/strict");
const { mkdirSync, mkdtempSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { describe, it } = require("node:test");
const { shareHostModules } = require("../dist/plugin-host-modules");

const kernelContract = require("@regenic/connector-contract");

function plugin(root, name, manifest, ownContract) {
  const dir = join(root, name, "0.1.0");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({
    name,
    version: "0.1.0",
    main: "index.js",
    regenic: { plugin: true, kind: "connector" },
    ...manifest,
  }));
  writeFileSync(join(dir, "index.js"), "module.exports = require('@regenic/connector-contract');\n");
  if (ownContract) {
    const copy = join(dir, "node_modules", "@regenic", "connector-contract");
    mkdirSync(copy, { recursive: true });
    writeFileSync(join(copy, "package.json"), JSON.stringify({ name: "@regenic/connector-contract", version: "0.3.0", main: "index.js" }));
    writeFileSync(join(copy, "index.js"), "module.exports = { ChannelDriverError: class ChannelDriverError extends Error {}, own: true };\n");
  }
  return dir;
}

describe("host modules lent to installed plugins", () => {
  it("a plugin that declares the contract as a peer gets the kernel's classes", () => {
    const root = mkdtempSync(join(tmpdir(), "regenic-host-"));
    const dir = plugin(root, "peer-plugin", { peerDependencies: { "@regenic/connector-contract": ">=0.3.0" } }, true);
    shareHostModules(root);
    const loaded = require(dir);
    assert.equal(loaded.ChannelDriverError, kernelContract.ChannelDriverError);
    assert.equal(loaded.own, undefined);
    const error = new loaded.ChannelDriverError("invalid_config", "bad");
    assert.ok(error instanceof kernelContract.ChannelDriverError);
  });

  it("a plugin that ships its own copy as a dependency keeps it", () => {
    const root = mkdtempSync(join(tmpdir(), "regenic-host-"));
    const dir = plugin(root, "own-plugin", { dependencies: { "@regenic/connector-contract": "^0.3.0" } }, true);
    shareHostModules(root);
    assert.equal(require(dir).own, true);
  });

  it("code outside the plugin directory resolves normally", () => {
    const root = mkdtempSync(join(tmpdir(), "regenic-host-"));
    const outside = plugin(mkdtempSync(join(tmpdir(), "regenic-outside-")), "outside-plugin",
      { peerDependencies: { "@regenic/connector-contract": ">=0.3.0" } }, true);
    shareHostModules(root);
    assert.equal(require(outside).own, true);
  });
});
