"use strict";

// Keep Studio usable as a standalone Node CLI. The server validates the product independently.
function invalid(message) {
  throw Object.assign(new Error(message), { code: "CLI_ARGUMENTS" });
}

function checkGallery(cat,gallery,white) {
  if(!["1037268","1037271","1037275","122700006","122700007"].includes(String(cat)) || !Array.isArray(gallery))return;
  const count=white?gallery.filter(ref=>ref!==white).length+1:gallery.length;
  if(count>5)throw Object.assign(new Error("主图含白底图最多 5 张，当前 "+count+" 张。请保留 4 张普通主图和 1 张白底图。"),{code:"IMAGE_LIMIT"});
}

function objectValue(value, field) {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid(field + " 须为 JSON 对象。");
  return value;
}

function numberOption(value, field, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (!["string", "number"].includes(typeof value) || !/^\d+$/.test(String(value)) ||
      !Number.isSafeInteger(Number(value)) || Number(value) < min || Number(value) > max) {
    invalid(field + " 超出范围或不是有效整数。");
  }
  return Number(value);
}

function parseJson(raw, field) {
  try {
    return JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    invalid(field + " 的 JSON 格式无效。");
  }
}

function attributes(items) {
  if (!Array.isArray(items) || items.length > 60) invalid("商品属性须为不超过 60 项的数组。");
  return items.map((item, index) => {
    objectValue(item, "属性第 " + (index + 1) + " 项");
    const key = item.name ?? item.key ?? item.label;
    const val = item.value ?? item.val;
    if (typeof key !== "string" || !key.trim() || key.trim().length > 120 ||
        !["string", "number", "boolean"].includes(typeof val) || !String(val).trim() || String(val).trim().length > 500) {
      invalid("属性第 " + (index + 1) + " 项须有有效的名称和值。");
    }
    return { name: key.trim(), value: String(val).trim() };
  });
}

function parseInlineAttrs(raw) {
  const text = raw.trim();
  if (text.startsWith("[") || text.startsWith("{")) {
    const parsed = parseJson(text, "--attrs");
    if (Array.isArray(parsed)) return attributes(parsed);
    if (!Object.keys(parsed).length) invalid("清空商品属性请显式传 --attrs []。");
    return attributes(Object.entries(parsed).map(([name, value]) => ({ name, value })));
  }
  const pairs = text.split(/[;；\r\n]+/).map(part => part.trim()).filter(Boolean);
  if (!pairs.length) invalid("--attrs 不能为空。");
  return attributes(pairs.map(part => {
    const match = /^([^=:：]+)[=:：](.*)$/.exec(part);
    if (!match) invalid("请按「材质:帆布;工艺:缝纫」填写所有属性。");
    return { name: match[1], value: match[2] };
  }));
}

const csvColumns = {
  sku_id: ["SKU编码", "SKU编号"], SubSku1: ["规格1", "款式", "颜色"], SubSku2: ["规格2", "尺寸"],
  sku_price: ["价格", "单价"], sku_original_price: ["原价"], sku_stock: ["库存", "库存量"],
  sku_length: ["长", "长度"], sku_width: ["宽", "宽度"], sku_height: ["高", "高度"],
  sku_weight: ["重量"], sku_image_url: ["sku_image", "图片", "SKU图", "规格图"]
};
const headerByName = new Map(Object.entries(csvColumns).flatMap(([key, aliases]) =>
  [key, ...aliases].map(name => [name.toLowerCase(), key])));

// Parse complete records, not lines. A quoted field may contain both a comma and a newline.
function parseSkuCsv(raw) {
  const rows = [];
  let row = [], field = "", quoted = false, closed = false;
  const text = raw.replace(/^\uFEFF/, "");
  for (let i = 0; i <= text.length; i++) {
    const c = text[i] ?? "\n";
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') { field += '"'; i++; }
      else { quoted = false; closed = true; }
    } else if (c === "," || c === "\r" || c === "\n") {
      row.push(field.trim());
      if (c !== ",") {
        if (row.length > 1 || row[0] || closed) rows.push(row);
        row = [];
        if (c === "\r" && text[i + 1] === "\n") i++;
      }
      field = "";
      closed = false;
    } else if (closed) {
      if (!/[ \t]/.test(c)) invalid("CSV 引号结束后只能有分隔符或换行。");
    } else if (c === '"') {
      if (field.trim()) invalid("CSV 引号位置无效。");
      quoted = true;
    } else field += c;
  }
  if (quoted) invalid("CSV 中存在未闭合的引号。");
  if (rows.length < 2) invalid("CSV 至少应包含表头和一行 SKU。");
  const headers = rows.shift().map(name => {
    const key = headerByName.get(name.toLowerCase());
    if (!key) invalid("无法识别 CSV 列名「" + name + "」。");
    return key;
  });
  if (new Set(headers).size !== headers.length) invalid("CSV 含有重复的列。");
  if (!headers.some(k => k === "sku_id" || k === "sku_price")) invalid("CSV 至少需要 SKU 编码或价格列。");
  return rows.map((cols, i) => {
    if (cols.length !== headers.length || cols.every(v => !v)) invalid("CSV 第 " + (i + 2) + " 行为空或列数与表头不符。");
    // Omitted column = keep existing value. A present but blank stock cell means unverified.
    return Object.fromEntries(headers.flatMap((key, j) => key === "sku_image_url" && !cols[j] ? [] : [[key, cols[j]]]));
  });
}

function rename(body, from, to) {
  if (!Object.hasOwn(body, from)) return;
  if (Object.hasOwn(body, to)) invalid(from + " 与 " + to + " 不能同时提交。");
  body[to] = body[from];
  delete body[from];
}

function normalizeSku(rows) {
  if (!Array.isArray(rows) || rows.length > 200) invalid("SKU 须为不超过 200 行的数组。");
  const ids = new Set();
  for (const [i, row] of rows.entries()) {
    const field = "SKU 第 " + (i + 1) + " 行";
    objectValue(row, field);
    rename(row, "sku_image", "sku_image_url");
    const id = row.sku_id;
    if (id !== undefined && typeof id !== "string" && !Number.isSafeInteger(id)) invalid(field + " 编码无效。");
    if (id !== undefined) row.sku_id = String(id).trim();
    if (row.sku_id) {
      if (ids.has(row.sku_id)) invalid(field + " 编码重复。");
      ids.add(row.sku_id);
    }
    if (!Object.keys(row).some(k => Object.hasOwn(csvColumns, k) || k === "sku_image_urls")) invalid(field + " 缺少有效字段。");
    if (row.sku_stock !== undefined) {
      const stock = typeof row.sku_stock === "string" ? row.sku_stock.trim() : row.sku_stock;
      row.sku_stock = stock === "" || stock === null ? null : numberOption(stock, field + " 库存");
    }
  }
}

function listingFields(body, values) {
  if (values["category-id"]!==undefined) {
    const id=values["category-id"].trim();
    if (!/^[1-9]\d{0,19}$/.test(id)) invalid("--category-id 须为末级类目编号。");
    if (body.category_id!=null && String(body.category_id)!==id) invalid("文件类目和 --category-id 不一致。");
    body.category_id=id;
  }
  const fields = { title: "product_name", cargo: "cargo_number", category: "product_category" };
  for (const [option, key] of Object.entries(fields)) {
    if (values[option] !== undefined) body[key] = values[option].trim();
  }
  if (values.attrs !== undefined) body.attributes_json = parseInlineAttrs(values.attrs);
  else if (body.attributes_json !== undefined) body.attributes_json = attributes(body.attributes_json);
  if (body.listing_json !== undefined) {
    const listing = objectValue(body.listing_json, "listing_json");
    if (listing.attributes !== undefined) listing.attributes = attributes(listing.attributes);
    if (values.title !== undefined) listing.title = body.product_name;
    if (values.attrs !== undefined) listing.attributes = body.attributes_json;
  }
}

function applyVersion(body, value, allowZero = false) {
  const min = allowZero ? 0 : 1;
  if (body.version !== undefined) body.version = numberOption(body.version, "version", min);
  if (value === undefined) return;
  const expected = numberOption(value, "--version", min);
  if (body.version !== undefined && body.version !== expected) invalid("--version 与文件版本不一致。");
  body.version = expected;
}

module.exports = {
  invalid, checkGallery, objectValue, numberOption, parseJson, parseSkuCsv, normalizeSku, rename, listingFields, applyVersion
};
