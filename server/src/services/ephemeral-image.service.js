const { ImageCacheService } = require("./image-cache.service");
const { inspectImage, decodeDataImage } = require("./image-content");
const { downloadSupplierImage, downloadError } = require("./safe-image-download");

/** Bounded transient transport, also used as a compatibility URL for server originals. */
class EphemeralImageService extends ImageCacheService {
  constructor(options = {}) {
    super(options);
    this.pool = options.pool || { bytes: 0, maxBytes: 768 * 1024 * 1024 };
    this.maxBytes = options.maxBytes || 256 * 1024 * 1024;
    this.bytes = 0;
    this.entries = new Map();
    this.inputTtlMs = options.inputTtlMs || 2 * 60 * 60 * 1000;
    this.resultTtlMs = options.resultTtlMs || 20 * 60 * 1000;
    this.clock = options.clock || Date.now;
    this.download = options.download || downloadSupplierImage;
    this.cpuPool = options.cpuPool || null;
    this.tenantId = options.tenantId || null;
    this.assets = options.assets || null;
  }
  ensureDirectories() {} // Legacy tenant directories remain read-only.
  sweep() {
    for (const [id, entry] of this.entries) if (!entry.retainers.size && entry.expiresAt <= this.clock()) this.remove(id);
  }
  remove(id) {
    const entry = this.entries.get(id);
    if (entry) { this.bytes -= entry.buffer.length; this.pool.bytes -= entry.buffer.length; this.entries.delete(id); }
  }
  put(buffer, declared = {}, generated = false) {
    const meta = inspectImage(buffer, declared);
    return this.#acceptImage(buffer, meta, generated);
  }
  #acceptImage(buffer, inspection, generated) {
    if (!this.assets) return this.#storeInspectedImage(buffer, inspection, generated);
    // Keep old input/result URLs usable by browser, CLI and Go. Only the URL expires.
    return this.assets.save(buffer, inspection, generated).then(() => {
      const { sha256, bytes, mime, width, height } = inspection;
      const id = (generated ? "result-" : "input-") + sha256;
      return { sha256, bytes, mime, width, height, local_asset_id: sha256, ephemeral_asset_id: id,
        image_url: this.toLocalUrl("ephemeral/" + id) };
    });
  }
  /** Only server-owned inspection results enter this private cache commit path. */
  #storeInspectedImage(buffer, inspection, generated) {
    const meta = { sha256: inspection.sha256, bytes: inspection.bytes, mime: inspection.mime,
      width: inspection.width, height: inspection.height };
    this.sweep();
    const id = (generated ? "result-" : "input-") + meta.sha256;
    const previous = this.entries.get(id);
    if (!previous && this.pool.bytes + buffer.length > this.pool.maxBytes && typeof this.pool.sweepAll === "function") {
      this.pool.sweepAll();
    }
    if (!previous && (this.bytes + buffer.length > this.maxBytes || this.pool.bytes + buffer.length > this.pool.maxBytes)) {
      throw downloadError("瞬态图片缓冲已满，请稍后重试。", "EPHEMERAL_ASSET_QUOTA", 429);
    }
    const expiresAt = this.clock() + (generated ? this.resultTtlMs : this.inputTtlMs);
    if (previous) previous.expiresAt = expiresAt;
    else {
      this.entries.set(id, { buffer: Buffer.from(buffer), meta, generated, expiresAt, retainers: new Set() });
      this.bytes += buffer.length; this.pool.bytes += buffer.length;
    }
    return { ...meta, local_asset_id: meta.sha256, ephemeral_asset_id: id, expires_at: new Date(expiresAt).toISOString(), image_url: this.toLocalUrl("ephemeral/" + id) };
  }
  /** Keep uploaded bytes reserved while their content is checked outside the request thread. */
  async putAsync(buffer, declared = {}, options = {}) {
    if (!this.cpuPool) return this.put(buffer, declared);
    try {
      const image = await this.cpuPool.inspect(buffer, declared, { waitForCapacity: true, ...options, tenantId: this.tenantId });
      return this.#acceptImage(image.buffer, image, false);
    } catch (error) {
      if (error && (error.code === "IMAGE_CPU_BUSY" || error.code === "IMAGE_CPU_QUEUE_TIMEOUT")) {
        error.message = "上传图片本地校验队列繁忙，请稍后重试。";
      }
      throw error;
    }
  }
  assetId(source) {
    const clean = String(source || "").split("?")[0];
    const prefix = this.publicPrefix + "/ephemeral/";
    return clean.startsWith(prefix) ? clean.slice(prefix.length) : "";
  }
  readLocalImage(source) {
    const id = this.assetId(source);
    if (!id) return super.readLocalImage(source);
    this.sweep();
    const entry = this.entries.get(id);
    if (!entry && this.assets && /^(?:input|result)-[a-f0-9]{64}$/.test(id)) {
      const row = this.assets.find(id.slice(-64), this.tenantId);
      if (row) return this.assets.readSync(row);
    }
    return entry ? { buffer: entry.buffer, mimeType: entry.meta.mime, extension: this.getExtension(entry.meta.mime), ...entry.meta, generated: entry.generated } : null;
  }
  localUrlExists(source) { return Boolean(this.readLocalImage(source)); }
  async adoptResult({ buffer, sha256 }) {
    // A local result can be removed by ACK. A server result keeps its provenance.
    if (!this.assets) return (await this.putAsync(buffer, { sha256 })).image_url;
    if (this.assets.find(sha256, this.tenantId)) return this.toLocalUrl("ephemeral/result-" + sha256);
    // A legacy result read from the old tenant directory still needs to be stored.
    return (await this.put(buffer, { sha256 }, true)).image_url;
  }
  // An ACK removes the temporary result. Reuse a reattached original with
  // identical content, without reading each candidate file from disk on list.
  resolveResultUrl(source) {
    const id = this.assetId(source);
    if (id.startsWith("result-") && !this.entries.has(id) && this.entries.has("input-" + id.slice(7))) {
      return source.replace("/ephemeral/result-", "/ephemeral/input-");
    }
    return source;
  }
  acknowledge(id) {
    this.sweep();
    const entry = this.entries.get(String(id));
    // Uploaded inputs live for the batch retry window; ACK only applies to downloaded results.
    if (entry && entry.generated) this.remove(String(id));
    return { acknowledged: !this.entries.has(String(id)) };
  }
  inputId(source) {
    if (source && typeof source === "object" && source.ephemeral_asset_id) return String(source.ephemeral_asset_id).startsWith("input-") ? String(source.ephemeral_asset_id) : "";
    const value = source && typeof source === "object" ? source.image_url || source.url : source;
    const id = this.assetId(value);
    return id.startsWith("input-") ? id : "";
  }
  retainAssets(sources, owner) {
    this.sweep();
    for (const source of sources || []) {
      const entry = this.entries.get(this.inputId(source));
      if (entry) entry.retainers.add(String(owner));
    }
  }
  releaseAssets(sources, owner, { keepUntilExpiry = false } = {}) {
    for (const source of sources || []) {
      const id = this.inputId(source), entry = this.entries.get(id);
      if (!entry) continue;
      if (owner !== undefined) entry.retainers.delete(String(owner));
      // A production check and its draft retry can share the original upload window.
      if (!entry.retainers.size && (!keepUntilExpiry || entry.expiresAt <= this.clock())) this.remove(id);
    }
  }
  readDataUrl(source) { return decodeDataImage(source); }
  async readRemoteUrl(source, options = {}) { return this.download(source, options); }
  async readSource(source) {
    const local = this.readLocalImage(source);
    if (local) return local;
    const data = this.readDataUrl(source);
    if (data) return data;
    throw downloadError("请由客户端上传完整图片，服务端不读取平台图片地址。", "CLIENT_IMAGE_UPLOAD_REQUIRED");
  }
  async cacheImage(source, platform, kind, generated) {
    if (this.isLocalImageUrl(source) && this.localUrlExists(source)) return this.toLocalUrl(this.getLocalRelativePath(source));
    const data = this.readDataUrl(source);
    if (!data) throw downloadError("请由客户端上传完整图片。", "CLIENT_IMAGE_UPLOAD_REQUIRED");
    return (await this.#acceptImage(data.buffer, data, Boolean(generated))).image_url;
  }
  cacheMaskImage(source) {
    if (this.isLocalImageUrl(source) && this.localUrlExists(source)) return String(source);
    const data = this.readDataUrl(source);
    if (!data) throw downloadError("请上传有效标注图片。", "IMAGE_MASK_FORMAT_INVALID");
    return this.#storeInspectedImage(data.buffer, data, false).image_url;
  }
  /** Classify whether a remote result-image fetch failure is transient and safe to retry. */
  isRetryableDownloadError(error) {
    if (!error || typeof error !== "object") { return false; }
    const code = String(error.code || "");
    const causeCode = String(error.cause && error.cause.code || "");
    if (code === "IMAGE_TASK_CANCELLED" || code === "PROVIDER_TASK_ABANDONED" || code === "TASK_CANCELLED" || code === "ABORT_ERR" || error.name === "AbortError") { return false; }
    const retryableCodes = new Set(["IMAGE_DOWNLOAD_TIMEOUT", "IMAGE_DOWNLOAD_NETWORK", "IMAGE_DOWNLOAD_INTERRUPTED", "DOWNLOAD_FAILED", "ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "EAI_AGAIN", "ENOTFOUND", "EPIPE"]);
    if (retryableCodes.has(code) || retryableCodes.has(causeCode)) { return true; }
    if (/^IMAGE_HTTP_(408|425|429|5\d\d)$/.test(code)) { return true; }
    const httpStatus = Number(error.http_status || error.status || 0);
    return httpStatus === 408 || httpStatus === 425 || httpStatus === 429 || (httpStatus >= 500 && httpStatus <= 599);
  }

  /** Fetch a generated image into ephemeral memory cache with bounded retries on transient download failures. */
  async cacheGeneratedImage(source, options = {}) {
    const { assertImageActive, waitForImageTick } = require("./tuba-async-image.service");
    const { reportImageFailure } = require("./image-failure.service");
    assertImageActive(options);
    let image;
    if (String(source).startsWith("data:image/")) {
      image = this.cpuPool
        ? await this.cpuPool.decode(source, { ...options, tenantId: this.tenantId, normalizeBase64: true, waitForCapacity: true })
        : this.readDataUrl(source);
    } else {
      let remote;
      const maxAttempts = Math.max(1, Number(options.maxDownloadAttempts) || 3);
      const rawTimeoutMs = Number(options.timeoutMs);
      const attemptTimeoutMs = Math.max(1, Number.isFinite(rawTimeoutMs) && rawTimeoutMs > 0 ? rawTimeoutMs : 240000);
      const rawTotalMs = Number(options.totalTimeoutMs);
      const totalBudgetMs = Math.max(attemptTimeoutMs, Number.isFinite(rawTotalMs) && rawTotalMs > 0 ? rawTotalMs : 300000);
      const startedAt = Date.now();
      let lastError = null;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        assertImageActive(options);
        const remainingBudgetMs = Math.max(1, totalBudgetMs - (Date.now() - startedAt));
        const forwardProgress = info => {
          if (typeof options.onProgress === "function") {
            options.onProgress(Object.assign({}, info || {}, { attempt: attempt + 1 }));
          }
        };
        forwardProgress({ bytes: 0, total_bytes: 0, speed_bps: 0, elapsed_ms: 0 });
        try {
          remote = await this.readRemoteUrl(source, Object.assign({}, options, {
            timeoutMs: Math.min(attemptTimeoutMs, remainingBudgetMs),
            onProgress: forwardProgress
          }));
          break;
        } catch (error) {
          lastError = error;
          assertImageActive(options);
          reportImageFailure(options, error, { stage: "result_download", method: "GET", url: source, attempt: attempt + 1 });
          const delayMs = options.retryDelayMs !== undefined ? Math.max(0, Number(options.retryDelayMs) || 0) : (attempt === 0 ? 1500 : 3000);
          const remainingAfterErr = totalBudgetMs - (Date.now() - startedAt);
          if (attempt >= maxAttempts - 1 || !this.isRetryableDownloadError(error) || (attemptTimeoutMs >= 10000 && remainingAfterErr <= delayMs + 5000)) {
            throw error;
          }
          if (delayMs > 0) { await waitForImageTick(delayMs, options.signal); }
        }
      }
      if (!remote && lastError) { throw lastError; }
      image = this.cpuPool
        ? await this.cpuPool.inspect(remote.buffer, { mime: remote.mimeType }, { ...options, tenantId: this.tenantId, waitForCapacity: true })
        : { buffer: remote.buffer, ...inspectImage(remote.buffer, { mime: remote.mimeType }) };
    }
    assertImageActive(options);
    if (!image) throw downloadError("生成图片内容无效。", "IMAGE_CONTENT_INVALID");
    return (await this.#acceptImage(image.buffer, image, true)).image_url;
  }
  cacheCandidateImage() { return Promise.reject(downloadError("候选图由客户端读取。", "CLIENT_IMAGE_UPLOAD_REQUIRED")); }
  // Product metadata retains source URLs/local asset IDs without fetching or writing binaries.
  async cacheEditableRecordImages(record) { return record; }
  async cacheRecordImages(record) { return record; }
  cacheCollectedImages(source) { return Promise.resolve(source); }
  writeProductManifest() {}
  rebuildReferenceIndex() {}
  deleteProductCache() {}
  deleteUnusedProductFiles() {}
  deleteUnreferencedGeneratedImage(source) { const id = this.assetId(source); if (id) this.remove(id); }
}

module.exports = { EphemeralImageService };
