export { DataVersions } from "./data-version";
export {
  APP_HOST_DISABLED,
  DeploymentError,
  appHostEnabled,
  appPluginInstallError,
  authorizePluginWrite,
  cliCredential,
  deploymentMode,
  pluginWriteDeniedMessage,
  hasProxyHeaders,
  isLoopbackAddress,
  isLoopbackHost,
  localRequestRejection,
  pluginAccessError,
  pluginWriteIsRemote,
  type DeploymentMode,
  type PluginWriteScope,
} from "./deploy";
export {
  findRecordKey,
  identitiesOverlap,
  identityKeys,
  mergeIdentity,
  resolveIdentity,
  type PluginIdentity,
} from "./plugin-id";
export { LockHeldError, acquireLock, lockKey, readLockHolder, type HeldLock } from "./lock";
export {
  runRequirements,
  validateRequirements,
  type CommandExecutor,
  type RegisteredCheck,
  type RequirementResult,
} from "./requirements";
export {
  PluginError,
  type Manifest,
  type NpmInstallOrigin,
  type OpenOptions,
  type PluginEntry,
  type PluginSource,
} from "./types";
export {
  directoryFingerprint,
  encodePluginId,
  installedPackageDirectory,
  managedAppDirectoriesSync,
  managedLoadPaths,
  managedLoadPathsSync,
  resolvePluginDataRoot,
} from "./layout";
export {
  installRestartRequired,
  kernelRestartRequired,
  readManifest,
} from "./manifest";
export { PluginSystem } from "./system";
export {
  AppProcessHost,
  appLoopbackUrl,
  appProtocolSupported,
  type AppHostApp,
  type AppHostManifest,
  type AppHostOptions,
  type AppHostStatus,
} from "./app-host";
export {
  APP_HEALTH_INTERVAL_MS,
  APP_HEALTH_START_MS,
  waitForAppHealth,
  type AppHealthResult,
} from "./app-health";
export { rememberOutgoing, type OutgoingEntry } from "./outgoing-journal";
export { startWatchdog, type WatchdogOptions } from "./watchdog";
export { listenBootProbe, protectBoot, type ProtectBootOptions } from "./boot";
export {
  CatalogError,
  NO_CHANGELOG,
  compareSemver,
  findCatalogPlugin,
  mergeCatalogs,
  parseCatalog,
  parseSearchText,
  searchCatalog,
  type Catalog,
  type CatalogPage,
  type CatalogPlugin,
  type CatalogQuery,
  type CatalogSource,
  type CatalogVersion,
  type SourceRank,
} from "./catalog";
export { MarketBuildError, buildMarket, extractChangelog, type MarketBuildConfig } from "./market-build";
export {
  authorizeAppWrite,
  forwardExtensionRequest,
  issuePageToken,
  pageTokenUsable,
  permissionEnforcementLabel,
  pluginPageOrigin,
  proxyHeaders,
  verifyAssertion,
} from "./app-access";
export {
  DIVERGENCE_NOTICE,
  authoritativeManifest,
  autoUpdateDecision,
  dependencyLockMatches,
  exportPluginManifest,
  hashText,
  lockedRegistry,
  manualUpdate,
  noteLocalDivergence,
  recordInstalledRelease,
  permissionAdditions,
  permissionLabel,
  type ExportablePlugin,
  type PluginLockRecord,
} from "./manifest-policy";
export {
  connectorTrafficAllowed,
  pluginScheduleAllowed,
} from "./plugin-pause";

export {
  PluginApplyJournal,
  PluginApplyError,
  APPLY_BUDGET_ERROR,
  acceptKernelHandover,
  applyDeadline,
  applyTiming,
  atomicApplyJson,
  claimKernelSpawn,
  kernelExitContinues,
  terminalApply,
  type PluginApplyOperation,
  type PluginApplyPatch,
  type KernelSpawnDecision,
  type ApplyPhase,
} from "./apply";
export {
  changedPlugins,
  pluginRevision,
  pluginSnapshot,
  type PluginSnapshot,
  type PluginSnapshotEntry,
} from "./apply-snapshot";
