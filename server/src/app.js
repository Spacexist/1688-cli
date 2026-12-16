const path = require("node:path");
const express = require("express");
const cors = require("cors");
const { attachLifecycleTracking } = require("./server-lifecycle");
const configModule = require("./config/config-loader");
const sqliteModule = require("./db/sqlite");
const permanentProductsDbModule = require("./db/permanent-products-db");
const securityGuardModule = require("./services/security-guard.service");
const channelServiceModule = require("./services/channel.service");
const authServiceModule = require("./services/auth.service");
const authMiddlewareModule = require("./middleware/auth.middleware");
const authControllerModule = require("./controllers/auth.controller");
const adminAnalyticsModule = require("./services/admin-analytics.service");
const { AdminDatabaseService } = require("./services/admin-database.service");
const modelTelemetryModule = require("./services/model-telemetry.service");
const trafficLogModule = require("./services/traffic-log.service");
const spacexistControllerModule = require("./controllers/spacexist.controller");
const cacheModule = require("./repositories/cache.repository");
const eventModule = require("./events/event-hub");
const diagnosticsModule = require("./services/diagnostics.service");
const imageQueueModule = require("./services/image-task-queue");
const { ImageCpuPool } = require("./services/image-cpu-pool");
const imageHistoryModule = require("./services/image-task-history.service");
const imageFailureModule = require("./services/image-failure.service");
const viewModelModule = require("./services/view-model.service");
const productModule = require("./services/product.service");
const collectionModule = require("./services/collection.service");
const providerServiceModule = require("./services/provider.service");
const directImageRuntimeModule = require("./services/direct-image-runtime.service");
const productControllerModule = require("./controllers/product.controller");
const imageControllerModule = require("./controllers/image.controller");
const tenantImageCacheModule = require("./services/tenant-image-cache.proxy");
const { ImageAssetService, openImageStore } = require("./services/image-asset.service");
const configControllerModule = require("./controllers/config.controller");
const providerControllerModule = require("./controllers/provider.controller");
const diagnosticsControllerModule = require("./controllers/diagnostics.controller");
const toolboxServiceModule = require("./services/toolbox.service");
const { readDefaultPromptConfig } = require("./services/prompt-template-config");
const { CanvasBoardRepository } = require("./repositories/canvas-board.repository");
const { CanvasBoardService } = require("./services/canvas-board.service");
const { ImageProductionService } = require("./services/image-production.service");
const { StudioService } = require("./services/studio.service");
const { createStudioRouter } = require("./routes/studio.routes");
const { DerivationService } = require("./services/derivation.service");
const { createDerivationsModule } = require("./modules/derivations/manifest");
const { SceneSwapService } = require("./services/scene-swap.service");
const { createSceneSwapModule } = require("./modules/scene-swap/manifest");
const { ListingAutoAttrService } = require("./services/listing-auto-attr.service");
const { getDistribution } = require("./services/cli-distribution");
const { CanvasBoardController } = require("./controllers/canvas-board.controller");
const { Ali1688Repository } = require("./repositories/ali1688.repository");
const { Ali1688ProcessManager } = require("./services/ali1688-process.manager");
const { Ali1688Service } = require("./services/ali1688.service");
const { Ali1688Controller } = require("./controllers/ali1688.controller");
const { CapabilityRegistry } = require("./kernel/capability-registry");
const { ModuleLoader } = require("./kernel/module-loader");
const { createIdentityModule } = require("./modules/identity/manifest");
const { createProductsModule } = require("./modules/products/manifest");
const { createCanvasModule } = require("./modules/canvas/manifest");
const { createAli1688Module } = require("./modules/ali1688/manifest");
const requestContextModule = require("./middleware/request-context");
const errorModule = require("./middleware/error-handler");

/** Test whether one CORS origin is permitted by server configuration. */
function isAllowedOrigin(origin, configuredOrigins) {
  if (!origin) return true;
  for (let index = 0; index < configuredOrigins.length; index += 1) {
    const allowed = String(configuredOrigins[index] || "");
    if (allowed === origin) return true;
    if (allowed.endsWith("*") && origin.indexOf(allowed.slice(0, -1)) === 0) return true;
  }
  return false;
}

/** Create the unified Express server with clean modular domains (Canvas, Overview/1688, Products, Accounts & Admin). */
function createApp(appOptions) {
  const opts = appOptions || {};
  const config = opts.config || configModule.readServerConfig();
  const imageStore = openImageStore(config.storage);
  const db = opts.db || sqliteModule.openSqliteDatabase(config.storage.dbFilePath);
  const permanentProductsDbFilePath = (config.storage && config.storage.permanentProductsDbFilePath)
    || path.join(path.dirname(config.storage.dbFilePath), "permanent_products.db");
  const permanentProductsStore = opts.permanentProductsStore || new permanentProductsDbModule.PermanentProductsStore({
    db: opts.permanentProductsDb || undefined,
    dbFilePath: permanentProductsDbFilePath,
    businessDb: db
  });

  const defaultSecurityPolicy = sqliteModule.DEFAULT_SECURITY_POLICY || {};
  const securityGuard = opts.securityGuard || new securityGuardModule.SecurityGuardService({
    db,
    autoBanLoopback: opts.autoBanLoopback !== undefined ? Boolean(opts.autoBanLoopback) : undefined,
    autoBanThreshold: opts.autoBanThreshold !== undefined ? opts.autoBanThreshold : defaultSecurityPolicy.auto_ban_threshold,
    loginMaxFailures: opts.loginMaxFailures !== undefined ? opts.loginMaxFailures : defaultSecurityPolicy.login_max_failures
  });
  const channelService = opts.channelService || new channelServiceModule.ChannelService({
    db,
    encryptionMasterKey: config.security.encryptionMasterKey
  });
  const authService = new authServiceModule.AuthService({
    db,
    jwtSecret: config.security.jwtSecret,
    apiPolicyDefaults: config.api_policy,
    encryptionMasterKey: config.security.encryptionMasterKey,
    permanentProductsStore,
    securityGuard
  });
  const readLiveConfig = function readLiveConfig() {
    const baseCfg = opts.config || configModule.readServerConfig();
    return authService.mergeEndpointOverridesIntoConfig(baseCfg);
  };
  if (!opts.securityGuard && typeof authService.getSecurityPolicy === "function") {
    const savedSecPolicy = authService.getSecurityPolicy();
    if (opts.autoBanThreshold !== undefined) savedSecPolicy.auto_ban_threshold = opts.autoBanThreshold;
    if (opts.loginMaxFailures !== undefined) savedSecPolicy.login_max_failures = opts.loginMaxFailures;
    if (opts.autoBanLoopback !== undefined) savedSecPolicy.auto_ban_exempt_loopback = !Boolean(opts.autoBanLoopback);
    securityGuard.applyPolicy(savedSecPolicy);
  }

  const trafficLogs = opts.trafficLogs || new trafficLogModule.TrafficLogService({
    db,
    logsDirectory: path.join(config.storage.storageRoot, "logs"),
    retentionDays: securityGuard && typeof securityGuard.getPolicy === "function" ? securityGuard.getPolicy().log_retention_days : 30,
    securityGuard
  });
  const modelTelemetry = opts.modelTelemetry || new modelTelemetryModule.ModelTelemetryService({
    db,
    channelService,
    authService,
    retentionDays: securityGuard && typeof securityGuard.getPolicy === "function" ? securityGuard.getPolicy().log_retention_days : 30
  });
  const authMiddleware = authMiddlewareModule.createAuthMiddleware(authService, securityGuard);
  const authController = new authControllerModule.AuthController({
    authService,
    trafficLogs,
    tenantsDirectory: config.storage.tenantsDirectory
  });

  const repository = new cacheModule.CacheRepository({
    db,
    tenantsDirectory: config.storage.tenantsDirectory,
    historyLimit: config.storage.historyLimit
  });
  const diagnostics = new diagnosticsModule.DiagnosticsService();
  const events = new eventModule.EventHub({ writeLog: diagnostics.write.bind(diagnostics) });
  authService.onSessionRevoked(function closeRevokedSseStreams(filter) {
    events.disconnect(filter);
  });

  // The settings service normalizes both current and legacy keys. Reading only the
  // queue policy keeps scheduling independent of provider config and decryption.
  const imageTaskQueue = new imageQueueModule.ImageTaskQueue({
    history: new imageHistoryModule.ImageTaskHistoryService({ cacheDirectory: config.storage.runtimeDirectory }),
    failures: new imageFailureModule.ImageFailureService({ cacheDirectory: config.storage.runtimeDirectory }),
    getConcurrency: () => authService.getImageQueueSettings().server_max_concurrency,
    getPerAccountConcurrency: () => authService.getImageQueueSettings().per_account_max_concurrency,
    getStartIntervalMs: () => authService.getImageQueueSettings().submit_interval_ms,
    onTransition: diagnostics.handleQueueChange.bind(diagnostics)
  });
  diagnostics.setImageTaskQueue(imageTaskQueue);

  const imageCpuPool = opts.imageCpuPool || new ImageCpuPool(config.image_cpu_pool);
  const images = new tenantImageCacheModule.TenantImageCacheProxy({
    assets: imageStore && new ImageAssetService({ db, store: imageStore }),
    tenantsDirectory: config.storage.tenantsDirectory,
    imageUrlSignSecret: config.security.imageUrlSignSecret,
    useXAccelRedirect: config.security.useXAccelRedirect,
    cpuPool: imageCpuPool
  });
  const providers = new providerServiceModule.ProviderService({
    readConfig: readLiveConfig,
    // A poll needs only the saved policy, not file I/O or credential decryption.
    readApiPolicy: () => authService.getApiPolicy(),
    images,
    imageTaskQueue,
    channelService,
    diagnostics,
    modelTelemetry
  });
  imageTaskQueue.imageScheduler = providers.imageScheduler;
  imageTaskQueue.cpuPool = imageCpuPool;
  channelService.imageScheduler = providers.imageScheduler;
  const directImages = new directImageRuntimeModule.DirectImageRuntimeService({
    db,
    providers,
    images,
    billing: authService.billing
  });

  const viewModels = new viewModelModule.ViewModelService();
  const flow = require("./services/ali1688-flow-log").createFlowLog(path.join(config.storage.storageRoot, "logs"));
  const products = new productModule.ProductService({
    flow,
    repository,
    viewModels,
    events,
    images,
    permanentProducts: permanentProductsStore
  });
  const collection = new collectionModule.CollectionService({
    authService,
    repository,
    viewModels,
    events,
    images,
    permanentProducts: permanentProductsStore
  });

  const productController = new productControllerModule.ProductController({
    products,
    collection,
    authService
  });
  const imageController = new imageControllerModule.ImageController({ images });
  const configController = new configControllerModule.ConfigController({ readConfig: readLiveConfig });
  const providerController = new providerControllerModule.ProviderController({
    providers,
    directImages,
    billing: authService.billing
  });
  const diagnosticsController = new diagnosticsControllerModule.DiagnosticsController({
    diagnostics,
    db
  });
  const analyticsService = new adminAnalyticsModule.AdminAnalyticsService({
    db,
    authService,
    readConfig: readLiveConfig,
    trafficLogs,
    viewModels,
    images
  });
  modelTelemetry.setAnalyticsService(analyticsService);

  const toolbox = new toolboxServiceModule.ToolboxService({
    db,
    products,
    providers,
    billing: authService.billing,
    readApiPolicy: () => authService.getApiPolicy(),
    channelService,
    modelTelemetry,
    readConfig: readLiveConfig,
    readDefaultPromptConfig: () => readDefaultPromptConfig()
  });

  const ali1688ProcessManager = opts.ali1688ProcessManager !== undefined
    ? opts.ali1688ProcessManager
    : new Ali1688ProcessManager({
        runtimeDirectory: config.storage.runtimeDirectory
      });
  const ali1688Service = new Ali1688Service({
    permanentProductsStore,
    competitorImageReader: opts.competitorImageReader,
    flow,
    operationsReader: opts.operationsReader,
    repository: new Ali1688Repository({ db, encryptionMasterKey: config.security.encryptionMasterKey }),
    authService,
    shopClient: opts.ali1688ShopClient || ali1688ProcessManager?.nativeClient,
    processManager: ali1688ProcessManager,
    images,
    collection,
    products,
    events
  });
  const ali1688Controller = new Ali1688Controller({ service: ali1688Service });

  const databaseBrowser = new AdminDatabaseService({
    db,
    permanentProductsStore,
    trafficLogs
  });
  const spacexistController = new spacexistControllerModule.SpacexistController({
    authService,
    analyticsService,
    databaseBrowser,
    modelTelemetry,
    diagnosticsController,
    configController,
    trafficLogs,
    securityGuard,
    channelService,
    toolbox,
    imageTaskQueue,
    readConfig: readLiveConfig
  });

  const canvasBoardService = new CanvasBoardService({
    repository: new CanvasBoardRepository({ db }),
    toolbox,
    images,
    products,
    billing: authService,
    imageTaskQueue
  });
  const canvasBoardController = new CanvasBoardController(canvasBoardService);
  const imageProduction = new ImageProductionService({
    db, products, images, templates: canvasBoardService, toolbox, billing: authService.billing
  });
  const studioService = new StudioService({
    db, products, images, imageProduction, toolbox, events,
    categoryTemplates:ali1688Service.listing.modules
  });
  const derivationService = new DerivationService({ db, toolbox, images, events });
  const sceneSwapService = new SceneSwapService({ db, toolbox, images, studio: studioService, events });
  ali1688Service.autoAttr = new ListingAutoAttrService({
    toolbox,
    products,
    studio: studioService,
    listingModules: ali1688Service.listing.modules,
    ali1688: ali1688Service
  });

  const app = express();
  app.disable("x-powered-by");
  attachLifecycleTracking(app);
  app.locals.diagnostics = diagnostics;
  app.locals.trafficLogs = trafficLogs;
  app.locals.modelTelemetry = modelTelemetry;
  app.locals.securityGuard = securityGuard;
  app.locals.channelService = channelService;
  app.locals.db = db;
  app.locals.permanentProductsStore = permanentProductsStore;
  app.locals.permanentProductsDb = permanentProductsStore.db;
  app.locals.authService = authService;
  app.locals.config = config;
  app.locals.events = events;
  app.locals.images = images;
  app.locals.imageCpuPool = imageCpuPool;
  app.locals.ownsImageCpuPool = !opts.imageCpuPool;
  app.locals.imageTaskQueue = imageTaskQueue;
  app.locals.toolbox = toolbox;
  app.locals.directImages = directImages;
  app.locals.products = products;
  app.locals.canvasBoard = canvasBoardService;
  app.locals.imageProduction = imageProduction;
  app.locals.studio = studioService;
  app.locals.derivations = derivationService;
  app.locals.sceneSwap = sceneSwapService;
  app.locals.ali1688 = ali1688Service;
  app.locals.ali1688ProcessManager = ali1688ProcessManager;

  app.use(cors({
    origin(origin, callback) {
      if (isAllowedOrigin(origin, config.server.corsOrigins)) callback(null, true);
      else callback(new Error("CORS origin is not allowed."));
    }
  }));
  app.use(function attachSecurityHeaders(request, response, next) {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("X-Frame-Options", "SAMEORIGIN");
    response.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    next();
  });
  app.use(requestContextModule.attachRequestContext);

  const smallJsonParser = express.json({ limit: "1mb" });
  const largeJsonParser = express.json({ limit: "80mb" });
  const LARGE_JSON_ROUTE_PATTERNS = [
    /^\/api\/v1\/(?:imports\/json|restore(?:\/batch)?|products\/[^/]+\/[^/]+)\/?$/,
    /^\/api\/v1\/(?:canvas\/boards(?:\/[^/]+(?:\/runs)?)?|canvas\/templates|canvas\/products\/save)\/?$/,
    /^\/api\/v1\/(?:toolbox\/(?:batches|brief|listing|compliance\/rewrite)|images\/(?:edits|direct-tasks)|cache\/images)\/?$/,
    /^\/api\/v1\/studio\/products(?:\/[^/]+\/[^/]+(?:\/(?:stages\/[^/]+|decision|compose))?)?\/?$/
  ];
  app.use(function parseAuthAwareJsonBody(request, response, next) {
    const pathname = String(request.path || "");
    const allowsLargeBody = LARGE_JSON_ROUTE_PATTERNS.some((pattern) => pattern.test(pathname));
    if (allowsLargeBody && request.get("Authorization")) {
      try {
        request._verifiedAuth = authService.verifyBearerRequest(request.get("Authorization"), request.clientIp || request.ip);
        return largeJsonParser(request, response, next);
      } catch (_) {}
    }
    return smallJsonParser(request, response, next);
  });
  app.use(requestContextModule.logParsedRequestBody);

  // Tenant-isolated signed image route
  app.get("/api/v1/cache/image/:tenantId/*filepath", function serveTenantSignedImage(request, response) {
    return images.serveHttpImage(request, response, authService);
  });

  const capabilityRegistry = new CapabilityRegistry();
  const moduleLoader = new ModuleLoader({ registry: capabilityRegistry });
  moduleLoader
    .register(createIdentityModule({
      authService,
      authController,
      authMiddleware,
      spacexistController,
      diagnosticsController,
      configController
    }))
    .register(createProductsModule({
      products,
      studio: studioService,
      imageProduction,
      productController,
      configController,
      imageController,
      events,
      authMiddleware,
      authService,
      readLiveConfig
    }))
    .register(createCanvasModule({
      canvasBoardService,
      canvasBoardController,
      toolbox,
      providerController,
      authMiddleware
    }))
    .register(createAli1688Module({
      ali1688Service,
      ali1688Controller,
      ali1688ProcessManager,
      authMiddleware
    }))
    .register(createDerivationsModule({
      derivations: derivationService,
      authMiddleware
    }))
    .register(createSceneSwapModule({
      sceneSwap: sceneSwapService,
      authMiddleware
    }));

  app.locals.capabilityRegistry = capabilityRegistry;
  app.locals.moduleLoader = moduleLoader;

  // Mount all modular domains (HTTP routers + declarative capability/resource registry)
  moduleLoader.mountAll(app, { authService, authMiddleware, capabilityRegistry });

  // Mount Studio 6-step pipeline & revision APIs (pure-HTTP CLI + Dark Studio UI)
  app.use("/api/v1/studio", createStudioRouter({ studio: studioService, authMiddleware }));

  app.use("/api/v1/cli", require("./routes/cli.routes").createCliRouter({capabilityRegistry, authService, authMiddleware}));

  const noCacheStaticHeaders = function setStaticNoCache(res, filePath) {
    if (/\.(html|js|css)$/i.test(String(filePath || ""))) {
      res.setHeader("Cache-Control", "no-cache");
    }
  };

  function blockInternalStaticMeta(request, response, next) {
    const clean = String(request.path || "").toLowerCase();
    if (clean === "/package.json" || clean === "/package-lock.json" || /(?:^|\/)ownership\.json$/.test(clean)) {
      response.status(404).end();
      return;
    }
    next();
  }

  // 4. Separated Admin Portal Web Static UI (/spacexist)
  const adminWebRoot = path.resolve(__dirname, "..", "..", "admin-web");
  app.get(["/spacexist", "/spacexist/"], function serveAdminIndex(request, response, next) {
    response.setHeader("Cache-Control", "no-cache");
    response.sendFile("index.html", { root: adminWebRoot }, (err) => { if (err) next(err); });
  });
  app.use("/spacexist", blockInternalStaticMeta, express.static(adminWebRoot, { index: "index.html", setHeaders: noCacheStaticHeaders }));

  // 5. One user workspace. Legacy canvas stays hidden. Studio still uses its product and template services.
  app.use("/shared", express.static(path.resolve(__dirname, "..", "..", "shared"), { setHeaders: noCacheStaticHeaders }));
  const webRoot = path.resolve(__dirname, "..", "..", "web");
  const serveSaasOverview = function serveSaasOverview(request, response, next) {
    response.setHeader("Cache-Control", "no-cache");
    response.sendFile("overview.html", { root: webRoot }, (err) => { if (err) next(err); });
  };
  const serveStudioWorkbench = function serveStudioWorkbench(request, response, next) {
    response.setHeader("Cache-Control", "no-cache");
    response.sendFile("studio.html", { root: webRoot }, (err) => { if (err) next(err); });
  };
  app.get(["/canvas", "/canvas.html", /^\/overview\/$/i], (_req, res) => res.redirect(302, "/overview"));
  app.get(["/studio", "/studio/"], serveStudioWorkbench);
  app.get("/overview", serveSaasOverview);
  app.get(["/", "/cli"], (_req, res) => {
    res.setHeader("Cache-Control", "no-cache");
    res.sendFile("download.html", { root: webRoot });
  });
  app.get("/cli/agent.md", (_req, res) => {
    res.setHeader("Cache-Control", "no-cache");
    res.type("text/plain").sendFile("README.md", { root: path.resolve(__dirname, "../../cli") });
  });
  app.get("/cli/manifest.json", async (_req, res) => {
    res.setHeader("Cache-Control", "no-cache");
    res.json((await getDistribution()).manifest);
  });
  app.get("/cli/starspace.tgz", async (_req, res) => {
    res.setHeader("Cache-Control", "no-cache");
    res.attachment("starspace.tgz").send((await getDistribution()).bytes);
  });
  app.use(blockInternalStaticMeta, express.static(webRoot, { index: false, setHeaders: noCacheStaticHeaders }));

  // 6. 404 JSON envelope for unknown API paths
  app.use(function handleMissingRoute(request, response, next) {
    if (String(request.path || "").indexOf("/api/") === 0) {
      response.status(404).json({
        ok: false,
        data: null,
        error: { code: "NOT_FOUND", message: "API 路径不存在。", details: null },
        meta: { request_id: request.requestId || "" }
      });
      return;
    }
    next();
  });
  app.use(errorModule.handleApiError);
  ali1688Service.production.recover();
  ali1688Service.matrix.recover();
  return app;
}

module.exports = { createApp };
