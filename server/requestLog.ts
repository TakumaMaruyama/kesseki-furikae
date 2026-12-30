import { randomUUID } from "node:crypto";
import type { Request, RequestHandler, Response } from "express";

export function requestMetadata(req: Request, res: Response) {
  // Express supplies the registered template, e.g. /api/lookup/:confirmCode.
  // A parser failure or unknown URL may have no matching route.
  const route = req.route?.path;
  return {
    requestId: res.locals.requestId as string | undefined,
    method: req.method,
    route: typeof route === "string" && route.startsWith("/api/") ? route : "unmatched",
  };
}

export const logApiRequests: RequestHandler = (req, res, next) => {
  if (req.path.startsWith("/api")) {
    const start = performance.now();
    res.locals.requestId = randomUUID();
    res.once("finish", () => {
      console.log("[api]", JSON.stringify({
        ...requestMetadata(req, res),
        status: res.statusCode,
        durationMs: Math.round(performance.now() - start),
      }));
    });
  }
  next();
};

// Dependency diagnostics can contain request values or database errors.
export const rateLimitLogger = {
  warn: () => console.warn("[rate-limit] warning"),
  error: () => console.error("[rate-limit] failed"),
};
