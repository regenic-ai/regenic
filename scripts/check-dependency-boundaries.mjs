import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const violations = [];

const coreApps = ["apps/api/src", "apps/worker/src", "apps/desktop/src"];
for (const relative of coreApps) {
  scan(relative, (file, source) => {
    for (const spec of importedSpecs(source)) {
      if (spec === "@regenicapi/regenic-agent" || spec.startsWith("@regenicapi/regenic-agent/")) {
        violations.push(
          `${relativePath(file)}: Core application imports the personal agent ${spec}`,
        );
      }
      if (
        relative === "apps/api/src" &&
        path.basename(file).startsWith("personal-connector-") &&
        path.resolve(path.dirname(file), spec).replace(/\.(?:ts|js)$/, "") ===
          path.join(root, "apps/api/src/personal-connector.service")
      ) {
        violations.push(
          `${relativePath(file)}: Connector helper imports its owning service; use leaf types or explicit state capabilities`,
        );
      }
      if (/^@regenic\/.+-connector$/.test(spec)) {
        violations.push(
          `${relativePath(file)}: Core application imports concrete connector ${spec}`,
        );
      }
      if (spec === "@regenic/bench-kit" || /^@regenic\/.+-perf$/.test(spec)) {
        violations.push(
          `${relativePath(file)}: Production application imports measurement package ${spec}`,
        );
      }
    }
  });
}

for (const entry of readdirSync(path.join(root, "packages"), {
  withFileTypes: true,
})) {
  if (!entry.isDirectory() || !entry.name.endsWith("-connector")) {
    continue;
  }
  for (const folder of ["src", "test"]) {
    const relative = path.join("packages", entry.name, folder);
    scan(relative, (file, source) => {
      for (const spec of importedSpecs(source)) {
        if (spec === "@regenic/domain" || spec.startsWith("@regenic/domain/")) {
          violations.push(
            `${relativePath(file)}: Connector imports kernel package ${spec}`,
          );
        }
        if (
          spec === "@regenic/authority-store" ||
          spec === "@regenic/blob-store" ||
          spec.startsWith("@regenic/authority-store/") ||
          spec.startsWith("@regenic/blob-store/") ||
          spec === "@regenic/api"
        ) {
          violations.push(
            `${relativePath(file)}: Connector imports Core persistence ${spec}`,
          );
        }
      }
    });
  }
}

scan("packages/connector-test-utils/src", (file, source) => {
  for (const spec of importedSpecs(source)) {
    if (
      spec === "@regenic/domain" ||
      spec.startsWith("@regenic/domain/") ||
      spec === "@regenic/authority-store" ||
      spec === "@regenic/blob-store" ||
      spec.startsWith("@regenic/authority-store/") ||
      spec.startsWith("@regenic/blob-store/") ||
      /^@regenic\/.+-connector$/.test(spec)
    ) {
      violations.push(
        `${relativePath(file)}: Connector test SDK imports kernel or connector package ${spec}`,
      );
    }
  }
});

scan("packages/bench-kit/src", (file, source) => {
  for (const spec of importedSpecs(source)) {
    if (spec.startsWith("@regenic/")) {
      violations.push(
        `${relativePath(file)}: bench-kit imports ${spec}`,
      );
    }
  }
});

for (const entry of readdirSync(path.join(root, "packages"), { withFileTypes: true })) {
  if (!entry.isDirectory()) {
    continue;
  }
  const production = entry.name !== "bench-kit" && !entry.name.endsWith("-perf");
  if (production) {
    scan(path.join("packages", entry.name, "src"), (file, source) => {
      for (const spec of importedSpecs(source)) {
        if (spec === "@regenic/bench-kit" || /^@regenic\/.+-perf$/.test(spec)) {
          violations.push(
            `${relativePath(file)}: Production package imports measurement package ${spec}`,
          );
        }
      }
    });
    continue;
  }
  if (!entry.name.endsWith("-perf")) {
    continue;
  }
  for (const folder of ["src", "bench", "test"]) {
    scan(path.join("packages", entry.name, folder), (file, source) => {
      for (const spec of importedSpecs(source)) {
        if (/^@regenic\/.+-perf$/.test(spec)) {
          violations.push(
            `${relativePath(file)}: Performance package imports ${spec}`,
          );
        }
        if (
          entry.name === "plugin-perf" &&
          (spec === "@regenic/domain" || spec === "@regenic/api" || /^@regenic\/.+-connector$/.test(spec))
        ) {
          violations.push(
            `${relativePath(file)}: plugin-perf imports ${spec}`,
          );
        }
      }
    });
  }
}

// The summary of a result means different things per kind. Read it through
// answerSummary, failureReason, or resultText so error text is never an answer.
const RESULT_READERS = new Set([
  path.join("packages", "connector-contract", "src", "executor.ts"),
]);
const DIRECT_SUMMARY_READ = /\.result\??\.summary\b/;
for (const folder of ["apps", "packages"]) {
  for (const entry of readdirSync(path.join(root, folder), { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }
    scan(path.join(folder, entry.name, "src"), (file, source) => {
      if (RESULT_READERS.has(relativePath(file))) {
        return;
      }
      source.split("\n").forEach((line, index) => {
        if (DIRECT_SUMMARY_READ.test(line)) {
          violations.push(
            `${relativePath(file)}:${index + 1}: Reads result.summary directly; use answerSummary, failureReason, or resultText`,
          );
        }
      });
    });
  }
}

if (violations.length > 0) {
  console.error("Dependency boundary violations:");
  for (const violation of violations) {
    console.error(`- ${violation}`);
  }
  process.exitCode = 1;
} else {
  console.log("Dependency boundaries: ok");
}

function scan(relative, visit) {
  const absolute = path.join(root, relative);
  if (!exists(absolute)) {
    return;
  }
  walk(absolute, (file) => {
    if (/\.(?:ts|tsx|js|mjs|cjs)$/.test(file)) {
      visit(file, readFileSync(file, "utf8"));
    }
  });
}

function walk(dir, visit) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, visit);
    } else {
      visit(full);
    }
  }
}

function importedSpecs(source) {
  const specs = [];
  const pattern =
    /(?:from\s+|import\s*\(|require\s*\()\s*["']([^"']+)["']/g;
  for (const match of source.matchAll(pattern)) {
    specs.push(match[1]);
  }
  return specs;
}

function exists(file) {
  try {
    return statSync(file).isDirectory();
  } catch {
    return false;
  }
}

function relativePath(file) {
  return path.relative(root, file);
}
