import { randomUUID } from "node:crypto";

let controller: "runner" | "desktop" | null = null;
const pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
let listening = false;
export function kernelController() { return process.connected ? controller : null; }
export async function kernelControlRequest(type: string, operationId?: string): Promise<unknown> {
  if (!process.send || !process.connected) throw new Error("No kernel supervisor is connected.");
  if (!listening) {
    listening = true;
    process.on("message", (value: unknown) => {
      const reply = value as { protocol?: string; request_id?: string; error?: string };
      if (reply?.protocol !== "regenic-kernel-v1" || !reply.request_id) return;
      const waiter = pending.get(reply.request_id);
      if (!waiter) return;
      pending.delete(reply.request_id); clearTimeout(waiter.timer);
      if (reply.error) waiter.reject(new Error(reply.error)); else waiter.resolve(reply);
    });
  }
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error("Kernel supervisor did not acknowledge the operation.")); }, 2_000);
    pending.set(id, { resolve, reject, timer });
    process.send!({ protocol: "regenic-kernel-v1", type, request_id: id, operation_id: operationId }, (error) => {
      if (error) { clearTimeout(timer); pending.delete(id); reject(error); }
    });
  });
}
export async function initializeKernelControl(): Promise<void> {
  try {
    const reply = await kernelControlRequest("hello") as { controller?: string };
    if (reply.controller === "runner" || reply.controller === "desktop") controller = reply.controller;
  } catch { controller = null; }
}
