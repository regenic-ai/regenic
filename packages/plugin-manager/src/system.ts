import { randomBytes } from "node:crypto";
import {
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { DataVersions } from "./data-version";
import { appPluginInstallError, type DeploymentMode } from "./deploy";
import { readJson, writeJson } from "./json-file";
import {
  contentIntegrity,
  directoryFingerprint,
  encodePluginId,
  runningPluginDirectory,
} from "./layout";
import { acquireLock, lockKey, type HeldLock } from "./lock";
import { readManifest } from "./manifest";
import { identitiesOverlap, identityKeys } from "./plugin-id";
import { runRequirements, type CommandExecutor, type RegisteredCheck } from "./requirements";
import {
  PluginError,
  type Manifest,
  type NpmInstallOrigin,
  type OpenOptions,
  type PluginEntry,
  type PluginSource,
  type StateFile,
} from "./types";

export {
  PluginError,
  type Manifest,
  type NpmInstallOrigin,
  type OpenOptions,
  type PluginEntry,
  type PluginSource,
};

interface Journal {
  plugin_id: string;
  phase: "staged" | "snapshotted" | "migrated" | "loaded" | "committing" | "done";
  from_version: string | null;
  to_version: string;
  from_data_version: number | null;
  to_data_version: number;
  rollback: "safe" | "backup_required" | "blocked";
}

interface BootRecent {
  id: string;
  from: string | null;
  to: string;
}

interface BootFile {
  consecutive_failures: number;
  round_had_pending: boolean;
  attempt_open: boolean;
  phase: "idle" | "migrating" | "loading" | "ready";
  loading: string | null;
  stuck: string | null;
  stop: { phase: BootFile["phase"] } | null;
  recent: BootRecent[];
  last_beat_ms: number;
  ready_at_ms: number | null;
}

const UNLOAD_ON_RESTART = "已暂停，重启后卸载模块";

const EMPTY_BOOT = (): BootFile => ({
  consecutive_failures: 0,
  round_had_pending: false,
  attempt_open: false,
  phase: "idle",
  loading: null,
  stuck: null,
  stop: null,
  recent: [],
  last_beat_ms: 0,
  ready_at_ms: null,
});

export class PluginSystem {
  readonly pluginDir: string;
  readonly dataRoot: string;
  private readonly versions: DataVersions;
  private readonly now: () => Date;
  private readonly stableMs: number;
  private readonly loadPlugin?: OpenOptions["load"];
  private readonly migrate?: OpenOptions["migrate"];
  private readonly down?: OpenOptions["down"];
  private readonly kernelVersion: string;
  private readonly platform: string;
  private readonly nodeAbi: number;
  private readonly executor?: CommandExecutor;
  private readonly registeredChecks: Record<string, RegisteredCheck>;
  private readonly installations?: (id: string) => number;
  private readonly deleteCredentials?: (id: string) => void;
  private readonly loadTimeoutMs: number;
  private readonly deployment: DeploymentMode;
  private readonly dataIds = new Map<string, string>();
  private runLock: HeldLock | null = null;
  private readonly deferredPending = new Set<string>();
  private boot: BootFile = EMPTY_BOOT();
  private kernelAlive = true;

  constructor(options: OpenOptions) {
    this.pluginDir = options.pluginDir;
    this.dataRoot = options.dataRoot;
    this.versions = new DataVersions(options.databasePath);
    this.now = options.now ?? (() => new Date());
    this.stableMs = options.stableMs ?? 60_000;
    this.loadPlugin = options.load;
    this.migrate = options.migrate;
    this.down = options.down;
    this.kernelVersion = options.kernelVersion ?? "1.0";
    this.platform = options.platform ?? process.platform;
    this.nodeAbi = options.nodeAbi ?? Number(process.versions.modules);
    this.executor = options.executor;
    this.registeredChecks = options.registeredChecks ?? {};
    this.installations = options.installations;
    this.deleteCredentials = options.deleteCredentials;
    this.loadTimeoutMs = options.loadTimeoutMs ?? 60_000;
    this.deployment = options.deployment ?? "local";
  }

  async start(role: "kernel" | "offline" = "kernel"): Promise<void> {
    await mkdir(this.pluginDir, { recursive: true });
    await this.finishPendingUninstalls(await this.readState());
    await this.dropUninstalledDirectoryLinks();
    await this.migrateLegacyLayout();
    this.runLock = await acquireLock(lockKey(this.pluginDir, "kernel"), role);
    this.boot = await this.readBoot();
    await this.recoverJournals();
    if (this.countsAsFailure(this.boot)) {
      this.boot.consecutive_failures += 1;
      await this.applyFailurePolicy(this.boot);
    }
    const state = await this.readState();
    this.claimConnectorTypes(state);
    await this.writeState(state);
    const pending = Object.entries(state.plugins).filter(([, entry]) => entry.pending);
    this.boot.stop = null;
    this.boot.stuck = null;
    this.boot.loading = null;
    this.boot.attempt_open = true;
    this.boot.phase = "loading";
    this.boot.last_beat_ms = this.now().getTime();
    if (pending.length > 0 || this.boot.recent.length > 0) {
      this.boot.round_had_pending = true;
    }
    await this.writeBoot(this.boot);
    if (role === "kernel") {
      await writeFile(join(this.pluginDir, ".cli-token"), randomBytes(32).toString("hex"), { mode: 0o600 });
      await writeFile(join(this.pluginDir, ".kernel.lock"), role);
    }
    await this.activatePending(state);
    this.deferredPending.clear();
    if (this.boot.stop) {
      return;
    }
    this.boot.phase = "ready";
    this.boot.ready_at_ms = this.now().getTime();
    await this.writeBoot(this.boot);
  }

  /** Commits loaded updates after the stable window. */
  async tick(nowMs = this.now().getTime()): Promise<void> {
    if (this.boot.phase !== "ready" || this.boot.ready_at_ms === null) {
      return;
    }
    if (nowMs - this.boot.ready_at_ms >= this.stableMs) {
      await this.noteStable();
    }
  }

  /** Test and desktop helper: the main thread is still making progress. */
  async beat(): Promise<void> {
    this.boot.last_beat_ms = this.now().getTime();
    await this.writeBoot(this.boot);
  }

  /** Called by the watchdog thread. A stuck main thread cannot clear this. */
  async watchdog(nowMs = this.now().getTime()): Promise<void> {
    if (!this.boot.attempt_open || this.boot.phase === "ready" || this.boot.phase === "idle") {
      return;
    }
    if (nowMs - this.boot.last_beat_ms < 30_000) {
      return;
    }
    this.boot.stuck = this.boot.loading ?? "unknown";
    await this.writeBoot(this.boot);
  }

  /** Clean or forced stop. Does not count as a failure by itself. */
  async requestStop(phase: BootFile["phase"] = this.boot.phase): Promise<void> {
    this.boot.stop = { phase };
    this.boot.phase = phase;
    if (phase === "migrating") {
      await this.restoreOpenSnapshots();
    }
    await this.writeBoot(this.boot);
    await rm(join(this.pluginDir, ".cli-token"), { force: true });
    await rm(join(this.pluginDir, ".kernel.lock"), { force: true });
    await this.runLock?.release();
    this.runLock = null;
  }

  health(): { status: "ok" | "booting"; phase: string; plugin: string | null } {
    if (this.boot.phase === "migrating" || this.boot.phase === "loading") {
      return { status: "booting", phase: this.boot.phase, plugin: this.boot.loading };
    }
    return { status: "ok", phase: this.boot.phase, plugin: null };
  }

  /** Non-health routes while a migration is in progress. */
  requireReady(): void {
    if (this.health().status === "booting") {
      throw new PluginError("booting", "503");
    }
  }

  isKernelAlive(): boolean {
    return this.kernelAlive;
  }

  /** Crash, SIGKILL, or power loss: leave the boot record without a stop mark. */
  async abandon(): Promise<void> {
    await this.runLock?.release();
    this.runLock = null;
  }

  async noteStable(): Promise<void> {
    await this.withCommit(() => this.noteStableLocked());
  }

  private async noteStableLocked(): Promise<void> {
    const state = await this.readState();
    let appStillStarting = false;
    for (const [id, entry] of Object.entries(state.plugins)) {
      const journal = await this.readJournal(id);
      if (!journal || journal.phase !== "loaded") {
        if (entry.kind === "app" && journal?.phase === "migrated") appStillStarting = true;
        continue;
      }
      entry.version = journal.to_version;
      entry.data_version = journal.to_data_version;
      await rm(`${this.versionDir(id, journal.to_version)}.previous`, { recursive: true, force: true });
      delete entry.pending;
      await this.pointCurrent(id, journal.to_version);
      await this.removeJournal(id);
    }
    await this.writeState(state);
    if (appStillStarting) return;
    this.boot = EMPTY_BOOT();
    await this.writeBoot(this.boot);
  }

  /** The app process answered healthy. The stable window starts now, not at install time. */
  async noteHostedReady(id: string): Promise<void> {
    await this.withCommit(async () => {
      const state = await this.readState();
      const found = this.lookup(state, id);
      if (!found) return;
      const journal = await this.readJournal(found.id);
      if (!journal || journal.phase === "loaded" || journal.phase === "done") return;
      journal.phase = "loaded";
      await this.writeJournal(journal);
      this.boot.recent = this.boot.recent.filter((item) => item.id !== found.id);
      this.boot.recent.push({ id: found.id, from: journal.from_version, to: journal.to_version });
      this.boot.round_had_pending = true;
      this.boot.attempt_open = true;
      this.boot.phase = "ready";
      this.boot.ready_at_ms = this.now().getTime();
      await this.writeBoot(this.boot);
    });
  }

  /** The new app process never stayed up. Put code and data back before the update is committed. */
  async noteHostedFailed(id: string): Promise<void> {
    await this.withCommit(async () => {
      const state = await this.readState();
      const found = this.lookup(state, id);
      if (!found) return;
      const journal = await this.readJournal(found.id);
      if (!journal || journal.phase === "done" || journal.phase === "committing") return;
      if (found.entry.kind !== "app") return;
      await this.rollbackEntry(state, found.id, found.entry, journal);
      await this.writeState(state);
    });
  }

  async installFromDirectory(
    source: string,
    mode: "copy" | "link",
    origin?: NpmInstallOrigin,
  ): Promise<PluginEntry> {
    const manifest = await readManifest(source);
    if (manifest.kind === "bundle") {
      throw new PluginError("bundle", "选择要安装的子插件");
    }
    const blocked = appPluginInstallError(manifest.kind, this.deployment);
    if (blocked) {
      throw new PluginError(blocked.code, blocked.message);
    }
    await this.assertInstallable(source, manifest);
    const invalid = manifest.requirements;
    const { validateRequirements } = await import("./requirements");
    const problem = validateRequirements(invalid);
    if (problem) {
      throw new PluginError("invalid_requirements", problem);
    }
    const requirementResults = this.executor
      ? await runRequirements(manifest.requirements, this.executor, this.registeredChecks)
      : [];
    return this.withCommit(async () => {
      const state = await this.readState();
      await this.rekeyIfRenamed(state, manifest);
      const current = this.lookup(state, manifest.id)?.entry;
      const recorded = this.recordedDataVersion(manifest);
      if (recorded !== null && manifest.dataVersion < recorded) {
        throw new PluginError(
          "data_version_too_new",
          current
            ? "这个版本读不懂现有数据"
            : `保留的数据来自数据版本 ${recorded}，请安装数据版本不低于 ${recorded} 的版本，或先删除保留的数据`,
        );
      }
      const dropped = (current?.connector_types ?? []).filter((type) => !manifest.connectorTypes.includes(type));
      if (current && !current.uninstalled && dropped.length > 0 && this.installationsCount(manifest.id, current) > 0) {
        throw new PluginError("type_in_use", "新版本去掉了一个仍有实例的类型");
      }
      const installedAt = this.now().toISOString();
      if (mode === "copy") {
        const replacingLiveCopy = Boolean(
          current
          && !current.uninstalled
          && current.version === manifest.version
          && current.source.mode !== "link",
        );
        await this.stageCopy(
          source,
          this.versionDir(manifest.id, manifest.version),
          replacingLiveCopy,
        );
      }
      const fingerprint = mode === "link" ? await directoryFingerprint(source) : undefined;
      const sourceRecord: PluginSource = origin
        ? { type: "npm", registry: origin.registry, mode: "copy" }
        : {
            type: "directory",
            path: resolve(source),
            mode,
            fingerprint,
          };
      if (!current || current.uninstalled) {
        const retained = this.lookup(state, manifest.id, manifest.aliases, true);
        const dataId = retained?.entry.data_id
          ?? (retained && retained.id !== manifest.id ? retained.id : undefined)
          ?? await this.resolveDataId(manifest);
        const entry: PluginEntry = {
          version: manifest.version,
          enabled: true,
          kind: manifest.kind,
          source: sourceRecord,
          installed_at: installedAt,
          data_version: manifest.dataVersion,
          rollback: manifest.rollback,
          connector_types: manifest.connectorTypes,
          activation: this.activationOf(manifest),
          requirement_results: requirementResults,
          aliases: uniqueStrings([...(manifest.aliases ?? []), ...(retained?.entry.aliases ?? []), retained && retained.id !== manifest.id ? retained.id : ""]).filter((key) => key !== manifest.id),
          ...(dataId ? { data_id: dataId } : {}),
          ...(origin?.integrity ? { release_integrity: origin.integrity } : {}),
          ...(origin && "deps_integrity" in origin ? { deps_integrity: origin.deps_integrity ?? null } : {}),
        };
        if (recorded === null) {
          this.versions.set(manifest.id, manifest.dataVersion, installedAt);
        }
        state.plugins[manifest.id] = entry;
        if (mode === "copy") {
          entry.integrity = await contentIntegrity(this.versionDir(manifest.id, manifest.version));
          await this.pointCurrent(manifest.id, manifest.version);
        }
        if (manifest.kind === "connector" || manifest.kind === "executor") {
          this.boot.recent.push({ id: manifest.id, from: null, to: manifest.version });
          this.boot.round_had_pending = true;
          if (this.runLock) {
            this.boot.attempt_open = true;
            this.boot.phase = "ready";
            this.boot.ready_at_ms = this.now().getTime();
          }
          await this.writeBoot(this.boot);
        }
        await this.writeState(state);
        return entry;
      }
      if (current.source.type === "env") {
        current.status = "环境变量优先";
        await this.writeState(state);
        return current;
      }
      if (
        current.version === manifest.version
        && mode === "link"
        && current.source.mode === "link"
      ) {
        current.source = sourceRecord;
        await this.writeState(state);
        return current;
      }
      if (current.pending?.to && current.pending.to !== manifest.version) {
        await this.discardPendingCopy(manifest.id, current);
        delete current.pending;
      }
      const previousSource = current.pending?.previous_source ?? { ...current.source };
      current.pending = {
        action: "update",
        to: manifest.version,
        restart: effectiveRestart(manifest.kind, manifest.restart),
        previous_source: previousSource,
      };
      current.rollback = manifest.rollback;
      current.source = sourceRecord;
      current.aliases = uniqueStrings([...(current.aliases ?? []), ...(manifest.aliases ?? [])]);
      if (origin?.integrity) {
        current.release_integrity = origin.integrity;
        current.deps_integrity = origin.deps_integrity ?? null;
      }
      if (mode === "copy") {
        current.integrity = await contentIntegrity(this.versionDir(manifest.id, manifest.version));
      }
      const hot = current.pending.restart === "none" && this.runLock !== null;
      await this.writeJournal({
        plugin_id: manifest.id,
        phase: "staged",
        from_version: current.version,
        to_version: manifest.version,
        from_data_version: recorded,
        to_data_version: manifest.dataVersion,
        rollback: manifest.rollback,
      });
      if (hot) {
        const advanced = await this.advanceHotData(manifest.id, current, manifest.dataVersion);
        if (!advanced) {
          await this.writeState(state);
          return current;
        }
        try {
          await this.invokeLoad(manifest.id, current, manifest.version);
        } catch {
          if (recorded !== null && manifest.dataVersion > recorded) {
            await this.restoreSnapshot(manifest.id, current.version);
            const failed = await this.readJournal(manifest.id);
            if (failed) {
              failed.phase = "staged";
              await this.writeJournal(failed);
            }
          }
          await this.writeState(state);
          return current;
        }
        const journal = await this.readJournal(manifest.id);
        if (journal) {
          // An app is a separate process. The kernel load hook does not start it,
          // so the update stays uncommitted until that process is actually ready.
          journal.phase = manifest.kind === "app" ? "migrated" : "loaded";
          await this.writeJournal(journal);
        }
        this.boot.recent = this.boot.recent.filter((item) => item.id !== manifest.id);
        this.boot.recent.push({ id: manifest.id, from: current.version, to: manifest.version });
        this.boot.round_had_pending = true;
        this.boot.attempt_open = true;
        this.boot.phase = "ready";
        this.boot.ready_at_ms = this.now().getTime();
        await this.writeBoot(this.boot);
      }
      await this.writeState(state);
      return current;
    });
  }

  async cancel(id: string): Promise<void> {
    await this.withCommit(async () => {
      const state = await this.readState();
      const found = this.requireKey(state, id);
      if (!found.entry.pending?.to) {
        return;
      }
      await this.rewindUncommittedData(found.id, found.entry);
      await this.discardPendingCopy(found.id, found.entry);
      delete found.entry.pending;
      await this.removeJournal(found.id);
      await this.writeState(state);
    });
  }

  async uninstall(id: string, purge: boolean): Promise<void> {
    await this.withCommit(async () => {
      const state = await this.readState();
      const found = this.requireKey(state, id);
      const entry = found.entry;
      id = found.id;
      if (entry.source.type === "env") {
        throw new PluginError("env_plugin", "环境变量加载的插件不能卸载");
      }
      if (this.installationsCount(id, entry) > 0) {
        throw new PluginError("instances_remain", "仍有连接实例");
      }
      if (entry.pending?.to) {
        await rm(this.versionDir(id, entry.pending.to), { recursive: true, force: true });
        delete entry.pending;
        await this.removeJournal(id);
      }
      await rm(this.pluginCodeDir(id), { recursive: true, force: true });
      if (purge) {
        await rm(this.pluginDataDir(id), { recursive: true, force: true });
        this.deleteCredentials?.(id);
        this.versions.delete(id);
        for (const alias of entry.aliases ?? []) {
          this.versions.delete(alias);
        }
      }
      // A directory link is the user's own folder. Uninstall drops the install
      // record so the market does not keep listing it. The folder and its data stay.
      if (purge || directoryLink(entry)) {
        delete state.plugins[id];
      } else {
        entry.uninstalled = true;
        entry.enabled = false;
        entry.status = "已卸载但保留数据";
        delete entry.pending;
      }
      await this.removeJournal(id);
      await this.writeState(state);
    });
  }

  async setEnabled(id: string, enabled: boolean): Promise<PluginEntry> {
    return this.withCommit(() => this.setEnabledLocked(id, enabled));
  }

  private async setEnabledLocked(id: string, enabled: boolean): Promise<PluginEntry> {
    const state = await this.readState();
    const entry = this.require(state, id);
    entry.enabled = enabled;
    if (!enabled) {
      entry.status = UNLOAD_ON_RESTART;
    } else {
      delete entry.status;
    }
    await this.writeState(state);
    return entry;
  }

  async list(): Promise<Record<string, PluginEntry>> {
    return (await this.readState()).plugins;
  }

  /** Records the loaded drivers' connector_type values for the traffic gate. */
  async noteInstanceTypes(records: Record<string, string[]>): Promise<void> {
    await this.withCommit(async () => {
      const state = await this.readState();
      let changed = false;
      for (const [id, types] of Object.entries(records)) {
        const entry = this.lookup(state, id)?.entry;
        if (!entry) continue;
        const next = [...new Set(types)].sort();
        const current = entry.instance_types ?? [];
        if (current.length === next.length && current.every((type, index) => type === next[index])) continue;
        entry.instance_types = next;
        changed = true;
      }
      if (changed) await this.writeState(state);
    });
  }

  async cliToken(): Promise<string | null> {
    return readFile(join(this.pluginDir, ".cli-token"), "utf8").then((text) => text.trim()).catch(() => null);
  }

  /** Stable running code directories for the existing connector loader. */
  async loadPaths(): Promise<string[]> {
    const state = await this.readState();
    const paths: string[] = [];
    for (const [id, entry] of Object.entries(state.plugins)) {
      if (!entry.enabled || entry.uninstalled) {
        continue;
      }
      if (entry.kind !== "connector" && entry.kind !== "executor") {
        continue;
      }
      const directory = runningPluginDirectory(this.pluginDir, id, entry);
      if (directory) {
        paths.push(directory);
      }
    }
    return paths;
  }

  async previewDirectory(directory: string): Promise<Array<{ id: string; version: string; kind: string; path: string }>> {
    const manifest = await readManifest(directory).catch(() => null);
    if (manifest?.kind === "bundle" && manifest.children?.length) {
      const found = [];
      for (const child of manifest.children) {
        const path = resolve(directory, child);
        const item = await readManifest(path);
        found.push({ id: item.id, version: item.version, kind: item.kind, path });
      }
      return found;
    }
    if (manifest) {
      return [{ id: manifest.id, version: manifest.version, kind: manifest.kind, path: directory }];
    }
    const found = [];
    for (const name of await readdir(directory)) {
      const path = join(directory, name);
      const item = await readManifest(path).catch(() => null);
      if (item) {
        found.push({ id: item.id, version: item.version, kind: item.kind, path });
      }
    }
    return found;
  }

  async installSelected(directory: string, mode: "copy" | "link", ids: string[]): Promise<void> {
    const preview = await this.previewDirectory(directory);
    for (const item of preview) {
      if (ids.includes(item.id)) {
        await this.installFromDirectory(item.path, mode);
      }
    }
  }

  async setDevMode(id: string, dev: boolean): Promise<void> {
    const state = await this.readState();
    this.require(state, id).dev = dev;
    await this.writeState(state);
  }

  async recordBuiltin(id: string): Promise<void> {
    const state = await this.readState();
    state.plugins[id] = {
      version: "0.0.0",
      enabled: true,
      kind: "connector",
      source: { type: "builtin" },
      installed_at: this.now().toISOString(),
      data_version: 0,
    };
    await this.writeState(state);
  }

  async recordEnvPlugin(directory: string): Promise<PluginEntry> {
    const manifest = await readManifest(directory);
    const state = await this.readState();
    const entry: PluginEntry = {
      version: manifest.version,
      enabled: true,
      kind: manifest.kind,
      source: { type: "env", path: resolve(directory), mode: "link" },
      installed_at: this.now().toISOString(),
      data_version: manifest.dataVersion,
      rollback: manifest.rollback,
      connector_types: manifest.connectorTypes,
      status: "来源：环境变量",
    };
    state.plugins[manifest.id] = entry;
    await this.writeState(state);
    return entry;
  }

  async reload(id: string): Promise<void> {
    await this.withCommit(() => this.reloadLocked(id));
  }

  private async reloadLocked(requested: string): Promise<void> {
    const state = await this.readState();
    const found = this.requireKey(state, requested);
    const id = found.id;
    const entry = found.entry;
    if (entry.source.mode !== "link" || !entry.source.path) {
      return;
    }
    const fingerprint = await directoryFingerprint(entry.source.path);
    if (fingerprint === entry.source.fingerprint) {
      return;
    }
    const manifest = await readManifest(entry.source.path);
    const recorded = this.versions.get(id);
    const previousVersion = entry.version;
    if (entry.dev && entry.kind === "connector") {
      entry.status = "需要重启内核";
      await this.writeState(state);
      return;
    }
    if (entry.dev && entry.kind === "app" && (recorded === null || manifest.dataVersion === recorded)) {
      entry.version = manifest.version;
      entry.source.fingerprint = fingerprint;
      await this.writeState(state);
      await this.invokeLoad(id, entry, manifest.version);
      return;
    }
    if (recorded !== null && manifest.dataVersion < recorded) {
      entry.enabled = false;
      entry.status = "数据版本高于代码";
      await this.writeState(state);
      return;
    }
    if (recorded !== null && manifest.dataVersion > recorded) {
      await this.snapshot(id, entry.version, recorded);
      try {
        await this.migrate?.(id, recorded, manifest.dataVersion, this.pluginDataDir(id));
      } catch {
        await this.restoreSnapshot(id, entry.version);
        entry.enabled = false;
        entry.status = "加载失败（目录插件）";
        await this.writeState(state);
        return;
      }
      this.versions.set(id, manifest.dataVersion, this.now().toISOString());
    }
    entry.version = manifest.version;
    entry.source.fingerprint = fingerprint;
    entry.data_version = manifest.dataVersion;
    entry.pending = {
      action: "update",
      to: manifest.version,
      restart: effectiveRestart(entry.kind, manifest.restart),
    };
    await this.writeJournal({
      plugin_id: id,
      phase: "staged",
      from_version: previousVersion,
      to_version: manifest.version,
      from_data_version: recorded,
      to_data_version: manifest.dataVersion,
      rollback: manifest.rollback,
    });
    if (entry.kind === "app" || manifest.dataVersion !== recorded) {
      delete entry.pending;
      await this.removeJournal(id);
      try {
        await this.invokeLoad(id, entry, manifest.version);
      } catch {
        await this.restoreSnapshot(id, previousVersion);
        if (recorded !== null) {
          this.versions.set(id, recorded, this.now().toISOString());
          entry.data_version = recorded;
        }
        entry.version = previousVersion;
        entry.enabled = false;
        entry.status = "加载失败（目录插件）";
      }
    }
    await this.writeState(state);
  }

  async openPage(requested: string): Promise<void> {
    const state = await this.readState();
    const found = this.requireKey(state, requested);
    await this.invokeLoad(found.id, found.entry, found.entry.pending?.to ?? found.entry.version);
  }

  async rollback(id: string, confirmed = false): Promise<void> {
    await this.withCommit(() => this.rollbackLocked(id, confirmed));
  }

  private async rollbackLocked(requested: string, confirmed = false): Promise<void> {
    const state = await this.readState();
    const found = this.requireKey(state, requested);
    const id = found.id;
    const entry = found.entry;
    if (entry.rollback === "blocked") {
      throw new PluginError("rollback_blocked", "这个版本不能回滚");
    }
    if (entry.rollback === "backup_required" && !confirmed) {
      throw new PluginError(
        "rollback_confirmation_required",
        "回滚会恢复到升级前的备份，之后新产生的数据会丢失",
      );
    }
    const versionDir = entry.pending?.to ? this.versionDir(id, entry.pending.to) : "";
    const stagedOverLive = Boolean(
      entry.pending?.previous_source?.mode === "link"
      || (entry.source.mode === "link" && entry.pending?.previous_source?.mode === "copy")
      || (entry.pending?.to === entry.version && versionDir && await this.pathExists(`${versionDir}.previous`)),
    );
    if (stagedOverLive) {
      await this.rewindUncommittedData(id, entry);
      await this.discardPendingCopy(id, entry);
      delete entry.pending;
      await this.removeJournal(id);
      await this.writeState(state);
      return;
    }
    const versions = (await readdir(this.pluginCodeDir(id)).catch(() => [] as string[])).filter((name) =>
      name !== "current" && name !== "current.json" && !name.endsWith(".previous") && !name.endsWith(".incoming"));
    const previous = versions.filter((version) => version !== entry.version).sort(compareVersion).at(-1);
    if (!previous) {
      throw new PluginError("no_previous", "没有可回滚的版本");
    }
    const previousManifest = await this.manifestOf(id, entry, previous);
    const recorded = this.versions.get(id);
    if (previousManifest && recorded !== null && previousManifest.dataVersion < recorded && !this.down) {
      const backup = this.backupDir(id, previous);
      const complete = await readFile(join(backup, "COMPLETE"), "utf8").then(() => true).catch(() => false);
      if (!complete) {
        throw new PluginError("data_version_too_new", "这个版本读不懂现有数据");
      }
      await this.restoreSnapshot(id, previous);
    } else if (this.down && previousManifest && recorded !== null && previousManifest.dataVersion < recorded) {
      await this.down(id, recorded, previousManifest.dataVersion, this.pluginDataDir(id));
      this.versions.set(id, previousManifest.dataVersion, this.now().toISOString());
    }
    entry.version = previous;
    entry.data_version = previousManifest?.dataVersion ?? entry.data_version;
    delete entry.pending;
    await this.pointCurrent(id, previous);
    await this.writeState(state);
  }

  async restartPlan(): Promise<{ plugins: string[]; actions: number; text: string }> {
    const state = await this.readState();
    const plugins = Object.entries(state.plugins)
      .filter(([, entry]) => entry.pending?.restart === "restart_kernel")
      .map(([id]) => id);
    return {
      plugins,
      actions: plugins.length > 0 ? 1 : 0,
      text: plugins.length > 0 ? `需要重启内核：${plugins.join("、")}` : "",
    };
  }

  dataVersion(id: string): number | null {
    return this.versions.get(id);
  }

  versionAdvice(id: string, dataVersion: number): { installable: boolean; reason?: string } {
    const recorded = this.versions.get(id);
    if (recorded !== null && dataVersion < recorded) {
      return { installable: false, reason: `保留的数据来自数据版本 ${recorded}` };
    }
    return { installable: true };
  }

  close(): Promise<void> {
    this.versions.close();
    const pending = this.runLock?.release() ?? Promise.resolve();
    this.runLock = null;
    return pending;
  }

  private async activatePending(state: StateFile): Promise<void> {
    for (const [id, entry] of Object.entries(state.plugins)) {
      if (!entry.enabled && entry.status === UNLOAD_ON_RESTART) {
        delete entry.status;
        await this.writeState(state);
      }
      if (!entry.enabled || entry.uninstalled) {
        continue;
      }
      const journal = await this.readJournal(id);
      const target = this.deferredPending.has(id) ? entry.version : (entry.pending?.to ?? entry.version);
      const manifest = await this.manifestOf(id, entry, target);
      if (!manifest) {
        continue;
      }
      if (
        manifest.kind === "app" &&
        !this.activationOf(manifest).includes("onStartup") &&
        !entry.pending &&
        !journal
      ) {
        continue;
      }
      const recorded = this.versions.get(id);
      if (recorded !== null && manifest.dataVersion < recorded) {
        entry.enabled = false;
        entry.status = "数据版本高于代码";
        await this.writeState(state);
        continue;
      }
      if (journal?.phase === "loaded") {
        await this.invokeLoad(id, entry, target);
        continue;
      }
      if (recorded !== null && manifest.dataVersion > recorded) {
        this.boot.phase = "migrating";
        this.boot.loading = id;
        await this.writeBoot(this.boot);
        await this.beat();
        await this.snapshot(id, entry.version, recorded);
        if (journal) {
          journal.phase = "snapshotted";
          await this.writeJournal(journal);
        }
        try {
          await this.migrate?.(id, recorded, manifest.dataVersion, this.pluginDataDir(id));
        } catch (error) {
          await this.restoreSnapshot(id, entry.version);
          if (journal) {
            journal.phase = "staged";
            await this.writeJournal(journal);
          }
          if (entry.source.mode === "link") {
            entry.enabled = false;
            entry.status = "加载失败（目录插件）";
            await this.writeState(state);
            continue;
          }
          entry.status = "迁移失败";
          await this.writeState(state);
          throw error;
        }
        this.versions.set(id, manifest.dataVersion, this.now().toISOString());
        if (journal) {
          journal.phase = "migrated";
          await this.writeJournal(journal);
        }
      } else if (recorded === null) {
        this.versions.set(id, manifest.dataVersion, this.now().toISOString());
      }
      this.boot.phase = "loading";
      this.boot.loading = id;
      await this.writeBoot(this.boot);
      await this.beat();
      if (this.boot.stop) {
        await this.writeState(state);
        return;
      }
      try {
        await this.invokeLoad(id, entry, target);
        if (this.boot.stop) {
          await this.writeState(state);
          return;
        }
      } catch (error) {
        const timedOut = error instanceof Error && error.message === "load-timeout";
        if (entry.source.mode === "link" || timedOut) {
          await this.restoreSnapshot(id, journal?.from_version ?? entry.version);
          entry.enabled = false;
          entry.status = "加载失败（目录插件）";
          if (!entry.source.mode || entry.source.mode !== "link") {
            entry.status = "加载失败";
          }
          await this.discardPendingCopy(id, entry);
          entry.pending = undefined;
          await this.removeJournal(id);
          await this.writeState(state);
          continue;
        }
        if (journal?.from_version) {
          await this.restoreSnapshot(id, journal.from_version);
          entry.version = journal.from_version;
          if (journal.from_data_version !== null) {
            entry.data_version = journal.from_data_version;
            this.versions.set(id, journal.from_data_version, this.now().toISOString());
          }
          const restoredLink = entry.pending?.previous_source?.mode === "link";
          if (entry.pending?.previous_source) {
            entry.source = entry.pending.previous_source;
          }
          if (restoredLink && entry.pending?.to) {
            await rm(this.versionDir(id, entry.pending.to), { recursive: true, force: true });
          }
          await this.discardPendingCopy(id, entry);
          delete entry.pending;
          entry.status = "已退回上一版本";
          if (!restoredLink) {
            await this.pointCurrent(id, journal.from_version);
          }
          await this.removeJournal(id);
          await this.writeState(state);
          await this.invokeLoad(id, entry, journal.from_version).catch(() => undefined);
        } else {
          await this.restoreSnapshot(id, entry.version);
          entry.enabled = false;
          entry.status = "加载失败";
          await this.discardPendingCopy(id, entry);
          entry.pending = undefined;
          await this.removeJournal(id);
          await this.writeState(state);
        }
        continue;
      }
      if (journal) {
        journal.phase = manifest.kind === "app" ? "migrated" : "loaded";
        await this.writeJournal(journal);
      }
      this.boot.loading = null;
      await this.writeBoot(this.boot);
    }
  }

  private activationOf(manifest: Manifest): string[] {
    if (manifest.activation) {
      return manifest.activation;
    }
    if (manifest.kind === "connector" || manifest.kind === "executor") {
      return ["onStartup"];
    }
    if (manifest.kind === "app") {
      return ["onPageOpen"];
    }
    return [];
  }

  private async assertInstallable(source: string, manifest: Manifest): Promise<void> {
    const activation = this.activationOf(manifest);
    if ((manifest.kind === "connector" || manifest.kind === "executor") && !activation.includes("onStartup")) {
      throw new PluginError("invalid_activation", "连接器必须在启动时加载");
    }
    if (manifest.engines && manifest.engines !== this.kernelVersion) {
      throw new PluginError("engine_mismatch", `需要 ${manifest.engines}，当前是 ${this.kernelVersion}`);
    }
    if (manifest.platforms && !manifest.platforms.includes(this.platform)) {
      throw new PluginError("platform_mismatch", "不支持这台机器的系统");
    }
    if (manifest.nodeAbi !== undefined && manifest.nodeAbi !== this.nodeAbi) {
      throw new PluginError("abi_mismatch", "Node ABI 不匹配");
    }
    if (await containsNativeModule(source) && !(manifest.platforms && manifest.platforms.length > 0)) {
      throw new PluginError("native_undeclared", "包内有 .node 但未声明平台");
    }
  }

  /**
   * A hot update migrates before it is committed. Cancel and an in-place
   * rollback put the code back, so the recorded data version has to follow
   * or the next start disables the plugin as too old for its data.
   */
  private async rewindUncommittedData(id: string, entry: PluginEntry): Promise<void> {
    const journal = await this.readJournal(id);
    if (!journal?.from_version) return;
    const current = this.versions.get(id);
    if (journal.from_data_version === null) {
      if (current !== null && current === journal.to_data_version) {
        this.versions.delete(id);
      }
      return;
    }
    if (current === null || current === journal.from_data_version) return;
    await this.restoreSnapshot(id, journal.from_version);
    entry.data_version = journal.from_data_version;
    this.versions.set(id, journal.from_data_version, this.now().toISOString());
  }

  /** Runs up once and records the sqlite data version before a hot load. */
  private async advanceHotData(id: string, entry: PluginEntry, next: number): Promise<boolean> {
    const recorded = this.versions.get(id);
    if (recorded !== null && next > recorded) {
      await this.snapshot(id, entry.version, recorded);
      const journal = await this.readJournal(id);
      if (journal) {
        journal.phase = "snapshotted";
        await this.writeJournal(journal);
      }
      try {
        await this.migrate?.(id, recorded, next, this.pluginDataDir(id));
      } catch {
        await this.restoreSnapshot(id, entry.version);
        if (journal) {
          journal.phase = "staged";
          await this.writeJournal(journal);
        }
        entry.status = "迁移失败";
        return false;
      }
      this.versions.set(id, next, this.now().toISOString());
      if (journal) {
        journal.phase = "migrated";
        await this.writeJournal(journal);
      }
      return true;
    }
    if (recorded === null) {
      this.versions.set(id, next, this.now().toISOString());
    }
    return true;
  }

  private async invokeLoad(id: string, entry: PluginEntry, version: string): Promise<void> {
    const directory = entry.source.mode === "link" && entry.source.path
      ? entry.source.path
      : this.versionDir(id, version);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("load-timeout")), this.loadTimeoutMs);
    });
    try {
      await Promise.race([Promise.resolve(this.loadPlugin?.(id, directory)), timeout]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  private async recoverJournals(): Promise<void> {
    await mkdir(join(this.pluginDir, "journal"), { recursive: true });
    const names = await readdir(join(this.pluginDir, "journal")).catch(() => [] as string[]);
    for (const name of names) {
      if (!name.endsWith(".json")) {
        continue;
      }
      const id = decodeURIComponent(name.slice(0, -5));
      const journal = await this.readJournal(id);
      if (!journal) {
        continue;
      }
      if (journal.phase === "staged") {
        await this.deleteIncompleteSnapshot(id);
      } else if (journal.phase === "snapshotted" || journal.phase === "migrated") {
        await this.restoreSnapshot(id, journal.from_version ?? journal.to_version);
        journal.phase = "staged";
        await this.writeJournal(journal);
      } else if (journal.phase === "committing") {
        await this.finishCommit(journal);
      }
    }
  }

  private async finishCommit(journal: Journal): Promise<void> {
    const state = await this.readState();
    const entry = state.plugins[journal.plugin_id];
    if (entry) {
      entry.version = journal.to_version;
      entry.data_version = journal.to_data_version;
      delete entry.pending;
      await this.pointCurrent(journal.plugin_id, journal.to_version);
    }
    await this.writeState(state);
    await this.removeJournal(journal.plugin_id);
  }

  private async applyFailurePolicy(prev: BootFile): Promise<void> {
    const count = prev.consecutive_failures;
    const attributed = this.attributedPlugin(prev);
    const hadPending = prev.round_had_pending || prev.recent.length > 0;
    if (count >= 3) {
      await this.safeMode();
      return;
    }
    if (attributed) {
      await this.handleOne(attributed);
      return;
    }
    if (hadPending) {
      if (count === 1) {
        await this.rollbackRound(prev);
      } else {
        await this.safeMode();
      }
      return;
    }
    if (count === 2) {
      await this.disableLinkedAndEnv();
    }
  }

  private attributedPlugin(prev: BootFile): string | null {
    if (prev.stuck && prev.stuck !== "unknown") {
      return prev.stuck;
    }
    if (!prev.stop && prev.loading) {
      return prev.loading;
    }
    return null;
  }

  private countsAsFailure(prev: BootFile): boolean {
    if (!prev.attempt_open) {
      return false;
    }
    if (!prev.stop) {
      return true;
    }
    if (prev.stop.phase === "ready" || prev.stop.phase === "migrating") {
      return false;
    }
    return Boolean(prev.stuck);
  }

  private async handleOne(id: string): Promise<void> {
    const state = await this.readState();
    const entry = state.plugins[id];
    if (!entry) {
      return;
    }
    const journal = await this.readJournal(id);
    if (entry.pending || journal) {
      await this.rollbackEntry(state, id, entry, journal);
    } else {
      entry.enabled = false;
      entry.status = "启动时卡住或崩溃，已停用";
    }
    await this.writeState(state);
  }

  private async rollbackRound(prev: BootFile): Promise<void> {
    const state = await this.readState();
    const ids = new Set<string>([
      ...Object.entries(state.plugins).filter(([, entry]) => entry.pending).map(([id]) => id),
      ...prev.recent.map((item) => item.id),
    ]);
    for (const id of ids) {
      const entry = state.plugins[id];
      if (!entry) {
        continue;
      }
      const recent = prev.recent.find((item) => item.id === id);
      if (recent && recent.from === null && !entry.pending) {
        entry.enabled = false;
        entry.status = "加载失败";
        continue;
      }
      await this.rollbackEntry(state, id, entry, await this.readJournal(id));
    }
    this.boot.recent = [];
    await this.writeState(state);
  }

  private async rollbackEntry(
    state: StateFile,
    id: string,
    entry: PluginEntry,
    journal: Journal | null,
  ): Promise<void> {
    if ((journal?.rollback ?? entry.rollback) === "blocked") {
      entry.enabled = false;
      entry.status = "已隔离：新版本启动失败且不可回滚";
      delete entry.pending;
      await this.removeJournal(id);
      return;
    }
    // A same-version copy moved the live tree aside. Put those files back
    // before pending is dropped, or the next start keeps the failed copy.
    if (entry.pending?.to) {
      await this.discardPendingCopy(id, entry);
    }
    if (journal?.from_version) {
      await this.restoreSnapshot(id, journal.from_version);
      entry.version = journal.from_version;
      if (journal.from_data_version !== null) {
        entry.data_version = journal.from_data_version;
        this.versions.set(id, journal.from_data_version, this.now().toISOString());
      }
      const restoredLink = entry.pending?.previous_source?.mode === "link";
      if (entry.pending?.previous_source) {
        entry.source = entry.pending.previous_source;
      }
      if (restoredLink && entry.pending?.to) {
        await rm(this.versionDir(id, entry.pending.to), { recursive: true, force: true });
      }
      entry.status = "已退回上一版本";
      if (!restoredLink) {
        await this.pointCurrent(id, journal.from_version);
      }
    }
    delete entry.pending;
    await this.removeJournal(id);
    state.plugins[id] = entry;
  }

  private async safeMode(): Promise<void> {
    const state = await this.readState();
    for (const entry of Object.values(state.plugins)) {
      if (entry.source.type === "builtin") {
        continue;
      }
      entry.enabled = false;
      entry.status = "安全模式";
    }
    await this.writeState(state);
  }

  private async disableLinkedAndEnv(): Promise<void> {
    const state = await this.readState();
    for (const entry of Object.values(state.plugins)) {
      if (entry.source.mode === "link" || entry.source.type === "env") {
        entry.enabled = false;
        entry.status = "已停用（连续启动失败）";
      }
    }
    await this.writeState(state);
  }

  private async snapshot(id: string, codeVersion: string, dataVersion: number): Promise<void> {
    const dest = this.backupDir(id, codeVersion);
    await rm(dest, { recursive: true, force: true });
    await mkdir(join(dest, "tree"), { recursive: true });
    const dataDir = this.pluginDataDir(id);
    await mkdir(dataDir, { recursive: true });
    for (const name of await readdir(dataDir)) {
      if (name === ".backups") {
        continue;
      }
      await cp(join(dataDir, name), join(dest, "tree", name), { recursive: true });
    }
    await writeJson(join(dest, "manifest.json"), { data_version: dataVersion, code_version: codeVersion });
    await writeFile(join(dest, "COMPLETE"), "ok");
  }

  private async restoreSnapshot(id: string, codeVersion: string): Promise<void> {
    const dest = this.backupDir(id, codeVersion);
    try {
      await readFile(join(dest, "COMPLETE"), "utf8");
    } catch {
      return;
    }
    const manifest = JSON.parse(await readFile(join(dest, "manifest.json"), "utf8")) as {
      data_version: number | null;
    };
    const dataDir = this.pluginDataDir(id);
    await mkdir(dataDir, { recursive: true });
    const liveOutbound = await readFile(join(dataDir, "outbound.json"), "utf8")
      .then((text) => JSON.parse(text) as { messages?: Array<{ id: string; status: string }> })
      .catch(() => null);
    for (const name of await readdir(dataDir)) {
      if (name === ".backups") {
        continue;
      }
      await rm(join(dataDir, name), { recursive: true, force: true });
    }
    const tree = join(dest, "tree");
    for (const name of await readdir(tree).catch(() => [] as string[])) {
      await cp(join(tree, name), join(dataDir, name), { recursive: true });
    }
    if (liveOutbound) {
      const snap = await readFile(join(dataDir, "outbound.json"), "utf8")
        .then((text) => JSON.parse(text) as { messages?: Array<{ id: string; status: string }> })
        .catch(() => ({ messages: [] as Array<{ id: string; status: string }> }));
      const merged = new Map<string, { id: string; status: string }>();
      for (const message of snap.messages ?? []) {
        merged.set(message.id, message);
      }
      for (const message of liveOutbound.messages ?? []) {
        const previous = merged.get(message.id);
        if (message.status === "sent" || !previous) {
          merged.set(message.id, message);
        }
      }
      await writeJson(join(dataDir, "outbound.json"), { messages: [...merged.values()] });
    }
    if (manifest.data_version === null) {
      this.versions.delete(id);
    } else {
      this.versions.set(id, manifest.data_version, this.now().toISOString());
    }
  }

  private async restoreOpenSnapshots(): Promise<void> {
    const names = await readdir(join(this.pluginDir, "journal")).catch(() => [] as string[]);
    for (const name of names) {
      if (!name.endsWith(".json")) {
        continue;
      }
      const journal = await this.readJournal(decodeURIComponent(name.slice(0, -5)));
      if (!journal || journal.phase === "staged" || journal.phase === "done") {
        continue;
      }
      await this.restoreSnapshot(journal.plugin_id, journal.from_version ?? journal.to_version);
      journal.phase = "staged";
      await this.writeJournal(journal);
    }
  }

  private async deleteIncompleteSnapshot(id: string): Promise<void> {
    const root = join(this.pluginDataDir(id), ".backups");
    for (const name of await readdir(root).catch(() => [] as string[])) {
      const complete = join(root, name, "COMPLETE");
      const exists = await readFile(complete, "utf8").then(() => true).catch(() => false);
      if (!exists) {
        await rm(join(root, name), { recursive: true, force: true });
      }
    }
  }

  private async manifestOf(id: string, entry: PluginEntry, version: string): Promise<Manifest | null> {
    const directory = entry.source.mode === "link" && entry.source.path
      ? entry.source.path
      : this.versionDir(id, version);
    return readManifest(directory).catch(() => null);
  }

  private async pointCurrent(id: string, version: string): Promise<void> {
    const root = this.pluginCodeDir(id);
    await mkdir(root, { recursive: true });
    await writeJson(join(root, "current.json"), { version });
    const link = join(root, "current");
    await unlink(link).catch(() => undefined);
    if (process.platform !== "win32") {
      await symlink(version, link).catch(async () => {
        const stat = await lstat(link).catch(() => null);
        if (stat?.isSymbolicLink() && await readlink(link) === version) {
          return;
        }
        throw new PluginError("current_link", `cannot point current at ${version}`);
      });
    }
  }

  private async pathExists(file: string): Promise<boolean> {
    return lstat(file).then(() => true).catch(() => false);
  }

  /** Copy into place without deleting the only copy of the running version first. */
  private async stageCopy(source: string, versionDir: string, keepPrevious: boolean): Promise<void> {
    const incoming = `${versionDir}.incoming`;
    const previous = `${versionDir}.previous`;
    await rm(incoming, { recursive: true, force: true });
    await mkdir(dirname(versionDir), { recursive: true });
    await cp(source, incoming, { recursive: true });
    if (await this.pathExists(versionDir)) {
      if (keepPrevious && !(await this.pathExists(previous))) {
        await rename(versionDir, previous);
      } else {
        await rm(versionDir, { recursive: true, force: true });
      }
    }
    await rename(incoming, versionDir);
  }

  /** Drop a staged copy. A same-version reinstall restores the files it moved aside. */
  private async discardPendingCopy(id: string, entry: PluginEntry): Promise<void> {
    const pending = entry.pending;
    if (!pending?.to) {
      return;
    }
    const versionDir = this.versionDir(id, pending.to);
    const previous = `${versionDir}.previous`;
    if (pending.previous_source?.mode === "link") {
      await rm(versionDir, { recursive: true, force: true });
      await rm(previous, { recursive: true, force: true });
    } else if (pending.to === entry.version && await this.pathExists(previous)) {
      await rm(versionDir, { recursive: true, force: true });
      await rename(previous, versionDir);
    } else if (pending.to !== entry.version) {
      await rm(versionDir, { recursive: true, force: true });
      await rm(previous, { recursive: true, force: true });
    }
    if (pending.previous_source) {
      entry.source = pending.previous_source;
    }
  }

  private async withCommit<T>(work: () => Promise<T>): Promise<T> {
    const lock = await this.acquireCommit();
    try {
      return await work();
    } finally {
      await lock.release();
    }
  }

  private async acquireCommit(): Promise<HeldLock> {
    const key = lockKey(this.pluginDir, "commit");
    const started = Date.now();
    for (;;) {
      try {
        return await acquireLock(key, "commit");
      } catch (error) {
        if (!(error instanceof Error) || error.name !== "LockHeldError") {
          throw error;
        }
        if (Date.now() - started > 30_000) {
          throw new PluginError("commit_busy", "插件状态正在提交，请重试");
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
  }

  private lookup(
    state: StateFile,
    id: string,
    extraAliases: readonly string[] = [],
    includeUninstalled = false,
  ): { id: string; entry: PluginEntry } | null {
    const usable = (entry: PluginEntry) => includeUninstalled || !entry.uninstalled;
    const direct = state.plugins[id];
    if (direct && usable(direct)) {
      return { id, entry: direct };
    }
    for (const [key, entry] of Object.entries(state.plugins)) {
      if (!usable(entry)) {
        continue;
      }
      if (identitiesOverlap({ id: key, aliases: entry.aliases }, { id, aliases: extraAliases })) {
        return { id: key, entry };
      }
    }
    return null;
  }

  /** Data version follows the current npm name; leftover rows under old names are renamed. */
  private recordedDataVersion(manifest: Manifest): number | null {
    for (const key of identityKeys({ id: manifest.id, aliases: manifest.aliases })) {
      const value = this.versions.get(key);
      if (value === null) {
        continue;
      }
      if (key !== manifest.id) {
        this.versions.rename(key, manifest.id, this.now().toISOString());
      }
      return this.versions.get(manifest.id) ?? value;
    }
    return null;
  }

  private require(state: StateFile, id: string): PluginEntry {
    return this.requireKey(state, id).entry;
  }

  private requireKey(state: StateFile, id: string): { id: string; entry: PluginEntry } {
    const found = this.lookup(state, id);
    if (!found) {
      throw new PluginError("not_found", `plugin ${id} is not installed`);
    }
    return found;
  }

  private installationsCount(id: string, entry: PluginEntry): number {
    if (!this.installations) {
      return 0;
    }
    return identityKeys({ id, aliases: entry.aliases }).reduce(
      (sum, key) => sum + (this.installations?.(key) ?? 0),
      0,
    );
  }

  private async hasEntry(id: string): Promise<boolean> {
    return Boolean(this.lookup(await this.readState(), id));
  }

  private rememberDataIds(state: StateFile): void {
    this.dataIds.clear();
    for (const [id, entry] of Object.entries(state.plugins)) {
      const dataId = entry.data_id ?? id;
      this.dataIds.set(id, dataId);
      for (const alias of entry.aliases ?? []) {
        this.dataIds.set(alias, dataId);
      }
    }
  }

  private async resolveDataId(manifest: Manifest): Promise<string | undefined> {
    for (const key of identityKeys({ id: manifest.id, aliases: manifest.aliases })) {
      if (await directoryExists(join(this.dataRoot, encodePluginId(key)))) {
        return key === manifest.id ? undefined : key;
      }
    }
    return undefined;
  }

  private async rekeyIfRenamed(state: StateFile, manifest: Manifest): Promise<void> {
    const found = this.lookup(state, manifest.id, manifest.aliases, true);
    if (!found || found.id === manifest.id) {
      if (found) {
        found.entry.aliases = uniqueStrings([...(found.entry.aliases ?? []), ...(manifest.aliases ?? [])]);
      }
      return;
    }
    const from = found.id;
    const to = manifest.id;
    const entry = found.entry;
    const fromCode = this.pluginCodeDir(from);
    const toCode = this.pluginCodeDir(to);
    if (await directoryExists(fromCode) && !(await directoryExists(toCode))) {
      await mkdir(dirname(toCode), { recursive: true });
      await rename(fromCode, toCode);
    }
    const fromJournal = this.journalPath(from);
    const toJournal = this.journalPath(to);
    if (await this.pathExists(fromJournal) && !(await this.pathExists(toJournal))) {
      await mkdir(dirname(toJournal), { recursive: true });
      const journal = await this.readJournal(from);
      if (journal) {
        journal.plugin_id = to;
        await this.writeJournal(journal);
        await this.removeJournal(from);
      }
    }
    entry.data_id = entry.data_id ?? from;
    entry.aliases = uniqueStrings([from, ...(entry.aliases ?? []), ...(manifest.aliases ?? [])]).filter((key) => key !== to);
    this.versions.rename(from, to, this.now().toISOString());
    this.boot.recent = this.boot.recent.map((item) => item.id === from ? { ...item, id: to } : item);
    this.boot.loading = this.boot.loading === from ? to : this.boot.loading;
    this.boot.stuck = this.boot.stuck === from ? to : this.boot.stuck;
    delete state.plugins[from];
    state.plugins[to] = entry;
    this.rememberDataIds(state);
    await this.writeState(state);
    await this.writeBoot(this.boot);
  }

  private async migrateLegacyLayout(): Promise<void> {
    await this.finishMarketTransactions();
    const names = await readdir(this.pluginDir).catch(() => [] as string[]);
    for (const name of names) {
      if (!/^market-[0-9a-f]{24}$/u.test(name)) continue;
      await this.adoptMarketDirectory(join(this.pluginDir, name));
    }
  }

  private async finishMarketTransactions(): Promise<void> {
    const names = await readdir(this.pluginDir).catch(() => [] as string[]);
    for (const name of names) {
      if (!name.startsWith(".regenic-market-transaction-") || !name.endsWith(".json")) continue;
      const transactionPath = join(this.pluginDir, name);
      const raw = JSON.parse(await readFile(transactionPath, "utf8")) as { to_version?: string };
      const stage = join(this.pluginDir, name.replace(".regenic-market-transaction-", ".regenic-market-stage-").replace(/\.json$/u, ""));
      const stagedVersion = await packageVersion(stage);
      if (stagedVersion && stagedVersion === raw.to_version) {
        await this.adoptMarketDirectory(stage);
      } else {
        await rm(stage, { recursive: true, force: true });
      }
      await rm(transactionPath, { force: true });
    }
    for (const name of await readdir(this.pluginDir).catch(() => [] as string[])) {
      if (name.startsWith(".regenic-market-stage-")) {
        await rm(join(this.pluginDir, name), { recursive: true, force: true });
      }
    }
  }

  private async adoptMarketDirectory(directory: string, extra: { pendingTo?: string } = {}): Promise<void> {
    const manifest = await readManifest(directory).catch(() => null);
    if (!manifest) return;
    const statusPath = join(directory, ".regenic-legacy.json");
    const status = await readFile(statusPath, "utf8")
      .then((text) => JSON.parse(text) as { status?: string; to_version?: string })
      .catch(() => null);
    const pendingTo = extra.pendingTo ?? (status?.status === "update_pending" || status?.status === "rollback_pending" ? status.to_version : undefined);
    const stagedPath = join(directory, "staged");
    if (pendingTo && await directoryExists(stagedPath)) {
      const stagedDest = this.versionDir(manifest.id, pendingTo);
      if (!(await directoryExists(stagedDest))) {
        await mkdir(dirname(stagedDest), { recursive: true });
        await rename(stagedPath, stagedDest);
      } else {
        await rm(stagedPath, { recursive: true, force: true });
      }
    }
    const versionDir = this.versionDir(manifest.id, manifest.version);
    if (!(await directoryExists(versionDir))) {
      await mkdir(dirname(versionDir), { recursive: true });
      await rename(directory, versionDir);
    } else {
      await rm(directory, { recursive: true, force: true });
    }
    const state = await this.readState();
    const existing = state.plugins[manifest.id];
    const entry: PluginEntry = existing ?? {
      version: manifest.version,
      enabled: true,
      kind: manifest.kind,
      source: { type: "npm", mode: "copy" },
      installed_at: this.now().toISOString(),
      data_version: manifest.dataVersion,
      rollback: manifest.rollback,
      connector_types: manifest.connectorTypes,
    };
    if (status?.status === "uninstall_pending") {
      entry.pending = { action: "uninstall", restart: "restart_kernel" };
      this.deferredPending.add(manifest.id);
    } else if (pendingTo && pendingTo !== entry.version) {
      entry.pending = { action: "update", to: pendingTo, restart: "restart_kernel" };
      entry.version = manifest.version;
      this.deferredPending.add(manifest.id);
    } else if (!existing) {
      entry.version = manifest.version;
    }
    state.plugins[manifest.id] = entry;
    await this.writeState(state);
    await this.pointCurrent(manifest.id, entry.version);
  }

  /** Old uninstalls kept a directory link as "uninstalled". Those rows are not installs. */
  private async dropUninstalledDirectoryLinks(): Promise<void> {
    const state = await this.readState();
    let changed = false;
    for (const [id, entry] of Object.entries(state.plugins)) {
      if (entry.uninstalled && directoryLink(entry)) {
        delete state.plugins[id];
        changed = true;
      }
    }
    if (changed) await this.writeState(state);
  }

  private async finishPendingUninstalls(state: StateFile): Promise<void> {
    for (const [id, entry] of Object.entries(state.plugins)) {
      if (entry.pending?.action !== "uninstall") continue;
      await rm(this.pluginCodeDir(id), { recursive: true, force: true });
      entry.uninstalled = true;
      entry.enabled = false;
      entry.status = "已卸载但保留数据";
      delete entry.pending;
    }
    await this.writeState(state);
  }

  private claimConnectorTypes(state: StateFile): void {
    const owner = new Map<string, string>();
    for (const id of Object.keys(state.plugins).sort()) {
      const entry = state.plugins[id];
      if (!entry.enabled || entry.uninstalled) continue;
      for (const type of entry.instance_types ?? entry.connector_types ?? []) {
        const first = owner.get(type);
        if (first) {
          entry.enabled = false;
          entry.status = `类型 ${type} 已由 ${first} 注册`;
        } else {
          owner.set(type, id);
        }
      }
    }
  }

  private pluginCodeDir(id: string): string {
    return join(this.pluginDir, encodePluginId(id));
  }

  private versionDir(id: string, version: string): string {
    return join(this.pluginCodeDir(id), version);
  }

  private pluginDataDir(id: string): string {
    return join(this.dataRoot, encodePluginId(this.dataIds.get(id) ?? id));
  }

  private backupDir(id: string, version: string): string {
    return join(this.pluginDataDir(id), ".backups", version);
  }

  private async readState(): Promise<StateFile> {
    const state = await readJson<StateFile>(join(this.pluginDir, "state.json"), { plugins: {} });
    this.rememberDataIds(state);
    return state;
  }

  private async writeState(state: StateFile): Promise<void> {
    this.rememberDataIds(state);
    await writeJson(join(this.pluginDir, "state.json"), state);
  }

  private async readBoot(): Promise<BootFile> {
    return readJson<BootFile>(join(this.pluginDir, "boot.json"), EMPTY_BOOT());
  }

  private async writeBoot(boot: BootFile): Promise<void> {
    this.boot = boot;
    await writeJson(join(this.pluginDir, "boot.json"), boot);
  }

  private journalPath(id: string): string {
    return join(this.pluginDir, "journal", `${encodeURIComponent(id)}.json`);
  }

  private async readJournal(id: string): Promise<Journal | null> {
    return readFile(this.journalPath(id), "utf8").then((text) => JSON.parse(text) as Journal).catch(() => null);
  }

  private async writeJournal(journal: Journal): Promise<void> {
    await mkdir(join(this.pluginDir, "journal"), { recursive: true });
    await writeJson(this.journalPath(journal.plugin_id), journal);
  }

  private async removeJournal(id: string): Promise<void> {
    await rm(this.journalPath(id), { force: true });
  }
}

function effectiveRestart(kind: string, declared?: string): string {
  const rank: Record<string, number> = { none: 0, refresh_window: 1, restart_kernel: 2 };
  const fallback = kind === "app" || kind === "theme" || kind === "language" ? "none" : "restart_kernel";
  if (!declared || (rank[declared] ?? 0) <= (rank[fallback] ?? 0)) {
    return fallback;
  }
  return declared;
}

function compareVersion(left: string, right: string): number {
  const core = (value: string) => value.split("+")[0].split("-")[0].split(".").map((part) => {
    const numeric = Number(part);
    return Number.isFinite(numeric) ? numeric : 0;
  });
  const a = core(left);
  const b = core(right);
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) return diff;
  }
  const aPre = left.split("+")[0].includes("-");
  const bPre = right.split("+")[0].includes("-");
  if (aPre !== bPre) return aPre ? -1 : 1;
  return 0;
}

async function containsNativeModule(directory: string): Promise<boolean> {
  const pending = [directory];
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current) {
      continue;
    }
    for (const name of await readdir(current).catch(() => [] as string[])) {
      if (name === "node_modules" || name === ".git") {
        continue;
      }
      const full = join(current, name);
      const stat = await lstat(full).catch(() => null);
      if (!stat || stat.isSymbolicLink()) {
        continue;
      }
      if (stat.isDirectory()) {
        pending.push(full);
      } else if (name.endsWith(".node")) {
        return true;
      }
    }
  }
  return false;
}

function directoryLink(entry: PluginEntry): boolean {
  return entry.source.type === "directory" && entry.source.mode === "link";
}

async function directoryExists(directory: string): Promise<boolean> {
  const stat = await lstat(directory).catch(() => null);
  return Boolean(stat && !stat.isSymbolicLink() && stat.isDirectory());
}

async function packageVersion(directory: string): Promise<string | null> {
  try {
    const manifest = JSON.parse(await readFile(join(directory, "package.json"), "utf8")) as { version?: string };
    return typeof manifest.version === "string" ? manifest.version : null;
  } catch {
    return null;
  }
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.map((item) => item.trim()).filter(Boolean))];
}
