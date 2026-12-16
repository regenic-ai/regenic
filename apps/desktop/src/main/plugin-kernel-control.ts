import type { ChildProcess } from "node:child_process";
import {
  acceptKernelHandover, claimKernelSpawn, kernelExitContinues, PluginApplyJournal,
} from "@regenic/plugin-manager";

/** True while a plugin apply owns the kernel. A side-door restart must wait. */
export async function pluginApplyBlocksKernelRestart(directory: string): Promise<boolean> {
  try {
    return Boolean(await new PluginApplyJournal(directory).active());
  } catch {
    return false;
  }
}

/** Child-only IPC; Electron remains the sole owner of its local API process. */
export function attachPluginKernelControl(child: ChildProcess, directory: string, available: () => boolean, reserve?: (active: boolean) => void): { ready: Promise<void>; afterExit: () => Promise<boolean> } {
  const journal = new PluginApplyJournal(directory);
  let requested = false;
  let exited = false;
  let handoff: Promise<void> | undefined;
  let reserved = false;
  const release = () => {
    if (!reserved) return;
    reserved = false;
    reserve?.(false);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ready = (async () => {
    const op = await journal.active();
    if (!op) return;
    await journal.update(op.id, (current) => claimKernelSpawn(current, Date.now()).patch);
  })();
  child.once("exit", () => {
    exited = true;
    clearTimeout(timer);
    if (handoff) void handoff.finally(release);
    else release();
  });
  child.on("message", (value: unknown) => {
    const message = value as { protocol?: string; type?: string; request_id?: string; operation_id?: string };
    if (message?.protocol !== "regenic-kernel-v1" || !message.request_id || !child.connected) return;
    const reply = (extra: object) => { if (child.connected) child.send({ protocol: message.protocol, request_id: message.request_id, ...extra }); };
    if (message.type === "hello") { reply(available() ? { controller: "desktop" } : { error: "Desktop kernel manager is busy." }); return; }
    if (message.type === "ready") { reply({ ready: true }); return; }
    if (message.type !== "restart" || !message.operation_id) return;
    if (reserved || !available()) {
      reply({ error: "Desktop kernel manager is busy." });
      return;
    }
    reserved = true;
    reserve?.(true);
    handoff = (async () => {
      await ready;
      const op = await journal.get(message.operation_id!);
      const patch = acceptKernelHandover(op, Date.now());
      if (!patch) throw new Error("Restart operation is not eligible.");
      await journal.update(op.id, patch);
      requested = true;
      if (exited) return;
      reply({ accepted: true });
      timer = setTimeout(() => {
        child.kill("SIGTERM");
        timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
      }, 10_000);
      // API closes after the ACK; the existing sidecar exit handler starts its replacement.
    })().catch((error: Error) => {
      release();
      reply({ error: error.message });
    }).finally(() => { handoff = undefined; });
  });
  return { ready, afterExit: async () => {
    try {
      await handoff;
      await ready;
      const op = await journal.active();
      if (!op) {
        const last = await journal.latest();
        return !(last?.phase === "failed" && last.deadline > Date.now());
      }
      if (requested) return true;
      let spawn: boolean | undefined;
      const updated = await journal.update(op.id, (current) => {
        const decision = kernelExitContinues(current, Date.now());
        spawn = decision.spawn;
        return decision.patch;
      });
      if (spawn === undefined) return !(updated.phase === "failed" && updated.deadline > Date.now());
      return spawn;
    } catch (error) { console.error("Plugin recovery failed", error); return false; }
  } };

}
