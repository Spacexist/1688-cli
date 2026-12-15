const crypto = require("node:crypto");

const { getCurrentRequestContext } = require("../../context/request-context");

/** Own audit rules; cross-domain collaborators are injected by AuthService. */
class AuditService {
  constructor(context, services) {
    this.db = context.db;
    this.services = services;
  }

  serializeBoundedAuditPayload(payload) {
    if (payload === undefined || payload === null) {
      return "{}";
    }
    try {
      const raw = JSON.stringify(payload);
      if (raw.length <= 65536) {
        return raw;
      }
      return JSON.stringify({
        _truncated: true,
        original_length: raw.length,
        preview: raw.slice(0, 8192)
      });
    } catch (_) {
      return "{}";
    }
  }

  writeAuditLog(entry) {
    const item = entry || {};
    try {
      const reqCtx = getCurrentRequestContext();
      const reqMethod = item.requestMethod || (reqCtx && reqCtx.method) || null;
      const reqUrl = item.requestUrl || (reqCtx && reqCtx.url) || null;
      const resolvedIp = item.ip || (reqCtx && reqCtx.ip) || null;
      const reqSnapshot = item.requestPayload !== undefined
        ? item.requestPayload
        : (reqCtx && typeof reqCtx.getRequestSnapshot === "function" ? reqCtx.getRequestSnapshot() : {});
      const respSnapshot = item.responsePayload !== undefined ? item.responsePayload : {};

      const info = this.db.prepare(
        "INSERT INTO audit_logs (tenant_id, user_id, action, resource, meta_json, ip, request_method, request_url, request_json, response_json, created_at) "
        + "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      ).run(
        item.tenantId !== undefined ? item.tenantId : null,
        item.userId !== undefined ? item.userId : null,
        String(item.action || "unknown"),
        item.resource ? String(item.resource) : null,
        JSON.stringify(item.meta || {}),
        resolvedIp ? String(resolvedIp) : null,
        reqMethod ? String(reqMethod) : null,
        reqUrl ? String(reqUrl) : null,
        this.serializeBoundedAuditPayload(reqSnapshot),
        this.serializeBoundedAuditPayload(respSnapshot),
        new Date().toISOString()
      );
      const insertedId = Number(info && info.lastInsertRowid || 0);
      if (insertedId > 0 && item.responsePayload === undefined && reqCtx && Array.isArray(reqCtx.onResponseComplete)) {
        reqCtx.onResponseComplete.push((finalRespSnapshot) => {
          try {
            this.db.prepare("UPDATE audit_logs SET response_json = ? WHERE id = ?")
              .run(this.serializeBoundedAuditPayload(finalRespSnapshot), insertedId);
          } catch (_) {}
        });
      }
    } catch (error) {
      // Audit logging should never mask the main response.
    }
  }
}
module.exports = { AuditService };
