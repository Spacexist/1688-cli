const { getQuotaDateString } = require("../../context/quota-calendar");

function authError(message, statusCode, code, details) {
  const error = new Error(String(message || "认证或权限校验失败。"));
  error.statusCode = Number(statusCode || 401);
  error.code = String(code || "AUTH_ERROR");
  if (details !== undefined) {
    error.details = details;
  }
  return error;
}

function parseJsonObject(text, fallback) {
  try {
    const parsed = JSON.parse(String(text || "{}"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : (fallback || {});
  } catch (error) {
    return fallback || {};
  }
}

function pickLatestIsoTimestamp() {
  let bestMs = -1;
  let bestIso = null;
  for (let i = 0; i < arguments.length; i += 1) {
    const raw = arguments[i];
    if (!raw) continue;
    const ms = Date.parse(String(raw));
    if (Number.isFinite(ms) && ms > bestMs) {
      bestMs = ms;
      bestIso = String(raw);
    }
  }
  return bestIso;
}
const PLATFORM_SCORING_KEYS = ["temu", "tk", "shein", "ali1688", "ali1688_similarity"];

function buildDefaultPlanPlatformScoring(features) {
  const allow1688 = Boolean(features && features.allow_1688);
  return {
    temu: { enabled: true, model_id: null, threshold: null },
    tk: { enabled: true, model_id: null, threshold: null },
    shein: { enabled: true, model_id: null, threshold: null },
    ali1688: { enabled: allow1688, model_id: null, threshold: null },
    ali1688_similarity: { enabled: allow1688, model_id: null, threshold: null }
  };
}

function normalizePlanPlatformScoring(raw, features) {
  const defaults = buildDefaultPlanPlatformScoring(features);
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const out = {};
  for (const key of PLATFORM_SCORING_KEYS) {
    const base = defaults[key];
    const incoming = src[key] && typeof src[key] === "object" ? src[key] : {};
    out[key] = {
      enabled: incoming.enabled !== undefined ? Boolean(incoming.enabled) : base.enabled,
      model_id: null,
      threshold: null
    };
  }
  return out;
}

/** Return a customer-safe view of a scoring model without server disk paths or hashes. */
function toPublicModelView(model) {
  if (!model || typeof model !== "object") return null;
  const customThreshold = model.custom_threshold !== null && model.custom_threshold !== undefined && model.custom_threshold !== ""
    && Number.isFinite(Number(model.custom_threshold))
    ? Number(model.custom_threshold)
    : null;
  const variant = String(model.variant || "compact_pca");
  const isLlm = variant.toLowerCase() === "llm";
  const cfg = model.config && typeof model.config === "object" ? model.config : null;
  return {
    id: Number(model.id),
    code: model.code || "",
    name: model.name || "",
    scope: model.scope || "public",
    description: model.description || undefined,
    variant: variant,
    is_llm: isLlm,
    credits_per_item: isLlm && cfg && cfg.credits_per_item !== null && cfg.credits_per_item !== undefined
      ? Number(cfg.credits_per_item)
      : null,
    threshold_default: null,
    custom_threshold: customThreshold,
    effective_threshold: customThreshold,
    is_active_model: Boolean(model.is_active_model)
  };
}

/** Map a list of resolved scoring models into customer-safe DTOs. */
function toPublicModelList(models) {
  return Array.isArray(models) ? models.map(toPublicModelView).filter(Boolean) : [];
}

module.exports = {
  authError,
  parseJsonObject,
  getQuotaDateString,
  pickLatestIsoTimestamp,
  PLATFORM_SCORING_KEYS,
  buildDefaultPlanPlatformScoring,
  normalizePlanPlatformScoring,
  toPublicModelView,
  toPublicModelList
};
