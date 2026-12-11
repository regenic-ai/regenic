import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import { createHost } from "@regenic/plugin-host";
import { noopPlugin, providingPlugin } from "./plugins";

export interface PluginHotReloadMeasurement {
  cycles: number;
  reload: LatencyStats;
  control: LatencyStats;
}

export async function measurePluginHotReload(
  cycles: number,
  options: SampleOptions,
): Promise<PluginHotReloadMeasurement> {
  const reload = await measureSamples(() => reloadProviding(cycles), options);
  const control = await measureSamples(() => reloadNoop(cycles), options);
  return {
    cycles,
    reload: reload.latency,
    control: control.latency,
  };
}

/** Host-level replace: dispose the provider, then mount a successor for the same service. */
export async function replaceProvidingOnce(): Promise<{ before: string; after: string }> {
  const host = await createHost();
  try {
    const first = await host.plugin(providingPlugin("hot-before", "svc"));
    const before = serviceName(host, "svc");
    await first.dispose();
    await host.plugin(providingPlugin("hot-after", "svc"));
    const after = serviceName(host, "svc");
    return { before, after };
  } finally {
    await host.dispose();
  }
}

function serviceName(host: Awaited<ReturnType<typeof createHost>>, name: string): string {
  const value = (host.get as (service: string) => { name: string })(name);
  return value.name;
}

async function reloadProviding(cycles: number): Promise<number> {
  const host = await createHost();
  try {
    let handle = await host.plugin(providingPlugin("hot-0", "svc"));
    for (let index = 1; index <= cycles; index += 1) {
      await handle.dispose();
      handle = await host.plugin(providingPlugin(`hot-${index}`, "svc"));
    }
    await handle.dispose();
  } finally {
    await host.dispose();
  }
  return cycles;
}

async function reloadNoop(cycles: number): Promise<number> {
  const host = await createHost();
  try {
    let handle = await host.plugin(noopPlugin("noop-0"));
    for (let index = 1; index <= cycles; index += 1) {
      await handle.dispose();
      handle = await host.plugin(noopPlugin(`noop-${index}`));
    }
    await handle.dispose();
  } finally {
    await host.dispose();
  }
  return cycles;
}
