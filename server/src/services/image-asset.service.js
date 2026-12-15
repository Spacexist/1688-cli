const fs = require("node:fs");
const path = require("node:path");
const { requireTenantId } = require("../db/tenant-context");
const { ImageAssetRepository } = require("../repositories/image-asset.repository");
const { createPrivateImageStore } = require("./private-image-store");

function inside(base, target) {
  const relative = path.relative(base, target);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
}

// Fail startup if a private file could be served as a static asset or swept as cache.
function openImageStore(storage) {
  const directory = storage.privateImagesDirectory;
  if (!directory) return null;
  const excluded = ["web", "admin-web", "shared"].map(name => path.resolve(__dirname, "../../..", name));
  excluded.push(storage.tenantsDirectory, storage.runtimeDirectory);
  function check(root) {
    for (const dir of excluded.filter(Boolean)) {
      const base = fs.existsSync(dir) ? fs.realpathSync(dir) : path.resolve(dir);
      if (inside(base, root) || inside(root, base)) {
        throw Object.assign(new Error("图片私有目录不能与网站、旧素材或临时缓存目录重叠。"), { code: "IMAGE_STORE_CONFIG_INVALID" });
      }
    }
  }
  check(path.resolve(directory));
  const store = createPrivateImageStore(directory);
  check(fs.realpathSync(directory));
  return store;
}

/** The client only supplies a digest. Neither paths nor tenant IDs come from the upload. */
class ImageAssetService {
  constructor({ db, store }) {
    this.repository = new ImageAssetRepository({ db });
    this.store = store;
    this.writes = new Map();
    this.reserved = new Map();
  }

  async save(buffer, { sha256, mime }, generated) {
    const tenantId = requireTenantId();
    const object_key = "tenants/" + tenantId + "/sha256/" + sha256;
    const pending = this.writes.get(object_key);
    if (pending) return pending;
    const reserved = this.reserved.get(tenantId) || 0;
    const bytes = buffer.length;
    const charge = this.repository.find(sha256, tenantId) ? 0 : bytes;
    if (charge && reserved + charge > this.repository.remainingBytes(tenantId)) {
      throw Object.assign(new Error("工作区图片存储空间不足，请检查存储配额。"), { code: "IMAGE_STORAGE_QUOTA", statusCode: 413 });
    }
    this.reserved.set(tenantId, reserved + charge);
    // Re-attaching a known original also repairs a missing file. Publish the index only after the file is complete.
    const write = this.store.put(object_key, buffer).then(() => this.repository.save({
      sha256, bytes, mime, object_key, source: generated ? "generated" : "upload"
    }, tenantId));
    this.writes.set(object_key, write);
    try {
      return await write;
    } finally {
      this.writes.delete(object_key);
      const rest = this.reserved.get(tenantId) - charge;
      if (rest) this.reserved.set(tenantId, rest);
      else this.reserved.delete(tenantId);
    }
  }

  listForProduct(product) {
    return this.repository.listForProduct(product.platform, product.platform_id, product.version, requireTenantId());
  }

  find(sha, tenantId) {
    const row = this.repository.find(sha, tenantId);
    if (row && row.object_key !== "tenants/" + tenantId + "/sha256/" + sha) {
      throw Object.assign(new Error("素材索引与工作区不匹配。"), { code: "IMAGE_INTEGRITY_MISMATCH", statusCode: 409 });
    }
    return row;
  }

  #image(row, buffer) {
    if (!buffer) return null;
    if (buffer.length !== row.byte_size) {
      throw Object.assign(new Error("素材大小与索引不一致。"), { code: "IMAGE_INTEGRITY_MISMATCH", statusCode: 409 });
    }
    return { buffer, sha256: row.sha256, bytes: row.byte_size, mime: row.mime_type, mimeType: row.mime_type,
      extension: row.ext, generated: row.source === "generated" };
  }

  async read(row) {
    return this.#image(row, await this.store.get(row.object_key));
  }

  readSync(row) {
    return this.#image(row, this.store.getSync(row.object_key));
  }
}

module.exports = { ImageAssetService, openImageStore };
