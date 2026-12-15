const { resolveDateRange } = require("../context/date-range");
// Match the historical save-time precedence used by AdminAnalyticsService.
const savedTimeSql = (alias = "p") => "COALESCE(" + [
  "julianday(json_extract("+alias+".payload_json,'$.saved_at'))",
  "julianday(json_extract("+alias+".payload_json,'$.source_data.collectedAt'))",
  "julianday(json_extract("+alias+".payload_json,'$.source_data.capturedAt'))",
  "julianday("+alias+".created_at)",
  "julianday(json_extract("+alias+".payload_json,'$.collected_at'))",
  "julianday(json_extract("+alias+".payload_json,'$.collected_json.collected_at'))",
  "julianday("+alias+".updated_at)"
].join(",") + ")";

/** Admin saved-product range and paging queries; rows retain their original tenant identity. */
class AdminSavedRepository {
  constructor(db) {
    this.db = db;
    const expression=savedTimeSql("products").replaceAll("products.", "");
    db.exec("CREATE INDEX IF NOT EXISTS idx_products_saved_time ON products("+expression+",id DESC); CREATE INDEX IF NOT EXISTS idx_products_tenant_saved_time ON products(tenant_id,"+expression+",id DESC)");
  }
  filter(options = {}, includeDates = true) {
    const clauses = [], params = [];
    if (options.tenantId !== undefined && options.tenantId !== null && String(options.tenantId).trim() !== "") {
      const id = Number(options.tenantId);
      if (!Number.isSafeInteger(id) || id <= 0) throw Object.assign(new Error("用户编号无效。"),{statusCode:400,code:"INVALID_TENANT"});
      clauses.push("p.tenant_id = ?"); params.push(id);
    }
    if (options.platform) { clauses.push("p.platform = ?"); params.push(String(options.platform).toLowerCase()); }
    if (options.query) {
      clauses.push("instr(lower(COALESCE(u.username,'')||' '||COALESCE(t.name,'')||' '||COALESCE(json_extract(p.payload_json,'$.product_name'),'')||' '||COALESCE(p.product_id,'')||' '||p.platform_id||' '||COALESCE(json_extract(p.payload_json,'$.shop_name'),'')||' '||COALESCE(json_extract(p.payload_json,'$.product_category'),'')),?) > 0");
      params.push(String(options.query).trim().toLowerCase());
    }
    const range = resolveDateRange(options);
    if (includeDates && range.startIso) { clauses.push(savedTimeSql()+" >= julianday(?)"); params.push(range.startIso); }
    if (includeDates && range.endIso) { clauses.push(savedTimeSql()+" < julianday(?)"); params.push(range.endIso); }
    return { sql: clauses.length ? "WHERE "+clauses.join(" AND ") : "", params, range };
  }
  metadata(options) {
    const join = " FROM products p JOIN tenants t ON t.id=p.tenant_id LEFT JOIN users u ON u.id=(SELECT MIN(u2.id) FROM users u2 WHERE u2.tenant_id=p.tenant_id) ";
    const all = this.filter(options,false), selected = this.filter(options);
    const total = Number(this.db.prepare("SELECT COUNT(*) AS n"+join+selected.sql).get(...selected.params).n);
    const dates = this.db.prepare("SELECT strftime('%Y-%m-%d',"+savedTimeSql()+",'+8 hours') AS date,COUNT(*) AS count"+join+all.sql+" GROUP BY 1 ORDER BY 1 DESC").all(...all.params);
    const limit = Math.max(10,Math.min(200,Math.floor(Number(options.limit)||50)));
    const totalPages = Math.max(1,Math.ceil(total/limit));
    const page = Math.max(1,Math.min(totalPages,Math.floor(Number(options.page)||1)));
    return { total, dates, limit, page, totalPages, offset:(page-1)*limit, allTotal:dates.reduce((sum,r)=>sum+Number(r.count),0) };
  }
  count(options) {
    const filter=this.filter(options);
    return Number(this.db.prepare("SELECT COUNT(*) AS n FROM products p JOIN tenants t ON t.id=p.tenant_id LEFT JOIN users u ON u.id=(SELECT MIN(u2.id) FROM users u2 WHERE u2.tenant_id=p.tenant_id) "+filter.sql).get(...filter.params).n);
  }
}
module.exports = { AdminSavedRepository, savedTimeSql };
