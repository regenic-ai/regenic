import {
  ChannelDriverError,
  type ChannelDriver,
  type ConnectorInstallation,
  type ConversationThread,
  type NewConnectorInstallation,
} from "@regenic/connector-contract";

/** Keep private identity keys out of catalogs, executor configs and observations. */
export function accountBinding(
  driver: ChannelDriver,
  row: NewConnectorInstallation,
): string | null {
  if (!driver.accountBinding) return null;
  const key = driver.accountBinding(row);
  if (key !== null && (typeof key !== "string" || !key.trim())) {
    throw new ChannelDriverError("invalid_config", "Invalid account binding");
  }
  return key;
}

/** Only narrow an existing organization scope. A missing pin must never widen it. */
export function messageInstallations(rows: ConnectorInstallation[], pin?: string) {
  return pin === undefined ? rows : rows.filter(row => row.id === pin);
}

/** Resolve existing threads locally, without probing a provider or ranking accounts. */
export function resolveMessageRoute(
  installations: readonly ConnectorInstallation[],
  thread: ConversationThread,
  lookup: (type: string) => ChannelDriver | undefined,
) {
  const matches = installations.flatMap((installation) => {
    const driver = lookup(installation.connector_type);
    if (
      !driver ||
      installation.status !== "enabled" ||
      !driver.matchesThread(installation, thread)
    ) {
      return [];
    }
    return [{ installation, driver }];
  });
  // Bound accounts must explicitly own the target. A broad legacy matcher
  // cannot break a tie between independent owners.
  const bound = matches.filter(({ driver, installation }) =>
    accountBinding(driver, installation) !== null,
  );
  if (bound.length) {
    const owners = matches.filter(({ driver, installation }) => driver.ownsThread(installation, thread));
    return owners.length === 1 && bound.includes(owners[0]) ? owners[0] : undefined;
  }
  return matches.find(({ driver, installation }) =>
    driver.ownsThread(installation, thread),
  ) ?? matches[0];
}
