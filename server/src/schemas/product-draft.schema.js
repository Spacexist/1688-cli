const z = require("zod");
const {dispatchOptions}=require("../../../shared/ali1688-trade.mjs");

const productAttributeSchema = z.strictObject({
  name: z.string().max(160).optional(),
  key: z.string().max(160).optional(),
  label: z.string().max(160).optional(),
  value: z.string().max(600).optional(),
  val: z.string().max(600).optional()
});

const productSkuSchema = z.strictObject({
  sku_id: z.string().max(120).optional(),
  SubSku1: z.string().max(240).optional(),
  SubSku2: z.string().max(240).optional(),
  sku_original_price: z.union([z.string().max(40), z.number()]).optional(),
  merged_ali_sku_keys: z.array(z.string().max(256)).max(200).optional(),
  sku_price: z.union([z.string().max(40), z.number()]).optional(),
  sku_stock: z.union([z.string().trim().regex(/^\d{0,10}$/), z.number().int().nonnegative()]).nullable().optional(),
  sku_weight: z.union([z.string().max(40), z.number()]).optional(),
  sku_length: z.union([z.string().max(40), z.number()]).optional(),
  sku_width: z.union([z.string().max(40), z.number()]).optional(),
  sku_height: z.union([z.string().max(40), z.number()]).optional(),
  sku_image_url: z.string().max(4096).optional(),
  sku_image_urls: z.array(z.string().max(4096)).max(12).optional()
});

const productListingSchema = z.strictObject({
  title: z.string().max(1000).optional(),
  language: z.string().max(60).optional(),
  bullet_points: z.array(z.string().max(2000)).max(20).optional(),
  description: z.string().max(12000).optional(),
  keywords: z.union([z.array(z.string().max(200)).max(60), z.string().max(4000)]).optional(),
  highlights: z.array(z.string().max(240)).max(20).optional(),
  attributes: z.array(productAttributeSchema).max(60).optional()
});

const productFactsSchema = z.object({
  white_image_url:z.string().max(4096).regex(/^\/api\/v1\/cache\/image\/\d+\/ephemeral\/(?:input|result)-[a-f0-9]{64}(?:\?[^\s]*)?$/).nullable().optional(),
  sale_terms:z.strictObject({
    mode:z.literal("sku"),custom:z.literal(false),
    dispatch:z.array(z.strictObject({
      end:z.literal(""),code:z.enum(["",...dispatchOptions.map(([code])=>code)])
    })).length(1)
  }).optional(),
  cargo_number: z.string().trim().min(1).max(80).nullable().optional(),
  category_id: z.string().trim().regex(/^[1-9]\d{0,19}$/).optional(),
  min_order: z.number().int().positive().max(2147483647).optional(),
  unit: z.string().trim().min(1).max(20).optional(),
  process: z.string().trim().max(240).nullable().optional(),
  packed_weight_g: z.number().positive().nullable().optional()
});

// Shipping and attribute requirements depend on the selected shop and category.
function productFacts(record) {
  const result = {};
  for (const key of Object.keys(productFactsSchema.shape)) {
    if (record[key] !== undefined) result[key] = record[key];
  }
  if (result.cargo_number || "process" in result || "packed_weight_g" in result) {
    result.unverified = [];
  }
  return result;
}

const productDraftSchema = z.strictObject({
  ...productFactsSchema.shape,
  platform: z.enum(["temu", "tiktok", "shein", "1688"]).optional(),
  platform_id: z.string().max(120).optional(),
  version: z.number().int().nonnegative().optional(),
  product_name: z.string().max(600).optional(),
  product_category: z.string().max(500).optional(),
  main_image_url: z.string().max(4096).optional(),
  gallery_image_urls: z.array(z.string().max(4096)).max(40).optional(),
  detail_image_urls: z.array(z.string().max(4096)).max(60).optional(),
  sku: z.array(productSkuSchema).max(200).optional(),
  attributes_json: z.array(productAttributeSchema).max(60).optional(),
  listing_json: productListingSchema.optional(),
  original_currency: z.string().max(16).optional(),
  price_currency: z.string().max(16).optional()
});

// Separate from the publishable draft and its product version.
const reviewNoteSchema = z.strictObject({
  product_id: z.number().int().positive(),
  version: z.number().int().nonnegative(),
  text: z.string().max(600)
});

module.exports = { productDraftSchema, productFactsSchema, productFacts, reviewNoteSchema };
