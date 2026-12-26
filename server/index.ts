// Set timezone to Japan Standard Time for all date operations
process.env.TZ = "Asia/Tokyo";

import express from "express";
import { createJsonErrorHandler } from "./errorHandler";
import { registerRoutes } from "./routes";
import { setupVite, serveStatic, log } from "./vite";

const app = express();

declare module 'http' {
  interface IncomingMessage {
    rawBody: unknown
  }
}
app.use(express.json({
  verify: (req, _res, buf) => {
    req.rawBody = buf;
  }
}));
app.use(express.urlencoded({ extended: false }));

// Health check endpoint for deployment
app.get("/health", (_req, res) => {
  const buildSha =
    process.env.REPLIT_DEPLOYMENT_COMMIT ??
    process.env.REPLIT_GIT_COMMIT_SHA ??
    process.env.GIT_COMMIT ??
    process.env.COMMIT_SHA ??
    null;

  res.status(200).json({
    status: "ok",
    buildSha,
  });
});

app.use((req, res, next) => {
  const start = Date.now();
  const path = req.path;
  let capturedJsonResponse: Record<string, any> | undefined = undefined;

  const originalResJson = res.json;
  res.json = function (bodyJson, ...args) {
    capturedJsonResponse = bodyJson;
    return originalResJson.apply(res, [bodyJson, ...args]);
  };

  res.on("finish", () => {
    const duration = Date.now() - start;
    if (path.startsWith("/api")) {
      let logLine = `${req.method} ${path} ${res.statusCode} in ${duration}ms`;
      const isTransport = path.startsWith("/api/transport") || path.startsWith("/api/admin/transport") || path.startsWith("/api/staff/transport");
      if (process.env.NODE_ENV !== "production" && capturedJsonResponse && !isTransport && !path.startsWith("/api/book-batch") && !path.startsWith("/api/admin/weekly-courses")) {
        logLine += ` :: ${JSON.stringify(capturedJsonResponse)}`;
      }

      if (logLine.length > 80) {
        logLine = logLine.slice(0, 79) + "…";
      }

      log(logLine);
    }
  });

  next();
});

(async () => {
  const server = await registerRoutes(app);

  app.use(createJsonErrorHandler());

  // importantly only setup vite in development and after
  // setting up all the other routes so the catch-all route
  // doesn't interfere with the other routes
  if (app.get("env") === "development") {
    await setupVite(app, server);
  } else {
    serveStatic(app);
  }

  // ALWAYS serve the app on the port specified in the environment variable PORT
  // Other ports are firewalled. Default to 5000 if not specified.
  // this serves both the API and the client.
  // It is the only port that is not firewalled.
  const port = parseInt(process.env.PORT || '5000', 10);
  server.listen({
    port,
    host: "0.0.0.0",
    reusePort: true,
  }, () => {
    log(`serving on port ${port}`);
  });
})().catch((error) => {
  console.error("[server:start] Failed to start server");
  console.error(error);
  process.exit(1);
});
