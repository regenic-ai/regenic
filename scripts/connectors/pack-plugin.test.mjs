import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { publishManifest } from "./pack-plugin.mjs";

const source = {
  name: "@regenicapi/cursor-connector",
  version: "0.1.0",
  private: true,
  main: "./dist/index.js",
  scripts: { build: "tsc" },
  devDependencies: { typescript: "^5" },
  dependencies: {
    "@cursor/sdk": "^1.2.0",
    "@regenic/plugin-host": "workspace:*",
    "@regenic/connector-contract": "workspace:*",
    zod: "^4.6.7",
  },
  regenic: { plugin: true, contributes: { drivers: ["cursorAgentDriver"] } },
};

describe("publish manifest for a packaged plugin", () => {
  it("lends host modules as peers, bundles pure JS, leaves native builds to the target", () => {
    const manifest = publishManifest(source, { platformSpecific: (name) => name === "@cursor/sdk" });
    assert.deepEqual(manifest.peerDependencies, {
      "@regenic/plugin-host": ">=0.1.0",
      "@regenic/connector-contract": ">=0.3.0",
    });
    assert.deepEqual(manifest.dependencies, { "@cursor/sdk": "^1.2.0", zod: "^4.6.7" });
    assert.deepEqual(manifest.bundleDependencies, ["zod"]);
    for (const field of ["private", "scripts", "devDependencies"]) {
      assert.equal(field in manifest, false);
    }
    assert.deepEqual(manifest.files, ["dist", "README.md", "CHANGELOG.md"]);
    assert.equal(manifest.publishConfig.access, "public");
  });

  it("refuses unpublished workspace dependencies and placeholder versions", () => {
    assert.throws(() => publishManifest({ ...source, dependencies: { "@regenic/domain": "workspace:*" } }), /workspace package @regenic\/domain/);
    assert.throws(() => publishManifest({ ...source, version: "0.0.0" }), /release version/);
    assert.throws(() => publishManifest({ ...source, regenic: undefined }), /not a Regenic plugin/);
  });
});
