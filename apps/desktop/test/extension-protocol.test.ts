import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extensionBrowserLink,
  extensionLoopbackUrl,
  extensionOriginAllowed,
  extensionProtocolSupported,
} from "../src/main/extension-protocol.ts";

describe("extension protocol compatibility", () => {
  it("accepts major 1 and rejects a different major", () => {
    assert.equal(extensionProtocolSupported("1"), true);
    assert.equal(extensionProtocolSupported("1.0"), true);
    assert.equal(extensionProtocolSupported("1.2"), true);
    assert.equal(extensionProtocolSupported(" 1.0 "), true);
    assert.equal(extensionProtocolSupported("2"), false);
    assert.equal(extensionProtocolSupported("2.0"), false);
    assert.equal(extensionProtocolSupported("10"), false);
    assert.equal(extensionProtocolSupported("10.0"), false);
    assert.equal(extensionProtocolSupported("11"), false);
    assert.equal(extensionProtocolSupported("1.2.3"), false);
    assert.equal(extensionProtocolSupported(""), false);
    assert.equal(extensionProtocolSupported(1), false);
  });

  it("keeps extension pages on their own loopback origin", () => {
    assert.equal(extensionLoopbackUrl(4310, "/"), "http://127.0.0.1:4310/");
    assert.equal(
      extensionLoopbackUrl(4310, "/summary/recipe", "recipe_id=a&timezone=Asia/Shanghai"),
      "http://127.0.0.1:4310/summary/recipe?recipe_id=a&timezone=Asia%2FShanghai",
    );
    assert.equal(extensionLoopbackUrl(4310, "@evil.example/path"), null);
    assert.equal(extensionLoopbackUrl(4310, "//evil.example/path"), null);
    assert.equal(extensionLoopbackUrl(4310, "http://evil.example/path"), null);
    assert.equal(extensionLoopbackUrl(4310, "/\\evil"), null);
  });

  it("keeps later navigations on the extension origin and sends only web links out", () => {
    assert.equal(extensionOriginAllowed(4310, "http://127.0.0.1:4310/next"), true);
    assert.equal(extensionOriginAllowed(4310, "http://127.0.0.1:4311/next"), false);
    assert.equal(extensionOriginAllowed(4310, "https://127.0.0.1:4310/next"), false);
    assert.equal(extensionOriginAllowed(4310, "file:///tmp/secret"), false);
    assert.equal(extensionBrowserLink("https://example.com/docs"), true);
    assert.equal(extensionBrowserLink("http://127.0.0.1:4310/"), true);
    assert.equal(extensionBrowserLink("file:///tmp/secret"), false);
    assert.equal(extensionBrowserLink("javascript:alert(1)"), false);
  });
});
