import { timingSafeEqual } from "node:crypto";
import {
  BadRequestException,
  HttpException,
  Optional,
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
  Req,
  UseGuards,
} from "@nestjs/common";
import type { Request } from "express";
import {
  authorizePluginWrite,
  installRestartRequired,
  readManifest,
  cliCredential,
  pluginAccessError,
  pluginWriteDeniedMessage,
  pluginWriteIsRemote,
  type PluginWriteScope,
} from "@regenic/plugin-manager";
import { PluginLoadBaseline } from "./plugin-load-baseline";
import { PluginApplyService } from "./plugin-apply.service";
import { PluginApplyError } from "./plugin-apply-journal";
import { PersonalApiKeyService } from "./personal-api-key.service";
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

async function authorizeWrite(
  plugins: PersonalPluginService,
  headers: HeaderMap,
  peerAddress: string | undefined,
  scope: PluginWriteScope,
  personalKey: string | null,
  host?: string,
): Promise<void> {
  proxied(plugins, headers, host);
  const presented = headerValue(headers, "x-regenic-cli-token");
  const expected = presented.trim() ? await plugins.cliToken() : null;
  const credential = cliCredential(presented, expected);
  if (plugins.deployment() === "server" && credential === "personal") {
    const provided = Buffer.from(headerValue(headers, "x-regenic-personal-key").trim());
    const owner = Buffer.from(personalKey?.trim() ?? "");
    if (!owner.length || provided.length !== owner.length || !timingSafeEqual(provided, owner)) {
      throw new ForbiddenException({
        error: { code: "personal_api_unauthorized", message: "A valid personal key is required to manage server plugins." },
      });
    }
  }
  if (!authorizePluginWrite(plugins.deployment(), credential, pluginWriteIsRemote(peerAddress, headers), scope)) {
    throw new ForbiddenException({
      error: { code: "server_write_forbidden", message: pluginWriteDeniedMessage(scope, credential) },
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
    @Optional() @Inject(PluginApplyService) private readonly applyService?: PluginApplyService,
  ) {}

  @Get("plugins/state")
  async state(@Headers() headers: HeaderMap, @Headers("host") host?: string) {
    proxied(this.plugins, headers, host);
    const state = await this.market.state();
    return { ...state, ...await this.applyService?.state() };
  }

  @Get("plugins/catalog")
  catalog(
    @Headers() headers: HeaderMap,
    @Headers("host") host?: string,
    @Query("refresh") refresh?: string,
    @Query("wait") wait?: string,
  ) {
    proxied(this.plugins, headers, host);
    return this.market.catalog(refresh === "1", process.env, wait === "1");
  }

  @Get("plugins/manifest")
  manifest(@Headers() headers: HeaderMap, @Headers("host") host?: string) {
    proxied(this.plugins, headers, host);
    return this.market.exportManifest();
  }
}

@Controller("v1/admin/plugins")
@UseGuards(PersonalApiGuard)
export class PluginAdminController {
  constructor(
    @Inject(PersonalApiKeyService)
    private readonly keys: PersonalApiKeyService,
    @Inject(PersonalPluginService)
    private readonly plugins: PersonalPluginService,
    @Inject(PluginMarketService)
    private readonly market: PluginMarketService,
    @Optional() @Inject(PluginApplyService) private readonly applyService?: PluginApplyService,
    @Optional() @Inject(PluginLoadBaseline) private readonly baseline?: PluginLoadBaseline,
  ) {}

  @Post("install")
  @HttpCode(200)
  async install(
    @Req() request: Request,
    @Headers() headers: HeaderMap,
    @Headers("host") host: string | undefined,
    @Body() body: { id?: unknown; version?: unknown } | undefined,
  ) {
    await this.writeGate(request, headers, "package", host);
    const id = requiredString(body?.id, "invalid_plugin", "A plugin id is required.");
    const version = typeof body?.version === "string" && body.version.trim() ? body.version.trim() : undefined;
    return this.market.install(id, version, process.env, () => this.writeGate(request, headers, "machine", host));
  }

  @Post("install-directory")
  @HttpCode(200)
  async installDirectory(
    @Req() request: Request,
    @Headers() headers: HeaderMap,
    @Headers("host") host: string | undefined,
    @Body() body: { path?: unknown; mode?: unknown } | undefined,
  ) {
    await this.writeGate(request, headers, "machine", host);
    const source = requiredString(body?.path, "invalid_path", "A directory path is required.");
    const mode = body?.mode === "link" ? "link" : "copy";
    const entry = await this.plugins.installDirectory(source, mode);
    const manifest = await readManifest(source);
    if (!installRestartRequired(entry, this.plugins.runtime(manifest.id, entry.aliases))) {
      this.baseline?.noteHotApplied(manifest.id, entry);
    }
    return entry;
  }

  @Post("check-updates")
  @HttpCode(200)
  async checkUpdates(@Req() request: Request, @Headers() headers: HeaderMap, @Headers("host") host?: string) {
    await this.writeGate(request, headers, "machine", host);
    return this.market.checkUpdates();
  }

  @Post("disable-all")
  @HttpCode(200)
  async disableAll(@Req() request: Request, @Headers() headers: HeaderMap, @Headers("host") host?: string) {
    await this.writeGate(request, headers, "package", host);
    return this.market.disableAllNonBuiltin();
  }

  @Post("sources")
  @HttpCode(200)
  async addSource(
    @Req() request: Request,
    @Headers() headers: HeaderMap,
    @Headers("host") host: string | undefined,
    @Body() body: { path?: unknown } | undefined,
  ) {
    await this.writeGate(request, headers, "machine", host);
    return this.market.addSource(requiredString(body?.path, "invalid_path", "A directory path is required."));
  }

  @Post("sources/remove")
  @HttpCode(200)
  async removeSource(
    @Req() request: Request,
    @Headers() headers: HeaderMap,
    @Headers("host") host: string | undefined,
    @Body() body: { path?: unknown } | undefined,
  ) {
    await this.writeGate(request, headers, "machine", host);
    return this.market.removeSource(requiredString(body?.path, "invalid_path", "A directory path is required."));
  }

  @Post(":id/rollback")
  @HttpCode(200)
  async rollback(
    @Req() request: Request,
    @Param("id") id: string,
    @Headers() headers: HeaderMap,
    @Headers("host") host: string | undefined,
    @Body() body: { confirmed?: unknown } | undefined,
  ) {
    await this.writeGate(request, headers, "package", host);
    await this.plugins.rollbackManaged(decodeURIComponent(id), body?.confirmed === true);
    return { id: decodeURIComponent(id), rolled_back: true };
  }

  @Post(":id/cancel")
  @HttpCode(200)
  async cancel(
    @Req() request: Request,
    @Param("id") id: string,
    @Headers() headers: HeaderMap,
    @Headers("host") host?: string,
  ) {
    await this.writeGate(request, headers, "package", host);
    return this.plugins.cancelManaged(decodeURIComponent(id));
  }

  @Post(":id/uninstall")
  @HttpCode(200)
  async uninstall(
    @Req() request: Request,
    @Param("id") id: string,
    @Headers() headers: HeaderMap,
    @Headers("host") host: string | undefined,
    @Body() body: { purge_data?: unknown } | undefined,
  ) {
    await this.writeGate(request, headers, "package", host);
    return this.market.uninstall(decodeURIComponent(id), body?.purge_data === true);
  }

  @Post(":id/enabled")
  @HttpCode(200)
  async enabled(
    @Req() request: Request,
    @Param("id") id: string,
    @Headers() headers: HeaderMap,
    @Headers("host") host: string | undefined,
    @Body() body: { enabled?: unknown } | undefined,
  ) {
    await this.writeGate(request, headers, "package", host);
    return this.market.setEnabled(decodeURIComponent(id), body?.enabled !== false);
  }

  @Post("apply")
  @HttpCode(202)
  async applyChanges(
    @Req() request: Request, @Headers() headers: HeaderMap,
    @Body() body: { expected_revision?: unknown; idempotency_key?: unknown } | undefined,
  ) {
    await this.writeGate(request, headers, "package", headerValue(headers, "host"));
    const key = requiredString(body?.idempotency_key, "invalid_operation", "An operation key is required.");
    const revision = requiredString(body?.expected_revision, "invalid_revision", "A plugin revision is required.");
    if (key.length > 128 || revision.length !== 64) throw new BadRequestException("Invalid application request.");
    try {
      if (!this.applyService) throw new PluginApplyError("plugin_apply_unavailable", "Plugin application is unavailable.", 503);
      return await this.applyService.accept(key, revision);
    } catch (error) {
      if (error instanceof PluginApplyError) throw new HttpException({ error: { code: error.code, message: error.message } }, error.status);
      throw error;
    }
  }

  @Get("operations/:id")
  async operation(@Req() request: Request, @Headers() headers: HeaderMap, @Param("id") id: string) {
    await this.writeGate(request, headers, "package", headerValue(headers, "host"));
    try {
      if (!this.applyService) throw new PluginApplyError("plugin_apply_unavailable", "Plugin application is unavailable.", 503);
      return await this.applyService.operation(id);
    } catch (error) {
      if (error instanceof PluginApplyError) throw new HttpException({ error: { code: error.code, message: error.message } }, error.status);
      throw error;
    }
  }

  private writeGate(
    request: Request,
    headers: HeaderMap,
    scope: PluginWriteScope,
    host?: string,
  ): Promise<void> {
    return authorizeWrite(this.plugins, headers, request.socket.remoteAddress, scope, this.keys.expectedKey(), host);
  }
}
