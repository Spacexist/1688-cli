const { randomUUID, createHash } = require("node:crypto");
const { runInTransaction } = require("../db/sqlite");
const { requireTenantId } = require("../db/tenant-context");
const { hasScope } = require("../kernel/scopes");
const { appError } = require("../kernel/errors");

const digest = (data) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const actions = [
  "read",
  "collect",
  "edit",
  "approve",
  "export",
  "orders",
  "ship",
  "refund",
  "draft",
  "publish",
  "image"
];
function access(db, tenant, user) {
  const row = db
    .prepare("SELECT * FROM shop_access WHERE tenant_id=? AND user_id=?")
    .get(requireTenantId(tenant), user);
  return row && { shops: JSON.parse(row.shops), actions: JSON.parse(row.actions), revision: row.revision };
}

// Restricted accounts use shop-scoped operations instead of legacy tenant-wide 1688 routes.
function accountScopes(db, tenant, user, granted) {
  const acl = access(db, tenant, user);
  if (!acl) return granted;
  const scopes = ["cli:invoke", "account:read", "products:read", ...acl.actions.map((a) => "operations:" + a)];
  if (acl.actions.includes("image")) scopes.push("canvas:run", "canvas:read");
  return scopes.filter((s) => hasScope(granted, s));
}

class ShopRecords {
  constructor(db, tenant, shop) {
    this.db = db;
    this.tenant = requireTenantId(tenant);
    this.shop = shop;
    this.keys = [this.tenant, shop];
  }
  atomic(fn) {
    return runInTransaction(this.db, fn);
  }
  get(kind, key) {
    const row = this.db
      .prepare("SELECT data FROM shop_operations WHERE tenant_id=? AND shop_id=? AND kind=? AND record_key=?")
      .get(...this.keys, kind, String(key));
    return row ? JSON.parse(row.data) : null;
  }
  list(kind, limit = -1) {
    return this.db
      .prepare(
        `SELECT data FROM shop_operations WHERE tenant_id=? AND shop_id=? AND kind=?
      ORDER BY updated_at DESC,rowid DESC LIMIT ?`
      )
      .all(...this.keys, kind, limit)
      .map((r) => JSON.parse(r.data));
  }
  put(kind, key, item) {
    this.db
      .prepare(
        `INSERT INTO shop_operations VALUES (?,?,?,?,?,?)
      ON CONFLICT(tenant_id,shop_id,kind,record_key) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at`
      )
      .run(...this.keys, kind, String(key), JSON.stringify(item), new Date().toISOString());
    return item;
  }
  audit(user, action, target, outcome, details = {}) {
    this.put("audit", randomUUID(), {
      user,
      action,
      target,
      outcome,
      at: new Date().toISOString(),
      version: this.get("policy", "active")?.version || 0,
      ...details
    });
  }
  replay(key, signature) {
    const row = this.db
      .prepare("SELECT shop_id,data FROM shop_operations WHERE tenant_id=? AND kind='request' AND record_key=?")
      .get(this.tenant, key);
    if (!row) return null;
    const saved = JSON.parse(row.data);
    if (row.shop_id !== this.shop || saved.signature !== signature)
      throw appError("请求号已绑定其他内容，请核对原操作。", 409, "REQUEST_CONFLICT");
    return saved.task ? this.get("task", saved.task) : saved.result;
  }
  uploads() {
    return this.db
      .prepare(
        `SELECT t.id,t.batch_id,t.product_name,t.cargo_number,t.offer_id,t.draft_id,t.status,t.stage,
      t.updated_at,t.error_code,t.product_platform_id,json_extract(t.payload_json,'$.product_version') version,
      p.version local_version FROM ali1688_publish_tasks t LEFT JOIN products p ON p.tenant_id=t.tenant_id
      AND p.platform=t.product_platform AND p.platform_id=t.product_platform_id
      WHERE t.tenant_id=? AND t.shop_id=? ORDER BY t.updated_at DESC`
      )
      .all(...this.keys);
  }
  catalog() {
    return new Map(
      this.db
        .prepare(
          `SELECT product_id,platform_id FROM products WHERE tenant_id=? AND platform='1688'
      AND product_id IS NOT NULL`
        )
        .all(this.tenant)
        .map((r) => [r.product_id, r.platform_id])
    );
  }
  seller() {
    return this.db
      .prepare(
        `SELECT o.offer_id,o.updated_at,s.source,o.product FROM ali1688_seller_offers o
      JOIN ali1688_seller_summary s USING(tenant_id,shop_id) WHERE o.tenant_id=? AND o.shop_id=?`
      )
      .all(...this.keys)
      .map(({ product, ...row }) => ({ ...row, ...JSON.parse(product) }));
  }
  members() {
    return this.db
      .prepare("SELECT id,username,status FROM users WHERE tenant_id=? AND role!='admin' AND status!='deleted'")
      .all(this.tenant)
      .map((u) => ({ ...u, access: access(this.db, this.tenant, u.id) || null }));
  }
  static claim(db, now) {
    return runInTransaction(db, () => {
      const row = db
        .prepare(
          `SELECT * FROM shop_operations WHERE kind='schedule' AND json_extract(data,'$.next')<=?
        ORDER BY json_extract(data,'$.next') LIMIT 1`
        )
        .get(now);
      if (!row) return;
      const job = JSON.parse(row.data);
      const store = new ShopRecords(db, row.tenant_id, row.shop_id);
      store.put("schedule", row.record_key, { ...job, next: now + job.hours * 3600000 });
      return { store, job };
    });
  }
}

module.exports = { ShopRecords, accountScopes, access, actions, digest };
