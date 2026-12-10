const assert = require("node:assert/strict");
const { createCipheriv, randomBytes } = require("node:crypto");
const { afterEach, describe, it } = require("node:test");
const {
  createLarkUserTokenSource,
  decryptLarkCliSecret,
  unwrapGoKeyringSecret,
  feishuOpenApiBaseUrl,
  isFeishuTokenError,
  FeishuApiError,
  LARK_CLI_REFRESH_TIMEOUT_MS,
  larkCliSecretFileName,
  larkCliTokenAccount,
  parseLarkCliIdentity,
  parseStoredLarkUserToken,
  resetLarkUserTokenCache,
} = require("../dist");

afterEach(() => {
  resetLarkUserTokenCache();
});

describe("lark user token", () => {
  it("reads the current app and user from lark-cli config JSON", () => {
    const identity = parseLarkCliIdentity({
      currentApp: "work",
      apps: [
        { appId: "cli_other", users: [{ userOpenId: "ou_x" }] },
        {
          name: "work",
          appId: "cli_1",
          brand: "feishu",
          users: [{ userOpenId: "ou_1", userName: "Ada" }],
        },
      ],
    });
    assert.deepEqual(identity, {
      app_id: "cli_1",
      user_open_id: "ou_1",
      brand: "feishu",
    });
    assert.equal(larkCliTokenAccount("cli_1", "ou_1"), "cli_1:ou_1");
  });

  it("decrypts the macOS lark-cli secret file", () => {
    assert.equal(larkCliSecretFileName("cli_1:ou_1"), "cli_1_ou_1.enc");
    const key = randomBytes(32);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const body = Buffer.concat([
      cipher.update('{"accessToken":"u-1"}', "utf8"),
      cipher.final(),
    ]);
    const blob = Buffer.concat([iv, body, cipher.getAuthTag()]);
    assert.equal(decryptLarkCliSecret(blob, key), '{"accessToken":"u-1"}');
    assert.equal(decryptLarkCliSecret(blob, randomBytes(32)), undefined);
    const wrapped =
      "go-keyring-base64:" +
      Buffer.from(key.toString("base64"), "utf8").toString("base64");
    assert.equal(unwrapGoKeyringSecret(wrapped), key.toString("base64"));
    assert.equal(
      unwrapGoKeyringSecret("go-keyring-encoded:" + Buffer.from("u-1", "utf8").toString("hex")),
      "u-1",
    );
  });

  it("parses the keychain UAT JSON", () => {
    const stored = parseStoredLarkUserToken({
      accessToken: "u-1",
      expiresAt: 1_700_000_000_000,
    });
    assert.deepEqual(stored, {
      access_token: "u-1",
      expires_at: 1_700_000_000_000,
    });
  });

  it("returns a cached access token without spawning lark-cli", async () => {
    let now = 1_700_000_000_000;
    const spawned = [];
    const source = createLarkUserTokenSource({
      now: () => now,
      async readIdentity() {
        return { app_id: "cli_1", user_open_id: "ou_1", brand: "feishu" };
      },
      async readSecret() {
        return JSON.stringify({
          accessToken: "u-old",
          expiresAt: 1_700_000_600_000,
        });
      },
      async spawn(input) {
        spawned.push(input.command);
        return { stdout: "{}", stderr: "", exit_code: 0 };
      },
    });
    assert.equal(await source.token(), "u-old");
    now = 1_700_000_500_000;
    assert.equal(await source.token(), "u-old");
    now = 1_700_000_700_000;
    assert.equal(await source.token(), "u-old");
    assert.deepEqual(spawned, []);
  });

  it("does not spawn CLI when identity or the keychain token is missing", async () => {
    const spawned = [];
    const missingIdentity = createLarkUserTokenSource({
      async readIdentity() {
        return undefined;
      },
      async spawn(input) {
        spawned.push(input.command);
        return { stdout: "{}", stderr: "", exit_code: 0 };
      },
    });
    assert.equal(await missingIdentity.token(), undefined);
    const missingSecret = createLarkUserTokenSource({
      async readIdentity() {
        return { app_id: "cli_1", user_open_id: "ou_1" };
      },
      async readSecret() {
        return undefined;
      },
      async spawn(input) {
        spawned.push(input.command);
        return { stdout: "{}", stderr: "", exit_code: 0 };
      },
    });
    assert.equal(await missingSecret.token(), undefined);
    assert.deepEqual(spawned, []);
  });

  it("keeps tokens and in-flight refresh per identity", async () => {
    const sourceA = createLarkUserTokenSource({
      async readIdentity() {
        return { app_id: "cli_1", user_open_id: "ou_a" };
      },
      async readSecret(_service, account) {
        return JSON.stringify({ accessToken: `u-${account}` });
      },
    });
    const sourceB = createLarkUserTokenSource({
      async readIdentity() {
        return { app_id: "cli_1", user_open_id: "ou_b" };
      },
      async readSecret(_service, account) {
        return JSON.stringify({ accessToken: `u-${account}` });
      },
    });
    assert.equal(await sourceA.token(), "u-cli_1:ou_a");
    assert.equal(await sourceB.token(), "u-cli_1:ou_b");
  });

  it("lets an interactive caller stop waiting while a shared verify keeps running", async () => {
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const spawned = [];
    const interactive = createLarkUserTokenSource({
      refreshWaitMs: 20,
      async readIdentity() {
        return { app_id: "cli_1", user_open_id: "ou_1" };
      },
      async spawn(input) {
        spawned.push(input);
        await gate;
        return { stdout: "{}", stderr: "", exit_code: 0 };
      },
    });
    const sync = createLarkUserTokenSource({
      async readIdentity() {
        return { app_id: "cli_1", user_open_id: "ou_1" };
      },
      async spawn() {
        throw new Error("shared refresh must not spawn twice");
      },
    });
    const waiting = interactive.refresh();
    const started = Date.now();
    await waiting;
    assert.ok(Date.now() - started < 200);
    const done = sync.refresh();
    release();
    await done;
    assert.equal(spawned.length, 1);
    assert.deepEqual(spawned[0].command, [
      "lark-cli",
      "auth",
      "status",
      "--verify",
      "--json",
    ]);
    assert.equal(spawned[0].timeout_ms, LARK_CLI_REFRESH_TIMEOUT_MS);
  });

  it("maps Feishu and Lark API hosts and token errors", () => {
    assert.equal(feishuOpenApiBaseUrl("feishu"), "https://open.feishu.cn");
    assert.equal(feishuOpenApiBaseUrl("lark"), "https://open.larksuite.com");
    assert.equal(isFeishuTokenError(new FeishuApiError("token invalid", "99991663")), true);
    assert.equal(isFeishuTokenError(new FeishuApiError("scope missing", "99991679")), false);
    assert.equal(isFeishuTokenError(new FeishuApiError("not in chat", "230002")), false);
  });

  it("builds Windows credential targets for keytar-compatible storage", () => {
    const { windowsCredentialTargets } = require("../dist");
    assert.deepEqual(windowsCredentialTargets("lark-cli", "cli_1:ou_1"), [
      "lark-cli:cli_1:ou_1",
      "cli_1:ou_1",
    ]);
    assert.deepEqual(windowsCredentialTargets("  ", "cli_1:ou_1"), []);
  });
});
