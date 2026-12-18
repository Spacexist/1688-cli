const { runInTransaction } = require("../db/sqlite");
const { requireTenantId } = require("../db/tenant-context");

const dayMs = 86400000;
function watchIntervalMs(hours) {
  const override = Number(process.env.STARSPACE_COMPETITOR_WATCH_INTERVAL_MS);
  if (Number.isFinite(override) && override >= 5000) return override;
  return Number(hours) * 3600000;
}
function beijingDate(ms) {
  return new Date(ms + 8 * 3600000).toISOString().slice(0, 10);
}

// The collector uses local Beijing time. Treat missing or invalid dates as unknown.
function publicationDate(raw) {
  const s = String(raw || "").trim();
  if (/^\d{13}$/.test(s)) return beijingDate(Number(s));
  const day = s.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(day)) ||
      new Date(day).toISOString().slice(0, 10) !== day) return null;
  if (s.length === 10) return day;
  const ms = Date.parse(s.replace(" ", "T") + (/(Z|[+-]\d\d:\d\d)$/i.test(s) ? "" : "+08:00"));
  return Number.isFinite(ms) ? beijingDate(ms) : null;
}

class CompetitorWatchRepository {
  constructor(db) { this.db = db; }

  // Index pre-upgrade snapshots lazily. Older collectors substituted modification
  // times for missing creation dates, so those observations only establish identity.
  bootstrap(tenant, company) {
    if (this.db.prepare("SELECT 1 FROM ali1688_competitor_offers WHERE tenant_id=? AND company_id=? LIMIT 1")
      .get(tenant, company)) return;
    const rows = this.db.prepare(`SELECT id,updated_at,products_json FROM ali1688_scrape_jobs
      WHERE tenant_id=? AND company_id=? AND products_json IS NOT NULL
      ORDER BY updated_at, rowid`).all(tenant, company);
    for (const row of rows) this.record(tenant, company, row.id, row.updated_at, JSON.parse(row.products_json), true);
  }

  record(tenant, company, job, at, products, legacy = false) {
    const put = this.db.prepare(`INSERT INTO ali1688_competitor_offers
      (tenant_id,company_id,offer_id,first_job,last_job,first_seen,last_seen,published_at,platform_id,product_json)
      VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant_id,company_id,offer_id) DO UPDATE SET
      last_job=excluded.last_job,last_seen=excluded.last_seen,product_json=excluded.product_json,
      published_at=COALESCE(excluded.published_at,published_at),platform_id=COALESCE(excluded.platform_id,platform_id)`);
    for (const p of products || []) {
      if (!p?.offer_id) continue;
      put.run(tenant, company, String(p.offer_id), job, job, at, at,
        legacy ? null : publicationDate(p.gmt_create), p.platform_id || null, JSON.stringify(p));
    }
  }

  previous(tenant, company) {
    requireTenantId(tenant);
    return runInTransaction(this.db, () => {
      this.bootstrap(tenant, company);
      const find = this.db.prepare("SELECT platform_id,first_seen FROM ali1688_competitor_offers WHERE tenant_id=? AND company_id=? AND offer_id=?");
      return id => find.get(tenant, company, String(id));
    });
  }

  finish(tenant, company, job, products, update) {
    return runInTransaction(this.db, () => {
      const prior = this.previous(tenant, company);
      const baseline = !this.db.prepare("SELECT 1 FROM ali1688_scrape_jobs WHERE tenant_id=? AND company_id=? AND products_json IS NOT NULL LIMIT 1")
        .get(tenant, company);
      const added = products.filter(p => p.offer_id && !prior(p.offer_id)).length;
      this.record(tenant, company, job, new Date().toISOString(), products);
      return update({ baseline, new_count: baseline ? 0 : added });
    });
  }

  history(tenant, company, { days, view = days ? "history" : "latest", page = 1 }, now = Date.now()) {
    requireTenantId(tenant);
    runInTransaction(this.db, () => this.bootstrap(tenant, company));
    const latest = this.db.prepare(`SELECT id,progress_json FROM ali1688_scrape_jobs WHERE tenant_id=? AND company_id=?
      AND products_json IS NOT NULL ORDER BY updated_at DESC,rowid DESC LIMIT 1`).get(tenant, company);
    const baseline = latest ? (JSON.parse(latest.progress_json).baseline ??
      !this.db.prepare("SELECT 1 FROM ali1688_scrape_jobs WHERE tenant_id=? AND company_id=? AND id<>? AND products_json IS NOT NULL LIMIT 1")
        .get(tenant, company, latest.id)) : true;
    let where = "tenant_id=? AND company_id=?";
    const args = [tenant, company];
    if (view !== "history") { where += " AND last_job=?"; args.push(latest?.id || ""); }
    if (view === "new") where += baseline ? " AND 0" : " AND first_job=last_job";
    const unknown = this.db.prepare("SELECT COUNT(*) n FROM ali1688_competitor_offers WHERE " + where + " AND published_at IS NULL").get(...args).n;
    if (days) {
      where += " AND published_at BETWEEN ? AND ?";
      args.push(beijingDate(now - (days - 1) * dayMs), beijingDate(now));
    }
    const total = this.db.prepare("SELECT COUNT(*) n FROM ali1688_competitor_offers WHERE " + where).get(...args).n;
    const limit = 100;
    const rows = this.db.prepare("SELECT * FROM ali1688_competitor_offers WHERE " + where +
      " ORDER BY published_at DESC,first_seen DESC,offer_id DESC LIMIT ? OFFSET ?").all(...args, limit, (page - 1) * limit);
    const products = rows.map(row => ({
      ...JSON.parse(row.product_json), platform_id: row.platform_id || undefined,
      first_seen: row.first_seen, last_seen: row.last_seen, published_date: row.published_at,
      new_in_latest: !baseline && row.first_job === latest?.id
    }));
    return { products, view, total, page, limit, baseline, unknown_dates: unknown, days: days || null };
  }

  configure(template, hours, ctx) {
    const tid = requireTenantId(template.tenant_id);
    if (!hours) {
      this.db.prepare("DELETE FROM ali1688_competitor_watch WHERE tenant_id=? AND template_id=?").run(tid, template.id);
      return;
    }
    if (!template.shop_id || ctx?.tenantId !== tid || !ctx.userId || !(ctx.apiTokenId || ctx.deviceId)) {
      throw Object.assign(new Error("定时检查需要指定已绑定的采集账号。"), { statusCode: 400, code: "WATCH_SHOP_REQUIRED" });
    }
    const row = this.db.prepare(`SELECT u.token_version, d.session_version FROM users u LEFT JOIN user_devices d
      ON d.user_id=u.id AND d.id=? WHERE u.id=? AND u.tenant_id=?`).get(ctx.deviceId || null, ctx.userId, tid);
    if (!row) throw Object.assign(new Error("账号不可用"), { statusCode: 403 });
    const actor = { user: ctx.userId, device: ctx.deviceId || null, token: ctx.apiTokenId || null, ...row };
    this.db.prepare(`INSERT INTO ali1688_competitor_watch(template_id,tenant_id,interval_hours,next_at,actor_json)
      VALUES(?,?,?,?,?) ON CONFLICT(template_id) DO UPDATE SET interval_hours=excluded.interval_hours,
      next_at=excluded.next_at,actor_json=excluded.actor_json,last_error=''`)
      .run(template.id, tid, hours, new Date(Date.now() + (template.share_new ? 0 : watchIntervalMs(hours))).toISOString(), JSON.stringify(actor));
  }

  startup(now = Date.now()) {
    this.db.prepare(`UPDATE ali1688_competitor_watch SET next_at=min(next_at,?)
      WHERE template_id IN (SELECT id FROM ali1688_scrape_templates WHERE share_new=1)`)
      .run(new Date(now).toISOString());
  }

  claim(now) {
    const nowIso = new Date(now).toISOString();
    if (!this.db.prepare("SELECT 1 FROM ali1688_competitor_watch WHERE next_at<=? LIMIT 1").get(nowIso)) return null;
    return runInTransaction(this.db, () => {
      const row = this.db.prepare(`SELECT w.*,t.shop_id FROM ali1688_competitor_watch w
        JOIN ali1688_scrape_templates t ON t.id=w.template_id AND t.tenant_id=w.tenant_id
        WHERE w.next_at<=? ORDER BY w.next_at,w.template_id LIMIT 1`).get(nowIso);
      if (!row) return null;
      row.next_at = new Date(now + watchIntervalMs(row.interval_hours)).toISOString();
      this.db.prepare("UPDATE ali1688_competitor_watch SET next_at=?,last_error='' WHERE template_id=? AND tenant_id=?")
        .run(row.next_at, row.template_id, row.tenant_id);
      return row;
    });
  }

  markError(row, message) {
    this.db.prepare("UPDATE ali1688_competitor_watch SET last_error=? WHERE template_id=? AND tenant_id=? AND next_at=?")
      .run(message, row.template_id, row.tenant_id, row.next_at);
  }

  defer(row, delayMs, message) {
    const next = new Date(Date.now() + delayMs).toISOString();
    this.db.prepare("UPDATE ali1688_competitor_watch SET next_at=?, last_error=? WHERE template_id=? AND tenant_id=? AND next_at=?")
      .run(next, String(message || "").slice(0, 160), row.template_id, row.tenant_id, row.next_at);
  }
}

module.exports = { CompetitorWatchRepository, publicationDate };
