const crypto = require("node:crypto");
const { runInTransaction } = require("../db/sqlite");
const { requireTenantId, getTenantContext } = require("../db/tenant-context");
const { CompetitorWatchRepository } = require("./competitor-watch.repository");
const { ProductionRunRepository } = require("./production-run.repository");
const { shopBinding } = require("../services/ali1688-draft.service");
const { encryptText, decryptText } = require("../services/crypto.service");

const ENC_PREFIX = "enc:v1:";
const SELLING = new Set(["上架中", "已上架", "出售中", "销售中", "在售"]);

function sealField(plain, masterKey) {
  const text = String(plain || "");
  if (!text || !masterKey) return text;
  if (text.startsWith(ENC_PREFIX)) return text;
  return ENC_PREFIX + encryptText(text, masterKey);
}

function unsealField(stored, masterKey) {
  const text = String(stored || "");
  if (!text) return "";
  if (!text.startsWith(ENC_PREFIX)) return text;
  if (!masterKey) return "";
  try { return decryptText(text.slice(ENC_PREFIX.length), masterKey); }
  catch (_) { return ""; }
}

function safeJsonParse(raw, fallback) {
  if (!raw || typeof raw !== "string") return fallback;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return fallback;
  }
}

function maskProxy(raw) {
  const text = String(raw || "").trim();
  if (!text) return "";
  try {
    const u = new URL(text);
    if (u.username || u.password) {
      u.username = "***";
      u.password = "***";
      return u.toString();
    }
    return text;
  } catch (_) {
    return "••••••";
  }
}

const SHOP_ACCENT_PALETTE = ["#e58352", "#8b7cf6", "#38bdf8", "#34d399", "#fbbf24", "#f472b6"];

function inferTemplateShop(name) {
  const s = String(name || "");
  if (s.includes("芙宁娜")) return "芙宁娜1";
  if (s.includes("夜兰")) return "夜兰";
  if (s.includes("晴光")) return "晴光";
  if (s.includes("正樾")) return "正樾";
  if (s.includes("恒光")) return "恒光";
  return "";
}

function normalizePublishConfig(raw, shopRow) {
  const parsed = typeof raw === "string" ? safeJsonParse(raw, {}) : (raw && typeof raw === "object" ? raw : {});
  const idNum = Number(shopRow?.id || 0);
  return {
    template_shop: String(parsed.template_shop ?? inferTemplateShop(shopRow?.name) ?? "").trim(),
    send_address: String(parsed.send_address || "").trim(),
    freight_template: String(parsed.freight_template || "").trim(),
    user_category: String(parsed.user_category || "").trim(),
    album_name: String(parsed.album_name || "默认相册").trim(),
    album_id: String(parsed.album_id || "").trim(),
    album_used: Math.max(0, Number(parsed.album_used || 0)),
    album_capacity: Math.max(1, Number(parsed.album_capacity || 500)),
    // Only legacy batches for never-configured shops use the old fallback. Preserve explicit clearing.
    default_cat_id: String(parsed.default_cat_id ?? "1037271").trim(),
    accent_color: /^#[0-9a-fA-F]{6}$/.test(String(parsed.accent_color || ""))
      ? String(parsed.accent_color)
      : SHOP_ACCENT_PALETTE[Math.max(0, (idNum || 1) - 1) % SHOP_ACCENT_PALETTE.length]
  };
}

function toShopRecord(row, includeSecrets = false, masterKey = "") {
  if (!row) return null;
  const config = safeJsonParse(row.publish_config_json, {}) || {};
  const rawToken = unsealField(row.auth_token, masterKey);
  const rawProxy = unsealField(row.proxy_url, masterKey);
  const record = {
    id: Number(row.id),
    tenant_id: Number(row.tenant_id),
    shop_key: String(row.shop_key),
    name: String(row.name),
    port: Number(row.port),
    mcp_url: String(row.mcp_url || ""),
    has_auth_token: Boolean(rawToken),
    has_proxy: Boolean(rawProxy),
    proxy_masked: maskProxy(rawProxy),
    fp_seed: Number(row.fp_seed || 0),
    user_data_dir: String(row.user_data_dir || ""),
    cdp: safeJsonParse(row.cdp_json, null),
    login_status: String(row.login_status || "unknown"),
    login_username: String(row.login_username || ""),
    has_default_category: Boolean(String(config.default_cat_id || "").trim()),
    publish_config: normalizePublishConfig(config, row),
    verified_at: row.verified_at || null,
    last_checked_at: row.last_checked_at || null,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
  if (includeSecrets) {
    record.auth_token = rawToken;
    record.proxy_url = rawProxy;
  }
  return record;
}

function toPublishTaskRecord(row) {
  if (!row) return null;
  return {
    id: String(row.id),
    tenant_id: Number(row.tenant_id),
    batch_id: String(row.batch_id || ""),
    shop_id: Number(row.shop_id),
    product_platform: String(row.product_platform || "temu"),
    product_platform_id: String(row.product_platform_id || ""),
    product_name: String(row.product_name || ""),
    mode: String(row.mode || "draft"),
    cat_id: String(row.cat_id || ""),
    cargo_number: String(row.cargo_number || ""),
    status: String(row.status || "queued"),
    stage: String(row.stage || "queued"),
    offer_id: String(row.offer_id || ""),
    draft_id: String(row.draft_id || ""),
    draft_check: safeJsonParse(row.draft_check_json, null),
    error_code: String(row.error_code || ""),
    error_message: String(row.error_message || ""),
    payload: safeJsonParse(row.payload_json, {}),
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

function toTrafficSnapshotRecord(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    tenant_id: Number(row.tenant_id),
    shop_id: Number(row.shop_id),
    stat_date: String(row.stat_date),
    uv: Number(row.uv || 0),
    pv: Number(row.pv || 0),
    reveal_cnt: Number(row.reveal_cnt || 0),
    ctr: Number(row.ctr || 0),
    inquiry_count: Number(row.inquiry_count || 0),
    order_count: Number(row.order_count || 0),
    gmv: Number(row.gmv || 0),
    items: safeJsonParse(row.items_json, []),
    meta: safeJsonParse(row.meta_json, {}),
    source: String(row.source || "sync"),
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

function toCompanyRecord(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    tenant_id: Number(row.tenant_id),
    shop_url: String(row.shop_url),
    member_id: String(row.member_id || ""),
    company_name: String(row.company_name || ""),
    location: String(row.location || ""),
    metrics: safeJsonParse(row.metrics_json, {}),
    product_count: Number(row.product_count || 0),
    last_scraped_at: row.last_scraped_at,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

function toJobRecord(row) {
  if (!row) return null;
  return {
    id: String(row.id),
    tenant_id: Number(row.tenant_id),
    shop_id: row.shop_id === null || row.shop_id === undefined ? null : Number(row.shop_id),
    company_id: row.company_id === null || row.company_id === undefined ? null : Number(row.company_id),
    template_id: row.template_id === null || row.template_id === undefined ? null : Number(row.template_id),
    target_url: String(row.target_url),
    status: String(row.status),
    progress: safeJsonParse(row.progress_json, {}),
    company: safeJsonParse(row.company_json, null),
    products: safeJsonParse(row.products_json, []),
    error_code: String(row.error_code || ""),
    error_message: String(row.error_message || ""),
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

function toScrapeTemplateRecord(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    tenant_id: Number(row.tenant_id),
    name: String(row.name || ""),
    category: String(row.category || ""),
    company_url: String(row.company_url || ""),
    shop_id: row.shop_id === null || row.shop_id === undefined ? null : Number(row.shop_id),
    max_pages: Number(row.max_pages || 2),
    max_products: Number(row.max_products || 24),
    include_details: Boolean(row.include_details),
    detail_limit: Number(row.detail_limit || 5),
    ingest_to_pool: Boolean(row.ingest_to_pool),
    auto_publish_shop_ids: safeJsonParse(row.auto_publish_shop_ids_json, []),
    notes: String(row.notes || ""),
    interval_hours: Number(row.interval_hours || 0),
    next_at: row.next_at || null,
    schedule_error: row.last_error || "",
    last_run_at: row.last_run_at || null,
    last_job_id: String(row.last_job_id || ""),
    last_status: String(row.last_status || ""),
    last_count: Number(row.last_count || 0),
    run_count: Number(row.run_count || 0),
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

/** Tenant-isolated SQLite persistence for 1688 shops, company profiles, and scrape jobs. */
class Ali1688Repository {
  constructor(options = {}) {
    if (!options.db) throw new Error("Ali1688Repository requires sqlite db");
    this.db = options.db;
    this.watch = new CompetitorWatchRepository(this.db);
    this.matrix = new (require("./ali1688-matrix.repository").MatrixRepository)(this.db);
    this.production = new ProductionRunRepository(this.db);
    this.encryptionMasterKey = String(options.encryptionMasterKey || process.env.ENCRYPTION_MASTER_KEY || "");
  }

  saveSellerSnapshot(shopId, snapshot, { source, at, startedAt, binding }, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    return runInTransaction(this.db, () => {
      const shop = this.findShopById(shopId, tenantId);
      if (!shop) throw Object.assign(new Error("店铺不存在"), { statusCode: 404 });
      if (binding && binding !== shopBinding(shop)) {
        throw Object.assign(new Error("店铺账号已变化，请重新同步。"), { statusCode: 409, code: "SELLER_SESSION_CHANGED" });
      }
      const old = this.db.prepare("SELECT * FROM ali1688_seller_summary WHERE tenant_id=? AND shop_id=?").get(tenantId, shopId);
      if (old && old.synced_at > at) throw Object.assign(new Error("已有较新的卖家数据"), { statusCode: 409 });
      if (old && old.source !== source) throw Object.assign(new Error("归档与在线店铺须分开存放"), { statusCode: 409 });
      const groups = safeJsonParse(old?.groups_json, {});
      for (const [name, value] of Object.entries(snapshot.groups)) groups[name] = { value, at };
      this.db.prepare(`INSERT INTO ali1688_seller_summary (tenant_id,shop_id,synced_at,source,groups_json)
        VALUES (?,?,?,?,?) ON CONFLICT(tenant_id,shop_id) DO UPDATE SET
        synced_at=excluded.synced_at, groups_json=excluded.groups_json`)
        .run(tenantId, shopId, at, source, JSON.stringify(groups));
      const put = this.db.prepare(`INSERT INTO ali1688_seller_offers (tenant_id,shop_id,offer_id,updated_at,product,metrics,tasks)
        VALUES (?,?,?,?,?,?,?) ON CONFLICT(tenant_id,shop_id,offer_id) DO UPDATE SET
        updated_at=excluded.updated_at,product=excluded.product,
        metrics=COALESCE(excluded.metrics,metrics),tasks=COALESCE(excluded.tasks,tasks)`);
      for (const row of snapshot.items) {
        put.run(tenantId, shopId, row.offer_id, at, JSON.stringify(row.product),
          row.metrics ? JSON.stringify({ ...row.metrics, at }) : null,
          row.tasks ? JSON.stringify({ names: row.tasks, at }) : null);
      }
      const verified = source === "live" && binding && startedAt && startedAt <= at
        ? this._verifySellerOffers(tenantId, shopId, binding, startedAt, at, snapshot.items) : 0;
      return { shop_id: shopId, synced_at: at, verified, updated: snapshot.items.length, fields: Object.keys(snapshot.groups) };
    });
  }

  // Called inside saveSellerSnapshot's transaction. A partial page cannot invalidate a
  // previous delivery. An explicit later non-selling status removes its public link.
  _verifySellerOffers(tenant, shop, binding, startedAt, at, items) {
    if (!items.length) return 0;
    const offers = new Map(items.map(row => [String(row.offer_id), row.product]));
    const tasks = this.db.prepare(`SELECT id, status, stage, offer_id, cargo_number, product_name, updated_at,
        json_extract(payload_json, '$.shop_binding') AS binding, COUNT(*) OVER (PARTITION BY offer_id) AS claims
      FROM ali1688_publish_tasks WHERE tenant_id=? AND shop_id=? AND mode='live' AND offer_id<>''
        AND (status IN ('submitted','live') OR stage='manual_pending')`).all(tenant,shop);
    const change = this.db.prepare(`UPDATE ali1688_publish_tasks SET status=?, stage=?, updated_at=?,
        payload_json=json_set(payload_json,'$.first_verified_at',COALESCE(json_extract(payload_json,'$.first_verified_at'),?)),
        error_code='', error_message=''
      WHERE tenant_id=? AND shop_id=? AND id=?`);
    let verified = 0;
    for (const task of tasks) {
      const product = offers.get(task.offer_id);
      if (!product || task.binding !== binding || task.updated_at >= startedAt) continue;
      // Older installations may already have two unverified claims for one receipt.
      if (task.claims > 1) {
        this._conflictingOffer(tenant, task.id, task.offer_id);
        continue;
      }
      const cargo = String(product.cargo_number ?? "").trim();
      // A manually typed number is not a platform receipt. Require independent seller
      // evidence for the exact cargo number, and reject a conflicting title if supplied.
      if (task.stage === "manual_pending" && (!cargo || !task.cargo_number ||
          (product.title && product.title.trim() !== task.product_name.trim()))) continue;
      const mismatch = cargo && task.cargo_number && cargo !== task.cargo_number;
      const selling = SELLING.has(product.status);
      if (task.status === "live" && (mismatch || (product.status && !selling))) {
        change.run("submitted", "seller_offline", at, task.updated_at, tenant, shop, task.id);
      } else if (task.status !== "live" && selling && !mismatch && ["valid","all"].includes(product.list_filter)) {
        verified += change.run("live", "seller_verified", at, at, tenant, shop, task.id).changes;
      }
    }
    return verified;
  }

  _conflictingOffer(tenant, taskId, offerId) {
    this.db.prepare(`UPDATE ali1688_publish_tasks SET status='unconfirmed', stage='unconfirmed', offer_id='',
        payload_json=json_set(payload_json,'$.conflicting_offer_id',?), updated_at=?,
        error_code='OFFER_ID_CONFLICT', error_message='商品号与同店另一任务冲突，请核对后补录。'
      WHERE tenant_id=? AND id=? AND mode='live'`).run(offerId, new Date().toISOString(), tenant, taskId);
  }

  sellerSummaries(explicitTenantId) {
    const tid = requireTenantId(explicitTenantId);
    return this.db.prepare(`SELECT s.*, (SELECT COUNT(*) FROM ali1688_seller_offers o
      WHERE o.tenant_id=s.tenant_id AND o.shop_id=s.shop_id) AS coverage
      FROM ali1688_seller_summary s WHERE s.tenant_id=? ORDER BY s.shop_id`).all(tid)
      .map(({ shop_id, synced_at, source, coverage, groups_json }) =>
        ({ shop_id, synced_at, source, coverage, groups: safeJsonParse(groups_json, {}) }));
  }

  sellerOffer(shopId, offerId, tenantId) {
    const row = this.db.prepare(`SELECT o.*, s.source, s.synced_at
      FROM ali1688_seller_offers o JOIN ali1688_seller_summary s
      ON o.tenant_id=s.tenant_id AND o.shop_id=s.shop_id
      WHERE o.tenant_id=? AND o.shop_id=? AND o.offer_id=?`)
      .get(requireTenantId(tenantId), shopId, offerId);
    if (!row) return null;
    return {
      shop_id: shopId, offer_id: row.offer_id, source: row.source, synced_at: row.synced_at,
      updated_at: row.updated_at, ...JSON.parse(row.product),
      metrics: safeJsonParse(row.metrics, null), tasks: safeJsonParse(row.tasks, null)
    };
  }

  deliveryRows(batchId, tenantId) {
    return this.db.prepare(`SELECT t.id AS task_id, t.shop_id, s.name AS shop_name,
      t.product_platform, t.product_platform_id, t.product_name, t.cargo_number, t.mode,
      json_extract(t.payload_json, '$.source_draft_task_id') AS source_draft_task_id,
      json_extract(t.payload_json, '$.source_draft_id') AS source_draft_id,
      json_extract(t.payload_json, '$.first_verified_at') AS first_verified_at,
      json_extract(t.payload_json, '$.conflicting_offer_id') AS conflicting_offer_id,
      t.status, t.stage, t.offer_id, t.draft_id, t.draft_check_json, t.error_code, t.error_message, t.updated_at,
      json_extract(t.payload_json, '$.product_version') AS product_version,
      json_extract(t.payload_json, '$.matrix') AS matrix_json
      FROM ali1688_publish_tasks t JOIN ali1688_shops s ON s.tenant_id=t.tenant_id AND s.id=t.shop_id
      WHERE t.tenant_id=? AND t.batch_id=? ORDER BY t.shop_id, t.id`).all(requireTenantId(tenantId), batchId)
      .map(({ draft_check_json, matrix_json, ...row }) => ({ ...row, draft_check: safeJsonParse(draft_check_json, null),
        ...(matrix_json && { matrix: JSON.parse(matrix_json) }) }));
  }

  sellerOffers(shopId, { filter, page, query }, explicitTenantId) {
    const conditions = {
      all: "1",
      stock: "(json_extract(product,'$.stock')=0 OR json_extract(product,'$.low_stock')=1)",
      unseen: "json_extract(metrics,'$.exposure')=0",
      unconverted: "json_extract(metrics,'$.exposure')>0 AND json_extract(metrics,'$.gmv')=0",
      suggestions: "json_array_length(tasks,'$.names')>0"
    };
    const params = [requireTenantId(explicitTenantId), shopId];
    let where = "tenant_id=? AND shop_id=? AND " + (Object.hasOwn(conditions, filter) ? conditions[filter] : "1");
    if (query) {
      where += " AND (instr(offer_id,?)>0 OR instr(lower(json_extract(product,'$.title')), lower(?))>0)";
      params.push(query, query);
    }
    const total = this.db.prepare("SELECT COUNT(*) AS n FROM ali1688_seller_offers WHERE " + where).get(...params).n;
    const limit = 20;
    const rows = this.db.prepare("SELECT * FROM ali1688_seller_offers WHERE " + where +
      " ORDER BY updated_at DESC, offer_id DESC LIMIT ? OFFSET ?").all(...params, limit, (page-1)*limit);
    const items = rows.map(row => ({
      offer_id: row.offer_id, updated_at: row.updated_at, ...JSON.parse(row.product),
      metrics: safeJsonParse(row.metrics, null), tasks: safeJsonParse(row.tasks, null)
    }));
    return { shop_id: shopId, total, page, limit, items };
  }

  saveBrowserRoute(shopId, config, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    try {
      const old = this.findShopById(shopId,tenantId);
      if (!old) throw Object.assign(new Error("店铺不存在"),{statusCode:404});
      // Separate routed adapter from any legacy desktop process still serving the old profile.
      const port = old.cdp ? old.port : this.allocateAvailablePort(28071);
      if (config.ip==="127.0.0.1" && (port===config.port || this.db.prepare("SELECT 1 FROM ali1688_shops WHERE port=?").get(config.port))) throw Object.assign(new Error("端口与店铺服务冲突"),{statusCode:409});
      this.db.prepare("UPDATE ali1688_shops SET cdp_json=?,port=?,mcp_url=?,login_status='unknown',updated_at=? WHERE id=? AND tenant_id=?")
        .run(JSON.stringify(config),port,"http://127.0.0.1:"+port,new Date().toISOString(),shopId,tenantId);
    } catch (err) {
      if (!String(err.message).includes("idx_shop_cdp_endpoint")) throw err;
      throw Object.assign(new Error("该 CDP 地址和端口已分配给其他实例。"), {statusCode:409,code:"CDP_ENDPOINT_TAKEN"});
    }
    return this.findShopById(shopId,tenantId,true);
  }

  allocateAvailablePort(basePort = 18071) {
    const used = new Set(
      this.db.prepare("SELECT port FROM ali1688_shops WHERE port IS NOT NULL UNION SELECT json_extract(cdp_json,'$.port') AS port FROM ali1688_shops WHERE cdp_json IS NOT NULL").all().map((r) => Number(r.port))
    );
    let port = Number(basePort || 18071);
    while (used.has(port) && port < 65000) port += 1;
    return port;
  }

  listShops(explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const rows = this.db
      .prepare("SELECT * FROM ali1688_shops WHERE tenant_id = ? ORDER BY id ASC")
      .all(tenantId);
    return rows.map((row) => toShopRecord(row, false, this.encryptionMasterKey));
  }

  findShopById(shopId, explicitTenantId, includeSecrets = false) {
    const tenantId = requireTenantId(explicitTenantId);
    const row = this.db
      .prepare("SELECT * FROM ali1688_shops WHERE id = ? AND tenant_id = ?")
      .get(Number(shopId), tenantId);
    return toShopRecord(row, includeSecrets, this.encryptionMasterKey);
  }

  findShopByKey(shopKey, explicitTenantId, includeSecrets = false) {
    const tenantId = requireTenantId(explicitTenantId);
    const row = this.db
      .prepare("SELECT * FROM ali1688_shops WHERE shop_key = ? AND tenant_id = ?")
      .get(String(shopKey), tenantId);
    return toShopRecord(row, includeSecrets, this.encryptionMasterKey);
  }

  upsertShop(input, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const now = new Date().toISOString();
    const shopKey = String(input.shop_key || "").trim();
    const existing = this.db
      .prepare("SELECT * FROM ali1688_shops WHERE tenant_id = ? AND shop_key = ?")
      .get(tenantId, shopKey);
    if (existing?.cdp_json && (input.mcp_url !== existing.mcp_url || input.port !== existing.port)) {
      throw Object.assign(new Error("已绑定的浏览器请通过 CDP 配置修改。"),{statusCode:409,code:"CDP_BOUND"});
    }
    const port = Number(input.port || (existing && existing.port) || this.allocateAvailablePort(18071));
    const mcpUrl = String(input.mcp_url || (existing && existing.mcp_url) || `http://127.0.0.1:${port}`).trim();
    const existingToken = unsealField(existing && existing.auth_token, this.encryptionMasterKey);
    const plainToken = input.auth_token !== undefined
      ? String(input.auth_token)
      : (existingToken || crypto.randomBytes(24).toString("hex"));
    const existingProxy = unsealField(existing && existing.proxy_url, this.encryptionMasterKey);
    const plainProxy = input.proxy_url !== undefined ? String(input.proxy_url) : existingProxy;
    const authToken = sealField(plainToken, this.encryptionMasterKey);
    const proxyUrl = sealField(plainProxy, this.encryptionMasterKey);
    const fpSeed = input.fp_seed !== undefined ? Number(input.fp_seed || 0) : Number((existing && existing.fp_seed) || 0);
    const userDataDir = input.user_data_dir !== undefined ? String(input.user_data_dir) : String((existing && existing.user_data_dir) || "");
    const name = String(input.name || (existing && existing.name) || shopKey).trim();
    const prevCfg = safeJsonParse(existing && existing.publish_config_json, {});
    const mergedCfg = input.publish_config ? { ...prevCfg, ...input.publish_config } : prevCfg;
    const publishConfigJson = JSON.stringify(mergedCfg);

    if (existing) {
      this.db.prepare(
        `UPDATE ali1688_shops
         SET name = ?, port = ?, mcp_url = ?, auth_token = ?, proxy_url = ?, fp_seed = ?, user_data_dir = ?, publish_config_json = ?, updated_at = ?
         WHERE id = ? AND tenant_id = ?`
      ).run(name, port, mcpUrl, authToken, proxyUrl, fpSeed, userDataDir, publishConfigJson, now, Number(existing.id), tenantId);
      return this.findShopById(existing.id, tenantId, false);
    }

    const res = this.db.prepare(
      `INSERT INTO ali1688_shops
       (tenant_id, shop_key, name, port, mcp_url, auth_token, proxy_url, fp_seed, user_data_dir, login_status, login_username, publish_config_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'unknown', '', ?, ?, ?)`
    ).run(tenantId, shopKey, name, port, mcpUrl, authToken, proxyUrl, fpSeed, userDataDir, publishConfigJson, now, now);
    return this.findShopById(res.lastInsertRowid, tenantId, false);
  }

  updateShopPublishConfig(shopId, patch, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const row = this.db
      .prepare("SELECT * FROM ali1688_shops WHERE id = ? AND tenant_id = ?")
      .get(Number(shopId), tenantId);
    if (!row) return null;
    const prev = safeJsonParse(row.publish_config_json, {});
    const next = { ...prev, ...(patch || {}) };
    const now = new Date().toISOString();
    this.db.prepare(
      `UPDATE ali1688_shops SET publish_config_json = ?, updated_at = ? WHERE id = ? AND tenant_id = ?`
    ).run(JSON.stringify(next), now, Number(shopId), tenantId);
    return this.findShopById(shopId, tenantId, false);
  }

  updateShopStatus(shopId, patch, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const now = new Date().toISOString();
    const current = this.findShopById(shopId, tenantId, false);
    if (!current) return null;
    const status = String(patch.login_status !== undefined ? patch.login_status : current.login_status);
    const username = String(patch.login_username !== undefined ? patch.login_username : current.login_username);
    const checkedAt = patch.last_checked_at !== undefined ? patch.last_checked_at : now;
    this.db.prepare(
      `UPDATE ali1688_shops SET login_status = ?, login_username = ?, last_checked_at = ?, verified_at = COALESCE(?, verified_at), updated_at = ? WHERE id = ? AND tenant_id = ?`
    ).run(status, username, checkedAt, patch.verified_at || null, now, Number(shopId), tenantId);
    return this.findShopById(shopId, tenantId, false);
  }

  deleteShop(shopId, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const res = this.db.prepare("DELETE FROM ali1688_shops WHERE id = ? AND tenant_id = ?").run(Number(shopId), tenantId);
    return Number(res.changes || 0) > 0;
  }

  upsertCompany(company, productCount, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const now = new Date().toISOString();
    const shopUrl = String(company.shop_url || "").trim();
    const metricsJson = JSON.stringify({
      offer_list_url: company.offer_list_url || "",
      tp_years: company.tp_years || "",
      rep_gmv_30d: company.rep_gmv_30d || "",
      byr_cnt_90d: company.byr_cnt_90d || "",
      response_rate: company.response_rate || "",
      pickup_rate_48h: company.pickup_rate_48h || "",
      dispute_rate: company.dispute_rate || "",
      repeat_rate: (company.extra && company.extra.repeat_rate) || company.repeat_rate || "",
      fav_count: (company.extra && company.extra.fav_count) || company.fav_count || "",
      fund_date: (company.extra && company.extra.fund_date) || company.fund_date || ""
    });
    const existing = this.db
      .prepare("SELECT id FROM ali1688_companies WHERE tenant_id = ? AND shop_url = ?")
      .get(tenantId, shopUrl);
    if (existing) {
      this.db.prepare(
        `UPDATE ali1688_companies
         SET member_id = ?, company_name = ?, location = ?, metrics_json = ?, product_count = ?, last_scraped_at = ?, updated_at = ?
         WHERE id = ? AND tenant_id = ?`
      ).run(
        String(company.member_id || ""),
        String(company.company_name || shopUrl),
        String(company.location || ""),
        metricsJson,
        Number(productCount || 0),
        now,
        now,
        Number(existing.id),
        tenantId
      );
      return toCompanyRecord(this.db.prepare("SELECT * FROM ali1688_companies WHERE id = ? AND tenant_id = ?").get(Number(existing.id), tenantId));
    }

    const res = this.db.prepare(
      `INSERT INTO ali1688_companies
       (tenant_id, shop_url, member_id, company_name, location, metrics_json, product_count, last_scraped_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      tenantId,
      shopUrl,
      String(company.member_id || ""),
      String(company.company_name || shopUrl),
      String(company.location || ""),
      metricsJson,
      Number(productCount || 0),
      now,
      now,
      now
    );
    return toCompanyRecord(this.db.prepare("SELECT * FROM ali1688_companies WHERE id = ? AND tenant_id = ?").get(res.lastInsertRowid, tenantId));
  }

  listCompanies(explicitTenantId, limit = 30) {
    const tenantId = requireTenantId(explicitTenantId);
    const bounded = Math.max(1, Math.min(100, Number(limit || 30)));
    const rows = this.db
      .prepare("SELECT * FROM ali1688_companies WHERE tenant_id = ? ORDER BY last_scraped_at DESC LIMIT ?")
      .all(tenantId, bounded);
    return rows.map(toCompanyRecord);
  }

  createScrapeJob(job, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const now = new Date().toISOString();
    this.db.prepare(
      `INSERT INTO ali1688_scrape_jobs
       (id, tenant_id, shop_id, company_id, template_id, target_url, status, progress_json, company_json, products_json, error_code, error_message, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      String(job.id),
      tenantId,
      job.shop_id ? Number(job.shop_id) : null,
      job.company_id ? Number(job.company_id) : null,
      job.template_id ? Number(job.template_id) : null,
      String(job.target_url),
      String(job.status || "running"),
      JSON.stringify(job.progress || {}),
      job.company ? JSON.stringify(job.company) : null,
      job.products ? JSON.stringify(job.products) : null,
      String(job.error_code || ""),
      String(job.error_message || ""),
      now,
      now
    );
    return this.findScrapeJob(job.id, tenantId);
  }

  updateScrapeJob(jobId, patch, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const existing = this.findScrapeJob(jobId, tenantId);
    if (!existing) return null;
    const now = new Date().toISOString();
    this.db.prepare(
      `UPDATE ali1688_scrape_jobs
       SET company_id = ?, status = ?, progress_json = ?, company_json = ?, products_json = ?, error_code = ?, error_message = ?, updated_at = ?
       WHERE id = ? AND tenant_id = ?`
    ).run(
      patch.company_id !== undefined ? patch.company_id : existing.company_id,
      String(patch.status !== undefined ? patch.status : existing.status),
      JSON.stringify(patch.progress !== undefined ? patch.progress : existing.progress),
      patch.company !== undefined ? JSON.stringify(patch.company) : (existing.company ? JSON.stringify(existing.company) : null),
      patch.products !== undefined ? JSON.stringify(patch.products) : (existing.products ? JSON.stringify(existing.products) : null),
      String(patch.error_code !== undefined ? patch.error_code : existing.error_code),
      String(patch.error_message !== undefined ? patch.error_message : existing.error_message),
      now,
      String(jobId),
      tenantId
    );
    return this.findScrapeJob(jobId, tenantId);
  }

  findScrapeJob(jobId, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const row = this.db
      .prepare("SELECT * FROM ali1688_scrape_jobs WHERE id = ? AND tenant_id = ?")
      .get(String(jobId), tenantId);
    return toJobRecord(row);
  }

  findCompanyById(companyId, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const row = this.db
      .prepare("SELECT * FROM ali1688_companies WHERE id = ? AND tenant_id = ?")
      .get(Number(companyId), tenantId);
    return toCompanyRecord(row);
  }

  getLatestCompanyProducts(companyId, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const row = this.db
      .prepare(
        `SELECT * FROM ali1688_scrape_jobs
         WHERE tenant_id = ? AND company_id = ? AND status IN ('succeeded','partial')
         ORDER BY updated_at DESC LIMIT 1`
      )
      .get(tenantId, Number(companyId));
    const job = toJobRecord(row);
    return job && Array.isArray(job.products) ? job.products : [];
  }

  listRecentSucceededJobs(limit = 30, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const bounded = Math.max(1, Math.min(100, Number(limit || 30)));
    const rows = this.db
      .prepare(
        `SELECT * FROM ali1688_scrape_jobs
         WHERE tenant_id = ? AND status = 'succeeded'
         ORDER BY updated_at DESC LIMIT ?`
      )
      .all(tenantId, bounded);
    return rows.map(toJobRecord);
  }

  shopScraping(shopId, tenant) {
    return !!this.db.prepare("SELECT 1 FROM ali1688_scrape_jobs WHERE tenant_id=? AND shop_id=? AND status IN ('queued','running') LIMIT 1")
      .get(requireTenantId(tenant), shopId);
  }

  listScrapeJobs(limit = 30, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const bounded = Math.max(1, Math.min(100, Number(limit || 30)));
    const rows = this.db
      .prepare(
        `SELECT * FROM ali1688_scrape_jobs
         WHERE tenant_id = ?
         ORDER BY created_at DESC LIMIT ?`
      )
      .all(tenantId, bounded);
    return rows.map(toJobRecord);
  }

  listScrapeTemplates(explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const rows = this.db
      .prepare(`SELECT t.*,w.interval_hours,w.next_at,w.last_error FROM ali1688_scrape_templates t
        LEFT JOIN ali1688_competitor_watch w ON w.template_id=t.id AND w.tenant_id=t.tenant_id
        WHERE t.tenant_id=? ORDER BY t.updated_at DESC,t.id DESC`)
      .all(tenantId);
    return rows.map(toScrapeTemplateRecord);
  }

  findScrapeTemplateById(templateId, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const row = this.db
      .prepare(`SELECT t.*,w.interval_hours,w.next_at,w.last_error FROM ali1688_scrape_templates t
        LEFT JOIN ali1688_competitor_watch w ON w.template_id=t.id AND w.tenant_id=t.tenant_id
        WHERE t.id=? AND t.tenant_id=?`)
      .get(Number(templateId), tenantId);
    return toScrapeTemplateRecord(row);
  }

  saveCompetitor(templateId, input, tenantId) {
    return runInTransaction(this.db, () => {
      const saved = templateId === null ? this.createScrapeTemplate(input, tenantId)
        : this.updateScrapeTemplate(templateId, input, tenantId);
      if (!saved) return null;
      if (input.interval_hours !== undefined || saved.interval_hours) {
        this.watch.configure(saved, input.interval_hours ?? saved.interval_hours, getTenantContext());
        return this.findScrapeTemplateById(saved.id, tenantId);
      }
      return saved;
    });
  }

  createScrapeTemplate(input, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const now = new Date().toISOString();
    const res = this.db.prepare(
      `INSERT INTO ali1688_scrape_templates
       (tenant_id, name, category, company_url, shop_id, max_pages, max_products, include_details, detail_limit, ingest_to_pool, auto_publish_shop_ids_json, notes, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      tenantId,
      String(input.name || "").trim(),
      String(input.category || "").trim(),
      String(input.company_url || "").trim(),
      input.shop_id ? Number(input.shop_id) : null,
      Math.max(1, Math.min(5, Number(input.max_pages || 2))),
      Math.max(1, Math.min(100, Number(input.max_products || 24))),
      input.include_details ? 1 : 0,
      Math.max(1, Math.min(10, Number(input.detail_limit || 5))),
      input.ingest_to_pool === false ? 0 : 1,
      JSON.stringify(Array.isArray(input.auto_publish_shop_ids) ? input.auto_publish_shop_ids.map(Number).filter(n => Number.isInteger(n) && n > 0) : []),
      String(input.notes || "").trim(),
      now,
      now
    );
    return this.findScrapeTemplateById(res.lastInsertRowid, tenantId);
  }

  updateScrapeTemplate(templateId, patch, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const cur = this.findScrapeTemplateById(templateId, tenantId);
    if (!cur) return null;
    const now = new Date().toISOString();
    this.db.prepare(
      `UPDATE ali1688_scrape_templates
       SET name = ?, category = ?, company_url = ?, shop_id = ?, max_pages = ?, max_products = ?, include_details = ?, detail_limit = ?, ingest_to_pool = ?, auto_publish_shop_ids_json = ?, notes = ?, updated_at = ?
       WHERE id = ? AND tenant_id = ?`
    ).run(
      patch.name !== undefined ? String(patch.name).trim() : cur.name,
      patch.category !== undefined ? String(patch.category).trim() : cur.category,
      patch.company_url !== undefined ? String(patch.company_url).trim() : cur.company_url,
      patch.shop_id !== undefined ? (patch.shop_id ? Number(patch.shop_id) : null) : cur.shop_id,
      patch.max_pages !== undefined ? Math.max(1, Math.min(5, Number(patch.max_pages))) : cur.max_pages,
      patch.max_products !== undefined ? Math.max(1, Math.min(100, Number(patch.max_products))) : cur.max_products,
      patch.include_details !== undefined ? (patch.include_details ? 1 : 0) : (cur.include_details ? 1 : 0),
      patch.detail_limit !== undefined ? Math.max(1, Math.min(10, Number(patch.detail_limit))) : cur.detail_limit,
      patch.ingest_to_pool !== undefined ? (patch.ingest_to_pool ? 1 : 0) : (cur.ingest_to_pool ? 1 : 0),
      patch.auto_publish_shop_ids !== undefined
        ? JSON.stringify(Array.isArray(patch.auto_publish_shop_ids) ? patch.auto_publish_shop_ids.map(Number).filter(n => Number.isInteger(n) && n > 0) : [])
        : JSON.stringify(cur.auto_publish_shop_ids || []),
      patch.notes !== undefined ? String(patch.notes).trim() : cur.notes,
      now,
      Number(templateId),
      tenantId
    );
    return this.findScrapeTemplateById(templateId, tenantId);
  }

  deleteScrapeTemplate(templateId, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const res = this.db.prepare("DELETE FROM ali1688_scrape_templates WHERE id = ? AND tenant_id = ?").run(Number(templateId), tenantId);
    return Number(res.changes || 0) > 0;
  }

  recordScrapeTemplateRun(templateId, patch, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const cur = this.findScrapeTemplateById(templateId, tenantId);
    if (!cur) return null;
    const now = new Date().toISOString();
    const incRun = patch.incrementRun ? 1 : 0;
    this.db.prepare(
      `UPDATE ali1688_scrape_templates
       SET last_run_at = ?, last_job_id = ?, last_status = ?, last_count = ?, run_count = run_count + ?, updated_at = ?
       WHERE id = ? AND tenant_id = ?`
    ).run(
      patch.last_run_at !== undefined ? patch.last_run_at : (cur.last_run_at || now),
      patch.last_job_id !== undefined ? String(patch.last_job_id) : cur.last_job_id,
      patch.last_status !== undefined ? String(patch.last_status) : cur.last_status,
      patch.last_count !== undefined ? Math.max(0, Number(patch.last_count || 0)) : cur.last_count,
      incRun,
      now,
      Number(templateId),
      tenantId
    );
    return this.findScrapeTemplateById(templateId, tenantId);
  }

  assertPublishSlotFree(task, tenantId) {
    const active = this.db.prepare(
      `SELECT id FROM ali1688_publish_tasks WHERE tenant_id = ? AND shop_id = ?
       AND ((product_platform = ? AND product_platform_id = ?) OR (cargo_number<>'' AND cargo_number=?))
       AND status IN ('queued', 'running', 'submitted', 'unconfirmed') LIMIT 1`
    ).get(requireTenantId(tenantId), task.shop_id, task.product_platform, task.product_platform_id, task.cargo_number || "");
    if (active) {
      throw Object.assign(new Error("同款商品在该店已有任务执行中或待核对，请先查看队列。"), {
        statusCode: 409, code: "ALI1688_PUBLISH_ACTIVE"
      });
    }
  }

  listingTasks(shopId, tenant) {
    return this.db.prepare(`SELECT * FROM ali1688_publish_tasks WHERE tenant_id=? AND shop_id=?
      ORDER BY rowid DESC`).all(requireTenantId(tenant), shopId).map(toPublishTaskRecord);
  }

  publishBatchTasks(batchId, tenantId) {
    return this.db.prepare("SELECT * FROM ali1688_publish_tasks WHERE tenant_id=? AND batch_id=? ORDER BY rowid")
      .all(requireTenantId(tenantId), batchId).map(toPublishTaskRecord);
  }

  createPublishBatch(tasks, tenantId, keyed = false, productionRun) {
    return runInTransaction(this.db, () => {
      if (keyed && tasks.length && this.publishBatchTasks(tasks[0].batch_id, tenantId).length) {
        throw Object.assign(new Error("同一请求已入队，请按原请求标识查询。"), { statusCode: 409, code: "ALI1688_REQUEST_ACTIVE" });
      }
      const created = tasks.map(task => {
        this.assertPublishSlotFree(task, tenantId);
        const saved = this.createPublishTask(task, tenantId);
        if (task.actor) this.matrix.attach(saved, task.actor);
        return saved;
      });
      if (productionRun) this.production.attach(productionRun, created[0]);
      return created;
    });
  }

  requeuePublishTask(taskId, tenantId, payload, actor) {
    return runInTransaction(this.db, () => {
      const task = this.findPublishTask(taskId, tenantId);
      if (!task || !["failed", "paused_human"].includes(task.status)) {
        throw Object.assign(new Error("仅失败或已暂停的任务可重试。"), {
          statusCode: 409, code: "ALI1688_NOT_RETRYABLE"
        });
      }
      this.assertPublishSlotFree(task, tenantId);
      if (actor) this.matrix.replaceActor(task, actor);
      return this.updatePublishTask(taskId, {
        status: "queued", stage: "queued", error_code: "", error_message: "", payload
      }, tenantId);
    });
  }

  completePublishTask(taskId, patch, uploaded, tenantId) {
    return runInTransaction(this.db, () => {
      const task = this.findPublishTask(taskId, tenantId);
      if (!task) return null;
      if (task.mode === "live" && patch.offer_id) {
        const claims = this.db.prepare(`SELECT id,status,json_extract(payload_json,'$.first_verified_at') AS verified
          FROM ali1688_publish_tasks WHERE tenant_id=? AND shop_id=? AND mode='live' AND id<>?
            AND (offer_id=? OR (error_code='OFFER_ID_CONFLICT' AND json_extract(payload_json,'$.conflicting_offer_id')=?))`)
          .all(task.tenant_id, task.shop_id, task.id, patch.offer_id, patch.offer_id);
        if (claims.length) {
          // Previously verified deliveries keep their identity. Two pending claims are
          // both ambiguous, even if the seller page lists the number as currently live.
          for (const prior of claims) {
            if (prior.status !== "live" && !prior.verified) this._conflictingOffer(task.tenant_id, prior.id, patch.offer_id);
          }
          this._conflictingOffer(task.tenant_id, task.id, patch.offer_id);
          return this.findPublishTask(task.id, task.tenant_id);
        }
      }
      if (Number.isSafeInteger(uploaded) && uploaded > 0) {
        const cfg = this.findShopById(task.shop_id, tenantId, false).publish_config || {};
        const used = Number(cfg.album_used ?? 0) + uploaded;
        this.updateShopPublishConfig(task.shop_id, { album_used: Math.min(Number(cfg.album_capacity ?? 500), used) }, tenantId);
      }
      return this.updatePublishTask(taskId, patch, tenantId);
    });
  }

  createPublishTask(task, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const now = new Date().toISOString();
    this.db.prepare(
      `INSERT INTO ali1688_publish_tasks
       (id, tenant_id, batch_id, shop_id, product_platform, product_platform_id, product_name, mode, cat_id, cargo_number, status, stage, offer_id, draft_id, error_code, error_message, payload_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      String(task.id),
      tenantId,
      String(task.batch_id || ""),
      Number(task.shop_id),
      String(task.product_platform || "temu"),
      String(task.product_platform_id || ""),
      String(task.product_name || ""),
      String(task.mode || "draft"),
      String(task.cat_id || ""),
      String(task.cargo_number || ""),
      String(task.status || "queued"),
      String(task.stage || "queued"),
      String(task.offer_id || ""),
      String(task.draft_id || ""),
      String(task.error_code || ""),
      String(task.error_message || ""),
      JSON.stringify(task.payload || {}),
      now,
      now
    );
    return this.findPublishTask(task.id, tenantId);
  }

  updatePublishTask(taskId, patch, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const existing = this.findPublishTask(taskId, tenantId);
    if (!existing) return null;
    const now = new Date().toISOString();
    this.db.prepare(
      `UPDATE ali1688_publish_tasks
       SET product_name = ?, status = ?, stage = ?, offer_id = ?, draft_id = ?, error_code = ?, error_message = ?,
           payload_json = ?, draft_check_json = ?, updated_at = ?
       WHERE id = ? AND tenant_id = ?`
    ).run(
      String(patch.payload?.title ?? existing.product_name),
      String(patch.status !== undefined ? patch.status : existing.status),
      String(patch.stage !== undefined ? patch.stage : existing.stage),
      String(patch.offer_id !== undefined ? patch.offer_id : existing.offer_id),
      String(patch.draft_id !== undefined ? patch.draft_id : existing.draft_id),
      String(patch.error_code !== undefined ? patch.error_code : existing.error_code),
      String(patch.error_message !== undefined ? patch.error_message : existing.error_message),
      JSON.stringify(patch.payload !== undefined ? patch.payload : existing.payload),
      JSON.stringify(patch.draft_check ?? existing.draft_check),
      now,
      String(taskId),
      tenantId
    );
    return this.findPublishTask(taskId, tenantId);
  }

  findPublishTask(taskId, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const row = this.db
      .prepare("SELECT * FROM ali1688_publish_tasks WHERE id = ? AND tenant_id = ?")
      .get(String(taskId), tenantId);
    return toPublishTaskRecord(row);
  }

  listPublishTasks(filters = {}, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const limit = Math.max(1, Math.min(200, Number(filters.limit || 100)));
    if (filters.shop_id) {
      const rows = this.db
        .prepare(
          `SELECT * FROM ali1688_publish_tasks
           WHERE tenant_id = ? AND shop_id = ?
           ORDER BY updated_at DESC LIMIT ?`
        )
        .all(tenantId, Number(filters.shop_id), limit);
      return rows.map(toPublishTaskRecord);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM ali1688_publish_tasks
         WHERE tenant_id = ?
         ORDER BY updated_at DESC LIMIT ?`
      )
      .all(tenantId, limit);
    return rows.map(toPublishTaskRecord);
  }

  upsertTrafficSnapshot(snap, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const now = new Date().toISOString();
    this.db.prepare(
      `INSERT INTO ali1688_traffic_snapshots
       (tenant_id, shop_id, stat_date, uv, pv, reveal_cnt, ctr, inquiry_count, order_count, gmv, items_json, meta_json, source, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(tenant_id, shop_id, stat_date) DO UPDATE SET
         uv = excluded.uv,
         pv = excluded.pv,
         reveal_cnt = excluded.reveal_cnt,
         ctr = excluded.ctr,
         inquiry_count = excluded.inquiry_count,
         order_count = excluded.order_count,
         gmv = excluded.gmv,
         items_json = excluded.items_json,
         meta_json = excluded.meta_json,
         source = excluded.source,
         updated_at = excluded.updated_at`
    ).run(
      tenantId,
      Number(snap.shop_id),
      String(snap.stat_date),
      Math.max(0, Math.round(Number(snap.uv || 0))),
      Math.max(0, Math.round(Number(snap.pv || 0))),
      Math.max(0, Math.round(Number(snap.reveal_cnt || 0))),
      Math.max(0, Number(snap.ctr || 0)),
      Math.max(0, Math.round(Number(snap.inquiry_count || 0))),
      Math.max(0, Math.round(Number(snap.order_count || 0))),
      Math.max(0, Number(snap.gmv || 0)),
      JSON.stringify(Array.isArray(snap.items) ? snap.items : []),
      JSON.stringify(snap.meta && typeof snap.meta === "object" ? snap.meta : {}),
      String(snap.source || "sync"),
      now,
      now
    );
    const row = this.db
      .prepare("SELECT * FROM ali1688_traffic_snapshots WHERE tenant_id = ? AND shop_id = ? AND stat_date = ?")
      .get(tenantId, Number(snap.shop_id), String(snap.stat_date));
    return toTrafficSnapshotRecord(row);
  }

  listTrafficSnapshots({ shopId = null, startDate = "" } = {}, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    if (shopId && startDate) {
      return this.db
        .prepare("SELECT * FROM ali1688_traffic_snapshots WHERE tenant_id = ? AND shop_id = ? AND stat_date >= ? ORDER BY stat_date ASC")
        .all(tenantId, Number(shopId), String(startDate))
        .map(toTrafficSnapshotRecord);
    }
    if (shopId) {
      return this.db
        .prepare("SELECT * FROM ali1688_traffic_snapshots WHERE tenant_id = ? AND shop_id = ? ORDER BY stat_date ASC")
        .all(tenantId, Number(shopId))
        .map(toTrafficSnapshotRecord);
    }
    if (startDate) {
      return this.db
        .prepare("SELECT * FROM ali1688_traffic_snapshots WHERE tenant_id = ? AND stat_date >= ? ORDER BY stat_date ASC, shop_id ASC")
        .all(tenantId, String(startDate))
        .map(toTrafficSnapshotRecord);
    }
    return this.db
      .prepare("SELECT * FROM ali1688_traffic_snapshots WHERE tenant_id = ? ORDER BY stat_date ASC, shop_id ASC")
      .all(tenantId)
      .map(toTrafficSnapshotRecord);
  }
}

module.exports = { Ali1688Repository };
