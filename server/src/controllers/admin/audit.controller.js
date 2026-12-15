/** Own audit HTTP endpoints for the admin portal. */
class AuditController {
  constructor(context) {
    this.auth = context.auth;
    this.analytics = context.analytics;
  }

  listAuditLogs(request, response, next) {
    try {
      const q = request.query || {};
      const out = this.analytics.queryAuditLogs({
        limit: q.limit || 80,
        offset: q.offset || 0,
        username: q.username,
        action: q.action,
        category: q.category,
        ip: q.ip,
        date: q.date,
        date_from: q.date_from,
        date_to: q.date_to,
        start_at: q.start_at,
        end_at: q.end_at,
        q: q.q
      });
      response.json({
        ok: true,
        data: {
          logs: out.logs,
          total: out.total,
          limit: out.limit,
          offset: out.offset,
          available_actions: out.available_actions
        },
        error: null,
        meta: { request_id: request.requestId }
      });
    } catch (error) {
      next(error);
    }
  }

  exportAuditLogs(request, response, next) {
    try {
      const q = request.query || {};
      const out = this.analytics.queryAuditLogs({
        limit: q.limit || 500,
        offset: 0,
        username: q.username,
        action: q.action,
        category: q.category,
        ip: q.ip,
        date: q.date,
        date_from: q.date_from,
        date_to: q.date_to,
        start_at: q.start_at,
        end_at: q.end_at,
        q: q.q
      });
      const format = String(q.format || "json").toLowerCase();
      this.auth.writeAuditLog({
        userId: request.auth.userId,
        action: "admin_export_audit_logs",
        resource: "audit_logs",
        meta: { format: format, count: out.logs.length, filters: { username: q.username || "", action: q.action || "", ip: q.ip || "", date: q.date || "" } },
        ip: request.clientIp || request.ip
      });
      const fileStamp = new Date().toISOString().slice(0, 10);
      response.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
      if (format === "csv") {
        const csvCell = (val) => "\"" + String(val === undefined || val === null ? "" : val).replace(/"/g, "\"\"") + "\"";
        const lines = ["id,created_at,username,action,resource,request_method,request_url,ip,meta_json,request_json,response_json"];
        for (const r of out.logs) {
          lines.push([
            r.id,
            r.created_at,
            r.username,
            r.action,
            r.resource,
            r.request_method || "",
            r.request_url || "",
            r.ip,
            JSON.stringify(r.meta || {}),
            JSON.stringify(r.req || {}),
            JSON.stringify(r.resp || {})
          ].map(csvCell).join(","));
        }
        response.setHeader("Content-Disposition", `attachment; filename="audit-logs-${fileStamp}.csv"`);
        response.setHeader("Content-Type", "text/csv; charset=utf-8");
        response.send("\uFEFF" + lines.join("\n"));
        return;
      }
      response.setHeader("Content-Disposition", `attachment; filename="audit-logs-${fileStamp}.json"`);
      response.setHeader("Content-Type", "application/json; charset=utf-8");
      response.send(JSON.stringify({ exported_at: new Date().toISOString(), total: out.total, logs: out.logs }, null, 2));
    } catch (error) {
      next(error);
    }
  }
}
module.exports = { AuditController };
