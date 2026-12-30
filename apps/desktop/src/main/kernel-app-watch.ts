export type KernelAppsWatchBody = {
  host?: string;
  settled?: boolean;
  apps?: Array<{ status?: string }>;
};

/** What the desktop should do after one read of the kernel app list. */
export function kernelAppWatchAction(body: KernelAppsWatchBody | null): "retry" | "update" | "stop" {
  if (!body) return "retry";
  if (body.host !== "kernel") return "stop";
  return "update";
}

export function kernelAppsPending(body: KernelAppsWatchBody): boolean {
  return body.settled === false || (body.apps ?? []).some((item) => item.status === "starting");
}
