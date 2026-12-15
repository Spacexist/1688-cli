const fs = require("node:fs");
const path = require("node:path");
const { EphemeralImageService } = require("./ephemeral-image.service");
const { requireTenantId, getTenantContext, runWithTenantContext } = require("../db/tenant-context");
const { ConcurrencyController } = require("./concurrency-controller");
const { hasScope } = require("../kernel/scopes");
const cryptoService = require("./crypto.service");

/**
 * Multi-tenant proxy over ImageCacheService.
 * The private server store and the transient transport share the existing signed URLs.
 * HMAC-signed local URLs and tenant context prevent cross-tenant reads.
 */
class TenantImageCacheProxy {
  /** Store tenant storage root, image URL signing secret, and per-tenant cache instances. */
  constructor(options) {
    const settings = options || {};
    this.tenantsDirectory = path.resolve(String(settings.tenantsDirectory || settings.cacheDirectory || "./data/tenants"));
    this.signSecret = String(settings.imageUrlSignSecret || "dev-image-sign-secret");
    this.useXAccelRedirect = Boolean(settings.useXAccelRedirect);
    this.cpuPool = settings.cpuPool || null;
    this.assets = settings.assets || null;
    this.resultDownloads = new ConcurrencyController({ getConcurrency: () => 20, getPerAccountConcurrency: () => 10 });
    this.resultDownloadSequence = 0;
    this.closed = false;
    this.publicBasePrefix = "/api/v1/cache/image";
    this.instances = new Map();
    this.diskShaCache = new Map();
    this.pool = {
      bytes: 0,
      maxBytes: Number(settings.maxTransientBytes || 768 * 1024 * 1024),
      sweepAll: () => { for (const instance of this.instances.values()) instance.sweep(); }
    };
    this.pendingUploads = new Map();
    this.pendingUploadBytes = 0;
    this.sweepTimer = setInterval(() => { for (const instance of this.instances.values()) instance.sweep(); }, 30000);
    this.sweepTimer.unref();
    fs.mkdirSync(this.tenantsDirectory, { recursive: true });
  }

  storageStatus(product) {
    if (!this.assets) return { mode: "local", label: "仅本机可用" };
    return { mode: "server", label: "服务器磁盘",
      ...(product ? { asset_ids: this.assets.listForProduct(product) } : {}) };
  }

  /** Always re-open indexed originals before publishing. Legacy browser inputs still work. */
  async readAssetById(sha) {
    if (!/^[a-f0-9]{64}$/.test(sha)) return null;
    const tenantId = requireTenantId();
    const row = this.assets?.find(sha, tenantId);
    if (row) return this.assets.read(row);
    return this.readLocalImage(this.publicPrefix + "/ephemeral/input-" + sha);
  }

  /** Dynamically reflect the authenticated tenant's URL prefix (used by ProviderService validation). */
  get publicPrefix() {
    try {
      const tenantId = requireTenantId();
      return this.publicBasePrefix + "/" + String(tenantId);
    } catch (error) {
      return this.publicBasePrefix;
    }
  }

  /** Resolve the isolated ImageCacheService instance for the active tenant. */
  forTenant(explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    let instance = this.instances.get(tenantId);
    if (instance) {
      return instance;
    }
    const tenantCacheDir = path.join(this.tenantsDirectory, String(tenantId));
    const tenantImageDir = path.join(tenantCacheDir, "images");
    const signSecret = this.signSecret;
    const publicPrefix = this.publicBasePrefix + "/" + String(tenantId);
    instance = new EphemeralImageService({
      cacheDirectory: tenantCacheDir,
      imageDirectory: tenantImageDir,
      assets: this.assets,
      pool: this.pool,
      cpuPool: this.cpuPool,
      tenantId
    });
    instance.publicPrefix = publicPrefix;
    instance.signUrl = function signTenantRelativeUrl(relativePath) {
      const cleanRel = String(relativePath || "").replace(/\\/g, "/").replace(/^\/+/, "");
      const sig = cryptoService.signImageRelativePath(tenantId, cleanRel, signSecret);
      return publicPrefix + "/" + cleanRel + "?exp=" + sig.exp + "&sig=" + encodeURIComponent(sig.sig);
    };
    this.instances.set(tenantId, instance);
    return instance;
  }

  /** Refresh HMAC query signatures on any tenant-owned /api/v1/cache/image/<tid>/... URLs inside records. */
  resignValue(value, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const prefix = this.publicBasePrefix + "/" + String(tenantId) + "/";
    if (typeof value === "string") {
      const cleanPath = value.split("?")[0];
      if (cleanPath.indexOf(prefix) === 0) {
        const relPath = cleanPath.slice(prefix.length);
        const signed = cryptoService.signImageRelativePath(tenantId, relPath, this.signSecret);
        return prefix + relPath + "?exp=" + signed.exp + "&sig=" + encodeURIComponent(signed.sig);
      }
      return cleanPath.startsWith(this.publicBasePrefix + "/") ? cleanPath : value;
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.resignValue(item, tenantId));
    }
    if (value && typeof value === "object") {
      const clone = {};
      const keys = Object.keys(value);
      for (let i = 0; i < keys.length; i += 1) {
        const k = keys[i];
        clone[k] = this.resignValue(value[k], tenantId);
      }
      return clone;
    }
    return value;
  }

  /** Serve a tenant image after verifying either short-lived HMAC signature or matching Bearer token. */
  async serveHttpImage(request, response, authService) {
    const tenantId = Number(request.params.tenantId);
    const rawPath = Array.isArray(request.params.filepath)
      ? request.params.filepath.join("/")
      : String(request.params.filepath || request.params[0] || "");
    const wildcard = rawPath.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!Number.isSafeInteger(tenantId) || tenantId <= 0 || !wildcard || wildcard.indexOf("..") >= 0) {
      response.status(400).json({ ok: false, error: { code: "INVALID_IMAGE_PATH", message: "图片路径非法。" } });
      return;
    }
    let authorized = false;
    const exp = request.query && request.query.exp;
    const sig = request.query && request.query.sig;
    // An explicit caller must match the workspace, even when a different workspace's signed URL was copied.
    if (authService && request.get("Authorization")) {
      try {
        const auth = authService.verifyBearerRequest(request.get("Authorization"), request.clientIp || request.ip);
        authorized = auth.tenantId === tenantId && (!auth.apiTokenId ||
          ["products:read", "canvas:read"].some(scope => hasScope(auth.scopes, scope)));
      } catch (error) {
        authorized = false;
      }
    } else if (exp && sig) {
      authorized = cryptoService.verifyImageRelativePath(tenantId, wildcard, exp, sig, this.signSecret);
    }
    if (!authorized) {
      response.status(403).json({ ok: false, error: { code: "IMAGE_ACCESS_DENIED", message: "图片签名无效或无权访问该租户图片。" } });
      return;
    }

    if (wildcard.startsWith("ephemeral/")) {
      const match = /^ephemeral\/(input|result)-([a-f0-9]{64})$/.exec(wildcard);
      const row = match && this.assets?.find(match[2], tenantId);
      const instance = this.forTenant(tenantId);
      const asset = row ? await this.assets.read(row) : instance.readLocalImage(instance.publicPrefix + "/" + wildcard);
      if (asset) {
        response.setHeader("Cache-Control", "private, no-store");
        response.setHeader("Content-Type", asset.mimeType);
        response.setHeader("X-Image-Sha256", asset.sha256);
        response.setHeader("X-Image-Generated", match?.[1] === "result" ? "1" : "0");
        return response.send(asset.buffer);
      }
      if (row) return response.status(404).json({ ok: false, error: { code: "IMAGE_NOT_FOUND", message: "服务器缺少原图，请重新附加同一文件。" } });
      const diskFallback = this.findDiskFallbackByEphemeralPath(tenantId, wildcard);
      if (diskFallback) {
        if (this.useXAccelRedirect) {
          response.setHeader("X-Accel-Redirect", "/_internal_storage/tenants/" + String(tenantId) + "/images/" + diskFallback.relativePath);
          response.setHeader("Cache-Control", "private, max-age=21600");
          return response.status(200).end();
        }
        response.setHeader("Cache-Control", "private, max-age=21600");
        return response.sendFile(diskFallback.filePath);
      }
      response.setHeader("Cache-Control", "private, no-store");
      return response.status(410).json({ ok: false, error: { code: "EPHEMERAL_ASSET_EXPIRED", message: "图片已过本机取回时效，请从本机重新附加素材。" } });
    }

    const imageRoot = path.resolve(this.tenantsDirectory, String(tenantId), "images");
    const targetFile = path.resolve(imageRoot, wildcard);
    if (targetFile !== imageRoot && targetFile.indexOf(imageRoot + path.sep) !== 0) {
      response.status(403).json({ ok: false, error: { code: "IMAGE_ACCESS_DENIED", message: "图片路径越界。" } });
      return;
    }
    if (!fs.existsSync(targetFile) || !fs.statSync(targetFile).isFile()) {
      response.status(404).json({ ok: false, error: { code: "IMAGE_NOT_FOUND", message: "图片不存在。" } });
      return;
    }
    if (this.useXAccelRedirect) {
      response.setHeader("X-Accel-Redirect", "/_internal_storage/tenants/" + String(tenantId) + "/images/" + wildcard);
      response.setHeader("Cache-Control", "private, max-age=21600");
      response.status(200).end();
      return;
    }
    response.setHeader("Cache-Control", "private, max-age=21600");
    response.sendFile(targetFile);
  }

  // Forward all ImageCacheService public methods strictly into the active tenant instance.
  cacheCandidateImage(source) { return this.forTenant().cacheCandidateImage(source); }
  putImage(buffer, declared) { return this.forTenant().put(buffer, declared); }
  putImageAsync(buffer, declared, options) { return this.forTenant().putAsync(buffer, declared, options); }
  reserveUpload(bytes) {
    const tenant = requireTenantId(), pending = this.pendingUploads.get(tenant) || 0;
    if (pending + bytes > 96 * 1024 * 1024 || this.pendingUploadBytes + bytes > 256 * 1024 * 1024) {
      throw Object.assign(new Error("瞬态上传缓冲已满，请稍后重试。"), { statusCode: 429, code: "EPHEMERAL_UPLOAD_QUOTA" });
    }
    this.pendingUploads.set(tenant, pending + bytes); this.pendingUploadBytes += bytes;
    let released = false;
    return () => {
      if (released) return; released = true;
      this.pendingUploads.set(tenant, Math.max(0, (this.pendingUploads.get(tenant) || 0) - bytes)); this.pendingUploadBytes -= bytes;
    };
  }
  acknowledgeAsset(id) { return this.forTenant().acknowledge(id); }
  retainAssets(sources, owner) { return this.forTenant().retainAssets(sources, owner); }
  releaseAssets(sources, owner, options) { return this.forTenant().releaseAssets(sources, owner, options); }
  close() {
    this.closed = true;
    this.resultDownloads.cancelWhere(() => true, "图片服务已关闭。");
    clearInterval(this.sweepTimer);
    for (const instance of this.instances.values()) { for (const id of instance.entries.keys()) instance.remove(id); }
  }
  pauseCandidateCache() { return this.forTenant().pauseCandidateCache(); }
  resumeCandidateCache() { return this.forTenant().resumeCandidateCache(); }
  ensureDirectories() { return this.forTenant().ensureDirectories(); }
  isLocalImageUrl(source) { return this.forTenant().isLocalImageUrl(source); }
  readDataUrl(source) { return this.forTenant().readDataUrl(source); }
  readSource(source, options) { return this.forTenant().readSource(source, options); }
  readRemoteUrl(source, options) { return this.forTenant().readRemoteUrl(source, options); }
  /** Read-only fallback resolving expired ephemeral hashes against legacy product disk images for this tenant. */
  findDiskFallbackByEphemeralPath(tenantId, wildcard) {
    const match = /^ephemeral\/(?:input|result)-([a-f0-9]{64})$/i.exec(String(wildcard || ""));
    if (!match) return null;
    const sha = match[1].toLowerCase();
    const imageRoot = path.resolve(this.tenantsDirectory, String(tenantId), "images");
    if (!fs.existsSync(imageRoot)) return null;
    const now = Date.now();
    let entry = this.diskShaCache.get(tenantId);
    let filePath = entry?.index?.get(sha) || "";
    if ((!filePath || !fs.existsSync(filePath)) && (!entry || now - entry.builtAt > 15000)) {
      const index = new Map();
      const stack = [imageRoot];
      let visited = 0;
      while (stack.length && visited < 20000) {
        const dir = stack.pop();
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { continue; }
        for (let i = 0; i < entries.length; i += 1) {
          const item = entries[i];
          const full = path.join(dir, item.name);
          if (item.isDirectory()) {
            if (item.name !== "ephemeral") stack.push(full);
            continue;
          }
          if (!item.isFile()) continue;
          visited += 1;
          const m = /^([a-f0-9]{64})\.[a-z0-9]+$/i.exec(item.name);
          if (m && !index.has(m[1].toLowerCase())) index.set(m[1].toLowerCase(), full);
        }
      }
      entry = { index, builtAt: now };
      this.diskShaCache.set(tenantId, entry);
      filePath = index.get(sha) || "";
    }
    if (!filePath || !fs.existsSync(filePath)) return null;
    const rel = path.relative(imageRoot, filePath).replace(/\\/g, "/");
    return { filePath, relativePath: rel };
  }

  readLocalImage(localUrl) {
    const direct = this.forTenant().readLocalImage(localUrl);
    if (direct) return direct;
    const match = /\/api\/v1\/cache\/image\/(\d+)\/(ephemeral\/(?:input|result)-[a-f0-9]{64})(?:\?|$)/i.exec(String(localUrl || ""));
    if (!match) return null;
    const tenantId = Number(match[1]);
    if (tenantId !== requireTenantId()) return null;
    const fallback = this.findDiskFallbackByEphemeralPath(tenantId, match[2]);
    if (!fallback) return null;
    const buffer = fs.readFileSync(fallback.filePath);
    const ext = path.extname(fallback.filePath).toLowerCase();
    const mimeType = ext === ".png" ? "image/png" : (ext === ".webp" ? "image/webp" : (ext === ".gif" ? "image/gif" : "image/jpeg"));
    return { buffer, mimeType, extension: ext || ".jpg", sha256: match[2].slice(-64).toLowerCase(), bytes: buffer.length, generated: false };
  }
  resolveLocalImagePath(localUrl) { return this.forTenant().resolveLocalImagePath(localUrl); }
  localUrlExists(localUrl) { return Boolean(this.readLocalImage(localUrl)); }
  cacheMaskImage(source, taskId) { return this.forTenant().cacheMaskImage(source, taskId); }
  cacheImage(source, platform, kind, generated, productPath, options) {
    return this.forTenant().cacheImage(source, platform, kind, generated, productPath, options);
  }
  /** URL downloads have their own slots so a slow CDN cannot hold up provider status responses. */
  cacheGeneratedImage(source, options = {}) {
    if (this.closed) return Promise.reject(Object.assign(new Error("图片服务已关闭，请核对原任务。"), { code: "IMAGE_CPU_CLOSED", statusCode: 503 }));
    const instance = this.forTenant();
    if (String(source).startsWith("data:image/")) return instance.cacheGeneratedImage(source, options);
    const context = getTenantContext(), downloadId = ++this.resultDownloadSequence;
    const result = this.resultDownloads.run(() => runWithTenantContext(context, () => instance.cacheGeneratedImage(source, options)), {
      tenant_id: instance.tenantId, download_id: downloadId
    });
    const onAbort = () => this.resultDownloads.cancelWhere(meta => meta.download_id === downloadId, "图片任务已被放弃。");
    if (options.signal?.aborted) onAbort(); else options.signal?.addEventListener("abort", onAbort, { once: true });
    return result.finally(() => options.signal?.removeEventListener("abort", onAbort));
  }
  deleteUnreferencedGeneratedImage(localUrl) { return this.forTenant().deleteUnreferencedGeneratedImage(localUrl); }
  cacheImageList(sources, platform, kind, productPath) { return this.forTenant().cacheImageList(sources, platform, kind, productPath); }
  cacheImageEntries(entries, platform, kind, productPath) { return this.forTenant().cacheImageEntries(entries, platform, kind, productPath); }
  cacheSkuImages(sku, platform, productPath) { return this.forTenant().cacheSkuImages(sku, platform, productPath); }
  cacheCollectedImages(sourceData, platform, productPath) { return this.forTenant().cacheCollectedImages(sourceData, platform, productPath); }
  deleteProductCache(record) { return this.forTenant().deleteProductCache(record); }
  rebuildReferenceIndex(records) { return this.forTenant().rebuildReferenceIndex(records); }
  isImageReferencedByIndex(localUrl) { return this.forTenant().isImageReferencedByIndex(localUrl); }
  isImageReferenced(localUrl) { return this.forTenant().isImageReferenced(localUrl); }
  cacheEditableRecordImages(record) { return this.forTenant().cacheEditableRecordImages(record); }
  cacheRecordImages(record) { return this.forTenant().cacheRecordImages(record); }
  deleteUnusedProductFiles(urls, active) { return this.forTenant().deleteUnusedProductFiles ? this.forTenant().deleteUnusedProductFiles(urls, active) : undefined; }
}

module.exports = { TenantImageCacheProxy: TenantImageCacheProxy };
