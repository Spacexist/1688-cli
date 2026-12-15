/** Own accounts HTTP endpoints for the admin portal. */
class AccountsController {
  constructor(context) {
    this.auth = context.auth;
    this.analytics = context.analytics;
  }

  listUsers(request, response, next) {
    try {
      response.json({
        ok: true,
        data: {
          users: this.auth.listAllUsers(),
          plans: this.auth.listPlans(),
          models: []
        },
        error: null,
        meta: { request_id: request.requestId }
      });
    } catch (error) {
      next(error);
    }
  }

  async createUser(request, response, next) {
    try {
      const body = request.body && typeof request.body === "object" ? request.body : {};
      const data = await this.auth.createUserWithTenantAsync({
        username: body.username,
        password: body.password,
        contact: body.contact,
        role: body.role || "owner",
        accountClass: body.class || body.account_class,
        parentUserId: body.parent_user_id,
        parentTenantId: body.parent_tenant_id,
        tenantName: body.tenant_name,
        planCode: body.plan_code || "trial",
        validDays: body.valid_days,
        expiresAt: body.expires_at,
        activeModelId: body.active_model_id,
        modelIds: body.model_ids,
        modelAccessMode: body.model_access_mode,
        initialCredits: body.initial_credits,
        maxSubAccounts: body.max_sub_accounts,
        groupName: body.group_name,
        creditPoolMode: body.credit_pool_mode,
        overrideLimits: body.override_limits
      }, request.auth.userId);
      this.auth.writeAuditLog({
        tenantId: data.user.tenant_id,
        userId: request.auth.userId,
        action: "admin_create_user",
        resource: "user:" + data.user.username,
        meta: {
          account_class: data.user.class || data.user.account_class || (body.role || "owner"),
          parent_user_id: data.user.parent_user_id || null,
          plan_code: body.plan_code || "trial"
        },
        ip: request.clientIp || request.ip
      });
      response.status(201).json({ ok: true, data: data, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  async updateUser(request, response, next) {
    try {
      const body = request.body && typeof request.body === "object" ? request.body : {};
      const data = await this.auth.adminUpdateUserAsync(request.params.userId, body, request.auth && request.auth.userId);
      this.auth.writeAuditLog({
        tenantId: data.user.tenant_id,
        userId: request.auth.userId,
        action: "admin_update_user",
        resource: "user:" + data.user.username,
        meta: { status: body.status, force_logout: Boolean(body.force_logout), reset_password: Boolean(body.password) },
        ip: request.clientIp || request.ip
      });
      response.json({ ok: true, data: data, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  deleteUser(request, response, next) {
    try {
      const data = this.auth.adminDeleteUser(request.params.userId, request.auth && request.auth.userId);
      this.auth.writeAuditLog({
        tenantId: data.tenant_id,
        userId: request.auth.userId,
        action: "admin_delete_user",
        resource: "user:" + data.username,
        meta: {
          deleted_user_id: data.user_id,
          deleted_tenant_id: data.tenant_id,
          account_class: data.account_class,
          deleted_sub_count: data.deleted_sub_count,
          deleted_sub_usernames: data.deleted_sub_usernames
        },
        ip: request.clientIp || request.ip
      });
      response.json({ ok: true, data: data, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  listUserDevices(request, response, next) {
    try {
      const devices = this.analytics.listDevicesByUser(request.params.userId);
      response.json({ ok: true, data: { devices: devices }, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  revokeDevice(request, response, next) {
    try {
      const result = this.analytics.adminRevokeDevice(request.params.deviceId);
      this.auth.writeAuditLog({
        userId: request.auth.userId,
        action: "admin_revoke_device",
        resource: "device:" + request.params.deviceId,
        ip: request.clientIp || request.ip
      });
      response.json({ ok: true, data: result, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  updateSubscription(request, response, next) {
    try {
      const body = request.body && typeof request.body === "object" ? request.body : {};
      const data = this.auth.adminUpdateSubscription(request.params.tenantId, {
        planCode: body.plan_code,
        expiresAt: body.expires_at,
        extendDays: body.extend_days,
        status: body.status,
        maxSubAccounts: body.max_sub_accounts,
        overrideLimits: body.override_limits
      }, request.auth.userId);
      this.auth.writeAuditLog({
        tenantId: Number(request.params.tenantId),
        userId: request.auth.userId,
        action: "admin_update_subscription",
        resource: "tenant:" + request.params.tenantId,
        meta: { plan_code: body.plan_code, extend_days: body.extend_days, status: body.status },
        ip: request.clientIp || request.ip
      });
      response.json({ ok: true, data: data, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  assignTenantModel(request, response, next) {
    try {
      const body = request.body && typeof request.body === "object" ? request.body : {};
      const data = this.auth.adminAssignTenantModel(request.params.tenantId, body.model_id);
      this.auth.writeAuditLog({
        tenantId: Number(request.params.tenantId),
        userId: request.auth.userId,
        action: "admin_assign_model",
        resource: "model:" + String(body.model_id || "default"),
        ip: request.clientIp || request.ip
      });
      response.json({ ok: true, data: data, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  setTenantModels(request, response, next) {
    try {
      const body = request.body && typeof request.body === "object" ? request.body : {};
      const data = this.auth.adminSetTenantModels(
        request.params.tenantId,
        body.model_ids,
        body.active_model_id,
        request.auth.userId,
        body.model_access_mode
      );
      response.json({ ok: true, data: data, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  grantPublicModels(request, response, next) {
    try {
      const data = this.auth.adminGrantAllPublicModels(request.params.tenantId, request.auth.userId);
      response.json({ ok: true, data: data, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  updatePlatformScoring(request, response, next) {
    try {
      const body = request.body && typeof request.body === "object" ? request.body : {};
      const data = this.auth.adminUpdatePlatformScoring(request.params.tenantId, body, request.auth.userId);
      response.json({ ok: true, data: data, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  updateCreditPool(request, response, next) {
    try {
      const body = request.body && typeof request.body === "object" ? request.body : {};
      const mode = body.credit_pool_mode !== undefined ? body.credit_pool_mode : (body.shared_pool ? "shared" : "independent");
      const data = this.auth.adminSetCreditPoolMode(request.params.tenantId, mode, request.auth.userId);
      response.json({ ok: true, data: data, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }
}
module.exports = { AccountsController };
