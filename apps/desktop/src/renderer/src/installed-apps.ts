/**
 * Mine is a projection of two records that stay separate:
 * marketplace apps the plugin manager has added, and connections the kernel
 * already has. This module does not import either owner.
 *
 * A loaded plugin package is not a connection. This list only includes
 * installations, so removing an app does not leave its package here, and a
 * package still loaded in the process does not count as an account.
 */

export interface KernelInstallation {
  id: string;
  connectorType: string;
  label: string;
  status: string;
}

export interface KernelCatalogItem {
  connectorType: string;
  title: string;
}

export interface KernelSurface {
  key: string;
  connectorType: string | null;
  name: string;
  installationIds: string[];
  needsAttention: boolean;
}

export function appIsOnKernel(
  connectorTypes: readonly string[],
  installedTypes: ReadonlySet<string>,
): boolean {
  return connectorTypes.some((type) => installedTypes.has(type));
}

export function kernelSurfaces(input: {
  installations: readonly KernelInstallation[];
  catalog: readonly KernelCatalogItem[];
  coveredTypes: ReadonlySet<string>;
}): KernelSurface[] {
  const titles = new Map(
    input.catalog.map((item) => [item.connectorType, item.title.trim()]),
  );
  const surfaces: KernelSurface[] = [];
  const shownTypes = new Set(input.coveredTypes);
  const byType = new Map<string, KernelInstallation[]>();
  for (const item of input.installations) {
    const list = byType.get(item.connectorType) ?? [];
    list.push(item);
    byType.set(item.connectorType, list);
  }
  for (const [connectorType, items] of byType) {
    if (shownTypes.has(connectorType)) continue;
    const title = titles.get(connectorType);
    const label = items.map((item) => item.label.trim()).find((item) => item.length > 0);
    surfaces.push({
      key: `connection:${connectorType}`,
      connectorType,
      name: title || label || connectorType,
      installationIds: items.map((item) => item.id),
      needsAttention: items.some((item) => item.status === "needs_attention"),
    });
    shownTypes.add(connectorType);
  }
  return surfaces;
}
