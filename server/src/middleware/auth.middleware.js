const { runWithTenantContext } = require("../db/tenant-context");
const { hasScope } = require("../kernel/scopes");
const ApiPolicy = require("../../../shared/api-policy");

/** Build Express authentication, RBAC, subscription, maintenance, RPM and quota middlewares. */
function createAuthMiddleware(authService, securityGuard) {
  /** Require a valid Bearer JWT or sk-... API Token, verify user/device validity, and bind tenant AsyncLocalStorage. */
  function requireAuth(request, response, next) {
    try {
      const authContext = request._verifiedAuth || authService.verifyBearerRequest(request.get("Authorization"), request.clientIp || request.ip);
      request.auth = authContext;
      if (authContext.restricted) {
        const path=String(request.originalUrl||request.url).split("?")[0];
        const limited=/^\/api\/v1\/(?:toolbox|images|provider)(?:\/|$)/i.test(path) && !hasScope(authContext.scopes,"canvas:run");
        const blocked=/^\/api\/v1\/exports\//i.test(path) && !hasScope(authContext.scopes,"operations:export");
        if (limited || blocked) throw Object.assign(new Error("无此操作权限。"),{statusCode:403,code:"SCOPE_INSUFFICIENT"});
      }
      runWithTenantContext(authContext, function continueAuthenticatedRequest() {
        next();
      });
    } catch (error) {
      next(error);
    }
  }

  /** Account administration needs an interactive session; API keys only authorize business calls. */
  function requireSession(request, response, next) {
    if (!request.auth || request.auth.apiTokenId) {
      const err = new Error("此操作需要登录会话，请使用账号密码登录。 ");
      err.statusCode = request.auth ? 403 : 401;
      err.code = request.auth ? "SESSION_REQUIRED" : "AUTH_REQUIRED";
      return next(err);
    }
    next();
  }

  /** Require active trial/paid subscription, enforce maintenance switch & per-tenant RPM ceiling (admins exempt). */
  function requireActiveSubscription(request, response, next) {
    const auth = request.auth;
    if (!auth) {
      const err = new Error("未登录。");
      err.statusCode = 401;
      err.code = "AUTH_REQUIRED";
      next(err);
      return;
    }
    if (auth.role !== "admin" && typeof authService.getAnnouncementSettings === "function") {
      const ann = authService.getAnnouncementSettings();
      if (ann && ann.maintenance_mode) {
        const err = new Error(String(ann.maintenance_message || "系统正在维护升级，请稍后再试。"));
        err.statusCode = 503;
        err.code = "SERVICE_MAINTENANCE";
        next(err);
        return;
      }
    }
    if (auth.role !== "admin" && (!auth.subscription || !auth.subscription.is_active)) {
      const err = new Error("账号订阅已到期或被暂停，请续费后继续使用。");
      err.statusCode = 402;
      err.code = "SUBSCRIPTION_EXPIRED";
      next(err);
      return;
    }
    if (securityGuard && !request._rpmChecked) {
      try {
        request._rpmChecked = true;
        const category = ApiPolicy.category(request.method, request.originalUrl || request.url || request.path);
        const policy = typeof authService.getApiPolicy === "function" ? authService.getApiPolicy() : ApiPolicy.DEFAULTS;
        const configured = Number(policy[category + "_rpm"] || 0);
        const limit = configured || Number(auth.limits && auth.limits.rpm_limit || 0);
        request.rpmCategory = category;
        const budget = securityGuard.enforceTenantRpm(auth.tenantId, limit, auth.role, category);
        if (response.setHeader && budget.remaining !== undefined) {
          response.setHeader("X-RateLimit-Bucket", category);
          response.setHeader("X-RateLimit-Remaining", String(budget.remaining));
        }
      } catch (rpmError) {
        next(rpmError);
        return;
      }
    }
    next();
  }

  /** Restrict route access to specific user roles such as admin. */
  function requireRole() {
    const allowed = Array.prototype.slice.call(arguments);
    return function enforceRole(request, response, next) {
      if (!request.auth) {
        const err = new Error("未登录。");
        err.statusCode = 401;
        err.code = "AUTH_REQUIRED";
        next(err);
        return;
      }
      if (allowed.indexOf(request.auth.role) < 0) {
        const err = new Error("无权限访问该管理接口。");
        err.statusCode = 403;
        err.code = "FORBIDDEN";
        next(err);
        return;
      }
      next();
    };
  }

  /** Require one boolean plan feature flag (e.g. export_enabled, allow_1688, allow_image_edit, allow_toolbox). */
  function requireFeature(featureKey, friendlyMessage) {
    return function enforcePlanFeature(request, response, next) {
      const auth = request.auth;
      if (!auth) {
        const err = new Error("未登录。");
        err.statusCode = 401;
        err.code = "AUTH_REQUIRED";
        next(err);
        return;
      }
      if (auth.role === "admin") {
        next();
        return;
      }
      if (!auth.subscription || !auth.subscription.is_active) {
        const err = new Error("账号订阅已到期或被暂停。");
        err.statusCode = 402;
        err.code = "SUBSCRIPTION_EXPIRED";
        next(err);
        return;
      }
      const features = auth.features || {};
      if (features[featureKey] !== true) {
        const err = new Error(String(friendlyMessage || "当前套餐不支持该功能，请升级套餐后使用。"));
        err.statusCode = 403;
        err.code = "PLAN_UPGRADE_REQUIRED";
        err.details = { missing_feature: featureKey, plan_code: auth.planCode };
        next(err);
        return;
      }
      next();
    };
  }

  /** Require a capability scope on API tokens (interactive user sessions carry wildcard ["*"]). */
  function requireScope(scope) {
    return function enforceScope(request, response, next) {
      const auth = request.auth;
      if (!auth) {
        const err = new Error("未登录。");
        err.statusCode = 401;
        err.code = "AUTH_REQUIRED";
        next(err);
        return;
      }
      const granted = Array.isArray(auth.scopes) ? auth.scopes : (auth.apiTokenId ? [] : ["*"]);
      if (!hasScope(granted, scope)) {
        const err = new Error(`当前 API Key 缺少所需权限作用域 (${scope})。`);
        err.statusCode = 403;
        err.code = "SCOPE_INSUFFICIENT";
        err.details = { required_scope: scope, granted_scopes: granted };
        next(err);
        return;
      }
      next();
    };
  }

  return {
    requireAuth: requireAuth,
    requireSession: requireSession,
    requireActiveSubscription: requireActiveSubscription,
    requireRole: requireRole,
    requireFeature: requireFeature,
    requireScope: requireScope
  };
}

module.exports = {
  createAuthMiddleware: createAuthMiddleware
};
