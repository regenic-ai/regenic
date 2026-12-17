/**
 * Complexity gate for the CI host. Capacity curves stay in the bench.
 */
export const PLUGIN_MOUNT_CI = {
  plugins: 4,
  doubled: 8,
  samples: 5,
  warmup: 1,
  /** cycle p50(2n) / cycle p50(n). Linear mount stays near 2. */
  mountGrowth: 4,
  /** inject-chain p50(2n) / chain p50(n). Source-first apply stays near 2. */
  chainGrowth: 6,
} as const;

export const PLUGIN_CHURN_CI = {
  cycles: 20,
  doubled: 40,
  /** Later cycles p50 / earlier cycles p50. A leak usually moves this well above 1. */
  secondToFirst: 4,
  cycleGrowth: 4,
} as const;

export const PLUGIN_HOT_RELOAD_CI = {
  cycles: 8,
  doubled: 16,
  samples: 5,
  warmup: 1,
  /** reload p50(2n) / reload p50(n). Linear replace stays near 2. */
  reloadGrowth: 4,
} as const;

export const PLUGIN_COLD_LOAD_CI = {
  plugins: 16,
  doubled: 32,
  samples: 5,
  warmup: 1,
  /** p50(2n) / p50(n). Linear stays near 2; sub-millisecond samples jitter past 4. */
  loadGrowth: 8,
} as const;

export const PLUGIN_TARBALL_CI = {
  plugins: 8,
  doubled: 16,
  samples: 3,
  warmup: 1,
  /** unpack p50(2n) / unpack p50(n). Linear extract stays near 2. */
  unpackGrowth: 4,
} as const;

export const PLUGIN_WATCH_CI = {
  files: 16,
  doubled: 32,
  samples: 5,
  warmup: 1,
  /** detect p50(2n) / detect p50(n). Directory size should not dominate. */
  detectGrowth: 4,
} as const;

export const PLUGIN_INVENTORY_CI = {
  extras: 8,
  doubled: 16,
  firstParty: 2,
  samples: 21,
  warmup: 3,
  listGrowth: 4,
} as const;
