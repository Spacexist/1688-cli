const { createHash, randomUUID } = require("node:crypto");
const z = require("zod");
const { appError } = require("../kernel/errors");
const { requireTenantId, getTenantContext } = require("../db/tenant-context");
const { ReviewRepository } = require("../repositories/review.repository");
const { assertImageMetadataOnly } = require("../storage/image-metadata");

const text = n => z.string().trim().min(1).max(n);
const positive = z.number().int().positive();
const reviewIdSchema = z.string().regex(/^rvb_[a-f0-9]{32}$/);
const createReviewSchema = z.strictObject({
  shop_id: positive, name: text(120), request_key: text(120),
  items: z.array(z.strictObject({
    platform: z.enum(["1688", "temu", "tiktok", "shein"]),
    platform_id: text(120), product_version: positive, cargo_number: text(80),
    original_url: text(4096), reference_url: text(4096), result_url: text(4096)
  })).min(1).max(50)
});
const listReviewsSchema = z.strictObject({
  shop_id: positive.optional(), limit: positive.max(20).optional()
});
const decideReviewSchema = z.strictObject({
  batch_id: reviewIdSchema, item_id: z.string().regex(/^rvi_[a-f0-9]{32}$/), version: positive,
  decision: z.enum(["accepted", "rejected", "redo"]), reason: z.string().trim().max(500).optional()
});

function parse(schema, value) {
  const result = schema.safeParse(value);
  if (!result.success) throw appError("请核对审核参数。", 400, "REVIEW_INVALID_INPUT");
  return result.data;
}

function identity(tenantId, userId) {
  const tenant = requireTenantId(tenantId);
  const auth = getTenantContext();
  if ((auth && auth.tenantId !== tenant) || (auth?.userId && userId !== undefined && auth.userId !== userId)) {
    throw appError("审核身份不匹配。", 403, "REVIEW_IDENTITY_MISMATCH");
  }
  return tenant;
}

const imageFields = ["original_url", "reference_url", "result_url"];
const hash = value => createHash("sha256").update(value).digest("hex");
const uid = prefix => prefix + randomUUID().replaceAll("-", "");

function imageRef(url, tenant) {
  // Signatures expire and must not participate in request identity or durable storage.
  const local = /^\/api\/v1\/cache\/image\/([1-9]\d*)\/ephemeral\/(?:input|result)-[a-f0-9]{64}(?:\?[^#]*)?$/.exec(url);
  if (local && local[1] === String(tenant)) return url.split("?")[0];
  if (/^https:\/\/[a-z0-9.-]+\/(?!\/)[^?#\\\s]+$/i.test(url) && URL.canParse(url)) {
    const parsed = new URL(url);
    if (parsed.hostname.endsWith(".alicdn.com") || parsed.hostname.endsWith(".aliimg.com")) return parsed.href;
  }
  throw appError("只允许本工作区素材或不带凭据的阿里公开图片链接。", 400, "REVIEW_INVALID_IMAGE");
}

function conflict() {
  return appError("审核项已变化，请重新读取批次。", 409, "REVIEW_VERSION_CONFLICT");
}

class ReviewService {
  constructor({ db, images, products, ali1688Service }) {
    this.repository = new ReviewRepository(db);
    this.images = images;
    this.products = products;
    this.shops = ali1688Service;
  }

  _product(item) {
    const product = this.products.getProductView(item.platform, item.platform_id);
    if (!product) throw appError("找不到商品。", 404, "PRODUCT_NOT_FOUND");
    if (product.version !== item.product_version) {
      throw appError("商品版本已变化，请按最新版本重新送审。", 409, "PRODUCT_VERSION_CONFLICT");
    }
    return product;
  }

  _shop(shopId, tenant) {
    const shop = this.shops.listShops(tenant).find(s => s.id === shopId);
    if (!shop) throw appError("找不到目标店铺。", 404, "ALI1688_SHOP_NOT_FOUND");
    return shop;
  }

  _present(batch, tenant) {
    if (this.images?.resignValue) {
      for (const item of batch.items) {
        for (const key of imageFields) item[key] = this.images.resignValue(item[key], tenant);
      }
    }
    return batch;
  }

  create(input, tenantId, userId) {
    const tenant = identity(tenantId, userId);
    const created_by = parse(positive, userId);
    const { request_key, shop_id, name, items } = parse(createReviewSchema, input);
    for (const item of items) {
      for (const key of imageFields) item[key] = imageRef(item[key], tenant);
    }
    const keyHash = hash(request_key);
    const requestHash = hash(JSON.stringify({ shop_id, name, items }));
    return this.repository.transaction(() => {
      const prior = this.repository.previous(tenant, keyHash);
      if (prior) {
        if (prior.request_hash !== requestHash) {
          throw appError("该请求标识已用于其他审核内容。", 409, "REVIEW_REQUEST_CONFLICT");
        }
        return this.get(prior.id, tenant);
      }
      const shop = this._shop(shop_id, tenant);
      const batch = {
        id: uid("rvb_"), name, shop_id, shop_name: shop.name, created_by, created_at: new Date().toISOString(),
        items: items.map(item => {
          const product = this._product(item);
          return { ...item, id: uid("rvi_"), title: product.product_name || item.cargo_number };
        })
      };
      assertImageMetadataOnly(batch);
      this.repository.insert(tenant, batch, keyHash, requestHash);
      return this.get(batch.id, tenant);
    });
  }

  list(input, tenantId) {
    const tenant = identity(tenantId);
    const { shop_id, limit = 20 } = parse(listReviewsSchema, input || {});
    return this.repository.list(tenant, { shop_id, limit }).map(batch => this._present(batch, tenant));
  }

  get(batchId, tenantId) {
    const tenant = identity(tenantId);
    const id = parse(reviewIdSchema, batchId);
    const [batch] = this.repository.list(tenant, { id, limit: 1 });
    if (!batch) throw appError("找不到审核批次。", 404, "REVIEW_NOT_FOUND");
    return this._present(batch, tenant);
  }

  decide(input, tenantId, userId) {
    const tenant = identity(tenantId, userId);
    const actor = parse(positive, userId);
    const command = parse(decideReviewSchema, input);
    command.reason ??= "";
    if (command.decision !== "accepted" && !command.reason) {
      throw appError("请填写退回或重做原因。", 400, "REVIEW_REASON_REQUIRED");
    }
    assertImageMetadataOnly(command.reason);
    return this.repository.transaction(() => {
      const batch = this.get(command.batch_id, tenant);
      const item = batch.items.find(i => i.id === command.item_id);
      if (!item) throw appError("找不到该批次的审核项。", 404, "REVIEW_ITEM_NOT_FOUND");
      if (item.status !== "pending" || item.version !== command.version) throw conflict();
      if (command.decision === "accepted") {
        this._shop(batch.shop_id, tenant);
        this._product(item);
      }
      if (!this.repository.decide(tenant, command, actor, new Date().toISOString())) throw conflict();
      return this.get(batch.id, tenant);
    });
  }
}

module.exports = { ReviewService, createReviewSchema, listReviewsSchema, reviewIdSchema, decideReviewSchema };
