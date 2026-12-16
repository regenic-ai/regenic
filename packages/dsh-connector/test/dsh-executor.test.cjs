const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { composeDshStdin, dshPromptOf, dshSkillOf, dshTaskExecutor } = require("../dist");
const { bindDshSessionUsage, dshUsageCheckpoint, rememberDshUsageBaseline } = require("../dist/dsh-run-usage");

function ctx(overrides = {}) {
  return {
    org_id: "local-owner",
    env: {},
    spawnSysout: async () => ({ source: "dsh", target: "session-1" }),
    writeStdin: async () => undefined,
    listPrompts: async () => [],
    readTranscript: async () => null,
    ...overrides,
  };
}

describe("dshTaskExecutor", () => {
  it("starts a session through the executor context, not a private HTTP client", async () => {
    const created = [];
    const sent = [];
    const handle = await dshTaskExecutor.start(
      {
        work_item: { id: "w1", thread_id: "feishu:oc_1" },
        recipe: { id: "r1", executor_type: "dsh", executor_config: {} },
        evidence_text: "please handle the ticket",
      },
      ctx({
        spawnSysout: async () => {
          created.push("dsh:session-1");
          return { source: "dsh", target: "session-1" };
        },
        writeStdin: async (thread, text) => {
          sent.push(`${thread.source}:${thread.target}:${text}`);
        },
      }),
    );
    assert.equal(handle.status, "running");
    assert.equal(handle.agent_thread_id, "dsh:session-1");
    assert.equal(created.length, 1);
    assert.match(sent[0], /please handle the ticket/);
    assert.equal(dshTaskExecutor.catalog().executor_type, "dsh");
    assert.equal(dshTaskExecutor.catalog().attach, "absentee");
    assert.equal(dshTaskExecutor.catalog().fields[0].key, "skill");
    assert.equal(dshTaskExecutor.catalog().fields[0].kind, "text");
    assert.equal(dshTaskExecutor.catalog().fields.some((field) => field.key === "prompt"), false);
    assert.equal(dshTaskExecutor.capabilities().prompts, true);
    assert.equal(dshTaskExecutor.capabilities().local_workspace, true);
    assert.equal(dshTaskExecutor.capabilities().wait, true);
  });

  it("loads short history through AGENTS.md and keeps stdin as the current task", async () => {
    const written = [];
    const spawned = [];
    const sent = [];
    await dshTaskExecutor.start(
      {
        work_item: {
          id: "w1",
          thread_id: "feishu:oc_1",
          record_class: "utterance",
          thread_facet: "chat",
        },
        recipe: { id: "r1", executor_type: "dsh", executor_config: {} },
        evidence_text: "inline history should not be sent",
        attribute_change: {
          event_id: "evt-1",
          ordinal: 3,
          changed_keys: ["status"],
          before: null,
          after: { status: "open" },
        },
        conversation: {
          current_line: "user: 帮我回一下",
          background: "熊峰: 上周那单怎么了",
          omitted: false,
        },
      },
      ctx({
        writeWorkFiles: async (files) => {
          written.push(files);
          return { cwd: "/tmp/work-context/w1" };
        },
        spawnSysout: async (options) => {
          spawned.push(options);
          return { source: "dsh", target: "session-1" };
        },
        writeStdin: async (_thread, text) => {
          sent.push(text);
        },
      }),
    );
    assert.equal(written[0]["conversation.md"], undefined);
    assert.match(written[0]["AGENTS.md"], /## Prior turns/);
    assert.match(written[0]["AGENTS.md"], /上周那单怎么了/);
    assert.deepEqual(spawned[0], { cwd: "/tmp/work-context/w1" });
    assert.match(sent[0], /<current>\nuser: 帮我回一下\n<\/current>/);
    assert.match(sent[0], /Column change 3/);
    assert.match(sent[0], /status: open/);
    assert.equal(sent[0].includes("inline history should not be sent"), false);
    assert.equal(sent[0].includes("上周那单怎么了"), false);
    assert.equal(sent[0].includes("conversation.md"), false);

    const remoteSent = [];
    await dshTaskExecutor.start(
      {
        work_item: { id: "w1", thread_id: "feishu:oc_1" },
        recipe: { id: "r1", executor_type: "dsh", executor_config: {} },
        evidence_text: "inline history for a remote DSH",
        conversation: {
          current_line: "user: 帮我回一下",
          background: "熊峰: 上周那单怎么了",
        },
      },
      ctx({
        env: { REGENIC_DSH_BASE_URL: "http://dsh.internal:3080" },
        writeWorkFiles: async () => ({ cwd: "/tmp/unused" }),
        writeStdin: async (_thread, text) => {
          remoteSent.push(text);
        },
      }),
    );
    assert.equal(remoteSent[0], "inline history for a remote DSH");
  });

  it("composes skill and prompt ahead of the work evidence", async () => {
    assert.equal(dshPromptOf({ prompt: "  reply in three lines  " }), "reply in three lines");
    assert.equal(dshPromptOf({ instruction: "legacy playbook" }), "legacy playbook");
    assert.equal(dshSkillOf({ skill: " review " }), "review");
    assert.equal(
      composeDshStdin({
        skill: "review",
        prompt: "Check the repo, then reply.",
        evidence_text: "please handle the ticket",
      }),
      "SKILL review\nCheck the repo, then reply.\n\nWORK\nplease handle the ticket",
    );
    assert.equal(
      composeDshStdin({
        instruction: "Check the repo, then reply.",
        evidence_text: "please handle the ticket",
      }),
      "Check the repo, then reply.\n\nWORK\nplease handle the ticket",
    );
    assert.equal(
      composeDshStdin({ evidence_text: "please handle the ticket" }),
      "please handle the ticket",
    );

    const sent = [];
    await dshTaskExecutor.start(
      {
        work_item: { id: "w1", thread_id: "feishu:oc_1" },
        recipe: {
          id: "r1",
          executor_type: "dsh",
          executor_config: { skill: "review" },
        },
        task_instruction: "Reply with a decision.",
        evidence_text: "please handle the ticket",
      },
      ctx({
        writeStdin: async (_thread, text) => {
          sent.push(text);
        },
      }),
    );
    assert.equal(
      sent[0],
      "SKILL review\nReply with a decision.\n\nWORK\nplease handle the ticket",
    );
  });

  it("distinguishes partial observations from a confirmed empty snapshot", async () => {
    const run = { id: "run-1", agent_thread_id: "dsh:session-1", status: "waiting_human" };
    const question = { prompt_id: "p2", presentation: "choice", questions: [] };
    const partial = await dshTaskExecutor.status(run, ctx({
      promptSnapshot: async () => undefined,
      listPrompts: async () => [question],
    }));
    assert.equal(partial.prompts, undefined);
    assert.deepEqual(partial.prompt_updates, [question]);
    const complete = await dshTaskExecutor.status(run, ctx({
      promptSnapshot: async () => [],
      listPrompts: async () => { throw new Error("complete snapshots take precedence"); },
    }));
    assert.deepEqual(complete.prompts, []);
  });

  it("clears old questions while preserving approvals after an empty question projection", async () => {
    const approval = { prompt_id: "a:pending:1", presentation: "approval", questions: [] };
    const handle = await dshTaskExecutor.status({
      id: "run-1", agent_thread_id: "dsh:session-1", status: "waiting_human",
      prompts: [approval, { prompt_id: "q:withdrawn", presentation: "choice", questions: [] }],
    }, ctx({ promptSnapshot: async () => ({ questions_empty: true }) }));
    assert.deepEqual(handle.prompts, [approval]);
    assert.equal(handle.status, "waiting_human");
  });

  it("maps a live prompt to waiting_human and DSH turn/end to exit", async () => {
    const waiting = await dshTaskExecutor.status(
      { id: "run-1", agent_thread_id: "dsh:session-1", status: "running" },
      ctx({
        listPrompts: async () => [
          { prompt_id: "p1", presentation: "choice", questions: [] },
        ],
      }),
    );
    assert.equal(waiting.status, "waiting_human");
    assert.equal(waiting.prompts[0].prompt_id, "p1");

    const spoken = await dshTaskExecutor.status(
      { id: "run-1", agent_thread_id: "dsh:session-1", status: "running" },
      ctx({
        readTranscript: async () => ({
          kind: "assistant",
          text: "The travel request is approved.",
        }),
      }),
    );
    assert.equal(spoken.status, "running");
    assert.equal(spoken.result, undefined);

    const ended = await dshTaskExecutor.status(
      { id: "run-1", agent_thread_id: "dsh:session-1", status: "running" },
      ctx({
        readTranscript: async () => ({
          kind: "assistant",
          text: "The travel request is approved.",
          turn: { state: "ended", ok: true, reason: "completed" },
        }),
      }),
    );
    assert.equal(ended.status, "completed");
    assert.equal(ended.result.summary, "The travel request is approved.");

    const failed = await dshTaskExecutor.status(
      { id: "run-1", agent_thread_id: "dsh:session-1", status: "running" },
      ctx({
        readTranscript: async () => ({
          kind: "assistant",
          text: "provider down",
          turn: { state: "ended", ok: false, reason: "error" },
        }),
      }),
    );
    assert.equal(failed.status, "failed");

    const working = await dshTaskExecutor.status(
      { id: "run-1", agent_thread_id: "dsh:session-1", status: "running" },
      ctx({
        readTranscript: async () => ({
          kind: "assistant",
          text: "Looking now.",
          turn: { state: "open" },
        }),
      }),
    );
    assert.equal(working.status, "running");
    assert.equal(working.result, undefined);

    const onlyOurAsk = await dshTaskExecutor.status(
      { id: "run-1", agent_thread_id: "dsh:session-1", status: "running" },
      ctx({
        readTranscript: async () => ({ kind: "user", text: "please handle" }),
      }),
    );
    assert.equal(onlyOurAsk.status, "running");
  });

  it("answers a structured prompt through the executor context before resuming", async () => {
    const answered = [];
    const run = {
      id: "run-1",
      agent_thread_id: "dsh:session-1",
      status: "waiting_human",
    };
    const answer = {
      prompt_id: "question:rpc-1",
      answers: [{ id: "choice", selected: ["Approve"] }],
    };
    const handle = await dshTaskExecutor.resume(
      {
        run,
        work_item: { id: "w1", thread_id: "feishu:oc_1" },
        recipe: { id: "r1", executor_config: {} },
        answer,
      },
      ctx({
        answerPrompt: async (thread, input) => {
          answered.push({ thread, input });
          return { accepted: true };
        },
      }),
    );
    assert.deepEqual(answered, [{
      thread: { source: "dsh", target: "session-1" },
      input: answer,
    }]);
    assert.equal(handle.status, "running");
  });

  it("reports this run's token increase without blocking a failed projection read", async () => {
    let reads = 0;
    let fail = false;
    const unbind = bindDshSessionUsage("sess-usage", async () => {
      reads += 1;
      if (fail) throw new Error("projections down");
      return reads === 1
        ? { uncached_input_tokens: 100, cache_read_tokens: 40, cache_write_tokens: 0, output_tokens: 10 }
        : { uncached_input_tokens: 130, cache_read_tokens: 40, cache_write_tokens: 1, output_tokens: 16 };
    });
    const run = { id: "run-usage", agent_thread_id: "dsh:sess-usage", status: "running" };
    try {
      await rememberDshUsageBaseline("sess-usage", "run-usage", { refresh: true });
      const open = await dshTaskExecutor.status(run, ctx({
        readTranscript: async () => ({ kind: "assistant", text: "Looking.", turn: { state: "open" } }),
      }));
      assert.equal(open.status, "running");
      assert.equal(open.result, undefined);
      const ended = await dshTaskExecutor.status(run, ctx({
        readTranscript: async () => ({
          kind: "assistant",
          text: "Done.",
          turn: { state: "ended", ok: true },
        }),
      }));
      assert.equal(ended.status, "completed");
      assert.equal(ended.result.summary, "Done.");
      assert.deepEqual(ended.result.usage, {
        uncached_input_tokens: 30,
        cache_write_tokens: 1,
        output_tokens: 6,
      });
      fail = true;
      const again = await dshTaskExecutor.status(run, ctx({
        readTranscript: async () => ({
          kind: "assistant",
          text: "Done.",
          turn: { state: "ended", ok: true },
        }),
      }));
      assert.equal(again.status, "completed");
      assert.deepEqual(again.result.usage, ended.result.usage);
    } finally {
      unbind();
    }
  });

  it("finishes without usage when the projection is missing or the run is already over", async () => {
    const unbindBlind = bindDshSessionUsage("sess-blind", async () => {
      throw new Error("projections down");
    });
    const unbindLate = bindDshSessionUsage("sess-late", async () => ({
      uncached_input_tokens: 900,
      output_tokens: 40,
    }));
    const ended = {
      kind: "assistant",
      text: "Done.",
      turn: { state: "ended", ok: true },
    };
    try {
      const blind = await dshTaskExecutor.status(
        { id: "run-blind", agent_thread_id: "dsh:sess-blind", status: "running" },
        ctx({ readTranscript: async () => ended }),
      );
      assert.equal(blind.status, "completed");
      assert.equal(blind.result?.summary, "Done.");
      assert.equal(blind.result?.usage, undefined);

      const late = await dshTaskExecutor.status(
        { id: "run-late", agent_thread_id: "dsh:sess-late", status: "running" },
        ctx({ readTranscript: async () => ended }),
      );
      assert.equal(late.result?.usage, undefined);
      const lateAgain = await dshTaskExecutor.status(
        { id: "run-late", agent_thread_id: "dsh:sess-late", status: "running" },
        ctx({ readTranscript: async () => ended }),
      );
      assert.equal(lateAgain.result?.usage, undefined);
    } finally {
      unbindBlind();
      unbindLate();
    }
  });

  it("gives one session counter to one run at a time", async () => {
    const totals = {
      uncached_input_tokens: 100,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      output_tokens: 10,
    };
    const unbind = bindDshSessionUsage("sess-share", async () => ({ ...totals }));
    const open = { kind: "assistant", text: "Looking.", turn: { state: "open" } };
    const ended = { kind: "assistant", text: "Done.", turn: { state: "ended", ok: true } };
    const run = (id) => ({ id, agent_thread_id: "dsh:sess-share", status: "running" });
    try {
      await rememberDshUsageBaseline("sess-share", "run-a", { refresh: true });
      await rememberDshUsageBaseline("sess-share", "run-b", { refresh: true });
      await dshTaskExecutor.status(run("run-a"), ctx({ readTranscript: async () => open }));
      await dshTaskExecutor.status(run("run-b"), ctx({ readTranscript: async () => open }));
      totals.uncached_input_tokens = 130;
      totals.output_tokens = 16;
      const first = await dshTaskExecutor.status(run("run-a"), ctx({ readTranscript: async () => ended }));
      assert.deepEqual(first.result.usage, { uncached_input_tokens: 30, output_tokens: 6 });
      const early = await dshTaskExecutor.status(run("run-c"), ctx({ readTranscript: async () => ended }));
      assert.equal(early.result?.usage, undefined);
      totals.uncached_input_tokens = 150;
      totals.output_tokens = 20;
      const second = await dshTaskExecutor.status(run("run-b"), ctx({ readTranscript: async () => ended }));
      assert.deepEqual(second.result.usage, { uncached_input_tokens: 20, output_tokens: 4 });
    } finally {
      unbind();
    }
  });

  it("drops a waiting run that ends early without blocking later measurements", async () => {
    const totals = { uncached_input_tokens: 100, output_tokens: 10 };
    const unbind = bindDshSessionUsage("sess-early", async () => ({ ...totals }));
    const ended = { kind: "assistant", text: "Done.", turn: { state: "ended", ok: true } };
    const run = (id) => ({ id, agent_thread_id: "dsh:sess-early", status: "running" });
    try {
      await rememberDshUsageBaseline("sess-early", "run-a", { refresh: true });
      await rememberDshUsageBaseline("sess-early", "run-b", { refresh: true });
      const early = await dshTaskExecutor.status(run("run-b"), ctx({ readTranscript: async () => ended }));
      assert.equal(early.result?.usage, undefined);

      totals.uncached_input_tokens = 130;
      totals.output_tokens = 16;
      const first = await dshTaskExecutor.status(run("run-a"), ctx({ readTranscript: async () => ended }));
      assert.deepEqual(first.result.usage, { uncached_input_tokens: 30, output_tokens: 6 });

      await rememberDshUsageBaseline("sess-early", "run-c", { refresh: true });
      totals.uncached_input_tokens = 150;
      totals.output_tokens = 20;
      const later = await dshTaskExecutor.status(run("run-c"), ctx({ readTranscript: async () => ended }));
      assert.deepEqual(later.result.usage, { uncached_input_tokens: 20, output_tokens: 4 });
    } finally {
      unbind();
    }
  });

  it("reports the original increase after the process baseline is gone", async () => {
    const totals = { uncached_input_tokens: 100, output_tokens: 10 };
    let unbind = bindDshSessionUsage("sess-restart", async () => ({ ...totals }));
    try {
      await rememberDshUsageBaseline("sess-restart", "run-restart", { refresh: true });
      const checkpoint = dshUsageCheckpoint("sess-restart", "run-restart");
      unbind();
      totals.uncached_input_tokens = 140;
      totals.output_tokens = 18;
      unbind = bindDshSessionUsage("sess-restart", async () => ({ ...totals }));
      const ended = await dshTaskExecutor.status(
        {
          id: "run-restart",
          agent_thread_id: "dsh:sess-restart",
          status: "running",
          checkpoint,
        },
        ctx({
          readTranscript: async () => ({
            kind: "assistant",
            text: "Done.",
            turn: { state: "ended", ok: true },
          }),
        }),
      );
      assert.deepEqual(ended.result.usage, { uncached_input_tokens: 40, output_tokens: 8 });
      const suffix = await dshTaskExecutor.status(
        { id: "run-open", agent_thread_id: "dsh:sess-restart", status: "running" },
        ctx({
          readTranscript: async () => ({
            kind: "assistant",
            text: "Done.",
            turn: { state: "ended", ok: true },
          }),
        }),
      );
      assert.equal(suffix.result?.usage, undefined);
    } finally {
      unbind();
    }
  });

  it("does not count a restored run over a later owner after the plugin rebinds", async () => {
    const totals = {
      uncached_input_tokens: 100,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      output_tokens: 10,
    };
    let unbind = bindDshSessionUsage("sess-rebind", async () => ({ ...totals }));
    const ended = {
      kind: "assistant",
      text: "Done.",
      turn: { state: "ended", ok: true },
    };
    try {
      await rememberDshUsageBaseline("sess-rebind", "run-a", { refresh: true });
      const checkpoint = dshUsageCheckpoint("sess-rebind", "run-a");
      unbind();
      totals.uncached_input_tokens = 100;
      totals.output_tokens = 10;
      unbind = bindDshSessionUsage("sess-rebind", async () => ({ ...totals }));
      await rememberDshUsageBaseline("sess-rebind", "run-b", { refresh: true });
      totals.uncached_input_tokens = 160;
      totals.output_tokens = 22;
      const earlier = await dshTaskExecutor.status(
        {
          id: "run-a",
          agent_thread_id: "dsh:sess-rebind",
          status: "running",
          checkpoint,
        },
        ctx({ readTranscript: async () => ended }),
      );
      assert.equal(earlier.result?.usage, undefined);
      const later = await dshTaskExecutor.status(
        { id: "run-b", agent_thread_id: "dsh:sess-rebind", status: "running" },
        ctx({ readTranscript: async () => ended }),
      );
      assert.deepEqual(later.result.usage, { uncached_input_tokens: 60, output_tokens: 12 });
      const after = await dshTaskExecutor.status(
        {
          id: "run-a",
          agent_thread_id: "dsh:sess-rebind",
          status: "running",
          checkpoint,
        },
        ctx({ readTranscript: async () => ended }),
      );
      assert.equal(after.result?.usage, undefined);
    } finally {
      unbind();
    }
  });

  it("drops a run when the session total goes backwards", async () => {
    const totals = {
      uncached_input_tokens: 100,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      output_tokens: 10,
    };
    const unbind = bindDshSessionUsage("sess-reset", async () => ({ ...totals }));
    try {
      await rememberDshUsageBaseline("sess-reset", "run-reset", { refresh: true });
      totals.uncached_input_tokens = 20;
      totals.output_tokens = 2;
      const ended = await dshTaskExecutor.status(
        { id: "run-reset", agent_thread_id: "dsh:sess-reset", status: "running" },
        ctx({
          readTranscript: async () => ({
            kind: "assistant",
            text: "Done.",
            turn: { state: "ended", ok: true },
          }),
        }),
      );
      assert.equal(ended.status, "completed");
      assert.equal(ended.result?.usage, undefined);
    } finally {
      unbind();
    }
  });
});
