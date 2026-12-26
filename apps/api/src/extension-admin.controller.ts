import {
  Body,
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
  Query,
  UseGuards,
} from "@nestjs/common";
import type { OutgoingEntry } from "@regenic/plugin-manager";
import { PersonalApiGuard } from "./personal-api.guard";
import { AppHostService } from "./app-host.service";
import { ExtensionRegistry, type ExtensionRegistration } from "./extension-registry";
import { ExtensionFeedService } from "./extension-feed.service";

@Controller("v1/me")
@UseGuards(PersonalApiGuard)
export class ExtensionAdminController {
  constructor(
    @Inject(ExtensionRegistry) private readonly registry: ExtensionRegistry,
    @Inject(ExtensionFeedService) private readonly feed: ExtensionFeedService,
    @Inject(AppHostService) private readonly apps: AppHostService,
  ) {}

  @Get("extensions")
  list() {
    return this.apps.snapshot();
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

  @Post("extensions/:id/outgoing")
  @HttpCode(204)
  rememberOutgoing(@Param("id") id: string, @Body() body: unknown): void {
    const entries = outgoingEntries(body);
    if (!entries) {
      throw new HttpException(
        { error: { code: "invalid_outgoing", message: "Outgoing messages are not valid" } },
        HttpStatus.BAD_REQUEST,
      );
    }
    if (!this.apps.rememberOutgoing(id, entries)) {
      throw new HttpException(
        { error: { code: "extension_unavailable", message: "This app is not hosted here" } },
        HttpStatus.NOT_FOUND,
      );
    }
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

function outgoingEntries(body: unknown): OutgoingEntry[] | null {
  if (!body || typeof body !== "object") return null;
  const messages = (body as { messages?: unknown }).messages;
  if (!Array.isArray(messages) || messages.length > 100) return null;
  const entries: OutgoingEntry[] = [];
  for (const item of messages) {
    if (!item || typeof item !== "object") return null;
    const clientId = (item as { client_id?: unknown }).client_id;
    const text = (item as { text?: unknown }).text;
    if (typeof clientId !== "string" || typeof text !== "string") return null;
    if (clientId.length > 200 || text.length > 100_000) return null;
    const entry: OutgoingEntry = { client_id: clientId, text };
    for (const key of ["conversation_id", "executor_id", "schedule_ref"] as const) {
      const value = (item as Record<string, unknown>)[key];
      if (value === undefined) continue;
      if (typeof value !== "string" || value.length > 1024) return null;
      entry[key] = value;
    }
    entries.push(entry);
  }
  return entries;
}
