import {
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  Param,
  Post,
  Put,
  Body,
  Query,
  UseGuards,
} from "@nestjs/common";
import { PersonalApiGuard } from "./personal-api.guard";
import { AppHostService } from "./app-host.service";
import { ExtensionRegistry, type ExtensionRegistration } from "./extension-registry";
import { ExtensionFeedService } from "./extension-feed.service";
import { PersonalPluginService } from "./personal-plugin.service";

@Controller("v1/me")
@UseGuards(PersonalApiGuard)
export class ExtensionAdminController {
  constructor(
    @Inject(ExtensionRegistry) private readonly registry: ExtensionRegistry,
    @Inject(ExtensionFeedService) private readonly feed: ExtensionFeedService,
    @Inject(AppHostService) private readonly apps: AppHostService,
    @Inject(PersonalPluginService) private readonly plugins: PersonalPluginService,
  ) {}

  @Get("extensions")
  list() {
    return this.apps.snapshot();
  }

  /** Desktop fallback host: the page process is healthy, or it never stayed up. */
  @Post("extensions/hosted")
  @HttpCode(204)
  async hosted(@Body() body: { id?: string; status?: string }): Promise<void> {
    if (!body?.id || (body.status !== "ready" && body.status !== "failed")) {
      throw new HttpException(
        { error: { code: "invalid_hosted", message: "Hosted status needs an id and ready or failed" } },
        HttpStatus.BAD_REQUEST,
      );
    }
    if (body.status === "ready") {
      await this.plugins.noteHostedReady(body.id);
      return;
    }
    await this.plugins.noteHostedFailed(body.id);
  }

  @Put("extensions/:id")
  @HttpCode(204)
  put(@Param("id") id: string, @Body() body: ExtensionRegistration): void {
    if (!body || body.id !== id || !body.token || !Array.isArray(body.subscribe)) {
      throw new HttpException(
        { error: { code: "invalid_registration", message: "Registration does not match the extension id" } },
        HttpStatus.BAD_REQUEST,
      );
    }
    this.registry.put(id, body);
  }

  @Delete("extensions/:id")
  @HttpCode(204)
  remove(@Param("id") id: string): void {
    this.registry.delete(id);
  }

  @Get("extensions/resolve")
  resolve(
    @Query("target") target: string,
    @Query("record_id") recordId: string,
  ): { thread_id?: string; event_id?: string; recipe_id?: string; run_id?: string } {
    const found = this.feed.resolve(target, recordId);
    if (!found) {
      throw new HttpException(
        { error: { code: "not_found", message: "Record was not found" } },
        HttpStatus.NOT_FOUND,
      );
    }
    return found;
  }
}
