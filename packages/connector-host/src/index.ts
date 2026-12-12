import { createRequire } from "node:module";
import type { ChannelDriver, TaskExecutor } from "@regenic/domain";
import {
  dshPromptStoreFor,
  dshSessionDriver,
  dshTaskExecutor,
  dropDshPromptStore,
  handleDshPublicRpc,
  questionPromptId,
  type DshRpcHttpResult,
} from "@regenicapi/dsh-connector";
import { createDshHostRpcServices } from "./dsh-host-services";

export { createDshHostRpcServices };

const nodeRequire = createRequire(__filename);

/**
 * Deployment-owned bundle. API and Sync Core depend on this host boundary,
 * never on individual connector implementation packages.
 */
export const BUILTIN_CONNECTOR_SPECS = [
  "@regenicapi/dsh-connector",
  "@regenicapi/feishu-connector",
  "@regenicapi/cursor-connector",
  "@regenicapi/server-app-connector",
] as const;

const OPTIONAL_CHANNEL_DRIVERS: Array<{ spec: string; exportName: string }> = [
  { spec: "@regenicapi/feishu-connector", exportName: "feishuChatDriver" },
  { spec: "@regenicapi/cursor-connector", exportName: "cursorAgentDriver" },
  { spec: "@regenicapi/server-app-connector", exportName: "serverAppDriver" },
];

function optionalExport<T>(pkg: string, name: string): T | null {
  try {
    const mod = nodeRequire(pkg) as Record<string, unknown>;
    const value = mod[name];
    return value == null ? null : value as T;
  } catch {
    return null;
  }
}

export interface BuiltinDriverBinding {
  spec: string;
  driver: ChannelDriver;
}

export interface BuiltinExecutorBinding {
  spec: string;
  executor: TaskExecutor;
}

/** Official drivers. Feishu / Cursor / Server App load only when this is called, not at kernel import. */
export function builtinDriverBindings(): BuiltinDriverBinding[] {
  const bindings: Array<{ spec: string; driver: ChannelDriver | null }> = [
    { spec: "@regenicapi/dsh-connector", driver: dshSessionDriver },
    ...OPTIONAL_CHANNEL_DRIVERS.map((item) => ({
      spec: item.spec,
      driver: optionalExport<ChannelDriver>(item.spec, item.exportName),
    })),
  ];
  return bindings.filter((item): item is BuiltinDriverBinding => item.driver != null);
}

export function builtinChannelDrivers(): ChannelDriver[] {
  return builtinDriverBindings().map((item) => item.driver);
}

export function builtinTaskExecutors(): TaskExecutor[] {
  return builtinExecutorBindings().map((item) => item.executor);
}

export function builtinExecutorBindings(): BuiltinExecutorBinding[] {
  return [{ spec: "@regenicapi/dsh-connector", executor: dshTaskExecutor }];
}

/**
 * Compatibility bridge for the DSH public transport. The protocol handler
 * stays in the connector. Creating services lists installations and polls,
 * so that half lives here.
 */
export const dshPublicTransport = {
  createServices: createDshHostRpcServices,
  handle: handleDshPublicRpc,
};

export type { DshRpcHttpResult };
export {
  dshPromptStoreFor,
  dshSessionDriver,
  dropDshPromptStore,
  questionPromptId,
};
