const { requireTenantId } = require("../db/tenant-context");
const { runInTransaction, migrateArchivedProductVersions } = require("../db/sqlite");
const { appError } = require("../kernel/errors");
const { ImageAssetRepository } = require("./image-asset.repository");
const { assertImageMetadataOnly, serializeProductMetadata } = require("../storage/image-metadata");
const ProductContract = require("../../../shared/product-contract");
const summaryFunctions = new WeakSet();

/** Project only list/count/risk fields inside SQLite; full JSON leaves SQLite only for the requested page. */
function summaryMetadataSql() {
  return `WITH tenant_products AS (
    SELECT id,tenant_id,platform,platform_id,version,sort_order,updated_at,payload_json
    FROM products WHERE tenant_id=? AND platform IN ('temu','tiktok','shein','1688') AND json_valid(payload_json)
  ), raw AS (
    SELECT p.id,p.tenant_id,p.platform,p.platform_id,p.version,p.sort_order,p.updated_at,p.payload_json AS doc
    FROM tenant_products p
    WHERE (p.platform<>'1688' OR COALESCE(json_extract(p.payload_json,'$.source_channel'),'') IN ('free_canvas','ali1688_sourcing')
        OR json_type(p.payload_json,'$.source_data.offerMeta')='object' OR json_extract(p.payload_json,'$.workspace_edited')=1
        OR p.platform_id NOT IN (SELECT CAST(json_extract(payload_json,'$.bound_1688_platform_id') AS TEXT)
          FROM tenant_products WHERE platform<>'1688' AND json_extract(payload_json,'$.bound_1688_platform_id') IS NOT NULL))
  ), normalized AS (
    SELECT raw.*,
      CASE WHEN json_type(doc,'$.listing_json')='object' THEN json_extract(doc,'$.listing_json') WHEN json_type(doc,'$.source_data.listing')='object' THEN json_extract(doc,'$.source_data.listing') ELSE '{}' END AS listing,
      CASE WHEN json_type(doc,'$.sku') IS NOT NULL AND json_type(doc,'$.sku')<>'null' THEN CASE WHEN json_type(doc,'$.sku')='array' THEN json_extract(doc,'$.sku') ELSE '[]' END
        ELSE CASE WHEN platform='1688' AND json_type(doc,'$.source_data.skuRows')='array' THEN json_extract(doc,'$.source_data.skuRows') WHEN platform='tiktok' AND json_type(doc,'$.source_data.skus')='array' THEN json_extract(doc,'$.source_data.skus') WHEN platform IN ('temu','shein') AND json_type(doc,'$.source_data.sku')='array' THEN json_extract(doc,'$.source_data.sku') ELSE '[]' END END AS skus,
      CASE WHEN json_type(doc,'$.gallery_image_urls') IS NOT NULL AND json_type(doc,'$.gallery_image_urls')<>'null' THEN CASE WHEN json_type(doc,'$.gallery_image_urls')='array' THEN json_extract(doc,'$.gallery_image_urls') ELSE '[]' END
        ELSE CASE WHEN platform='1688' AND json_type(doc,'$.source_data.galleryImageUrls')='array' THEN json_extract(doc,'$.source_data.galleryImageUrls') WHEN platform='tiktok' AND json_type(doc,'$.source_data.product.gallery')='array' THEN json_extract(doc,'$.source_data.product.gallery') WHEN platform IN ('temu','shein') AND json_type(doc,'$.source_data.goods.gallery')='array' THEN json_extract(doc,'$.source_data.goods.gallery') ELSE '[]' END END AS gallery,
      COALESCE(json_extract(doc,'$.score'),json_extract(doc,'$.collected_json.score'),json_extract(doc,'$.source_data.score'),json_extract(doc,'$.source_data.scoring.score')) AS score,
      CASE WHEN platform='1688' THEN 1 WHEN json_type(doc,'$.matched_1688')='object' THEN COALESCE(json_extract(doc,'$.matched_1688.status'),'')='matched'
        ELSE EXISTS(SELECT 1 FROM products supplier WHERE supplier.tenant_id=raw.tenant_id AND supplier.platform='1688' AND supplier.platform_id=CAST(json_extract(doc,'$.bound_1688_platform_id') AS TEXT) AND json_valid(supplier.payload_json)) END AS has_supply
    FROM raw
  ), metadata AS (
    SELECT normalized.*,
      COALESCE(NULLIF(json_extract(listing,'$.title'),''),NULLIF(json_extract(doc,'$.product_name'),''),
        CASE WHEN platform='tiktok' THEN COALESCE(NULLIF(json_extract(doc,'$.source_data.product.title'),''),NULLIF(json_extract(doc,'$.source_data.rawProductInfo.title'),''),json_extract(doc,'$.source_data.goods.goodsName')) ELSE json_extract(doc,'$.source_data.goods.goodsName') END,'未命名商品') AS product_name,
      COALESCE(NULLIF(json_extract(doc,'$.product_category'),''),
        (SELECT group_concat(trim(json_extract(CASE WHEN b.type='object' THEN b.value ELSE '{}' END,'$.name')),' > ') FROM json_each(CASE WHEN json_type(doc,'$.source_data.breadcrumb')='array' THEN json_extract(doc,'$.source_data.breadcrumb') ELSE '[]' END) b WHERE trim(COALESCE(json_extract(CASE WHEN b.type='object' THEN b.value ELSE '{}' END,'$.name'),'')) NOT IN ('','首页')),
        CASE WHEN platform='tiktok' THEN (SELECT group_concat(trim(COALESCE(json_extract(CASE WHEN c.type='object' THEN c.value ELSE '{}' END,'$.name'),json_extract(CASE WHEN c.type='object' THEN c.value ELSE '{}' END,'$.category_name'))),' > ') FROM json_each(CASE WHEN json_type(doc,'$.source_data.product.categories')='array' THEN json_extract(doc,'$.source_data.product.categories') ELSE '[]' END) c) ELSE json_extract(doc,'$.source_data.productCategory') END,'') AS product_category,
      (SELECT COUNT(*) FROM json_each(gallery) g WHERE CASE WHEN g.type='text' THEN g.value ELSE COALESCE(json_extract(CASE WHEN g.type='object' THEN g.value ELSE '{}' END,'$.url'),json_extract(CASE WHEN g.type='object' THEN g.value ELSE '{}' END,'$.imageUrl'),'') END<>'') AS gallery_count,
      json_array_length(skus) AS sku_count,
      CASE WHEN score IS NULL OR score='' THEN 0 WHEN typeof(score) IN ('integer','real') THEN 1
        WHEN typeof(score)='text' AND trim(score) NOT GLOB '*[^0-9.eE+-]*' AND trim(score) GLOB '*[0-9]*' THEN 1 ELSE 0 END AS is_scored
    FROM normalized
  )`;
}

function summarySearch(query) {
  const q = String(query || "").trim().toLowerCase();
  return q ? { sql: " WHERE instr(lower(product_name||' '||product_category||' '||platform_id||' '||COALESCE(json_extract(doc,'$.product_id'),'')),?)>0", args: [q] } : { sql: "", args: [] };
}

/** Persist individual product identities without rewriting unrelated product rows. */
class ProductRepository {
  constructor(options) {
    this.db = options.db;
    this.assets = new ImageAssetRepository(options);
  }

  migrateArchivedVersions(archiveDb) {
    migrateArchivedProductVersions(this.db, archiveDb);
  }

  deletedVersion(platform, platformId, explicitTenantId) {
    const row = this.db.prepare("SELECT last_version FROM deleted_product_versions WHERE tenant_id=? AND platform=? AND platform_id=?")
      .get(requireTenantId(explicitTenantId), String(platform), String(platformId));
    return row?.last_version || 0;
  }

  find(identity, explicitTenantId) {
    const row = this.db.prepare("SELECT payload_json FROM products WHERE tenant_id = ? AND platform = ? AND platform_id = ?")
      .get(requireTenantId(explicitTenantId), String(identity.platform), String(identity.platformId ?? identity.platform_id));
    if (!row) return null;
    try { return JSON.parse(row.payload_json); } catch (_) { return null; }
  }

  /** Read scalar identifiers once per tenant revision, without allocating full product documents. */
  collectionIdentityState(explicitTenantId) {
    const rows = this.db.prepare("SELECT platform,platform_id,product_id,sort_order,json_extract(payload_json,'$.main_id') main_id,json_extract(payload_json,'$.mainid') mainid FROM products WHERE tenant_id=? AND json_valid(payload_json) ORDER BY sort_order,id")
      .all(requireTenantId(explicitTenantId));
    const state = { mainMax: 0, platformMax: new Map(), mainIds: new Map(), sortMax: -1, hasDuplicates: false };
    const seen = new Set();
    for (const row of rows) {
      const key = row.product_id ? "product:" + row.platform + ":" + row.product_id : "platform:" + row.platform + ":" + row.platform_id;
      if (seen.has(key)) state.hasDuplicates = true;
      seen.add(key);
      const main = Number(row.main_id || 0), local = Number(row.platform_id || 0);
      if (Number.isFinite(main)) state.mainMax = Math.max(state.mainMax, main);
      if (Number.isFinite(local)) state.platformMax.set(row.platform, Math.max(state.platformMax.get(row.platform) || 0, local));
      state.sortMax = Math.max(state.sortMax, Number(row.sort_order));
      const mainKey = row.platform + ":" + String(row.main_id || row.mainid || "");
      if (!state.mainIds.has(mainKey)) state.mainIds.set(mainKey, row.platform_id);
    }
    return state;
  }

  /** Load only the source product and the binding neighbours touched by one collection. */
  collectionRecords(scope, state, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId), selected = new Map();
    const add = row => {
      if (row && !selected.has(row.id)) {
        try { selected.set(row.id, { ...row, record: JSON.parse(row.payload_json) }); } catch (_) { /* Same corrupt-row behaviour as full reads. */ }
      }
    };
    const byPlatform = (platform, id) => {
      if (id === undefined || id === null || id === "") return;
      add(this.db.prepare("SELECT id,platform,platform_id,sort_order,payload_json FROM products WHERE tenant_id=? AND platform=? AND platform_id=?").get(tenantId, platform, String(id)));
    };
    const sourceFilter = scope.productId ? "product_id=?" : "(product_id IS NULL OR product_id='')";
    add(this.db.prepare("SELECT id,platform,platform_id,sort_order,payload_json FROM products WHERE tenant_id=? AND platform=? AND " + sourceFilter + " ORDER BY sort_order,id LIMIT 1")
      .get(tenantId, scope.platform, ...(scope.productId ? [scope.productId] : [])));
    if (scope.platform === "1688" && (scope.targetMainId || scope.targetPlatformId)) {
      for (const platform of ["temu", "tiktok", "shein"]) {
        if (scope.targetMainId) byPlatform(platform, state.mainIds.get(platform + ":" + scope.targetMainId));
        byPlatform(platform, scope.targetPlatformId);
      }
      const targets = [...selected.values()].filter(row => row.platform !== "1688");
      for (const target of targets) {
        byPlatform("1688", target.record.bound_1688_platform_id);
        for (const row of this.db.prepare("SELECT id,platform,platform_id,sort_order,payload_json FROM products WHERE tenant_id=? AND platform='1688' AND temu_main_id=?")
          .all(tenantId, target.platform_id)) add(row);
      }
      for (const supplier of [...selected.values()].filter(row => row.platform === "1688")) {
        // At most one target is rebound; the first two references retain the first remaining owner.
        for (const row of this.db.prepare("SELECT id,platform,platform_id,sort_order,payload_json FROM products WHERE tenant_id=? AND json_valid(payload_json) AND CAST(json_extract(payload_json,'$.bound_1688_platform_id') AS TEXT)=? AND platform IN ('temu','tiktok','shein') ORDER BY sort_order,id LIMIT 2")
          .all(tenantId, supplier.platform_id)) add(row);
      }
    }
    return [...selected.values()].sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
  }

  /** Detect product mutations using indexed/scalar columns, independently of risk-rule changes. */
  summaryStamp(explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const tenant = this.db.prepare("SELECT cache_version,updated_at FROM tenants WHERE id=?").get(tenantId);
    const rows = this.db.prepare("SELECT COUNT(*) count,COALESCE(SUM(version),0) versions,COALESCE(MAX(updated_at),'') modified FROM products WHERE tenant_id=? AND platform IN ('temu','tiktok','shein','1688')").get(tenantId);
    return JSON.stringify([tenant?.cache_version || 0,rows.count,rows.versions,rows.modified]);
  }

  listSummaryIdentities(explicitTenantId) {
    return this.db.prepare("SELECT id,version,updated_at FROM products WHERE tenant_id=? AND platform IN ('temu','tiktok','shein','1688') AND json_valid(payload_json)").all(requireTenantId(explicitTenantId));
  }

  /** Aggregate only normalized SKU specification text; never allocate all full SKU arrays in application memory. */
  listSummaryRiskInputs(ids, explicitTenantId) {
    if (!summaryFunctions.has(this.db)) {
      this.db.function("fashionclip_summary_sku_specs", { deterministic: true }, (value, platform, stored) => {
        let sku;
        try {
          const raw = JSON.parse(value);
          sku = stored ? ProductContract.normalizeSkus([raw])[0]
            : ProductContract.normalizeSkus(ProductContract.extractSkuRows(platform === "tiktok" ? { skus: [raw] } : { sku: [raw] }, platform))[0];
        } catch (_) { return ""; }
        return [sku?.SubSku1,sku?.SubSku2].filter(Boolean).join(" ");
      });
      summaryFunctions.add(this.db);
    }
    const subset = ids ? " WHERE id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))" : "";
    return this.db.prepare(summaryMetadataSql() + ` SELECT id,version,updated_at,platform,platform_id,product_name AS title,
      json_extract(listing,'$.keywords') AS keywords,json_extract(listing,'$.bullet_points') AS bullet_points,
      COALESCE(json_extract(listing,'$.description'),'') AS description,sku_count,gallery_count,
      CASE WHEN json_type(doc,'$.detail_image_urls')='array' THEN json_array_length(json_extract(doc,'$.detail_image_urls')) ELSE 0 END AS detail_count,
      (SELECT group_concat(fashionclip_summary_sku_specs(CASE WHEN s.type='object' THEN s.value ELSE '{}' END,platform,json_type(doc,'$.sku')='array'),' | ') FROM json_each(skus) s) AS sku_text
      FROM metadata` + subset).all(requireTenantId(explicitTenantId), ...(ids ? [JSON.stringify(ids)] : []));
  }

  /** Studio filters by review state after the normal tenant and platform visibility rules.
   * Project card fields once, without loading every SKU and listing into application memory.
   */
  listStudioCards({ platform, q }, explicitTenantId) {
    const filters = [], params = [requireTenantId(explicitTenantId)];
    if (platform) {
      filters.push("platform = ?");
      params.push(platform);
    }
    if (q) {
      filters.push("instr(lower(product_name||' '||product_category||' '||platform_id||' '||COALESCE(json_extract(doc,'$.product_id'),'')||' '||COALESCE(json_extract(doc,'$.cargo_number'),'')),?) > 0");
      params.push(q.trim().toLowerCase());
    }
    const where = filters.length ? " WHERE " + filters.join(" AND ") : "";
    return this.db.prepare(summaryMetadataSql() + `
      SELECT id, platform, platform_id, version, product_name, product_category, gallery_count, sku_count,
        COALESCE(json_extract(doc,'$.cargo_number'),'') AS cargo_number,
        COALESCE(NULLIF(json_extract(doc,'$.main_image_url'),''), json_extract(doc,'$.source_data.mainImageUrl'),
          json_extract(gallery,'$[0].url'), json_extract(gallery,'$[0].imageUrl'),
          CASE WHEN json_type(gallery,'$[0]')='text' THEN json_extract(gallery,'$[0]') END,'') AS main_image_url
      FROM metadata` + where + " ORDER BY sort_order, id").all(...params);
  }

  /** Apply search/flags/counts in SQL and read full payloads only for one ordered page. */
  listSummaryPage(options = {}, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId), search = summarySearch(options.q);
    if (options.platform) {
      search.sql = (search.sql || " WHERE 1") + " AND platform=?";
      search.args.push(options.platform);
    }
    const prefix = summaryMetadataSql() + ", risk_ids AS (SELECT CAST(value AS INTEGER) id FROM json_each(?)), blocked_ids AS (SELECT CAST(value AS INTEGER) id FROM json_each(?))";
    const args = [tenantId,JSON.stringify(options.riskIds || []),JSON.stringify(options.blockedIds || [])];
    const summary = options.counts?.summary || this.db.prepare(prefix + ` SELECT COUNT(*) total,COALESCE(SUM(is_scored),0) scored,COALESCE(SUM(1-is_scored),0) unscored,
      COALESCE(SUM(NOT has_supply),0) unbound,COALESCE(SUM(id IN (SELECT id FROM risk_ids)),0) risk,
      COALESCE(SUM(has_supply AND gallery_count>=3 AND id NOT IN (SELECT id FROM blocked_ids)),0) ready FROM metadata` + search.sql).get(...args,...search.args);
    const filters = { all: "1", unscored: "NOT is_scored", risk: "id IN (SELECT id FROM risk_ids)",
      unbound: "NOT has_supply", ready: "has_supply AND gallery_count>=3 AND id NOT IN (SELECT id FROM blocked_ids)" };
    const where = (search.sql || " WHERE 1") + " AND (" + filters[options.filter || "all"] + ")";
    const total = options.counts ? options.counts.total : Number(this.db.prepare(prefix + " SELECT COUNT(*) total FROM metadata" + where).get(...args,...search.args).total);
    const rows = this.db.prepare(prefix + ", selected AS (SELECT * FROM metadata" + where + `) SELECT p.payload_json,m.id,m.gallery_count,m.sku_count,m.has_supply FROM selected m
      JOIN products p ON p.id=m.id AND p.tenant_id=m.tenant_id ORDER BY m.sort_order,m.id LIMIT ? OFFSET ?`)
      .all(...args,...search.args,options.limit,options.offset);
    return { rows,summary,pagination: { offset: options.offset,limit: options.limit,total } };
  }

  save(record, explicitTenantId, sortOrder, now = new Date().toISOString()) {
    if (!this.db.isTransaction) return runInTransaction(this.db, () => this.save(record, explicitTenantId, sortOrder, now));
    assertImageMetadataOnly(record);
    const tenantId = requireTenantId(explicitTenantId);
    const platform = String(record.platform || "temu").toLowerCase();
    const platformId = String(record.platform_id || record.main_id || (sortOrder === undefined ? "" : sortOrder + 1));
    const previous = this.db.prepare("SELECT payload_json, version, sort_order FROM products WHERE tenant_id = ? AND platform = ? AND platform_id = ?")
      .get(tenantId, platform, platformId);
    const order = sortOrder === undefined ? Number(previous?.sort_order || 0) : sortOrder;
    // Keep unmodified legacy payloads intact, including records without an explicit version.
    let payload = serializeProductMetadata(record);
    if (previous?.payload_json === payload) {
      if (Number(previous.sort_order) === order) return false;
      this.db.prepare("UPDATE products SET sort_order=?,updated_at=? WHERE tenant_id=? AND platform=? AND platform_id=?")
        .run(order, now, tenantId, platform, platformId);
      return true;
    }
    // Imports and collection can bring an older version. Compare at the live version
    // so a repeated snapshot is a no-op, but different content gets a new version.
    const proposed = Number(record.version ?? 1);
    if (!Number.isSafeInteger(proposed) || proposed < 0) {
      throw appError("商品版本号无效。", 400, "PRODUCT_VERSION_INVALID");
    }
    const floor = previous ? previous.version : this.deletedVersion(platform, platformId, tenantId) + 1;
    const version = Math.max(proposed, floor);
    if (record.version !== version) {
      record.version = version;
      if (record.collected_json?.version === proposed) record.collected_json.version = version;
      payload = serializeProductMetadata(record);
    }
    if (previous && record.version === previous.version) {
      if (previous.payload_json !== payload) {
        record.version++;
        if (record.collected_json?.version === previous.version) record.collected_json.version = record.version;
        payload = serializeProductMetadata(record);
      } else if (Number(previous.sort_order) === order) return false;
    }
    if (!Number.isSafeInteger(record.version)) throw appError("商品版本号已达上限。", 409, "PRODUCT_VERSION_INVALID");
    this.db.prepare(
      "INSERT INTO products (tenant_id, platform, platform_id, product_id, temu_main_id, payload_json, version, sort_order, created_at, updated_at) "
      + "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(tenant_id, platform, platform_id) DO UPDATE SET "
      + "product_id = excluded.product_id, temu_main_id = excluded.temu_main_id, payload_json = excluded.payload_json, "
      + "version = excluded.version, sort_order = excluded.sort_order, updated_at = excluded.updated_at"
    ).run(tenantId, platform, platformId, record.product_id ? String(record.product_id) : null,
      String(record.linked_temu_platform_id || record.main_id || "") || null,
      payload, Number(record.version || 1), order, now, now);
    this.assets.indexProduct(record, platform, platformId, tenantId);
    return true;
  }

  /** Batch import uses a snapshot, but only changed or removed rows are written. */
  synchronize(records, explicitTenantId, now) {
    if (!this.db.isTransaction) return runInTransaction(this.db, () => this.synchronize(records, explicitTenantId, now));
    const tenantId = requireTenantId(explicitTenantId), kept = new Set();
    records.forEach((record, index) => {
      if (!record || typeof record !== "object") return;
      const platform = String(record.platform || "temu").toLowerCase();
      const platformId = String(record.platform_id || record.main_id || index + 1);
      kept.add(platform + ":" + platformId);
      this.save(record, tenantId, index, now);
    });
    const rows = this.db.prepare("SELECT id, platform, platform_id FROM products WHERE tenant_id = ?").all(tenantId);
    const remove = this.db.prepare("DELETE FROM products WHERE tenant_id = ? AND id = ?");
    for (const row of rows) if (!kept.has(row.platform + ":" + row.platform_id)) remove.run(tenantId, row.id);
  }
}

module.exports = { ProductRepository };
