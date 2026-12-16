const { requireTenantId } = require("../db/tenant-context");
const { hasScope } = require("../kernel/scopes");

/** Express HTTP controller for 1688 shop bindings and company URL scraping. */
class Ali1688Controller {
  constructor(options = {}) {
    this.service = options.service;
  }

  newArrivals(req,res) {
    res.set("Cache-Control","private, no-store").json({ok:true,data:this.service.listNewArrivals(req.validatedQuery, requireTenantId()),
      error:null,meta:{request_id:req.requestId}});
  }

  arrivalImage(req,res) {
    const file=this.service.feed.file(req.params.file);
    res.set("X-Content-Type-Options","nosniff").set("Cache-Control","private, max-age=86400, immutable");
    res.sendFile(file,{cacheControl:false});
  }

  browserRoutes(req,res,next) {
    try { res.json({ok:true,data:this.service.browserRoutes(requireTenantId()),error:null,meta:{request_id:req.requestId}}); }
    catch(err){ next(err); }
  }

  async browserRoute(action,req,res,next) {
    try {
      const data=await this.service.browserRoute(req.params.cdpId,action,req.validatedBody,requireTenantId());
      res.json({ok:true,data,error:null,meta:{request_id:req.requestId}});
    } catch(err){ next(err); }
  }

  listShops(request, response, next) {
    try {
      const tenantId = requireTenantId();
      const shops = this.service.listShops(tenantId);
      response.json({ ok: true, data: { shops }, error: null, meta: { request_id: request.requestId } });
    } catch (err) {
      next(err);
    }
  }

  upsertShop(request, response, next) {
    try {
      const tenantId = requireTenantId();
      const shop = this.service.upsertShop(request.validatedBody, tenantId);
      response.json({ ok: true, data: { shop }, error: null, meta: { request_id: request.requestId } });
    } catch (err) {
      next(err);
    }
  }

  deleteShop(request, response, next) {
    try {
      const tenantId = requireTenantId();
      const removed = this.service.deleteShop(Number(request.params.shopId), tenantId);
      response.json({ ok: true, data: { deleted: removed }, error: null, meta: { request_id: request.requestId } });
    } catch (err) {
      next(err);
    }
  }

  async getShopStatus(request, response, next) {
    try {
      const tenantId = requireTenantId();
      const result = await this.service.checkShopStatus(Number(request.params.shopId), tenantId, request.requestId);
      response.json({ ok: true, data: result, error: null, meta: { request_id: request.requestId } });
    } catch (err) {
      next(err);
    }
  }

  async resetShopCookies(request, response, next) {
    try {
      const tenantId = requireTenantId();
      const result = await this.service.resetShopCookies(Number(request.params.shopId), tenantId, request.requestId);
      response.json({ ok: true, data: result, error: null, meta: { request_id: request.requestId } });
    } catch (err) {
      next(err);
    }
  }

  async importShopCookies(request, response, next) {
    try {
      const tenantId = requireTenantId();
      const result = await this.service.importShopCookies(Number(request.params.shopId), request.validatedBody, tenantId, request.requestId);
      response.json({ ok: true, data: result, error: null, meta: { request_id: request.requestId } });
    } catch (err) {
      next(err);
    }
  }

  listCompanies(request, response, next) {
    try {
      const tenantId = requireTenantId();
      const companies = this.service.listCompanies(tenantId);
      response.json({ ok: true, data: { companies }, error: null, meta: { request_id: request.requestId } });
    } catch (err) {
      next(err);
    }
  }

  getCompanyProducts(request, response, next) {
    try {
      const tenantId = requireTenantId();
      const result = this.service.getCompanyWithProducts(Number(request.params.companyId), tenantId, request.validatedQuery);
      response.json({ ok: true, data: result, error: null, meta: { request_id: request.requestId } });
    } catch (err) {
      next(err);
    }
  }

  updateShopConfig(request, response, next) {
    try {
      const tenantId = requireTenantId();
      const shop = this.service.updateShopConfig(Number(request.params.shopId), request.validatedBody, tenantId);
      response.json({ ok: true, data: { shop }, error: null, meta: { request_id: request.requestId } });
    } catch (err) {
      next(err);
    }
  }

  configureShopPolling(request, response, next) {
    try {
      const tenantId = requireTenantId();
      const result = this.service.configureShopPolling(Number(request.params.shopId), request.validatedBody, tenantId);
      response.json({ ok: true, data: result, error: null, meta: { request_id: request.requestId } });
    } catch (err) {
      next(err);
    }
  }

  async autoFillAttributes(request, response, next) {
    try {
      const tenantId = requireTenantId();
      const result = await this.service.autoFillAttributes(request.validatedBody, tenantId, request.requestId);
      response.json({ ok: true, data: result, error: null, meta: { request_id: request.requestId } });
    } catch (err) {
      next(err);
    }
  }

  listPublishTasks(request, response, next) {
    try {
      const tenantId = requireTenantId();
      const shopId = request.query.shop_id ? Number(request.query.shop_id) : null;
      const tasks = this.service.listPublishTasks({ shop_id: shopId, limit: request.query.limit }, tenantId);
      response.json({ ok: true, data: { tasks }, error: null, meta: { request_id: request.requestId } });
    } catch (err) {
      next(err);
    }
  }

  async matrixAction(action, request, response) {
    const input = request.validatedBody;
    const data = action === "preview" ? await this.service.preparePublish(input, requireTenantId())
      : await this.service.matrix[action](input, requireTenantId(), request.requestId);
    response.json({ ok: true, data, error: null, meta: { request_id: request.requestId } });
  }

  async startPublishBatch(request, response, next) {
    try {
      const tenantId = requireTenantId();
      const result = await this.service.startMultiShopPublish(request.validatedBody, tenantId, request.requestId);
      response.status(202).json({ ok: true, data: result, error: null, meta: { request_id: request.requestId } });
    } catch (err) {
      next(err);
    }
  }

  async retryPublishTask(request, response, next) {
    try {
      const tenantId = requireTenantId();
      const task = await this.service.retryPublishTask(request.params.taskId, tenantId, request.requestId, request.body);
      response.status(202).json({ ok: true, data: { task }, error: null, meta: { request_id: request.requestId } });
    } catch (err) {
      next(err);
    }
  }

  sellerOffer(request, response) {
    const { shopId, offerId } = request.validatedParams;
    const data = this.service.sellerOffer(shopId, offerId, requireTenantId());
    response.json({ ok: true, data, error: null, meta: { request_id: request.requestId } });
  }

  async listingAction(handle, request, response) {
    const data = await handle(this.service,request.validatedBody,requireTenantId());
    response.json({ok:true,data,error:null,meta:{request_id:request.requestId}});
  }

  publishDelivery(request, response) {
    const data = this.service.publishDelivery(request.validatedParams.batchId, requireTenantId(), request.query.shop_id);
    response.json({ ok: true, data, error: null, meta: { request_id: request.requestId } });
  }

  async reconcilePublishBatch(request, response) {
    const data = await this.service.reconcilePublishBatch(request.validatedParams.batchId, requireTenantId(),
      request.requestId, request.validatedBody.existing_draft_id, request.validatedBody.shop_id);
    response.json({ ok: true, data, error: null, meta: { request_id: request.requestId } });
  }

  sellerOverview(request, response) {
    const scopes = request.auth.scopes ?? (request.auth.apiTokenId ? [] : ["*"]);
    const data = this.service.sellerOverview(requireTenantId(), hasScope(scopes, "products:read"));
    response.json({ ok: true, data, error: null, meta: { request_id: request.requestId } });
  }

  createProductionRun(request, response) {
    const data = this.service.production.create(request.validatedBody, requireTenantId(), request.requestId);
    response.status(202).json({ ok: true, data, error: null, meta: { request_id: request.requestId } });
  }

  getProductionRun(request, response) {
    const input = { ...request.validatedParams, ...request.validatedQuery };
    const data = this.service.production.get(input, requireTenantId());
    response.json({ ok: true, data, error: null, meta: { request_id: request.requestId } });
  }

  sellerOffers(request, response) {
    const data = this.service.sellerOffers(request.validatedParams.shopId, request.validatedQuery, requireTenantId());
    response.json({ ok: true, data, error: null, meta: { request_id: request.requestId } });
  }

  async syncSeller(request, response) {
    const data = await this.service.syncSeller(request.validatedParams.shopId, requireTenantId(), request.requestId);
    response.json({ ok: true, data, error: null, meta: { request_id: request.requestId } });
  }

  getTrafficOverview(request, response, next) {
    try {
      const tenantId = requireTenantId();
      const days = Number(request.query.days) === 30 ? 30 : 7;
      const shopId = request.query.shop_id ? Number(request.query.shop_id) : null;
      const overview = this.service.getTrafficOverview({ days, shop_id: shopId }, tenantId);
      response.json({ ok: true, data: overview, error: null, meta: { request_id: request.requestId } });
    } catch (err) {
      next(err);
    }
  }

  operationsOverview(request, response, next) {
    try {
      const tenantId = requireTenantId();
      const q = request.validatedQuery || request.query || {};
      const days = Number(q.days) === 30 ? 30 : 7;
      const shopId = q.shop_id ? Number(q.shop_id) : null;
      const data = this.service.getOperationsOverview({ days, shop_id: shopId }, tenantId);
      response.json({ ok: true, data, error: null, meta: { request_id: request.requestId } });
    } catch (err) {
      next(err);
    }
  }

  ingestTraffic(request, response, next) {
    try {
      const tenantId = requireTenantId();
      const result = this.service.ingestTrafficSnapshots(request.validatedBody, tenantId, request.requestId);
      response.json({ ok: true, data: result, error: null, meta: { request_id: request.requestId } });
    } catch (err) {
      next(err);
    }
  }

  async syncShopTraffic(request, response, next) {
    try {
      const tenantId = requireTenantId();
      const result = await this.service.syncShopTraffic(
        Number(request.params.shopId),
        request.validatedBody?.days || 7,
        tenantId,
        request.requestId
      );
      response.json({ ok: true, data: result, error: null, meta: { request_id: request.requestId } });
    } catch (err) {
      next(err);
    }
  }

  async startCompanyScrape(request, response, next) {
    try {
      const tenantId = requireTenantId();
      const job = await this.service.startCompanyScrape(request.validatedBody, tenantId, request.requestId);
      response.status(202).json({ ok: true, data: { job }, error: null, meta: { request_id: request.requestId } });
    } catch (err) {
      next(err);
    }
  }

  getScrapeJob(request, response, next) {
    try {
      const tenantId = requireTenantId();
      const job = this.service.getScrapeJob(request.params.jobId, tenantId);
      response.json({ ok: true, data: { job }, error: null, meta: { request_id: request.requestId } });
    } catch (err) {
      next(err);
    }
  }

  listScrapeJobs(request, response, next) {
    try {
      const tenantId = requireTenantId();
      const jobs = this.service.listScrapeJobs(request.query?.limit, tenantId);
      response.json({ ok: true, data: { jobs }, error: null, meta: { request_id: request.requestId } });
    } catch (err) {
      next(err);
    }
  }

  listScrapeTemplates(request, response, next) {
    try {
      const tenantId = requireTenantId();
      const templates = this.service.listScrapeTemplates(tenantId);
      response.json({ ok: true, data: { templates }, error: null, meta: { request_id: request.requestId } });
    } catch (err) {
      next(err);
    }
  }

  createScrapeTemplate(request, response, next) {
    try {
      const tenantId = requireTenantId();
      const template = this.service.createScrapeTemplate(request.validatedBody, tenantId);
      response.status(201).json({ ok: true, data: { template }, error: null, meta: { request_id: request.requestId } });
    } catch (err) {
      next(err);
    }
  }

  updateScrapeTemplate(request, response, next) {
    try {
      const tenantId = requireTenantId();
      const template = this.service.updateScrapeTemplate(Number(request.params.templateId), request.validatedBody, tenantId);
      response.json({ ok: true, data: { template }, error: null, meta: { request_id: request.requestId } });
    } catch (err) {
      next(err);
    }
  }

  deleteScrapeTemplate(request, response, next) {
    try {
      const tenantId = requireTenantId();
      const deleted = this.service.deleteScrapeTemplate(Number(request.params.templateId), tenantId);
      response.json({ ok: true, data: { deleted }, error: null, meta: { request_id: request.requestId } });
    } catch (err) {
      next(err);
    }
  }

  async runScrapeTemplate(request, response, next) {
    try {
      const tenantId = requireTenantId();
      const body = request.body && typeof request.body === "object" ? request.body : {};
      const result = await this.service.runScrapeTemplate(Number(request.params.templateId), body, tenantId, request.requestId);
      response.status(202).json({ ok: true, data: result, error: null, meta: { request_id: request.requestId } });
    } catch (err) {
      next(err);
    }
  }

  async runScrapeTemplatesBatch(request, response, next) {
    try {
      const tenantId = requireTenantId();
      const result = await this.service.runScrapeTemplatesBatch(request.validatedBody, tenantId, request.requestId);
      response.status(202).json({ ok: true, data: result, error: null, meta: { request_id: request.requestId } });
    } catch (err) {
      next(err);
    }
  }
}

module.exports = { Ali1688Controller };
