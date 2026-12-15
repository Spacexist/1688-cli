const { AsyncLocalStorage } = require("node:async_hooks");

const tenantStorage = new AsyncLocalStorage();

/** Run an async or sync callback bound to one authenticated tenant/user context. */
function runWithTenantContext(context, fn) {
  if (!context || !Number.isFinite(Number(context.tenantId)) || Number(context.tenantId) <= 0) {
    throw createTenantContextError("缺少有效的租户上下文。");
  }
  const normalized = Object.assign({}, context, {
    tenantId: Number(context.tenantId),
    userId: context.userId !== undefined && context.userId !== null ? Number(context.userId) : null
  });
  return tenantStorage.run(normalized, fn);
}

/** Return the active tenant context, or null when executing outside an authenticated scope. */
function getTenantContext() {
  return tenantStorage.getStore() || null;
}

/** Create a consistent error for unguarded cross-tenant or contextless execution. */
function createTenantContextError(message) {
  const error = new Error(String(message || "未绑定租户上下文，已拒绝访问数据。"));
  error.statusCode = 500;
  error.code = "TENANT_CONTEXT_MISSING";
  return error;
}

/** Resolve one required positive numeric tenantId from explicit parameter or AsyncLocalStorage. */
function requireTenantId(explicitTenantId) {
  const candidate = explicitTenantId !== undefined && explicitTenantId !== null
    ? Number(explicitTenantId)
    : Number(getTenantContext() && getTenantContext().tenantId);
  if (!Number.isFinite(candidate) || candidate <= 0) {
    throw createTenantContextError("数据访问缺少 tenantId，已被多租户安全屏障拦截。");
  }
  return candidate;
}

/** Resolve the full active auth context or throw 401 when missing. */
function requireAuthContext() {
  const ctx = getTenantContext();
  if (!ctx || !Number.isFinite(Number(ctx.tenantId)) || !Number.isFinite(Number(ctx.userId))) {
    const error = new Error("未登录或认证上下文无效。");
    error.statusCode = 401;
    error.code = "AUTH_REQUIRED";
    throw error;
  }
  return ctx;
}

module.exports = {
  runWithTenantContext: runWithTenantContext,
  getTenantContext: getTenantContext,
  requireTenantId: requireTenantId,
  requireAuthContext: requireAuthContext
};
