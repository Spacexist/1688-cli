const z = require("zod");

const publishConfigSchema = z.object({
  template_shop: z.string().trim().max(40).optional(),
  send_address: z.string().trim().max(120).optional(),
  freight_template: z.string().trim().max(120).optional(),
  user_category: z.string().trim().max(80).optional(),
  album_name: z.string().trim().max(80).optional(),
  album_id: z.string().trim().max(60).optional(),
  album_used: z.number().int().min(0).max(500).optional(),
  album_capacity: z.number().int().min(1).max(2000).optional(),
  default_cat_id: z.string().trim().regex(/^(?:[1-9]\d{0,19})?$/, "请重新选择有效的默认类目").optional(),
  accent_color: z.string().trim().regex(/^#[0-9a-fA-F]{6}$/).optional()
});

const cdpIdSchema = z.string().regex(/^cdp-[1-9]\d{0,8}$/);
const cdpConfigSchema = z.strictObject({
  ip: z.string().refine(ip => require("node:net").isIPv4(ip) && ip.startsWith("127."), "仅支持本机回环 IP"),
  port: z.number().int().min(1024).max(65535),
  language: z.enum(["zh-CN","zh-TW","en-US","ja-JP"]).default("zh-CN"),
  width: z.number().int().min(800).max(3840).default(1366),
  height: z.number().int().min(600).max(2160).default(900)
});
const upsertShopSchema = z.strictObject({
  shop_key: z.string().trim().regex(/^[a-z0-9_-]{2,40}$/, "店铺标识仅支持 2-40 位小写字母、数字、下划线或短横线").optional(),
  name: z.string().trim().min(1, "请输入店铺名称").max(60),
  publish_config: publishConfigSchema.optional()
});

const scrapeCompanySchema = z.object({
  shop_id: z.number().int().positive().optional(),
  company_url: z.string().trim().min(4, "请输入 1688 店铺或公司主页 URL").max(1000),
  max_pages: z.number().int().min(1).max(5).optional()
    .describe("后端控制的翻页上限（1-5，默认 1）：默认只抓第 1 页拿今天及最新新品（listing/price/image），常规无需传参；回查更早多天历史时再显式调大。"),
  max_products: z.number().int().min(1).max(100).optional(),
  include_details: z.boolean().optional(),
  detail_limit: z.number().int().min(1).max(10).optional(),
  ingest_to_pool: z.boolean().optional()
});

const importCookiesSchema = z.object({
  cookies: z.union([
    z.string().trim().min(3, "请粘贴有效的 Cookie 内容").max(200000),
    z.array(z.record(z.string(), z.unknown())).min(1, "Cookie JSON 数组不能为空").max(500)
  ]),
  verify: z.boolean().optional()
});

const minOrderSchema = z.number().int().positive().max(2147483647).optional();
const existingDraftId = z.string().regex(/^[1-9]\d{0,23}$/).optional()
  .describe("Known draft in this shop. Check this ID only, never create a replacement.");
const listingChoice = z.strictObject({
  address_id:z.string().regex(/^[1-9]\d{0,23}$/).optional(),
  freight_type:z.literal("F").optional(),
  freight_id:z.string().regex(/^[1-9]\d{0,23}$/).nullable().optional(),
  content_id:z.string().trim().min(1).max(60).optional(),
  white_index:z.number().int().min(0).max(39).optional()
});
const productionRunSchema = z.strictObject({
  platform: z.enum(["temu", "tiktok", "shein", "1688"]),
  platform_id: z.string().trim().min(1).max(120),
  version: z.number().int().positive(),
  shop_id: z.number().int().positive(),
  goal: z.enum(["preflight", "draft"]),
  listing_choice:listingChoice.optional(),
  existing_draft_id: existingDraftId,
  request_key: z.string().trim().min(1).max(120)
});
const productionRunParams = z.strictObject({ id: z.string().regex(/^run_[a-f0-9]{32}$/) });
const productionRunQuery = z.strictObject({
  detail: z.enum(["0", "1", "false", "true"]).optional().transform(value => value === "1" || value === "true")
});
const shopTerms = z.array(z.strictObject({
  shop_id: z.number().int().positive(),
  sku_id: z.string().min(1).max(160),
  price: z.string().regex(/^\d{1,9}(\.\d{1,2})?$/).refine(value => Number(value) > 0).optional(),
  stock: z.number().int().min(0).max(2147483647).optional()
})).max(4000).optional();
const listingOptions = z.record(z.string().regex(/^[1-9]\d*$/),listingChoice).optional();
const publishBatchSchema = z.object({
  draft_concurrency: z.number().int().min(1).max(5).optional(),
  multi_shop: z.boolean().optional(),
  mode: z.enum(["draft", "live"]).default("draft"),
  confirm: z.boolean().optional(),
  request_key: z.string().trim().min(1).max(120).optional(),
  existing_draft_id: z.never().optional(),
  draft_id: z.never().optional(),
  items: z.array(z.object({
    product_platform: z.enum(["temu", "tiktok", "shein", "1688"]).default("temu"),
    version: z.number().int().positive().optional(),
    product_platform_id: z.string().trim().min(1).max(120),
    product_name: z.string().trim().max(200).optional(),
    cat_id: z.string().trim().max(40).optional(),
    cargo_number: z.string().trim().max(80).optional(),
    final_digest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    existing_draft_id: existingDraftId,
    draft_id: z.never().optional(),
    min_order: minOrderSchema,
    shop_terms: shopTerms,
    listing_options:listingOptions,
    config_versions: z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/)).optional(),
    shop_ids: z.array(z.number().int().positive()).min(1, "至少选择 1 个目标店铺").max(20)
  })).min(1, "至少选择 1 款商品").max(50)
});

const trafficItemSchema = z.object({
  offer_id: z.string().trim().max(80).optional(),
  product_platform: z.string().trim().max(20).optional(),
  product_platform_id: z.string().trim().max(120).optional(),
  title: z.string().trim().min(1).max(200),
  image_url: z.string().trim().max(2000).optional(),
  uv: z.number().int().min(0).default(0),
  ctr: z.number().min(0).max(100).default(0),
  pay_count: z.number().int().min(0).default(0),
  uv_delta_pct: z.number().min(-1000).max(10000).optional()
});

const ingestTrafficSchema = z.object({
  snapshots: z.array(z.object({
    shop_id: z.number().int().positive(),
    stat_date: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, "日期格式需为 YYYY-MM-DD"),
    uv: z.number().int().min(0).default(0),
    pv: z.number().int().min(0).default(0),
    ctr: z.number().min(0).max(100).default(0),
    inquiry_count: z.number().int().min(0).default(0),
    order_count: z.number().int().min(0).default(0),
    gmv: z.number().min(0).default(0),
    items: z.array(trafficItemSchema).max(100).optional()
  })).min(1).max(180)
});

const syncTrafficSchema = z.object({
  days: z.number().int().min(1).max(30).default(7)
});

const arrivalsQuery = z.strictObject({
  period: z.enum(["today","yesterday","recent","7d","30d","history"]).optional(),
  days: z.coerce.number().int().min(1).max(365).optional(),
  date_from: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, "起始日期格式需为 YYYY-MM-DD").optional(),
  date_to: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, "截止日期格式需为 YYYY-MM-DD").optional(),
  signal: z.enum(["all","resonance","pulse","gap","threat","owned"]).optional(),
  page: z.coerce.number().int().min(1).max(100000).optional(),
  source: z.string().trim().max(253).optional(),
  q: z.string().trim().max(100).optional()
});
const operationsOverviewQuerySchema = z.strictObject({
  days: z.coerce.number().int().refine(v => v === 7 || v === 30, "仅支持 7 天或 30 天").optional(),
  shop_id: z.coerce.number().int().positive().optional()
});
const competitorQuerySchema = z.object({
  view: z.enum(["latest", "new", "history"]).optional(),
  days: z.coerce.number().int().min(1).max(365).optional(),
  page: z.coerce.number().int().min(1).max(100000).optional()
});

const scrapeTemplateSchema = z.object({
  share_new: z.boolean().optional()
    .describe("新品发布轻量模式：为 true 时仅抓 listing/price/image（不抓详情页、不入商品池），后端默认翻页 max_pages=1 拿今天及昨天上新并写入全站新品雷达。"),
  interval_hours: z.union([z.literal(0), z.literal(1), z.literal(3), z.literal(6), z.literal(12), z.literal(24)]).optional()
    .describe("竞品抓取轮询间隔（小时，0 关闭，新品轻量模式默认 3 小时）。"),
  name: z.string().trim().min(1, "请输入模板名称").max(80),
  category: z.string().trim().max(40).optional(),
  company_url: z.string().trim().min(4, "请输入 1688 竞对店铺 URL").max(1000),
  shop_id: z.number().int().positive().nullable().optional(),
  max_pages: z.number().int().min(1).max(5).optional()
    .describe("后端控制的翻页上限（1-5，默认 1）：默认只抓第 1 页拿今天及最新新品（listing/price/image），常规无需传参；回查更早多天历史时再显式调大。"),
  max_products: z.number().int().min(1).max(100).optional(),
  include_details: z.boolean().optional(),
  detail_limit: z.number().int().min(1).max(10).optional(),
  ingest_to_pool: z.boolean().optional(),
  auto_publish_shop_ids: z.array(z.number().int().positive()).max(20).optional(),
  notes: z.string().trim().max(400).optional()
});

const updateScrapeTemplateSchema = scrapeTemplateSchema.partial();

const runBatchTemplatesSchema = z.object({
  template_ids: z.array(z.number().int().positive()).min(1, "请至少选择 1 个采集模板").max(20),
  shop_id: z.number().int().positive().nullable().optional()
});

const offerIdSchema = z.string().regex(/^[1-9]\d{0,23}$/);
const batchIdSchema = z.string().regex(/^pub1688_[a-f0-9]{16}$/);
const sellerOfferParams = z.object({ shopId: z.coerce.number().int().positive(), offerId: offerIdSchema });
const deliveryParams = z.object({ batchId: batchIdSchema });
const approvalSchema = z.strictObject({
  task_id: z.string().regex(/^pt1688_[a-f0-9]{16}$/), shop_id: z.number().int().positive(),
  draft_id: offerIdSchema, version: z.number().int().positive(), confirm: z.literal(true),
  request_key: z.string().trim().min(1).max(120)
});
const matrixQuery = z.strictObject({ shop_id: z.number().int().positive().optional(), order_id: offerIdSchema.optional() });
const orderImportSchema = z.strictObject({
  shop_id: z.number().int().positive(),
  orders: z.array(z.strictObject({ order_id: offerIdSchema, snapshot_at: z.iso.datetime({ offset: true }),
    status: z.enum(["unpaid", "shipping", "shipped", "completed", "cancelled", "refund"]) })).min(1).max(500)
});
const reconcileSchema = z.strictObject({ shop_id: z.number().int().positive().optional(), existing_draft_id: existingDraftId });
const shopPollingSchema = z.strictObject({
  data_hours: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(4), z.literal(6), z.literal(12), z.literal(24)]).optional()
    .describe("店铺经营数据（卖家工作台+生意参谋）轮询周期（小时，0 关闭，推荐 1）。"),
  template_hours: z.union([z.literal(0), z.literal(12), z.literal(24), z.literal(48), z.literal(72)]).optional()
    .describe("店铺模板底座（发货地址/运费模板/类目规则/不公开相册）轮询周期（小时，0 关闭，推荐 24）。")
});

const autoFillAttributesSchema = z.strictObject({
  platform: z.enum(["1688", "temu", "tiktok", "shein"]).default("1688"),
  platform_id: z.string().trim().min(1).max(120),
  cat_id: z.string().trim().max(40).optional(),
  shop_id: z.number().int().positive().optional(),
  overwrite: z.boolean().optional(),
  apply: z.boolean().optional().describe("为 true 时直接写回保存商品属性（供 CLI 自动化一步补全）；false 时仅返回建议值供 UI 预览。")
});

const sellerShopSchema = z.object({ shopId: z.coerce.number().int().positive() });
const sellerQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(100000).default(1),
  filter: z.enum(["all", "stock", "unseen", "unconverted", "suggestions"]).default("all"),
  query: z.string().trim().max(100).default("")
});

module.exports = {
  shopTerms, listingOptions, approvalSchema, matrixQuery, orderImportSchema,
  cdpIdSchema, cdpConfigSchema,
  sellerShopSchema, sellerQuerySchema, sellerOfferParams, offerIdSchema, batchIdSchema, deliveryParams,
  publishConfigSchema,
  upsertShopSchema,
  scrapeCompanySchema,
  importCookiesSchema,
  publishBatchSchema,
  productionRunSchema, productionRunParams, productionRunQuery, reconcileSchema,
  minOrderSchema,
  ingestTrafficSchema,
  syncTrafficSchema,
  arrivalsQuery, operationsOverviewQuerySchema, shopPollingSchema, autoFillAttributesSchema, competitorQuerySchema, scrapeTemplateSchema,
  updateScrapeTemplateSchema,
  runBatchTemplatesSchema
};
