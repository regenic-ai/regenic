const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { LOCAL_PROXY_HINT } = require("@regenic/connector-contract");
const {
  dshCliCatalogHint,
  dshSessionDriver,
  dshWebCatalogHint,
  probeDshCatalog,
  resetDshProbeCache,
} = require("../dist");

describe("DSH catalog probe", () => {
  it("tells the user to start dsh web, or install dsh first", () => {
    assert.equal(
      dshWebCatalogHint({ up: false, command_present: false, hosted: false }),
      "probe.webMissing",
    );
    assert.equal(
      dshWebCatalogHint({ up: false, command_present: true, hosted: false }),
      "probe.webDown",
    );
    assert.equal(
      dshWebCatalogHint({ up: true, command_present: true, hosted: false }),
      "probe.webReady",
    );
    assert.equal(
      dshWebCatalogHint({
        up: true,
        auth_required: true,
        command_present: true,
        hosted: false,
      }),
      "probe.webUnauthorized",
    );
    assert.deepEqual(
      dshWebCatalogHint({
        up: false,
        command_present: true,
        hosted: false,
        network_kind: "proxy",
      }),
      { literal: LOCAL_PROXY_HINT },
    );
    assert.equal(dshCliCatalogHint(false), "probe.cliMissing");
    assert.equal(dshCliCatalogHint(true), "probe.cliReady");
    const { dshCliVersionHint, DSH_CLI_VERSION } = require("../dist");
    assert.equal(dshCliVersionHint(undefined), "probe.cliMissing");
    assert.equal(dshCliVersionHint("0.0.1"), "probe.cliVersion");
    assert.equal(dshCliVersionHint(DSH_CLI_VERSION), "probe.cliReady");
  });

  it("probes dsh web and the local dsh binary from the driver", async () => {
    resetDshProbeCache();
    const fetches = [];
    const probe = await probeDshCatalog({
      env: {},
      now: () => 1,
      async fetch(url, init) {
        fetches.push({ url: String(url), method: init?.method });
        throw new Error("down");
      },
      async connect() {
        return "refused";
      },
      async probeCommand() {
        return false;
      },
    });
    assert.deepEqual(fetches, [
      { url: "http://127.0.0.1:3080/api/session/list", method: "POST" },
    ]);
    assert.equal(probe.services["dsh-web"].ready, false);
    assert.equal(probe.services["dsh-web"].hint, "probe.webMissing");
    assert.equal(probe.services["dsh-cli"].ready, false);
    assert.equal(typeof dshSessionDriver.probeCatalog, "function");
    resetDshProbeCache();
  });

  it("warns when fetch fails but the local port still accepts TCP", async () => {
    resetDshProbeCache();
    const probe = await probeDshCatalog({
      env: {},
      now: () => 1,
      async fetch() {
        throw new Error("fetch failed");
      },
      async connect() {
        return "ok";
      },
      async probeCommand() {
        return true;
      },
    });
    assert.equal(probe.services["dsh-web"].ready, false);
    assert.deepEqual(probe.services["dsh-web"].hint, { literal: LOCAL_PROXY_HINT });
    resetDshProbeCache();
  });

  it("marks dsh web ready without looking up the binary", async () => {
    resetDshProbeCache();
    let lookedUp = 0;
    const probe = await probeDshCatalog({
      env: {},
      now: () => 1,
      async fetch() {
        return Response.json({
          type: "server-response",
          rpcId: "catalog-probe",
          result: { ok: true, value: { items: [], hasMore: false } },
        });
      },
      async probeCommand() {
        lookedUp += 1;
        return false;
      },
    });
    assert.equal(probe.services["dsh-web"].ready, true);
    assert.equal(probe.services["dsh-web"].hint, "probe.webReady");
    assert.equal(probe.services["dsh-cli"].ready, true);
    assert.equal(lookedUp, 0);
    resetDshProbeCache();
  });

  it("asks for a token when dsh web rejects the current credential", async () => {
    resetDshProbeCache();
    const fetches = [];
    const probe = await probeDshCatalog({
      env: { REGENIC_DSH_TOKEN: "test-token" },
      now: () => 1,
      async fetch(url, init) {
        fetches.push({ url: String(url), headers: init.headers });
        return new Response("no", { status: 401 });
      },
    });
    assert.equal(probe.services["dsh-web"].ready, false);
    assert.equal(probe.services["dsh-web"].hint, "probe.webUnauthorized");
    assert.equal(probe.services["dsh-token"].ready, false);
    assert.equal(probe.services["dsh-token"].hint, "probe.webUnauthorized");
    assert.match(fetches[0].url, /\/connect\?token=test-token&interactions=none/u);
    assert.equal(fetches[0].headers.authorization, undefined);
    resetDshProbeCache();
  });

  it("reports an incompatible DSH API route instead of ready", async () => {
    resetDshProbeCache();
    const probe = await probeDshCatalog({
      env: { REGENIC_DSH_TOKEN: "test-token" },
      now: () => 1,
      async fetch(url) {
        if (String(url).includes("/connect?")) {
          return new Response(null, {
            status: 302,
            headers: {
              location: "./api/remote.mux",
              "set-cookie": "dsh-auth-test=api-cookie; Path=/",
            },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    assert.equal(probe.services["dsh-web"].ready, false);
    assert.equal(probe.services["dsh-web"].hint, "probe.webIncompatible");
    assert.equal(probe.services["dsh-web"].phase, "outdated");
    assert.ok(probe.services["dsh-web"].required_version);
    assert.equal(probe.services["dsh-token"].ready, true);
    resetDshProbeCache();
  });

  it("treats a different dsh version as not installed for this connector", async () => {
    resetDshProbeCache();
    const probe = await probeDshCatalog({
      env: {},
      now: () => 1,
      async fetch() {
        throw new Error("down");
      },
      async connect() {
        return "refused";
      },
      async probeVersion() {
        return "9.9.9";
      },
    });
    assert.equal(probe.services["dsh-cli"].ready, false);
    assert.equal(probe.services["dsh-cli"].hint, "probe.cliVersion");
    assert.equal(probe.services["dsh-cli"].phase, "outdated");
    assert.equal(probe.services["dsh-cli"].found_version, "9.9.9");
    resetDshProbeCache();
  });
});
