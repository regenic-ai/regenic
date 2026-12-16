import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";

export async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

const pendingWrites = new Map<string, Promise<void>>();

export async function writeJson(file: string, value: unknown): Promise<void> {
  const destination = resolve(file);
  const contents = `${JSON.stringify(value, null, 2)}\n`;
  // Heartbeat and boot transitions can write the same file concurrently.
  // Publish them in call order so an older heartbeat cannot replace a newer phase.
  const previous = pendingWrites.get(destination);
  const write = (previous ?? Promise.resolve()).catch(() => undefined).then(async () => {
    await mkdir(dirname(destination), { recursive: true });
    const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, contents, { flag: "wx" });
      await rename(temporary, destination);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
  });
  pendingWrites.set(destination, write);
  try {
    await write;
  } finally {
    if (pendingWrites.get(destination) === write) pendingWrites.delete(destination);
  }
}
