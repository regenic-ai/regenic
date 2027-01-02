const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const { mkdtemp, mkdir, readFile, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { describe, it } = require("node:test");
const { promisify } = require("node:util");
const { PersonalWorktreeStore } = require("../dist/personal-worktree");
const {
  createRoot,
  startDshWebStub,
  startPersonalApi,
  waitUntil,
} = require("./personal-api-harness.cjs");

const execFileAsync = promisify(execFile);

describe("personal worktrees", { concurrency: 1 }, () => {
  it("isolates two named checkouts and keeps same-name starts idempotent", async () => {
    const fixture = await repoFixture();
    const store = fixture.store;
    const first = await store.ensure({
      kind: "git-worktree", repo: ".", base: "HEAD", name: "group-a",
    });
    const again = await store.ensure({
      kind: "git-worktree", repo: ".", base: "HEAD", name: "group-a",
    });
    const second = await store.ensure({
      kind: "git-worktree", repo: ".", base: "HEAD", name: "group-b",
    });
    assert.equal(again.path, first.path);
    assert.notEqual(second.path, first.path);
    await writeFile(join(first.path, "shared.txt"), "from-a\n");
    await writeFile(join(second.path, "shared.txt"), "from-b\n");
    assert.equal(await readFile(join(first.path, "shared.txt"), "utf8"), "from-a\n");
    assert.equal(await readFile(join(second.path, "shared.txt"), "utf8"), "from-b\n");
    assert.equal(await readFile(join(fixture.repo, "shared.txt"), "utf8"), "base\n");
    const snapA = await store.snapshot("group-a");
    const snapB = await store.snapshot("group-b");
    assert.equal(snapA.path, first.path);
    assert.equal(snapB.path, second.path);
    assert.equal(snapA.branch, "regenic/group-a");
    assert.equal(snapB.branch, "regenic/group-b");
    const diffA = await store.diff("group-a");
    const diffB = await store.diff("group-b");
    assert.equal(diffA.files.some((file) => file.path === "shared.txt"), true);
    assert.equal(diffB.files.some((file) => file.path === "shared.txt"), true);
    assert.match(diffA.diff, /from-a/);
    assert.match(diffB.diff, /from-b/);
    assert.equal(diffA.diff.includes("from-b"), false);
  });

  it("rejects a changed head, then merges and abandons idempotently", async () => {
    const fixture = await repoFixture();
    const store = fixture.store;
    const created = await store.ensure({
      kind: "git-worktree", repo: ".", base: "HEAD", name: "group-merge",
    });
    await writeFile(join(created.path, "shared.txt"), "merged\n");
    await git(created.path, ["add", "shared.txt"]);
    await git(created.path, ["commit", "-m", "step"]);
    const snap = await store.snapshot("group-merge");
    await assert.rejects(
      () => store.merge("group-merge", {
        target: fixture.branch,
        expected_head: created.base_commit,
        client_request_id: "merge-1",
      }),
      { code: "worktree_head_changed" },
    );
    const merged = await store.merge("group-merge", {
      target: fixture.branch,
      expected_head: snap.head.slice(0, 12),
      client_request_id: "merge-1",
    });
    const replay = await store.merge("group-merge", {
      target: fixture.branch,
      expected_head: snap.head,
      client_request_id: "merge-1",
    });
    assert.equal(merged.merged, true);
    assert.equal(replay.head, merged.head);
    assert.equal(await readFile(join(fixture.repo, "shared.txt"), "utf8"), "merged\n");

    const dirty = await store.ensure({
      kind: "git-worktree", repo: ".", base: "HEAD", name: "group-dirty",
    });
    await writeFile(join(dirty.path, "shared.txt"), "dirty\n");
    await writeFile(join(dirty.path, "notes.txt"), "untracked\n");
    const dirtySnap = await store.snapshot("group-dirty");
    assert.equal(dirtySnap.head, dirty.base_commit);
    const dirtyMerge = await store.merge("group-dirty", {
      target: fixture.branch,
      expected_head: dirtySnap.head,
      client_request_id: "merge-dirty",
    });
    assert.equal(dirtyMerge.merged, true);
    assert.notEqual(dirtyMerge.head, dirty.base_commit);
    assert.equal(await readFile(join(fixture.repo, "shared.txt"), "utf8"), "dirty\n");
    assert.equal(await readFile(join(fixture.repo, "notes.txt"), "utf8"), "untracked\n");

    const left = await store.ensure({
      kind: "git-worktree", repo: ".", base: "HEAD", name: "group-left",
    });
    const right = await store.ensure({
      kind: "git-worktree", repo: ".", base: "HEAD", name: "group-right",
    });
    await writeFile(join(left.path, "left.txt"), "left\n");
    await writeFile(join(right.path, "right.txt"), "right\n");
    const leftSnap = await store.snapshot("group-left");
    const rightSnap = await store.snapshot("group-right");
    await store.merge("group-left", {
      target: fixture.branch,
      expected_head: leftSnap.head,
      client_request_id: "merge-left",
    });
    await store.merge("group-right", {
      target: fixture.branch,
      expected_head: rightSnap.head,
      client_request_id: "merge-right",
    });
    assert.equal(await readFile(join(fixture.repo, "left.txt"), "utf8"), "left\n");
    assert.equal(await readFile(join(fixture.repo, "right.txt"), "utf8"), "right\n");

    const blocked = await store.ensure({
      kind: "git-worktree", repo: ".", base: "HEAD", name: "group-blocked",
    });
    await writeFile(join(blocked.path, "blocked.txt"), "blocked\n");
    await writeFile(join(fixture.repo, "local.txt"), "local\n");
    const blockedSnap = await store.snapshot("group-blocked");
    await assert.rejects(
      () => store.merge("group-blocked", {
        target: fixture.branch,
        expected_head: blockedSnap.head,
        client_request_id: "merge-blocked",
      }),
      { code: "worktree_target_dirty" },
    );
    assert.equal(await readFile(join(blocked.path, "blocked.txt"), "utf8"), "blocked\n");

    const abandoned = await store.ensure({
      kind: "git-worktree", repo: ".", base: "HEAD", name: "group-drop",
    });
    const first = await store.abandon("group-drop", { client_request_id: "drop-1" });
    const second = await store.abandon("group-drop", { client_request_id: "drop-1" });
    assert.equal(first.abandoned, true);
    assert.equal(second.abandoned, true);
    await assert.rejects(() => readFile(join(abandoned.path, "shared.txt"), "utf8"));
  });

  it("names conflicted files, leaves the target clean, and keeps the conflicting worktree", async () => {
    const fixture = await repoFixture();
    const store = fixture.store;
    const first = await store.ensure({
      kind: "git-worktree", repo: ".", base: "HEAD", name: "group-first",
    });
    const second = await store.ensure({
      kind: "git-worktree", repo: ".", base: "HEAD", name: "group-second",
    });
    await writeFile(join(first.path, "shared.txt"), "first\n");
    await writeFile(join(second.path, "shared.txt"), "second\n");
    await store.merge("group-first", {
      target: fixture.branch,
      expected_head: (await store.snapshot("group-first")).head,
      client_request_id: "merge-first",
    });
    await assert.rejects(
      () => store.merge("group-second", {
        target: fixture.branch,
        expected_head: second.base_commit,
        client_request_id: "merge-second",
      }),
      (error) => {
        assert.equal(error.code, "worktree_merge_conflict");
        assert.deepEqual(error.details, { files: ["shared.txt"] });
        return true;
      },
    );
    assert.equal(await readFile(join(fixture.repo, "shared.txt"), "utf8"), "first\n");
    assert.equal((await git(fixture.repo, ["status", "--porcelain"])).trim(), "");
    assert.equal(await readFile(join(second.path, "shared.txt"), "utf8"), "second\n");
    await assert.rejects(
      () => store.abandon("group-first", { client_request_id: "drop-first" }),
      { code: "worktree_closed" },
    );
    const dropped = await store.abandon("group-second", { client_request_id: "drop-second" });
    assert.equal(dropped.abandoned, true);
  });

  it("fails closed when the repository is missing or outside the workspace root", async () => {
    const fixture = await repoFixture();
    await assert.rejects(
      () => fixture.store.ensure({
        kind: "git-worktree", repo: "missing", base: "HEAD", name: "group-miss",
      }),
      { code: "worktree_failed" },
    );
    const outside = await mkdtemp(join(tmpdir(), "regenic-outside-"));
    await assert.rejects(
      () => fixture.store.ensure({
        kind: "git-worktree", repo: outside, base: "HEAD", name: "group-out",
      }),
      { code: "worktree_failed" },
    );
  });

  it("starts local runs in isolated worktrees and keeps HTTP executors shared", async () => {
    const root = await createRoot();
    const repo = join(root, "repo");
    const branch = await initRepo(repo);
    const dsh = await startDshWebStub();
    const { app, origin } = await startPersonalApi(
      join(root, "authority.db"),
      join(root, "blobs"),
      { REGENIC_WORKSPACE_ROOT: repo },
    );
    try {
      const created = await fetch(`${origin}/v1/me/connectors`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          connector_type: "dsh-session",
          config: { transport: "web", base_url: dsh.origin },
        }),
      });
      const installation = await created.json();
      assert.equal(created.status, 201, JSON.stringify(installation));
      const catalog = await (await fetch(`${origin}/v1/me/executors`)).json();
      const local = catalog.find((item) => item.capabilities?.worktree === true);
      assert.ok(local, JSON.stringify(catalog));

      const first = await post(origin, "/v1/me/runs", {
        app_id: "regenic.agent",
        chain_id: "step-a",
        executor_id: local.executor_type,
        mode: "interactive",
        task: "Edit shared.txt",
        client_request_id: "wt-1",
        workspace: { kind: "git-worktree", repo: ".", base: "HEAD", name: "g-step-a" },
      });
      const second = await post(origin, "/v1/me/runs", {
        app_id: "regenic.agent",
        chain_id: "step-b",
        executor_id: local.executor_type,
        mode: "interactive",
        task: "Edit shared.txt",
        client_request_id: "wt-2",
        workspace: { kind: "git-worktree", repo: ".", base: "HEAD", name: "g-step-b" },
      });
      assert.equal(first.status, 201, JSON.stringify(first.body));
      assert.equal(second.status, 201, JSON.stringify(second.body));
      assert.equal(first.body.workspace.path === second.body.workspace.path, false);
      assert.equal(first.body.workspace.branch, "regenic/g-step-a");
      assert.equal(second.body.workspace.branch, "regenic/g-step-b");
      assert.equal(first.body.workspace.target, branch);
      assert.equal(second.body.workspace.target, branch);

      const replay = await post(origin, "/v1/me/runs", {
        app_id: "regenic.agent",
        chain_id: "step-a",
        executor_id: local.executor_type,
        mode: "interactive",
        task: "Edit shared.txt",
        client_request_id: "wt-1",
        workspace: { kind: "git-worktree", repo: ".", base: "HEAD", name: "g-step-a" },
      });
      assert.equal(replay.body.run_id, first.body.run_id);
      assert.equal(replay.body.workspace.path, first.body.workspace.path);

      await writeFile(join(first.body.workspace.path, "shared.txt"), "from-a\n");
      await writeFile(join(second.body.workspace.path, "shared.txt"), "from-b\n");
      const diffA = await (await fetch(`${origin}/v1/me/worktrees/g-step-a/diff`)).json();
      const diffB = await (await fetch(`${origin}/v1/me/worktrees/g-step-b/diff?limit=2`)).json();
      assert.match(diffA.diff, /from-a/);
      assert.equal(diffA.diff.includes("from-b"), false);
      assert.equal(typeof diffB.next_cursor === "number" || diffB.next_cursor === null, true);

      await post(origin, `/v1/me/runs/${first.body.run_id}/stop`, {});
      await waitUntil("stopped worktree run", async () => {
        const current = await (await fetch(`${origin}/v1/me/runs/${first.body.run_id}`)).json();
        return current.status !== "running" && current.status !== "waiting_human";
      }, 8000);
      const continued = await post(origin, "/v1/me/runs", {
        app_id: "regenic.agent",
        chain_id: "step-a",
        executor_id: local.executor_type,
        mode: "interactive",
        task: "Continue editing",
        continue: true,
        client_request_id: "wt-3",
      });
      assert.equal(continued.status, 201, JSON.stringify(continued.body));
      assert.equal(continued.body.workspace.path, first.body.workspace.path);

      const missing = await post(origin, "/v1/me/runs", {
        app_id: "regenic.agent",
        chain_id: "step-miss",
        executor_id: local.executor_type,
        mode: "interactive",
        task: "Should fail",
        workspace: { kind: "git-worktree", repo: "nope", base: "HEAD", name: "g-miss" },
      });
      assert.equal(missing.status, 409);
      assert.equal(missing.body.error.code, "worktree_failed");
      const missed = await fetch(`${origin}/v1/me/runs/${missing.body.run_id ?? "none"}`);
      assert.equal(missed.status, 404);

      const http = await post(origin, "/v1/me/executors", {
        kind: "http",
        name: "Remote agent",
        config: { base_url: "http://127.0.0.1:9" },
      });
      assert.equal(http.status, 201, JSON.stringify(http.body));
      const denied = await post(origin, "/v1/me/runs", {
        app_id: "regenic.agent",
        chain_id: "http-step",
        executor_id: http.body.id,
        mode: "interactive",
        task: "No isolation",
        workspace: { kind: "git-worktree", repo: ".", base: "HEAD", name: "g-http" },
      });
      assert.equal(denied.status, 409);
      assert.equal(denied.body.error.code, "worktree_unsupported");
    } finally {
      await app.close();
      await dsh.close();
    }
  });

  it("binds pooled worktree runs to both the installation and the requested checkout", async () => {
    const root = await createRoot();
    const repo = join(root, "repo");
    await initRepo(repo);
    const dsh = await startDshWebStub();
    const { app, origin } = await startPersonalApi(join(root, "authority.db"), join(root, "blobs"),
      { REGENIC_WORKSPACE_ROOT: repo });
    try {
      const installed = await post(origin, "/v1/me/connectors", {
        connector_type: "dsh-session", config: { transport: "web", base_url: dsh.origin },
      });
      assert.equal(installed.status, 201);
      const catalog = await (await fetch(origin + "/v1/me/executors")).json();
      const mounted = catalog.find(entry => entry.installation_id === installed.body.id);
      const executor = mounted?.executor_type ?? (await post(origin, "/v1/me/executors", {
        kind: "local_connector", config: { installation_id: installed.body.id },
      })).body.id;
      const pool = await post(origin, "/v1/me/agent-pools/dev", { members: [{ executor_id: executor }] });
      assert.equal(pool.status, 201, JSON.stringify(pool.body));
      const input = { app_id: "fixture", chain_id: "pooled", client_request_id: "once",
        agent_pool_id: "dev", mode: "interactive", task: "hello",
        workspace: { kind: "git-worktree", repo: ".", base: "HEAD", name: "pooled" } };
      const first = await post(origin, "/v1/me/runs", input);
      assert.equal(first.status, 201, JSON.stringify(first.body));
      assert.equal(first.body.installation_id, installed.body.id);
      assert.equal(first.body.workspace.branch, "regenic/pooled");
      assert.equal((await post(origin, "/v1/me/runs", input)).body.run_id, first.body.run_id);
      for (const change of [{ workspace: { ...input.workspace, name: "other" } }, { agent_pool_id: "other" }]) {
        assert.equal((await post(origin, "/v1/me/runs", { ...input, ...change })).status, 409);
      }
      assert.equal(dsh.prompts.length, 1);
    } finally {
      await app.close();
      await dsh.close();
    }
  });

  it("keeps worktree off until a git workspace root is saved", async () => {
    const root = await createRoot();
    const repo = join(root, "repo");
    await initRepo(repo);
    const dsh = await startDshWebStub();
    const { app, origin } = await startPersonalApi(
      join(root, "authority.db"),
      join(root, "blobs"),
    );
    try {
      const created = await fetch(`${origin}/v1/me/connectors`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          connector_type: "dsh-session",
          config: { transport: "web", base_url: dsh.origin },
        }),
      });
      assert.equal(created.status, 201, JSON.stringify(await created.json()));
      const before = await (await fetch(`${origin}/v1/me/workspace`)).json();
      assert.equal(before.ready, false);
      const catalogBefore = await (await fetch(`${origin}/v1/me/executors`)).json();
      assert.equal(catalogBefore.some((item) => item.capabilities?.worktree === true), false);

      const saved = await fetch(`${origin}/v1/me/workspace`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ root: repo }),
      });
      const workspace = await saved.json();
      assert.equal(saved.status, 200, JSON.stringify(workspace));
      assert.equal(workspace.ready, true);
      assert.equal(workspace.root, repo);

      const catalogAfter = await (await fetch(`${origin}/v1/me/executors`)).json();
      const local = catalogAfter.find((item) => item.capabilities?.worktree === true);
      assert.ok(local, JSON.stringify(catalogAfter));
      const started = await post(origin, "/v1/me/runs", {
        app_id: "regenic.agent",
        chain_id: "pref-step",
        executor_id: local.executor_type,
        mode: "interactive",
        task: "Use saved root",
        workspace: { kind: "git-worktree", repo: ".", base: "HEAD", name: "g-pref" },
      });
      assert.equal(started.status, 201, JSON.stringify(started.body));
      assert.equal(started.body.workspace.branch, "regenic/g-pref");
    } finally {
      await app.close();
      await dsh.close();
    }
  });
});

async function repoFixture() {
  const root = await mkdtemp(join(tmpdir(), "regenic-worktree-"));
  const repo = join(root, "repo");
  const blobs = join(root, "blobs");
  await mkdir(blobs, { recursive: true });
  const branch = await initRepo(repo);
  return {
    repo,
    branch,
    store: new PersonalWorktreeStore(blobs, "local-owner", {
      REGENIC_WORKSPACE_ROOT: repo,
    }),
  };
}

async function initRepo(repo) {
  await mkdir(repo, { recursive: true });
  await git(repo, ["init"]);
  await git(repo, ["config", "user.email", "worktree@example.com"]);
  await git(repo, ["config", "user.name", "Worktree"]);
  await writeFile(join(repo, "shared.txt"), "base\n");
  await git(repo, ["add", "shared.txt"]);
  await git(repo, ["commit", "-m", "base"]);
  return (await git(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
}

async function git(cwd, args) {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  return stdout;
}

async function post(origin, path, body) {
  const response = await fetch(`${origin}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text ? JSON.parse(text) : undefined,
  };
}
