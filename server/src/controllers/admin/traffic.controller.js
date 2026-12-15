const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { appError } = require("../../kernel/errors");
/** Own traffic HTTP endpoints for the admin portal. */
class TrafficController {
  constructor(context) {
    this.auth = context.auth;
    this.trafficLogs = context.trafficLogs;
    this.securityGuard = context.securityGuard;
    this.toolbox = context.toolbox;
    this.diagnostics = context.diagnostics || null;
  }

  async getTrafficLogs(request, response, next) {
    try {
      const securityPolicy = this.securityGuard && typeof this.securityGuard.getPolicy === "function"
        ? this.securityGuard.getPolicy()
        : this.auth.getSecurityPolicy();
      const accountLocks = this.securityGuard && typeof this.securityGuard.listAccountLocks === "function"
        ? this.securityGuard.listAccountLocks()
        : [];
      if (!this.trafficLogs) {
        response.json({
          ok: true,
          data: {
            total_requests: 0,
            suspicious_ips: [],
            top_users: [],
            top_endpoints: [],
            events: [],
            blocked_ips: [],
            account_locks: accountLocks,
            security_policy: securityPolicy
          },
          error: null,
          meta: { request_id: request.requestId }
        });
        return;
      }
      const q = request.query || {};
      if (this.trafficLogs.prepareQuery) await this.trafficLogs.prepareQuery(q);
      const data = this.trafficLogs.getAnalytics({
        minutes: q.minutes,
        date: q.date, date_from: q.date_from, date_to: q.date_to,
        start_at: q.start_at, end_at: q.end_at,
        ip: q.ip,
        flag: q.flag,
        routeGroup: q.route_group,
        username: q.username,
        tenantId: q.tenant_id,
        statusClass: q.status,
        q: q.q,
        onlySuspicious: String(q.only_suspicious || "") === "1" || String(q.only_suspicious || "") === "true",
        onlyCore: String(q.only_core || "") === "1" || String(q.only_core || "") === "true",
        page: q.page,
        offset: q.offset,
        limit: q.limit
      });
      data.blocked_ips = this.securityGuard ? this.securityGuard.listBlockedIps() : [];
      data.account_locks = accountLocks;
      data.security_policy = securityPolicy;
      response.json({ ok: true, data: data, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  /** Return full sanitized HTTP request/response payload and lifecycle trace for one request_id. */
  getTrafficEventDetail(request, response, next) {
    try {
      const rid = String(request.params && request.params.requestId || "").trim();
      const detail = this.trafficLogs && typeof this.trafficLogs.getRequestDetail === "function"
        ? this.trafficLogs.getRequestDetail(rid)
        : { event: null, req: null, resp: null };
      const diagService = this.diagnostics && this.diagnostics.diagnostics ? this.diagnostics.diagnostics : null;
      const chain = diagService && typeof diagService.getLogs === "function"
        ? diagService.getLogs().filter((item) => String(item && item.request_id || "") === rid)
        : [];
      let reqObj = detail.req;
      let respObj = detail.resp;
      for (const item of chain) {
        const p = item && item.payload;
        if (!p || typeof p !== "object") continue;
        if (!reqObj && p.req) reqObj = p.req;
        if (!respObj && p.resp) respObj = p.resp;
      }
      response.setHeader("Cache-Control", "no-store");
      response.json({
        ok: true,
        data: {
          request_id: rid,
          event: detail.event || null,
          req: reqObj || null,
          resp: respObj || null,
          chain: chain
        },
        error: null,
        meta: { request_id: request.requestId }
      });
    } catch (error) {
      next(error);
    }
  }

  async getTrafficAiReport(request, response, next) {
    try {
      const q = request.query || {};
      if (this.trafficLogs?.prepareQuery) await this.trafficLogs.prepareQuery(q);
      if (String(q.format || "") === "jsonl" && this.trafficLogs?.archive) {
        const iterator = this.trafficLogs.archive.iterate({
          ...q,
          minutes: q.minutes ?? 120,
          routeGroup: q.route_group,
          statusClass: q.status,
          tenantId: q.tenant_id,
          onlySuspicious: String(q.only_suspicious || "") === "1" || String(q.only_suspicious || "") === "true"
        });
        const rangeLabel = (q.date_from || q.date_to) ? `${q.date_from || "start"}_${q.date_to || "now"}` : (q.date || "window");
        this.auth.writeAuditLog({
          userId: request.auth.userId,
          action: "admin_export_traffic_logs",
          resource: "traffic:" + rangeLabel,
          meta: { format: "jsonl", date_from: q.date_from || null, date_to: q.date_to || null, only_suspicious: String(q.only_suspicious || "") === "1" || String(q.only_suspicious || "") === "true" },
          ip: request.clientIp || request.ip
        });
        response.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
        response.setHeader("Content-Disposition", `attachment; filename="traffic-${String(rangeLabel).replace(/[^0-9a-zA-Z_-]/g, "")}.jsonl"`);
        async function *lines() {
          let batch = 0;
          for (const event of iterator) {
            yield JSON.stringify(event) + "\n";
            if (++batch % 200 === 0) await new Promise(resolve => setImmediate(resolve));
          }
        }
        await pipeline(Readable.from(lines()), response);
        return;
      }
      if (String(q.format || "") === "jsonl" && this.trafficLogs) {
        const filePath = this.trafficLogs.getDailyFilePath(q.date);
        const filename = "traffic-" + (q.date || new Date().toISOString().slice(0, 10)) + ".jsonl";
        this.auth.writeAuditLog({
          userId: request.auth.userId,
          action: "admin_export_traffic_logs",
          resource: "traffic:" + (q.date || "today"),
          meta: { format: "jsonl" },
          ip: request.clientIp || request.ip
        });
        response.setHeader("Content-Disposition", "attachment; filename=\"" + filename + "\"");
        response.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
        const content = require("node:fs").existsSync(filePath) ? require("node:fs").readFileSync(filePath, "utf8") : "";
        response.send(content);
        return;
      }
      const bundle = this.trafficLogs
        ? this.trafficLogs.buildAiAnalysisBundle({ minutes: q.minutes ?? 120, date: q.date, date_from: q.date_from, date_to: q.date_to, start_at: q.start_at, end_at: q.end_at })
        : { report: {}, ai_prompt: "暂无流量数据。" };
      if (String(q.download || "") === "1") {
        this.auth.writeAuditLog({
          userId: request.auth.userId,
          action: "admin_export_traffic_logs",
          resource: "traffic:" + (q.date || "window"),
          meta: { format: "json", minutes: Number(q.minutes || 120) },
          ip: request.clientIp || request.ip
        });
        response.setHeader("Content-Disposition", "attachment; filename=\"ai-traffic-security-report.json\"");
        response.setHeader("Content-Type", "application/json; charset=utf-8");
        response.send(JSON.stringify(bundle, null, 2));
        return;
      }
      response.json({ ok: true, data: bundle, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  async diagnoseTrafficWithAi(request, response, next) {
    try {
      if (!this.toolbox) {
        throw appError("AI 诊断依赖写作模型服务未就绪。", 500, "TOOLBOX_UNAVAILABLE");
      }
      const body = request.body && typeof request.body === "object" ? request.body : {};
      if (this.trafficLogs?.prepareQuery) await this.trafficLogs.prepareQuery(body);
      const bundle = this.trafficLogs
        ? this.trafficLogs.buildAiAnalysisBundle({ minutes: body.minutes ?? 120, date: body.date, date_from: body.date_from, date_to: body.date_to, start_at: body.start_at, end_at: body.end_at })
        : { report: {}, ai_prompt: "暂无流量数据。" };
      const res = await this.toolbox.callWritingModelWithMeta([
        {
          role: "system",
          content: "你是高级云安全与 API 网关工程师。请基于给出的结构化流量统计 JSON，直接用简洁清晰的中文 Markdown 给出：1) 当前流量总体安全结论（正常/可疑/遭受扫描或爆破攻击）；2) 高风险 IP 及行为定位；3) 建议立即采取的封禁 IP / 限流动作。严禁编造数据。"
        },
        { role: "user", content: bundle.ai_prompt }
      ], "AI 安全流量在线分析");
      response.json({
        ok: true,
        data: {
          analysis_markdown: res.text,
          model: res.model,
          channel_name: res.channel_name,
          usage: res.usage,
          report: bundle.report
        },
        error: null,
        meta: { request_id: request.requestId }
      });
    } catch (error) {
      next(error);
    }
  }
}
module.exports = { TrafficController };
