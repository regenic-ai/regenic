import { contextBridge, ipcRenderer } from "electron";
import type {
  DatabaseSettingsInput, DatabaseSettingsResult, DatabaseSettingsView,
} from "../shared/database-settings";

async function invokeDatabase<T>(channel: string, input?: unknown): Promise<T> {
  const result: DatabaseSettingsResult<T> = await ipcRenderer.invoke(channel, input);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

function readApiOrigin(): string {
  const flag = process.argv.find((arg) => arg.startsWith("--regenic-api="));
  return flag?.slice("--regenic-api=".length) ?? "http://127.0.0.1:4370";
}

function readArg(name: string): string | undefined {
  const flag = process.argv.find((arg) => arg.startsWith(`--${name}=`));
  const value = flag?.slice(name.length + 3);
  return value || undefined;
}

function readBootLocale(): "en" | "zh" | undefined {
  const value = readArg("regenic-locale");
  return value === "zh" || value === "en" ? value : undefined;
}

contextBridge.exposeInMainWorld("regenic", {
  apiOrigin: readApiOrigin(),
  locale: readBootLocale(),
  boot: readArg("regenic-boot"),
  getApiOrigin: () => ipcRenderer.invoke("regenic:get-api-origin"),
  getKernelSettings: () => ipcRenderer.invoke("regenic:get-kernel-settings"),
  getDatabaseSettings: () => invokeDatabase<DatabaseSettingsView>("regenic:get-database-settings"),
  testDatabaseSettings: (connectionString?: string) =>
    invokeDatabase<void>("regenic:test-database-settings", connectionString),
  setDatabaseSettings: (input: DatabaseSettingsInput) =>
    invokeDatabase<DatabaseSettingsView>("regenic:set-database-settings", input),
  getSemanticRuntime: () => ipcRenderer.invoke("regenic:get-semantic-runtime"),
  setSemanticVisual: (enabled: boolean) => ipcRenderer.invoke("regenic:semantic-visual", enabled),
  semanticAction: (action: "install" | "start" | "stop", visualEnabled?: boolean, launchSettings?: import("../shared/semantic-runtime").SemanticLaunchSettings) =>
    ipcRenderer.invoke("regenic:semantic-action", action, visualEnabled, launchSettings),
  setKernelSettings: (input: {
    mode: "local" | "custom";
    origin?: string;
    personalApiKey?: string;
  }) => ipcRenderer.invoke("regenic:set-kernel-settings", input),
  pickDirectory: () => ipcRenderer.invoke("regenic:pick-directory"),
  restartKernel: () => ipcRenderer.invoke("regenic:restart-kernel"),
  openPath: (target: string) => ipcRenderer.invoke("regenic:open-path", target),
  openTerminal: (script: string) => ipcRenderer.invoke("regenic:open-terminal", script),
  pickDataDirectory: () => ipcRenderer.invoke("regenic:pick-data-directory"),
  setDataDirectory: (input: {
    path: string;
    action: "migrate" | "empty" | "adopt" | "replace";
  }) => ipcRenderer.invoke("regenic:set-data-directory", input),
  resolveSourceRetention: (input: { action: "keep" | "discard" }) =>
    ipcRenderer.invoke("regenic:resolve-source-retention", input),
  setLocale: (locale: "en" | "zh") => ipcRenderer.invoke("regenic:set-locale", locale),
  onApiOriginChanged: (listener: (origin: string) => void) => {
    const wrapped = (_event: unknown, origin: string) => {
      listener(origin);
    };
    ipcRenderer.on("regenic:api-origin", wrapped);
    return () => {
      ipcRenderer.removeListener("regenic:api-origin", wrapped);
    };
  },
  onLocaleChanged: (listener: (locale: "en" | "zh") => void) => {
    const wrapped = (_event: unknown, locale: "en" | "zh") => {
      listener(locale);
    };
    ipcRenderer.on("regenic:locale", wrapped);
    return () => {
      ipcRenderer.removeListener("regenic:locale", wrapped);
    };
  },
  showConsole: () => ipcRenderer.invoke("regenic:show-console"),
  quitApp: () => ipcRenderer.invoke("regenic:quit"),
  openExternal: (url: string) => ipcRenderer.invoke("regenic:open-external", url),
  openAttachment: (input: { eventId: string; partIndex: number; filename: string }) =>
    ipcRenderer.invoke("regenic:open-attachment", input),
  readAttachment: (input: { eventId: string; partIndex: number; filename: string }) =>
    ipcRenderer.invoke("regenic:read-attachment", input) as Promise<{ mediaType: string; dataBase64: string }>,
  getHostStats: () => ipcRenderer.invoke("regenic:get-host-stats"),
  reportOpenConversation: (input: { threadId: string | null; nav: string }) => {
    ipcRenderer.send("regenic:report-open-conversation", input);
  },
  reportPageVisibility: (state: string) => {
    ipcRenderer.send("regenic:report-page-visibility", state);
  },
  localAppHost: () => ipcRenderer.invoke("regenic:local-app-host"),
  localAppPluginState: () => ipcRenderer.invoke("regenic:local-app-plugins-state"),
  installLocalAppPlugin: (id: string, version?: string) =>
    ipcRenderer.invoke("regenic:local-app-plugin-install", { id, version }),
  setLocalAppPluginEnabled: (id: string, enabled: boolean) =>
    ipcRenderer.invoke("regenic:local-app-plugin-enabled", { id, enabled }),
  uninstallLocalAppPlugin: (id: string, purgeData: boolean) =>
    ipcRenderer.invoke("regenic:local-app-plugin-uninstall", { id, purgeData }),
  rollbackLocalAppPlugin: (id: string, confirmed: boolean) =>
    ipcRenderer.invoke("regenic:local-app-plugin-rollback", { id, confirmed }),
  listExtensions: () => ipcRenderer.invoke("regenic:extensions-list"),
  syncExtensions: () => ipcRenderer.invoke("regenic:extensions-sync"),
  onExtensionsChanged: (listener: (items: unknown) => void) => {
    const wrapped = (_event: unknown, items: unknown) => listener(items);
    ipcRenderer.on("regenic:extensions", wrapped);
    return () => ipcRenderer.removeListener("regenic:extensions", wrapped);
  },
  showExtension: (extensionId: string, pageId: string, query?: string) =>
    ipcRenderer.invoke("regenic:extension-show", { extensionId, pageId, query }),
  hideExtension: () => ipcRenderer.send("regenic:extension-hide"),
  setExtensionBounds: (bounds: { x: number; y: number; width: number; height: number }) =>
    ipcRenderer.send("regenic:extension-bounds", bounds),
  extensionSummary: (recipeId: string) => ipcRenderer.invoke("regenic:extension-summary", recipeId),
  removeExtension: (id: string) => ipcRenderer.invoke("regenic:extension-remove", id),
  onExtensionOpen: (listener: (payload: unknown) => void) => {
    const wrapped = (_event: unknown, payload: unknown) => listener(payload);
    ipcRenderer.on("regenic:extension-open", wrapped);
    return () => ipcRenderer.removeListener("regenic:extension-open", wrapped);
  },
  onExtensionOpenFailed: (listener: () => void) => {
    const wrapped = () => listener();
    ipcRenderer.on("regenic:extension-open-failed", wrapped);
    return () => ipcRenderer.removeListener("regenic:extension-open-failed", wrapped);
  },
});
