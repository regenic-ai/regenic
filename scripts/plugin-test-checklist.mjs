#!/usr/bin/env node
/**
 * Build the assertion-id checklist from docs/zh/PLUGIN_MARKETPLACE_DESIGN.md §16.3
 * and compare it with node:test output.
 *
 *   node scripts/plugin-test-checklist.mjs
 *   node scripts/plugin-test-checklist.mjs --check test-output.txt
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const docPath = resolve("docs/zh/PLUGIN_MARKETPLACE_DESIGN.md");
const doc = readFileSync(docPath, "utf8");
const section = doc.split("### 16.3 用例")[1]?.split("### 16.4 对照方法")[0];
if (!section) {
  console.error("Could not find §16.3 in the design doc.");
  process.exit(2);
}

const assertions = [];
let deliverable = "";
let row = 0;
for (const line of section.split("\n")) {
  const heading = line.match(/^\*\*(M\d+-\d+)\b/);
  if (heading) {
    deliverable = heading[1];
    row = 0;
    continue;
  }
  if (!line.startsWith("|") || line.includes("|---") || line.includes("| 断言 |")) {
    continue;
  }
  const cells = line.split("|").slice(1, -1).map((cell) => cell.trim());
  if (cells.length < 2 || !deliverable) {
    continue;
  }
  row += 1;
  const id = `${deliverable}.${String(row).padStart(2, "0")}`;
  const voided = cells.some((cell) => cell.includes("（作废"));
  assertions.push({ id, deliverable, title: cells[0], expect: cells[1], voided });
}

const active = assertions.filter((item) => !item.voided);
const checkArg = process.argv.indexOf("--check");
if (checkArg === -1) {
  for (const item of active) {
    console.log(`${item.id}\t${item.title}`);
  }
  console.error(`assertions ${active.length}, voided ${assertions.length - active.length}`);
  process.exit(0);
}

const outputPath = process.argv[checkArg + 1];
if (!outputPath) {
  console.error("--check needs a test output file");
  process.exit(2);
}
const output = readFileSync(resolve(outputPath), "utf8");
const results = new Map();
const idPattern = /\b(M\d+-\d+\.\d{2})\b/;
for (const line of output.split("\n")) {
  const trimmed = line.trim();
  const match = trimmed.match(idPattern);
  if (!match) {
    continue;
  }
  const id = match[1];
  let status = "unknown";
  if (/^(✔|✓|ok\b)/.test(trimmed) || trimmed.includes(" # pass")) {
    status = "pass";
  } else if (/^(✖|✗|×|not ok\b)/.test(trimmed)) {
    status = "fail";
  } else if (/^# SKIP/.test(trimmed) || trimmed.includes(" # todo") || trimmed.includes(" # skip")) {
    status = "skip";
  } else {
    continue;
  }
  const seen = results.get(id) ?? [];
  seen.push(status);
  results.set(id, seen);
}

const known = new Set(active.map((item) => item.id));
const missing = [];
const failed = [];
const skipped = [];
const duplicated = [];
const passed = [];
for (const item of active) {
  const seen = results.get(item.id) ?? [];
  const passes = seen.filter((status) => status === "pass");
  if (seen.length === 0) {
    missing.push(item.id);
  } else if (seen.some((status) => status === "fail" || status === "skip") || passes.length !== 1 || seen.length !== 1) {
    if (seen.includes("fail")) failed.push(item.id);
    else if (seen.includes("skip")) skipped.push(item.id);
    else duplicated.push(item.id);
  } else {
    passed.push(item.id);
  }
}
const extra = [...results.keys()].filter((id) => !known.has(id));

const byDeliverable = new Map();
for (const item of active) {
  const bucket = byDeliverable.get(item.deliverable) ?? { pass: 0, total: 0 };
  bucket.total += 1;
  if (passed.includes(item.id)) {
    bucket.pass += 1;
  }
  byDeliverable.set(item.deliverable, bucket);
}

console.log("deliverable\tpassed\ttotal");
for (const [id, bucket] of byDeliverable) {
  console.log(`${id}\t${bucket.pass}\t${bucket.total}`);
}
console.log(`\npassed ${passed.length}`);
console.log(`missing ${missing.length}`);
console.log(`failed ${failed.length}${failed.length ? `: ${failed.join(", ")}` : ""}`);
console.log(`skipped ${skipped.length}${skipped.length ? `: ${skipped.join(", ")}` : ""}`);
console.log(`duplicated ${duplicated.length}${duplicated.length ? `: ${duplicated.join(", ")}` : ""}`);
console.log(`extra ${extra.length}${extra.length ? `: ${extra.join(", ")}` : ""}`);
if (passed.length) {
  console.log(`\npassed ids: ${passed.join(", ")}`);
}
process.exit(missing.length || failed.length || skipped.length || duplicated.length || extra.length ? 1 : 0);
