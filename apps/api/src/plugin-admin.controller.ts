import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  UseGuards,
} from "@nestjs/common";
import { authorizePluginWrite, isLoopbackHost, pluginAccessError } from "@regenic/plugin-manager";
import { PersonalApiGuard } from "./personal-api.guard";
import { PersonalPluginService } from "./personal-plugin.service";
import { PluginMarketService } from "./plugin-market.service";

type HeaderMap = Record<string, string | string[] | undefined>;

function proxied(plugins: PersonalPluginService, headers: HeaderMap, host?: string): void {
  const reason = pluginAccessError(plugins.deployment(), headers, host);
  if (reason) {
    throw new ForbiddenException({ error: { code: "proxied_local_kernel", message: reason.message } });
  }
}

function authorizeWrite(plugins: PersonalPluginService, headers: HeaderMap, host?: string): void {
  proxied(plugins, headers, host);
  const credential = headerValue(headers, "x-regenic-cli-token") ? "cli" : "personal";
  if (!authorizePluginWrite(plugins.deployment(), credential, !isLoopbackHost(host ?? ""))) {
    throw new ForbiddenException({
      error: { code: "server_write_forbidden", message: "个人密钥不能修改服务器上的插件。请在服务器本机使用命令行。" },
    });
  }
}

function headerValue(headers: HeaderMap, name: string): string {
  const value = headers[name];
  return Array.isArray(value) ? value[0] ?? "" : value ?? "";
}

function requiredString(value: unknown, code: string, message: string): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) {
    throw new BadRequestException({ error: { code, message } });
  }
  return text;
}

@Controller("v1/me")
@UseGuards(PersonalApiGuard)
export class PluginStateController {
  constructor(
    @Inject(PersonalPluginService)
    private readonly plugins: PersonalPluginService,
    @Inject(PluginMarketService)
    private readonly market: PluginMarketService,
  ) {}

  @Get("plugins/state")
  state(@Headers() headers: HeaderMap, @Headers("host") host?: string) {
    proxied(this.plugins, headers, host);
    return this.market.state();
  }

  @Get("plugins/catalog")
  catalog(
    @Headers() headers: HeaderMap,
    @Headers("host") host?: string,
    @Query("refresh") refresh?: string,
  ) {
    proxied(this.plugins, headers, host);
    return this.market.catalog(refresh === "1");
  }
}

@Controller("v1/admin/plugins")
@UseGuards(PersonalApiGuard)
export class PluginAdminController {
  constructor(
    @Inject(PersonalPluginService)
    private readonly plugins: PersonalPluginService,
    @Inject(PluginMarketService)
    private readonly market: PluginMarketService,
  ) {}

  @Post("install")
  @HttpCode(200)
  install(
    @Headers() headers: HeaderMap,
    @Headers("host") host: string | undefined,
    @Body() body: { id?: unknown; version?: unknown } | undefined,
  ) {
    this.writeGate(headers, host);
    const id = requiredString(body?.id, "invalid_plugin", "A plugin id is required.");
    const version = typeof body?.version === "string" && body.version.trim() ? body.version.trim() : undefined;
    return this.market.install(id, version);
  }

  @Post("install-directory")
  @HttpCode(200)
  async installDirectory(
    @Headers() headers: HeaderMap,
    @Headers("host") host: string | undefined,
    @Body() body: { path?: unknown; mode?: unknown } | undefined,
  ) {
    this.writeGate(headers, host);
    const source = requiredString(body?.path, "invalid_path", "A directory path is required.");
    const mode = body?.mode === "link" ? "link" : "copy";
    return this.plugins.installDirectory(source, mode);
  }

  @Post("check-updates")
  @HttpCode(200)
  checkUpdates(@Headers() headers: HeaderMap, @Headers("host") host?: string) {
    this.writeGate(headers, host);
    return this.market.checkUpdates();
  }

  @Post("disable-all")
  @HttpCode(200)
  disableAll(@Headers() headers: HeaderMap, @Headers("host") host?: string) {
    this.writeGate(headers, host);
    return this.market.disableAllNonBuiltin();
  }

  @Post("sources")
  @HttpCode(200)
  addSource(
    @Headers() headers: HeaderMap,
    @Headers("host") host: string | undefined,
    @Body() body: { path?: unknown } | undefined,
  ) {
    this.writeGate(headers, host);
    return this.market.addSource(requiredString(body?.path, "invalid_path", "A directory path is required."));
  }

  @Post("sources/remove")
  @HttpCode(200)
  removeSource(
    @Headers() headers: HeaderMap,
    @Headers("host") host: string | undefined,
    @Body() body: { path?: unknown } | undefined,
  ) {
    this.writeGate(headers, host);
    return this.market.removeSource(requiredString(body?.path, "invalid_path", "A directory path is required."));
  }

  @Post(":id/cancel")
  @HttpCode(200)
  cancel(@Param("id") id: string, @Headers() headers: HeaderMap, @Headers("host") host?: string) {
    this.writeGate(headers, host);
    return this.plugins.cancelManaged(decodeURIComponent(id));
  }

  @Post(":id/uninstall")
  @HttpCode(200)
  uninstall(
    @Param("id") id: string,
    @Headers() headers: HeaderMap,
    @Headers("host") host: string | undefined,
    @Body() body: { purge_data?: unknown } | undefined,
  ) {
    this.writeGate(headers, host);
    return this.market.uninstall(decodeURIComponent(id), body?.purge_data === true);
  }

  @Post(":id/enabled")
  @HttpCode(200)
  enabled(
    @Param("id") id: string,
    @Headers() headers: HeaderMap,
    @Headers("host") host: string | undefined,
    @Body() body: { enabled?: unknown } | undefined,
  ) {
    this.writeGate(headers, host);
    return this.market.setEnabled(decodeURIComponent(id), body?.enabled !== false);
  }

  private writeGate(headers: HeaderMap, host?: string): void {
    authorizeWrite(this.plugins, headers, host);
  }
}
