#!/usr/bin/env node

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { productMembers } from "./family.mjs";
import { verifyReleaseState } from "./verify.mjs";
import { compareVersions, nextVersion, parseVersion, releaseTag } from "./version.mjs";

function writeVersion(root, manifestPath, from, to) {
  const path = join(root, manifestPath);
  const text = readFileSync(path, "utf8");
  const line = `"version": "${from}"`;
  if (!text.includes(line)) {
    throw new Error(`${manifestPath}: cannot locate ${line}`);
  }
  writeFileSync(path, text.replace(line, `"version": "${to}"`));
}

export function planProductBump(root, request) {
  const state = verifyReleaseState(root);
  parseVersion(state.version);
  const version = nextVersion(state.version, request);
  if (compareVersions(version, state.version) <= 0) {
    throw new Error(`next version ${version} must be higher than ${state.version}`);
  }
  return {
    from: state.version,
    to: version,
    tag: releaseTag(version),
    members: productMembers(root).map((member) => ({
      manifestPath: member.manifestPath,
      from: member.version,
      to: version,
    })),
  };
}

export function applyProductBump(root, plan) {
  for (const member of plan.members) {
    writeVersion(root, member.manifestPath, member.from, member.to);
  }
  verifyReleaseState(root);
}

function usage() {
  return "usage: node scripts/release/bump.mjs [--dry-run] <major|minor|patch|x.y.z>";
}

function main(argv) {
  const args = argv.filter((argument) => argument !== "--");
  const dryRun = args.includes("--dry-run");
  const request = args.find((argument) => argument !== "--dry-run");
  if (!request) throw new Error(usage());

  const plan = planProductBump(process.cwd(), request);
  console.log(`product ${plan.from} -> ${plan.to}`);
  for (const member of plan.members) {
    console.log(`  ${member.manifestPath}: ${member.from} -> ${member.to}`);
  }
  if (dryRun) {
    console.log("dry run, nothing written");
    return;
  }
  applyProductBump(process.cwd(), plan);
  console.log("wrote product family versions. Commit the manifests, then after merge:");
  console.log(`  git tag ${plan.tag}`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
