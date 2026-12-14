import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  NPM_RELEASE_REFRESH_MS,
  NpmReleaseRefresh,
  selectHotNpmUpdate,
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

  it("reuses a result until forced or 12 hours pass", async () => {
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
  });

  it("loads a hot-reload release only after it has been public for 12 hours", () => {
    const aged = new Date(Date.now() - 13 * 60 * 60 * 1000).toISOString();
    const fresh = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    assert.equal(selectHotNpmUpdate("0.1.2", [
      { version: "0.1.3", compatible: true, restart: "none", published_at: aged },
      { version: "0.1.2", compatible: true, restart: "none", published_at: aged },
    ]), "0.1.3");
    assert.equal(selectHotNpmUpdate("0.1.2", [
      { version: "0.1.3", compatible: true, restart: "none", published_at: fresh },
    ]), null);
    assert.equal(selectHotNpmUpdate("0.1.3", [
      { version: "0.1.3", compatible: true, restart: "none", published_at: aged },
    ]), null);
    assert.equal(selectHotNpmUpdate("0.1.2", [
      { version: "0.1.3", compatible: true, restart: "restart_kernel", published_at: aged },
    ]), null);
    assert.equal(selectHotNpmUpdate("0.1.2", [
      { version: "0.1.3", compatible: false, restart: "none", published_at: aged },
    ]), null);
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
