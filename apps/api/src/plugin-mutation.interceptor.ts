import {
  CallHandler, ExecutionContext, HttpException, Inject, Injectable, NestInterceptor,
} from "@nestjs/common";
import type { Request } from "express";
import { defer, from, lastValueFrom, Observable } from "rxjs";
import { PluginApplyError } from "./plugin-apply-journal";
import { PluginApplyRequestGate } from "./plugin-apply-request-gate";
import { PluginApplyService } from "./plugin-apply.service";

@Injectable()
export class PluginMutationInterceptor implements NestInterceptor {
  constructor(
    @Inject(PluginApplyRequestGate) private readonly requests: PluginApplyRequestGate,
    @Inject(PluginApplyService) private readonly apply: PluginApplyService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const request = context.switchToHttp().getRequest<Request>();
    if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return next.handle();

    const path = request.path.replace(/\/$/, "").toLowerCase();
    const isApply = path === "/v1/admin/plugins/apply";
    const isPluginMutation = !isApply &&
      (path === "/v1/admin/plugins" || path.startsWith("/v1/admin/plugins/"));

    // Track the handler independently of the response socket.
    const finish = this.requests.beginWrite(isApply);
    if (!finish) {
      throw new HttpException({ error: {
        code: "plugin_maintenance",
        message: "Plugin changes are being applied. Try again after the core reconnects.",
      } }, 503);
    }

    return defer(() => {
      const execute = () => lastValueFrom(next.handle(), { defaultValue: undefined });
      const operation = isPluginMutation ? this.apply.withPluginMutation(execute) : execute();
      return from(operation.catch((error: unknown) => {
      if (error instanceof PluginApplyError) {
        throw new HttpException({ error: { code: error.code, message: error.message } }, error.status);
      }
      throw error;
      }).finally(finish));
    });
  }
}
