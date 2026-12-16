import type { KernelRestartPolicy } from "./kernel-supervisor";
import { acceptKernelHandover, claimKernelSpawn, kernelExitContinues, PluginApplyJournal } from "./plugin-apply-journal";

export function pluginRestartPolicy(journal: PluginApplyJournal): KernelRestartPolicy {
  return {
    async prepare() {
      // A corrupt journal fails here so the supervisor can still boot without apply tracking.
      await journal.active();
    },
    async acknowledge(operationId) {
      let accepted = false;
      await journal.update(operationId, (op) => {
        const patch = acceptKernelHandover(op, journal.now());
        accepted = patch !== null;
        return patch;
      });
      if (!accepted) throw new Error("Restart operation is not eligible.");
    },
    async claimSpawn() {
      const pending = await journal.active();
      if (!pending) return true;
      let spawn = true;
      await journal.update(pending.id, (op) => {
        const decision = claimKernelSpawn(op, journal.now());
        spawn = decision.spawn;
        return decision.patch;
      });
      return spawn;
    },
    async afterExit() {
      const pending = await journal.active();
      if (!pending) return "exit";
      let decision: "restart" | "exit" = "exit";
      await journal.update(pending.id, (op) => {
        const next = kernelExitContinues(op, journal.now());
        decision = next.spawn ? "restart" : "exit";
        return next.patch;
      });
      return decision;
    },
  };
}
