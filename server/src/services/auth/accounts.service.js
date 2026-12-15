const crypto = require("node:crypto");

const { runInTransaction } = require("../../db/sqlite");
const cryptoService = require("../crypto.service");

const { authError, parseJsonObject, pickLatestIsoTimestamp, normalizePlanPlatformScoring, toPublicModelView, toPublicModelList } = require("./auth-support");

/** Own accounts rules; cross-domain collaborators are injected by AuthService. */
class AccountsService {
  constructor(context, services) {
    this.db = context.db;
    this.authContext = context;
    this.securityGuard = context.securityGuard;
    this.services = services;
  }

  saveShopAccount(input,tenant,passwordHash) {
    const {access}=require("../../repositories/shop-operations.repository");
    if (!input.actions.includes("read") || input.shops.some(id=>!this.db.prepare(
      "SELECT 1 FROM ali1688_shops WHERE id=? AND tenant_id=?").get(id,tenant))) {
      throw authError("请核对店铺范围和查看权限。",403,"SHOP_FORBIDDEN");
    }
    const now=new Date().toISOString();
    let user=input.user_id;
    if (user) {
      const current=this.db.prepare("SELECT * FROM users WHERE id=? AND tenant_id=? AND role!='admin' AND status!='deleted'").get(user,tenant);
      if (!current || (access(this.db,tenant,user)?.revision||0)!==input.revision)
        throw authError("账号已变更，请刷新列表。",409,"ACCOUNT_CHANGED");
      if (passwordHash) this.db.prepare("UPDATE users SET password_hash=? WHERE id=?").run(passwordHash,user);
      this.db.prepare("UPDATE users SET status=? WHERE id=?").run(input.status,user);
      if (input.status==="disabled") this.db.prepare("UPDATE api_tokens SET is_active=0 WHERE user_id=?").run(user);
      this._revokeUserSessions(user,now,tenant);
    } else {
      if (!input.username || !passwordHash || input.revision) throw authError("请填写新账号和密码。",400);
      user=this.db.prepare(`INSERT INTO users (tenant_id,username,password_hash,role,status,created_at)
        VALUES (?,?,?,'operator',?,?)`).run(tenant,input.username,passwordHash,input.status,now).lastInsertRowid;
    }
    this.db.prepare(`INSERT INTO shop_access VALUES (?,?,?,?,1) ON CONFLICT(user_id) DO UPDATE SET
      shops=excluded.shops,actions=excluded.actions,revision=revision+1`)
      .run(tenant,user,JSON.stringify(input.shops),JSON.stringify(input.actions));
    return {id:user,revision:input.revision+1,status:input.status};
  }

  _notifyRevoked(filter) {
    if (this.authContext && typeof this.authContext.notifySessionRevoked === "function") {
      this.authContext.notifySessionRevoked(filter);
    }
  }

  _prepareCreateUserWithTenant(input) {
    const username = String(input.username || "").trim();
    const password = String(input.password || "");
    if (!username || username.length < 2) {
      throw authError("用户名至少需要 2 个字符。", 400, "INVALID_USERNAME");
    }
    const existing = this.db.prepare("SELECT id FROM users WHERE username = ?").get(username);
    if (existing) {
      throw authError("用户名已存在：" + username, 409, "USERNAME_EXISTS");
    }
    const reqClass = String(input.accountClass || (String(input.role || "").trim() === "admin" ? "admin" : (String(input.role || "").trim() === "member" ? "sub" : "main"))).trim().toLowerCase();
    const accountClass = ["admin", "main", "sub"].includes(reqClass) ? reqClass : "main";
    if (accountClass === "sub") {
      let parentRow = null;
      if (input.parentUserId) {
        parentRow = this.db.prepare("SELECT id, tenant_id, role, parent_user_id, account_class FROM users WHERE id = ?").get(Number(input.parentUserId));
      } else if (input.parentTenantId) {
        parentRow = this.db.prepare("SELECT id, tenant_id, role, parent_user_id, account_class FROM users WHERE tenant_id = ? ORDER BY id ASC LIMIT 1").get(Number(input.parentTenantId));
      }
      if (!parentRow) {
        throw authError("创建子账号 (sub) 必须指定有效的所属主账号 (main)。", 400, "PARENT_MAIN_REQUIRED");
      }
      if (parentRow.role === "admin" || parentRow.parent_user_id || parentRow.account_class === "sub") {
        throw authError("所属父账号必须是有效的客户主账号 (main)。", 400, "INVALID_PARENT_ACCOUNT");
      }
      const ov = input.overrideLimits && typeof input.overrideLimits === "object" ? input.overrideLimits : {};
      return {
        isSub: true,
        parentTenantId: Number(parentRow.tenant_id),
        parentUserId: Number(parentRow.id),
        subInput: {
          username: username,
          password: password,
          contact: input.contact,
          tenant_name: input.tenantName,
          initial_credits: input.initialCredits !== undefined && input.initialCredits !== null && input.initialCredits !== "" ? Number(input.initialCredits) : 0,
          daily_score_limit: ov.daily_score_limit,
          daily_collect_limit: ov.daily_collect_limit,
          max_devices: ov.max_devices,
          rpm_limit: ov.rpm_limit,
          features: ov.features,
          model_ids: input.modelIds,
          active_model_id: input.activeModelId,
          model_access_mode: input.modelAccessMode
        }
      };
    }

    const planCode = String(input.planCode || "trial");
    const plan = this.db.prepare("SELECT id, code, monthly_credits_grant FROM plans WHERE code = ?").get(planCode);
    if (!plan) {
      throw authError("套餐不存在：" + planCode, 400, "PLAN_NOT_FOUND");
    }
    const role = accountClass === "admin" ? "admin" : "owner";
    const now = new Date();
    const validDays = Number.isFinite(Number(input.validDays)) && Number(input.validDays) > 0
      ? Number(input.validDays)
      : (planCode === "trial" ? 3 : 30);
    const expiresAt = input.expiresAt
      ? new Date(input.expiresAt).toISOString()
      : new Date(now.getTime() + validDays * 24 * 60 * 60 * 1000).toISOString();
    const explicitModelIds = Array.isArray(input.modelIds)
      ? Array.from(new Set(input.modelIds.map((x) => Number(x)).filter((x) => Number.isFinite(x) && x > 0)))
      : null;
    const initialCredits = input.initialCredits !== undefined && input.initialCredits !== null && input.initialCredits !== ""
      ? Math.max(0, Math.floor(Number(input.initialCredits)))
      : Math.max(0, Number(plan.monthly_credits_grant || 0));
    return {
      isSub: false,
      input,
      username,
      password,
      accountClass,
      planCode,
      plan,
      role,
      expiresAt,
      nowIso: now.toISOString(),
      explicitModelIds,
      initialCredits
    };
  }

  _commitCreateUserWithTenant(prep, passwordHash, adminUserId) {
    return runInTransaction(this.db, () => {
      const existingAgain = this.db.prepare("SELECT id FROM users WHERE username = ?").get(prep.username);
      if (existingAgain) {
        throw authError("用户名已存在：" + prep.username, 409, "USERNAME_EXISTS");
      }
      const { input, username, accountClass, planCode, plan, role, expiresAt, nowIso, explicitModelIds, initialCredits } = prep;
      const tenantName = String(input.tenantName || (username + " 的独立空间"));
      const accountType = role === "admin" ? "admin" : "main";
      let activeModelId = input.activeModelId ? Number(input.activeModelId) : null;
      if (!activeModelId && explicitModelIds && explicitModelIds.length > 0) {
        activeModelId = explicitModelIds[0];
      }
      const explicitMaxSub = accountClass === "main" && input.maxSubAccounts !== undefined && input.maxSubAccounts !== null && input.maxSubAccounts !== ""
        ? Math.max(0, Math.floor(Number(input.maxSubAccounts)))
        : null;
      const poolMode = "shared";
      const tenantRes = this.db.prepare(
        "INSERT INTO tenants (name, status, active_model_id, credits_balance, credit_pool_mode, cache_version, storage_quota_mb, account_type, created_at, updated_at) VALUES (?, 'active', ?, ?, ?, 1, ?, ?, ?, ?)"
      ).run(tenantName, activeModelId, initialCredits, poolMode, Number(input.storageQuotaMb || 2048), accountType, nowIso, nowIso);
      const tenantId = Number(tenantRes.lastInsertRowid);

      const userRes = this.db.prepare(
        "INSERT INTO users (tenant_id, parent_user_id, account_class, max_sub_accounts, username, contact, password_hash, role, status, token_version, created_at) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, 'active', 1, ?)"
      ).run(tenantId, accountClass, explicitMaxSub, username, input.contact ? String(input.contact) : null, passwordHash, role, nowIso);
      const userId = Number(userRes.lastInsertRowid);

      if (accountClass === "main") {
        const groupName = String(input.groupName || username).trim().slice(0, 80);
        const grpRes = this.db.prepare(
          "INSERT INTO user_groups (name, owner_user_id, owner_tenant_id, max_sub_accounts, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?)"
        ).run(groupName, userId, tenantId, explicitMaxSub, nowIso, nowIso);
        this.db.prepare("UPDATE tenants SET group_id = ? WHERE id = ?").run(Number(grpRes.lastInsertRowid), tenantId);
      }

      const subStatus = planCode === "trial" ? "trial" : "active";
      this.db.prepare(
        "INSERT INTO subscriptions (tenant_id, plan_id, status, starts_at, expires_at, override_limits_json, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      ).run(tenantId, Number(plan.id), subStatus, nowIso, expiresAt, JSON.stringify(input.overrideLimits || {}), adminUserId || null, nowIso);

      this.db.prepare(
        "INSERT INTO tenant_integrations (tenant_id, client_prefs_json, updated_at) VALUES (?, '{}', ?)"
      ).run(tenantId, nowIso);

      if (this.services.policy && typeof this.services.policy.adminSetTenantModels === "function") {
        this.services.policy.adminSetTenantModels(tenantId, explicitModelIds || (activeModelId ? [activeModelId] : []), activeModelId, adminUserId,
          input.modelAccessMode || (explicitModelIds !== null || activeModelId ? "explicit" : "inherit"));
      }

      if (initialCredits > 0) {
        this.db.prepare(
          "INSERT INTO credit_ledger (tenant_id, user_id, delta, balance_after, action_type, provider, resource, meta_json, created_at) "
          + "VALUES (?, ?, ?, ?, 'grant', 'admin', 'initial_grant', ?, ?)"
        ).run(tenantId, adminUserId || userId, initialCredits, initialCredits, JSON.stringify({ plan_code: planCode }), nowIso);
      }

      return this.services.session.getMe(userId);
    });
  }

  createUserWithTenant(input, adminUserId) {
    const prep = this._prepareCreateUserWithTenant(input);
    if (prep.isSub) {
      return this.createSubAccount(prep.parentTenantId, prep.parentUserId, prep.subInput, { adminUserId });
    }
    const passwordHash = cryptoService.hashPassword(prep.password);
    return this._commitCreateUserWithTenant(prep, passwordHash, adminUserId);
  }

  async createUserWithTenantAsync(input, adminUserId) {
    const prep = this._prepareCreateUserWithTenant(input);
    if (prep.isSub) {
      return this.createSubAccountAsync(prep.parentTenantId, prep.parentUserId, prep.subInput, { adminUserId });
    }
    const passwordHash = await cryptoService.hashPasswordAsync(prep.password);
    return this._commitCreateUserWithTenant(prep, passwordHash, adminUserId);
  }

  listAllUsers() {
    const rows = this.db.prepare(
      "SELECT u.id AS user_id, u.tenant_id, u.parent_user_id, u.account_class, u.max_sub_accounts AS user_max_sub_accounts, u.username, u.contact, u.role, u.status AS user_status, u.last_login_at, u.created_at, "
      + "(SELECT MAX(ud.last_seen_at) FROM user_devices ud WHERE ud.user_id = u.id) AS last_device_seen_at, "
      + "(SELECT COUNT(*) FROM user_devices ud WHERE ud.user_id = u.id AND ud.revoked_at IS NULL) AS active_devices_count, "
      + "(SELECT MAX(at.last_used_at) FROM api_tokens at WHERE at.user_id = u.id) AS last_token_used_at, "
      + "(SELECT COUNT(*) FROM products pr WHERE pr.tenant_id = u.tenant_id) AS saved_products_count, "
      + "COALESCE(ust.template_count, 0) AS storyboard_template_count, "
      + "COALESCE(ust.is_customized, 0) AS storyboard_is_customized, "
      + "COALESCE(ust.submit_count, 0) AS storyboard_submit_count, "
      + "ust.last_submitted_at AS storyboard_last_submitted_at, "
      + "t.name AS tenant_name, t.status AS tenant_status, t.account_type, t.parent_tenant_id, t.group_id, "
      + "t.active_model_id, t.custom_score_threshold, t.credits_balance, "
      + "pu.username AS owner_username, "
      + "(SELECT COUNT(*) FROM tenants st WHERE st.parent_tenant_id = t.id AND st.status != 'deleted') AS sub_account_count, "
      + "m.code AS model_code, m.name AS model_name, "
      + "s.status AS sub_status, s.expires_at, own_s.override_limits_json, p.code AS plan_code, p.name AS plan_name "
      + "FROM users u "
      + "JOIN tenants t ON t.id = u.tenant_id "
      + "LEFT JOIN users pu ON pu.id = u.parent_user_id "
      + "LEFT JOIN scoring_models m ON m.id = t.active_model_id "
      + "LEFT JOIN subscriptions s ON s.tenant_id = COALESCE(t.parent_tenant_id, t.id) "
      + "LEFT JOIN subscriptions own_s ON own_s.tenant_id = t.id "
      + "LEFT JOIN plans p ON p.id = s.plan_id "
      + "LEFT JOIN user_storyboard_templates ust ON ust.user_id = u.id "
      + "WHERE u.status != 'deleted' ORDER BY COALESCE(t.parent_tenant_id, t.id) DESC, (CASE WHEN t.parent_tenant_id IS NULL THEN 0 ELSE 1 END) ASC, u.id DESC"
    ).all();
    const usersList = rows.map((row) => {
      const policy = this.services.policy.resolveTenantPolicy(row.tenant_id, { allowSuspended: true });
      const lastOnlineAt = pickLatestIsoTimestamp(row.last_login_at, row.last_device_seen_at, row.last_token_used_at);
      const accountClass = policy.tenant.account_class;
      const usageToday = this.services.billing.getDailyUsage(row.tenant_id);
      return {
        user_id: Number(row.user_id),
        tenant_id: Number(row.tenant_id),
        parent_user_id: row.parent_user_id ? Number(row.parent_user_id) : null,
        parent_tenant_id: row.parent_tenant_id ? Number(row.parent_tenant_id) : null,
        owner_username: row.owner_username || (policy.group && policy.group.owner_username) || "",
        class: accountClass,
        account_class: accountClass,
        account_type: String(row.account_type || accountClass),
        is_sub_account: accountClass === "sub",
        group_id: policy.group ? policy.group.id : (row.group_id ? Number(row.group_id) : null),
        group_name: policy.group ? policy.group.name : "",
        max_sub_accounts: policy.group ? Number(policy.group.max_sub_accounts || 0) : 0,
        sub_account_limit_override: row.user_max_sub_accounts === null ? null : Number(row.user_max_sub_accounts),
        sub_account_count: Number(row.sub_account_count || 0),
        active_devices_count: Number(row.active_devices_count || 0),
        username: row.username,
        contact: row.contact || "",
        role: row.role,
        user_status: row.user_status,
        tenant_name: row.tenant_name,
        tenant_status: row.tenant_status,
        effective_status: row.user_status !== "active" || row.tenant_status !== "active"
          ? "disabled"
          : (row.parent_tenant_id && (policy.tenant.parent_status !== "active" || policy.tenant.parent_user_status !== "active")
            ? "parent_disabled" : (policy.subscription.is_active ? "active" : "expired")),
        plan_code: policy.subscription.plan_code,
        plan_name: policy.subscription.plan_name,
        sub_status: policy.subscription.status,
        expires_at: policy.subscription.expires_at,
        active_model: policy.active_model,
        authorized_models: policy.available_models,
        scoring_preferences: policy.scoring_preferences,
        platform_scoring: policy.platform_scoring,
        platform_scoring_overrides: policy.platform_scoring_overrides,
        risk_control: policy.risk_control,
        risk_control_overrides: policy.risk_control_overrides,
        risk_control_parent_overrides: policy.risk_control_parent_overrides,
        sourcing_ranking: policy.sourcing_ranking,
        sourcing_ranking_overrides: policy.sourcing_ranking_overrides,
        storage_quota_mb: policy.tenant.storage_quota_mb,
        credits_balance: policy.credits.balance,
        shared_pool: true,
        billing_tenant_id: policy.credits.billing_tenant_id,
        override_limits: accountClass === "sub" ? {} : parseJsonObject(row.override_limits_json, {}),
        own_overrides: policy.own_overrides,
        parent_overrides: policy.parent_overrides,
        effective_limits: policy.limits,
        effective_features: policy.features,
        model_access_mode: "inherit",
        model_grant_ids: [],
        usage_today: usageToday,
        team_credits_spent_today: Number(usageToday.credits_spent || 0),
        last_login_at: row.last_login_at,
        last_online_at: lastOnlineAt,
        saved_products_count: Number(row.saved_products_count || 0),
        storyboard_template_count: Number(row.storyboard_template_count || 0),
        storyboard_is_customized: Boolean(Number(row.storyboard_is_customized || 0) === 1),
        storyboard_submit_count: Number(row.storyboard_submit_count || 0),
        storyboard_last_submitted_at: row.storyboard_last_submitted_at || null,
        created_at: row.created_at
      };
    });
    const subSpendByMain = new Map();
    for (const u of usersList) {
      if (u.parent_tenant_id) {
        const pid = Number(u.parent_tenant_id);
        subSpendByMain.set(pid, (subSpendByMain.get(pid) || 0) + Number(u.usage_today && u.usage_today.credits_spent || 0));
      }
    }
    for (const u of usersList) {
      if (!u.parent_tenant_id) {
        u.team_credits_spent_today = Number(u.usage_today && u.usage_today.credits_spent || 0) + (subSpendByMain.get(Number(u.tenant_id)) || 0);
      }
    }
    return usersList;
  }

  _revokeUserSessions(userId, now, tenantId = null) {
    const uid = Number(userId);
    this.db.prepare("UPDATE users SET token_version = token_version + 1 WHERE id = ?").run(uid);
    this.db.prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").run(now, uid);
    this.db.prepare("UPDATE user_devices SET revoked_at = ?, session_version = session_version + 1 WHERE user_id = ? AND revoked_at IS NULL").run(now, uid);
    let resolvedTenantId = tenantId ? Number(tenantId) : null;
    if (!resolvedTenantId) {
      const row = this.db.prepare("SELECT tenant_id FROM users WHERE id = ?").get(uid);
      resolvedTenantId = row ? Number(row.tenant_id) : null;
    }
    this._notifyRevoked(resolvedTenantId ? { tenantId: resolvedTenantId, userId: uid } : { userId: uid });
  }

  _setAccountStatus(userId, tenantId, status, now) {
    this.db.prepare("UPDATE users SET status = ? WHERE id = ?").run(status, Number(userId));
    if (status === "disabled") this.db.prepare("UPDATE api_tokens SET is_active=0 WHERE user_id=?").run(userId);
    if (this.db.prepare("SELECT 1 FROM users WHERE id=? AND role='operator'").get(userId)) {
      this._revokeUserSessions(userId, now, tenantId);
      return;
    }
    this.db.prepare("UPDATE tenants SET status = ?, updated_at = ? WHERE id = ?")
      .run(status === "active" ? "active" : "suspended", now, Number(tenantId));
    this._revokeUserSessions(userId, now, tenantId);
    if (status === "disabled") {
      this._notifyRevoked({ tenantId: Number(tenantId) });
      const children = this.db.prepare(
        "SELECT u.id, u.tenant_id FROM users u JOIN tenants t ON t.id = u.tenant_id WHERE t.parent_tenant_id = ?"
      ).all(Number(tenantId));
      for (const child of children) {
        this._revokeUserSessions(child.id, now, child.tenant_id);
        this._notifyRevoked({ tenantId: Number(child.tenant_id) });
      }
    }
  }

  _prepareAdminUpdateUser(userId, patch, actorUserId) {
    const existing = this.db.prepare("SELECT id, tenant_id, role, status FROM users WHERE id = ?").get(Number(userId));
    if (!existing) {
      throw authError("用户不存在。", 404, "USER_NOT_FOUND");
    }
    if (patch && String(patch.status) === "disabled") {
      if (actorUserId !== undefined && actorUserId !== null && Number(existing.id) === Number(actorUserId)) {
        throw authError("不能停用当前正在登录的管理员账号。", 400, "CANNOT_DISABLE_SELF");
      }
      if (String(existing.role) === "admin") {
        const activeAdmins = this.db.prepare(
          "SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin' AND status = 'active' AND id != ?"
        ).get(Number(existing.id));
        if (Number(activeAdmins && activeAdmins.cnt || 0) < 1) {
          throw authError("系统至少需要保留一个启用状态的管理员账号，无法停用最后一个管理员。", 400, "CANNOT_DISABLE_LAST_ADMIN");
        }
      }
    }
    return existing;
  }

  _commitAdminUpdateUser(existing, userId, patch, passwordHash) {
    const now = new Date().toISOString();
    runInTransaction(this.db, () => {
      if (patch.status && ["active", "disabled"].includes(String(patch.status))) {
        this._setAccountStatus(userId, existing.tenant_id, String(patch.status), now);
      }
      if (passwordHash) {
        this.db.prepare("UPDATE users SET password_hash = ? WHERE id = ?")
          .run(passwordHash, Number(userId));
        this._revokeUserSessions(userId, now, existing.tenant_id);
      }
      if (patch.force_logout) {
        this._revokeUserSessions(userId, now, existing.tenant_id);
      }
    });
    return this.services.session.getMe(userId, { allowSuspended: true });
  }

  adminUpdateUser(userId, patch, actorUserId) {
    const existing = this._prepareAdminUpdateUser(userId, patch, actorUserId);
    const passwordHash = patch && patch.password ? cryptoService.hashPassword(patch.password) : null;
    return this._commitAdminUpdateUser(existing, userId, patch || {}, passwordHash);
  }

  async adminUpdateUserAsync(userId, patch, actorUserId) {
    const existing = this._prepareAdminUpdateUser(userId, patch, actorUserId);
    const passwordHash = patch && patch.password ? await cryptoService.hashPasswordAsync(patch.password) : null;
    return this._commitAdminUpdateUser(existing, userId, patch || {}, passwordHash);
  }

  adminDeleteUser(userId, actorUserId) {
    const targetId = Number(userId);
    if (this.db.prepare("SELECT 1 FROM users WHERE id=? AND role='operator'").get(targetId))
      throw authError("工作区运营账号请使用停用，保留历史操作记录。",409,"OPERATOR_DISABLE_ONLY");
    const existing = this.db.prepare(
      "SELECT u.id, u.tenant_id, u.parent_user_id, u.username, u.role, u.status, u.account_class, "
      + "t.parent_tenant_id, t.credits_balance, t.status AS tenant_status "
      + "FROM users u JOIN tenants t ON t.id = u.tenant_id WHERE u.id = ?"
    ).get(targetId);
    if (!existing || String(existing.status) === "deleted" || String(existing.tenant_status) === "deleted") {
      throw authError("账号不存在或已被删除。", 404, "USER_NOT_FOUND");
    }
    if (actorUserId !== undefined && actorUserId !== null && Number(existing.id) === Number(actorUserId)) {
      throw authError("不能删除当前正在登录的管理员账号。", 400, "CANNOT_DELETE_SELF");
    }
    if (String(existing.role) === "admin") {
      const activeAdmins = this.db.prepare(
        "SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin' AND status = 'active' AND id != ?"
      ).get(Number(existing.id));
      if (Number(activeAdmins && activeAdmins.cnt || 0) < 1) {
        throw authError("系统至少需要保留一个启用状态的管理员账号，无法删除最后一个管理员。", 400, "CANNOT_DELETE_LAST_ADMIN");
      }
    }

    const now = new Date().toISOString();
    const unixSec = Math.floor(Date.now() / 1000);
    const origUsername = String(existing.username || "");
    const isSub = Boolean(existing.parent_tenant_id || existing.parent_user_id || existing.account_class === "sub");
    const accountClass = String(existing.role) === "admin" ? "admin" : (isSub ? "sub" : "main");

    return runInTransaction(this.db, () => {
      const deletedSubs = [];
      if (!isSub && accountClass !== "admin") {
        const children = this.db.prepare(
          "SELECT u.id, u.tenant_id, u.username FROM users u JOIN tenants t ON t.id = u.tenant_id "
          + "WHERE (t.parent_tenant_id = ? OR u.parent_user_id = ?) AND u.status != 'deleted'"
        ).all(Number(existing.tenant_id), Number(existing.id));
        for (const ch of children) {
          this._revokeUserSessions(ch.id, now);
          const archivedSubName = String(ch.username || "sub") + "#deleted_" + Number(ch.id) + "_" + unixSec;
          this.db.prepare("UPDATE users SET username = ?, status = 'deleted', token_version = token_version + 1 WHERE id = ?")
            .run(archivedSubName, Number(ch.id));
          this.db.prepare("UPDATE tenants SET status = 'deleted', credits_balance = 0, updated_at = ? WHERE id = ?")
            .run(now, Number(ch.tenant_id));
          this.db.prepare("UPDATE api_tokens SET is_active = 0 WHERE tenant_id = ? OR user_id = ?")
            .run(Number(ch.tenant_id), Number(ch.id));
          deletedSubs.push({
            user_id: Number(ch.id),
            tenant_id: Number(ch.tenant_id),
            username: String(ch.username || "")
          });
        }
        this.db.prepare("UPDATE user_groups SET status = 'deleted', updated_at = ? WHERE owner_tenant_id = ?")
          .run(now, Number(existing.tenant_id));
      } else if (isSub && existing.parent_tenant_id) {
        const leftover = Math.max(0, Number(existing.credits_balance || 0));
        if (leftover > 0) {
          this.db.prepare("UPDATE tenants SET credits_balance = credits_balance + ?, updated_at = ? WHERE id = ?")
            .run(leftover, now, Number(existing.parent_tenant_id));
          this.db.prepare("UPDATE tenants SET credits_balance = 0, updated_at = ? WHERE id = ?")
            .run(now, Number(existing.tenant_id));
        }
      }

      this._revokeUserSessions(existing.id, now);
      const archivedName = origUsername + "#deleted_" + Number(existing.id) + "_" + unixSec;
      this.db.prepare("UPDATE users SET username = ?, status = 'deleted', token_version = token_version + 1 WHERE id = ?")
        .run(archivedName, Number(existing.id));
      this.db.prepare("UPDATE tenants SET status = 'deleted', updated_at = ? WHERE id = ?")
        .run(now, Number(existing.tenant_id));
      this.db.prepare("UPDATE api_tokens SET is_active = 0 WHERE tenant_id = ? OR user_id = ?")
        .run(Number(existing.tenant_id), Number(existing.id));

      return {
        deleted: true,
        user_id: Number(existing.id),
        tenant_id: Number(existing.tenant_id),
        username: origUsername,
        account_class: accountClass,
        deleted_sub_count: deletedSubs.length,
        deleted_sub_usernames: deletedSubs.map((x) => x.username)
      };
    });
  }

  adminUpdateSubscription(tenantId, input, adminUserId) {
    const tenant = this.db.prepare("SELECT id, parent_tenant_id FROM tenants WHERE id = ?").get(Number(tenantId));
    if (!tenant) {
      throw authError("租户不存在。", 404, "TENANT_NOT_FOUND");
    }
    if (tenant.parent_tenant_id) {
      throw authError("子账号订阅套餐、配额与功能权限全量继承所属主账号，请直接修改所属主账号。", 409, "SUB_ACCOUNT_INHERITS_MAIN");
    }
    const current = this.db.prepare("SELECT * FROM subscriptions WHERE tenant_id = ?").get(Number(tenantId));
    if (!current) {
      throw authError("未找到租户订阅记录。", 404, "SUBSCRIPTION_NOT_FOUND");
    }
    let nextPlanId = Number(current.plan_id);
    let nextPlanCode = input.planCode;
    if (input.planCode) {
      const plan = this.db.prepare("SELECT id, code FROM plans WHERE code = ?").get(String(input.planCode));
      if (!plan) {
        throw authError("套餐代码无效：" + input.planCode, 400, "PLAN_NOT_FOUND");
      }
      nextPlanId = Number(plan.id);
      nextPlanCode = plan.code;
    }
    let nextExpiresAt = current.expires_at;
    if (input.expiresAt) {
      nextExpiresAt = new Date(input.expiresAt).toISOString();
    } else if (Number.isFinite(Number(input.extendDays)) && Number(input.extendDays) !== 0) {
      const baseMs = Math.max(Date.now(), Date.parse(current.expires_at) || Date.now());
      nextExpiresAt = new Date(baseMs + Number(input.extendDays) * 24 * 60 * 60 * 1000).toISOString();
    }
    const nextStatus = input.status
      ? String(input.status)
      : (nextPlanCode === "trial" ? "trial" : (nextPlanCode ? "active" : current.status));
    const mergedOverrides = parseJsonObject(current.override_limits_json, {});
    if (input.overrideLimits && typeof input.overrideLimits === "object" && !Array.isArray(input.overrideLimits)) {
      for (const [key, value] of Object.entries(input.overrideLimits)) {
        if (value === null || value === "") {
          delete mergedOverrides[key];
        } else if (key === "features") {
          mergedOverrides.features = Object.assign({}, mergedOverrides.features || {});
          for (const [feature, enabled] of Object.entries(value || {})) {
            if (enabled === null) delete mergedOverrides.features[feature];
            else if (typeof enabled === "boolean") mergedOverrides.features[feature] = enabled;
            else throw authError("功能开关必须为布尔值。", 400, "INVALID_OVERRIDE");
          }
        } else {
          if (["max_devices", "daily_score_limit", "daily_collect_limit", "rpm_limit", "max_sub_accounts"].includes(key)
            && (!Number.isSafeInteger(Number(value)) || Number(value) < (key === "max_devices" ? 1 : 0))) {
            throw authError("额度必须为有效的非负整数，设备数至少为 1。", 400, "INVALID_OVERRIDE");
          }
          mergedOverrides[key] = value;
        }
      }
    }
    if (input.maxSubAccounts === null || input.maxSubAccounts === "") delete mergedOverrides.max_sub_accounts;
    const nextOverrides = JSON.stringify(mergedOverrides);
    const now = new Date().toISOString();
    runInTransaction(this.db, () => {
      this.db.prepare(
        "UPDATE subscriptions SET plan_id = ?, status = ?, expires_at = ?, override_limits_json = ?, updated_by = ?, updated_at = ? WHERE tenant_id = ?"
      ).run(nextPlanId, nextStatus, nextExpiresAt, nextOverrides, adminUserId || null, now, Number(tenantId));
      const parsedOverrides = parseJsonObject(nextOverrides, {});
      if (input.maxSubAccounts !== undefined) {
        const val = input.maxSubAccounts === null || input.maxSubAccounts === ""
          ? null
          : Math.max(0, Math.floor(Number(input.maxSubAccounts)));
        this.db.prepare("UPDATE users SET max_sub_accounts = ? WHERE tenant_id = ?")
          .run(val, Number(tenantId));
        this.db.prepare("UPDATE user_groups SET max_sub_accounts = ?, updated_at = ? WHERE owner_tenant_id = ?")
          .run(val, now, Number(tenantId));
      } else if (parsedOverrides.max_sub_accounts !== undefined) {
        const val = parsedOverrides.max_sub_accounts === null || parsedOverrides.max_sub_accounts === ""
          ? null
          : Math.max(0, Math.floor(Number(parsedOverrides.max_sub_accounts)));
        this.db.prepare("UPDATE users SET max_sub_accounts = ? WHERE tenant_id = ?")
          .run(val, Number(tenantId));
        this.db.prepare("UPDATE user_groups SET max_sub_accounts = ?, updated_at = ? WHERE owner_tenant_id = ?")
          .run(val, now, Number(tenantId));
      }
    });
    if (nextStatus === "suspended") {
      this._notifyRevoked({ tenantId: Number(tenantId) });
      const children = this.db.prepare(
        "SELECT id FROM tenants WHERE parent_tenant_id = ? AND status != 'deleted'"
      ).all(Number(tenantId));
      for (const ch of children) {
        this._notifyRevoked({ tenantId: Number(ch.id) });
      }
    }
    return this.services.policy.resolveTenantPolicy(tenantId, { allowSuspended: true });
  }

  listPlans() {
    return this.db.prepare("SELECT * FROM plans ORDER BY id ASC").all().map((row) => {
      const features = parseJsonObject(row.features_json, {});
      const rawPs = row.platform_scoring_json ? parseJsonObject(row.platform_scoring_json, {}) : {};
      return {
        id: Number(row.id),
        code: row.code,
        name: row.name,
        max_devices: Number(row.max_devices),
        device_policy: row.device_policy,
        daily_score_limit: Number(row.daily_score_limit),
        daily_collect_limit: Number(row.daily_collect_limit),
        rpm_limit: Number(row.rpm_limit !== undefined ? row.rpm_limit : 120),
        max_sub_accounts: Number(row.max_sub_accounts !== undefined ? row.max_sub_accounts : 0),
        features: features,
        platform_scoring: normalizePlanPlatformScoring(rawPs, features),
        monthly_credits_grant: Number(row.monthly_credits_grant || 0),
        price_yuan: Number(row.price_yuan || 0)
      };
    });
  }

  _prepareRegisterClient(input) {
    const reg = this.services.settings.getRegistrationSettings();
    if (!reg.enabled) {
      throw authError("系统当前未开放自助注册，请联系管理员开通账号。", 403, "REGISTRATION_DISABLED");
    }
    if (this.securityGuard && input.ip) {
      this.securityGuard.checkLoginRate(input.ip);
      this.securityGuard.checkRegistrationRate(input.ip);
    }
    const username = String(input.username || "").trim();
    const password = String(input.password || "");
    if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) {
      throw authError("用户名需为 3~32 位字母、数字、下划线、点或短横线。", 400, "INVALID_USERNAME");
    }
    if (password.length < 6) {
      throw authError("密码长度至少为 6 位。", 400, "WEAK_PASSWORD");
    }
    return { reg, username, password };
  }

  _auditClientRegistration(created, reg, username, input) {
    this.services.audit.writeAuditLog({
      tenantId: created.tenant_id,
      userId: created.user_id,
      action: "client_self_registered",
      resource: "user:" + username,
      meta: { plan_code: reg.default_plan_code, initial_credits: reg.initial_credits },
      ip: input.ip || null
    });
  }

  registerClient(input) {
    const { reg, username, password } = this._prepareRegisterClient(input);
    const created = this.createUserWithTenant({
      username: username,
      password: password,
      contact: input.contact || "",
      role: "owner",
      planCode: reg.default_plan_code,
      validDays: reg.valid_days,
      initialCredits: reg.initial_credits
    }, null);
    this._auditClientRegistration(created, reg, username, input);
    return this.services.session.login({
      username: username,
      password: password,
      deviceFingerprint: input.deviceFingerprint,
      deviceName: input.deviceName,
      clientType: input.clientType,
      ip: input.ip
    });
  }

  async registerClientAsync(input) {
    const { reg, username, password } = this._prepareRegisterClient(input);
    const created = await this.createUserWithTenantAsync({
      username: username,
      password: password,
      contact: input.contact || "",
      role: "owner",
      planCode: reg.default_plan_code,
      validDays: reg.valid_days,
      initialCredits: reg.initial_credits
    }, null);
    this._auditClientRegistration(created, reg, username, input);
    return this.services.session.loginAsync({
      username: username,
      password: password,
      deviceFingerprint: input.deviceFingerprint,
      deviceName: input.deviceName,
      clientType: input.clientType,
      ip: input.ip
    });
  }

  ensureOwnerGroup(ownerTenantId, ownerUserId) {
    const tenant = this.db.prepare(
      "SELECT id, name, status, parent_tenant_id, group_id, account_type FROM tenants WHERE id = ?"
    ).get(Number(ownerTenantId));
    if (!tenant) {
      throw authError("主账号工作空间不存在。", 404, "TENANT_NOT_FOUND");
    }
    if (tenant.parent_tenant_id || tenant.account_type === "sub") {
      throw authError("子账号 (sub) 无权管理其他子账号。", 403, "OWNER_ONLY");
    }
    const user = this.db.prepare(
      "SELECT id, username, role FROM users WHERE id = ? AND tenant_id = ?"
    ).get(Number(ownerUserId), Number(ownerTenantId));
    if (!user || user.role !== "owner") {
      throw authError("仅主账号 (main) 可管理子账号。", 403, "OWNER_ONLY");
    }
    let group = this.db.prepare("SELECT * FROM user_groups WHERE owner_tenant_id = ?").get(Number(ownerTenantId));
    if (!group) {
      const now = new Date().toISOString();
      const grpName = String(user.username || tenant.name || ("main-" + ownerTenantId));
      const ins = this.db.prepare(
        "INSERT INTO user_groups (name, owner_user_id, owner_tenant_id, max_sub_accounts, status, created_at, updated_at) "
        + "VALUES (?, ?, ?, NULL, 'active', ?, ?)"
      ).run(grpName, Number(user.id), Number(ownerTenantId), now, now);
      this.db.prepare("UPDATE tenants SET group_id = ? WHERE id = ?").run(Number(ins.lastInsertRowid), Number(ownerTenantId));
      group = this.db.prepare("SELECT * FROM user_groups WHERE id = ?").get(Number(ins.lastInsertRowid));
    }
    return { group, tenant, user };
  }

  getUserGroupOverview(tenantId, userId) {
    const policy = this.services.policy.resolveTenantPolicy(tenantId);
    const isSub = Boolean(policy.group && policy.group.is_sub_account);
    if (isSub) {
      return {
        class: "sub",
        account_class: "sub",
        is_owner: false,
        is_sub_account: true,
        group: policy.group,
        subscription: policy.subscription,
        owner_limits: null,
        owner_features: null,
        owner_models: [],
        owner_balance: policy.credits.balance,
        members: []
      };
    }

    const user = this.db.prepare("SELECT id, username, role, account_class FROM users WHERE id = ?").get(Number(userId));
    const isMainOwner = Boolean(user && (user.account_class === "main" || (!user.account_class && user.role === "owner")));
    if (!isMainOwner) {
      return {
        class: "admin",
        account_class: "admin",
        is_owner: false,
        is_sub_account: false,
        group: policy.group,
        subscription: policy.subscription,
        owner_limits: policy.limits,
        owner_features: policy.features,
        owner_models: toPublicModelList(policy.available_models),
        owner_balance: policy.credits.balance,
        members: []
      };
    }

    const { group } = this.ensureOwnerGroup(tenantId, userId);
    const refreshedPolicy = this.services.policy.resolveTenantPolicy(tenantId);
    const rows = this.db.prepare(
      "SELECT u.id AS user_id, u.tenant_id, u.account_class, u.username, u.contact, u.status AS user_status, u.last_login_at, u.created_at, "
      + "t.name AS tenant_name, t.status AS tenant_status, t.credits_balance, "
      + "(SELECT MAX(ud.last_seen_at) FROM user_devices ud WHERE ud.user_id = u.id) AS last_device_seen_at, "
      + "(SELECT COUNT(*) FROM user_devices ud WHERE ud.user_id = u.id AND ud.revoked_at IS NULL) AS active_devices_count, "
      + "(SELECT COUNT(*) FROM products pr WHERE pr.tenant_id = u.tenant_id) AS saved_products_count "
      + "FROM users u JOIN tenants t ON t.id = u.tenant_id "
      + "WHERE t.parent_tenant_id = ? AND t.status != 'deleted' ORDER BY u.id DESC"
    ).all(Number(tenantId));

    const members = rows.map((row) => {
      const subPolicy = this.services.policy.resolveTenantPolicy(row.tenant_id, { allowSuspended: true });
      const usage = this.services.billing.getDailyUsage(row.tenant_id);
      return {
        user_id: Number(row.user_id),
        tenant_id: Number(row.tenant_id),
        class: "sub",
        account_class: "sub",
        username: row.username,
        contact: row.contact || "",
        status: row.user_status,
        tenant_name: row.tenant_name,
        credits_balance: subPolicy.credits.balance,
        shared_pool: subPolicy.credits.shared_pool,
        usage_today: usage,
        total_spent: this.services.billing.queryCreditLedger(row.tenant_id).summary.net_spent,
        limits: subPolicy.limits,
        features: subPolicy.features,
        active_model: toPublicModelView(subPolicy.active_model),
        authorized_models: toPublicModelList(subPolicy.available_models),
        model_access_mode: subPolicy.model_access_mode,
        active_devices_count: Number(row.active_devices_count || 0),
        saved_products_count: Number(row.saved_products_count || 0),
        last_online_at: pickLatestIsoTimestamp(row.last_login_at, row.last_device_seen_at),
        created_at: row.created_at
      };
    });

    return {
      class: "main",
      account_class: "main",
      is_owner: true,
      is_sub_account: false,
      group: {
        id: Number(group.id),
        class: "main",
        account_class: "main",
        name: String(group.name),
        owner_user_id: Number(group.owner_user_id),
        owner_tenant_id: Number(group.owner_tenant_id),
        owner_username: user.username,
        max_sub_accounts: Number(refreshedPolicy.group.max_sub_accounts || 0),
        used_sub_accounts: members.length,
        remaining_sub_accounts: Math.max(0, Number(refreshedPolicy.group.max_sub_accounts || 0) - members.length)
      },
      subscription: refreshedPolicy.subscription,
      owner_limits: refreshedPolicy.limits,
      owner_features: refreshedPolicy.features,
      owner_models: toPublicModelList(refreshedPolicy.available_models),
      owner_balance: refreshedPolicy.credits.balance,
      members: members
    };
  }

  renameUserGroup(ownerTenantId, ownerUserId, name) {
    const cleanName = String(name || "").trim().slice(0, 80);
    if (!cleanName) {
      throw authError("用户组名称不能为空。", 400, "INVALID_GROUP_NAME");
    }
    const { group } = this.ensureOwnerGroup(ownerTenantId, ownerUserId);
    const now = new Date().toISOString();
    this.db.prepare("UPDATE user_groups SET name = ?, updated_at = ? WHERE id = ?").run(cleanName, now, Number(group.id));
    this.services.audit.writeAuditLog({
      tenantId: Number(ownerTenantId),
      userId: Number(ownerUserId),
      action: "rename_user_group",
      resource: "group:" + group.id,
      meta: { name: cleanName }
    });
    return this.getUserGroupOverview(ownerTenantId, ownerUserId);
  }

  _assertNoSubAccountOverrides(input, options) {
    const src = input && typeof input === "object" ? input : {};
    const isUpdate = Boolean(options && options.isUpdate);
    const hasVal = (v) => v !== undefined && v !== null && v !== "";
    const hasNonInheritMode = hasVal(src.model_access_mode) && String(src.model_access_mode).trim() !== "inherit";
    const hasModelIds = isUpdate
      ? src.model_ids !== undefined
      : (Array.isArray(src.model_ids) && (src.model_ids.length > 0 || String(src.model_access_mode || "") !== "inherit"));
    const hasActiveModel = hasVal(src.active_model_id);
    const hasLimitField = hasVal(src.daily_score_limit)
      || hasVal(src.daily_collect_limit)
      || hasVal(src.rpm_limit)
      || (isUpdate ? src.max_devices !== undefined : (hasVal(src.max_devices) && Number(src.max_devices) !== 1));
    const hasFeatures = src.features !== undefined && src.features !== null
      && (typeof src.features !== "object" || Object.keys(src.features).length > 0);
    if (hasNonInheritMode || hasModelIds || hasActiveModel || hasLimitField || hasFeatures) {
      throw authError("子账号全量继承所属主账号配置，无需也不可单独设置配额、权限或模型。", 409, "SUB_ACCOUNT_INHERITS_MAIN");
    }
  }

  _prepareCreateSubAccount(ownerTenantId, ownerUserId, input, options) {
    const data = input && typeof input === "object" ? input : {};
    const adminActor = options && options.adminUserId
      ? this.db.prepare("SELECT id, role, status FROM users WHERE id = ?").get(Number(options.adminUserId))
      : null;
    if (options && options.adminUserId && (!adminActor || adminActor.role !== "admin" || adminActor.status !== "active")) {
      throw authError("管理员身份无效。", 403, "ADMIN_REQUIRED");
    }
    const grantFromAdmin = Boolean(adminActor);
    const username = String(data.username || "").trim();
    const password = String(data.password || "");
    if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) {
      throw authError("子账号用户名需为 3~32 位字母、数字、下划线、点或短横线。", 400, "INVALID_USERNAME");
    }
    if (password.length < 6) {
      throw authError("子账号密码长度至少为 6 位。", 400, "WEAK_PASSWORD");
    }
    const existingPre = this.db.prepare("SELECT id FROM users WHERE username = ?").get(username);
    if (existingPre) {
      throw authError("用户名已存在：" + username, 409, "USERNAME_EXISTS");
    }
    const { group } = this.ensureOwnerGroup(ownerTenantId, ownerUserId);
    const ownerPolicy = this.services.policy.resolveTenantPolicy(ownerTenantId);
    if (!ownerPolicy.subscription.is_active) {
      throw authError("当前主账号订阅已过期，无法分配子账号。", 402, "SUBSCRIPTION_EXPIRED");
    }
    const maxSubs = Number(ownerPolicy.group && ownerPolicy.group.max_sub_accounts || 0);
    if (maxSubs <= 0) {
      throw authError("当前套餐暂未开放子账号分配名额，请联系管理员开通或升级套餐。", 403, "SUB_ACCOUNT_LIMIT_REACHED", {
        used: 0,
        max: 0
      });
    }

    const initialCredits = data.initial_credits !== undefined && data.initial_credits !== null && data.initial_credits !== ""
      ? Math.max(0, Math.floor(Number(data.initial_credits)))
      : 0;
    if (!Number.isFinite(initialCredits) || initialCredits < 0) {
      throw authError("积分参数必须为非负整数。", 400, "INVALID_CREDIT_DELTA");
    }
    if (initialCredits !== 0) {
      throw authError("子账号统一共用主账号积分池，无需单独分配或划拨积分。", 409, "SHARED_CREDIT_POOL");
    }

    this._assertNoSubAccountOverrides(data, { isUpdate: false });
    const ownerSub = this.db.prepare("SELECT plan_id, status, starts_at, expires_at FROM subscriptions WHERE tenant_id = ?").get(Number(ownerTenantId));
    return { ownerTenantId, ownerUserId, data, grantFromAdmin, username, password, group, maxSubs, initialCredits, ownerSub };
  }

  _commitCreateSubAccount(prep, passwordHash) {
    const { ownerTenantId, ownerUserId, data, grantFromAdmin, username, group, maxSubs, initialCredits, ownerSub } = prep;
    const now = new Date().toISOString();

    return runInTransaction(this.db, () => {
      const existingUser = this.db.prepare("SELECT id FROM users WHERE username = ?").get(username);
      if (existingUser) {
        throw authError("用户名已存在：" + username, 409, "USERNAME_EXISTS");
      }
      const cntRow = this.db.prepare("SELECT COUNT(*) AS cnt FROM tenants WHERE parent_tenant_id = ? AND status != 'deleted'").get(Number(ownerTenantId));
      const currentCount = Number(cntRow && cntRow.cnt || 0);
      if (currentCount >= maxSubs) {
        throw authError(
          "已达到可分配子账号数量上限（" + currentCount + "/" + maxSubs + "），请先清理闲置子账号或联系管理员扩容。",
          403,
          "SUB_ACCOUNT_LIMIT_REACHED",
          { used: currentCount, max: maxSubs }
        );
      }

      const ownerTenant = this.db.prepare("SELECT credits_balance, storage_quota_mb FROM tenants WHERE id = ?").get(Number(ownerTenantId));
      const ownerBalance = Number(ownerTenant && ownerTenant.credits_balance || 0);
      if (!grantFromAdmin && initialCredits > ownerBalance) {
        throw authError(
          "主账号可用积分不足（当前剩余 " + ownerBalance + " 积分，无法划拨 " + initialCredits + " 积分）。",
          402,
          "INSUFFICIENT_CREDITS",
          { balance: ownerBalance, required: initialCredits }
        );
      }

      const subTenantName = String(data.tenant_name || (username + " 的独立空间")).trim().slice(0, 80);
      const tInfo = this.db.prepare(
        "INSERT INTO tenants (name, status, active_model_id, model_access_mode, credits_balance, credit_pool_mode, cache_version, storage_quota_mb, group_id, parent_tenant_id, account_type, created_at, updated_at) "
        + "VALUES (?, 'active', NULL, 'inherit', 0, 'shared', 1, ?, ?, ?, 'sub', ?, ?)"
      ).run(
        subTenantName,
        Number(ownerTenant && ownerTenant.storage_quota_mb || 2048),
        Number(group.id),
        Number(ownerTenantId),
        now,
        now
      );
      const subTenantId = Number(tInfo.lastInsertRowid);

      const uInfo = this.db.prepare(
        "INSERT INTO users (tenant_id, parent_user_id, account_class, username, contact, password_hash, role, status, token_version, created_at) "
        + "VALUES (?, ?, 'sub', ?, ?, ?, 'member', 'active', 1, ?)"
      ).run(subTenantId, Number(ownerUserId), username, data.contact ? String(data.contact).trim() : null, passwordHash, now);
      const subUserId = Number(uInfo.lastInsertRowid);

      this.db.prepare(
        "INSERT INTO subscriptions (tenant_id, plan_id, status, starts_at, expires_at, override_limits_json, updated_by, updated_at) "
        + "VALUES (?, ?, ?, ?, ?, '{}', ?, ?)"
      ).run(
        subTenantId,
        Number(ownerSub ? ownerSub.plan_id : 1),
        String(ownerSub ? ownerSub.status : "active"),
        String(ownerSub ? ownerSub.starts_at : now),
        String(ownerSub ? ownerSub.expires_at : now),
        Number(ownerUserId),
        now
      );

      this.db.prepare("INSERT INTO tenant_integrations (tenant_id, client_prefs_json, updated_at) VALUES (?, '{}', ?)")
        .run(subTenantId, now);

      this.services.audit.writeAuditLog({
        tenantId: Number(ownerTenantId),
        userId: Number(ownerUserId),
        action: "create_sub_account",
        resource: "user:" + username,
        meta: { sub_user_id: subUserId, sub_tenant_id: subTenantId, initial_credits: 0 }
      });

      return this.services.session.getMe(subUserId);
    });
  }

  createSubAccount(ownerTenantId, ownerUserId, input, options) {
    const prep = this._prepareCreateSubAccount(ownerTenantId, ownerUserId, input, options);
    const passwordHash = cryptoService.hashPassword(prep.password);
    return this._commitCreateSubAccount(prep, passwordHash);
  }

  async createSubAccountAsync(ownerTenantId, ownerUserId, input, options) {
    const prep = this._prepareCreateSubAccount(ownerTenantId, ownerUserId, input, options);
    const passwordHash = await cryptoService.hashPasswordAsync(prep.password);
    return this._commitCreateSubAccount(prep, passwordHash);
  }

  _requireOwnedSubAccount(ownerTenantId, targetUserId) {
    const row = this.db.prepare(
      "SELECT u.id AS user_id, u.tenant_id, u.username, u.contact, u.role, u.status AS user_status, "
      + "t.parent_tenant_id, t.credits_balance, t.active_model_id "
      + "FROM users u JOIN tenants t ON t.id = u.tenant_id "
      + "WHERE u.id = ? AND t.parent_tenant_id = ? AND t.status != 'deleted'"
    ).get(Number(targetUserId), Number(ownerTenantId));
    if (!row) {
      throw authError("子账号不存在或不属于当前用户组。", 404, "SUB_ACCOUNT_NOT_FOUND");
    }
    return row;
  }

  logoutSubAccount(ownerTenantId, ownerUserId, targetUserId) {
    this.ensureOwnerGroup(ownerTenantId, ownerUserId);
    const sub = this._requireOwnedSubAccount(ownerTenantId, targetUserId);
    return runInTransaction(this.db, () => {
      const now = new Date().toISOString();
      this._revokeUserSessions(sub.user_id, now, sub.tenant_id);
      return { logged_out: true, user_id: sub.user_id };
    });
  }

  _prepareUpdateSubAccount(ownerTenantId, ownerUserId, targetUserId, patch) {
    this.ensureOwnerGroup(ownerTenantId, ownerUserId);
    const sub = this._requireOwnedSubAccount(ownerTenantId, targetUserId);
    const body = patch && typeof patch === "object" ? patch : {};
    this._assertNoSubAccountOverrides(body, { isUpdate: true });
    if (body.password && String(body.password).length < 6) {
      throw authError("子账号新密码长度至少为 6 位。", 400, "WEAK_PASSWORD");
    }
    return { sub, body };
  }

  _commitUpdateSubAccount(ownerTenantId, ownerUserId, sub, body, passwordHash) {
    const now = new Date().toISOString();
    runInTransaction(this.db, () => {
      if (body.status && ["active", "disabled"].includes(String(body.status))) {
        const nextStatus = String(body.status);
        this._setAccountStatus(sub.user_id, sub.tenant_id, nextStatus, now);
      }
      if (body.contact !== undefined) {
        this.db.prepare("UPDATE users SET contact = ? WHERE id = ?")
          .run(body.contact ? String(body.contact).trim().slice(0, 120) : null, Number(sub.user_id));
      }
      if (passwordHash) {
        this.db.prepare("UPDATE users SET password_hash = ? WHERE id = ?")
          .run(passwordHash, Number(sub.user_id));
        this._revokeUserSessions(sub.user_id, now, sub.tenant_id);
      }
      if (body.force_logout) {
        this._revokeUserSessions(sub.user_id, now, sub.tenant_id);
      }
    });

    this.services.audit.writeAuditLog({
      tenantId: Number(ownerTenantId),
      userId: Number(ownerUserId),
      action: "update_sub_account",
      resource: "user:" + sub.username,
      meta: { sub_user_id: Number(sub.user_id), status: body.status, reset_password: Boolean(body.password) }
    });
    return this.getUserGroupOverview(ownerTenantId, ownerUserId);
  }

  updateSubAccount(ownerTenantId, ownerUserId, targetUserId, patch) {
    const { sub, body } = this._prepareUpdateSubAccount(ownerTenantId, ownerUserId, targetUserId, patch);
    const passwordHash = body.password ? cryptoService.hashPassword(String(body.password)) : null;
    return this._commitUpdateSubAccount(ownerTenantId, ownerUserId, sub, body, passwordHash);
  }

  async updateSubAccountAsync(ownerTenantId, ownerUserId, targetUserId, patch) {
    const { sub, body } = this._prepareUpdateSubAccount(ownerTenantId, ownerUserId, targetUserId, patch);
    const passwordHash = body.password ? await cryptoService.hashPasswordAsync(String(body.password)) : null;
    return this._commitUpdateSubAccount(ownerTenantId, ownerUserId, sub, body, passwordHash);
  }

  transferSubAccountCredits(ownerTenantId, ownerUserId, targetUserId) {
    this.ensureOwnerGroup(ownerTenantId, ownerUserId);
    this._requireOwnedSubAccount(ownerTenantId, targetUserId);
    throw authError("子账号统一消费主账号共享积分池，不支持成员间积分划拨。", 409, "SHARED_CREDIT_POOL");
  }

  getSubAccountBilling(ownerTenantId, ownerUserId, targetUserId, queryOptions) {
    this.ensureOwnerGroup(ownerTenantId, ownerUserId);
    const sub = this._requireOwnedSubAccount(ownerTenantId, targetUserId);
    return this.services.billing.getQuotaAndBillingSummary(
      Number(sub.tenant_id),
      Number(sub.user_id),
      Object.assign({}, queryOptions || {}, { allowSuspended: true })
    );
  }

  deleteSubAccount(ownerTenantId, ownerUserId, targetUserId) {
    this.ensureOwnerGroup(ownerTenantId, ownerUserId);
    const sub = this._requireOwnedSubAccount(ownerTenantId, targetUserId);
    const now = new Date().toISOString();
    return runInTransaction(this.db, () => {
      const subRow = this.db.prepare("SELECT credits_balance FROM tenants WHERE id = ?").get(Number(sub.tenant_id));
      const remaining = Math.max(0, Number(subRow && subRow.credits_balance || 0));
      let ownerBalance = Number((this.db.prepare("SELECT credits_balance FROM tenants WHERE id = ?").get(Number(ownerTenantId)) || {}).credits_balance || 0);
      if (remaining > 0) {
        ownerBalance += remaining;
        this.db.prepare("UPDATE tenants SET credits_balance = 0, updated_at = ? WHERE id = ?").run(now, Number(sub.tenant_id));
        this.db.prepare("UPDATE tenants SET credits_balance = ?, updated_at = ? WHERE id = ?").run(ownerBalance, now, Number(ownerTenantId));
      }
      this._setAccountStatus(sub.user_id, sub.tenant_id, "disabled", now);
      const releasedUsername = `${sub.username}#deleted_${sub.user_id}_${Date.now()}`;
      this.db.prepare("UPDATE users SET username = ?, status = 'deleted', token_version = token_version + 1 WHERE id = ?").run(releasedUsername, sub.user_id);
      this.db.prepare("UPDATE tenants SET status = 'deleted', updated_at = ? WHERE id = ?").run(now, sub.tenant_id);
      this.db.prepare("UPDATE api_tokens SET is_active = 0 WHERE tenant_id = ?").run(sub.tenant_id);
      this.services.audit.writeAuditLog({
        tenantId: Number(ownerTenantId),
        userId: Number(ownerUserId),
        action: "delete_sub_account",
        resource: "user:" + sub.username,
        meta: { retained_tenant_id: Number(sub.tenant_id), reclaimed_credits: remaining }
      });
      return {
        deleted: true,
        deleted_user_id: Number(sub.user_id),
        deleted_tenant_id: Number(sub.tenant_id),
        retained_tenant_id: Number(sub.tenant_id),
        reclaimed_credits: remaining,
        owner_balance: ownerBalance
      };
    });
  }
}
module.exports = { AccountsService };
