import type { NextFunction, Request, Response } from "express";
import { requestMetadata } from "./requestLog";

export type AppErrorLogEntry = ReturnType<typeof requestMetadata> & { status: number };

export function logAppError(entry: AppErrorLogEntry) {
  console.error("[app:error]", JSON.stringify(entry));
}

export function createJsonErrorHandler(
  logError: (entry: AppErrorLogEntry) => void = logAppError,
) {
  return (err: any, req: Request, res: Response, next: NextFunction) => {
    const status = err?.status || err?.statusCode || 500;
    logError({ ...requestMetadata(req, res), status: Number.isInteger(status) ? status : 500 });

    if (res.headersSent) {
      // Express logs the forwarded error when it closes a partially sent response.
      next("Response failed after headers were sent");
      return;
    }

    const message = err?.message || "Internal Server Error";
    res.status(status).json({ message });
  };
}
