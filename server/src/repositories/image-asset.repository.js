const { requireTenantId, getTenantContext } = require("../db/tenant-context");
const { appError } = require("../kernel/errors");
const { assetRef, withoutImageSignature, productImageRefs } = require("../storage/image-metadata");

const extensions = new Map([["image/png", ".png"], ["image/jpeg", ".jpg"], ["image/webp", ".webp"], ["image/gif", ".gif"]]);

function owner(explicitTenantId) {
  const tenantId = requireTenantId(explicitTenantId);
  const context = getTenantContext();
  if (context && context.tenantId !== tenantId) {
    throw appError("无权访问其他工作区的图片。", 403, "IMAGE_ACCESS_DENIED");
  }
  return tenantId;
}

class ImageAssetRepository {
  constructor({ db }) { this.db = db; }

  find(sha256, explicitTenantId) {
    return this.db.prepare("SELECT * FROM image_assets WHERE tenant_id=? AND sha256=? AND object_key IS NOT NULL")
      .get(owner(explicitTenantId), sha256) || null;
  }

  remainingBytes(explicitTenantId) {
    const row = this.db.prepare(`SELECT t.storage_quota_mb * 1048576 - COALESCE(SUM(a.byte_size), 0) AS available
      FROM tenants t LEFT JOIN image_assets a ON a.tenant_id=t.id WHERE t.id=? GROUP BY t.id`).get(owner(explicitTenantId));
    return Math.max(0, row?.available ?? 0);
  }

  save({ sha256, bytes, mime, object_key, source }, explicitTenantId) {
    const tenantId = owner(explicitTenantId);
    if (!/^[a-f0-9]{64}$/.test(sha256) || object_key !== `tenants/${tenantId}/sha256/${sha256}`
        || !Number.isSafeInteger(bytes) || bytes <= 0 || !extensions.has(mime) || !["upload", "generated"].includes(source)) {
      throw appError("图片索引信息无效。", 400, "IMAGE_METADATA_INVALID");
    }
    this.db.prepare(`INSERT INTO image_assets
      (tenant_id,sha256,ext,mime_type,byte_size,relative_path,object_key,source,created_at)
      VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(tenant_id,sha256) WHERE object_key IS NOT NULL DO NOTHING`)
      .run(tenantId, sha256, extensions.get(mime), mime, bytes, object_key, object_key, source, new Date().toISOString());
    const row = this.find(sha256, tenantId);
    if (row.object_key !== object_key || row.byte_size !== bytes || row.mime_type !== mime) {
      throw appError("服务器图片索引与文件不一致。", 409, "IMAGE_INTEGRITY_MISMATCH");
    }
    return row;
  }

  /** Runs in the product write transaction. Previous versions remain available. */
  indexProduct(record, platform, platformId, explicitTenantId) {
    const tenantId = owner(explicitTenantId);
    const identity = [tenantId, platform, platformId, Number(record.version || 1)];
    this.db.prepare("DELETE FROM product_image_assets WHERE tenant_id=? AND platform=? AND platform_id=? AND product_version=?")
      .run(...identity);
    let insert;
    for (const slot of productImageRefs(record)) {
      const match = assetRef.exec(withoutImageSignature(slot.url));
      // Older clients can save unresolved references. Never link another workspace's file.
      if (!match || match[1] !== String(tenantId)) continue;
      insert ||= this.db.prepare(`INSERT INTO product_image_assets
        (tenant_id,platform,platform_id,product_version,usage,sku_index,sku_id,position,sha256,source)
        VALUES (?,?,?,?,?,?,?,?,?,?)`);
      insert.run(...identity, slot.usage, slot.sku_index, slot.sku_id, slot.position,
        match[3], match[2] === "result" ? "generated" : "upload");
    }
  }

  listForProduct(platform, platformId, version, explicitTenantId) {
    return this.db.prepare(`SELECT DISTINCT a.sha256 FROM product_image_assets p
      JOIN image_assets a ON a.tenant_id=p.tenant_id AND a.sha256=p.sha256 AND a.object_key IS NOT NULL
      WHERE p.tenant_id=? AND p.platform=? AND p.platform_id=? AND p.product_version=? ORDER BY a.sha256`)
      .all(owner(explicitTenantId), platform, String(platformId), version).map(row => row.sha256);
  }
}

module.exports = { ImageAssetRepository };
