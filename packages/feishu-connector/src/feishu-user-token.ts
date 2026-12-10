import { createDecipheriv } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import type { FeishuSpawn } from "./feishu-cli-client";

export const LARK_CLI_KEYCHAIN_SERVICE = "lark-cli";
/** CLI verify budget. Callers may stop waiting sooner; they must not shorten this. */
export const LARK_CLI_REFRESH_TIMEOUT_MS = 15_000;

export interface LarkCliIdentity {
  app_id: string;
  user_open_id: string;
  brand?: string;
}

export interface StoredLarkUserToken {
  access_token: string;
  expires_at?: number;
  refresh_expires_at?: number;
}

export interface FeishuUserTokenSource {
  token(): Promise<string | undefined>;
  refresh(): Promise<void>;
  identity(): Promise<LarkCliIdentity | undefined>;
  brand(): Promise<string | undefined>;
}

export interface LarkUserTokenSourceOptions {
  env?: NodeJS.ProcessEnv;
  command?: string;
  spawn?: FeishuSpawn;
  /**
   * How long this caller waits for a shared refresh. Does not change the CLI
   * verify timeout, and does not cancel the in-flight work.
   */
  refreshWaitMs?: number;
  readIdentity?: (env?: NodeJS.ProcessEnv) => Promise<LarkCliIdentity | undefined>;
  readSecret?: (service: string, account: string) => Promise<string | undefined>;
  now?: () => number;
}

interface CachedUserToken {
  token: string;
  expires_at?: number;
  brand?: string;
  identity: LarkCliIdentity;
}

const tokens = new Map<string, CachedUserToken>();
const refreshing = new Map<string, Promise<void>>();

export function resetLarkUserTokenCache(): void {
  tokens.clear();
  refreshing.clear();
}

export function larkUserTokenCacheKey(identity: Pick<LarkCliIdentity, "app_id" | "user_open_id">): string {
  return `${identity.app_id}:${identity.user_open_id}`;
}

export function larkCliConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const dir =
    env.LARKSUITE_CLI_CONFIG_DIR?.trim() || join(homedir(), ".lark-cli");
  return join(dir, "config.json");
}

export function larkCliTokenAccount(appId: string, userOpenId: string): string {
  return `${appId}:${userOpenId}`;
}

export function parseLarkCliIdentity(value: unknown): LarkCliIdentity | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  if (Array.isArray(value.apps)) {
    const current = currentAppConfig(value);
    const user = firstUser(current);
    const appId = stringValue(current?.appId);
    const userOpenId = stringValue(user?.userOpenId);
    if (!appId || !userOpenId) {
      return undefined;
    }
    return {
      app_id: appId,
      user_open_id: userOpenId,
      brand: stringValue(current?.brand),
    };
  }
  const appId = stringValue(value.appId) ?? stringValue(value.app_id);
  const userOpenId =
    stringValue(value.userOpenId) ?? stringValue(value.user_open_id);
  if (!appId || !userOpenId) {
    return undefined;
  }
  return {
    app_id: appId,
    user_open_id: userOpenId,
    brand: stringValue(value.brand),
  };
}

export function parseStoredLarkUserToken(value: unknown): StoredLarkUserToken | undefined {
  const parsed = typeof value === "string" ? parseJson(value) : value;
  if (!isObject(parsed)) {
    return undefined;
  }
  const access =
    stringValue(parsed.accessToken) ?? stringValue(parsed.access_token);
  if (!access) {
    return undefined;
  }
  const expiresAt = numberValue(parsed.expiresAt) ?? numberValue(parsed.expires_at);
  const refreshExpiresAt =
    numberValue(parsed.refreshExpiresAt) ?? numberValue(parsed.refresh_expires_at);
  return {
    access_token: access,
    ...(expiresAt !== undefined ? { expires_at: expiresAt } : {}),
    ...(refreshExpiresAt !== undefined
      ? { refresh_expires_at: refreshExpiresAt }
      : {}),
  };
}

export async function readLarkCliIdentity(
  env: NodeJS.ProcessEnv = process.env,
): Promise<LarkCliIdentity | undefined> {
  try {
    const text = await readFile(larkCliConfigPath(env), "utf8");
    return parseLarkCliIdentity(JSON.parse(text) as unknown);
  } catch {
    return undefined;
  }
}

const LARK_AES_KEY_BYTES = 32;
const LARK_AES_IV_BYTES = 12;
const LARK_AES_TAG_BYTES = 16;

/** `~/Library/Application Support/lark-cli`. The OS keychain only holds `master.key`. */
export function larkCliDarwinStorageDir(
  service: string,
  home: string = homedir(),
): string {
  return join(home, "Library", "Application Support", service);
}

/** Account `appId:userOpenId` becomes `appId_userOpenId.enc`. */
export function larkCliSecretFileName(account: string): string {
  return `${account.replace(/[^a-zA-Z0-9._-]/g, "_")}.enc`;
}

const GO_KEYRING_BASE64_PREFIX = "go-keyring-base64:";
const GO_KEYRING_HEX_PREFIX = "go-keyring-encoded:";

/**
 * zalando/go-keyring stores every macOS password with a prefix so `security`
 * does not hex-encode it on the way back out.
 */
export function unwrapGoKeyringSecret(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  if (trimmed.startsWith(GO_KEYRING_BASE64_PREFIX)) {
    const text = Buffer.from(
      trimmed.slice(GO_KEYRING_BASE64_PREFIX.length),
      "base64",
    ).toString("utf8");
    return text.length > 0 ? text : undefined;
  }
  if (trimmed.startsWith(GO_KEYRING_HEX_PREFIX)) {
    const text = Buffer.from(
      trimmed.slice(GO_KEYRING_HEX_PREFIX.length),
      "hex",
    ).toString("utf8");
    return text.length > 0 ? text : undefined;
  }
  return trimmed;
}

/** AES-GCM blob written by lark-cli: 12-byte nonce, ciphertext, 16-byte tag. */
export function decryptLarkCliSecret(
  data: Uint8Array,
  key: Uint8Array,
): string | undefined {
  if (key.byteLength !== LARK_AES_KEY_BYTES || data.byteLength < LARK_AES_IV_BYTES + LARK_AES_TAG_BYTES) {
    return undefined;
  }
  const iv = data.subarray(0, LARK_AES_IV_BYTES);
  const tag = data.subarray(data.byteLength - LARK_AES_TAG_BYTES);
  const ciphertext = data.subarray(LARK_AES_IV_BYTES, data.byteLength - LARK_AES_TAG_BYTES);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const text = plain.toString("utf8");
    return text.length > 0 ? text : undefined;
  } catch {
    return undefined;
  }
}

export async function readDarwinKeychainSecret(
  service: string,
  account: string,
): Promise<string | undefined> {
  if (process.platform !== "darwin") {
    return undefined;
  }
  const encrypted = await readDarwinEncryptedSecret(service, account);
  if (encrypted) {
    return encrypted;
  }
  const raw = await readKeychainSecretViaSpawn("security", [
    "find-generic-password",
    "-s",
    service,
    "-a",
    account,
    "-w",
  ]);
  return raw ? unwrapGoKeyringSecret(raw) : undefined;
}

async function readDarwinEncryptedSecret(
  service: string,
  account: string,
): Promise<string | undefined> {
  const dir = larkCliDarwinStorageDir(service);
  let data: Buffer;
  try {
    data = await readFile(join(dir, larkCliSecretFileName(account)));
  } catch {
    return undefined;
  }
  const fileKey = await readDarwinFileMasterKey(dir);
  if (fileKey) {
    const plain = decryptLarkCliSecret(data, fileKey);
    if (plain) {
      return plain;
    }
  }
  const keychainKey = await readDarwinMasterKey(service);
  if (!keychainKey) {
    return undefined;
  }
  return decryptLarkCliSecret(data, keychainKey);
}

async function readDarwinFileMasterKey(dir: string): Promise<Buffer | undefined> {
  try {
    const key = await readFile(join(dir, "master.key.file"));
    return key.byteLength === LARK_AES_KEY_BYTES ? key : undefined;
  } catch {
    return undefined;
  }
}

async function readDarwinMasterKey(service: string): Promise<Buffer | undefined> {
  const encoded = await readKeychainSecretViaSpawn("security", [
    "find-generic-password",
    "-s",
    service,
    "-a",
    "master.key",
    "-w",
  ]);
  const unwrapped = encoded ? unwrapGoKeyringSecret(encoded) : undefined;
  if (!unwrapped) {
    return undefined;
  }
  const key = Buffer.from(unwrapped, "base64");
  return key.byteLength === LARK_AES_KEY_BYTES ? key : undefined;
}

/** Reads lark-cli UAT JSON from the platform credential store. */
export async function readPlatformKeychainSecret(
  service: string,
  account: string,
): Promise<string | undefined> {
  if (process.platform === "darwin") {
    return readDarwinKeychainSecret(service, account);
  }
  if (process.platform === "linux") {
    return readLinuxLibsecret(service, account);
  }
  if (process.platform === "win32") {
    return readWindowsCredential(service, account);
  }
  return undefined;
}

export function windowsCredentialTargets(
  service: string,
  account: string,
): string[] {
  const trimmedService = service.trim();
  const trimmedAccount = account.trim();
  if (!trimmedService || !trimmedAccount) {
    return [];
  }
  return [`${trimmedService}:${trimmedAccount}`, trimmedAccount];
}

async function readLinuxLibsecret(
  service: string,
  account: string,
): Promise<string | undefined> {
  return readKeychainSecretViaSpawn("secret-tool", [
    "lookup",
    "service",
    service,
    "account",
    account,
  ]);
}

async function readWindowsCredential(
  service: string,
  account: string,
): Promise<string | undefined> {
  for (const target of windowsCredentialTargets(service, account)) {
    const secret = await readWindowsCredTarget(target);
    if (secret) {
      return secret;
    }
  }
  return undefined;
}

function readWindowsCredTarget(target: string): Promise<string | undefined> {
  const escaped = target.replace(/'/g, "''");
  const script = `
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class NativeCred {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct CREDENTIAL {
    public int Flags, Type;
    public string TargetName, Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public int CredentialBlobSize;
    public IntPtr CredentialBlob;
    public int Persist, AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias, UserName;
  }
  [DllImport("advapi32", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern bool CredRead(string t, int type, int f, out IntPtr c);
  [DllImport("advapi32", SetLastError=true)]
  public static extern void CredFree(IntPtr c);
  public static string Read(string t) {
    IntPtr p;
    if (!CredRead(t, 1, 0, out p)) return null;
    try {
      var cred = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      if (cred.CredentialBlobSize <= 0) return null;
      return Marshal.PtrToStringUni(cred.CredentialBlob, cred.CredentialBlobSize / 2);
    } finally { CredFree(p); }
  }
}
'@
[NativeCred]::Read('${escaped}')
`.trim();
  return readKeychainSecretViaSpawn("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    script,
  ]);
}

function readKeychainSecretViaSpawn(
  command: string,
  args: string[],
): Promise<string | undefined> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout.push(chunk);
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve(undefined);
    }, 3_000);
    child.on("error", () => {
      clearTimeout(timer);
      resolve(undefined);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        resolve(undefined);
        return;
      }
      const secret = Buffer.concat(stdout).toString("utf8").trim();
      resolve(secret.length > 0 ? secret : undefined);
    });
  });
}

export function createLarkUserTokenSource(
  options: LarkUserTokenSourceOptions = {},
): FeishuUserTokenSource {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const readIdentity = options.readIdentity ?? readLarkCliIdentity;
  const readSecret = options.readSecret ?? readPlatformKeychainSecret;

  async function identity(): Promise<LarkCliIdentity | undefined> {
    return readIdentity(env);
  }

  async function loadStored(
    found: LarkCliIdentity,
  ): Promise<StoredLarkUserToken | undefined> {
    const secret = await readSecret(
      LARK_CLI_KEYCHAIN_SERVICE,
      larkCliTokenAccount(found.app_id, found.user_open_id),
    );
    return secret ? parseStoredLarkUserToken(secret) : undefined;
  }

  function startRefresh(found: LarkCliIdentity): Promise<void> {
    const key = larkUserTokenCacheKey(found);
    const existing = refreshing.get(key);
    if (existing) {
      return existing;
    }
    const command =
      options.command?.trim() || env.REGENIC_LARK_CLI?.trim() || "lark-cli";
    const spawnFn = options.spawn;
    const job = (async () => {
      tokens.delete(key);
      if (!spawnFn) {
        return;
      }
      try {
        await spawnFn({
          command: [command, "auth", "status", "--verify", "--json"],
          env,
          timeout_ms: LARK_CLI_REFRESH_TIMEOUT_MS,
        });
      } catch {
        // CLI still owns login. A failed verify just forces the next HTTP
        // call to fall back to lark-cli.
      }
    })().finally(() => {
      if (refreshing.get(key) === job) {
        refreshing.delete(key);
      }
    });
    refreshing.set(key, job);
    return job;
  }

  async function refresh(): Promise<void> {
    const found = await identity();
    if (!found) {
      return;
    }
    const job = startRefresh(found);
    if (options.refreshWaitMs !== undefined) {
      await settleWithin(job, options.refreshWaitMs);
      return;
    }
    await job;
  }

  async function token(): Promise<string | undefined> {
    const found = await identity();
    if (!found) {
      return undefined;
    }
    const key = larkUserTokenCacheKey(found);
    const at = now();
    const cached = tokens.get(key);
    if (cached && tokenStillUsable(cached.expires_at, at)) {
      return cached.token;
    }
    const stored = await loadStored(found);
    if (!stored) {
      return undefined;
    }
    tokens.set(key, {
      token: stored.access_token,
      expires_at: stored.expires_at,
      brand: found.brand,
      identity: found,
    });
    return stored.access_token;
  }

  return {
    token,
    refresh,
    identity,
    async brand() {
      const found = await identity();
      if (found?.brand) {
        return found.brand;
      }
      return found ? tokens.get(larkUserTokenCacheKey(found))?.brand : undefined;
    },
  };
}

/** Resolve when the work settles or the bound elapses, whichever is first. */
function settleWithin(work: Promise<unknown>, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    work.then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      () => {
        clearTimeout(timer);
        resolve();
      },
    );
  });
}

function tokenStillUsable(expiresAt: number | undefined, now: number): boolean {
  if (expiresAt === undefined) {
    return true;
  }
  return now < expiresAt;
}

function currentAppConfig(
  value: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const apps = value.apps;
  if (!Array.isArray(apps) || apps.length === 0) {
    return undefined;
  }
  const current = stringValue(value.currentApp);
  if (current) {
    const match = apps.find((item) => {
      if (!isObject(item)) {
        return false;
      }
      return (
        stringValue(item.name) === current || stringValue(item.appId) === current
      );
    });
    if (isObject(match)) {
      return match;
    }
    return undefined;
  }
  return isObject(apps[0]) ? apps[0] : undefined;
}

function firstUser(
  app: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  const users = app?.users;
  if (!Array.isArray(users) || !isObject(users[0])) {
    return undefined;
  }
  return users[0];
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
