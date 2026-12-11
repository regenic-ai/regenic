import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import { createHost } from "@regenic/plugin-host";
import { injectingPlugin, noopPlugin, providingPlugin } from "./plugins";

export interface PluginMountMeasurement {
  plugins: number;
  independent: LatencyStats;
  chain: LatencyStats;
  chain_to_independent: number;
  last_ready_ms: number;
  control: LatencyStats;
}

export async function measurePluginMount(
  plugins: number,
  options: SampleOptions,
): Promise<PluginMountMeasurement> {
  const independent = await measureSamples(() => mountIndependent(plugins), options);
  const chain = await measureSamples(() => mountChain(plugins), options);
  const control = await measureSamples(() => mountIndependent(1), options);
  return {
    plugins,
    independent: independent.latency,
    chain: chain.latency,
    chain_to_independent: Number(
      (chain.latency.p50_ms / Math.max(independent.latency.p50_ms, 0.001)).toFixed(3),
    ),
    last_ready_ms: chain.last.ready_ms,
    control: control.latency,
  };
}

async function mountIndependent(count: number): Promise<{ mounted: number; ready_ms: number }> {
  const host = await createHost();
  try {
    for (let index = 0; index < count; index += 1) {
      await host.plugin(noopPlugin(`noop-${index}`));
    }
  } finally {
    await host.dispose();
  }
  return { mounted: count, ready_ms: 0 };
}

async function mountChain(count: number): Promise<{ mounted: number; ready_ms: number }> {
  const host = await createHost();
  let ready_ms = 0;
  try {
    await host.plugin(providingPlugin("source", "svc-0"));
    for (let index = 1; index < count; index += 1) {
      const started = performance.now();
      await host.plugin(injectingPlugin(`link-${index}`, `svc-${index}`, `svc-${index - 1}`));
      ready_ms = performance.now() - started;
    }
  } finally {
    await host.dispose();
  }
  return { mounted: count, ready_ms };
}
