const fs = require("fs");
const path = require("path");
const { randomUUID, createHash } = require("node:crypto");
const { requireTenantId } = require("../db/tenant-context");
const { appError } = require("../kernel/errors");
const { productFactsSchema } = require("../schemas/product-draft.schema");

/** Product application service that owns mutations, versions and undo behavior. */
class ProductService {
  /** Store repository, ViewModel and event dependencies. */
  constructor(options) {
    const settings = options || {};
    this.repository = settings.repository;
    this.flow = settings.flow;
    this.viewModels = settings.viewModels;
    this.events = settings.events;
    this.images = settings.images;
    this.riskWords = settings.riskWords || null;
    this.permanentProducts = settings.permanentProducts || null;
    this.operations = settings.operations || null;
    if (this.permanentProducts?.db) this.repository.products.migrateArchivedVersions(this.permanentProducts.db);
  }

  /** Safely persist one product's minimal JSON into the append/upsert-only permanent DB. */
  _archivePermanent(record, options = {}) {
    if (!this.permanentProducts || !record || typeof record !== "object") return;
    try {
      const tenantId = requireTenantId();
      this.permanentProducts.upsertProduct(tenantId, record, options);
    } catch (err) {
      console.warn("[permanent-products] archive skipped:", String(err && err.message || err));
    }
  }

  /** Safely archive a batch of products into permanent_products.db inside one transaction. */
  _archivePermanentBatch(records, options = {}) {
    if (!this.permanentProducts || !Array.isArray(records) || !records.length) return;
    try {
      const tenantId = requireTenantId();
      this.permanentProducts.upsertMany(tenantId, records, options);
    } catch (err) {
      console.warn("[permanent-products] batch archive skipped:", String(err && err.message || err));
    }
  }

  /** Snapshot active tenant records from SQLite into permanent_products.db prior to a directory wipe. */
  _archiveBeforeWorkspaceWipe(options = {}) {
    if (!this.permanentProducts) return;
    try {
      const tenantId = requireTenantId();
      this.permanentProducts.archiveBeforeWorkspaceDelete(tenantId, options);
    } catch (err) {
      console.warn("[permanent-products] pre-wipe archive skipped:", String(err && err.message || err));
    }
  }

  /** Attach server-side risk-word compliance evaluation onto workbench product view models. */
  attachCompliance(vm) {
    if (!this.riskWords || !vm || typeof vm !== "object") return vm;
    if (Array.isArray(vm.records)) {
      for (const rec of vm.records) {
        if (rec && typeof rec === "object" && String(rec.platform || "").toLowerCase() !== "1688") {
          rec.compliance = this.riskWords.evaluateProductCompliance(rec);
        }
      }
      return vm;
    }
    if (vm.platform !== undefined && String(vm.platform || "").toLowerCase() !== "1688") {
      vm.compliance = this.riskWords.evaluateProductCompliance(vm);
    }
    return vm;
  }

  /** Resolve one tenant-isolated temporary restore upload directory dynamically. */
  get restoreUploadDirectory() {
    return path.join(this.repository.cacheDirectory, "runtime", "restore-upload");
  }

  /** Resign cached image URLs in any response payload when an image service is available. */
  resign(value) {
    if (this.images && typeof this.images.resignValue === "function") {
      return this.images.resignValue(value);
    }
    return value;
  }

  /** Return the full workbench ViewModel with fresh signed image URLs for the active tenant. */
  getWorkbench() {
    const vm = this.attachCompliance(this.viewModels.createWorkbench(this.repository.read()));
    return this.resign(vm);
  }

  /** Keep small compliance flags, keyed by real rule content and per-product revision, out of the full workbench path. */
  getWorkbenchSummaryCompliance() {
    const tenantId = requireTenantId(), repository = this.repository.products;
    const stamp = repository.summaryStamp(tenantId);
    const rules = this.riskWords?.getActiveRules ? this.riskWords.getActiveRules() : [];
    const ruleSignature = createHash("sha256").update(JSON.stringify(rules)).digest("hex");
    this.summaryComplianceCaches ||= new Map();
    let cached = this.summaryComplianceCaches.get(tenantId);
    if (cached && cached.stamp === stamp && cached.ruleSignature === ruleSignature) {
      this.summaryComplianceCaches.delete(tenantId); this.summaryComplianceCaches.set(tenantId,cached);
      return cached.rows;
    }
    const identities = repository.listSummaryIdentities(tenantId), old = cached?.ruleSignature === ruleSignature ? cached.rows : new Map();
    const rows = new Map(), changed = [];
    for (const row of identities) {
      const revision = String(row.version) + ":" + row.updated_at;
      const previous = old.get(row.id);
      if (previous?.revision === revision) rows.set(row.id,previous);
      else changed.push(row.id);
    }
    const parseList = value => { try { const parsed=JSON.parse(value); return Array.isArray(parsed)?parsed:value; } catch (_) { return value; } };
    if (changed.length) for (const row of repository.listSummaryRiskInputs(changed,tenantId)) {
      const result = this.riskWords ? this.riskWords.evaluateProductCompliance({
        title: row.title,keywords: parseList(row.keywords || ""),bullet_points: parseList(row.bullet_points || "[]"),description: row.description,
        sku_text: row.sku_text || "",sku_count: row.sku_count,gallery_count: row.gallery_count,detail_count: row.detail_count
      }) : { highCount:0,medCount:0,infoCount:0,has_risk_words:false,score:100,grade:"ready" };
      rows.set(row.id,{ revision:String(row.version)+":"+row.updated_at,compliance: {
        highCount:result.highCount,medCount:result.medCount,infoCount:result.infoCount,has_risk_words:result.has_risk_words,score:result.score,grade:result.grade,
        hits: Array.isArray(result.hits) ? result.hits.slice(0, 6).map(h => ({ term: h.term, severity: h.severity, cat: h.cat || h.category || "", field_label: h.field_label || "" })) : []
      } });
    }
    cached = { stamp,ruleSignature,rows };
    rows.signature=stamp+":"+ruleSignature;
    this.summaryComplianceCaches.delete(tenantId);
    // Bound the cache by tenant count and product count; never retain payloads or SKU arrays.
    if (rows.size <= 100000) this.summaryComplianceCaches.set(tenantId,cached);
    let retained = [...this.summaryComplianceCaches.values()].reduce((sum,entry)=>sum+entry.rows.size,0);
    while (this.summaryComplianceCaches.size>16 || retained>100000) {
      const first=this.summaryComplianceCaches.keys().next().value;
      retained-=this.summaryComplianceCaches.get(first).rows.size;this.summaryComplianceCaches.delete(first);
    }
    return rows;
  }

  getStudioCards({ platform, q }) {
    if ((platform && !["temu", "tiktok", "shein", "1688"].includes(platform)) ||
        (q !== undefined && (typeof q !== "string" || q.length > 200))) {
      throw appError("商品筛选参数无效。", 400, "WORKBENCH_QUERY_INVALID");
    }
    const flags = this.getWorkbenchSummaryCompliance();
    return this.repository.products.listStudioCards({ platform, q }).map(row => ({
      ...row, compliance: flags.get(row.id)?.compliance
    }));
  }

  /** Return a bounded page of list cards while leaving complete SKU data to the indexed product endpoint. */
  getWorkbenchSummary(query = {}) {
    const platform = String(query.platform || "").trim().toLowerCase();
    if (platform && !["temu", "tiktok", "shein", "1688"].includes(platform)) {
      throw Object.assign(new Error("商品平台无效。"), { statusCode: 400, code: "WORKBENCH_QUERY_INVALID" });
    }
    const limit=Number(query.limit ?? 50),offset=Number(query.offset ?? 0),filter=String(query.filter || "all");
    if (!Number.isSafeInteger(limit)||limit<1||limit>100||!Number.isSafeInteger(offset)||offset<0||offset>100000000
      || !["all","ready","risk","unbound","unscored"].includes(filter)|| (query.q!==undefined && typeof query.q!=="string") || String(query.q || "").length>200) {
      throw Object.assign(new Error("商品列表分页或筛选参数无效。"),{statusCode:400,code:"WORKBENCH_QUERY_INVALID"});
    }
    const compliance=this.getWorkbenchSummaryCompliance(),riskIds=[],blockedIds=[];
    for (const [id,row] of compliance) {
      if (row.compliance.has_risk_words) riskIds.push(id);
      if (row.compliance.highCount>0) blockedIds.push(id);
    }
    this.summaryCountCaches ||= new Map();
    const countKey=JSON.stringify([requireTenantId(),String(query.q || "").trim().toLowerCase(),filter,platform]);
    const previousCounts=this.summaryCountCaches.get(countKey);
    const counts=previousCounts?.signature===compliance.signature?previousCounts:undefined;
    const page=this.repository.products.listSummaryPage({limit,offset,filter,platform,q:query.q,riskIds,blockedIds,counts});
    this.summaryCountCaches.delete(countKey);
    this.summaryCountCaches.set(countKey,{signature:compliance.signature,summary:page.summary,total:page.pagination.total});
    while(this.summaryCountCaches.size>64)this.summaryCountCaches.delete(this.summaryCountCaches.keys().next().value);
    const records=page.rows.map(row=>{
      const vm=this.viewModels.normalizeRecord(JSON.parse(row.payload_json));
      const comp=compliance.get(row.id)?.compliance || this.riskWords?.evaluateProductCompliance(vm);
      const matched=vm.matched_1688 ? { status:vm.matched_1688.status,similarity_pct:vm.matched_1688.similarity_pct ?? null,offer_id:vm.matched_1688.offer_id || vm.bound_1688_platform_id || "" }
        : row.has_supply && vm.platform !== "1688" ? {status:"matched",similarity_pct:null,offer_id:vm.bound_1688_platform_id}:null;
      return { _summary:true,source_channel:vm.source_channel,platform:vm.platform,platform_id:vm.platform_id,main_id:vm.main_id,product_id:vm.product_id,version:vm.version,
        product_name:vm.product_name,product_category:vm.product_category,score:vm.score,prior_score:vm.prior_score,
        main_image_url:vm.main_image_url,gallery_image_urls:vm.gallery_image_urls.slice(0,1),gallery_count:Number(row.gallery_count),
        sku_count:Number(row.sku_count),bound_1688_platform_id:vm.bound_1688_platform_id,matched_1688:matched,compliance:comp,
        readiness:{ready:!(comp?.highCount>0)&&Boolean(row.has_supply)&&row.gallery_count>=3,hasMain:Boolean(vm.main_image_url||vm.gallery_image_urls[0]),
          hasSku:row.sku_count>0,hasSupply:Boolean(row.has_supply),hasGallery:row.gallery_count>=3,hasListing:Boolean(vm.listing_json?.title)} };
    });
    return { records: this.images?.resignValue ? this.images.resignValue(records) : records,
      pagination: page.pagination, summary: page.summary, image_storage: this.images?.storageStatus?.() };
  }

  /** Read one product through the tenant-scoped repository without building the workbench. */
  getProduct(platform, platformId) {
    return this.repository.findProduct({ platform, platformId });
  }

  /** Render one product and its bound supplier using indexed identity reads. */
  getProductView(platform, platformId) {
    const record = this.getProduct(platform, platformId);
    if (!record) throw Object.assign(new Error("商品不存在或已被删除。"), { statusCode: 404, code: "PRODUCT_NOT_FOUND" });
    const records = [record];
    if (record.bound_1688_platform_id) {
      const supplier = this.getProduct("1688", record.bound_1688_platform_id);
      if (supplier) records.push(supplier);
    }
    const product = this.attachCompliance(this.viewModels.createWorkbench({ records })).records[0];
    if (this.images?.storageStatus) product.image_storage = this.images.storageStatus(product);
    return this.images?.resignValue ? this.images.resignValue(product) : product;
  }

  /** Return the canonical backend JSON export payload with unedited remote URLs preserved and edited local URLs resigned. */
  getExportJson() {
    const payload = this.viewModels.createExportPayload(this.repository.read());
    if (this.images && typeof this.images.resignValue === "function") {
      return this.images.resignValue(payload);
    }
    return payload;
  }

  /** Clear every product, image, workflow and JSON entry from the cache directory. */
  async clearAll(requestId) {
    if (this.images && typeof this.images.pauseCandidateCache === "function") {
      this.images.pauseCandidateCache();
    }
    try {
      this._archiveBeforeWorkspaceWipe({ sourceAction: "clear_all", markDeleted: true });
      const emptyPayload = await this.repository.clearDirectory();
      if (this.images && typeof this.images.ensureDirectories === "function") {
        this.images.ensureDirectories();
      }
      this.events.publish({ resource: "product", action: "cache_directory_cleared", ids: [], version: 1 }, requestId);
      return this.viewModels.createWorkbench(emptyPayload);
    } finally {
      if (this.images && typeof this.images.resumeCandidateCache === "function") {
        this.images.resumeCandidateCache();
      }
    }
  }

  /** Delete one cached product using its stable platform identifier. */
  async deleteOne(platform, platformId, requestId, version) {
    const expectedVersion = typeof version === "string" && /^[1-9]\d*$/.test(version) ? Number(version) : version;
    if (expectedVersion !== undefined && (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1)) {
      throw appError("删除时请提供有效的商品版本号。", 400, "PRODUCT_VERSION_INVALID");
    }
    const service = this;
    const transaction = await this.repository.mutateSynchronously(function mutateOneProductDelete(payload) {
      const found = service.findRecord(payload.records, platform, platformId);
      if (!found) throw appError("商品不存在或已被删除。", 404, "PRODUCT_NOT_FOUND");
      const currentVersion = Number(found.record.version || 1);
      if (expectedVersion !== undefined && expectedVersion !== currentVersion) {
        throw appError("商品版本已变化，请重新核对后再删除。", 409, "PRODUCT_VERSION_CONFLICT", {
          expected_version: expectedVersion, current_version: currentVersion
        });
      }
      service.repository.createHistorySnapshot(found.record, "delete");
      const deletedRecord = found.record;
      payload.records.splice(found.index, 1);
      return { deletedRecord: deletedRecord };
    });
    this._archivePermanent(transaction.result.deletedRecord, { sourceAction: "delete_one", markDeleted: true });
    if (this.images && typeof this.images.deleteProductCache === "function") {
      this.images.deleteProductCache(transaction.result.deletedRecord);
    }
    if (this.images && typeof this.images.rebuildReferenceIndex === "function") {
      this.images.rebuildReferenceIndex(transaction.payload.records);
    }
    this.events.publish({
      resource: "product",
      action: "deleted",
      ids: [String(platform), String(platformId)],
      version: Number(transaction.payload.version || 1)
    }, requestId);
    return this.resign(this.viewModels.createWorkbench(transaction.payload));
  }

  /** Clear every cached product belonging to one platform. */
  async clearPlatform(platform, requestId) {
    const service = this;
    const transaction = await this.repository.mutateSynchronously(function mutatePlatformClear(payload) {
      const retainedRecords = [];
      const deletedRecords = [];
      for (let index = 0; index < payload.records.length; index += 1) {
        const record = payload.records[index];
        if (String(record.platform) === String(platform)) {
          deletedRecords.push(record);
        } else {
          retainedRecords.push(record);
        }
      }
      if (deletedRecords.length) {
        service.repository.createHistorySnapshot({ platform: platform, platform_id: "all", records: deletedRecords }, "clear_platform");
      }
      payload.records = retainedRecords;
      return { deletedRecords: deletedRecords };
    });
    this._archivePermanentBatch(transaction.result.deletedRecords, { sourceAction: "clear_platform", markDeleted: true });
    if (this.images && typeof this.images.deleteProductCache === "function") {
      const deletedRecords = transaction.result.deletedRecords || [];
      for (let index = 0; index < deletedRecords.length; index += 1) {
        this.images.deleteProductCache(deletedRecords[index]);
      }
    }
    if (this.images && typeof this.images.rebuildReferenceIndex === "function") {
      this.images.rebuildReferenceIndex(transaction.payload.records);
    }
    this.events.publish({
      resource: "product",
      action: "platform_cleared",
      ids: [String(platform)],
      version: Number(transaction.payload.version || 1)
    }, requestId);
    return this.resign(this.viewModels.createWorkbench(transaction.payload));
  }

  /** Prepare downloads before acquiring the tenant write queue. */
  async prepareImportedRecords(records) {
    for (const record of records) {
      if (record && typeof record === "object") {
        if (!record.saved_at) record.saved_at = new Date().toISOString();
        if (!record.collected_json) record.collected_json = this.viewModels.buildCanonicalCollectedJson(record);
      }
      await this.images.cacheRecordImages(record);
    }
  }

  /** Parse and persist an imported JSON document entirely on the backend. */
  async importJson(input, requestId) {
    let imported;
    try {
      imported = JSON.parse(String(input.json_text || ""));
    } catch (error) {
      const parseError = new Error("导入文件不是有效 JSON。");
      parseError.statusCode = 400;
      throw parseError;
    }
    const records = Array.isArray(imported)
      ? imported
      : imported && Array.isArray(imported.records) ? imported.records : [];
    if (!records.length) {
      const emptyError = new Error("JSON 中没有找到商品数组。");
      emptyError.statusCode = 400;
      throw emptyError;
    }
    const importedPayload = imported && typeof imported === "object" && !Array.isArray(imported)
      ? imported
      : { records: records };
    await this.prepareImportedRecords(records);
    const service = this;
    const transaction = await this.repository.mutate(function mutateJsonImport(payload) {
      const previousRecords = Array.isArray(payload.records) ? payload.records.slice() : [];
      service.repository.createHistorySnapshot({ platform: "system", platform_id: "all", records: payload.records }, "import");
      payload.records = records;
      if (Object.prototype.hasOwnProperty.call(importedPayload, "mappings")) {
        payload.mappings = importedPayload.mappings;
      }
      if (Object.prototype.hasOwnProperty.call(importedPayload, "update_instruction")) {
        payload.update_instruction = importedPayload.update_instruction;
      }
      return { previousRecords: previousRecords };
    });
    if (transaction.result && transaction.result.previousRecords && transaction.result.previousRecords.length) {
      this._archivePermanentBatch(transaction.result.previousRecords, { sourceAction: "import_json_replaced", markDeleted: true });
    }
    this._archivePermanentBatch(records, { sourceAction: "import_json", markDeleted: false });
    this.events.publish({ resource: "product", action: "imported", ids: [], version: Number(transaction.payload.version || 1) }, requestId);
    return this.resign(this.viewModels.createWorkbench(transaction.payload));
  }

  /** Restore the original JSON format exported by the browser extension. */
  async restoreJson(input, requestId) {
    return this.importJson(input, requestId);
  }

  /** Normalize a browser-created restore upload id for filesystem use. */
  normalizeRestoreUploadId(uploadId) {
    return String(uploadId || "").replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 80);
  }

  /** Resolve the temporary files used by one chunked restore upload. */
  getRestoreUploadPaths(uploadId) {
    const safeUploadId = this.normalizeRestoreUploadId(uploadId);
    if (!safeUploadId) {
      const uploadError = new Error("恢复上传编号无效。");
      uploadError.statusCode = 400;
      throw uploadError;
    }
    fs.mkdirSync(this.restoreUploadDirectory, { recursive: true });
    return {
      uploadId: safeUploadId,
      payloadPath: path.join(this.restoreUploadDirectory, safeUploadId + ".json.part"),
      metaPath: path.join(this.restoreUploadDirectory, safeUploadId + ".meta.json"),
      dataPath: path.join(this.restoreUploadDirectory, safeUploadId + ".data.json"),
      recordsDirectory: path.join(this.restoreUploadDirectory, safeUploadId + "-records")
    };
  }

  /** Read the current chunked restore upload metadata. */
  readRestoreUploadMeta(metaPath) {
    if (!fs.existsSync(metaPath)) {
      return null;
    }
    try {
      const payload = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      return payload && typeof payload === "object" ? payload : null;
    } catch (error) {
      return null;
    }
  }

  /** Persist the current chunked restore upload metadata. */
  writeRestoreUploadMeta(metaPath, meta) {
    fs.writeFileSync(metaPath, JSON.stringify(meta || {}, null, 2), "utf8");
  }

  /** Remove temporary chunked restore files after success or restart. */
  cleanupRestoreUpload(paths) {
    const targets = paths && typeof paths === "object" ? [paths.payloadPath, paths.metaPath, paths.dataPath] : [];
    for (let index = 0; index < targets.length; index += 1) {
      if (targets[index] && fs.existsSync(targets[index])) {
        fs.unlinkSync(targets[index]);
      }
    }
    if (paths && paths.recordsDirectory && fs.existsSync(paths.recordsDirectory)) {
      fs.rmSync(paths.recordsDirectory, { recursive: true, force: true });
    }
  }

  /** Return the stable temporary filename for one prepared restore record. */
  getRestoreRecordPath(paths, recordIndex) {
    return path.join(paths.recordsDirectory, String(recordIndex).padStart(8, "0") + ".json");
  }

  /** Parse the uploaded JSON once and prepare per-record restore work files. */
  prepareRestoreUpload(paths, meta) {
    let imported;
    try {
      imported = JSON.parse(fs.readFileSync(paths.payloadPath, "utf8"));
    } catch (error) {
      this.cleanupRestoreUpload(paths);
      const parseError = new Error("导入文件不是有效 JSON。");
      parseError.statusCode = 400;
      throw parseError;
    }
    const records = Array.isArray(imported)
      ? imported
      : imported && Array.isArray(imported.records) ? imported.records : [];
    if (!records.length) {
      this.cleanupRestoreUpload(paths);
      const emptyError = new Error("JSON 中没有找到商品数组。");
      emptyError.statusCode = 400;
      throw emptyError;
    }
    if (fs.existsSync(paths.recordsDirectory)) {
      fs.rmSync(paths.recordsDirectory, { recursive: true, force: true });
    }
    fs.mkdirSync(paths.recordsDirectory, { recursive: true });
    for (let recordIndex = 0; recordIndex < records.length; recordIndex += 1) {
      fs.writeFileSync(this.getRestoreRecordPath(paths, recordIndex), JSON.stringify(records[recordIndex] || {}, null, 2), "utf8");
    }
    const importedPayload = imported && typeof imported === "object" && !Array.isArray(imported) ? imported : {};
    const restoreData = {};
    if (Object.prototype.hasOwnProperty.call(importedPayload, "mappings")) {
      restoreData.mappings = importedPayload.mappings;
    }
    if (Object.prototype.hasOwnProperty.call(importedPayload, "update_instruction")) {
      restoreData.update_instruction = importedPayload.update_instruction;
    }
    fs.writeFileSync(paths.dataPath, JSON.stringify(restoreData, null, 2), "utf8");
    fs.unlinkSync(paths.payloadPath);
    const preparedMeta = Object.assign({}, meta, {
      prepared: true,
      restore_started: false,
      total_records: records.length,
      next_record_index: 0,
      updated_at: new Date().toISOString()
    });
    this.writeRestoreUploadMeta(paths.metaPath, preparedMeta);
    return preparedMeta;
  }

  /** Read one prepared restore record from its temporary file. */
  readPreparedRestoreRecord(paths, recordIndex) {
    return JSON.parse(fs.readFileSync(this.getRestoreRecordPath(paths, recordIndex), "utf8"));
  }

  /** Read optional non-record fields retained from the original restore JSON. */
  readPreparedRestoreData(paths) {
    if (!fs.existsSync(paths.dataPath)) {
      return {};
    }
    try {
      const payload = JSON.parse(fs.readFileSync(paths.dataPath, "utf8"));
      return payload && typeof payload === "object" ? payload : {};
    } catch (error) {
      return {};
    }
  }

  /** Append one base64 restore chunk and prepare record batches after the final chunk. */
  async restoreJsonChunk(input, requestId) {
    const chunkIndex = Number(input && input.chunk_index);
    const totalChunks = Number(input && input.total_chunks);
    if (!Number.isInteger(chunkIndex) || !Number.isInteger(totalChunks) || totalChunks < 1 || chunkIndex < 0 || chunkIndex >= totalChunks) {
      const chunkError = new Error("恢复分片序号无效。");
      chunkError.statusCode = 400;
      throw chunkError;
    }
    const paths = this.getRestoreUploadPaths(input.upload_id);
    if (chunkIndex === 0) {
      this.cleanupRestoreUpload(paths);
    }
    const meta = this.readRestoreUploadMeta(paths.metaPath) || {
      upload_id: paths.uploadId,
      total_chunks: totalChunks,
      next_index: 0,
      file_name: String(input.file_name || ""),
      created_at: new Date().toISOString()
    };
    if (Number(meta.total_chunks) !== totalChunks || Number(meta.next_index) !== chunkIndex) {
      const orderError = new Error("恢复分片顺序不一致，请重新选择备份文件。");
      orderError.statusCode = 409;
      throw orderError;
    }
    const chunkBuffer = Buffer.from(String(input.chunk_base64 || ""), "base64");
    if (!chunkBuffer.length) {
      const emptyError = new Error("恢复分片内容为空。");
      emptyError.statusCode = 400;
      throw emptyError;
    }
    fs.appendFileSync(paths.payloadPath, chunkBuffer);
    meta.next_index = chunkIndex + 1;
    meta.updated_at = new Date().toISOString();
    this.writeRestoreUploadMeta(paths.metaPath, meta);
    if (meta.next_index < totalChunks) {
      return {
        done: false,
        prepared: false,
        received_chunks: meta.next_index,
        total_chunks: totalChunks
      };
    }
    const preparedMeta = this.prepareRestoreUpload(paths, meta);
    return {
      done: false,
      prepared: true,
      upload_id: paths.uploadId,
      received_chunks: preparedMeta.next_index,
      total_chunks: totalChunks,
      processed_records: 0,
      total_records: Number(preparedMeta.total_records || 0)
    };
  }

  /** Restore the next prepared record batch and return visible batch progress. */
  async restoreJsonBatch(input, requestId) {
    const paths = this.getRestoreUploadPaths(input && input.upload_id);
    const meta = this.readRestoreUploadMeta(paths.metaPath);
    if (!meta || !meta.prepared) {
      const missingError = new Error("恢复任务不存在或尚未准备完成。");
      missingError.statusCode = 404;
      throw missingError;
    }
    const totalRecords = Number(meta.total_records || 0);
    const startIndex = Number(meta.next_record_index || 0);
    const batchSize = Math.max(1, Math.min(50, Math.floor(Number(input && input.batch_size || 10))));
    const endIndex = Math.min(totalRecords, startIndex + batchSize);
    const batchRecords = [];
    for (let recordIndex = startIndex; recordIndex < endIndex; recordIndex += 1) {
      batchRecords.push(this.readPreparedRestoreRecord(paths, recordIndex));
    }
    const restoreData = this.readPreparedRestoreData(paths);
    await this.prepareImportedRecords(batchRecords);
    const service = this;
    /** Apply one prepared record range to the cache payload. */
    const transaction = await this.repository.mutate(function mutateRestoreBatch(payload) {
      let previousRecords = [];
      if (!meta.restore_started) {
        previousRecords = Array.isArray(payload.records) ? payload.records.slice() : [];
        service.repository.createHistorySnapshot({ platform: "system", platform_id: "all", records: payload.records }, "restore_chunked");
        payload.records = [];
        if (Object.prototype.hasOwnProperty.call(restoreData, "mappings")) {
          payload.mappings = restoreData.mappings;
        }
        if (Object.prototype.hasOwnProperty.call(restoreData, "update_instruction")) {
          payload.update_instruction = restoreData.update_instruction;
        }
      }
      payload.records.push(...batchRecords);
      return { previousRecords: previousRecords };
    });
    if (transaction.result && transaction.result.previousRecords && transaction.result.previousRecords.length) {
      this._archivePermanentBatch(transaction.result.previousRecords, { sourceAction: "restore_json_replaced", markDeleted: true });
    }
    this._archivePermanentBatch(batchRecords, { sourceAction: "restore_json", markDeleted: false });
    meta.restore_started = true;
    meta.next_record_index = endIndex;
    meta.updated_at = new Date().toISOString();
    this.writeRestoreUploadMeta(paths.metaPath, meta);
    const done = endIndex >= totalRecords;
    if (done) {
      this.events.publish({ resource: "product", action: "imported", ids: [], version: Number(transaction.payload.version || 1) }, requestId);
      const workbench = this.resign(this.viewModels.createWorkbench(transaction.payload));
      this.cleanupRestoreUpload(paths);
      return {
        done: true,
        processed_records: endIndex,
        total_records: totalRecords,
        workbench: workbench
      };
    }
    return {
      done: false,
      processed_records: endIndex,
      total_records: totalRecords
    };
  }

  /** Locate a raw record using stable platform identifiers. */
  findRecord(records, platform, platformId) {
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index] || {};
      if (String(record.platform) === String(platform)
        && String(record.platform_id) === String(platformId)) {
        return { record: record, index: index };
      }
    }
    return null;
  }

  /** Locate one raw record by its global main identifier. */
  findRecordByMainId(records, platform, mainId) {
    const list = Array.isArray(records) ? records : [];
    for (let index = 0; index < list.length; index += 1) {
      const record = list[index] || {};
      if (String(record.platform) === String(platform)
        && String(record.main_id || record.mainid || "") === String(mainId || "")) {
        return { record: record, index: index };
      }
    }
    return null;
  }

  /** Save one product module with optimistic concurrency validation. */
  async saveModule(input, requestId) {
    const prepared = this.repository.findProduct({ platform: input.platform, platformId: input.platform_id });
    if (!prepared) { const error = new Error("商品不存在或已被删除。"); error.statusCode = 404; throw error; }
    if (Number(input.version) !== Number(prepared.version || 1)) {
      const error = new Error("商品已被其他操作更新，请刷新后重试。");
      error.statusCode = 409; error.code = "PRODUCT_VERSION_CONFLICT";
      error.details = { expected_version: Number(input.version), current_version: Number(prepared.version || 1), product: this.resign(this.viewModels.normalizeRecord(prepared)) };
      throw error;
    }
    this.applyModule(prepared, input.module, input.data);
    if (input.module === "images" || input.module === "skus") await this.images.cacheEditableRecordImages(prepared);
    const service = this;
    const transaction = await this.repository.mutateProduct({ platform: input.platform, platformId: input.platform_id }, function mutateProductModule(record) {
      const found = record ? { record: record } : null;
      if (!found) {
        const missingError = new Error("商品不存在或已被删除。");
        missingError.statusCode = 404;
        throw missingError;
      }
      const currentVersion = Number(found.record.version || 1);
      if (Number(input.version) !== currentVersion) {
        const conflictError = new Error("商品已被其他操作更新，请刷新后重试。");
        conflictError.statusCode = 409;
        conflictError.code = "PRODUCT_VERSION_CONFLICT";
        conflictError.details = {
          expected_version: Number(input.version),
          current_version: currentVersion,
          product: service.resign(service.viewModels.normalizeRecord(found.record))
        };
        throw conflictError;
      }
      const undoToken = service.repository.createHistorySnapshot(found.record, input.module);
      if (input.module === "images" || input.module === "skus") Object.assign(found.record, prepared);
      else service.applyModule(found.record, input.module, input.data);
      if (input.platform === "1688") found.record.workspace_edited = true;
      found.record.version = currentVersion + 1;
      const productVm = service.viewModels.normalizeRecord(found.record);
      if (service.riskWords && String(productVm.platform || "").toLowerCase() !== "1688") {
        productVm.compliance = service.riskWords.evaluateProductCompliance(productVm);
      }
      return {
        product: productVm,
        undo_token: undoToken
      };
    });
    this.publishModuleUpdate(transaction.record, input.module, requestId);
    return this.resign(transaction.result);
  }

  publishModuleUpdate(record, moduleName, requestId) {
    this._archivePermanent(record, { sourceAction: "module_" + String(moduleName || "update"), markDeleted: false });
    this.events.publish({
      resource: "product",
      action: "updated",
      ids: [String(record.platform), String(record.platform_id)],
      version: record.version
    }, requestId);
  }

  /** Create or update one complete workbench product directly from Free Canvas configuration. */
  async upsertCanvasProduct(input, requestId, { assemblyReceipt, validateBeforeSave } = {}) {
    require("../storage/image-metadata").assertImageMetadataOnly(input);
    const rawPlatform = String(input?.platform || "temu").trim().toLowerCase();
    const platform = ["temu", "tiktok", "shein", "1688"].includes(rawPlatform) ? rawPlatform : "temu";
    const suppliedId = String(input?.platform_id || "").trim();
    const platformId = suppliedId || ("cv-" + Date.now().toString(36) + "-" + randomUUID().slice(0, 6));
    const existing = this.repository.findProduct({ platform, platformId });
    const expected = Number(input.version ?? 0);
    if (suppliedId && input.version === undefined) {
      throw Object.assign(new Error("请提供商品版本。创建指定 ID 的新商品请传版本 0。"), { statusCode: 409, code: "PRODUCT_VERSION_CONFLICT" });
    }
    const assertVersion = current => {
      if (current ? expected !== Number(current.version || 1) : expected !== 0) {
        throw Object.assign(new Error(current ? "商品已更新，请重新读取后合并修改。" : "商品已删除，请另存为新商品。"), {
          statusCode: 409, code: "PRODUCT_VERSION_CONFLICT",
          details: { expected_version: expected, current_version: current ? Number(current.version || 1) : null }
        });
      }
    };
    assertVersion(existing);
    const previous = existing && this.viewModels.normalizeRecord(existing);
    const cleanUrls = list => (Array.isArray(list) ? list : [])
      .map(item => String(item || "").trim())
      .filter(url => /^(?:https?:\/\/|\/api\/v1\/cache\/image\/)/i.test(url));
    const gallery = cleanUrls(input.gallery_image_urls ?? previous?.gallery_image_urls);
    const details = cleanUrls(input?.detail_image_urls);
    const rawMain = String(input?.main_image_url || "").trim();
    const mainImage = (/^(?:https?:\/\/|\/api\/v1\/cache\/image\/)/i.test(rawMain) ? rawMain : "") || gallery[0] || "";
    if (mainImage && !gallery.includes(mainImage)) gallery.unshift(mainImage);

    const rawAttrs = input.attributes_json ?? input.listing_json?.attributes ?? previous?.attributes_json ?? [];
    const attributes = rawAttrs
      .map(item => {
        if (!item || typeof item !== "object") return null;
        const name = String(item.name ?? item.key ?? item.label ?? "").trim().slice(0, 120);
        const value = String(item.value ?? item.val ?? "").trim().slice(0, 500);
        if (!name && !value) return null;
        return { name, value };
      })
      .filter(Boolean);

    const rawListing = { ...previous?.listing_json, ...input.listing_json };
    if (input.product_name && input.listing_json?.title === undefined) rawListing.title = input.product_name;
    const productName = String(input?.product_name || rawListing.title || existing?.product_name || "自由画布新建商品").trim().slice(0, 500);
    const listing = {
      title: String(rawListing.title || productName).trim().slice(0, 500),
      language: String(rawListing.language || "English").trim().slice(0, 40),
      bullet_points: (Array.isArray(rawListing.bullet_points) ? rawListing.bullet_points : []).map(v => String(v || "").trim()).filter(Boolean).slice(0, 15),
      description: String(rawListing.description || "").trim().slice(0, 12000),
      keywords: Array.isArray(rawListing.keywords)
        ? rawListing.keywords.map(v => String(v || "").trim()).filter(Boolean).join(", ")
        : String(rawListing.keywords || "").trim().slice(0, 2000),
      highlights: (Array.isArray(rawListing.highlights) ? rawListing.highlights : []).map(v => String(v || "").trim()).filter(Boolean).slice(0, 12),
      attributes
    };

    const existingSkus = new Map((previous?.sku || []).filter(s => s.sku_id).map(s => [s.sku_id, s]));
    const rawSkus = input.sku ?? [];
    const skus = rawSkus.slice(0, 200).map((row, idx) => {
      const item = { ...existingSkus.get(row.sku_id), ...row };
      if (Object.hasOwn(row, "sku_image_urls") && !Object.hasOwn(row, "sku_image_url")) item.sku_image_url = row.sku_image_urls[0] || "";
      if (Object.hasOwn(row, "sku_image_url") && !Object.hasOwn(row, "sku_image_urls")) item.sku_image_urls = row.sku_image_url ? [row.sku_image_url] : [];
      const skuImgs = cleanUrls(Array.isArray(item.sku_image_urls) ? item.sku_image_urls : (item.sku_image_url ? [item.sku_image_url] : []));
      const primarySkuImg = cleanUrls([item.sku_image_url])[0] || skuImgs[0] || "";
      if (primarySkuImg && !skuImgs.includes(primarySkuImg)) skuImgs.unshift(primarySkuImg);
      return {
        sku_id: String(item.sku_id || "").trim() || ("sku-" + randomUUID()),
        SubSku1: String(item.SubSku1 || "").trim().slice(0, 200) || (`款式:默认款 ${idx + 1}`),
        SubSku2: String(item.SubSku2 || "").trim().slice(0, 200),
        ...(item.sku_original_price !== undefined ? { sku_original_price: item.sku_original_price } : {}),
        ...(item.merged_ali_sku_keys ? { merged_ali_sku_keys: item.merged_ali_sku_keys } : {}),
        sku_price: item.sku_price === undefined || item.sku_price === null ? "" : String(item.sku_price).trim().slice(0, 40),
        sku_stock: item.sku_stock == null || item.sku_stock === "" ? null : Number(item.sku_stock),
        sku_weight: item.sku_weight === undefined || item.sku_weight === null || item.sku_weight === "" ? 0 : Number(item.sku_weight) || 0,
        sku_length: item.sku_length === undefined || item.sku_length === null ? "" : String(item.sku_length).trim().slice(0, 32),
        sku_width: item.sku_width === undefined || item.sku_width === null ? "" : String(item.sku_width).trim().slice(0, 32),
        sku_height: item.sku_height === undefined || item.sku_height === null ? "" : String(item.sku_height).trim().slice(0, 32),
        sku_image_url: primarySkuImg,
        sku_image_urls: skuImgs
      };
    });
    this.normalizeSavedSkuRows(skus);

    const nowStr = new Date().toISOString().replace("T", " ").slice(0, 19);
    const prepared = existing ? JSON.parse(JSON.stringify(existing)) : {
      platform,
      platform_id: platformId,
      main_id: platformId,
      product_id: platformId,
      version: 1,
      original_currency: String(input?.original_currency || "CNY").trim().slice(0, 12) || "CNY",
      price_currency: String(input?.price_currency || "CNY").trim().slice(0, 12) || "CNY",
      source_channel: "free_canvas",
      collected_at: nowStr
    };
    prepared.platform = platform;
    prepared.platform_id = platformId;
    prepared.main_id = prepared.main_id || platformId;
    prepared.product_id = prepared.product_id || platformId;
    Object.assign(prepared, productFactsSchema.parse(input));
    if(prepared.white_image_url)prepared.white_image_url=prepared.white_image_url.split("?")[0];
    prepared.product_name = productName;
    if (platform === "1688") prepared.workspace_edited = true;
    prepared.product_category = String(input.product_category ?? existing?.product_category ?? "").trim().slice(0, 400);
    if (!existing || input.main_image_url !== undefined || input.gallery_image_urls !== undefined) {
      prepared.main_image_url = mainImage;
      if (!prepared.original_main_image_url) prepared.original_main_image_url = mainImage;
      prepared.gallery_image_urls = gallery;
      prepared._images_edited = true;
    }
    if (!existing || input.detail_image_urls !== undefined) prepared.detail_image_urls = details;
    if (!existing || input.sku !== undefined) prepared.sku = skus;
    if (!existing || input.attributes_json !== undefined || input.listing_json?.attributes !== undefined) prepared.attributes_json = attributes;
    if (!existing || input.listing_json || input.product_name || input.attributes_json) {
      prepared.listing_json = { ...existing?.listing_json, ...listing };
    }
    if (input.original_currency) prepared.original_currency = input.original_currency;
    if (input.price_currency) prepared.price_currency = input.price_currency;
    if (this.images && typeof this.images.cacheEditableRecordImages === "function") {
      await this.images.cacheEditableRecordImages(prepared);
    }

    const service = this;
    const transaction = await this.repository.upsertProduct({ platform, platformId }, function buildUpsert(current) {
      assertVersion(current);
      let target;
      let undoToken = "";
      if (current) {
        undoToken = service.repository.createHistorySnapshot(current, "canvas_product_save");
        target = Object.assign({}, current, prepared, {
          version: Number(current.version || 1) + 1
        });
      } else {
        // Input version 0 requires absence. The first published version belongs to this
        // incarnation and is allocated inside the same transaction that verified absence.
        const version = service.repository.products.deletedVersion(platform, platformId) + 1;
        target = Object.assign({}, prepared, { version });
      }
      if (assemblyReceipt) {
        // Scene assembly returns this same receipt on the first call and on replay.
        assemblyReceipt.version = target.version;
        target._scene_assembly = assemblyReceipt;
      }
      const productVm = service.viewModels.normalizeRecord(target);
      // A rejected inline approval must roll back the pending draft and undo record together.
      if (validateBeforeSave) validateBeforeSave(productVm, previous);
      if (service.riskWords && String(productVm.platform || "").toLowerCase() !== "1688") {
        productVm.compliance = service.riskWords.evaluateProductCompliance(productVm);
      }
      return {
        record: target,
        result: { product: productVm, created: !current, undo_token: undoToken }
      };
    });

    this._archivePermanent(transaction.record, {
      sourceAction: transaction.created ? "canvas_product_create" : "canvas_product_update",
      markDeleted: false
    });
    this.events.publish({
      resource: "product",
      action: transaction.created ? "created" : "updated",
      ids: [platform, platformId],
      version: transaction.result.product.version
    }, requestId);
    if (platform==="1688") this.flow?.("product_saved",{tenant_id:requireTenantId(),request_id:requestId,
      platform_id:platformId,version:transaction.result.product.version,skus:transaction.result.product.sku?.length,
      images:transaction.result.product.gallery_image_urls?.length});
    if (this.images?.storageStatus) transaction.result.product.image_storage = this.images.storageStatus(transaction.result.product);
    return this.resign(transaction.result);
  }

  /** Copy SKU1 price, stock, dimensions or weight to every remaining SKU and persist once. */
  async copyFirstSkuAttribute(input, requestId) {
    const service = this;
    const transaction = await this.repository.mutateProduct({ platform: input.platform, platformId: input.platform_id }, function mutateFirstSkuAttribute(record) {
      const found = record ? { record: record } : null;
      if (!found) {
        const missingError = new Error("商品不存在或已被删除。");
        missingError.statusCode = 404;
        throw missingError;
      }
      const currentVersion = Number(found.record.version || 1);
      if (Number(input.version) !== currentVersion) {
        const conflictError = new Error("商品已被其他操作更新，请刷新后重试。");
        conflictError.statusCode = 409;
        conflictError.code = "PRODUCT_VERSION_CONFLICT";
        conflictError.details = {
          expected_version: Number(input.version),
          current_version: currentVersion,
          product: service.resign(service.viewModels.normalizeRecord(found.record))
        };
        throw conflictError;
      }
      const rows = service.getStoredSkuRows(found.record, input.platform);
      if (!rows.length) {
        const emptyError = new Error("当前商品没有可复制的 SKU1。");
        emptyError.statusCode = 400;
        throw emptyError;
      }
      if (!Array.isArray(found.record.sku) || !found.record.sku.length) {
        found.record.sku = [];
        for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
          found.record.sku.push(service.copySkuRow(rows[rowIndex]));
        }
      }
      const source = found.record.sku[0] || {};
      const undoToken = service.repository.createHistorySnapshot(found.record, "copy_first_sku_attribute");
      for (let index = 1; index < found.record.sku.length; index += 1) {
        const target = found.record.sku[index] || {};
        if (input.attribute === "price") {
          target.sku_price = source.sku_price;
        } else if (input.attribute === "stock") {
          target.sku_stock = source.sku_stock;
        } else if (input.attribute === "weight") {
          target.sku_weight = source.sku_weight;
        } else {
          target.sku_length = source.sku_length;
          target.sku_width = source.sku_width;
          target.sku_height = source.sku_height;
        }
        found.record.sku[index] = target;
      }
      service.normalizeSavedSkuRows(found.record.sku);
      found.record.version = currentVersion + 1;
      return {
        product: service.viewModels.normalizeRecord(found.record),
        undo_token: undoToken
      };
    });
    this._archivePermanent(transaction.record, { sourceAction: "copy_sku_" + String(input.attribute || "attr"), markDeleted: false });
    this.events.publish({
      resource: "product",
      action: "first_sku_attribute_copied",
      ids: [String(input.platform), String(input.platform_id), String(input.attribute)],
      version: transaction.result.product.version
    }, requestId);
    return this.resign(transaction.result);
  }

  /** Return the raw SKU rows retained by one cached product. */
  getStoredSkuRows(record, platform) {
    const target = record && typeof record === "object" ? record : {};
    if (Array.isArray(target.sku) && target.sku.length) {
      return target.sku;
    }
    const source = target.source_data && typeof target.source_data === "object" ? target.source_data : {};
    if (String(platform || "") === "1688" && Array.isArray(source.skuRows)) {
      return source.skuRows;
    }
    if (Array.isArray(source.sku)) {
      return source.sku;
    }
    return [];
  }

  /** Copy one SKU row while keeping image arrays independent from the source row. */
  copySkuRow(row) {
    const source = row && typeof row === "object" ? row : {};
    const result = {};
    for (const key in source) {
      if (Object.prototype.hasOwnProperty.call(source, key)) {
        result[key] = Array.isArray(source[key]) ? source[key].slice() : source[key];
      }
    }
    return result;
  }

  /** Read the first non-empty field from one collector SKU row. */
  readSkuField(row, names) {
    const source = row && typeof row === "object" ? row : {};
    const fields = Array.isArray(names) ? names : [];
    for (let index = 0; index < fields.length; index += 1) {
      const value = source[fields[index]];
      if (value !== undefined && value !== null && value !== "") {
        return value;
      }
    }
    return "";
  }

  /** Read one source SKU specification while preserving its property name. */
  readSkuSpecValue(row, index) {
    const source = row && typeof row === "object" ? row : {};
    const fieldName = index === 0 ? "SubSku1" : "SubSku2";
    const legacyFieldName = index === 0 ? "subSku1" : "subSku2";
    const direct = this.readSkuField(source, [fieldName, legacyFieldName]);
    if (direct) {
      return String(direct);
    }
    const specs = Array.isArray(source.specs) ? source.specs : Array.isArray(source.specAttrs) ? source.specAttrs : [];
    const item = specs[index] || {};
    if (typeof item === "string") {
      return item;
    }
    const name = this.readSkuField(item, ["specKey", "specName", "key"]);
    const value = this.readSkuField(item, ["specValue", "value", "name", "text", "propValue"]);
    return name && value ? String(name) + ":" + String(value) : String(value || "");
  }

  /** Read all image URLs retained by one collector SKU row. */
  readSkuImageUrls(row) {
    const source = row && typeof row === "object" ? row : {};
    const result = [];
    const images = Array.isArray(source.sku_image_urls) ? source.sku_image_urls : [];
    for (let index = 0; index < images.length; index += 1) {
      const item = images[index];
      const url = typeof item === "string" ? item : item && (item.url || item.imageUrl || item.thumbUrl);
      if (url) {
        result.push(String(url));
      }
    }
    const primary = this.readSkuField(source, ["sku_image_url", "imageUrl", "thumbUrl"]);
    if (!result.length && primary) {
      result.push(String(primary));
    }
    return result;
  }

  /** Find one SKU row by an explicit index or stable SKU identifier. */
  findSkuRow(rows, rowIndex, skuId, label) {
    const list = Array.isArray(rows) ? rows : [];
    if (rowIndex !== undefined && rowIndex !== null) {
      const numericIndex = Number(rowIndex);
      if (Number.isInteger(numericIndex) && numericIndex >= 0 && numericIndex < list.length) {
        return { row: list[numericIndex], index: numericIndex };
      }
    }
    const requestedId = String(skuId === undefined || skuId === null ? "" : skuId);
    if (requestedId) {
      for (let index = 0; index < list.length; index += 1) {
        const item = list[index] || {};
        const currentId = this.readSkuField(item, ["sku_id", "skuId", "id"]);
        if (String(currentId) === requestedId) {
          return { row: item, index: index };
        }
      }
    }
    const error = new Error((label || "SKU") + "不存在，请重新选择。 ");
    error.statusCode = 400;
    throw error;
  }

  /** Apply an allow-listed module payload to a raw product record. */
  applyModule(record, moduleName, data) {
    const source = data && typeof data === "object" ? data : {};
    if (moduleName === "skus" && Object.hasOwn(source, "sku_changes")) {
      if (Object.hasOwn(source, "sku")) throw Object.assign(new Error("SKU 全量与差量更新不能同时提交。"), { statusCode: 400, code: "SKU_CHANGES_INVALID" });
      record.sku = this.applySkuChanges(record.sku, source.sku_changes);
    }
    const fields = {
      basic: ["product_name", "product_category", "category_ids", "attributes_json", "score", "prior_score"],
      listing: ["product_name", "listing_json"],
      images: ["main_image_url", "gallery_image_urls", "detail_image_urls", "white_image_url"],
      skus: ["sku"],
      binding: ["bound_1688_platform_id", "linked_temu_platform_id"]
    };
    const allowed = fields[moduleName];
    if (!allowed) {
      const moduleError = new Error("不支持的商品模块：" + moduleName);
      moduleError.statusCode = 400;
      throw moduleError;
    }
    for (let index = 0; index < allowed.length; index += 1) {
      const key = allowed[index];
      if (Object.prototype.hasOwnProperty.call(source, key)) {
        if (key === "score" || key === "prior_score") {
          const val = source[key];
          if (val === null || val === "") {
            record[key] = null;
          } else {
            const num = Number(val);
            if (Number.isFinite(num)) {
              const normalized = num > 0 && num <= 1 ? num * 100 : num;
              record[key] = Math.max(0, Math.min(100, Math.round(normalized * 10) / 10));
            }
          }
        } else {
          record[key] = source[key];
        }
      }
    }
    if (moduleName === "basic" && (Object.prototype.hasOwnProperty.call(source, "score") || Object.prototype.hasOwnProperty.call(source, "prior_score"))) {
      if (record.collected_json && typeof record.collected_json === "object") {
        if (record.score !== undefined) record.collected_json.score = record.score;
        if (record.prior_score !== undefined) record.collected_json.prior_score = record.prior_score;
      }
    }
    if ((moduleName === "basic" || moduleName === "listing") && Object.prototype.hasOwnProperty.call(source, "product_name")) {
      const baseListing = record.listing_json && typeof record.listing_json === "object"
        ? record.listing_json
        : (record.source_data && record.source_data.listing && typeof record.source_data.listing === "object"
          ? record.source_data.listing
          : null);
      if (baseListing) {
        record.listing_json = Object.assign({}, baseListing, { title: record.product_name });
      }
    } else if (moduleName === "listing" && record.listing_json && record.listing_json.title) {
      record.product_name = record.listing_json.title;
    }
    if (moduleName === "images") {
      record._images_edited = true;
    }
    if (moduleName === "skus") {
      this.normalizeSavedSkuRows(record.sku);
    }
  }

  /** Persist canonical stock, weight and dimension keys for every saved SKU row. */
  normalizeSavedSkuRows(rows) {
    const target = Array.isArray(rows) ? rows : [];
    const ids = new Set();
    for (let index = 0; index < target.length; index += 1) {
      const row = target[index];
      if (!row || typeof row !== "object") {
        continue;
      }
      const suppliedId = String(row.sku_id || row.skuId || "");
      row.sku_id = suppliedId && !ids.has(suppliedId) ? suppliedId : "sku-" + randomUUID();
      ids.add(row.sku_id);
      const stock = this.readSkuField(row, ["sku_stock", "stock", "stockQuantity", "canBookCount"]);
      const weight = this.readSkuField(row, ["sku_weight", "skuWeight", "weight"]);
      const length = this.readSkuField(row, ["sku_length", "skuLength", "length_cm", "lengthCm", "length"]);
      const width = this.readSkuField(row, ["sku_width", "skuWidth", "width_cm", "widthCm", "width"]);
      const height = this.readSkuField(row, ["sku_height", "skuHeight", "height_cm", "heightCm", "height"]);
      row.sku_stock = stock == null || stock === "" ? null : stock;
      row.sku_weight = weight === "" ? 0 : weight;
      row.sku_length = length;
      row.sku_width = width;
      row.sku_height = height;
    }
  }

  /** Apply row deltas by stable ID; full-array writes remain available for older clients. */
  applySkuChanges(rows, changes) {
    const invalid = () => Object.assign(new Error("SKU 差量内容无效，请刷新商品后重试。"), { statusCode: 400, code: "SKU_CHANGES_INVALID" });
    if (!changes || !Array.isArray(changes.upsert) || !Array.isArray(changes.remove) || !Array.isArray(changes.order)
      || changes.upsert.length > 1000 || changes.remove.length > 1000 || changes.order.length < 1 || changes.order.length > 1000) throw invalid();
    const id = value => typeof value === "string" && value.length > 0 && value.length <= 256;
    const existing = new Map();
    for (const row of Array.isArray(rows) ? rows : []) {
      const key = String(row?.sku_id || "");
      if (!id(key) || existing.has(key)) throw Object.assign(new Error("请先完整保存一次 SKU 以建立稳定标识。"), { statusCode: 409, code: "SKU_STABLE_IDS_REQUIRED" });
      existing.set(key, { ...row });
    }
    const removed = new Set(), updated = new Set();
    for (const key of changes.remove) {
      if (!id(key) || removed.has(key) || !existing.has(key)) throw invalid();
      removed.add(key); existing.delete(key);
    }
    const allowed = ["sku_id", "SubSku1", "SubSku2", "sku_price", "sku_original_price", "sku_stock", "sku_weight", "sku_length", "sku_width", "sku_height", "sku_image_url", "sku_image_urls", "merged_ali_sku_keys"];
    for (const row of changes.upsert) {
      const key = row?.sku_id;
      if (!id(key) || updated.has(key) || removed.has(key)) throw invalid();
      updated.add(key);
      const next = existing.get(key) || {};
      for (const field of allowed) if (Object.hasOwn(row, field)) next[field] = row[field];
      existing.set(key, next);
    }
    const order = new Set(changes.order);
    if (order.size !== changes.order.length || order.size !== existing.size || changes.order.some(key => !id(key) || !existing.has(key))) throw invalid();
    return changes.order.map(key => existing.get(key));
  }

  /** Restore one product snapshot using a durable undo token. */
  async undo(input, requestId) {
    const service = this;
    const transaction = await this.repository.mutateSynchronously(function mutateProductUndo(payload) {
      const snapshot = service.repository.consumeHistorySnapshot(input.token);
      if (!snapshot || !snapshot.record) {
        const undoError = new Error("返回记录不存在或已经使用。");
        undoError.statusCode = 404;
        throw undoError;
      }
      const record = snapshot.record;
      const found = service.findRecord(payload.records, record.platform, record.platform_id);
      if (!found) {
        const missingError = new Error("原商品已经不存在，无法返回。");
        missingError.statusCode = 404;
        throw missingError;
      }
      if (Number(record.version || 1) <= service.repository.products.deletedVersion(record.platform, record.platform_id)) {
        throw appError("商品已删除并重建，无法撤销旧商品的操作。", 409, "PRODUCT_VERSION_CONFLICT");
      }
      record.version = Number(found.record.version || 1) + 1;
      payload.records[found.index] = record;
      return { product: service.viewModels.normalizeRecord(record), rawRecord: record };
    });
    this._archivePermanent(transaction.result.rawRecord, { sourceAction: "undo", markDeleted: false });
    this.events.publish({
      resource: "product",
      action: "restored",
      ids: [String(transaction.result.product.platform), String(transaction.result.product.platform_id)],
      version: transaction.result.product.version
    }, requestId);
    return this.resign({ product: transaction.result.product });
  }

  /** Persist or clear lightweight auto-matched 1688 supplier metadata on one product record. */
  async saveMatched1688(platform, platformId, input, requestId, rawInput = input) {
    const service = this;
    const cleanPlatform = String(platform || "").trim();
    const cleanPlatformId = String(platformId || "").trim();
    const intent = service.operations?.intent("matched-1688", { operation_id: input?.operation_id,
      platform: cleanPlatform, platform_id: cleanPlatformId, payload: rawInput });
    const transaction = await this.repository.mutateProduct(
      { platform: cleanPlatform, platformId: cleanPlatformId },
      function mutateMatched1688(record) {
        const replay = service.operations?.match(intent);
        if (replay) return { skipWrite: true, product: record ? service.viewModels.normalizeRecord(record) : null, operation: replay };
        if (!record) {
          const missingError = new Error("未找到要更新 1688 同款货源的商品记录。");
          missingError.statusCode = 404;
          missingError.code = "PRODUCT_NOT_FOUND";
          throw missingError;
        }
        const currentVersion = Number(record.version || 1);
        if (input?.expected_version !== undefined && input.expected_version !== currentVersion) {
          throw Object.assign(new Error("商品或货源绑定已更新，请核对最新版本。"), { statusCode: 409, code: "VERSION_CONFLICT" });
        }
        if (input && input.clear) {
          delete record.matched_1688;
        } else {
          const rawSimilarity = Number(input && input.similarity);
          const similarity = Number.isFinite(rawSimilarity) ? Math.max(0, Math.min(1, rawSimilarity)) : 0;
          const rawPct = Number(input && input.similarity_pct);
          const similarityPct = Number.isFinite(rawPct) ? Math.round(rawPct * 10) / 10 : Math.round(similarity * 1000) / 10;
          const rawThreshold = Number(input && input.threshold);
          const threshold = Number.isFinite(rawThreshold) ? rawThreshold : 0.9;
          record.matched_1688 = {
            status: String((input && input.status) || (input && input.offer_id ? "matched" : "not_found")),
            offer_id: String((input && input.offer_id) || ""),
            detail_url: String((input && input.detail_url) || ""),
            search_url: String((input && input.search_url) || ""),
            title: String((input && input.title) || ""),
            price: String((input && input.price) || ""),
            min_price: (input && input.min_price !== undefined && input.min_price !== null) ? input.min_price : "",
            moq: String((input && input.moq) || ""),
            sales: String((input && input.sales) || ""),
            shop_name: String((input && input.shop_name) || ""),
            image_url: String((input && input.image_url) || ""),
            similarity: similarity,
            similarity_pct: similarityPct,
            threshold: threshold,
            passed: Boolean(input && input.passed),
            offer_type: String((input && input.offer_type) || ""),
            sort_mode: (input && input.sort_mode) ? String(input.sort_mode) : "",
            error: String((input && input.error) || ""),
            detail_data: input && input.detail_data && typeof input.detail_data === "object" ? input.detail_data : null,
            candidates: Array.isArray(input && input.candidates) ? input.candidates.slice(0, 3) : [],
            updated_at: new Date().toISOString()
          };
          const dd = record.matched_1688.detail_data;
          if (dd) {
            const toPos = v => (v !== undefined && v !== null && v !== "" && Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v) * 100) / 100 : "");
            const fillW = toPos(dd.weight), fillL = toPos(dd.length), fillWi = toPos(dd.width), fillH = toPos(dd.height);
            if (fillW !== "" || fillL !== "" || fillWi !== "" || fillH !== "") {
              if (!Array.isArray(record.sku) || !record.sku.length) {
                const normalized = service.viewModels.normalizeRecord(record);
                if (normalized && Array.isArray(normalized.sku) && normalized.sku.length) {
                  record.sku = normalized.sku.map(r => Object.assign({}, r));
                }
              }
              if (Array.isArray(record.sku)) {
                for (let si = 0; si < record.sku.length; si += 1) {
                  const row = record.sku[si];
                  if (!row || typeof row !== "object") continue;
                  if (fillW !== "" && !(Number(row.sku_weight ?? row.weight) > 0)) row.sku_weight = fillW;
                  if (fillL !== "" && !(Number(row.sku_length ?? row.length) > 0)) row.sku_length = fillL;
                  if (fillWi !== "" && !(Number(row.sku_width ?? row.width) > 0)) row.sku_width = fillWi;
                  if (fillH !== "" && !(Number(row.sku_height ?? row.height) > 0)) row.sku_height = fillH;
                }
              }
            }
          }
        }
        record.version = currentVersion + 1;
        return {
          product: service.viewModels.normalizeRecord(record),
          operation: service.operations?.commit(intent, record) || null
        };
      }
    );
    if (transaction.result.skipWrite) return this.resign(transaction.result);
    this._archivePermanent(transaction.record, { sourceAction: "matched_1688", markDeleted: false });
    this.events.publish({
      resource: "product",
      action: "matched_1688_updated",
      ids: [cleanPlatform, cleanPlatformId],
      version: transaction.result.product.version
    }, requestId);
    return this.images && typeof this.images.resignValue === "function"
      ? this.images.resignValue(transaction.result)
      : transaction.result;
  }
}

module.exports = { ProductService: ProductService };
