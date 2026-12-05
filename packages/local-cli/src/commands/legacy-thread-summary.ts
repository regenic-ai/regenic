import { maintainLegacyThreadSummaryFile } from "@regenic/authority-store/sqlite";
import {
  assertObjectKeys,
  requirePath,
  writeJson,
  type CliOutput,
  type CommandOptions,
} from "../cli-runtime";

export async function legacyThreadSummaryMaintainCommand(
  options: CommandOptions,
  stdout: CliOutput,
  now: () => string = () => new Date().toISOString(),
): Promise<void> {
  assertObjectKeys(options, new Set([
    "database", "backup", "into",
  ]), "Legacy thread summary maintenance option");
  const database = requirePath(options, "database");
  const backup = requirePath(options, "backup");
  const destination = requirePath(options, "into");
  const result = await maintainLegacyThreadSummaryFile(database, {
    backup,
    destination,
    now: now(),
  });
  writeJson(stdout, {
    read_only: false,
    deletion_performed: true,
    replaced_database: false,
    backup: result.backup,
    destination: result.destination,
    purge: result.purge,
  });
}
