#!/usr/bin/env node

import { pathToFileURL } from "node:url";
import { productMembers, sdkMembers } from "./family.mjs";
import { isVersion, releaseTag } from "./version.mjs";

export function verifyReleaseState(root = process.cwd()) {
  const errors = [];
  const product = productMembers(root);
  const sdk = sdkMembers(root);
  const rootMember = product.find((member) => member.manifestPath === "package.json");

  if (!rootMember || !isVersion(rootMember.version)) {
    errors.push("package.json must declare a product version x.y.z, x.y.z-alpha.n, or x.y.z-rc.n");
  }

  const productVersion = rootMember?.version;
  for (const member of product) {
    if (!isVersion(member.version)) {
      errors.push(`${member.manifestPath} must declare a product version, got ${member.version ?? "none"}`);
      continue;
    }
    if (productVersion && member.version !== productVersion) {
      errors.push(
        `${member.manifestPath} is ${member.version}, product family is ${productVersion}`,
      );
    }
  }

  for (const member of sdk) {
    if (!isVersion(member.version)) {
      errors.push(`${member.manifestPath} must declare an SDK version, got ${member.version ?? "none"}`);
    }
  }

  if (errors.length > 0) {
    const error = new Error(errors.join("\n"));
    error.errors = errors;
    throw error;
  }

  return {
    version: productVersion,
    tag: releaseTag(productVersion),
    product: product.map((member) => member.manifestPath),
    sdk: sdk.map((member) => ({ path: member.manifestPath, version: member.version })),
  };
}

function main() {
  const result = verifyReleaseState(process.cwd());
  console.log(`product ${result.version}`);
  console.log(`tag ${result.tag}`);
  for (const member of result.sdk) {
    console.log(`sdk ${member.path}: ${member.version}`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
