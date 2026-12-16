"use strict";

const { appError } = require("../kernel/errors");
const { productDraftSchema } = require("../schemas/product-draft.schema");
const { stripLocalQuery, cleanUrlList } = require("./studio-media");

function invalid(message, code = "STUDIO_VALIDATION_ERROR", details) {
  throw appError(message, 400, code, details);
}

function normalizeAttributes(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const name = String(item.name ?? item.key ?? item.label ?? "").trim();
    const value = String(item.value ?? item.val ?? "").trim();
    if (name || value) out.push({ name, value });
  }
  return out;
}

function imageRef(value, optional = false) {
  if (optional && (value == null || value === "")) return "";
  if (typeof value !== "string" || value.length > 4096 || !cleanUrlList([value]).length) {
    invalid("图片引用无效，请先上传图片。", "STUDIO_IMAGE_INVALID");
  }
  return stripLocalQuery(value);
}

function cleanSku(skus) {
  const seen = new Set();
  for (const row of skus) {
    if (row.sku_id !== undefined) row.sku_id = row.sku_id.trim();
    if (row.sku_id) {
      if (seen.has(row.sku_id)) invalid("SKU 编码重复，请检查 " + row.sku_id, "SKU_DUPLICATE_ID");
      seen.add(row.sku_id);
    }
    // Omitted fields inherit the existing row by stable ID. Empty fields explicitly clear it.
    if (row.sku_image_url !== undefined) row.sku_image_url = imageRef(row.sku_image_url, true);
    if (row.sku_image_urls !== undefined) row.sku_image_urls = row.sku_image_urls.map(url => imageRef(url));
    if (row.sku_stock !== undefined && row.sku_stock !== null) {
      row.sku_stock = row.sku_stock === "" ? null : Number(row.sku_stock);
    }
    for (const key of ["sku_length", "sku_width", "sku_height", "sku_weight"]) {
      if (row[key] !== undefined && (!Number.isFinite(Number(row[key])) || Number(row[key]) < 0)) {
        invalid("SKU 尺寸和重量必须为非负数。", "SKU_DIMENSIONS_INVALID");
      }
    }
  }
}

// Restrict stage writes to their own fields. Validate before the storage layer can coerce or truncate data.
const facts = ["cargo_number", "category_id", "process", "unit", "min_order", "packed_weight_g","sale_terms"];
const stageKeys = {
  images: ["main_image_url", "gallery_image_urls", "white_image_url"],
  detail: ["detail_image_urls"],
  sku: ["sku", ...facts],
  listing: ["product_name", "product_category", "attributes_json", "listing_json", ...facts]
};
const editable = [...new Set(Object.values(stageKeys).flat()), "price_currency", "original_currency"];

function productFields(input, step) {
  if (!input || typeof input !== "object" || Array.isArray(input)) invalid("商品资料应为对象。");
  const data = {};
  for (const key of (step ? stageKeys[step] : editable)) {
    if (input[key] !== undefined) data[key] = input[key];
  }
  if (typeof data.category_id === "number") data.category_id = String(data.category_id);
  for (const key of ["min_order", "packed_weight_g"]) {
    if (typeof data[key] === "string") data[key] = Number(data[key]);
  }
  if (data.process === "") data.process = null;
  const parsed = productDraftSchema.safeParse(data);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = issue.path.join(".");
    if (issue.path.includes("sku_stock")) invalid(field + " 仅支持非负整数或空值。", "SKU_STOCK_INVALID");
    invalid("商品字段无效 " + field, "STUDIO_VALIDATION_ERROR", parsed.error.issues);
  }
  const draft = parsed.data;
  if(draft.white_image_url)draft.white_image_url=imageRef(draft.white_image_url);
  if (draft.sku) cleanSku(draft.sku);
  for (const key of ["gallery_image_urls", "detail_image_urls"]) {
    if (draft[key]) draft[key] = draft[key].map(url => imageRef(url));
  }
  if (draft.main_image_url !== undefined || draft.gallery_image_urls) {
    draft.main_image_url = imageRef(draft.main_image_url, true) || draft.gallery_image_urls?.[0] || "";
  }
  const listing = draft.listing_json;
  if (listing?.bullet_points?.length > 15 || listing?.highlights?.length > 12) {
    invalid("商品文案最多支持 15 条卖点和 12 条亮点。");
  }
  if (draft.product_name !== undefined || listing?.title !== undefined) {
    draft.product_name = (draft.product_name ?? listing.title).trim();
    if (!draft.product_name || draft.product_name.length > 500) invalid("商品标题长度应为 1 至 500 个字符。");
    if (listing) listing.title = draft.product_name;
  }
  const attrs = draft.attributes_json ?? listing?.attributes;
  if (attrs !== undefined) {
    draft.attributes_json = normalizeAttributes(attrs);
    if (draft.attributes_json.length !== attrs.length || draft.attributes_json.some(a => a.name.length > 120 || a.value.length > 500)) {
      invalid("请检查空属性或过长的属性名称和值。");
    }
    if (listing) listing.attributes = draft.attributes_json;
  }
  if (listing && !Object.keys(listing).length) delete draft.listing_json;
  return draft;
}

function applyImageChanges(draft, input, existing, pipeline, step, now) {
  const history = pipeline.media_lineage;
  function record(item, previous) {
    const url = imageRef(item?.result_url || item?.url);
    const oldUrl = imageRef(previous || item.previous_url, true);
    const prior = history[oldUrl] || {};
    const current = history[url] || {};
    const versions = new Map();
    if (oldUrl && oldUrl !== url && !prior.versions?.length) {
      versions.set(oldUrl, { url: oldUrl, label: "v1", status: "superseded", created_at: now });
    }
    for (const row of [...(prior.versions || []), ...(current.versions || [])]) {
      versions.set(row.url, { ...row, status: "superseded" });
    }
    versions.set(url, {
      url, label: item.label || "v" + (versions.size + 1), created_at: now,
      ...versions.get(url), status: "active", ...(item.candidate_id ? { candidate_id: item.candidate_id } : {})
    });
    history[url] = {
      ...current, result_url: url,
      original_url: imageRef(item.original_url, true) || prior.original_url || current.original_url || "",
      reference_url: imageRef(item.reference_url, true) || prior.reference_url || current.reference_url || "",
      slot: item.slot || current.slot || "", versions: [...versions.values()]
    };
    return url;
  }

  if (input.lineage !== undefined) {
    if (!Array.isArray(input.lineage)) invalid("图片来源格式无效。");
    for (const item of input.lineage) record(item);
  }
  if (input.replace_slots !== undefined) {
    if (!Array.isArray(input.replace_slots) || !input.replace_slots.length) invalid("请指定待替换的图片。");
    const seen = new Set();
    for (const rep of input.replace_slots) {
      const key = rep?.group === "gallery" ? "gallery_image_urls" : "detail_image_urls";
      if (!["gallery", "detail"].includes(rep?.group) || (step === "detail" && rep.group !== "detail")) {
        invalid("待替换图片分组无效。");
      }
      const list = draft[key] ??= cleanUrlList(existing[key]);
      const slot = rep.group + ":" + rep.index;
      if (!Number.isInteger(rep.index) || rep.index < 0 || rep.index >= list.length || seen.has(slot)) {
        invalid("替换位置超出当前图组范围或重复。", "STUDIO_IMAGE_SLOT_INVALID");
      }
      seen.add(slot);
      list[rep.index] = record(rep, list[rep.index]);
      if (rep.group === "gallery" && rep.index === 0) draft.main_image_url = list[0];
    }
  }
  if (!draft.gallery_image_urls?.length && !draft.detail_image_urls?.length && !draft.main_image_url && draft.white_image_url===undefined) {
    invalid("没有提交可用图片。", "STUDIO_EMPTY_STAGE");
  }
}

module.exports = { normalizeAttributes, productFields, applyImageChanges, invalid, stageKeys };
