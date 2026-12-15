const { authError, parseJsonObject } = require("./auth-support");

/**
 * Pure tenant policy & plan feature resolver (decoupled from legacy scoring/weights/risk-control).
 * Enforces main-account shared credit pool and full sub-account inheritance.
 */
class PolicyService {
  constructor(context, services) {
    this.db = context.db;
    this.services = services;
  }

  resolveTenantPolicy(tenantId, options) {
    const opts = options && typeof options === "object" ? options : {};
    const allowSuspended = Boolean(opts.allowSuspended);
    const tenant = this.db.prepare(
      "SELECT id, name, status, credits_balance, storage_quota_mb, group_id, parent_tenant_id, account_type "
      + "FROM tenants WHERE id = ?"
    ).get(Number(tenantId));
    if (!tenant) {
      throw authError("租户不存在。", 404, "TENANT_NOT_FOUND");
    }
    if (!allowSuspended && String(tenant.status) !== "active") {
      throw authError("当前工作空间已被停用，请联系管理员。", 403, "TENANT_SUSPENDED");
    }

    const parentTenantId = tenant.parent_tenant_id ? Number(tenant.parent_tenant_id) : null;
    const isSubAccount = Boolean(parentTenantId && parentTenantId > 0);
    if (isSubAccount) {
      if (parentTenantId === Number(tenantId) || Number(opts._depth || 0) > 0) {
        throw authError("所属主账号配置异常。", 500, "PARENT_TENANT_INVALID");
      }
      const parentTenant = this.db.prepare(
        "SELECT id, name, status, parent_tenant_id FROM tenants WHERE id = ?"
      ).get(parentTenantId);
      if (!parentTenant) {
        throw authError("所属主账号工作空间不存在。", 404, "PARENT_TENANT_NOT_FOUND");
      }
      if (parentTenant.parent_tenant_id) {
        throw authError("所属主账号配置异常。", 500, "PARENT_TENANT_INVALID");
      }
      if (!allowSuspended && String(parentTenant.status) !== "active") {
        throw authError("所属主账号工作空间已停用，请联系主账号或管理员。", 403, "PARENT_TENANT_SUSPENDED");
      }
      const parentOwnerUser = this.db.prepare(
        "SELECT id, username, role, status FROM users WHERE tenant_id = ? ORDER BY id ASC LIMIT 1"
      ).get(parentTenantId);
      if (!allowSuspended && (!parentOwnerUser || parentOwnerUser.status !== "active")) {
        throw authError("所属主账号已停用，请联系主账号或管理员。", 403, "PARENT_USER_DISABLED");
      }

      const parentPolicy = this.resolveTenantPolicy(parentTenantId, { allowSuspended: true, _depth: 1 });
      return {
        tenant: {
          id: Number(tenant.id),
          name: tenant.name,
          status: tenant.status,
          class: "sub",
          account_class: "sub",
          account_type: String(tenant.account_type || "sub"),
          parent_tenant_id: parentTenantId,
          parent_status: parentTenant.status,
          parent_user_status: parentOwnerUser ? parentOwnerUser.status : null,
          group_id: parentPolicy.group ? parentPolicy.group.id : (tenant.group_id ? Number(tenant.group_id) : null),
          storage_quota_mb: Number(tenant.storage_quota_mb || 2048),
          credits_balance: parentPolicy.credits.balance,
          shared_pool: true,
          billing_tenant_id: parentTenantId
        },
        own_overrides: {},
        parent_overrides: parentPolicy.own_overrides,
        group: {
          id: parentPolicy.group ? parentPolicy.group.id : (tenant.group_id ? Number(tenant.group_id) : null),
          name: parentPolicy.group ? parentPolicy.group.name : String(parentTenant.name),
          owner_user_id: parentPolicy.group ? parentPolicy.group.owner_user_id : (parentOwnerUser ? Number(parentOwnerUser.id) : null),
          owner_tenant_id: parentTenantId,
          owner_username: parentPolicy.group ? parentPolicy.group.owner_username : (parentOwnerUser ? String(parentOwnerUser.username || "") : ""),
          class: "sub",
          account_class: "sub",
          account_type: String(tenant.account_type || "sub"),
          is_sub_account: true,
          max_sub_accounts: 0,
          group_max_sub_accounts: parentPolicy.group ? parentPolicy.group.group_max_sub_accounts : 0,
          used_sub_accounts: 0
        },
        subscription: Object.assign({}, parentPolicy.subscription),
        limits: {
          max_devices: 1,
          device_policy: "KICK_OLDEST",
          rpm_limit: parentPolicy.limits.rpm_limit,
          max_sub_accounts: 0
        },
        features: Object.assign({}, parentPolicy.features),
        active_model: null,
        available_models: [],
        credits: {
          balance: parentPolicy.credits.balance,
          shared_pool: true,
          billing_tenant_id: parentTenantId,
          rates: Object.assign({}, parentPolicy.credits.rates)
        }
      };
    }

    const policyTenantId = Number(tenantId);
    const sub = this.db.prepare(
      "SELECT s.id, s.status AS sub_status, s.starts_at, s.expires_at, s.override_limits_json, "
      + "p.id AS plan_id, p.code AS plan_code, p.name AS plan_name, p.max_devices, p.device_policy, "
      + "p.rpm_limit, p.max_sub_accounts, p.features_json, p.monthly_credits_grant "
      + "FROM subscriptions s JOIN plans p ON p.id = s.plan_id WHERE s.tenant_id = ?"
    ).get(policyTenantId);

    const planFeatures = sub ? parseJsonObject(sub.features_json, {}) : {};
    const parentOverrides = sub ? parseJsonObject(sub.override_limits_json, {}) : {};
    const parentOverrideFeatures = parentOverrides.features && typeof parentOverrides.features === "object" ? parentOverrides.features : {};
    const features = Object.assign({
      export_enabled: true,
      allow_1688: true,
      allow_image_edit: true,
      allow_toolbox: true,
      allow_canvas: true,
      allow_dev3d: true
    }, planFeatures, parentOverrideFeatures);

    const rpmLimit = Math.max(0, Number(parentOverrides.rpm_limit !== undefined ? parentOverrides.rpm_limit : (sub && sub.rpm_limit !== undefined ? sub.rpm_limit : 120)));

    const policyOwnerUser = this.db.prepare(
      "SELECT id, username, role, status, account_class, max_sub_accounts FROM users WHERE tenant_id = ? ORDER BY id ASC LIMIT 1"
    ).get(policyTenantId);
    const groupRow = this.db.prepare(
      "SELECT ug.id, ug.name, ug.owner_user_id, ug.owner_tenant_id, ug.max_sub_accounts, ug.status, u.username AS owner_username "
      + "FROM user_groups ug LEFT JOIN users u ON u.id = ug.owner_user_id WHERE ug.owner_tenant_id = ?"
    ).get(policyTenantId);

    const planMaxSubs = Math.max(0, Math.floor(Number(sub && sub.max_sub_accounts !== undefined ? sub.max_sub_accounts : 0)));
    const overrideMaxSubs = parentOverrides.max_sub_accounts !== undefined && parentOverrides.max_sub_accounts !== null && parentOverrides.max_sub_accounts !== ""
      ? Math.max(0, Math.floor(Number(parentOverrides.max_sub_accounts))) : null;
    const userMaxSubs = policyOwnerUser && policyOwnerUser.max_sub_accounts !== null && policyOwnerUser.max_sub_accounts !== undefined
      ? Math.max(0, Math.floor(Number(policyOwnerUser.max_sub_accounts))) : null;
    const groupMaxSubs = groupRow && groupRow.max_sub_accounts !== null && groupRow.max_sub_accounts !== undefined
      ? Math.max(0, Math.floor(Number(groupRow.max_sub_accounts))) : null;

    const accountClass = tenant.account_type === "admin" || (policyOwnerUser && policyOwnerUser.role === "admin") ? "admin" : "main";
    const maxDevices = accountClass === "admin" ? Math.max(1, Number(parentOverrides.max_devices || (sub ? sub.max_devices : 10))) : 1;
    const devicePolicy = accountClass === "admin"
      ? String(parentOverrides.device_policy || (sub && sub.device_policy) || "KICK_OLDEST")
      : "KICK_OLDEST";
    const ownerMaxSubAccounts = accountClass === "admin"
      ? 0
      : (userMaxSubs !== null ? userMaxSubs : (groupMaxSubs !== null ? groupMaxSubs : (overrideMaxSubs !== null ? overrideMaxSubs : planMaxSubs)));
    const usedSubRow = accountClass !== "admin"
      ? this.db.prepare("SELECT COUNT(*) AS cnt FROM tenants WHERE parent_tenant_id = ? AND status != 'deleted'").get(Number(tenantId))
      : null;
    const usedSubAccounts = Number(usedSubRow && usedSubRow.cnt || 0);
    const resolvedOwnerUsername = groupRow && groupRow.owner_username
      ? String(groupRow.owner_username)
      : (policyOwnerUser ? String(policyOwnerUser.username || "") : "");

    let effectiveSubStatus = sub ? String(sub.sub_status) : "expired";
    const expiresAtMs = sub ? Date.parse(sub.expires_at) : 0;
    const nowMs = Date.now();
    const isExpired = !sub || !Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs;
    if (effectiveSubStatus !== "suspended" && isExpired) {
      effectiveSubStatus = "expired";
    }
    const daysRemaining = isExpired ? 0 : Math.max(0, Math.ceil((expiresAtMs - nowMs) / (24 * 60 * 60 * 1000)));
    const creditsBalance = Math.max(0, Math.floor(Number(tenant.credits_balance || 0)));
    const rates = this.services.billing && typeof this.services.billing.getBillingRates === "function"
      ? this.services.billing.getBillingRates() : {};

    return {
      tenant: {
        id: Number(tenant.id),
        name: tenant.name,
        status: tenant.status,
        class: accountClass,
        account_class: accountClass,
        account_type: String(tenant.account_type || accountClass),
        parent_tenant_id: null,
        group_id: groupRow ? Number(groupRow.id) : (tenant.group_id ? Number(tenant.group_id) : null),
        storage_quota_mb: Number(tenant.storage_quota_mb || 2048),
        credits_balance: creditsBalance,
        shared_pool: true,
        billing_tenant_id: policyTenantId
      },
      own_overrides: parentOverrides,
      parent_overrides: parentOverrides,
      group: {
        id: groupRow ? Number(groupRow.id) : (tenant.group_id ? Number(tenant.group_id) : null),
        name: groupRow ? String(groupRow.name) : String(tenant.name),
        owner_user_id: groupRow ? Number(groupRow.owner_user_id) : (policyOwnerUser ? Number(policyOwnerUser.id) : null),
        owner_tenant_id: policyTenantId,
        owner_username: resolvedOwnerUsername,
        class: accountClass,
        account_class: accountClass,
        account_type: String(tenant.account_type || accountClass),
        is_sub_account: false,
        max_sub_accounts: ownerMaxSubAccounts,
        group_max_sub_accounts: ownerMaxSubAccounts,
        used_sub_accounts: usedSubAccounts
      },
      subscription: {
        plan_id: sub ? Number(sub.plan_id) : null,
        plan_code: sub ? String(sub.plan_code) : "none",
        plan_name: sub ? String(sub.plan_name) : "未订阅",
        status: effectiveSubStatus,
        is_active: effectiveSubStatus === "active" || effectiveSubStatus === "trial",
        starts_at: sub ? sub.starts_at : null,
        expires_at: sub ? sub.expires_at : null,
        days_remaining: daysRemaining,
        monthly_credits_grant: Number(sub && sub.monthly_credits_grant || 0)
      },
      limits: {
        max_devices: maxDevices,
        device_policy: devicePolicy,
        rpm_limit: rpmLimit,
        max_sub_accounts: ownerMaxSubAccounts
      },
      features,
      active_model: null,
      available_models: [],
      credits: {
        balance: creditsBalance,
        shared_pool: true,
        billing_tenant_id: policyTenantId,
        rates
      }
    };
  }
}

module.exports = { PolicyService };
