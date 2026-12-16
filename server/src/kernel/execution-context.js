const crypto = require("node:crypto");
const { appError } = require("./errors");
const { normalizeScopes, hasScope } = require("./scopes");

/**
 * Unified ExecutionContext passed into domain services, capabilities, and CLI handlers.
 * Decouples domain execution from Express HTTP request/response objects.
 */
function createExecutionContext(authContext, meta = {}) {
  const auth = authContext && typeof authContext === "object" ? authContext : {};
  const scopes = normalizeScopes(auth.scopes, auth.apiTokenId ? [] : ["*"]);
  const actorType = meta.actorType || auth.actorType || (auth.apiTokenId ? "api_token" : "session");

  const ctx = {
    tenantId: auth.tenantId !== undefined ? Number(auth.tenantId) : null,
    userId: auth.userId !== undefined ? Number(auth.userId) : null,
    username: String(auth.username || ""),
    role: String(auth.role || "owner"),
    accountClass: String(auth.accountClass || "main"),
    isSubAccount: Boolean(auth.isSubAccount),
    actorType,
    apiTokenId: auth.apiTokenId ? Number(auth.apiTokenId) : null,
    apiTokenName: auth.apiTokenName || null,
    deviceId: auth.deviceId ? Number(auth.deviceId) : null,
    planCode: String(auth.planCode || ""),
    subscription: auth.subscription || null,
    features: auth.features || {},
    limits: auth.limits || {},
    credits: auth.credits || null,
    scopes,
    requestId: String(meta.requestId || crypto.randomUUID()),
    idempotencyKey: meta.idempotencyKey ? String(meta.idempotencyKey).trim() : "",
    clientIp: String(meta.clientIp || ""),
    auth,

    hasScope(scope) {
      return hasScope(scopes, scope);
    },

    assertScope(scope) {
      if (!hasScope(scopes, scope)) {
        throw appError(
          `当前凭证缺少所需权限作用域 (${scope})。`,
          403,
          "SCOPE_INSUFFICIENT",
          { required_scope: scope, granted_scopes: scopes }
        );
      }
    },

    assertActiveSubscription() {
      if (ctx.role === "admin") return;
      if (!ctx.subscription || !ctx.subscription.is_active) {
        throw appError("账号订阅已到期或被暂停，请续费后继续使用。", 402, "SUBSCRIPTION_EXPIRED");
      }
    },

    assertFeature(featureKey, friendlyMessage) {
      if (!featureKey || ctx.role === "admin") return;
      ctx.assertActiveSubscription();
      if (ctx.features[featureKey] !== true) {
        throw appError(
          String(friendlyMessage || `当前套餐暂未开放该功能 (${featureKey})，请升级套餐后使用。`),
          403,
          "PLAN_UPGRADE_REQUIRED",
          { missing_feature: featureKey, plan_code: ctx.planCode }
        );
      }
    }
  };

  return Object.freeze(ctx);
}

module.exports = { createExecutionContext };
