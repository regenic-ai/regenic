export const KERNEL_PROTOCOL = "regenic-kernel-v1";

export type KernelControlType = "hello" | "ready" | "restart";

export function kernelEnvelope(value: unknown): (Record<string, unknown> & { request_id: string }) | null {
  if (!value || typeof value !== "object") return null;
  const message = value as Record<string, unknown>;
  if (message.protocol !== KERNEL_PROTOCOL || typeof message.request_id !== "string" || !message.request_id) return null;
  return { ...message, request_id: message.request_id };
}
