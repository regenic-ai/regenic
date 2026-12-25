const assert = require("node:assert/strict");
const http = require("node:http");
const { once } = require("node:events");
const { describe, it } = require("node:test");
const { isolatedHost } = require("./support/isolated-host.cjs");
const { AppHostService } = require("../dist/app-host.service");
const {
  appPageTarget,
  proxiedLocation,
  proxiedRequestHeaders,
} = require("../dist/app-page-proxy.controller");

const KEY = { "x-regenic-personal-key": "synthetic-key" };

async function fakeApp(t) {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
      if (req.url === "/moved") {
        res.writeHead(302, { location: `http://127.0.0.1:${server.address().port}/landing?from=moved` });
        res.end();
        return;
      }
      if (req.url === "/events") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: first\n\n");
        return;
      }
      res.writeHead(200, { "content-type": "text/plain", "set-cookie": "s=1; Path=/" });
      res.end(`ok ${req.method} ${req.url}`);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { port: server.address().port, seen };
}

function hostApp(app, entry) {
  const host = app.get(AppHostService);
  host.app = (id) => (id === entry?.id ? entry : null);
}

describe("app page proxy helpers", () => {
  it("keeps the page path and query on the app's loopback origin", () => {
    assert.equal(
      appPageTarget("/v1/me/apps/regenic.insights/page/stats/day?recipe_id=r1&theme=dark", 4100),
      "http://127.0.0.1:4100/stats/day?recipe_id=r1&theme=dark",
    );
    assert.equal(appPageTarget("/v1/me/apps/regenic.insights/page/", 4100), "http://127.0.0.1:4100/");
    assert.equal(appPageTarget("/v1/me/apps/regenic.insights/page//evil.example/x", 4100), null);
    assert.equal(appPageTarget("/v1/me/apps/regenic.insights/page/a\\b", 4100), null);
    assert.equal(appPageTarget("/v1/me/apps/regenic.insights/other/x", 4100), null);
  });

  it("rewrites only redirects onto the app's own loopback origin", () => {
    assert.equal(proxiedLocation("http://127.0.0.1:4100/next?a=1#h", 4100), "/next?a=1#h");
    assert.equal(proxiedLocation("http://127.0.0.1:4200/next", 4100), "http://127.0.0.1:4200/next");
    assert.equal(proxiedLocation("https://example.com/", 4100), "https://example.com/");
    assert.equal(proxiedLocation("/relative", 4100), "/relative");
  });

  it("drops kernel credentials and hop-by-hop headers, then adds the page secret", () => {
    const headers = proxiedRequestHeaders({
      host: "kernel.example",
      connection: "keep-alive",
      "x-regenic-personal-key": "k",
      "x-regenic-plugin-token": "t",
      "x-regenic-page-secret": "forged",
      "x-regenic-user-assertion": "forged",
      accept: "text/html",
      cookie: "s=1",
    }, "real-secret");
    assert.deepEqual(headers, { accept: "text/html", cookie: "s=1", "x-regenic-page-secret": "real-secret" });
  });
});

describe("app page proxy route", () => {
  it("forwards pages, bodies, redirects and event streams to a ready app", async (t) => {
    const { app } = await isolatedHost(t);
    const origin = await app.getUrl();
    const upstream = await fakeApp(t);
    hostApp(app, {
      id: "regenic.insights", status: "ready", port: upstream.port, protocol: "1", page_secret: "page-secret",
    });

    const page = await fetch(`${origin}/v1/me/apps/regenic.insights/page/stats?day=2026-12-25`, { headers: KEY });
    assert.equal(page.status, 200);
    assert.equal(await page.text(), "ok GET /stats?day=2026-12-25");
    assert.equal(page.headers.get("set-cookie"), "s=1; Path=/");
    const first = upstream.seen.at(-1);
    assert.equal(first.headers["x-regenic-page-secret"], "page-secret");
    assert.equal(first.headers["x-regenic-personal-key"], undefined);

    const posted = await fetch(`${origin}/v1/me/apps/regenic.insights/page/api/notes`, {
      method: "POST",
      headers: { ...KEY, "content-type": "application/json" },
      body: JSON.stringify({ text: "你好" }),
    });
    assert.equal(posted.status, 200);
    assert.equal(upstream.seen.at(-1).body, JSON.stringify({ text: "你好" }));

    const form = await fetch(`${origin}/v1/me/apps/regenic.insights/page/api/form`, {
      method: "POST",
      headers: { ...KEY, "content-type": "application/x-www-form-urlencoded" },
      body: "a=1&b=%E4%BD%A0",
    });
    assert.equal(form.status, 200);
    assert.equal(upstream.seen.at(-1).body, "a=1&b=%E4%BD%A0");

    const plain = await fetch(`${origin}/v1/me/apps/regenic.insights/page/api/blob`, {
      method: "PUT",
      headers: { ...KEY, "content-type": "application/octet-stream" },
      body: Buffer.from("raw bytes"),
    });
    assert.equal(plain.status, 200);
    assert.equal(upstream.seen.at(-1).body, "raw bytes");

    const moved = await fetch(`${origin}/v1/me/apps/regenic.insights/page/moved`, { headers: KEY, redirect: "manual" });
    assert.equal(moved.status, 302);
    assert.equal(moved.headers.get("location"), "/landing?from=moved");

    const controller = new AbortController();
    const events = await fetch(`${origin}/v1/me/apps/regenic.insights/page/events`, {
      headers: KEY,
      signal: controller.signal,
    });
    assert.equal(events.headers.get("content-type"), "text/event-stream");
    assert.equal(events.headers.get("x-accel-buffering"), "no");
    const reader = events.body.getReader();
    const { value } = await reader.read();
    assert.equal(Buffer.from(value).toString("utf8"), "data: first\n\n");
    controller.abort();
  });

  it("refuses apps this kernel does not host or has not started", async (t) => {
    const { app } = await isolatedHost(t);
    const origin = await app.getUrl();
    hostApp(app, { id: "regenic.agent", status: "starting", port: 4100, protocol: "1", page_secret: "s" });
    const missing = await fetch(`${origin}/v1/me/apps/regenic.other/page/`, { headers: KEY });
    assert.equal(missing.status, 404);
    const starting = await fetch(`${origin}/v1/me/apps/regenic.agent/page/`, { headers: KEY });
    assert.equal(starting.status, 503);
  });

  it("answers 502 when the app process is gone", async (t) => {
    const { app } = await isolatedHost(t);
    const origin = await app.getUrl();
    const probe = http.createServer();
    probe.listen(0, "127.0.0.1");
    await once(probe, "listening");
    const port = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));
    hostApp(app, { id: "regenic.agent", status: "ready", port, protocol: "1", page_secret: "s" });
    const gone = await fetch(`${origin}/v1/me/apps/regenic.agent/page/`, { headers: KEY });
    assert.equal(gone.status, 502);
  });
});
