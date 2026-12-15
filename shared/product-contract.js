/** Shared product transport rules. Browser extensions receive a generated copy. */
(function installProductContract(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.FashionClipProductContract = api;
})(globalThis, function productContract() {
"use strict";
function firstPresentValue(...values) {
  return values.find(value => value !== undefined && value !== null && value !== "") ?? "";
}

function asArray(value) {
    return Array.isArray(value) ? value : [];
  }

function normalizeContractImageUrl(value) {
    const text = String(value || "").trim();
    if (text.startsWith("//") && !text.startsWith("///")) return "https:" + text;
    return text;
  }

function readImageUrls(value) {
    const result = [];
    const list = asArray(value);
    for (let index = 0; index < list.length; index += 1) {
      const item = list[index];
      const url = normalizeContractImageUrl(typeof item === "string" ? item : item && (item.url || item.imageUrl));
      if (url) {
        result.push(url);
      }
    }
    return result;
  }

function readSpecValue(specs, index) {
    const list = asArray(specs);
    const item = list[index];
    if (!item) {
      return "";
    }
    if (typeof item === "string") {
      return item;
    }
    const name = item.specKey || item.specName || item.key || "";
    const value = item.specValue || item.value || item.name || item.text || item.propValue || "";
    return name && value ? String(name) + ":" + String(value) : String(value || "");
  }

function normalizeSkus(value) {
    const result = [];
    const rows = asArray(value);
    for (let index = 0; index < rows.length; index += 1) {
      const source = rows[index] || {};
      const images = readImageUrls(source.sku_image_urls);
      const primary = normalizeContractImageUrl(source.sku_image_url || source.imageUrl || source.thumbUrl || source.image || "");
      if (!images.length && primary) {
        images.push(primary);
      }
      result.push({
        sku_id: source.sku_id || source.skuId || "",
        SubSku1: source.SubSku1 || source.subSku1 || readSpecValue(source.specs || source.specAttrs, 0),
        SubSku2: source.SubSku2 || source.subSku2 || readSpecValue(source.specs || source.specAttrs, 1),
        sku_price: firstPresentValue(source.sku_price, source.discountPrice, source.promotionPrice, source.salePrice, source.normalPrice, source.price),
        sku_original_price: firstPresentValue(source.sku_original_price, source.originPrice, source.price, source.normalPrice),
        sku_stock: source.sku_stock !== undefined && source.sku_stock !== "" ? source.sku_stock : source.stock !== undefined && source.stock !== "" ? source.stock : source.stockQuantity !== undefined && source.stockQuantity !== "" ? source.stockQuantity : source.canBookCount !== undefined && source.canBookCount !== "" ? source.canBookCount : 0,
        sku_weight: source.sku_weight !== undefined && source.sku_weight !== "" ? source.sku_weight : source.skuWeight !== undefined && source.skuWeight !== "" ? source.skuWeight : source.weight !== undefined && source.weight !== "" ? source.weight : 0,
        sku_length: source.sku_length !== undefined && source.sku_length !== "" ? source.sku_length : source.skuLength !== undefined && source.skuLength !== "" ? source.skuLength : source.length_cm !== undefined && source.length_cm !== "" ? source.length_cm : source.lengthCm !== undefined && source.lengthCm !== "" ? source.lengthCm : source.length !== undefined && source.length !== "" ? source.length : "",
        sku_width: source.sku_width !== undefined && source.sku_width !== "" ? source.sku_width : source.skuWidth !== undefined && source.skuWidth !== "" ? source.skuWidth : source.width_cm !== undefined && source.width_cm !== "" ? source.width_cm : source.widthCm !== undefined && source.widthCm !== "" ? source.widthCm : source.width !== undefined && source.width !== "" ? source.width : "",
        sku_height: source.sku_height !== undefined && source.sku_height !== "" ? source.sku_height : source.skuHeight !== undefined && source.skuHeight !== "" ? source.skuHeight : source.height_cm !== undefined && source.height_cm !== "" ? source.height_cm : source.heightCm !== undefined && source.heightCm !== "" ? source.heightCm : source.height !== undefined && source.height !== "" ? source.height : "",
        sku_image_url: primary || images[0] || "",
        sku_image_urls: images,
        merged_ali_sku_keys: asArray(source.merged_ali_sku_keys)
      });
    }
    return result;
  }

function removeHomePrefix(value) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  if (!text.startsWith("首页")) return text;
  const suffix = text.slice(2).trim();
  const first = suffix.charAt(0);
  return [">", "›", "〉", "/", "＞"].includes(first) ? suffix.slice(1).trim() : text;
}

function formatSubSkuValue(propName, propValue) {
  const name = String(propName || "").trim();
  const value = String(propValue || "").trim();
  if (!value) return "";
  if (value.includes(":") || value.includes("：")) return value;
  return name ? `${name}:${value}` : value;
}

function get1688PropNames(source) {
  const result = [];
  const pushName = (val) => {
    const name = String(val || "").replace(/\s+/g, " ").trim();
    if (name && result.length < 2 && !result.includes(name)) {
      result.push(name);
    }
  };
  const rawProps = source?.rawJson?.skuSelectorBizModel?.skuProps;
  if (Array.isArray(rawProps)) rawProps.forEach((p) => pushName(p?.prop));
  const stored = Array.isArray(source?.skuPropNames)
    ? source.skuPropNames
    : String(source?.skuPropName || "").split(/[;；]/);
  stored.forEach(pushName);
  const rows = Array.isArray(source?.skuRows) ? source.skuRows : [];
  for (const row of rows) {
    if (result.length >= 2) break;
    for (const part of String(row?.specAttrs || "").split(/[>;；]/)) {
      const idx = part.includes(":") ? part.indexOf(":") : part.indexOf("：");
      if (idx > 0) pushName(part.slice(0, idx));
    }
  }
  return result;
}

function extractImageUrls(source, platform, detail) {
  let list = [];
  if (platform === "1688") {
    list = detail ? (source?.detailImageUrls?.length ? source.detailImageUrls : source?.rawJson?.detailDescription?.imageUrls) : source?.galleryImageUrls;
  } else if (platform === "tiktok") {
    list = detail ? source?.product?.detailList : source?.product?.gallery;
  } else {
    list = detail ? source?.goods?.detailList : source?.goods?.gallery;
  }
  return (Array.isArray(list) ? list : [])
    .map((item) => normalizeContractImageUrl(typeof item === "string" ? item : (item?.url || item?.imageUrl || "")))
    .filter(Boolean);
}

function extractSkuRows(source, platform) {
  if (platform === "1688") {
    const propNames = get1688PropNames(source);
    return (Array.isArray(source?.skuRows) ? source.skuRows : []).map((item) => ({
      ...item,
      sku_id: item?.skuId || item?.sku_id || "",
      SubSku1: formatSubSkuValue(propNames[0], item?.subSku1),
      SubSku2: formatSubSkuValue(propNames[1], item?.subSku2),
      sku_price: item?.discountPrice ?? item?.price ?? "",
      sku_original_price: item?.price ?? "",
      sku_stock: item?.stock ?? "",
      sku_image_url: item?.imageUrl || "",
      sku_image_urls: Array.isArray(item?.imageUrls) ? item.imageUrls : (item?.imageUrl ? [item.imageUrl] : [])
    }));
  }
  if (platform === "tiktok") {
    return (Array.isArray(source?.skus) ? source.skus : []).map((item) => {
      const specs = Array.isArray(item?.specs) ? item.specs : [];
      return {
        ...item,
      sku_id: item?.skuId || item?.sku_id || "",
        SubSku1: specs[0] ? formatSubSkuValue(specs[0].propName ?? specs[0].specKey ?? "", specs[0].propValue ?? specs[0].specValue ?? "") : "",
        SubSku2: specs[1] ? formatSubSkuValue(specs[1].propName ?? specs[1].specKey ?? "", specs[1].propValue ?? specs[1].specValue ?? "") : "",
        sku_price: item?.price ?? item?.priceFormat ?? "",
        sku_original_price: item?.originPrice ?? item?.originPriceFormat ?? "",
        sku_stock: item?.stock ?? "",
        sku_image_url: item?.image || "",
        sku_image_urls: item?.image ? [item.image] : []
      };
    });
  }
  return (Array.isArray(source?.sku) ? source.sku : []).map((item) => {
    const specs = Array.isArray(item?.specs) ? item.specs : [];
    return {
      ...item,
      sku_id: item?.skuId || item?.sku_id || "",
      SubSku1: specs[0] ? formatSubSkuValue(specs[0].specKey ?? specs[0].spec_key ?? "", specs[0].specValue ?? specs[0].spec_value ?? "") : "",
      SubSku2: specs[1] ? formatSubSkuValue(specs[1].specKey ?? specs[1].spec_key ?? "", specs[1].specValue ?? specs[1].spec_value ?? "") : "",
      sku_price: item?.salePrice !== undefined ? item.salePrice : (item?.normalPriceStr ?? ""),
      sku_original_price: item?.normalPriceStr ?? "",
      sku_stock: item?.stockQuantity ?? "",
      sku_image_url: item?.thumbUrl || "",
      sku_image_urls: Array.isArray(item?.imageUrls) ? item.imageUrls : (item?.thumbUrl ? [item.thumbUrl] : [])
    };
  });
}

function extractCategoryText(source, platform) {
  if (platform === "1688") {
    const stats = source?.statistics || {};
    return removeHomePrefix(source?.productCategory || stats.categoryPath || stats.category || "");
  }
  const breadcrumb = Array.isArray(source?.breadcrumb) ? source.breadcrumb : [];
  const names = breadcrumb.map((item) => String(item?.name || "").trim()).filter((name) => name && name !== "首页");
  if (names.length) return names.join(" > ");
  if (platform === "tiktok") {
    const categories = Array.isArray(source?.product?.categories) ? source.product.categories : [];
    return categories.map((item) => String(item?.name || item?.category_name || "").trim()).filter(Boolean).join(" > ");
  }
  return removeHomePrefix(source?.productCategory || "");
}

function extractCategoryIds(source, platform) {
  if (platform === "1688") {
    const cid = source?.offerMeta?.categoryId;
    if (Array.isArray(cid)) return cid;
    return cid !== undefined && cid !== null && cid !== "" ? [cid] : [];
  }
  if (platform === "tiktok") {
    const categories = Array.isArray(source?.product?.categories) ? source.product.categories : [];
    return categories.map((c) => c?.categoryId ?? c?.category_id).filter((v) => v !== undefined && v !== null && v !== "");
  }
  const goods = source?.goods || {};
  if (Array.isArray(goods.backendCategoryIds) && goods.backendCategoryIds.length) return goods.backendCategoryIds;
  return [goods.catId1, goods.catId2, goods.catId3, goods.catId4].filter((v) => v !== undefined && v !== null && v !== "");
}

function buildCanonicalCollectedJson(rawSource, platformInput, meta = {}) {
  const source = rawSource && typeof rawSource === "object" ? rawSource : {};
  const platform = String(platformInput || meta.platform || "").toLowerCase();
  const is1688 = platform === "1688";
  const isTikTok = platform === "tiktok";
  const goods = source.goods || {};
  const product = source.product || {};
  const shop = is1688 ? (source.shop || {}) : (isTikTok ? (source.seller || source.shop || {}) : (source.mall || source.shop || {}));
  const statistics = source.statistics || {};
  const reviews = source.reviews || source.review || {};
  const galleryUrls = extractImageUrls(source, platform, false);
  const detailUrls = extractImageUrls(source, platform, true);
  const productId = is1688
    ? (source.offerId || source.pageUrl || "")
    : (isTikTok ? (product.productId || product.goodsId || source.page?.productId || source.rawProductInfo?.product_id || "") : (goods.itemId || goods.goodsId || source.page?.goodsId || ""));
  const productName = is1688
    ? (source.productName || "")
    : (isTikTok ? (product.title || source.rawProductInfo?.title || goods.goodsName || "") : (goods.goodsName || ""));
  const rawCollectedAt = is1688 ? (source.capturedAt || source.collectedAt || "") : (source.collectedAt || source.capturedAt || "");

  return {
    main_id: meta.main_id ?? "",
    platform_id: meta.platform_id ?? "",
    platform,
    product_id: String(productId || ""),
    product_name: String(productName || ""),
    product_category: extractCategoryText(source, platform),
    category_ids: extractCategoryIds(source, platform),
    sku: normalizeSkus(extractSkuRows(source, platform)),
    main_image_url: normalizeContractImageUrl(source.mainImageUrl) || galleryUrls[0] || "",
    gallery_image_urls: galleryUrls,
    detail_image_urls: detailUrls,
    shop_name: String(is1688 ? (shop.name || "") : (isTikTok ? (shop.name || "") : (shop.mallName || shop.name || ""))),
    shop_rating: is1688 ? shop.star : (isTikTok ? shop.rating : shop.mallStar),
    review_count: is1688 ? reviews.count : (isTikTok ? reviews.reviewCount : shop.reviewNumStr),
    sales_count: is1688 ? statistics.totalSales : (isTikTok ? product.soldCount : goods.soldQuantity),
    delivery_json: source.delivery === undefined ? "" : source.delivery,
    attributes_json: is1688 ? (source.attributes || []) : (isTikTok ? (product.specifications || []) : (goods.goodsProperty || [])),
    page_url: String((is1688 ? source.pageUrl : source.page?.url) || ""),
    collected_at: String(rawCollectedAt || "").trim().replace("T", " ").replace(/Z$/, "")
  };
}

return Object.freeze({ removeHomePrefix, formatSubSkuValue, get1688PropNames, extractImageUrls, extractSkuRows, extractCategoryText, extractCategoryIds, buildCanonicalCollectedJson, asArray, readImageUrls, readSpecValue, normalizeSkus });
});
