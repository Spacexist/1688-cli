const z = require("zod");

/** Cap collector JSON before it is persisted twice (raw source plus canonical copy). */
const COLLECTION_JSON_LIMIT_BYTES = 6 * 1024 * 1024;

/** Measure one JSON payload without throwing on cyclic or unserializable input. */
function serializedBytes(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value === undefined ? null : value), "utf8");
  } catch (_) {
    return Number.POSITIVE_INFINITY;
  }
}

const productIdentitySchema = z.object({
  platform: z.enum(["temu", "tiktok", "shein", "1688"]),
  platform_id: z.union([z.string(), z.number()]).transform(String)
});

const moduleSaveSchema = productIdentitySchema.extend({
  version: z.number().int().positive(),
  module: z.enum(["basic", "listing", "images", "skus", "binding"]),
  data: z.record(z.string(), z.unknown())
});

const collectionSchema = z.object({
  operation_id: z.string().regex(/^[a-zA-Z0-9_-]{16,100}$/).optional(),
  platform: z.enum(["temu", "tiktok", "shein", "1688"]),
  source_data: z.record(z.string(), z.unknown()),
  collected_json: z.record(z.string(), z.unknown()).optional(),
  target_temu_platform_id: z.union([z.string(), z.number()]).optional(),
  target_temu_main_id: z.union([z.string(), z.number()]).optional(),
  expected_target_version: z.number().int().positive().optional()
}).superRefine((value, ctx) => {
  if (serializedBytes(value.source_data) > COLLECTION_JSON_LIMIT_BYTES) {
    ctx.addIssue({ code: "custom", path: ["source_data"], message: "采集原始数据超过 6MB 上限，请精简后重试。" });
  }
  if (value.collected_json !== undefined && serializedBytes(value.collected_json) > COLLECTION_JSON_LIMIT_BYTES) {
    ctx.addIssue({ code: "custom", path: ["collected_json"], message: "规范化采集数据超过 6MB 上限，请精简后重试。" });
  }
});

const undoSchema = z.object({ token: z.string().min(1) });

const configUpdateSchema = z.object({
  image_apikey: z.string().optional(),
  kimi_apikey: z.string().optional()
});

const defaultPromptPageSchema = z.object({
  purpose: z.string().trim().max(500).optional(),
  prompt: z.string().trim().min(1).max(10000)
});

const defaultPromptTemplateSchema = z.object({
  category: z.string().max(100).optional(),
  starred: z.boolean().optional(),
  id: z.string().trim().min(1).max(100),
  name: z.string().trim().min(1).max(100),
  pages: z.array(defaultPromptPageSchema).min(1).max(10)
});

const defaultPromptUpdateSchema = z.union([
  z.object({
    system_prompt: z.string().max(10000).optional(),
    default_template_id: z.string().trim().min(1).max(100),
    templates: z.array(defaultPromptTemplateSchema).min(1).max(50)
  }),
  z.object({ pages: z.array(defaultPromptPageSchema).min(1).max(10) })
]);

const jsonImportSchema = z.object({
  json_text: z.string().min(2),
  mode: z.enum(["replace", "append"]).optional()
});

const miaoshouImportSchema = z.object({
  selection: z.array(productIdentitySchema).min(1).max(10000).optional(),
  cookie: z.string().trim().max(50000).optional(),
  auto_fetch: z.boolean().optional()
});

const miaoshouCookieSchema = z.object({
  cookie: z.string().trim().min(1).max(50000)
});

const imageCacheSchema = z.object({
  source: z.string().min(1),
  platform: z.enum(["temu", "tiktok", "shein", "1688", "transfer"]),
  kind: z.enum(["main", "detail", "sku", "generated"]),
  generated: z.boolean().optional()
});

const imageSearchSchema = z.union([
  z.object({ image_url: z.string().trim().min(1), temu_main_id: z.union([z.string(), z.number()]).optional() }),
  z.object({ source: z.string().trim().min(1), temu_main_id: z.union([z.string(), z.number()]).optional() })
]);

const copyFirstSkuAttributeSchema = z.object({
  version: z.number().int().positive(),
  attribute: z.enum(["price", "stock", "dimensions", "weight"])
});

const dollarTransferSchema = z.object({
  amount: z.union([z.string(), z.number()]),
  from: z.string().optional(),
  to: z.string().optional(),
  from_currency: z.string().optional(),
  to_currency: z.string().optional()
});

const workbenchFocusSchema = z.object({
  temu_main_id: z.union([z.string(), z.number()]).transform(String),
  temu_platform_id: z.union([z.string(), z.number()]).transform(String).optional(),
  mode: z.literal("realtime").optional()
});

const maskDataUrlSchema = z.string().max(15000000).optional();

const imageEditSchema = z.object({
  client_operation_id: z.string().trim().min(1).max(160).optional(),
  image_urls: z.array(z.string().min(1)).min(1).max(6),
  mask_url: maskDataUrlSchema,
  prompt: z.string().optional(),
  size: z.string().optional()
});

const directImageTaskSchema = z.object({
  client_task_id: z.string().regex(/^direct-[a-zA-Z0-9-]+$/),
  temu_main_id: z.union([z.string(), z.number()]).transform(String),
  temu_platform_id: z.union([z.string(), z.number()]).transform(String).optional(),
  mode: z.literal("edit"),
  image_urls: z.array(z.string().min(1)).length(1),
  source_type: z.enum(["gallery", "detail", "sku", "toolbox"]),
  source_indices: z.array(z.number().int().nonnegative()).max(1).optional(),
  detail_index: z.number().int().min(-1).optional(),
  sku_id: z.union([z.string(), z.number()]).transform(String).optional(),
  sku_index: z.number().int().nonnegative().optional(),
  sku_image_index: z.number().int().nonnegative().optional(),
  toolbox_batch_id: z.string().trim().min(1).max(120).optional(),
  toolbox_page_id: z.string().trim().min(1).max(120).optional(),
  toolbox_page_title: z.string().trim().max(120).optional(),
  reference_mode: z.enum(["original", "current"]).optional(),
  parent_task_id: z.string().regex(/^direct-[a-zA-Z0-9-]+$/).optional(),
  mask_mode: z.enum(["cutout", "annotated"]).optional(),
  mask_url: maskDataUrlSchema,
  prompt: z.string().min(1),
  size: z.string().optional()
}).superRefine(function validateDirectTarget(input, context) {
  if (input.source_type === "sku" && (input.sku_index === undefined || input.sku_image_index === undefined)) {
    context.addIssue({ code: "custom", path: ["sku_index"], message: "SKU 编辑必须指定 SKU 行和图片位置。" });
  }
  if (input.source_type === "toolbox" && (!input.toolbox_batch_id || !input.toolbox_page_id)) {
    context.addIssue({ code: "custom", path: ["toolbox_batch_id"], message: "工具箱单图编辑必须指定批次和图片。" });
  }
});

const directImageVersionSelectSchema = z.object({
  version_index: z.number().int().min(0).max(1)
});

const uiDrillStartSchema = z.object({
  mode: z.literal("direct"),
  scenario: z.enum(["success", "disconnect", "force_fail"]),
  temu_main_id: z.union([z.string(), z.number()]).transform(String)
});

const detailImagesQuerySchema = z.object({ url: z.string().min(1) });
const candidateImageQuerySchema = z.object({ source: z.string().url().max(16000).regex(/^https?:\/\//i) });
const bind1688Schema = z.object({
  temu_platform_id: z.union([z.string().min(1), z.number()]).transform(String),
  ali_platform_id: z.union([z.string(), z.number()]).transform(String).optional().default(""),
  temu_platform: z.enum(["temu", "tiktok", "shein"]).optional()
});

const matched1688CandidateSchema = z.object({
  offer_id: z.string().trim().max(64).optional().default(""),
  detail_url: z.string().trim().max(2000).optional().default(""),
  title: z.string().trim().max(500).optional().default(""),
  price: z.string().trim().max(120).optional().default(""),
  moq: z.string().trim().max(120).optional().default(""),
  sales: z.string().trim().max(120).optional().default(""),
  shop_name: z.string().trim().max(200).optional().default(""),
  image_url: z.string().trim().max(2000).optional().default(""),
  similarity: z.number().min(0).max(1).optional().default(0),
  similarity_pct: z.number().min(0).max(100).optional().default(0),
  offer_type: z.string().trim().max(64).optional().default("")
}).passthrough();

const matched1688Schema = z.object({
  operation_id: z.string().regex(/^[a-zA-Z0-9_-]{16,100}$/).optional(),
  expected_version: z.number().int().positive().optional(),
  clear: z.boolean().optional(),
  status: z.enum(["matched", "below_threshold", "not_found", "error", ""]).optional(),
  offer_id: z.string().trim().max(64).optional().default(""),
  detail_url: z.string().trim().max(2000).optional().default(""),
  search_url: z.string().trim().max(2000).optional().default(""),
  title: z.string().trim().max(500).optional().default(""),
  price: z.string().trim().max(120).optional().default(""),
  min_price: z.union([z.string(), z.number()]).optional(),
  moq: z.string().trim().max(120).optional().default(""),
  sales: z.string().trim().max(120).optional().default(""),
  shop_name: z.string().trim().max(200).optional().default(""),
  image_url: z.string().trim().max(2000).optional().default(""),
  similarity: z.number().min(0).max(1).optional(),
  similarity_pct: z.number().min(0).max(100).optional(),
  threshold: z.number().min(0.01).max(1).optional(),
  passed: z.boolean().optional(),
  offer_type: z.string().trim().max(64).optional().default(""),
  sort_mode: z.enum(["similarity", "price", "composite"]).optional(),
  error: z.string().trim().max(500).optional().default(""),
  detail_data: z.record(z.string(), z.unknown()).optional(),
  candidates: z.array(matched1688CandidateSchema).max(10).optional()
});

module.exports = {
  moduleSaveSchema: moduleSaveSchema,
  collectionSchema: collectionSchema,
  undoSchema: undoSchema,
  configUpdateSchema: configUpdateSchema,
  defaultPromptUpdateSchema: defaultPromptUpdateSchema,
  jsonImportSchema: jsonImportSchema,
  miaoshouImportSchema: miaoshouImportSchema,
  miaoshouCookieSchema: miaoshouCookieSchema,
  imageCacheSchema: imageCacheSchema,
  imageSearchSchema: imageSearchSchema,
  candidateImageQuerySchema: candidateImageQuerySchema,
  copyFirstSkuAttributeSchema: copyFirstSkuAttributeSchema,
  dollarTransferSchema: dollarTransferSchema,
  workbenchFocusSchema: workbenchFocusSchema,
  imageEditSchema: imageEditSchema,
  directImageTaskSchema: directImageTaskSchema,
  directImageVersionSelectSchema: directImageVersionSelectSchema,
  uiDrillStartSchema: uiDrillStartSchema,
  detailImagesQuerySchema: detailImagesQuerySchema,
  bind1688Schema: bind1688Schema,
  matched1688Schema: matched1688Schema
};
