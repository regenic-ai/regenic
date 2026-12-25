import { Inject, Injectable, OnModuleDestroy, forwardRef } from "@nestjs/common";
import type { INestApplication } from "@nestjs/common";
import { loadEnv } from "@regenic/config";
import {
  AppProcessHost,
  appHostEnabled,
  resolvePluginDataRoot,
  type AppHostApp,
  type OutgoingEntry,
} from "@regenic/plugin-manager";
import { resolvePluginDirectory } from "./channel-plugins";
import { ExtensionRegistry } from "./extension-registry";
import { PersonalPluginService } from "./personal-plugin.service";

/** Pages of a kernel-hosted app are served under `${APP_PAGE_PROXY}/<id>/page/<path>`. */
export const APP_PAGE_PROXY = "/v1/me/apps";

export type KernelAppHostSnapshot =
  | { host: "kernel"; settled: boolean; page_proxy: string; apps: AppHostApp[] }
  | { host: "none"; apps: [] };

@Injectable()
export class AppHostService implements OnModuleDestroy {
  private host: AppProcessHost | null = null;
  private settled = false;

  constructor(
    @Inject(ExtensionRegistry)
    private readonly registry: ExtensionRegistry,
    @Inject(forwardRef(() => PersonalPluginService))
    private readonly plugins: PersonalPluginService,
  ) {}

  startAfterListen(app: INestApplication, env: NodeJS.ProcessEnv = process.env): void {
    if (this.host || !appHostEnabled(this.plugins.deployment(env), env)) {
      return;
    }
    const pluginDir = resolvePluginDirectory(env);
    if (!pluginDir) {
      return;
    }
    const origin = kernelOrigin(app);
    this.settled = false;
    this.host = new AppProcessHost({
      pluginDir,
      dataRoot: resolvePluginDataRoot(env, pluginDir),
      origin,
      nodeBinary: process.execPath,
      onRegister: (item) => this.registry.put(item.id, item),
      onRetire: (id) => this.registry.delete(id),
    });
    void this.sync().then(() => {
      this.settled = true;
    }, () => {
      this.settled = true;
    });
  }

  snapshot(): KernelAppHostSnapshot {
    if (!this.host) {
      return { host: "none", apps: [] };
    }
    return { host: "kernel", settled: this.settled, page_proxy: APP_PAGE_PROXY, apps: this.host.list() };
  }

  app(id: string): AppHostApp | null {
    return this.host?.get(id) ?? null;
  }

  sync(): Promise<void> {
    return this.host?.sync() ?? Promise.resolve();
  }

  /** Ask the kernel host to store messages. The desktop never learns the directory. */
  rememberOutgoing(id: string, entries: OutgoingEntry[]): boolean {
    return this.host?.rememberOutgoing(id, entries) ?? false;
  }

  stopBackground(): void {
    void this.onModuleDestroy().catch((error) => console.error("App host shutdown failed", error));
  }

  async onModuleDestroy(): Promise<void> {
    const host = this.host;
    this.host = null;
    if (host) {
      await host.stop();
    }
  }
}

export function kernelOrigin(app: INestApplication): string {
  const env = loadEnv();
  const bound = app.getHttpServer().address();
  const port = typeof bound === "object" && bound ? bound.port : env.PORT;
  const host = env.LISTEN_HOST.trim();
  const loopback = host === "0.0.0.0" || host === "::" || host === "[::]" ? "127.0.0.1" : host;
  return `http://${loopback}:${port}`;
}
