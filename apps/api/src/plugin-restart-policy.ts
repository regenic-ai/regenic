import type { KernelRestartPolicy } from "./kernel-supervisor";
import { PluginApplyJournal } from "./plugin-apply-journal";

const MAX_ATTEMPTS = 2;

export function pluginRestartPolicy(journal: PluginApplyJournal): KernelRestartPolicy {
  return {
    async prepare() {
      const pending = await journal.active();
      if (!pending) return;
      await journal.update(pending.id, (op) => op.attempts >= MAX_ATTEMPTS || op.deadline <= journal.now()
        ? { phase: "failed", error: "Supervisor restarted after the operation recovery budget was exhausted." }
        : { phase: "restarting", attempts: op.attempts + 1 });
    },
    async acknowledge(operationId) {
      let accepted = false;
      await journal.update(operationId, (op) => {
        if (op.phase !== "draining" || op.attempts >= MAX_ATTEMPTS || op.deadline <= journal.now()) return null;
        accepted = true;
        return { phase: "restarting", attempts: op.attempts + 1 };
      });
      if (!accepted) throw new Error("Restart operation is not eligible.");
    },
    async afterExit(acknowledgedOperation) {
      const pending = await journal.active();
      if (!pending) return "exit";
      let decision: "restart" | "retry" | "exit" = "exit";
      await journal.update(pending.id, (op) => {
        if (op.deadline > journal.now()) {
          if (op.id === acknowledgedOperation && op.phase === "restarting" && op.attempts <= MAX_ATTEMPTS) {
            decision = "restart";
            return null;
          }
          if (op.attempts < MAX_ATTEMPTS) {
            decision = "retry";
            return { phase: "restarting", attempts: op.attempts + 1 };
          }
        }
        decision = "restart";
        return { phase: "failed", error: "Core restart did not complete within its recovery budget." };
      });
      return decision;
    },
  };
}
