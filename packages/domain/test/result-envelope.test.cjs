const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const {
  answerSummary,
  failureReason,
  handleFromHttp,
  normalizeResult,
  resultText,
  runItemsFromHandle,
  runResultFace,
  workFaceOf,
} = require("../dist");

const ITEM = { id: "w1", status: "done", updated_at: "2026-12-25T00:00:00.000Z" };

// One row per outcome. Every projection must agree on what is an answer and what is a failure.
const CASES = [
  {
    name: "message",
    status: "completed",
    result: { summary: "Here is the answer", kind: "message" },
    normalized: { summary: "Here is the answer", kind: "message" },
    answer: "Here is the answer",
    text: "Here is the answer",
  },
  {
    name: "quiet",
    status: "completed",
    result: { summary: "QUIET", kind: "quiet" },
    normalized: { summary: "QUIET", kind: "quiet" },
    text: "QUIET",
  },
  {
    name: "empty",
    status: "completed",
    result: { summary: "", kind: "empty" },
    normalized: { summary: "", kind: "empty" },
  },
  {
    name: "truncated",
    status: "completed",
    result: { summary: "Partial", kind: "truncated", reason: "max_tokens" },
    normalized: { summary: "Partial", kind: "truncated", reason: "max_tokens" },
    text: "Partial",
  },
  {
    name: "error",
    status: "failed",
    result: { summary: "", kind: "error", reason: "Credentials expired" },
    normalized: { summary: "", kind: "error", reason: "Credentials expired" },
    failure: "Credentials expired",
  },
  {
    name: "legacy success",
    status: "completed",
    result: { summary: "Old answer" },
    normalized: { summary: "Old answer", kind: "message" },
    answer: "Old answer",
    text: "Old answer",
  },
  {
    name: "legacy failure",
    status: "failed",
    result: { summary: "Unknown executor" },
    normalized: { summary: "Unknown executor", kind: "error", reason: "Unknown executor" },
    failure: "Unknown executor",
  },
];

describe("result envelope projections", () => {
  for (const row of CASES) {
    it(`projects a ${row.name} result the same way everywhere`, () => {
      const normalized = normalizeResult(row.result, row.status);
      assert.deepEqual(normalized, row.normalized);
      assert.deepEqual(normalizeResult(normalized, row.status), normalized, "normalizing is idempotent");
      assert.equal(answerSummary(normalized), row.answer);
      assert.equal(failureReason(normalized), row.failure);
      if (row.failure) assert.equal(answerSummary(normalized), undefined);

      const face = runResultFace({ status: row.status, result: row.result });
      assert.equal(face.kind, row.normalized.kind);
      assert.equal(face.text, row.text);
      assert.equal(face.failure_reason, row.failure);

      const run = { executor_type: "test", status: row.status, result: row.result, updated_at: ITEM.updated_at };
      const work = workFaceOf({ ...ITEM, status: row.status === "failed" ? "failed" : "done" }, undefined, run);
      assert.equal(work.result_kind, row.normalized.kind);
      assert.equal(work.result_summary, row.text);
      assert.equal(work.failure_reason, row.failure);
      assert.equal(work.has_result, Boolean(row.text || row.failure));

      const items = runItemsFromHandle({ status: row.status, result: row.result });
      const answer = items.find((item) => item.kind === "result");
      assert.deepEqual(answer?.body, row.answer ? { summary: row.answer } : undefined);
    });
  }

  it("returns a result that already fits unchanged", () => {
    const result = { summary: "done", kind: "message", usage: { output_tokens: 3 } };
    assert.equal(normalizeResult(result, "completed"), result);
  });

  it("treats an answer on a failed run as the failure reason", () => {
    assert.deepEqual(normalizeResult({ summary: "half", kind: "message" }, "failed"), {
      summary: "half", kind: "error", reason: "half",
    });
    assert.deepEqual(normalizeResult({ summary: "" }, "failed"), {
      summary: "failed", kind: "error", reason: "failed",
    });
    assert.equal(resultText(normalizeResult({ summary: "  " }, "completed")), undefined);
  });

  it("accepts an HTTP error that carries only a reason", () => {
    const handle = handleFromHttp({
      status: "failed",
      external_run_id: "r1",
      result: { kind: "error", reason: "Quota exceeded" },
    });
    assert.equal(handle.result.kind, "error");
    assert.equal(handle.result.summary, "");
    assert.equal(failureReason(handle.result), "Quota exceeded");
    assert.equal(
      handleFromHttp({ status: "completed", external_run_id: "r1", result: { summary: " " } }).result,
      undefined,
    );
  });
});
