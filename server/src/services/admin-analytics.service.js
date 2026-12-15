const fs = require("node:fs");
const path = require("node:path");
const { getQuotaDateString } = require("../context/quota-calendar");
const { resolveDateRange } = require("../context/date-range");
const cryptoService = require("./crypto.service");
const { AdminSavedRepository, savedTimeSql } = require("../repositories/admin-saved.repository");
const { authError, normalizePlanPlatformScoring, PLATFORM_SCORING_KEYS } = require("./auth/auth-support");
const { normalizeScopes } = require("../kernel/scopes");

/** Parse JSON safely without throwing. */
function safeJsonParse(raw, fallback) {
  try {
    const parsed = JSON.parse(String(raw || ""));
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch (_) {
    return fallback;
  }
}

/** Build last N calendar dates (YYYY-MM-DD, Asia/Shanghai) in ascending chronological order. */
function buildRecentDates(days) {
  const count = Math.max(1, Math.min(60, Number(days || 14)));
  const result = [];
  const baseMs = Date.now();
  for (let offset = count - 1; offset >= 0; offset -= 1) {
    result.push(getQuotaDateString(baseMs - offset * 24 * 60 * 60 * 1000));
  }
  return result;
}

/** Return the Asia/Shanghai hourly key ("YYYY-MM-DD HH") for one Date/timestamp/ISO string. */
function getQuotaHourKey(dateLike) {
  const ts = typeof dateLike === "number" ? dateLike : Date.parse(String(dateLike || ""));
  if (!Number.isFinite(ts)) return "";
  return new Date(ts + 8 * 60 * 60 * 1000).toISOString().slice(0, 13).replace("T", " ");
}

/** Build last N hourly buckets (Asia/Shanghai) in ascending chronological order. */
function buildRecentHours(hours) {
  const count = Math.max(1, Math.min(72, Number(hours || 24)));
  const nowHourMs = Math.floor(Date.now() / (60 * 60 * 1000)) * 60 * 60 * 1000;
  const buckets = [];
  for (let offset = count - 1; offset >= 0; offset -= 1) {
    const startMs = nowHourMs - offset * 60 * 60 * 1000;
    const key = getQuotaHourKey(startMs);
    buckets.push({
      key: key,
      date: key + ":00",
      label: key.slice(11) + ":00",
      full_label: key.slice(5) + ":00",
      start_iso: new Date(startMs).toISOString()
    });
  }
  return buckets;
}

/**
 * Aggregated analytics, weight-folder scanning, plan editing, and device governance
 * powering the /spacexist Admin Portal.
 */
class AdminAnalyticsService {
  /** Inject SQLite handle, auth service, traffic log service and storage config reader. */
  constructor(options) {
    const settings = options || {};
    this.db = settings.db;
    this.savedRepository = new AdminSavedRepository(this.db);
    this.authService = settings.authService;
    this.readConfig = settings.readConfig;
    this.trafficLogs = settings.trafficLogs || null;
    this.viewModels = settings.viewModels || null;
    this.images = settings.images || null;
  }

  /** Build a fast lookup map from tenant_id -> primary username (non-deleted). */
  _buildTenantUsernameMap() {
    const map = new Map();
    try {
      const rows = this.db.prepare(
        "SELECT tenant_id, username FROM users WHERE status != 'deleted' ORDER BY id ASC"
      ).all();
      for (const r of rows) {
        const tid = Number(r.tenant_id || 0);
        if (tid && !map.has(tid)) map.set(tid, String(r.username || ""));
      }
    } catch (_) {}
    return map;
  }

  /** Return platform KPIs, time-series usage trends, plan distribution, business conversion & system health. */
  getOverview(days) {
    const nowIso = new Date().toISOString();
    const soonIso = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
    const since24hIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const todayStr = getQuotaDateString();
    const todayStartIso = new Date(todayStr + "T00:00:00+08:00").toISOString();

    const userStats = this.db.prepare(
      "SELECT COUNT(*) AS total_users, "
      + "SUM(CASE WHEN u.status = 'active' THEN 1 ELSE 0 END) AS active_users, "
      + "SUM(CASE WHEN u.role = 'admin' THEN 1 ELSE 0 END) AS admin_users "
      + "FROM users u WHERE u.status != 'deleted'"
    ).get() || {};

    const subStats = this.db.prepare(
      "SELECT "
      + "SUM(CASE WHEN p.code = 'trial' AND datetime(s.expires_at) > datetime(?) AND s.status != 'suspended' THEN 1 ELSE 0 END) AS active_trial, "
      + "SUM(CASE WHEN p.code = 'basic' AND datetime(s.expires_at) > datetime(?) AND s.status != 'suspended' THEN 1 ELSE 0 END) AS active_basic, "
      + "SUM(CASE WHEN p.code = 'pro' AND datetime(s.expires_at) > datetime(?) AND s.status != 'suspended' THEN 1 ELSE 0 END) AS active_pro, "
      + "SUM(CASE WHEN datetime(s.expires_at) <= datetime(?) OR s.status = 'expired' THEN 1 ELSE 0 END) AS expired_tenants, "
      + "SUM(CASE WHEN s.status = 'suspended' THEN 1 ELSE 0 END) AS suspended_tenants, "
      + "SUM(CASE WHEN datetime(s.expires_at) > datetime(?) AND datetime(s.expires_at) <= datetime(?) AND s.status != 'suspended' THEN 1 ELSE 0 END) AS expiring_soon "
      + "FROM subscriptions s JOIN tenants t ON t.id = s.tenant_id JOIN plans p ON p.id = s.plan_id "
      + "WHERE t.parent_tenant_id IS NULL AND t.status != 'deleted'"
    ).get(nowIso, nowIso, nowIso, nowIso, nowIso, soonIso) || {};

    const productStats = this.db.prepare("SELECT COUNT(*) AS total_products FROM products").get() || {};
    const productsTodayRow = this.db.prepare("SELECT COUNT(*) AS cnt FROM products WHERE created_at >= ?").get(todayStartIso) || {};
    const imageStats = this.db.prepare("SELECT COUNT(*) AS total_images, COALESCE(SUM(byte_size), 0) AS total_bytes FROM image_assets").get() || {};
    const deviceStats = this.db.prepare("SELECT COUNT(*) AS active_devices FROM user_devices WHERE revoked_at IS NULL").get() || {};
    const creditStats = this.db.prepare("SELECT COALESCE(SUM(credits_balance), 0) AS total_credits_balance FROM tenants WHERE parent_tenant_id IS NULL AND status != 'deleted'").get() || {};

    const canvasStats = this.db.prepare(
      "SELECT "
      + "SUM(CASE WHEN task_type = 'standalone_canvas_board' AND status != 'cancelled' THEN 1 ELSE 0 END) AS canvas_boards, "
      + "SUM(CASE WHEN task_type = 'dev3d_scheme' AND status != 'cancelled' THEN 1 ELSE 0 END) AS dev3d_schemes, "
      + "SUM(CASE WHEN task_type = 'dev3d_custom_part' AND status != 'cancelled' THEN 1 ELSE 0 END) AS dev3d_parts, "
      + "SUM(CASE WHEN task_type IN ('direct', 'direct-image', 'sku-blend', 'toolbox', 'toolbox_batch') AND status != 'cancelled' THEN 1 ELSE 0 END) AS total_ai_tasks, "
      + "SUM(CASE WHEN task_type IN ('direct', 'direct-image', 'sku-blend', 'toolbox', 'toolbox_batch') AND status IN ('queued', 'generating') THEN 1 ELSE 0 END) AS running_ai_tasks "
      + "FROM ai_tasks"
    ).get() || {};

    let aliShopStats = { total: 0, online: 0, warn: 0 };
    let aliJobStats = { scrape_active: 0, publish_active: 0, publish_total: 0, companies_total: 0 };
    try {
      aliShopStats = this.db.prepare(
        "SELECT COUNT(*) AS total, "
        + "SUM(CASE WHEN lower(COALESCE(login_status, '')) IN ('logged_in', 'online', 'ready') THEN 1 ELSE 0 END) AS online, "
        + "SUM(CASE WHEN lower(COALESCE(login_status, '')) IN ('verification_required', 'expired', 'error') THEN 1 ELSE 0 END) AS warn "
        + "FROM ali1688_shops"
      ).get() || aliShopStats;
      const scrapeRow = this.db.prepare("SELECT SUM(CASE WHEN status IN ('queued', 'running') THEN 1 ELSE 0 END) AS active FROM ali1688_scrape_jobs").get() || {};
      const pubRow = this.db.prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN status IN ('queued', 'running') THEN 1 ELSE 0 END) AS active FROM ali1688_publish_tasks").get() || {};
      const compRow = this.db.prepare("SELECT COUNT(*) AS total FROM ali1688_companies").get() || {};
      aliJobStats = {
        scrape_active: Number(scrapeRow.active || 0),
        publish_active: Number(pubRow.active || 0),
        publish_total: Number(pubRow.total || 0),
        companies_total: Number(compRow.total || 0)
      };
    } catch (_) {}

    let tokenStats = { active_tokens: 0, total_tokens: 0 };
    let mcpStats24h = { calls_24h: 0, blocked_24h: 0 };
    try {
      tokenStats = this.db.prepare(
        "SELECT COUNT(*) AS total_tokens, SUM(CASE WHEN is_active = 1 AND (expires_at IS NULL OR datetime(expires_at) > datetime(?)) THEN 1 ELSE 0 END) AS active_tokens FROM api_tokens"
      ).get(nowIso) || tokenStats;
      const mcpRows24h = this.db.prepare(
        "SELECT meta_json FROM audit_logs WHERE action = 'mcp_tool_call' AND created_at >= ?"
      ).all(since24hIso);
      let blockedCount = 0;
      for (const r of mcpRows24h) {
        const meta = safeJsonParse(r.meta_json, {});
        if (meta.outcome === "blocked") blockedCount += 1;
      }
      mcpStats24h = { calls_24h: mcpRows24h.length, blocked_24h: blockedCount };
    } catch (_) {}

    let todayInv = { image_today: 0, copy_today: 0 };
    try {
      todayInv = this.db.prepare(
        "SELECT "
        + "SUM(CASE WHEN lower(category) = 'image' THEN 1 ELSE 0 END) AS image_today, "
        + "SUM(CASE WHEN lower(category) = 'kimi' THEN 1 ELSE 0 END) AS copy_today "
        + "FROM model_invocation_logs WHERE created_at >= ?"
      ).get(todayStartIso) || todayInv;
    } catch (_) {}

    const todaySpentRow = this.db.prepare(
      "SELECT COALESCE(SUM(CASE WHEN delta < 0 AND action_type NOT IN ('pool_migration', 'group_transfer_in', 'group_transfer_out') THEN ABS(delta) ELSE 0 END), 0) AS spent "
      + "FROM credit_ledger WHERE created_at >= ?"
    ).get(todayStartIso) || {};

    const trafficSummary = this.trafficLogs ? this.trafficLogs.getAnalytics({ minutes: 60 }) : null;

    const is24h = Number(days) === 1 || String(days || "").trim().toLowerCase() === "24h";
    const dateList = is24h ? [todayStr] : buildRecentDates(days || 14);
    const hourBuckets = is24h ? buildRecentHours(24) : [];
    const windowStartIso = is24h
      ? hourBuckets[0].start_iso
      : new Date(dateList[0] + "T00:00:00+08:00").toISOString();

    const bucketKeyFor = (iso) => {
      const ts = Date.parse(String(iso || ""));
      if (!Number.isFinite(ts)) return "";
      return is24h ? getQuotaHourKey(ts) : getQuotaDateString(ts);
    };

    const imageByBucket = new Map();
    const copyByBucket = new Map();
    const mcpByBucket = new Map();
    const productsByBucket = new Map();
    const inc = (m, k) => { if (k) m.set(k, (m.get(k) || 0) + 1); };

    let winImageGen = 0;
    let winCopyVlm = 0;
    let winMcpCalls = 0;
    let winProductsAdded = 0;
    let winCanvasBoards = 0;
    let winDev3dTasks = 0;
    let winAliScrapes = 0;
    let winAliPublishes = 0;
    let winCreditsSpent = 0;

    try {
      const invRows = this.db.prepare("SELECT category, created_at FROM model_invocation_logs WHERE created_at >= ?").all(windowStartIso);
      for (const r of invRows) {
        const bk = bucketKeyFor(r.created_at);
        const cat = String(r.category || "").toLowerCase();
        if (cat === "image") {
          winImageGen += 1;
          inc(imageByBucket, bk);
        } else if (cat === "kimi") {
          winCopyVlm += 1;
          inc(copyByBucket, bk);
        }
      }
    } catch (_) {}

    try {
      const mcpRows = this.db.prepare("SELECT created_at FROM audit_logs WHERE action = 'mcp_tool_call' AND created_at >= ?").all(windowStartIso);
      for (const r of mcpRows) {
        winMcpCalls += 1;
        inc(mcpByBucket, bucketKeyFor(r.created_at));
      }
    } catch (_) {}

    try {
      const prodRows = this.db.prepare("SELECT created_at FROM products WHERE created_at >= ?").all(windowStartIso);
      for (const r of prodRows) {
        winProductsAdded += 1;
        inc(productsByBucket, bucketKeyFor(r.created_at));
      }
    } catch (_) {}

    try {
      const boardRow = this.db.prepare(
        "SELECT "
        + "SUM(CASE WHEN task_type = 'standalone_canvas_board' AND status != 'cancelled' THEN 1 ELSE 0 END) AS boards, "
        + "SUM(CASE WHEN task_type LIKE 'dev3d_%' AND status != 'cancelled' THEN 1 ELSE 0 END) AS dev3d "
        + "FROM ai_tasks WHERE created_at >= ?"
      ).get(windowStartIso) || {};
      winCanvasBoards = Number(boardRow.boards || 0);
      winDev3dTasks = Number(boardRow.dev3d || 0);
    } catch (_) {}

    try {
      winAliScrapes = Number(this.db.prepare("SELECT COUNT(*) AS cnt FROM ali1688_scrape_jobs WHERE created_at >= ?").get(windowStartIso)?.cnt || 0);
      winAliPublishes = Number(this.db.prepare("SELECT COUNT(*) AS cnt FROM ali1688_publish_tasks WHERE created_at >= ?").get(windowStartIso)?.cnt || 0);
    } catch (_) {}

    try {
      winCreditsSpent = Number(this.db.prepare(
        "SELECT COALESCE(SUM(CASE WHEN delta < 0 AND action_type NOT IN ('pool_migration', 'group_transfer_in', 'group_transfer_out') THEN ABS(delta) ELSE 0 END), 0) AS spent "
        + "FROM credit_ledger WHERE created_at >= ?"
      ).get(windowStartIso)?.spent || 0);
    } catch (_) {}

    const trends = is24h
      ? hourBuckets.map((b) => ({
          date: b.date,
          label: b.label,
          full_label: b.full_label,
          image_gen: imageByBucket.get(b.key) || 0,
          copy_vlm: copyByBucket.get(b.key) || 0,
          mcp_calls: mcpByBucket.get(b.key) || 0,
          products_added: productsByBucket.get(b.key) || 0
        }))
      : dateList.map((d) => ({
          date: d,
          label: d.slice(5),
          full_label: d,
          image_gen: imageByBucket.get(d) || 0,
          copy_vlm: copyByBucket.get(d) || 0,
          mcp_calls: mcpByBucket.get(d) || 0,
          products_added: productsByBucket.get(d) || 0
        }));

    const expiringList = this.db.prepare(
      "SELECT u.id AS user_id, u.username, t.id AS tenant_id, p.code AS plan_code, p.name AS plan_name, s.expires_at "
      + "FROM subscriptions s "
      + "JOIN tenants t ON t.id = s.tenant_id "
      + "JOIN users u ON u.tenant_id = t.id "
      + "JOIN plans p ON p.id = s.plan_id "
      + "WHERE u.role != 'admin' AND u.status != 'deleted' AND t.status != 'deleted' AND t.parent_tenant_id IS NULL AND datetime(s.expires_at) <= datetime(?) "
      + "ORDER BY datetime(s.expires_at) ASC LIMIT 12"
    ).all(soonIso);

    // Top active tenants today across credits spent, AI calls, and MCP tool calls
    const tenantActivity = new Map();
    const ensureTenantRow = (tid) => {
      const id = Number(tid || 0);
      if (!id) return null;
      if (!tenantActivity.has(id)) {
        tenantActivity.set(id, { tenant_id: id, credits_spent: 0, image_calls: 0, copy_calls: 0, mcp_calls: 0 });
      }
      return tenantActivity.get(id);
    };
    try {
      for (const r of this.db.prepare(
        "SELECT tenant_id, SUM(CASE WHEN delta < 0 AND action_type NOT IN ('pool_migration', 'group_transfer_in', 'group_transfer_out') THEN ABS(delta) ELSE 0 END) AS spent "
        + "FROM credit_ledger WHERE created_at >= ? GROUP BY tenant_id"
      ).all(todayStartIso)) {
        const entry = ensureTenantRow(r.tenant_id);
        if (entry) entry.credits_spent += Number(r.spent || 0);
      }
      for (const r of this.db.prepare(
        "SELECT tenant_id, lower(category) AS cat, COUNT(*) AS cnt FROM model_invocation_logs WHERE created_at >= ? GROUP BY tenant_id, lower(category)"
      ).all(todayStartIso)) {
        const entry = ensureTenantRow(r.tenant_id);
        if (!entry) continue;
        if (r.cat === "image") entry.image_calls += Number(r.cnt || 0);
        else if (r.cat === "kimi") entry.copy_calls += Number(r.cnt || 0);
      }
      for (const r of this.db.prepare(
        "SELECT tenant_id, COUNT(*) AS cnt FROM audit_logs WHERE action = 'mcp_tool_call' AND created_at >= ? GROUP BY tenant_id"
      ).all(todayStartIso)) {
        const entry = ensureTenantRow(r.tenant_id);
        if (entry) entry.mcp_calls += Number(r.cnt || 0);
      }
    } catch (_) {}

    const tenantUserMap = this._buildTenantUsernameMap();
    const planByTenant = new Map();
    try {
      for (const r of this.db.prepare(
        "SELECT s.tenant_id, p.code AS plan_code, p.name AS plan_name FROM subscriptions s JOIN plans p ON p.id = s.plan_id"
      ).all()) {
        planByTenant.set(Number(r.tenant_id), { plan_code: String(r.plan_code || "trial"), plan_name: String(r.plan_name || r.plan_code || "") });
      }
    } catch (_) {}

    const topTenantsToday = Array.from(tenantActivity.values())
      .filter((t) => tenantUserMap.has(t.tenant_id) && (t.credits_spent > 0 || t.image_calls > 0 || t.copy_calls > 0 || t.mcp_calls > 0))
      .map((t) => {
        const plan = planByTenant.get(t.tenant_id) || { plan_code: "trial", plan_name: "试用版" };
        return Object.assign({ username: tenantUserMap.get(t.tenant_id), plan_code: plan.plan_code, plan_name: plan.plan_name }, t);
      })
      .sort((a, b) => (b.credits_spent - a.credits_spent) || ((b.image_calls + b.copy_calls + b.mcp_calls) - (a.image_calls + a.copy_calls + a.mcp_calls)))
      .slice(0, 8);

    // AI image invocation reliability & auto-refund health
    let imgInvHealth = { succeeded: 0, failed: 0 };
    try {
      imgInvHealth = this.db.prepare(
        "SELECT "
        + "SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END) AS succeeded, "
        + "SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed "
        + "FROM model_invocation_logs WHERE lower(category) = 'image'"
      ).get() || imgInvHealth;
    } catch (_) {}

    const thirtyDaysAgoIso = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const refundAgg = this.db.prepare(
      "SELECT "
      + "COALESCE(SUM(CASE WHEN delta < 0 AND action_type NOT IN ('pool_migration', 'group_transfer_in', 'group_transfer_out') THEN ABS(delta) ELSE 0 END), 0) AS debit_credits, "
      + "COALESCE(SUM(CASE WHEN delta > 0 AND action_type IN ('refund', 'token_settle_refund') THEN delta ELSE 0 END), 0) AS refund_credits, "
      + "SUM(CASE WHEN delta > 0 AND action_type IN ('refund', 'token_settle_refund') THEN 1 ELSE 0 END) AS refund_count "
      + "FROM credit_ledger WHERE created_at >= ?"
    ).get(thirtyDaysAgoIso) || {};

    let avgInferenceMs = null;
    try {
      const invStat = this.db.prepare(
        "SELECT AVG(duration_ms) AS avg_ms FROM model_invocation_logs WHERE duration_ms IS NOT NULL AND created_at >= ?"
      ).get(since24hIso);
      if (invStat && invStat.avg_ms !== null && Number.isFinite(Number(invStat.avg_ms))) {
        avgInferenceMs = Math.round(Number(invStat.avg_ms));
      }
    } catch (_) {
      avgInferenceMs = null;
    }

    let channelSummary = { image_active: 0, image_total: 0, kimi_active: 0, kimi_total: 0 };
    try {
      const chRows = this.db.prepare(
        "SELECT kind, COUNT(*) AS total_cnt, SUM(CASE WHEN is_active = 1 THEN 1 ELSE 0 END) AS active_cnt FROM upstream_channels GROUP BY kind"
      ).all();
      for (const ch of chRows) {
        if (String(ch.kind) === "image") {
          channelSummary.image_total = Number(ch.total_cnt || 0);
          channelSummary.image_active = Number(ch.active_cnt || 0);
        } else if (String(ch.kind) === "kimi") {
          channelSummary.kimi_total = Number(ch.total_cnt || 0);
          channelSummary.kimi_active = Number(ch.active_cnt || 0);
        }
      }
    } catch (_) {}

    let journalMode = "wal";
    let dbSizeMb = 0;
    let walSizeMb = 0;
    try {
      const jm = this.db.prepare("PRAGMA journal_mode").get();
      if (jm && jm.journal_mode) journalMode = String(jm.journal_mode);
      const dbPath = this.db.name ? String(this.db.name) : "";
      if (dbPath && dbPath !== ":memory:" && fs.existsSync(dbPath)) {
        dbSizeMb = Number((fs.statSync(dbPath).size / (1024 * 1024)).toFixed(2));
        if (fs.existsSync(dbPath + "-wal")) {
          walSizeMb = Number((fs.statSync(dbPath + "-wal").size / (1024 * 1024)).toFixed(2));
        }
      }
    } catch (_) {}

    const imgSucc = Number(imgInvHealth.succeeded || 0);
    const imgFail = Number(imgInvHealth.failed || 0);
    const totalImgDone = imgSucc + imgFail;
    const imageFailureRatePct = totalImgDone > 0 ? Number(((imgFail / totalImgDone) * 100).toFixed(2)) : 0;
    const debitCredits30d = Number(refundAgg.debit_credits || 0);
    const refundCredits30d = Number(refundAgg.refund_credits || 0);
    const autoRefundRatePct = debitCredits30d > 0 ? Number(((refundCredits30d / debitCredits30d) * 100).toFixed(2)) : 0;

    return {
      generated_at: nowIso,
      window_days: is24h ? 1 : dateList.length,
      granularity: is24h ? "hour" : "day",
      kpis: {
        total_users: Number(userStats.total_users || 0),
        active_users: Number(userStats.active_users || 0),
        admin_users: Number(userStats.admin_users || 0),
        active_devices: Number(deviceStats.active_devices || 0),
        total_products: Number(productStats.total_products || 0),
        collected_today: Number(productsTodayRow.cnt || 0),
        canvas_boards: Number(canvasStats.canvas_boards || 0),
        dev3d_schemes: Number(canvasStats.dev3d_schemes || 0),
        dev3d_parts: Number(canvasStats.dev3d_parts || 0),
        ali1688_shops_total: Number(aliShopStats.total || 0),
        ali1688_shops_online: Number(aliShopStats.online || 0),
        ali1688_shops_warn: Number(aliShopStats.warn || 0),
        ali1688_companies_total: aliJobStats.companies_total,
        ali1688_scrape_active: aliJobStats.scrape_active,
        ali1688_publish_active: aliJobStats.publish_active,
        active_api_tokens: Number(tokenStats.active_tokens || 0),
        total_api_tokens: Number(tokenStats.total_tokens || 0),
        mcp_calls_24h: mcpStats24h.calls_24h,
        mcp_blocked_24h: mcpStats24h.blocked_24h,
        image_calls_today: Number(todayInv.image_today || 0),
        copy_calls_today: Number(todayInv.copy_today || 0),
        credits_spent_today: Number(todaySpentRow.spent || 0),
        total_credits_balance: Number(creditStats.total_credits_balance || 0),
        total_ai_tasks: Number(canvasStats.total_ai_tasks || 0),
        running_ai_tasks: Number(canvasStats.running_ai_tasks || 0),
        total_images: Number(imageStats.total_images || 0),
        storage_used_mb: Number((Number(imageStats.total_bytes || 0) / (1024 * 1024)).toFixed(2))
      },
      funnel: {
        saved_products: Number(productStats.total_products || 0),
        canvas_boards: Number(canvasStats.canvas_boards || 0),
        ai_succeeded_images: imgSucc,
        ali1688_publish_tasks: aliJobStats.publish_total,
        ai_succeeded_tasks: imgSucc,
        ai_failed_tasks: imgFail,
        image_failure_rate_pct: imageFailureRatePct,
        auto_refund_count_30d: Number(refundAgg.refund_count || 0),
        auto_refund_credits_30d: refundCredits30d,
        auto_refund_rate_pct: autoRefundRatePct,
        avg_inference_ms_24h: avgInferenceMs
      },
      modules: {
        image_gen: winImageGen,
        copy_vlm: winCopyVlm,
        canvas_boards: winCanvasBoards,
        products_added: winProductsAdded,
        ali1688_scrapes: winAliScrapes,
        ali1688_publishes: winAliPublishes,
        dev3d_tasks: winDev3dTasks,
        mcp_calls: winMcpCalls,
        credits_spent: winCreditsSpent
      },
      engineering: {
        journal_mode: journalMode,
        db_size_mb: dbSizeMb,
        wal_size_mb: walSizeMb,
        channels: channelSummary
      },
      traffic_security: trafficSummary ? {
        total_requests_1h: trafficSummary.total_requests,
        auth_fail_1h: trafficSummary.status_counts["401"] || 0,
        forbidden_1h: trafficSummary.status_counts["403"] || 0,
        scan_404_1h: trafficSummary.status_counts["404"] || 0,
        high_risk_ips: (trafficSummary.suspicious_ips || []).filter((ip) => ip.risk_level === "high").length
      } : null,
      plan_distribution: {
        trial: Number(subStats.active_trial || 0),
        basic: Number(subStats.active_basic || 0),
        pro: Number(subStats.active_pro || 0),
        expired: Number(subStats.expired_tenants || 0),
        suspended: Number(subStats.suspended_tenants || 0),
        expiring_soon: Number(subStats.expiring_soon || 0)
      },
      trends: trends,
      expiring_soon_list: expiringList,
      top_tenants_today: topTenantsToday
    };
  }

  /** Cross-tenant 1688 shop fleet, competitor scrape jobs, and multi-shop publish tasks (strictly omitting secrets). */
  getAli1688FleetOverview() {
    const tenantUserMap = this._buildTenantUsernameMap();
    let shops = [];
    let scrapeJobs = [];
    let publishTasks = [];
    let companiesTotal = 0;
    let trafficSnapshotsTotal = 0;

    try {
      const rawShops = this.db.prepare(
        "SELECT id, tenant_id, shop_key, name, port, login_status, login_username, last_checked_at, created_at, updated_at "
        + "FROM ali1688_shops ORDER BY datetime(updated_at) DESC, id DESC LIMIT 120"
      ).all();
      const shopNameMap = new Map();
      shops = rawShops.map((s) => {
        shopNameMap.set(Number(s.id), String(s.name || s.shop_key || ("店铺 #" + s.id)));
        return {
          id: Number(s.id),
          tenant_id: Number(s.tenant_id),
          username: tenantUserMap.get(Number(s.tenant_id)) || ("租户 #" + s.tenant_id),
          shop_key: String(s.shop_key || ""),
          name: String(s.name || ""),
          port: Number(s.port || 0),
          login_status: String(s.login_status || "unknown"),
          login_username: String(s.login_username || ""),
          last_checked_at: s.last_checked_at || null,
          created_at: s.created_at || null,
          updated_at: s.updated_at || null
        };
      });

      const rawScrapes = this.db.prepare(
        "SELECT id, tenant_id, shop_id, target_url, status, error_code, error_message, created_at, updated_at "
        + "FROM ali1688_scrape_jobs ORDER BY datetime(created_at) DESC, id DESC LIMIT 40"
      ).all();
      scrapeJobs = rawScrapes.map((j) => ({
        id: Number(j.id),
        tenant_id: Number(j.tenant_id),
        username: tenantUserMap.get(Number(j.tenant_id)) || ("租户 #" + j.tenant_id),
        shop_id: j.shop_id ? Number(j.shop_id) : null,
        shop_name: j.shop_id ? (shopNameMap.get(Number(j.shop_id)) || ("店铺 #" + j.shop_id)) : "未指定店铺",
        target_url: String(j.target_url || ""),
        status: String(j.status || "queued"),
        error_code: j.error_code ? String(j.error_code) : null,
        error_message: j.error_message ? String(j.error_message) : null,
        created_at: j.created_at || null,
        updated_at: j.updated_at || null
      }));

      const rawPubs = this.db.prepare(
        "SELECT id, tenant_id, batch_id, shop_id, product_name, mode, status, stage, offer_id, draft_id, error_code, error_message, created_at, updated_at "
        + "FROM ali1688_publish_tasks ORDER BY datetime(created_at) DESC, id DESC LIMIT 40"
      ).all();
      publishTasks = rawPubs.map((t) => ({
        id: Number(t.id),
        tenant_id: Number(t.tenant_id),
        username: tenantUserMap.get(Number(t.tenant_id)) || ("租户 #" + t.tenant_id),
        batch_id: String(t.batch_id || ""),
        shop_id: t.shop_id ? Number(t.shop_id) : null,
        shop_name: t.shop_id ? (shopNameMap.get(Number(t.shop_id)) || ("店铺 #" + t.shop_id)) : "未指定店铺",
        product_name: String(t.product_name || ""),
        mode: String(t.mode || "draft"),
        status: String(t.status || "queued"),
        stage: String(t.stage || ""),
        offer_id: t.offer_id ? String(t.offer_id) : null,
        draft_id: t.draft_id ? String(t.draft_id) : null,
        error_code: t.error_code ? String(t.error_code) : null,
        error_message: t.error_message ? String(t.error_message) : null,
        created_at: t.created_at || null,
        updated_at: t.updated_at || null
      }));

      companiesTotal = Number(this.db.prepare("SELECT COUNT(*) AS cnt FROM ali1688_companies").get()?.cnt || 0);
      trafficSnapshotsTotal = Number(this.db.prepare("SELECT COUNT(*) AS cnt FROM ali1688_traffic_snapshots").get()?.cnt || 0);
    } catch (_) {}

    const onlineStatuses = new Set(["logged_in", "online", "ready"]);
    const warnStatuses = new Set(["verification_required", "expired", "error"]);
    const shopsOnline = shops.filter((s) => onlineStatuses.has(s.login_status.toLowerCase())).length;
    const shopsWarn = shops.filter((s) => warnStatuses.has(s.login_status.toLowerCase())).length;

    return {
      generated_at: new Date().toISOString(),
      summary: {
        shops_total: shops.length,
        shops_online: shopsOnline,
        shops_warn: shopsWarn,
        shops_offline: Math.max(0, shops.length - shopsOnline - shopsWarn),
        companies_total: companiesTotal,
        traffic_snapshots_total: trafficSnapshotsTotal,
        scrape_total: scrapeJobs.length,
        scrape_running: scrapeJobs.filter((j) => j.status === "queued" || j.status === "running").length,
        scrape_failed: scrapeJobs.filter((j) => j.status === "failed").length,
        publish_total: publishTasks.length,
        publish_running: publishTasks.filter((t) => t.status === "queued" || t.status === "running").length,
        publish_succeeded: publishTasks.filter((t) => t.status === "succeeded" || t.status === "published" || t.status === "draft_saved").length,
        publish_failed: publishTasks.filter((t) => t.status === "failed").length
      },
      shops,
      scrape_jobs: scrapeJobs,
      publish_tasks: publishTasks
    };
  }

  /** Global MCP & Agent governance overview: capabilities, resources, downstream providers, scoped tokens, and invocation audits. */
  getMcpGovernanceOverview(runtime) {
    const opts = runtime && typeof runtime === "object" ? runtime : {};
    const capabilityRegistry = opts.capabilityRegistry || null;
    const mcpClientHub = opts.mcpClientHub || null;
    const nowIso = new Date().toISOString();
    const since24hIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const tenantUserMap = this._buildTenantUsernameMap();

    const capabilities = capabilityRegistry && typeof capabilityRegistry.list === "function"
      ? capabilityRegistry.list().map((cap) => ({
          name: cap.name,
          mcp_name: cap.mcpName,
          module: cap.module,
          title: cap.title,
          description: cap.description,
          scope: cap.scope,
          risk: cap.risk,
          idempotent: Boolean(cap.idempotent)
        }))
      : [];

    const resources = capabilityRegistry && typeof capabilityRegistry.listResources === "function"
      ? capabilityRegistry.listResources().map((res) => ({
          uri: res.uri,
          module: res.module || "core",
          name: res.name,
          description: res.description,
          mime_type: res.mimeType || "application/json"
        }))
      : [];

    const downstreamProviders = mcpClientHub && typeof mcpClientHub.listProviders === "function"
      ? mcpClientHub.listProviders()
      : [];

    const riskCounts = { read: 0, write: 0, paid: 0, external_action: 0 };
    for (const c of capabilities) {
      if (Object.prototype.hasOwnProperty.call(riskCounts, c.risk)) {
        riskCounts[c.risk] += 1;
      }
    }

    let tokens = [];
    try {
      const rawTokens = this.db.prepare(
        "SELECT tk.id, tk.tenant_id, tk.user_id, tk.name, tk.key_prefix, tk.scopes_json, "
        + "tk.max_credits, tk.used_credits, tk.expires_at, tk.is_active, tk.last_used_at, tk.created_at, "
        + "u.username "
        + "FROM api_tokens tk LEFT JOIN users u ON u.id = tk.user_id "
        + "ORDER BY tk.is_active DESC, datetime(COALESCE(tk.last_used_at, tk.created_at)) DESC, tk.id DESC LIMIT 120"
      ).all();
      tokens = rawTokens.map((t) => {
        const expired = Boolean(t.expires_at && Date.parse(String(t.expires_at)) <= Date.now());
        return {
          id: Number(t.id),
          tenant_id: Number(t.tenant_id),
          user_id: Number(t.user_id),
          username: String(t.username || tenantUserMap.get(Number(t.tenant_id)) || ("租户 #" + t.tenant_id)),
          name: String(t.name || ""),
          key_prefix: String(t.key_prefix || ""),
          scopes: normalizeScopes(t.scopes_json, ["*"]),
          max_credits: t.max_credits !== null && t.max_credits !== undefined ? Number(t.max_credits) : null,
          used_credits: Number(t.used_credits || 0),
          expires_at: t.expires_at || null,
          is_active: Number(t.is_active) === 1 && !expired,
          is_revoked: Number(t.is_active) !== 1,
          is_expired: expired,
          last_used_at: t.last_used_at || null,
          created_at: t.created_at || null
        };
      });
    } catch (_) {}

    let recentCalls = [];
    let calls24h = 0;
    let blocked24h = 0;
    let errors24h = 0;
    try {
      const rows = this.db.prepare(
        "SELECT al.id, al.tenant_id, al.user_id, al.resource, al.meta_json, al.ip, al.created_at, u.username "
        + "FROM audit_logs al LEFT JOIN users u ON u.id = al.user_id "
        + "WHERE al.action = 'mcp_tool_call' ORDER BY al.id DESC LIMIT 80"
      ).all();
      recentCalls = rows.map((r) => {
        const meta = safeJsonParse(r.meta_json, {});
        const outcome = String(meta.outcome || "ok");
        return {
          id: Number(r.id),
          created_at: r.created_at || null,
          tenant_id: r.tenant_id ? Number(r.tenant_id) : null,
          user_id: r.user_id ? Number(r.user_id) : null,
          username: String(r.username || (r.tenant_id ? tenantUserMap.get(Number(r.tenant_id)) : "") || "—"),
          tool: String(r.resource || ""),
          module: String(meta.module || "core"),
          risk: String(meta.risk || "read"),
          actor_type: String(meta.actor_type || "mcp"),
          api_token_id: meta.api_token_id ? Number(meta.api_token_id) : null,
          outcome,
          error_code: meta.error_code ? String(meta.error_code) : null,
          duration_ms: meta.duration_ms !== undefined && meta.duration_ms !== null ? Number(meta.duration_ms) : null,
          ip: r.ip || null
        };
      });

      const rows24h = this.db.prepare(
        "SELECT meta_json FROM audit_logs WHERE action = 'mcp_tool_call' AND created_at >= ?"
      ).all(since24hIso);
      calls24h = rows24h.length;
      for (const r of rows24h) {
        const meta = safeJsonParse(r.meta_json, {});
        if (meta.outcome === "blocked") blocked24h += 1;
        else if (meta.outcome === "error") errors24h += 1;
      }
    } catch (_) {}

    return {
      generated_at: nowIso,
      summary: {
        tools_total: capabilities.length,
        resources_total: resources.length,
        downstream_total: downstreamProviders.length,
        tokens_total: tokens.length,
        tokens_active: tokens.filter((t) => t.is_active).length,
        calls_24h: calls24h,
        blocked_24h: blocked24h,
        errors_24h: errors24h,
        risk_counts: riskCounts
      },
      capabilities,
      resources,
      downstream_providers: downstreamProviders,
      tokens,
      recent_calls: recentCalls
    };
  }

  /** Emergency admin revocation for any tenant API / MCP token, immediately terminating active access & SSE streams. */
  adminRevokeApiToken(tokenId, adminUserId) {
    const tid = Number(tokenId);
    if (!Number.isInteger(tid) || tid <= 0) {
      throw authError("无效的令牌 ID。", 400, "INVALID_TOKEN_ID");
    }
    const existing = this.db.prepare(
      "SELECT id, tenant_id, user_id, name, key_prefix, is_active FROM api_tokens WHERE id = ?"
    ).get(tid);
    if (!existing) {
      throw authError("目标授权令牌不存在。", 404, "TOKEN_NOT_FOUND");
    }
    if (Number(existing.is_active) !== 0) {
      this.db.prepare("UPDATE api_tokens SET is_active = 0 WHERE id = ?").run(tid);
    }
    if (this.authService && typeof this.authService.notifySessionRevoked === "function") {
      this.authService.notifySessionRevoked({
        tenantId: Number(existing.tenant_id),
        apiTokenId: tid
      });
    }
    if (this.authService && typeof this.authService.writeAuditLog === "function") {
      this.authService.writeAuditLog({
        tenantId: Number(existing.tenant_id),
        userId: adminUserId || null,
        action: "admin_api_token_revoked",
        resource: "api_token:" + tid,
        meta: { token_name: existing.name, key_prefix: existing.key_prefix }
      });
    }
    return {
      id: tid,
      tenant_id: Number(existing.tenant_id),
      name: String(existing.name || ""),
      key_prefix: String(existing.key_prefix || ""),
      is_active: false
    };
  }

  /** Update a subscription plan's limits & feature matrix live in SQLite. */
  updatePlan(code, patch) {
    const cleanCode = String(code || "").trim();
    const existing = this.db.prepare("SELECT * FROM plans WHERE code = ?").get(cleanCode);
    if (!existing) {
      const err = new Error("套餐不存在：" + cleanCode);
      err.statusCode = 404;
      err.code = "PLAN_NOT_FOUND";
      throw err;
    }
    const currFeatures = safeJsonParse(existing.features_json, {});
    const nextFeatures = patch.features && typeof patch.features === "object"
      ? Object.assign({}, currFeatures, patch.features)
      : currFeatures;
    const nextName = patch.name ? String(patch.name).trim() : existing.name;
    // Platform enforces strict single-place login per account (max_devices = 1, KICK_OLDEST).
    const maxDevices = 1;
    const devicePolicy = "KICK_OLDEST";
    const dailyScoreLimit = patch.daily_score_limit !== undefined ? Math.max(0, Number(patch.daily_score_limit)) : Number(existing.daily_score_limit);
    const dailyCollectLimit = patch.daily_collect_limit !== undefined ? Math.max(0, Number(patch.daily_collect_limit)) : Number(existing.daily_collect_limit);
    const rpmLimit = patch.rpm_limit !== undefined ? Math.max(0, Math.floor(Number(patch.rpm_limit))) : Number(existing.rpm_limit !== undefined ? existing.rpm_limit : 120);
    const maxSubAccounts = patch.max_sub_accounts !== undefined
      ? Math.max(0, Math.floor(Number(patch.max_sub_accounts)))
      : Number(existing.max_sub_accounts !== undefined ? existing.max_sub_accounts : 0);
    const monthlyCreditsGrant = patch.monthly_credits_grant !== undefined
      ? Math.max(0, Math.floor(Number(patch.monthly_credits_grant)))
      : Number(existing.monthly_credits_grant || 0);
    const priceYuan = patch.price_yuan !== undefined && patch.price_yuan !== ""
      ? Math.max(0, Math.floor(Number(patch.price_yuan)))
      : Number(existing.price_yuan || 0);

    let nextPlatformScoringJson = existing.platform_scoring_json || null;
    if (patch.platform_scoring && typeof patch.platform_scoring === "object") {
      const currPs = normalizePlanPlatformScoring(safeJsonParse(existing.platform_scoring_json, {}), nextFeatures);
      const nextPs = {};
      for (const key of PLATFORM_SCORING_KEYS) {
        const incoming = patch.platform_scoring[key];
        const prevEntry = currPs[key] || {};
        nextPs[key] = {
          enabled: incoming && typeof incoming === "object" && incoming.enabled !== undefined
            ? Boolean(incoming.enabled)
            : Boolean(prevEntry.enabled),
          model_id: null,
          threshold: null
        };
      }
      nextPlatformScoringJson = JSON.stringify(normalizePlanPlatformScoring(nextPs, nextFeatures));
    }

    this.db.prepare(
      "UPDATE plans SET name = ?, max_devices = ?, device_policy = ?, daily_score_limit = ?, daily_collect_limit = ?, rpm_limit = ?, max_sub_accounts = ?, monthly_credits_grant = ?, price_yuan = ?, features_json = ?, platform_scoring_json = ? WHERE code = ?"
    ).run(nextName, maxDevices, devicePolicy, dailyScoreLimit, dailyCollectLimit, rpmLimit, maxSubAccounts, monthlyCreditsGrant, priceYuan, JSON.stringify(nextFeatures), nextPlatformScoringJson, cleanCode);

    // Keep registration.initial_credits aligned whenever the trial plan's gift credits are edited.
    if (cleanCode === "trial" && patch.monthly_credits_grant !== undefined && this.authService && typeof this.authService.updateRegistrationSettings === "function") {
      const regCurr = typeof this.authService.getRegistrationSettings === "function"
        ? this.authService.getRegistrationSettings()
        : null;
      if (!regCurr || Number(regCurr.initial_credits) !== monthlyCreditsGrant) {
        const regRow = this.db.prepare("SELECT value_json FROM system_settings WHERE key = 'registration'").get();
        const regParsed = regRow ? safeJsonParse(regRow.value_json, {}) : { enabled: false, default_plan_code: "trial", valid_days: 7 };
        regParsed.initial_credits = monthlyCreditsGrant;
        this.db.prepare(
          "INSERT INTO system_settings (key, value_json, updated_at) VALUES ('registration', ?, ?) "
          + "ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at"
        ).run(JSON.stringify(regParsed), new Date().toISOString());
      }
    }

    return this.authService.listPlans().find((p) => p.code === cleanCode);
  }

  /** List devices for one user/tenant and allow admin forced revocation. */
  listDevicesByUser(userId) {
    return this.db.prepare(
      "SELECT id, user_id, tenant_id, device_fingerprint, device_name, client_type, last_ip, last_seen_at, revoked_at, created_at "
      + "FROM user_devices WHERE user_id = ? ORDER BY revoked_at IS NOT NULL ASC, datetime(last_seen_at) DESC"
    ).all(Number(userId));
  }

  /** Force-revoke one specific device slot from Admin Portal. */
  adminRevokeDevice(deviceId) {
    const dev = this.db.prepare("SELECT id, user_id FROM user_devices WHERE id = ?").get(Number(deviceId));
    if (!dev) {
      const err = new Error("设备记录不存在。");
      err.statusCode = 404;
      err.code = "DEVICE_NOT_FOUND";
      throw err;
    }
    return this.authService.revokeDevice(Number(dev.user_id), Number(dev.id));
  }

  /** List recent audit events for security/operations review. */
  listAuditLogs(limit) {
    return this.queryAuditLogs({ limit: limit }).logs;
  }

  /** Query audit events with optional filters, pagination, and available action catalog. */
  queryAuditLogs(options) {
    const opts = options && typeof options === "object" ? options : {};
    const cap = Math.max(10, Math.min(500, Number(opts.limit || 80)));
    const offset = Math.max(0, Math.floor(Number(opts.offset || 0)));
    const where = [];
    const params = [];

    if (opts.username && String(opts.username).trim()) {
      const uq = "%" + String(opts.username).trim().toLowerCase() + "%";
      where.push("(LOWER(COALESCE(u.username, '')) LIKE ? OR LOWER(COALESCE(a.resource, '')) LIKE ?)");
      params.push(uq, uq);
    }
    if (opts.action && String(opts.action).trim()) {
      where.push("a.action = ?");
      params.push(String(opts.action).trim());
    }
    const category = String(opts.category || "").trim().toLowerCase();
    if (category === "admin") {
      where.push("(a.action LIKE 'admin_%' OR a.action IN ('billing_rates_updated', 'registration_settings_updated', 'announcement_updated', 'endpoints_updated', 'tenant_models_updated', 'grant_all_public_models'))");
    } else if (category === "security") {
      where.push("a.action IN ('login_failed', 'login_role_denied', 'refresh_token_reuse_detected', 'admin_block_ip', 'admin_unblock_ip', 'admin_unlock_account', 'admin_update_security_policy', 'admin_revoke_device')");
    } else if (category === "auth") {
      where.push("a.action IN ('login_success', 'login_failed', 'login_role_denied', 'refresh_token_reuse_detected', 'client_self_registered')");
    }
    if (opts.ip && String(opts.ip).trim()) {
      where.push("COALESCE(a.ip, '') LIKE ?");
      params.push("%" + String(opts.ip).trim() + "%");
    }
    const auditRange = resolveDateRange({
      date: opts.date,
      date_from: opts.date_from,
      date_to: opts.date_to,
      start_at: opts.start_at,
      end_at: opts.end_at
    }, null);
    if (auditRange.startIso) {
      where.push("a.created_at >= ?");
      params.push(auditRange.startIso);
    }
    if (auditRange.endIso) {
      where.push("a.created_at < ?");
      params.push(auditRange.endIso);
    }
    if (opts.q && String(opts.q).trim()) {
      const kw = "%" + String(opts.q).trim().toLowerCase() + "%";
      where.push(
        "(LOWER(COALESCE(u.username, '')) LIKE ? OR LOWER(COALESCE(a.action, '')) LIKE ? "
        + "OR LOWER(COALESCE(a.resource, '')) LIKE ? OR LOWER(COALESCE(a.request_method, '')) LIKE ? "
        + "OR LOWER(COALESCE(a.request_url, '')) LIKE ? OR LOWER(COALESCE(a.meta_json, '')) LIKE ? "
        + "OR LOWER(COALESCE(a.request_json, '')) LIKE ? OR LOWER(COALESCE(a.response_json, '')) LIKE ? "
        + "OR LOWER(COALESCE(a.ip, '')) LIKE ?)"
      );
      params.push(kw, kw, kw, kw, kw, kw, kw, kw, kw);
    }

    const whereSql = where.length ? ("WHERE " + where.join(" AND ")) : "";
    const countRow = this.db.prepare(
      "SELECT COUNT(*) AS total FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id " + whereSql
    ).get(...params);

    const rows = this.db.prepare(
      "SELECT a.id, a.tenant_id, a.user_id, u.username, a.action, a.resource, a.meta_json, a.ip, "
      + "a.request_method, a.request_url, a.request_json, a.response_json, a.created_at "
      + "FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id "
      + whereSql + " "
      + "ORDER BY a.id DESC LIMIT ? OFFSET ?"
    ).all(...params, cap, offset);

    const actions = this.db.prepare(
      "SELECT DISTINCT action FROM audit_logs ORDER BY action ASC"
    ).all().map((r) => String(r.action || "")).filter(Boolean);

    return {
      total: Number(countRow && countRow.total || 0),
      limit: cap,
      offset: offset,
      available_actions: actions,
      logs: rows.map((row) => ({
        id: Number(row.id),
        tenant_id: row.tenant_id,
        user_id: row.user_id,
        username: row.username || "",
        action: row.action,
        resource: row.resource || "",
        request_method: row.request_method || "",
        request_url: row.request_url || "",
        req: safeJsonParse(row.request_json, {}),
        resp: safeJsonParse(row.response_json, {}),
        meta: safeJsonParse(row.meta_json, {}),
        ip: row.ip || "",
        created_at: row.created_at
      }))
    };
  }

  /** Parse one saved timestamp candidate safely into epoch milliseconds. */
  parseSavedTimestampMs(raw) {
    if (!raw) return NaN;
    const text = String(raw).trim();
    if (!text) return NaN;
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(text)) {
      return Date.parse(text.replace(" ", "T") + "Z");
    }
    return Date.parse(text);
  }

  /** Resolve exact save ISO timestamp and UTC+8 YYYY-MM-DD calendar date for one product row. */
  resolveProductSaveTiming(row, payload) {
    const source = payload && payload.source_data && typeof payload.source_data === "object" ? payload.source_data : {};
    const collected = payload && payload.collected_json && typeof payload.collected_json === "object" ? payload.collected_json : {};
    const candidates = [
      payload && payload.saved_at,
      source.collectedAt,
      source.capturedAt,
      row && row.created_at,
      payload && payload.collected_at,
      collected.collected_at,
      row && row.updated_at
    ];
    for (let index = 0; index < candidates.length; index += 1) {
      const ms = this.parseSavedTimestampMs(candidates[index]);
      if (Number.isFinite(ms)) {
        return {
          saved_at: new Date(ms).toISOString(),
          saved_date: getQuotaDateString(ms)
        };
      }
    }
    const nowMs = Date.now();
    return {
      saved_at: new Date(nowMs).toISOString(),
      saved_date: getQuotaDateString(nowMs)
    };
  }

  /** Load all persisted tenant products joined with their primary user owner for admin inspection. */
  loadSavedProductEntries(filters) {
    return Array.from(this.iterateSavedProductEntries(filters));
  }

  /** Decode one product at a time for paged inspection and bounded-memory exports. */
  *iterateSavedProductEntries(filters) {
    const opts = filters && typeof filters === "object" ? filters : {};
    const filter = this.savedRepository.filter(opts);
    const whereSql = filter.sql, params = filter.params;
    const rows = this.db.prepare(
      "SELECT p.id, p.tenant_id, p.platform, p.platform_id, p.product_id, p.temu_main_id, p.payload_json, p.version, p.created_at, p.updated_at, "
      + "t.name AS tenant_name, t.parent_tenant_id, u.id AS user_id, u.username, u.role, u.account_class, pu.username AS owner_username, "
      + "pl.code AS plan_code, pl.name AS plan_name "
      + "FROM products p "
      + "JOIN tenants t ON t.id = p.tenant_id "
      + "LEFT JOIN users u ON u.id = (SELECT u2.id FROM users u2 WHERE u2.tenant_id = p.tenant_id ORDER BY u2.id ASC LIMIT 1) "
      + "LEFT JOIN users pu ON pu.id = u.parent_user_id "
      + "LEFT JOIN subscriptions s ON s.tenant_id = COALESCE(t.parent_tenant_id, t.id) "
      + "LEFT JOIN plans pl ON pl.id = s.plan_id "
      + whereSql + " "
      + "ORDER BY "+savedTimeSql()+" DESC, p.id DESC"
      + (opts.limit ? " LIMIT ? OFFSET ?" : "")
    ).iterate(...params, ...(opts.limit ? [opts.limit, opts.offset || 0] : []));

    for (const row of rows) {
      const payload = safeJsonParse(row.payload_json, {});
      const timing = this.resolveProductSaveTiming(row, payload);
      const exportRecord = this.viewModels
        ? this.viewModels.buildExportRecord(payload)
        : payload;
      const previewRaw = payload.main_image_url || exportRecord.main_image_url || "";
      const previewUrl = this.images && typeof this.images.resignValue === "function"
        ? this.images.resignValue(previewRaw, Number(row.tenant_id))
        : previewRaw;
      const rowClass = row.role === "admin"
        ? "admin"
        : (row.parent_tenant_id || row.account_class === "sub" || row.role === "member" ? "sub" : "main");
      const item = {
        id: Number(row.id),
        tenant_id: Number(row.tenant_id),
        user_id: row.user_id ? Number(row.user_id) : null,
        username: row.username || row.tenant_name || ("tenant-" + row.tenant_id),
        class: rowClass,
        account_class: rowClass,
        is_sub_account: rowClass === "sub",
        owner_username: row.owner_username || "",
        tenant_name: row.tenant_name || "",
        plan_code: row.plan_code || "",
        plan_name: row.plan_name || "",
        platform: String(exportRecord.platform || row.platform || ""),
        platform_id: String(exportRecord.platform_id || row.platform_id || ""),
        main_id: exportRecord.main_id !== undefined && exportRecord.main_id !== "" ? exportRecord.main_id : (row.temu_main_id || ""),
        product_id: String(exportRecord.product_id || row.product_id || ""),
        product_name: String(exportRecord.product_name || payload.product_name || "未命名商品"),
        product_category: String(exportRecord.product_category || ""),
        shop_name: String(exportRecord.shop_name || ""),
        sku_count: Array.isArray(exportRecord.sku) ? exportRecord.sku.length : 0,
        preview_image_url: String(previewUrl || ""),
        main_image_url: String(exportRecord.main_image_url || ""),
        page_url: String(exportRecord.page_url || ""),
        bound_1688_platform_id: String(exportRecord.bound_1688_platform_id || ""),
        linked_temu_platform_id: String(exportRecord.linked_temu_platform_id || ""),
        has_collected_json: Boolean(payload.collected_json && typeof payload.collected_json === "object"),
        version: Number(row.version || exportRecord.version || 1),
        saved_at: timing.saved_at,
        saved_date: timing.saved_date,
        collected_at: String(exportRecord.collected_at || ""),
        export_record: this.images && typeof this.images.resignValue === "function"
          ? this.images.resignValue(exportRecord, Number(row.tenant_id))
          : exportRecord
      };

      yield item;
    }
  }

  /** Return all users' saved products grouped by UTC+8 date for Admin Portal inspection. */
  listSavedProductsByDate(filters) {
    const opts = filters && typeof filters === "object" ? filters : {};
    const allTenantRows = this.db.prepare(
      "SELECT t.id AS tenant_id, t.parent_tenant_id, u.id AS user_id, u.username, u.role, u.account_class, pu.username AS owner_username, "
      + "pl.code AS plan_code, pl.name AS plan_name, "
      + "(SELECT COUNT(*) FROM products pr WHERE pr.tenant_id = t.id) AS total_saved "
      + "FROM tenants t "
      + "LEFT JOIN users u ON u.id = (SELECT u2.id FROM users u2 WHERE u2.tenant_id = t.id ORDER BY u2.id ASC LIMIT 1) "
      + "LEFT JOIN users pu ON pu.id = u.parent_user_id "
      + "LEFT JOIN subscriptions s ON s.tenant_id = COALESCE(t.parent_tenant_id, t.id) "
      + "LEFT JOIN plans pl ON pl.id = s.plan_id "
      + "WHERE t.status != 'deleted' "
      + "ORDER BY total_saved DESC, t.id ASC"
    ).all();

    const meta = this.savedRepository.metadata(opts);
    const filteredEntries = this.loadSavedProductEntries({ ...opts, limit: meta.limit, offset: meta.offset });
    const groupMap = new Map();
    for (let index = 0; index < filteredEntries.length; index += 1) {
      const entry = filteredEntries[index];
      const summaryItem = Object.assign({}, entry);
      delete summaryItem.export_record;
      let group = groupMap.get(entry.saved_date);
      if (!group) {
        group = {
          date: entry.saved_date,
          count: 0,
          users_map: new Map(),
          items: []
        };
        groupMap.set(entry.saved_date, group);
      }
      group.count += 1;
      group.users_map.set(entry.tenant_id, {
        tenant_id: entry.tenant_id,
        username: entry.username,
        class: entry.class,
        owner_username: entry.owner_username || ""
      });
      group.items.push(summaryItem);
    }

    const groups = Array.from(groupMap.values())
      .sort((a, b) => (a.date < b.date ? 1 : -1))
      .map((g) => ({
        date: g.date,
        count: g.count,
        user_count: g.users_map.size,
        users: Array.from(g.users_map.values()),
        items: g.items
      }));

    return {
      total_items: meta.total,
      total_matching_all_dates: meta.allTotal,
      dates_available: meta.dates,
      page: meta.page, limit: meta.limit, total_pages: meta.totalPages,
      date_from: opts.date_from || null, date_to: opts.date_to || null,
      users: allTenantRows.map((r) => {
        const cls = r.role === "admin" ? "admin" : (r.parent_tenant_id || r.account_class === "sub" || r.role === "member" ? "sub" : "main");
        return {
          tenant_id: Number(r.tenant_id),
          user_id: r.user_id ? Number(r.user_id) : null,
          username: r.username || ("tenant-" + r.tenant_id),
          role: r.role || "owner",
          class: cls,
          account_class: cls,
          is_sub_account: cls === "sub",
          owner_username: r.owner_username || "",
          plan_code: r.plan_code || "",
          plan_name: r.plan_name || "",
          total_saved: Number(r.total_saved || 0)
        };
      }),
      groups: groups
    };
  }

  /** Return full canonical JSON detail for one user-saved product. */
  getSavedProductDetail(tenantId, platform, platformId) {
    const cleanPlatform = String(platform || "").toLowerCase();
    const row = this.db.prepare(
      "SELECT p.id, p.tenant_id, p.platform, p.platform_id, p.product_id, p.payload_json, p.version, p.created_at, p.updated_at, "
      + "t.name AS tenant_name, u.username "
      + "FROM products p "
      + "JOIN tenants t ON t.id = p.tenant_id "
      + "LEFT JOIN users u ON u.id = (SELECT u2.id FROM users u2 WHERE u2.tenant_id = p.tenant_id ORDER BY u2.id ASC LIMIT 1) "
      + "WHERE p.tenant_id = ? AND LOWER(p.platform) = ? AND p.platform_id = ?"
    ).get(Number(tenantId), cleanPlatform, String(platformId || ""));
    if (!row) {
      const err = new Error("未找到该用户保存的商品数据。");
      err.statusCode = 404;
      err.code = "SAVED_PRODUCT_NOT_FOUND";
      throw err;
    }
    const payload = safeJsonParse(row.payload_json, {});
    const timing = this.resolveProductSaveTiming(row, payload);
    const exportRecord = this.viewModels
      ? this.viewModels.buildExportRecord(payload)
      : payload;
    const resigned = this.images && typeof this.images.resignValue === "function"
      ? this.images.resignValue(exportRecord, Number(row.tenant_id))
      : exportRecord;
    return {
      tenant_id: Number(row.tenant_id),
      username: row.username || row.tenant_name || ("tenant-" + row.tenant_id),
      saved_at: timing.saved_at,
      saved_date: timing.saved_date,
      version: Number(row.version || 1),
      record: resigned
    };
  }

  /** Export canonical JSON records for matching user/date filters. */
  exportSavedProductsJson(filters, options = {}) {
    const opts = filters && typeof filters === "object" ? filters : {};
    const matched = this.iterateSavedProductEntries({ ...opts, limit:undefined, offset:undefined });
    function *records() { for (const item of matched) yield item.export_record; }
    const targetDate = String(opts.date || "").trim();
    return {
      version: 1,
      exported_at: new Date().toISOString(),
      filter: {
        tenant_id: opts.tenantId ? Number(opts.tenantId) : null,
        date: targetDate || null,
        date_from: opts.date_from || null, date_to: opts.date_to || null,
        platform: opts.platform || null
      },
      count: this.savedRepository.count(opts),
      records: options.stream ? records() : Array.from(records())
    };
  }

  /** Collect every local image relative path referenced by saved products or in-flight AI tasks. */
  _collectProtectedImagePaths(targetTenantId) {
    const protectedByTenant = new Map();
    const mark = (tid, rel) => {
      const cleanRel = String(rel || "").replace(/\\/g, "/").replace(/^\/+/, "");
      if (!cleanRel) return;
      if (!protectedByTenant.has(tid)) protectedByTenant.set(tid, new Set());
      protectedByTenant.get(tid).add(cleanRel);
    };
    const rx = /\/api\/v1\/cache\/image\/(\d+)\/([^\s"'\\?]+)/g;

    const prodSql = targetTenantId
      ? "SELECT tenant_id, payload_json FROM products WHERE tenant_id = ?"
      : "SELECT tenant_id, payload_json FROM products";
    const prodRows = targetTenantId
      ? this.db.prepare(prodSql).all(Number(targetTenantId))
      : this.db.prepare(prodSql).all();
    for (const row of prodRows) {
      const tid = Number(row.tenant_id);
      const raw = String(row.payload_json || "");
      rx.lastIndex = 0;
      let match;
      while ((match = rx.exec(raw)) !== null) {
        if (Number(match[1]) === tid) mark(tid, match[2]);
      }
    }

    const taskSql = targetTenantId
      ? "SELECT tenant_id, payload_json FROM ai_tasks WHERE tenant_id = ? AND status NOT IN ('cancelled', 'failed')"
      : "SELECT tenant_id, payload_json FROM ai_tasks WHERE status NOT IN ('cancelled', 'failed')";
    const taskRows = targetTenantId
      ? this.db.prepare(taskSql).all(Number(targetTenantId))
      : this.db.prepare(taskSql).all();
    for (const row of taskRows) {
      const tid = Number(row.tenant_id);
      const raw = String(row.payload_json || "");
      rx.lastIndex = 0;
      let match;
      while ((match = rx.exec(raw)) !== null) {
        if (Number(match[1]) === tid) mark(tid, match[2]);
      }
    }
    return protectedByTenant;
  }

  /** Scan one tenant's isolated images folder on disk and categorize files by subfolder. */
  _scanTenantImageDirectory(tenantId) {
    const buckets = { products: 0, generated: 0, masks: 0, temp: 0, other: 0 };
    let totalBytes = 0;
    let totalFiles = 0;
    const baseRoot = this.images && this.images.tenantsDirectory
      ? path.join(this.images.tenantsDirectory, String(tenantId), "images")
      : "";
    if (!baseRoot || !fs.existsSync(baseRoot)) {
      return {
        image_root: baseRoot || null,
        disk_bytes: 0,
        disk_mb: 0,
        disk_files: 0,
        buckets_mb: { products: 0, generated: 0, masks: 0, temp: 0, other: 0 },
        temp_bytes: 0
      };
    }

    const walk = (dir) => {
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (_) {
        return;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!entry.isFile()) continue;
        let st;
        try {
          st = fs.statSync(full);
        } catch (_) {
          continue;
        }
        const sz = Number(st.size || 0);
        const rel = path.relative(baseRoot, full).replace(/\\/g, "/");
        totalBytes += sz;
        totalFiles += 1;
        if (rel.startsWith("products/") || rel.startsWith("temu/") || rel.startsWith("tiktok/") || rel.startsWith("shein/") || rel.startsWith("1688/")) {
          buckets.products += sz;
        } else if (rel.startsWith("transfer/generated/")) {
          buckets.generated += sz;
        } else if (rel.startsWith("transfer/masks/")) {
          buckets.masks += sz;
        } else if (rel.startsWith("transfer/temp/")) {
          buckets.temp += sz;
        } else {
          buckets.other += sz;
        }
      }
    };
    walk(baseRoot);
    const toMb = (b) => Number((b / (1024 * 1024)).toFixed(2));
    return {
      image_root: baseRoot,
      disk_bytes: totalBytes,
      disk_mb: toMb(totalBytes),
      disk_files: totalFiles,
      buckets_mb: {
        products: toMb(buckets.products),
        generated: toMb(buckets.generated),
        masks: toMb(buckets.masks),
        temp: toMb(buckets.temp),
        other: toMb(buckets.other)
      },
      temp_bytes: buckets.temp + buckets.masks
    };
  }

  /** Return per-tenant disk usage, storage quotas, image asset counts & reclaimable temp cache summary. */
  getStorageOverview() {
    const tenants = this.db.prepare(
      "SELECT t.id AS tenant_id, t.name AS tenant_name, t.status, t.parent_tenant_id, t.account_type, t.storage_quota_mb, "
      + "u.id AS user_id, u.username, pu.username AS owner_username, "
      + "(SELECT COUNT(*) FROM products pr WHERE pr.tenant_id = t.id) AS products_count, "
      + "(SELECT COUNT(*) FROM image_assets ia WHERE ia.tenant_id = t.id) AS asset_rows_count, "
      + "(SELECT COALESCE(SUM(ia.byte_size), 0) FROM image_assets ia WHERE ia.tenant_id = t.id) AS asset_bytes "
      + "FROM tenants t "
      + "LEFT JOIN users u ON u.id = (SELECT u2.id FROM users u2 WHERE u2.tenant_id = t.id ORDER BY u2.id ASC LIMIT 1) "
      + "LEFT JOIN users pu ON pu.tenant_id = t.parent_tenant_id "
      + "WHERE t.status != 'deleted' "
      + "ORDER BY t.id ASC"
    ).all();

    let totalQuotaMb = 0;
    let totalDiskBytes = 0;
    let totalAssetBytes = 0;
    let totalTempBytes = 0;
    let totalFiles = 0;

    const items = tenants.map((row) => {
      const tid = Number(row.tenant_id);
      const disk = this._scanTenantImageDirectory(tid);
      const dbBytes = Number(row.asset_bytes || 0);
      const effectiveBytes = Math.max(disk.disk_bytes, dbBytes);
      const quotaMb = Math.max(64, Number(row.storage_quota_mb || 2048));
      const usedMb = Number((effectiveBytes / (1024 * 1024)).toFixed(2));
      const utilizationPct = Number(Math.min(999, (usedMb / quotaMb) * 100).toFixed(1));

      totalQuotaMb += quotaMb;
      totalDiskBytes += effectiveBytes;
      totalAssetBytes += dbBytes;
      totalTempBytes += disk.temp_bytes;
      totalFiles += disk.disk_files;

      return {
        tenant_id: tid,
        user_id: row.user_id ? Number(row.user_id) : null,
        username: row.username || ("tenant-" + tid),
        tenant_name: row.tenant_name || "",
        account_type: row.account_type || (row.parent_tenant_id ? "sub" : "main"),
        parent_tenant_id: row.parent_tenant_id ? Number(row.parent_tenant_id) : null,
        owner_username: row.owner_username || "",
        status: row.status,
        products_count: Number(row.products_count || 0),
        asset_rows_count: Number(row.asset_rows_count || 0),
        storage_quota_mb: quotaMb,
        used_bytes: effectiveBytes,
        used_mb: usedMb,
        disk_mb: disk.disk_mb,
        db_asset_mb: Number((dbBytes / (1024 * 1024)).toFixed(2)),
        temp_reclaimable_mb: Number((disk.temp_bytes / (1024 * 1024)).toFixed(2)),
        disk_files: disk.disk_files,
        utilization_pct: utilizationPct,
        buckets_mb: disk.buckets_mb
      };
    }).sort((a, b) => b.used_bytes - a.used_bytes || a.tenant_id - b.tenant_id);

    return {
      tenants_root: this.images && this.images.tenantsDirectory ? this.images.tenantsDirectory : null,
      summary: {
        tenant_count: items.length,
        total_quota_mb: totalQuotaMb,
        total_used_mb: Number((totalDiskBytes / (1024 * 1024)).toFixed(2)),
        total_db_asset_mb: Number((totalAssetBytes / (1024 * 1024)).toFixed(2)),
        reclaimable_temp_mb: Number((totalTempBytes / (1024 * 1024)).toFixed(2)),
        total_disk_files: totalFiles
      },
      tenants: items
    };
  }

  /** Update one tenant's storage_quota_mb limit safely with audit logging. */
  updateTenantStorageQuota(tenantId, quotaMb, adminUserId) {
    const tid = Number(tenantId);
    const quota = Math.floor(Number(quotaMb));
    if (!Number.isFinite(quota) || quota < 64 || quota > 102400) {
      const err = new Error("存储配额须在 64 MB ~ 102400 MB (100 GB) 之间。");
      err.statusCode = 400;
      err.code = "INVALID_STORAGE_QUOTA";
      throw err;
    }
    const existing = this.db.prepare("SELECT id, name, storage_quota_mb FROM tenants WHERE id = ?").get(tid);
    if (!existing) {
      const err = new Error("租户不存在。");
      err.statusCode = 404;
      err.code = "TENANT_NOT_FOUND";
      throw err;
    }
    const now = new Date().toISOString();
    this.db.prepare("UPDATE tenants SET storage_quota_mb = ?, updated_at = ? WHERE id = ?").run(quota, now, tid);
    if (this.authService && typeof this.authService.writeAuditLog === "function") {
      this.authService.writeAuditLog({
        tenantId: tid,
        userId: adminUserId || null,
        action: "admin_storage_quota_updated",
        resource: "tenant:" + tid,
        meta: { prev_quota_mb: Number(existing.storage_quota_mb || 2048), next_quota_mb: quota }
      });
    }
    return {
      tenant_id: tid,
      storage_quota_mb: quota,
      updated_at: now
    };
  }

  /** Safely clean unreferenced temporary cache files under transfer/temp (and stale unreferenced masks) without deleting saved product or active task assets. */
  cleanupStorageCache(options, adminUserId) {
    const opts = options && typeof options === "object" ? options : {};
    const targetTenantId = opts.tenant_id !== undefined && opts.tenant_id !== null && String(opts.tenant_id).trim() !== ""
      ? Number(opts.tenant_id)
      : null;
    const maxAgeHours = opts.max_age_hours !== undefined && opts.max_age_hours !== null && opts.max_age_hours !== ""
      ? Math.max(0, Math.min(720, Number(opts.max_age_hours)))
      : 0;
    const cutoffMs = maxAgeHours > 0 ? (Date.now() - maxAgeHours * 3600 * 1000) : Infinity;

    const tenants = targetTenantId
      ? this.db.prepare("SELECT id FROM tenants WHERE id = ?").all(targetTenantId)
      : this.db.prepare("SELECT id FROM tenants WHERE status != 'deleted'").all();
    const protectedMap = this._collectProtectedImagePaths(targetTenantId);

    let cleanedFiles = 0;
    let freedBytes = 0;
    const touchedTenants = [];

    for (const row of tenants) {
      const tid = Number(row.tenant_id || row.id);
      const baseRoot = this.images && this.images.tenantsDirectory
        ? path.join(this.images.tenantsDirectory, String(tid), "images")
        : "";
      if (!baseRoot || !fs.existsSync(baseRoot)) continue;

      const protectedSet = protectedMap.get(tid) || new Set();
      let tenantRemoved = 0;
      let tenantBytes = 0;

      const subTargets = maxAgeHours > 0 ? ["transfer/temp", "transfer/masks"] : ["transfer/temp"];
      for (const sub of subTargets) {
        const subDir = path.join(baseRoot, sub);
        if (!fs.existsSync(subDir)) continue;
        const walkClean = (dir) => {
          let entries;
          try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
          } catch (_) {
            return;
          }
          for (const entry of entries) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
              walkClean(full);
              try {
                if (fs.readdirSync(full).length === 0) fs.rmdirSync(full);
              } catch (_) {}
              continue;
            }
            if (!entry.isFile()) continue;
            const rel = path.relative(baseRoot, full).replace(/\\/g, "/");
            if (protectedSet.has(rel)) continue;
            try {
              const st = fs.statSync(full);
              if (Number(st.mtimeMs || 0) > cutoffMs) continue;
              const sz = Number(st.size || 0);
              fs.unlinkSync(full);
              cleanedFiles += 1;
              freedBytes += sz;
              tenantRemoved += 1;
              tenantBytes += sz;
            } catch (_) {}
          }
        };
        walkClean(subDir);
      }
      if (tenantRemoved > 0) {
        touchedTenants.push({ tenant_id: tid, files: tenantRemoved, freed_bytes: tenantBytes });
      }
    }

    if (this.authService && typeof this.authService.writeAuditLog === "function") {
      this.authService.writeAuditLog({
        tenantId: targetTenantId,
        userId: adminUserId || null,
        action: "admin_storage_cleanup",
        resource: targetTenantId ? ("tenant:" + targetTenantId) : "all_tenants",
        meta: { cleaned_files: cleanedFiles, freed_bytes: freedBytes, max_age_hours: maxAgeHours }
      });
    }

    return {
      cleaned_files: cleanedFiles,
      freed_bytes: freedBytes,
      freed_mb: Number((freedBytes / (1024 * 1024)).toFixed(2)),
      max_age_hours: maxAgeHours,
      touched_tenants: touchedTenants
    };
  }
}

module.exports = { AdminAnalyticsService: AdminAnalyticsService };
