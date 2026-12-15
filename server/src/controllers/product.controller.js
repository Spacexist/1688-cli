let activeFullWorkbenchResponses = 0;

/** Product HTTP controller with no persistence or transformation logic. */
class ProductController {
  /** Store the product and collection application services. */
  constructor(options) {
    const settings = options || {};
    this.products = settings.products;
    this.collection = settings.collection;
    this.authService = settings.authService || null;
  }

  /** Return the current ready-to-render workbench ViewModel. */
  getWorkbench(request, response, next) {
    let release;
    try {
      if (request.query?.view === "summary") {
        response.json({ ok:true,data:this.products.getWorkbenchSummary(request.query),error:null,meta:{request_id:request.requestId} });
        return;
      }
      if (request.query?.view !== undefined) throw Object.assign(new Error("商品列表视图无效。"),{statusCode:400,code:"WORKBENCH_QUERY_INVALID"});
      if (activeFullWorkbenchResponses>=1) {
        response.setHeader("Retry-After","2");
        throw Object.assign(new Error("完整商品列表正在传输，请稍后重试或使用分页列表。"),{statusCode:503,code:"WORKBENCH_FULL_BUSY"});
      }
      activeFullWorkbenchResponses++;
      let released=false;
      release=()=>{if(!released){released=true;activeFullWorkbenchResponses--;}};
      response.once("finish",release);response.once("close",release);
      response.json({ ok:true,data:this.products.getWorkbench(),error:null,meta:{request_id:request.requestId} });
    } catch (error) {
      release?.();
      next(error);
    }
  }

  getProduct(request, response, next) {
    try {
      const product = this.products.getProductView(request.params.platform, request.params.platformId);
      response.json({ ok: true, data: { product }, error: null, meta: { request_id: request.requestId } });
    } catch (error) { next(error); }
  }

  /** Clear every persisted entry from the complete backend cache directory. */
  async clearAll(request, response, next) {
    try {
      const result = await this.products.clearAll(request.requestId);
      response.json({ ok: true, data: result, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  /** Delete one cached product selected by platform and platform identifier. */
  async deleteOne(request, response, next) {
    try {
      const result = await this.products.deleteOne(
        request.params.platform, request.params.platformId, request.requestId, request.query?.version
      );
      response.json({ ok: true, data: result, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  /** Clear only the cached products that belong to one platform. */
  async clearPlatform(request, response, next) {
    try {
      const result = await this.products.clearPlatform(request.params.platform, request.requestId);
      response.json({ ok: true, data: result, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  /** Save one independently versioned product module. */
  async saveModule(request, response, next) {
    try {
      const input = request.validatedBody;
      input.platform = request.params.platform;
      input.platform_id = request.params.platformId;
      input.module = request.params.module;
      const result = await this.products.saveModule(input, request.requestId);
      response.json({ ok: true, data: result, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  /** Copy one editable SKU1 attribute to all SKU rows. */
  async copyFirstSkuAttribute(request, response, next) {
    try {
      const input = request.validatedBody;
      input.platform = request.params.platform;
      input.platform_id = request.params.platformId;
      const result = await this.products.copyFirstSkuAttribute(input, request.requestId);
      response.json({ ok: true, data: result, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  /** Restore one previous module snapshot. */
  async undo(request, response, next) {
    try {
      const result = await this.products.undo(request.validatedBody, request.requestId);
      response.json({ ok: true, data: result, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  /** Persist or clear lightweight auto-matched 1688 supplier metadata on a product. */
  async saveMatched1688(request, response, next) {
    try {
      const result = await this.products.saveMatched1688(
        request.params.platform,
        request.params.platformId,
        request.validatedBody,
        request.requestId,
        request.body
      );
      response.json({ ok: true, data: result, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  /** Accept a raw browser-extension capture for backend normalization. */
  async collect(request, response, next) {
    let quotaUsage = null;
    let quotaTenantId = null;
    try {
      const atomic = Boolean(request.validatedBody.operation_id && this.collection.operations);
      let quota = null;
      if (this.authService && request.auth && request.auth.role !== "admin") {
        const limit = Number(request.auth.limits?.daily_collect_limit ?? 100);
        quotaTenantId = request.auth.tenantId;
        if (atomic) quota = { tenantId: quotaTenantId, limit };
        else quotaUsage = this.authService.consumeDailyQuota(quotaTenantId, "collected_count", 1, limit);
      }
      const result = await this.collection.collect(request.validatedBody, request.requestId, { quota });
      response.json({ ok: true, data: result, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      // A rejected or SQLITE_BUSY collection never commits; release the reserved daily counter so retries stay fair.
      const isTransientLock = /database is locked|SQLITE_BUSY/i.test(String(error && error.message || ""));
      if (quotaUsage && quotaTenantId && (Number(error.statusCode || 500) < 500 || isTransientLock)) {
        try {
          this.authService.releaseDailyQuota(quotaTenantId, "collected_count", 1, quotaUsage.usage_date);
        } catch (_) {}
      }
      next(error);
    }
  }

  getAutomationOperation(request, response, next) {
    try {
      response.json({ ok: true, data: this.collection.getOperation(request.params.operationId), error: null, meta: { request_id: request.requestId } });
    } catch (error) { next(error); }
  }

  getAutomationCapabilities(request, response) {
    response.json({ ok: true, data: { operation_receipts: 1 }, error: null, meta: { request_id: request.requestId } });
  }

  /** Manually bind or unbind a 1688 supplier product to a Temu/TikTok product. */
  async bind1688(request, response, next) {
    try {
      const result = await this.collection.bindManual1688(request.validatedBody, request.requestId);
      response.json({ ok: true, data: result, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  /** Import one JSON document and return the refreshed ViewModel. */
  async importJson(request, response, next) {
    try {
      const result = await this.products.importJson(request.validatedBody, request.requestId);
      response.json({ ok: true, data: result, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  /** Restore one extension-exported JSON batch through the backend API. */
  async restoreJson(request, response, next) {
    try {
      const result = await this.products.restoreJson(request.validatedBody, request.requestId);
      response.json({ ok: true, data: result, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  /** Restore one extension-exported JSON batch through sequential text chunks. */
  async restoreJsonChunk(request, response, next) {
    try {
      const result = await this.products.restoreJsonChunk({
        upload_id: request.get("X-Restore-Upload-Id"),
        file_name: request.get("X-Restore-File-Name"),
        chunk_index: Number(request.get("X-Restore-Chunk-Index")),
        total_chunks: Number(request.get("X-Restore-Total-Chunks")),
        chunk_base64: String(request.body || "")
      }, request.requestId);
      response.json({ ok: true, data: result, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  /** Restore the next prepared backup record batch and report progress. */
  async restoreJsonBatch(request, response, next) {
    try {
      const input = request.body && typeof request.body === "object" ? request.body : {};
      const result = await this.products.restoreJsonBatch(input, request.requestId);
      response.json({ ok: true, data: result, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  /** Download the current backend-saved canonical JSON export payload. */
  exportJson(request, response, next) {
    try {
      const payload = this.products.getExportJson();
      response.setHeader("Access-Control-Expose-Headers", "Content-Disposition, X-Export-Count");
      response.setHeader("X-Export-Count", String(payload.count || 0));
      response.setHeader("Content-Disposition", "attachment; filename=starspace-export-" + Date.now() + ".json");
      response.type("application/json").send(JSON.stringify(payload, null, 2));
    } catch (error) {
      next(error);
    }
  }
}

module.exports = { ProductController: ProductController };
