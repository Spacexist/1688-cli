const { requireAuthContext, requireTenantId } = require("../db/tenant-context");
const { runInTransaction } = require("../db/sqlite");
const { appError } = require("../kernel/errors");

const unpack = row => row && ({ ...JSON.parse(row.data), actor:row.actor, at:row.at, event_id:row.seq });

class ListingRepository {
  constructor(db) { this.db = db; }

  module(tenant, shop, kind, target) {
    const row = this.db.prepare(`SELECT version,updated_at,data FROM ali1688_listing_modules
      WHERE tenant_id=? AND shop_id IS ? AND kind=? AND target=? ORDER BY version DESC LIMIT 1`)
      .get(requireTenantId(tenant), shop, kind, target);
    return row && {...JSON.parse(row.data), version:row.version, updated_at:row.updated_at};
  }

  saveModule(tenant, shop, kind, target, data, expected) {
    return runInTransaction(this.db, () => {
      const prior = this.module(tenant,shop,kind,target);
      if ((prior?.version ?? null) !== expected)
        throw appError("模板已更新，请重新读取后核对。",409,"TEMPLATE_CHANGED");
      this.db.prepare(`INSERT INTO ali1688_listing_modules(tenant_id,shop_id,kind,target,data,updated_at)
        VALUES (?,?,?,?,?,?)`).run(requireTenantId(tenant),shop,kind,target,JSON.stringify(data),new Date().toISOString());
      return this.module(tenant,shop,kind,target);
    });
  }

  moduleNames(tenant) {
    return this.db.prepare(`SELECT target FROM ali1688_listing_modules WHERE tenant_id=? AND shop_id IS NULL
      AND kind='content' GROUP BY target ORDER BY target`).all(requireTenantId(tenant)).map(row=>row.target);
  }

  history(tenant, shop, kind, target) {
    return this.db.prepare(`SELECT * FROM ali1688_listing_events
      WHERE tenant_id=? AND shop_id=? AND kind=? AND target=? ORDER BY seq DESC`)
      .all(requireTenantId(tenant), shop, kind, target).map(unpack);
  }

  reviewer(tenant,shop,id) {
    const row = this.db.prepare(`SELECT actor_json FROM ali1688_listing_events
      WHERE tenant_id=? AND shop_id=? AND kind='decision' AND seq=?`).get(requireTenantId(tenant),shop,id);
    return row?.actor_json && JSON.parse(row.actor_json);
  }

  // A replay returns the original decision; it cannot reinstate a later rejection.
  append(tenant, shop, kind, key, signature, build, actorJson = null) {
    const auth = requireAuthContext();
    if (auth.tenantId !== requireTenantId(tenant) || !auth.userId) throw appError("工作区不匹配", 403, "TENANT_MISMATCH");
    return runInTransaction(this.db, () => {
      const prior = this.db.prepare("SELECT * FROM ali1688_listing_events WHERE tenant_id=? AND request_key=? ORDER BY seq")
        .all(tenant, key);
      if (prior.length) {
        if (prior[0].signature !== signature || prior[0].kind !== kind || prior[0].actor !== auth.userId)
          throw appError("请求号已用于其他操作", 409, "LISTING_REQUEST_CONFLICT");
        return { events:prior.map(unpack), replayed:true };
      }
      const insert = this.db.prepare(`INSERT INTO ali1688_listing_events
        (tenant_id,shop_id,kind,target,actor,actor_json,request_key,signature,data,at) VALUES (?,?,?,?,?,?,?,?,?,?) RETURNING *`);
      const at = new Date().toISOString();
      const events = build().map(({target, ...data}) => unpack(insert.get(tenant, shop, kind, target,
        auth.userId, actorJson, key, signature, JSON.stringify(data), at)));
      return {events, replayed:false};
    });
  }
}
module.exports = { ListingRepository };
