const { runInTransaction } = require("../db/sqlite");
const { requireTenantId } = require("../db/tenant-context");

function readItem({ snapshot_json, ...metadata }) {
  return { ...JSON.parse(snapshot_json), ...metadata };
}

class ReviewRepository {
  constructor(db) { this.db = db; }

  transaction(fn) { return runInTransaction(this.db, fn); }

  previous(tenantId, keyHash) {
    return this.db.prepare("SELECT id, request_hash FROM review_batches WHERE tenant_id=? AND request_key_hash=?")
      .get(requireTenantId(tenantId), keyHash);
  }

  insert(tenantId, batch, keyHash, requestHash) {
    const tenant = requireTenantId(tenantId);
    this.db.prepare(`INSERT INTO review_batches
      (tenant_id,id,request_key_hash,request_hash,name,shop_id,shop_name,created_by,created_at)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(tenant, batch.id, keyHash, requestHash,
      batch.name, batch.shop_id, batch.shop_name, batch.created_by, batch.created_at);
    const add = this.db.prepare(`INSERT INTO review_items
      (tenant_id,batch_id,id,ordinal,snapshot_json) VALUES (?,?,?,?,?)`);
    batch.items.forEach(({ id, ...snapshot }, position) => {
      add.run(tenant, batch.id, id, position, JSON.stringify(snapshot));
    });
  }

  // Select batches before joining their items, so pagination never splits a batch.
  list(tenantId, { id, shop_id, limit }) {
    const tenant = requireTenantId(tenantId);
    const rows = this.db.prepare(`WITH recent AS (
        SELECT id, name, shop_id, shop_name, created_by, created_at, rowid AS seq
        FROM review_batches WHERE tenant_id=? AND (? IS NULL OR id=?) AND (? IS NULL OR shop_id=?)
        ORDER BY created_at DESC, rowid DESC LIMIT ?
      )
      SELECT b.id AS batch_id, b.name, b.shop_id, b.shop_name, b.created_by, b.created_at,
             i.id, i.snapshot_json, i.version, i.status, i.reason, i.decided_by, i.decided_at
      FROM recent b JOIN review_items i ON i.tenant_id=? AND i.batch_id=b.id
      ORDER BY b.created_at DESC, b.seq DESC, i.ordinal`).all(
      tenant, id ?? null, id ?? null, shop_id ?? null, shop_id ?? null, limit, tenant);
    const groups = new Map();
    for (const { batch_id, name, shop_id: shopId, shop_name, created_by, created_at, ...item } of rows) {
      if (!groups.has(batch_id)) {
        groups.set(batch_id, { id: batch_id, name, shop_id: shopId, shop_name, created_by, created_at, items: [] });
      }
      groups.get(batch_id).items.push(readItem(item));
    }
    return Array.from(groups.values());
  }

  // One terminal decision for one immutable image candidate. Actor and timestamp
  // are stored in the same compare-and-swap as the review version.
  decide(tenantId, { batch_id, item_id, version, decision, reason }, userId, timestamp) {
    const result = this.db.prepare(`UPDATE review_items
      SET status=?, reason=?, decided_by=?, decided_at=?, version=version+1
      WHERE tenant_id=? AND batch_id=? AND id=? AND version=? AND status='pending'`)
      .run(decision, reason, userId, timestamp, requireTenantId(tenantId), batch_id, item_id, version);
    return result.changes === 1;
  }
}

module.exports = { ReviewRepository };
