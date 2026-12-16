import { fork, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { PluginApplyJournal, terminalApply } from "./plugin-apply-journal";
import { resolvePluginDirectory } from "./plugin-directory";

/** Fixed local entry point; HTTP clients can only name an existing journal operation. */
export function runKernelRunner(entry = join(__dirname, "main.js"), env: NodeJS.ProcessEnv = process.env): { stop: () => void } {
  const directory = resolvePluginDirectory(env);
  const journal = directory ? new PluginApplyJournal(directory) : null;
  let child: ChildProcess | null = null;
  let stopping = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    stopping = true; clearTimeout(retry); clearTimeout(timer);
    if (!child) return;
    child.kill("SIGTERM");
    timer = setTimeout(() => child?.kill("SIGKILL"), 10_000);
  };
  const start = () => {
    if (stopping) return;
    const current = fork(entry, [], { env, execArgv: process.execArgv.filter((arg) => !arg.startsWith("--test")), stdio: ["ignore", "inherit", "inherit", "ipc"] });
    child = current;
    let requestedRestart = false;
    timer = setTimeout(() => current.kill("SIGKILL"), 90_000);
    const reply = (id: string, extra: object) => { if (current.connected) current.send({ protocol: "regenic-kernel-v1", request_id: id, ...extra }); };
    current.on("message", (value: unknown) => {
      const message = value as { protocol?: string; type?: string; request_id?: string; operation_id?: string };
      if (current !== child || message?.protocol !== "regenic-kernel-v1" || !message.request_id) return;
      const id = message.request_id;
      if (message.type === "hello") { reply(id, { controller: "runner" }); return; }
      if (message.type === "ready") { clearTimeout(timer); reply(id, { ready: true }); return; }
      if (message.type !== "restart" || !journal || !message.operation_id) return;
      void (async () => {
        await journal.update(message.operation_id!, (op) => {
          if (op.phase !== "draining" || op.attempts >= 2 || op.deadline <= Date.now()) {
            throw new Error("Restart operation is not eligible.");
          }
          return { phase: "restarting", attempts: op.attempts + 1 };
        });
        requestedRestart = true;
        reply(id, { accepted: true });
        // The API closes itself only after this ACK. An unresponsive old child is never overlapped.
        clearTimeout(timer);
        timer = setTimeout(() => {
          current.kill("SIGTERM");
          timer = setTimeout(() => current.kill("SIGKILL"), 5_000);
        }, 10_000);
      })().catch((error: Error) => reply(id, { error: error.message }));
    });
    current.once("error", (error) => console.error("Kernel process failed", error));
    current.once("exit", () => {
      child = null; clearTimeout(timer);
      if (stopping) return;
      void (async () => {
        const op = await journal?.active();
        if (requestedRestart && op && op.phase === "restarting" && op.attempts <= 2 && op.deadline > Date.now()) { start(); return; }
        if (op && !terminalApply(op.phase) && op.deadline > Date.now() && op.attempts < 2) {
          await journal!.update(op.id, { phase: "restarting", attempts: op.attempts + 1 });
          retry = setTimeout(start, 1_000); return;
        }
        if (op) await journal!.update(op.id, { phase: "failed", error: "Core restart did not complete within its recovery budget." });
        // One recovery boot exposes the failure and lets existing boot protection restore safe mode.
        // No pending operation means an ordinary crash belongs to the deployment supervisor.
        if (op) start(); else process.exitCode = 1;
      })().catch((error) => { console.error("Kernel recovery failed", error); process.exitCode = 1; });
    });
  };
  process.once("SIGTERM", stop); process.once("SIGINT", stop);
  void (async () => {
    const pending = await journal?.active();
    if (pending) {
      await journal!.update(pending.id, pending.attempts >= 2 || pending.deadline < Date.now()
        ? { phase: "failed", error: "Supervisor restarted after the operation recovery budget was exhausted." }
        : { phase: "restarting", attempts: pending.attempts + 1 });
    }
    start();
  })().catch((error) => {
    console.error("Kernel supervisor could not recover its journal; starting with automatic application disabled", error);
    start();
  });
  return { stop };
}
if (require.main === module) runKernelRunner();
