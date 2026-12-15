const z = require("zod");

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
  sku_stock: z.union([z.string().trim().regex(/^\d{0,10}$/), z.number().int().nonnegative()]).optional(),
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

const productDraftSchema = z.strictObject({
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

module.exports = { productDraftSchema };
