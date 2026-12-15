const {
  DEFAULT_SECURITY_POLICY,
  normalizeIp,
  isLoopbackIp,
  matchesIpRuleList,
  isWhitelistedPath,
  compileRegexList,
  normalizeSecurityPolicy
} = require("../context/security-policy");

/** Build a structured HTTP error carrying machine-readable error code. */
function guardError(message, statusCode, code, details) {
  const err = new Error(String(message || "安全策略拦截。"));
  err.statusCode = Number(statusCode || 403);
  err.code = String(code || "SECURITY_BLOCKED");
  if (details !== undefined) {
    err.details = details;
  }
  return err;
}

function isTrustedProxyPeer(peerIp, mode, trustedProxies) {
  const m = String(mode || "loopback");
  if (m === "none") return false;
  if (m === "all") return true;
  const clean = normalizeIp(peerIp);
  if (isLoopbackIp(clean)) return true;
  return matchesIpRuleList(clean, trustedProxies);
}

/**
 * Extract normalized client IP address while resisting X-Forwarded-For spoofing.
 * Proxy headers are honored only when the direct TCP peer matches the trusted proxy policy.
 */
function extractClientIp(request, opts) {
  const o = opts || {};
  const mode = o.trustProxyMode || "loopback";
  const trustedProxies = Array.isArray(o.trustedProxies) ? o.trustedProxies : [];
  const directRaw = (request && ((request.socket && request.socket.remoteAddress) || request.ip)) || "";
  const directIp = normalizeIp(directRaw) || "unknown";

  if (!isTrustedProxyPeer(directIp, mode, trustedProxies)) {
    return directIp;
  }

  const headers = (request && request.headers) || {};
  const xRealIp = normalizeIp(headers["x-real-ip"]);
  if (xRealIp && xRealIp !== "unknown" && xRealIp.length <= 64) {
    return xRealIp;
  }

  const fwd = headers["x-forwarded-for"];
  if (fwd) {
    const chain = String(fwd).split(",").map((item) => normalizeIp(item)).filter((item) => item && item.length <= 64);
    if (chain.length > 0) {
      for (let i = chain.length - 1; i >= 0; i -= 1) {
        if (!isTrustedProxyPeer(chain[i], mode, trustedProxies)) {
          return chain[i];
        }
      }
      return chain[0];
    }
  }

  return directIp;
}

/**
 * Active Gateway Security Guard:
 *  - Persistent + in-memory cached IP Blocklist
 *  - Trusted-proxy-aware IP extraction (prevents X-Forwarded-For spoofing)
 *  - Login brute-force defense by both source IP and target username
 *  - Auto-ban burst defense for extreme scanner floods
 *  - Per-tenant RPM (Requests Per Minute) sliding-window limiter
 */
class SecurityGuardService {
  /** Initialize blocklist cache from SQLite and sliding-window counters. */
  constructor(options) {
    const settings = options || {};
    this.db = settings.db;
    this.loginWindowMs = Math.max(10000, Number(settings.loginWindowMs || 5 * 60 * 1000));

    const initialPatch = {};
    if (settings.autoBanEnabled !== undefined) initialPatch.auto_ban_enabled = Boolean(settings.autoBanEnabled);
    if (settings.autoBanThreshold !== undefined) initialPatch.auto_ban_threshold = settings.autoBanThreshold;
    if (settings.autoBanWindowMs !== undefined) initialPatch.auto_ban_window_sec = Math.round(Math.max(10000, Number(settings.autoBanWindowMs)) / 1000);
    if (settings.autoBanMinutes !== undefined) initialPatch.auto_ban_minutes = settings.autoBanMinutes;
    if (settings.autoBanLoopback !== undefined) initialPatch.auto_ban_exempt_loopback = !Boolean(settings.autoBanLoopback);
    if (settings.loginMaxFailures !== undefined) initialPatch.login_max_failures = settings.loginMaxFailures;
    if (settings.accountMaxFailures !== undefined) initialPatch.account_max_failures = settings.accountMaxFailures;
    if (settings.accountLockWindowMs !== undefined) initialPatch.account_lock_window_sec = Math.round(Math.max(10000, Number(settings.accountLockWindowMs)) / 1000);
    if (settings.trustProxyMode !== undefined) initialPatch.trust_proxy_mode = settings.trustProxyMode;
    if (settings.trustedProxies !== undefined) initialPatch.trusted_proxies = settings.trustedProxies;
    if (settings.logRetentionDays !== undefined) initialPatch.log_retention_days = settings.logRetentionDays;

    this.policy = normalizeSecurityPolicy(initialPatch, DEFAULT_SECURITY_POLICY, { strict: false });
    this._syncPolicyFields();

    this.blockedIps = new Map();
    this.loginFailures = new Map();
    this.accountLoginFailures = new Map();
    this.regBuckets = new Map();
    this.scanBursts = new Map();
    this.tenantRpmBuckets = new Map();

    this.reloadBlocklist();
  }

  /** Keep cached runtime fields and precompiled defense regexes aligned with this.policy. */
  _syncPolicyFields() {
    const p = this.policy;
    this.autoBanEnabled = Boolean(p.auto_ban_enabled);
    this.autoBanThreshold = Number(p.auto_ban_threshold);
    this.autoBanWindowMs = Number(p.auto_ban_window_sec) * 1000;
    this.autoBanMinutes = Number(p.auto_ban_minutes);
    this.autoBanLoopback = !Boolean(p.auto_ban_exempt_loopback);
    this.loginMaxFailures = Number(p.login_max_failures);
    this.accountMaxFailures = Number(p.account_max_failures);
    this.accountLockWindowMs = Number(p.account_lock_window_sec) * 1000;
    this.trustProxyMode = String(p.trust_proxy_mode || "loopback");
    this.trustedProxies = p.trusted_proxies.slice();
    this.logRetentionDays = Number(p.log_retention_days);
    this.activeAutoBanFlagSet = new Set(p.auto_ban_flags);
    this.compiledScanPatterns = compileRegexList(p.scan_path_patterns);
    this.compiledUaPatterns = compileRegexList(p.suspicious_ua_patterns);
  }

  /** Extract client IP honoring this guard's trusted proxy configuration. */
  resolveRequestIp(request) {
    return extractClientIp(request, {
      trustProxyMode: this.trustProxyMode,
      trustedProxies: this.trustedProxies
    });
  }

  /** Return current effective security policy snapshot. */
  getPolicy() {
    return Object.assign({}, this.policy, {
      auto_ban_flags: this.policy.auto_ban_flags.slice(),
      trusted_proxies: this.policy.trusted_proxies.slice(),
      auto_ban_whitelist_ips: this.policy.auto_ban_whitelist_ips.slice(),
      auto_ban_whitelist_paths: this.policy.auto_ban_whitelist_paths.slice(),
      scan_path_patterns: this.policy.scan_path_patterns.slice(),
      suspicious_ua_patterns: this.policy.suspicious_ua_patterns.slice()
    });
  }

  /** Return precompiled path/UA defense heuristics for request flag derivation. */
  getCompiledTrafficRules() {
    return {
      autoBanWhitelistPaths: this.policy.auto_ban_whitelist_paths,
      scanRequireErrorStatus: this.policy.scan_require_error_status,
      compiledScanPatterns: this.compiledScanPatterns,
      compiledUaPatterns: this.compiledUaPatterns
    };
  }

  /** Hot-apply updated security policy fields immediately in memory. */
  applyPolicy(policy) {
    this.policy = normalizeSecurityPolicy(policy, this.policy, { strict: false });
    this._syncPolicyFields();
    return this.getPolicy();
  }

  /** Reload active IP blocklist entries from SQLite into memory. */
  reloadBlocklist() {
    this.blockedIps.clear();
    if (!this.db) return;
    const nowMs = Date.now();
    const rows = this.db.prepare("SELECT * FROM ip_blocklist ORDER BY created_at DESC").all();
    for (const row of rows) {
      if (row.expires_at && Date.parse(row.expires_at) <= nowMs) {
        this.db.prepare("DELETE FROM ip_blocklist WHERE ip = ?").run(row.ip);
        continue;
      }
      this.blockedIps.set(String(row.ip), {
        ip: String(row.ip),
        reason: String(row.reason || ""),
        mode: String(row.mode || "manual"),
        expires_at: row.expires_at || null,
        created_by: row.created_by || null,
        created_at: row.created_at
      });
    }
  }

  /** Fast O(1) lookup checking whether client IP is currently blocked. */
  getBlockedEntry(ip) {
    const clean = normalizeIp(ip);
    if (!clean || !this.blockedIps.has(clean)) return null;
    const entry = this.blockedIps.get(clean);
    if (entry.expires_at && Date.parse(entry.expires_at) <= Date.now()) {
      this.unblockIp(clean);
      return null;
    }
    return entry;
  }

  /** Manually or automatically add an IP to persistent blocklist. */
  blockIp(ip, opts) {
    const o = opts || {};
    const clean = normalizeIp(ip);
    if (!clean || clean === "unknown" || clean.length > 64) {
      throw guardError("IP 地址格式无效。", 400, "INVALID_IP_ADDRESS");
    }
    if (o.requesterIp && clean === normalizeIp(o.requesterIp) && !o.allowSelf) {
      throw guardError("不能封禁您当前正在访问管理台的本机 IP 地址。", 400, "CANNOT_BLOCK_SELF");
    }
    const now = new Date();
    const mins = o.durationMinutes ? Math.max(1, Number(o.durationMinutes)) : null;
    const expiresAt = mins ? new Date(now.getTime() + mins * 60000).toISOString() : null;
    const reason = String(o.reason || "管理员手动封禁").trim().slice(0, 200);
    const mode = o.mode === "auto" ? "auto" : "manual";
    const entry = {
      ip: clean,
      reason: reason,
      mode: mode,
      expires_at: expiresAt,
      created_by: o.adminUserId ? Number(o.adminUserId) : null,
      created_at: now.toISOString()
    };
    if (this.db) {
      this.db.prepare(
        "INSERT INTO ip_blocklist (ip, reason, mode, expires_at, created_by, created_at) "
        + "VALUES (?, ?, ?, ?, ?, ?) "
        + "ON CONFLICT(ip) DO UPDATE SET reason = excluded.reason, mode = excluded.mode, "
        + "expires_at = excluded.expires_at, created_by = excluded.created_by, created_at = excluded.created_at"
      ).run(entry.ip, entry.reason, entry.mode, entry.expires_at, entry.created_by, entry.created_at);
    }
    this.blockedIps.set(entry.ip, entry);
    return entry;
  }

  /** Remove an IP from the blocklist and clear recent scan bursts for it. */
  unblockIp(ip) {
    const clean = normalizeIp(ip);
    this.blockedIps.delete(clean);
    this.loginFailures.delete(clean);
    this.scanBursts.delete(clean);
    if (this.db) {
      const info = this.db.prepare("DELETE FROM ip_blocklist WHERE ip = ?").run(clean);
      return { unblocked: info.changes > 0, ip: clean };
    }
    return { unblocked: true, ip: clean };
  }

  /** Return active non-expired blocklist rows. */
  listBlockedIps() {
    this.reloadBlocklist();
    return Array.from(this.blockedIps.values());
  }

  /** Throw 403/429 if client IP or target username recently exceeded login failure allowance. */
  checkLoginRate(ip, username) {
    const clean = normalizeIp(ip) || "unknown";
    const blocked = this.getBlockedEntry(clean);
    if (blocked) {
      throw guardError("来源 IP 已被封禁：" + (blocked.reason || "异常行为"), 403, "IP_BLOCKED");
    }
    const now = Date.now();
    const cutoff = now - this.loginWindowMs;
    const arr = (this.loginFailures.get(clean) || []).filter((ts) => ts >= cutoff);
    this.loginFailures.set(clean, arr);
    if (arr.length >= this.loginMaxFailures) {
      const retrySec = Math.max(10, Math.ceil((arr[0] + this.loginWindowMs - now) / 1000));
      throw guardError(
        "连续登录失败次数过多，请 " + retrySec + " 秒后再试。",
        429,
        "LOGIN_RATE_LIMITED",
        { retry_after_seconds: retrySec }
      );
    }

    const uname = String(username || "").trim().toLowerCase();
    if (uname) {
      const acctCutoff = now - this.accountLockWindowMs;
      const acctArr = (this.accountLoginFailures.get(uname) || []).filter((ts) => ts >= acctCutoff);
      if (acctArr.length > 0) {
        this.accountLoginFailures.set(uname, acctArr);
      } else {
        this.accountLoginFailures.delete(uname);
      }
      if (acctArr.length >= this.accountMaxFailures) {
        const retrySec = Math.max(10, Math.ceil((acctArr[0] + this.accountLockWindowMs - now) / 1000));
        throw guardError(
          "该账号连续登录失败次数过多，已临时锁定，请 " + retrySec + " 秒后再试或联系管理员解锁。",
          429,
          "ACCOUNT_LOGIN_LOCKED",
          { retry_after_seconds: retrySec, username: uname }
        );
      }
    }
  }

  /** Record failed login attempt by source IP and target username for brute-force / stuffing defense. */
  recordLoginFailure(ip, username) {
    const clean = normalizeIp(ip) || "unknown";
    const now = Date.now();
    const cutoff = now - this.loginWindowMs;
    const arr = (this.loginFailures.get(clean) || []).filter((ts) => ts >= cutoff);
    arr.push(now);
    this.loginFailures.set(clean, arr);

    const uname = String(username || "").trim().toLowerCase();
    if (uname) {
      const acctCutoff = now - this.accountLockWindowMs;
      const acctArr = (this.accountLoginFailures.get(uname) || []).filter((ts) => ts >= acctCutoff);
      acctArr.push(now);
      this.accountLoginFailures.set(uname, acctArr);
    }
  }

  /** Reset failed login counters upon successful login. */
  clearLoginFailures(ip, username) {
    this.loginFailures.delete(normalizeIp(ip) || "unknown");
    const uname = String(username || "").trim().toLowerCase();
    if (uname) {
      this.accountLoginFailures.delete(uname);
    }
  }

  /** List currently tracked/locked usernames with active failure counts. */
  listAccountLocks() {
    const now = Date.now();
    const acctCutoff = now - this.accountLockWindowMs;
    const out = [];
    for (const [uname, timestamps] of this.accountLoginFailures.entries()) {
      const valid = timestamps.filter((ts) => ts >= acctCutoff);
      if (!valid.length) {
        this.accountLoginFailures.delete(uname);
        continue;
      }
      this.accountLoginFailures.set(uname, valid);
      const locked = valid.length >= this.accountMaxFailures;
      const retrySec = locked ? Math.max(1, Math.ceil((valid[0] + this.accountLockWindowMs - now) / 1000)) : 0;
      if (locked || valid.length >= Math.max(3, Math.floor(this.accountMaxFailures / 2))) {
        out.push({
          username: uname,
          fail_count: valid.length,
          max_failures: this.accountMaxFailures,
          locked: locked,
          retry_after_seconds: retrySec,
          last_fail_at: new Date(valid[valid.length - 1]).toISOString()
        });
      }
    }
    return out.sort((a, b) => Number(b.locked) - Number(a.locked) || b.fail_count - a.fail_count);
  }

  /** Manually clear login failure lock for a username. */
  unlockAccount(username) {
    const uname = String(username || "").trim().toLowerCase();
    if (!uname) {
      throw guardError("请提供要解锁的账号名。", 400, "INVALID_USERNAME");
    }
    const existed = this.accountLoginFailures.delete(uname);
    return { unlocked: existed, username: uname };
  }

  /** Rate-limit self-registration requests per IP (max 5 registrations per hour). */
  checkRegistrationRate(ip) {
    const clean = normalizeIp(ip) || "unknown";
    const now = Date.now();
    const cutoff = now - 60 * 60 * 1000;
    const arr = (this.regBuckets.get(clean) || []).filter((ts) => ts >= cutoff);
    if (arr.length >= 5) {
      throw guardError("同一 IP 注册过于频繁，请稍后再试。", 429, "REGISTER_RATE_LIMITED");
    }
    arr.push(now);
    this.regBuckets.set(clean, arr);
  }

  /** Enforce per-tenant sliding 60-second RPM ceiling on business & AI API routes. */
  enforceTenantRpm(tenantId, rpmLimit, role, category) {
    if (role === "admin") return { limited: false };
    const limit = Math.floor(Number(rpmLimit || 0));
    if (!Number.isFinite(limit) || limit <= 0) return { limited: false };
    const now = Date.now();
    const cutoff = now - 60 * 1000;
    const key = category ? Number(tenantId) + ":" + String(category) : Number(tenantId);
    const arr = (this.tenantRpmBuckets.get(key) || []).filter((ts) => ts >= cutoff);
    if (arr.length >= limit) {
      const retryAfter = Math.max(1, Math.ceil((arr[0] + 60 * 1000 - now) / 1000));
      throw guardError(
        "请求频次过高（当前套餐上限 " + limit + " 次/分钟），请 " + retryAfter + " 秒后重试。",
        429,
        "RPM_LIMIT_EXCEEDED",
        { rpm_limit: limit, current_rpm: arr.length, retry_after_seconds: retryAfter, bucket: category || "business" }
      );
    }
    arr.push(now);
    this.tenantRpmBuckets.set(key, arr);
    return { limited: false, remaining: Math.max(0, limit - arr.length) };
  }

  /** Observe traffic outcome and auto-block extreme scanner floods honoring configured exemptions and rules. */
  observeTrafficEvent(entry) {
    if (!this.autoBanEnabled || !entry || !entry.ip) return;
    const ip = normalizeIp(entry.ip);
    if (!ip || (!this.autoBanLoopback && isLoopbackIp(ip))) return;
    if (matchesIpRuleList(ip, this.policy.auto_ban_whitelist_ips)) return;
    if (this.policy.auto_ban_exempt_authenticated && (entry.user_id != null || Boolean(entry.username))) return;
    if (isWhitelistedPath(entry.path, this.policy.auto_ban_whitelist_paths)) return;

    const flags = Array.isArray(entry.flags) ? entry.flags : [];
    const activeFlags = this.activeAutoBanFlagSet || new Set(this.policy.auto_ban_flags);
    const severe = flags.some((fl) => activeFlags.has(fl));
    if (!severe) return;

    const now = Date.now();
    const cutoff = now - this.autoBanWindowMs;
    const arr = (this.scanBursts.get(ip) || []).filter((ts) => ts >= cutoff);
    arr.push(now);
    this.scanBursts.set(ip, arr);

    if (arr.length >= this.autoBanThreshold) {
      try {
        this.blockIp(ip, {
          reason: "自动防御：短时触发高危探测/爆破 " + arr.length + " 次",
          mode: "auto",
          durationMinutes: this.autoBanMinutes,
          allowSelf: true
        });
      } catch (_) {
        // Ignore auto-ban edge error
      }
    }
  }
}

module.exports = {
  SecurityGuardService: SecurityGuardService,
  extractClientIp: extractClientIp,
  normalizeIp: normalizeIp,
  isLoopbackIp: isLoopbackIp,
  guardError: guardError
};
