import {
  Controller,
  Get,
  Headers,
  HttpException,
  Inject,
  Query,
} from "@nestjs/common";
import { ChannelDriverRegistry } from "@regenic/domain";
import { ExtensionRegistry } from "./extension-registry";
import { requestLocale } from "./request-locale";

/** Display names declared by loaded connectors. Extensions never read a connector directly. */
@Controller("v1/extension/sources")
export class ExtensionSourcesController {
  constructor(
    @Inject(ExtensionRegistry) private readonly registry: ExtensionRegistry,
    @Inject(ChannelDriverRegistry) private readonly drivers: ChannelDriverRegistry,
  ) {}

  @Get()
  list(
    @Headers("authorization") authorization: string | undefined,
    @Query("locale") locale?: string,
    @Headers("accept-language") acceptLanguage?: string,
  ) {
    const token = authorization?.replace(/^Bearer\s+/i, "").trim();
    const registration = token ? this.registry.findToken(token) : undefined;
    if (!registration) {
      throw new HttpException(
        { error: { code: "unauthorized", message: "Extension token is not registered" } },
        401,
      );
    }
    const fields = registration.subscribe.includes("conversation");
    return {
      sources: this.drivers
        .sourceCatalogs(process.env, requestLocale(locale, acceptLanguage))
        .map((item) => ({
          source: item.source,
          label: item.label,
          conversation_fields: fields ? item.conversation_fields : [],
        })),
    };
  }
}
