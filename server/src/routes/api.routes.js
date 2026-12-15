const express = require("express");
const schemaModule = require("../schemas/api.schemas");
const validationModule = require("../middleware/validate");

/** Build core business API routes for products, assets, events, health, and config. */
function createApiRouter(options) {
  const settings = options || {};
  const router = express.Router();
  const products = settings.productController;
  const config = settings.configController;
  const images = settings.imageController;
  const auth = settings.authMiddleware;
  const authService = settings.authService;

  const authed = auth ? [auth.requireAuth, auth.requireActiveSubscription] : [];
  const scope = (s) => (auth && auth.requireScope ? [auth.requireScope(s)] : []);
  const readProducts = [...authed, ...scope("products:read")];
  const writeProducts = [...authed, ...scope("products:write")];
  const adminOnly = auth ? [auth.requireAuth, auth.requireSession, auth.requireRole("admin")] : [];
  const exportGuard = auth ? [auth.requireAuth, auth.requireActiveSubscription, auth.requireFeature("export_enabled"), ...scope("products:read")] : [];

  function getHealth(request, response) {
    response.json({
      ok: true,
      data: { service: "starspace-workbench-api", status: "ok", mode: process.env.APP_RUNTIME_MODE || "cloud" },
      error: null,
      meta: { request_id: request.requestId }
    });
  }

  async function getReadiness(request, response) {
    let dbOk = false;
    try {
      if (authService && authService.db) {
        authService.db.prepare("SELECT 1").get();
        dbOk = true;
      }
    } catch (_) {
      dbOk = false;
    }
    response.status(dbOk ? 200 : 503).json({
      ok: dbOk,
      data: { service: "starspace-workbench-api", db_ok: dbOk },
      error: dbOk ? null : { code: "NOT_READY", message: "数据库连接尚未就绪。" },
      meta: { request_id: request.requestId }
    });
  }

  function connectEvents(request, response, next) {
    try {
      let tenantId = null;
      let clientMeta = null;
      const clientIp = request.clientIp || request.ip;
      if (authService && request.query && request.query.ticket) {
        const entry = authService.consumeSseTicket(request.query.ticket, "workbench", clientIp);
        tenantId = entry.tenantId;
        clientMeta = { userId: entry.userId, deviceId: entry.deviceId, apiTokenId: entry.apiTokenId };
      } else if (authService && request.get("Authorization")) {
        const verified = authService.verifyBearerRequest(request.get("Authorization"), clientIp);
        tenantId = verified.tenantId;
        clientMeta = { userId: verified.userId, deviceId: verified.deviceId, apiTokenId: verified.apiTokenId };
      } else if (!authService && request.auth) {
        tenantId = request.auth.tenantId;
        clientMeta = { userId: request.auth.userId, deviceId: request.auth.deviceId, apiTokenId: request.auth.apiTokenId };
      }
      if (!tenantId) {
        const err = new Error("SSE 连接缺少一次性票据 (?ticket=...) 或有效认证凭据。");
        err.statusCode = 401;
        err.code = "SSE_AUTH_REQUIRED";
        throw err;
      }
      settings.events.connect(request, response, tenantId, clientMeta);
    } catch (error) {
      next(error);
    }
  }

  router.get("/health", getHealth);
  router.get("/health/ready", getReadiness);

  router.get("/workbench", readProducts, products.getWorkbench.bind(products));
  router.get("/products/:platform/:platformId", readProducts, products.getProduct.bind(products));
  router.delete("/products", writeProducts, products.clearAll.bind(products));
  router.delete("/products/platform/:platform", writeProducts, products.clearPlatform.bind(products));
  router.delete("/products/:platform/:platformId", writeProducts, products.deleteOne.bind(products));
  router.post("/imports/json", writeProducts, validationModule.validate(schemaModule.jsonImportSchema, "body"), products.importJson.bind(products));
  router.post("/restore", writeProducts, validationModule.validate(schemaModule.jsonImportSchema, "body"), products.restoreJson.bind(products));
  router.post("/restore/chunk", writeProducts, express.text({ type: "*/*", limit: "2mb" }), products.restoreJsonChunk.bind(products));
  router.post("/restore/batch", writeProducts, products.restoreJsonBatch.bind(products));
  router.get("/exports/json", exportGuard, products.exportJson.bind(products));
  router.patch(
    "/products/:platform/:platformId/modules/:module",
    writeProducts,
    validationModule.validate(schemaModule.moduleSaveSchema.omit({ platform: true, platform_id: true, module: true }), "body"),
    products.saveModule.bind(products)
  );
  router.post(
    "/products/:platform/:platformId/skus/copy-first",
    writeProducts,
    validationModule.validate(schemaModule.copyFirstSkuAttributeSchema, "body"),
    products.copyFirstSkuAttribute.bind(products)
  );
  router.post("/products/undo", writeProducts, validationModule.validate(schemaModule.undoSchema, "body"), products.undo.bind(products));
  router.get("/events", connectEvents);
  router.get("/config", adminOnly, config.getPublicConfig.bind(config));

  const upload = images.storesOriginals ? writeProducts : authed;
  router.post("/cache/images", upload, validationModule.validate(schemaModule.imageCacheSchema, "body"), images.cacheImage.bind(images));
  router.post("/cache/assets", upload, images.uploadAsset.bind(images));
  router.post("/cache/assets/:assetId/ack", authed, images.acknowledgeAsset.bind(images));
  router.get("/cache/candidate-image", authed, validationModule.validate(schemaModule.candidateImageQuerySchema, "query"), images.getCandidateImage.bind(images));
  return router;
}

module.exports = { createApiRouter };
