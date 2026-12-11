import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { forwardExtensionRequest } from "./app-access";
import { encodePluginId, managedAppDirectoriesSync } from "./layout";

export type AppHostStatus = "starting" | "ready" | "unavailable";

export interface AppHostManifest {
  id: string;
  name: string;
  protocol: string;
  start: { command: string; args?: string[] };
  subscribe?: string[];
  pages?: Array<{ id: string; nav_label: string; nav_labels?: unknown; path: string }>;
  summaries?: Array<{ slot: string; path: string }>;
}

export interface AppHostApp {
  id: string;
  name: string;
  status: AppHostStatus;
  reason?: string;
  protocol: string;
  port: number;
  page_secret: string;
  directory: string;
  managed: boolean;
  subscribe: string[];
  pages: NonNullable<AppHostManifest["pages"]>;
  summaries: NonNullable<AppHostManifest["summaries"]>;
}

export interface AppHostOptions {
  pluginDir: string;
  dataRoot: string;
  origin: string;
  nodeBinary: string;
  extraDirectories?: string[];
  onRegister?: (app: { id: string; subscribe: string[]; token: string }) => void;
  onRetire?: (id: string) => void;
  onChange?: () => void;
  /** npm plugin id, once its page process is answering /health. */
  onReady?: (pluginId: string) => void;
  /** npm plugin id, once its page process has given up restarting. */
  onFailed?: (pluginId: string) => void;
}

interface RunningApp {
  manifest: AppHostManifest;
  pluginId?: string;
  /** Set when this process was started for an uncommitted app update. */
  updateToken: string | null;
  directory: string;
  port: number;
  token: string;
  pageSecret: string;
  dataDir: string;
  child: ChildProcess | null;
  status: AppHostStatus;
  reason?: string;
  failures: number;
  managed: boolean;
}

/** Protocol versions are `major` or `major.minor`. This host speaks major 1. */
export function appProtocolSupported(protocol: unknown): boolean {
  if (typeof protocol !== "string") return false;
  const match = /^(\d+)(?:\.\d+)?$/.exec(protocol.trim());
  return match?.[1] === "1";
}

/** A page or summary path may only resolve on the app's own loopback origin. */
export function appLoopbackUrl(port: number, path: string, query?: string): string | null {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//") || path.includes("\\")) return null;
  let url: URL;
  try {
    url = new URL(path, `http://127.0.0.1:${port}`);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.port !== String(port)) return null;
  if (query) {
    for (const [key, value] of new URLSearchParams(query)) {
      if (key === "theme" || key === "locale") continue;
      url.searchParams.append(key, value);
    }
  }
  return url.toString();
}

/**
 * Starts `app` plugins as loopback processes. The kernel owns this in local
 * mode; the desktop host is only a fallback when the kernel does not host.
 */
export class AppProcessHost {
  private readonly apps = new Map<string, RunningApp>();
  private chain: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(private readonly options: AppHostOptions) {}

  list(): AppHostApp[] {
    return [...this.apps.values()].map((app) => snapshot(app));
  }

  get(id: string): AppHostApp | null {
    const app = this.apps.get(id);
    return app ? snapshot(app) : null;
  }

  sync(): Promise<void> {
    const run = this.chain.then(async () => {
      if (this.stopped) return;
      await this.reconcile();
    });
    this.chain = run.then(() => undefined, () => undefined);
    return run;
  }

  stop(): Promise<void> {
    this.stopped = true;
    const run = this.chain.then(async () => {
      await Promise.all([...this.apps.values()].map((app) => this.retire(app)));
      this.apps.clear();
      this.options.onChange?.();
    });
    this.chain = run.then(() => undefined, () => undefined);
    return run;
  }

  private async reconcile(): Promise<void> {
    const wanted = new Map<string, { directory: string; managed: boolean; pluginId?: string; dataId?: string }>();
    for (const app of managedAppDirectoriesSync(this.options.pluginDir)) {
      wanted.set(app.directory, {
        directory: app.directory,
        managed: true,
        pluginId: app.id,
        dataId: app.dataId,
      });
    }
    for (const directory of this.options.extraDirectories ?? []) {
      if (!existsSync(directory)) continue;
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          wanted.set(join(directory, entry.name), {
            directory: join(directory, entry.name),
            managed: false,
          });
        }
      }
    }
    for (const [id, app] of this.apps) {
      if (wanted.has(app.directory)) continue;
      await this.retire(app);
      this.apps.delete(id);
    }
    const starting: Array<Promise<void>> = [];
    for (const candidate of wanted.values()) {
      const manifest = readExtensionManifest(candidate.directory);
      if (!manifest) continue;
      const existing = this.apps.get(manifest.id);
      const pendingToken = candidate.pluginId
        ? pendingUpdateToken(this.options.pluginDir, candidate.pluginId)
        : null;
      if (existing?.directory === candidate.directory) {
        // A link or same-version copy keeps the directory, so the old process
        // would never report ready and the update would stay uncommitted.
        if (!pendingToken || existing.updateToken === pendingToken) continue;
        await this.retire(existing);
        this.apps.delete(manifest.id);
      } else if (existing) {
        continue;
      }
      if (!appProtocolSupported(manifest.protocol)) {
        this.apps.set(manifest.id, failed(manifest, candidate.directory, "extension.reason.protocol", candidate.managed));
        if (candidate.pluginId) this.options.onFailed?.(candidate.pluginId);
        continue;
      }
      if (!manifest.name || !Array.isArray(manifest.subscribe) || manifest.subscribe.length === 0) {
        this.apps.set(manifest.id, failed(manifest, candidate.directory, "extension.reason.manifest", candidate.managed));
        if (candidate.pluginId) this.options.onFailed?.(candidate.pluginId);
        continue;
      }
      const port = await freePort();
      const dataDir = join(
        this.options.dataRoot,
        encodePluginId(candidate.dataId ?? candidate.pluginId ?? manifest.id),
      );
      mkdirSync(dataDir, { recursive: true });
      const app: RunningApp = {
        manifest,
        pluginId: candidate.pluginId,
        updateToken: pendingToken,
        directory: candidate.directory,
        port,
        token: randomBytes(32).toString("base64url"),
        pageSecret: randomBytes(32).toString("base64url"),
        dataDir,
        child: null,
        status: "starting",
        failures: 0,
        managed: candidate.managed,
      };
      this.apps.set(manifest.id, app);
      this.options.onRegister?.({
        id: manifest.id,
        subscribe: manifest.subscribe ?? [],
        token: app.token,
      });
      starting.push(this.startProcess(app));
    }
    await Promise.all(starting);
    this.options.onChange?.();
  }

  private startProcess(app: RunningApp): Promise<void> {
    if (this.stopped || app.port === 0) return Promise.resolve();
    const command = app.manifest.start.command === "node"
      ? this.options.nodeBinary
      : app.manifest.start.command;
    const child = spawn(command, app.manifest.start.args ?? [], {
      cwd: app.directory,
      env: {
        ...process.env,
        REGENIC_EXTENSION_ID: app.manifest.id,
        REGENIC_API_ORIGIN: this.options.origin,
        REGENIC_EXTENSION_TOKEN: app.token,
        REGENIC_EXTENSION_PAGE_SECRET: app.pageSecret,
        PORT: String(app.port),
        REGENIC_EXTENSION_DATA_DIR: app.dataDir,
      },
      stdio: "ignore",
    });
    app.child = child;
    app.status = "starting";
    app.reason = undefined;
    this.options.onChange?.();
    const ready = this.waitUntilHealthy(app);
    child.on("error", (error: NodeJS.ErrnoException) => {
      if (app.child === child) app.child = null;
      if (error.code === "ESRCH") return;
      app.status = "unavailable";
      app.reason = "extension.reason.spawn";
      this.options.onChange?.();
      this.giveUp(app);
    });
    child.on("exit", () => {
      if (app.child === child) app.child = null;
      if (this.stopped || !this.apps.has(app.manifest.id) || app.status === "unavailable") {
        this.options.onChange?.();
        return;
      }
      app.failures += 1;
      if (app.failures >= 5) {
        app.status = "unavailable";
        app.reason ??= "extension.reason.restart";
        this.options.onChange?.();
        this.giveUp(app);
        return;
      }
      const delay = Math.min(30_000, 1000 * 2 ** (app.failures - 1));
      setTimeout(() => {
        if (
          this.apps.get(app.manifest.id) === app
          && !this.stopped
          && !app.child
          && app.status !== "unavailable"
        ) this.startProcess(app);
      }, delay);
    });
    return ready;
  }

  private async waitUntilHealthy(app: RunningApp): Promise<void> {
    const child = app.child;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      if (this.stopped || app.child !== child || child == null) return;
      const url = appLoopbackUrl(app.port, "/health");
      const response = url
        ? await forwardExtensionRequest(url, {
          pluginId: app.manifest.id,
          targetPluginId: app.manifest.id,
          extensionProtocol: app.manifest.protocol,
          pageSecret: app.pageSecret,
        }).catch(() => null)
        : null;
      if (response?.status === 200) {
        app.status = "ready";
        app.failures = 0;
        this.options.onChange?.();
        if (app.pluginId) this.options.onReady?.(app.pluginId);
        return;
      }
      await delay(250);
    }
    if (this.stopped || child == null || app.child !== child) return;
    app.reason = "extension.reason.health";
    child.kill();
  }

  private giveUp(app: RunningApp): void {
    if (app.pluginId) this.options.onFailed?.(app.pluginId);
  }

  private async retire(app: RunningApp): Promise<void> {
    this.options.onRetire?.(app.manifest.id);
    app.status = "unavailable";
    app.child?.kill();
    app.child = null;
  }
}

/** Identifies an app update that is on disk but not committed yet. Null once it is loaded. */
function pendingUpdateToken(pluginDir: string, pluginId: string): string | null {
  const file = join(pluginDir, "journal", `${encodeURIComponent(pluginId)}.json`);
  try {
    const journal = JSON.parse(readFileSync(file, "utf8")) as { phase?: string; to_version?: string };
    if (journal.phase !== "migrated") return null;
    return `${journal.to_version ?? ""}:${statSync(file).mtimeMs}`;
  } catch {
    return null;
  }
}

function snapshot(app: RunningApp): AppHostApp {
  return {
    id: app.manifest.id,
    name: app.manifest.name,
    status: app.status,
    reason: app.reason,
    protocol: app.manifest.protocol,
    port: app.port,
    page_secret: app.pageSecret,
    directory: app.directory,
    managed: app.managed,
    subscribe: app.manifest.subscribe ?? [],
    pages: app.manifest.pages ?? [],
    summaries: app.manifest.summaries ?? [],
  };
}

function failed(
  manifest: AppHostManifest,
  directory: string,
  reason: string,
  managed: boolean,
): RunningApp {
  return {
    managed,
    manifest,
    directory,
    port: 0,
    token: "",
    pageSecret: "",
    dataDir: "",
    child: null,
    status: "unavailable",
    reason,
    failures: 0,
    updateToken: null,
  };
}

function readExtensionManifest(directory: string): AppHostManifest | null {
  const path = join(directory, "regenic-extension.json");
  if (!existsSync(path)) return null;
  try {
    const manifest = JSON.parse(readFileSync(path, "utf8")) as AppHostManifest;
    if (!manifest.id || !manifest.start?.command) return null;
    return manifest;
  } catch {
    return null;
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
