import type { ChannelDriver, TaskExecutor } from "@regenic/domain";
import { cursorAgentDriver } from "@regenicapi/cursor-connector";
import {
  dshPromptStoreFor,
  dshSessionDriver,
  dshTaskExecutor,
  dropDshPromptStore,
  handleDshPublicRpc,
  questionPromptId,
  type DshRpcHttpResult,
} from "@regenicapi/dsh-connector";
import { feishuChatDriver } from "@regenicapi/feishu-connector";
import { serverAppDriver } from "@regenicapi/server-app-connector";
import { createDshHostRpcServices } from "./dsh-host-services";

export { createDshHostRpcServices };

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

export function builtinChannelDrivers(): ChannelDriver[] {
  return [
    dshSessionDriver,
    feishuChatDriver,
    cursorAgentDriver,
    serverAppDriver,
  ];
}

export function builtinTaskExecutors(): TaskExecutor[] {
  return [dshTaskExecutor];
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
  cursorAgentDriver,
  dshPromptStoreFor,
  dshSessionDriver,
  dropDshPromptStore,
  feishuChatDriver,
  questionPromptId,
  serverAppDriver,
};
