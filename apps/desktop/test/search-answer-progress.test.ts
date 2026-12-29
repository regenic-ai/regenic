import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { translate } from "../src/shared/i18n.ts";
import {
  searchAnswerConflictCopy,
  searchAnswerProgressCopy,
} from "../src/renderer/src/search-answer-progress.ts";
import type { PersonalSearchAnswerProgress } from "../src/renderer/src/types.ts";

function progress(
  overrides: Partial<PersonalSearchAnswerProgress> = {},
): PersonalSearchAnswerProgress {
  return {
    phase: "mapping",
    completed_batches: 1,
    total_batches: 3,
    processed_messages: 37,
    total_messages: 150,
    current_attempt: 1,
    max_attempts: 2,
    active_batches: 2,
    pending_batches: 0,
    retrying_batches: 0,
    max_parallelism: 3,
    ...overrides,
  };
}

describe("aggregate answer progress copy", () => {
  it("renders localized mapping progress from adaptive message counts", () => {
    const copy = searchAnswerProgressCopy(progress());

    assert.equal(
      translate("en", copy.key, copy.vars),
      "Reading messages · 1 / 3 batches done · 2 running (max 3) · 0 waiting · 37 / 150 messages read.",
    );
    assert.equal(
      translate("zh", copy.key, copy.vars),
      "正在阅读消息 · 已完成 1 / 3 批 · 2 批进行中（最多 3 批）· 0 批等待中 · 已读 37 / 150 条消息。",
    );
  });

  it("uses retry and reduction translation keys", () => {
    const retry = searchAnswerProgressCopy(progress({
      current_attempt: 2,
      retrying_batches: 1,
    }));
    const reducing = searchAnswerProgressCopy(progress({
      phase: "reducing",
      completed_batches: 3,
      processed_messages: 150,
      current_attempt: 1,
      max_attempts: 1,
    }));

    assert.equal(retry.key, "search.answer.progress.mappingRetry");
    assert.match(translate("en", retry.key, retry.vars), /attempt 2 \/ 2/);
    assert.match(translate("zh", retry.key, retry.vars), /第 2 \/ 2 次/);
    assert.equal(reducing.key, "search.answer.progress.reducing");
    assert.match(translate("en", reducing.key, reducing.vars), /^Combining results/);
    assert.match(translate("zh", reducing.key, reducing.vars), /^正在汇总结果/);
  });

  it("announces planning before mapping in both locales", () => {
    const planning = searchAnswerProgressCopy(progress({
      phase: "planning",
      completed_batches: 0,
      processed_messages: 0,
      active_batches: 1,
      pending_batches: 3,
      max_parallelism: 1,
    }));
    assert.equal(planning.key, "search.answer.progress.planning");
    assert.match(translate("en", planning.key, planning.vars), /^Planning/);
    assert.match(translate("zh", planning.key, planning.vars), /^正在规划/);
  });

  it("only creates a warning for nonzero conflicts", () => {
    assert.equal(searchAnswerConflictCopy(progress()), null);

    const warning = searchAnswerConflictCopy(progress({ conflict_count: 2 }));
    assert.ok(warning);
    assert.match(translate("en", warning.key, warning.vars), /^2 conflicting facts/);
    assert.match(translate("zh", warning.key, warning.vars), /已排除 2 条相互冲突的事实/);
  });
});
