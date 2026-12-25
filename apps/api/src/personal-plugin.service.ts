import { watch, type FSWatcher } from "node:fs";
import { bootedPluginSystem, pluginDataVersionsPath } from "./plugin-boot";
import {
  Inject,
  Injectable,
  Optional,
  ConflictException,
  NotFoundException,
  OnModuleDestroy,
  forwardRef,
} from "@nestjs/common";
import {
  ChannelDriverRegistry,
  LocalExecutorPluginRegistry,
} from "@regenic/domain";
import {
  ensurePluginDirectory,
  listPluginInventory,
  loadNewExtraPlugins,
  UNLOADED_CONNECTOR_REGISTRATION,
  resolvePluginDirectory,
  retryMarketPluginRegistration as retryPluginRegistration,
} from "./channel-plugins";
import { loadEnv } from "@regenic/config";
import {
  PluginError,
  PluginSystem,
  appPluginInstallError,
  deploymentMode,
  identityKeys,
  localRequestRejection,
  readManifest,
  resolvePluginDataRoot,
  type DeploymentMode,
  type NpmInstallOrigin,
} from "@regenic/plugin-manager";
import { AppHostService } from "./app-host.service";
import { ownersFromInventory, publishConnectorOwners } from "./plugin-installation-owner";

const WATCH_DEBOUNCE_MS = 400;

export interface ManagedRuntime {
  status: string;
  error: string | null;
  connector_types: string[];
  executors: string[];
}

@Injectable()
export class PersonalPluginService implements OnModuleDestroy {
  private watcher: FSWatcher | undefined;
  private debounce: ReturnType<typeof setTimeout> | undefined;
  private started = false;
  private stopping = false;
  private starting: Promise<void> | undefined;
  private managed: PluginSystem | undefined;
  private managedError: string | undefined;

  constructor(
    @Inject(ChannelDriverRegistry)
    private readonly drivers: ChannelDriverRegistry,
    @Inject(LocalExecutorPluginRegistry)
    private readonly executors: LocalExecutorPluginRegistry,
    @Optional()
    @Inject(forwardRef(() => AppHostService))
    private readonly appHost?: AppHostService,
  ) {}

  startAfterListen(env: NodeJS.ProcessEnv = process.env): void {
    if (this.started) {
      return;
    }
    this.started = true;
    this.stopping = false;
    this.watchPluginDir(env);
    this.starting = this.startManaged(env);
  }

  cliToken(): Promise<string | null> {
    return this.managed?.cliToken() ?? Promise.resolve(null);
  }

  deployment(env: NodeJS.ProcessEnv = process.env): DeploymentMode {
    return deploymentMode(env, loadEnv().LISTEN_HOST);
  }

  rejectProxied(headers: Record<string, string | string[] | undefined>, host?: string): string | null {
    return localRequestRejection(this.deployment(), headers, host);
  }

  managedState() {
    if (!this.managed) {
      return { available: false, error: this.managedError ?? "plugin manager is not running", plugins: {} };
    }
    return this.managed.list().then((plugins) => ({
      available: true,
      deployment: this.deployment(),
      plugins,
    }));
  }

  async installDirectory(
    source: string,
    mode: "copy" | "link",
    origin?: NpmInstallOrigin,
  ) {
    const system = this.requireManaged();
    const manifest = await readManifest(source).catch(() => null);
    const blocked = manifest ? appPluginInstallError(manifest.kind, this.deployment()) : null;
    if (blocked) {
      throw new ConflictException({ error: { code: blocked.code, message: blocked.message } });
    }
    const entry = await system.installFromDirectory(source, mode, origin);
    this.reload();
    await this.appHost?.sync();
    return entry;
  }

  async cancelManaged(id: string) {
    await this.requireManaged().cancel(id);
    this.reload();
  }

  async rollbackManaged(id: string, confirmed = false) {
    try {
      await this.requireManaged().rollback(id, confirmed);
    } catch (error) {
      if (error instanceof PluginError) {
        throw new ConflictException({
          error: { code: error.code, message: error.message },
        });
      }
      throw error;
    }
    this.reload();
  }

  async uninstallManaged(id: string, purge: boolean) {
    const runtime = this.runtime(id);
    await this.requireManaged().uninstall(id, purge);
    this.retireDrivers(runtime?.connector_types ?? []);
    await this.appHost?.sync();
  }

  async setManagedEnabled(id: string, enabled: boolean) {
    const runtime = this.runtime(id);
    const entry = await this.requireManaged().setEnabled(id, enabled);
    if (enabled) {
      this.reload();
    } else {
      this.retireDrivers(runtime?.connector_types ?? []);
    }
    await this.appHost?.sync();
    return entry;
  }

  private requireManaged(): PluginSystem {
    if (!this.managed) {
      throw new ConflictException({
        error: { code: "plugin_manager_unavailable", message: this.managedError ?? "plugin manager is not running" },
      });
    }
    return this.managed;
  }

  private async startManaged(env: NodeJS.ProcessEnv): Promise<void> {
    try {
      const pluginDir = resolvePluginDirectory(env);
      if (!pluginDir) {
        return;
      }
      const booted = bootedPluginSystem();
      if (booted.system) {
        if (this.stopping) {
          return;
        }
        this.managed = booted.system;
        this.managedError = undefined;
        await this.rememberInstanceTypes();
        await this.appHost?.sync();
        return;
      }
      if (booted.error) {
        this.managedError = booted.error;
        return;
      }
      const system = new PluginSystem({
        pluginDir,
        dataRoot: resolvePluginDataRoot(env, pluginDir),
        databasePath: pluginDataVersionsPath(env, pluginDir),
        deployment: this.deployment(env),
      });
      try {
        await system.start("kernel");
        if (this.stopping) {
          await this.stopManaged(system);
          return;
        }
        this.managed = system;
        this.managedError = undefined;
        await this.rememberInstanceTypes();
        await this.appHost?.sync();
      } catch (error) {
        await system.close();
        this.managedError = error instanceof Error ? error.message : String(error);
        console.warn("regenic plugins: manager did not start", this.managedError);
      }
    } finally {
      publishConnectorOwners(ownersFromInventory(listPluginInventory()));
    }
  }

  list() {
    return listPluginInventory();
  }

  /** What the old loader registered for this package in the running kernel. */
  runtime(id: string, aliases: readonly string[] = []): ManagedRuntime | null {
    const keys = new Set(identityKeys({ id, aliases }));
    const item = this.list().find((candidate) => {
      const name = candidate.package_name?.trim();
      const spec = candidate.spec?.trim();
      return (name && keys.has(name)) || (spec && keys.has(spec));
    });
    if (!item) {
      return null;
    }
    return {
      status: item.status,
      error: item.error,
      connector_types: [...item.drivers],
      executors: [...item.executors],
    };
  }

  managedPluginDirectory(env: NodeJS.ProcessEnv = process.env): string | null {
    return resolvePluginDirectory(env);
  }

  retryMarketRegistration(packageName: string, env: NodeJS.ProcessEnv = process.env) {
    const installed = this.list().find((item) =>
      item.package_name === packageName && item.install_source === "market",
    );
    if (!installed) {
      throw new NotFoundException({
        error: {
          code: "market_connector_not_found",
          message: "The market connector package was not found.",
        },
      });
    }
    if (installed.status === "update_pending" || installed.status === "uninstall_pending") {
      throw new ConflictException({
        error: {
          code: "market_connector_lifecycle_pending",
          message: "Finish the pending connector update or removal before retrying registration.",
        },
      });
    }

    const result = retryPluginRegistration(packageName, this.drivers, this.executors, env);
    const plugin = this.list().find((item) =>
      item.package_name === packageName && item.install_source === "market",
    );
    const driverTypes = result?.driverTypes ?? [];
    const registeredDriverTypes = result?.registeredDriverTypes ?? [];
    const executorSources = result?.executorSources ?? [];
    const registeredExecutorSources = result?.registeredExecutorSources ?? [];
    const needsRestart = driverTypes.some((type) => this.drivers.isRetired(type));
    const registered = !needsRestart &&
      plugin?.status === "loaded" &&
      !plugin.error &&
      driverTypes.length > 0 &&
      registeredDriverTypes.length === driverTypes.length &&
      registeredExecutorSources.length === executorSources.length;

    return {
      package_name: packageName,
      registered,
      plugin_status: plugin?.status ?? "failed",
      driver_types: driverTypes,
      registered_driver_types: registeredDriverTypes,
      executor_sources: executorSources,
      registered_executor_sources: registeredExecutorSources,
      error: registered
        ? null
        : needsRestart
          ? UNLOADED_CONNECTOR_REGISTRATION
          : plugin?.error ??
            "One or more connector types or executor sources are already registered by another plugin.",
    };
  }

  retireDrivers(connectorTypes: string[]): void {
    for (const connectorType of connectorTypes) {
      this.drivers.retire(connectorType);
    }
  }

  /** Writes loaded connector_type ids onto plugin state so the traffic gate can match installations. */
  private async rememberInstanceTypes(): Promise<void> {
    let owners = ownersFromInventory(listPluginInventory());
    const system = this.managed;
    if (system) {
      const installed = await system.list();
      owners = owners.map((owner) => {
        const match = Object.entries(installed).find(([id, item]) =>
          id === owner.id || (item.aliases ?? []).includes(owner.id)
        );
        if (!match) {
          return owner;
        }
        const [id, entry] = match;
        const aliases = [...new Set([...(entry.aliases ?? []), owner.id === id ? undefined : owner.id].filter((item): item is string => Boolean(item)))];
        return aliases.length > 0 ? { ...owner, id, aliases } : { ...owner, id };
      });
    }
    publishConnectorOwners(owners);
    if (!system) return;
    const records: Record<string, string[]> = {};
    for (const owner of owners) {
      records[owner.id] = [...owner.types];
    }
    try {
      await system.noteInstanceTypes(records);
    } catch (error) {
      console.warn("regenic plugins: did not record connector types", error);
    }
  }

  reload(env: NodeJS.ProcessEnv = process.env) {
    try {
      ensurePluginDirectory(env);
    } catch (error) {
      console.warn("regenic extra connector: cannot create plugin dir", error);
    }

    const loaded = loadNewExtraPlugins(this.drivers, this.executors, env);
    if (loaded.drivers.length > 0 || loaded.executors.length > 0) {
      console.info(
        `regenic extra connector: loaded ${loaded.drivers.join(", ") || "—"} / ${loaded.executors.join(", ") || "—"}`,
      );
    }
    if (loaded.retiredDrivers.length > 0) {
      console.info(`regenic extra connector: ${UNLOADED_CONNECTOR_REGISTRATION} (${loaded.retiredDrivers.join(", ")})`);
    }
    void this.rememberInstanceTypes();
    void this.appHost?.sync();
    return {
      loaded_drivers: loaded.drivers,
      registered_drivers: loaded.registeredDrivers,
      loaded_executors: loaded.executors,
      registered_executors: loaded.registeredExecutors,
    };
  }

  stopBackground(): void {
    if (this.debounce) {
      clearTimeout(this.debounce);
      this.debounce = undefined;
    }
    this.watcher?.close();
    this.watcher = undefined;
    this.started = false;
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    this.stopBackground();
    await this.starting?.catch(() => undefined);
    this.starting = undefined;
    const managed = this.managed;
    this.managed = undefined;
    if (managed) {
      try {
        await managed.requestStop("ready");
      } finally {
        await managed.close();
      }
    }
  }

  private async stopManaged(system: PluginSystem): Promise<void> {
    try {
      await system.requestStop("ready");
    } finally {
      await system.close();
    }
  }

  private watchPluginDir(env: NodeJS.ProcessEnv): void {
    let dir: string | null;
    try {
      dir = ensurePluginDirectory(env);
    } catch (error) {
      console.warn("regenic extra connector: cannot create plugin dir", error);
      return;
    }
    if (!dir) {
      return;
    }
    try {
      this.watcher = watch(dir, { persistent: false }, () => {
        if (this.debounce) {
          clearTimeout(this.debounce);
        }
        this.debounce = setTimeout(() => {
          this.debounce = undefined;
          this.reload(env);
        }, WATCH_DEBOUNCE_MS);
      });
      this.watcher.on("error", (error) => {
        console.warn("regenic extra connector: plugin dir watch failed", error);
        this.watcher?.close();
        this.watcher = undefined;
      });
    } catch (error) {
      console.warn("regenic extra connector: cannot watch plugin dir", error);
    }
  }
}
