const { randomUUID, createHash } = require("node:crypto");
const net = require("node:net");
const { inputRefs, publishAssets } = require("./ali1688-publish-assets");
const { ProductionRunService, draftUrl } = require("./production-run.service");
const { DraftService, shopBinding, draftReceipt, pauseRequired } = require("./ali1688-draft.service");
const { fetchSeller } = require("./ali1688-seller.fetcher");
const { publicationDate } = require("../repositories/competitor-watch.repository");
const { withoutImageSignature } = require("../storage/image-metadata");
const { getTenantContext, requireTenantId, runWithTenantContext } = require("../db/tenant-context");
const { Ali1688TrafficFetcher } = require("./ali1688-traffic.fetcher");
const { cdpConfigSchema, cdpIdSchema } = require("../schemas/ali1688.schemas");

const shopRouteId = shop => "cdp-" + shop.id;

/** Validate and normalize a 1688 company/shop URL before dispatching to browser automation. */
function normalize1688CompanyUrl(rawUrl) {
  let text = String(rawUrl || "").trim();
  if (!text) {
    throw Object.assign(new Error("请输入 1688 店铺或公司主页 URL。"), { statusCode: 400, code: "INVALID_TARGET_URL" });
  }
  if (!/^[a-z]+:\/\//i.test(text)) {
    text = "https://" + text;
  }
  let parsed;
  try {
    parsed = new URL(text);
  } catch (_) {
    throw Object.assign(new Error("1688 店铺 URL 格式无效。"), { statusCode: 400, code: "INVALID_TARGET_URL" });
  }
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw Object.assign(new Error("1688 店铺 URL 仅支持标准 https 地址。"), { statusCode: 400, code: "INVALID_TARGET_URL" });
  }
  const host = parsed.hostname.toLowerCase();
  if (!host || net.isIP(host) || (host !== "1688.com" && !host.endsWith(".1688.com"))) {
    throw Object.assign(new Error("仅允许访问 *.1688.com 店铺或公司主页。"), { statusCode: 400, code: "INVALID_TARGET_URL" });
  }
  if (host === "login.1688.com" || host === "pass.1688.com") {
    throw Object.assign(new Error("不能将登录页作为目标公司主页。"), { statusCode: 400, code: "INVALID_TARGET_URL" });
  }
  parsed.protocol = "https:";
  return parsed.toString();
}

function makeShopSlug(name, fallbackNum) {
  const ascii = String(name || "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24);
  if (ascii && ascii.length >= 2) {
    return ascii;
  }
  return `shop-${fallbackNum}`;
}

/** Convert one scraped 1688 company offer into CollectionService canonical source_data (no image binaries persisted). */
function toCanonical1688CollectSource(product, company, fetchedAt) {
  const offerId = String(product.offer_id || "").trim();
  const pageUrl = String(product.url || (offerId ? `https://detail.1688.com/offer/${offerId}.html` : "")).trim();
  const gallery = Array.isArray(product.gallery_image_urls) && product.gallery_image_urls.length
    ? product.gallery_image_urls.filter(Boolean)
    : (product.image_url ? [String(product.image_url)] : []);
  const skuRows = Array.isArray(product.sku_rows) && product.sku_rows.length
    ? product.sku_rows
    : (product.price ? [{
        skuId: offerId ? `${offerId}_default` : "default",
        price: String(product.price),
        discountPrice: String(product.price),
        stock: "",
        imageUrl: gallery[0] || ""
      }] : []);

  return {
    platform: "1688",
    offerId,
    pageUrl,
    productName: String(product.title || offerId || "1688 商品"),
    capturedAt: String(fetchedAt || new Date().toISOString()),
    galleryImageUrls: gallery,
    detailImageUrls: Array.isArray(product.detail_image_urls) ? product.detail_image_urls : [],
    skuRows,
    shop: {
      name: String((company && company.company_name) || ""),
      location: String((company && company.location) || ""),
      memberId: String((company && company.member_id) || ""),
      url: String((company && company.shop_url) || "")
    },
    statistics: {
      totalSales: String(product.sales_count || ""),
      priceText: String(product.price_text || product.price || "")
    },
    offerMeta: {
      categoryId: product.category_id || "",
      gmtCreate: String(product.gmt_create || ""),
      moq: String(product.moq || "")
    }
  };
}

/** Coordinates 1688 multi-shop MCP sessions, company scraping jobs, product pool ingestion, and SSE updates. */
class Ali1688Service {
  constructor(options = {}) {
    this.repository = options.repository;
    this.production = new ProductionRunService(this.repository?.production, this, options.authService);
    this.drafts = new DraftService(this);
    this.mcpClient = options.mcpClient;
    this.processManager = options.processManager || null;
    this.collection = options.collection || null;
    this.products = options.products || null;
    this.images = options.images;
    this.events = options.events || null;
    this.trafficFetcher = options.trafficFetcher || new Ali1688TrafficFetcher({
      runtimeDirectory: options.processManager ? options.processManager.runtimeDirectory : undefined
    });
    this.runningJobs = new Set();
    this.shopPublishQueues = new Map();
    this.pendingPublishReads = new Map();
    this.sellerFetcher = options.sellerFetcher || fetchSeller;
    this.sellerSyncs = new Map();
  }

  hasActiveWork() {
    return this.pendingPublishReads.size > 0 || this.shopPublishQueues.size > 0 || this.sellerSyncs.size > 0
      || this.runningJobs.size > 0 || Boolean(this.processManager && this.processManager.hasActiveWork());
  }

  _publish(event, requestId, explicitTenantId) {
    if (!this.events || typeof this.events.publish !== "function") return;
    try {
      this.events.publish(event, requestId, explicitTenantId);
    } catch {
      // Delivery state is persisted independently of UI notifications.
    }
  }

  listShops(explicitTenantId) {
    return this.repository.listShops(explicitTenantId);
  }

  browserRoutes(tenant) {
    return { routes:this.listShops(tenant).map(s=>({ id:shopRouteId(s),shop_id:s.id,shop:s.name,
      config:s.cdp,login_status:s.login_status })) };
  }

  async browserRoute(id, action, input, explicitTenantId) {
    const tenant=requireTenantId(explicitTenantId);
    const shopId=Number(cdpIdSchema.parse(id).slice(4));
    let shop=this.repository.findShopById(shopId,tenant,true);
    if (!shop) throw Object.assign(new Error("当前工作区没有该 CDP 实例。"),{statusCode:404,code:"CDP_NOT_FOUND"});
    const router=this.processManager?.router;
    if (!router) throw Object.assign(new Error("本机浏览器服务未启用。"),{statusCode:503});
    if (!shop.auth_token || shop.has_proxy || shop.mcp_url !== "http://127.0.0.1:"+shop.port) {
      throw Object.assign(new Error("仅可绑定本机直连店铺，请勿覆盖自定义代理或远端配置。"),{statusCode:409});
    }
    if (action==="config" || !shop.cdp) {
      const config=cdpConfigSchema.parse(action==="config"?input:{ip:"127.0.0.1",port:9221+shopId%5000});
      if (this.shopPublishQueues.has(String(shopId)) || this.sellerSyncs.has(tenant+":"+shopId) ||
          this.runningJobs.size || router.pending.has(router.key(shop)) || await router.endpoint(shop)) {
        throw Object.assign(new Error("请先等待任务结束并关闭该实例再修改配置。"),{statusCode:409,code:"CDP_BUSY"});
      }
      router.release(shop);
      shop=this.repository.saveBrowserRoute(shopId,config,tenant);
    }
    const result={id,shop_id:shop.id,config:shop.cdp};
    if (action==="login") return {...result,...await router.connect(shop,true),status:"window_ready"};
    return result;
  }

  upsertShop(input, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const existing = this.repository.listShops(tenantId);
    const nextPort = Number(input.port || this.repository.allocateAvailablePort(18071));
    const shopKey = input.shop_key || makeShopSlug(input.name, existing.length + 1);
    const sameKey = this.repository.findShopByKey(shopKey, tenantId, false);
    const finalKey = sameKey && !input.shop_key ? `${shopKey}-${Date.now().toString(36).slice(-4)}` : shopKey;
    return this.repository.upsertShop({
      shop_key: finalKey,
      name: input.name,
      port: nextPort,
      mcp_url: input.mcp_url || `http://127.0.0.1:${nextPort}`,
      auth_token: input.auth_token,
      proxy_url: input.proxy_url,
      fp_seed: input.fp_seed,
      publish_config: input.publish_config
    }, tenantId);
  }

  updateShopConfig(shopId, publishConfig, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const updated = this.repository.updateShopPublishConfig(shopId, publishConfig, tenantId);
    if (!updated) {
      throw Object.assign(new Error("找不到指定的 1688 店铺配置。"), { statusCode: 404, code: "ALI1688_SHOP_NOT_FOUND" });
    }
    return updated;
  }

  deleteShop(shopId, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const shop = this.repository.findShopById(shopId, tenantId, true);
    if (!shop) {
      throw Object.assign(new Error("找不到指定的 1688 店铺配置。"), { statusCode: 404, code: "ALI1688_SHOP_NOT_FOUND" });
    }
    if (this.processManager) {
      this.processManager.router?.release(shop);
      this.processManager.stopShop(tenantId, shop.shop_key).catch(() => {});
    }
    return this.repository.deleteShop(shopId, tenantId);
  }

  async _resolveShopOrDefault(shopId, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    if (shopId) {
      const target = this.repository.findShopById(shopId, tenantId, true);
      if (!target) {
        throw Object.assign(new Error("找不到指定的 1688 店铺配置。"), { statusCode: 404, code: "ALI1688_SHOP_NOT_FOUND" });
      }
      return target;
    }
    const list = this.repository.listShops(tenantId);
    if (list.length > 0) {
      return this.repository.findShopById(list[0].id, tenantId, true);
    }
    const defaultPort = this.repository.allocateAvailablePort(18071);
    const created = this.repository.upsertShop({
      shop_key: "default",
      name: "默认 1688 店铺",
      port: defaultPort,
      mcp_url: `http://127.0.0.1:${defaultPort}`
    }, tenantId);
    return this.repository.findShopById(created.id, tenantId, true);
  }

  async _ensureDaemonReady(shop) {
    if (!this.processManager) return;
    if (await this.processManager.ensureStarted(shop) === false) {
      throw Object.assign(new Error("1688 店铺进程未就绪，请检查安装和启动配置。"), {
        statusCode: 503, code: "ALI1688_DAEMON_NOT_READY"
      });
    }
  }

  async checkShopStatus(shopId, explicitTenantId, requestId) {
    const tenantId = requireTenantId(explicitTenantId);
    const shop = await this._resolveShopOrDefault(shopId, tenantId);
    await this._ensureDaemonReady(shop);
    try {
      const data = await this.mcpClient.checkLoginStatus(shop);
      const username = String(data?.username || "").trim();
      if (data?.is_logged_in && (!username || (shop.login_username && shop.login_username !== username))) {
        throw Object.assign(new Error("浏览器账号与已绑定店铺不符，请切回原账号。"), { code: "LOGIN_REQUIRED" });
      }
      const nextStatus = data?.is_logged_in ? "online" : "login_required";
      const updated = this.repository.updateShopStatus(shop.id, {
        login_status: nextStatus,
        login_username: data?.is_logged_in ? username : shop.login_username
      }, tenantId);
      this._publish({ resource: "ali1688", action: "shop_status", ids: [String(shop.id)], shop_id: shop.id, login_status: nextStatus }, requestId, tenantId);
      return { shop: updated, status: data };
    } catch (err) {
      const nextStatus = err.code === "VERIFICATION_REQUIRED"
        ? "verification_required"
        : err.code === "LOGIN_REQUIRED"
          ? "login_required"
          : "offline";
      const updated = this.repository.updateShopStatus(shop.id, { login_status: nextStatus }, tenantId);
      this._publish({ resource: "ali1688", action: "shop_status", ids: [String(shop.id)], shop_id: shop.id, login_status: nextStatus }, requestId, tenantId);
      if (err.code === "VERIFICATION_REQUIRED" || err.code === "LOGIN_REQUIRED") {
        return { shop: updated, status: { is_logged_in: false, code: err.code, message: err.message } };
      }
      throw err;
    }
  }

  async getShopQrcode(shopId, explicitTenantId, requestId) {
    const tenantId = requireTenantId(explicitTenantId);
    const shop = await this._resolveShopOrDefault(shopId, tenantId);
    if (shop.cdp) throw Object.assign(new Error("该实例请用“浏览器登录”，在对应窗口扫码。"),{statusCode:409,code:"CDP_LOGIN_WINDOW"});
    await this._ensureDaemonReady(shop);
    const data = await this.mcpClient.getLoginQrcode(shop);
    if (data && data.is_logged_in) {
      this.repository.updateShopStatus(shop.id, { login_status: "online" }, tenantId);
      this._publish({ resource: "ali1688", action: "shop_status", ids: [String(shop.id)], shop_id: shop.id, login_status: "online" }, requestId, tenantId);
    }
    return data;
  }

  async resetShopCookies(shopId, explicitTenantId, requestId) {
    const tenantId = requireTenantId(explicitTenantId);
    const shop = await this._resolveShopOrDefault(shopId, tenantId);
    await this._ensureDaemonReady(shop);
    const data = await this.mcpClient.deleteCookies(shop);
    const updated = this.repository.updateShopStatus(shop.id, { login_status: "login_required", login_username: "" }, tenantId);
    this._publish({ resource: "ali1688", action: "shop_status", ids: [String(shop.id)], shop_id: shop.id, login_status: "login_required" }, requestId, tenantId);
    return { shop: updated, result: data };
  }

  async importShopCookies(shopId, input, explicitTenantId, requestId) {
    const tenantId = requireTenantId(explicitTenantId);
    const shop = await this._resolveShopOrDefault(shopId, tenantId);
    await this._ensureDaemonReady(shop);
    const verify = input.verify !== false;
    const data = await this.mcpClient.importCookies(shop, { cookies: input.cookies, verify });
    const nextStatus = data && data.is_logged_in
      ? "online"
      : data && data.code === "VERIFICATION_REQUIRED"
        ? "verification_required"
        : verify
          ? "login_required"
          : shop.login_status;
    const nextUser = data && data.username ? String(data.username) : shop.login_username;
    const updated = this.repository.updateShopStatus(shop.id, { login_status: nextStatus, login_username: nextUser }, tenantId);
    this._publish({ resource: "ali1688", action: "shop_status", ids: [String(shop.id)], shop_id: shop.id, login_status: nextStatus }, requestId, tenantId);
    return { shop: updated, import_result: data };
  }

  listCompanies(explicitTenantId) {
    return this.repository.listCompanies(explicitTenantId, 40);
  }

  getCompanyWithProducts(companyId, explicitTenantId, query = {}) {
    const tenantId = requireTenantId(explicitTenantId);
    const company = this.repository.findCompanyById(companyId, tenantId);
    if (!company) {
      throw Object.assign(new Error("找不到已采集的 1688 公司记录。"), { statusCode: 404, code: "ALI1688_COMPANY_NOT_FOUND" });
    }
    if (query.days || query.view || query.page) {
      return { company, ...this.repository.watch.history(tenantId, company.id, query) };
    }
    const products = this.repository.getLatestCompanyProducts(company.id, tenantId);
    return { company, products };
  }

  listPublishTasks(filters = {}, explicitTenantId) {
    return this.repository.listPublishTasks(filters, explicitTenantId);
  }

  _enqueueShopPublishLane(shopId, fn) {
    const key = String(shopId);
    const prev = this.shopPublishQueues.get(key) || Promise.resolve();
    const next = prev.catch(() => {}).then(fn).finally(() => {
      if (this.shopPublishQueues.get(key) === next) {
        this.shopPublishQueues.delete(key);
      }
    });
    this.shopPublishQueues.set(key, next);
    return next;
  }

  _readProductForPublish(platform, platformId) {
    if (!this.products) return null;
    if (typeof this.products.getProductView === "function") {
      return this.products.getProductView(platform, platformId);
    }
    if (typeof this.products.getProduct === "function") {
      const res = this.products.getProduct(platform, platformId);
      return res && Object.hasOwn(res, "product") ? res.product : res;
    }
    if (this.products.repository && typeof this.products.repository.findProduct === "function") {
      return this.products.repository.findProduct({ platform, platformId });
    }
    return null;
  }

  _publishProduct(platform, platformId, item) {
    const record = this._readProductForPublish(platform, platformId);
    if (this.products && !record) {
      throw Object.assign(new Error("商品已删除或不可用，请刷新商品列表。"), { statusCode: 404, code: "PRODUCT_NOT_FOUND" });
    }
    if (item.version !== undefined && item.version !== record?.version) {
      throw Object.assign(new Error("商品已更新，请刷新并重新确认铺货内容。"), { statusCode: 409, code: "PRODUCT_VERSION_CONFLICT" });
    }
    const productName = String(record?.product_name || item.product_name || platformId).trim();
    const gallery = Array.isArray(record && record.gallery_image_urls) ? [...record.gallery_image_urls] : [];
    if (!gallery.length && record?.main_image_url) gallery.push(record.main_image_url);
    const detailImgs = Array.isArray(record && record.detail_image_urls) ? record.detail_image_urls : [];
    const skus = Array.isArray(record && record.sku) ? record.sku : [];
    const attrs = Array.isArray(record && record.attributes_json) ? record.attributes_json : [];
    // A per-shop minimum can be stricter than the saved selling terms.
    const minimum = record?.min_order == null ? item.min_order
      : Math.max(record.min_order, item.min_order ?? record.min_order);
    return {
      title: productName,
      ...(minimum !== undefined ? { min_order: minimum } : {}),
      cargo_number: item.cargo_number || record?.cargo_number,
      cat_id: item.cat_id || record?.category_id,
      unverified: record?.unverified,
      unit: record?.unit,
      process: record?.process,
      packed_weight_g: record?.packed_weight_g,
      product_version: record?.version,
      listing_json: record?.listing_json || {},
      product_category: record?.product_category || "",
      gallery_image_urls: gallery.map(withoutImageSignature),
      detail_image_urls: detailImgs.map(withoutImageSignature),
      sku: skus.map(row => ({
        ...row, sku_image_url: withoutImageSignature(row.sku_image_url),
        sku_image_urls: row.sku_image_urls?.map(withoutImageSignature)
      })),
      attributes_json: attrs
    };
  }

  _assertPublishVersion(platform, platformId, version) {
    if (version !== undefined && this._readProductForPublish(platform, platformId)?.version !== version) {
      throw Object.assign(new Error("商品已修改，请按最新版本重新建单。"), { statusCode: 409, code: "PRODUCT_VERSION_CONFLICT" });
    }
  }

  _availablePublishSlot(tenantId, item, shop_id) {
    const slot = JSON.stringify([tenantId, Number(shop_id), String(item.product_platform || "temu").toLowerCase(),
      String(item.product_platform_id || "").trim()]);
    if (this.pendingPublishReads.has(slot)) {
      throw Object.assign(new Error("该店铺正在核对这款商品的图片，请稍后查询。"), { statusCode: 409, code: "ALI1688_PUBLISH_ACTIVE" });
    }
    this.repository.assertPublishSlotFree({ ...item, shop_id }, tenantId);
    return slot;
  }

  // Hold only the requested product/shop pairs during disk reads. SQLite rechecks them at commit.
  async _withPublishSlots(tenantId, items, batchKey, queue) {
    const slots = items.flatMap(item => item.shop_ids.map(id => this._availablePublishSlot(tenantId, item, id)));
    if (batchKey) slots.push(batchKey);
    const ready = queue();
    for (const slot of slots) this.pendingPublishReads.set(slot, ready);
    try { return await ready; }
    finally { for (const slot of slots) this.pendingPublishReads.delete(slot); }
  }

  _checkMinimumOrder(product, mode) {
    const min = product.min_order;
    if (min === undefined) return;
    if (!Number.isInteger(min) || min < 1 || min > 2147483647) {
      throw Object.assign(new Error("起订量须为正整数。"), { statusCode: 400, code: "ALI1688_INVALID_MIN_ORDER" });
    }
    if (mode !== "live") return;
    const stocks = product.sku.map(row => row.sku_stock == null || row.sku_stock === "" ? NaN : Number(row.sku_stock));
    if (stocks.some(n => !Number.isSafeInteger(n) || n < 0) || stocks.reduce((a, b) => a + b, 0) < min) {
      throw Object.assign(new Error(`${product.title} 的可售库存须达到起订量 ${min}，可先保存草稿。`),
        { statusCode: 400, code: "ALI1688_INSUFFICIENT_STOCK" });
    }
  }

  async preparePublish(input, explicitTenantId, { production = false } = {}) {
    const tenantId = requireTenantId(explicitTenantId);
    const shops = new Map(this.listShops(tenantId).map(s => [s.id, s]));
    const archived = new Set(this.repository.sellerSummaries(tenantId).filter(s => s.source === "archive").map(s => s.shop_id));
    const rows = [];
    for (const item of input.items) {
      const p = this._publishProduct(item.product_platform, item.product_platform_id, item);
      const blockers = [], live = [];
      const check = async (list, fn) => {
        try { await fn(); } catch (e) {
          if (!e.statusCode || e.statusCode >= 500) throw e;
          list.push({ code: e.code, message: e.message });
        }
      };
      await check(blockers, () => publishAssets(p, this.images));
      this._assertPublishVersion(item.product_platform, item.product_platform_id, p.product_version);
      await check(live, () => this._checkMinimumOrder(p, "live"));
      if (!p.gallery_image_urls.length) live.push({ code: "NO_MAIN_IMAGE", message: "缺少主图" });
      if (!p.sku.length) blockers.push({ code: "NO_SKU", message: "缺少规格、单价和库存" });
      if (production && !p.cargo_number) blockers.push({ code: "NO_CARGO_NUMBER", message: "请补充完整货号以查找已有草稿" });
      if (production && p.sku.length > 1) blockers.push({ code: "MULTIPLE_SKU", message: "草稿核验仅支持单规格、单档报价" });
      if (!p.sku.some(s => Number(s.sku_stock) > 0)) live.push({ code: "NO_STOCK", message: "缺少可售库存" });
      if (p.sku.some(s => !/^\d+(\.\d{1,2})?$/.test(String(s.sku_price)) || !(Number(s.sku_price) > 0)
        || !/^\d+$/.test(String(s.sku_stock)) || Number(s.sku_stock) > 2147483647)) {
        blockers.push({ code: "INVALID_SKU", message: "请核对规格单价与库存" });
      }
      for (const shop_id of item.shop_ids) {
        const shop = shops.get(shop_id);
        const errors = [...blockers];
        const target = { ...item, cargo_number: p.cargo_number };
        let existing_draft_id;
        if (!shop || archived.has(shop_id)) errors.push({ code: shop ? "SELLER_ARCHIVE_ONLY" : "ALI1688_SHOP_NOT_FOUND",
          message: shop ? "归档店铺只能查看" : "当前工作区找不到目标店铺" });
        else await check(errors, () => {
          this._availablePublishSlot(tenantId, target, shop_id);
          existing_draft_id = this.repository.production.knownDraft(target, shop_id, tenantId);
        });
        const cat_id = p.cat_id || (production ? this.repository.production.shopCategory(shop_id, tenantId)
          : shop?.publish_config?.default_cat_id || "1037271");
        if (shop && !/^[1-9]\d{0,19}$/.test(cat_id)) errors.push({ code: "INVALID_CATEGORY", message: "请核对商品类目或店铺默认类目" });
        rows.push({ shop_id, shop_name: shop?.name, cdp_id: shop && shopRouteId(shop), login_status: shop?.login_status, cat_id,
          platform: item.product_platform, platform_id: item.product_platform_id, version: p.product_version, existing_draft_id,
          title: p.title, cargo_number: p.cargo_number, min_order: p.min_order, unit: p.unit, unverified: p.unverified,
          main_images: p.gallery_image_urls.length, detail_images: p.detail_image_urls.length,
          sku_count: p.sku.length, stock: p.sku.length && p.sku.every(s => /^\d+$/.test(String(s.sku_stock)))
            ? p.sku.reduce((sum, s) => sum + Number(s.sku_stock), 0) : null,
          sku_image_count: p.sku.filter(s => s.sku_image_url || s.sku_image_urls?.length).length,
          prices: [...new Set(p.sku.map(s => String(s.sku_price ?? "")))],
          blockers: errors, live_only_blockers: live });
      }
    }
    return { local_only: true, image_storage: this.images?.storageStatus?.() || { mode: "local", label: "仅本机可用" },
      items: rows, can_queue_draft: rows.every(r => !r.blockers.length && !r.existing_draft_id),
      can_queue_live: rows.every(r => !r.blockers.length && !r.live_only_blockers.length && !r.existing_draft_id) };
  }

  async _publishResult(batchId, tasks, tenantId, seconds, replayed = false) {
    const result = { batch_id: batchId, tasks, ...(replayed ? { replayed: true } : {}) };
    if (!seconds) return result;
    const lanes = new Set(tasks.filter(t => ["queued", "running", "submitted"].includes(t.status) || t.stage === "draft_received")
      .map(t => this.shopPublishQueues.get(String(t.shop_id))).filter(Boolean));
    if (lanes.size) {
      let timer;
      try {
        await Promise.race([Promise.allSettled([...lanes]), new Promise(resolve => {
          timer = setTimeout(resolve, seconds * 1000);
        })]);
      } finally { clearTimeout(timer); }
    }
    const delivery = this.publishDelivery(batchId, tenantId);
    return { ...result, tasks: this.repository.publishBatchTasks(batchId, tenantId), delivery };
  }

  async startMultiShopPublish(input, explicitTenantId, requestId, { productionRun } = {}) {
    const tenantId = requireTenantId(explicitTenantId);
    const mode = input.mode === "live" ? "live" : "draft";
    if (input.items.some(item => item.existing_draft_id && (mode !== "draft" || item.shop_ids.length !== 1))) {
      throw Object.assign(new Error("已有草稿号只允许按一家店铺回查草稿。"), { statusCode: 400, code: "DRAFT_TARGET_INVALID" });
    }
    if (mode === "live" && input.confirm !== true) {
      throw Object.assign(new Error("正式上架需要明确确认。"), { statusCode: 403, code: "EXTERNAL_ACTION_CONFIRMATION_REQUIRED" });
    }
    const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
    const key = input.request_key;
    const identity = productionRun ? [tenantId, "production", productionRun.id] : [tenantId, key];
    const batchId = "pub1688_" + (key ? digest(identity) : randomUUID().replace(/-/g, "")).slice(0, 16);
    const signature = key ? digest([tenantId, key, mode, input.items, !!input.verify_after_submit]) : undefined;
    if (key) {
      const preparing = this.pendingPublishReads.get(batchId);
      if (preparing) await preparing;
      const prior = this.repository.publishBatchTasks(batchId, tenantId);
      if (prior.length) {
        if (prior.some(task => task.payload.request_signature !== signature)) {
          throw Object.assign(new Error("请求标识已用于其他发品内容，请核对原批次。"),
            { statusCode: 409, code: "ALI1688_REQUEST_CONFLICT" });
        }
        return this._publishResult(batchId, prior, tenantId, input.wait_seconds, true);
      }
    }
    const tasks = await this._withPublishSlots(tenantId, input.items, key && batchId, () =>
      this._queuePublishBatch(input, mode, batchId, signature, tenantId, requestId, productionRun));
    return this._publishResult(batchId, tasks, tenantId, input.wait_seconds);
  }

  async _queuePublishBatch(input, mode, batchId, signature, tenantId, requestId, productionRun) {
    // Capture the selected identity before asynchronous image reads, or use the original run's binding.
    const bindings = new Map(this.repository.listShops(tenantId).map(shop => [shop.id, shopBinding(shop)]));
    if (productionRun) bindings.set(productionRun.shop_id, JSON.parse(productionRun.actor_json).shop_binding);
    // Read a product's assets once for all target shops. No transaction spans disk I/O.
    const checked = [];
    for (const item of input.items) {
      const platform = String(item.product_platform || "temu").toLowerCase();
      const platformId = String(item.product_platform_id || "").trim();
      const product = this._publishProduct(platform, platformId, item);
      this._checkMinimumOrder(product, mode);
      const known = new Map();
      if (mode === "draft") {
        for (const shopId of item.shop_ids) {
          const id = this.repository.production.knownDraft({ ...item, cargo_number: product.cargo_number }, shopId, tenantId);
          if (id) known.set(shopId, id);
        }
      }
      if (known.size !== item.shop_ids.length) await publishAssets(product, this.images);
      checked.push({ item, platform, platformId, product, known });
    }
    // Recheck versions and shop bindings synchronously before committing the batch.
    const shopsById = new Map();
    for (const s of this.repository.listShops(tenantId)) {
      shopsById.set(s.id, this.repository.findShopById(s.id, tenantId, true));
    }

    const archived = new Set(this.repository.sellerSummaries(tenantId)
      .filter(s => s.source === "archive").map(s => s.shop_id));
    const pending = [];
    const groupedByShop = new Map();

    for (const { item, platform, platformId, product, known } of checked) {
      this._assertPublishVersion(platform, platformId, product.product_version);
      for (const sid of item.shop_ids) {
        if (archived.has(Number(sid))) {
          throw Object.assign(new Error("归档店铺只能查看，不能铺货。"), { statusCode: 409, code: "SELLER_ARCHIVE_ONLY" });
        }
        const shop = shopsById.get(Number(sid));
        if (!shop) {
          throw Object.assign(new Error(`找不到目标 1688 店铺 #${sid}。`), { statusCode: 404, code: "ALI1688_SHOP_NOT_FOUND" });
        }
        const cfg = shop.publish_config || {};
        const catId = String(product.cat_id || cfg.default_cat_id || "1037271").trim();
        const cargoNumber = String(product.cargo_number || "").trim();
        const taskId = `pt1688_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
        pending.push({
          id: taskId,
          batch_id: batchId,
          shop_id: shop.id,
          product_platform: platform,
          product_platform_id: platformId,
          product_name: product.title,
          mode,
          cat_id: catId,
          cargo_number: cargoNumber,
          status: "queued",
          stage: "queued",
          payload: {
            ...product, cat_id: catId, cargo_number: cargoNumber, shop_config: cfg,
            ...(mode === "draft" ? { existing_draft_id: known.get(shop.id), shop_binding: bindings.get(shop.id) } : {}),
            request_signature: signature, confirmed: mode === "live" && input.confirm === true
          }
        });
      }
    }

    // All targets must be valid and committed before a shop lane starts.
    const createdTasks = this.repository.createPublishBatch(pending, tenantId, Boolean(input.request_key), productionRun);
    for (const task of createdTasks) this.images?.retainAssets([...inputRefs(task.payload).values()], task.id);
    for (const task of createdTasks) {
      if (!groupedByShop.has(task.shop_id)) groupedByShop.set(task.shop_id, []);
      groupedByShop.get(task.shop_id).push({ task, shop: shopsById.get(task.shop_id) });
    }

    const authSnapshot = getTenantContext() || { tenantId, userId: null };
    for (const [shopId, entries] of groupedByShop.entries()) {
      this._enqueueShopPublishLane(shopId, () => runWithTenantContext(authSnapshot, async () => {
        let shopPausedError = null;
        let submitted = false;
        for (const entry of entries) {
          if (shopPausedError) {
            this.images?.releaseAssets([...inputRefs(entry.task.payload).values()], entry.task.id);
            this.repository.updatePublishTask(entry.task.id, {
              status: "paused_human",
              stage: "paused_human",
              error_code: shopPausedError.code,
              error_message: shopPausedError.message
            }, tenantId);
            continue;
          }
          const outcome = await this._executeSinglePublishTask(entry.task.id, entry.shop, tenantId, requestId, productionRun);
          if (outcome?.task?.status === "submitted") submitted = true;
          if (outcome && outcome.paused) {
            shopPausedError = outcome;
          }
        }
        if (submitted && !shopPausedError && input.verify_after_submit) {
          // A read failure must never cause a second listing attempt.
          try {
            await this.syncSeller(shopId, tenantId, requestId);
          } catch {
            this._publish({ resource: "ali1688", action: "seller_check_pending",
              shop_id: shopId, batch_id: batchId }, requestId, tenantId);
          }
        }
      }));
    }

    this._publish({
      resource: "ali1688",
      action: "publish_batch_started",
      ids: createdTasks.map(t => t.id),
      batch_id: batchId,
      count: createdTasks.length
    }, requestId, tenantId);

    return createdTasks;
  }

  async retryPublishTask(taskId, explicitTenantId, requestId, input = {}) {
    const tenantId = requireTenantId(explicitTenantId);
    const task = this.repository.findPublishTask(taskId, tenantId);
    if (!task) {
      throw Object.assign(new Error("找不到发品任务记录。"), { statusCode: 404, code: "ALI1688_PUBLISH_TASK_NOT_FOUND" });
    }
    if (input.expectedMode && task.mode !== input.expectedMode) {
      throw Object.assign(new Error("任务原发品模式不一致，未重试。"), { code: "ALI1688_MODE_MISMATCH", statusCode: 409 });
    }
    if (!["failed", "paused_human"].includes(task.status)) {
      throw Object.assign(new Error("仅失败或已暂停的任务可重试。"), { statusCode: 409, code: "ALI1688_NOT_RETRYABLE" });
    }
    if (task.mode === "live" && input?.confirm !== true) {
      throw Object.assign(new Error("重试正式上架需要明确确认。"), { statusCode: 403, code: "EXTERNAL_ACTION_CONFIRMATION_REQUIRED" });
    }
    const productionRun = this.production.retryContext(taskId, tenantId, input?.version);
    return this._withPublishSlots(tenantId, [{ ...task, shop_ids: [task.shop_id] }], null,
      () => this._queuePublishRetry(task, input, tenantId, requestId, productionRun));
  }

  async _queuePublishRetry(task, input, tenantId, requestId, productionRun) {
    const product = this._publishProduct(task.product_platform, task.product_platform_id, {
      version: input?.version, product_name: task.product_name, cat_id: task.cat_id, cargo_number: task.cargo_number
    });
    const payload = { ...task.payload, ...product, confirmed: task.mode === "live" };
    this._checkMinimumOrder(payload, task.mode);
    if (!payload.existing_draft_id) await publishAssets(payload, this.images);
    this._assertPublishVersion(task.product_platform, task.product_platform_id, product.product_version);
    const latest = this.repository.findPublishTask(task.id, tenantId);
    if (!latest || latest.updated_at !== task.updated_at || latest.status !== task.status) {
      throw Object.assign(new Error("任务状态已更新，请核对原任务。"), { statusCode: 409, code: "ALI1688_NOT_RETRYABLE" });
    }
    const shop = this.sellerShop(task.shop_id, tenantId);
    if (this.repository.sellerSummaries(tenantId).some(s => s.shop_id === shop.id && s.source === "archive")) {
      throw Object.assign(new Error("归档店铺不能重试铺货。"), { statusCode: 409, code: "SELLER_ARCHIVE_ONLY" });
    }
    payload.shop_config = shop.publish_config;
    if (task.mode === "draft") payload.shop_binding ||= shopBinding(shop);
    const reset = this.repository.requeuePublishTask(task.id, tenantId, payload);
    this.images?.retainAssets([...inputRefs(payload).values()], task.id);
    const authSnapshot = getTenantContext() || { tenantId, userId: null };
    this._enqueueShopPublishLane(shop.id, () => runWithTenantContext(authSnapshot, () =>
      this._executeSinglePublishTask(task.id, shop, tenantId, requestId, productionRun)
    ));
    return reset;
  }

  async _executeSinglePublishTask(taskId, shop, tenantId, requestId, productionRun) {
    this.runningJobs.add(taskId);
    let sent = false;
    let returned = false;
    let held = [];
    try {
      const current = this.repository.findPublishTask(taskId, tenantId);
      if (!current) return null;
      held = [...inputRefs(current.payload).values()];
      if (productionRun) this.production.authorize(productionRun);
      const draft = current.mode === "draft";
      const existing = draft && this.repository.production.knownDraft({
        ...current, existing_draft_id: current.payload.existing_draft_id
      }, shop.id, tenantId);
      const assets = existing ? null : await publishAssets(current.payload, this.images);
      this.repository.updatePublishTask(taskId, { status: "running", stage: "connecting" }, tenantId);
      if (draft) {
        await this.drafts.login(current, shop);
        this._assertPublishVersion(current.product_platform, current.product_platform_id, current.payload.product_version);
        if (productionRun) this.production.authorize(productionRun);
        this.repository.updatePublishTask(taskId, { status: "running", stage: "checking_drafts" }, tenantId);
        const match = await this.drafts.inspect(current, shop, existing);
        if (match) {
          const task = this.drafts.record(current, match, "existing");
          this._publish({ resource: "ali1688", action: "publish_updated", ids: [taskId], task_id: taskId,
            shop_id: shop.id, status: task.status }, requestId, tenantId);
          return { paused: false, task };
        }
      } else {
        await this._ensureDaemonReady(shop);
      }
      if (!draft && this.mcpClient.checkLoginStatus) {
        const login = await this.mcpClient.checkLoginStatus(shop);
        const bound = this.sellerShop(shop.id, tenantId);
        if (!login?.is_logged_in || (shop.login_username && shop.login_username !== login.username)
          || shop.login_username !== bound.login_username || shop.mcp_url !== bound.mcp_url) {
          throw Object.assign(new Error("店铺登录失效或账号已变化，请重新核对。"), { code: "LOGIN_REQUIRED" });
        }
      }
      this._assertPublishVersion(current.product_platform, current.product_platform_id, current.payload.product_version);
      if (productionRun) this.production.authorize(productionRun);
      this.repository.updatePublishTask(taskId, { status: "running", stage: "uploading_images" }, tenantId);
      sent = true;
      const res = await this.mcpClient.publishOffer(shop, {
        mode: current.mode,
        ...(draft ? { shop_id: shop.id, expected_username: shop.login_username } : {}),
        task_id: taskId,
        confirm: current.payload.confirmed === true,
        cat_id: current.cat_id,
        cargo_number: current.cargo_number,
        product: current.payload || {}
      }, assets);
      returned = true;

      if (res?.task_id !== taskId) {
        throw Object.assign(new Error("回执不属于当前任务"), { code: "PUBLISH_UNCONFIRMED" });
      }
      const offerId = String(res?.offer_id || res?.offerId || "").trim();
      const draftId = String(res?.draft_id || res?.draftId || "").trim();
      const nextStatus = current.mode === "live" && !draftId && /^[1-9]\d{0,23}$/.test(offerId)
        ? "submitted" : !offerId && /^[1-9]\d{0,23}$/.test(draftId) ? "draft" : "unconfirmed";
      const needsCheck = draft && nextStatus === "draft";
      let updated = this.repository.completePublishTask(taskId, {
        status: nextStatus,
        stage: nextStatus === "submitted" ? "awaiting_seller" : nextStatus === "unconfirmed" ? "unconfirmed" : "completed",
        ...(needsCheck ? { stage: "draft_received", draft_check: draftReceipt("created") } : {}),
        offer_id: offerId,
        draft_id: nextStatus === "draft" ? draftId : "",
        error_code: nextStatus === "unconfirmed" ? "ALI1688_RECEIPT_MISSING" : "",
        error_message: nextStatus === "unconfirmed" ? "未收到可确认的回执，请在店铺后台核对。" : ""
      }, Number(res?.uploaded_images ?? 0), tenantId);
      if (!updated) return null;
      if (needsCheck) updated = await this.drafts.recheck(updated, shop, { connected: true });
      this._publish({
        resource: "ali1688",
        action: "publish_updated",
        ids: [taskId],
        task_id: taskId,
        shop_id: shop.id,
        status: updated.status
      }, requestId, tenantId);
      return { paused: pauseRequired(updated.error_code), task: updated,
        code: updated.error_code, message: updated.error_message };
    } catch (err) {
      const code = String((err && err.code) || "ALI1688_PUBLISH_FAILED");
      const message = String((err && err.message) || "1688 发品失败");
      const isHumanPause = pauseRequired(code);
      const definitelyRejected = isHumanPause || ["PUBLISH_FORM_INVALID", "PUBLISH_INVALID", "ALI1688_MCP_NOT_IMPLEMENTED"].includes(code);
      const uncertain = sent && (returned || err.uncertain || !definitelyRejected);
      const nextStatus = uncertain ? "unconfirmed" : isHumanPause ? "paused_human" : "failed";
      if (isHumanPause) {
        this.repository.updateShopStatus(shop.id, {
          login_status: code === "VERIFICATION_REQUIRED" ? "verification_required" : "login_required"
        }, tenantId);
      }
      this.repository.updatePublishTask(taskId, {
        status: nextStatus,
        stage: nextStatus,
        error_code: code,
        error_message: uncertain ? "请求中断，请先在店铺后台核对结果。" : message
      }, tenantId);
      this._publish({
        resource: "ali1688",
        action: "publish_updated",
        ids: [taskId],
        task_id: taskId,
        shop_id: shop.id,
        status: nextStatus,
        error_code: code
      }, requestId, tenantId);
      return { paused: isHumanPause, code, message };
    } finally {
      this.runningJobs.delete(taskId);
      if (held.length) this.images?.releaseAssets(held, taskId, { keepUntilExpiry: Boolean(productionRun) });
    }
  }

  ingestTrafficSnapshots(input, explicitTenantId, requestId) {
    const tenantId = requireTenantId(explicitTenantId);
    const validShops = new Set(this.repository.listShops(tenantId).map(s => s.id));
    const saved = [];
    for (const snap of input.snapshots) {
      if (!validShops.has(Number(snap.shop_id))) {
        throw Object.assign(new Error(`找不到店铺 #${snap.shop_id}。`), { statusCode: 404, code: "ALI1688_SHOP_NOT_FOUND" });
      }
      saved.push(this.repository.upsertTrafficSnapshot({ ...snap, source: "ingest" }, tenantId));
    }
    this._publish({
      resource: "ali1688",
      action: "traffic_updated",
      ids: saved.map(s => String(s.id)),
      count: saved.length
    }, requestId, tenantId);
    return { count: saved.length, snapshots: saved };
  }

  sellerOffer(shopId, offerId, tenantId) {
    this.sellerShop(shopId, tenantId);
    const item = this.repository.sellerOffer(shopId, offerId, tenantId);
    if (!item) throw Object.assign(new Error("当前快照未收录这款商品。"), { statusCode: 404, code: "SELLER_OFFER_MISSING" });
    return { item };
  }

  publishDelivery(batchId, tenantId) {
    const rows = this.repository.deliveryRows(batchId, tenantId);
    if (!rows.length) throw Object.assign(new Error("找不到铺货批次。"), { statusCode: 404, code: "PUBLISH_BATCH_MISSING" });
    const counts = { total: rows.length, verified: 0, drafts: 0, verified_drafts: 0, failed: 0, pending: 0 };
    const items = rows.map(row => {
      const verified = row.mode === "live" && row.status === "live" && row.stage === "seller_verified"
        && /^[1-9]\d{0,23}$/.test(row.offer_id);
      if (verified) counts.verified++;
      else if (row.status === "draft" && row.draft_id) {
        counts.drafts++;
        if (row.stage === "draft_verified" && row.draft_check?.verified) counts.verified_drafts++;
      }
      else if (row.status === "failed") counts.failed++;
      else counts.pending++;
      const draft_url = row.status === "draft" ? draftUrl(row.draft_id) : null;
      return { ...row, verified, draft_url, url: verified ? `https://detail.1688.com/offer/${row.offer_id}.html` : null };
    });
    return { batch_id: batchId, counts, items };
  }

  async reconcilePublishBatch(batchId, tenantId, requestId, existingDraftId) {
    const receipt = this.publishDelivery(batchId, tenantId);
    const shops = new Set(receipt.items.filter(t => t.status === "submitted" && t.offer_id).map(t => t.shop_id));
    const drafts = receipt.items.filter(t => t.mode === "draft" && ["draft", "unconfirmed"].includes(t.status));
    if (existingDraftId && (receipt.items.length !== 1 || drafts.length !== 1 ||
        (drafts[0].draft_id && drafts[0].draft_id !== existingDraftId))) {
      throw Object.assign(new Error("请核对单店单款草稿批次及原草稿号。"), { statusCode: 409, code: "ALI1688_DRAFT_CONFLICT" });
    }
    const checks = await Promise.all(drafts.map(item => this.drafts.reconcile(item, tenantId, requestId, existingDraftId)));
    for (const shopId of shops) {
      try {
        await this.syncSeller(shopId, tenantId, requestId);
        checks.push({ shop_id: shopId, synced: true });
      } catch (e) {
        checks.push({ shop_id: shopId, synced: false, code: e.code || "SELLER_SYNC_FAILED" });
      }
    }
    return { ...this.publishDelivery(batchId, tenantId), checks };
  }

  sellerOverview(tenantId, includeProduction = false) {
    return { shops: this.repository.sellerSummaries(requireTenantId(tenantId)),
      ...(includeProduction ? { production_runs: this.production.recent(tenantId) } : {}) };
  }

  sellerShop(shopId, tenantId) {
    const shop = this.repository.findShopById(shopId, requireTenantId(tenantId), true);
    if (!shop) throw Object.assign(new Error("找不到该店铺。"), { statusCode: 404, code: "ALI1688_SHOP_NOT_FOUND" });
    return shop;
  }

  sellerOffers(shopId, options, tenantId) {
    this.sellerShop(shopId, tenantId);
    return this.repository.sellerOffers(shopId, options, tenantId);
  }

  async syncSeller(shopId, explicitTenantId, requestId) {
    const tenantId = requireTenantId(explicitTenantId);
    const shop = this.sellerShop(shopId, tenantId);
    const key = tenantId + ":" + shop.id;
    if (this.sellerSyncs.has(key)) return this.sellerSyncs.get(key);
    if (this.repository.sellerSummaries(tenantId).some(x => x.shop_id === shop.id && x.source === "archive")) {
      throw Object.assign(new Error("归档仅供查看，请选择在线店铺。"), { statusCode: 409 });
    }
    const work = (async () => {
      await this._ensureDaemonReady(shop);
      const startedAt = new Date().toISOString();
      const snapshot = await this.sellerFetcher({ shop, mcpClient: this.mcpClient, runtimeDirectory: this.processManager?.runtimeDirectory });
      const current = this.sellerShop(shop.id, tenantId);
      if (shop.login_username !== current.login_username || shop.mcp_url !== current.mcp_url) {
        throw Object.assign(new Error("店铺连接已变化，请重新同步。"), { statusCode: 409 });
      }
      const result = this.repository.saveSellerSnapshot(shop.id, snapshot, { source: "live", startedAt, at: new Date().toISOString() }, tenantId);
      this._publish({ resource: "ali1688", action: "seller_updated", ids: [String(shop.id)] }, requestId, tenantId);
      return result;
    })().finally(() => this.sellerSyncs.delete(key));
    this.sellerSyncs.set(key, work);
    return work;
  }

  async syncShopTraffic(shopId, days = 7, explicitTenantId, requestId) {
    const tenantId = requireTenantId(explicitTenantId);
    const shop = await this._resolveShopOrDefault(shopId, tenantId);
    const safeDays = Math.max(1, Math.min(30, Number(days) || 7));
    await this._ensureDaemonReady(shop);
    let res = null;
    try {
      res = await this.mcpClient.fetchRecentTraffic(shop, { days: safeDays });
    } catch (err) {
      if (err && err.code === "ALI1688_MCP_NOT_IMPLEMENTED" && this.trafficFetcher) {
        res = await this.trafficFetcher.fetchShopTraffic({
          shop,
          days: safeDays,
          mcpClient: this.mcpClient
        });
      } else {
        throw err;
      }
    }
    const list = Array.isArray(res && res.snapshots) ? res.snapshots : [];
    const src = String((res && res.source) || "mcp_sync");
    const saved = list.map(row => this.repository.upsertTrafficSnapshot({ ...row, shop_id: shop.id, source: src }, tenantId));
    this._publish({
      resource: "ali1688",
      action: "traffic_updated",
      ids: [String(shop.id)],
      shop_id: shop.id,
      count: saved.length
    }, requestId, tenantId);
    return {
      shop_id: shop.id,
      count: saved.length,
      items_count: Number((res && res.items_count) || 0),
      source: src,
      snapshots: saved
    };
  }

  getTrafficOverview(options = {}, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const days = Number(options.days) === 30 ? 30 : 7;
    const shopFilter = options.shop_id ? Number(options.shop_id) : null;
    const shops = this.repository.listShops(tenantId);

    const utcToday = new Date();
    const utcTodayStr = new Date(Date.UTC(utcToday.getUTCFullYear(), utcToday.getUTCMonth(), utcToday.getUTCDate())).toISOString().slice(0, 10);
    const fetchWindowStart = new Date(Date.UTC(utcToday.getUTCFullYear(), utcToday.getUTCMonth(), utcToday.getUTCDate() - (days * 2 + 2))).toISOString().slice(0, 10);
    const allSnaps = this.repository.listTrafficSnapshots({ shopId: shopFilter, startDate: fetchWindowStart }, tenantId);

    // Anchor end-date to max(UTC today, latest snapshot date) so Beijing-timezone live snapshots are always included
    let anchorStr = utcTodayStr;
    for (const sn of allSnaps) {
      if (sn.stat_date && sn.stat_date > anchorStr) anchorStr = sn.stat_date;
    }
    const anchorMs = Date.parse(anchorStr + "T00:00:00Z");
    const dateKey = (offsetDays) => new Date(anchorMs - offsetDays * 86400000).toISOString().slice(0, 10);
    const labels = [];
    for (let i = days - 1; i >= 0; i--) labels.push(dateKey(i));
    const prevStart = dateKey(days * 2 - 1);
    const curStart = labels[0];

    const snapsByShop = new Map();
    for (const sn of allSnaps) {
      if (sn.stat_date < prevStart) continue;
      if (!snapsByShop.has(sn.shop_id)) snapsByShop.set(sn.shop_id, []);
      snapsByShop.get(sn.shop_id).push(sn);
    }

    const shopSummaries = [];
    const allItems = [];
    const allFlowSources = new Map();
    const allKeywords = [];
    const allAnomalies = [];
    let liveTodayTotal = null;
    let liveYesterdayTotal = null;
    let primaryPeerBenchmark = null;
    let primaryShopRank = null;
    let latestSyncedAt = "";

    let totalUv = 0, totalPrevUv = 0;
    let totalPv = 0;
    let totalReveal = 0, totalPrevReveal = 0;
    let totalInq = 0, totalOrders = 0, totalPrevOrders = 0;
    let totalGmv = 0, totalPrevGmv = 0;
    let weightedCtrSum = 0;

    const minPrevDays = Math.max(1, Math.floor(days * 0.7));
    const pctDelta = (cur, prev, prevCount) => (prevCount >= minPrevDays && prev > 0 ? Math.round(((cur - prev) / prev) * 1000) / 10 : null);
    let maxPrevDaysCount = 0;

    for (const s of shops) {
      if (shopFilter && s.id !== shopFilter) continue;
      const list = snapsByShop.get(s.id) || [];
      const curList = list.filter(x => x.stat_date >= curStart);
      const prevList = list.filter(x => x.stat_date < curStart);
      if (prevList.length > maxPrevDaysCount) maxPrevDaysCount = prevList.length;
      const byDate = new Map(curList.map(x => [x.stat_date, x]));
      const series = labels.map(dt => Number(byDate.get(dt)?.uv || 0));
      const seriesPv = labels.map(dt => Number(byDate.get(dt)?.pv || 0));
      const seriesReveal = labels.map(dt => Number(byDate.get(dt)?.reveal_cnt || 0));
      const seriesGmv = labels.map(dt => Math.round(Number(byDate.get(dt)?.gmv || 0) * 100) / 100);
      const seriesOrders = labels.map(dt => Number(byDate.get(dt)?.order_count || 0));
      const seriesCtr = labels.map(dt => Number(byDate.get(dt)?.ctr || 0));

      const uv = curList.reduce((a, x) => a + x.uv, 0);
      const prevUv = prevList.reduce((a, x) => a + x.uv, 0);
      const pv = curList.reduce((a, x) => a + x.pv, 0);
      const revealCnt = curList.reduce((a, x) => a + Number(x.reveal_cnt || 0), 0);
      const prevReveal = prevList.reduce((a, x) => a + Number(x.reveal_cnt || 0), 0);
      const inq = curList.reduce((a, x) => a + x.inquiry_count, 0);
      const orders = curList.reduce((a, x) => a + x.order_count, 0);
      const prevOrders = prevList.reduce((a, x) => a + x.order_count, 0);
      const gmv = Math.round(curList.reduce((a, x) => a + x.gmv, 0) * 100) / 100;
      const prevGmv = Math.round(prevList.reduce((a, x) => a + x.gmv, 0) * 100) / 100;
      const ctr = uv > 0
        ? Math.round((curList.reduce((a, x) => a + x.ctr * x.uv, 0) / uv) * 100) / 100
        : (curList.length ? Math.round((curList.reduce((a, x) => a + x.ctr, 0) / curList.length) * 100) / 100 : 0);
      const uvDeltaPct = pctDelta(uv, prevUv, prevList.length);
      const gmvDeltaPct = pctDelta(gmv, prevGmv, prevList.length);

      // Latest snapshot items & rich telemetry per shop
      const latestWithItems = [...curList].reverse().find(x => Array.isArray(x.items) && x.items.length > 0);
      const latestWithMeta = [...curList].reverse().find(x => x.meta && typeof x.meta === "object" && Object.keys(x.meta).length > 0);
      const meta = latestWithMeta ? latestWithMeta.meta : {};

      if (meta.synced_at && meta.synced_at > latestSyncedAt) latestSyncedAt = meta.synced_at;
      if (meta.live_today) {
        if (!liveTodayTotal) liveTodayTotal = { uv: 0, pv: 0, orders: 0, buyers: 0, gmv: 0 };
        liveTodayTotal.uv += Number(meta.live_today.uv || 0);
        liveTodayTotal.pv += Number(meta.live_today.pv || 0);
        liveTodayTotal.orders += Number(meta.live_today.orders || 0);
        liveTodayTotal.buyers += Number(meta.live_today.buyers || 0);
        liveTodayTotal.gmv = Math.round((liveTodayTotal.gmv + Number(meta.live_today.gmv || 0)) * 100) / 100;
      }
      if (meta.live_yesterday) {
        if (!liveYesterdayTotal) liveYesterdayTotal = { uv: 0, pv: 0, orders: 0, buyers: 0, gmv: 0 };
        liveYesterdayTotal.uv += Number(meta.live_yesterday.uv || 0);
        liveYesterdayTotal.pv += Number(meta.live_yesterday.pv || 0);
        liveYesterdayTotal.orders += Number(meta.live_yesterday.orders || 0);
        liveYesterdayTotal.buyers += Number(meta.live_yesterday.buyers || 0);
        liveYesterdayTotal.gmv = Math.round((liveYesterdayTotal.gmv + Number(meta.live_yesterday.gmv || 0)) * 100) / 100;
      }
      if (!primaryPeerBenchmark && meta.peer_benchmark) primaryPeerBenchmark = meta.peer_benchmark;
      if (!primaryShopRank && meta.shop_rank) primaryShopRank = { ...meta.shop_rank, shop_name: s.name };
      if (Array.isArray(meta.flow_sources)) {
        for (const f of meta.flow_sources) {
          const prev = allFlowSources.get(f.name) || { name: f.name, parent: f.parent || "", uv: 0, delta_pct: f.delta_pct ?? null };
          prev.uv += Number(f.uv || 0);
          allFlowSources.set(f.name, prev);
        }
      }
      if (Array.isArray(meta.search_keywords)) {
        for (const kw of meta.search_keywords) {
          allKeywords.push({ ...kw, shop_name: s.name });
        }
      }
      if (Array.isArray(meta.anomalies)) {
        for (const a of meta.anomalies) {
          allAnomalies.push({ ...a, shop_name: s.name });
        }
      }

      const shopItems = (latestWithItems ? latestWithItems.items : []).map((it, idx) => ({
        id: `${s.id}:${it.offer_id || idx}`,
        shop_id: s.id,
        shop_name: s.name,
        template_shop: (s.publish_config && s.publish_config.template_shop) || "",
        accent_color: (s.publish_config && s.publish_config.accent_color) || "#e58352",
        offer_id: String(it.offer_id || ""),
        detail_url: String(it.detail_url || (it.offer_id ? `https://detail.1688.com/offer/${it.offer_id}.html` : "")),
        title: String(it.title || "未命名商品"),
        image_url: String(it.image_url || ""),
        reveal_cnt: Number(it.reveal_cnt || 0),
        uv: Number(it.uv || 0),
        ctr: Number(it.ctr || 0),
        pay_rate: Number(it.pay_rate || 0),
        pay_count: Number(it.pay_count || 0),
        pay_buyers: Number(it.pay_buyers || 0),
        pay_amt: Number(it.pay_amt || 0),
        uv_delta_pct: it.uv_delta_pct !== undefined && it.uv_delta_pct !== null ? Number(it.uv_delta_pct) : null,
        pay_amt_delta_pct: it.pay_amt_delta_pct !== undefined && it.pay_amt_delta_pct !== null ? Number(it.pay_amt_delta_pct) : null
      }));
      const lowCtrCount = shopItems.filter(it => it.ctr > 0 && it.ctr < 2.5).length;
      allItems.push(...shopItems);

      totalUv += uv;
      totalPrevUv += prevUv;
      totalPv += pv;
      totalReveal += revealCnt;
      totalPrevReveal += prevReveal;
      totalInq += inq;
      totalOrders += orders;
      totalPrevOrders += prevOrders;
      totalGmv += gmv;
      totalPrevGmv += prevGmv;
      weightedCtrSum += ctr * uv;

      shopSummaries.push({
        shop_id: s.id,
        name: s.name,
        login_status: s.login_status,
        template_shop: (s.publish_config && s.publish_config.template_shop) || "",
        accent_color: (s.publish_config && s.publish_config.accent_color) || "#e58352",
        has_data: curList.length > 0,
        reveal_cnt: revealCnt,
        uv,
        pv,
        uv_delta_pct: uvDeltaPct,
        gmv_delta_pct: gmvDeltaPct,
        ctr,
        pay_rate: uv > 0 ? Math.round((inq / uv) * 10000) / 100 : 0,
        inquiry_count: inq,
        order_count: orders,
        gmv,
        low_ctr_count: lowCtrCount,
        shop_rank: meta.shop_rank || null,
        series,
        series_uv: series,
        series_pv: seriesPv,
        series_reveal: seriesReveal,
        series_gmv: seriesGmv,
        series_orders: seriesOrders,
        series_ctr: seriesCtr
      });
    }

    // Real 14-day Competitor Launch Calendar & Rising Offers from scraped jobs
    const calLabels = [];
    const calCounts = Object.create(null);
    for (let i = 13; i >= 0; i--) {
      const dk = dateKey(i);
      calLabels.push(dk);
      calCounts[dk] = 0;
    }
    const jobs = this.repository.listRecentSucceededJobs(20, tenantId);
    const seenOffers = new Set();
    const competitorOffers = [];
    for (const j of jobs) {
      const coName = (j.company && j.company.company_name) || j.target_url;
      for (const p of (j.products || [])) {
        const key = String(p.offer_id || p.url || p.title || "");
        if (!key || seenOffers.has(key)) continue;
        seenOffers.add(key);
        const day = publicationDate(p.gmt_create) || "";
        if (calCounts[day] !== undefined) calCounts[day] += 1;
        if (competitorOffers.length < 24) {
          competitorOffers.push({
            offer_id: String(p.offer_id || ""),
            title: String(p.title || "1688 新品"),
            price: String(p.price || ""),
            image_url: String(p.image_url || ""),
            url: String(p.url || ""),
            gmt_create: day,
            booked_count: String(p.booked_count || p.sales_count || ""),
            company_name: String(coName || "")
          });
        }
      }
    }

    const flowSourcesSorted = [...allFlowSources.values()].sort((a, b) => b.uv - a.uv).slice(0, 8);
    const totalSrcUv = flowSourcesSorted.reduce((a, f) => a + f.uv, 0);
    for (const f of flowSourcesSorted) {
      f.share_pct = totalSrcUv > 0 ? Math.round((f.uv / totalSrcUv) * 1000) / 10 : 0;
    }

    return {
      days,
      labels,
      synced_at: latestSyncedAt,
      live_today: liveTodayTotal,
      live_yesterday: liveYesterdayTotal,
      peer_benchmark: primaryPeerBenchmark,
      shop_rank: primaryShopRank,
      flow_sources: flowSourcesSorted,
      search_keywords: allKeywords.sort((a, b) => (b.uv - a.uv) || (b.reveal_cnt - a.reveal_cnt)).slice(0, 12),
      anomalies: allAnomalies.slice(0, 6),
      summary: {
        shop_count: shopSummaries.length,
        has_data: shopSummaries.some(s => s.has_data),
        reveal_cnt: totalReveal,
        reveal_delta_pct: pctDelta(totalReveal, totalPrevReveal, maxPrevDaysCount),
        uv: totalUv,
        uv_delta_pct: pctDelta(totalUv, totalPrevUv, maxPrevDaysCount),
        pv: totalPv,
        avg_pvs: totalUv > 0 ? Math.round((totalPv / totalUv) * 100) / 100 : 0,
        ctr: totalUv > 0 ? Math.round((weightedCtrSum / totalUv) * 100) / 100 : 0,
        pay_rate: totalUv > 0 ? Math.round((totalInq / totalUv) * 10000) / 100 : 0,
        inquiry_count: totalInq,
        order_count: totalOrders,
        orders_delta_pct: pctDelta(totalOrders, totalPrevOrders, maxPrevDaysCount),
        gmv: Math.round(totalGmv * 100) / 100,
        gmv_delta_pct: pctDelta(totalGmv, totalPrevGmv, maxPrevDaysCount),
        avg_order_value: totalOrders > 0 ? Math.round((totalGmv / totalOrders) * 100) / 100 : 0,
        low_ctr_count: allItems.filter(it => it.ctr > 0 && it.ctr < 2.5).length
      },
      shops: shopSummaries.sort((a, b) => b.uv - a.uv),
      items: allItems.sort((a, b) => (b.uv - a.uv) || (b.pay_amt - a.pay_amt)),
      competitor_calendar: calLabels.map(date => ({ date, count: calCounts[date] || 0 })),
      competitor_offers: competitorOffers
    };
  }

  getScrapeJob(jobId, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const job = this.repository.findScrapeJob(jobId, tenantId);
    if (!job) {
      throw Object.assign(new Error("找不到采集任务记录。"), { statusCode: 404, code: "ALI1688_JOB_NOT_FOUND" });
    }
    return job;
  }

  listScrapeJobs(limit = 30, explicitTenantId) {
    return this.repository.listScrapeJobs(limit, explicitTenantId);
  }

  startCompetitorWatch(authService) {
    if (this.watchTimer) return;
    this.watchTimer = setInterval(() => {
      if (this.hasActiveWork()) return;
      this.checkDueCompetitor(authService).catch(() => console.warn("竞对定时检查暂不可用"));
    }, 30000);
    this.watchTimer.unref();
  }

  stopCompetitorWatch() {
    clearInterval(this.watchTimer);
    this.watchTimer = null;
  }

  async checkDueCompetitor(authService, now = Date.now()) {
    const watch = this.repository.watch;
    const due = watch.claim(now);
    if (!due) return null;
    try {
      const tenant = due.tenant_id;
      const ctx = authService.competitorWatchContext(tenant, JSON.parse(due.actor_json));
      const shop = due.shop_id && this.repository.findShopById(due.shop_id, tenant);
      if (!shop || ["verification_required", "login_required"].includes(shop.login_status) ||
          this.repository.sellerSummaries(tenant).some(s => s.shop_id === shop.id && s.source === "archive")) {
        watch.markError(due, "请核对绑定店铺和登录状态");
        return null;
      }
      return await runWithTenantContext(ctx, () => this.runScrapeTemplate(due.template_id,
        { shop_id: due.shop_id, scheduled: true }, tenant, randomUUID()));
    } catch {
      watch.markError(due, "定时检查未启动，请核对授权并重新保存");
      return null;
    }
  }

  listScrapeTemplates(explicitTenantId) {
    return this.repository.listScrapeTemplates(explicitTenantId);
  }

  createScrapeTemplate(input, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const companyUrl = normalize1688CompanyUrl(input.company_url);
    this.validateCompetitorTargets(input.auto_publish_shop_ids, tenantId);
    if (input.shop_id) {
      const shop = this.repository.findShopById(input.shop_id, tenantId, false);
      if (!shop) {
        throw Object.assign(new Error("找不到指定的 1688 店铺账号。"), { statusCode: 404, code: "ALI1688_SHOP_NOT_FOUND" });
      }
    }
    return this.repository.saveCompetitor(null, { ...input, company_url: companyUrl }, tenantId);
  }

  validateCompetitorTargets(ids, tenantId) {
    if (ids?.some(id => !this.repository.findShopById(id, tenantId))) {
      throw Object.assign(new Error("找不到指定的关联店铺。"), { statusCode: 404, code: "ALI1688_SHOP_NOT_FOUND" });
    }
  }

  updateScrapeTemplate(templateId, patch, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const nextPatch = { ...patch };
    this.validateCompetitorTargets(patch.auto_publish_shop_ids, tenantId);
    if (nextPatch.company_url !== undefined) {
      nextPatch.company_url = normalize1688CompanyUrl(nextPatch.company_url);
    }
    if (nextPatch.shop_id) {
      const shop = this.repository.findShopById(nextPatch.shop_id, tenantId, false);
      if (!shop) {
        throw Object.assign(new Error("找不到指定的 1688 店铺账号。"), { statusCode: 404, code: "ALI1688_SHOP_NOT_FOUND" });
      }
    }
    const updated = this.repository.saveCompetitor(templateId, nextPatch, tenantId);
    if (!updated) {
      throw Object.assign(new Error("找不到竞对采集模板。"), { statusCode: 404, code: "ALI1688_TEMPLATE_NOT_FOUND" });
    }
    return updated;
  }

  deleteScrapeTemplate(templateId, explicitTenantId) {
    const deleted = this.repository.deleteScrapeTemplate(templateId, explicitTenantId);
    if (!deleted) {
      throw Object.assign(new Error("找不到竞对采集模板。"), { statusCode: 404, code: "ALI1688_TEMPLATE_NOT_FOUND" });
    }
    return true;
  }

  async runScrapeTemplate(templateId, overrides = {}, explicitTenantId, requestId) {
    const tenantId = requireTenantId(explicitTenantId);
    const tpl = this.repository.findScrapeTemplateById(templateId, tenantId);
    if (!tpl) {
      throw Object.assign(new Error("找不到竞对采集模板。"), { statusCode: 404, code: "ALI1688_TEMPLATE_NOT_FOUND" });
    }
    const shopId = overrides.shop_id !== undefined ? overrides.shop_id : tpl.shop_id;
    const job = await this.startCompanyScrape({
      shop_id: shopId || undefined,
      template_id: tpl.id,
      scheduled: overrides.scheduled === true,
      company_url: tpl.company_url,
      max_pages: tpl.max_pages,
      max_products: tpl.max_products,
      include_details: tpl.include_details,
      detail_limit: tpl.detail_limit,
      ingest_to_pool: tpl.ingest_to_pool
    }, tenantId, requestId);

    const updatedTemplate = this.repository.recordScrapeTemplateRun(tpl.id, {
      last_run_at: new Date().toISOString(),
      last_job_id: job.id,
      last_status: "running",
      incrementRun: true
    }, tenantId);

    return { template: updatedTemplate, job };
  }

  async runScrapeTemplatesBatch(input, explicitTenantId, requestId) {
    const tenantId = requireTenantId(explicitTenantId);
    const ids = Array.isArray(input?.template_ids) ? input.template_ids : [];
    const results = [];
    for (const id of ids) {
      const res = await this.runScrapeTemplate(id, {
        shop_id: input?.shop_id !== undefined ? input.shop_id : undefined
      }, tenantId, requestId);
      results.push(res);
    }
    return { runs: results, jobs: results.map(r => r.job) };
  }

  async startCompanyScrape(input, explicitTenantId, requestId) {
    const tenantId = requireTenantId(explicitTenantId);
    const targetUrl = normalize1688CompanyUrl(input.company_url);
    const shop = await this._resolveShopOrDefault(input.shop_id, tenantId);
    const jobId = `job1688_${randomUUID().replace(/-/g, "")}`;
    const templateId = input.template_id ? Number(input.template_id) : null;
    const job = this.repository.createScrapeJob({
      id: jobId,
      shop_id: shop.id,
      template_id: templateId,
      target_url: targetUrl,
      status: "running",
      progress: { stage: "queued", shop_name: shop.name, template_id: templateId }
    }, tenantId);

    this._publish({
      resource: "ali1688",
      action: "scrape_started",
      ids: [jobId],
      job_id: jobId,
      template_id: templateId,
      target_url: targetUrl,
      shop_id: shop.id
    }, requestId, tenantId);

    const authSnapshot = getTenantContext() || { tenantId, userId: null };
    this.runningJobs.add(jobId);

    setImmediate(() => {
      runWithTenantContext(authSnapshot, () => this._runScrapeJob(jobId, shop, targetUrl, input, tenantId, requestId))
        .catch(() => {})
        .finally(() => {
          this.runningJobs.delete(jobId);
        });
    });

    return job;
  }

  async _runScrapeJob(jobId, shop, targetUrl, input, tenantId, requestId) {
    try {
      this.repository.updateScrapeJob(jobId, {
        progress: { stage: "connecting", shop_name: shop.name }
      }, tenantId);
      await this._ensureDaemonReady(shop);

      this.repository.updateScrapeJob(jobId, {
        progress: { stage: "fetching_page", shop_name: shop.name }
      }, tenantId);
      if (input.scheduled) {
        const tpl = this.repository.findScrapeTemplateById(input.template_id, tenantId);
        if (!tpl?.interval_hours || tpl.company_url !== targetUrl || tpl.shop_id !== shop.id) {
          throw Object.assign(new Error("关注设置已改变，本次检查取消。"), { code: "WATCH_CHANGED" });
        }
        const session = await this.mcpClient.checkLoginStatus(shop);
        if (!session?.is_logged_in || (shop.login_username && session.username !== shop.login_username)) {
          throw Object.assign(new Error("请重新核对采集账号。"), { code: "LOGIN_REQUIRED" });
        }
      }
      const result = await this.mcpClient.scrapeCompany(shop, {
        company_url: targetUrl,
        max_pages: input.max_pages || 2,
        max_products: input.max_products || 40,
        include_details: Boolean(input.include_details),
        detail_limit: input.detail_limit || 5
      });

      const company = (result && result.company) || { shop_url: targetUrl, company_name: targetUrl };
      const seen = new Set();
      const products = (Array.isArray(result?.products) ? result.products : [])
        .filter(item => {
          const key = String(item?.offer_id || "").trim();
          if (!key) return Boolean(item);
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        }).slice(0, input.max_products || 40).map(item => {
          const copy = { ...item, offer_id: String(item.offer_id || "").trim() };
          delete copy.platform_id;
          delete copy.ingest_error;
          return copy;
        });
      const companyRow = this.repository.upsertCompany(company, products.length, tenantId);

      const previous = this.repository.watch.previous(tenantId, companyRow.id);
      let skipped = 0;
      let ingestedCount = 0;
      const ingestEnabled = input.ingest_to_pool !== false && Boolean(this.collection);
      if (ingestEnabled) {
        for (const item of products) {
          if (!item.offer_id) { item.ingest_error = "MISSING_OFFER_ID"; continue; }
          const known = previous(item.offer_id);
          if (known?.platform_id) {
            item.platform_id = known.platform_id;
            skipped++;
            continue;
          }
          try {
            const receipt = await this.collection.collect({
              platform: "1688",
              source_data: toCanonical1688CollectSource(item, company, result && result.fetched_at)
            }, requestId, { sourceChannel: "ali1688_sourcing", insertOnly: true });
            const saved = receipt?.product;
            if (saved?.platform !== "1688" || !saved.platform_id) throw new Error("Invalid collection receipt");
            item.platform_id = String(saved.platform_id);
            item.version = saved.version;
            if (receipt.existing) skipped++; else ingestedCount++;
          } catch (error) {
            item.ingest_error = error.code || "COLLECTION_FAILED";
          }
        }
      }

      const boundedProducts = products;
      const failures = ingestEnabled ? products.length - ingestedCount - skipped : 0;
      const status = failures ? (ingestedCount + skipped ? "partial" : "failed") : "succeeded";
      this.repository.watch.finish(tenantId, companyRow.id, jobId, products, delta => this.repository.updateScrapeJob(jobId, {
        company_id: companyRow.id,
        status,
        progress: {
          stage: "completed",
          pages_visited: Number(result?.stats?.pages_visited || 1),
          ...delta, skipped_count: skipped, scheduled: Boolean(input.scheduled), product_count: boundedProducts.length,
          ingested_count: ingestedCount, failed_count: failures, ingest_enabled: ingestEnabled
        },
        company,
        products: boundedProducts,
        error_code: failures ? "COLLECTION_INCOMPLETE" : "",
        error_message: failures ? "入库成功 " + ingestedCount + " 款，失败 " + failures + " 款" : ""
      }, tenantId));

      this.repository.updateShopStatus(shop.id, { login_status: "online" }, tenantId);
      if (input.template_id) {
        this.repository.recordScrapeTemplateRun(input.template_id, {
          last_job_id: jobId,
          last_status: status,
          last_count: boundedProducts.length
        }, tenantId);
      }
      this._publish({
        resource: "ali1688",
        action: "scrape_completed",
        ids: [jobId],
        job_id: jobId,
        company_id: companyRow.id,
        company_name: companyRow.company_name,
        count: boundedProducts.length,
        ingested_count: ingestedCount
      }, requestId, tenantId);
    } catch (err) {
      const code = String((err && err.code) || "COMPANY_SCRAPE_FAILED");
      const message = String((err && err.message) || "采集公司页面失败");
      const isHumanPause = code === "VERIFICATION_REQUIRED" || code === "LOGIN_REQUIRED";
      const nextJobStatus = isHumanPause ? "paused_human" : "failed";

      if (isHumanPause) {
        this.repository.updateShopStatus(shop.id, {
          login_status: code === "VERIFICATION_REQUIRED" ? "verification_required" : "login_required"
        }, tenantId);
      }

      this.repository.updateScrapeJob(jobId, {
        status: nextJobStatus,
        progress: { stage: isHumanPause ? "paused_human" : "failed" },
        error_code: code,
        error_message: message
      }, tenantId);
      if (input.template_id) {
        this.repository.recordScrapeTemplateRun(input.template_id, {
          last_job_id: jobId,
          last_status: nextJobStatus
        }, tenantId);
      }

      this._publish({
        resource: "ali1688",
        action: isHumanPause ? "scrape_paused" : "scrape_failed",
        ids: [jobId],
        job_id: jobId,
        error_code: code,
        error_message: message
      }, requestId, tenantId);
    }
  }
}

module.exports = {
  Ali1688Service,
  normalize1688CompanyUrl,
  toCanonical1688CollectSource
};
