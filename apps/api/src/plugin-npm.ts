import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { x as extractTar } from "tar";

/** §9.3 npm registries: where a package is downloaded from, by scope. */
export interface NpmRegistry {
  id: string;
  url: string;
  scopes: string[];
  auth?: string;
}

export interface CredentialSources {
  /** Regenic keychain or secret file lookup by `auth` reference. */
  keychain?: (ref: string) => string | null | undefined;
  /** Text of the kernel machine's .npmrc. Only exact-URL credentials are read. */
  npmrc?: string | null;
}

export type NpmRunner = (args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => Promise<void>;

export interface StagePluginPackageInput {
  name: string;
  version: string;
  integrity: string;
  registries: NpmRegistry[];
  /** When set, the package and its dependencies are fetched only from this registry. */
  lockedRegistryUrl?: string;
  /** npm package-lock.json text. Present locks transitive versions with npm ci. */
  dependencyLock?: string;
  credentials?: CredentialSources;
  stagingRoot: string;
  fetchImpl?: typeof fetch;
  runNpm?: NpmRunner;
}

export interface StagedPluginPackage {
  directory: string;
  registry: string;
}

export const PUBLIC_REGISTRY: NpmRegistry = { id: "npm", url: "https://registry.npmjs.org/", scopes: [] };

const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/u;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;
const SHA512 = /^sha512-[A-Za-z0-9+/]+={0,2}$/u;
const MAX_PACKUMENT_BYTES = 2 * 1024 * 1024;
const MAX_TARBALL_BYTES = 50 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 20_000;
const MAX_EXTRACTED_BYTES = 200 * 1024 * 1024;
const INSTALL_TIMEOUT_MS = 5 * 60_000;

/** Reads REGENIC_NPM_REGISTRIES (`{ "id": { url, scopes, auth } }`, optionally under `registries`). */
export function parseRegistries(value: string | undefined | null): NpmRegistry[] {
  if (!value?.trim()) {
    return [PUBLIC_REGISTRY];
  }
  const parsed = JSON.parse(value) as Record<string, unknown>;
  const table = (parsed.registries && typeof parsed.registries === "object" ? parsed.registries : parsed) as Record<string, unknown>;
  const registries: NpmRegistry[] = [];
  for (const [id, raw] of Object.entries(table)) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as { url?: unknown; scopes?: unknown; auth?: unknown };
    if (typeof entry.url !== "string") continue;
    registries.push({
      id,
      url: normalizeRegistryUrl(entry.url),
      scopes: Array.isArray(entry.scopes) ? entry.scopes.filter((scope): scope is string => typeof scope === "string") : [],
      ...(typeof entry.auth === "string" ? { auth: entry.auth } : {}),
    });
  }
  return registries.some((item) => item.id === PUBLIC_REGISTRY.id) ? registries : [PUBLIC_REGISTRY, ...registries];
}

/** Scoped packages go to the registry that claims the scope; everything else to public npm. */
export function registryFor(packageName: string, registries: NpmRegistry[]): NpmRegistry {
  const scope = packageName.startsWith("@") ? packageName.split("/")[0] : null;
  if (scope) {
    const claimed = registries.find((registry) => registry.scopes.includes(scope));
    if (claimed) return claimed;
  }
  return registries.find((registry) => registry.id === PUBLIC_REGISTRY.id) ?? registries[0] ?? PUBLIC_REGISTRY;
}

/** `//host/path/:_authToken=…` for exactly this registry URL. Routing lines are ignored. */
export function npmrcCredential(npmrc: string, registryUrl: string): string | null {
  const key = npmrcKey(registryUrl);
  for (const line of npmrc.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
    const match = trimmed.match(/^(\/\/[^=\s]+):_authToken\s*=\s*(.+)$/);
    if (match && match[1] === key) {
      return match[2].trim();
    }
  }
  return null;
}

export function credentialFor(registry: NpmRegistry, sources: CredentialSources = {}): string | null {
  const stored = registry.auth ? sources.keychain?.(registry.auth) : null;
  if (stored) return stored;
  return sources.npmrc ? npmrcCredential(sources.npmrc, registry.url) : null;
}

export async function readUserNpmrc(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const file = env.NPM_CONFIG_USERCONFIG || env.npm_config_userconfig || path.join(homedir(), ".npmrc");
  return readFile(file, "utf8").catch(() => null);
}

/**
 * Downloads one exact version, checks integrity against the market JSON,
 * extracts it without scripts, links, or paths outside the package, and
 * installs runtime dependencies with a kernel-written .npmrc. On failure the
 * staging directory is removed and the error carries no credential.
 */
export async function stagePluginPackage(input: StagePluginPackageInput): Promise<StagedPluginPackage> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const registry = input.lockedRegistryUrl
    ? registryLockedTo(input.name, input.lockedRegistryUrl, input.registries)
    : registryFor(input.name, input.registries);
  const installRegistries = input.lockedRegistryUrl ? [registry] : input.registries;
  const token = credentialFor(registry, input.credentials);
  const secrets = token ? [token] : [];
  await mkdir(input.stagingRoot, { recursive: true });
  const staging = await mkdtemp(path.join(input.stagingRoot, "npm-"));
  try {
    if (!PACKAGE_NAME.test(input.name) || !SEMVER.test(input.version)) {
      throw new Error("Invalid package name or version");
    }
    if (!SHA512.test(input.integrity)) {
      throw new Error("Market JSON has no sha512 integrity for this version");
    }
    const base = new URL(registry.url);
    if (base.protocol !== "https:") {
      throw new Error(`Registry ${registry.id} is not https`);
    }
    const headers: Record<string, string> = { accept: "application/json" };
    if (token) headers.authorization = `Bearer ${token}`;
    const metaUrl = new URL(`${encodeURIComponent(input.name).replace(/^%40/, "@")}/${encodeURIComponent(input.version)}`, base);
    const meta = await fetchImpl(metaUrl, { headers, redirect: "error", signal: AbortSignal.timeout(15_000) });
    if (!meta.ok) {
      throw new Error(`npm registry ${registry.id} returned HTTP ${meta.status}`);
    }
    const packument = JSON.parse(new TextDecoder().decode(await readLimited(meta, MAX_PACKUMENT_BYTES))) as {
      name?: string;
      version?: string;
      dist?: { integrity?: string; tarball?: string };
    };
    if (packument.name !== input.name || packument.version !== input.version) {
      throw new Error("npm metadata does not match the requested version");
    }
    if (!String(packument.dist?.integrity ?? "").split(/\s+/).includes(input.integrity)) {
      throw new Error("npm integrity does not match the market JSON");
    }
    const tarball = new URL(String(packument.dist?.tarball ?? ""));
    if (tarball.protocol !== "https:" || tarball.origin !== base.origin || tarball.username || tarball.password) {
      throw new Error("Tarball URL must be https on the same registry");
    }
    const download = await fetchImpl(tarball, { headers: token ? { authorization: `Bearer ${token}` } : {}, redirect: "error", signal: AbortSignal.timeout(60_000) });
    if (!download.ok) {
      throw new Error(`npm registry ${registry.id} returned HTTP ${download.status} for the tarball`);
    }
    const archive = await readLimited(download, MAX_TARBALL_BYTES);
    if (`sha512-${createHash("sha512").update(archive).digest("base64")}` !== input.integrity) {
      throw new Error("Downloaded package integrity does not match the market JSON");
    }
    const packageDir = path.join(staging, "package");
    await mkdir(packageDir);
    const archivePath = path.join(staging, "package.tgz");
    await writeFile(archivePath, archive, { flag: "wx" });
    await extractSafely(archivePath, packageDir);
    await rm(archivePath, { force: true });
    const manifest = JSON.parse(await readFile(path.join(packageDir, "package.json"), "utf8")) as {
      name?: string;
      version?: string;
      dependencies?: Record<string, string>;
      bundleDependencies?: unknown;
      bundledDependencies?: unknown;
    };
    if (manifest.name !== input.name || manifest.version !== input.version) {
      throw new Error("Package manifest does not match the requested version");
    }
    if (unbundledDependencies(manifest).length > 0) {
      const npmrc = path.join(staging, ".npmrc");
      const globalNpmrc = path.join(staging, "global.npmrc");
      await writeFile(npmrc, temporaryNpmrc(installRegistries, input.credentials), { mode: 0o600 });
      await writeFile(globalNpmrc, "", { mode: 0o600 });
      if (input.dependencyLock) {
        await writeFile(path.join(packageDir, "package-lock.json"), input.dependencyLock);
      }
      const npmArgs = input.dependencyLock
        ? ["ci", "--omit=dev", "--omit=peer", "--ignore-scripts", "--no-audit", "--no-fund", `--userconfig=${npmrc}`]
        : ["install", "--omit=dev", "--omit=peer", "--legacy-peer-deps", "--ignore-scripts", "--no-audit", "--no-fund", "--no-package-lock", `--userconfig=${npmrc}`];
      await (input.runNpm ?? runNpm)(
        npmArgs,
        {
          cwd: packageDir,
          env: {
            ...withoutNpmConfig(process.env),
            npm_config_userconfig: npmrc,
            npm_config_globalconfig: globalNpmrc,
            npm_config_ignore_scripts: "true",
          },
        },
      );
      await rm(npmrc, { force: true });
      await rm(globalNpmrc, { force: true });
    }
    return { directory: packageDir, registry: registry.id };
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(redact(message, secrets));
  }
}

/** Registry routing and credentials for `npm install`, written by the kernel. */
export function temporaryNpmrc(registries: NpmRegistry[], credentials?: CredentialSources): string {
  const lines = [`registry=${registryFor("unscoped", registries).url}`];
  for (const registry of registries) {
    for (const scope of registry.scopes) {
      lines.push(`${scope}:registry=${registry.url}`);
    }
    const token = credentialFor(registry, credentials);
    if (token) {
      lines.push(`${npmrcKey(registry.url)}:_authToken=${token}`);
    }
  }
  lines.push("ignore-scripts=true");
  return `${lines.join("\n")}\n`;
}

export function redact(text: string, secrets: string[]): string {
  return secrets.filter(Boolean).reduce((result, secret) => result.split(secret).join("***"), text);
}

/** The registry written on the install and in the manifest lock. Both sides store this URL. */
export function marketInstallRegistry(
  lockedRegistry: string | undefined,
  registries: ReadonlyArray<{ id: string; url: string }>,
  stagedRegistryId: string,
): string {
  if (lockedRegistry) {
    return lockedRegistry;
  }
  return registries.find((item) => item.id === stagedRegistryId)?.url ?? stagedRegistryId;
}

/** A locked registry is the only place the package and its dependencies are requested. */
export function registryLockedTo(packageName: string, registryUrl: string, known: NpmRegistry[]): NpmRegistry {
  const url = normalizeRegistryUrl(registryUrl);
  const match = known.find((item) => normalizeRegistryUrl(item.url) === url);
  const scope = packageName.startsWith("@") ? packageName.split("/")[0] ?? "" : "";
  return {
    id: match?.id ?? "locked",
    url,
    scopes: scope ? [scope] : [],
    ...(match?.auth ? { auth: match.auth } : {}),
  };
}

function normalizeRegistryUrl(url: string): string {
  return url.endsWith("/") ? url : `${url}/`;
}

function npmrcKey(registryUrl: string): string {
  const url = new URL(normalizeRegistryUrl(registryUrl));
  return `//${url.host}${url.pathname}`;
}

/** Runtime dependencies the package did not ship inside its tarball. */
export function unbundledDependencies(manifest: {
  dependencies?: Record<string, string>;
  bundleDependencies?: unknown;
  bundledDependencies?: unknown;
}): string[] {
  const listed = manifest.bundleDependencies ?? manifest.bundledDependencies;
  const names = Object.keys(manifest.dependencies ?? {});
  if (listed === true) {
    return [];
  }
  const bundled = new Set(Array.isArray(listed) ? listed.filter((name) => typeof name === "string") : []);
  return names.filter((name) => !bundled.has(name));
}

function withoutNpmConfig(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !/^npm_config_/i.test(key)));
}

async function extractSafely(archivePath: string, destination: string): Promise<void> {
  let unsafe = false;
  let entries = 0;
  let bytes = 0;
  await extractTar({
    file: archivePath,
    cwd: destination,
    strip: 1,
    preservePaths: false,
    filter: (entryPath, entry) => {
      entries += 1;
      bytes += entry.size ?? 0;
      const parts = entryPath.split("/");
      const safePath = parts[0] === "package" && parts.every((part) => part !== "." && part !== ".." && !part.includes("\\"));
      const safeType = "type" in entry && (entry.type === "File" || entry.type === "Directory");
      if (!safePath || !safeType || entries > MAX_ARCHIVE_ENTRIES || bytes > MAX_EXTRACTED_BYTES) {
        unsafe = true;
        return false;
      }
      return true;
    },
  });
  if (unsafe) {
    throw new Error("Package archive contains paths outside the package, links, or oversized entries");
  }
}

async function readLimited(response: Response, maxBytes: number): Promise<Uint8Array> {
  const buffer = new Uint8Array(await response.arrayBuffer());
  if (buffer.byteLength > maxBytes) {
    throw new Error("Response exceeds the size limit");
  }
  return buffer;
}

function runNpm(args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }): Promise<void> {
  const command = process.platform === "win32" ? "npm.cmd" : "npm";
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      shell: process.platform === "win32",
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    const timer = setTimeout(() => child.kill(), INSTALL_TIMEOUT_MS);
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString("utf8")}`.slice(-4_000);
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`npm dependency installation failed (${code}): ${stderr}`));
    });
  });
}
