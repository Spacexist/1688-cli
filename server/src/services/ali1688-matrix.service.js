const { createHash, randomUUID } = require("node:crypto");
const { requireAuthContext, runWithTenantContext } = require("../db/tenant-context");
const { appError } = require("../kernel/errors");
const { productImageRefs } = require("../storage/image-metadata");
const { shopBinding } = require("./ali1688-draft.service");
const { skuIssues } = require("./listing-preview");

const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const configVersion = shop => {
  const { album_used, accent_color, ...settings } = shop.publish_config;
  return digest(settings);
};
const routeVersion = shop => shop.cdp && digest([shop.tenant_id, shop.id, shop.mcp_url, shop.cdp]);
const approvalRequired = () => appError("请按店铺逐行批准已核验的草稿。", 409, "SHOP_APPROVAL_REQUIRED");

function shopProduct(product, item, shopId) {
  if (!item.shop_terms?.length) return product;
  const sku = product.sku.map(s => ({ ...s }));
  const seen = new Set();
  for (const term of item.shop_terms) {
    const match = sku.filter(s => s.sku_id === term.sku_id);
    const key = JSON.stringify([term.shop_id, term.sku_id]);
    if (!item.shop_ids.includes(term.shop_id) || seen.has(key) || match.length !== 1) {
      throw appError("请核对分店和唯一 SKU 编码。", 409, "SHOP_SKU_CONFLICT");
    }
    seen.add(key);
    if (shopId !== term.shop_id) continue;
    if (term.price !== undefined) match[0].sku_price = term.price;
    if (term.stock !== undefined) match[0].sku_stock = term.stock;
  }
  return { ...product, sku };
}

function preview(shop, product) {
  const cfg = shop.publish_config;
  const refs = [...productImageRefs(product)];
  const applied=product.shop_config || cfg;
  return { template: cfg.template_shop, freight: applied.freight_template, send_address: applied.send_address,
    config_version: product.listing_modules ? digest([configVersion(shop),product.listing_modules]) : configVersion(shop),
    asset_digest: digest(refs), bound: !!shop.cdp,
    images: refs.map(({url, ...ref}) => ({...ref, digest: digest(url)})),
    skus: product.sku.map(s => ({ code: s.sku_id, spec: [s.SubSku1, s.SubSku2].filter(Boolean).join(" / "),
      price: s.sku_price, stock: s.sku_stock })) };
}

class MatrixService {
  constructor(seller, auth) {
    this.seller = seller;
    this.repo = seller.repository;
    this.store = this.repo?.matrix;
    this.auth = auth;
  }

  actor(tenant, live) {
    const ctx = requireAuthContext();
    if (ctx.tenantId !== tenant) throw appError("工作区不匹配。", 403, "TENANT_MISMATCH");
    const actor = this.repo.production.actor(ctx);
    this.authorize(tenant, JSON.parse(actor), live);
    return actor;
  }

  authorize(tenant, actor, live) {
    const scopes = ["products:read", "ali1688:read", "ali1688:publish"];
    if (live) scopes.push("ali1688:approve");
    return this.auth.background1688Context(tenant, actor, scopes, "multi_shop");
  }

  snapshot(shop, product, request_key, actor) {
    const { config_version, asset_digest } = preview(shop, product);
    return { config_version, asset_digest, route: routeVersion(shop), request_key, operator: JSON.parse(actor).user };
  }

  validateSnapshot(task, shop) {
    const { payload: p, tenant_id: tenant } = task;
    const m = p.matrix;
    const bound = this.seller.sellerShop(task.shop_id, tenant);
    if (this.repo.sellerSummaries(tenant).some(row => row.shop_id === shop.id && row.source === "archive")) {
      throw appError("归档店铺只能查看。", 409, "SELLER_ARCHIVE_ONLY");
    }
    if (!bound.cdp || !shop.cdp) throw appError("请先绑定该店的独立浏览器。", 409, "CDP_UNBOUND");
    if (!p.shop_binding || p.shop_binding !== shopBinding(bound) || bound.id !== shop.id ||
        bound.tenant_id !== shop.tenant_id || routeVersion(bound) !== m.route || routeVersion(shop) !== m.route) {
      throw appError("店铺账号或浏览器绑定已变更，请核对原实例。", 409, "LOGIN_REQUIRED");
    }
    const current = this.seller.listing.preview(p,bound,task.cat_id,p.listing_choice);
    const template = current.payload.template_version;
    if (preview(bound,current.payload).config_version !== m.config_version || (p.template_version ?? null) !== template ||
        current.blockers.length ||
        digest([...productImageRefs(p)]) !== m.asset_digest) {
      throw appError("模板、运费或图片已变化，请重新预览。", 409, "SHOP_VERSION_CONFLICT");
    }
    this.seller._assertPublishVersion(task.product_platform, task.product_platform_id, p.product_version);
    if (task.mode === "live") {
      if (!m.approval?.draft_id || m.approval.confirm !== true) throw approvalRequired();
      const source = this.repo.findPublishTask(m.approval.task_id, tenant);
      if (!source || source.mode !== "draft" || source.status !== "draft" || source.shop_id !== task.shop_id ||
          source.stage !== "draft_verified" || !source.draft_check?.reopened ||
          !source.draft_check?.verified || source.draft_id !== m.approval.draft_id ||
          digest(source.payload) !== m.approval.content_digest) throw approvalRequired();
    }
  }

  validate(task, shop) {
    this.validateSnapshot(task, shop);
    return this.authorize(task.tenant_id, this.store.actor(task), task.mode === "live");
  }

  guardLegacy(task, tenant) {
    if (this.store.requiresApproval(tenant, task.shop_id, task)) throw approvalRequired();
  }

  approve(input, tenant, requestId) {
    const actor = this.actor(tenant, true);
    const source = this.repo.findPublishTask(input.task_id, tenant);
    if (!source || source.shop_id !== input.shop_id || source.mode !== "draft" || !source.payload.matrix ||
        source.payload.product_version !== input.version || source.draft_id !== input.draft_id || input.confirm !== true) {
      throw approvalRequired();
    }
    const prior = this.store.priorDecision(tenant, input);
    if (prior.length) {
      if (prior.length !== 1 || prior[0].source_task_id !== input.task_id || prior[0].decision_key !== input.request_key) {
        throw appError("该草稿已审批或请求号已被使用，请查看原任务。", 409, "ALI1688_REQUEST_CONFLICT");
      }
      return { task: this.repo.findPublishTask(prior[0].task_id, tenant), replayed: true };
    }
    if (this.store.hasSubmission(tenant, source.shop_id, source)) {
      throw appError("该店已有正式任务，请查询或恢复原任务。", 409, "ALI1688_PUBLISH_ACTIVE");
    }
    const shop = this.seller.sellerShop(input.shop_id, tenant);
    this.seller._assertShopResumed(shop);
    if (source.status !== "draft" || source.stage !== "draft_verified" || !source.draft_check?.verified ||
        !source.draft_check.reopened || !source.draft_check.checked_at) throw approvalRequired();
    // The approver supplies new authority. The draft contents and target stay immutable.
    this.validateSnapshot(source, shop);
    const p = source.payload;
    if (!p.unit || !p.min_order || !p.process || !p.packed_weight_g || !p.gallery_image_urls.length ||
        skuIssues(p.sku).length || !p.sku.some(s => Number(s.sku_stock) > 0)) {
      throw appError("请核对单位、起订量、工艺、包装重量、主图和可售规格。", 409, "SHOP_LIVE_BLOCKED");
    }
    this.seller._checkMinimumOrder(p, "live");
    this.seller.operations?.guard.publish(tenant, shop.id, "live", p);
    const approval = { ...input, user: JSON.parse(actor).user, at: new Date().toISOString(), content_digest: digest(source.payload) };
    const payload = { ...p, confirmed: true, operator: approval.user, source_draft_task_id: source.id,
      source_draft_id: source.draft_id, matrix: { ...p.matrix, approval } };
    const [task] = this.repo.createPublishBatch([{ ...source, id: "pt1688_" + randomUUID().replaceAll("-", "").slice(0,16),
      mode: "live", draft_id: "", status: "queued", stage: "queued", payload, actor }], tenant);
    this.schedule(task, requestId);
    return { task, replayed: false };
  }

  schedule(task, requestId) {
    const tenant = task.tenant_id;
    this.seller._enqueueShopPublishLane(task.shop_id, async () => {
      try {
        const current = this.repo.findPublishTask(task.id, tenant);
        if (!current || !["queued","running"].includes(current.status)) return;
        const ctx = this.authorize(tenant, this.store.actor(current), current.mode === "live");
        const shop = this.seller.sellerShop(current.shop_id, tenant);
        await runWithTenantContext(ctx, () => this.seller._executeSinglePublishTask(current.id, shop, tenant, requestId));
      } catch (e) {
        const latest = this.repo.findPublishTask(task.id, tenant);
        if (!latest || !["running", "queued"].includes(latest.status)) return;
        const status = latest.stage === "uploading_images" ? "unconfirmed" : "failed";
        this.repo.updatePublishTask(task.id, { status, stage: status,
          error_code: e.code || "MATRIX_RECOVERY_FAILED", error_message: "请核对原任务权限与店铺。" }, tenant);
      }
    });
  }

  recover() {
    for (const task of this.store.recover()) this.schedule(task, task.id);
  }

  summary(input, tenant) {
    if (input.shop_id) this.seller.sellerShop(input.shop_id, tenant);
    const orders = this.store.orders(tenant, input);
    const saved = this.repo.sellerSummaries(tenant);
    const shops = this.repo.listShops(tenant).filter(s => !input.shop_id || input.shop_id === s.id).map(shop => {
      const snapshot = saved.find(row => row.shop_id === shop.id);
      const rows = orders.filter(o => o.shop_id === shop.id);
      const groups = snapshot?.groups || {};
      const metrics = ["shipping", "unpaid", "refunds", "urgent"];
      const counts = Object.fromEntries(metrics.map(key => [key, groups[key]?.value ?? null]));
      const checked_at = Object.fromEntries(metrics.map(key => [key, groups[key]?.at ?? null]));
      return { shop_id: shop.id, shop_name: shop.name, source: snapshot?.source, synced_at: snapshot?.synced_at,
        ...counts, checked_at, day: groups.day?.value, imported_orders: rows.length || null };
    });
    const totals = {};
    for (const key of ["shipping", "unpaid", "refunds", "urgent"]) {
      totals[key] = shops.length && shops.every(s => Number.isFinite(s[key]))
        ? shops.reduce((sum, s) => sum + s[key], 0) : null;
    }
    return { shops, totals, source: "import", orders: orders.slice(0, 200), matched: orders.length, truncated: orders.length > 200 };
  }

  importOrders(input, tenant) {
    this.seller.sellerShop(input.shop_id, tenant);
    return this.store.importOrders(tenant, input);
  }
}

module.exports = { shopProduct, MatrixService, preview, approvalRequired };
