#!/usr/bin/env node

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Provided by the Regenic kernel at load time; never shipped inside a plugin. */
export const HOST_MODULES = {
  "@regenic/connector-contract": ">=0.3.0",
  "@regenic/plugin-host": ">=0.1.0",
};
const SHIPPED_FILES = ["dist", "README.md", "CHANGELOG.md", "LICENSE"];
const DROPPED_FIELDS = ["private", "devDependencies", "scripts", "pnpm", "workspaces"];

/**
 * Turns a plugin source package into the manifest that gets published:
 * host modules become peers, workspace links are rejected, and pure
 * JavaScript dependencies are bundled. Dependencies that ship native
 * binaries per platform stay as normal dependencies so each machine
 * installs its own build.
 */
export function publishManifest(source, { platformSpecific = () => false } = {}) {
  if (source.regenic?.plugin !== true) {
    throw new Error(`${source.name ?? "package"} is not a Regenic plugin (regenic.plugin is not true)`);
  }
  if (!/^\d+\.\d+\.\d+/.test(source.version ?? "") || source.version === "0.0.0") {
    throw new Error(`${source.name} needs a release version, not ${source.version ?? "none"}`);
  }
  const manifest = Object.fromEntries(Object.entries(source).filter(([key]) => !DROPPED_FIELDS.includes(key)));
  const dependencies = {};
  const peerDependencies = { ...(source.peerDependencies ?? {}) };
  for (const [name, range] of Object.entries(source.dependencies ?? {})) {
    if (name in HOST_MODULES) {
      peerDependencies[name] = peerDependencies[name] ?? HOST_MODULES[name];
      continue;
    }
    if (String(range).startsWith("workspace:")) {
      throw new Error(`${source.name} depends on workspace package ${name}; publish it or bundle it first`);
    }
    dependencies[name] = range;
  }
  for (const name of Object.keys(peerDependencies)) {
    if (name in HOST_MODULES && String(peerDependencies[name]).startsWith("workspace:")) {
      peerDependencies[name] = HOST_MODULES[name];
    }
  }
  const bundled = Object.keys(dependencies).filter((name) => !platformSpecific(name)).sort();
  manifest.dependencies = dependencies;
  if (Object.keys(peerDependencies).length > 0) {
    manifest.peerDependencies = peerDependencies;
  }
  if (bundled.length > 0) {
    manifest.bundleDependencies = bundled;
  } else {
    delete manifest.bundleDependencies;
    delete manifest.bundledDependencies;
  }
  manifest.files = SHIPPED_FILES.filter((file) => file !== "LICENSE" || source.files?.includes("LICENSE"));
  manifest.publishConfig = { ...(source.publishConfig ?? {}), access: "public" };
  return manifest;
}

/** A dependency that picks a per-platform native package at install time. */
async function isPlatformSpecific(packageDir, name) {
  try {
    const installed = JSON.parse(await readFile(join(packageDir, "node_modules", name, "package.json"), "utf8"));
    return Object.keys(installed.optionalDependencies ?? {}).some((dep) =>
      /(darwin|linux|win32|freebsd)-(arm64|x64|ia32|arm)/.test(dep));
  } catch {
    return false;
  }
}

async function npm(args, cwd) {
  const { stdout } = await run(process.platform === "win32" ? "npm.cmd" : "npm", args, {
    cwd,
    maxBuffer: 16 * 1024 * 1024,
    shell: process.platform === "win32",
  });
  return stdout;
}

export async function packPlugin(packageDir, outDir) {
  const source = JSON.parse(await readFile(join(packageDir, "package.json"), "utf8"));
  if (source.scripts?.build) {
    await npm(["run", "build", "--silent"], packageDir);
  }
  const platform = new Set();
  for (const name of Object.keys(source.dependencies ?? {})) {
    if (await isPlatformSpecific(packageDir, name)) platform.add(name);
  }
  const manifest = publishManifest(source, { platformSpecific: (name) => platform.has(name) });
  if (!existsSync(join(packageDir, "dist"))) {
    throw new Error(`${source.name} has no dist/ after build`);
  }
  if (!existsSync(join(packageDir, "CHANGELOG.md"))) {
    throw new Error(`${source.name} has no CHANGELOG.md; the market needs release notes for ${source.version}`);
  }
  const staging = await mkdtemp(join(tmpdir(), "regenic-pack-"));
  try {
    for (const file of manifest.files) {
      if (existsSync(join(packageDir, file))) {
        await cp(join(packageDir, file), join(staging, file), { recursive: true });
      }
    }
    await writeFile(join(staging, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    if (manifest.bundleDependencies?.length) {
      const installOnly = { ...manifest, dependencies: Object.fromEntries(
        manifest.bundleDependencies.map((name) => [name, manifest.dependencies[name]])) };
      delete installOnly.peerDependencies;
      await writeFile(join(staging, "package.json"), JSON.stringify(installOnly));
      await npm(["install", "--omit=dev", "--omit=peer", "--legacy-peer-deps", "--ignore-scripts",
        "--no-audit", "--no-fund", "--no-package-lock"], staging);
      await rm(join(staging, "node_modules", ".bin"), { recursive: true, force: true });
      await rm(join(staging, "node_modules", ".package-lock.json"), { force: true });
      await writeFile(join(staging, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    }
    await mkdir(outDir, { recursive: true });
    const packed = JSON.parse(await npm(["pack", "--json", "--pack-destination", resolve(outDir)], staging));
    const file = join(resolve(outDir), packed[0].filename);
    const bytes = await readFile(file);
    return {
      name: manifest.name,
      version: manifest.version,
      file,
      size: bytes.byteLength,
      integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
      bundled: manifest.bundleDependencies ?? [],
      installed_on_target: Object.keys(manifest.dependencies).filter((name) => !(manifest.bundleDependencies ?? []).includes(name)),
      peers: Object.keys(manifest.peerDependencies ?? {}),
      entries: packed[0].entryCount,
    };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function main(argv) {
  const outIndex = argv.indexOf("--out");
  if (outIndex === -1 || !argv[outIndex + 1]) {
    throw new Error("Usage: pack-plugin.mjs <package-dir>... --out <dir>");
  }
  const outDir = argv[outIndex + 1];
  const dirs = argv.filter((_, index) => index !== outIndex && index !== outIndex + 1);
  if (dirs.length === 0) {
    throw new Error("Usage: pack-plugin.mjs <package-dir>... --out <dir>");
  }
  const results = [];
  for (const dir of dirs) {
    results.push(await packPlugin(resolve(dir), outDir));
  }
  console.log(JSON.stringify(results, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
