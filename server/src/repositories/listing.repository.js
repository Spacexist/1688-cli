const { requireAuthContext, requireTenantId } = require("../db/tenant-context");
const { runInTransaction } = require("../db/sqlite");
const { appError } = require("../kernel/errors");
// The seed lists the current catalog. Superseded categories stay in SQLite for history.
const catalogIds = new Set(Object.keys(require("../db/ali1688-attributes.json")));

const unpack = row => row && ({ ...JSON.parse(row.data), actor:row.actor, at:row.at, event_id:row.seq });

class ListingRepository {
  constructor(db) { this.db = db; }

  // No seller settings or filled values are permitted in this reference table.
  categoryTemplate(cat) {
    if (!catalogIds.has(String(cat))) return;
    const row=this.db.prepare(`SELECT name,version,source,custom_limit,attributes_json
      FROM ali1688_category_templates WHERE cat_id=? ORDER BY version DESC LIMIT 1`).get(cat);
    return row && {name:row.name,version:row.version,source:row.source,maxCustomItems:row.custom_limit,
      attributes:JSON.parse(row.attributes_json)};
  }

  categoryIds() {
    return [...catalogIds];
  }

  logisticsArchive(tenant) {
    const row=this.db.prepare("SELECT captured_at,data FROM ali1688_logistics_archive WHERE tenant_id=?")
      .get(requireTenantId(tenant));
    return row ? {...JSON.parse(row.data),captured_at:row.captured_at} : null;
  }

  productFreight(tenant,shop,binding,platformId) {
    if (!binding) return {};
    const rows=this.db.prepare(`SELECT p.platform_id,f.freight_id,f.address_id,f.freight_type FROM ali1688_product_freight f
      JOIN products p ON p.id=f.product_id AND p.tenant_id=f.tenant_id AND p.platform='1688'
      WHERE f.tenant_id=? AND f.shop_id=? AND f.binding=?`+(platformId?" AND p.platform_id=?":""))
      .all(requireTenantId(tenant),shop,binding,...(platformId?[platformId]:[]));
    return Object.fromEntries(rows.map(r=>["1688:"+r.platform_id,{freight_id:r.freight_id || null,
      address_id:r.address_id,freight_type:r.freight_type}]));
  }

  setProductFreight(tenant,shop,binding,input) {
    tenant=requireTenantId(tenant);
    return runInTransaction(this.db,()=>{
      const row=this.db.prepare(`SELECT id FROM products WHERE tenant_id=? AND platform='1688'
        AND platform_id=? AND version=?`).get(tenant,input.product_platform_id,input.product_version);
      const prior=this.productFreight(tenant,shop,binding,input.product_platform_id)["1688:"+input.product_platform_id];
      const current=this.module(tenant,shop,"logistics",binding);
      const type=input.freight_type || "T",address=input.address_id || null;
      if (!row || (prior?.freight_id ?? null)!==input.previous_id || current?.version!==input.expected_version ||
          (prior?.address_id ?? null)!==(input.previous_address ?? null) ||
          (prior?.freight_type || "T")!==(input.previous_type || "T") ||
          current.stale || !current.address || (address && !current.addresses.includes(address)) ||
          !(current.modes || ["T"]).includes(type) ||
          (input.freight_id && !current.freight.some(f=>f.id===input.freight_id && f.enabled && !f.removed &&
            (f.mode || "T")===type && (!f.origin || f.origin===(address || current.address)))))
        throw appError("商品或本店运费已变化，请刷新后重新选择。",409,"FREIGHT_CHANGED");
      const keys=[tenant,shop,binding,row.id];
      if (input.freight_id || address || type!=="T") this.db.prepare(`INSERT INTO ali1688_product_freight
        (tenant_id,shop_id,binding,product_id,freight_id,address_id,freight_type) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(tenant_id,shop_id,binding,product_id) DO UPDATE SET freight_id=excluded.freight_id,
        address_id=excluded.address_id,freight_type=excluded.freight_type`)
        .run(...keys,input.freight_id || "",address,type);
      else this.db.prepare("DELETE FROM ali1688_product_freight WHERE tenant_id=? AND shop_id=? AND binding=? AND product_id=?")
        .run(...keys);
      return {freight_id:input.freight_id};
    });
  }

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
