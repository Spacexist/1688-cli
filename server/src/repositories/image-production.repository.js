const { runInTransaction } = require("../db/sqlite");
const { requireAuthContext, requireTenantId } = require("../db/tenant-context");
const { appError } = require("../kernel/errors");
const { assertImageMetadataOnly } = require("../storage/image-metadata");

function unpack(row) {
  return row && { rowId: row.product_row_id, receipt: JSON.parse(row.receipt_json) };
}

class ImageProductionRepository {
  constructor(db) { this.db = db; }

  transaction(fn) { return runInTransaction(this.db, fn); }

  // Platform IDs can be re-used after deletion. Never transfer a previous
  // product's candidates or selections to a newly created row.
  productRow({ platform, platform_id }) {
    const row = this.db.prepare("SELECT id FROM products WHERE tenant_id=? AND platform=? AND platform_id=?")
      .get(requireTenantId(), platform, platform_id);
    if (!row) throw appError("找不到商品。", 404, "PRODUCT_NOT_FOUND");
    return row.id;
  }

  previous({ key, digest }) {
    const row = this.db.prepare("SELECT input_hash, receipt_json FROM product_image_operations WHERE tenant_id=? AND key_hash=?")
      .get(requireTenantId(), key);
    if (!row) return null;
    if (row.input_hash !== digest) {
      throw appError("同一请求标识已用于不同的制图操作。", 409, "OPERATION_PARAMETER_CONFLICT");
    }
    return JSON.parse(row.receipt_json);
  }

  save(rowId, { key, digest }, receipt) {
    const { tenantId, userId } = requireAuthContext();
    assertImageMetadataOnly(receipt);
    this.db.prepare(`INSERT INTO product_image_operations
      (tenant_id, user_id, product_row_id, key_hash, input_hash, job_id, action, receipt_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      tenantId, userId, rowId, key, digest, receipt.job_id, receipt.action, JSON.stringify(receipt), receipt.created_at);
    return receipt;
  }

  job(id) {
    const row = this.db.prepare(`SELECT product_row_id, receipt_json FROM product_image_operations
      WHERE tenant_id=? AND job_id=? AND action!='adopt'`).get(requireTenantId(), id);
    if (!row) throw appError("找不到制图任务。", 404, "IMAGE_JOB_NOT_FOUND");
    return unpack(row);
  }

  recent(rowId) {
    return this.db.prepare(`SELECT receipt_json FROM product_image_operations
      WHERE tenant_id=? AND product_row_id=? AND action!='adopt'
      ORDER BY created_at DESC, rowid DESC LIMIT 30`).all(requireTenantId(), rowId).map(row => JSON.parse(row.receipt_json));
  }

  selections(jobId) {
    const rows = this.db.prepare(`SELECT receipt_json FROM product_image_operations
      WHERE tenant_id=? AND job_id=? AND action='adopt' ORDER BY rowid`).all(requireTenantId(), jobId);
    return new Map(rows.map(row => {
      const { candidate_id, version } = JSON.parse(row.receipt_json);
      return [candidate_id, version];
    }));
  }
}

module.exports = { ImageProductionRepository };
