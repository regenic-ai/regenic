import { Inject, Injectable, OnModuleDestroy, forwardRef } from "@nestjs/common";
import type { INestApplication } from "@nestjs/common";
import type { IncomingMessage, ServerResponse } from "node:http";
import { loadEnv } from "@regenic/config";
import { AppProcessHost, forwardAppPage, resolvePluginDataRoot, type AppHostApp } from "@regenic/plugin-manager";
import { resolvePluginDirectory } from "./channel-plugins";
import { ExtensionRegistry } from "./extension-registry";
import { PersonalPluginService } from "./personal-plugin.service";

export type KernelAppHostSnapshot =
  | { host: "kernel"; settled: boolean; apps: AppHostApp[] }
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
    if (this.host) {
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
    return { host: "kernel", settled: this.settled, apps: this.host.list() };
  }

  sync(): Promise<void> {
    return this.host?.sync() ?? Promise.resolve();
  }

  /** Relay one authenticated page request to the app listening on this machine. */
  proxyPage(id: string, suffix: string, request: IncomingMessage, response: ServerResponse): void {
    const app = this.host?.get(id);
    if (!app || app.port <= 0 || !app.page_secret || app.status === "unavailable") {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({
        error: { code: "app_not_ready", message: "应用页面还没准备好。" },
      }));
      return;
    }
    forwardAppPage({
      port: app.port,
      pageSecret: app.page_secret,
      pathAndQuery: suffix,
      request,
      response,
    });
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
