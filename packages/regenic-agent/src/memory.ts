import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type MemoryKind = "about" | "rule" | "log";

export class MemoryFiles {
  constructor(private readonly directory: string) {
    mkdirSync(join(directory, "log"), { recursive: true });
    for (const name of ["about.md", "rules.md"]) {
      const path = join(directory, name);
      try {
        readFileSync(path);
      } catch {
        writeFileSync(path, "");
      }
    }
  }

  pack(): string {
    const page = this.page();
    return [
      "# 关于",
      clip(page.about, 1_500) || "（空）",
      "# 规则",
      clip(page.rules, 3_000) || "（空）",
      "# 最近工作",
      clip(page.log, 2_000) || "（空）",
    ].join("\n");
  }

  page(): { about: string; rules: string; log: string } {
    return {
      about: read(join(this.directory, "about.md")),
      rules: read(join(this.directory, "rules.md")),
      log: read(join(this.directory, "log", `${dayStamp(new Date())}.md`)),
    };
  }

  remember(kind: MemoryKind, text: string, now: Date): void {
    const line = text.trim();
    if (!line) return;
    if (kind === "about") {
      append(join(this.directory, "about.md"), line);
      return;
    }
    if (kind === "rule") {
      append(join(this.directory, "rules.md"), line);
      return;
    }
    append(join(this.directory, "log", `${dayStamp(now)}.md`), `- ${line}`);
  }
}

function dayStamp(now: Date): string {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

function read(path: string): string {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}

function append(path: string, line: string): void {
  const current = read(path);
  writeFileSync(path, current ? `${current}\n${line}\n` : `${line}\n`);
}

function clip(value: string, limit: number): string {
  return value.length <= limit ? value : value.slice(value.length - limit);
}
