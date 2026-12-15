const { requireTenantId, runWithTenantContext } = require("../db/tenant-context");

/** Collection service that converts raw extension captures into canonical cache records. */
class CollectionService {
  /** Store persistence, ViewModel and realtime dependencies. */
  constructor(options) {
    const settings = options || {};
    this.repository = settings.repository;
    this.viewModels = settings.viewModels;
    this.events = settings.events;
    this.images = settings.images;
    this.currency = settings.currency || null;
    this.riskWords = settings.riskWords || null;
    this.permanentProducts = settings.permanentProducts || null;
    this.operations = settings.operations || null;
    this.authService = settings.authService || null;
  }

  /** Safely persist extracted minimal JSON to permanent archive without blocking workspace mutations. */
  _archivePermanent(record, options = {}) {
    if (!this.permanentProducts || !record || typeof record !== "object") return;
    try {
      const tenantId = requireTenantId();
      this.permanentProducts.upsertProduct(tenantId, record, options);
    } catch (err) {
      console.warn("[permanent-products] collection archive skipped:", String(err && err.message || err));
    }
  }

  /** Start image caching after the collection payload has been committed. */
  scheduleImageCache(record, requestId) {
    // Original URLs remain metadata. The extension/browser owns complete image downloads.
  }

  /** Cache one collected record without blocking the collection response. */
  async cacheRecordImagesInBackground(platform, platformId, productId, requestId) {
    const identity = { platform, platformId };
    const record = this.repository.findProduct(identity);
    if (!record || String(record.product_id || "") !== String(productId || "")) return;
    const expectedVersion = Number(record.version || 1);
    await this.images.cacheRecordImages(record);
    const transaction = await this.repository.mutateProduct(identity, current => {
      if (!current || String(current.product_id || "") !== String(productId || "") || Number(current.version || 1) !== expectedVersion) {
        return { cached: false, skipWrite: true };
      }
      this.copyCachedImageFields(current, record);
      return { cached: true };
    });
    if (!transaction.result.cached || !transaction.updated) return;
    this.events.publish({ resource: "product", action: "images_cached", ids: [platform, platformId], version: transaction.version }, requestId);
  }

  /** Copy only image-related fields from the completed background cache job. */
  copyCachedImageFields(target, source) {
    target.main_image_url = source.main_image_url;
    target.gallery_image_urls = source.gallery_image_urls;
    target.detail_image_urls = source.detail_image_urls;
    target.sku = source.sku;
    target.source_data = source.source_data;
  }

  /** Read the next positive identifier from one cache field. */
  getNextIdentifier(records, fieldName, platform) {
    let maximum = 0;
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index] || {};
      if (platform && String(record.platform) !== String(platform)) {
        continue;
      }
      const value = Number(record[fieldName] || 0);
      if (Number.isFinite(value) && value > maximum) {
        maximum = value;
      }
    }
    return maximum + 1;
  }

  /** Resolve the stable source product identifier from a raw collector payload. */
  getProductId(platform, source) {
    if (platform === "1688") {
      return String(source.offerId || source.pageUrl || "");
    }
    if (platform === "tiktok") {
      const product = source.product || {};
      const page = source.page || {};
      return String(product.productId || product.goodsId || page.productId || page.goodsId || (source.rawProductInfo && source.rawProductInfo.product_id) || page.url || "");
    }
    const goods = source.goods || {};
    const page = source.page || {};
    return String(goods.itemId || goods.goodsId || page.goodsId || page.url || "");
  }

  /** Resolve the source product name without frontend interpretation. */
  getProductName(platform, source) {
    if (platform === "1688") {
      return String(source.productName || "");
    }
    if (platform === "tiktok") {
      const product = source.product || {};
      return String(product.title || (source.rawProductInfo && source.rawProductInfo.title) || (source.goods && source.goods.goodsName) || "");
    }
    const goods = source.goods || {};
    return String(goods.goodsName || "");
  }

  /** Find an existing canonical record by platform and source product identity. */
  findExisting(records, platform, productId) {
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index] || {};
      if (String(record.platform) === String(platform)
        && String(record.product_id || "") === String(productId || "")) {
        return record;
      }
    }
    return null;
  }

  /** Return the stable server cache key for one canonical product record. */
  getRecordCacheKey(record, index) {
    const item = record || {};
    const platform = String(item.platform || "").toLowerCase();
    const productId = String(item.product_id || "");
    if (productId) {
      return "product:" + platform + ":" + productId;
    }
    const platformId = String(item.platform_id || "");
    if (platformId) {
      return "platform:" + platform + ":" + platformId;
    }
    return "record:" + platform + ":" + String(item.main_id || item.mainid || index);
  }

  /** Remove historical duplicate server cache rows while retaining the newest row. */
  dedupeRecords(records) {
    const source = Array.isArray(records) ? records : [];
    const result = [];
    const keyIndexes = {};
    for (let index = 0; index < source.length; index += 1) {
      const item = source[index] || {};
      const key = this.getRecordCacheKey(item, index);
      if (Object.prototype.hasOwnProperty.call(keyIndexes, key)) {
        result[keyIndexes[key]] = item;
        continue;
      }
      keyIndexes[key] = result.length;
      result.push(item);
    }
    return result;
  }

  /** Find one record by its platform-local identifier. */
  findByPlatformId(records, platform, platformId) {
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index] || {};
      if (String(record.platform) === String(platform)
        && String(record.platform_id) === String(platformId)) {
        return record;
      }
    }
    return null;
  }

  /** Find one record by its global main identifier. */
  findByMainId(records, platform, mainId) {
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index] || {};
      if (String(record.platform) === String(platform)
        && String(record.main_id || record.mainid || "") === String(mainId || "")) {
        return record;
      }
    }
    return null;
  }

  /** Upsert one raw collection and optionally bind it to exactly one Temu product. */
  async collect(input, requestId, { quota, sourceChannel, insertOnly = false } = {}) {
    const intent = this.operations?.intent("collect", input);
    const previous = this.operations?.match(intent);
    if (previous) return this.operationResult(previous);
    const platform = String(input.platform || "").toLowerCase();
    const source = input.source_data && typeof input.source_data === "object" ? input.source_data : {};
    const clientCollectedJson = input.collected_json && typeof input.collected_json === "object" ? input.collected_json : null;
    const priceInfo = this.currency ? await this.currency.normalizeSourcePrices(source, platform) : null;
    const service = this;
    const transaction = await this.repository.mutateCollection({ platform, productId: service.getProductId(platform, source),
      targetMainId: input.target_temu_main_id ? String(input.target_temu_main_id) : "",
      targetPlatformId: input.target_temu_platform_id ? String(input.target_temu_platform_id) : "" }, function mutateCollection(payload, identifiers) {
      const replay = service.operations?.match(intent);
      if (replay) return { skipWrite: true, operation: replay };
      if (insertOnly && platform === "1688") {
        const existing = service.findExisting(payload.records, platform, service.getProductId(platform, source));
        if (existing) return { skipWrite: true, existing };
      }
      // Nested billing savepoints share this handle; quota, product, binding and receipt commit together.
      if (quota && service.authService) service.authService.consumeDailyQuota(quota.tenantId, "collected_count", 1, quota.limit);
      payload.records = service.dedupeRecords(payload.records);
      const records = payload.records;
      const productId = service.getProductId(platform, source);
      let record = service.findExisting(records, platform, productId);
      if (!record) {
        record = {
          main_id: identifiers ? identifiers.main_id : service.getNextIdentifier(records, "main_id", ""),
          platform_id: identifiers ? identifiers.platform_id : service.getNextIdentifier(records, "platform_id", platform),
          platform: platform,
          product_id: productId,
          product_name: service.getProductName(platform, source),
          version: 1,
          source_data: source,
          bound_1688_platform_id: "",
          linked_temu_platform_id: ""
        };
        records.push(record);
      } else {
        record.source_data = source;
        record.product_name = service.getProductName(platform, source) || record.product_name;
        record.version = Number(record.version || 1) + 1;
        delete record._images_edited;
      }
      if (sourceChannel) record.source_channel = sourceChannel;
      if (service.currency && priceInfo) {
        const sourceRows = platform === "1688" ? source.skuRows : (platform === "tiktok" ? source.skus : source.sku);
        if (Array.isArray(record.sku) && Array.isArray(sourceRows)) {
          service.currency.syncStoredSkuPrices(record.sku, sourceRows);
        }
        record.original_currency = priceInfo.original_currency;
        record.price_currency = priceInfo.price_currency;
        record.price_update_time = priceInfo.update_time;
      }
      const rawIncomingScore = clientCollectedJson && clientCollectedJson.score !== undefined && clientCollectedJson.score !== null && clientCollectedJson.score !== ""
        ? Number(clientCollectedJson.score)
        : (source.score !== undefined && source.score !== null && source.score !== "" ? Number(source.score) : NaN);
      if (Number.isFinite(rawIncomingScore)) {
        const pct = rawIncomingScore > 0 && rawIncomingScore <= 1 ? rawIncomingScore * 100 : rawIncomingScore;
        record.score = Math.max(0, Math.min(100, Math.round(pct * 10) / 10));
      }
      const canonicalJson = service.viewModels.buildCanonicalCollectedJson(record, clientCollectedJson);
      const savedAtIso = new Date().toISOString();
      record.saved_at = savedAtIso;
      if (record.score === undefined && canonicalJson.score !== undefined && canonicalJson.score !== null) {
        record.score = canonicalJson.score;
      }
      record.product_category = canonicalJson.product_category;
      record.category_ids = canonicalJson.category_ids;
      record.shop_name = canonicalJson.shop_name;
      record.shop_rating = canonicalJson.shop_rating;
      record.review_count = canonicalJson.review_count;
      record.sales_count = canonicalJson.sales_count;
      record.delivery_json = canonicalJson.delivery_json;
      record.attributes_json = canonicalJson.attributes_json;
      record.page_url = canonicalJson.page_url;
      record.collected_at = canonicalJson.collected_at;
      record.collected_json = canonicalJson;

      let temuRecord = null;
      if (platform === "1688" && (input.target_temu_platform_id || input.target_temu_main_id)) {
        let targetTemu = null;
        if (input.target_temu_main_id) {
          targetTemu = service.findByMainId(records, "temu", input.target_temu_main_id)
            || service.findByMainId(records, "tiktok", input.target_temu_main_id)
            || service.findByMainId(records, "shein", input.target_temu_main_id);
        }
        if (!targetTemu && input.target_temu_platform_id) {
          targetTemu = service.findByPlatformId(records, "temu", input.target_temu_platform_id)
            || service.findByPlatformId(records, "tiktok", input.target_temu_platform_id)
            || service.findByPlatformId(records, "shein", input.target_temu_platform_id);
        }
        if (!targetTemu) {
          const targetError = new Error("找不到待绑定的主商品。");
          targetError.statusCode = 404;
          throw targetError;
        }
        if (input.expected_target_version !== undefined && Number(targetTemu.version || 1) !== input.expected_target_version) {
          throw Object.assign(new Error("主商品已被更新，请重新核对后绑定货源。"), { statusCode: 409, code: "VERSION_CONFLICT" });
        }
        // Both offers can be shared. Rebind the target without repurposing or deleting either offer.
        temuRecord = service.bindOneToOne(records, record, targetTemu.platform_id, targetTemu.platform);
        record.collected_json = Object.assign({}, record.collected_json, {
          main_id: record.main_id,
          platform_id: record.platform_id,
          linked_temu_platform_id: record.linked_temu_platform_id,
          version: record.version
        });
        if (temuRecord && temuRecord.collected_json && typeof temuRecord.collected_json === "object") {
          temuRecord.collected_json = Object.assign({}, temuRecord.collected_json, {
            bound_1688_platform_id: temuRecord.bound_1688_platform_id,
            version: temuRecord.version
          });
        }
      }
      return {
        record: record,
        temuRecord: temuRecord,
        operation: service.operations?.commit(intent, record, temuRecord) || null
      };
    });
    if (transaction.result.existing) {
      const { platform, platform_id, version } = transaction.result.existing;
      return { existing: true, product: { platform, platform_id, version } };
    }
    if (transaction.result.skipWrite) return this.operationResult(transaction.result.operation);
    const record = transaction.result.record;
    const temuRecord = transaction.result.temuRecord;
    this._archivePermanent(record, { sourceAction: platform === "1688" && temuRecord ? "collect_1688_bind" : "collect", markDeleted: false });
    if (temuRecord) {
      this._archivePermanent(temuRecord, { sourceAction: "bind_1688", markDeleted: false });
    }
    this.scheduleImageCache(record, requestId);
    const ids = [platform, String(record.platform_id)];
    if (temuRecord) {
      ids.push(String(temuRecord.platform || "temu"), String(temuRecord.platform_id));
    }
    this.events.publish({ resource: "product", action: temuRecord ? "bound" : "collected", ids: ids, version: Number(transaction.payload.version || 1) }, requestId);
    const productVm = this.viewModels.normalizeRecord(record);
    if (this.riskWords && String(productVm.platform || "").toLowerCase() !== "1688") {
      productVm.compliance = this.riskWords.evaluateProductCompliance(productVm);
    }
    return this.resign({
      product: productVm,
      bound_temu: temuRecord ? this.viewModels.normalizeRecord(temuRecord) : null,
      collected_json: record.collected_json || null,
      source_data: record.source_data,
      operation: transaction.result.operation
    });
  }

  /** Resign cached image URLs when the image service is available. */
  resign(value) {
    return this.images && typeof this.images.resignValue === "function" ? this.images.resignValue(value) : value;
  }

  /** A receipt proves this operation; fresh product data must still match its full identity. */
  operationResult(operation) {
    const read = identity => {
      if (!identity) return null;
      const row = this.repository.findProduct({ platform: identity.platform, platformId: identity.platform_id });
      return row && String(row.main_id) === String(identity.main_id) && String(row.product_id) === String(identity.product_id) ? row : null;
    };
    const record = read(operation.product), bound = read(operation.bound_temu);
    return this.resign({ operation, product: record ? this.viewModels.normalizeRecord(record) : null,
      bound_temu: bound ? this.viewModels.normalizeRecord(bound) : null,
      source_data: record?.source_data || null, collected_json: record?.collected_json || null });
  }

  getOperation(operationId) {
    if (!/^[a-zA-Z0-9_-]{16,100}$/.test(String(operationId))) throw Object.assign(new Error("操作 ID 无效"), { statusCode: 400 });
    const operation = this.operations?.find(operationId);
    if (!operation) throw Object.assign(new Error("尚未找到本次操作回执"), { statusCode: 404, code: "OPERATION_NOT_FOUND" });
    return this.operationResult(operation);
  }

  /** Extract positive weight (g) and L/W/H (cm) from a 1688 record. */
  extractAliPackageSpec(aliRecord) {
    const src = aliRecord && aliRecord.source_data && typeof aliRecord.source_data === "object" ? aliRecord.source_data : {};
    const ps = src.packageSpec && typeof src.packageSpec === "object"
      ? src.packageSpec
      : (src.rawJson && src.rawJson.packageSpec && typeof src.rawJson.packageSpec === "object" ? src.rawJson.packageSpec : {});
    const skus = Array.isArray(aliRecord && aliRecord.sku) && aliRecord.sku.length
      ? aliRecord.sku
      : (Array.isArray(src.skuRows) && src.skuRows.length ? src.skuRows : (aliRecord && aliRecord.collected_json && Array.isArray(aliRecord.collected_json.sku) ? aliRecord.collected_json.sku : []));
    const firstPositive = (...vals) => {
      for (const v of vals) {
        if (v === undefined || v === null || v === "") continue;
        const n = Number(v);
        if (Number.isFinite(n) && n > 0) return Math.round(n * 100) / 100;
      }
      return "";
    };
    return {
      weight: firstPositive(ps.weight, ...skus.map(s => s && (s.sku_weight ?? s.weight))),
      length: firstPositive(ps.length, ...skus.map(s => s && (s.sku_length ?? s.l ?? s.length))),
      width: firstPositive(ps.width, ...skus.map(s => s && (s.sku_width ?? s.w ?? s.width))),
      height: firstPositive(ps.height, ...skus.map(s => s && (s.sku_height ?? s.h ?? s.height)))
    };
  }

  /** Auto-fill missing Temu/TikTok SKU weight (g) and L/W/H (cm) from bound 1688 supplier without overwriting existing values. */
  fillMissingPackageSpecFromAli(temuRecord, aliRecord) {
    if (!temuRecord || !aliRecord) return false;
    const pkg = this.extractAliPackageSpec(aliRecord);
    if (pkg.weight === "" && pkg.length === "" && pkg.width === "" && pkg.height === "") return false;
    if (!Array.isArray(temuRecord.sku) || !temuRecord.sku.length) {
      const normalized = this.viewModels && typeof this.viewModels.normalizeRecord === "function"
        ? this.viewModels.normalizeRecord(temuRecord)
        : null;
      if (normalized && Array.isArray(normalized.sku) && normalized.sku.length) {
        temuRecord.sku = normalized.sku.map(row => Object.assign({}, row));
      }
    }
    if (!Array.isArray(temuRecord.sku) || !temuRecord.sku.length) return false;
    const hasPositive = v => v !== undefined && v !== null && v !== "" && Number.isFinite(Number(v)) && Number(v) > 0;
    let changed = false;
    for (let i = 0; i < temuRecord.sku.length; i += 1) {
      const row = temuRecord.sku[i];
      if (!row || typeof row !== "object") continue;
      if (pkg.weight !== "" && !hasPositive(row.sku_weight ?? row.weight)) {
        row.sku_weight = pkg.weight;
        changed = true;
      }
      if (pkg.length !== "" && !hasPositive(row.sku_length ?? row.length)) {
        row.sku_length = pkg.length;
        changed = true;
      }
      if (pkg.width !== "" && !hasPositive(row.sku_width ?? row.width)) {
        row.sku_width = pkg.width;
        changed = true;
      }
      if (pkg.height !== "" && !hasPositive(row.sku_height ?? row.height)) {
        row.sku_height = pkg.height;
        changed = true;
      }
    }
    if (changed && temuRecord.collected_json && Array.isArray(temuRecord.collected_json.sku)) {
      for (let i = 0; i < temuRecord.collected_json.sku.length; i += 1) {
        const dst = temuRecord.collected_json.sku[i];
        const srcRow = temuRecord.sku[i];
        if (!dst || !srcRow) continue;
        if (pkg.weight !== "" && !hasPositive(dst.sku_weight)) dst.sku_weight = srcRow.sku_weight;
        if (pkg.length !== "" && !hasPositive(dst.sku_length)) dst.sku_length = srcRow.sku_length;
        if (pkg.width !== "" && !hasPositive(dst.sku_width)) dst.sku_width = srcRow.sku_width;
        if (pkg.height !== "" && !hasPositive(dst.sku_height)) dst.sku_height = srcRow.sku_height;
      }
    }
    return changed;
  }

  /** Bind one 1688 supplier record to one Temu/TikTok/SHEIN product (multiple products may share one 1688 offer). */
  bindOneToOne(records, aliRecord, temuPlatformId, targetPlatform) {
    const temuRecord = targetPlatform
      ? this.findByPlatformId(records, targetPlatform, temuPlatformId)
      : (this.findByPlatformId(records, "temu", temuPlatformId) || this.findByPlatformId(records, "tiktok", temuPlatformId) || this.findByPlatformId(records, "shein", temuPlatformId));
    if (!temuRecord) {
      const bindingError = new Error("找不到指定 platform_id 的主商品。");
      bindingError.statusCode = 404;
      throw bindingError;
    }
    const previousId = String(temuRecord.bound_1688_platform_id || "");
    const previous = previousId && this.findByPlatformId(records, "1688", previousId);
    if (previous && previous !== aliRecord && String(previous.linked_temu_platform_id || "") === String(temuPlatformId)) {
      const remaining = records.find(item => item !== temuRecord && ["temu", "tiktok", "shein"].includes(item.platform)
        && String(item.bound_1688_platform_id || "") === previousId);
      previous.linked_temu_platform_id = remaining ? String(remaining.platform_id) : "";
      previous.version = Number(previous.version || 1) + 1;
      if (previous.collected_json) {
        previous.collected_json = { ...previous.collected_json, linked_temu_platform_id: previous.linked_temu_platform_id, version: previous.version };
      }
    }
    temuRecord.bound_1688_platform_id = String(aliRecord.platform_id);
    this.fillMissingPackageSpecFromAli(temuRecord, aliRecord);
    temuRecord.version = Number(temuRecord.version || 1) + 1;
    aliRecord.linked_temu_platform_id = String(temuRecord.platform_id);
    aliRecord.version = Number(aliRecord.version || 1) + 1;
    return temuRecord;
  }

  /** Manually bind or unbind a 1688 supplier product with one Temu/TikTok/SHEIN product. */
  async bindManual1688(input, requestId) {
    const temuPlatformId = String(input.temu_platform_id || "").trim();
    const aliPlatformId = String(input.ali_platform_id || "").trim();
    const targetPlatform = input.temu_platform ? String(input.temu_platform).toLowerCase() : "";
    const service = this;
    const transaction = await this.repository.mutate(function mutateManualBinding(payload) {
      payload.records = service.dedupeRecords(payload.records);
      const records = payload.records;
      const temuRecord = targetPlatform
        ? service.findByPlatformId(records, targetPlatform, temuPlatformId)
        : (service.findByPlatformId(records, "temu", temuPlatformId) || service.findByPlatformId(records, "tiktok", temuPlatformId) || service.findByPlatformId(records, "shein", temuPlatformId));
      if (!temuRecord) {
        const err = new Error("找不到指定主商品，无法更新 1688 配对关系。");
        err.statusCode = 404;
        throw err;
      }
      if (!aliPlatformId) {
        const prevAliId = String(temuRecord.bound_1688_platform_id || "");
        temuRecord.bound_1688_platform_id = "";
        temuRecord.version = Number(temuRecord.version || 1) + 1;
        let unboundAli = null;
        for (let index = 0; index < records.length; index += 1) {
          const item = records[index] || {};
          if (item.platform === "1688" && (String(item.platform_id || "") === prevAliId
            || String(item.linked_temu_platform_id || "") === String(temuRecord.platform_id || ""))) {
            const remaining = records.find(other => ["temu", "tiktok", "shein"].includes(other.platform)
              && other !== temuRecord
              && String(other.bound_1688_platform_id || "") === String(item.platform_id || ""));
            item.linked_temu_platform_id = remaining ? String(remaining.platform_id || "") : "";
            item.version = Number(item.version || 1) + 1;
            if (!unboundAli) unboundAli = item;
          }
        }
        return { bound: false, temuRecord: temuRecord, aliRecord: unboundAli };
      }
      const aliRecord = service.findByPlatformId(records, "1688", aliPlatformId);
      if (!aliRecord) {
        const err = new Error("找不到指定的 1688 货源商品。");
        err.statusCode = 404;
        throw err;
      }
      service.bindOneToOne(records, aliRecord, temuRecord.platform_id, temuRecord.platform);
      return { bound: true, temuRecord: temuRecord, aliRecord: aliRecord };
    });

    const res = transaction.result;
    this._archivePermanent(res.temuRecord, { sourceAction: res.bound ? "bind_1688" : "unbind_1688", markDeleted: false });
    if (res.aliRecord) {
      this._archivePermanent(res.aliRecord, { sourceAction: res.bound ? "bind_1688" : "unbind_1688", markDeleted: false });
    }
    const ids = [String(res.temuRecord.platform || "temu"), String(res.temuRecord.platform_id)];
    if (res.aliRecord) {
      ids.push("1688", String(res.aliRecord.platform_id));
    }
    this.events.publish({
      resource: "product",
      action: res.bound ? "bound" : "unbound",
      ids: ids,
      version: Number(transaction.payload.version || 1)
    }, requestId);
    return this.resign({
      bound: res.bound,
      temu: this.viewModels.normalizeRecord(res.temuRecord),
      ali: res.aliRecord ? this.viewModels.normalizeRecord(res.aliRecord) : null,
      workbench: this.viewModels.createWorkbench(transaction.payload)
    });
  }
}

module.exports = { CollectionService: CollectionService };
