import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extensionProxyTarget,
  extensionSchemeHost,
  extensionSchemeOriginAllowed,
  extensionSchemeUrl,
} from "../src/main/extension-protocol.ts";
import { fetchKernelPage, forwardKernelPage } from "../src/main/extension-proxy.ts";

const KERNEL = "https://core.example.com";
const PROXY = "/v1/me/apps";

describe("remote app scheme", () => {
  it("gives each app one lowercase host and keeps odd ids one-to-one", () => {
    assert.equal(extensionSchemeHost("bioby.insights"), "bioby.insights");
    assert.equal(extensionSchemeHost("regenic.agent"), "regenic.agent");
    assert.equal(extensionSchemeHost("Acme.App"), `x--${Buffer.from("Acme.App").toString("hex")}`);
    assert.equal(extensionSchemeHost("@acme/app"), `x--${Buffer.from("@acme/app").toString("hex")}`);
    assert.notEqual(extensionSchemeHost("x--41"), "x--41");
  });

  it("builds page URLs with the same path rules as loopback pages", () => {
    assert.equal(extensionSchemeUrl("regenic.agent", "/"), "regenic-plugin://regenic.agent/");
    assert.equal(
      extensionSchemeUrl("bioby.insights", "/summary/recipe", "recipe_id=a&timezone=Asia/Shanghai"),
      "regenic-plugin://bioby.insights/summary/recipe?recipe_id=a&timezone=Asia%2FShanghai",
    );
    assert.equal(extensionSchemeUrl("regenic.agent", "//evil.example/x"), null);
    assert.equal(extensionSchemeUrl("regenic.agent", "/\\evil"), null);
  });

  it("maps only this app's scheme requests onto the kernel proxy", () => {
    assert.equal(
      extensionProxyTarget(`${KERNEL}/`, PROXY, "regenic.agent", "regenic-plugin://regenic.agent/api/state?x=1"),
      "https://core.example.com/v1/me/apps/regenic.agent/page/api/state?x=1",
    );
    assert.equal(extensionProxyTarget(KERNEL, PROXY, "regenic.agent", "regenic-plugin://bioby.insights/"), null);
    assert.equal(extensionProxyTarget(KERNEL, PROXY, "regenic.agent", "https://regenic.agent/"), null);
    assert.equal(extensionProxyTarget(KERNEL, "//evil.example", "regenic.agent", "regenic-plugin://regenic.agent/"), null);
  });

  it("keeps navigations on the app's own scheme origin", () => {
    assert.equal(extensionSchemeOriginAllowed("regenic.agent", "regenic-plugin://regenic.agent/next"), true);
    assert.equal(extensionSchemeOriginAllowed("regenic.agent", "regenic-plugin://bioby.insights/"), false);
    assert.equal(extensionSchemeOriginAllowed("regenic.agent", "https://core.example.com/"), false);
  });
});

describe("kernel page forwarding", () => {
  it("adds the personal key, drops page credentials and the scheme origin, and streams the body", async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const fake = (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return new Response("hello", {
        status: 200,
        headers: { "content-type": "text/plain", "content-encoding": "gzip", "set-cookie": "a=1" },
      });
    }) as unknown as typeof fetch;
    const request = new Request("regenic-plugin://regenic.agent/api/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "regenic-plugin://regenic.agent",
        "x-regenic-personal-key": "forged",
        "x-regenic-page-secret": "forged",
      },
      body: JSON.stringify({ text: "你好" }),
    });
    const response = await forwardKernelPage(request, { origin: KERNEL, pageProxy: PROXY, id: "regenic.agent", key: "k" }, fake);
    assert.ok(seen);
    const sent = seen as { url: string; init: RequestInit };
    assert.equal(sent.url, "https://core.example.com/v1/me/apps/regenic.agent/page/api/messages");
    const headers = sent.init.headers as Headers;
    assert.equal(headers.get("x-regenic-personal-key"), "k");
    assert.equal(headers.get("x-regenic-page-secret"), null);
    assert.equal(headers.get("origin"), null);
    assert.equal(headers.get("content-type"), "application/json");
    assert.equal(sent.init.redirect, "manual");
    assert.equal(await new Response(sent.init.body as ReadableStream).text(), JSON.stringify({ text: "你好" }));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-encoding"), null);
    assert.equal(response.headers.get("set-cookie"), "a=1");
    assert.equal(await response.text(), "hello");
  });

  it("passes redirects through and answers 404 or 502 without leaking", async () => {
    const redirect = (async () => new Response(null, { status: 302, headers: { location: "/landing" } })) as unknown as typeof fetch;
    const moved = await forwardKernelPage(
      new Request("regenic-plugin://regenic.agent/moved"),
      { origin: KERNEL, pageProxy: PROXY, id: "regenic.agent", key: null },
      redirect,
    );
    assert.equal(moved.status, 302);
    assert.equal(moved.headers.get("location"), "/landing");

    const other = await forwardKernelPage(
      new Request("regenic-plugin://bioby.insights/"),
      { origin: KERNEL, pageProxy: PROXY, id: "regenic.agent", key: "k" },
      redirect,
    );
    assert.equal(other.status, 404);

    const down = (async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch;
    const gone = await forwardKernelPage(
      new Request("regenic-plugin://regenic.agent/"),
      { origin: KERNEL, pageProxy: PROXY, id: "regenic.agent", key: "k" },
      down,
    );
    assert.equal(gone.status, 502);
  });

  it("reads a summary through the proxy with the personal key", async () => {
    let url = "";
    let key: string | undefined;
    const fake = (async (target: string, init: RequestInit) => {
      url = target;
      key = (init.headers as Record<string, string>)["x-regenic-personal-key"];
      return new Response('{"items":[]}', { status: 200 });
    }) as unknown as typeof fetch;
    const result = await fetchKernelPage(
      { origin: KERNEL, pageProxy: PROXY, id: "bioby.insights", key: "k" },
      "/summary/recipe?recipe_id=r1",
      { fetchImpl: fake },
    );
    assert.equal(url, "https://core.example.com/v1/me/apps/bioby.insights/page/summary/recipe?recipe_id=r1");
    assert.equal(key, "k");
    assert.deepEqual(result, { status: 200, body: '{"items":[]}' });
  });
});
