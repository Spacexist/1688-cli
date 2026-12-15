const { appError } = require("../../kernel/errors");
/** Own channels and AI telemetry HTTP endpoints for the admin portal. */
class ChannelsController {
  constructor(context) {
    this.auth = context.auth;
    this.channelService = context.channelService;
    this.modelTelemetry = context.modelTelemetry || null;
    this.readConfig = context.readConfig;
  }

  _requireChannelService() {
    if (!this.channelService) {
      throw appError("多渠道管理服务未启用。", 500, "CHANNEL_SERVICE_UNAVAILABLE");
    }
    return this.channelService;
  }

  _requireModelTelemetry() {
    if (!this.modelTelemetry) {
      throw appError("模型监控遥测服务未启用。", 500, "MODEL_TELEMETRY_UNAVAILABLE");
    }
    return this.modelTelemetry;
  }

  listModelInvocations(request, response, next) {
    try {
      const telemetry = this._requireModelTelemetry();
      const q = request.query || {};
      const data = telemetry.listInvocations({
        category: q.category || "",
        model: q.model || "",
        model_id: q.model_id || "",
        channel_id: q.channel_id || "",
        tenant_id: q.tenant_id || "",
        username: q.username || "",
        status: q.status || "",
        only_errors: String(q.only_errors || "") === "1" || String(q.only_errors || "") === "true",
        batch_id: q.batch_id || "",
        minutes: q.minutes !== undefined && q.minutes !== "" ? q.minutes : 0,
        date: q.date || "",
        date_from: q.date_from || "",
        date_to: q.date_to || "",
        start_at: q.start_at || "",
        end_at: q.end_at || "",
        q: q.q || "",
        page: q.page,
        limit: q.limit ? Number(q.limit) : 50,
        offset: q.offset ? Number(q.offset) : 0
      });
      response.json({ ok: true, data: data, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  getModelInvocationDetail(request, response, next) {
    try {
      const telemetry = this._requireModelTelemetry();
      const detail = telemetry.getInvocationDetail(request.params.id);
      if (!detail) {
        throw appError("模型调用记录不存在。", 404, "MODEL_INVOCATION_NOT_FOUND");
      }
      response.json({ ok: true, data: { invocation: detail }, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  listChannels(request, response, next) {
    try {
      const svc = this._requireChannelService();
      const kind = request.query && request.query.kind ? String(request.query.kind) : "";
      response.json({ ok: true, data: { channels: svc.listChannels(kind) }, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  createChannel(request, response, next) {
    try {
      const svc = this._requireChannelService();
      const ch = svc.saveChannel(null, request.body);
      this.auth.writeAuditLog({ userId: request.auth.userId, action: "admin_create_channel", resource: "channel:" + ch.id, meta: { kind: ch.kind, name: ch.name }, ip: request.clientIp || request.ip });
      response.status(201).json({ ok: true, data: { channel: ch }, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  updateChannel(request, response, next) {
    try {
      const svc = this._requireChannelService();
      const ch = svc.saveChannel(request.params.channelId, request.body);
      this.auth.writeAuditLog({ userId: request.auth.userId, action: "admin_update_channel", resource: "channel:" + ch.id, meta: { kind: ch.kind, name: ch.name }, ip: request.clientIp || request.ip });
      response.json({ ok: true, data: { channel: ch }, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  deleteChannel(request, response, next) {
    try {
      const svc = this._requireChannelService();
      const out = svc.deleteChannel(request.params.channelId);
      this.auth.writeAuditLog({ userId: request.auth.userId, action: "admin_delete_channel", resource: "channel:" + request.params.channelId, ip: request.clientIp || request.ip });
      response.json({ ok: true, data: out, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  async testChannel(request, response, next) {
    try {
      const svc = this._requireChannelService();
      const cfg = typeof this.readConfig === "function" ? this.readConfig() : {};
      const out = await svc.testConnectivity({ channel_id: request.params.channelId }, cfg);
      response.json({ ok: true, data: out, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  async testEndpointConfig(request, response, next) {
    try {
      const svc = this._requireChannelService();
      const cfg = typeof this.readConfig === "function" ? this.readConfig() : {};
      const body = request.body && typeof request.body === "object" ? request.body : {};
      const out = await svc.testConnectivity(body, cfg);
      response.json({ ok: true, data: out, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  async queryChannelBalance(request, response, next) {
    try {
      const svc = this._requireChannelService();
      const cfg = typeof this.readConfig === "function" ? this.readConfig() : {};
      const out = await svc.queryChannelBalance({ channel_id: request.params.channelId }, cfg);
      response.json({ ok: true, data: out, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  async refreshChannelBalances(request, response, next) {
    try {
      const svc = this._requireChannelService();
      const cfg = typeof this.readConfig === "function" ? this.readConfig() : {};
      const out = await svc.refreshAllLlmBalances(cfg);
      response.json({ ok: true, data: out, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  async queryEndpointBalance(request, response, next) {
    try {
      const svc = this._requireChannelService();
      const cfg = typeof this.readConfig === "function" ? this.readConfig() : {};
      const body = request.body && typeof request.body === "object" ? request.body : {};
      const out = await svc.queryChannelBalance(body, cfg);
      response.json({ ok: true, data: out, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  updateChannelHealth(request, response, next) {
    try {
      const svc = this._requireChannelService();
      const body = request.body && typeof request.body === "object" ? request.body : {};
      const ch = svc.setChannelHealthState(request.params.channelId, body);
      this.auth.writeAuditLog({
        userId: request.auth.userId,
        action: "admin_channel_health_updated",
        resource: "channel:" + ch.id,
        meta: { action: body.action || (body.is_active !== undefined ? "toggle" : "update"), is_active: ch.is_active },
        ip: request.clientIp || request.ip
      });
      response.json({ ok: true, data: { channel: ch }, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }
}
module.exports = { ChannelsController };
