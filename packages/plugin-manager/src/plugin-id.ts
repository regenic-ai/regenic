/** Plugin identity: the current npm package name plus previous names. */

export interface PluginIdentity {
  id: string;
  aliases?: readonly string[];
}

/** Current id and every previous id, de-duplicated. */
export function identityKeys(identity: PluginIdentity): string[] {
  const keys = [identity.id, ...(identity.aliases ?? [])]
    .map((item) => item.trim())
    .filter(Boolean);
  return [...new Set(keys)];
}

/** True when two records are the same plugin under current or previous package names. */
export function identitiesOverlap(left: PluginIdentity, right: PluginIdentity): boolean {
  const keys = new Set(identityKeys(left));
  return identityKeys(right).some((key) => keys.has(key));
}

/** First record whose current id or aliases include `requested`. */
export function resolveIdentity<T extends PluginIdentity>(requested: string, items: readonly T[]): T | undefined {
  const needle = requested.trim();
  if (!needle) {
    return undefined;
  }
  return items.find((item) => identityKeys(item).includes(needle));
}

/** State / catalog key that matches this identity, preferring the requested current id. */
export function findRecordKey<T>(
  records: Record<string, T>,
  requested: PluginIdentity,
  aliasesOf: (value: T, key: string) => readonly string[] = () => [],
): string | undefined {
  if (Object.prototype.hasOwnProperty.call(records, requested.id)) {
    return requested.id;
  }
  for (const [key, value] of Object.entries(records)) {
    if (identitiesOverlap({ id: key, aliases: aliasesOf(value, key) }, requested)) {
      return key;
    }
  }
  return undefined;
}

/** Winner keeps its current id; every other name becomes an alias. */
export function mergeIdentity(winner: PluginIdentity, other: PluginIdentity): string[] {
  return identityKeys({
    id: winner.id,
    aliases: [...identityKeys(other), ...(winner.aliases ?? [])],
  }).filter((key) => key !== winner.id);
}
