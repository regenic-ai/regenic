const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { channelRecord, runUsage, surfaceFromParts } = require("../dist");

describe("conversation attributes and run usage", () => {
  it("keeps a string bag on the record and drops money or a model", () => {
    const record = channelRecord({
      channel: "crm-delivery",
      kind: "assistant",
      direction: "outbound",
      external_id: "order-1:context",
      occurred_at: "2026-08-21T00:00:00.000Z",
      actor_id: "order",
      scope_id: "order-1",
      text: "订单",
      conversation_attributes: { delivery_status: "待发布", "Bad-Key": "no", "": "no" },
    });
    const surface = surfaceFromParts(record.content);
    assert.deepEqual(surface.conversation_attributes, { delivery_status: "待发布" });
    assert.equal("usage" in surface, false);
    assert.equal(runUsage({
      uncached_input_tokens: 2,
      output_tokens: 1,
      cost_amount: "1.00",
      cost_currency: "USD",
      model: "hidden",
    }).uncached_input_tokens, 2);
    assert.equal(runUsage({ cost_amount: "1.00", cost_currency: "USD" }), undefined);
  });

  it("treats an empty bag as a clear and omits a missing bag", () => {
    const cleared = surfaceFromParts(channelRecord({
      channel: "crm-delivery",
      kind: "assistant",
      direction: "outbound",
      external_id: "order-1:context",
      occurred_at: "2026-08-21T00:00:00.000Z",
      actor_id: "order",
      scope_id: "order-1",
      text: "订单",
      conversation_attributes: {},
    }).content);
    assert.deepEqual(cleared.conversation_attributes, {});
    const untouched = surfaceFromParts(channelRecord({
      channel: "crm-delivery",
      kind: "user",
      direction: "inbound",
      external_id: "order-1:mail",
      occurred_at: "2026-08-21T00:01:00.000Z",
      actor_id: "user",
      scope_id: "order-1",
      text: "没有这张表",
    }).content);
    assert.equal("conversation_attributes" in untouched, false);
  });

  it("ignores a bag whose keys are all invalid", () => {
    const surface = surfaceFromParts(channelRecord({
      channel: "crm-delivery",
      kind: "assistant",
      direction: "outbound",
      external_id: "order-1:context",
      occurred_at: "2026-08-21T00:00:00.000Z",
      actor_id: "order",
      scope_id: "order-1",
      text: "订单",
      conversation_attributes: { "Bad-Key": "no" },
    }).content);
    assert.equal("conversation_attributes" in surface, false);
  });

  it("keeps a native type and purpose on an activity record", () => {
    const record = channelRecord({
      channel: "dsh",
      kind: "system",
      direction: "inbound",
      external_id: "sess:4",
      occurred_at: "2026-08-21T00:00:00.000Z",
      actor_id: "assistant",
      scope_id: "sess",
      type: "activity",
      native_type: "tool/call",
      purpose: "tool",
      text: "bash",
      attrs: { payload: { name: "bash" } },
    });
    const surface = surfaceFromParts(record.content);
    assert.equal(record.type, "activity");
    assert.equal(surface.native_type, "tool/call");
    assert.equal(surface.purpose, "tool");
    assert.deepEqual(record.attrs, { payload: { name: "bash" } });
  });
});
