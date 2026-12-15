const AUTO_BAN_FLAG_OPTIONS = [
  {
    key: "vuln_scan_pattern",
    label: "高危敏感路径扫描 (vuln_scan_pattern)",
    hint: "访问匹配扫描规则的路径（如 .env / .git / wp-login / ../）；配合异常状态码开关可避免正常页面误报。"
  },
  {
    key: "admin_probe",
    label: "管理后台未授权探测 (admin_probe)",
    hint: "未授权或非管理员频繁探测 /spacexist/* 管理端接口（返回 401/403）。"
  },
  {
    key: "token_reuse_alert",
    label: "Refresh Token 重放告警 (token_reuse_alert)",
    hint: "检测到已失效 Refresh Token 被重复提交（REFRESH_REUSE_DETECTED）。"
  },
  {
    key: "auth_fail",
    label: "普通 401 鉴权失败 (auth_fail)",
    hint: "任意接口返回 401（含 Token 过期并发重试）；默认关闭以防正常用户调试误封。"
  },
  {
    key: "suspicious_ua",
    label: "异常扫描器 User-Agent (suspicious_ua)",
    hint: "命中扫描器 UA 特征且响应为 4xx/5xx（含 curl/python-requests 等脚本工具）；默认关闭。"
  }
];

const ALLOWED_AUTO_BAN_FLAGS = AUTO_BAN_FLAG_OPTIONS.map((item) => item.key);

const DEFAULT_WHITELIST_PATHS = [
  "/config.json",
  "/favicon.ico",
  "/robots.txt"
];

const DEFAULT_SCAN_PATH_PATTERNS = [
  "\\.env",
  "\\.git",
  "\\.ds_store",
  "\\.aws",
  "\\.ssh",
  "wp-login",
  "wp-admin",
  "phpmyadmin",
  "xmlrpc\\.php",
  "\\.php$",
  "/actuator",
  "/\\.well-known/security",
  "/api/v1/admin/",
  "/swagger",
  "/api-docs",
  "/graphql",
  "/phpinfo",
  "\\.\\./",
  "\\.\\.%2f"
];

const DEFAULT_SUSPICIOUS_UA_PATTERNS = [
  "sqlmap",
  "nikto",
  "nuclei",
  "nmap",
  "masscan",
  "dirbuster",
  "gobuster",
  "zgrab",
  "nessus",
  "acunetix",
  "w3af",
  "havij",
  "python-requests",
  "go-http-client",
  "curl/",
  "wget/"
];

const SECURITY_INT_SPECS = {
  auto_ban_threshold: [5, 5000, "自动封禁阈值"],
  auto_ban_window_sec: [10, 3600, "自动封禁统计窗口"],
  auto_ban_minutes: [1, 10080, "自动封禁时长"],
  login_max_failures: [3, 200, "IP 登录失败上限"],
  account_max_failures: [3, 200, "同账号失败锁阈值"],
  account_lock_window_sec: [10, 86400, "账号锁定窗口"],
  log_retention_days: [0, 365000, "日志留存天数"]
};

const DEFAULT_SECURITY_POLICY = {
  auto_ban_enabled: true,
  auto_ban_threshold: 120,
  auto_ban_window_sec: 60,
  auto_ban_minutes: 5,
  auto_ban_flags: ["vuln_scan_pattern", "admin_probe", "token_reuse_alert"],
  auto_ban_exempt_authenticated: true,
  auto_ban_exempt_loopback: true,
  auto_ban_whitelist_ips: [],
  auto_ban_whitelist_paths: DEFAULT_WHITELIST_PATHS.slice(),
  scan_require_error_status: true,
  scan_path_patterns: DEFAULT_SCAN_PATH_PATTERNS.slice(),
  suspicious_ua_patterns: DEFAULT_SUSPICIOUS_UA_PATTERNS.slice(),
  login_max_failures: 15,
  account_max_failures: 20,
  account_lock_window_sec: 300,
  trust_proxy_mode: "loopback",
  trusted_proxies: [],
  log_retention_days: 0
};

/** Normalize raw IPv4/IPv6 literal (strips ::ffff: prefix and maps ::1 to 127.0.0.1). */
function normalizeIp(rawIp) {
  let clean = String(rawIp || "").trim();
  if (clean.startsWith("::ffff:")) {
    clean = clean.slice(7);
  }
  if (clean === "::1") {
    clean = "127.0.0.1";
  }
  return clean;
}

function isLoopbackIp(ip) {
  const v = normalizeIp(ip);
  return v === "127.0.0.1" || v === "localhost" || v === "::1" || v.startsWith("127.");
}

/** Check whether an IP matches any exact IP or trailing-wildcard rule (e.g. 192.168.1.*). */
function matchesIpRuleList(ip, ruleList) {
  const clean = normalizeIp(ip);
  if (!clean || !Array.isArray(ruleList) || !ruleList.length) return false;
  for (const rawRule of ruleList) {
    const rule = normalizeIp(rawRule);
    if (!rule) continue;
    if (rule === clean) return true;
    if (rule.endsWith("*") && clean.startsWith(rule.slice(0, -1))) return true;
  }
  return false;
}

/** Check whether request pathname matches an exact or prefix whitelist path rule. */
function isWhitelistedPath(pathname, whitelistPaths) {
  const clean = String(pathname || "/").split("?")[0];
  if (!Array.isArray(whitelistPaths) || !whitelistPaths.length) return false;
  for (const rawRule of whitelistPaths) {
    const rule = String(rawRule || "").trim();
    if (!rule) continue;
    if (rule.endsWith("*")) {
      if (clean.startsWith(rule.slice(0, -1))) return true;
    } else if (rule.endsWith("/")) {
      if (clean === rule || clean.startsWith(rule)) return true;
    } else if (clean === rule) {
      return true;
    }
  }
  return false;
}

function normalizeStringList(rawVal, fallback, opts) {
  const o = opts || {};
  const maxItems = Number(o.maxItems || 100);
  const maxLen = Number(o.maxLen || 160);
  const splitRe = o.splitRegex || /[\r\n,;]+/;
  const mapFn = typeof o.mapFn === "function" ? o.mapFn : (x) => x;
  if (rawVal === undefined || rawVal === null) {
    return Array.isArray(fallback) ? fallback.slice() : [];
  }
  const items = Array.isArray(rawVal) ? rawVal : String(rawVal).split(splitRe);
  const seen = new Set();
  const out = [];
  for (const rawItem of items) {
    const clean = mapFn(String(rawItem || "").trim()).slice(0, maxLen);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}

/** Compile a list of case-insensitive regex pattern strings safely. */
function compileRegexList(patterns, onError) {
  const compiled = [];
  if (!Array.isArray(patterns)) return compiled;
  for (const rawPattern of patterns) {
    const pattern = String(rawPattern || "").trim();
    if (!pattern) continue;
    try {
      compiled.push(new RegExp(pattern, "i"));
    } catch (err) {
      if (typeof onError === "function") {
        onError(pattern, err);
      }
    }
  }
  return compiled;
}

function matchesAnyRegex(compiledList, text) {
  if (!Array.isArray(compiledList) || !compiledList.length) return false;
  const value = String(text || "");
  for (const re of compiledList) {
    if (re && re.test(value)) return true;
  }
  return false;
}

/** Normalize and validate gateway security policy against bounds and regex syntax. */
function normalizeSecurityPolicy(input, basePolicy, opts) {
  const o = opts || {};
  const strict = Boolean(o.strict);
  const onValidationError = typeof o.onValidationError === "function"
    ? o.onValidationError
    : (msg) => {
      const err = new Error(msg);
      err.statusCode = 400;
      err.code = "INVALID_SECURITY_POLICY";
      throw err;
    };

  const base = basePolicy && typeof basePolicy === "object" ? basePolicy : DEFAULT_SECURITY_POLICY;
  const src = input && typeof input === "object" ? input : {};
  const next = {};

  for (const [key, [min, max, label]] of Object.entries(SECURITY_INT_SPECS)) {
    const raw = src[key];
    const fallback = base[key] !== undefined ? base[key] : DEFAULT_SECURITY_POLICY[key];
    if (raw === undefined || raw === null || raw === "") {
      next[key] = fallback;
      continue;
    }
    const n = Math.floor(Number(raw));
    if (!Number.isFinite(n) || n < min || n > max) {
      if (strict) {
        onValidationError(`${label}超出有效范围 (${min}~${max})。`);
      }
      next[key] = Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
    } else {
      next[key] = n;
    }
  }

  next.auto_ban_enabled = src.auto_ban_enabled !== undefined
    ? Boolean(src.auto_ban_enabled)
    : (base.auto_ban_enabled !== undefined ? Boolean(base.auto_ban_enabled) : DEFAULT_SECURITY_POLICY.auto_ban_enabled);
  next.auto_ban_exempt_authenticated = src.auto_ban_exempt_authenticated !== undefined
    ? Boolean(src.auto_ban_exempt_authenticated)
    : (base.auto_ban_exempt_authenticated !== undefined ? Boolean(base.auto_ban_exempt_authenticated) : DEFAULT_SECURITY_POLICY.auto_ban_exempt_authenticated);
  next.auto_ban_exempt_loopback = src.auto_ban_exempt_loopback !== undefined
    ? Boolean(src.auto_ban_exempt_loopback)
    : (base.auto_ban_exempt_loopback !== undefined ? Boolean(base.auto_ban_exempt_loopback) : DEFAULT_SECURITY_POLICY.auto_ban_exempt_loopback);
  next.scan_require_error_status = src.scan_require_error_status !== undefined
    ? Boolean(src.scan_require_error_status)
    : (base.scan_require_error_status !== undefined ? Boolean(base.scan_require_error_status) : DEFAULT_SECURITY_POLICY.scan_require_error_status);

  const rawMode = src.trust_proxy_mode !== undefined ? String(src.trust_proxy_mode) : String(base.trust_proxy_mode || DEFAULT_SECURITY_POLICY.trust_proxy_mode);
  next.trust_proxy_mode = ["loopback", "none", "all"].includes(rawMode) ? rawMode : DEFAULT_SECURITY_POLICY.trust_proxy_mode;

  const fallbackFlags = Array.isArray(base.auto_ban_flags) ? base.auto_ban_flags : DEFAULT_SECURITY_POLICY.auto_ban_flags;
  if (src.auto_ban_flags === undefined || src.auto_ban_flags === null) {
    next.auto_ban_flags = fallbackFlags.filter((f) => ALLOWED_AUTO_BAN_FLAGS.includes(f));
  } else {
    const parsedFlags = normalizeStringList(src.auto_ban_flags, [], { maxItems: ALLOWED_AUTO_BAN_FLAGS.length, maxLen: 48 });
    next.auto_ban_flags = parsedFlags.filter((f) => ALLOWED_AUTO_BAN_FLAGS.includes(f));
  }

  next.trusted_proxies = normalizeStringList(
    src.trusted_proxies,
    Array.isArray(base.trusted_proxies) ? base.trusted_proxies : DEFAULT_SECURITY_POLICY.trusted_proxies,
    { maxItems: 50, maxLen: 64, splitRegex: /[\r\n,\s;]+/, mapFn: normalizeIp }
  );
  next.auto_ban_whitelist_ips = normalizeStringList(
    src.auto_ban_whitelist_ips,
    Array.isArray(base.auto_ban_whitelist_ips) ? base.auto_ban_whitelist_ips : DEFAULT_SECURITY_POLICY.auto_ban_whitelist_ips,
    { maxItems: 100, maxLen: 64, splitRegex: /[\r\n,\s;]+/, mapFn: normalizeIp }
  );
  next.auto_ban_whitelist_paths = normalizeStringList(
    src.auto_ban_whitelist_paths,
    Array.isArray(base.auto_ban_whitelist_paths) ? base.auto_ban_whitelist_paths : DEFAULT_SECURITY_POLICY.auto_ban_whitelist_paths,
    { maxItems: 100, maxLen: 160, splitRegex: /[\r\n,;]+/ }
  );
  next.scan_path_patterns = normalizeStringList(
    src.scan_path_patterns,
    Array.isArray(base.scan_path_patterns) ? base.scan_path_patterns : DEFAULT_SECURITY_POLICY.scan_path_patterns,
    { maxItems: 100, maxLen: 120, splitRegex: /[\r\n,;]+/ }
  );
  next.suspicious_ua_patterns = normalizeStringList(
    src.suspicious_ua_patterns,
    Array.isArray(base.suspicious_ua_patterns) ? base.suspicious_ua_patterns : DEFAULT_SECURITY_POLICY.suspicious_ua_patterns,
    { maxItems: 100, maxLen: 120, splitRegex: /[\r\n,;]+/ }
  );

  if (strict) {
    compileRegexList(next.scan_path_patterns, (pattern, err) => {
      onValidationError(`高危扫描路径规则表达式无效 (${pattern})：${err.message}`);
    });
    compileRegexList(next.suspicious_ua_patterns, (pattern, err) => {
      onValidationError(`异常 UA 规则表达式无效 (${pattern})：${err.message}`);
    });
  }

  return next;
}

module.exports = {
  AUTO_BAN_FLAG_OPTIONS,
  ALLOWED_AUTO_BAN_FLAGS,
  DEFAULT_WHITELIST_PATHS,
  DEFAULT_SCAN_PATH_PATTERNS,
  DEFAULT_SUSPICIOUS_UA_PATTERNS,
  SECURITY_INT_SPECS,
  DEFAULT_SECURITY_POLICY,
  normalizeIp,
  isLoopbackIp,
  matchesIpRuleList,
  isWhitelistedPath,
  compileRegexList,
  matchesAnyRegex,
  normalizeSecurityPolicy
};
