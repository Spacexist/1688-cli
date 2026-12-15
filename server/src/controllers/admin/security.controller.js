const { appError } = require("../../kernel/errors");
const { DEFAULT_SECURITY_POLICY, AUTO_BAN_FLAG_OPTIONS } = require("../../context/security-policy");
/** Own security HTTP endpoints for the admin portal. */
class SecurityController {
  constructor(context) {
    this.auth = context.auth;
    this.trafficLogs = context.trafficLogs;
    this.securityGuard = context.securityGuard;
    this.modelTelemetry = context.modelTelemetry;
  }

  _requireSecurityGuard() {
    if (!this.securityGuard) {
      throw appError("安全守卫服务未启用。", 500, "SECURITY_GUARD_UNAVAILABLE");
    }
    return this.securityGuard;
  }

  listBlockedIps(request, response, next) {
    try {
      const guard = this._requireSecurityGuard();
      response.json({ ok: true, data: { blocked_ips: guard.listBlockedIps() }, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  blockIp(request, response, next) {
    try {
      const guard = this._requireSecurityGuard();
      const body = request.body && typeof request.body === "object" ? request.body : {};
      const entry = guard.blockIp(body.ip, {
        reason: body.reason || "管理员从安全日志手动封禁",
        mode: "manual",
        durationMinutes: body.duration_minutes ? Number(body.duration_minutes) : null,
        adminUserId: request.auth.userId,
        requesterIp: request.clientIp || request.ip,
        allowSelf: Boolean(body.force_self)
      });
      this.auth.writeAuditLog({ userId: request.auth.userId, action: "admin_block_ip", resource: "ip:" + entry.ip, meta: entry, ip: request.clientIp || request.ip });
      response.status(201).json({ ok: true, data: { blocked: entry }, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  unblockIp(request, response, next) {
    try {
      const guard = this._requireSecurityGuard();
      const targetIp = decodeURIComponent(String(request.params.ip || ""));
      const out = guard.unblockIp(targetIp);
      this.auth.writeAuditLog({ userId: request.auth.userId, action: "admin_unblock_ip", resource: "ip:" + out.ip, ip: request.clientIp || request.ip });
      response.json({ ok: true, data: out, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  getSecurityPolicy(request, response, next) {
    try {
      const policy = this.securityGuard && typeof this.securityGuard.getPolicy === "function"
        ? this.securityGuard.getPolicy()
        : this.auth.getSecurityPolicy();
      const locks = this.securityGuard && typeof this.securityGuard.listAccountLocks === "function"
        ? this.securityGuard.listAccountLocks()
        : [];
      response.json({
        ok: true,
        data: {
          policy: policy,
          defaults: DEFAULT_SECURITY_POLICY,
          flag_options: AUTO_BAN_FLAG_OPTIONS,
          account_locks: locks
        },
        error: null,
        meta: { request_id: request.requestId }
      });
    } catch (error) {
      next(error);
    }
  }

  updateSecurityPolicy(request, response, next) {
    try {
      const body = request.body && typeof request.body === "object" ? request.body : {};
      const nextPolicy = this.auth.updateSecurityPolicy(body, request.auth.userId, request.clientIp || request.ip);
      if (this.modelTelemetry) this.modelTelemetry.retentionDays = nextPolicy.log_retention_days;
      if (this.trafficLogs && typeof this.trafficLogs.setRetentionDays === "function") {
        this.trafficLogs.setRetentionDays(nextPolicy.log_retention_days);
      }
      response.json({
        ok: true,
        data: {
          policy: nextPolicy,
          defaults: DEFAULT_SECURITY_POLICY,
          flag_options: AUTO_BAN_FLAG_OPTIONS
        },
        error: null,
        meta: { request_id: request.requestId }
      });
    } catch (error) {
      next(error);
    }
  }

  unlockAccount(request, response, next) {
    try {
      const guard = this._requireSecurityGuard();
      const targetUser = decodeURIComponent(String(request.params.username || ""));
      const out = guard.unlockAccount(targetUser);
      this.auth.writeAuditLog({
        userId: request.auth.userId,
        action: "admin_unlock_account",
        resource: "user:" + out.username,
        meta: out,
        ip: request.clientIp || request.ip
      });
      response.json({ ok: true, data: out, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }
}
module.exports = { SecurityController };
