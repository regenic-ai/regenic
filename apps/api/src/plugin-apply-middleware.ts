import type { NextFunction, Request, Response } from "express";
import type { PluginApplyRequestGate } from "./plugin-apply-request-gate";

export function pluginApplyMiddleware(requests: PluginApplyRequestGate) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      next();
      return;
    }
    const apply = req.path.replace(/\/$/, "").toLowerCase() === "/v1/admin/plugins/apply";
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
    next();
  };
}
