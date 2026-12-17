const assert = require("node:assert/strict");
const { mkdirSync, mkdtempSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { describe, it } = require("node:test");
const {
  hostRangeSatisfied,
  kernelHostVersions,
  shareHostModules,
  unmetHostRange,
} = require("../dist/plugin-host-modules");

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

  it("a plugin that still bundles the contract gets the kernel copy", () => {
    const root = mkdtempSync(join(tmpdir(), "regenic-host-"));
    const dir = plugin(root, "bundled-plugin", {
      dependencies: { "@regenic/connector-contract": ">=0.3.0" },
      bundleDependencies: ["@regenic/connector-contract"],
    }, true);
    shareHostModules(root);
    const loaded = require(dir);
    assert.equal(loaded.ChannelDriverError, kernelContract.ChannelDriverError);
    assert.equal(loaded.own, undefined);
    const error = new loaded.ChannelDriverError("invalid_config", "bad");
    assert.ok(error instanceof kernelContract.ChannelDriverError);
  });

  it("reads host module versions from the package that owns the entry", () => {
    const versions = kernelHostVersions();
    assert.match(versions["@regenic/connector-contract"], /^\d+\.\d+\.\d+$/);
    assert.match(versions["@regenic/plugin-host"], /^\d+\.\d+\.\d+$/);
  });

  it("rejects a host range the kernel version does not satisfy", () => {
    assert.equal(hostRangeSatisfied("0.3.1", ">=0.3.1"), true);
    assert.equal(hostRangeSatisfied("0.3.0", ">=0.3.1"), false);
    assert.equal(hostRangeSatisfied("0.3.1", "^0.3.0"), true);
    assert.equal(hostRangeSatisfied("0.4.0", "^0.3.0"), false);
    assert.equal(hostRangeSatisfied("0.3.1", "workspace:*"), true);
    assert.equal(unmetHostRange(undefined, { "@regenic/connector-contract": "0.3.1" }), undefined);
    assert.equal(
      unmetHostRange(
        { peerDependencies: { "@regenic/connector-contract": ">=0.3.1" } },
        { "@regenic/connector-contract": "0.3.1", "@regenic/plugin-host": "0.1.0" },
      ),
      undefined,
    );
    assert.match(
      unmetHostRange(
        {
          peerDependencies: { "@regenic/connector-contract": ">=0.4.0" },
          dependencies: { "@regenic/connector-contract": ">=0.3.0" },
        },
        { "@regenic/connector-contract": "0.3.1", "@regenic/plugin-host": "0.1.0" },
      ) ?? "",
      /@regenic\/connector-contract@0\.3\.1 does not satisfy >=0\.4\.0/,
    );
  });

  it("code outside the plugin directory resolves normally", () => {
    const root = mkdtempSync(join(tmpdir(), "regenic-host-"));
    const outside = plugin(mkdtempSync(join(tmpdir(), "regenic-outside-")), "outside-plugin",
      { peerDependencies: { "@regenic/connector-contract": ">=0.3.0" } }, true);
    shareHostModules(root);
    assert.equal(require(outside).own, true);
  });
});
