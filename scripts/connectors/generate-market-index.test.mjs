import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import {
  generateMarketIndex,
  parsePackageList,
  writeMarketIndex,
} from "./generate-market-index.mjs";

const integrityOne = `sha512-${Buffer.alloc(64, 1).toString("base64")}`;
const integrityTwo = `sha512-${Buffer.alloc(64, 2).toString("base64")}`;
const CHANGELOG = [
  "# Changelog",
  "",
  "## [1.1.0-beta.1] - 2026-02-01",
  "",
  "预览版本。",
  "",
  "## [1.0.0] - 2026-01-01",
  "",
  "首个版本。",
  "",
].join("\n");
const changelogs = { "@regenic/connector-demo": CHANGELOG };

function tarFile(name, content) {
  const body = Buffer.from(content);
  const header = Buffer.alloc(512);
  header.write(name);
  header.write(body.length.toString(8).padStart(11, "0"), 124);
  const padded = Buffer.alloc(Math.ceil(body.length / 512) * 512);
  body.copy(padded);
  return Buffer.concat([header, padded]);
}

const packument = {
  name: "@regenic/connector-demo",
  versions: {
    "1.0.0": {
      name: "@regenic/connector-demo",
      version: "1.0.0",
      description: "Demo connector",
      author: { name: "Regenic" },
      homepage: "https://example.com/demo",
      repository: { type: "git", url: "git+https://github.com/regenic-ai/demo.git" },
      keywords: ["regenic-connector", "chat"],
      regenic: {
        plugin: true,
        displayName: "Demo",
        displayNames: { en: "Demo", zh: "示例" },
        summaries: { en: "Bring demo messages into Regenic.", zh: "将示例消息同步到 Regenic。" },
        capabilities: {
          en: ["Sync messages", "Send replies"],
          zh: ["同步消息", "发送回复"],
        },
        dataUse: { en: "Uses demo messages.", zh: "会使用示例消息。" },
        releaseSummaries: { en: "First release.", zh: "首个版本。" },
        purpose: "chat",
        connectionMode: "any",
        engines: { regenic: "1.0" },
        contributes: { drivers: ["demoDriver"] },
      },
      dist: { integrity: integrityOne },
    },
    "1.1.0-beta.1": {
      name: "@regenic/connector-demo",
      version: "1.1.0-beta.1",
      description: "Demo connector",
      author: { name: "Regenic" },
      homepage: "https://example.com/demo",
      repository: { type: "git", url: "git+https://github.com/regenic-ai/demo.git" },
      keywords: ["regenic-connector", "chat"],
      regenic: {
        plugin: true,
        displayName: "Demo",
        displayNames: { en: "Demo", zh: "示例" },
        summaries: { en: "Bring demo messages into Regenic.", zh: "将示例消息同步到 Regenic。" },
        capabilities: {
          en: ["Sync messages", "Send replies"],
          zh: ["同步消息", "发送回复"],
        },
        dataUse: { en: "Uses demo messages.", zh: "会使用示例消息。" },
        releaseSummaries: { en: "Faster sync.", zh: "同步更快。" },
        purpose: "chat",
        connectionMode: "any",
        engines: { regenic: "1.0" },
        contributes: { drivers: ["demoDriver"] },
      },
      dist: { integrity: integrityTwo },
    },
    "2.0.0": {
      name: "@regenic/connector-demo",
      version: "2.0.0",
      regenic: {
        plugin: true,
        engines: { regenic: "1.0" },
        contributes: { drivers: [], executors: ["executor"] },
      },
      dist: { integrity: integrityTwo },
    },
  },
  time: {
    "1.0.0": "2026-01-01T00:00:00.000Z",
    "1.1.0-beta.1": "2026-02-01T00:00:00.000Z",
    "2.0.0": "2026-03-01T00:00:00.000Z",
  },
};

describe("connector market index generator", () => {
  it("parses a deduplicated package list and ignores comments", () => {
    assert.deepEqual(
      parsePackageList("# curated\n@regenic/connector-demo\n\n@regenic/connector-demo\n"),
      ["@regenic/connector-demo"],
    );
  });

  it("rejects package names that are not npm package identifiers", () => {
    assert.throws(() => parsePackageList("https://example.com/connector"), /Invalid npm package name/);
  });

  it("creates a deterministic index of published connector releases only", async () => {
    const index = await generateMarketIndex({
      packages: ["@regenic/connector-demo"],
      title: "Regenic connectors",
      changelogs,
      fetchImpl: async (url, options) => {
        assert.equal(url.href, "https://registry.npmjs.org/%40regenic%2Fconnector-demo");
        assert.equal(options.headers.accept, "application/json");
        return Response.json(packument);
      },
    });

    assert.deepEqual(index, {
      format: 2,
      title: "Regenic connectors",
      registries: { npm: "https://registry.npmjs.org/" },
      featured: [],
      categories: [],
      plugins: [{
        id: "@regenic/connector-demo",
        kind: "connector",
        purpose: "chat",
        connection_mode: "any",
        name: "Demo",
        names: { en: "Demo", zh: "示例" },
        publisher: { id: "regenic", name: "Regenic", official: true },
        summary: "Demo connector",
        summaries: { en: "Bring demo messages into Regenic.", zh: "将示例消息同步到 Regenic。" },
        capabilities: {
          en: ["Sync messages", "Send replies"],
          zh: ["同步消息", "发送回复"],
        },
        data_use: { en: "Uses demo messages.", zh: "会使用示例消息。" },
        categories: [],
        keywords: ["chat", "regenic-connector"],
        homepage: "https://example.com/demo",
        versions: [
          {
            version: "1.1.0-beta.1",
            published_at: "2026-02-01T00:00:00.000Z",
            channel: "beta",
            engines: { connector_protocol: "1.0" },
            restart: "restart_kernel",
            changelog_md: "预览版本。",
            summaries: { en: "Faster sync.", zh: "同步更快。" },
            permissions: [],
            integrity: integrityTwo,
            registry: "npm",
            contributes: { drivers: ["demoDriver"], executors: [] },
          },
          {
            version: "1.0.0",
            published_at: "2026-01-01T00:00:00.000Z",
            channel: "stable",
            engines: { connector_protocol: "1.0" },
            restart: "restart_kernel",
            changelog_md: "首个版本。",
            summaries: { en: "First release.", zh: "首个版本。" },
            permissions: [],
            integrity: integrityOne,
            registry: "npm",
            contributes: { drivers: ["demoDriver"], executors: [] },
          },
        ],
      }],
    });
  });

  it("keeps connector releases that also contribute executors", async () => {
    const combined = structuredClone(packument);
    combined.versions["1.0.0"].regenic.contributes.executors = ["demoExecutor"];
    const index = await generateMarketIndex({
      packages: ["@regenic/connector-demo"],
      title: "Demo",
      changelogs,
      fetchImpl: async (_url, options) => {
        assert.equal(options.headers.accept, "application/json");
        return Response.json(combined);
      },
    });

    assert.deepEqual(
      index.plugins[0].versions.find((item) => item.version === "1.0.0")
        ?.contributes.executors,
      ["demoExecutor"],
    );
  });

  it("lists app plugins with their own engines, pages, and hot restart", async () => {
    const app = {
      name: "@regenicapi/insights",
      versions: {
        "0.1.0": {
          name: "@regenicapi/insights",
          version: "0.1.0",
          description: "统计",
          regenic: {
            plugin: true,
            kind: "app",
            displayName: "观测统计",
            displayNames: { en: "Insights", zh: "观测统计" },
            purpose: "board",
            connectionMode: "none",
            categories: ["analytics"],
            legacyIds: ["bioby.insights"],
            engines: { regenic: "1.0", extension_protocol: "1" },
            data_version: 1,
            permissions: ["events:read"],
            contributes: { pages: [{ id: "main", nav_label: "统计", path: "/" }, { id: "bad" }] },
            runtime: { start: { command: "node", args: ["src/main.mjs"] } },
          },
          dist: { integrity: integrityOne },
        },
        "0.0.1": {
          name: "@regenicapi/insights",
          version: "0.0.1",
          regenic: { plugin: true, kind: "app", engines: { regenic: "1.0" }, contributes: { pages: [] } },
          dist: { integrity: integrityOne },
        },
      },
      time: { "0.1.0": "2026-04-01T00:00:00.000Z", "0.0.1": "2026-03-01T00:00:00.000Z" },
    };
    const index = await generateMarketIndex({
      packages: ["@regenicapi/insights"],
      title: "Demo",
      changelogs: { "@regenicapi/insights": "## 0.1.0\n\n首个版本。\n" },
      fetchImpl: async () => Response.json(app),
    });
    assert.deepEqual(index.plugins, [{
      id: "@regenicapi/insights",
      kind: "app",
      purpose: "board",
      connection_mode: "none",
      name: "观测统计",
      names: { en: "Insights", zh: "观测统计" },
      publisher: { id: "regenic", name: "Regenic", official: true },
      summary: "统计",
      categories: ["analytics"],
      legacy_ids: ["bioby.insights"],
      keywords: [],
      versions: [{
        version: "0.1.0",
        published_at: "2026-04-01T00:00:00.000Z",
        channel: "stable",
        engines: { regenic: "1.0", extension_protocol: "1" },
        restart: "none",
        changelog_md: "首个版本。",
        permissions: ["events:read"],
        data_version: 1,
        integrity: integrityOne,
        registry: "npm",
        contributes: { pages: [{ id: "main", nav_label: "统计", path: "/" }] },
      }],
    }]);
  });

  it("lists versions from the packument without downloading release notes", async () => {
    const index = await generateMarketIndex({
      packages: ["@regenic/connector-demo"],
      title: "Demo",
      includeReleaseNotes: false,
      fetchImpl: async (url) => {
        assert.equal(url.href, "https://registry.npmjs.org/%40regenic%2Fconnector-demo");
        return Response.json(packument);
      },
    });
    assert.equal(index.plugins[0].versions[0].version, "1.1.0-beta.1");
    assert.equal(index.plugins[0].versions[0].changelog_md, "");
    assert.equal(index.plugins[0].versions[0].integrity, integrityTwo);
  });

  it("does not request npm's abbreviated metadata representation", async () => {
    const index = await generateMarketIndex({
      packages: ["@regenic/connector-demo"],
      title: "Demo",
      changelogs,
      fetchImpl: async (_url, options) =>
        options.headers.accept === "application/json"
          ? Response.json(packument)
          : Response.json({
              name: packument.name,
              versions: {
                "1.0.0": {
                  name: packument.name,
                  version: "1.0.0",
                  dist: { integrity: integrityOne },
                },
              },
            }),
    });
    assert.equal(index.plugins[0].versions.length, 2);
  });

  it("fails closed when npm metadata is unavailable or malformed", async () => {
    await assert.rejects(
      generateMarketIndex({
        packages: ["demo"],
        title: "Demo",
        fetchImpl: async () => new Response("", { status: 404 }),
      }),
      /HTTP 404/u,
    );
    await assert.rejects(
      generateMarketIndex({
        packages: ["demo"],
        title: "Demo",
        fetchImpl: async () => Response.json({ name: "someone-else", versions: {} }),
      }),
      /Invalid npm metadata/u,
    );
  });

  it("skips an unusable historical release and describes the package from the stable release", async () => {
    const broken = structuredClone(packument);
    broken.versions["0.9.0"] = {
      ...broken.versions["1.0.0"],
      version: "0.9.0",
      description: "Broken",
      dist: { integrity: "sha1-legacy" },
    };
    broken.versions["0.9.0"].name = "another-package";
    broken.time["0.9.0"] = "2025-12-01T00:00:00.000Z";
    broken.versions["1.0.0"].description = "Stable connector";
    broken.versions["1.1.0-beta.1"].description = "Beta connector";
    const index = await generateMarketIndex({
      packages: ["@regenic/connector-demo"],
      title: "Demo",
      changelogs,
      fetchImpl: async () => Response.json(broken),
    });
    assert.equal(index.plugins[0].summary, "Stable connector");
    assert.deepEqual(
      index.plugins[0].versions.map((item) => item.version),
      ["1.1.0-beta.1", "1.0.0"],
    );
  });

  it("fails closed when no release can be installed or release notes are missing", async () => {
    const invalidVersion = structuredClone(packument);
    invalidVersion.versions["1.0.0"].dist.integrity = "sha1-legacy";
    invalidVersion.versions["1.1.0-beta.1"].dist.integrity = "sha1-legacy";
    await assert.rejects(
      generateMarketIndex({
        packages: ["@regenic/connector-demo"],
        title: "Demo",
        fetchImpl: async () => Response.json(invalidVersion),
      }),
      /no published Regenic plugin releases/u,
    );
    await assert.rejects(
      generateMarketIndex({
        packages: ["@regenic/connector-demo"],
        title: "Demo",
        fetchImpl: async () => Response.json(packument),
      }),
      /CHANGELOG has no section for 1\.0\.0/u,
    );
  });

  it("reads the package changelog and skips PaxHeader and dependency copies", async () => {
    const published = structuredClone(packument);
    delete published.versions["1.1.0-beta.1"];
    delete published.versions["2.0.0"];
    published.versions["1.0.0"].dist.tarball = "https://registry.npmjs.org/connector-demo/-/connector-demo-1.0.0.tgz";
    const archive = gzipSync(Buffer.concat([
      tarFile("package/PaxHeader/CHANGELOG.md", ""),
      tarFile("package/node_modules/left-pad/CHANGELOG.md", "## [1.0.0]\n\nfrom a dependency\n"),
      tarFile("package/CHANGELOG.md", "## [1.0.0] - 2026-01-01\n\npackage notes.\n"),
      Buffer.alloc(1024),
    ]));
    const index = await generateMarketIndex({
      packages: ["@regenic/connector-demo"],
      title: "Demo",
      fetchImpl: async (url) => {
        const href = typeof url === "string" ? url : url.href;
        if (href.endsWith(".tgz")) return new Response(archive);
        return Response.json(published);
      },
    });
    assert.equal(index.plugins[0].versions[0].changelog_md, "package notes.");
  });

  it("writes the index as formatted UTF-8 JSON", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-market-index-"));
    try {
      const output = join(root, "site", "connectors.json");
      const index = { format: 1, title: "Demo", connectors: [] };
      await writeMarketIndex(output, index);
      assert.equal(await readFile(output, "utf8"), `${JSON.stringify(index, null, 2)}\n`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
