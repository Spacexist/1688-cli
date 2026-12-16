const crypto = require("node:crypto");

const { runInTransaction } = require("../../db/sqlite");
const cryptoService = require("../crypto.service");

const { authError, toPublicModelView, toPublicModelList } = require("./auth-support");
const { accountScopes } = require("../../repositories/shop-operations.repository");
const { normalizeScopes, hasScope } = require("../../kernel/scopes");

function requestedTokenScopes(raw) {
  const scopes = normalizeScopes(raw, [], true);
  if (!scopes.length) throw authError("请指定有效的 API Key 权限范围。", 400, "API_TOKEN_SCOPES_INVALID");
  return scopes;
}

/** Own session rules; cross-domain collaborators are injected by AuthService. */
class SessionService {
  constructor(context, services) {
    this.authContext = context;
    this.db = context.db;
    this.jwtSecret = context.jwtSecret;
    this.securityGuard = context.securityGuard;
    this.sseTickets = context.sseTickets;
    this.services = services;
  }

  _notifyRevoked(filter) {
    if (this.authContext && typeof this.authContext.notifySessionRevoked === "function") {
      this.authContext.notifySessionRevoked(filter);
    }
  }

  ensureDeviceSlot(user, policy, deviceInput) {
    const fingerprint = String(deviceInput.deviceFingerprint || "").trim();
    if (!fingerprint || fingerprint.length < 6) {
      throw authError("缺少有效的设备指纹 (device_fingerprint)。", 400, "DEVICE_FINGERPRINT_REQUIRED");
    }
    const now = new Date().toISOString();
    const clientType = deviceInput.clientType === "extension" ? "extension" : "web";
    const deviceName = String(deviceInput.deviceName || (clientType === "extension" ? "Chrome Extension" : "Web Browser")).slice(0, 120);
    const ip = deviceInput.ip ? String(deviceInput.ip).slice(0, 64) : null;

    return runInTransaction(this.db, () => {
      const existing = this.db.prepare(
        "SELECT id, revoked_at FROM user_devices WHERE user_id = ? AND device_fingerprint = ?"
      ).get(Number(user.id), fingerprint);

      // Enforce single-place login for all customer/sub accounts; admins remain exempt for ops safety.
      const maxDevices = user.role === "admin" ? Math.max(1, Number(policy.limits.max_devices || 1)) : 1;
      const effectiveDevicePolicy = user.role === "admin" ? policy.limits.device_policy : "KICK_OLDEST";
      const activeOthers = this.db.prepare(
        "SELECT id, device_fingerprint, device_name, client_type, last_ip, last_seen_at "
        + "FROM user_devices WHERE user_id = ? AND revoked_at IS NULL AND device_fingerprint != ? "
        + "ORDER BY datetime(last_seen_at) ASC, id ASC"
      ).all(Number(user.id), fingerprint);

      if (user.role !== "admin" && activeOthers.length >= maxDevices) {
        if (effectiveDevicePolicy === "KICK_OLDEST") {
          const kickCount = activeOthers.length - maxDevices + 1;
          for (let index = 0; index < kickCount; index += 1) {
            const victim = activeOthers[index];
            this.db.prepare("UPDATE user_devices SET revoked_at = ? WHERE id = ?").run(now, Number(victim.id));
            this.db.prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL").run(now, Number(victim.id));
          }
        } else {
          throw authError(
            "该账号已达到最大同时在线设备上限（" + maxDevices + " 台），请先下线旧设备或联系管理员扩容。",
            403,
            "DEVICE_LIMIT_REACHED",
            { max_devices: maxDevices, active_devices: activeOthers }
          );
        }
      }

      if (existing) {
        if (existing.revoked_at) {
          this.db.prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL")
            .run(now, Number(existing.id));
        }
        this.db.prepare(
          "UPDATE user_devices SET device_name = ?, client_type = ?, last_ip = ?, last_seen_at = ?, session_version = session_version + CASE WHEN revoked_at IS NULL THEN 0 ELSE 1 END, revoked_at = NULL WHERE id = ?"
        ).run(deviceName, clientType, ip, now, Number(existing.id));
        return Number(existing.id);
      }

      const inserted = this.db.prepare(
        "INSERT INTO user_devices (user_id, tenant_id, device_fingerprint, device_name, client_type, last_ip, last_seen_at, revoked_at, created_at) "
        + "VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)"
      ).run(Number(user.id), Number(user.tenant_id), fingerprint, deviceName, clientType, ip, now, now);
      return Number(inserted.lastInsertRowid);
    });
  }

  issueSessionTokens(user, policy, deviceId) {
    const device = this.db.prepare("SELECT session_version FROM user_devices WHERE id = ? AND user_id = ?")
      .get(Number(deviceId), Number(user.id));
    if (!device) throw authError("设备会话不存在。", 401, "DEVICE_REVOKED");
    const accessToken = cryptoService.signAccessToken({
      sub: Number(user.id),
      tid: Number(user.tenant_id),
      role: String(user.role),
      plan: String(policy.subscription.plan_code),
      did: Number(deviceId),
      dver: Number(device.session_version),
      tver: Number(user.token_version || 1)
    }, this.jwtSecret, cryptoService.ACCESS_TOKEN_TTL_SECONDS);

    const refreshToken = cryptoService.generateOpaqueToken(48);
    const tokenHash = cryptoService.sha256Hex(refreshToken);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + cryptoService.REFRESH_TOKEN_TTL_SECONDS * 1000).toISOString();
    const row = this.db.prepare(
      "INSERT INTO refresh_tokens (user_id, device_id, token_hash, expires_at, revoked_at, replaced_by_id, created_at) "
      + "VALUES (?, ?, ?, ?, NULL, NULL, ?)"
    ).run(Number(user.id), Number(deviceId), tokenHash, expiresAt, now.toISOString());

    return {
      access_token: accessToken,
      refresh_token: refreshToken,
      refresh_token_id: Number(row.lastInsertRowid),
      expires_in: cryptoService.ACCESS_TOKEN_TTL_SECONDS
    };
  }

  _prepareLogin(input) {
    const username = String(input.username || "").trim();
    if (this.securityGuard && input.ip) {
      this.securityGuard.checkLoginRate(input.ip, username);
    }
    const password = String(input.password || "");
    if (!username || !password) {
      throw authError("请输入用户名和密码。", 400, "MISSING_CREDENTIALS");
    }
    const user = this.db.prepare(
      "SELECT id, tenant_id, username, contact, password_hash, role, status, token_version FROM users WHERE username = ?"
    ).get(username);
    return { user, username, password };
  }

  _finalizeLogin(user, passwordValid, username, input) {
    if (!user || !passwordValid) {
      if (this.securityGuard && input.ip) {
        this.securityGuard.recordLoginFailure(input.ip, username);
      }
      this.services.audit.writeAuditLog({ action: "login_failed", resource: username, ip: input.ip });
      throw authError("用户名或密码错误。", 401, "INVALID_CREDENTIALS");
    }
    if (String(user.status) !== "active") {
      throw authError("账号已被禁用，请联系管理员。", 403, "USER_DISABLED");
    }
    if (input.requiredRole && String(user.role) !== String(input.requiredRole)) {
      this.services.audit.writeAuditLog({
        tenantId: Number(user.tenant_id),
        userId: Number(user.id),
        action: "login_role_denied",
        resource: "required:" + String(input.requiredRole),
        meta: { actual_role: user.role },
        ip: input.ip
      });
      throw authError(
        String(input.requiredRole) === "admin"
          ? "当前账号不是管理员，无权访问 /spacexist 管理端。"
          : "当前账号权限不足，无法登录该入口。",
        403,
        String(input.requiredRole) === "admin" ? "ADMIN_ONLY" : "ROLE_FORBIDDEN"
      );
    }

    const policy = this.services.policy.resolveTenantPolicy(user.tenant_id);
    const deviceId = this.ensureDeviceSlot(user, policy, input);
    if (this.securityGuard && input.ip) {
      this.securityGuard.clearLoginFailures(input.ip, username);
    }
    const tokens = this.issueSessionTokens(user, policy, deviceId);
    const now = new Date().toISOString();
    this.db.prepare("UPDATE users SET last_login_at = ? WHERE id = ?").run(now, Number(user.id));
    this.services.audit.writeAuditLog({
      tenantId: Number(user.tenant_id),
      userId: Number(user.id),
      action: "login_success",
      resource: "device:" + deviceId,
      meta: { client_type: input.clientType || "web" },
      ip: input.ip
    });

    return {
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      expires_in: tokens.expires_in,
      device_id: deviceId,
      user: {
        id: Number(user.id),
        tenant_id: Number(user.tenant_id),
        username: user.username,
        role: user.role,
        class: policy.tenant.class,
        account_class: policy.tenant.account_class,
        account_type: policy.tenant.account_type,
        is_sub_account: Boolean(policy.group && policy.group.is_sub_account)
      },
      group: policy.group,
      subscription: policy.subscription,
      features: policy.features,
      limits: policy.limits,
      active_model: toPublicModelView(policy.active_model),
      available_models: toPublicModelList(policy.available_models),
      scoring_preferences: policy.scoring_preferences,
      platform_scoring: policy.platform_scoring,
      risk_control: policy.risk_control,
      usage_today: this.services.billing.getDailyUsage(user.tenant_id),
      credit_balance: policy.credits.balance,
      billing_rates: policy.credits.rates,
      announcement: this.services.settings.getAnnouncementSettings(),
      api_policy: this.services.settings.getApiPolicy()
    };
  }

  login(input) {
    const prep = this._prepareLogin(input);
    const passwordValid = Boolean(prep.user && cryptoService.verifyPassword(prep.password, prep.user.password_hash));
    return this._finalizeLogin(prep.user, passwordValid, prep.username, input);
  }

  async loginAsync(input) {
    const prep = this._prepareLogin(input);
    const passwordValid = Boolean(prep.user && await cryptoService.verifyPasswordAsync(prep.password, prep.user.password_hash));
    return this._finalizeLogin(prep.user, passwordValid, prep.username, input);
  }

  refresh(input) {
    const rawRefresh = String(input.refreshToken || "").trim();
    const fingerprint = String(input.deviceFingerprint || "").trim();
    if (!rawRefresh || !fingerprint) {
      throw authError("缺少刷新令牌或设备指纹。", 401, "REFRESH_INVALID");
    }
    const tokenHash = cryptoService.sha256Hex(rawRefresh);
    const record = this.db.prepare(
      "SELECT rt.id, rt.user_id, rt.device_id, rt.expires_at, rt.revoked_at, "
      + "ud.device_fingerprint, ud.revoked_at AS device_revoked_at "
      + "FROM refresh_tokens rt JOIN user_devices ud ON ud.id = rt.device_id WHERE rt.token_hash = ?"
    ).get(tokenHash);

    if (!record) {
      throw authError("刷新令牌无效，请重新登录。", 401, "REFRESH_INVALID");
    }
    const now = new Date().toISOString();
    if (record.device_revoked_at || String(record.device_fingerprint) !== fingerprint) {
      throw authError("当前设备授权已被撤消或被其他设备挤下线，请重新登录。", 401, "DEVICE_REVOKED");
    }
    if (record.revoked_at) {
      // Reuse detected on an active device: revoke device session immediately so active JWTs & SSE streams stop working.
      runInTransaction(this.db, () => {
        this.db.prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND device_id = ? AND revoked_at IS NULL")
          .run(now, Number(record.user_id), Number(record.device_id));
        this.db.prepare(
          "UPDATE user_devices SET revoked_at = COALESCE(revoked_at, ?), session_version = session_version + 1 WHERE id = ? AND user_id = ?"
        ).run(now, Number(record.device_id), Number(record.user_id));
      });
      this._notifyRevoked({ userId: Number(record.user_id), deviceId: Number(record.device_id) });
      this.services.audit.writeAuditLog({
        userId: Number(record.user_id),
        action: "refresh_token_reuse_detected",
        resource: "device:" + record.device_id,
        meta: { refresh_token_id: Number(record.id) },
        ip: input.ip || null
      });
      throw authError("检测到登录凭证重复使用，已安全下线，请重新登录。", 401, "REFRESH_REUSE_DETECTED");
    }
    if (Date.parse(record.expires_at) <= Date.now()) {
      throw authError("登录会话已过期，请重新登录。", 401, "REFRESH_EXPIRED");
    }

    const user = this.db.prepare(
      "SELECT id, tenant_id, username, role, status, token_version FROM users WHERE id = ?"
    ).get(Number(record.user_id));
    if (!user || String(user.status) !== "active") {
      throw authError("账号已被禁用。", 403, "USER_DISABLED");
    }
    const policy = this.services.policy.resolveTenantPolicy(user.tenant_id);
    return runInTransaction(this.db, () => {
      const nextTokens = this.issueSessionTokens(user, policy, Number(record.device_id));
      this.db.prepare("UPDATE refresh_tokens SET revoked_at = ?, replaced_by_id = ? WHERE id = ?")
        .run(now, nextTokens.refresh_token_id, Number(record.id));
      this.db.prepare("UPDATE user_devices SET last_seen_at = ?, last_ip = COALESCE(?, last_ip) WHERE id = ?")
        .run(now, input.ip ? String(input.ip).slice(0, 64) : null, Number(record.device_id));
      return {
        access_token: nextTokens.access_token,
        refresh_token: nextTokens.refresh_token,
        expires_in: nextTokens.expires_in,
        device_id: Number(record.device_id),
        user: {
          id: Number(user.id),
          tenant_id: Number(user.tenant_id),
          username: user.username,
          role: user.role,
          class: policy.tenant.class,
          account_class: policy.tenant.account_class,
          account_type: policy.tenant.account_type,
          is_sub_account: Boolean(policy.group && policy.group.is_sub_account)
        },
        group: policy.group,
        subscription: policy.subscription,
        features: policy.features,
        limits: policy.limits,
        active_model: toPublicModelView(policy.active_model),
        available_models: toPublicModelList(policy.available_models),
        scoring_preferences: policy.scoring_preferences,
        platform_scoring: policy.platform_scoring,
        risk_control: policy.risk_control,
        usage_today: this.services.billing.getDailyUsage(user.tenant_id),
        credit_balance: policy.credits.balance,
        billing_rates: policy.credits.rates
      };
    });
  }

  logout(refreshToken, sessionCtx) {
    const raw = String(refreshToken || "").trim();
    const ctx = sessionCtx && typeof sessionCtx === "object" ? sessionCtx : {};
    const now = new Date().toISOString();
    let userId = ctx.userId ? Number(ctx.userId) : 0;
    let deviceId = ctx.deviceId ? Number(ctx.deviceId) : 0;
    const tokenHash = raw ? cryptoService.sha256Hex(raw) : "";
    if (tokenHash) {
      const tokenRow = this.db.prepare("SELECT user_id, device_id FROM refresh_tokens WHERE token_hash = ?").get(tokenHash);
      if (tokenRow) {
        if (!userId) userId = Number(tokenRow.user_id);
        if (!deviceId) deviceId = Number(tokenRow.device_id);
      }
    }
    if (!tokenHash && (!userId || !deviceId)) {
      return { logged_out: true };
    }
    runInTransaction(this.db, () => {
      if (tokenHash) {
        this.db.prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL")
          .run(now, tokenHash);
      }
      if (userId && deviceId) {
        this.db.prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND device_id = ? AND revoked_at IS NULL")
          .run(now, userId, deviceId);
        this.db.prepare(
          "UPDATE user_devices SET revoked_at = COALESCE(revoked_at, ?), session_version = session_version + 1 WHERE id = ? AND user_id = ?"
        ).run(now, deviceId, userId);
      }
    });
    if (userId || deviceId) {
      this._notifyRevoked({ userId: userId || null, deviceId: deviceId || null });
    }
    return { logged_out: true };
  }

  _assertApiTokenIp(tokRow, clientIp) {
    let allowedIps = [];
    try { allowedIps = JSON.parse(tokRow.allowed_ips_json || "[]"); } catch (_) { allowedIps = []; }
    if (Array.isArray(allowedIps) && allowedIps.length > 0) {
      const cleanIp = String(clientIp || "").replace(/^::ffff:/, "").trim();
      if (!cleanIp || !allowedIps.map((x) => String(x).trim()).includes(cleanIp)) {
        throw authError("当前来源 IP 不在该 API Key 白名单内。", 403, "API_TOKEN_IP_DENIED");
      }
    }
  }

  _assertApiTokenRowValid(tokRow, clientIp) {
    if (!tokRow || Number(tokRow.is_active) !== 1) {
      throw authError("API Key 无效或已吊销。", 401, "API_TOKEN_INVALID");
    }
    if (String(tokRow.user_status) !== "active") {
      throw authError("所属账号已被禁用。", 401, "USER_DISABLED");
    }
    if (String(tokRow.tenant_status || "active") !== "active") {
      throw authError("当前工作空间已被停用，请联系管理员。", 403, "TENANT_SUSPENDED");
    }
    if (tokRow.parent_status && String(tokRow.parent_status) !== "active") {
      throw authError("所属主账号工作空间已停用，请联系主账号或管理员。", 403, "PARENT_TENANT_SUSPENDED");
    }
    if (tokRow.expires_at && Date.parse(tokRow.expires_at) <= Date.now()) {
      throw authError("API Key 已过期。", 401, "API_TOKEN_EXPIRED");
    }
    if (tokRow.max_credits !== null && tokRow.max_credits !== undefined
      && Number(tokRow.used_credits || 0) >= Number(tokRow.max_credits)) {
      throw authError("API Key 已达到可用额度上限。", 402, "API_TOKEN_QUOTA_EXCEEDED");
    }
    this._assertApiTokenIp(tokRow, clientIp);
  }

  competitorWatchContext(tenantId, actor) {
    return this.background1688Context(tenantId, actor, ["ali1688:scrape"], "competitor_watch");
  }

  // Persist only binding IDs and versions, never a reusable credential.
  background1688Context(tenantId, actor, scopes, actorType) {
    const u = this.db.prepare(`SELECT u.*,t.status tenant_status,pt.status parent_status,
        d.session_version,d.revoked_at FROM users u JOIN tenants t ON u.tenant_id=t.id
        LEFT JOIN tenants pt ON pt.id=t.parent_tenant_id
        LEFT JOIN user_devices d ON d.id=? AND d.user_id=u.id AND d.tenant_id=t.id
        WHERE u.id=? AND u.tenant_id=?`).get(actor.device, actor.user, tenantId);
    if (!u || u.status !== "active" || u.tenant_status !== "active" || (u.parent_status && u.parent_status !== "active")
        || u.token_version !== actor.token_version) throw authError("账号已停用或授权已变更", 403);
    if (actor.token) {
      const token = this.db.prepare("SELECT * FROM api_tokens WHERE id=? AND tenant_id=? AND user_id=?")
        .get(actor.token, tenantId, actor.user);
      if (!token) throw authError("令牌已移除", 403);
      this._assertApiTokenRowValid({ ...token, user_status: u.status, tenant_status: u.tenant_status, parent_status: u.parent_status }, actor.ip ?? "127.0.0.1");
      const granted = normalizeScopes(token.scopes_json, []);
      if (scopes.some(scope => !hasScope(granted, scope))) throw authError("后台任务权限已撤销", 403, "SCOPE_INSUFFICIENT");
    } else if (!actor.device || !u.session_version || u.revoked_at || u.session_version !== actor.session_version) {
      throw authError("设备已下线", 403);
    }
    const allowed = accountScopes(this.db,tenantId,u.id,["*"]);
    if (scopes.some(scope=>!hasScope(allowed,scope))) throw authError("任务权限已变更",403,"SCOPE_INSUFFICIENT");
    const policy = this.services.policy.resolveTenantPolicy(tenantId);
    if (u.role !== "admin" && (!policy.subscription?.is_active || !policy.features?.allow_1688
        || this.authContext.getAnnouncementSettings()?.maintenance_mode)) throw authError("当前不可执行后台任务", 403);
    return { tenantId, userId: u.id, role: u.role, username: u.username, apiTokenId: actor.token,
      deviceId: actor.device, scopes, actorType,
      features: policy.features, limits: policy.limits, subscription: policy.subscription };
  }

  verifyBearerRequest(authorizationHeader, clientIp) {
    const header = String(authorizationHeader || "").trim();
    if (!header || !/^Bearer\s+/i.test(header)) {
      throw authError("请先登录账号（缺少 Bearer Token）。", 401, "AUTH_REQUIRED");
    }
    const token = header.replace(/^Bearer\s+/i, "").trim();
    if (token.startsWith("sk-")) {
      const keyHash = cryptoService.sha256Hex(token);
      const tokRow = this.db.prepare(
        "SELECT at.*, u.username, u.role, u.status AS user_status, t.status AS tenant_status, pt.status AS parent_status "
        + "FROM api_tokens at "
        + "JOIN users u ON u.id = at.user_id "
        + "JOIN tenants t ON t.id = at.tenant_id "
        + "LEFT JOIN tenants pt ON pt.id = t.parent_tenant_id "
        + "WHERE at.key_hash = ?"
      ).get(keyHash);
      this._assertApiTokenRowValid(tokRow, clientIp);
      this.db.prepare("UPDATE api_tokens SET last_used_at = ? WHERE id = ?")
        .run(new Date().toISOString(), Number(tokRow.id));

      const policy = this.services.policy.resolveTenantPolicy(tokRow.tenant_id);
      let allowedModelCodes = [];
      try { allowedModelCodes = JSON.parse(tokRow.allowed_models_json || "[]"); } catch (_) { allowedModelCodes = []; }
      let avail = policy.available_models || [];
      let activeM = policy.active_model || null;
      if (Array.isArray(allowedModelCodes) && allowedModelCodes.length > 0) {
        const set = new Set(allowedModelCodes.map(String));
        avail = avail.filter((m) => set.has(String(m.code)) || set.has(String(m.id)));
        if (activeM && !set.has(String(activeM.code)) && !set.has(String(activeM.id))) {
          activeM = avail[0] || null;
        }
      }

      const tokenScopes = normalizeScopes(tokRow.scopes_json, ["*"]);
      return {
        userId: Number(tokRow.user_id),
        tenantId: Number(tokRow.tenant_id),
        username: tokRow.username,
        role: tokRow.role,
        actorType: "api_token",
        clientIp,
        restricted: Boolean(this.db.prepare("SELECT 1 FROM shop_access WHERE user_id=?").get(tokRow.user_id)),
        scopes: accountScopes(this.db,tokRow.tenant_id,tokRow.user_id,tokenScopes),
        accountClass: policy.tenant.account_class,
        accountType: policy.tenant.account_type,
        isSubAccount: Boolean(policy.group && policy.group.is_sub_account),
        parentTenantId: policy.tenant.parent_tenant_id || null,
        groupId: policy.group ? policy.group.id : null,
        deviceId: null,
        apiTokenId: Number(tokRow.id),
        apiTokenName: tokRow.name,
        planCode: policy.subscription.plan_code,
        subscription: policy.subscription,
        features: policy.features,
        limits: policy.limits,
        activeModel: activeM,
        availableModels: avail,
        scoringPreferences: policy.scoring_preferences,
        platformScoring: policy.platform_scoring,
        sourcingRanking: policy.sourcing_ranking,
        credits: policy.credits
      };
    }

    const payload = cryptoService.verifyAccessToken(token, this.jwtSecret);
    const user = this.db.prepare(
      "SELECT u.id, u.tenant_id, u.username, u.role, u.status, u.token_version, t.status AS tenant_status, pt.status AS parent_status "
      + "FROM users u JOIN tenants t ON t.id = u.tenant_id LEFT JOIN tenants pt ON pt.id = t.parent_tenant_id WHERE u.id = ?"
    ).get(Number(payload.sub));
    if (!user || String(user.status) !== "active") {
      throw authError("账号不存在或已被禁用。", 401, "USER_DISABLED");
    }
    if (Number(user.token_version || 1) !== Number(payload.tver || 0)) {
      throw authError("账号登录状态已失效（密码修改或管理员强制下线），请重新登录。", 401, "SESSION_REVOKED");
    }
    const device = this.db.prepare("SELECT id, revoked_at, last_seen_at, client_type, session_version FROM user_devices WHERE id = ? AND user_id = ?")
      .get(Number(payload.did), Number(user.id));
    if (!device || device.revoked_at) {
      throw authError("当前设备已被踢下线，请重新登录。", 401, "DEVICE_REVOKED");
    }
    if (Number(payload.dver || 1) !== Number(device.session_version)) {
      throw authError("设备会话已更新，请重新登录。", 401, "SESSION_REVOKED");
    }
    if (String(user.tenant_status || "active") !== "active") {
      throw authError("当前工作空间已被停用，请联系管理员。", 403, "TENANT_SUSPENDED");
    }
    if (user.parent_status && String(user.parent_status) !== "active") {
      throw authError("所属主账号工作空间已停用，请联系主账号或管理员。", 403, "PARENT_TENANT_SUSPENDED");
    }
    const lastSeenMs = device.last_seen_at ? Date.parse(device.last_seen_at) : 0;
    if (!Number.isFinite(lastSeenMs) || (Date.now() - lastSeenMs) >= 60000) {
      const nowIso = new Date().toISOString();
      this.db.prepare("UPDATE user_devices SET last_seen_at = ?, last_ip = COALESCE(?, last_ip) WHERE id = ?")
        .run(nowIso, clientIp ? String(clientIp).slice(0, 64) : null, Number(device.id));
    }

    const policy = this.services.policy.resolveTenantPolicy(user.tenant_id);
    return {
      userId: Number(user.id),
      tenantId: Number(user.tenant_id),
      username: user.username,
      role: user.role,
      actorType: "session",
      restricted: Boolean(this.db.prepare("SELECT 1 FROM shop_access WHERE user_id=?").get(user.id)),
      scopes: accountScopes(this.db,user.tenant_id,user.id,["*"]),
      accountClass: policy.tenant.account_class,
      accountType: policy.tenant.account_type,
      isSubAccount: Boolean(policy.group && policy.group.is_sub_account),
      parentTenantId: policy.tenant.parent_tenant_id || null,
      groupId: policy.group ? policy.group.id : null,
      deviceId: Number(device.id),
      clientType: device.client_type || null,
      apiTokenId: null,
      planCode: policy.subscription.plan_code,
      subscription: policy.subscription,
      features: policy.features,
      limits: policy.limits,
      activeModel: policy.active_model,
      availableModels: policy.available_models,
      scoringPreferences: policy.scoring_preferences,
      platformScoring: policy.platform_scoring,
      sourcingRanking: policy.sourcing_ranking,
      credits: policy.credits
    };
  }

  getMe(userId, options) {
    const user = this.db.prepare(
      "SELECT id, tenant_id, parent_user_id, username, contact, role, status, last_login_at, created_at FROM users WHERE id = ?"
    ).get(Number(userId));
    if (!user) {
      throw authError("用户不存在。", 404, "USER_NOT_FOUND");
    }
    const policy = this.services.policy.resolveTenantPolicy(user.tenant_id, options);
    const activeDevRow = this.db.prepare(
      "SELECT COUNT(*) AS cnt FROM user_devices WHERE user_id = ? AND revoked_at IS NULL"
    ).get(Number(user.id));
    return {
      user: {
        id: Number(user.id),
        tenant_id: Number(user.tenant_id),
        parent_user_id: user.parent_user_id ? Number(user.parent_user_id) : null,
        status: user.status,
        username: user.username,
        contact: user.contact || "",
        role: user.role,
        class: policy.tenant.class,
        account_class: policy.tenant.account_class,
        account_type: policy.tenant.account_type,
        is_sub_account: Boolean(policy.group && policy.group.is_sub_account),
        last_login_at: user.last_login_at,
        created_at: user.created_at
      },
      tenant: policy.tenant,
      group: policy.group,
      subscription: policy.subscription,
      limits: policy.limits,
      features: policy.features,
      active_model: toPublicModelView(policy.active_model),
      available_models: toPublicModelList(policy.available_models),
      scoring_preferences: policy.scoring_preferences,
      platform_scoring: policy.platform_scoring,
      risk_control: policy.risk_control,
      usage_today: this.services.billing.getDailyUsage(user.tenant_id),
      active_devices: Number(activeDevRow && activeDevRow.cnt || 0),
      model_access_mode: policy.model_access_mode,
      credit_balance: policy.credits.balance,
      billing_rates: policy.credits.rates,
      announcement: this.services.settings.getAnnouncementSettings(),
      api_policy: this.services.settings.getApiPolicy()
    };
  }

  _commitPasswordChange(userId, nextHash) {
    const now = new Date().toISOString();
    runInTransaction(this.db, () => {
      this.db.prepare("UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE id = ?")
        .run(nextHash, Number(userId));
      this.db.prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL")
        .run(now, Number(userId));
    });
    this._notifyRevoked({ userId: Number(userId) });
    return { updated: true };
  }

  changePassword(userId, oldPassword, newPassword) {
    const user = this.db.prepare("SELECT id, tenant_id, password_hash FROM users WHERE id = ?").get(Number(userId));
    if (!user || !cryptoService.verifyPassword(oldPassword, user.password_hash)) {
      throw authError("原密码不正确。", 400, "OLD_PASSWORD_INVALID");
    }
    const nextHash = cryptoService.hashPassword(newPassword);
    return this._commitPasswordChange(user.id, nextHash);
  }

  async changePasswordAsync(userId, oldPassword, newPassword) {
    const user = this.db.prepare("SELECT id, tenant_id, password_hash FROM users WHERE id = ?").get(Number(userId));
    if (!user || !(await cryptoService.verifyPasswordAsync(oldPassword, user.password_hash))) {
      throw authError("原密码不正确。", 400, "OLD_PASSWORD_INVALID");
    }
    const nextHash = await cryptoService.hashPasswordAsync(newPassword);
    return this._commitPasswordChange(user.id, nextHash);
  }

  listDevices(userId) {
    return this.db.prepare(
      "SELECT id, device_fingerprint, device_name, client_type, last_ip, last_seen_at, revoked_at, created_at "
      + "FROM user_devices WHERE user_id = ? ORDER BY revoked_at IS NOT NULL ASC, datetime(last_seen_at) DESC"
    ).all(Number(userId));
  }

  revokeDevice(userId, deviceId) {
    const now = new Date().toISOString();
    const res = runInTransaction(this.db, () => {
      const updated = this.db.prepare(
        "UPDATE user_devices SET revoked_at = ?, session_version = session_version + 1 WHERE id = ? AND user_id = ? AND revoked_at IS NULL"
      ).run(now, Number(deviceId), Number(userId));
      this.db.prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE device_id = ? AND user_id = ? AND revoked_at IS NULL")
        .run(now, Number(deviceId), Number(userId));
      return updated;
    });
    this._notifyRevoked({ userId: Number(userId), deviceId: Number(deviceId) });
    return { revoked: Boolean(res && res.changes > 0) };
  }

  issueSseTicket(authContext, channel) {
    const targetChannel = String(channel || "workbench");
    if ((targetChannel === "logs" || targetChannel === "queue" || targetChannel === "models") && authContext.role !== "admin") {
      throw authError("仅管理员可订阅系统运行日志流。", 403, "ADMIN_REQUIRED");
    }
    const row = this.db.prepare(
      "SELECT u.token_version, d.session_version FROM users u LEFT JOIN user_devices d ON d.id = ? AND d.user_id = u.id WHERE u.id = ?"
    ).get(authContext.deviceId ? Number(authContext.deviceId) : null, Number(authContext.userId));
    this.pruneExpiredSseTickets();
    const ticket = cryptoService.generateOpaqueToken(24);
    this.sseTickets.set(ticket, {
      userId: Number(authContext.userId),
      tenantId: Number(authContext.tenantId),
      role: String(authContext.role),
      deviceId: authContext.deviceId ? Number(authContext.deviceId) : null,
      apiTokenId: authContext.apiTokenId ? Number(authContext.apiTokenId) : null,
      tokenVersion: Number((row && row.token_version) || 1),
      deviceVersion: row && row.session_version !== null && row.session_version !== undefined ? Number(row.session_version) : null,
      channel: targetChannel,
      expiresAtMs: Date.now() + 30000
    });
    return { ticket: ticket, expires_in: 30, channel: targetChannel };
  }

  consumeSseTicket(ticket, expectedChannel, clientIp) {
    this.pruneExpiredSseTickets();
    const raw = String(ticket || "").trim();
    const entry = raw ? this.sseTickets.get(raw) : null;
    if (raw) {
      this.sseTickets.delete(raw);
    }
    if (!entry || entry.expiresAtMs <= Date.now()) {
      throw authError("SSE 实时连接票据无效或已过期，请刷新重连。", 401, "SSE_TICKET_INVALID");
    }
    if (expectedChannel && entry.channel !== expectedChannel) {
      throw authError("SSE 票据频道不匹配。", 403, "SSE_CHANNEL_MISMATCH");
    }
    const user = this.db.prepare(
      "SELECT u.id, u.tenant_id, u.role, u.status, u.token_version, t.status AS tenant_status, pt.status AS parent_status "
      + "FROM users u JOIN tenants t ON t.id = u.tenant_id LEFT JOIN tenants pt ON pt.id = t.parent_tenant_id WHERE u.id = ?"
    ).get(Number(entry.userId));
    if (!user || String(user.status) !== "active") {
      throw authError("账号已被禁用，SSE 票据已失效。", 401, "USER_DISABLED");
    }
    if (String(user.tenant_status || "active") !== "active") {
      throw authError("当前工作空间已被停用，SSE 票据已失效。", 403, "TENANT_SUSPENDED");
    }
    if (user.parent_status && String(user.parent_status) !== "active") {
      throw authError("所属主账号工作空间已停用，SSE 票据已失效。", 403, "PARENT_TENANT_SUSPENDED");
    }
    if (Number(user.token_version || 1) !== Number(entry.tokenVersion || 1)) {
      throw authError("账号登录会话已更新，请重新获取实时票据。", 401, "SESSION_REVOKED");
    }
    if (entry.deviceId) {
      const device = this.db.prepare("SELECT id, revoked_at, session_version FROM user_devices WHERE id = ? AND user_id = ?")
        .get(Number(entry.deviceId), Number(user.id));
      if (!device || device.revoked_at || (entry.deviceVersion !== null && Number(device.session_version) !== Number(entry.deviceVersion))) {
        throw authError("当前设备授权已撤销或下线，请重新登录。", 401, "DEVICE_REVOKED");
      }
    }
    if (entry.apiTokenId) {
      const tokRow = this.db.prepare(
        "SELECT at.*, u.role, u.status AS user_status, t.status AS tenant_status, pt.status AS parent_status "
        + "FROM api_tokens at JOIN users u ON u.id = at.user_id JOIN tenants t ON t.id = at.tenant_id "
        + "LEFT JOIN tenants pt ON pt.id = t.parent_tenant_id WHERE at.id = ? AND at.tenant_id = ?"
      ).get(Number(entry.apiTokenId), Number(entry.tenantId));
      this._assertApiTokenRowValid(tokRow, clientIp);
    }
    if (String(user.role) !== "admin") {
      const policy = this.services.policy.resolveTenantPolicy(user.tenant_id);
      if (!policy || !policy.subscription || !policy.subscription.is_active) {
        throw authError("账号订阅已到期或被暂停，SSE 连接已拒绝。", 402, "SUBSCRIPTION_EXPIRED");
      }
    }
    return entry;
  }

  pruneExpiredSseTickets() {
    const now = Date.now();
    for (const [key, item] of this.sseTickets.entries()) {
      if (!item || item.expiresAtMs <= now) {
        this.sseTickets.delete(key);
      }
    }
  }

  createApiToken(tenantId, userId, input) {
    const data = input && typeof input === "object" ? input : {};
    const name = String(data.name || "").trim();
    if (!name) throw authError("请填写 API Key 备注名称。", 400, "API_TOKEN_NAME_REQUIRED");
    const maxCredits = data.max_credits !== undefined && data.max_credits !== null && data.max_credits !== ""
      ? Math.max(0, Math.floor(Number(data.max_credits)))
      : null;
    const expiresAt = data.expires_days && Number(data.expires_days) > 0
      ? new Date(Date.now() + Number(data.expires_days) * 24 * 60 * 60 * 1000).toISOString()
      : null;
    const allowedModels = Array.isArray(data.allowed_models)
      ? data.allowed_models.map(String).filter(Boolean)
      : [];
    const allowedIps = Array.isArray(data.allowed_ips)
      ? data.allowed_ips.map((s) => String(s).trim()).filter(Boolean)
      : [];
    const scopes = data.scopes === undefined ? ["*"] : requestedTokenScopes(data.scopes);

    const rawSecret = "sk-ss-" + cryptoService.generateOpaqueToken(24);
    const keyPrefix = rawSecret.slice(0, 12) + "..." + rawSecret.slice(-4);
    const keyHash = cryptoService.sha256Hex(rawSecret);
    const now = new Date().toISOString();

    const info = this.db.prepare(
      "INSERT INTO api_tokens (tenant_id, user_id, name, key_prefix, key_hash, max_credits, used_credits, allowed_models_json, allowed_ips_json, scopes_json, expires_at, is_active, created_at) "
      + "VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, 1, ?)"
    ).run(
      Number(tenantId),
      Number(userId),
      name.slice(0, 80),
      keyPrefix,
      keyHash,
      maxCredits,
      allowedModels.length ? JSON.stringify(allowedModels) : null,
      allowedIps.length ? JSON.stringify(allowedIps) : null,
      JSON.stringify(scopes),
      expiresAt,
      now
    );

    const row = this.db.prepare("SELECT * FROM api_tokens WHERE id = ?").get(Number(info.lastInsertRowid));
    this.services.audit.writeAuditLog({
      tenantId: Number(tenantId),
      userId: Number(userId),
      action: "create_api_token",
      resource: "token:" + keyPrefix,
      meta: { name, scopes, max_credits: maxCredits, expires_at: expiresAt }
    });
    return {
      token: {
        id: Number(row.id),
        name: row.name,
        key_prefix: row.key_prefix,
        max_credits: row.max_credits,
        used_credits: Number(row.used_credits || 0),
        allowed_models: allowedModels,
        allowed_ips: allowedIps,
        scopes,
        expires_at: row.expires_at,
        is_active: true,
        created_at: row.created_at
      },
      plaintext_key: rawSecret
    };
  }

  listApiTokens(tenantId,actor=null) {
    const pending = this.services.billing.apiTokenPendingBudgets(tenantId);
    return this.db.prepare(
      "SELECT id, tenant_id, user_id, name, key_prefix, max_credits, used_credits, allowed_models_json, allowed_ips_json, scopes_json, expires_at, is_active, last_used_at, created_at "
      + "FROM api_tokens WHERE tenant_id = ? AND (? IS NULL OR user_id=?) ORDER BY id DESC"
    ).all(Number(tenantId),actor,actor).map((r) => ({
      id: Number(r.id),
      name: r.name,
      key_prefix: r.key_prefix,
      max_credits: r.max_credits !== null && r.max_credits !== undefined ? Number(r.max_credits) : null,
      used_credits: Number(r.used_credits || 0),
      pending_credits: pending.get(Number(r.id)) || 0,
      minimum_budget: Number(r.used_credits || 0) + (pending.get(Number(r.id)) || 0),
      allowed_models: (() => { try { return JSON.parse(r.allowed_models_json || "[]"); } catch (_) { return []; } })(),
      allowed_ips: (() => { try { return JSON.parse(r.allowed_ips_json || "[]"); } catch (_) { return []; } })(),
      scopes: normalizeScopes(r.scopes_json, ["*"]),
      expires_at: r.expires_at || null,
      is_active: Number(r.is_active) === 1,
      last_used_at: r.last_used_at || null,
      created_at: r.created_at
    }));
  }

  revokeApiToken(tenantId, tokenId,actor=null) {
    const info = this.db.prepare("UPDATE api_tokens SET is_active = 0 WHERE id = ? AND tenant_id = ? AND (? IS NULL OR user_id=?)")
      .run(Number(tokenId), Number(tenantId),actor,actor);
    if (!info.changes) throw authError("API Key 不存在。", 404, "API_TOKEN_NOT_FOUND");
    this._notifyRevoked({ tenantId: Number(tenantId), apiTokenId: Number(tokenId) });
    return { deleted: true, revoked: true, id: Number(tokenId) };
  }

  /** Change only the current tenant's original Key; recovery never creates a replacement credential. */
  updateApiToken(tenantId, tokenId, input, actorUserId) {
    const body = input && typeof input === "object" && !Array.isArray(input) ? input : {};
    const keys = Object.keys(body);
    if (!keys.length || keys.some(key => !["max_credits", "is_active", "expires_at", "scopes"].includes(key))) {
      throw authError("仅支持修改 API Key 预算、权限范围与启停状态。", 400, "API_TOKEN_UPDATE_INVALID");
    }
    if (Object.prototype.hasOwnProperty.call(body, "is_active") && typeof body.is_active !== "boolean") {
      throw authError("API Key 启停状态必须为布尔值。", 400, "API_TOKEN_UPDATE_INVALID");
    }
    const changesBudget = Object.prototype.hasOwnProperty.call(body, "max_credits");
    const clearsExpiry = Object.prototype.hasOwnProperty.call(body, "expires_at");
    if (clearsExpiry && body.expires_at !== null) throw authError("仅支持明确取消 API Key 到期限制。", 400, "API_TOKEN_UPDATE_INVALID");
    if (changesBudget && body.max_credits !== null && (!Number.isSafeInteger(body.max_credits) || body.max_credits < 0)) {
      throw authError("API Key 预算必须为非负整数，或留空表示不单独限制。", 400, "API_TOKEN_BUDGET_INVALID");
    }
    return runInTransaction(this.db, () => {
      const token = this.db.prepare("SELECT * FROM api_tokens WHERE id = ? AND tenant_id = ? AND user_id=?").get(Number(tokenId), Number(tenantId),Number(actorUserId));
      if (!token) throw authError("API Key 不存在。", 404, "API_TOKEN_NOT_FOUND");
      if (body.is_active === true) {
        const actor = this.db.prepare("SELECT u.status AS user_status, t.status AS tenant_status, p.status AS parent_status FROM users u JOIN tenants t ON t.id = u.tenant_id LEFT JOIN tenants p ON p.id = t.parent_tenant_id WHERE u.id = ?")
          .get(Number(token.user_id));
        if (!actor || actor.user_status !== "active" || actor.tenant_status !== "active" || (actor.parent_status && actor.parent_status !== "active")) {
          throw authError("原 API Key 所属账号已停用或删除，请联系管理员核对待结算账目。", 409, "API_TOKEN_ACTOR_INACTIVE");
        }
        if (token.expires_at && Date.parse(token.expires_at) <= Date.now() && !clearsExpiry) {
          throw authError("此 Key 已过期，请明确取消到期限制后再恢复。", 409, "API_TOKEN_EXPIRED");
        }
      }
      const pending = this.services.billing.apiTokenPendingBudgets(tenantId).get(Number(tokenId)) || 0;
      const minimum = Number(token.used_credits || 0) + pending;
      const maxCredits = changesBudget ? body.max_credits : token.max_credits;
      if (changesBudget && maxCredits !== null && maxCredits < minimum) {
        throw authError("预算不能低于已用积分与待结算费用之和（至少 " + minimum + " 积分）。", 400, "API_TOKEN_BUDGET_BELOW_COMMITTED",
          { used_credits: Number(token.used_credits || 0), pending_credits: pending, minimum_budget: minimum });
      }
      const nextScopesJson = Object.prototype.hasOwnProperty.call(body, "scopes")
        ? JSON.stringify(requestedTokenScopes(body.scopes))
        : (token.scopes_json ?? '["*"]');
      this.db.prepare("UPDATE api_tokens SET max_credits = ?, is_active = ?, expires_at = ?, scopes_json = ? WHERE id = ? AND tenant_id = ?")
        .run(maxCredits, body.is_active === undefined ? token.is_active : (body.is_active ? 1 : 0), clearsExpiry ? null : token.expires_at, nextScopesJson, Number(tokenId), Number(tenantId));
      if (body.is_active === false) {
        this._notifyRevoked({ tenantId: Number(tenantId), apiTokenId: Number(tokenId) });
      }
      this.services.audit.writeAuditLog({ tenantId: Number(tenantId), userId: actorUserId || null, action: "update_api_token", resource: "token:" + tokenId,
        meta: { max_credits: maxCredits, is_active: body.is_active === undefined ? Number(token.is_active) === 1 : body.is_active, expiry_cleared: clearsExpiry, pending_credits: pending } });
      return { token: this.listApiTokens(tenantId).find(item => item.id === Number(tokenId)) };
    });
  }
}
module.exports = { SessionService };
