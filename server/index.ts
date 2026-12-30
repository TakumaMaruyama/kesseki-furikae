// Set timezone to Japan Standard Time for all date operations
process.env.TZ = "Asia/Tokyo";

import express from "express";
import { createJsonErrorHandler } from "./errorHandler";
import { logApiRequests } from "./requestLog";

const app = express();

declare module 'http' {
  interface IncomingMessage {
    rawBody: unknown
  }
}
app.use(logApiRequests);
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

(async () => {
  const { registerRoutes } = await import("./routes");
  const { setupVite, serveStatic, log } = await import("./vite");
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
  server.once("error", failStartup);
  server.listen({
    port,
    host: "0.0.0.0",
    reusePort: true,
  }, () => {
    log(`serving on port ${port}`);
  });
})().catch(failStartup);

function failStartup() {
  console.error("[server:start] Failed to start server");
  process.exit(1);
}
