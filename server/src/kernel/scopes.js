/** Canonical capability scopes and preset definitions for RBAC + Agent/CLI Scoped Tokens. */

const VALID_SCOPES = Object.freeze([
  "*",
  "cli:invoke",
  "account:read",
  "products:*",
  "products:read",
  "products:write",
  "canvas:*",
  "canvas:read",
  "canvas:write",
  "canvas:run",
  "operations:*",
  "operations:read",
  "operations:collect",
  "operations:edit",
  "operations:image",
  "operations:approve",
  "operations:export",
  "operations:orders",
  "operations:ship",
  "operations:refund",
  "operations:admin",
  "operations:draft",
  "operations:publish",
  "ali1688:*",
  "ali1688:read",
  "ali1688:scrape",
  "ali1688:publish",
  "ali1688:approve",
  "ali1688:orders",
  "ali1688:traffic",
]);

const VALID_SCOPE_SET = new Set(VALID_SCOPES);

const SCOPE_PRESETS = Object.freeze({
  all: ["*"],
  readonly_cli: [
    "cli:invoke",
    "account:read",
    "products:read",
    "canvas:read",
    "ali1688:read",
  ],
  canvas_products: [
    "cli:invoke",
    "account:read",
    "products:read",
    "products:write",
    "canvas:read",
    "canvas:write",
    "canvas:run"
  ],
  ali1688_ops: [
    "cli:invoke",
    "account:read",
    "products:read",
    "products:write",
    "ali1688:read",
    "ali1688:scrape",
    "ali1688:publish",
    "ali1688:traffic"
  ]
});

/** Only missing legacy values inherit the fallback. Stored empty lists grant nothing. */
function normalizeScopes(raw, fallback = ["*"], strict = false) {
  if (raw == null) return fallback.slice();
  let list = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    const preset = trimmed === "readonly_mcp" ? "readonly_cli" : trimmed;
    if (Object.hasOwn(SCOPE_PRESETS, preset)) return SCOPE_PRESETS[preset].slice();
    if (trimmed.startsWith("[")) {
      try { list = JSON.parse(trimmed); } catch (_) { return []; }
    } else {
      list = trimmed.split(/[\s,]+/);
    }
  }
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    // Existing scoped tokens keep their previous command permissions during upgrade.
    const saved = typeof item === "string" ? item.trim().toLowerCase() : "";
    const scope = saved==="mcp:invoke" ? "cli:invoke" : saved;
    if (!VALID_SCOPE_SET.has(scope)) {
      if (strict) return [];
      continue;
    }
    if (seen.has(scope)) continue;
    seen.add(scope);
    out.push(scope);
  }
  return out;
}

/** Test whether grantedScopes satisfies requiredScope (supports "*" and "<domain>:*"). */
function hasScope(grantedScopes, requiredScope) {
  const target = String(requiredScope || "").trim().toLowerCase();
  if (!target) return true;
  const list = Array.isArray(grantedScopes) ? grantedScopes : normalizeScopes(grantedScopes, []);
  if (!list.length) return false;
  if (list.includes("*") || list.includes(target)) return true;
  const colonIdx = target.indexOf(":");
  if (colonIdx > 0) {
    const domainWildcard = target.slice(0, colonIdx) + ":*";
    if (list.includes(domainWildcard)) return true;
  }
  return false;
}

module.exports = {
  VALID_SCOPES,
  SCOPE_PRESETS,
  normalizeScopes,
  hasScope
};
