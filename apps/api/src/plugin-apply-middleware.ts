import type { NextFunction, Request, Response } from "express";
import { PluginApplyError } from "./plugin-apply-journal";
import type { PluginApplyRequestGate } from "./plugin-apply-request-gate";
import type { PluginApplyService } from "./plugin-apply.service";

function dispatch(res: Response, next: NextFunction): Promise<void> {
  return new Promise((done) => {
    res.once("finish", done);
    res.once("close", done);
    next();
  });
}

export function pluginApplyMiddleware(
  requests: PluginApplyRequestGate,
  mutations: Pick<PluginApplyService, "withPluginMutation">,
) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      next();
      return;
    }
    const path = req.path.replace(/\/$/, "").toLowerCase();
    const apply = path === "/v1/admin/plugins/apply";
    const finish = requests.beginWrite(apply);
    if (!finish) {
      res.status(503).json({ error: {
        code: "plugin_maintenance",
        message: "Plugin changes are being applied. Try again after the core reconnects.",
      } });
      return;
    }
    res.once("finish", finish);
    res.once("close", finish);
    const pluginAdmin = path === "/v1/admin/plugins" || path.startsWith("/v1/admin/plugins/");
    if (apply || !pluginAdmin) {
      next();
      return;
    }
    try {
      await mutations.withPluginMutation(async () => {
        // The client may have disconnected while waiting for the journal lock.
        if (!res.destroyed) await dispatch(res, next);
      });
    } catch (error) {
      finish();
      if (!res.headersSent && !res.destroyed) {
        res.status(error instanceof PluginApplyError ? error.status : 500).json({ error: {
          code: error instanceof PluginApplyError ? error.code : "plugin_apply_failed",
          message: (error as Error).message,
        } });
      }
    }
  };
}
