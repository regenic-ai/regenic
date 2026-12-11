import { spawn } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appleActivateTerminal, appleDoScript } from "../shared/terminal-script";

const MAX_SCRIPT_CHARS = 8_000;

export async function openTerminalScript(script: string): Promise<void> {
  if (typeof script !== "string" || script.length === 0 || script.length > MAX_SCRIPT_CHARS || script.includes("\0")) {
    throw new Error("invalid terminal script");
  }
  const dir = await mkdtemp(join(tmpdir(), "regenic-setup-"));
  const file = join(dir, "setup.sh");
  await writeFile(file, `#!/bin/bash\n${script}\n`, { mode: 0o700 });
  if (process.platform === "darwin") {
    await run("osascript", ["-e", appleDoScript(file), "-e", appleActivateTerminal()]);
    return;
  }
  if (process.platform === "win32") {
    detach("cmd.exe", ["/c", "start", "cmd", "/k", file]);
    return;
  }
  detach("x-terminal-emulator", ["-e", "bash", file]);
}

function run(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: "ignore" });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} exited ${code ?? "unknown"}`));
    });
  });
}

function detach(command: string, args: string[]): void {
  const child = spawn(command, args, { detached: true, stdio: "ignore" });
  child.unref();
}
