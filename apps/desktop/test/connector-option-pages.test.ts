import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  appendConnectorOptionsPage,
  connectorChoicesLocked,
  connectorListedOptions,
  connectorOptionsChrome,
  connectorOptionsLoadMore,
  connectorOptionsRetry,
  connectorOptionPagesForRequest,
  type ConnectorOptionPages,
} from "../src/renderer/src/connector-option-pages.ts";

describe("connector options request boundaries", () => {
  const initial: ConnectorOptionPages = {
    requestKey: "source:a:query",
    cursor: "50",
    page: { options: [{ value: "a", label: "A" }], next_cursor: "50" },
  };

  it("resets the cursor and pages together when a dependency, search or connector changes", () => {
    assert.equal(connectorOptionPagesForRequest(initial, initial.requestKey), initial);
    for (const requestKey of ["source:b:query", "source:a:new-search", "other:a:query"]) {
      assert.deepEqual(connectorOptionPagesForRequest(initial, requestKey), { requestKey, page: { options: [] } });
    }
    assert.equal(initial.cursor, "50");
  });

  it("ignores late results from another request or cursor", () => {
    const page = { options: [{ value: "old", label: "Old" }] };
    assert.equal(appendConnectorOptionsPage(initial, "previous-request", "50", page), initial);
    assert.equal(appendConnectorOptionsPage(initial, initial.requestKey, undefined, page), initial);
  });

  it("merges overlapping pages by ID, updates labels and uses the new cursor", () => {
    assert.deepEqual(appendConnectorOptionsPage(initial, initial.requestKey, "50", {
      options: [{ value: "a", label: "Updated" }, { value: "b", label: "B" }], next_cursor: "100",
    }).page, {
      options: [{ value: "a", label: "Updated" }, { value: "b", label: "B" }], next_cursor: "100",
    });
  });

  it("shows saved choices while browsing and only name matches while searching", () => {
    const matches = [{ value: "new", label: "合伙周会" }];
    const saved = [
      { value: "design", label: "设计组" },
      { value: "partner", label: "合伙群" },
    ];
    assert.deepEqual(connectorListedOptions("", matches, saved), [...saved, ...matches]);
    assert.deepEqual(connectorListedOptions("合伙", matches, saved), [
      { value: "partner", label: "合伙群" },
      ...matches,
    ]);
    assert.deepEqual(connectorListedOptions("不存在", [], saved), []);
  });

  it("ends one search pause before offering another", () => {
    assert.deepEqual(connectorOptionsChrome({
      query: "合伙", listedCount: 0, nextCursor: "s:0:p2", pending: true, loading: false, error: false,
    }), { status: "searching" });
    assert.deepEqual(connectorOptionsChrome({
      query: "合伙", listedCount: 0, nextCursor: "s:0:p2", pending: false, loading: false, error: false,
    }), { notice: "unfinished", continueLabel: "keepSearching" });
    assert.deepEqual(connectorOptionsChrome({
      query: "合伙", listedCount: 0, pending: false, loading: false, error: false,
    }), { notice: "noMatches" });
    assert.deepEqual(connectorOptionsChrome({
      query: "合伙", listedCount: 1, nextCursor: "s:0:p2", pending: false, loading: false, error: false,
    }), { continueLabel: "keepSearching" });
    assert.deepEqual(connectorOptionsChrome({
      query: "", listedCount: 2, nextCursor: "p:next", pending: true, loading: false, error: false,
    }), { status: "loading", continueLabel: "moreOptions" });
    assert.deepEqual(connectorOptionsChrome({
      query: "合伙", listedCount: 0, nextCursor: "s:0:p2", pending: false, loading: false, error: true,
    }), {});
  });

  it("retries the slice that failed without dropping rows already shown", () => {
    const failed = {
      ...initial,
      pending: false,
      error: true,
      attempt: 2,
    };
    const again = connectorOptionsLoadMore(failed, true);
    assert.equal(again.cursor, "50");
    assert.equal(again.attempt, 3);
    assert.equal(again.pending, true);
    assert.equal(again.error, false);
    assert.deepEqual(again.page.options, failed.page.options);
    const retried = connectorOptionsRetry(failed);
    assert.equal(retried.cursor, failed.cursor);
    assert.equal(retried.attempt, 3);
    assert.deepEqual(retried.page.options, failed.page.options);
    assert.equal(connectorOptionsLoadMore({ ...failed, pending: true }, true).attempt, 2);
    assert.equal(connectorOptionsLoadMore(failed, false), failed);
  });

  it("leaves choices usable once a page is on screen", () => {
    assert.equal(connectorChoicesLocked(true, 0, true), true);
    assert.equal(connectorChoicesLocked(true, 2, true), false);
    assert.equal(connectorChoicesLocked(false, 0, true), false);
    assert.equal(connectorChoicesLocked(false, 2, false), true);
  });

  it("replaces the first page on retry and clears an exhausted cursor", () => {
    assert.deepEqual(appendConnectorOptionsPage({ ...initial, cursor: undefined },
      initial.requestKey, undefined, { options: [{ value: "b", label: "B" }] }).page,
    { options: [{ value: "b", label: "B" }] });
  });
});
