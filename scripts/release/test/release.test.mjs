import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { applyProductBump, planProductBump } from "../bump.mjs";
import { verifyReleaseState } from "../verify.mjs";
import { compareVersions, nextVersion, releaseTag } from "../version.mjs";
import { removeRoot, temporaryRoot } from "../../testing/lib.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function writeManifest(root, relativePath, manifest) {
  mkdirSync(join(root, relativePath, ".."), { recursive: true });
  writeFileSync(join(root, relativePath), `${JSON.stringify(manifest, null, 2)}\n`);
}

function fixture(t, versions = {}) {
  const root = temporaryRoot("release");
  t.after(() => removeRoot(root));
  writeManifest(root, "package.json", {
    name: "regenic",
    version: versions.product ?? "0.1.0-alpha.1",
    private: true,
  });
  mkdirSync(join(root, "apps/api"), { recursive: true });
  mkdirSync(join(root, "apps/desktop"), { recursive: true });
  mkdirSync(join(root, "packages/domain"), { recursive: true });
  mkdirSync(join(root, "packages/connector-contract"), { recursive: true });
  mkdirSync(join(root, "packages/connector-test-utils"), { recursive: true });
  mkdirSync(join(root, "packages/plugin-host"), { recursive: true });
  writeManifest(root, "apps/api/package.json", {
    name: "@regenic/api",
    version: versions.api ?? versions.product ?? "0.1.0-alpha.1",
    private: true,
  });
  writeManifest(root, "apps/desktop/package.json", {
    name: "@regenic/desktop",
    version: versions.desktop ?? versions.product ?? "0.1.0-alpha.1",
    private: true,
  });
  writeManifest(root, "packages/domain/package.json", {
    name: "@regenic/domain",
    version: versions.domain ?? versions.product ?? "0.1.0-alpha.1",
    private: true,
  });
  writeManifest(root, "packages/connector-contract/package.json", {
    name: "@regenic/connector-contract",
    version: versions.contract ?? "0.3.3",
  });
  writeManifest(root, "packages/connector-test-utils/package.json", {
    name: "@regenic/connector-test-utils",
    version: "0.1.0",
  });
  writeManifest(root, "packages/plugin-host/package.json", {
    name: "@regenic/plugin-host",
    version: "0.1.0",
  });
  return root;
}

test("product versions compare prereleases below the matching stable version", () => {
  assert.equal(compareVersions("0.1.0-alpha.1", "0.1.0-alpha.2") < 0, true);
  assert.equal(compareVersions("0.1.0-alpha.2", "0.1.0-rc.1") < 0, true);
  assert.equal(compareVersions("0.1.0-rc.1", "0.1.0") < 0, true);
  assert.equal(nextVersion("0.1.0-alpha.1", "0.1.0-rc.1"), "0.1.0-rc.1");
  assert.equal(nextVersion("0.1.0-rc.1", "minor"), "0.2.0");
  assert.equal(releaseTag("0.1.0-alpha.1"), "regenic-v0.1.0-alpha.1");
});

test("verify accepts a shared product version and independent SDK versions", (t) => {
  const root = fixture(t);
  const result = verifyReleaseState(root);
  assert.equal(result.version, "0.1.0-alpha.1");
  assert.equal(result.tag, "regenic-v0.1.0-alpha.1");
});

test("verify rejects a product package that drifted from the root version", (t) => {
  const root = fixture(t, { api: "0.0.0" });
  assert.throws(() => verifyReleaseState(root), /apps\/api\/package.json is 0.0.0/);
});

test("bump writes one product version and leaves SDK packages unchanged", (t) => {
  const root = fixture(t);
  const plan = planProductBump(root, "0.1.0-alpha.2");
  applyProductBump(root, plan);
  assert.equal(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version, "0.1.0-alpha.2");
  assert.equal(JSON.parse(readFileSync(join(root, "apps/api/package.json"), "utf8")).version, "0.1.0-alpha.2");
  assert.equal(
    JSON.parse(readFileSync(join(root, "packages/connector-contract/package.json"), "utf8")).version,
    "0.3.3",
  );
});

test("bump refuses a version that does not advance the product family", (t) => {
  const root = fixture(t);
  assert.throws(() => planProductBump(root, "0.1.0-alpha.1"), /must be higher/);
});

test("the repository product family shares one version", () => {
  const result = verifyReleaseState(repo);
  assert.match(result.version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:alpha|rc)\.(?:0|[1-9]\d*))?$/);
  assert.equal(result.tag, `regenic-v${result.version}`);
});
