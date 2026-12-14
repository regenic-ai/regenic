import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  NPM_RELEASE_REFRESH_MS,
  NpmReleaseRefresh,
  canonicalNpmPackageIds,
  chooseNpmUpdate,
  runAfterSettled,
  selectNpmUpdate,
} from "../src/npm-market-versions.ts";

const integrity = (text: string) => `sha512-${createHash("sha512").update(text).digest("base64")}`;

function appVersion(version: string, name: string) {
  return {
    name: "@regenicapi/regenic-insights",
    version,
    dist: { integrity: integrity(version) },
    regenic: {
      plugin: true,
      kind: "app",
      displayName: name,
      displayNames: { zh: name, en: "Dashboards" },
      releaseSummaries: { zh: `${name} ${version}`, en: `Dashboards ${version}` },
      engines: { regenic: "1.0", page_bridge: "1" },
      restart: "none",
      permissions: ["events:read"],
      data_version: 1,
      runtime: { start: { command: "node", args: ["src/main.mjs"] } },
      contributes: { pages: [{ id: "main", nav_label: name, path: "/" }] },
    },
  };
}

function indexWith(version: string) {
  return {
    format: 2,
    title: "Regenic Connectors",
    plugins: [{
      id: "@regenicapi/regenic-insights",
      name: "观测统计",
      names: { zh: "观测统计", en: "Insights" },
      versions: [{
        version,
        registry: "npm",
        changelog_md: "已有说明",
        integrity: integrity(version),
        engines: { regenic: "1.0" },
      }],
    }],
  };
}

function packument(versions: ReturnType<typeof appVersion>[]) {
  return {
    name: "@regenicapi/regenic-insights",
    time: Object.fromEntries(versions.map((item, index) => [item.version, `2026-12-1${index}T00:00:00.000Z`])),
    versions: Object.fromEntries(versions.map((item) => [item.version, item])),
  };
}

describe("npm market versions", () => {
  it("fetches the canonical package when an install still uses a legacy id", () => {
    const document = {
      plugins: [{
        id: "@regenicapi/regenic-insights",
        legacy_ids: ["bioby.insights"],
        versions: [{ version: "0.1.3", registry: "npm" }],
      }],
    };
    assert.deepEqual(canonicalNpmPackageIds(document, ["bioby.insights"]), ["@regenicapi/regenic-insights"]);
    assert.deepEqual(
      canonicalNpmPackageIds(document, ["@regenicapi/regenic-insights", "bioby.insights"]),
      ["@regenicapi/regenic-insights"],
    );
    assert.deepEqual(canonicalNpmPackageIds(document, ["other.plugin"]), []);
  });

  it("adds a newer npm release and keeps the indexed changelog", async () => {
    const calls: string[] = [];
    const refresh = new NpmReleaseRefresh();
    const document = await refresh.apply(indexWith("0.1.2"), {
      now: () => 0,
      fetchImpl: async (input) => {
        calls.push(String(input));
        return Response.json(packument([
          appVersion("0.1.2", "观测统计"),
          appVersion("0.1.3", "仪表盘"),
          { ...appVersion("0.0.0-stage", "预览"), version: "0.0.0-stage" },
        ]));
      },
    });
    const plugin = (document as { plugins: Array<Record<string, unknown>> }).plugins[0];
    const versions = plugin.versions as Array<Record<string, unknown>>;
    assert.deepEqual(calls.map((url) => decodeURIComponent(new URL(url).pathname)), ["/@regenicapi/regenic-insights"]);
    assert.equal(plugin.name, "仪表盘");
    assert.deepEqual(plugin.names, { zh: "仪表盘", en: "Dashboards" });
    assert.deepEqual(versions.map((item) => item.version), ["0.1.3", "0.1.2"]);
    assert.equal(versions[1].changelog_md, "已有说明");
    assert.equal(versions[0].integrity, integrity("0.1.3"));
    assert.equal(versions[0].restart, "none");
    assert.deepEqual(versions[0].summaries, { zh: "仪表盘 0.1.3", en: "Dashboards 0.1.3" });
  });

  it("copies npm safety fields onto an indexed release and keeps its changelog", async () => {
    const refresh = new NpmReleaseRefresh();
    const indexed = indexWith("0.1.2");
    const indexedRelease = indexed.plugins[0].versions[0] as Record<string, unknown>;
    indexedRelease.restart = "none";
    indexedRelease.permissions = [];
    const base = appVersion("0.1.2", "观测统计");
    const published = {
      ...base,
      regenic: {
        ...base.regenic,
        restart: "restart_kernel",
        data_version: 2,
        rollback: "blocked",
        plugin_dependencies: ["@regenicapi/other"],
        permissions: ["events:read", "secrets"],
      },
    };
    const document = await refresh.apply(indexed, {
      now: () => 0,
      fetchImpl: async () => Response.json(packument([published])),
    });
    const version = (document as { plugins: Array<{ versions: Array<Record<string, unknown>> }> }).plugins[0].versions[0];
    assert.equal(version.changelog_md, "已有说明");
    assert.equal(version.restart, "restart_kernel");
    assert.equal(version.data_version, 2);
    assert.equal(version.rollback, "blocked");
    assert.deepEqual(version.plugin_dependencies, ["@regenicapi/other"]);
    assert.deepEqual(version.permissions, ["events:read", "secrets"]);
  });

  it("reuses a result until forced or the check interval passes", async () => {
    let calls = 0;
    let now = 0;
    const refresh = new NpmReleaseRefresh();
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return Response.json(packument([appVersion("0.1.3", "仪表盘")]));
    };
    await refresh.apply(indexWith("0.1.2"), { now: () => now, fetchImpl });
    await refresh.apply(indexWith("0.1.2"), { now: () => now + 1_000, fetchImpl });
    assert.equal(calls, 1);
    await refresh.apply(indexWith("0.1.2"), { force: true, now: () => now + 2_000, fetchImpl });
    assert.equal(calls, 2);
    await refresh.apply(indexWith("0.1.2"), { now: () => now + 2_000 + NPM_RELEASE_REFRESH_MS, fetchImpl });
    assert.equal(calls, 3);
  });

  it("keeps the market index when npm is unreachable and waits before retrying", async () => {
    let calls = 0;
    const refresh = new NpmReleaseRefresh();
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return new Response("nope", { status: 503 });
    };
    const first = await refresh.apply(indexWith("0.1.2"), { now: () => 0, fetchImpl });
    const plugin = (first as { plugins: Array<{ versions: unknown[] }> }).plugins[0];
    assert.deepEqual(plugin.versions.map((item) => (item as { version: string }).version), ["0.1.2"]);
    await refresh.apply(indexWith("0.1.2"), { now: () => 60_000, fetchImpl });
    assert.equal(calls, 1);
    assert.equal(refresh.hasLiveRelease("@regenicapi/regenic-insights", "0.1.2"), false);
  });

  it("installs an indexed release only after npm has described that version", async () => {
    const refresh = new NpmReleaseRefresh();
    await refresh.apply(indexWith("0.1.2"), {
      now: () => 0,
      fetchImpl: async () => new Response("nope", { status: 503 }),
    });
    assert.equal(refresh.hasLiveRelease("@regenicapi/regenic-insights", "0.1.2"), false);
    await refresh.apply(indexWith("0.1.2"), {
      force: true,
      now: () => 1_000,
      fetchImpl: async () => Response.json(packument([appVersion("0.1.2", "观测统计")])),
    });
    assert.equal(refresh.hasLiveRelease("@regenicapi/regenic-insights", "0.1.2"), true);
    await refresh.apply(indexWith("0.1.2"), {
      force: true,
      now: () => 2_000,
      fetchImpl: async () => new Response("nope", { status: 503 }),
    });
    assert.equal(refresh.hasLiveRelease("@regenicapi/regenic-insights", "0.1.2"), true);
  });

  it("runs a later check after an in-flight install, including when that install fails", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const seen: string[] = [];
    const first = runAfterSettled(Promise.resolve(), async () => {
      seen.push("auto");
      await gate;
      throw new Error("install failed");
    });
    const tail = first.then(() => undefined, () => undefined);
    const second = runAfterSettled(tail, async () => {
      seen.push("manual");
    });
    await Promise.resolve();
    assert.deepEqual(seen, ["auto"]);
    release();
    await second;
    assert.deepEqual(seen, ["auto", "manual"]);
  });

  it("installs a newer release immediately, and a kernel restart only when allowed", () => {
    assert.equal(selectNpmUpdate("0.1.2", [
      { version: "0.1.3", compatible: true, restart: "none" },
      { version: "0.1.2", compatible: true, restart: "none" },
    ]), "0.1.3");
    assert.equal(selectNpmUpdate("0.1.3", [
      { version: "0.1.3", compatible: true, restart: "none" },
    ]), null);
    assert.equal(selectNpmUpdate("0.1.2", [
      { version: "0.1.3", compatible: true, restart: "restart_kernel" },
    ]), null);
    assert.equal(selectNpmUpdate("0.1.2", [
      { version: "0.1.3", compatible: true, restart: "restart_kernel" },
    ], { kernel: true }), "0.1.3");
    assert.equal(selectNpmUpdate("0.1.2", [
      { version: "0.1.3", compatible: false, restart: "none" },
    ]), null);
  });

  it("refuses an unattended update that restarts the kernel, migrates data, or adds permission", () => {
    const installed = {
      version: "0.1.2",
      kind: "app",
      data_version: 1,
      rollback: "safe" as const,
      permissions: ["events:read"],
    };
    const hot = {
      version: "0.1.3",
      compatible: true,
      restart: "none",
      kind: "app",
      data_version: 1,
      rollback: "safe" as const,
      permissions: ["events:read"],
    };
    assert.equal(chooseNpmUpdate("0.1.2", installed, [hot]), "0.1.3");
    assert.equal(chooseNpmUpdate("0.1.2", installed, [{ ...hot, data_version: 2 }]), null);
    assert.equal(chooseNpmUpdate("0.1.2", installed, [{ ...hot, rollback: "blocked" }]), null);
    assert.equal(chooseNpmUpdate("0.1.2", installed, [{ ...hot, permissions: ["events:read", "secrets"] }]), null);
    assert.equal(chooseNpmUpdate("0.1.2", installed, [{ ...hot, plugin_dependencies: ["@regenicapi/other"] }]), null);
    assert.equal(chooseNpmUpdate("0.1.2", installed, [hot], { authoritative: true }), null);
    assert.equal(chooseNpmUpdate("0.1.2", { ...installed, kind: "connector" }, [{
      ...hot,
      kind: "connector",
      restart: "none",
    }]), null);
    const connectorRestart = {
      ...hot,
      kind: "connector",
      restart: "none",
    };
    const connector = { ...installed, kind: "connector" };
    assert.equal(chooseNpmUpdate("0.1.2", connector, [connectorRestart], { kernel: true }), "0.1.3");
    assert.equal(chooseNpmUpdate("0.1.2", connector, [{ ...connectorRestart, data_version: 2 }], { kernel: true }), null);
    assert.equal(chooseNpmUpdate("0.1.2", connector, [{ ...connectorRestart, rollback: "backup_required" as const }], { kernel: true }), null);
    assert.equal(chooseNpmUpdate("0.1.2", connector, [{ ...connectorRestart, permissions: ["events:read", "secrets"] }], { kernel: true }), null);
    assert.equal(chooseNpmUpdate("0.1.2", connector, [{ ...connectorRestart, plugin_dependencies: ["@regenicapi/other"] }], { kernel: true }), null);
    assert.equal(chooseNpmUpdate("0.1.2", connector, [connectorRestart], { kernel: true, authoritative: true }), null);
  });

  it("records rollback and does not advertise a hot restart for a connector", async () => {
    const refresh = new NpmReleaseRefresh();
    const document = await refresh.apply({
      format: 2,
      plugins: [{
        id: "@regenicapi/cursor-connector",
        versions: [{ version: "0.1.0", registry: "npm", engines: { regenic: "1.0" } }],
      }],
    }, {
      now: () => 0,
      fetchImpl: async () => Response.json({
        name: "@regenicapi/cursor-connector",
        time: { "0.1.1": "2026-12-14T00:00:00.000Z" },
        versions: {
          "0.1.1": {
            name: "@regenicapi/cursor-connector",
            version: "0.1.1",
            dist: { integrity: integrity("cursor") },
            regenic: {
              plugin: true,
              engines: { regenic: "1.0" },
              restart: "none",
              rollback: "blocked",
              plugin_dependencies: { "@regenicapi/other": "^1.0.0" },
              contributes: { drivers: ["cursorAgentDriver"] },
            },
          },
        },
      }),
    });
    const versions = (document as { plugins: Array<{ versions: Array<Record<string, unknown>> }> }).plugins[0].versions;
    const added = versions.find((item) => item.version === "0.1.1");
    assert.equal(added?.restart, "restart_kernel");
    assert.equal(added?.rollback, "blocked");
    assert.deepEqual(added?.plugin_dependencies, ["@regenicapi/other"]);
  });

  it("checks only the requested packages and reuses a restored result", async () => {
    let calls = 0;
    const refresh = new NpmReleaseRefresh();
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return Response.json(packument([appVersion("0.1.3", "仪表盘")]));
    };
    await refresh.apply(indexWith("0.1.2"), { ids: [], now: () => 0, fetchImpl });
    assert.equal(calls, 0);
    refresh.restore({
      packages: {
        "@regenicapi/regenic-insights": {
          fetchedAt: 0,
          name: "仪表盘",
          names: { zh: "仪表盘" },
          versions: [{ version: "0.1.3", registry: "npm" }],
        },
      },
    });
    const document = await refresh.apply(indexWith("0.1.2"), { now: () => 1_000, fetchImpl });
    const plugin = (document as { plugins: Array<{ versions: Array<{ version: string }> }> }).plugins[0];
    assert.equal(calls, 0);
    assert.deepEqual(plugin.versions.map((item) => item.version), ["0.1.3", "0.1.2"]);
  });
});
