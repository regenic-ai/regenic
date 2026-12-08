import { statfs } from "node:fs/promises";
import { dirname } from "node:path";

const GIGABYTE = 1024 * 1024 * 1024;

/** Same critical line as the desktop disk watch: under 1 GB free, or under 5%. */
export const WORKSPACE_CRITICAL_FREE_BYTES = GIGABYTE;
export const WORKSPACE_CRITICAL_FREE_RATIO = 0.05;

export const WORKSPACE_PAUSED_MESSAGE =
  "Automations are paused until this computer has disk space again.";

export interface WorkspaceDiskSample {
  total_bytes: number;
  free_bytes: number;
}

export function workspaceDiskCritical(sample: WorkspaceDiskSample): boolean {
  if (sample.total_bytes <= 0) {
    return false;
  }
  const ratio = sample.free_bytes / sample.total_bytes;
  return (
    sample.free_bytes < WORKSPACE_CRITICAL_FREE_BYTES ||
    ratio < WORKSPACE_CRITICAL_FREE_RATIO
  );
}

export function volumeFromStatfs(info: {
  bsize: bigint | number;
  blocks: bigint | number;
  bavail: bigint | number;
}): WorkspaceDiskSample {
  const block = Number(info.bsize);
  const total = Number(info.blocks) * block;
  const free = Number(info.bavail) * block;
  if (!Number.isFinite(total) || total <= 0) {
    return { total_bytes: 0, free_bytes: 0 };
  }
  return {
    total_bytes: total,
    free_bytes: Number.isFinite(free) ? Math.max(0, Math.min(total, free)) : 0,
  };
}

/**
 * One hold for the computer that stores this kernel's data.
 * A full disk stays held until a later read shows the volume is above the critical line.
 */
export class WorkspaceDiskHold {
  private sawFull = false;

  constructor(private readonly read: () => Promise<WorkspaceDiskSample[]>) {}

  noteFull(): void {
    this.sawFull = true;
  }

  async paused(): Promise<boolean> {
    let samples: WorkspaceDiskSample[] = [];
    try {
      samples = await this.read();
    } catch {
      samples = [];
    }
    const readable = samples.filter((sample) => sample.total_bytes > 0);
    const critical = readable.some((sample) => workspaceDiskCritical(sample));
    if (readable.length > 0 && !critical) {
      this.sawFull = false;
      return false;
    }
    return critical || this.sawFull;
  }
}

export async function readStoreVolumes(input: {
  blobRoot?: string;
  database?: string;
} | null | undefined): Promise<WorkspaceDiskSample[]> {
  const paths = new Set<string>();
  if (input?.blobRoot) {
    paths.add(input.blobRoot);
  }
  if (input?.database) {
    paths.add(dirname(input.database));
  }
  const samples: WorkspaceDiskSample[] = [];
  for (const path of paths) {
    try {
      samples.push(volumeFromStatfs(await statfs(path)));
    } catch {
      samples.push({ total_bytes: 0, free_bytes: 0 });
    }
  }
  return samples;
}
