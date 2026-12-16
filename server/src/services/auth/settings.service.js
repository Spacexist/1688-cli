const ApiPolicy = require("../../../../shared/api-policy");
const {
  DEFAULT_REGISTRATION_SETTINGS,
  DEFAULT_ANNOUNCEMENT_SETTINGS,
  DEFAULT_IMAGE_QUEUE_SETTINGS
} = require("../../db/sqlite");
const { DEFAULT_SECURITY_POLICY, normalizeSecurityPolicy } = require("../../context/security-policy");
const cryptoService = require("../crypto.service");
const { authError, parseJsonObject } = require("./auth-support");

function maskSecretValue(raw) {
  const s = String(raw || "");
  if (!s) return "";
  return s.length <= 8 ? "••••••" : (s.slice(0, 4) + "••••••" + s.slice(-4));
}

/** Own clean system settings rules (registration, announcement, security, API policy, endpoints, image queue). */
class SettingsService {
  constructor(context, services, apiPolicyDefaults) {
    this.apiPolicyDefaults = apiPolicyDefaults;
    this.db = context.db;
    this.encryptionMasterKey = context.encryptionMasterKey;
    this.securityGuard = context.securityGuard;
    this.services = services;
  }

  getApiPolicy(defaults = this.apiPolicyDefaults) {
    const row = this.db.prepare("SELECT value_json FROM system_settings WHERE key = 'api_policy'").get();
    return ApiPolicy.normalize(row ? parseJsonObject(row.value_json, {}) : {}, defaults);
  }

  updateApiPolicy(patch, adminUserId, ip) {
    const next = ApiPolicy.normalize(patch, this.getApiPolicy(), true);
    this.db.prepare(
      "INSERT INTO system_settings(key, value_json, updated_at) VALUES ('api_policy', ?, ?) "
      + "ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at"
    ).run(JSON.stringify(next), new Date().toISOString());
    this.services.audit.writeAuditLog({ userId: adminUserId, action: "admin_update_api_policy", resource: "api_policy", meta: next, ip });
    return next;
  }

  getRegistrationSettings() {
    try {
      const row = this.db.prepare("SELECT value_json FROM system_settings WHERE key = 'registration'").get();
      const parsed = row ? parseJsonObject(row.value_json, {}) : {};
      return {
        enabled: parsed.enabled !== undefined ? Boolean(parsed.enabled) : Boolean(DEFAULT_REGISTRATION_SETTINGS.enabled),
        default_plan_code: String(parsed.default_plan_code || DEFAULT_REGISTRATION_SETTINGS.default_plan_code || "trial"),
        valid_days: Math.max(1, Math.min(3650, Math.floor(Number(parsed.valid_days ?? DEFAULT_REGISTRATION_SETTINGS.valid_days ?? 3)))),
        initial_credits: Math.max(0, Math.floor(Number(parsed.initial_credits ?? DEFAULT_REGISTRATION_SETTINGS.initial_credits ?? 100))),
        max_registrations_per_ip_day: Math.max(1, Math.min(200, Math.floor(Number(parsed.max_registrations_per_ip_day ?? DEFAULT_REGISTRATION_SETTINGS.max_registrations_per_ip_day ?? 5))))
      };
    } catch (_) {
      return Object.assign({}, DEFAULT_REGISTRATION_SETTINGS);
    }
  }

  updateRegistrationSettings(patch, adminUserId) {
    const curr = this.getRegistrationSettings();
    const src = patch && typeof patch === "object" ? patch : {};
    const next = {
      enabled: src.enabled !== undefined ? Boolean(src.enabled) : curr.enabled,
      default_plan_code: src.default_plan_code ? String(src.default_plan_code).trim() : curr.default_plan_code,
      valid_days: src.valid_days !== undefined ? Math.max(1, Math.min(3650, Math.floor(Number(src.valid_days)))) : curr.valid_days,
      initial_credits: src.initial_credits !== undefined ? Math.max(0, Math.floor(Number(src.initial_credits))) : curr.initial_credits,
      max_registrations_per_ip_day: src.max_registrations_per_ip_day !== undefined
        ? Math.max(1, Math.min(200, Math.floor(Number(src.max_registrations_per_ip_day))))
        : curr.max_registrations_per_ip_day
    };
    const planExists = this.db.prepare("SELECT id FROM plans WHERE code = ? AND is_active = 1").get(next.default_plan_code);
    if (!planExists) {
      throw authError("默认注册套餐不存在：" + next.default_plan_code, 400, "PLAN_NOT_FOUND");
    }
    const now = new Date().toISOString();
    this.db.prepare(
      "INSERT INTO system_settings (key, value_json, updated_at) VALUES ('registration', ?, ?) "
      + "ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at"
    ).run(JSON.stringify(next), now);
    this.services.audit.writeAuditLog({ userId: adminUserId || null, action: "admin_update_registration", resource: "registration", meta: next });
    return next;
  }

  getAnnouncementSettings() {
    try {
      const row = this.db.prepare("SELECT value_json FROM system_settings WHERE key = 'announcement'").get();
      const parsed = row ? parseJsonObject(row.value_json, {}) : {};
      return {
        enabled: Boolean(parsed.enabled),
        level: ["info", "warn", "error"].includes(String(parsed.level)) ? String(parsed.level) : "info",
        title: String(parsed.title || "").slice(0, 120),
        message: String(parsed.message || "").slice(0, 600),
        maintenance_mode: Boolean(parsed.maintenance_mode),
        updated_at: row ? row.updated_at : null
      };
    } catch (_) {
      return Object.assign({}, DEFAULT_ANNOUNCEMENT_SETTINGS, { updated_at: null });
    }
  }

  updateAnnouncementSettings(patch, adminUserId) {
    const curr = this.getAnnouncementSettings();
    const src = patch && typeof patch === "object" ? patch : {};
    const next = {
      enabled: src.enabled !== undefined ? Boolean(src.enabled) : curr.enabled,
      level: ["info", "warn", "error"].includes(String(src.level)) ? String(src.level) : curr.level,
      title: src.title !== undefined ? String(src.title).trim().slice(0, 120) : curr.title,
      message: src.message !== undefined ? String(src.message).trim().slice(0, 600) : curr.message,
      maintenance_mode: src.maintenance_mode !== undefined ? Boolean(src.maintenance_mode) : curr.maintenance_mode
    };
    const now = new Date().toISOString();
    this.db.prepare(
      "INSERT INTO system_settings (key, value_json, updated_at) VALUES ('announcement', ?, ?) "
      + "ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at"
    ).run(JSON.stringify(next), now);
    this.services.audit.writeAuditLog({ userId: adminUserId || null, action: "admin_update_announcement", resource: "announcement", meta: next });
    return Object.assign({}, next, { updated_at: now });
  }

  getPublicConfig() {
    const reg = this.getRegistrationSettings();
    const ann = this.getAnnouncementSettings();
    const rates = this.services.billing && typeof this.services.billing.getBillingRates === "function"
      ? this.services.billing.getBillingRates() : {};
    const plans = this.services.accounts && typeof this.services.accounts.listPlans === "function"
      ? this.services.accounts.listPlans() : [];
    return {
      registration_enabled: reg.enabled,
      default_plan_code: reg.default_plan_code,
      valid_days: reg.valid_days,
      initial_credits: reg.initial_credits,
      announcement: ann,
      billing_rates: {
        credits_per_yuan: Number(rates.credits_per_yuan || 10),
        tuba_image_cost: Number(rates.tuba_image_cost ?? 10),
        kimi_brief_cost: Number(rates.kimi_brief_cost ?? 2),
        canvas_plan_cost: Number(rates.canvas_plan_cost ?? rates.kimi_brief_cost ?? 2),
        canvas_plan_always: rates.canvas_plan_always === undefined ? true : Boolean(rates.canvas_plan_always),
        kimi_listing_cost: Number(rates.kimi_listing_cost ?? 3),
        kimi_billing_mode: rates.kimi_billing_mode === "token" ? "token" : "fixed",
        kimi_credits_per_1k_tokens: Number(rates.kimi_credits_per_1k_tokens ?? 2)
      },
      plans
    };
  }

  getSecurityPolicy() {
    try {
      const row = this.db.prepare("SELECT value_json FROM system_settings WHERE key = 'security_policy'").get();
      const parsed = row ? parseJsonObject(row.value_json, {}) : {};
      return normalizeSecurityPolicy(parsed, DEFAULT_SECURITY_POLICY, { strict: false });
    } catch (_) {
      return normalizeSecurityPolicy({}, DEFAULT_SECURITY_POLICY, { strict: false });
    }
  }

  updateSecurityPolicy(patch, adminUserId, adminIp) {
    const curr = this.getSecurityPolicy();
    const next = normalizeSecurityPolicy(patch, curr, {
      strict: true,
      onValidationError: (msg) => { throw authError(msg, 400, "INVALID_SECURITY_POLICY"); }
    });
    const now = new Date().toISOString();
    this.db.prepare(
      "INSERT INTO system_settings (key, value_json, updated_at) VALUES ('security_policy', ?, ?) "
      + "ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at"
    ).run(JSON.stringify(next), now);
    if (this.securityGuard && typeof this.securityGuard.applyPolicy === "function") {
      this.securityGuard.applyPolicy(next);
    }
    this.services.audit.writeAuditLog({
      userId: adminUserId || null,
      action: "admin_update_security_policy",
      resource: "security_policy",
      meta: next,
      ip: adminIp || null
    });
    return next;
  }

  getDraftConcurrency() {
    const row=this.db.prepare("SELECT value_json FROM system_settings WHERE key='ali1688_draft_concurrency'").get();
    const value=parseJsonObject(row?.value_json, {})?.per_shop;
    return Number.isInteger(value) && value>=1 && value<=5 ? value : 5;
  }

  updateDraftConcurrency(value,adminUserId) {
    if(!Number.isInteger(value)||value<1||value>5)
      throw authError("单店草稿上传并发须为 1 到 5 的整数。",400,"DRAFT_CONCURRENCY_INVALID");
    const policy={per_shop:value};
    this.db.prepare("INSERT INTO system_settings(key,value_json,updated_at) VALUES ('ali1688_draft_concurrency',?,?) "+
      "ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at")
      .run(JSON.stringify(policy),new Date().toISOString());
    this.services.audit.writeAuditLog({userId:adminUserId,action:"admin_update_draft_concurrency",resource:"ali1688_draft_concurrency",meta:policy});
    return value;
  }

  getImageQueueSettings() {
    const fallback = DEFAULT_IMAGE_QUEUE_SETTINGS;
    try {
      const row = this.db.prepare("SELECT value_json FROM system_settings WHERE key = 'image_queue_policy'").get();
      const parsed = row ? parseJsonObject(row.value_json, {}) : {};
      const clamp = (val, min, max, def) => {
        const n = Number(val);
        return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.floor(n))) : def;
      };
      const serverMax = clamp(parsed.server_max_concurrency ?? parsed.concurrency, 1, 5000, fallback.server_max_concurrency);
      const perAcc = Math.min(serverMax, clamp(parsed.per_account_max_concurrency ?? parsed.per_account_concurrency, 1, 500, fallback.per_account_max_concurrency));
      const submitMs = clamp(parsed.submit_interval_ms, 0, 10000, fallback.submit_interval_ms);
      return {
        server_max_concurrency: serverMax,
        per_account_max_concurrency: perAcc,
        concurrency: serverMax,
        per_account_concurrency: perAcc,
        submit_interval_ms: submitMs
      };
    } catch (_) {
      return { ...fallback };
    }
  }

  updateImageQueueSettings(patch, adminUserId) {
    const curr = this.getImageQueueSettings();
    const src = patch && typeof patch === "object" ? patch : {};
    const parseBound = (raw, min, max, fallback, label) => {
      if (raw === undefined || raw === null || raw === "") return fallback;
      const n = Number(raw);
      if (!Number.isFinite(n) || n < min || n > max) {
        throw authError(`${label}需在 ${min} ~ ${max} 之间。`, 400, "INVALID_IMAGE_CONCURRENCY");
      }
      return Math.floor(n);
    };
    const serverMax = parseBound(src.server_max_concurrency ?? src.concurrency, 1, 5000, curr.server_max_concurrency, "全局生图并发上限");
    const perAcc = parseBound(src.per_account_max_concurrency ?? src.per_account_concurrency, 1, 500, curr.per_account_max_concurrency, "单账号生图并发上限");
    const submitMs = parseBound(src.submit_interval_ms, 0, 10000, curr.submit_interval_ms, "提交节流间隔(ms)");
    const next = {
      server_max_concurrency: serverMax,
      per_account_max_concurrency: Math.min(serverMax, perAcc),
      concurrency: serverMax,
      per_account_concurrency: Math.min(serverMax, perAcc),
      submit_interval_ms: submitMs
    };
    const now = new Date().toISOString();
    this.db.prepare(
      "INSERT INTO system_settings (key, value_json, updated_at) VALUES ('image_queue_policy', ?, ?) "
      + "ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at"
    ).run(JSON.stringify(next), now);
    this.services.audit.writeAuditLog({ userId: adminUserId || null, action: "admin_update_image_concurrency", resource: "image_queue_policy", meta: next });
    return next;
  }

  getEndpointOverrides() {
    try {
      const row = this.db.prepare("SELECT value_json FROM system_settings WHERE key = 'provider_endpoints'").get();
      if (!row || !row.value_json) return { image: {}, kimi: {} };
      const raw = parseJsonObject(row.value_json, {});
      const decryptKey = (enc) => {
        if (!enc) return "";
        try { return cryptoService.decryptText(String(enc), this.encryptionMasterKey); } catch (_) { return ""; }
      };
      const img = raw.image && typeof raw.image === "object" ? Object.assign({}, raw.image) : {};
      if (img.apikey_enc) img.apikey = decryptKey(img.apikey_enc);
      delete img.apikey_enc;

      const kimi = raw.kimi && typeof raw.kimi === "object" ? Object.assign({}, raw.kimi) : {};
      if (kimi.apikey_enc) kimi.apikey = decryptKey(kimi.apikey_enc);
      delete kimi.apikey_enc;

      return { image: img, kimi };
    } catch (_) {
      return { image: {}, kimi: {} };
    }
  }

  mergeEndpointOverridesIntoConfig(baseConfig) {
    const cfg = Object.assign({}, baseConfig || {});
    const ov = this.getEndpointOverrides();
    const imgOv = ov.image || {};
    const kimiOv = ov.kimi || {};

    cfg.image = Object.assign({}, cfg.image || {});
    for (const k of ["baseurl", "endpoint", "model", "quality", "generation_size", "apikey"]) {
      if (imgOv[k] !== undefined && String(imgOv[k]).trim() !== "") cfg.image[k] = String(imgOv[k]).trim();
    }
    cfg.kimi = Object.assign({}, cfg.kimi || {});
    for (const k of ["baseurl", "endpoint", "model", "apikey"]) {
      if (kimiOv[k] !== undefined && String(kimiOv[k]).trim() !== "") cfg.kimi[k] = String(kimiOv[k]).trim();
    }
    if (kimiOv.timeout_ms !== undefined && Number(kimiOv.timeout_ms) > 0) {
      cfg.kimi.timeout_ms = Math.max(5000, Math.min(600000, Number(kimiOv.timeout_ms)));
    }
    const queuePolicy = this.getImageQueueSettings();
    cfg.image_queue = Object.assign({}, cfg.image_queue || {}, queuePolicy);
    cfg.api_policy = this.getApiPolicy(cfg.api_policy);
    return cfg;
  }

  getAdminEndpointsView(effectiveConfig) {
    const cfg = effectiveConfig || {};
    const img = cfg.image || {};
    const kimi = cfg.kimi || {};
    return {
      image: {
        baseurl: img.baseurl || "",
        endpoint: img.endpoint || "",
        model: img.model || "",
        quality: img.quality || "high",
        generation_size: img.generation_size || "1024x1024",
        has_apikey: Boolean(img.apikey),
        apikey_masked: maskSecretValue(img.apikey)
      },
      kimi: {
        baseurl: kimi.baseurl || "",
        endpoint: kimi.endpoint || "",
        model: kimi.model || "",
        timeout_ms: Number(kimi.timeout_ms || 600000),
        has_apikey: Boolean(kimi.apikey),
        apikey_masked: maskSecretValue(kimi.apikey)
      }
    };
  }

  updateEndpointOverrides(patch, adminUserId) {
    const src = patch && typeof patch === "object" ? patch : {};
    const existingRow = this.db.prepare("SELECT value_json FROM system_settings WHERE key = 'provider_endpoints'").get();
    const stored = existingRow ? parseJsonObject(existingRow.value_json, {}) : {};
    const next = {
      image: stored.image && typeof stored.image === "object" ? Object.assign({}, stored.image) : {},
      kimi: stored.kimi && typeof stored.kimi === "object" ? Object.assign({}, stored.kimi) : {}
    };
    if (src.image && typeof src.image === "object") {
      for (const k of ["baseurl", "endpoint", "model", "quality", "generation_size"]) {
        if (src.image[k] !== undefined) next.image[k] = String(src.image[k]).trim();
      }
      if (src.image.apikey !== undefined && String(src.image.apikey).trim() !== "" && !String(src.image.apikey).includes("••••")) {
        next.image.apikey_enc = cryptoService.encryptText(String(src.image.apikey).trim(), this.encryptionMasterKey);
      }
      delete next.image.apikey;
    }
    if (src.kimi && typeof src.kimi === "object") {
      for (const k of ["baseurl", "endpoint", "model"]) {
        if (src.kimi[k] !== undefined) next.kimi[k] = String(src.kimi[k]).trim();
      }
      if (src.kimi.timeout_ms !== undefined && Number(src.kimi.timeout_ms) > 0) {
        next.kimi.timeout_ms = Math.max(5000, Math.min(600000, Number(src.kimi.timeout_ms)));
      }
      if (src.kimi.apikey !== undefined && String(src.kimi.apikey).trim() !== "" && !String(src.kimi.apikey).includes("••••")) {
        next.kimi.apikey_enc = cryptoService.encryptText(String(src.kimi.apikey).trim(), this.encryptionMasterKey);
      }
      delete next.kimi.apikey;
    }
    const now = new Date().toISOString();
    this.db.prepare(
      "INSERT INTO system_settings (key, value_json, updated_at) VALUES ('provider_endpoints', ?, ?) "
      + "ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at"
    ).run(JSON.stringify(next), now);
    this.services.audit.writeAuditLog({ userId: adminUserId || null, action: "admin_update_endpoints", resource: "provider_endpoints", meta: { updated_keys: Object.keys(src) } });
    return this.getEndpointOverrides();
  }
}

module.exports = { SettingsService };
