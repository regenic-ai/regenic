# Upgrade guides

[简体中文](../../zh/upgrade-guide/README.md)

An upgrade guide tells a reader who runs release vT what to change to run the next release. Write it in the change that introduces the break.

## When to write one

Write a guide only for breaks that someone outside the repository can observe after upgrading:

- CLI commands, flags, and environment variables
- Configuration keys and accepted values
- The authority store, plugin data, and user directories
- Public HTTP, MCP, and connector protocol surfaces
- Published SDK package names and entry points

Internal APIs whose consumers are all updated in the same change need no guide.

## Location

`docs/en/upgrade-guide/v<version>/<item>/guide.md`

- `<version>` is the root `package.json` product version when the guide is written, for example `v0.1.0-alpha.1`. The guide describes the upgrade from that release to the next one.
- `<item>` is a kebab-case name of the changed surface, for example `schema-118`.
- Each item directory holds `guide.md`, with the Chinese counterpart under `docs/zh/upgrade-guide/`.

While the root version is unchanged, the current directory describes the delta from vT to current `main`. After a version bump, older guides are frozen. A guide covers one release.

## Format

```md
# Title

## Change

Old behavior, new behavior, and who is affected.

## Migration

1. Ordered steps that name exact files, keys, commands, or symbols.
2. How to confirm the migration worked.
```

See [template.md](template.md).
