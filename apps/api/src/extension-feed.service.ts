import { Injectable, OnModuleDestroy } from "@nestjs/common";
import {
  ExtensionFeedConnection,
  ExtensionFeedRebuildError,
  clampFeedLimit,
  clampWaitTimeout,
  type ExtensionPage,
} from "@regenic/authority-store/sqlite";
import { PersonalRuntimeService } from "./personal-runtime.service";

@Injectable()
export class ExtensionFeedService implements OnModuleDestroy {
  private connection: ExtensionFeedConnection | null = null;
  private path: string | undefined;

  constructor(private readonly runtime: PersonalRuntimeService) {}

  onModuleDestroy(): void {
    this.connection?.close();
    this.connection = null;
  }

  info(kinds: readonly string[]) {
    return this.open().info(kinds);
  }

  read(after: string, limit: unknown, kinds: readonly string[]): ExtensionPage {
    return this.open().read(after, clampFeedLimit(limit), kinds);
  }

  snapshot(cursor: string | undefined, limit: unknown, kinds: readonly string[]): ExtensionPage {
    return this.open().snapshot(cursor, clampFeedLimit(limit), kinds);
  }

  async wait(after: string, timeout: unknown, kinds: readonly string[]): Promise<ExtensionPage> {
    const budget = clampWaitTimeout(timeout);
    const deadline = Date.now() + budget;
    let page = this.read(after, 100, kinds);
    while (!page.changes.length && !page.has_more && Date.now() < deadline) {
      await delay(200);
      page = this.read(after, 100, kinds);
    }
    return page;
  }

  resolve(target: string, recordId: string) {
    try {
      return this.open().resolve(target, recordId);
    } catch (error) {
      if (error instanceof ExtensionFeedUnavailableError) return null;
      throw error;
    }
  }

  private open(): ExtensionFeedConnection {
    const path = this.runtime.sqliteDatabasePath();
    if (!path) {
      throw new ExtensionFeedUnavailableError();
    }
    if (!this.connection || this.path !== path) {
      this.connection?.close();
      this.connection = new ExtensionFeedConnection(path);
      this.path = path;
    }
    return this.connection;
  }
}

export class ExtensionFeedUnavailableError extends Error {
  constructor() {
    super("Extension feed is only available for the local SQLite kernel");
    this.name = "ExtensionFeedUnavailableError";
  }
}

export function feedError(error: unknown): { status: number; body: { error: { code: string; message: string } } } | null {
  if (error instanceof ExtensionFeedRebuildError) {
    return { status: 410, body: { error: { code: "rebuild_required", message: error.message } } };
  }
  if (error instanceof ExtensionFeedUnavailableError) {
    return { status: 404, body: { error: { code: "not_found", message: error.message } } };
  }
  return null;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
