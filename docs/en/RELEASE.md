# Release

[简体中文](../zh/RELEASE.md) · [Versioning RFC](../zh/rfcs/0015-version-management.md)

The product version lives in the repository root `package.json`. The desktop app, API, worker, CLI, and private kernel packages share that version. SDK packages and plugins keep their own version lines.

Current working version: `0.1.0-alpha.1`. Tag: `regenic-v0.1.0-alpha.1`.

## Check

```sh
pnpm release:verify
```

The check fails when product-family versions disagree, a version string is invalid, or an SDK manifest has no version of its own.

## Bump

```sh
pnpm release:bump -- 0.1.0-alpha.2
pnpm release:bump -- 0.1.0-rc.1
pnpm release:bump -- minor
```

`release:bump` rewrites only the product-family `package.json` files. It does not commit, tag, or publish. `major`, `minor`, and `patch` drop a prerelease suffix. Moving between prereleases needs the full target version.

After those manifests merge to `main`:

```sh
git tag regenic-v0.1.0-alpha.2
git push origin regenic-v0.1.0-alpha.2
```

Then create a GitHub Release for that tag. Notes are bilingual and include:

- User-visible changes
- The current authority-store schema version
- Any required [upgrade guides](upgrade-guide/)

## Upgrade guides

A break that someone outside the repository can observe after upgrading is written under `docs/en/upgrade-guide/v<current product version>/` in the same change that introduces it. See that directory for the format.
