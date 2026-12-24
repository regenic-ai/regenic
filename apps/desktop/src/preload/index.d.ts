import type { ExtensionPageNav } from "../shared/extension-nav";
import type { SemanticAction, SemanticLaunchSettings, SemanticRuntimeView } from "../shared/semantic-runtime";
import type { DatabaseSettingsInput, DatabaseSettingsView } from "../shared/database-settings";

export type KernelMode = "local" | "custom";
export type Locale = "en" | "zh";
export type DataPathSource = "env" | "settings" | "repo" | "default" | "relocated";
export type DataDirectoryAction = "migrate" | "empty" | "adopt" | "replace";

export interface DataDirectoryView {
  path: string;
  database: string;
  blobRoot: string;
  source: DataPathSource;
  envOverride: boolean;
  productRoot: string;
  checkoutRoot?: string;
  relocatedFrom?: string;
  splitLayout: boolean;
  canChange: boolean;
  remoteWarning: boolean;
}

export interface DataDirectoryPlan {
  path: string;
  currentRoot: string;
  sameAsCurrent: boolean;
  sourceHasData: boolean;
  destHasData: boolean;
  destLooksLikeStore: boolean;
  remoteWarning: boolean;
  relocatedTo?: string;
  pickedPath?: string;
  canChange: boolean;
  reason?: string;
}

export interface SourceRetentionView {
  path: string;
  size: string;
  bytes: number;
  canDelete: boolean;
}

export interface KernelSettingsView {
  mode: KernelMode;
  customOrigin: string;
  activeOrigin: string;
  hasSavedPersonalApiKey?: boolean;
  locale: Locale;
  databaseDriver?: "sqlite" | "postgres";
  dataDirectory: DataDirectoryView;
  sourceRetention?: SourceRetentionView;
}

export type HostWatchKind = "ok" | "attention" | "critical";

export interface HostDiskWatch {
  kind: HostWatchKind;
  total_bytes: number;
  free_bytes: number;
  used_bytes: number;
  data_bytes: number;
  path: string;
  hint: string | null;
}

export interface HostMemoryWatch {
  kind: HostWatchKind;
  kernel_bytes: number | null;
  app_bytes: number;
  used_bytes: number;
  total_bytes?: number;
  kernel_alive: boolean | null;
  hint: string | null;
}

export interface HostStats {
  disk: HostDiskWatch;
  memory: HostMemoryWatch;
}

export interface RegenicDesktop {
  apiOrigin: string;
  /** Locale resolved before the first paint. Absent outside the desktop shell. */
  locale?: Locale;
  /** Changes when the desktop process creates its windows. */
  boot?: string;
  getApiOrigin: () => Promise<string>;
  getKernelSettings: () => Promise<KernelSettingsView>;
  getDatabaseSettings: () => Promise<DatabaseSettingsView>;
  testDatabaseSettings: (connectionString?: string) => Promise<void>;
  setDatabaseSettings: (input: DatabaseSettingsInput) => Promise<DatabaseSettingsView>;
  getSemanticRuntime: () => Promise<SemanticRuntimeView>;
  setSemanticVisual: (enabled: boolean) => Promise<SemanticRuntimeView>;
  semanticAction: (action: SemanticAction, visualEnabled?: boolean, launchSettings?: SemanticLaunchSettings) => Promise<SemanticRuntimeView>;
  setKernelSettings: (input: {
    mode: KernelMode;
    origin?: string;
  }) => Promise<KernelSettingsView>;
  pickDirectory: () => Promise<string | null>;
  restartKernel?: () => Promise<void>;
  openPath?: (target: string) => Promise<string>;
  openTerminal?: (script: string) => Promise<void>;
  pickDataDirectory: () => Promise<DataDirectoryPlan | null>;
  setDataDirectory: (input: {
    path: string;
    action: DataDirectoryAction;
  }) => Promise<KernelSettingsView>;
  resolveSourceRetention: (input: {
    action: "keep" | "discard";
  }) => Promise<KernelSettingsView>;
  setLocale: (locale: Locale) => Promise<Locale>;
  onApiOriginChanged: (listener: (origin: string) => void) => () => void;
  onLocaleChanged: (listener: (locale: Locale) => void) => () => void;
  showConsole: () => Promise<void>;
  quitApp: () => Promise<void>;
  openExternal: (url: string) => Promise<void>;
  openAttachment: (input: { eventId: string; partIndex: number; filename: string }) => Promise<void>;
  readAttachment: (input: { eventId: string; partIndex: number; filename: string }) => Promise<{
    mediaType: string;
    dataBase64: string;
  }>;
  getHostStats: () => Promise<HostStats>;
  reportOpenConversation: (input: { threadId: string | null; nav: string }) => void;
  reportPageVisibility: (state: string) => void;
  syncExtensions?: () => Promise<unknown>;
  localAppHost?: () => Promise<boolean>;
  localAppPluginState?: () => Promise<Record<string, unknown>>;
  installLocalAppPlugin?: (id: string, version?: string) => Promise<{
    id: string;
    version: string;
    restart_required: boolean;
    notes: string[];
  }>;
  setLocalAppPluginEnabled?: (id: string, enabled: boolean) => Promise<void>;
  uninstallLocalAppPlugin?: (id: string, purgeData: boolean) => Promise<void>;
  rollbackLocalAppPlugin?: (id: string, confirmed: boolean) => Promise<void>;
  listExtensions: () => Promise<Array<{
    id: string;
    name: string;
    status: "starting" | "ready" | "unavailable";
    reason?: string;
    pages: ExtensionPageNav[];
    managed?: boolean;
  }>>;
  onExtensionsChanged: (listener: (items: Array<{
    id: string;
    name: string;
    status: "starting" | "ready" | "unavailable";
    reason?: string;
    pages: ExtensionPageNav[];
    managed?: boolean;
  }>) => void) => () => void;
  showExtension: (extensionId: string, pageId: string, query?: string) => Promise<void>;
  hideExtension: () => void;
  setExtensionBounds: (bounds: { x: number; y: number; width: number; height: number }) => void;
  extensionSummary: (recipeId: string) => Promise<{
    extension_id?: string;
    items: Array<{ label: string; value: string; hint?: string }>;
    page?: { page_id: string; query?: string };
  } | null>;
  removeExtension: (id: string) => Promise<void>;
  onExtensionOpen: (listener: (payload: {
    target: string;
    thread_id?: string;
    event_id?: string;
    recipe_id?: string;
    run_id?: string;
  }) => void) => () => void;
  onExtensionOpenFailed: (listener: () => void) => () => void;
}

declare global {
  interface Window {
    regenic: RegenicDesktop;
  }
}

export {};
