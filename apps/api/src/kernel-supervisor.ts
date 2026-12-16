import { fork } from "node:child_process";
import { KERNEL_PROTOCOL, kernelEnvelope } from "./kernel-protocol";

export interface KernelRestartPolicy {
  prepare(): Promise<void>;
  acknowledge(operationId: string): Promise<void>;
  /** Persist the attempt, then return whether this process may start. */
  claimSpawn(): Promise<boolean>;
  afterExit(acknowledgedOperation: string | null): Promise<"restart" | "exit">;
}

const STARTUP_TIMEOUT = 90_000;
const SHUTDOWN_TIMEOUT = 10_000;
const KILL_TIMEOUT = 5_000;

export function superviseKernel(entry: string, env: NodeJS.ProcessEnv, policy: KernelRestartPolicy | null) {
  let stopping = false;
  let stopChild: (() => void) | undefined;

  const removeSignalHandlers = () => {
    process.removeListener("SIGTERM", stop);
    process.removeListener("SIGINT", stop);
  };
  const stop = () => {
    if (stopping) return;
    stopping = true;
    if (stopChild) stopChild();
    else removeSignalHandlers();
  };
  const fail = (error: unknown) => {
    console.error("Kernel supervision failed", error);
    process.exitCode = 1;
    stop();
  };

  const launch = async () => {
    if (stopping) return;
    if (policy) {
      const spawn = await policy.claimSpawn();
      if (stopping) return;
      if (!spawn) {
        process.exitCode = 1;
        stop();
        return;
      }
    }
    const child = fork(entry, [], {
      env: { ...env, REGENIC_MANAGED_PARENT_PID: String(process.pid) },
      execArgv: process.execArgv.filter((arg) => !arg.startsWith("--test")),
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    let exited = false;
    let ready = false;
    let acknowledgedOperation: string | null = null;
    let request: Promise<void> | undefined;
    let timer = setTimeout(() => child.kill("SIGKILL"), STARTUP_TIMEOUT);

    const terminate = () => {
      clearTimeout(timer);
      child.kill("SIGTERM");
      timer = setTimeout(() => child.kill("SIGKILL"), KILL_TIMEOUT);
    };
    stopChild = terminate;

    const reply = (id: string, data: object) => {
      if (exited || !child.connected) return;
      child.send({ protocol: KERNEL_PROTOCOL, request_id: id, ...data }, (error) => {
        if (error && !exited && child.connected) console.error("Kernel IPC reply failed", error);
      });
    };

    child.on("message", (value: unknown) => {
      const message = kernelEnvelope(value);
      if (!message || stopping || exited) return;
      const id = message.request_id;
      switch (message.type) {
        case "hello":
          reply(id, policy ? { controller: "runner" } : {});
          break;
        case "ready":
          if (!ready) clearTimeout(timer);
          ready = true;
          reply(id, { ready: true });
          break;
        case "restart": {
          const operationId = message.operation_id;
          if (!policy || !ready || request || typeof operationId !== "string" || !operationId) {
            reply(id, { error: "Kernel restart is unavailable." });
            break;
          }
          request = policy.acknowledge(operationId).then(() => {
            acknowledgedOperation = operationId;
            if (exited || stopping) return;
            timer = setTimeout(terminate, SHUTDOWN_TIMEOUT);
            reply(id, { accepted: true });
          }, (error: unknown) => {
            request = undefined;
            reply(id, { error: error instanceof Error ? error.message : "Kernel restart failed." });
          });
          break;
        }
      }
    });
    child.on("error", (error) => console.error("Kernel process failed", error));
    child.once("exit", () => {
      exited = true;
      if (child.connected) child.disconnect();
      stopChild = undefined;
      clearTimeout(timer);
      if (stopping) {
        removeSignalHandlers();
        return;
      }
      void (async () => {
        await request;
        if (stopping) return;
        const decision = await policy?.afterExit(acknowledgedOperation);
        if (stopping) return;
        if (decision === "restart") await launch();
        else { process.exitCode = 1; stop(); }
      })().catch(fail);
    });
  };

  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  void (async () => {
    try {
      await policy?.prepare();
    } catch (error) {
      console.error("Kernel restart policy unavailable", error);
      policy = null;
    }
    await launch();
  })().catch(fail);
  return { stop };
}
