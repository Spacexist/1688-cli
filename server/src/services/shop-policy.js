const { appError } = require("../kernel/errors");
const { getTenantContext } = require("../db/tenant-context");
const { digest, ShopRecords, access } = require("../repositories/shop-operations.repository");
const { today, ensure } = require("./shop-reports");

const sourceDefaults = {
  interval_seconds: 0,
  daily: 100,
  concurrency: 1,
  failures: 3,
  start: 0,
  end: 24,
  enabled: true
};
const defaults = {
  low: 5,
  drop: 20,
  minimum: 0,
  maximum: 1e9,
  batch: 50,
  refund: 0,
  blocked: [],
  notify: "admin",
  pause_collect: false,
  pause_write: false,
  sources: { seller: { ...sourceDefaults }, traffic: { ...sourceDefaults }, competitors: { ...sourceDefaults } }
};
const policy = (store) => store.get("policy", "active") || { version: 0, rules: structuredClone(defaults) };
function hits(diff, rules) {
  const result = new Set();
  const skus = new Set();
  for (const { field, before, after, sku } of diff) {
    if (sku) skus.add(sku);
    if (
      field === "price" &&
      (before == null ||
        after < rules.minimum ||
        after > rules.maximum ||
        (after < before && Math.round((before - after) * 100) * 100 >= Math.round(before * 100) * rules.drop))
    )
      result.add("调价复核");
    if (field === "title" && rules.blocked.some((w) => after.includes(w))) result.add("标题禁限词");
    if (field === "refund" && after >= rules.refund) result.add("退款复核");
    if (field === "image") result.add("核对图片授权");
    if (field === "status" && after === "live") result.add("上架审批");
  }
  if (skus.size > rules.batch || diff.filter((r) => r.field === "stock" && r.after === 0).length > 1)
    result.add("批量修改复核");
  return [...result];
}
function changePolicy(store, input, user) {
  const { version, rules, trial } = input;
  ensure(policy(store).version === version, "风控版本已更新，请重新试算。");
  ensure(
    rules.minimum <= rules.maximum && Object.values(rules.sources).every((s) => s.start < s.end),
    "阈值或采集时段无效。"
  );
  const samples = store.list("task").filter((t) => t.diff?.length);
  const affected = samples.filter((t) => hits(t.diff, rules).length).map((t) => t.id);
  const token = digest([version, rules, affected, samples.length, user]);
  if (!trial) {
    store.put("trial", user, { token });
    return { trial: token, affected, total: samples.length };
  }
  ensure(trial === token && store.get("trial", user)?.token === token, "样本或规则已变，请重新试算。");
  const next = { rules, version: version + 1, at: new Date().toISOString(), user };
  store.put("history", version, policy(store));
  return store.put("policy", "active", next);
}

class CollectionGuard {
  constructor(db) {
    this.db = db;
    this.active = new Map();
  }
  verified(tenant, shop) {
    const store = new ShopRecords(this.db, tenant, shop);
    for (const state of store.list("source")) {
      if (!state.paused) continue;
      const waiting = state.resume > Date.now();
      store.put("source", state.source, { ...state, paused:false, awaiting_login:false, failures:0,
        result:waiting ? "平台限流，请稍后重试" : "账号已核对，等待下一次同步" });
    }
  }
  start(tenant, shop, source) {
    const store = new ShopRecords(this.db, tenant, shop);
    const user = getTenantContext()?.userId || null;
    const key = [tenant, shop, source].join("-");
    const now = Date.now();
    const { rules, version } = policy(store);
    const cfg = rules.sources[source];
    const cur = store.get("source", source) || { source };
    const count = cur.day === today(now) ? cur.count : 0;
    const hour = new Date(now + 28800000).getUTCHours();
    const active = this.active.get(key) || 0;
    const recent = (cur.recent || []).filter((t) => now - t < 60000);
    const reason =
      rules.pause_collect || !cfg.enabled
        ? "管理员已暂停该来源"
        : cur.paused && cur.awaiting_login
          ? "采集已暂停：请到「多店管理」先点「浏览器登录」或「导入 Cookie」，再点「刷新状态」自动恢复"
          : cur.paused && cur.version === version
            ? "采集因连续失败已暂停：请到「多店管理」点「刷新状态」自动恢复"
          : hour < cfg.start || hour >= cfg.end
            ? "请在授权时段内采集"
            : count >= cfg.daily
              ? "当日配额已用完"
              : active >= cfg.concurrency
                ? "正在采集，请稍后重试"
                : recent.length >= 30
                  ? "每分钟限 30 次，请稍后重试"
                  : cur.resume > now
                    ? "请等待平台限流结束"
                    : cur.started + cfg.interval_seconds * 1000 > now
                      ? "请求过于频繁，请稍后重试"
                      : "";
    if (reason) {
      store.audit(user, "collect", source, reason, { count });
      throw appError(reason, 429, "COLLECTION_PAUSED");
    }
    store.put("source", source, {
      ...cur,
      day: today(now),
      count: count + 1,
      recent: [...recent, now],
      started: now,
      version,
      paused: false
    });
    this.active.set(key, active + 1);
    let closed = false;
    return (error, summary = {}) => {
      if (closed) return;
      closed = true;
      this.active.set(key, this.active.get(key) - 1);
      const current = store.get("source", source);
      const failures = error ? (current.failures || 0) + 1 : 0;
      const awaiting_login = !!(current.awaiting_login || (error &&
        (/LOGIN|VERIFICATION|CAPTCHA|SESSION/.test(error.code) || error.statusCode === 401)));
      const paused = current.paused ||
        !!error &&
        (failures >= cfg.failures ||
          /LOGIN|VERIFICATION|CAPTCHA|FORBIDDEN|AUTH|PERMISSION|SESSION/.test(error.code) ||
          [401, 403].includes(error.statusCode));
      const limited = error?.statusCode === 429 || /RATE_LIMIT/.test(error?.code);
      // A later success from an overlapping call must not shorten an existing pause.
      const priorResume = current.resume > Date.now() ? current.resume : 0;
      const resume = Math.max(priorResume,
        limited ? Date.now() + Math.max(60, Number(error.retryAfter) || 0) * 1000 : 0) || null;
      const result = paused
        ? "已暂停，请核对登录和授权后申请复核"
        : resume
          ? "平台限流，请稍后重试"
          : error
            ? "采集失败，保留上次结果"
            : "完成";
      store.put("source", source, {
        ...current,
        failures,
        awaiting_login,
        paused,
        resume,
        result,
        ...summary,
        last_success: error ? current.last_success : new Date().toISOString()
      });
      store.audit(user, "collect", source, result, { version, count: current.count });
    };
  }
  publish(tenant, shop, mode, product, actor = getTenantContext()) {
    const store = new ShopRecords(this.db, tenant, shop);
    const user = actor?.userId;
    const account = user && this.db.prepare("SELECT status FROM users WHERE id=? AND tenant_id=?").get(user, tenant);
    const { rules, version } = policy(store);
    const token =
      actor?.apiTokenId &&
      this.db
        .prepare("SELECT * FROM api_tokens WHERE tenant_id=? AND user_id=? AND id=?")
        .get(tenant, user, actor.apiTokenId);
    const { hasScope, normalizeScopes } = require("../kernel/scopes");
    const revoked =
      actor?.apiTokenId &&
      (!token?.is_active ||
        (token.expires_at && Date.parse(token.expires_at) <= Date.now()) ||
        !hasScope(normalizeScopes(token.scopes_json, []), "ali1688:publish"));
    if (version && product) {
      const invalid =
        rules.blocked.some((w) => product.title?.includes(w)) ||
        product.sku?.some((s) => {
          const price = Object.hasOwn(s, "sku_price") ? s.sku_price : s.price;
          if (price == null || String(price).trim() === "") return mode === "live";
          return !Number.isFinite(Number(price)) || Number(price) < rules.minimum || Number(price) > rules.maximum;
        });
      if (invalid) {
        store.audit(user, mode, product.cargo_number || "product", "标题或价格不符合当前风控规则");
        throw appError("请核对标题禁限词和价格范围。", 409, "SHOP_PRODUCT_REVIEW");
      }
    }
    const denied =
      rules.pause_write ||
      revoked ||
      (user && (!account || account.status !== "active" || access(this.db, tenant, user)));
    if (denied) {
      store.audit(user, mode, String(shop), "店铺写入已暂停或账号权限变化");
      throw appError("店铺写入已暂停或账号权限变化，请申请复核。", 403, "SHOP_WRITE_PAUSED");
    }
  }
}
module.exports = { CollectionGuard, policy, changePolicy, hits };
