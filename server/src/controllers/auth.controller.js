const fs = require("node:fs");
const path = require("node:path");
const { getQuotaDateString } = require("../context/quota-calendar");

/** HTTP controller for login, refresh, devices, billing, user groups, and SSE tickets. */
class AuthController {
  /** Store AuthService reference and optional tenant storage root. */
  constructor(options) {
    const opts = options || {};
    this.auth = opts.authService;
    this.trafficLogs = opts.trafficLogs || null;
    this.tenantsDirectory = opts.tenantsDirectory ? path.resolve(String(opts.tenantsDirectory)) : "";
  }

  /** POST /api/v1/auth/login */
  async login(request, response, next) {
    try {
      const body = request.body && typeof request.body === "object" ? request.body : {};
      const result = await this.auth.loginAsync({
        username: body.username,
        password: body.password,
        deviceFingerprint: body.device_fingerprint || request.get("X-Device-Fingerprint"),
        deviceName: body.device_name,
        clientType: body.client_type,
        ip: request.clientIp || request.ip
      });
      response.json({ ok: true, data: result, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  /** GET /api/v1/auth/public-config — unauthenticated bootstrap config (registration toggle & public announcement). */
  getPublicConfig(request, response, next) {
    try {
      response.json({ ok: true, data: this.auth.getPublicConfig(), error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  /** POST /api/v1/auth/register — client self-registration when enabled by Admin. */
  async register(request, response, next) {
    try {
      const body = request.body && typeof request.body === "object" ? request.body : {};
      const result = await this.auth.registerClientAsync({
        username: body.username,
        password: body.password,
        contact: body.contact,
        deviceFingerprint: body.device_fingerprint || request.get("X-Device-Fingerprint"),
        deviceName: body.device_name,
        clientType: body.client_type,
        ip: request.clientIp || request.ip
      });
      response.status(201).json({ ok: true, data: result, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  /** POST /api/v1/auth/refresh */
  refresh(request, response, next) {
    try {
      const body = request.body && typeof request.body === "object" ? request.body : {};
      const result = this.auth.refresh({
        refreshToken: body.refresh_token,
        deviceFingerprint: body.device_fingerprint || request.get("X-Device-Fingerprint"),
        ip: request.clientIp || request.ip
      });
      response.json({ ok: true, data: result, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  /** POST /api/v1/auth/logout */
  logout(request, response, next) {
    try {
      const body = request.body && typeof request.body === "object" ? request.body : {};
      let sessionCtx = null;
      if (request.get("Authorization")) {
        try {
          const verified = this.auth.verifyBearerRequest(request.get("Authorization"), request.clientIp || request.ip);
          if (verified && !verified.apiTokenId) {
            sessionCtx = { userId: verified.userId, deviceId: verified.deviceId };
          }
        } catch (_) {}
      }
      const result = this.auth.logout(body.refresh_token, sessionCtx);
      response.json({ ok: true, data: result, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  /** GET /api/v1/auth/me */
  getMe(request, response, next) {
    try {
      const result = this.auth.getMe(request.auth.userId);
      response.json({ ok: true, data: result, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  /** POST /api/v1/auth/change-password */
  async changePassword(request, response, next) {
    try {
      const body = request.body && typeof request.body === "object" ? request.body : {};
      const result = await this.auth.changePasswordAsync(request.auth.userId, body.old_password, body.new_password);
      response.json({ ok: true, data: result, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  /** GET /api/v1/auth/devices */
  listDevices(request, response, next) {
    try {
      const result = this.auth.listDevices(request.auth.userId);
      response.json({ ok: true, data: { devices: result }, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  /** DELETE /api/v1/auth/devices/:deviceId */
  revokeDevice(request, response, next) {
    try {
      const result = this.auth.revokeDevice(request.auth.userId, request.params.deviceId);
      response.json({ ok: true, data: result, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  /** GET /api/v1/auth/billing & GET /api/v1/billing/summary — personal quota, rates, and filtered ledger. */
  getBilling(request, response, next) {
    try {
      const q = request.query || {};
      const data = this.auth.getQuotaAndBillingSummary(request.auth.tenantId, request.auth.userId, {
        limit: q.limit !== undefined ? Number(q.limit) : 40,
        offset: q.offset !== undefined ? Number(q.offset) : 0,
        action_type: q.action_type,
        provider: q.provider,
        direction: q.direction,
        date_from: q.date_from,
        date_to: q.date_to,
        q: q.q
      });
      response.json({
        ok: true,
        data: data,
        error: null,
        meta: { request_id: request.requestId }
      });
    } catch (error) {
      next(error);
    }
  }

  /** GET/POST /api/v1/billing/estimate — pre-submit credits & quota estimation. */
  estimateCredits(request, response, next) {
    try {
      const source = request.method === "GET" ? (request.query || {}) : (request.body && typeof request.body === "object" ? request.body : {});
      const data = this.auth.estimateCredits(request.auth.tenantId, request.auth.userId, source);
      response.json({
        ok: true,
        data: data,
        error: null,
        meta: { request_id: request.requestId }
      });
    } catch (error) {
      next(error);
    }
  }

  /** GET /api/v1/user-groups/me */
  getUserGroup(request, response, next) {
    try {
      const data = this.auth.getUserGroupOverview(request.auth.tenantId, request.auth.userId);
      response.json({ ok: true, data: data, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  enableSharedPool(request, response, next) {
    try { const data = this.auth.billing.enableSharedPool(request.auth.tenantId, request.auth.userId);
      response.json({ ok: true, data, error: null, meta: { request_id: request.requestId } });
    } catch (error) { next(error); }
  }

  logoutSubAccount(request, response, next) {
    try { const data = this.auth.accounts.logoutSubAccount(request.auth.tenantId, request.auth.userId, request.params.userId);
      response.json({ ok: true, data, error: null, meta: { request_id: request.requestId } });
    } catch (error) { next(error); }
  }

  /** PATCH /api/v1/user-groups/me */
  renameUserGroup(request, response, next) {
    try {
      const body = request.body && typeof request.body === "object" ? request.body : {};
      const data = this.auth.renameUserGroup(request.auth.tenantId, request.auth.userId, body.name);
      response.json({ ok: true, data: data, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  /** POST /api/v1/user-groups/sub-accounts */
  async createSubAccount(request, response, next) {
    try {
      const body = request.body && typeof request.body === "object" ? request.body : {};
      const input = {};
      for (const key of ["username", "password", "contact", "tenant_name", "initial_credits", "daily_score_limit", "daily_collect_limit", "max_devices", "rpm_limit", "features", "model_ids", "active_model_id", "model_access_mode"]) {
        if (Object.prototype.hasOwnProperty.call(body, key)) input[key] = body[key];
      }
      const data = await this.auth.createSubAccountAsync(request.auth.tenantId, request.auth.userId, input);
      response.status(201).json({ ok: true, data: data, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  /** PATCH /api/v1/user-groups/sub-accounts/:userId */
  async updateSubAccount(request, response, next) {
    try {
      const body = request.body && typeof request.body === "object" ? request.body : {};
      const data = await this.auth.updateSubAccountAsync(request.auth.tenantId, request.auth.userId, request.params.userId, body);
      response.json({ ok: true, data: data, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  /** POST /api/v1/user-groups/sub-accounts/:userId/credits */
  transferSubAccountCredits(request, response, next) {
    try {
      const body = request.body && typeof request.body === "object" ? request.body : {};
      const data = this.auth.transferSubAccountCredits(
        request.auth.tenantId,
        request.auth.userId,
        request.params.userId,
        body.delta,
        body.note
      );
      response.json({ ok: true, data: data, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  /** GET /api/v1/user-groups/sub-accounts/:userId/billing */
  getSubAccountBilling(request, response, next) {
    try {
      const q = request.query || {};
      const data = this.auth.getSubAccountBilling(request.auth.tenantId, request.auth.userId, request.params.userId, {
        limit: q.limit !== undefined ? Number(q.limit) : 30,
        offset: q.offset !== undefined ? Number(q.offset) : 0,
        action_type: q.action_type,
        provider: q.provider,
        direction: q.direction,
        q: q.q
      });
      response.json({ ok: true, data: data, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  /** DELETE /api/v1/user-groups/sub-accounts/:userId */
  deleteSubAccount(request, response, next) {
    try {
      const data = this.auth.deleteSubAccount(request.auth.tenantId, request.auth.userId, request.params.userId);
      if (this.tenantsDirectory && data.deleted_tenant_id) {
        const subDir = path.join(this.tenantsDirectory, String(data.deleted_tenant_id));
        if (fs.existsSync(subDir)) {
          fs.rmSync(subDir, { recursive: true, force: true });
        }
      }
      response.json({ ok: true, data: data, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  /** GET /api/v1/auth/api-tokens */
  listApiTokens(request, response, next) {
    try {
      const tokens = this.auth.listApiTokens(request.auth.tenantId,request.auth.userId);
      response.json({ ok: true, data: { tokens: tokens }, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  /** POST /api/v1/auth/api-tokens */
  createApiToken(request, response, next) {
    try {
      const body = request.body && typeof request.body === "object" ? request.body : {};
      const data = this.auth.createApiToken(request.auth.tenantId, request.auth.userId, body);
      response.status(201).json({ ok: true, data: data, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  /** PATCH /api/v1/auth/api-tokens/:tokenId */
  updateApiToken(request, response, next) {
    try {
      const data = this.auth.updateApiToken(request.auth.tenantId, request.params.tokenId, request.body, request.auth.userId);
      response.json({ ok: true, data, error: null, meta: { request_id: request.requestId } });
    } catch (error) { next(error); }
  }

  /** DELETE /api/v1/auth/api-tokens/:tokenId */
  revokeApiToken(request, response, next) {
    try {
      const data = this.auth.revokeApiToken(request.auth.tenantId, request.params.tokenId,request.auth.userId);
      response.json({ ok: true, data: data, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  /** POST /api/v1/events/ticket — client sessions may only subscribe to workbench channel. */
  createSseTicket(request, response, next) {
    try {
      const result = this.auth.issueSseTicket(request.auth, "workbench");
      response.json({ ok: true, data: result, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  /** GET /api/v1/auth/usage — real-time per-tenant API call & credit trend overview (today / 7d / 30d). */
  async getUsageOverview(request, response, next) {
    try {
      const q = request.query || {};
      const range=String(q.range || "today").trim().toLowerCase();
      const days=range === "30d" ? 30 : range === "7d" ? 7 : 1;
      if (this.trafficLogs?.prepareQuery) await this.trafficLogs.prepareQuery({date_from:getQuotaDateString(Date.now()-(days-1)*86400000),date_to:getQuotaDateString()});
      const data = this.auth.getTenantUsageAnalytics(request.auth.tenantId, {
        range: q.range,
        category: q.category
      }, this.trafficLogs);
      response.json({ ok: true, data: data, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }
}

module.exports = { AuthController: AuthController };
