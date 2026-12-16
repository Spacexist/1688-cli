const path = require("node:path");
const appModule = require("./app");
const configModule = require("./config/config-loader");
const { validateStartupSecurity } = require("./config/startup-security");
const { attachGracefulShutdown } = require("./server-lifecycle");

/** Allow long-running image edits / Kimi requests up to 660s. */
const HTTP_REQUEST_TIMEOUT_MS = 660000;
const HTTP_HEADERS_TIMEOUT_MS = 665000;

/** Start the unified single-port Express workbench + auth + API + CLI server. */
async function startServer() {
  const config = configModule.readServerConfig();
  if (config.runtimeMode === "desktop" && !config.storage.privateImagesDirectory && String(process.env.STARSPACE_IMAGE_DIR || "").toLowerCase() !== "none") {
    config.storage.privateImagesDirectory = path.join(config.storage.storageRoot, "private-images");
  }
  validateStartupSecurity(config);
  const app = appModule.createApp({ config: config });

  function reportServerAddress() {
    app.locals.ali1688.startCompetitorWatch(app.locals.authService);
    const baseUrl = "http://" + config.server.host + ":" + config.server.port;
    console.log("[StarSpace Cloud] Mode: " + config.runtimeMode);
    console.log("Workbench & API Gateway: " + baseUrl);
    console.log("Database: " + config.storage.dbFilePath);
    console.log("图片存储 " + app.locals.images.storageStatus().label);
  }

  const server = app.listen(config.server.port, config.server.host, reportServerAddress);
  server.requestTimeout = HTTP_REQUEST_TIMEOUT_MS;
  server.timeout = HTTP_REQUEST_TIMEOUT_MS;
  server.headersTimeout = HTTP_HEADERS_TIMEOUT_MS;
  server.lifecycle = attachGracefulShutdown(server, app, {
    onShutdown: function finishShutdown(result) {
      if (!result.drained) console.warn("Shutdown deadline reached; interrupted paid tasks remain persisted for recovery.");
      process.exit(result.drained ? 0 : 1);
    },
    onError: function failShutdown(error) {
      console.error("Shutdown failed: " + String(error && error.message || error));
      process.exit(1);
    }
  });
  return server;
}

if (require.main === module) {
  startServer().catch(function handleStartupFailure(error) {
    console.error("后端启动失败：" + String(error && error.message || error));
    process.exitCode = 1;
  });
}

module.exports = { startServer: startServer };
