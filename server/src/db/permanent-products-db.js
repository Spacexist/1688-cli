const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const ProductContract = require("../../../shared/product-contract");
const { productFacts } = require("../schemas/product-draft.schema");
const { assertImageMetadataOnly, withoutImageSignature } = require("../storage/image-metadata");

const PERMANENT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS permanent_products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL,
  username TEXT NOT NULL DEFAULT '',
  platform TEXT NOT NULL,
  product_key TEXT NOT NULL,
  product_id TEXT NOT NULL DEFAULT '',
  workspace_platform_id TEXT NOT NULL DEFAULT '',
  workspace_main_id TEXT NOT NULL DEFAULT '',
  product_name TEXT NOT NULL DEFAULT '',
  product_category TEXT NOT NULL DEFAULT '',
  score REAL NULL,
  main_image_url TEXT NOT NULL DEFAULT '',
  sku_count INTEGER NOT NULL DEFAULT 0,
  gallery_count INTEGER NOT NULL DEFAULT 0,
  detail_count INTEGER NOT NULL DEFAULT 0,
  bound_1688_offer_id TEXT NOT NULL DEFAULT '',
  source_action TEXT NOT NULL DEFAULT 'collect',
  product_version INTEGER NOT NULL DEFAULT 1,
  revision INTEGER NOT NULL DEFAULT 1,
  workspace_deleted INTEGER NOT NULL DEFAULT 0,
  workspace_deleted_at TEXT NULL,
  content_sha256 TEXT NOT NULL DEFAULT '',
  byte_size INTEGER NOT NULL DEFAULT 0,
  minimal_json TEXT NOT NULL,
  first_archived_at TEXT NOT NULL,
  last_updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, platform, product_key)
);
CREATE INDEX IF NOT EXISTS idx_perm_tenant_updated ON permanent_products(tenant_id, last_updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_perm_platform_pid ON permanent_products(platform, product_id);
CREATE INDEX IF NOT EXISTS idx_perm_deleted ON permanent_products(tenant_id, workspace_deleted, id DESC);
`;

/** Open and initialize the standalone append/upsert-only permanent products SQLite DB. */
function openPermanentProductsDatabase(dbFilePath) {
  const resolved = path.resolve(String(dbFilePath || "./data/db/permanent_products.db"));
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const db = new DatabaseSync(resolved, { timeout: 10000 });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(PERMANENT_SCHEMA_SQL);
  return db;
}

function cleanStringList(values) {
  const list = ProductContract.readImageUrls(values);
  const out = [];
  const seen = new Set();
  for (let i = 0; i < list.length; i += 1) {
    const val = withoutImageSignature(String(list[i] || "").trim());
    if (!val || /^data:image\//i.test(val) || seen.has(val)) continue;
    seen.add(val);
    out.push(val);
  }
  return out;
}

function sanitizeImageRef(url) {
  const clean = withoutImageSignature(String(url || "").trim());
  if (!clean || /^data:image\//i.test(clean)) return "";
  return clean;
}

function compactSkus(rawSkus) {
  const normalized = ProductContract.normalizeSkus(rawSkus);
  return normalized.map((row) => {
    const imgs = cleanStringList(row.sku_image_urls);
    const primary = sanitizeImageRef(row.sku_image_url) || imgs[0] || "";
    const out = {
      sku_id: String(row.sku_id || ""),
      SubSku1: String(row.SubSku1 || ""),
      SubSku2: String(row.SubSku2 || ""),
      sku_price: row.sku_price === undefined || row.sku_price === null ? "" : row.sku_price,
      sku_original_price: row.sku_original_price === undefined || row.sku_original_price === null ? "" : row.sku_original_price,
      sku_stock: row.sku_stock ?? null,
      sku_weight: row.sku_weight === undefined || row.sku_weight === null ? 0 : row.sku_weight,
      sku_length: row.sku_length === undefined || row.sku_length === null ? "" : row.sku_length,
      sku_width: row.sku_width === undefined || row.sku_width === null ? "" : row.sku_width,
      sku_height: row.sku_height === undefined || row.sku_height === null ? "" : row.sku_height,
      sku_image_url: primary
    };
    if (imgs.length > 1) out.sku_image_urls = imgs;
    if (Array.isArray(row.merged_ali_sku_keys) && row.merged_ali_sku_keys.length) {
      out.merged_ali_sku_keys = row.merged_ali_sku_keys.slice(0, 12).map(String);
    }
    return out;
  });
}

function compactListing(rawListing) {
  if (!rawListing || typeof rawListing !== "object") return null;
  const out = {};
  if (rawListing.title) out.title = String(rawListing.title);
  if (rawListing.language) out.language = String(rawListing.language);
  const bullets = Array.isArray(rawListing.bullet_points) ? rawListing.bullet_points.map(String).filter(Boolean) : [];
  if (bullets.length) out.bullet_points = bullets;
  if (rawListing.description) out.description = String(rawListing.description);
  const highlights = Array.isArray(rawListing.highlights) ? rawListing.highlights.map(String).filter(Boolean) : [];
  if (highlights.length) out.highlights = highlights;
  if (rawListing.keywords) out.keywords = String(rawListing.keywords);
  return Object.keys(out).length ? out : null;
}

function compactMatched1688(rawMatched) {
  if (!rawMatched || typeof rawMatched !== "object") return null;
  const candidates = Array.isArray(rawMatched.candidates)
    ? rawMatched.candidates.slice(0, 3).map((c) => ({
      offer_id: String((c && c.offer_id) || ""),
      title: String((c && c.title) || ""),
      price: (c && c.price !== undefined && c.price !== null) ? String(c.price) : "",
      detail_url: String((c && c.detail_url) || ""),
      image_url: sanitizeImageRef(c && c.image_url),
      similarity_pct: c && c.similarity_pct !== undefined && c.similarity_pct !== null ? Number(c.similarity_pct) : null
    }))
    : [];
  const dd = rawMatched.detail_data && typeof rawMatched.detail_data === "object"
    ? {
      weight: rawMatched.detail_data.weight ?? "",
      length: rawMatched.detail_data.length ?? "",
      width: rawMatched.detail_data.width ?? "",
      height: rawMatched.detail_data.height ?? ""
    }
    : null;
  return {
    status: String(rawMatched.status || ""),
    offer_id: String(rawMatched.offer_id || ""),
    detail_url: String(rawMatched.detail_url || ""),
    title: String(rawMatched.title || ""),
    price: String(rawMatched.price || ""),
    min_price: rawMatched.min_price !== undefined && rawMatched.min_price !== null ? rawMatched.min_price : "",
    moq: String(rawMatched.moq || ""),
    shop_name: String(rawMatched.shop_name || ""),
    image_url: sanitizeImageRef(rawMatched.image_url),
    similarity_pct: rawMatched.similarity_pct !== undefined && rawMatched.similarity_pct !== null ? Number(rawMatched.similarity_pct) : null,
    detail_data: dd,
    candidates
  };
}

/**
 * Extract a strictly minimal, metadata-only canonical JSON snapshot from any raw
 * collected, imported, or edited product record (strips raw DOM/source_data bloat & binary images).
 */
function extractMinimalProductJson(record, options = {}) {
  const stored = record && typeof record === "object" ? record : {};
  const source = stored.source_data && typeof stored.source_data === "object" ? stored.source_data : {};
  const collected = stored.collected_json && typeof stored.collected_json === "object" ? stored.collected_json : {};
  const platform = String(stored.platform || collected.platform || options.platform || "temu").trim().toLowerCase() || "temu";
  const canonical = ProductContract.buildCanonicalCollectedJson(source, platform, {
    main_id: stored.main_id ?? stored.mainid ?? "",
    platform_id: stored.platform_id ?? ""
  });

  const gallery = cleanStringList(
    Array.isArray(stored.gallery_image_urls) && stored.gallery_image_urls.length
      ? stored.gallery_image_urls
      : (Array.isArray(collected.gallery_image_urls) && collected.gallery_image_urls.length
        ? collected.gallery_image_urls
        : canonical.gallery_image_urls)
  );
  const details = cleanStringList(
    Array.isArray(stored.detail_image_urls) && stored.detail_image_urls.length
      ? stored.detail_image_urls
      : (Array.isArray(collected.detail_image_urls) && collected.detail_image_urls.length
        ? collected.detail_image_urls
        : canonical.detail_image_urls)
  );
  const mainImage = sanitizeImageRef(stored.main_image_url)
    || sanitizeImageRef(collected.main_image_url)
    || sanitizeImageRef(canonical.main_image_url)
    || gallery[0]
    || "";

  const skuSource = Array.isArray(stored.sku) && stored.sku.length
    ? stored.sku
    : (Array.isArray(collected.sku) && collected.sku.length ? collected.sku : canonical.sku);
  const skus = compactSkus(skuSource);

  const productId = String(stored.product_id || collected.product_id || canonical.product_id || "").trim();
  const productName = String(
    (stored.listing_json && stored.listing_json.title)
    || stored.product_name
    || collected.product_name
    || canonical.product_name
    || ""
  ).trim();
  const productCategory = String(
    ProductContract.removeHomePrefix(stored.product_category || collected.product_category || canonical.product_category || "")
  ).trim();
  const categoryIds = Array.isArray(stored.category_ids) && stored.category_ids.length
    ? stored.category_ids
    : (Array.isArray(collected.category_ids) && collected.category_ids.length ? collected.category_ids : canonical.category_ids);

  const rawScore = stored.score !== undefined && stored.score !== null && stored.score !== ""
    ? Number(stored.score)
    : (collected.score !== undefined && collected.score !== null && collected.score !== "" ? Number(collected.score) : null);
  const score = Number.isFinite(rawScore) ? rawScore : null;
  const rawPrior = stored.prior_score !== undefined && stored.prior_score !== null && stored.prior_score !== ""
    ? Number(stored.prior_score)
    : null;
  const priorScore = Number.isFinite(rawPrior) ? rawPrior : null;

  const listing = compactListing(stored.listing_json || collected.listing_json || source.listing);
  const matched1688 = compactMatched1688(stored.matched_1688 || collected.matched_1688);

  const minimal = {
    schema: "fashionclip.minimal_product.v1",
    platform,
    product_id: productId,
    workspace_platform_id: stored.platform_id !== undefined && stored.platform_id !== null ? String(stored.platform_id) : "",
    workspace_main_id: stored.main_id !== undefined && stored.main_id !== null ? String(stored.main_id) : "",
    version: Math.max(1, Number(stored.version || 1) || 1),
    product_name: productName,
    ...productFacts(stored),
    product_category: productCategory,
    category_ids: Array.isArray(categoryIds) ? categoryIds : [],
    score,
    prior_score: priorScore,
    shop_name: String(stored.shop_name || collected.shop_name || canonical.shop_name || ""),
    original_currency: String(stored.original_currency || collected.original_currency || ""),
    price_currency: String(stored.price_currency || collected.price_currency || ""),
    main_image_url: mainImage,
    gallery_image_urls: gallery,
    detail_image_urls: details,
    sku: skus,
    bound_1688_platform_id: String(stored.bound_1688_platform_id || collected.bound_1688_platform_id || ""),
    linked_temu_platform_id: String(stored.linked_temu_platform_id || collected.linked_temu_platform_id || ""),
    page_url: String(stored.page_url || collected.page_url || canonical.page_url || ""),
    collected_at: String(stored.collected_at || collected.collected_at || canonical.collected_at || ""),
    saved_at: String(stored.saved_at || "")
  };

  if (stored._images_edited) minimal._images_edited = true;
  if (stored.detail_description_url) minimal.detail_description_url = String(stored.detail_description_url);
  if (listing) minimal.listing_json = listing;
  if (matched1688) minimal.matched_1688 = matched1688;

  assertImageMetadataOnly(minimal);
  return minimal;
}

/** Build a stable permanent identity so later workspace re-numbering never overwrites archived items. */
function buildProductKey(minimal, minimalJsonText) {
  const pid = String(minimal.product_id || "").trim();
  if (pid) return "pid:" + pid.slice(0, 240);
  const slot = String(minimal.workspace_platform_id || minimal.workspace_main_id || "").trim();
  if (slot) return "slot:" + slot;
  return "hash:" + crypto.createHash("sha256").update(minimalJsonText).digest("hex").slice(0, 24);
}

/**
 * Permanent append/upsert-only SQLite store for minimal product JSON archives.
 * Never deletes records when users delete, clear, overwrite, or deactivate workspaces.
 */
class PermanentProductsStore {
  constructor(options = {}) {
    this.dbFilePath = path.resolve(String(options.dbFilePath || "./data/db/permanent_products.db"));
    this.db = options.db || openPermanentProductsDatabase(this.dbFilePath);
    this.businessDb = options.businessDb || null;
    this._ownerUsernameCache = new Map();
    if (this.businessDb && options.backfill !== false) {
      this.backfillFromBusinessDb();
    }
  }

  _resolveOwnerUsername(tenantId) {
    const tid = Number(tenantId);
    if (!Number.isFinite(tid) || tid <= 0 || !this.businessDb) return "";
    if (this._ownerUsernameCache.has(tid)) return this._ownerUsernameCache.get(tid);
    try {
      const row = this.businessDb.prepare(
        "SELECT username FROM users WHERE tenant_id = ? ORDER BY CASE WHEN parent_user_id IS NULL THEN 0 ELSE 1 END, id ASC LIMIT 1"
      ).get(tid);
      const uname = row && row.username ? String(row.username) : "";
      if (uname) this._ownerUsernameCache.set(tid, uname);
      return uname;
    } catch (_) {
      return "";
    }
  }

  _prepareUpsertStatements() {
    if (this._stmts) return this._stmts;
    this._stmts = {
      selectExisting: this.db.prepare(
        "SELECT id, revision, content_sha256, product_version, workspace_deleted FROM permanent_products WHERE tenant_id = ? AND platform = ? AND product_key = ?"
      ),
      insert: this.db.prepare(
        "INSERT INTO permanent_products ("
        + "tenant_id, username, platform, product_key, product_id, workspace_platform_id, workspace_main_id, "
        + "product_name, product_category, score, main_image_url, sku_count, gallery_count, detail_count, bound_1688_offer_id, "
        + "source_action, product_version, revision, workspace_deleted, workspace_deleted_at, content_sha256, byte_size, minimal_json, first_archived_at, last_updated_at"
        + ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)"
      ),
      update: this.db.prepare(
        "UPDATE permanent_products SET "
        + "username = CASE WHEN ? != '' THEN ? ELSE username END, "
        + "product_id = ?, workspace_platform_id = ?, workspace_main_id = ?, "
        + "product_name = ?, product_category = ?, score = ?, main_image_url = ?, "
        + "sku_count = ?, gallery_count = ?, detail_count = ?, bound_1688_offer_id = ?, "
        + "source_action = ?, product_version = ?, revision = ?, "
        + "workspace_deleted = ?, workspace_deleted_at = ?, "
        + "content_sha256 = ?, byte_size = ?, minimal_json = ?, last_updated_at = ? "
        + "WHERE id = ?"
      ),
      markOnlyDeleted: this.db.prepare(
        "UPDATE permanent_products SET workspace_deleted = 1, workspace_deleted_at = ?, source_action = ?, last_updated_at = ? WHERE id = ?"
      )
    };
    return this._stmts;
  }

  _upsertOneInternal(tenantId, record, options = {}) {
    if (!record || typeof record !== "object") return null;
    const tid = Number(tenantId);
    if (!Number.isFinite(tid) || tid <= 0) return null;
    const minimal = extractMinimalProductJson(record, options);
    const minimalJson = JSON.stringify(minimal);
    const contentSha = crypto.createHash("sha256").update(minimalJson).digest("hex");
    const byteSize = Buffer.byteLength(minimalJson, "utf8");
    const productKey = buildProductKey(minimal, minimalJson);
    const now = String(options.now || new Date().toISOString());
    const action = String(options.sourceAction || "collect").slice(0, 64);
    const markDeleted = Boolean(options.markDeleted);
    const nextDeleted = markDeleted ? 1 : 0;
    const nextDeletedAt = markDeleted ? now : null;
    const username = String(options.username || this._resolveOwnerUsername(tid) || "");
    const boundOfferId = String(
      (minimal.matched_1688 && minimal.matched_1688.offer_id)
      || minimal.bound_1688_platform_id
      || ""
    );

    const stmts = this._prepareUpsertStatements();
    const existing = stmts.selectExisting.get(tid, minimal.platform, productKey);
    if (!existing) {
      const info = stmts.insert.run(
        tid, username, minimal.platform, productKey, minimal.product_id, minimal.workspace_platform_id, minimal.workspace_main_id,
        minimal.product_name, minimal.product_category, minimal.score, minimal.main_image_url,
        minimal.sku.length, minimal.gallery_image_urls.length, minimal.detail_image_urls.length, boundOfferId,
        action, minimal.version, nextDeleted, nextDeletedAt, contentSha, byteSize, minimalJson, now, now
      );
      return { id: Number(info.lastInsertRowid), product_key: productKey, revision: 1, inserted: true };
    }

    if (options.insertOnly) {
      return { id: Number(existing.id), product_key: productKey, revision: Number(existing.revision || 1), skipped: true };
    }

    if (
      existing.content_sha256 === contentSha
      && Number(existing.product_version || 1) === minimal.version
      && Number(existing.workspace_deleted || 0) === nextDeleted
    ) {
      return { id: Number(existing.id), product_key: productKey, revision: Number(existing.revision || 1), unchanged: true };
    }

    if (markDeleted && existing.content_sha256 === contentSha) {
      stmts.markOnlyDeleted.run(now, action, now, Number(existing.id));
      return { id: Number(existing.id), product_key: productKey, revision: Number(existing.revision || 1), marked_deleted: true };
    }

    const nextRev = Number(existing.revision || 1) + 1;
    stmts.update.run(
      username, username,
      minimal.product_id, minimal.workspace_platform_id, minimal.workspace_main_id,
      minimal.product_name, minimal.product_category, minimal.score, minimal.main_image_url,
      minimal.sku.length, minimal.gallery_image_urls.length, minimal.detail_image_urls.length, boundOfferId,
      action, minimal.version, nextRev,
      nextDeleted, nextDeletedAt,
      contentSha, byteSize, minimalJson, now,
      Number(existing.id)
    );
    return { id: Number(existing.id), product_key: productKey, revision: nextRev, updated: true };
  }

  /** Permanently archive or update one product's minimal JSON. Never throws to block workspace/paid ops when safe=true. */
  upsertProduct(tenantId, record, options = {}) {
    return this._upsertOneInternal(tenantId, record, options);
  }

  /** Permanently archive a batch of products inside a single transaction. */
  upsertMany(tenantId, records, options = {}) {
    const list = Array.isArray(records) ? records : [];
    if (!list.length) return [];
    const out = [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (let i = 0; i < list.length; i += 1) {
        const res = this._upsertOneInternal(tenantId, list[i], options);
        if (res) out.push(res);
      }
      this.db.exec("COMMIT");
      return out;
    } catch (err) {
      try { this.db.exec("ROLLBACK"); } catch (_) {}
      throw err;
    }
  }

  /** Snapshot active rows from businessDb before clear/clearPlatform/importJson and mark deleted-in-workspace. */
  archiveBeforeWorkspaceDelete(tenantId, options = {}) {
    const tid = Number(tenantId);
    if (!Number.isFinite(tid) || tid <= 0) return [];
    let rows = [];
    if (Array.isArray(options.records)) {
      rows = options.records;
    } else if (this.businessDb) {
      const sql = options.platform
        ? "SELECT payload_json FROM products WHERE tenant_id = ? AND platform = ?"
        : "SELECT payload_json FROM products WHERE tenant_id = ?";
      const dbRows = options.platform
        ? this.businessDb.prepare(sql).all(tid, String(options.platform).toLowerCase())
        : this.businessDb.prepare(sql).all(tid);
      rows = dbRows.map((r) => {
        try { return JSON.parse(r.payload_json); } catch (_) { return null; }
      }).filter(Boolean);
    }
    if (!rows.length) return [];
    return this.upsertMany(tid, rows, {
      sourceAction: options.sourceAction || "workspace_deleted",
      markDeleted: options.markDeleted !== false,
      now: options.now
    });
  }

  /** Idempotently backfill existing products from businessDb on startup without overwriting newer permanent revisions. */
  backfillFromBusinessDb() {
    if (!this.businessDb) return 0;
    let rows = [];
    try {
      rows = this.businessDb.prepare("SELECT tenant_id, payload_json FROM products WHERE json_valid(payload_json)").all();
    } catch (_) {
      return 0;
    }
    if (!rows.length) return 0;
    let count = 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (let i = 0; i < rows.length; i += 1) {
        let parsed = null;
        try { parsed = JSON.parse(rows[i].payload_json); } catch (_) { parsed = null; }
        if (!parsed) continue;
        const res = this._upsertOneInternal(rows[i].tenant_id, parsed, {
          sourceAction: "backfill",
          insertOnly: true
        });
        if (res && res.inserted) count += 1;
      }
      this.db.exec("COMMIT");
    } catch (_) {
      try { this.db.exec("ROLLBACK"); } catch (__) {}
    }
    return count;
  }

  /** Close database handle cleanly after checkpointing WAL. */
  close() {
    if (!this.db) return;
    try { this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch (_) {}
    try { this.db.close(); } catch (_) {}
  }
}

module.exports = {
  openPermanentProductsDatabase,
  extractMinimalProductJson,
  buildProductKey,
  PermanentProductsStore
};
