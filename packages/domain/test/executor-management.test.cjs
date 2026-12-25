const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const {
  LocalExecutorPluginRegistry,
  MemoryExecutorRegistry,
  composeSessionStdin,
  createHttpTaskExecutor,
  createLocalConnectorExecutor,
  createSessionTaskExecutor,
  defaultLocalExecutorInstallation,
  handleFromHttp,
  normalizeExecutorHttpUrl,
  normalizeExecutorInstallConfig,
  unpinnedExecutorSource,
} = require("../dist");

describe("normalizeExecutorHttpUrl", () => {
  it("accepts http(s) and strips a trailing slash", () => {
    assert.equal(
      normalizeExecutorHttpUrl("https://agent.example/executor/"),
      "https://agent.example/executor",
    );
    assert.equal(
      normalizeExecutorHttpUrl("http://127.0.0.1:8080"),
      "http://127.0.0.1:8080",
    );
  });

  it("rejects credentials, metadata hosts, and non-http schemes", () => {
    assert.throws(() => normalizeExecutorHttpUrl("file:///etc/passwd"));
    assert.throws(() => normalizeExecutorHttpUrl("https://user:pass@host/x"));
    assert.throws(() => normalizeExecutorHttpUrl("not-a-url"));
    assert.throws(() =>
      normalizeExecutorHttpUrl("http://169.254.169.254/latest/meta-data"),
    );
    assert.throws(() =>
      normalizeExecutorHttpUrl("http://metadata.google.internal/"),
    );
  });
});

describe("normalizeExecutorInstallConfig", () => {
  it("pins a local connector and requires an HTTP URL", () => {
    assert.deepEqual(
      normalizeExecutorInstallConfig("local_connector", {
        installation_id: " inst-1 ",
      }),
      { installation_id: "inst-1" },
    );
    assert.deepEqual(normalizeExecutorInstallConfig("local_connector", {}), {});
    assert.equal(
      normalizeExecutorInstallConfig("http", {
        base_url: "https://agent.example/v1/",
        auth_env: " REG_TOKEN ",
      }).base_url,
      "https://agent.example/v1",
    );
    assert.throws(() => normalizeExecutorInstallConfig("http", {}));
    assert.throws(() =>
      normalizeExecutorInstallConfig("http", {
        base_url: "https://agent.example",
        auth_env: "not a name",
      }),
    );
  });
});

describe("default local executor", () => {
  it("keeps the dsh recipe key", () => {
    const seeded = defaultLocalExecutorInstallation(
      "local-owner",
      "2026-08-27T00:00:00.000Z",
    );
    assert.equal(seeded.id, "dsh");
    assert.equal(seeded.kind, "local_connector");
  });

  it("binds only the seeded unpinned row to the dsh source", () => {
    assert.equal(unpinnedExecutorSource({
      id: "dsh", kind: "local_connector", config: {},
    }), "dsh");
    assert.equal(unpinnedExecutorSource({
      id: "other", kind: "local_connector", config: {},
    }), undefined);
    assert.equal(unpinnedExecutorSource({
      id: "dsh", kind: "local_connector", config: { installation_id: "dsh-1" },
    }), undefined);
    assert.equal(unpinnedExecutorSource({
      id: "http", kind: "http", config: {},
    }), undefined);
  });
});

describe("local connector executor", () => {
  for (const method of ["start", "resume", "status", "cancel"]) {
    it(`forwards ${method} arguments, receiver, promise and errors unchanged`, async () => {
      const input = { id: "run", external_run_id: "owned-run" };
      const ctx = { org_id: "org", env: {} };
      const result = method === "cancel" ? undefined : { status: "running" };
      const pending = Promise.resolve(result);
      let failure;
      const plugin = {
        ...createSessionTaskExecutor(),
        [method](actualInput, actualContext) {
          assert.equal(this, plugin);
          assert.equal(actualInput, input);
          assert.equal(actualContext, ctx);
          if (failure) throw failure;
          return pending;
        },
      };
      const executor = createLocalConnectorExecutor({
        executor_type: "bound", label: "Bound", plugin,
      });
      assert.equal(executor[method](input, ctx), pending);
      assert.equal(await executor[method](input, ctx), result);
      failure = new Error("synchronous plugin failure");
      assert.throws(() => executor[method](input, ctx), (error) => error === failure);
      failure = undefined;
      const rejected = Promise.reject(new Error("asynchronous plugin failure"));
      plugin[method] = function (actualInput, actualContext) {
        assert.equal(this, plugin);
        assert.equal(actualInput, input);
        assert.equal(actualContext, ctx);
        return rejected;
      };
      // cancel is bound when mounted; exercise rejection on a fresh binding too.
      const rebound = createLocalConnectorExecutor({
        executor_type: "bound", label: "Bound", plugin,
      });
      assert.equal(rebound[method](input, ctx), rejected);
      await assert.rejects(rejected, /asynchronous plugin failure/);
    });
  }

  it("does not advertise cancel for a plugin without the hook", () => {
    const executor = createLocalConnectorExecutor({
      executor_type: "bound", label: "Bound", plugin: createSessionTaskExecutor(),
    });
    assert.equal(executor.cancel, undefined);
    assert.equal(Object.hasOwn(executor, "cancel"), false);
  });

  it("overrides catalog identity and delegates start", async () => {
    const plugin = createSessionTaskExecutor({ executor_type: "session" });
    const executor = createLocalConnectorExecutor({
      executor_type: "ex-1",
      label: "Office DSH",
      source: "dsh",
      installation_id: "inst-dsh",
      plugin,
    });
    const catalog = executor.catalog();
    assert.equal(catalog.executor_type, "ex-1");
    assert.deepEqual(catalog.label, { literal: "Office DSH" });
    assert.equal(catalog.installation_id, "inst-dsh");
    assert.equal(catalog.kind, "local_connector");
    const spawned = [];
    const handle = await executor.start(
      {
        work_item: { id: "w1", thread_id: "feishu:oc_1" },
        recipe: { id: "r1", executor_type: "ex-1", executor_config: {} },
        evidence_text: "do the work",
      },
      {
        org_id: "local-owner",
        env: {},
        spawnSysout: async () => {
          spawned.push("ok");
          return { source: "dsh", target: "s1" };
        },
        writeStdin: async () => undefined,
        listPrompts: async () => [],
        readTranscript: async () => null,
      },
    );
    assert.equal(handle.status, "running");
    assert.equal(spawned.length, 1);
  });
});

describe("session stdin", () => {
  it("puts prompt ahead of evidence", () => {
    assert.equal(composeSessionStdin({ evidence_text: "ticket" }), "ticket");
    assert.match(
      composeSessionStdin({ prompt: "review", evidence_text: "ticket" }),
      /review\n\nWORK\nticket/,
    );
  });

  it("does not fabricate a session status when its execution identity is missing", async () => {
    const executor = createSessionTaskExecutor();
    await assert.rejects(executor.status({ id: "run-1", status: "running" }, {}),
      /requires a known execution identity/);
  });

  it("declares prompt support explicitly and routes answers through its context", async () => {
    assert.equal(createSessionTaskExecutor().capabilities().prompts, false);
    const executor = createSessionTaskExecutor({ prompts: true });
    assert.equal(executor.capabilities().prompts, true);
    const answered = [];
    const answer = { prompt_id: "p1", answers: [] };
    await executor.resume(
      {
        run: { id: "run-1", status: "waiting_human", agent_thread_id: "cursor-agent:a1" },
        work_item: { id: "w1", thread_id: "source:thread" },
        recipe: { id: "r1", executor_config: {} },
        answer,
      },
      {
        answerPrompt: async (thread, input) => {
          answered.push({ thread, input });
          return { accepted: true };
        },
        listPrompts: async () => [],
        readTranscript: async () => null,
      },
    );
    assert.deepEqual(answered, [{
      thread: { source: "cursor-agent", target: "a1" },
      input: answer,
    }]);
  });
});

describe("http executor", () => {
  it("requires a remote run identity instead of guessing one for start or later requests", async () => {
    let calls = 0;
    const executor = createHttpTaskExecutor({
      executor_type: "remote", label: "Remote", base_url: "https://agent.example",
      fetch: async () => { calls += 1; return Response.json({ status: "running" }); },
    });
    const ctx = { org_id: "o", env: {} };
    await assert.rejects(executor.start({
      run_id: "run-1", work_item: { id: "w1", thread_id: "source:thread" },
      recipe: { id: "r1", executor_config: {} }, evidence_text: "task",
    }, ctx), /no external run identity/);
    const run = { id: "run-1", status: "running", agent_thread_id: "agent-1" };
    await assert.rejects(executor.status(run, ctx), /requires a known external run identity/);
    await assert.rejects(executor.resume({ run }, ctx), /requires a known external run identity/);
    await assert.rejects(executor.cancel(run, ctx), /requires a known external run identity/);
    assert.equal(calls, 1);
  });

  it("posts start and reads status through the public contract", async () => {
    const calls = [];
    const executor = createHttpTaskExecutor({
      executor_type: "http-1",
      label: "Remote",
      base_url: "https://agent.example/exec",
      auth_env: "EXEC_TOKEN",
      fetch: async (url, init) => {
        calls.push({ url: String(url), init });
        return new Response(
          JSON.stringify({
            external_run_id: "ext-9",
            status: "running",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const handle = await executor.start(
      {
        run_id: "run-durable-1",
        mode: "interactive",
        work_item: { id: "w1", thread_id: "feishu:oc_1" },
        recipe: {
          id: "r1",
          executor_type: "http-1",
          executor_config: { prompt: "go" },
        },
        task_instruction: "go",
        evidence_text: "ticket",
      },
      { org_id: "o", env: { EXEC_TOKEN: "secret" } },
    );
    assert.equal(handle.external_run_id, "ext-9");
    assert.equal(calls[0].url, "https://agent.example/exec/v1/runs");
    assert.equal(calls[0].init.method, "POST");
    assert.equal(calls[0].init.headers["idempotency-key"], "run-durable-1");
    assert.equal(calls[0].init.headers.authorization, "Bearer secret");
    const body = JSON.parse(calls[0].init.body);
    assert.equal(body.run_id, "run-durable-1");
    assert.equal(body.evidence_text, "ticket");
    assert.equal(body.task_instruction, "go");
    assert.equal(body.executor_config.prompt, "go");
  });

  it("surfaces an unreachable remote without inventing a failed execution", async () => {
    const executor = createHttpTaskExecutor({
      executor_type: "http-1",
      label: "Remote",
      base_url: "https://agent.example",
      fetch: async () => {
        throw new Error("offline");
      },
    });
    await assert.rejects(executor.status(
      { id: "run-1", external_run_id: "ext-1", status: "running" },
      { org_id: "o", env: {} },
    ), /could not be confirmed/);
  });

  for (const [label, response, message] of [
    ["non-2xx", () => new Response("Unavailable", { status: 503 }), /HTTP 503/],
    ["invalid JSON", () => new Response("not JSON"), /invalid JSON/],
    ["unknown status", () => Response.json({ status: "unknown" }), /invalid run status/],
    ["missing status", () => Response.json({ external_run_id: "ext-1" }), /invalid run status/],
  ]) {
    it(`rejects ${label} start responses rather than fabricating failures`, async () => {
      const executor = createHttpTaskExecutor({
        executor_type: "remote", label: "Remote", base_url: "https://agent.example",
        fetch: async () => response(),
      });
      await assert.rejects(executor.start({
        run_id: "run-1",
        work_item: { id: "w1", thread_id: "feishu:oc_1" },
        recipe: { id: "r1", executor_config: {} },
        evidence_text: "task",
      }, { org_id: "o", env: {} }), message);
    });
  }
});

describe("handleFromHttp", () => {
  it("rejects a missing status instead of inventing a failed execution", () => {
    assert.throws(() => handleFromHttp({ external_run_id: "x" }, "fallback"), /invalid run status/);
  });
});

describe("LocalExecutorPluginRegistry", () => {
  it("looks up a plugin by catalog.source and does not name a channel", () => {
    const dsh = createSessionTaskExecutor({
      executor_type: "dsh",
      source: "dsh",
    });
    const registry = new LocalExecutorPluginRegistry().register(dsh);
    assert.equal(registry.forSource("dsh"), dsh);
    assert.equal(registry.default(), dsh);
    assert.equal(registry.forSource("feishu"), undefined);
  });
});

describe("MemoryExecutorRegistry.clear", () => {
  it("drops mounted executors so remount can replace them", () => {
    const registry = new MemoryExecutorRegistry();
    registry.register(createSessionTaskExecutor({ executor_type: "a" }));
    assert.equal(registry.catalog().length, 1);
    registry.clear();
    assert.equal(registry.catalog().length, 0);
  });
});
