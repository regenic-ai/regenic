const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { describe, it } = require("node:test");
const { forwardExtensionRequest, issuePageToken, pageTokenUsable, verifyAssertion } = require("../dist/index.js");

describe("extension forward", () => {
  it("M1-4.02 请求其他插件的应用路径", async () => {
    const { url, hits, close } = await listen();
    try {
      const other = await forwardExtensionRequest(url, {
        pluginId: "app-readonly",
        targetPluginId: "someone-else",
      });
      assert.equal(other.status, 404);
      assert.equal(hits.length, 0);
    } finally {
      await close();
    }
  });

  it("M1-4.04 成员通过页面触发写接口", async () => {
    const { url, hits, close } = await listen();
    const data = { value: "before" };
    try {
      const response = await forwardExtensionRequest(`${url}/write`, {
        method: "POST",
        pluginId: "app-readonly",
        targetPluginId: "app-readonly",
        role: "member",
        permissions: ["events:write"],
      });
      assert.equal(response.status, 403);
      assert.equal(data.value, "before");
      assert.equal(hits.length, 0);
    } finally {
      await close();
    }
  });

  it("M1-4.09 页面令牌调用插件列表或其他插件", async () => {
    const { url, hits, close } = await listen();
    try {
      const list = await forwardExtensionRequest(`${url}/v1/me/plugins`, {
        pluginId: "app-readonly",
        targetPluginId: "app-readonly",
        headers: { "x-regenic-page-token": "page" },
      });
      const other = await forwardExtensionRequest(`${url}/health`, {
        pluginId: "app-readonly",
        targetPluginId: "app-readonly",
        tokenPluginId: "someone-else",
        headers: { "x-regenic-page-token": "page" },
      });
      assert.equal(list.status, 401);
      assert.equal(other.status, 401);
      assert.equal(hits.length, 0);
    } finally {
      await close();
    }
  });

  it("M1-4.10 页面令牌过期", async () => {
    const issued = issuePageToken(1_000);
    assert.equal(pageTokenUsable(issued.expires_at, issued.expires_at), false);
    const { url, hits, close } = await listen();
    try {
      const response = await forwardExtensionRequest(`${url}/health`, {
        pluginId: "app-readonly",
        targetPluginId: "app-readonly",
        headers: { "x-regenic-page-token": issued.token },
        pageTokenExpiresAt: issued.expires_at,
        now: issued.expires_at,
      });
      assert.equal(response.status, 401);
      assert.equal(hits.length, 0);
    } finally {
      await close();
    }
  });

  it("M1-8.01 app-readonly 的令牌调用写消息接口", async () => {
    const { url, hits, close } = await listen();
    const data = { value: "before" };
    try {
      const response = await forwardExtensionRequest(`${url}/messages`, {
        method: "POST",
        pluginId: "app-readonly",
        targetPluginId: "app-readonly",
        role: "owner",
        permissions: ["events:read"],
      });
      assert.equal(response.status, 403);
      assert.equal(data.value, "before");
      assert.equal(hits.length, 0);
    } finally {
      await close();
    }
  });

  it("M1-8.04 代理转发给插件的请求", async () => {
    const { url, close } = await listen();
    try {
      const response = await forwardExtensionRequest(`${url}/echo`, {
        method: "POST",
        pluginId: "app-readonly",
        targetPluginId: "app-readonly",
        role: "admin",
        permissions: ["events:write"],
        user: { id: "user-1", role: "admin", pluginId: "app-readonly" },
        assertionSecret: "assertion-secret",
      });
      const assertion = JSON.parse(response.body)["x-regenic-user-assertion"];
      assert.deepEqual(verifyAssertion(assertion, "assertion-secret"), {
        id: "user-1",
        role: "admin",
        pluginId: "app-readonly",
      });
    } finally {
      await close();
    }
  });

  it("M1-8.05 插件后端带成员的凭证调用写接口", async () => {
    const { url, hits, close } = await listen();
    const data = { value: "before" };
    try {
      const response = await forwardExtensionRequest(`${url}/messages`, {
        method: "POST",
        pluginId: "app-readonly",
        targetPluginId: "app-readonly",
        role: "member",
        permissions: ["events:write"],
        user: { id: "member-1", role: "member", pluginId: "app-readonly" },
        assertionSecret: "assertion-secret",
      });
      assert.equal(response.status, 403);
      assert.equal(data.value, "before");
      assert.equal(hits.length, 0);
    } finally {
      await close();
    }
  });

  it("M1-8.12 extension_protocol 1 的插件经代理收到请求", async () => {
    const { url, close } = await listen();
    try {
      const response = await forwardExtensionRequest(`${url}/echo`, {
        pluginId: "app-readonly",
        targetPluginId: "app-readonly",
        extensionProtocol: "1",
        pageSecret: "page-secret",
        user: { id: "user-1", role: "owner", pluginId: "app-readonly" },
        assertionSecret: "assertion-secret",
      });
      const headers = JSON.parse(response.body);
      assert.equal(headers["x-regenic-page-secret"], "page-secret");
      assert.equal(response.status, 200);
    } finally {
      await close();
    }
  });
});

function listen() {
  const hits = [];
  const server = createServer((request, response) => {
    hits.push(request.url);
    response.end(JSON.stringify(request.headers));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        hits,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}
