const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { existsSync } = require("node:fs");
const { mkdtemp, mkdir, readFile, readdir, symlink, writeFile } = require("node:fs/promises");
const { tmpdir, homedir } = require("node:os");
const { join } = require("node:path");
const tar = require("tar");
const { describe, it } = require("node:test");
const { marketInstallRegistry, parseRegistries, stagePluginPackage, temporaryNpmrc, unbundledDependencies } = require("../dist/plugin-npm");

const TOKEN = "npm_secret_token_9f3c";
const integrityOf = (bytes) => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;

async function packageArchive(root, name, version, options = {}) {
  const dir = join(root, `src-${name.replace(/[@/]/g, "_")}-${version}`);
  const pkg = join(dir, "package");
  await mkdir(pkg, { recursive: true });
  await writeFile(join(pkg, "package.json"), JSON.stringify({
    name,
    version,
    main: "index.js",
    scripts: { postinstall: "node -e \"require('fs').writeFileSync('postinstall-ran','1')\"" },
    ...(options.dependencies ? { dependencies: options.dependencies } : {}),
    ...(options.bundle ? { bundleDependencies: Object.keys(options.dependencies) } : {}),
    regenic: { plugin: true, kind: "connector" },
  }));
  await writeFile(join(pkg, "index.js"), "module.exports = {};\n");
  const entries = ["package"];
  if (options.symlink) {
    await symlink("/etc/hosts", join(pkg, "hosts"));
  }
  const file = join(dir, "pkg.tgz");
  if (options.escape) {
    await writeFile(join(dir, "evil.txt"), "x");
    await tar.c({ cwd: dir, gzip: true, file, preservePaths: true }, ["package", "package/../evil.txt"]);
  } else {
    await tar.c({ cwd: dir, gzip: true, file, portable: true }, entries);
  }
  const archive = await readFile(file);
  return { archive, integrity: integrityOf(archive) };
}

/** A fake registry server per origin; records every request. */
function registries(table) {
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    const target = new URL(url);
    requests.push({ url: target.href, authorization: init.headers?.authorization ?? null });
    const host = table[target.origin];
    if (!host) return new Response("not found", { status: 404 });
    if (host.status) return new Response("denied", { status: host.status });
    const pkg = Object.values(host.packages).find((item) => target.pathname.includes(item.tarballPath) || target.pathname.endsWith(`/${item.version}`) && decodeURIComponent(target.pathname).includes(item.name));
    if (!pkg) return new Response("not found", { status: 404 });
    if (target.pathname.endsWith(".tgz")) return new Response(pkg.archive);
    return Response.json({
      name: pkg.name,
      version: pkg.version,
      dist: { integrity: pkg.metaIntegrity ?? pkg.integrity, tarball: `${pkg.tarballOrigin ?? target.origin}${pkg.tarballPath}` },
    });
  };
  return { fetchImpl, requests };
}

function hosted(name, version, built, extra = {}) {
  return { name, version, ...built, tarballPath: `/${name}/-/pkg-${version}.tgz`, ...extra };
}

async function staging() {
  const root = await mkdtemp(join(tmpdir(), "regenic-npm-"));
  return { root, stagingRoot: join(root, "plugins", ".staging") };
}

const PRIVATE = JSON.stringify({ acme: { url: "https://npm.acme.test/", scopes: ["@acme"], auth: "keychain:acme" } });

describe("plugin npm sources", () => {
  it("M2-2.01 安装 @acme 作用域，公共源也有同名包", async () => {
    const ctx = await staging();
    const built = await packageArchive(ctx.root, "@acme/demo", "1.0.0");
    const { fetchImpl, requests } = registries({
      "https://npm.acme.test": { packages: { demo: hosted("@acme/demo", "1.0.0", built) } },
      "https://registry.npmjs.org": { packages: { demo: hosted("@acme/demo", "1.0.0", built) } },
    });
    const staged = await stagePluginPackage({
      name: "@acme/demo", version: "1.0.0", integrity: built.integrity,
      registries: parseRegistries(PRIVATE), stagingRoot: ctx.stagingRoot, fetchImpl,
    });
    assert.equal(staged.registry, "acme");
    assert.ok(requests.some((item) => item.url.startsWith("https://npm.acme.test/") && item.url.endsWith(".tgz")));
    assert.ok(!requests.some((item) => item.url.startsWith("https://registry.npmjs.org/")));
  });

  it("M2-2.02 私有源返回 401", async () => {
    const ctx = await staging();
    const { fetchImpl } = registries({ "https://npm.acme.test": { status: 401 } });
    await assert.rejects(
      stagePluginPackage({
        name: "@acme/demo", version: "1.0.0", integrity: `sha512-${"A".repeat(86)}==`,
        registries: parseRegistries(PRIVATE),
        credentials: { keychain: () => TOKEN },
        stagingRoot: ctx.stagingRoot, fetchImpl,
      }),
      (error) => {
        assert.match(error.message, /401/);
        assert.ok(!error.message.includes(TOKEN));
        assert.ok(!String(error.stack).includes(TOKEN));
        return true;
      },
    );
  });

  it("M2-2.03 .npmrc 写了 @regenic:registry= 指向另一个仓库", async () => {
    const ctx = await staging();
    const built = await packageArchive(ctx.root, "@regenic/demo", "1.0.0");
    const { fetchImpl, requests } = registries({
      "https://registry.npmjs.org": { packages: { demo: hosted("@regenic/demo", "1.0.0", built) } },
      "https://other.example.test": { packages: { demo: hosted("@regenic/demo", "1.0.0", built) } },
    });
    const staged = await stagePluginPackage({
      name: "@regenic/demo", version: "1.0.0", integrity: built.integrity,
      registries: parseRegistries(undefined),
      credentials: { npmrc: "@regenic:registry=https://other.example.test/\n" },
      stagingRoot: ctx.stagingRoot, fetchImpl,
    });
    assert.equal(staged.registry, "npm");
    assert.ok(requests.every((item) => item.url.startsWith("https://registry.npmjs.org/")));
  });

  it("M2-2.04 .npmrc 写了默认 registry=", async () => {
    const ctx = await staging();
    const built = await packageArchive(ctx.root, "plain-demo", "1.0.0");
    const { fetchImpl, requests } = registries({
      "https://registry.npmjs.org": { packages: { demo: hosted("plain-demo", "1.0.0", built) } },
      "https://other.example.test": { packages: { demo: hosted("plain-demo", "1.0.0", built) } },
    });
    await stagePluginPackage({
      name: "plain-demo", version: "1.0.0", integrity: built.integrity,
      registries: parseRegistries(PRIVATE),
      credentials: { npmrc: "registry=https://other.example.test/\n" },
      stagingRoot: ctx.stagingRoot, fetchImpl,
    });
    assert.ok(requests.length >= 2);
    assert.ok(requests.every((item) => item.url.startsWith("https://registry.npmjs.org/")));
  });

  it("M2-2.05 钥匙串没有凭据，.npmrc 有地址完全一致的凭据", async () => {
    const ctx = await staging();
    const built = await packageArchive(ctx.root, "@acme/demo", "1.0.0");
    const { fetchImpl, requests } = registries({
      "https://npm.acme.test": { packages: { demo: hosted("@acme/demo", "1.0.0", built) } },
    });
    const npmrc = [
      "//npm.acme.test/other/:_authToken=wrong_path_token",
      "//npm.acme.test:_authToken=wrong_prefix_token",
      `//npm.acme.test/:_authToken=${TOKEN}`,
    ].join("\n");
    await stagePluginPackage({
      name: "@acme/demo", version: "1.0.0", integrity: built.integrity,
      registries: parseRegistries(PRIVATE),
      credentials: { keychain: () => null, npmrc },
      stagingRoot: ctx.stagingRoot, fetchImpl,
    });
    assert.ok(requests.length >= 2);
    assert.ok(requests.every((item) => item.authorization === `Bearer ${TOKEN}`));
  });

  it("M2-2.06 安装运行依赖时调用 npm", async () => {
    const ctx = await staging();
    const built = await packageArchive(ctx.root, "@acme/demo", "1.0.0", { dependencies: { "left-pad": "^1.3.0" } });
    const { fetchImpl } = registries({
      "https://npm.acme.test": { packages: { demo: hosted("@acme/demo", "1.0.0", built) } },
    });
    const calls = [];
    await stagePluginPackage({
      name: "@acme/demo", version: "1.0.0", integrity: built.integrity,
      registries: parseRegistries(PRIVATE),
      credentials: { keychain: () => TOKEN },
      stagingRoot: ctx.stagingRoot, fetchImpl,
      async runNpm(args, options) {
        const userconfig = args.find((arg) => arg.startsWith("--userconfig="))?.slice("--userconfig=".length);
        calls.push({ args, userconfig, env: options.env, text: await readFile(userconfig, "utf8") });
      },
    });
    assert.equal(calls.length, 1);
    const [call] = calls;
    assert.ok(call.args.includes("--ignore-scripts"));
    assert.ok(call.userconfig.startsWith(ctx.stagingRoot));
    assert.notEqual(call.userconfig, join(homedir(), ".npmrc"));
    assert.equal(call.env.npm_config_userconfig, call.userconfig);
    assert.match(call.text, /^registry=https:\/\/registry\.npmjs\.org\//m);
    assert.match(call.text, /^@acme:registry=https:\/\/npm\.acme\.test\//m);
    assert.equal(call.text, temporaryNpmrc(parseRegistries(PRIVATE), { keychain: () => TOKEN }));
  });

  it("does not run npm when every dependency ships inside the package", async () => {
    assert.deepEqual(unbundledDependencies({ dependencies: { ws: "^8" }, bundleDependencies: ["ws"] }), []);
    assert.deepEqual(unbundledDependencies({ dependencies: { ws: "^8" }, bundledDependencies: true }), []);
    assert.deepEqual(
      unbundledDependencies({ dependencies: { zod: "^4", "@cursor/sdk": "^1" }, bundleDependencies: ["zod"] }),
      ["@cursor/sdk"],
    );
    const ctx = await staging();
    const built = await packageArchive(ctx.root, "@acme/bundled", "1.0.0", { dependencies: { ws: "^8.0.0" }, bundle: true });
    const { fetchImpl } = registries({
      "https://npm.acme.test": { packages: { demo: hosted("@acme/bundled", "1.0.0", built) } },
    });
    let ran = false;
    await stagePluginPackage({
      name: "@acme/bundled", version: "1.0.0", integrity: built.integrity,
      registries: parseRegistries(PRIVATE), stagingRoot: ctx.stagingRoot, fetchImpl,
      async runNpm() { ran = true; },
    });
    assert.equal(ran, false);
  });

  it("M2-2.08 connector-ok 的 postinstall", async () => {
    const ctx = await staging();
    const built = await packageArchive(ctx.root, "connector-ok", "1.0.0");
    const { fetchImpl } = registries({
      "https://registry.npmjs.org": { packages: { demo: hosted("connector-ok", "1.0.0", built) } },
    });
    const staged = await stagePluginPackage({
      name: "connector-ok", version: "1.0.0", integrity: built.integrity,
      registries: parseRegistries(undefined), stagingRoot: ctx.stagingRoot, fetchImpl,
    });
    assert.ok(existsSync(join(staged.directory, "package.json")));
    assert.equal(existsSync(join(staged.directory, "postinstall-ran")), false);
  });

  it("M2-2.09 tarball 含路径越界或符号链接", async () => {
    for (const variant of [{ escape: true }, { symlink: true }]) {
      const ctx = await staging();
      const built = await packageArchive(ctx.root, "connector-bad", "1.0.0", variant);
      const { fetchImpl } = registries({
        "https://registry.npmjs.org": { packages: { demo: hosted("connector-bad", "1.0.0", built) } },
      });
      await assert.rejects(stagePluginPackage({
        name: "connector-bad", version: "1.0.0", integrity: built.integrity,
        registries: parseRegistries(undefined), stagingRoot: ctx.stagingRoot, fetchImpl,
      }), /outside the package|links/);
      assert.deepEqual(await readdir(ctx.stagingRoot), []);
      assert.equal(existsSync(join(ctx.root, "plugins", "evil.txt")), false);
    }
  });

  it("M2-2.10 完整性与市场 JSON 不一致，或下载地址是 http:", async () => {
    const ctx = await staging();
    const built = await packageArchive(ctx.root, "connector-ok", "1.0.0");
    const other = await packageArchive(ctx.root, "connector-ok", "1.0.1");
    const mismatch = registries({
      "https://registry.npmjs.org": { packages: { demo: hosted("connector-ok", "1.0.0", other, { metaIntegrity: built.integrity }) } },
    });
    await assert.rejects(stagePluginPackage({
      name: "connector-ok", version: "1.0.0", integrity: built.integrity,
      registries: parseRegistries(undefined), stagingRoot: ctx.stagingRoot, fetchImpl: mismatch.fetchImpl,
    }), /integrity/);
    assert.deepEqual(await readdir(ctx.stagingRoot), []);

    const insecure = registries({
      "https://registry.npmjs.org": { packages: { demo: hosted("connector-ok", "1.0.0", built, { tarballOrigin: "http://registry.npmjs.org" }) } },
    });
    await assert.rejects(stagePluginPackage({
      name: "connector-ok", version: "1.0.0", integrity: built.integrity,
      registries: parseRegistries(undefined), stagingRoot: ctx.stagingRoot, fetchImpl: insecure.fetchImpl,
    }), /https/);
    assert.deepEqual(await readdir(ctx.stagingRoot), []);
    assert.ok(!insecure.requests.some((item) => item.url.startsWith("http:")));
  });

  it("M3-2.09 安装 connector-deps 后导出，假仓库随后发布了传递依赖的更高版本，再对空目录对齐", async () => {
    const ctx = await staging();
    const built = await packageArchive(ctx.root, "connector-deps", "1.0.0", {
      dependencies: { "@acme/lib": "^1.0.0" },
    });
    const lock = JSON.stringify({
      lockfileVersion: 3,
      packages: { "node_modules/@acme/lib": { version: "1.0.0" } },
    });
    const { fetchImpl } = registries({
      "https://registry.npmjs.org": { packages: { demo: hosted("connector-deps", "1.0.0", built) } },
    });
    let command = "";
    const staged = await stagePluginPackage({
      name: "connector-deps",
      version: "1.0.0",
      integrity: built.integrity,
      registries: parseRegistries(undefined),
      dependencyLock: lock,
      stagingRoot: ctx.stagingRoot,
      fetchImpl,
      async runNpm(args, options) {
        command = args[0];
        const saved = JSON.parse(await readFile(join(options.cwd, "package-lock.json"), "utf8"));
        const version = args[0] === "ci" ? saved.packages["node_modules/@acme/lib"].version : "2.0.0";
        await mkdir(join(options.cwd, "node_modules", "@acme", "lib"), { recursive: true });
        await writeFile(
          join(options.cwd, "node_modules", "@acme", "lib", "package.json"),
          JSON.stringify({ name: "@acme/lib", version }),
        );
      },
    });
    const installed = JSON.parse(await readFile(join(staged.directory, "node_modules", "@acme", "lib", "package.json"), "utf8"));
    assert.equal(command, "ci");
    assert.equal(installed.version, "1.0.0");
  });

  it("M3-2.11 锁定的 registry 是私有源，公共源也有同名同版本", async () => {
    const ctx = await staging();
    const built = await packageArchive(ctx.root, "connector-ok", "1.0.0");
    const { fetchImpl, requests } = registries({
      "https://npm.acme.test": { packages: { demo: hosted("connector-ok", "1.0.0", built) } },
      "https://registry.npmjs.org": { packages: { demo: hosted("connector-ok", "1.0.0", built) } },
    });
    await stagePluginPackage({
      name: "connector-ok",
      version: "1.0.0",
      integrity: built.integrity,
      registries: parseRegistries(PRIVATE),
      lockedRegistryUrl: "https://npm.acme.test/",
      stagingRoot: ctx.stagingRoot,
      fetchImpl,
    });
    assert.ok(requests.length > 0);
    assert.ok(requests.every((item) => item.url.startsWith("https://npm.acme.test/")));
  });

  it("市场安装写到清单和安装记录上的是同一个仓库地址", () => {
    const registries = parseRegistries(PRIVATE);
    const locked = marketInstallRegistry("https://npm.acme.test/", registries, "locked");
    const publicRegistry = marketInstallRegistry(undefined, registries, "npm");
    assert.equal(locked, "https://npm.acme.test/");
    assert.equal(publicRegistry, "https://registry.npmjs.org/");
    assert.notEqual(locked, "locked");
    assert.notEqual(publicRegistry, "npm");
  });
});
