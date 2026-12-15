const { resolveDateRange } = require("../context/date-range");
const { getQuotaDateString } = require("../context/quota-calendar");

const CORE_TRAFFIC_SQL = "(status >= 400 OR json_array_length(flags_json) > 0 OR ("
  + "route_group NOT IN ('static_asset', 'cache_asset', 'spacexist_admin', 'spacexist_auth') "
  + "AND path NOT LIKE '/api/v1/cache/%' "
  + "AND path NOT LIKE '/api/v1/spacexist%' "
  + "AND path NOT LIKE '/spacexist%' "
  + "AND path NOT IN ('/api/v1/events/ticket', '/api/v1/events', '/api/v1/health', '/api/v1/health/ready', '/', '/config.json', '/favicon.ico', '/api/v1/scoring/health', '/api/v1/scoring/fx') "
  + "AND NOT (method = 'GET' AND path = '/api/v1/auth/me') "
  + "AND NOT (method = 'PUT' AND path LIKE '/api/v1/studio/canvases/%') "
  + "AND NOT ((method = 'GET' AND path LIKE '/api/v1/toolbox/batches%') OR (method = 'POST' AND path = '/api/v1/toolbox/batches/status')) "
  + "AND NOT (method = 'GET' AND path LIKE '/api/v1/scoring/batches/%')"
  + "))";

/** Indexed traffic archive. SQL applies date/filter/pagination before event JSON is decoded. */
class TrafficRepository {
  constructor(db) {
    this.db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS traffic_archive (
      event_key TEXT PRIMARY KEY, request_id TEXT, ts TEXT NOT NULL, log_date TEXT NOT NULL,
      tenant_id INTEGER, username TEXT, attempted_user TEXT, ip TEXT, method TEXT, path TEXT,
      route_group TEXT, status INTEGER, duration_ms INTEGER, req_bytes INTEGER, res_bytes INTEGER,
      flags_json TEXT NOT NULL, event_json TEXT NOT NULL, detail_json TEXT, search_text TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_traffic_ts ON traffic_archive(ts DESC, event_key);
      CREATE INDEX IF NOT EXISTS idx_traffic_tenant_ts ON traffic_archive(tenant_id, ts DESC);
      CREATE INDEX IF NOT EXISTS idx_traffic_date ON traffic_archive(log_date, ts DESC);
      CREATE INDEX IF NOT EXISTS idx_traffic_request ON traffic_archive(request_id);
      CREATE INDEX IF NOT EXISTS idx_traffic_actor_ts ON traffic_archive(COALESCE(NULLIF(username,''),'tenant#'||tenant_id),ts DESC);
      CREATE INDEX IF NOT EXISTS idx_traffic_ip_ts ON traffic_archive(ip,ts DESC);
      CREATE TABLE IF NOT EXISTS traffic_archive_imports (filename TEXT PRIMARY KEY, byte_offset INTEGER NOT NULL DEFAULT 0);`);
    this.insert = db.prepare(`INSERT INTO traffic_archive VALUES (${Array(19).fill("?").join(",")})
      ON CONFLICT(event_key) DO UPDATE SET detail_json=COALESCE(excluded.detail_json,traffic_archive.detail_json)`);
  }
  save(entry, detail) {
    if (!entry?.ts || !Number.isFinite(Date.parse(entry.ts))) return;
    const key = entry.request_id && entry.request_id !== "-" ? entry.request_id : [entry.ts,entry.method,entry.path,entry.status].join("|");
    const search = [entry.url,entry.path,entry.request_id,entry.username,entry.attempted_user,entry.ip,entry.error_code,entry.error_message,entry.user_agent,entry.client_type,entry.summary].join(" ").toLowerCase();
    this.insert.run(key, entry.request_id || "-", new Date(entry.ts).toISOString(), getQuotaDateString(entry.ts),
      entry.tenant_id || null,entry.username || "",entry.attempted_user || "",entry.ip || "",entry.method || "GET",entry.path || "",entry.route_group || "",Number(entry.status)||0,
      Number(entry.duration_ms)||0,Number(entry.req_bytes)||0,Number(entry.res_bytes)||0,JSON.stringify(entry.flags || []),JSON.stringify(entry),detail ? JSON.stringify(detail) : null,search);
  }
  range(options) {
    const range = resolveDateRange(options, 60), clauses = [], args = [];
    if (range.startIso) { clauses.push("ts >= ?"); args.push(range.startIso); }
    if (range.endIso) { clauses.push("ts < ?"); args.push(range.endIso); }
    return { range, clauses, args };
  }
  filtered(options) {
    const filter = this.range(options), add = (sql, value) => { filter.clauses.push(sql); if (value !== undefined) filter.args.push(value); };
    if (options.ip) add("instr(ip, ?) > 0", String(options.ip));
    if (options.routeGroup) add("route_group = ?", String(options.routeGroup));
    if (options.tenantId !== undefined && options.tenantId !== "" && options.tenantId !== null) {
      const tid = Number(options.tenantId);
      if (!Number.isSafeInteger(tid) || tid <= 0) throw Object.assign(new Error("租户编号无效。"), { statusCode: 400, code: "INVALID_TENANT" });
      add("tenant_id = ?", tid);
    }
    if (options.username) { filter.clauses.push("(instr(lower(username), ?) > 0 OR instr(lower(attempted_user), ?) > 0)"); filter.args.push(String(options.username).toLowerCase(),String(options.username).toLowerCase()); }
    const status = String(options.statusClass || "");
    if (/^[1-5]xx$/.test(status)) { add("status >= ?", Number(status[0])*100); add("status < ?", Number(status[0])*100+100); }
    else if (/^\d{3}$/.test(status)) add("status = ?", Number(status));
    if (options.flag) add("EXISTS(SELECT 1 FROM json_each(flags_json) WHERE value = ?)", String(options.flag));
    if (options.onlySuspicious) add("(status >= 400 OR json_array_length(flags_json) > 0)");
    if (options.onlyCore) add(CORE_TRAFFIC_SQL);
    if (options.q) add("instr(search_text, ?) > 0", String(options.q).toLowerCase());
    return filter;
  }
  where(filter) { return filter.clauses.length ? " WHERE " + filter.clauses.join(" AND ") : ""; }
  count(filter) { return Number(this.db.prepare("SELECT COUNT(*) AS n FROM traffic_archive" + this.where(filter)).get(...filter.args).n); }
  detail(requestId) {
    const row = this.db.prepare("SELECT event_json, detail_json FROM traffic_archive WHERE request_id=? LIMIT 1").get(requestId);
    return row ? { event: JSON.parse(row.event_json), ...(row.detail_json ? JSON.parse(row.detail_json) : { req: null, resp: null }) } : null;
  }
  *iterate(options) {
    const filter = this.filtered(options);
    for (const row of this.db.prepare("SELECT event_json FROM traffic_archive"+this.where(filter)+" ORDER BY ts DESC,event_key DESC").iterate(...filter.args)) yield JSON.parse(row.event_json);
  }
  samples(options, limit = 80) {
    const filter = this.filtered(options);
    return this.db.prepare("SELECT event_json FROM traffic_archive"+this.where(filter)+" ORDER BY ts DESC,event_key DESC LIMIT ?")
      .all(...filter.args,limit).map(row=>JSON.parse(row.event_json));
  }
  getAnalytics(options = {}) {
    const base = this.range(options), where = this.where(base), args = base.args;
    const all = (sql, parameters = args) => this.db.prepare(sql).all(...parameters);
    const scalar = (sql, parameters = args) => this.db.prepare(sql).get(...parameters);
    const summary = scalar(`SELECT COUNT(*) AS total_requests, COUNT(DISTINCT ip) AS unique_ips,
      COUNT(DISTINCT CASE WHEN username!='' OR tenant_id IS NOT NULL THEN COALESCE(NULLIF(username,''),'tenant#'||tenant_id) END) AS unique_users,
      ROUND(COALESCE(AVG(duration_ms),0)) AS avg_latency_ms FROM traffic_archive`+where);
    const total = Number(summary.total_requests);
    const p95 = total ? scalar("SELECT duration_ms FROM traffic_archive"+where+" ORDER BY duration_ms LIMIT 1 OFFSET ?", [...args,Math.min(total-1,Math.floor(total*.95))]).duration_ms : 0;
    const statusCounts = { "2xx":0,"3xx":0,"401":0,"402":0,"403":0,"404":0,"429":0,"5xx":0 };
    for (const row of all("SELECT status,COUNT(*) AS n FROM traffic_archive"+where+" GROUP BY status")) {
      const key = row.status >= 500 ? "5xx" : row.status >= 200 && row.status < 400 ? Math.floor(row.status/100)+"xx" : String(row.status);
      if (key in statusCounts) statusCounts[key] += Number(row.n);
    }
    const groups = Object.fromEntries(all("SELECT route_group,COUNT(*) AS n FROM traffic_archive"+where+" GROUP BY route_group").map(r=>[r.route_group,Number(r.n)]));
    const flags = Object.fromEntries(all("SELECT j.value AS flag,COUNT(*) AS n FROM traffic_archive,json_each(flags_json) j"+where+" GROUP BY j.value").map(r=>[r.flag,Number(r.n)]));
    const userBase = options.onlyCore
      ? { clauses: [...base.clauses, CORE_TRAFFIC_SQL], args: base.args }
      : base;
    const userWhere = this.where(userBase);
    const userArgs = userBase.args;
    const topEndpoints = all(`SELECT method||' '||path AS endpoint,route_group,COUNT(*) AS count,
      SUM(status>=400) AS err_count,ROUND(AVG(duration_ms)) AS avg_latency_ms FROM traffic_archive`+userWhere+" GROUP BY method,path ORDER BY count DESC LIMIT 15", userArgs);
    const topUsers = all(`SELECT COALESCE(NULLIF(username,''),'tenant#'||tenant_id) AS username,tenant_id,COUNT(*) AS total,
      SUM(status>=200 AND status<300) AS ok_2xx,SUM(status>=400 AND status<500) AS err_4xx,SUM(status>=500) AS err_5xx,
      SUM(status=429) AS rate_429,SUM(status=402) AS billing_402,ROUND(AVG(duration_ms)) AS avg_latency_ms,
      SUM(req_bytes) AS total_req_bytes,MAX(ts) AS last_seen FROM traffic_archive`+userWhere+(userWhere ? " AND " : " WHERE ")+"(username!='' OR tenant_id IS NOT NULL) GROUP BY 1 ORDER BY total DESC LIMIT 30", userArgs).map(row=>{
        const f={clauses:[...userBase.clauses,"COALESCE(NULLIF(username,''),'tenant#'||tenant_id)=?"],args:[...userArgs,row.username]};
        const w=this.where(f);
        const ips=all("SELECT DISTINCT ip FROM traffic_archive"+w+" LIMIT 8",f.args).map(r=>r.ip);
        const last=scalar("SELECT event_json FROM traffic_archive"+w+" ORDER BY ts DESC LIMIT 1",f.args);
        const event=JSON.parse(last.event_json);
        return {...row,user_id:event.user_id,role:event.role,ips,ip_count:ips.length,last_client_type:event.client_type,last_user_agent:event.user_agent,
          route_groups:Object.fromEntries(all("SELECT route_group,COUNT(*) AS n FROM traffic_archive"+w+" GROUP BY route_group",f.args).map(r=>[r.route_group,Number(r.n)])),
          sample_paths:all("SELECT DISTINCT method||' '||path AS path FROM traffic_archive"+w+" LIMIT 5",f.args).map(r=>r.path)};
      });
    const suspicious = all(`SELECT ip,COUNT(*) AS total,SUM(status=401) AS auth_fail,SUM(status=403) AS forbidden_403,
      SUM(status=404) AS not_found_404,SUM(status=429) AS rate_429,SUM(status>=500) AS err_5xx,MAX(ts) AS last_seen,
      SUM(instr(flags_json,'admin_probe')>0) AS admin_probe,SUM(instr(flags_json,'vuln_scan_pattern')>0) AS scans,
      SUM(instr(flags_json,'token_reuse_alert')>0) AS reuse,SUM(instr(flags_json,'suspicious_ua')>0) AS ua
      FROM traffic_archive`+where+" GROUP BY ip ORDER BY (admin_probe*25+scans*30+reuse*35+ua*10+auth_fail*8+forbidden_403*6+not_found_404*5+rate_429*4+CASE WHEN COUNT(*)>200 THEN 15 ELSE 0 END) DESC,total DESC LIMIT 25").map(row=>{
        const score=row.admin_probe*25+row.scans*30+row.reuse*35+row.ua*10+row.auth_fail*8+row.forbidden_403*6+row.not_found_404*5+row.rate_429*4+(row.total>200?15:0);
        const ipFilter={clauses:[...base.clauses,"ip=?"],args:[...args,row.ip]}, ipWhere=this.where(ipFilter);
        return {...row,risk_score:score,risk_level:score>=60?"high":score>=15?"medium":"low",
          flags:Object.fromEntries(all("SELECT j.value AS flag,COUNT(*) AS n FROM traffic_archive,json_each(flags_json) j"+ipWhere+" GROUP BY j.value",ipFilter.args).map(r=>[r.flag,Number(r.n)])),
          sample_paths:all("SELECT DISTINCT method||' '||path AS path FROM traffic_archive"+ipWhere+" LIMIT 5",ipFilter.args).map(r=>r.path),
          usernames:all("SELECT DISTINCT COALESCE(NULLIF(username,''),attempted_user) AS name FROM traffic_archive"+ipWhere+" AND (username!='' OR attempted_user!='') LIMIT 5",ipFilter.args).map(r=>r.name)};
      }).sort((a,b)=>b.risk_score-a.risk_score||b.total-a.total).slice(0,25);
    const span=(base.range.end ?? Date.now())-(base.range.start ?? (total ? Date.parse(scalar("SELECT MIN(ts) AS ts FROM traffic_archive"+where).ts):Date.now()));
    const format=span>180*86400000?"%Y-%m":span>2*86400000?"%Y-%m-%d":"%Y-%m-%d %H:%M";
    const timeline=all(`SELECT strftime('${format}',ts,'+8 hours') AS minute,COUNT(*) AS total,
      SUM(status>=400 OR json_array_length(flags_json)>0) AS abnormal FROM traffic_archive`+where+" GROUP BY 1 ORDER BY 1 DESC LIMIT 120").reverse();
    const filter=this.filtered(options), eventsTotal=this.count(filter), limit=Math.max(10,Math.min(200,Math.floor(Number(options.limit)||50)));
    const totalPages=Math.max(1,Math.ceil(eventsTotal/limit));
    const page=Math.max(1,Math.min(totalPages,Math.floor(Number(options.page)||(Number(options.offset)||0)/limit+1)));
    const offset=(page-1)*limit;
    const events=all("SELECT event_json,detail_json FROM traffic_archive"+this.where(filter)+" ORDER BY ts DESC,event_key DESC LIMIT ? OFFSET ?",[...filter.args,limit,offset])
      .map(row=>({...JSON.parse(row.event_json),has_payload:Boolean(row.detail_json)}));
    return {...summary,window_minutes:base.range.window_minutes,selected_date:options.date||null,date_from:base.range.date_from,date_to:base.range.date_to,
      p95_latency_ms:Number(p95),status_counts:statusCounts,route_groups:groups,flag_counts:flags,security_highlights:{token_reuse_count:flags.token_reuse_alert||0,suspicious_ua_count:flags.suspicious_ua||0,vuln_scan_count:flags.vuln_scan_pattern||0,admin_probe_count:flags.admin_probe||0},
      timeline,top_users:topUsers,top_endpoints:topEndpoints,suspicious_ips:suspicious,events,events_total:eventsTotal,page,limit,offset,total_pages:totalPages,has_more:offset+events.length<eventsTotal,
      available_files:all("SELECT DISTINCT log_date FROM traffic_archive ORDER BY log_date DESC LIMIT 60",[]).map(r=>"traffic-"+r.log_date+".jsonl"),archive_indexed:true};
  }
}
module.exports = { TrafficRepository };
