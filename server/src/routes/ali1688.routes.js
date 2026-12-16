const express = require("express");
const { validate } = require("../middleware/validate");
const {
  sellerShopSchema, sellerQuerySchema, sellerOfferParams, deliveryParams,
  cdpConfigSchema, cdpIdSchema, approvalSchema, matrixQuery, orderImportSchema,
  publishConfigSchema,
  upsertShopSchema,
  scrapeCompanySchema,
  importCookiesSchema,
  publishBatchSchema,
  productionRunSchema, productionRunParams, productionRunQuery, reconcileSchema,
  ingestTrafficSchema,
  syncTrafficSchema,
  operationsOverviewQuerySchema,
  shopPollingSchema,
  autoFillAttributesSchema,
  competitorQuerySchema, scrapeTemplateSchema,
  updateScrapeTemplateSchema,
  runBatchTemplatesSchema
} = require("../schemas/ali1688.schemas");

/** Create tenant-isolated routes for 1688 multi-shop sourcing, publishing, and traffic management. */
function createAli1688Router(options = {}) {
  const router = express.Router();
  const controller = options.controller;
  const auth = options.authMiddleware;
  const authed = auth ? [auth.requireAuth, auth.requireActiveSubscription] : [];
  const scope = (s) => (auth && auth.requireScope ? [auth.requireScope(s)] : []);
  const read1688 = [...authed, ...scope("ali1688:read")];
  const shared = auth ? [auth.requireAuth,...scope("account:read")] : [];
  router.get("/1688/new-arrivals", shared,
    validate(require("../schemas/ali1688.schemas").arrivalsQuery,"query"),controller.newArrivals.bind(controller));
  router.get("/1688/new-arrivals/images/:file", shared,controller.arrivalImage.bind(controller));
  const feature1688 = auth
    ? [auth.requireAuth, auth.requireActiveSubscription, auth.requireFeature("allow_1688", "当前套餐暂未开放 1688 店铺功能，请联系管理员升级套餐。")]
    : [];
  const scrape1688 = [...feature1688, ...scope("ali1688:scrape")];
  const publish1688 = [...feature1688, ...scope("ali1688:publish")];
  const traffic1688 = [...feature1688, ...scope("ali1688:traffic")];

  router.param("cdpId", (req,res,next,id) => cdpIdSchema.safeParse(id).success ? next() :
    next(Object.assign(new Error("无效的浏览器编号"),{statusCode:400})));
  router.get("/1688/cdp", read1688, controller.browserRoutes.bind(controller));
  router.post("/1688/cdp/:cdpId/config", publish1688, validate(cdpConfigSchema, "body"), controller.browserRoute.bind(controller,"config"));
  router.post("/1688/cdp/:cdpId/login", publish1688, controller.browserRoute.bind(controller,"login"));
  router.get("/1688/shops", read1688, controller.listShops.bind(controller));
  router.post("/1688/shops", [...authed, ...scope("ali1688:publish")], validate(upsertShopSchema, "body"), controller.upsertShop.bind(controller));
  router.patch("/1688/shops/:shopId/config", [...authed, ...scope("ali1688:publish")], validate(publishConfigSchema, "body"), controller.updateShopConfig.bind(controller));
  router.post("/1688/shops/:shopId/polling", traffic1688, validate(sellerShopSchema, "params"), validate(shopPollingSchema, "body"), controller.configureShopPolling.bind(controller));
  router.delete("/1688/shops/:shopId", [...authed, ...scope("ali1688:publish")], controller.deleteShop.bind(controller));
  router.get("/1688/shops/:shopId/status", read1688, controller.getShopStatus.bind(controller));
  router.post("/1688/shops/:shopId/cookies", publish1688, validate(importCookiesSchema, "body"), controller.importShopCookies.bind(controller));
  router.delete("/1688/shops/:shopId/cookies", publish1688, controller.resetShopCookies.bind(controller));

  router.get("/1688/companies", read1688, controller.listCompanies.bind(controller));
  router.get("/1688/companies/:companyId/products", [...feature1688, ...scope("ali1688:read")],
    validate(competitorQuerySchema, "query"), controller.getCompanyProducts.bind(controller));
  router.post("/1688/company/scrape", scrape1688, validate(scrapeCompanySchema, "body"), controller.startCompanyScrape.bind(controller));
  router.get("/1688/scrape-jobs", read1688, controller.listScrapeJobs.bind(controller));
  router.get("/1688/scrape-jobs/:jobId", read1688, controller.getScrapeJob.bind(controller));

  router.get("/1688/scrape-templates", read1688, controller.listScrapeTemplates.bind(controller));
  router.post("/1688/scrape-templates", scrape1688, validate(scrapeTemplateSchema, "body"), controller.createScrapeTemplate.bind(controller));
  router.patch("/1688/scrape-templates/:templateId", scrape1688, validate(updateScrapeTemplateSchema, "body"), controller.updateScrapeTemplate.bind(controller));
  router.delete("/1688/scrape-templates/:templateId", [...authed, ...scope("ali1688:scrape")], controller.deleteScrapeTemplate.bind(controller));
  router.post("/1688/scrape-templates/run-batch", scrape1688, validate(runBatchTemplatesSchema, "body"), controller.runScrapeTemplatesBatch.bind(controller));
  router.post("/1688/scrape-templates/:templateId/run", scrape1688, controller.runScrapeTemplate.bind(controller));

  router.get("/1688/publish-tasks", read1688, controller.listPublishTasks.bind(controller));
  router.post("/1688/publish/preview", [...feature1688, ...scope("ali1688:read"), ...scope("products:read")],
    validate(publishBatchSchema), controller.matrixAction.bind(controller, "preview"));
  router.post("/1688/publish/approve", [...publish1688, ...scope("ali1688:approve"), ...scope("products:read"), ...scope("ali1688:read")],
    validate(approvalSchema), controller.matrixAction.bind(controller, "approve"));
  router.post("/1688/matrix/summary", [...feature1688, ...scope("ali1688:orders"), ...scope("ali1688:read")],
    validate(matrixQuery), controller.matrixAction.bind(controller, "summary"));
  router.post("/1688/matrix/orders", [...traffic1688, ...scope("ali1688:orders")],
    validate(orderImportSchema), controller.matrixAction.bind(controller, "importOrders"));
  router.post("/1688/publish/batch", publish1688, validate(publishBatchSchema, "body"), controller.startPublishBatch.bind(controller));
  router.post("/1688/publish-tasks/:taskId/retry", publish1688, controller.retryPublishTask.bind(controller));

  const sellerRead = [...feature1688, ...scope("ali1688:read")];
  const productionRead = [...sellerRead, ...scope("products:read")];
  for (const action of require("../modules/ali1688/listing").actions) {
    router.post("/1688/" + action.name, [...productionRead,...scope(action.scope)], validate(action.schema),
      controller.listingAction.bind(controller,action.handle));
  }
  const draftGuard = scope("ali1688:publish").map(check => (req, res, next) =>
    req.validatedBody.goal === "draft" ? check(req, res, next) : next());
  router.post("/production/runs", productionRead, validate(productionRunSchema), draftGuard,
    controller.createProductionRun.bind(controller));
  router.get("/production/runs/:id", productionRead, validate(productionRunParams, "params"),
    validate(productionRunQuery, "query"), controller.getProductionRun.bind(controller));
  router.get("/1688/publish-batches/:batchId/delivery", sellerRead, validate(deliveryParams, "params"),
    controller.publishDelivery.bind(controller));
  router.post("/1688/publish-batches/:batchId/reconcile", [...traffic1688, ...scope("ali1688:read")],
    validate(deliveryParams, "params"), validate(reconcileSchema.default({})), controller.reconcilePublishBatch.bind(controller));
  router.get("/1688/shops/:shopId/offers/:offerId", sellerRead, validate(sellerOfferParams, "params"),
    controller.sellerOffer.bind(controller));
  router.get("/1688/seller/overview", sellerRead, controller.sellerOverview.bind(controller));
  router.get("/1688/shops/:shopId/offers", sellerRead, validate(sellerShopSchema, "params"),
    validate(sellerQuerySchema, "query"), controller.sellerOffers.bind(controller));
  router.post("/1688/shops/:shopId/seller/sync", [...traffic1688, ...scope("ali1688:read")],
    validate(sellerShopSchema, "params"), controller.syncSeller.bind(controller));

  router.post("/1688/auto_fill_attributes", [...authed, ...scope("products:write")], validate(autoFillAttributesSchema, "body"), controller.autoFillAttributes.bind(controller));
  router.get("/1688/overview", read1688, validate(operationsOverviewQuerySchema, "query"), controller.operationsOverview.bind(controller));
  router.get("/1688/traffic/overview", read1688, controller.getTrafficOverview.bind(controller));
  router.post("/1688/traffic/ingest", [...authed, ...scope("ali1688:traffic")], validate(ingestTrafficSchema, "body"), controller.ingestTraffic.bind(controller));
  router.post("/1688/shops/:shopId/traffic/sync", traffic1688, validate(syncTrafficSchema, "body"), controller.syncShopTraffic.bind(controller));

  return router;
}

module.exports = { createAli1688Router };
