const { hasScope } = require("../kernel/scopes");
const { appError } = require("../kernel/errors");
const { randomUUID, createHash } = require("node:crypto");
const net = require("node:net");
const { inputRefs, publishAssets } = require("./ali1688-publish-assets");
const { usePopularDraft } = require("./ali1688-native-offer");
const { ListingService } = require("./listing.service");
const { digest: stableDigest, skuIssues } = require("./listing-preview");
const { shopProduct, MatrixService, preview: matrixPreview, approvalRequired } = require("./ali1688-matrix.service");
const { ProductionRunService, draftUrl } = require("./production-run.service");
const { DraftService, shopBinding, draftReceipt, pauseRequired } = require("./ali1688-draft.service");
const { fetchSeller } = require("./ali1688-seller.fetcher");
const { publicationDate } = require("../repositories/competitor-watch.repository");
const { CompetitorFeed, previousDay } = require("./competitor-feed");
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

/** Coordinates 1688 multi-shop browser sessions, company scraping jobs, product pool ingestion, and SSE updates. */
class Ali1688Service {
  constructor(options = {}) {
    this.repository = options.repository;
    if (options.permanentProductsStore) {
      this.feed = new CompetitorFeed(options.permanentProductsStore,options.competitorImageReader);
    }
    this.flow=options.flow || (()=>{});
    if (options.authService && options.repository?.db) {
      const { ShopOperations } = require("./shop-operations");
      this.operations = new ShopOperations(this,options.authService,options.operationsReader);
    }
    this.production = new ProductionRunService(this.repository?.production, this, options.authService);
    this.drafts = new DraftService(this);
    this.listing = new ListingService(this);
    this.matrix = new MatrixService(this, options.authService);
    this.shopClient = options.processManager?.nativeClient || options.shopClient;
    this.sessionChanges = new Set();
    this.statusChecks = new Set();
    this.processManager = options.processManager || null;
    if (this.processManager?.router) this.processManager.router.onDisconnect = shop => {
      this.repository.updateShopStatus(shop.id, { login_status: "offline" }, shop.tenant_id);
      this._publish({ resource: "ali1688", action: "shop_status", shop_id: shop.id, login_status: "offline" }, null, shop.tenant_id);
    };
    this.collection = options.collection || null;
    this.products = options.products || null;
    this.images = options.images;
    this.events = options.events || null;
    this.trafficFetcher = options.trafficFetcher || new Ali1688TrafficFetcher({
      runtimeDirectory: options.processManager ? options.processManager.runtimeDirectory : undefined
    });
    this.runningJobs = new Set();
    this.shopPublishQueues = new Map();
    this.draftLimit = () => options.authService?.getDraftConcurrency?.() ?? 5;
    this.pendingPublishReads = new Map();
    this.sellerFetcher = options.sellerFetcher || fetchSeller;
    this.sellerSyncs = new Map();
    this.openedBrowserShops = new Set();
    this.autoAttr = options.autoAttr || null;
  }

  async autoFillAttributes(input, explicitTenantId, requestId) {
    if (!this.autoAttr || typeof this.autoAttr.autoFill !== "function") {
      throw appError("AI 自动选属性服务未初始化。", 503, "AUTO_ATTR_UNAVAILABLE");
    }
    return this.autoAttr.autoFill(input, explicitTenantId, requestId);
  }

  hasActiveWork() {
    return this.sessionChanges.size > 0 || this.pendingPublishReads.size > 0 || this.shopPublishQueues.size > 0 || this.sellerSyncs.size > 0 || this.listing.modules.pending.size>0
      || this.runningJobs.size > 0 || Boolean(this.processManager && this.processManager.hasActiveWork());
  }

  shopBusy(shop) {
    if (!shop?.id) return false;
    const id = shop.id;
    const tenant = shop.tenant_id;
    if (this.sessionChanges.has(id) || this.shopPublishQueues.has(String(id))) return true;
    if (this.sellerSyncs.has(tenant + ":" + id)) return true;
    if (this.repository?.shopScraping?.(id, tenant)) return true;
    return Boolean(this.processManager?.shopBusy?.(shop));
  }

  _publish(event, requestId, explicitTenantId) {
    if (!this.events || typeof this.events.publish !== "function") return;
    try {
      this.events.publish(event, requestId, explicitTenantId);
    } catch {
      // Delivery state is persisted independently of UI notifications.
    }
  }

  canManageRoutes() {
    const ctx = getTenantContext();
    return !!ctx && (!ctx.apiTokenId || hasScope(ctx.scopes, "ali1688:publish")) &&
      (ctx.role === "admin" || (ctx.role === "owner" && !ctx.isSubAccount));
  }

  shopPollingState(shop) {
    const emptySlot = (defHours) => ({ enabled: false, hours: 0, default_hours: defHours, next_at: null, last_at: null, last_error: "" });
    const result = {
      data: emptySlot(1),
      template: emptySlot(24),
      competitors_count: 0,
      logistics_synced_at: null,
      albums: [],
      paused_sources: []
    };
    const db = this.repository?.db;
    if (!db || !shop?.id || !shop?.tenant_id) return result;
    try {
      const rows = db.prepare(
        "SELECT record_key, data FROM shop_operations WHERE tenant_id = ? AND shop_id = ? AND kind = 'schedule' AND record_key IN ('data', 'template')"
      ).all(shop.tenant_id, shop.id);
      for (const row of rows) {
        const job = JSON.parse(row.data || "{}");
        const hours = Math.max(0, Number(job.hours || 0));
        const slot = row.record_key === "template" ? result.template : result.data;
        slot.enabled = hours > 0 && Boolean(job.next);
        slot.hours = hours;
        slot.next_at = job.next ? new Date(job.next).toISOString() : null;
        slot.last_at = job.last_at || null;
        slot.last_error = String(job.last_error || "");
      }
      const sourceRows = db.prepare(
        "SELECT record_key, data FROM shop_operations WHERE tenant_id = ? AND shop_id = ? AND kind = 'source'"
      ).all(shop.tenant_id, shop.id);
      for (const row of sourceRows) {
        const st = JSON.parse(row.data || "{}");
        if (st.paused) {
          result.paused_sources.push({
            source: String(st.source || row.record_key || ""),
            awaiting_login: Boolean(st.awaiting_login),
            result: String(st.result || "")
          });
        }
      }
      const watchCount = db.prepare(
        "SELECT COUNT(*) AS n FROM ali1688_competitor_watch w JOIN ali1688_scrape_templates t ON t.id = w.template_id AND t.tenant_id = w.tenant_id WHERE w.tenant_id = ? AND t.shop_id = ? AND w.interval_hours > 0"
      ).get(shop.tenant_id, shop.id);
      result.competitors_count = Number(watchCount?.n || 0);
      const logi = this.listing?.modules?.logistics?.(shop);
      if (logi && !logi.stale) {
        result.logistics_synced_at = logi.checked_at || logi.updated_at || null;
        if (Array.isArray(logi.albums)) result.albums = logi.albums;
      }
    } catch {
      // Ignore in partial unit test stubs without full sqlite schema.
    }
    return result;
  }

  publicShop(shop) {
    if (!shop) return shop;
    const can_configure = this.canManageRoutes();
    const router = this.processManager?.router;
    const connected = !!router?.listeners?.has(router.key(shop));
    const connection = !shop.cdp ? "unbound" : connected ? "connected" : shop.login_status === "offline" ? "offline" : "unchecked";
    const polling = this.shopPollingState(shop);
    if (can_configure) return { ...shop, can_configure, connection, polling };
    const { cdp, ...safe } = shop;
    return { ...safe, can_configure, connection, polling, cdp: cdp ? { bound: true } : null };
  }

  configureShopPolling(shopId, input = {}, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const ctx = getTenantContext();
    const shop = this.sellerShop(shopId, tenantId);
    const binding = shopBinding(shop) || "unbound";
    if (!ctx?.userId || !(ctx.apiTokenId || ctx.deviceId)) {
      throw appError("请先登录账号后再配置自动轮询。", 403, "POLLING_ACTOR_REQUIRED");
    }
    if (((input.data_hours ?? 0) > 0 || (input.template_hours ?? 0) > 0) && binding === "unbound") {
      throw appError("请先核验店铺登录账号，再开启自动轮询。", 409, "SHOP_UNBOUND");
    }
    const { ShopRecords } = require("../repositories/shop-operations.repository");
    const store = new ShopRecords(this.repository.db, tenantId, shop.id);
    const actor = JSON.parse(this.repository.production.actor(ctx, binding));
    const saveSlot = (source, hours) => {
      if (hours === undefined) return;
      const h = Math.max(0, Number(hours || 0));
      const prior = store.get("schedule", source) || {};
      store.put("schedule", source, {
        source,
        hours: h,
        next: h > 0 ? Date.now() + h * 3600000 : null,
        last_at: prior.last_at || null,
        last_error: "",
        binding,
        actor
      });
    };
    saveSlot("data", input.data_hours);
    saveSlot("template", input.template_hours);
    const refreshed = this.publicShop(shop);
    return { shop: refreshed, polling: refreshed.polling };
  }

  listShops(explicitTenantId) {
    return this.repository.listShops(explicitTenantId).map(shop => this.publicShop(shop));
  }

  listNewArrivals(query = {}, explicitTenantId) {
    if (!this.feed) throw appError("竞对上新服务未初始化。", 503, "COMPETITOR_FEED_UNAVAILABLE");
    const ctx = getTenantContext();
    const tenantId = explicitTenantId !== undefined && explicitTenantId !== null
      ? Number(explicitTenantId)
      : (ctx ? ctx.tenantId : null);
    if (ctx && tenantId && Number(ctx.tenantId) !== tenantId) {
      throw appError("跨工作区读取被拒绝。", 403, "TENANT_ISOLATION_VIOLATION");
    }
    const canReadOwnProducts = Boolean(
      tenantId && this.repository?.db && (!ctx || !ctx.apiTokenId || hasScope(ctx.scopes, "products:read"))
    );
    const ownProducts = canReadOwnProducts
      ? this.repository.db.prepare(
          "SELECT platform_id, payload_json FROM products WHERE tenant_id = ? ORDER BY updated_at DESC LIMIT 500"
        ).all(tenantId)
      : [];
    return this.feed.list(query, Date.now(), { ownProducts });
  }

  browserRoutes(tenant) {
    return { routes:this.listShops(tenant).map(s=>({ id:shopRouteId(s),shop_id:s.id,shop:s.name,
      config:s.cdp,login_status:s.login_status,connection:s.connection,verified_at:s.verified_at,
      profile:s.cdp && s.can_configure ? "tenant_"+s.tenant_id+"/cdp/"+s.id+"/profile" : undefined })) };
  }

  async browserRoute(id, action, input, explicitTenantId) {
    const tenant=requireTenantId(explicitTenantId);
    const shopId=Number(cdpIdSchema.parse(id).slice(4));
    let shop=this.repository.findShopById(shopId,tenant,true);
    if (!shop) throw Object.assign(new Error("当前工作区没有该 CDP 实例。"),{statusCode:404,code:"CDP_NOT_FOUND"});
    if ((action === "config" || !shop.cdp) && !this.canManageRoutes()) {
      throw Object.assign(new Error("请联系工作区管理员绑定该店浏览器。"), { statusCode: 403, code: "CDP_ADMIN_REQUIRED" });
    }
    const router=this.processManager?.router;
    if (!router) throw Object.assign(new Error("本机浏览器服务未启用。"),{statusCode:503});
    if (shop.has_proxy || shop.remote_config) {
      throw Object.assign(new Error("仅可绑定本机直连店铺，请勿覆盖自定义代理或远端配置。"),{statusCode:409});
    }
    if (action==="config" || !shop.cdp) {
      const config=cdpConfigSchema.parse(action==="config"?input:{ip:"127.0.0.1",port:this._pickFreeCdpPort(shopId)});
      if (this.shopPublishQueues.has(String(shopId)) || this.sellerSyncs.has(tenant+":"+shopId) ||
          this.repository.shopScraping(shopId,tenant) || router.pending.has(router.key(shop)) || await router.endpoint(shop)) {
        throw Object.assign(new Error("请先等待任务结束并关闭该实例再修改配置。"),{statusCode:409,code:"CDP_BUSY"});
      }
      router.release(shop);
      shop=this.repository.saveBrowserRoute(shopId,config,tenant);
    }
    const result={id,shop_id:shop.id,config:this.publicShop(this.repository.findShopById(shopId,tenant)).cdp};
    if (action==="login") {
      this.openedBrowserShops.add(shop.id);
      return {...result,...await router.connect(shop,true),status:"window_ready"};
    }
    return result;
  }

  _pickFreeCdpPort(shopId) {
    const used = new Set();
    try {
      const rows = this.repository?.db?.prepare("SELECT cdp_json FROM ali1688_shops WHERE cdp_json IS NOT NULL AND cdp_json != ''").all() || [];
      for (const r of rows) {
        try {
          const parsed = JSON.parse(r.cdp_json);
          if (parsed?.port) used.add(Number(parsed.port));
        } catch {}
      }
    } catch {}
    let port = 9221 + (Number(shopId) % 5000);
    while (used.has(port) && port < 60000) port += 1;
    return port;
  }

  upsertShop(input, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const existing = this.repository.listShops(tenantId);
    const shopKey = input.shop_key || makeShopSlug(input.name, existing.length + 1);
    const sameKey = this.repository.findShopByKey(shopKey, tenantId, false);
    const finalKey = sameKey && !input.shop_key ? `${shopKey}-${Date.now().toString(36).slice(-4)}` : shopKey;
    return this.publicShop(this.repository.upsertShop({
      shop_key: finalKey,
      name: input.name,
      publish_config: input.publish_config
    }, tenantId));
  }

  updateShopConfig(shopId, publishConfig, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const updated = this.repository.updateShopPublishConfig(shopId, publishConfig, tenantId);
    if (!updated) {
      throw Object.assign(new Error("找不到指定的 1688 店铺配置。"), { statusCode: 404, code: "ALI1688_SHOP_NOT_FOUND" });
    }
    return this.publicShop(updated);
  }

  deleteShop(shopId, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const shop = this.repository.findShopById(shopId, tenantId, true);
    if (!shop) {
      throw Object.assign(new Error("找不到指定的 1688 店铺配置。"), { statusCode: 404, code: "ALI1688_SHOP_NOT_FOUND" });
    }
    if (this.processManager) {
      this.processManager.router?.release(shop);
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
    const created = this.repository.upsertShop({
      shop_key: "default",
      name: "默认 1688 店铺",
    }, tenantId);
    return this.repository.findShopById(created.id, tenantId, true);
  }

  clientFor() {
    return this.shopClient;
  }

  async _ensureBrowserReady(shop, changing=false) {
    if (!changing && this.sessionChanges.has(shop.id)) throw Object.assign(new Error("店铺正在更新登录态。"),{code:"CDP_BUSY",statusCode:409});
    if (this.processManager && await this.processManager.ensureStarted(shop)===false)
      throw Object.assign(new Error("请检查店铺浏览器连接。"),{code:"CDP_NOT_READY",statusCode:409});
  }

  async checkShopStatus(shopId, explicitTenantId, requestId, expectedImportUser=null) {
    const tenantId = requireTenantId(explicitTenantId);
    const shop = await this._resolveShopOrDefault(shopId, tenantId);
    const changing = expectedImportUser !== null;
    if (!changing && this.sessionChanges.has(shop.id))
      throw Object.assign(new Error("店铺正在验态，请稍后再试。"),{statusCode:409,code:"CDP_BUSY"});
    const hold = this.repository.matrix?.publishHold(tenantId, shop.id);
    const check = {shopId:shop.id};
    this.statusChecks.add(check);
    const assertCurrent = () => {
      if (!this.statusChecks.has(check)) throw appError("店铺登录态已更新，请重新检查。",409,"CDP_SESSION_CHANGED");
    };
    try {
      await this._ensureBrowserReady(shop,changing);
      assertCurrent();
      const data = await this.clientFor(shop).checkLoginStatus(shop);
      assertCurrent();
      const current = this.sellerShop(shop.id, tenantId);
      const currentHold = this.repository.matrix?.publishHold(tenantId, shop.id);
      if (hold?.revision !== currentHold?.revision || current.login_username !== shop.login_username ||
          JSON.stringify(current.cdp) !== JSON.stringify(shop.cdp)) {
        throw Object.assign(new Error("检查期间店铺状态已变化，请重新核验。"), { code: currentHold?.code || "LOGIN_REQUIRED" });
      }
      const username = String(data?.username || "").trim();
      if (data?.is_logged_in && (!username || (shop.login_username && shop.login_username !== username) ||
          (changing && expectedImportUser !== username))) {
        throw Object.assign(new Error("浏览器账号与已绑定店铺不符，请切回原账号。"), { code: "LOGIN_REQUIRED" });
      }
      const nextStatus = data?.is_logged_in === true ? "online" : "login_required";
      const updated = this.repository.updateShopStatus(shop.id, {
        login_status: nextStatus,
        verified_at: nextStatus === "online" ? new Date().toISOString() : null,
        login_username: nextStatus === "online" ? username : shop.login_username
      }, tenantId);
      if (data?.is_logged_in === true && updated?.login_status === "online") {
        this.operations?.guard?.verified?.(tenantId, shop.id);
        if (hold) this.repository.matrix.releasePublish(tenantId, shop.id, hold.revision);
        const openedFresh = this.openedBrowserShops.delete(shop.id);
        if (changing || !shop.login_username || openedFresh)
          data.logistics_status = await this.listing.modules.afterLogin(this.sellerShop(shop.id,tenantId));
      }
      assertCurrent();
      this._publish({ resource: "ali1688", action: "shop_status", ids: [String(shop.id)], shop_id: shop.id, login_status: nextStatus }, requestId, tenantId);
      return { shop: this.publicShop(updated), status: data };
    } catch (err) {
      assertCurrent();
      const nextStatus = err.code === "VERIFICATION_REQUIRED"
        ? "verification_required"
        : err.code === "LOGIN_REQUIRED"
          ? "login_required"
          : "offline";
      const updated = this.repository.updateShopStatus(shop.id, { login_status: nextStatus }, tenantId);
      this._publish({ resource: "ali1688", action: "shop_status", ids: [String(shop.id)], shop_id: shop.id, login_status: nextStatus }, requestId, tenantId);
      if (err.code === "VERIFICATION_REQUIRED" || err.code === "LOGIN_REQUIRED") {
        return { shop: this.publicShop(updated), status: { is_logged_in: false, code: err.code, message: err.message } };
      }
      throw err;
    } finally {
      this.statusChecks.delete(check);
    }
  }

  async _changeSession(shopId, cookies, verify, explicitTenantId, requestId) {
    const tenant=requireTenantId(explicitTenantId);
    const ctx=getTenantContext();
    if (ctx?.role !== "admin" && ctx?.features?.allow_1688 !== true)
      throw appError("当前套餐暂未开放 1688 店铺功能。",403,"PLAN_UPGRADE_REQUIRED");
    let shop=this.sellerShop(shopId,tenant);
    if (this.sessionChanges.has(shop.id) || this.shopPublishQueues.has(String(shop.id)) ||
        this.sellerSyncs.has(tenant+":"+shop.id) || this.repository.shopScraping(shop.id,tenant))
      throw Object.assign(new Error("该店有任务进行中，请稍后更新登录态。"),{statusCode:409,code:"CDP_BUSY"});
    if (!this.processManager?.router) throw Object.assign(new Error("未启用本机浏览器。"),{statusCode:503,code:"CDP_NOT_READY"});
    this.sessionChanges.add(shop.id);
    // Revoke outstanding reads even if they finish after this operation releases its lock.
    for (const check of this.statusChecks) if (check.shopId===shop.id) this.statusChecks.delete(check);
    try {
      if (!shop.cdp && !cookies) throw Object.assign(new Error("此店尚未绑定浏览器。"),{statusCode:409,code:"CDP_UNBOUND"});
      if (!shop.cdp) await this.browserRoute("cdp-"+shop.id,"config",
        {ip:"127.0.0.1",port:this._pickFreeCdpPort(shop.id)},tenant);
      shop=this.sellerShop(shop.id,tenant);
      await this.processManager.router.connect(shop,Boolean(cookies));
      const client=this.clientFor(shop);
      const expected = cookies && verify ? await client.verifyCookies(shop,cookies) : null;
      this.repository.updateShopStatus(shop.id,{login_status:"login_required",verified_at:null},tenant);
      await client.updateCookies(shop,cookies);
      if (cookies && verify) {
        const checked=await this.checkShopStatus(shop.id,tenant,requestId,expected);
        if (!checked.status?.is_logged_in) {
          if (checked.status?.code==="LOGIN_REQUIRED") await client.updateCookies(shop,[]);
          throw Object.assign(new Error(checked.status?.message || "未核验本店账号。"),{statusCode:409,code:checked.status?.code || "LOGIN_REQUIRED"});
        }
        return {shop:checked.shop,import_result:{...checked.status,verified:true,imported_count:cookies.length}};
      }
      this._publish({resource:"ali1688",action:"shop_status",ids:[String(shop.id)],shop_id:shop.id,login_status:"login_required"},requestId,tenant);
      return {shop:this.publicShop(this.repository.findShopById(shop.id,tenant)),
        ...(cookies?{import_result:{is_logged_in:false,verified:false}}:{result:{cleared:true}})};
    } finally {
      this.sessionChanges.delete(shop.id);
    }
  }

  resetShopCookies(shopId,tenant,requestId) {
    return this._changeSession(shopId,null,false,tenant,requestId);
  }

  async importShopCookies(shopId,input,tenant,requestId) {
    const meta={tenant_id:tenant,shop_id:shopId,request_id:requestId};
    this.flow("session_check",meta);
    try {
      const cookies=require("./ali1688-cookies").parseShopCookies(input.cookies);
      const result=await this._changeSession(shopId,cookies,input.verify!==false,tenant,requestId);
      this.flow(result.import_result.verified?"session_verified":"session_unverified",meta);
      return result;
    } catch(error) {
      this.flow("session_failed",{...meta,code:error.code});
      throw error;
    }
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

  // Check persisted state inside each lane, including queued batches, approvals and startup recovery.
  _assertShopResumed(shop) {
    const hold = this.repository.matrix?.publishHold(shop.tenant_id, shop.id);
    const status = shop.login_status;
    if (hold || status === "verification_required" || status === "login_required") {
      throw Object.assign(new Error("请先完成该店登录或验证并重新检查账号，再恢复原任务。"), {
        code: hold?.code || (status === "verification_required" ? "VERIFICATION_REQUIRED" : "LOGIN_REQUIRED"),
        statusCode: 409, held: Boolean(hold)
      });
    }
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
      unverified: record?.unverified?.filter(k=>!["process","packed_weight_g"].includes(k)),
      unit: record?.unit,
      ...(record?.sale_terms?{sale_terms:record.sale_terms}:{}),
      process: attrs.some(a=>["处理工艺","工艺"].includes(a.name ?? a.Name) && (a.value ?? a.Value)) ? undefined : record?.process,
      product_version: record?.version,
      listing_json: record?.listing_json || {},
      product_category: record?.product_category || "",
      gallery_image_urls: gallery.map(withoutImageSignature),
      ...(record?.white_image_url?{white_image_url:withoutImageSignature(record.white_image_url)}:{}),
      detail_image_urls: detailImgs.map(withoutImageSignature),
      sku: skus.map(row => ({
        ...row,
        sku_image_url: withoutImageSignature(row.sku_image_url),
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

  async preparePublish(input, explicitTenantId, { production = false, detailed = false } = {}) {
    const tenantId = requireTenantId(explicitTenantId);
    const shops = new Map(this.repository.listShops(tenantId).map(s => [s.id, s]));
    const archived = new Set(this.repository.sellerSummaries(tenantId).filter(s => s.source === "archive").map(s => s.shop_id));
    const rows = [];
    const matrix = input.multi_shop || input.items.some(i => i.shop_terms?.length) || new Set(input.items.flatMap(i => i.shop_ids)).size > 1;
    const shipping = new Map();
    for (const item of input.items) {
      const base = this._publishProduct(item.product_platform, item.product_platform_id, item);
      const assetIssues = [];
      const check = async (list, fn) => {
        try { await fn(); } catch (e) {
          if (!e.statusCode || e.statusCode >= 500) throw e;
          list.push({ code: e.code, message: e.message });
        }
      };
      await check(assetIssues, () => publishAssets(base, this.images));
      for (const shop_id of item.shop_ids) {
        const p = shopProduct(base, item, shop_id);
        const blockers = [...assetIssues], live = [];
        this._assertPublishVersion(item.product_platform, item.product_platform_id, p.product_version);
        await check(live, () => this._checkMinimumOrder(p, "live"));
        if (!p.gallery_image_urls.length) live.push({ code: "NO_MAIN_IMAGE", message: "缺少主图" });
        if ((production || matrix) && !p.cargo_number) blockers.push({code:"NO_CARGO_NUMBER",message:"请补充商品货号"});
        blockers.push(...skuIssues(p.sku));
        if (!p.sku.some(s => Number(s.sku_stock) > 0)) live.push({ code: "NO_STOCK", message: "缺少可售库存" });
        if (p.unverified?.length) live.push({ code: "UNVERIFIED_FACTS", message: "请核实商品资料" });
        const shop = shops.get(shop_id);
        const errors = [...blockers];
        const target = { ...item, cargo_number: p.cargo_number };
        let existing_draft_id;
        if (!shop || archived.has(shop_id)) errors.push({ code: shop ? "SELLER_ARCHIVE_ONLY" : "ALI1688_SHOP_NOT_FOUND",
          message: shop ? "归档店铺只能查看" : "当前工作区找不到目标店铺" });
        else await check(errors, () => {
          this._availablePublishSlot(tenantId, target, shop_id);
          existing_draft_id = item.existing_draft_id;
        });
        const cat_id = p.cat_id || (production ? this.repository.production.shopCategory(shop_id, tenantId)
          : shop?.publish_config?.default_cat_id || "");
        if (shop && !/^[1-9]\d{0,19}$/.test(cat_id)) errors.push({ code: "INVALID_CATEGORY", message: "请核对商品类目或店铺默认类目" });
        if (detailed && existing_draft_id) {
          for (let i=errors.length-1; i>=0; i--) {
            if (["ALI1688_IMAGE_MISSING","IMAGE_INTEGRITY_MISMATCH"].includes(errors[i].code)) errors.splice(i,1);
          }
        }
        if (detailed && !existing_draft_id) {
          if (!p.min_order) errors.push({code:"NO_MIN_ORDER",message:"请填写起订量"});
          if (!p.unit) errors.push({code:"NO_UNIT",message:"请填写销售单位"});
          if (!p.gallery_image_urls.length) errors.push({code:"NO_MAIN_IMAGE",message:"请上传主图"});
        }
        const preview = shop && this.listing.preview(p,shop,cat_id,this.listing.modules.productChoice(shop,item));
        const assembled = preview?.payload || p;
        if (shop && matrix && !shipping.has(shop_id)) {
          const local=this.listing.modules.logistics(shop);
          shipping.set(shop_id,local && !local.stale ? local.freight.filter(f=>f.enabled && !f.removed)
            .map(f=>({id:f.id,name:f.alias || f.name,weight:f.weight})) : []);
        }
        if (preview) errors.push(...preview.blockers);
        if (detailed && !existing_draft_id && preview?.attributeIssues) errors.push(...preview.attributeIssues);
        this.flow("preflight",{tenant_id:tenantId,shop_id,platform_id:item.product_platform_id,version:p.product_version,
          blockers:errors,skus:assembled.sku.length,images:assembled.gallery_image_urls.length});
        rows.push({ shop_id, template_version:preview?.payload.template_version, final_digest:preview?.payload.final_digest,
          ...(detailed ? {category_source:!cat_id ? "missing" : item.cat_id ? "override" : p.cat_id ? "product" : "shop",
            template_id:preview?.payload.template_id,fields:preview?.differences, sku:assembled.sku, attributes:assembled.attributes_json,
            gallery:assembled.gallery_image_urls,details:assembled.detail_image_urls,
            freight_template:preview?.payload.shop_config.freight_template} : {}), shop_name: shop?.name, cdp_id: shop && shopRouteId(shop), login_status: shop?.login_status, cat_id,
          platform: item.product_platform, platform_id: item.product_platform_id, version: p.product_version, existing_draft_id,
          ...(shop && matrixPreview(shop, assembled)),
          listing_modules:assembled.listing_modules,listing_choice:assembled.listing_choice,sale_terms:assembled.sale_terms,
          freight_options:shipping.get(shop_id),
          title: assembled.title, cargo_number: p.cargo_number, min_order: p.min_order, unit: p.unit, unverified: p.unverified,
          main_images: p.gallery_image_urls.length, has_white_image:!!p.white_image_url, detail_images: p.detail_image_urls.length,
          sku_count: p.sku.length, stock: p.sku.length && p.sku.every(s => /^\d+$/.test(String(s.sku_stock)))
            ? p.sku.reduce((sum, s) => sum + Number(s.sku_stock), 0) : null,
          sku_image_count: p.sku.filter(s => s.sku_image_url || s.sku_image_urls?.length).length,
          prices: [...new Set(p.sku.map(s => String(s.sku_price ?? "")))],
          blockers: errors, live_only_blockers: live });
      }
    }
    return { local_only: true, image_storage: this.images?.storageStatus?.() || { mode: "local", label: "仅本机可用" },
      items: detailed && this.images?.resignValue ? this.images.resignValue(rows,tenantId) : rows, can_queue_draft: rows.every(r => !r.blockers.length && !r.existing_draft_id),
      can_queue_live: false, requires_verified_approval:true };
  }

  async _publishResult(batchId, tasks, tenantId, seconds, replayed = false) {
    const finalTasks = list => {
      const linked = new Map(list.filter(t => t.payload.matrix?.approval)
        .map(t => [t.payload.matrix.approval.task_id, t]));
      return list.filter(t => !t.payload.matrix?.approval).map(t => linked.get(t.id) || t);
    };
    const result = { batch_id: batchId, tasks: finalTasks(tasks), ...(replayed ? { replayed: true } : {}) };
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
    return { ...result, tasks: finalTasks(this.repository.publishBatchTasks(batchId, tenantId)), delivery };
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
    const targets = new Set(input.items.flatMap(i => i.shop_ids));
    const multi = input.multi_shop || input.items.some(item => item.shop_terms?.length) || targets.size > 1;
    if (multi) {
      for (const id of targets) {
        if (!this.repository.findShopById(id, tenantId)) throw Object.assign(new Error("找不到目标店铺。"),
          { statusCode: 404, code: "ALI1688_SHOP_NOT_FOUND" });
      }
    }
    if (input.draft_concurrency!==undefined && (!Number.isInteger(input.draft_concurrency) ||
        input.draft_concurrency<1 || input.draft_concurrency>5 ||
        (input.draft_concurrency>1 && (mode!=="draft" || multi || input.items.some(p=>p.existing_draft_id)))))
      throw appError("仅单店新建草稿支持并发，取值为 1 到 5。",400,"DRAFT_CONCURRENCY_INVALID");
    const actor = multi && mode === "draft" && this.matrix.actor(tenantId, false);
    const identity = productionRun ? [tenantId, "production", productionRun.id] : [tenantId, key];
    const batchId = "pub1688_" + (key ? digest(identity) : randomUUID().replace(/-/g, "")).slice(0, 16);
    // Preserve array order. HTTP and CLI construct the same objects in different property orders.
    const signatureParts = [tenantId, key, mode, input.items, !!input.verify_after_submit];
    const signature = key ? stableDigest([...signatureParts, ...(multi ? ["matrix"] : [])]) : undefined;
    if (key) {
      const preparing = this.pendingPublishReads.get(batchId);
      if (preparing) await preparing;
      const prior = this.repository.publishBatchTasks(batchId, tenantId);
      if (prior.length) {
        const legacy = digest([...signatureParts, ...(input.multi_shop ? ["matrix"] : [])]);
        if (prior.some(task => ![signature, legacy].includes(task.payload.request_signature))) {
          throw Object.assign(new Error("请求标识已用于其他发品内容，请核对原批次。"),
            { statusCode: 409, code: "ALI1688_REQUEST_CONFLICT" });
        }
        this.flow("batch_replayed",{tenant_id:tenantId,batch_id:batchId,mode,count:prior.length,request_id:requestId});
        return this._publishResult(batchId, prior, tenantId, input.wait_seconds, true);
      }
    }
    if (multi && mode === "live") throw approvalRequired();
    if (multi && (!key || input.items.some(i => !i.version))) {
      throw Object.assign(new Error("多店任务需要请求号和商品版本。"), { statusCode: 400, code: "MATRIX_VERSION_REQUIRED" });
    }
    const meta={tenant_id:tenantId,batch_id:batchId,request_id:requestId,mode,count:input.items.length};
    this.flow("assemble_batch",meta);
    const tasks = await this._withPublishSlots(tenantId, input.items, key && batchId, () =>
      this._queuePublishBatch(input, mode, batchId, signature, tenantId, requestId, productionRun, actor))
      .catch(err=>{this.flow("queue_failed",{...meta,code:err.code});throw err;});
    return this._publishResult(batchId, tasks, tenantId, input.wait_seconds);
  }

  async _queuePublishBatch(input, mode, batchId, signature, tenantId, requestId, productionRun, matrixActor) {
    // Capture the selected identity before asynchronous image reads, or use the original run's binding.
    const original = new Map(this.repository.listShops(tenantId).map(shop => [shop.id, shop]));
    const bindings = new Map([...original].map(([id, shop]) => [id, shopBinding(shop)]));
    if (productionRun) bindings.set(productionRun.shop_id, JSON.parse(productionRun.actor_json).shop_binding);
    // Read a product's assets once for all target shops. No transaction spans disk I/O.
    const checked = [];
    for (const item of input.items) {
      const platform = String(item.product_platform || "temu").toLowerCase();
      const platformId = String(item.product_platform_id || "").trim();
      const product = this._publishProduct(platform, platformId, item);
      this._checkMinimumOrder(product, mode);
      if (mode === "live") inputRefs(product);
      else if (!item.existing_draft_id) await publishAssets(product, this.images);
      checked.push({ item, platform, platformId, product });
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

    for (const { item, platform, platformId, product: base } of checked) {
      this._assertPublishVersion(platform, platformId, base.product_version);
      for (const sid of item.shop_ids) {
        const product = shopProduct(base, item, sid);
        if (archived.has(Number(sid))) {
          throw Object.assign(new Error("归档店铺只能查看，不能铺货。"), { statusCode: 409, code: "SELLER_ARCHIVE_ONLY" });
        }
        const shop = shopsById.get(Number(sid));
        if (!shop) {
          throw Object.assign(new Error(`找不到目标 1688 店铺 #${sid}。`), { statusCode: 404, code: "ALI1688_SHOP_NOT_FOUND" });
        }
        if (matrixActor) {
          if (!product.cargo_number || !product.sku.length || product.sku.some(row =>
            !/^\d+(\.\d{1,2})?$/.test(String(row.sku_price)) || Number(row.sku_price) <= 0 ||
            !/^\d+$/.test(String(row.sku_stock)) || Number(row.sku_stock) > 2147483647)) {
            throw Object.assign(new Error("请核对完整货号及各规格价格、库存。"), { statusCode:400, code:"INVALID_MATRIX_PRODUCT" });
          }
          if (this.repository.matrix.hasSubmission(tenantId, shop.id, { ...item, cargo_number: product.cargo_number })) {
            throw Object.assign(new Error("请先查看该店原正式任务。"), { statusCode:409, code:"ALI1688_PUBLISH_ACTIVE" });
          }
        }
        if (mode === "live") this.matrix.guardLegacy({ ...item, cargo_number: product.cargo_number, shop_id: shop.id }, tenantId);
        const source = matrixActor ? original.get(shop.id) : shop;
        const cfg = source.publish_config || {};
        this.operations?.guard.publish(tenantId, shop.id, mode, product);
        const catId = String(product.cat_id || (productionRun ? this.repository.production.shopCategory(shop.id,tenantId)
          : cfg.default_cat_id) || "").trim();
        if (!/^[1-9]\d{0,19}$/.test(catId)) throw Object.assign(new Error("请核对商品类目或店铺默认类目"), {
          statusCode:400, code:"INVALID_CATEGORY"
        });
        const cargoNumber = String(product.cargo_number || "").trim();
        const taskId = `pt1688_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
        const {payload,blockers} = this.listing.preview(product,shop,catId,this.listing.modules.productChoice(shop,item));
        if (item.config_versions && item.config_versions[shop.id] !== matrixPreview(shop,payload).config_version)
          throw Object.assign(new Error("店铺或模板已变化，请重新预览。"), {code:"SHOP_VERSION_CONFLICT",statusCode:409});
        const issues = [...blockers,...skuIssues(product.sku)];
        if (issues.length) throw Object.assign(new Error(issues[0].message), {statusCode:409,code:issues[0].code});
        if (item.final_digest && item.final_digest !== payload.final_digest &&
            (!productionRun || bindings.get(shop.id) === payload.shop_binding))
          throw Object.assign(new Error("预览已变化，请重新预检。"), {statusCode:409,code:"PREVIEW_CHANGED"});
        const link = mode === "live" ? this.listing.approved(item,shop,payload) : {};
        if (mode === "live" && pending.some(t=>t.shop_id===shop.id && t.payload.source_draft_id===link.source_draft_id))
          throw Object.assign(new Error("同一草稿不可重复上架。"),{statusCode:409,code:"DUPLICATE_PUBLISH_TARGET"});
        pending.push({
          id: taskId, actor: matrixActor,
          batch_id: batchId,
          shop_id: shop.id,
          product_platform: platform,
          product_platform_id: platformId,
          product_name: payload.title,
          mode,
          cat_id: catId,
          cargo_number: cargoNumber,
          status: "queued",
          stage: "queued",
          payload: {
            ...payload, ...link, operator:getTenantContext()?.userId, request_key:productionRun?.request_key || input.request_key || batchId,
            ...(mode === "draft" ? { existing_draft_id: item.existing_draft_id, shop_binding: bindings.get(shop.id) } : {}),
            ...(matrixActor && { matrix: this.matrix.snapshot(source, payload, input.request_key, matrixActor) }),
            request_signature: signature, confirmed: mode === "live" && input.confirm === true
          }
        });
      }
    }

    // All targets must be valid and committed before a shop lane starts.
    const actor = this._publishActor(productionRun);
    const createdTasks = this.repository.createPublishBatch(pending, tenantId, Boolean(input.request_key), productionRun);
    for (const task of createdTasks) this.images?.retainAssets([...inputRefs(task.payload).values()], task.id);
    for (const task of createdTasks) {
      this.flow("queued",{tenant_id:tenantId,batch_id:batchId,shop_id:task.shop_id,task_id:task.id,mode,
        request_id:requestId,platform_id:task.product_platform_id,version:task.payload.product_version});
      if (!groupedByShop.has(task.shop_id)) groupedByShop.set(task.shop_id, []);
      groupedByShop.get(task.shop_id).push({ task, shop: shopsById.get(task.shop_id) });
    }

    const authSnapshot = getTenantContext() || { tenantId, userId: null };
    for (const [shopId, entries] of groupedByShop.entries()) {
      this._enqueueShopPublishLane(shopId, () => runWithTenantContext(authSnapshot, async () => {
        let shopPausedError = null;
        let submitted = false;
        const run=async entry=>{
          if (shopPausedError) {
            this.flow("paused_human",{tenant_id:tenantId,shop_id:shopId,task_id:entry.task.id,batch_id:batchId,mode,code:shopPausedError.code});
            this.images?.releaseAssets([...inputRefs(entry.task.payload).values()], entry.task.id);
            this.repository.updatePublishTask(entry.task.id, {
              status:"paused_human",stage:"paused_human",error_code:shopPausedError.code,error_message:shopPausedError.message
            },tenantId);
            return;
          }
          const outcome=await this._executeSinglePublishTask(entry.task.id,entry.shop,tenantId,requestId,productionRun,actor);
          if(outcome?.task?.status==="submitted")submitted=true;
          if(outcome?.paused)shopPausedError??=outcome;
        };
        // Keep one shop lane. Each worker gets its own page, task and receipt.
        // Snapshot the admin cap when this batch starts, never during a write.
        const parallel=mode==="draft" && !matrixActor && !productionRun && !input.multi_shop &&
          groupedByShop.size===1 && !input.items.some(p=>p.existing_draft_id || p.shop_terms?.length);
        const width=parallel?Math.min(this.draftLimit(),input.draft_concurrency??5):1;
        let cursor=0;
        const worker=async()=>{
          while(cursor<entries.length)await run(entries[cursor++]);
        };
        const results=await Promise.allSettled(Array.from({length:Math.min(width,entries.length)},worker));
        const failed=results.find(r=>r.status==="rejected");
        if(failed)throw failed.reason;
        if (submitted && !shopPausedError && input.verify_after_submit) {
          // A read failure must never cause a second listing attempt.
          try {
            if (actor) this.production.auth.background1688Context(tenantId,actor,["ali1688:read","ali1688:traffic"],"publish");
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

  _publishActor(run) {
    if (run || !this.production.auth) return;
    return JSON.parse(this.repository.production.actor(getTenantContext()));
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
    this.operations?.guard.publish(tenantId,task.shop_id,task.mode,task.payload);
    if (task.payload.matrix) {
      if (task.payload.product_version !== input.version) throw Object.assign(new Error("请核对原商品版本。"),
        { code: "PRODUCT_VERSION_CONFLICT", statusCode: 409 });
      const actor = this.matrix.actor(tenantId, task.mode === "live");
      const shop = this.sellerShop(task.shop_id, tenantId);
      const payload = structuredClone(task.payload);
      // First binding may be completed after a pause. Never replace a previously selected account.
      payload.shop_binding ||= shopBinding(shop);
      payload.matrix.route ||= this.matrix.snapshot(shop, payload, payload.matrix.request_key, actor).route;
      this.matrix.validateSnapshot({ ...task, payload }, shop);
      this._assertShopResumed(shop);
      if (task.mode === "live" && this.repository.matrix.hasSubmission(tenantId, shop.id, task)) {
        throw Object.assign(new Error("该店已有正式任务，请核对原任务。"), { code: "ALI1688_PUBLISH_ACTIVE", statusCode: 409 });
      }
      payload.matrix.retries = [...(payload.matrix.retries || []), { user: JSON.parse(actor).user, at: new Date().toISOString() }];
      const reset = this.repository.requeuePublishTask(task.id, tenantId, payload, actor);
      this.matrix.schedule(reset, requestId);
      return reset;
    }
    if (task.mode === "live") this.matrix.guardLegacy(task, tenantId);
    const productionRun = this.production.retryContext(taskId, tenantId, input?.version);
    this._assertShopResumed(this.sellerShop(task.shop_id, tenantId));
    return this._withPublishSlots(tenantId, [{ ...task, shop_ids: [task.shop_id] }], null,
      () => this._queuePublishRetry(task, input, tenantId, requestId, productionRun));
  }

  async _queuePublishRetry(task, input, tenantId, requestId, productionRun) {
    const product = this._publishProduct(task.product_platform, task.product_platform_id, {
      version: input?.version, min_order:task.payload.min_order, product_name: task.product_name, cat_id: task.cat_id, cargo_number: task.cargo_number
    });
    const payload = { ...task.payload, ...product, confirmed: task.mode === "live" };
    this._checkMinimumOrder(payload, task.mode);
    if (task.mode === "draft" && !payload.existing_draft_id) await publishAssets(payload, this.images);
    this._assertPublishVersion(task.product_platform, task.product_platform_id, product.product_version);
    const latest = this.repository.findPublishTask(task.id, tenantId);
    if (!latest || latest.updated_at !== task.updated_at || latest.status !== task.status) {
      throw Object.assign(new Error("任务状态已更新，请核对原任务。"), { statusCode: 409, code: "ALI1688_NOT_RETRYABLE" });
    }
    const shop = this.sellerShop(task.shop_id, tenantId);
    if (this.repository.sellerSummaries(tenantId).some(s => s.shop_id === shop.id && s.source === "archive")) {
      throw Object.assign(new Error("归档店铺不能重试铺货。"), { statusCode: 409, code: "SELLER_ARCHIVE_ONLY" });
    }
    if (task.mode === "live") {
      this.listing.current(task,shop);
      this.listing.approved(task,shop,task.payload,task.id);
      Object.assign(payload,task.payload);
    } else {
      const next = this.listing.preview(product,shop,task.cat_id,task.payload.listing_choice);
      if (task.payload.listing_modules && next.payload.final_digest!==task.payload.final_digest)
        throw Object.assign(new Error("模板或商品已变化，请重新预检。"),{code:"PREVIEW_CHANGED",statusCode:409});
      const issue = next.blockers[0] || skuIssues(product.sku)[0];
      if (issue) throw Object.assign(new Error(issue.message),{code:issue.code,statusCode:409});
      Object.assign(payload,next.payload,{shop_binding:task.payload.shop_binding || shopBinding(shop)});
    }
    payload.retries = [...(task.payload.retries || []),{at:new Date().toISOString(),operator:getTenantContext()?.userId,
      previous_stage:task.stage,previous_error:task.error_code,previous_digest:task.payload.final_digest}];
    payload.operator = getTenantContext()?.userId;
    const actor = this._publishActor(productionRun);
    if (task.mode === "draft") payload.shop_binding ||= shopBinding(shop);
    this._assertShopResumed(shop);
    const reset = this.repository.requeuePublishTask(task.id, tenantId, payload);
    this.flow("retry_queued",{tenant_id:tenantId,shop_id:shop.id,task_id:task.id,batch_id:task.batch_id,
      request_id:requestId,mode:task.mode,version:product.product_version,platform_id:task.product_platform_id});
    this.images?.retainAssets([...inputRefs(payload).values()], task.id);
    const authSnapshot = getTenantContext() || { tenantId, userId: null };
    this._enqueueShopPublishLane(shop.id, () => runWithTenantContext(authSnapshot, () =>
      this._executeSinglePublishTask(task.id, shop, tenantId, requestId, productionRun, actor)
    ));
    return reset;
  }

  async _executeSinglePublishTask(taskId, shop, tenantId, requestId, productionRun, actor) {
    this.runningJobs.add(taskId);
    const started=Date.now();
    const progress={stages:{},images:{total:0,cached:0,uploaded:0,items:[]}};
    const log=(stage,meta={})=>{
      const elapsed_ms=Date.now()-started;
      this.flow(stage,{tenant_id:tenantId,shop_id:shop.id,task_id:taskId,request_id:requestId,
        batch_id:current?.batch_id,mode:current?.mode,platform_id:current?.product_platform_id,elapsed_ms,...meta});
      progress.stages[stage]??=elapsed_ms;
      if(stage==="image_plan")progress.images.total=meta.total;
      if(stage==="image_cached" || stage==="image_uploaded"){
        const {cached,uploaded,item_ms}=meta;
        Object.assign(progress.images,{cached,uploaded});
        progress.images.items.push({cached:stage==="image_cached",elapsed_ms:item_ms});
      }
      // A telemetry failure must never turn a saved draft into a retry.
      try { this.repository.savePublishProgress(taskId,tenantId,progress); }
      catch { this.flow("progress_unavailable",{tenant_id:tenantId,task_id:taskId}); }
    };
    let sent = false;
    let returned = false;
    let held = [];
    let current;
    try {
      current = this.repository.findPublishTask(taskId, tenantId);
      log("authorize");
      if (!current) return null;
      held = [...inputRefs(current.payload).values()];
      const authorize = () => {
        if (productionRun) this.production.authorize(productionRun);
        else if (actor) this.production.auth.background1688Context(tenantId,actor,["ali1688:publish"],"publish");
      };
      authorize();
      this._assertShopResumed(this.sellerShop(shop.id, tenantId));
      const draft = current.mode === "draft";
      const matrix = current.payload.matrix;
      if (matrix) this.matrix.validate(current, shop);
      else if (!draft) this.matrix.guardLegacy(current, tenantId);
      const existing = draft && current.payload.existing_draft_id;
      log("assets",{images:current.payload.gallery_image_urls?.length,skus:current.payload.sku?.length});
      const needAssets = draft ? !existing : usePopularDraft(current,current.payload);
      const assets = needAssets ? await publishAssets(current.payload, this.images) : null;
      this.repository.updatePublishTask(taskId, { status: "running", stage: "connecting" }, tenantId);
      this._assertShopResumed(this.sellerShop(shop.id, tenantId));
      log("login_check");
      const session=this.clientFor(shop).createPublishSession?.(shop);
      await this.drafts.login(current, shop, session);
      if (draft) {
        this._assertPublishVersion(current.product_platform, current.product_platform_id, current.payload.product_version);
        authorize();
        if (matrix) this.matrix.validate(current, shop);
        if (existing) {
          this.repository.updatePublishTask(taskId,{status:"running",stage:"reading_draft"},tenantId);
          const match=await this.drafts.inspect(current,shop,existing,session);
          log("existing_draft",{draft_id:existing});
          const task = this.drafts.record(current, match, "existing");
          this._publish({ resource: "ali1688", action: "publish_updated", ids: [taskId], task_id: taskId,
            shop_id: shop.id, status: task.status }, requestId, tenantId);
          return { paused: false, task };
        }
      } else if (matrix) {
        const check = await this.drafts.inspect(current, shop, matrix.approval.draft_id, session);
        if (!check || check.differences.length || check.missing.length) throw approvalRequired();
      }
      const reauthorize = () => {
        this._assertPublishVersion(current.product_platform, current.product_platform_id, current.payload.product_version);
        authorize();
        const target = this.sellerShop(shop.id, tenantId);
        this._assertShopResumed(target);
        if (shopBinding(target) !== shopBinding(shop) || JSON.stringify(target.cdp) !== JSON.stringify(shop.cdp)) throw Object.assign(new Error("店铺连接已更换，请重新核验。"), {code:"LOGIN_REQUIRED"});
        if (matrix) this.matrix.validate(current, shop);
        else {
          if (!draft || current.payload.product_version && current.payload.shop_binding) this.listing.current(current, target);
          if (!draft) {
            this.matrix.guardLegacy(current, tenantId);
            const link = this.listing.approved(current, target, current.payload, current.id);
            if (!link.source_draft_id || current.payload.source_draft_id !== link.source_draft_id ||
                current.payload.source_draft_task_id !== link.source_draft_task_id) throw approvalRequired();
          }
        }
        if (!draft && current.payload.confirmed !== true) throw approvalRequired();
        this.operations?.guard.publish(tenantId, shop.id, current.mode, current.payload);
      };
      reauthorize();
      // reauthorize() binds to the current local template snapshot. Only login
      // and an explicit sync refresh external logistics and category data.
      this.repository.updatePublishTask(taskId, { status: "running", stage: "uploading_images" }, tenantId);
      sent = true;
      log("submit_start");
      const res = await this.clientFor(shop).publishOffer(shop, {
        mode: current.mode,
        shop_id: shop.id, expected_username:shop.login_username,
        ...(!draft ? {draft_id: matrix?.approval?.draft_id ?? current.payload.source_draft_id} : {}),
        task_id: taskId,
        confirm: current.payload.confirmed === true,
        cat_id: current.cat_id,
        cargo_number: current.cargo_number,
        product: current.payload || {}
      }, assets, reauthorize, log, session);
      returned = true;

      if (res?.task_id !== taskId || (res.shop_id != null && res.shop_id !== shop.id)) {
        throw Object.assign(new Error("回执不属于当前任务"), { code: "PUBLISH_UNCONFIRMED" });
      }
      const offerId = String(res?.offer_id || res?.offerId || "").trim();
      const draftId = String(res?.draft_id || res?.draftId || "").trim();
      const nextStatus = current.mode === "live" && !draftId && /^[1-9]\d{0,23}$/.test(offerId)
        ? "submitted" : draft && !offerId && /^[1-9]\d{0,23}$/.test(draftId) ? "draft" : "unconfirmed";
      const needsCheck = draft && nextStatus === "draft";
      log(nextStatus==="unconfirmed"?"receipt_missing":"receipt",{draft_id:draftId,images:res?.uploaded_images});
      let updated = this.repository.completePublishTask(taskId, {
        status: nextStatus,
        stage: nextStatus === "submitted" ? "awaiting_seller" : nextStatus === "unconfirmed" ? "unconfirmed" : "completed",
        ...(needsCheck ? { stage: "draft_received", draft_check: draftReceipt("created") } : {}),
        offer_id: nextStatus === "submitted" ? offerId : "",
        draft_id: nextStatus === "draft" ? draftId : "",
        error_code: nextStatus === "unconfirmed" ? "ALI1688_RECEIPT_MISSING" : "",
        error_message: nextStatus === "unconfirmed" ? "未收到可确认的回执，请在店铺后台核对。" : ""
      }, Number(res?.uploaded_images ?? 0), tenantId);
      if (!updated) return null;
      if (needsCheck) {
        updated = await this.drafts.recheck(updated, shop, { connected: true, session });
        log("check_finished",{missing:updated.draft_check?.missing?.length,differences:updated.draft_check?.differences?.length});
        this.repository.matrix?.holdPublish(tenantId, shop.id, updated.error_code);
      }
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
      const definitelyRejected = isHumanPause || ["PUBLISH_FORM_INVALID", "PUBLISH_INVALID"].includes(code);
      const interrupted = !sent && ["DRAFT_CHECK_INCOMPLETE", "DRAFT_CHECK_UNAVAILABLE"].includes(code)
        && current?.mode === "draft" && current.payload.matrix;
      const uncertain = interrupted || (sent && (returned || err.uncertain || !definitelyRejected));
      const nextStatus = uncertain ? "unconfirmed" : isHumanPause ? "paused_human" : "failed";
      log(nextStatus,{code});
      if (isHumanPause) {
        if (!err.held) this.repository.matrix?.holdPublish(tenantId, shop.id, code);
        const login_status = code === "VERIFICATION_REQUIRED" ? "verification_required" :
          code === "LOGIN_REQUIRED" ? "login_required" : "offline";
        this.repository.updateShopStatus(shop.id, { login_status }, tenantId);
        this._publish({ resource: "ali1688", action: "shop_status", shop_id: shop.id, login_status }, requestId, tenantId);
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

  publishDelivery(batchId, tenantId, shopId) {
    const history = this.repository.deliveryRows(batchId, tenantId).filter(row => shopId == null || row.shop_id === Number(shopId));
    const promoted = new Map(history.filter(r => r.matrix?.approval).map(r => [r.matrix.approval.task_id, r]));
    const rows = history.filter(r => !r.matrix?.approval).map(r => promoted.has(r.task_id) ?
      { ...promoted.get(r.task_id), source_task_id: r.task_id, source_draft_id: r.draft_id } : r);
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
    const shops = [...new Set(items.map(row => row.shop_id))].map(shop_id => {
      const group = items.filter(row => row.shop_id === shop_id);
      return { shop_id, total: group.length, verified: group.filter(r => r.verified).length,
        drafts: group.filter(r => r.status === "draft" && r.draft_id).length };
    });
    return { batch_id: batchId, counts, items, shops };
  }

  async reconcilePublishBatch(batchId, tenantId, requestId, existingDraftId, onlyShop) {
    const receipt = this.publishDelivery(batchId, tenantId, onlyShop);
    const shops = new Set(receipt.items.filter(t => (t.status === "submitted" || t.stage === "manual_pending") && t.offer_id).map(t => t.shop_id));
    const unresolved = receipt.items.filter(t => t.mode === "live" && t.status === "unconfirmed" && t.stage !== "manual_pending");
    const drafts = receipt.items.filter(t => t.mode === "draft" && ["draft", "unconfirmed"].includes(t.status));
    if (existingDraftId && (receipt.items.length !== 1 || drafts.length !== 1 ||
        (drafts[0].draft_id && drafts[0].draft_id !== existingDraftId))) {
      throw Object.assign(new Error("请核对单店单款草稿批次及原草稿号。"), { statusCode: 409, code: "ALI1688_DRAFT_CONFLICT" });
    }
    const checks = await Promise.all(drafts.map(item => this.drafts.reconcile(item, tenantId, requestId, existingDraftId)));
    for (const task of unresolved) checks.push({task_id:task.task_id,shop_id:task.shop_id,synced:false,code:"MANUAL_RECEIPT_REQUIRED"});
    await Promise.all([...shops].map(async shopId => {
      try {
        await this.syncSeller(shopId, tenantId, requestId);
        checks.push({ shop_id: shopId, synced: true });
      } catch (e) {
        checks.push({ shop_id: shopId, synced: false, code: e.code || "SELLER_SYNC_FAILED" });
      }
    }));
    return { ...this.publishDelivery(batchId, tenantId, onlyShop), checks };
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
    const finish = this.operations?.guard.start(tenantId,shop.id,"seller");
    const work = (async () => {
      await this._ensureBrowserReady(shop);
      if (shop.cdp && !shop.login_username) throw Object.assign(new Error("请先核验本店账号。"), { statusCode:409, code:"LOGIN_REQUIRED" });
      const startedAt = new Date().toISOString();
      const snapshot = await this.sellerFetcher({ shop, shopClient: this.clientFor(shop), runtimeDirectory: this.processManager?.runtimeDirectory });
      const current = this.sellerShop(shop.id, tenantId);
      if (shop.login_username !== current.login_username || JSON.stringify(shop.cdp) !== JSON.stringify(current.cdp)) {
        throw Object.assign(new Error("店铺连接已变化，请重新同步。"), { statusCode: 409 });
      }
      const result = this.repository.saveSellerSnapshot(shop.id, snapshot, { source: "live", startedAt, at: new Date().toISOString(), binding: shopBinding(shop) }, tenantId);
      this._publish({ resource: "ali1688", action: "seller_updated", ids: [String(shop.id)] }, requestId, tenantId);
      return result;
    })().then(result => {
      finish?.(null,{rows:result.updated});
      return result;
    },error=>{finish?.(error);throw error;}).finally(() => this.sellerSyncs.delete(key));
    this.sellerSyncs.set(key, work);
    return work;
  }

  async _verifyCollectionAccount(shop) {
    const status = await this.clientFor(shop).checkLoginStatus(shop);
    const current = this.sellerShop(shop.id, shop.tenant_id);
    if (!shop.login_username || !status?.is_logged_in || status.username !== shop.login_username ||
        current.login_username !== shop.login_username || JSON.stringify(current.cdp) !== JSON.stringify(shop.cdp)) {
      this.repository.updateShopStatus(shop.id, { login_status: "login_required" }, shop.tenant_id);
      throw Object.assign(new Error("采集账号与目标店不符，请核验原账号。"), { statusCode: 409, code: "LOGIN_REQUIRED" });
    }
  }

  async syncShopTraffic(shopId, days = 7, explicitTenantId, requestId) {
    const tenantId = requireTenantId(explicitTenantId);
    const shop = await this._resolveShopOrDefault(shopId, tenantId);
    const finish=this.operations?.guard.start(tenantId,shop.id,"traffic");
    try {
      const result=await this._syncTraffic(shop,days,tenantId,requestId);
      finish?.(null,{rows:result.count});
      return result;
    } catch(error) { finish?.(error); throw error; }
  }

  async _syncTraffic(shop,days,tenantId,requestId) {
    const safeDays = Math.max(1, Math.min(30, Number(days) || 7));
    await this._ensureBrowserReady(shop);
    if (shop.cdp) await this._verifyCollectionAccount(shop);
    const client = this.clientFor(shop);
    const res = await this.trafficFetcher.fetchShopTraffic({shop,days:safeDays,shopClient:client});
    if (shop.cdp) await this._verifyCollectionAccount(shop);
    const bound=this.sellerShop(shop.id,tenantId);
    if (shop.login_username!==bound.login_username || JSON.stringify(shop.cdp)!==JSON.stringify(bound.cdp))
      throw Object.assign(new Error("店铺绑定已变化。"),{code:"SESSION_CHANGED",statusCode:409});
    const list = Array.isArray(res && res.snapshots) ? res.snapshots : [];
    this.operations?.traffic(tenantId,shop.id,list);
    const src = String((res && res.source) || "cdp_sync");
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

  getOperationsOverview(options = {}, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const days = Number(options.days) === 30 ? 30 : 7;
    const shopId = options.shop_id ? Number(options.shop_id) : null;
    const allTraffic = this.getTrafficOverview({ days, shop_id: null }, tenantId);
    const sellerRows = this.repository.sellerSummaries(tenantId);
    const sellerByShop = new Map(sellerRows.map(s => [s.shop_id, s]));
    const offerStats = this.repository.sellerOfferStats(tenantId);
    const numVal = (groups, key) => {
      const v = groups?.[key]?.value;
      return typeof v === "number" && Number.isFinite(v) ? v : null;
    };

    const totalTodo = { shipping: 0, urgent: 0, urged: 0, unpaid: 0, receiving: 0, refunds: 0, low_stock: 0, live_offers: 0, suggestions_count: 0 };
    const shops = (allTraffic.shops || []).map(sh => {
      const sl = sellerByShop.get(sh.shop_id) || null;
      const st = offerStats.get(sh.shop_id) || { live_offers: 0, low_stock: 0, suggestions_count: 0 };
      const g = sl?.groups || {};
      const todo = {
        shipping: numVal(g, "shipping"),
        urgent: numVal(g, "urgent"),
        urged: numVal(g, "urged"),
        unpaid: numVal(g, "unpaid"),
        receiving: numVal(g, "receiving"),
        refunds: numVal(g, "refunds"),
        low_stock: st.low_stock,
        live_offers: st.live_offers,
        suggestions_count: st.suggestions_count
      };
      for (const k of Object.keys(totalTodo)) {
        if (typeof todo[k] === "number") totalTodo[k] += todo[k];
      }
      return {
        ...sh,
        seller_synced_at: sl?.synced_at || "",
        seller_source: sl?.source || "",
        todo,
        day_totals: g.day?.value || null,
        hourly: g.hour?.value || null
      };
    });

    const activeShopId = shopId && shops.some(s => s.shop_id === shopId)
      ? shopId
      : (shops[0]?.shop_id || null);

    let cockpit = null;
    if (activeShopId) {
      const shopTraffic = shopId
        ? this.getTrafficOverview({ days, shop_id: activeShopId }, tenantId)
        : (shops.length === 1 ? allTraffic : this.getTrafficOverview({ days, shop_id: activeShopId }, tenantId));
      const shopRow = shops.find(s => s.shop_id === activeShopId) || null;
      let sellerDiagOffers = [];
      try {
        sellerDiagOffers = (this.repository.sellerOffers(activeShopId, { filter: "suggestions", page: 1, query: "" }, tenantId)?.items || []).slice(0, 12);
      } catch {}
      const shopItems = shopTraffic.items || [];
      const payRank = [...shopItems].sort((a, b) => (b.pay_amt - a.pay_amt) || (b.pay_count - a.pay_count)).slice(0, 8);
      const newBuyerRank = [...shopItems].sort((a, b) => (b.pay_buyers - a.pay_buyers) || (b.uv - a.uv)).slice(0, 8);
      const peer = shopTraffic.peer_benchmark || null;
      const insights = [];
      if (Number(shopRow?.todo?.urgent || 0) > 0) insights.push(`有 ${shopRow.todo.urgent} 笔即将超时发货订单，请优先履约。`);
      if (Number(shopRow?.todo?.low_stock || 0) > 0) insights.push(`有 ${shopRow.todo.low_stock} 款商品库存偏低，建议及时补库存。`);
      if (peer?.click_rate?.my != null && peer?.click_rate?.peer != null) {
        if (Number(peer.click_rate.my) < Number(peer.click_rate.peer)) {
          insights.push(`本店点击率 ${peer.click_rate.my}% 低于同行均值 ${peer.click_rate.peer}%，建议用「批量换场景」优化主图首图。`);
        } else {
          insights.push(`本店点击率 ${peer.click_rate.my}% 优于同行均值 ${peer.click_rate.peer}%，主图吸引力不错，可重点拉升展现。`);
        }
      }
      if (peer?.pay_rate?.my != null && peer?.pay_rate?.peer != null && Number(peer.pay_rate.my) < Number(peer.pay_rate.peer)) {
        insights.push(`支付转化率 ${peer.pay_rate.my}% 低于同行 ${peer.pay_rate.peer}%，建议核对 SKU 阶梯价、起订量与详情图。`);
      }
      if (payRank[0]?.pay_amt > 0) {
        insights.push(`主力爆款「${payRank[0].title.slice(0, 18)}」成交 ¥${payRank[0].pay_amt}，可送入「爆款衍生」做同元素新款。`);
      }
      cockpit = {
        shop: shopRow,
        todo: shopRow?.todo || null,
        sycm: {
          synced_at: shopTraffic.synced_at || "",
          live_today: shopTraffic.live_today || null,
          live_yesterday: shopTraffic.live_yesterday || null,
          peer_benchmark: peer,
          shop_rank: shopTraffic.shop_rank || null,
          summary: shopTraffic.summary || null,
          labels: shopTraffic.labels || [],
          flow_sources: shopTraffic.flow_sources || [],
          search_keywords: shopTraffic.search_keywords || [],
          pay_rank: payRank,
          new_buyer_rank: newBuyerRank,
          anomalies: shopTraffic.anomalies || [],
          day_totals: shopRow?.day_totals || null,
          hourly: shopRow?.hourly || null,
          ads: {
            status: "pending_capture",
            spend: null,
            impressions: null,
            clicks: null,
            roi: null,
            note: "1688 数字营销（全站推/精准获客）抓包接入后自动展示"
          },
          insights
        },
        items: shopItems.slice(0, 20),
        seller_suggestions: sellerDiagOffers
      };
    }

    return {
      mode: shopId ? "shop" : "all",
      days,
      labels: allTraffic.labels,
      synced_at: allTraffic.synced_at || "",
      summary: {
        ...allTraffic.summary,
        todo: totalTodo
      },
      shops,
      items: (allTraffic.items || []).slice(0, 30),
      cockpit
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
    this.repository.watch.startup();
    const check = () => {
      this.checkDueCompetitor(authService).catch(() => console.warn("竞对定时检查暂不可用"));
    };
    check();
    const tickMs = Math.max(5000, Math.min(30000, Number(process.env.STARSPACE_COMPETITOR_WATCH_TICK_MS) || 30000));
    this.watchTimer = setInterval(() => {
      check();
      this.operations?.tick().catch(() => console.warn("店铺同步暂不可用"));
    }, tickMs);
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
      const actor=JSON.parse(due.actor_json);
      const ctx = this.operations?.watchContext(due,actor) || authService.competitorWatchContext(tenant, actor);
      const shop = due.shop_id && this.repository.findShopById(due.shop_id, tenant);
      if (!shop || ["verification_required", "login_required"].includes(shop.login_status) ||
          this.repository.sellerSummaries(tenant).some(s => s.shop_id === shop.id && s.source === "archive")) {
        watch.markError(due, "请核对绑定店铺和登录状态");
        return null;
      }
      if (this.shopBusy(shop)) {
        watch.defer(due, 60000, "该店浏览器正忙，一分钟后再试");
        return null;
      }
      return await runWithTenantContext(ctx, () => this.runScrapeTemplate(due.template_id,
        { shop_id: due.shop_id, scheduled: true }, tenant, randomUUID()));
    } catch (e) {
      const code = String(e.code || "");
      const message = String(e.message || e.code || "定时检查失败").slice(0, 160);
      const transient = code === "CDP_NOT_READY" || code === "CDP_PORT_BUSY" || code === "CDP_CHROME_MISSING";
      if (transient) watch.defer(due, 60000, message);
      else watch.markError(due, message);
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
    const options=input.share_new ? {interval_hours:3,max_products:40,...input,max_pages:1,include_details:false,ingest_to_pool:false} : input;
    return this.repository.saveCompetitor(null, { ...options, company_url: companyUrl }, tenantId);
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
      share_new: tpl.share_new,
      template_id: tpl.id,
      scheduled: overrides.scheduled === true,
      company_url: tpl.company_url,
      max_pages: tpl.share_new ? 1 : tpl.max_pages,
      max_products: tpl.max_products,
      include_details: tpl.share_new ? false : tpl.include_details,
      detail_limit: tpl.detail_limit,
      ingest_to_pool: tpl.share_new ? false : tpl.ingest_to_pool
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
    const finish=this.operations?.guard.start(tenantId,shop.id,"competitors");
    const jobId = `job1688_${randomUUID().replace(/-/g, "")}`;
    const templateId = input.template_id ? Number(input.template_id) : null;
    let job;
    try {
      job = this.repository.createScrapeJob({
      id: jobId,
      shop_id: shop.id,
      template_id: templateId,
      target_url: targetUrl,
      status: "running",
      progress: { stage: "queued", shop_name: shop.name, template_id: templateId }
      }, tenantId);
    } catch (error) {
      finish?.(error);
      throw error;
    }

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
      runWithTenantContext(authSnapshot, () => this._runScrapeJob(jobId, shop, targetUrl, input, tenantId, requestId, finish))
        .catch(error => finish?.(error))
        .finally(() => {
          this.runningJobs.delete(jobId);
        });
    });

    return job;
  }

  async _runScrapeJob(jobId, shop, targetUrl, input, tenantId, requestId, finish) {
    try {
      this.repository.updateScrapeJob(jobId, {
        progress: { stage: "connecting", shop_name: shop.name }
      }, tenantId);
      await this._ensureBrowserReady(shop);

      this.repository.updateScrapeJob(jobId, {
        progress: { stage: "fetching_page", shop_name: shop.name }
      }, tenantId);
      if (shop.cdp) await this._verifyCollectionAccount(shop);
      const checkTemplate = () => {
        if (!input.scheduled && !input.share_new && !this.operations?.isWatch(tenantId,shop.id,input.template_id)) return;
        const tpl = this.repository.findScrapeTemplateById(input.template_id, tenantId);
        if (!tpl || (input.share_new && !tpl.share_new) || (input.scheduled && !tpl.interval_hours) || tpl.company_url !== targetUrl || ((input.scheduled || tpl.shop_id) && tpl.shop_id !== shop.id) || (this.operations?.isWatch(tenantId,shop.id,tpl.id) && tpl.ingest_to_pool)) {
          throw Object.assign(new Error("关注设置已改变，本次检查取消。"), { code: "WATCH_CHANGED" });
        }
      };
      checkTemplate();
      const result = await this.clientFor(shop).scrapeCompany(shop, {
        company_url: targetUrl,
        ...(input.share_new && {recent_since:previousDay()}),
        max_pages: input.share_new ? 1 : (input.max_pages || 1),
        max_products: input.max_products || 40,
        include_details: Boolean(input.include_details),
        detail_limit: input.detail_limit || 5
      });

      if (shop.cdp) await this._verifyCollectionAccount(shop);
      const company = (result && result.company) || { shop_url: targetUrl, company_name: targetUrl };
      const seen = new Set();
      let products = (Array.isArray(result?.products) ? result.products : [])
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
      let feed;
      if (this.feed && (input.share_new || result?.stats?.source==="shop_json" || result?.stats?.source==="visible_cards")) {
        checkTemplate();
        const feedTarget = company.shop_url && !/^https:\/\/detail\.1688\.com\//i.test(company.shop_url)
          ? company.shop_url
          : targetUrl;
        const merged=await this.feed.merge(feedTarget,company.company_name,products,checkTemplate);
        feed=merged.stats;
        if (input.share_new) products=merged.list;
      }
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
          ...(feed && {feed}),
          pages_visited: Number(result?.stats?.pages_visited || 1),
          ...delta, skipped_count: skipped, scheduled: Boolean(input.scheduled), product_count: boundedProducts.length,
          ingested_count: ingestedCount, failed_count: failures, ingest_enabled: ingestEnabled
        },
        company,
        products: boundedProducts,
        error_code: failures ? "COLLECTION_INCOMPLETE" : "",
        error_message: failures ? "入库成功 " + ingestedCount + " 款，失败 " + failures + " 款" : ""
      }, tenantId));

      this.operations?.competitor(tenantId,shop.id,input.template_id,companyRow.id,products);
      finish?.(null,{rows:products.length,pages:result?.stats?.pages_visited || null});
      this.repository.updateShopStatus(shop.id, { login_status: "online" }, tenantId);
      if (input.template_id) {
        this.repository.recordScrapeTemplateRun(input.template_id, {
          last_job_id: jobId,
          last_status: status,
          last_count: boundedProducts.length
        }, tenantId);
        // Cache resolved real shop URL on templates created from a detail.1688.com/offer/ link
        // so subsequent hourly polls skip redundant offer-page resolution.
        if (/^https:\/\/detail\.1688\.com\/offer\//i.test(targetUrl) &&
            company.shop_url && /^https:\/\/[\w.-]+\.1688\.com\//i.test(company.shop_url) &&
            !/^https:\/\/detail\.1688\.com\//i.test(company.shop_url)) {
          try {
            this.repository.updateScrapeTemplate(input.template_id, {
              company_url: normalize1688CompanyUrl(company.shop_url)
            }, tenantId);
          } catch {}
        }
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
      finish?.(err);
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
