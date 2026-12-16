const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { describe, it } = require("node:test");
const { appProxyTarget, forwardAppPage, readAppPageRequest } = require("../dist/app-proxy");

function listen(handler) {
  const server = createServer(handler);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({
        server,
        port,
        close: () => new Promise((done, fail) => server.close((error) => error ? fail(error) : done())),
      });
    });
  });
}

describe("app page proxy", () => {
  it("reads the app id and keeps the page path and query", () => {
    assert.deepEqual(
      readAppPageRequest("/v1/me/extensions/bioby.insights/page/?theme=dark&recipe_id=a"),
      { id: "bioby.insights", suffix: "/?theme=dark&recipe_id=a" },
    );
    assert.deepEqual(
      readAppPageRequest("/v1/me/extensions/bioby.insights/page/health"),
      { id: "bioby.insights", suffix: "/health" },
    );
    assert.equal(readAppPageRequest("/v1/me/extensions"), null);
    assert.equal(readAppPageRequest("/v1/me/extensions/bioby.insights"), null);
    assert.equal(appProxyTarget(80, "//evil.example/path"), null);
    assert.equal(appProxyTarget(80, "/\\evil"), null);
  });

  it("forwards to the app loopback and hides the personal key", async () => {
    let seen = null;
    const app = await listen((request, response) => {
      seen = {
        url: request.url,
        secret: request.headers["x-regenic-page-secret"],
        personal: request.headers["x-regenic-personal-key"],
      };
      response.writeHead(302, { location: `http://127.0.0.1:${app.port}/next` });
      response.end();
    });
    const proxy = await listen((request, response) => {
      forwardAppPage({
        port: app.port,
        pageSecret: "page-secret",
        pathAndQuery: "/?theme=dark",
        request,
        response,
      });
    });
    try {
      const response = await fetch(`http://127.0.0.1:${proxy.port}/v1/me/extensions/bioby.insights/page/`, {
        redirect: "manual",
        headers: {
          "x-regenic-personal-key": "owner-key",
          "x-regenic-page-secret": "from-the-browser",
        },
      });
      assert.equal(response.status, 302);
      assert.equal(response.headers.get("location"), "/next");
      assert.equal(seen.url, "/?theme=dark");
      assert.equal(seen.secret, "page-secret");
      assert.equal(seen.personal, undefined);
    } finally {
      await proxy.close();
      await app.close();
    }
  });
});
