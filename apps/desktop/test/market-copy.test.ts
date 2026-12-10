import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { en, zh } from "../src/shared/messages.ts";

const MARKET_KEYS = /^(plugins|market)\./;

describe("market copy", () => {
  it("M2-6.05 桌面端市场文案模块", () => {
    const keys = Object.keys(en).filter((key) => MARKET_KEYS.test(key));
    assert.ok(keys.length > 50);
    const output = keys.flatMap((key) => [zh[key as keyof typeof en], en[key as keyof typeof en]]).join("\n");
    assert.doesNotMatch(output, /已验证/);
    assert.doesNotMatch(output, /\bverified\b/i);
  });
});
