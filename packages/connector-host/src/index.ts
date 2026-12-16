import type { ChannelDriver, TaskExecutor } from "@regenic/domain";
import { createDshHostRpcServices } from "./dsh-host-services";
import { configureLegacyConnectorResolution, legacyExport } from "./legacy-connectors";

export { configureLegacyConnectorResolution };

export { createDshHostRpcServices };

/**
 * Official connector npm ids. Legacy kernel load resolves these from
 * REGENIC_PLUGIN_DIR or node_modules when REGENIC_LEGACY_PLUGINS is on.
 */
export const BUILTIN_CONNECTOR_SPECS = [
  "@regenicapi/dsh-connector",
  "@regenicapi/feishu-connector",
  "@regenicapi/cursor-connector",
  "@regenicapi/server-app-connector",
] as const;

const DSH_SPEC = "@regenicapi/dsh-connector";

const OPTIONAL_CHANNEL_DRIVERS: Array<{ spec: string; exportName: string }> = [
  { spec: DSH_SPEC, exportName: "dshSessionDriver" },
  { spec: "@regenicapi/feishu-connector", exportName: "feishuChatDriver" },
  { spec: "@regenicapi/cursor-connector", exportName: "cursorAgentDriver" },
  { spec: "@regenicapi/server-app-connector", exportName: "serverAppDriver" },
];

const OPTIONAL_EXECUTORS: Array<{ spec: string; exportName: string }> = [
  { spec: DSH_SPEC, exportName: "dshTaskExecutor" },
];

export interface BuiltinDriverBinding {
  spec: string;
  driver: ChannelDriver;
}

export interface BuiltinExecutorBinding {
  spec: string;
  executor: TaskExecutor;
}

/** Official drivers from installed @regenicapi/* packages (lazy require). */
export function builtinDriverBindings(): BuiltinDriverBinding[] {
  return OPTIONAL_CHANNEL_DRIVERS.flatMap((item) => {
    const driver = legacyExport<ChannelDriver>(item.spec, item.exportName);
    return driver ? [{ spec: item.spec, driver }] : [];
  });
}

export function builtinChannelDrivers(): ChannelDriver[] {
  return builtinDriverBindings().map((item) => item.driver);
}

export function builtinTaskExecutors(): TaskExecutor[] {
  return builtinExecutorBindings().map((item) => item.executor);
}

export function builtinExecutorBindings(): BuiltinExecutorBinding[] {
  return OPTIONAL_EXECUTORS.flatMap((item) => {
    const executor = legacyExport<TaskExecutor>(item.spec, item.exportName);
    return executor ? [{ spec: item.spec, executor }] : [];
  });
}

function dshRpcHandle(
  ...args: Parameters<
    NonNullable<
      typeof import("@regenicapi/dsh-connector")["handleDshPublicRpc"]
    >
  >
): ReturnType<
  NonNullable<typeof import("@regenicapi/dsh-connector")["handleDshPublicRpc"]>
> {
  const handle = legacyExport<
    NonNullable<typeof import("@regenicapi/dsh-connector")["handleDshPublicRpc"]>
  >(
    DSH_SPEC,
    "handleDshPublicRpc",
  );
  if (!handle) {
    throw new Error("@regenicapi/dsh-connector is not installed");
  }
  return handle(...args);
}

/**
 * Compatibility bridge for the DSH public transport. The protocol handler
 * stays in the connector. Creating services lists installations and polls,
 * so that half lives here.
 */
export const dshPublicTransport = {
  createServices: createDshHostRpcServices,
  handle: dshRpcHandle,
};

export type { DshRpcHttpResult } from "@regenicapi/dsh-connector";

export function dshPromptStoreFor(
  ...args: Parameters<(typeof import("@regenicapi/dsh-connector"))["dshPromptStoreFor"]>
) {
  const fn = legacyExport<(typeof import("@regenicapi/dsh-connector"))["dshPromptStoreFor"]>(
    DSH_SPEC,
    "dshPromptStoreFor",
  );
  if (!fn) {
    throw new Error("@regenicapi/dsh-connector is not installed");
  }
  return fn(...args);
}

export function dropDshPromptStore(
  ...args: Parameters<(typeof import("@regenicapi/dsh-connector"))["dropDshPromptStore"]>
) {
  const fn = legacyExport<(typeof import("@regenicapi/dsh-connector"))["dropDshPromptStore"]>(
    DSH_SPEC,
    "dropDshPromptStore",
  );
  if (!fn) {
    throw new Error("@regenicapi/dsh-connector is not installed");
  }
  return fn(...args);
}

export function questionPromptId(
  ...args: Parameters<(typeof import("@regenicapi/dsh-connector"))["questionPromptId"]>
) {
  const fn = legacyExport<(typeof import("@regenicapi/dsh-connector"))["questionPromptId"]>(
    DSH_SPEC,
    "questionPromptId",
  );
  if (!fn) {
    throw new Error("@regenicapi/dsh-connector is not installed");
  }
  return fn(...args);
}

let cachedDshSessionDriver: ChannelDriver | undefined;

function loadDshSessionDriver(): ChannelDriver {
  if (!cachedDshSessionDriver) {
    const driver = legacyExport<ChannelDriver>(DSH_SPEC, "dshSessionDriver");
    if (!driver) {
      throw new Error("@regenicapi/dsh-connector is not installed");
    }
    cachedDshSessionDriver = driver;
  }
  return cachedDshSessionDriver;
}

/** Lazy binding for tests and catalog helpers when the DSH package is installed. */
export const dshSessionDriver: ChannelDriver = new Proxy({} as ChannelDriver, {
  get(_target, prop) {
    const driver = loadDshSessionDriver();
    const value = driver[prop as keyof ChannelDriver];
    return typeof value === "function"
      ? (value as (...args: unknown[]) => unknown).bind(driver)
      : value;
  },
});