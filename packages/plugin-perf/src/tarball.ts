import { execFile as execFileCallback } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import { countPluginManifests, writePluginManifests } from "./manifests";

const execFile = promisify(execFileCallback);

export interface PluginTarballMeasurement {
  plugins: number;
  unpack: LatencyStats;
  loaded: number;
  control: LatencyStats;
  control_loaded: number;
}

export async function measurePluginTarball(
  pluginCount: number,
  options: SampleOptions,
): Promise<PluginTarballMeasurement> {
  const root = await mkdtemp(join(tmpdir(), "regenic-plugin-perf-tar-"));
  const packed = join(root, "packed");
  const emptyPacked = join(root, "empty-packed");
  const archive = join(root, "plugins.tgz");
  const emptyArchive = join(root, "empty.tgz");
  let seq = 0;
  try {
    await mkdir(packed, { recursive: true });
    await mkdir(emptyPacked, { recursive: true });
    await writePluginManifests(packed, pluginCount);
    await pack(archive, packed);
    await pack(emptyArchive, emptyPacked);
    const unpack = await measureSamples(
      () => unpackAndCount(root, archive, seq++),
      options,
    );
    const control = await measureSamples(
      () => unpackAndCount(root, emptyArchive, seq++),
      options,
    );
    return {
      plugins: pluginCount,
      unpack: unpack.latency,
      loaded: unpack.last,
      control: control.latency,
      control_loaded: control.last,
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function pack(archive: string, directory: string): Promise<void> {
  await execFile("tar", ["-czf", archive, "-C", directory, "."]);
}

async function unpackAndCount(root: string, archive: string, seq: number): Promise<number> {
  const dest = join(root, `unpacked-${seq}`);
  await mkdir(dest, { recursive: true });
  await execFile("tar", ["-xzf", archive, "-C", dest]);
  return countPluginManifests(dest);
}
