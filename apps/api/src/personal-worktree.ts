import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { PersonalConnectorError } from "./personal-errors";

const execFileAsync = promisify(execFile);

export const WORKTREE_DIR = "worktrees";
export const WORKTREE_LIMIT_DEFAULT = 8;
export const WORKSPACE_ROOT_PREF = "workspace.root";
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/;
const REQUEST_ID = /^[^\s]{1,128}$/;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,199}$/;
const locks = new Map<string, Promise<unknown>>();

export interface WorktreeRequest {
  kind: "git-worktree";
  repo: string;
  base: string;
  name: string;
}

export interface WorktreeSnapshot {
  path: string;
  branch: string;
  base: string;
  head: string;
  /** Branch the merge should land on. */
  target: string;
}

export interface WorktreeRecord {
  name: string;
  repo: string;
  repo_path: string;
  base: string;
  base_commit: string;
  branch: string;
  target?: string;
  path: string;
  state: "open" | "merged" | "abandoned";
  head?: string;
  merge?: {
    client_request_id: string;
    target: string;
    expected_head: string;
    head: string;
  };
  abandon?: { client_request_id: string };
  created_at: string;
  updated_at: string;
}

export interface WorktreeDiffPage {
  name: string;
  base: string;
  head: string;
  files: Array<{ path: string; status: string }>;
  diff: string;
  cursor: number;
  next_cursor: number | null;
}

export function parseWorktreeRequest(value: unknown): WorktreeRequest | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw invalid("workspace must be an object");
  }
  const record = value as Record<string, unknown>;
  if (record.kind !== "git-worktree") {
    throw invalid("workspace.kind must be git-worktree");
  }
  const repo = requiredText(record.repo, "workspace.repo", 512);
  const base = requiredText(record.base, "workspace.base", 200);
  const name = requiredText(record.name, "workspace.name", 160);
  if (!NAME.test(name)) {
    throw invalid("workspace.name is invalid");
  }
  if (repo.includes("\0") || base.includes("\0") || base.startsWith("-")) {
    throw invalid("workspace is invalid");
  }
  return { kind: "git-worktree", repo, base, name };
}

export function worktreeLimit(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.REGENIC_WORKTREE_LIMIT;
  if (raw === undefined || raw === "") {
    return WORKTREE_LIMIT_DEFAULT;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 64) {
    return WORKTREE_LIMIT_DEFAULT;
  }
  return parsed;
}

export function workspaceRoot(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.REGENIC_WORKSPACE_ROOT?.trim();
  return raw ? resolve(raw) : undefined;
}

export function configuredWorkspaceRoot(
  env: NodeJS.ProcessEnv = process.env,
  prefRoot?: string | null,
): string | undefined {
  return workspaceRoot(env) ?? (prefRoot?.trim() ? resolve(prefRoot.trim()) : undefined);
}

export async function worktreeIsolationReady(
  root: string | undefined,
): Promise<boolean> {
  if (!root) {
    return false;
  }
  try {
    const real = await realpath(root);
    return (await git(real, ["rev-parse", "--is-inside-work-tree"])) === "true";
  } catch {
    return false;
  }
}

export function parseWorkspaceRoot(body: unknown): string {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw invalid("Workspace request must be an object");
  }
  const root = requiredText((body as Record<string, unknown>).root, "root", 1024);
  if (!isAbsolute(root)) {
    throw invalid("root must be an absolute path");
  }
  return resolve(root);
}

export class PersonalWorktreeStore {
  constructor(
    private readonly blobRoot: string,
    private readonly orgId: string,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly prefRoot?: string | null,
  ) {}

  async ensure(request: WorktreeRequest): Promise<WorktreeRecord> {
    return this.withLock(request.name, async () => {
      const existing = await this.read(request.name);
      if (existing?.state === "open") {
        if (existing.repo !== request.repo || existing.base !== request.base) {
          throw new PersonalConnectorError(
            "worktree_conflict",
            "This worktree name already belongs to a different repository or base.",
            409,
          );
        }
        if (await isDirectory(existing.path)) {
          return existing;
        }
      }
      if (existing && existing.state !== "open") {
        throw new PersonalConnectorError(
          "worktree_closed",
          "This worktree was already merged or abandoned.",
          409,
        );
      }
      const repoPath = await this.resolveRepo(request.repo);
      const open = (await this.list()).filter((item) =>
        item.state === "open" && item.repo_path === repoPath && item.name !== request.name
      );
      if (open.length >= worktreeLimit(this.env)) {
        throw new PersonalConnectorError(
          "worktree_limit",
          `This repository already has ${open.length} open worktrees.`,
          409,
        );
      }
      const baseCommit = await git(repoPath, ["rev-parse", "--verify", `${request.base}^{commit}`])
        .catch(() => {
          throw new PersonalConnectorError(
            "worktree_failed",
            "This run did not start. The worktree base could not be resolved.",
            409,
          );
        });
      const path = this.checkoutPath(request.name);
      const branch = `regenic/${request.name}`;
      const target = await git(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"]);
      await mkdir(dirname(path), { recursive: true });
      if (await isDirectory(path)) {
        const head = await git(path, ["rev-parse", "HEAD"]).catch(() => "");
        if (head !== baseCommit) {
          throw new PersonalConnectorError(
            "worktree_failed",
            "This run did not start. The worktree path is already occupied.",
            409,
          );
        }
      } else {
        try {
          await git(repoPath, ["worktree", "add", "-b", branch, path, baseCommit]);
        } catch (error) {
          const recovered = await git(repoPath, ["worktree", "add", path, branch]).then(() => true).catch(() => false);
          if (!recovered) {
            await git(repoPath, ["worktree", "remove", "--force", path]).catch(() => undefined);
            await rm(path, { recursive: true, force: true }).catch(() => undefined);
            throw new PersonalConnectorError(
              "worktree_failed",
              `This run did not start. The worktree could not be created. ${gitMessage(error)}`,
              409,
            );
          }
        }
      }
      const now = new Date().toISOString();
      const record: WorktreeRecord = {
        name: request.name,
        repo: request.repo,
        repo_path: repoPath,
        base: request.base,
        base_commit: baseCommit,
        branch,
        target,
        path,
        state: "open",
        created_at: existing?.created_at ?? now,
        updated_at: now,
      };
      await this.write(record);
      return record;
    });
  }

  async snapshot(name: string): Promise<WorktreeSnapshot> {
    const record = await this.require(name);
    const head = record.state === "open" && await isDirectory(record.path)
      ? await git(record.path, ["rev-parse", "HEAD"])
      : record.head ?? record.base_commit;
    const target = record.target
      ?? await git(record.repo_path, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "HEAD");
    return {
      path: record.path,
      branch: record.branch,
      base: record.base_commit,
      head,
      target,
    };
  }

  async diff(name: string, cursorRaw?: string, limitRaw?: string): Promise<WorktreeDiffPage> {
    const record = await this.requireOpen(name);
    const cursor = parseCursor(cursorRaw);
    const limit = parseLimit(limitRaw);
    const head = await git(record.path, ["rev-parse", "HEAD"]);
    const files = await changedFiles(record.path, record.base_commit);
    const diff = await unifiedDiff(record.path, record.base_commit, files);
    const lines = diff.length === 0 ? [] : diff.split("\n");
    const slice = lines.slice(cursor, cursor + limit);
    const next = cursor + slice.length;
    return {
      name: record.name,
      base: record.base_commit,
      head,
      files,
      diff: slice.join("\n"),
      cursor,
      next_cursor: next < lines.length ? next : null,
    };
  }

  async merge(name: string, body: unknown): Promise<{
    name: string;
    target: string;
    head: string;
    merged: true;
  }> {
    const input = parseMerge(body);
    return this.withLock(name, async () => {
      const record = await this.require(name);
      if (record.merge?.client_request_id === input.clientRequestId) {
        return {
          name: record.name,
          target: record.merge.target,
          head: record.merge.head,
          merged: true as const,
        };
      }
      if (record.state === "merged" && record.merge) {
        return {
          name: record.name,
          target: record.merge.target,
          head: record.merge.head,
          merged: true as const,
        };
      }
      if (record.state !== "open") {
        throw new PersonalConnectorError(
          "worktree_closed",
          "This worktree was already abandoned.",
          409,
        );
      }
      const head = await git(record.path, ["rev-parse", "HEAD"]);
      const expected = await git(record.path, ["rev-parse", "--verify", `${input.expectedHead}^{commit}`])
        .catch(() => "");
      if (!expected || head !== expected) {
        throw new PersonalConnectorError(
          "worktree_head_changed",
          "The worktree head changed. Refresh the diff and try again.",
          409,
        );
      }
      const committed = await commitOutstanding(record.path, record.name);
      await mergeInto(record.repo_path, record.branch, input.target, this.blobRoot);
      await this.removeCheckout(record);
      const next: WorktreeRecord = {
        ...record,
        state: "merged",
        head: committed,
        merge: {
          client_request_id: input.clientRequestId,
          target: input.target,
          expected_head: input.expectedHead,
          head: committed,
        },
        updated_at: new Date().toISOString(),
      };
      await this.write(next);
      return { name: record.name, target: input.target, head: committed, merged: true as const };
    });
  }

  async abandon(name: string, body: unknown): Promise<{ name: string; abandoned: true }> {
    const clientRequestId = parseRequestId(body);
    return this.withLock(name, async () => {
      const record = await this.require(name);
      if (record.abandon?.client_request_id === clientRequestId || record.state === "abandoned") {
        return { name: record.name, abandoned: true as const };
      }
      if (record.state === "merged") {
        throw new PersonalConnectorError(
          "worktree_closed",
          "This worktree was already merged.",
          409,
        );
      }
      const head = await isDirectory(record.path)
        ? await git(record.path, ["rev-parse", "HEAD"]).catch(() => record.base_commit)
        : record.base_commit;
      await this.removeCheckout(record);
      await this.write({
        ...record,
        state: "abandoned",
        head,
        abandon: { client_request_id: clientRequestId },
        updated_at: new Date().toISOString(),
      });
      return { name: record.name, abandoned: true as const };
    });
  }

  private async resolveRepo(repo: string): Promise<string> {
    const root = configuredWorkspaceRoot(this.env, this.prefRoot);
    if (!root) {
      throw new PersonalConnectorError(
        "worktree_failed",
        "This run did not start. The workspace root is not set.",
        409,
      );
    }
    let rootReal: string;
    try {
      rootReal = await realpath(root);
    } catch {
      throw new PersonalConnectorError(
        "worktree_failed",
        "This run did not start. The workspace root is not available.",
        409,
      );
    }
    const candidate = isAbsolute(repo) ? resolve(repo) : resolve(rootReal, repo);
    let repoReal: string;
    try {
      repoReal = await realpath(candidate);
    } catch {
      throw new PersonalConnectorError(
        "worktree_failed",
        "This run did not start. The repository path is not available.",
        409,
      );
    }
    if (!inside(rootReal, repoReal)) {
      throw new PersonalConnectorError(
        "worktree_failed",
        "This run did not start. The repository is outside the workspace root.",
        409,
      );
    }
    const insideWorkTree = await git(repoReal, ["rev-parse", "--is-inside-work-tree"]).catch(() => "");
    if (insideWorkTree !== "true") {
      throw new PersonalConnectorError(
        "worktree_failed",
        "This run did not start. The repository is not a git checkout.",
        409,
      );
    }
    const top = await git(repoReal, ["rev-parse", "--show-toplevel"]);
    const topReal = await realpath(top);
    if (!inside(rootReal, topReal)) {
      throw new PersonalConnectorError(
        "worktree_failed",
        "This run did not start. The repository is outside the workspace root.",
        409,
      );
    }
    return topReal;
  }

  private checkoutPath(name: string): string {
    return join(this.blobRoot, WORKTREE_DIR, safeSegment(this.orgId, "org"), name);
  }

  private recordPath(name: string): string {
    return `${this.checkoutPath(name)}.json`;
  }

  private async read(name: string): Promise<WorktreeRecord | undefined> {
    try {
      return JSON.parse(await readFile(this.recordPath(name), "utf8")) as WorktreeRecord;
    } catch {
      return undefined;
    }
  }

  private async write(record: WorktreeRecord): Promise<void> {
    await mkdir(dirname(this.recordPath(record.name)), { recursive: true });
    const dest = this.recordPath(record.name);
    const tmp = `${dest}.${randomUUID()}.tmp`;
    await writeFile(tmp, `${JSON.stringify(record, null, 2)}\n`, "utf8");
    await rename(tmp, dest);
  }

  private async require(name: string): Promise<WorktreeRecord> {
    if (!NAME.test(name)) {
      throw new PersonalConnectorError("not_found", "Worktree not found", 404);
    }
    const record = await this.read(name);
    if (!record) {
      throw new PersonalConnectorError("not_found", "Worktree not found", 404);
    }
    return record;
  }

  private async requireOpen(name: string): Promise<WorktreeRecord> {
    const record = await this.require(name);
    if (record.state !== "open" || !(await isDirectory(record.path))) {
      throw new PersonalConnectorError("not_found", "Worktree not found", 404);
    }
    return record;
  }

  private async list(): Promise<WorktreeRecord[]> {
    const { readdir } = await import("node:fs/promises");
    const dir = join(this.blobRoot, WORKTREE_DIR, safeSegment(this.orgId, "org"));
    let entries: string[] = [];
    try {
      entries = await readdir(dir);
    } catch {
      return [];
    }
    const records: WorktreeRecord[] = [];
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      try {
        records.push(JSON.parse(await readFile(join(dir, entry), "utf8")) as WorktreeRecord);
      } catch {
        // A partial write is ignored until the next successful persist.
      }
    }
    return records;
  }

  private async removeCheckout(record: WorktreeRecord): Promise<void> {
    await git(record.repo_path, ["worktree", "remove", "--force", record.path]).catch(() => undefined);
    await rm(record.path, { recursive: true, force: true }).catch(() => undefined);
    await git(record.repo_path, ["branch", "-D", record.branch]).catch(() => undefined);
    await git(record.repo_path, ["worktree", "prune"]).catch(() => undefined);
  }

  private async withLock<T>(name: string, run: () => Promise<T>): Promise<T> {
    const key = `${this.orgId}:${name}`;
    const previous = locks.get(key) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const current = new Promise<void>((resolveLock) => {
      release = resolveLock;
    });
    const queued = previous.then(() => current);
    locks.set(key, queued);
    await previous.catch(() => undefined);
    try {
      return await run();
    } finally {
      release();
      if (locks.get(key) === queued) {
        locks.delete(key);
      }
    }
  }
}

async function commitOutstanding(cwd: string, name: string): Promise<string> {
  const dirty = await git(cwd, ["status", "--porcelain"]);
  if (dirty) {
    try {
      await git(cwd, ["add", "-A"]);
      await git(cwd, ["commit", "-m", `regenic worktree ${name}`]);
    } catch (error) {
      throw new PersonalConnectorError(
        "worktree_merge_failed",
        `The worktree changes could not be committed. ${gitMessage(error)}`,
        409,
      );
    }
  }
  return git(cwd, ["rev-parse", "HEAD"]);
}

async function mergeInto(
  repoPath: string,
  branch: string,
  target: string,
  blobRoot: string,
): Promise<void> {
  const current = await git(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (current === target) {
    const dirty = await git(repoPath, ["status", "--porcelain"]);
    if (dirty) {
      throw new PersonalConnectorError(
        "worktree_target_dirty",
        "The target checkout has uncommitted changes.",
        409,
      );
    }
    try {
      await git(repoPath, ["merge", "--no-edit", branch]);
    } catch (error) {
      throw await mergeFailure(repoPath, target, error);
    }
    return;
  }
  const tmp = join(blobRoot, WORKTREE_DIR, `.merge-${randomUUID()}`);
  await mkdir(dirname(tmp), { recursive: true });
  try {
    await git(repoPath, ["worktree", "add", tmp, target]);
    try {
      await git(tmp, ["merge", "--no-edit", branch]);
    } catch (error) {
      throw await mergeFailure(tmp, target, error);
    }
  } catch (error) {
    if (error instanceof PersonalConnectorError) throw error;
    throw new PersonalConnectorError(
      "worktree_merge_failed",
      `The worktree could not be merged. ${gitMessage(error)}`,
      409,
    );
  } finally {
    await git(repoPath, ["worktree", "remove", "--force", tmp]).catch(() => undefined);
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Aborts the half-done merge in `cwd` and names the conflicted files when git left any. */
async function mergeFailure(
  cwd: string,
  target: string,
  error: unknown,
): Promise<PersonalConnectorError> {
  const conflicted = await git(cwd, ["diff", "--name-only", "--diff-filter=U"]).catch(() => "");
  await git(cwd, ["merge", "--abort"]).catch(() => undefined);
  const files = conflicted.split("\n").map((line) => line.trim()).filter(Boolean);
  if (files.length) {
    return new PersonalConnectorError(
      "worktree_merge_conflict",
      `The worktree conflicts with ${target} in ${files.join(", ")}.`,
      409,
      undefined,
      { files },
    );
  }
  return new PersonalConnectorError(
    "worktree_merge_failed",
    `The worktree could not be merged. ${gitMessage(error)}`,
    409,
  );
}

async function changedFiles(
  cwd: string,
  base: string,
): Promise<Array<{ path: string; status: string }>> {
  const tracked = await git(cwd, ["diff", "--name-status", base]);
  const untracked = await git(cwd, ["ls-files", "--others", "--exclude-standard"]);
  const files: Array<{ path: string; status: string }> = [];
  for (const line of tracked.split("\n").filter(Boolean)) {
    const [status, ...rest] = line.split("\t");
    const path = rest[rest.length - 1];
    if (status && path) {
      files.push({ path, status });
    }
  }
  for (const path of untracked.split("\n").filter(Boolean)) {
    files.push({ path, status: "A" });
  }
  return files;
}

async function unifiedDiff(
  cwd: string,
  base: string,
  files: Array<{ path: string; status: string }>,
): Promise<string> {
  const tracked = await git(cwd, ["diff", base], 8 * 1024 * 1024);
  const extras: string[] = [];
  for (const file of files.filter((item) => item.status === "A")) {
    const trackedHas = tracked.includes(` b/${file.path}\n`) || tracked.includes(` b/${file.path}`);
    if (trackedHas) continue;
    const added = await gitAllowDiff(cwd, ["diff", "--no-index", "--", "/dev/null", file.path]);
    if (added) extras.push(added);
  }
  return [tracked, ...extras].filter(Boolean).join("\n");
}

async function git(cwd: string, args: string[], maxBuffer = 2 * 1024 * 1024): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    maxBuffer,
    timeout: 30_000,
  });
  return stdout.replace(/\n$/, "");
}

async function gitAllowDiff(cwd: string, args: string[]): Promise<string> {
  try {
    return await git(cwd, args, 8 * 1024 * 1024);
  } catch (error) {
    const stdout = error && typeof error === "object" && "stdout" in error
      ? String((error as { stdout?: string }).stdout ?? "")
      : "";
    if (stdout) return stdout.replace(/\n$/, "");
    throw error;
  }
}

function parseMerge(body: unknown): { target: string; expectedHead: string; clientRequestId: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw invalid("Merge request must be an object");
  }
  const record = body as Record<string, unknown>;
  const target = requiredText(record.target, "target", 200);
  if (!BRANCH.test(target) || target.includes("..")) {
    throw invalid("target is invalid");
  }
  const expectedHead = requiredText(record.expected_head, "expected_head", 64);
  if (!/^[0-9a-f]{7,64}$/i.test(expectedHead)) {
    throw invalid("expected_head is invalid");
  }
  return {
    target,
    expectedHead,
    clientRequestId: parseRequestId(body),
  };
}

function parseRequestId(body: unknown): string {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw invalid("Request must be an object");
  }
  const value = (body as Record<string, unknown>).client_request_id;
  if (typeof value !== "string" || !REQUEST_ID.test(value)) {
    throw invalid("client_request_id is invalid");
  }
  return value;
}

function parseCursor(value: string | undefined): number {
  if (value === undefined || value === "") return 0;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw invalid("cursor is invalid");
  }
  return parsed;
}

function parseLimit(value: string | undefined): number {
  if (value === undefined || value === "") return 200;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 1000) {
    throw invalid("limit is invalid");
  }
  return parsed;
}

function requiredText(value: unknown, name: string, max: number): string {
  if (typeof value !== "string" || !value.trim() || value !== value.trim() || value.length > max) {
    throw invalid(`${name} is invalid`);
  }
  return value;
}

function inside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

function safeSegment(value: string | undefined, fallback: string): string {
  const safe = value?.replace(/[^A-Za-z0-9._-]/g, "") ?? "";
  return safe || fallback;
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

function gitMessage(error: unknown): string {
  if (error && typeof error === "object" && "stderr" in error) {
    const stderr = String((error as { stderr?: string }).stderr ?? "").trim();
    if (stderr) return stderr.split("\n")[0] ?? stderr;
  }
  return error instanceof Error ? error.message : "git failed";
}

function invalid(message: string): PersonalConnectorError {
  return new PersonalConnectorError("invalid_config", message, 400);
}
