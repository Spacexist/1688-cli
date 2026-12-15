const ProductContract = require("../../../shared/product-contract");
const { productFacts } = require("../schemas/product-draft.schema");
/** Backend-only normalizer that produces the complete workbench ViewModel. */
class ViewModelService {
  /** Return an array or a safe empty list. */
  asArray(value) { return ProductContract.asArray(value); }

  /** Read ordered URL values from collector image containers. */
  readImageUrls(value) { return ProductContract.readImageUrls(value); }

  /** Read one collector specification value and preserve its property label. */
  readSpecValue(specs, index) { return ProductContract.readSpecValue(specs, index); }

  /** Normalize SKU rows once on the server for direct table rendering. */
  normalizeSkus(value) { return ProductContract.normalizeSkus(value); }

  /** Normalize listing fields used directly by the workbench title area. */
  normalizeListing(value) {
    const source = value && typeof value === "object" ? value : {};
    return {
      title: String(source.title || ""),
      language: String(source.language || ""),
      bullet_points: this.asArray(source.bullet_points).map(String),
      description: String(source.description || ""),
      highlights: this.asArray(source.highlights).map(String),
      keywords: String(source.keywords || ""),
      attributes: this.asArray(source.attributes)
    };
  }

  /** Resolve the compact currency symbol used by the SKU conversion badge. */
  getCurrencySymbol(value) {
    const currency = String(value || "CNY").trim().toUpperCase();
    const symbols = {
      CNY: "¥",
      USD: "$",
      JPY: "￥",
      CAD: "C$",
      EUR: "€",
      GBP: "£",
      HKD: "HK$",
      KRW: "₩",
      AUD: "A$",
      SGD: "S$"
    };
    return symbols[currency] || currency;
  }

  /** Build the visible source-to-RMB label shown above each SKU table. */
  getPriceConversionLabel(originalCurrency, priceCurrency) {
    const source = this.getCurrencySymbol(originalCurrency || "CNY");
    const target = this.getCurrencySymbol(priceCurrency || "CNY");
    return "由 (" + source + " → " + target + ")";
  }

  /** Remove a leading home breadcrumb from a category path. */
  removeHomeCategoryPrefix(value) { return ProductContract.removeHomePrefix(value); }

  /** Extract a unified category breadcrumb string across Temu, TikTok, and 1688. */
  extractCategoryText(stored, source, platform) {
    return stored && stored.product_category ? ProductContract.removeHomePrefix(stored.product_category) : ProductContract.extractCategoryText(source, platform);
  }

  /** Extract unified category IDs across Temu, TikTok, and 1688. */
  extractCategoryIds(stored, source, platform) {
    return stored && Array.isArray(stored.category_ids) && stored.category_ids.length ? stored.category_ids : ProductContract.extractCategoryIds(source, platform);
  }

  /** Extract formatted collection timestamp from source or stored record. */
  extractCollectedAt(stored, source, platform) {
    if (stored && stored.collected_at) {
      return String(stored.collected_at);
    }
    const raw = platform === "1688" ? (source.capturedAt || source.collectedAt || "") : (source.collectedAt || source.capturedAt || "");
    return String(raw || "").trim().replace("T", " ").replace(/Z$/, "");
  }

  /** Return whether an image URL is a remote CDN URL rather than a local server cache URL. */
  isRemoteImageUrl(url) {
    return /^https?:\/\//i.test(String(url || "").trim());
  }

  /** Prefer preserved remote URLs for unedited collected images, keeping local URLs when edited/uploaded. */
  resolveExportImageUrl(liveUrl, originalUrl, imagesEdited) {
    const live = String(liveUrl || "").trim();
    const orig = String(originalUrl || "").trim();
    if (!live) {
      return orig;
    }
    if (this.isRemoteImageUrl(live) || /^data:/i.test(live)) {
      return live;
    }
    if (!imagesEdited && live.indexOf("/transfer/") < 0 && this.isRemoteImageUrl(orig)) {
      return orig;
    }
    return live;
  }

  /** Build one canonical collected JSON snapshot from raw source_data + optional extension collected_json. */
  buildCanonicalCollectedJson(record, clientCollectedJson) {
    const stored = record && typeof record === "object" ? record : {};
    const client = clientCollectedJson && typeof clientCollectedJson === "object" ? clientCollectedJson : {};
    const mergedSource = Object.assign({}, stored, {
      product_category: stored.product_category || client.product_category || "",
      category_ids: Array.isArray(stored.category_ids) && stored.category_ids.length ? stored.category_ids : client.category_ids,
      shop_name: stored.shop_name || client.shop_name || "",
      shop_rating: stored.shop_rating !== undefined ? stored.shop_rating : client.shop_rating,
      review_count: stored.review_count !== undefined ? stored.review_count : client.review_count,
      sales_count: stored.sales_count !== undefined ? stored.sales_count : client.sales_count,
      delivery_json: stored.delivery_json !== undefined ? stored.delivery_json : client.delivery_json,
      attributes_json: Array.isArray(stored.attributes_json) && stored.attributes_json.length ? stored.attributes_json : client.attributes_json,
      page_url: stored.page_url || client.page_url || "",
      collected_at: stored.collected_at || client.collected_at || ""
    });
    const vm = this.normalizeRecord(mergedSource);
    const source = stored.source_data && typeof stored.source_data === "object" ? stored.source_data : {};
    const platform = String(vm.platform || client.platform || "").toLowerCase();
    const goods = source.goods && typeof source.goods === "object" ? source.goods : {};
    const productObj = source.product && typeof source.product === "object" ? source.product : {};
    const shop = platform === "1688" ? (source.shop || {}) : (platform === "tiktok" ? (source.seller || source.shop || {}) : (source.mall || source.shop || {}));
    const statistics = source.statistics && typeof source.statistics === "object" ? source.statistics : {};
    const reviews = source.reviews || source.review || {};

    const galleryUrls = vm.gallery_image_urls.length ? vm.gallery_image_urls : this.readImageUrls(client.gallery_image_urls);
    const detailUrls = vm.detail_image_urls.length ? vm.detail_image_urls : this.readImageUrls(client.detail_image_urls);
    const mainImageUrl = vm.main_image_url || String(client.main_image_url || "") || galleryUrls[0] || "";

    const clientSkus = this.asArray(client.sku);
    const normalizedSkus = vm.sku.map((row, index) => {
      const clientRow = clientSkus[index] || {};
      const skuImgs = row.sku_image_urls && row.sku_image_urls.length ? row.sku_image_urls : this.readImageUrls(clientRow.sku_image_urls);
      return Object.assign({}, row, {
        SubSku1: row.SubSku1 || String(clientRow.SubSku1 || ""),
        SubSku2: row.SubSku2 || String(clientRow.SubSku2 || ""),
        sku_image_url: row.sku_image_url || String(clientRow.sku_image_url || "") || skuImgs[0] || "",
        sku_image_urls: skuImgs
      });
    });

    return {
      main_id: vm.main_id,
      platform_id: vm.platform_id,
      platform: vm.platform,
      version: Number(vm.version || 1),
      linked_temu_platform_id: vm.linked_temu_platform_id || "",
      bound_1688_platform_id: vm.bound_1688_platform_id || "",
      score: vm.score !== undefined ? vm.score : (client.score !== undefined ? client.score : null),
      prior_score: vm.prior_score !== undefined ? vm.prior_score : (client.prior_score !== undefined ? client.prior_score : null),
      product_id: vm.product_id || String(client.product_id || ""),
      product_name: vm.product_name || String(client.product_name || ""),
      ...productFacts(vm),
      product_category: vm.product_category || "",
      category_ids: vm.category_ids,
      sku: normalizedSkus.length ? normalizedSkus : this.normalizeSkus(clientSkus),
      original_currency: vm.original_currency,
      price_currency: vm.price_currency,
      price_conversion_label: vm.price_conversion_label,
      price_update_time: vm.price_update_time,
      main_image_url: mainImageUrl,
      gallery_image_urls: galleryUrls,
      detail_image_urls: detailUrls,
      detail_description_url: vm.detail_description_url || "",
      shop_name: vm.shop_name || "",
      shop_rating: mergedSource.shop_rating !== undefined ? mergedSource.shop_rating : (platform === "1688" ? shop.star : (platform === "tiktok" ? shop.rating : shop.mallStar)),
      review_count: mergedSource.review_count !== undefined ? mergedSource.review_count : (platform === "1688" ? reviews.count : (platform === "tiktok" ? reviews.reviewCount : shop.reviewNumStr)),
      sales_count: mergedSource.sales_count !== undefined ? mergedSource.sales_count : (platform === "1688" ? statistics.totalSales : (platform === "tiktok" ? productObj.soldCount : goods.soldQuantity)),
      delivery_json: mergedSource.delivery_json !== undefined ? mergedSource.delivery_json : (source.delivery === undefined ? "" : source.delivery),
      attributes_json: vm.attributes_json,
      listing_json: vm.listing_json,
      page_url: vm.page_url || "",
      collected_at: vm.collected_at || ""
    };
  }

  /** Convert one stored product record into the canonical JSON export object for local saving. */
  buildExportRecord(record) {
    const stored = record && typeof record === "object" ? record : {};
    const savedCollected = stored.collected_json && typeof stored.collected_json === "object" ? stored.collected_json : {};
    const live = this.buildCanonicalCollectedJson(stored, savedCollected);
    const imagesEdited = Boolean(stored._images_edited);

    const savedGallery = this.readImageUrls(savedCollected.gallery_image_urls);
    const savedDetails = this.readImageUrls(savedCollected.detail_image_urls);
    const savedSkus = this.asArray(savedCollected.sku);

    const gallery = live.gallery_image_urls.map((url, idx) => this.resolveExportImageUrl(url, savedGallery[idx], imagesEdited));
    const details = live.detail_image_urls.map((url, idx) => this.resolveExportImageUrl(url, savedDetails[idx], imagesEdited));
    const mainImage = this.resolveExportImageUrl(live.main_image_url, savedCollected.main_image_url || savedGallery[0], imagesEdited) || gallery[0] || "";
    const skus = live.sku.map((row, idx) => {
      const savedRow = savedSkus[idx] || {};
      const savedRowUrls = this.readImageUrls(savedRow.sku_image_urls);
      const skuImageUrls = this.asArray(row.sku_image_urls).map((u, uIdx) => this.resolveExportImageUrl(u, savedRowUrls[uIdx] || savedRow.sku_image_url, imagesEdited));
      return Object.assign({}, row, {
        sku_image_url: this.resolveExportImageUrl(row.sku_image_url, savedRow.sku_image_url || savedRowUrls[0], imagesEdited),
        sku_image_urls: skuImageUrls
      });
    });

    return Object.assign({}, live, {
      main_image_url: mainImage,
      gallery_image_urls: gallery,
      detail_image_urls: details,
      sku: skus
    });
  }

  /** Build the complete backend JSON export document for download or sync. */
  createExportPayload(payload) {
    const source = payload && typeof payload === "object" ? payload : {};
    const rawRecords = this.asArray(source.records);
    const records = [];
    for (let index = 0; index < rawRecords.length; index += 1) {
      records.push(this.buildExportRecord(rawRecords[index]));
    }
    return {
      version: Number(source.version || 1),
      exported_at: new Date().toISOString(),
      updated_at: source.updated_at || "",
      count: records.length,
      records: records,
      mappings: this.asArray(source.mappings),
      update_instruction: source.update_instruction || null
    };
  }

  /** Convert one raw cache record into a ready-to-render product ViewModel. */
  normalizeRecord(record) {
    const stored = record && typeof record === "object" ? record : {};
    const source = stored.source_data && typeof stored.source_data === "object" ? stored.source_data : {};
    const platform = String(stored.platform || "").toLowerCase();
    const canonical = ProductContract.buildCanonicalCollectedJson(source, platform);
    const is1688 = platform === "1688";
    const isTikTok = platform === "tiktok";
    const productObj = source.product && typeof source.product === "object" ? source.product : {};
    const goods = source.goods || {};
    const shop = source.shop || source.mall || source.seller || {};
    const rawDetail = source.rawJson && source.rawJson.detailDescription ? source.rawJson.detailDescription : {};
    const gallerySource = canonical.gallery_image_urls;
    const detailSource = canonical.detail_image_urls;
    const gallery = stored.gallery_image_urls ? this.readImageUrls(stored.gallery_image_urls) : this.readImageUrls(gallerySource);
    let details = stored.detail_image_urls ? this.readImageUrls(stored.detail_image_urls) : this.readImageUrls(detailSource);
    if (!details.length && is1688) {
      details = this.readImageUrls(rawDetail.imageUrls);
    }
    const skuSource = stored.sku || canonical.sku;
    const listing = this.normalizeListing(stored.listing_json || source.listing);
    const sourcePage = source.page && typeof source.page === "object" ? source.page : {};
    const sourceLocale = sourcePage.locale && typeof sourcePage.locale === "object" ? sourcePage.locale : {};
    const originalCurrency = stored.original_currency || source.original_currency || sourceLocale.currency || (isTikTok ? (sourcePage.currency || productObj.currency || "GBP") : "CNY");
    const priceCurrency = stored.price_currency || source.price_currency || "CNY";
    return {
      main_id: stored.main_id === undefined ? stored.mainid || "" : stored.main_id,
      platform_id: stored.platform_id === undefined ? "" : stored.platform_id,
      platform: stored.platform || "",
      source_channel: stored.source_channel || "",
      version: Number(stored.version || 1),
      score: stored.score ?? stored.collected_json?.score ?? source.score ?? source.scoring?.score ?? null,
      prior_score: stored.prior_score ?? null,
      linked_temu_platform_id: stored.linked_temu_platform_id || "",
      bound_1688_platform_id: stored.bound_1688_platform_id || "",
      product_id: stored.product_id || canonical.product_id || "",
      product_name: listing.title || stored.product_name || canonical.product_name || "未命名商品",
      ...productFacts(stored),
      product_category: this.extractCategoryText(stored, source, platform),
      category_ids: this.extractCategoryIds(stored, source, platform),
      sku: this.normalizeSkus(skuSource),
      original_currency: originalCurrency,
      price_currency: priceCurrency,
      price_conversion_label: this.getPriceConversionLabel(originalCurrency, priceCurrency),
      price_update_time: stored.price_update_time || source.price_update_time || "",
      main_image_url: stored.main_image_url || source.mainImageUrl || gallery[0] || "",
      original_main_image_url: stored.original_main_image_url || stored.collected_json?.main_image_url || canonical.main_image_url || gallerySource[0] || "",
      images_edited: Boolean(stored._images_edited),
      gallery_image_urls: gallery,
      detail_image_urls: details,
      detail_description_url: stored.detail_description_url || source.detailDescriptionUrl || rawDetail.detailUrl || "",
      shop_name: stored.shop_name || shop.name || shop.mallName || "",
      attributes_json: this.asArray(stored.attributes_json || source.attributes || (isTikTok ? productObj.specifications : goods.goodsProperty)),
      package_spec: source.packageSpec && typeof source.packageSpec === "object"
        ? source.packageSpec
        : (source.rawJson && source.rawJson.packageSpec && typeof source.rawJson.packageSpec === "object" ? source.rawJson.packageSpec : null),
      listing_json: listing,
      matched_1688: stored.matched_1688 && typeof stored.matched_1688 === "object" ? stored.matched_1688 : null,
      page_url: stored.page_url || source.pageUrl || source.page && source.page.url || "",
      collected_at: this.extractCollectedAt(stored, source, platform)
    };
  }

  /** Create the complete workbench ViewModel without frontend domain processing. */
  createWorkbench(payload) {
    const source = payload && typeof payload === "object" ? payload : {};
    const rawRecords = this.asArray(source.records);
    const records = [];
    for (let index = 0; index < rawRecords.length; index += 1) {
      records.push(this.normalizeRecord(rawRecords[index]));
    }
    const suppliers = new Map(records.filter(record => record.platform === "1688").map(record => [String(record.platform_id), record]));
    const toSimilarLinks = (candidates, boundOfferId) => (Array.isArray(candidates) ? candidates : []).slice(0, 3).map((c, idx) => ({
      rank: idx + 1,
      offer_id: String(c.offer_id || ""),
      url: String(c.detail_url || (c.offer_id ? "https://detail.1688.com/offer/" + c.offer_id + ".html" : "")),
      img: String(c.image_url || ""),
      price: String(c.price || ""),
      similarity_pct: Number(c.similarity_pct || (Number(c.similarity || 0) * 100) || 0),
      bound: Boolean(boundOfferId && String(c.offer_id || "") === String(boundOfferId))
    }));
    const toSupplierSkus = (supplier) => (supplier && Array.isArray(supplier.sku) ? supplier.sku : []).map(sku => ({
      ...sku,
      sub1: sku.SubSku1,
      sub2: sku.SubSku2,
      price: sku.sku_price,
      stock: sku.sku_stock,
      weight: sku.sku_weight,
      l: sku.sku_length,
      w: sku.sku_width,
      h: sku.sku_height,
      img: sku.sku_image_url
    }));
    const parseSpecFallbackFromSkus = (skus) => {
      const out = { weight: "", length: "", width: "", height: "" };
      for (const s of (Array.isArray(skus) ? skus : [])) {
        const text = [s?.sub1, s?.SubSku1, s?.sub2, s?.SubSku2, s?.specAttrs].filter(Boolean).join(" ");
        if (!text) continue;
        if (out.weight === "") {
          const wm = text.match(/(\d+(?:\.\d+)?)\s*(kg|千克|公斤|g|克)(?![a-zA-Z])/i);
          if (wm) {
            const v = parseFloat(wm[1]);
            if (Number.isFinite(v) && v > 0) {
              out.weight = Math.round((/kg|千克|公斤/i.test(wm[2]) ? v * 1000 : v) * 100) / 100;
            }
          }
        }
        if (out.length === "" && out.width === "" && out.height === "") {
          const toCm = (n, u) => {
            const num = parseFloat(n);
            if (!Number.isFinite(num) || num <= 0) return "";
            const ul = String(u || "cm").toLowerCase();
            if (ul === "mm" || ul === "毫米") return Math.round((num / 10) * 100) / 100;
            if (ul === "m" || ul === "米") return Math.round((num * 100) * 100) / 100;
            return Math.round(num * 100) / 100;
          };
          const t3 = text.match(/(\d+(?:\.\d+)?)\s*(mm|cm|厘米|毫米|公分)?\s*[*×xX]\s*(\d+(?:\.\d+)?)\s*(mm|cm|厘米|毫米|公分)?\s*[*×xX]\s*(\d+(?:\.\d+)?)\s*(mm|cm|厘米|毫米|公分)?/i);
          if (t3) {
            const u = t3[6] || t3[4] || t3[2] || "cm";
            out.length = toCm(t3[1], t3[2] || u);
            out.width = toCm(t3[3], t3[4] || u);
            out.height = toCm(t3[5], t3[6] || u);
          } else {
            const t2 = text.match(/(\d+(?:\.\d+)?)\s*(mm|cm|厘米|毫米|公分)?\s*[*×xX]\s*(\d+(?:\.\d+)?)\s*(mm|cm|厘米|毫米|公分)/i);
            if (t2) {
              const u = t2[4] || t2[2] || "cm";
              out.length = toCm(t2[1], t2[2] || u);
              out.width = toCm(t2[3], u);
            } else {
              const t1 = text.match(/(\d+(?:\.\d+)?)\s*(cm|厘米|mm|毫米)(?![a-zA-Z])/i);
              if (t1) out.length = toCm(t1[1], t1[2]);
            }
          }
        }
        if (out.weight !== "" && out.length !== "") break;
      }
      return out;
    };
    const buildPackageSpec = (supplier, matched) => {
      const dd = matched && matched.detail_data && typeof matched.detail_data === "object" ? matched.detail_data : {};
      const ps = supplier && supplier.package_spec && typeof supplier.package_spec === "object" ? supplier.package_spec : {};
      const skuList = (matched && Array.isArray(matched.skus) && matched.skus.length)
        ? matched.skus
        : (supplier && Array.isArray(supplier.sku) ? supplier.sku : []);
      const firstPositive = (...vals) => {
        for (const v of vals) {
          if (v === undefined || v === null || v === "") continue;
          const n = Number(v);
          if (Number.isFinite(n) && n > 0) return Math.round(n * 100) / 100;
        }
        return "";
      };
      const firstSkuW = firstPositive(...skuList.map(s => s?.sku_weight ?? s?.weight));
      const firstSkuL = firstPositive(...skuList.map(s => s?.sku_length ?? s?.l ?? s?.length));
      const firstSkuWi = firstPositive(...skuList.map(s => s?.sku_width ?? s?.w ?? s?.width));
      const firstSkuH = firstPositive(...skuList.map(s => s?.sku_height ?? s?.h ?? s?.height));
      const fallback = parseSpecFallbackFromSkus(skuList);
      const weight = firstPositive(ps.weight, dd.weight, firstSkuW, fallback.weight);
      const length = firstPositive(ps.length, dd.length, firstSkuL, fallback.length);
      const width = firstPositive(ps.width, dd.width, firstSkuWi, fallback.width);
      const height = firstPositive(ps.height, dd.height, firstSkuH, fallback.height);
      const source = String(ps.source || dd.spec_source || ((weight !== "" || length !== "" || width !== "" || height !== "") ? "sku_spec" : ""));
      return { weight, length, width, height, source };
    };
    for (const record of records) {
      if (record.platform === "1688") continue;
      const supplier = record.bound_1688_platform_id ? suppliers.get(String(record.bound_1688_platform_id)) : null;
      record.bound_1688_has_page = Boolean(supplier && supplier.page_url);
      if (!record.matched_1688 && supplier) {
        const skus = toSupplierSkus(supplier);
        record.matched_1688 = {
          status: "matched",
          offer_id: supplier.platform_id,
          similarity_pct: null,
          product_name: supplier.product_name,
          shop_name: supplier.shop_name,
          detail_url: supplier.page_url || "https://detail.1688.com/offer/" + supplier.platform_id + ".html",
          gallery: supplier.gallery_image_urls,
          similar_links: [],
          skus,
          package_spec: buildPackageSpec(supplier, { skus })
        };
      } else if (record.matched_1688 && typeof record.matched_1688 === "object") {
        const m = record.matched_1688;
        if (supplier) {
          if (!Array.isArray(m.gallery) || !m.gallery.length) m.gallery = supplier.gallery_image_urls;
          if (!Array.isArray(m.skus) || !m.skus.length) m.skus = toSupplierSkus(supplier);
        }
        if ((!Array.isArray(m.skus) || !m.skus.length) && m.status === "matched" && (m.min_price !== "" || m.price !== "")) {
          const fallbackPrice = m.min_price !== undefined && m.min_price !== null && m.min_price !== "" ? m.min_price : m.price;
          if (fallbackPrice !== undefined && fallbackPrice !== null && fallbackPrice !== "" && Number.isFinite(Number(fallbackPrice))) {
            m.skus = [{ sub1: "参考规格", price: Number(fallbackPrice), stock: "", img: m.image_url || "" }];
          }
        }
        if (!Array.isArray(m.gallery) || !m.gallery.length) {
          m.gallery = m.image_url ? [m.image_url] : [];
        }
        if (!Array.isArray(m.similar_links) || !m.similar_links.length) {
          m.similar_links = toSimilarLinks(m.candidates, m.offer_id);
        }
        m.package_spec = buildPackageSpec(supplier, m);
      }
      const autoSpec = record.matched_1688 && record.matched_1688.package_spec;
      if (autoSpec && Array.isArray(record.sku) && record.sku.length) {
        const hasPos = v => v !== undefined && v !== null && v !== "" && Number.isFinite(Number(v)) && Number(v) > 0;
        for (const sku of record.sku) {
          if (!sku || typeof sku !== "object") continue;
          if (hasPos(autoSpec.weight) && !hasPos(sku.sku_weight)) sku.sku_weight = autoSpec.weight;
          if (hasPos(autoSpec.length) && !hasPos(sku.sku_length)) sku.sku_length = autoSpec.length;
          if (hasPos(autoSpec.width) && !hasPos(sku.sku_width)) sku.sku_width = autoSpec.width;
          if (hasPos(autoSpec.height) && !hasPos(sku.sku_height)) sku.sku_height = autoSpec.height;
        }
      }
    }
    return {
      version: Number(source.version || 1),
      updated_at: source.updated_at || "",
      records: records,
      mappings: this.asArray(source.mappings),
      update_instruction: source.update_instruction || null
    };
  }
}

module.exports = { ViewModelService: ViewModelService };
