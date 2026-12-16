# Connector marketplace: npm publishing and index

This document defines the npm publishing and static index workflow, plus connector discovery, installation, and registration in Regenic.

- **简体中文:** [../zh/CONNECTOR_MARKETPLACE.md](../zh/CONNECTOR_MARKETPLACE.md)
- **Related:** [Connector catalog](CONNECTOR_CATALOG.md) · [Build a connector](CONNECTOR.md)

## Publish a connector package

Publish connectors as npm packages. Use standard npm metadata and declare Regenic plugin registration in `package.json`:

```json
{
  "name": "@your-scope/regenic-connector-example",
  "version": "1.0.0",
  "description": "Connects Example Chat to Regenic",
  "keywords": ["regenic-connector", "example-chat"],
  "homepage": "https://github.com/your-scope/regenic-connector-example",
  "repository": {
    "type": "git",
    "url": "https://github.com/your-scope/regenic-connector-example"
  },
  "regenic": {
    "plugin": true,
    "id": "@your-scope/regenic-connector-example",
    "displayName": "Example Chat",
    "displayNames": { "en": "Example Chat", "zh": "示例聊天" },
    "summaries": {
      "en": "Sync Example Chat messages and reply from Regenic.",
      "zh": "同步示例聊天消息，并从 Regenic 回复。"
    },
    "capabilities": {
      "en": ["Sync chats", "Send replies"],
      "zh": ["同步聊天", "发送回复"]
    },
    "dataUse": {
      "en": "Uses the chats you authorize.",
      "zh": "会使用你授权的聊天。"
    },
    "releaseSummaries": {
      "en": "Faster chat sync.",
      "zh": "聊天同步更快。"
    },
    "purpose": "chat",
    "connectionMode": "any",
    "categories": ["chat"],
    "engines": { "regenic": "1.0" },
    "contributes": { "drivers": ["exampleChatDriver"] }
  }
}
```

`contributes.drivers` must name driver exports present in the package entry point. A connector package may also name executor exports in `contributes.executors`; executor-only packages are outside this connector marketplace. `engines.regenic` declares the connector protocol version. The current runtime accepts only an exact match (currently `1.0`); it does not yet parse SemVer ranges. The market labels compatibility using this same rule. The generator includes only package versions declaring `regenic.plugin`, `engines.regenic`, and a non-empty `contributes.drivers`; executor contributions are optional.

Each app owns its Apps-page copy through `displayNames`, `summaries`, `capabilities`, `dataUse`, `releaseSummaries`, and `categories`; the desktop does not rewrite copy based on package names. At most three capability bullets are displayed per locale. `purpose` selects the Apps group and accepts `chat`, `tasks`, `board`, or `tools`. `connectionMode` declares readiness: `none` needs no connection, `any` needs at least one, and `all` needs every connector type; a multi-connector app may declare `primaryConnectorType` for its default setup target. A missing locale falls back to its language code, English, and then the app's default copy. Publisher, homepage, repository, and keywords still come from npm metadata.

Publish with SemVer. The market records each exact version, its npm publish time, and `dist.integrity`; it does not use a mutable `latest` tag or a package-supplied download URL. To publish a scoped package publicly:

```sh
npm publish --access public
```

## Generate a static market index

Market maintainers keep an approved package list in a controlled repository, one npm package name per line. Blank lines and lines beginning with `#` are ignored:

```text
# Approved public packages
@your-scope/regenic-connector-example
regenic-connector-another
```

Run from the Regenic repository root:

```sh
node scripts/connectors/generate-market-index.mjs \
  --input connectors.txt \
  --output site/connectors.json \
  --title "Regenic Connectors"
```

The generator reads full JSON package metadata from the fixed `https://registry.npmjs.org/` origin, rejects redirects on that request, limits it to 5 MiB, and uses a 15-second timeout. The full representation is required because npm's abbreviated install metadata omits package-defined `regenic` fields and publish times. It then downloads that version's tarball and reads only `CHANGELOG.md`, taking the section for the version. It does not install dependencies or run package code. Callers may also pass release notes they have already read. A version that is not a Regenic plugin is ignored. A version with a mismatched package identity, an inexact version, no publish time, or no SHA-512 integrity is skipped. Generation fails as a whole, and writes nothing, if a listed package is unavailable, changes kind between releases, has no remaining installable release, or has no changelog section for a release that is included.

The UTF-8 JSON index uses format `2`. Each plugin has an `id`, `kind`, and `versions`; each version has `changelog_md`, `engines`, `contributes`, and the npm SHA-512 `integrity`. Older format 1 indexes still load. A release without `changelog_md` is shown as "the publisher did not provide release notes" only through that adapter.

## Configure market discovery

The official app list is `market/connectors.txt` in this repository. The Apps page returns a local catalog without waiting for npm: an unexpired in-memory result, the last successful `official-market-cache.json` in the plugin directory, or the committed `market/connectors.json` seed. It asks npm for versions, publish times, and integrity at the same time. One process runs only one npm round; an explicit refresh waits for that round instead of starting another. A fresh memory result still says that round is running when one is already in progress. The page paints the local list, then replaces it when the round finishes. A successful result stays in memory for 15 minutes and, when `REGENIC_PLUGIN_DIR` is set, is written to that snapshot. The snapshot records the allowlist and seed it was built from; if either file has changed, the snapshot is ignored and the seed is shown. A result that only reproduces the seed is not written. A snapshot that is not a catalog is deleted. With neither a seed nor a snapshot, the list still waits for npm. `GET /v1/me/connector-market` still waits for that npm round. When one package cannot be read, the other apps stay on their current versions and only that package is marked. When the whole round fails, the page keeps the last snapshot or the seed and says it could not refresh. Add and update install the newest compatible stable release. A beta stays in the version history and can be installed from there. Installing an npm app waits for the current round, then checks the download against that round's integrity. The API image includes the allowlist and seed, so a restarted container can still show the seed.

Pull requests check that the allowlist and the offline seed name the same packages and that the market copy is complete. A daily job checks that those packages are still on npm and are still Regenic plugins.

Deployments may set `REGENIC_CONNECTOR_MARKET_INDEX_URL` in the **API service environment** to override the official index with another HTTPS format-1 index. Set it to `off` to disable market discovery. Restart the API after changing the setting, then refresh Engine.

If the official or overridden market is unavailable, verify that the API host can reach the URL and that an override serves valid format-1 JSON over HTTPS without redirects. The setting is intentionally not editable in the desktop app: changing it changes the trusted package discovery source for the whole deployment.

The Engine page reads the index through the local API and displays connectors, published versions, and compatibility ranges. Market entries are matched to the local plugin inventory by npm package name and show plugin load status, declared connector types, and local and market versions. Load status reflects the current process's plugin scan; it does not guarantee successful connector registration and is not a security audit or package provenance check. Discovery is read-only: browsing or refreshing never downloads, installs, or executes npm packages.

A deployment-supplied index must be an HTTPS URL that does not redirect. The API caps that response at 2 MiB, uses an 8-second timeout, caches a successful result for 60 seconds, and validates the index shape and fields. Third-party text is rendered as text, and links are limited to HTTP(S). The URL is deployment-controlled and must not accept ordinary user input. HTTPS and integrity metadata validate the source transport and published bytes; they do not prove package code is safe.

## Install and register a connector

After selecting a compatible release and confirming installation in Engine, the API immediately returns an installation job ID. Job phases are persisted in the plugin directory and restored after a page refresh. If the API restarts during an install, the next status request marks the job interrupted; it cannot resume the npm process. The status distinguishes an interrupted install from a package already placed in its final directory, but the latter still requires checking plugin registration before retrying.

The API rereads the active official or overridden index and accepts only its exact package name and version. It then verifies the name, version, and integrity metadata against the public npm registry, downloads the tarball, and checks its SHA-512 against the index. Extraction permits only regular files and directories and rejects traversal paths, links, oversized archives, and a plugin manifest that differs from the indexed release. The package is staged in a hidden directory under the plugin directory and moved atomically into place only after verification, so the loader does not see a partial install. The market list is paginated, and historical releases are rendered only when expanded; the selected compatible install version is shown separately from the latest published version.

If the package declares runtime dependencies, the installer invokes the `npm` CLI on `PATH`, fixes the registry to the public npm registry, and installs production dependencies with `--ignore-scripts`; npm lifecycle scripts are not run. Packages with dependencies cannot be installed when the npm CLI is unavailable. After the package is in place, the installer invokes the existing plugin reload flow and checks ownership of both driver types and executor sources. A successful result means the declared plugin features entered the current kernel process's registries; it does not create a channel connection or executor installation. Configure them separately in Engine. If loading fails or a driver type or executor source is already owned elsewhere, the result clearly reports that installation succeeded but registration did not.

The confirmation names the exact version, integrity digest, and in-process execution risk. Connector code still runs inside the Regenic kernel process; disabling npm lifecycle scripts and verifying package integrity are not a code audit or a sandbox. The plugin inventory labels a market install based on a local marker written by the installer; this is a source record, not publisher verification or a security guarantee.

Updates are available for installed market packages when a compatible release is selected. The new package is downloaded and verified using the same exact-version, integrity, manifest, and dependency checks as a fresh install, then staged without replacing the live driver. Existing connector instances are preserved. Restart the API to apply the staged version; review whether the new release remains compatible with existing instance settings. The previous package version is retained locally for one-step rollback, and up to three prior versions are kept. Rollback stages that locally retained package and also requires an API restart.

To uninstall a market connector, first delete all connector instances whose types are contributed by that package. Engine reports how many remain and blocks the request while any exist. The API then writes a pending-removal marker and retires the driver's connector types from the current registry; restart the API to remove the package directory. Local and built-in connectors are not eligible for this operation. Install, update, rollback, and uninstall operations for a package cannot overlap.

## Trust and security boundary

- Inclusion is a market maintainer's curation decision, not a security audit or proof that an npm package is trusted.
- Descriptions, publisher names, homepages, repositories, and keywords come from third-party npm metadata and must be treated as untrusted display content.
- Exact versions and integrity hashes enable later verification that downloaded bytes match the index; they do not prove that the code is safe.
- External connectors still run in the Regenic kernel process. A static index does not change that runtime trust boundary.

## Current scope

The current implementation includes npm publishing conventions, the static index generator, read-only index retrieval, Engine discovery, user-confirmed exact-version installation and updates, durable operation status, restart-required version switching and rollback, package registration through the local plugin loader, and restart-required removal for market installs. Integrity checks do not imply a security audit or kernel sandbox.
