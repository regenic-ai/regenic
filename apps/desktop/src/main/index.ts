import { attachPluginKernelControl, pluginApplyBlocksKernelRestart } from "./plugin-kernel-control";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

function shieldLegacyPlugins(env: NodeJS.ProcessEnv): void {
  const sources = [
    ...(env.REGENIC_PLUGIN_SOURCE_DIRS ?? "").split(delimiter),
    env.REGENIC_CHANNEL_PLUGIN,
    env.REGENIC_CRM_CONNECTOR,
  ].map((item) => item?.trim()).filter((item): item is string => Boolean(item) && isAbsolute(item!));
  if (sources.length > 0) {
    env.REGENIC_PLUGIN_SOURCE_DIRS = [...new Set(sources)].join(delimiter);
  }
  env.REGENIC_LEGACY_PLUGINS = "off";
  delete env.REGENIC_CHANNEL_PLUGIN;
  delete env.REGENIC_CRM_CONNECTOR;
  delete env.REGENIC_EXTENSION_DIR;
}

shieldLegacyPlugins(process.env);
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  safeStorage,
  session,
  shell,
  Tray,
} from "electron";
import {
  assertDataDirectoryAction,
  equalPath,
  inspectDataDirectory,
  isRemoteOrRemovablePath,
  kernelDatabaseMatches,
  materializeDataRoot,
  resolveDataPaths,
  storeLayoutSplit,
  storePaths,
  wipeStorePayload,
  type DataDirectoryAction,
  type ResolvedDataPaths,
} from "./data-directory";
import { openDownloadName } from "./download-name";
import { openTerminalScript } from "./open-terminal";
import {
  extensionNodeBinary,
  extensionSummary,
  hideExtension,
  installExtensionHost,
  listExtensions,
  noteKernelLost,
  noteKernelReady,
  openExtensionRecord,
  rememberExtensionOutgoing,
  publishExtensionTheme,
  removeExtension,
  setExtensionBounds,
  showExtension,
  stopExtensionHost,
  syncManagedExtensions,
} from "./extension-host";
import {
  applyStoreRelocation,
  inspectSourceRetention,
  prepareDestinationStore,
  readStoreRelocation,
  reclaimStoreIfRelocated,
  sealSourceStore,
} from "./store-identity";
import {
  acquireStoreLock,
  inspectStoreLock,
  noteStoreLockSidecar,
  releaseStoreLock,
  storeLockHeldByOther,
} from "./store-lock";
import appIconIco from "../brand/app-icon.ico?asset";
import appIconPng from "../brand/app-icon.png?asset";
import appIconWinPng from "../brand/app-icon-win.png?asset";
import trayPng from "../brand/tray-mark.png?asset";
import { editContextRoles } from "./edit-menu";
import { collectHostStats, listenPid, resetHostStatCache } from "./host-stats";
import { reapLeftoverKernel } from "./kernel-reap";
import { formatBytes, portFromHttpOrigin } from "../shared/host-watch";
import { waitForPersonalKernel } from "../shared/kernel-ready";
import {
  sidecarRestartDelayMs,
  SIDECAR_STABLE_MS,
} from "./sidecar-lifecycle";
import { probeKernelAppHost, probeKernelAuthority, probeKernelDatabase, probeKernelMode, probeKernelSqlite } from "./kernel-probe";
import {
  closeLocalAppPlugins,
  installLocalAppPlugin,
  installLocalAppPlugins,
  listLocalAppPlugins,
  localAppPluginsOpen,
  openLocalAppPlugins,
  purgeUninstalledAppData,
  rollbackLocalAppPlugin,
  setLocalAppPluginEnabled,
  uninstallLocalAppPlugin,
} from "./local-app-plugins";
import { isMessageKey, translate } from "../shared/messages.ts";
import { parseLocale, preferredLocale } from "../shared/locale.ts";
import {
  LOCAL_KERNEL_ORIGIN,
  loadDesktopPreference,
  setHostLanguage,
  loadKernelPreference,
  loadSavedPersonalApiKey,
  parseKernelOrigin,
  saveDataRootPreference,
  saveKernelPreference,
  saveLocalePreference,
  savePreviousDataRootPreference,
  saveDesktopPreference,
  type KernelPreference,
} from "./kernel-settings";
import { connectCustomKernel, kernelOriginIsLoopback } from "./kernel-connect";
import {
  databaseEnvironment,
  postgresConnection,
  startDatabaseRuntime,
  switchDatabase,
  testPostgresConnection,
  type DatabasePreference,
} from "./database-settings";
import type { DatabaseSettingsInput, DatabaseSettingsResult } from "../shared/database-settings";
import { personalApiRequestHeaders } from "./personal-api-key";
import {
  attachConsolePresenceWindow,
  createConversationPresence,
} from "./conversation-presence";
import { SemanticRuntime } from "./semantic-runtime";
import { applySemanticPermission } from "./semantic-permissions";
import { currentEmbeddingHardware } from "./embedding-launch";
import {
  semanticAction,
  semanticLaunchSettings,
  semanticVisualPreference,
} from "../shared/semantic-runtime";

const TRAY_SIZE = { width: 360, height: 480 };
const DEFAULT_PORT = Number(process.env.REGENIC_DESKTOP_API_PORT ?? 4370);

let mainWindow: BrowserWindow | null = null;
let trayWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let sidecar: ChildProcess | null = null;
let sidecarRestartArmed = false;
let sidecarRestartAttempt = 0;
let sidecarRestartTimer: ReturnType<typeof setTimeout> | null = null;
let sidecarStableTimer: ReturnType<typeof setTimeout> | null = null;
let lastOwnedSidecarPid: number | null = null;
let ownedStoreRoot: string | null = null;
let apiOrigin = `http://127.0.0.1:${DEFAULT_PORT}`;
let personalApiKey: string | null = null;
let quitting = false;
let lastInboxCount: number | null = null;
let semanticRuntime: SemanticRuntime | undefined;
let semanticJob: Promise<void> | undefined;
let semanticActionError: string | undefined;
let kernelMutation = false;

async function mutateKernel<T>(run: () => Promise<T>): Promise<T> {
  if (kernelMutation || semanticJob) throw new Error("semantic.busy");
  kernelMutation = true;
  try { return await run(); } finally { kernelMutation = false; }
}

function managedSemantic(): SemanticRuntime {
  return semanticRuntime ??= new SemanticRuntime({
    root: join(app.getPath("userData"), "semantic-runtime"),
    assets: join(__dirname, "embedding"),
    visualEnabled: () => loadDesktopPreference(settingsFile()).semanticVisualEnabled === true,
    launchSettings: () => loadDesktopPreference(settingsFile()).semanticLaunchSettings!,
  });
}

function reportSemanticStartupError(error: unknown): void {
  console.error("[semantic] startup failed", error instanceof Error ? error.message : "semantic.startFailed");
}

function semanticView() {
  const preference = loadDesktopPreference(settingsFile());
  const hardware = currentEmbeddingHardware();
  const sqlite = preference.database?.driver !== "postgres";
  return {
    ...managedSemantic().view(
      preference.semanticEnabled === true && sqlite,
      !kernelMutation && preference.mode === "local" && sqlite &&
        (sidecar !== null || Boolean(semanticActionError)),
    ),
    ...(!sqlite && preference.mode === "local" ? { managementHint: "sqlite_only" as const } : {}),
    visualEnabled: preference.semanticVisualEnabled === true,
    launchSettings: preference.semanticLaunchSettings,
    maxThreads: Math.max(1, Math.floor(hardware.cpus)),
    canUseMps: hardware.platform === "darwin" && hardware.arch === "arm64",
    ...(semanticActionError ? { error: semanticActionError } : {}),
    busy: Boolean(semanticJob),
  };
}

async function changeSemantic(
  action: "install" | "start" | "stop",
  visualEnabled?: boolean,
  launchSettings?: ReturnType<typeof semanticLaunchSettings>,
): Promise<void> {
  if (semanticJob) throw new Error("semantic.busy");
  if (!semanticView().canManage) throw new Error("semantic.localOnly");
  semanticActionError = undefined;
  const run = async () => {
    if (action !== "stop" && (visualEnabled !== undefined || launchSettings !== undefined)) {
      await saveSemanticStartupSettings(visualEnabled, launchSettings);
    }
    if (action === "install") { await managedSemantic().install(); return; }
    if (action === "start") await managedSemantic().start();
    const current = loadDesktopPreference(settingsFile());
    saveDesktopPreference(settingsFile(), { ...current, semanticEnabled: action === "start" });
    await stopOwnedSidecarAndWait();
    releaseOwnedStoreLock();
    await startLocalKernel({ forceSpawn: true });
    if (action === "stop") await managedSemantic().stop();
    broadcastOrigin();
  };
  semanticJob = run().catch((error: unknown) => {
    semanticActionError = error instanceof Error && error.message.startsWith("semantic.") ? error.message : "semantic.kernelFailed";
    console.error("[semantic]", semanticActionError);
  }).finally(() => { semanticJob = undefined; });
}

async function assertPluginApplyIdle(): Promise<void> {
  const directory = join(currentDataPaths().dataRoot, "plugins");
  if (await pluginApplyBlocksKernelRestart(directory)) throw new Error("semantic.pluginApply");
}

async function saveSemanticStartupSettings(visualEnabled?: boolean, launchSettings?: ReturnType<typeof semanticLaunchSettings>): Promise<void> {
  const preference = loadDesktopPreference(settingsFile());
  const visual = visualEnabled ?? preference.semanticVisualEnabled === true;
  const launchChanged = launchSettings !== undefined &&
    JSON.stringify(launchSettings) !== JSON.stringify(preference.semanticLaunchSettings);
  const running = managedSemantic().endpoint() !== undefined;
  const permissionChanged = (preference.semanticVisualEnabled === true) !== visual;
  if (launchChanged && running && !permissionChanged) await managedSemantic().stop();
  await applySemanticPermission(visual, false, {
    visualEnabled: preference.semanticVisualEnabled === true,
    running: running && permissionChanged,
    kernelAvailable: sidecar !== null,
    save: (value) => saveDesktopPreference(settingsFile(), {
      ...preference, semanticVisualEnabled: value,
      ...(launchSettings ? { semanticLaunchSettings: launchSettings } : {}),
    }),
    stopModel: () => managedSemantic().stop(),
    startModel: () => managedSemantic().start(),
    restartKernel: async () => {
      await assertPluginApplyIdle();
      await stopOwnedSidecarAndWait();
      releaseOwnedStoreLock();
      await startLocalKernel({ forceSpawn: true });
      broadcastOrigin();
    },
  });
  if (launchChanged && !permissionChanged && launchSettings) {
    const current = loadDesktopPreference(settingsFile());
    saveDesktopPreference(settingsFile(), { ...current, semanticLaunchSettings: launchSettings });
  }
}

async function changeSemanticVisual(enabled: boolean): Promise<void> {
  if (semanticJob || kernelMutation) throw new Error("semantic.busy");
  if (!semanticView().canManage) throw new Error("semantic.localOnly");
  const retrying = Boolean(semanticActionError);
  const preference = loadDesktopPreference(settingsFile());
  if ((preference.semanticVisualEnabled === true) === enabled && !retrying) return;
  semanticActionError = undefined;
  semanticJob = (async () => {
    if (retrying) {
      await assertPluginApplyIdle();
      await stopOwnedSidecarAndWait();
      releaseOwnedStoreLock();
      await startLocalKernel({ forceSpawn: true });
      broadcastOrigin();
    }
    await saveSemanticStartupSettings(enabled);
    if (preference.semanticEnabled && managedSemantic().view(true, true).installed &&
      !managedSemantic().endpoint()) {
      await managedSemantic().start();
      await assertPluginApplyIdle();
      await stopOwnedSidecarAndWait();
      releaseOwnedStoreLock();
      await startLocalKernel({ forceSpawn: true });
      broadcastOrigin();
    }
  })().catch((error: unknown) => {
    semanticActionError = error instanceof Error && error.message.startsWith("semantic.") ? error.message : "semantic.kernelFailed";
    console.error("[semantic]", semanticActionError);
  }).finally(() => { semanticJob = undefined; });
  await semanticJob;
}
const conversationPresence = createConversationPresence({
  getMainWindow: () => mainWindow,
  getApiOrigin: () => apiOrigin,
  getApiKey: () => personalApiKey,
});

function repoRoot(): string {
  return process.env.REGENIC_REPO_ROOT ?? join(app.getAppPath(), "../..");
}

function currentDataPaths(): ResolvedDataPaths {
  const preference = loadDesktopPreference(settingsFile());
  return applyStoreRelocation(
    resolveDataPaths({
      repoRoot: repoRoot(),
      homeDir: homedir(),
      dataRoot: preference.dataRoot,
      allowRepo: !app.isPackaged,
      env: {
        REGENIC_DATABASE: process.env.REGENIC_DATABASE,
        REGENIC_BLOB_ROOT: process.env.REGENIC_BLOB_ROOT,
      },
    }),
  );
}

function nodeBinary(): string {
  return extensionNodeBinary();
}

function preloadPath(): string {
  const candidates = [
    join(__dirname, "../preload/index.cjs"),
    join(__dirname, "../preload/index.js"),
    join(__dirname, "../preload/index.mjs"),
  ];
  return candidates.find((path) => existsSync(path)) ?? candidates[0];
}

function rendererUrl(surface: "console" | "tray"): string {
  const devUrl = process.env.ELECTRON_RENDERER_URL;
  if (devUrl) {
    const url = new URL(devUrl);
    url.searchParams.set("surface", surface);
    return url.toString();
  }
  return join(__dirname, "../renderer/index.html");
}

async function loadSurface(
  window: BrowserWindow,
  surface: "console" | "tray",
): Promise<void> {
  if (process.env.ELECTRON_RENDERER_URL) {
    await window.loadURL(rendererUrl(surface));
    return;
  }
  await window.loadFile(rendererUrl(surface), { query: { surface } });
}

function electronAppBytes(): number {
  return app.getAppMetrics().reduce((sum, metric) => {
    const kb = metric.memory?.workingSetSize ?? 0;
    return sum + kb * 1024;
  }, 0);
}

function sidecarEnv(
  port: number,
  database: string,
  blobRoot: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  env.REGENIC_AUTHORITY_DRIVER = "sqlite";
  env.REGENIC_DATABASE = database;
  env.REGENIC_BLOB_ROOT = blobRoot;
  env.REGENIC_ORG = process.env.REGENIC_ORG ?? "local-owner";
  if (process.platform !== "win32") {
    env.REGENIC_SIDECAR_PARENT_PID = String(process.pid);
  } else {
    delete env.REGENIC_SIDECAR_PARENT_PID;
  }
  env.PORT = String(port);
  env.LISTEN_HOST = "127.0.0.1";
  if (personalApiKey) {
    env.REGENIC_PERSONAL_API_KEY = personalApiKey;
  } else {
    delete env.REGENIC_PERSONAL_API_KEY;
  }
  if (!Number(env.REGENIC_CONNECTOR_PULL_MS)) {
    env.REGENIC_CONNECTOR_PULL_MS = "10000";
  }
  delete env.REGENIC_PERSONAL_API;
  shieldLegacyPlugins(env);
  env.REGENIC_REPO_ROOT = repoRoot();
  env.REGENIC_PLUGIN_DIR = join(currentDataPaths().dataRoot, "plugins");
  const noProxy = [
    env.NO_PROXY,
    env.no_proxy,
    "127.0.0.1",
    "localhost",
  ]
    .flatMap((value) => (value ? String(value).split(",") : []))
    .map((part) => part.trim())
    .filter(Boolean);
  env.NO_PROXY = [...new Set(noProxy)].join(",");
  env.no_proxy = env.NO_PROXY;
  const semanticEnabled = loadDesktopPreference(settingsFile()).semanticEnabled;
  env.REGENIC_EMBEDDING_VISUAL = String(loadDesktopPreference(settingsFile()).semanticVisualEnabled === true);
  if (semanticEnabled !== undefined) {
    const endpoint = semanticEnabled ? managedSemantic().endpoint() : undefined;
    env.REGENIC_EMBEDDING_DRIVER = endpoint ? "local_http" : "none";
    if (endpoint) env.REGENIC_EMBEDDING_BASE_URL = endpoint;
    else delete env.REGENIC_EMBEDDING_BASE_URL;
  }
  const preference = loadDesktopPreference(settingsFile());
  return databaseEnvironment(
    env, database, blobRoot, currentDataPaths().dataRoot,
    preference.database,
    preference.database?.driver === "postgres" ? savedDatabaseConnection() : undefined,
  );
}

function settingsFile(): string {
  return join(app.getPath("userData"), "desktop-settings.json");
}

function savedDatabaseConnection(): string {
  const encrypted = loadDesktopPreference(settingsFile()).database?.encryptedConnection;
  if (!encrypted) throw new Error("database.connectionRequired");
  if (!safeStorage.isEncryptionAvailable() ||
    (process.platform === "linux" && safeStorage.getSelectedStorageBackend() === "basic_text")) {
    throw new Error("database.secureStorageUnavailable");
  }
  try {
    return safeStorage.decryptString(Buffer.from(encrypted, "base64"));
  } catch {
    throw new Error("database.secureStorageUnavailable");
  }
}

function databaseView() {
  const preference = loadDesktopPreference(settingsFile());
  return {
    driver: preference.database?.driver ?? "sqlite",
    canChange: preference.mode === "local",
    hasSavedConnection: Boolean(preference.database?.encryptedConnection),
    connectionLabel: preference.database?.connectionLabel,
  };
}

async function databaseResult<T>(run: () => Promise<T>): Promise<DatabaseSettingsResult<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    const code = error instanceof Error && isMessageKey(error.message)
      ? error.message : "database.operationFailed";
    console.error("[database]", code);
    return { ok: false, error: code };
  }
}

async function applyDatabaseSettings(input: DatabaseSettingsInput): Promise<void> {
  const previous = loadDesktopPreference(settingsFile());
  if (previous.mode !== "local") throw new Error("database.localOnly");
  if (!input || !["sqlite", "postgres"].includes(input.driver)) {
    throw new Error("database.invalidDriver");
  }
  if (input.confirmed !== true) throw new Error("database.confirmRequired");
  if (input.connectionString !== undefined && typeof input.connectionString !== "string") {
    throw new Error("database.invalidConnection");
  }
  let database: DatabasePreference = previous.database
    ? { ...previous.database, driver: input.driver }
    : { driver: input.driver };
  if (input.driver === "postgres") {
    const connection = postgresConnection(input.connectionString?.trim() || savedDatabaseConnection());
    await testPostgresConnection(connection.connectionString);
    if (!safeStorage.isEncryptionAvailable() ||
      (process.platform === "linux" && safeStorage.getSelectedStorageBackend() === "basic_text")) {
      throw new Error("database.secureStorageUnavailable");
    }
    database = {
      driver: "postgres",
      encryptedConnection: safeStorage.encryptString(connection.connectionString).toString("base64"),
      connectionLabel: connection.label,
      blobKey: connection.blobKey,
    };
  }
  await switchDatabase<DatabasePreference | undefined>(previous.database, database, {
    stop: async () => {
      await stopOwnedSidecarAndWait();
      releaseOwnedStoreLock();
      await managedSemantic().stop();
    },
    save: (database) => saveDesktopPreference(settingsFile(), {
      ...loadDesktopPreference(settingsFile()), database,
    }),
    start: async () => {
      const preference = loadDesktopPreference(settingsFile());
      await startDatabaseRuntime({
        database: preference.database,
        semanticEnabled: preference.semanticEnabled,
        startSemantic: () => managedSemantic().start(),
        startKernel: () => startLocalKernel({ forceSpawn: true }),
        onSemanticError: reportSemanticStartupError,
      });
      broadcastOrigin();
    },
  });
  resetHostStatCache();
}

let customSqliteKernel = false;
let remoteSqliteKernel = false;
let desktopHostsApps = false;

async function startDesktopAppHosting(): Promise<void> {
  const preference = loadDesktopPreference(settingsFile());
  if (preference.mode === "custom" && preference.origin && preference.origin === apiOrigin) {
    const sqlite = await probeKernelSqliteWithRetry();
    if (!sqlite) {
      if (customSqliteKernel) {
        if (desktopHostsApps && !remoteSqliteKernel) {
          remoteSqliteKernel = await openLocalAppPlugins();
        }
        await noteKernelReady();
        return;
      }
      customSqliteKernel = false;
      remoteSqliteKernel = false;
      desktopHostsApps = false;
      await stopExtensionHost();
      await closeLocalAppPlugins();
      return;
    }
    const host = await probeKernelAppHostWithRetry();
    if (host === "none") {
      customSqliteKernel = true;
      desktopHostsApps = true;
      remoteSqliteKernel = await openLocalAppPlugins();
      await noteKernelReady();
      return;
    }
    if (host === "kernel" && kernelOriginIsLoopback(apiOrigin)) {
      customSqliteKernel = true;
      remoteSqliteKernel = false;
      desktopHostsApps = false;
      await closeLocalAppPlugins();
      await noteKernelReady();
      return;
    }
    if (host === "kernel") {
      // The remote kernel is hosting apps on its own loopback. This desktop
      // cannot open those ports, and starting a second local copy would race
      // the kernel host for the same extension registration.
      customSqliteKernel = false;
      remoteSqliteKernel = false;
      desktopHostsApps = false;
      await stopExtensionHost();
      await closeLocalAppPlugins();
      return;
    }
    if (customSqliteKernel) {
      if (desktopHostsApps && !remoteSqliteKernel) {
        remoteSqliteKernel = await openLocalAppPlugins();
      }
      await noteKernelReady();
      return;
    }
    customSqliteKernel = false;
    remoteSqliteKernel = false;
    desktopHostsApps = false;
    await stopExtensionHost();
    await closeLocalAppPlugins();
    return;
  }
  customSqliteKernel = false;
  remoteSqliteKernel = false;
  desktopHostsApps = false;
  await closeLocalAppPlugins();
}

async function ensureDesktopAppPluginHost(): Promise<boolean> {
  if (!desktopHostsApps) return false;
  if (!localAppPluginsOpen()) {
    remoteSqliteKernel = await openLocalAppPlugins();
  } else {
    remoteSqliteKernel = true;
  }
  // Desktop still owns app plugins for this connection when the lock is held.
  // Writes stay unavailable until the local host actually opens.
  return true;
}

function assertLocalAppPluginWritable(): void {
  if (!localAppPluginsOpen()) {
    throw new Error("插件目录正被其他程序占用，暂时不能更改应用。");
  }
}

async function probeKernelSqliteWithRetry(): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (await probeKernelSqlite(apiOrigin, 15_000)) return true;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  return false;
}

async function probeKernelAppHostWithRetry(): Promise<"kernel" | "none" | null> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const host = await probeKernelAppHost(apiOrigin, personalApiKey, 15_000);
    if (host) return host;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  return null;
}

function isUsingCustomKernel(): boolean {
  const preference = loadDesktopPreference(settingsFile());
  return (
    preference.mode === "custom" &&
    Boolean(preference.origin) &&
    preference.origin === apiOrigin
  );
}

function kernelView() {
  const preference = loadDesktopPreference(settingsFile());
  const paths = currentDataPaths();
  const sourceRetention = currentSourceRetention(preference.previousDataRoot, paths);
  const customOrigin = preference.origin ?? LOCAL_KERNEL_ORIGIN;
  return {
    mode: preference.mode,
    customOrigin,
    activeOrigin: apiOrigin,
    hasSavedPersonalApiKey: Boolean(
      preference.mode === "custom" &&
        loadSavedPersonalApiKey(settingsFile(), customOrigin),
    ),
    locale: preference.locale,
    databaseDriver: preference.database?.driver ?? "sqlite",
    dataDirectory: {
      path: paths.dataRoot,
      database: paths.database,
      blobRoot: paths.blobRoot,
      source: paths.source,
      envOverride: paths.envOverride,
      productRoot: paths.productRoot,
      checkoutRoot: paths.checkoutRoot,
      relocatedFrom: paths.relocatedFrom,
      splitLayout: preference.database?.driver !== "postgres" && storeLayoutSplit(paths),
      canChange: preference.mode === "local" && preference.database?.driver !== "postgres" && !paths.envOverride,
      remoteWarning: isRemoteOrRemovablePath(paths.dataRoot),
    },
    ...(sourceRetention ? { sourceRetention } : {}),
  };
}

function currentSourceRetention(
  previousDataRoot: string | undefined,
  paths: ResolvedDataPaths,
) {
  const retention = inspectSourceRetention(previousDataRoot, paths, {
    repoRoot: repoRoot(),
  });
  if (previousDataRoot && !retention) {
    savePreviousDataRootPreference(settingsFile(), null);
  }
  if (!retention) {
    return undefined;
  }
  return {
    path: retention.path,
    bytes: retention.bytes,
    size: formatBytes(retention.bytes),
    canDelete: retention.canDelete,
  };
}

function broadcastOrigin(): void {
  for (const window of BrowserWindow.getAllWindows()) {
    window.webContents.send("regenic:api-origin", apiOrigin);
  }
}

function broadcastLocale(locale: "en" | "zh"): void {
  for (const window of BrowserWindow.getAllWindows()) {
    window.webContents.send("regenic:locale", locale);
  }
  publishExtensionTheme();
}

function clearSidecarRestartTimers(): void {
  if (sidecarRestartTimer) {
    clearTimeout(sidecarRestartTimer);
    sidecarRestartTimer = null;
  }
  if (sidecarStableTimer) {
    clearTimeout(sidecarStableTimer);
    sidecarStableTimer = null;
  }
}

function disarmSidecarRestart(): void {
  sidecarRestartArmed = false;
  clearSidecarRestartTimers();
}

function noteSidecarSpawned(): void {
  if (sidecarStableTimer) clearTimeout(sidecarStableTimer);
  sidecarStableTimer = setTimeout(() => {
    sidecarRestartAttempt = 0;
    sidecarStableTimer = null;
  }, SIDECAR_STABLE_MS);
  sidecarStableTimer.unref?.();
}

function scheduleSidecarRestart(port: number): void {
  if (!sidecarRestartArmed || quitting || sidecar) return;
  const delay = sidecarRestartDelayMs(sidecarRestartAttempt);
  sidecarRestartAttempt += 1;
  process.stderr.write(`[kernel] restarting in ${delay}ms\n`);
  sidecarRestartTimer = setTimeout(() => {
    sidecarRestartTimer = null;
    if (!sidecarRestartArmed || quitting || sidecar) return;
    void restartSidecar(port);
  }, delay);
  sidecarRestartTimer.unref?.();
}

function personalKernelProbe() {
  const postgres = loadDesktopPreference(settingsFile()).database?.driver === "postgres";
  return postgres
    ? (origin: string) => probeKernelAuthority(origin, "postgres")
    : probeKernelMode;
}

function runningSidecar(): ChildProcess | null {
  return sidecar;
}

/** Spawn the replacement kernel, then register extensions only after it answers. */
async function restartSidecar(port: number): Promise<void> {
  if (!sidecarRestartArmed || quitting || runningSidecar()) return;
  let child: ChildProcess;
  try {
    child = spawnSidecar(port);
  } catch (error) {
    process.stderr.write(`[kernel] restart failed ${error instanceof Error ? error.message : error}\n`);
    scheduleSidecarRestart(port);
    return;
  }
  const stillThisProcess = () => runningSidecar() === child && child.exitCode == null;
  try {
    await waitForPersonalKernel({
      origin: apiOrigin,
      probe: personalKernelProbe(),
      isAlive: stillThisProcess,
    });
  } catch (error) {
    process.stderr.write(`[kernel] restart not ready ${error instanceof Error ? error.message : error}\n`);
    if (!sidecarRestartArmed || quitting) return;
    if (stillThisProcess()) {
      sidecar = null;
      child.kill();
      scheduleSidecarRestart(port);
    }
    return;
  }
  if (!sidecarRestartArmed || quitting || runningSidecar() !== child) return;
  void noteKernelReady();
}

function requestSidecarStop(): ChildProcess | null {
  void stopExtensionHost();
  disarmSidecarRestart();
  const child = sidecar;
  sidecar = null;
  personalApiKey = null;
  lastOwnedSidecarPid = null;
  child?.kill();
  return child;
}

function stopOwnedSidecar(): void {
  requestSidecarStop();
}

const SIDECAR_STOP_MS = 15_000;
const SIDECAR_KILL_WAIT_MS = 3_000;

function sidecarAlreadyExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function waitForSidecarExit(
  child: ChildProcess,
  timeoutMs: number,
): Promise<boolean> {
  if (sidecarAlreadyExited(child)) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      child.removeListener("exit", onExit);
      resolve(sidecarAlreadyExited(child));
    }, timeoutMs);
    child.once("exit", onExit);
  });
}

async function stopOwnedSidecarAndWait(graceMs = SIDECAR_STOP_MS): Promise<void> {
  const child = requestSidecarStop();
  if (!child || sidecarAlreadyExited(child)) {
    return;
  }
  if (await waitForSidecarExit(child, graceMs)) {
    return;
  }
  child.kill("SIGKILL");
  if (await waitForSidecarExit(child, SIDECAR_KILL_WAIT_MS)) {
    return;
  }
  throw dataDirectoryError("settings.dataDirKernelStop");
}

/** A failed stop must keep the store lock so the next launch can find the sidecar pid. */
async function stopOwnedSidecarForRelease(graceMs?: number): Promise<boolean> {
  try {
    await stopOwnedSidecarAndWait(graceMs);
    return true;
  } catch (error) {
    process.stderr.write(`[kernel] ${error instanceof Error ? error.message : error}\n`);
    return false;
  }
}

function dataDirectoryError(key: string): Error {
  if (!isMessageKey(key)) {
    return new Error(key);
  }
  const locale = loadDesktopPreference(settingsFile()).locale;
  return new Error(translate(locale, key));
}

function spawnSidecar(port: number): ChildProcess {
  const { database, blobRoot } = currentDataPaths();
  const apiEntry = join(repoRoot(), "apps/api/dist/main.js");
  if (!existsSync(apiEntry)) {
    throw new Error(`API sidecar is not built: ${apiEntry}`);
  }
  personalApiKey = randomBytes(32).toString("base64url");
  const child = spawn(nodeBinary(), [apiEntry], {
    env: sidecarEnv(port, database, blobRoot),
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  sidecar = child;
  const pluginControl = attachPluginKernelControl(child, join(currentDataPaths().dataRoot, "plugins"),
    () => sidecar === child && !quitting && !kernelMutation && !semanticJob, (active) => { kernelMutation = active; });
  lastOwnedSidecarPid = child.pid ?? null;
  if (ownedStoreRoot && lastOwnedSidecarPid) {
    noteStoreLockSidecar(ownedStoreRoot, process.pid, lastOwnedSidecarPid);
  }
  child.stdout?.on("data", (chunk) => {
    process.stdout.write(`[kernel] ${chunk}`);
  });
  child.stderr?.on("data", (chunk) => {
    process.stderr.write(`[kernel] ${chunk}`);
  });
  child.on("exit", async (code, signal) => {
    const unexpected = sidecar === child;
    if (!quitting) {
      process.stderr.write(`[kernel] ${unexpected ? "exited unexpectedly" : "stopped (requested)"} code=${code ?? "null"} signal=${signal ?? "none"}\n`);
    }
    if (!unexpected) return;
    sidecar = null;
    personalApiKey = null;
    if (sidecarStableTimer) {
      clearTimeout(sidecarStableTimer);
      sidecarStableTimer = null;
    }
    if (sidecarRestartArmed && !quitting) {
      const restartAllowed = await pluginControl.afterExit();
      if (sidecar !== null || quitting) return;
      noteKernelLost();
      if (!restartAllowed) { sidecarRestartArmed = false; return; }
      scheduleSidecarRestart(port);
    }
  });
  noteSidecarSpawned();
  return child;
}

function installPersonalApiKeyInjection(): void {
  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: ["<all_urls>"] },
    (details, callback) => {
      callback({
        requestHeaders: personalApiRequestHeaders({
          requestUrl: details.url,
          apiOrigin,
          key: personalApiKey,
          headers: details.requestHeaders,
        }),
      });
    },
  );
}

const LOCAL_KERNEL_PORTS = Array.from({ length: 10 }, (_, offset) => DEFAULT_PORT + offset);

async function pickFreeLocalPort(): Promise<{ port: number; origin: string }> {
  for (const port of LOCAL_KERNEL_PORTS) {
    const origin = `http://127.0.0.1:${port}`;
    if (await listenPid(port)) continue;
    if ((await probeKernelMode(origin)) === "none") {
      return { port, origin };
    }
  }
  throw new Error("No free local port for the personal kernel");
}

function releaseOwnedStoreLock(): void {
  if (!ownedStoreRoot) {
    return;
  }
  releaseStoreLock(ownedStoreRoot, process.pid);
  ownedStoreRoot = null;
}

async function originHoldsDatabase(
  origin: string,
  database: string,
): Promise<boolean> {
  if ((await probeKernelMode(origin)) !== "personal") {
    return false;
  }
  return kernelDatabaseMatches(database, await probeKernelDatabase(origin));
}

async function findReusableLocalKernel(database: string): Promise<string | null> {
  const lock = inspectStoreLock(currentDataPaths().dataRoot, process.pid);
  if (lock.state === "held" && lock.lock.origin) {
    if (await originHoldsDatabase(lock.lock.origin, database)) {
      return lock.lock.origin;
    }
  }
  for (let offset = 0; offset < 10; offset += 1) {
    const origin = `http://127.0.0.1:${DEFAULT_PORT + offset}`;
    if (await originHoldsDatabase(origin, database)) {
      return origin;
    }
  }
  return null;
}

async function storeHeldByLocalKernel(database: string): Promise<boolean> {
  for (let offset = 0; offset < 10; offset += 1) {
    const origin = `http://127.0.0.1:${DEFAULT_PORT + offset}`;
    if ((await probeKernelMode(origin)) !== "personal") {
      continue;
    }
    const reported = await probeKernelDatabase(origin);
    if (kernelDatabaseMatches(database, reported)) {
      return true;
    }
  }
  return false;
}

async function startLocalKernel(options?: { forceSpawn?: boolean }): Promise<void> {
  const paths = currentDataPaths();
  const postgres = loadDesktopPreference(settingsFile()).database?.driver === "postgres";
  if (!postgres && !await reapLeftoverKernel({
    dataRoot: paths.dataRoot,
    ourPid: process.pid,
    ports: LOCAL_KERNEL_PORTS,
    ownsDatabase: (origin) => originHoldsDatabase(origin, paths.database),
  })) {
    throw dataDirectoryError("settings.dataDirReasonHeld");
  }
  if (!options?.forceSpawn && !postgres) {
    const reusable = await findReusableLocalKernel(paths.database);
    if (reusable) {
      if (sidecar && personalApiKey) {
        apiOrigin = reusable;
        return;
      }
      throw dataDirectoryError("settings.dataDirReasonHeld");
    }
  }
  if (storeLockHeldByOther(paths.dataRoot, process.pid)) {
    throw dataDirectoryError("settings.dataDirReasonHeld");
  }
  const picked = await pickFreeLocalPort();
  apiOrigin = picked.origin;
  acquireStoreLock(paths.dataRoot, {
    pid: process.pid,
    origin: apiOrigin,
  });
  ownedStoreRoot = paths.dataRoot;
  reclaimStoreIfRelocated(paths.dataRoot);
  try {
    spawnSidecar(picked.port);
    await waitForPersonalKernel({
      origin: apiOrigin,
      probe: personalKernelProbe(),
      isAlive: () => sidecar != null && sidecar.exitCode == null,
    });
    sidecarRestartArmed = true;
    void noteKernelReady();
  } catch (error) {
    if (await stopOwnedSidecarForRelease()) releaseOwnedStoreLock();
    throw error;
  }
}

async function connectSavedKernel(): Promise<void> {
  const preference = loadKernelPreference(settingsFile());
  if (preference.mode === "custom" && preference.origin) {
    try {
      const connected = await connectCustomKernel(preference.origin, {
        settingsFile: settingsFile(),
      });
      apiOrigin = connected.origin;
      personalApiKey = connected.key;
    } catch (error) {
      process.stderr.write(
        `[kernel] ${error instanceof Error ? error.message : error}\n`,
      );
      customSqliteKernel = false;
      remoteSqliteKernel = false;
      desktopHostsApps = false;
      await stopExtensionHost();
      await closeLocalAppPlugins();
      await startLocalKernel();
      return;
    }
    try {
      await startDesktopAppHosting();
    } catch (error) {
      // The custom kernel is already connected. A hosting failure must not
      // replace it with the local sidecar and show this machine's data.
      process.stderr.write(
        `[kernel] app hosting failed ${error instanceof Error ? error.message : error}\n`,
      );
    }
    return;
  }
  await startLocalKernel();
}

async function applyKernelPreference(
  preference: KernelPreference,
  pendingKey?: string | null,
): Promise<void> {
  if (semanticJob) throw new Error("semantic.busy");
  resetHostStatCache();
  if (preference.mode === "custom" && preference.origin) {
    const previousOrigin = apiOrigin;
    const previousKey = personalApiKey;
    const previousPreference = loadDesktopPreference(settingsFile());
    let stoppedLocalRuntime = false;
    customSqliteKernel = false;
    remoteSqliteKernel = false;
    desktopHostsApps = false;
    await stopExtensionHost();
    await closeLocalAppPlugins();
    try {
      const connected = await connectCustomKernel(preference.origin, {
        settingsFile: settingsFile(),
        pendingKey,
      });
      await stopOwnedSidecarAndWait();
      await managedSemantic().stop();
      releaseOwnedStoreLock();
      stoppedLocalRuntime = true;
      apiOrigin = connected.origin;
      personalApiKey = connected.key;
      saveKernelPreference(settingsFile(), preference);
      await startDesktopAppHosting();
      broadcastOrigin();
      return;
    } catch (error) {
      apiOrigin = previousOrigin;
      personalApiKey = previousKey;
      saveKernelPreference(settingsFile(), {
        mode: previousPreference.mode,
        origin: previousPreference.origin,
      });
      if (stoppedLocalRuntime && previousPreference.mode !== "custom") {
        try {
          customSqliteKernel = false;
          remoteSqliteKernel = false;
          desktopHostsApps = false;
          await stopExtensionHost();
          await closeLocalAppPlugins();
          await startDatabaseRuntime({
            database: previousPreference.database,
            semanticEnabled: previousPreference.semanticEnabled,
            startSemantic: () => managedSemantic().start(),
            startKernel: () => startLocalKernel({ forceSpawn: true }),
            onSemanticError: reportSemanticStartupError,
          });
        } catch (restoreError) {
          process.stderr.write(
            `[kernel] ${restoreError instanceof Error ? restoreError.message : restoreError}\n`,
          );
        }
      } else {
        await startDesktopAppHosting();
        if (!isUsingCustomKernel()) await noteKernelReady();
      }
      throw error;
    }
  }
  customSqliteKernel = false;
  remoteSqliteKernel = false;
  desktopHostsApps = false;
  await stopExtensionHost();
  await closeLocalAppPlugins();
  saveKernelPreference(settingsFile(), { mode: "local" });
  const localPreference = loadDesktopPreference(settingsFile());
  // A missing or stale semantic model must not keep the console on the previous kernel.
  await startDatabaseRuntime({
    database: localPreference.database,
    semanticEnabled: localPreference.semanticEnabled,
    startSemantic: () => managedSemantic().start(),
    startKernel: () => startLocalKernel(),
    onSemanticError: reportSemanticStartupError,
  });
  broadcastOrigin();
}

function parseDataDirectoryAction(raw: unknown): DataDirectoryAction {
  if (
    raw === "migrate" ||
    raw === "empty" ||
    raw === "adopt" ||
    raw === "replace"
  ) {
    return raw;
  }
  throw dataDirectoryError("settings.dataDirReasonAction");
}

function inspectCurrentDataDirectory(dest: string) {
  const preference = loadDesktopPreference(settingsFile());
  const plan = inspectDataDirectory(dest, currentDataPaths());
  const relocatedTo = readStoreRelocation(plan.path)?.to;
  if (preference.mode === "custom" || preference.database?.driver === "postgres") {
    return {
      ...plan,
      ...(relocatedTo ? { relocatedTo } : {}),
      canChange: false,
      reason: preference.mode === "custom" ? "settings.dataDirCustom" : "database.directoryUnavailable",
    };
  }
  return {
    ...plan,
    ...(relocatedTo ? { relocatedTo } : {}),
  };
}

function dataDirectoryCopyError(error: unknown): Error {
  const code =
    error instanceof Error && "code" in error
      ? String((error as { code?: string }).code)
      : "";
  if (code === "EBUSY" || code === "EPERM" || code === "EACCES") {
    return dataDirectoryError("settings.dataDirCopyBusy");
  }
  const message = error instanceof Error ? error.message : String(error);
  if (isMessageKey(message)) {
    return dataDirectoryError(message);
  }
  return error instanceof Error ? error : new Error(message);
}

async function restoreLocalKernel(database: string): Promise<void> {
  const reusable = await findReusableLocalKernel(database);
  if (reusable) {
    apiOrigin = reusable;
    broadcastOrigin();
    return;
  }
  if (await storeHeldByLocalKernel(database)) {
    return;
  }
  await startLocalKernel({ forceSpawn: true });
  broadcastOrigin();
}

async function applyDataDirectory(input: {
  path: string;
  action: DataDirectoryAction;
}) {
  if (semanticJob) throw new Error("semantic.busy");
  const plan = inspectCurrentDataDirectory(input.path);
  if (plan.sameAsCurrent) {
    return kernelView();
  }
  assertDataDirectoryAction(input.action, plan);
  const current = currentDataPaths();
  const hadOwnedSidecar = sidecar != null;
  const previousLocked = ownedStoreRoot;
  let committed = false;
  await stopOwnedSidecarAndWait();
  try {
    if (storeLockHeldByOther(current.dataRoot, process.pid)) {
      throw dataDirectoryError("settings.dataDirReasonHeld");
    }
    if (storeLockHeldByOther(plan.path, process.pid)) {
      throw dataDirectoryError("settings.dataDirReasonHeld");
    }
    if (await storeHeldByLocalKernel(current.database)) {
      throw dataDirectoryError("settings.dataDirReasonHeld");
    }
    materializeDataRoot(input.action, current, plan.path);
    const identity = prepareDestinationStore(
      plan.path,
      input.action,
      current.dataRoot,
    );
    const previousRoot = loadDesktopPreference(settingsFile()).dataRoot ?? null;
    saveDataRootPreference(settingsFile(), plan.path);
    resetHostStatCache();
    try {
      await startLocalKernel({ forceSpawn: true });
    } catch (error) {
      saveDataRootPreference(settingsFile(), previousRoot);
      if (previousLocked) {
        acquireStoreLock(previousLocked, { pid: process.pid });
        ownedStoreRoot = previousLocked;
      }
      throw error;
    }
    committed = true;
    if (
      previousLocked &&
      ownedStoreRoot &&
      !equalPath(previousLocked, ownedStoreRoot)
    ) {
      releaseStoreLock(previousLocked, process.pid);
    }
    try {
      sealSourceStore(current.dataRoot, plan.path, input.action, identity);
      rememberSourceRetention(input.action, current.dataRoot);
    } catch (error) {
      process.stderr.write(
        `[kernel] ${error instanceof Error ? error.message : error}\n`,
      );
    }
    broadcastOrigin();
    return kernelView();
  } catch (error) {
    if (!committed && hadOwnedSidecar) {
      try {
        await restoreLocalKernel(current.database);
      } catch {
        // Keep the original failure; the console can retry or relaunch.
      }
    }
    throw dataDirectoryCopyError(error);
  }
}

function rememberSourceRetention(
  action: DataDirectoryAction,
  previousRoot: string,
): void {
  if (action !== "migrate" && action !== "replace") {
    savePreviousDataRootPreference(settingsFile(), null);
    return;
  }
  const retention = inspectSourceRetention(previousRoot, currentDataPaths(), {
    repoRoot: repoRoot(),
  });
  savePreviousDataRootPreference(
    settingsFile(),
    retention?.canDelete ? previousRoot : null,
  );
}

function parseRetentionAction(raw: unknown): "keep" | "discard" {
  if (raw === "keep" || raw === "discard") {
    return raw;
  }
  throw dataDirectoryError("settings.dataDirReasonAction");
}

async function resolveSourceRetention(action: "keep" | "discard") {
  const preference = loadDesktopPreference(settingsFile());
  const current = currentDataPaths();
  const retention = inspectSourceRetention(preference.previousDataRoot, current, {
    repoRoot: repoRoot(),
  });
  if (
    action === "keep" ||
    !retention?.canDelete ||
    equalPath(retention.path, current.dataRoot)
  ) {
    savePreviousDataRootPreference(settingsFile(), null);
    return kernelView();
  }
  if (storeLockHeldByOther(retention.path, process.pid)) {
    throw dataDirectoryError("settings.dataDirReasonHeld");
  }
  if (await storeHeldByLocalKernel(storePaths(retention.path).database)) {
    throw dataDirectoryError("settings.dataDirReasonHeld");
  }
  try {
    wipeStorePayload(retention.path);
  } catch {
    throw dataDirectoryError("settings.dataDirReclaimError");
  }
  savePreviousDataRootPreference(settingsFile(), null);
  resetHostStatCache();
  return kernelView();
}

function appIconFile(): string {
  if (process.platform === "darwin") {
    return appIconPng;
  }
  if (process.platform === "win32") {
    return appIconIco;
  }
  return appIconWinPng;
}

function loadAppIcon(): Electron.NativeImage {
  if (process.platform === "darwin") {
    return nativeImage.createFromPath(appIconPng);
  }
  const png = nativeImage.createFromPath(appIconWinPng);
  if (!png.isEmpty()) {
    return png;
  }
  return nativeImage.createFromPath(appIconIco);
}

function applyAppIcon(window?: BrowserWindow): void {
  const image = loadAppIcon();
  if (image.isEmpty()) {
    return;
  }
  if (process.platform === "darwin") {
    app.dock?.setIcon(image);
    return;
  }
  const targets = window ? [window] : BrowserWindow.getAllWindows();
  for (const win of targets) {
    if (!win.isDestroyed()) {
      win.setIcon(image);
    }
  }
}

const rendererBoot = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

function rendererArguments(): string[] {
  const locale = loadDesktopPreference(settingsFile()).locale;
  return [
    `--regenic-api=${apiOrigin}`,
    `--regenic-locale=${locale}`,
    `--regenic-boot=${rendererBoot}`,
  ];
}

function createMainWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    title: "Regenic",
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 18, y: 19 },
    backgroundColor: "#f5f5f5",
    icon: appIconFile(),
    webPreferences: {
      preload: preloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      additionalArguments: rendererArguments(),
    },
  });
  window.on("close", (event) => {
    if (!quitting) {
      event.preventDefault();
      window.hide();
    }
  });
  attachExternalLinks(window);
  attachEditContextMenu(window);
  attachConsolePresenceWindow(window, () => conversationPresence.notifyWindow());
  void loadSurface(window, "console");
  applyAppIcon(window);
  return window;
}

function createTrayWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: TRAY_SIZE.width,
    height: TRAY_SIZE.height,
    show: false,
    frame: false,
    resizable: false,
    movable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    backgroundColor: "#fcfcfc",
    webPreferences: {
      preload: preloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      additionalArguments: rendererArguments(),
    },
  });
  window.on("blur", () => {
    if (!window.webContents.isDevToolsOpened()) {
      window.hide();
    }
  });
  attachExternalLinks(window);
  attachEditContextMenu(window);
  void loadSurface(window, "tray");
  return window;
}

function isHttpUrl(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function attachEditContextMenu(window: BrowserWindow): void {
  window.webContents.on("context-menu", (_event, params) => {
    const locale = parseLocale(loadDesktopPreference(settingsFile()).locale);
    const roles = editContextRoles({
      isEditable: params.isEditable,
      selectionText: params.selectionText,
      canCut: params.editFlags.canCut,
      canCopy: params.editFlags.canCopy,
      canPaste: params.editFlags.canPaste,
      canSelectAll: params.editFlags.canSelectAll,
    });
    if (roles.length === 0) {
      return;
    }
    const labels: Record<(typeof roles)[number], "edit.cut" | "edit.copy" | "edit.paste" | "edit.selectAll"> = {
      cut: "edit.cut",
      copy: "edit.copy",
      paste: "edit.paste",
      selectAll: "edit.selectAll",
    };
    Menu.buildFromTemplate(
      roles.map((role) => ({
        role,
        label: translate(locale, labels[role]),
      })),
    ).popup({ window });
  });
}

function attachExternalLinks(window: BrowserWindow): void {
  window.webContents.setWindowOpenHandler((details) => {
    if (isHttpUrl(details.url)) {
      void shell.openExternal(details.url);
    }
    return { action: "deny" };
  });
}

function trayIcon(): Electron.NativeImage {
  const source = nativeImage.createFromPath(trayPng);
  const image = nativeImage.createEmpty();
  const oneX = source.resize({ width: 16, height: 16, quality: "best" });
  const twoX = source.resize({ width: 32, height: 32, quality: "best" });
  image.addRepresentation({
    scaleFactor: 1,
    width: 16,
    height: 16,
    buffer: oneX.toPNG(),
  });
  image.addRepresentation({
    scaleFactor: 2,
    width: 32,
    height: 32,
    buffer: twoX.toPNG(),
  });
  image.setTemplateImage(true);
  return image;
}

function positionTrayWindow(): void {
  if (!tray || !trayWindow) {
    return;
  }
  const bounds = tray.getBounds();
  const x = Math.round(bounds.x + bounds.width / 2 - TRAY_SIZE.width / 2);
  const y = Math.round(bounds.y + bounds.height + 6);
  trayWindow.setPosition(x, y, false);
}

function toggleTrayWindow(): void {
  if (!trayWindow) {
    return;
  }
  if (trayWindow.isVisible()) {
    trayWindow.hide();
    return;
  }
  positionTrayWindow();
  trayWindow.show();
  trayWindow.focus();
}

function showConsole(): void {
  if (!mainWindow) {
    mainWindow = createMainWindow();
  }
  mainWindow.show();
  mainWindow.focus();
  trayWindow?.hide();
}

function createTray(): void {
  tray = new Tray(trayIcon());
  tray.setToolTip("Regenic");
  tray.on("click", () => {
    toggleTrayWindow();
  });
  tray.on("right-click", () => {
    const locale = loadDesktopPreference(settingsFile()).locale;
    const menu = Menu.buildFromTemplate([
      {
        label: translate(locale, "tray.openConsole"),
        click: () => showConsole(),
      },
      { type: "separator" },
      {
        label: translate(locale, "tray.quit"),
        click: () => {
          quitting = true;
          app.quit();
        },
      },
    ]);
    tray?.popUpContextMenu(menu);
  });
}

async function pollNotifications(): Promise<void> {
  try {
    const response = await fetch(`${apiOrigin}/v1/me/engine?detail=0`);
    if (!response.ok) {
      return;
    }
    const engine = (await response.json()) as { inbox_count?: number };
    const count = typeof engine.inbox_count === "number" ? engine.inbox_count : 0;
    if (lastInboxCount !== null && count > lastInboxCount && Notification.isSupported()) {
      const locale = loadDesktopPreference(settingsFile()).locale;
      new Notification({
        title: "Regenic",
        body: translate(locale, "tray.workCountNotify", { count }),
      }).show();
    }
    lastInboxCount = count;
  } catch {
    // Kernel may be restarting; tray surface will show Stopped.
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    showConsole();
  });
}

app.whenReady().then(async () => {
  if (!app.hasSingleInstanceLock()) {
    return;
  }
  setHostLanguage(preferredLocale(app.getPreferredSystemLanguages(), app.getLocale()));
  applyAppIcon();
  installPersonalApiKeyInjection();
  installLocalAppPlugins({
    pluginDir: () => join(currentDataPaths().dataRoot, "plugins"),
    dataRoot: () => currentDataPaths().dataRoot,
    database: () => currentDataPaths().database,
    origin: () => apiOrigin,
    personalKey: () => personalApiKey,
  });
  installExtensionHost({
    getWindow: () => mainWindow,
    getOrigin: () => apiOrigin,
    getPersonalKey: () => personalApiKey,
    getDataRoot: () => currentDataPaths().dataRoot,
    getPluginDir: () => join(currentDataPaths().dataRoot, "plugins"),
    getLocale: () => loadDesktopPreference(settingsFile()).locale,
    nodeBinary,
    localKernel: () => {
      const preference = loadDesktopPreference(settingsFile());
      if (preference.mode === "custom") {
        if (customSqliteKernel) return true;
        // Saved custom kernel was unreachable, so this window fell back to the sidecar it started.
        // PostgreSQL has no extension feed, same as a local PostgreSQL kernel.
        return sidecar != null
          && sidecar.exitCode == null
          && kernelOriginIsLoopback(apiOrigin)
          && !isUsingCustomKernel()
          && preference.database?.driver !== "postgres";
      }
      return preference.database?.driver !== "postgres";
    },
  });
  ipcMain.handle("regenic:local-app-host", () => ensureDesktopAppPluginHost());
  ipcMain.handle("regenic:local-app-plugins-state", async () => {
    await ensureDesktopAppPluginHost();
    return listLocalAppPlugins();
  });
  ipcMain.handle("regenic:local-app-plugin-install", async (_event, input: { id?: string; version?: string }) => {
    if (!await ensureDesktopAppPluginHost()) throw new Error("local app host unavailable");
    assertLocalAppPluginWritable();
    const id = typeof input?.id === "string" ? input.id.trim() : "";
    if (!id) throw new Error("invalid plugin id");
    const result = await installLocalAppPlugin(id, typeof input.version === "string" ? input.version : undefined);
    if (!result) throw new Error("这个插件不是本机应用");
    await syncManagedExtensions();
    return result;
  });
  ipcMain.handle("regenic:local-app-plugin-enabled", async (_event, input: { id?: string; enabled?: boolean }) => {
    if (!await ensureDesktopAppPluginHost()) throw new Error("local app host unavailable");
    assertLocalAppPluginWritable();
    const id = typeof input?.id === "string" ? input.id.trim() : "";
    if (!id || typeof input.enabled !== "boolean") throw new Error("invalid plugin toggle");
    if (!await setLocalAppPluginEnabled(id, input.enabled)) throw new Error("这个插件不是本机应用");
    await syncManagedExtensions();
  });
  ipcMain.handle("regenic:local-app-plugin-uninstall", async (_event, input: { id?: string; purgeData?: boolean }) => {
    if (!await ensureDesktopAppPluginHost()) throw new Error("local app host unavailable");
    assertLocalAppPluginWritable();
    const id = typeof input?.id === "string" ? input.id.trim() : "";
    if (!id) throw new Error("invalid plugin id");
    const purgeData = input.purgeData === true;
    const extensionIds = await uninstallLocalAppPlugin(id, purgeData);
    if (!extensionIds) throw new Error("这个插件不是本机应用");
    await syncManagedExtensions();
    if (purgeData) purgeUninstalledAppData(extensionIds);
  });
  ipcMain.handle("regenic:local-app-plugin-rollback", async (_event, input: { id?: string; confirmed?: boolean }) => {
    if (!await ensureDesktopAppPluginHost()) throw new Error("local app host unavailable");
    assertLocalAppPluginWritable();
    const id = typeof input?.id === "string" ? input.id.trim() : "";
    if (!id) throw new Error("invalid plugin id");
    if (!await rollbackLocalAppPlugin(id, input.confirmed === true)) throw new Error("这个插件不是本机应用");
    await syncManagedExtensions();
  });
  ipcMain.handle("regenic:extensions-list", () => listExtensions());
  ipcMain.handle("regenic:extensions-sync", async () => {
    await syncManagedExtensions();
    return listExtensions();
  });
  ipcMain.handle("regenic:extension-show", async (_event, input: { extensionId?: string; pageId?: string; query?: string }) => {
    if (input?.extensionId && input.pageId) await showExtension(input.extensionId, input.pageId, input.query);
  });
  ipcMain.on("regenic:extension-bounds", (_event, bounds: { x: number; y: number; width: number; height: number }) => {
    setExtensionBounds(bounds);
  });
  ipcMain.on("regenic:extension-hide", () => hideExtension());
  ipcMain.handle("regenic:extension-summary", async (_event, recipeId: string) => extensionSummary(String(recipeId ?? "")));
  ipcMain.handle("regenic:extension-remove", async (_event, id: string) => removeExtension(String(id)));
  ipcMain.on("regenic:extension-open-record", (_event, payload: { target?: string; record_id?: string }) => {
    void openExtensionRecord(payload);
  });
  ipcMain.handle(
    "regenic:extension-remember-outgoing",
    (event, entries: Array<{ client_id?: unknown; text?: unknown }>) =>
      rememberExtensionOutgoing(event.sender, Array.isArray(entries) ? entries : []),
  );
  ipcMain.handle("regenic:show-console", async () => {
    showConsole();
  });
  ipcMain.handle("regenic:quit", async () => {
    quitting = true;
    app.quit();
  });
  ipcMain.handle("regenic:get-api-origin", async () => apiOrigin);
  ipcMain.handle("regenic:get-kernel-settings", async () => kernelView());
  ipcMain.handle("regenic:get-database-settings", async () => databaseResult(async () => databaseView()));
  ipcMain.handle("regenic:test-database-settings", async (event, connectionString: unknown) => databaseResult(async () => {
    if (event.sender !== mainWindow?.webContents) throw new Error("database.localOnly");
    if (!databaseView().canChange) throw new Error("database.localOnly");
    if (connectionString !== undefined && typeof connectionString !== "string") {
      throw new Error("database.invalidConnection");
    }
    const connection = postgresConnection(
      typeof connectionString === "string" && connectionString.trim()
        ? connectionString : savedDatabaseConnection(),
    );
    await testPostgresConnection(connection.connectionString);
  }));
  ipcMain.handle("regenic:set-database-settings", async (event, input: DatabaseSettingsInput) => databaseResult(async () => {
    if (event.sender !== mainWindow?.webContents) throw new Error("database.localOnly");
    await mutateKernel(() => applyDatabaseSettings(input));
    return databaseView();
  }));
  ipcMain.handle("regenic:get-semantic-runtime", async (event) => {
    if (event.sender !== mainWindow?.webContents) throw new Error("semantic.localOnly");
    await managedSemantic().refreshHealth();
    await managedSemantic().refreshCudaSupport();
    return semanticView();
  });
  ipcMain.handle("regenic:semantic-action", async (event, action: unknown, visualEnabled: unknown, launchValue: unknown) => {
    if (event.sender !== mainWindow?.webContents) throw new Error("semantic.localOnly");
    const view = semanticView();
    const launchSettings = launchValue === undefined ? undefined : semanticLaunchSettings(
      launchValue, view.maxThreads, view.canUseMps, view.canUseCuda,
    );
    await changeSemantic(semanticAction(action),
      visualEnabled === undefined ? undefined : semanticVisualPreference(visualEnabled), launchSettings);
    return semanticView();
  });
  ipcMain.handle("regenic:semantic-visual", async (event, value: unknown) => {
    if (event.sender !== mainWindow?.webContents) throw new Error("semantic.localOnly");
    await changeSemanticVisual(semanticVisualPreference(value));
    return semanticView();
  });
  ipcMain.handle("regenic:open-external", async (_event, url: unknown) => {
    if (isHttpUrl(url)) {
      await shell.openExternal(url);
    }
  });
  ipcMain.handle("regenic:open-attachment", async (event, input: unknown) => {
    if (event.sender !== mainWindow?.webContents) {
      throw new Error("attachment.localOnly");
    }
    const body = input && typeof input === "object"
      ? input as { eventId?: unknown; partIndex?: unknown; filename?: unknown }
      : {};
    const eventId = typeof body.eventId === "string" ? body.eventId.trim() : "";
    const partIndex = body.partIndex;
    if (!eventId || typeof partIndex !== "number" || !Number.isInteger(partIndex) || partIndex < 0) {
      throw new Error("attachment.invalid");
    }
    const response = await fetch(
      `${apiOrigin}/v1/me/events/${encodeURIComponent(eventId)}/files/${partIndex}`,
    );
    if (!response.ok) {
      throw new Error("attachment.openFailed");
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    const filename = openDownloadName(
      response.headers.get("content-disposition"),
      typeof body.filename === "string" ? body.filename : "attachment",
      bytes,
    );
    const dir = join(tmpdir(), "regenic-files");
    await mkdir(dir, { recursive: true });
    const filePath = join(dir, `${randomBytes(4).toString("hex")}-${filename}`);
    await writeFile(filePath, bytes);
    const opened = await shell.openPath(filePath);
    if (opened) throw new Error(opened);
  });
  ipcMain.handle("regenic:read-attachment", async (event, input: unknown) => {
    if (event.sender !== mainWindow?.webContents) {
      throw new Error("attachment.localOnly");
    }
    const body = input && typeof input === "object"
      ? input as { eventId?: unknown; partIndex?: unknown }
      : {};
    const eventId = typeof body.eventId === "string" ? body.eventId.trim() : "";
    const partIndex = body.partIndex;
    if (!eventId || typeof partIndex !== "number" || !Number.isInteger(partIndex) || partIndex < 0) {
      throw new Error("attachment.invalid");
    }
    const response = await fetch(
      `${apiOrigin}/v1/me/events/${encodeURIComponent(eventId)}/files/${partIndex}`,
    );
    if (!response.ok) {
      throw new Error("attachment.openFailed");
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.byteLength > 8 * 1024 * 1024) {
      throw new Error("attachment.tooLarge");
    }
    return {
      mediaType: response.headers.get("content-type")?.split(";")[0]?.trim() || "application/octet-stream",
      dataBase64: bytes.toString("base64"),
    };
  });
  ipcMain.handle("regenic:get-host-stats", async () =>
    collectHostStats(currentDataPaths(), {
      sidecarPid: sidecar?.pid ?? lastOwnedSidecarPid,
      listenPort: portFromHttpOrigin(apiOrigin),
      skipLocalStore: isUsingCustomKernel(),
      appBytes: electronAppBytes,
    }),
  );
  ipcMain.on("regenic:report-open-conversation", (event, input) => {
    if (event.sender !== mainWindow?.webContents) {
      return;
    }
    conversationPresence.setOpenConversation(input ?? {});
  });
  ipcMain.on("regenic:report-page-visibility", (event, state) => {
    if (event.sender !== mainWindow?.webContents) {
      return;
    }
    conversationPresence.setVisibilityState(state);
  });
  ipcMain.handle(
    "regenic:set-kernel-settings",
    async (
      _event,
      input: { mode?: string; origin?: string; personalApiKey?: string },
    ) => {
      await mutateKernel(async () => {
      if (input?.mode === "custom") {
        await applyKernelPreference(
          {
            mode: "custom",
            origin: parseKernelOrigin(input.origin ?? ""),
          },
          input.personalApiKey,
        );
      } else {
        await applyKernelPreference({ mode: "local" });
      }
      });
      return kernelView();
    },
  );
  ipcMain.handle("regenic:set-locale", async (_event, locale: unknown) => {
    const next = saveLocalePreference(settingsFile(), parseLocale(locale));
    broadcastLocale(next);
    return next;
  });
  ipcMain.handle("regenic:restart-kernel", async () => {
    if (loadDesktopPreference(settingsFile()).mode !== "local") {
      throw new Error("plugins.restartRemote");
    }
    await mutateKernel(async () => {
      await stopOwnedSidecarAndWait();
      releaseOwnedStoreLock();
      await startLocalKernel({ forceSpawn: true });
      broadcastOrigin();
    });
  });
  ipcMain.handle("regenic:open-path", async (_event, target: unknown) => {
    if (typeof target !== "string" || !isAbsolute(target)) return "invalid path";
    return shell.openPath(target);
  });
  ipcMain.handle("regenic:open-terminal", async (_event, script: unknown) => {
    if (typeof script !== "string") throw new Error("invalid terminal script");
    await openTerminalScript(script);
  });
  ipcMain.handle("regenic:pick-directory", async () => {
    const options = {
      properties: ["openDirectory", "createDirectory"] as Array<
        "openDirectory" | "createDirectory"
      >,
    };
    const picked = mainWindow
      ? await dialog.showOpenDialog(mainWindow, options)
      : await dialog.showOpenDialog(options);
    if (picked.canceled || !picked.filePaths[0]) {
      return null;
    }
    return picked.filePaths[0];
  });
  ipcMain.handle("regenic:pick-data-directory", async () => {
    const options = {
      properties: ["openDirectory", "createDirectory"] as Array<
        "openDirectory" | "createDirectory"
      >,
    };
    const picked = mainWindow
      ? await dialog.showOpenDialog(mainWindow, options)
      : await dialog.showOpenDialog(options);
    if (picked.canceled || !picked.filePaths[0]) {
      return null;
    }
    return inspectCurrentDataDirectory(picked.filePaths[0]);
  });
  ipcMain.handle(
    "regenic:set-data-directory",
    async (_event, input: { path?: unknown; action?: unknown }) => {
      if (typeof input?.path !== "string") {
        throw dataDirectoryError("settings.dataDirReasonAbs");
      }
      const path = input.path;
      return mutateKernel(() => applyDataDirectory({
        path,
        action: parseDataDirectoryAction(input.action),
      }));
    },
  );
  ipcMain.handle(
    "regenic:resolve-source-retention",
    async (_event, input: { action?: unknown }) => {
      return mutateKernel(() => resolveSourceRetention(parseRetentionAction(input?.action)));
    },
  );

  try {
    const preference = loadDesktopPreference(settingsFile());
    await startDatabaseRuntime({
      database: preference.database,
      semanticEnabled: preference.mode === "local" && preference.semanticEnabled,
      startSemantic: () => managedSemantic().start(),
      startKernel: () => connectSavedKernel(),
      onSemanticError: reportSemanticStartupError,
    });
    await startDesktopAppHosting();
  } catch (error) {
    process.stderr.write(`[kernel] ${error instanceof Error ? error.message : error}\n`);
  }

  mainWindow = createMainWindow();
  trayWindow = createTrayWindow();
  createTray();
  conversationPresence.start();
  void pollNotifications();
  setInterval(() => {
    void pollNotifications();
  }, 8000);

  app.on("activate", () => {
    showConsole();
  });
});

let finishingQuit = false;
app.on("before-quit", (event) => {
  quitting = true;
  disarmSidecarRestart();
  if (finishingQuit) return;
  event.preventDefault();
  finishingQuit = true;
  void (async () => {
    conversationPresence.stop();
    semanticRuntime?.shutdown();
    await stopExtensionHost();
    personalApiKey = null;
    await closeLocalAppPlugins();
    if (await stopOwnedSidecarForRelease(2_000)) releaseOwnedStoreLock();
    app.quit();
  })();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin" && quitting) {
    app.quit();
  }
});
