import {
  Controller,
  Get,
  Headers,
  HttpException,
  Inject,
  Query,
  Res,
} from "@nestjs/common";
import type { Response } from "express";
import { ExtensionRegistry } from "./extension-registry";
import { ExtensionFeedService, feedError } from "./extension-feed.service";

@Controller("v1/extension/feed")
export class ExtensionFeedController {
  constructor(
    @Inject(ExtensionRegistry) private readonly registry: ExtensionRegistry,
    @Inject(ExtensionFeedService) private readonly feed: ExtensionFeedService,
  ) {}

  @Get("kinds")
  kinds(@Headers("authorization") authorization: string | undefined) {
    const registration = this.registration(authorization);
    return this.call(() => this.feed.info(registration.subscribe));
  }

  @Get()
  read(
    @Headers("authorization") authorization: string | undefined,
    @Query("after") after = "0",
    @Query("limit") limit?: string,
  ) {
    const registration = this.registration(authorization);
    return this.call(() => this.feed.read(after, limit, registration.subscribe));
  }

  @Get("snapshot")
  snapshot(
    @Headers("authorization") authorization: string | undefined,
    @Query("cursor") cursor?: string,
    @Query("limit") limit?: string,
  ) {
    const registration = this.registration(authorization);
    return this.call(() => this.feed.snapshot(cursor, limit, registration.subscribe));
  }

  @Get("wait")
  async wait(
    @Headers("authorization") authorization: string | undefined,
    @Query("after") after = "0",
    @Query("timeout_ms") timeout?: string,
    @Res({ passthrough: true }) response?: Response,
  ) {
    const registration = this.registration(authorization);
    response?.setTimeout(70_000);
    try {
      return await this.feed.wait(after, timeout, registration.subscribe);
    } catch (error) {
      const mapped = feedError(error);
      if (mapped) throw new HttpException(mapped.body, mapped.status);
      throw error;
    }
  }

  private registration(authorization: string | undefined) {
    const token = authorization?.replace(/^Bearer\s+/i, "").trim();
    const found = token ? this.registry.findToken(token) : undefined;
    if (!found) {
      throw new HttpException(
        { error: { code: "unauthorized", message: "Extension token is not registered" } },
        401,
      );
    }
    return found;
  }

  private call<T>(run: () => T): T {
    try {
      return run();
    } catch (error) {
      const mapped = feedError(error);
      if (mapped) throw new HttpException(mapped.body, mapped.status);
      throw error;
    }
  }
}
