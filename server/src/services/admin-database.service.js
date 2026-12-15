const fs = require("node:fs");
const path = require("node:path");

const RETIRED_EMPTY_TABLES = new Set([
  "scoring_models",
  "tenant_models",
  "redemption_codes",
  "redemption_logs",
  "risk_words",
  "user_storyboard_templates",
  "automation_operations",
  "studio_operations",
  "credit_pool_migrations"
]);

const SENSITIVE_COL_RE = /^(?:password|password_hash|passcode|token_hash|key_hash|auth_token|proxy_url|apikey|api_key|apikey_enc|miaoshou_cookie|miaoshou_cookie_enc|internal_secret|internal_secret_enc|secret|secret_key|private_key|jwt_secret|master_key|encryption_key|access_token|refresh_token)$/i;
const SENSITIVE_COL_SUFFIX_RE = /_(?:password|password_hash|passcode|token_hash|key_hash|auth_token|apikey_enc|cookie_enc|secret_enc|private_key)$/i;

const BENIGN_JSON_KEY_RE = /^(?:token_version|max_tokens|prompt_tokens|completion_tokens|total_tokens|cached_tokens|has_apikey|apikey_masked|key_prefix|login_max_failures|token_ttl|token_count|tokens)$/i;
const SENSITIVE_JSON_KEY_RE = /^(?:password|password_hash|new_password|old_password|confirm_password|passwd|passcode|token_hash|key_hash|auth_token|proxy_url|access_token|refresh_token|bearer_token|id_token|apikey|api_key|apikey_enc|internal_secret|internal_secret_enc|jwt_secret|image_url_sign_secret|encryption_master_key|master_key|private_key|secret_key|client_secret|miaoshou_cookie|miaoshou_cookie_enc|cookie|set-cookie|authorization|x-internal-secret)$/i;

function dbBrowserError(message, statusCode, code) {
  const err = new Error(String(message || "数据库查询失败。"));
  err.statusCode = Number(statusCode || 400);
  err.code = String(code || "DB_BROWSER_ERROR");
  return err;
}

function quoteIdent(name) {
  return '"' + String(name || "").replace(/"/g, '""') + '"';
}

function isSensitiveColumnName(name) {
  const clean = String(name || "").trim();
  return Boolean(clean && (SENSITIVE_COL_RE.test(clean) || SENSITIVE_COL_SUFFIX_RE.test(clean)));
}

function scrubJsonNode(node, depth = 0) {
  if (node === null || node === undefined) return node;
  if (depth > 14) return "[MAX_DEPTH]";
  if (Array.isArray(node)) {
    return node.map((item) => scrubJsonNode(item, depth + 1));
  }
  if (typeof node === "object") {
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      if (!BENIGN_JSON_KEY_RE.test(k) && SENSITIVE_JSON_KEY_RE.test(k)) {
        out[k] = (v === null || v === undefined || v === "") ? v : "[REDACTED]";
      } else {
        out[k] = scrubJsonNode(v, depth + 1);
      }
    }
    return out;
  }
  if (typeof node === "string" && /\bBearer\s+[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+/i.test(node)) {
    return node.replace(/\b(Bearer\s+)[A-Za-z0-9\-_.]+/gi, "$1[REDACTED]");
  }
  return node;
}

function fallbackScrubJsonText(text) {
  return String(text)
    .replace(
      /"(password|password_hash|new_password|old_password|token_hash|key_hash|access_token|refresh_token|apikey|api_key|apikey_enc|internal_secret|internal_secret_enc|jwt_secret|encryption_master_key|miaoshou_cookie|miaoshou_cookie_enc|cookie|authorization|x-internal-secret)"\s*:\s*"(?:[^"\\]|\\.)*"/gi,
      (_, k) => `"${k}":"[REDACTED]"`
    )
    .replace(/\b(Bearer\s+)[A-Za-z0-9\-_.]+/gi, "$1[REDACTED]");
}

function sanitizeCellValue(rawValue, columnName) {
  if (isSensitiveColumnName(columnName)) {
    return (rawValue === null || rawValue === undefined || rawValue === "") ? null : "[REDACTED]";
  }
  if (rawValue === null || rawValue === undefined) {
    return null;
  }
  if (typeof rawValue === "bigint") {
    return rawValue.toString();
  }
  if (Buffer.isBuffer(rawValue) || rawValue instanceof Uint8Array) {
    return `[BLOB ${rawValue.byteLength} bytes]`;
  }
  if (typeof rawValue === "object") {
    return JSON.stringify(scrubJsonNode(rawValue));
  }
  if (typeof rawValue === "string") {
    const trimmed = rawValue.trim();
    if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
      try {
        const parsed = JSON.parse(trimmed);
        return JSON.stringify(scrubJsonNode(parsed));
      } catch (_) {
        return fallbackScrubJsonText(rawValue);
      }
    }
    return fallbackScrubJsonText(rawValue);
  }
  return rawValue;
}

function escapeSqlLikePattern(text) {
  return String(text || "").replace(/[\\%_]/g, "\\$&");
}

function getSafeFileStats(handle, fallbackName) {
  let filePath = "";
  let journalMode = "unknown";
  try {
    const dblist = handle.prepare("PRAGMA database_list").all();
    const mainDb = dblist.find((d) => String(d.name || "").toLowerCase() === "main") || dblist[0];
    if (mainDb && mainDb.file) filePath = String(mainDb.file);
  } catch (_) {}
  try {
    const jm = handle.prepare("PRAGMA journal_mode").get();
    if (jm && jm.journal_mode) journalMode = String(jm.journal_mode);
  } catch (_) {}

  let sizeBytes = 0;
  let walSizeBytes = 0;
  const resolvedName = filePath ? path.basename(filePath) : String(fallbackName || ":memory:");
  if (filePath && fs.existsSync(filePath)) {
    try {
      sizeBytes = Number(fs.statSync(filePath).size || 0);
      const walPath = filePath + "-wal";
      if (fs.existsSync(walPath)) {
        walSizeBytes = Number(fs.statSync(walPath).size || 0);
      }
    } catch (_) {}
  }
  return {
    file_name: resolvedName || String(fallbackName || "sqlite.db"),
    journal_mode: journalMode,
    size_bytes: sizeBytes,
    wal_size_bytes: walSizeBytes
  };
}

/**
 * Read-only Navicat-style SQLite database inspector for the /spacexist Admin Portal.
 * Exposes complete schemas and raw table records across server SQLite databases while
 * redacting all credentials, hashes, encrypted cookies, and API keys.
 */
class AdminDatabaseService {
  constructor(options = {}) {
    this.sources = [];
    this.sourceMap = new Map();
    const seenHandles = new Set();

    const addSource = (id, name, fileName, handle) => {
      if (!handle || typeof handle.prepare !== "function" || seenHandles.has(handle)) {
        return;
      }
      seenHandles.add(handle);
      const entry = {
        id: String(id),
        name: String(name || id),
        fileName: String(fileName || (id + ".db")),
        handle
      };
      this.sources.push(entry);
      this.sourceMap.set(entry.id, entry);
    };

    if (options.db) {
      addSource("business", "星绘主业务库 (fashionclip.db)", "fashionclip.db", options.db);
    }
    if (options.permanentProductsStore && options.permanentProductsStore.db) {
      addSource("permanent", "商品历史归档库 (permanent_products.db)", "permanent_products.db", options.permanentProductsStore.db);
    } else if (options.permanentProductsDb) {
      addSource("permanent", "商品历史归档库 (permanent_products.db)", "permanent_products.db", options.permanentProductsDb);
    }
    if (options.trafficLogs && options.trafficLogs.archive && options.trafficLogs.archive.db) {
      addSource("traffic", "流量归档库 (traffic.db)", "traffic.db", options.trafficLogs.archive.db);
    }
    if (Array.isArray(options.databases)) {
      for (const extra of options.databases) {
        if (extra && extra.id && extra.handle) {
          addSource(extra.id, extra.name || extra.id, extra.fileName || (extra.id + ".db"), extra.handle);
        }
      }
    }
  }

  _requireDatabase(dbId) {
    const cleanId = String(dbId || "").trim();
    const source = this.sourceMap.get(cleanId);
    if (!source) {
      throw dbBrowserError("目标数据库不存在：" + cleanId, 404, "DB_NOT_FOUND");
    }
    return source;
  }

  _readTableCatalog(handle) {
    return handle.prepare(
      "SELECT name, type, sql FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY CASE WHEN type='table' THEN 0 ELSE 1 END, name ASC"
    ).all();
  }

  _requireTableMeta(source, tableName) {
    const cleanTable = String(tableName || "").trim();
    const meta = source.handle.prepare(
      "SELECT name, type, sql FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' AND name = ?"
    ).get(cleanTable);
    if (!meta) {
      throw dbBrowserError(`数据库 ${source.id} 中不存在表或视图：${cleanTable}`, 404, "TABLE_NOT_FOUND");
    }
    const rawCols = source.handle.prepare(`PRAGMA table_info(${quoteIdent(meta.name)})`).all();
    const columns = rawCols.map((col) => ({
      cid: Number(col.cid),
      name: String(col.name),
      type: String(col.type || ""),
      notnull: Number(col.notnull) === 1,
      dflt_value: col.dflt_value !== undefined ? col.dflt_value : null,
      pk: Number(col.pk || 0),
      sensitive: isSensitiveColumnName(col.name)
    }));

    const indexes = [];
    if (meta.type === "table") {
      try {
        const rawIdx = source.handle.prepare(`PRAGMA index_list(${quoteIdent(meta.name)})`).all();
        for (const idx of rawIdx) {
          const idxCols = source.handle.prepare(`PRAGMA index_info(${quoteIdent(idx.name)})`).all()
            .sort((a, b) => Number(a.seqno || 0) - Number(b.seqno || 0))
            .map((ic) => String(ic.name || ""));
          indexes.push({
            name: String(idx.name),
            unique: Number(idx.unique) === 1,
            origin: String(idx.origin || ""),
            columns: idxCols
          });
        }
      } catch (_) {}
    }

    return { meta, columns, indexes };
  }

  listDatabases() {
    return this.sources.map((src) => {
      const stats = getSafeFileStats(src.handle, src.fileName);
      const objects = this._readTableCatalog(src.handle);
      let totalRows = 0;
      const tables = [];
      for (const obj of objects) {
        const tableName = String(obj.name);
        let rowCount = 0;
        let columnCount = 0;
        try {
          rowCount = Number(src.handle.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(tableName)}`).get()?.n || 0);
        } catch (_) {}
        if (RETIRED_EMPTY_TABLES.has(tableName) && rowCount === 0) {
          continue;
        }
        try {
          columnCount = src.handle.prepare(`PRAGMA table_info(${quoteIdent(tableName)})`).all().length;
        } catch (_) {}
        totalRows += rowCount;
        tables.push({
          name: tableName,
          type: String(obj.type),
          row_count: rowCount,
          column_count: columnCount
        });
      }
      return {
        id: src.id,
        name: src.name,
        file_name: stats.file_name,
        journal_mode: stats.journal_mode,
        size_bytes: stats.size_bytes,
        wal_size_bytes: stats.wal_size_bytes,
        table_count: tables.length,
        total_rows: totalRows,
        tables
      };
    });
  }

  queryTable(dbId, tableName, options = {}) {
    const source = this._requireDatabase(dbId);
    const { meta, columns, indexes } = this._requireTableMeta(source, tableName);
    const colMap = new Map(columns.map((c) => [c.name, c]));
    const quotedTable = quoteIdent(meta.name);

    const rawPage = Math.floor(Number(options.page || 1));
    const page = Number.isFinite(rawPage) && rawPage >= 1 ? rawPage : 1;
    const rawLimit = Math.floor(Number(options.limit || 50));
    const limit = Number.isFinite(rawLimit) ? Math.max(10, Math.min(200, rawLimit)) : 50;

    const filterCol = String(options.filter_col || "__all__").trim() || "__all__";
    const filterOp = String(options.filter_op || "contains").trim().toLowerCase();
    const q = String(options.q !== undefined && options.q !== null ? options.q : "").trim();

    const clauses = [];
    const args = [];

    if (filterCol && filterCol !== "__all__") {
      const targetCol = colMap.get(filterCol);
      if (!targetCol) {
        throw dbBrowserError(`字段不存在：${filterCol}`, 400, "INVALID_QUERY_COLUMN");
      }
      if (targetCol.sensitive) {
        throw dbBrowserError(`敏感脱敏字段禁止检索：${filterCol}`, 400, "SENSITIVE_COLUMN_RESTRICTED");
      }
      const qCol = quoteIdent(targetCol.name);
      if (filterOp === "is_null") {
        clauses.push(`(${qCol} IS NULL OR ${qCol} = '')`);
      } else if (filterOp === "not_null") {
        clauses.push(`(${qCol} IS NOT NULL AND ${qCol} != '')`);
      } else if (q !== "") {
        if (filterOp === "eq") {
          clauses.push(`CAST(${qCol} AS TEXT) = ?`);
          args.push(q);
        } else if (filterOp === "starts") {
          clauses.push(`lower(COALESCE(CAST(${qCol} AS TEXT), '')) LIKE ? ESCAPE '\\'`);
          args.push(escapeSqlLikePattern(q.toLowerCase()) + "%");
        } else {
          clauses.push(`instr(lower(COALESCE(CAST(${qCol} AS TEXT), '')), ?) > 0`);
          args.push(q.toLowerCase());
        }
      }
    } else if (filterOp === "is_null" || filterOp === "not_null") {
      // Null filters require a concrete target column; ignore cleanly on __all__.
    } else if (q !== "") {
      const searchableCols = columns.filter((c) => !c.sensitive);
      if (searchableCols.length) {
        const lowerQ = q.toLowerCase();
        const sub = searchableCols.map((c) => {
          args.push(lowerQ);
          return `instr(lower(COALESCE(CAST(${quoteIdent(c.name)} AS TEXT), '')), ?) > 0`;
        });
        clauses.push(`(${sub.join(" OR ")})`);
      }
    }

    const whereSql = clauses.length ? (" WHERE " + clauses.join(" AND ")) : "";

    let sortCol = String(options.sort_col || "").trim();
    const rawSortDir = String(options.sort_dir || "desc").trim().toLowerCase();
    const sortDir = rawSortDir === "asc" ? "ASC" : "DESC";

    let orderSql = "";
    if (sortCol) {
      const sortMeta = colMap.get(sortCol);
      if (!sortMeta) {
        throw dbBrowserError(`排序字段不存在：${sortCol}`, 400, "INVALID_SORT_COLUMN");
      }
      if (sortMeta.sensitive) {
        throw dbBrowserError(`敏感脱敏字段禁止排序：${sortCol}`, 400, "SENSITIVE_COLUMN_RESTRICTED");
      }
      orderSql = ` ORDER BY ${quoteIdent(sortMeta.name)} ${sortDir}`;
    } else {
      const pkCols = columns.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk);
      if (pkCols.length) {
        sortCol = pkCols[0].name;
        orderSql = " ORDER BY " + pkCols.map((c) => `${quoteIdent(c.name)} ${sortDir}`).join(", ");
      } else if (columns.length) {
        sortCol = columns[0].name;
        orderSql = ` ORDER BY ${quoteIdent(columns[0].name)} ${sortDir}`;
      }
    }

    const totalTableRows = Number(source.handle.prepare(`SELECT COUNT(*) AS n FROM ${quotedTable}`).get()?.n || 0);
    const filteredRows = clauses.length
      ? Number(source.handle.prepare(`SELECT COUNT(*) AS n FROM ${quotedTable}${whereSql}`).get(...args)?.n || 0)
      : totalTableRows;

    const totalPages = Math.max(1, Math.ceil(filteredRows / limit));
    const safePage = Math.min(page, totalPages);
    const offset = (safePage - 1) * limit;

    const rawRows = source.handle
      .prepare(`SELECT * FROM ${quotedTable}${whereSql}${orderSql} LIMIT ? OFFSET ?`)
      .all(...args, limit, offset);

    const rows = rawRows.map((row) => {
      const clean = {};
      for (const col of columns) {
        clean[col.name] = sanitizeCellValue(row[col.name], col.name);
      }
      return clean;
    });

    return {
      database: {
        id: source.id,
        name: source.name,
        file_name: getSafeFileStats(source.handle, source.fileName).file_name
      },
      table: {
        name: meta.name,
        type: meta.type,
        sql: meta.sql || "",
        row_count: totalTableRows,
        filtered_count: filteredRows
      },
      columns,
      indexes,
      rows,
      query: {
        page: safePage,
        limit,
        offset,
        total_rows: filteredRows,
        total_pages: totalPages,
        sort_col: sortCol,
        sort_dir: sortDir.toLowerCase(),
        filter_col: filterCol,
        filter_op: filterOp,
        q
      }
    };
  }
}

module.exports = {
  AdminDatabaseService,
  isSensitiveColumnName,
  sanitizeCellValue
};
