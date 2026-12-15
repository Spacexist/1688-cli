const { appError } = require("../kernel/errors");
const { getSkuLayout } = require("../../../shared/cover-composite.mjs");

function findSku(product, id) {
  const rows = product.sku.filter(row => String(row.sku_id) === id);
  if (rows.length !== 1) throw appError("请指定当前商品中唯一的 SKU 编码。", 409, "IMAGE_SKU_NOT_FOUND");
  return rows[0];
}

// Existing positions and an append immediately after the last image are valid.
function slotImage(product, slot) {
  if (slot.kind === "sku") return findSku(product, slot.sku_id).sku_image_url;
  const list = slot.kind === "gallery" ? product.gallery_image_urls : product.detail_image_urls;
  if (slot.index > list.length) throw appError("指定的图位不连续。", 400, "IMAGE_SLOT_INVALID");
  return list[slot.index] || (slot.kind === "gallery" && slot.index === 0 ? product.main_image_url : "");
}

function writeSlot(record, product, slot, url) {
  slotImage(product, slot);
  if (slot.kind === "sku") {
    // Keep raw fields (including missing stock) and secondary pictures exactly as saved.
    if (!Array.isArray(record.sku)) record.sku = product.sku;
    const row = findSku(product, slot.sku_id);
    const target = record.sku[product.sku.indexOf(row)];
    const previous = row.sku_image_url.split("?")[0];
    const other = row.sku_image_urls.filter(u => ![previous, url].includes(u.split("?")[0]));
    target.sku_image_url = url;
    target.sku_image_urls = [url, ...other];
  } else {
    const key = slot.kind === "gallery" ? "gallery_image_urls" : "detail_image_urls";
    record[key] = product[key].slice();
    record[key][slot.index] = url;
    if (slot.kind === "gallery" && slot.index === 0) {
      if (!record.original_main_image_url) record.original_main_image_url = product.main_image_url;
      record.main_image_url = url;
    }
    record._images_edited = true;
  }
}

function normalized(field, value) {
  if (field === "unit") return value.replace(/^(?:单|一|1)只(?:装)?$/, "只");
  if (!field.endsWith("Size")) return value;
  return value.replace(/\s/g, "").split(/[xX*×]/).map(n => {
    const mm = n.replace(/(?:毫米|mm)$/i, "");
    return /^\d+(?:\.\d+)?$/.test(mm) ? String(Number(mm)) : mm;
  }).join("×");
}

function attributes(product, names) {
  const values = product.attributes_json.filter(a => names.includes(a?.name || a?.key))
    .map(a => String(a.value || "").trim()).filter(Boolean);
  if (names.includes("销售单位") && product.unit) values.unshift(product.unit);
  if (names.includes("处理工艺") && product.process) values.unshift(product.process);
  return values;
}

// Text printed into bitmap backgrounds cannot be edited during composition.
// Never promote template names, example SKUs or a title to confirmed evidence.
function validateFixedClaims(product, claims) {
  if (!claims) return;
  const missing = [];
  const grades = attributes(product, ["牌号", "材质牌号", "材质标准", "执行标准", "标准", "材质"])
    .flatMap(text => text.toUpperCase().replace(/ASTM\s*/g, "").split(/[\s、,，/；;+]+/));
  for (const grade of claims.grades || []) if (!grades.includes(grade)) missing.push(grade);
  const required = (field, names) => {
    const value = claims[field];
    if (!value) return;
    const facts = attributes(product, names);
    if (!facts.length || facts.some(s => normalized(field, s) !== normalized(field, value))) missing.push(value);
  };
  required("unit", ["销售单位", "计量单位"]);
  required("wearingSize", ["穿戴尺寸", "穿戴"]);
  required("process", ["处理工艺", "工艺"]);
  if (missing.length) {
    throw appError("模板底图印有尚未核实或有冲突的资料，请核对商品属性或换模板。", 409,
      "COVER_FIXED_CLAIM_CONFLICT", { missing });
  }
}

function coverOptions(product, input, template) {
  const { shop, material, target, fields = {}, fit, size } = input;
  if (!template) throw appError("找不到指定模板。", 404, "COVER_TEMPLATE_NOT_FOUND");
  const kind = target.kind === "sku" ? "sku" : "cover";
  if (template.platform !== input.platform || template.shop !== shop || template.material !== material
    || template.kind !== kind || target.kind === "detail") {
    throw appError("模板与平台、店铺、材质或用途不匹配。", 409, "COVER_TEMPLATE_CONFLICT");
  }
  const conflict = name => { throw appError(name + "与商品资料不符。", 409, "COVER_PRODUCT_CONFLICT"); };
  for (const fact of attributes(product, ["螺纹", "螺纹类型", "材质", "套版材质"])) {
    const thread = fact.match(/[内外]螺纹/)?.[0];
    if (thread && !material.includes(thread)) conflict("螺纹");
    const length = fact.match(/正常牙|加长牙/)?.[0];
    if (length && !material.includes(length)) conflict("牙长");
    if (/钛钢/.test(fact) && /铜/.test(material) || /铜/.test(fact) && /钛钢/.test(material)) conflict("材质");
  }
  validateFixedClaims(product, template.fixedClaims);
  const options = { size, fit };
  if (kind === "cover" || template.custom) {
    if (Object.keys(fields).length) throw appError("该模板没有可填写的 SKU 文字区域。", 400, "COVER_FIELDS_UNSUPPORTED");
    return options;
  }
  const sku = findSku(product, target.sku_id);
  // Only labelled product data provides defaults. Never read example values from a template.
  function bind(field, label, facts) {
    const value = fields[field] || facts[0];
    if (facts.some(fact => normalized(field, value) !== normalized(field, fact))) conflict(label);
    if (value) options[field] = value;
  }
  bind("style", "货号", [target.sku_id]);
  const prefix = target.sku_id + "#";
  const colors = [sku.SubSku1, sku.SubSku2].map(s => /^颜色(?:分类)?\s*[:：]\s*(.+)$/.exec(s)?.[1]).filter(Boolean)
    .map(s => s.startsWith(prefix) ? s.slice(prefix.length) : s);
  bind("color", "颜色", colors.length ? colors : attributes(product, ["颜色", "颜色分类"]));
  const diameter = getSkuLayout(template.skuLayout)?.measurement?.key === "diameter";
  bind("skuSize", "尺寸", attributes(product, diameter ? ["内径"] : ["饰面尺寸", "头部尺寸"]));
  bind("charmSize", "吊坠尺寸", attributes(product, ["吊坠尺寸"]));
  bind("wearingSize", "穿戴尺寸", attributes(product, ["穿戴尺寸", "穿戴"]));
  bind("unit", "销售单位", attributes(product, ["销售单位", "计量单位"]));
  return options;
}

module.exports = { slotImage, writeSlot, coverOptions };
