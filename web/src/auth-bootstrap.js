(function initFashionClipWebAuth(global) {
  "use strict";
  const STORAGE_KEY = "fashionclip_web_auth_v1";
  const DEVICE_KEY = "fashionclip_web_device_id";
  const rawFetch = global.fetch.bind(global);
  let refreshPromise = null;
  let sessionGeneration = 0;
  let currentProfile = null;
  let authModalEl = null;
  let barEl = null;
  let selfModalEl = null;

  function readJwtIdentityKey(token) {
    const parts = String(token || "").trim().split(".");
    if (parts.length !== 3 || !parts[1]) return "";
    try {
      const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
      const padded = b64 + (b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4)));
      const claims = JSON.parse(atob(padded));
      if (claims && (claims.sub !== undefined || claims.tid !== undefined)) {
        return String(claims.tid ?? "") + ":" + String(claims.sub ?? "");
      }
    } catch (_) {}
    return "";
  }

  function getDeviceFingerprint() {
    let id = global.localStorage.getItem(DEVICE_KEY);
    if (!id || id.length < 8) {
      id = "web-" + (global.crypto && global.crypto.randomUUID ? global.crypto.randomUUID() : (Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 12)));
      global.localStorage.setItem(DEVICE_KEY, id);
    }
    return id;
  }

  function readSession() {
    try {
      const parsed = JSON.parse(global.localStorage.getItem(STORAGE_KEY) || "null");
      if (!parsed || typeof parsed !== "object") return null;
      return Object.assign({}, parsed, {
        serverOrigin: parsed.serverOrigin || global.location.origin,
        sessionGeneration: parsed.sessionGeneration !== undefined ? Number(parsed.sessionGeneration) : sessionGeneration
      });
    } catch (_) {
      return null;
    }
  }

  function writeSession(data, options) {
    const opts = options || {};
    const prev = readSession();
    const prevKey = prev ? readJwtIdentityKey(prev.access_token) : "";
    if (!data) {
      sessionGeneration += 1;
      global.localStorage.removeItem(STORAGE_KEY);
      return;
    }
    const nextKey = readJwtIdentityKey(data.access_token);
    if (opts.bumpGeneration || (prevKey && nextKey && prevKey !== nextKey) || (!prev && nextKey)) {
      sessionGeneration += 1;
    }
    const gen = opts.generation !== undefined ? Number(opts.generation) : sessionGeneration;
    global.localStorage.setItem(STORAGE_KEY, JSON.stringify({
      access_token: data.access_token || "",
      refresh_token: data.refresh_token || "",
      device_id: data.device_id || null,
      serverOrigin: global.location.origin,
      sessionGeneration: gen
    }));
  }

  function apiBase() {
    return String((global.APP_CONFIG || {}).apiBaseUrl || "/api/v1").replace(/\/+$/, "");
  }

  function isProtectedApiUrl(input) {
    const raw = typeof input === "string" ? input : (input && input.url ? input.url : "");
    if (!raw) return false;
    try {
      const parsed = new URL(raw, global.location.origin);
      if (parsed.origin !== global.location.origin) return false;
      const basePath = new URL(apiBase(), global.location.origin).pathname;
      return parsed.pathname === basePath || parsed.pathname.indexOf(basePath + "/") === 0;
    } catch (_) {
      return false;
    }
  }

  function showToast(msg, level) {
    let el = document.getElementById("fc-auth-toast");
    if (!el) {
      el = document.createElement("div");
      el.id = "fc-auth-toast";
      el.style.cssText = "position:fixed;bottom:18px;right:18px;z-index:999999;max-width:420px;padding:12px 16px;border-radius:10px;font:13px/1.5 system-ui,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.22);color:#fff;transition:opacity .2s;";
      document.body.appendChild(el);
    }
    el.style.background = level === "error" ? "#dc2626" : (level === "warn" ? "#d97706" : "#0f766e");
    el.textContent = String(msg || "");
    el.style.opacity = "1";
    clearTimeout(el._hideTimer);
    el._hideTimer = setTimeout(function () { el.style.opacity = "0"; }, 4500);
  }

  function formatLocalTime(isoStr, sliceStart) {
    if (!isoStr) return "-";
    const ms = Date.parse(String(isoStr));
    if (!Number.isFinite(ms)) return String(isoStr).slice(sliceStart || 0, 19).replace("T", " ");
    const full = new Date(ms + 8 * 60 * 60 * 1000).toISOString().slice(0, 19).replace("T", " ");
    return sliceStart ? full.slice(sliceStart) : full;
  }

  async function refreshSessionToken() {
    if (refreshPromise) return refreshPromise;
    const sess = readSession();
    if (!sess || !sess.refresh_token) throw new Error("NO_REFRESH_TOKEN");
    const expectedGen = Number(sess.sessionGeneration !== undefined ? sess.sessionGeneration : sessionGeneration);
    const expectedIdentity = readJwtIdentityKey(sess.access_token);
    const sameActiveSession = () => {
      const latest = readSession();
      if (!latest || !latest.refresh_token) return false;
      if (Number(latest.sessionGeneration !== undefined ? latest.sessionGeneration : sessionGeneration) !== expectedGen) return false;
      const latestId = readJwtIdentityKey(latest.access_token);
      if (expectedIdentity && latestId && expectedIdentity !== latestId) return false;
      return String(latest.refresh_token) === String(sess.refresh_token);
    };
    const makeChangedError = () => {
      const err = new Error("登录会话已切换，请使用新账号重试。");
      err.status = err.statusCode = 409;
      err.code = "CLIENT_SESSION_CHANGED";
      return err;
    };

    refreshPromise = (async function () {
      const res = await rawFetch(apiBase() + "/auth/refresh", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Device-Fingerprint": getDeviceFingerprint() },
        body: JSON.stringify({ refresh_token: sess.refresh_token, device_fingerprint: getDeviceFingerprint() })
      });
      const payload = await res.json().catch(function () { return null; });
      if (!sameActiveSession()) throw makeChangedError();
      if (!res.ok || !payload || !payload.ok) {
        writeSession(null, { bumpGeneration: true });
        throw new Error((payload && payload.error && payload.error.message) || "登录状态已失效，请重新登录。");
      }
      writeSession(payload.data);
      currentProfile = payload.data;
      notifyProfileUpdated();
      renderTopBar();
      return readSession();
    })().finally(function () {
      refreshPromise = null;
    });
    return refreshPromise;
  }

  const authFetch = global.FashionClipHttp.createAuthenticatedFetch({
    fetch: rawFetch,
    getSession: readSession,
    refresh: refreshSessionToken,
    isProtected(input) {
      const url = typeof input === "string" ? input : input && input.url || "";
      return isProtectedApiUrl(input) && !/\/auth\/(login|refresh|logout)$/.test(url.split("?")[0]);
    },
    headers: () => ({ "X-Device-Fingerprint": getDeviceFingerprint() }),
    onRefreshError(error) { openLoginModal(error.message); },
    onResponse(response) { if (response.status === 402 || response.status === 429 || response.status === 403 || response.status === 503) {
      const clone = response.clone();
      clone.json().then(function (p) {
        const code = p && p.error && p.error.code;
        if (code === "SUBSCRIPTION_EXPIRED" || code === "QUOTA_EXCEEDED" || code === "PLAN_UPGRADE_REQUIRED"
          || code === "DEVICE_LIMIT_REACHED" || code === "INSUFFICIENT_CREDITS" || code === "MODEL_NOT_AUTHORIZED"
          || code === "NO_AUTHORIZED_MODEL" || code === "RPM_LIMIT_EXCEEDED" || code === "IP_BLOCKED" || code === "SERVICE_MAINTENANCE" || code === "API_TOKEN_QUOTA_EXCEEDED") {
          showToast(p.error.message, (code === "INSUFFICIENT_CREDITS" || code === "IP_BLOCKED" || code === "SERVICE_MAINTENANCE") ? "error" : "warn");
        }
      }).catch(function () {});
    } }
  });

  async function requestSseTicket() {
    const res = await authFetch(apiBase() + "/events/ticket", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ channel: "workbench" })
    });
    const payload = await res.json().catch(function () { return null; });
    if (!res.ok || !payload || !payload.ok) {
      throw new Error((payload && payload.error && payload.error.message) || "获取实时连接票据失败");
    }
    return payload.data.ticket;
  }

  function connectTicketSse(options = {}) {
    return global.FashionClipHttp.createTicketSse({
      requestTicket: requestSseTicket,
      EventSource: global.EventSource,
      url(ticket) {
        const extra = typeof options.getQuery === "function" ? String(options.getQuery() || "") : "";
        return apiBase() + "/events?ticket=" + encodeURIComponent(ticket) + (extra ? "&" + extra.replace(/^\?/, "") : "");
      },
      onopen: options.onopen,
      onmessage: options.onmessage,
      onerror: options.onerror
    });
  }

  function notifyProfileUpdated() {
    try {
      global.dispatchEvent(new CustomEvent("fc-profile-updated", { detail: currentProfile }));
    } catch (_) {}
  }

  function estimateCredits(options) {
    const opts = options && typeof options === "object" ? options : {};
    const action = String(opts.action || "toolbox_batch").trim().toLowerCase();
    const count = Math.max(1, Math.min(100, Math.floor(Number(opts.count || 1))));
    const profile = currentProfile || {};
    const rates = profile.billing_rates || {};
    const balance = Number(profile.credit_balance || 0);
    const role = profile.user && profile.user.role ? String(profile.user.role) : "owner";
    const isAdmin = role === "admin";

    let provider = "tuba";
    let unitCost = Number(rates.tuba_image_cost !== undefined ? rates.tuba_image_cost : 10);
    let billingMode = "fixed";
    let isDeposit = false;
    let label = "图片生成/编辑";

    if (action === "toolbox_brief" || action === "kimi_brief") {
      provider = "kimi";
      unitCost = Number(rates.kimi_brief_cost !== undefined ? rates.kimi_brief_cost : 2);
      billingMode = rates.kimi_billing_mode === "token" ? "token" : "fixed";
      isDeposit = billingMode === "token";
      label = "AI 帮写优化";
    } else if (action === "toolbox_listing" || action === "kimi_listing") {
      provider = "kimi";
      unitCost = Number(rates.kimi_listing_cost !== undefined ? rates.kimi_listing_cost : 3);
      billingMode = rates.kimi_billing_mode === "token" ? "token" : "fixed";
      isDeposit = billingMode === "token";
      label = "一键生成 Listing";
    } else if (action === "toolbox_compliance" || action === "kimi_compliance") {
      provider = "kimi";
      unitCost = Number(rates.kimi_listing_cost !== undefined ? rates.kimi_listing_cost : 3);
      billingMode = rates.kimi_billing_mode === "token" ? "token" : "fixed";
      isDeposit = billingMode === "token";
      label = "AI 合规体检与脱敏改写";
    } else if (action === "image_edit" || action === "direct_image") {
      label = "单图 AI 编辑";
    } else if (action === "sku_blend") {
      label = "SKU 溶图";
    } else {
      label = "工具箱批量生图";
    }

    const effectiveCount = provider === "kimi" ? 1 : count;
    const estimatedCredits = Math.max(0, unitCost * effectiveCount);
    const sufficient = isAdmin || estimatedCredits === 0 || balance >= estimatedCredits;
    return {
      action: action,
      label: label,
      provider: provider,
      count: effectiveCount,
      unit_cost: unitCost,
      estimated_credits: estimatedCredits,
      billing_mode: billingMode,
      is_deposit: isDeposit,
      credits_per_1k_tokens: Number(rates.kimi_credits_per_1k_tokens || 2),
      current_balance: balance,
      balance_after: Math.max(0, balance - estimatedCredits),
      sufficient: sufficient,
      shortfall: sufficient ? 0 : (estimatedCredits - balance),
      is_admin: isAdmin,
      loaded: Boolean(currentProfile && currentProfile.user)
    };
  }

  function renderTopBar() {
    if ((global.APP_CONFIG || {}).studioUi) return;
    if (!currentProfile || !currentProfile.user) return;
    if (!barEl) {
      barEl = document.createElement("div");
      barEl.id = "fc-cloud-topbar";
      barEl.style.cssText = "display:flex;align-items:center;justify-content:flex-start;gap:10px;padding:6px 16px;background:#0f172a;color:#e2e8f0;font:12px/1.4 system-ui,sans-serif;border-bottom:1px solid #1e293b;position:sticky;top:0;z-index:9990;flex-wrap:wrap;";
      document.body.prepend(barEl);
    }
    const u = currentProfile.user;
    const group = currentProfile.group || {};
    const sub = currentProfile.subscription || {};
    const credits = Number(currentProfile.credit_balance || 0);
    const badgeColor = sub.plan_code === "pro" ? "#10b981" : (sub.plan_code === "basic" ? "#3b82f6" : "#f59e0b");
    const isSub = Boolean(u.is_sub_account || group.is_sub_account || u.class === "sub");
    const userDisplay = isSub ? (String(u.username || "") + " (子号)") : String(u.username || "");

    barEl.innerHTML = ""
      + "<strong style='color:#f8fafc;letter-spacing:.01em;'>星绘空间</strong>"
      + "<span style='color:#cbd5e1;'>" + escapeHtml(userDisplay) + "</span>"
      + "<span style='background:" + badgeColor + ";color:#0f172a;font-weight:700;padding:1px 8px;border-radius:999px;font-size:11px;'>"
      + escapeHtml(sub.plan_name || sub.plan_code || "试用") + " · 剩" + Number(sub.days_remaining || 0) + "天</span>"
      + "<button id='fc-btn-billing' type='button' title='点击查看配额与积分账单' style='background:transparent;border:0;color:#fbbf24;padding:2px 4px;cursor:pointer;font-size:12px;font-weight:600;'>积分 " + credits + "</button>"
      + "<button id='fc-btn-logout' type='button' style='background:transparent;border:0;color:#94a3b8;padding:2px 4px;cursor:pointer;font-size:12px;'>退出</button>";

    renderAnnouncementBanner(currentProfile.announcement);

    const billingBtn = document.getElementById("fc-btn-billing");
    if (billingBtn) billingBtn.onclick = function () { openBillingModal(); };
    const logoutBtn = document.getElementById("fc-btn-logout");
    if (logoutBtn) {
      logoutBtn.onclick = async function () {
        const sess = readSession();
        await rawFetch(apiBase() + "/auth/logout", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ refresh_token: sess && sess.refresh_token })
        }).catch(function () {});
        writeSession(null);
        if (global.sessionStorage) global.sessionStorage.removeItem("pod_cloud_authorized");
        currentProfile = null;
        global.location.reload();
      };
    }
  }

  function escapeHtml(text) {
    return String(text || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function renderAnnouncementBanner(ann) {
    let banner = document.getElementById("fc-cloud-announcement");
    if (!ann || !ann.enabled || (!ann.title && !ann.content)) {
      if (banner) banner.remove();
      return;
    }
    if (!banner) {
      banner = document.createElement("div");
      banner.id = "fc-cloud-announcement";
      if (barEl && barEl.parentNode) {
        barEl.parentNode.insertBefore(banner, barEl.nextSibling);
      } else {
        document.body.prepend(banner);
      }
    }
    const palette = ann.level === "danger"
      ? { bg: "#fef2f2", bd: "#fecaca", fg: "#991b1b" }
      : (ann.level === "warn" ? { bg: "#fffbeb", bd: "#fde68a", fg: "#92400e" } : { bg: "#eff6ff", bd: "#bfdbfe", fg: "#1e40af" });
    banner.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:12px;padding:8px 16px;font:12px/1.5 system-ui,sans-serif;border-bottom:1px solid " + palette.bd + ";background:" + palette.bg + ";color:" + palette.fg + ";";
    banner.innerHTML = "<div><b>" + escapeHtml(ann.title || "系统公告") + "</b>"
      + (ann.content ? ("：" + escapeHtml(ann.content)) : "") + "</div>"
      + "<button id='fc-ann-dismiss' style='border:0;background:transparent;color:" + palette.fg + ";cursor:pointer;font-weight:700;'>✕</button>";
    document.getElementById("fc-ann-dismiss").onclick = function () { banner.remove(); };
  }

  const ACTION_TYPE_LABELS = {
    tuba_image: "图片生成/编辑",
    kimi_brief: "AI 帮写优化",
    kimi_listing: "一键生成 Listing",
    kimi_compliance: "AI 合规脱敏改写",
    kimi_text: "AI 文本调用",
    refund: "任务失败退款",
    token_settle_extra: "Token 超额补扣",
    token_settle_refund: "Token 余量退还",
    redeem: "积分兑换",
    topup: "管理员充值",
    admin_deduct: "管理员扣减",
    grant: "开户/迁库赠分",
    group_transfer_in: "用户组积分划入",
    group_transfer_out: "用户组积分划出"
  };

  function formatActionLabel(actionType, provider) {
    const label = ACTION_TYPE_LABELS[actionType] || String(actionType || "其他");
    const rawProvider = String(provider || "").trim().toLowerCase();
    const safeProvider = rawProvider === "tuba" ? "AI 生图" : rawProvider === "kimi" ? "AI 写作" : String(provider || "").trim().toUpperCase();
    return safeProvider && safeProvider !== label ? (label + " (" + safeProvider + ")") : label;
  }

  function formatLedgerDetail(it) {
    const meta = it && it.meta && typeof it.meta === "object" ? it.meta : {};
    const bits = [];
    if (meta.note) bits.push(String(meta.note));
    if (meta.reason) bits.push("原因：" + String(meta.reason));
    if (meta.model) bits.push("模型：" + String(meta.model));
    if (meta.usage && meta.usage.total_tokens) bits.push("Tokens：" + Number(meta.usage.total_tokens));
    if (meta.total_tokens) bits.push("Tokens：" + Number(meta.total_tokens));
    if (meta.target_username) bits.push("目标：" + String(meta.target_username));
    if (meta.from_username) bits.push("来源：" + String(meta.from_username));
    if (it.resource && !bits.length) bits.push(String(it.resource));
    return bits.join(" · ");
  }

  function renderQuotaProgressCard(item) {
    const q = item || {};
    const used = Number(q.used || 0);
    const limit = Number(q.limit || 0);
    const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
    const barColor = pct >= 90 ? "#ef4444" : (pct >= 70 ? "#f59e0b" : "#0f766e");
    return "<div style='background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:10px 12px;'>"
      + "<div style='display:flex;justify-content:space-between;align-items:center;font-size:12px;margin-bottom:6px;'>"
      + "<span style='color:#475569;font-weight:600;'>" + escapeHtml(q.label || "") + "</span>"
      + "<strong style='color:#0f172a;'>" + used + " / " + limit + " " + escapeHtml(q.unit || "") + "</strong>"
      + "</div>"
      + "<div style='height:7px;background:#e2e8f0;border-radius:999px;overflow:hidden;'>"
      + "<div style='height:100%;width:" + pct + "%;background:" + barColor + ";transition:width .2s;'></div>"
      + "</div>"
      + "<div style='font-size:11px;color:#64748b;margin-top:4px;'>剩余 " + Number(q.remaining || 0) + " " + escapeHtml(q.unit || "") + " (" + pct + "%)</div>"
      + "</div>";
  }

  function buildBillingQueryString(filters) {
    const f = filters || {};
    const qs = new URLSearchParams();
    qs.set("limit", String(f.limit || 20));
    qs.set("offset", String(f.offset || 0));
    if (f.action_type) qs.set("action_type", f.action_type);
    if (f.provider) qs.set("provider", f.provider);
    if (f.direction) qs.set("direction", f.direction);
    if (f.date_from) qs.set("date_from", f.date_from);
    if (f.date_to) qs.set("date_to", f.date_to);
    if (f.q) qs.set("q", f.q);
    return qs.toString();
  }

  async function openBillingModal(initialFilterState) {
    if (selfModalEl) selfModalEl.remove();
    const filterState = Object.assign({
      limit: 20,
      offset: 0,
      action_type: "",
      provider: "",
      direction: "",
      date_from: "",
      date_to: "",
      q: ""
    }, initialFilterState || {});

    selfModalEl = document.createElement("div");
    selfModalEl.style.cssText = "position:fixed;inset:0;z-index:99998;background:rgba(15,23,42,.72);display:flex;align-items:center;justify-content:center;font-family:system-ui,sans-serif;";
    selfModalEl.innerHTML = "<div style='width:860px;max-width:96vw;max-height:90vh;overflow:auto;background:#fff;border-radius:16px;padding:22px;box-shadow:0 24px 60px rgba(0,0,0,.35);'>"
      + "<div style='display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;'>"
      + "<div><h3 style='margin:0;font-size:17px;color:#0f172a;'>个人配额与账单明细</h3>"
      + "<div id='fc-bill-subhead' style='font-size:12px;color:#64748b;margin-top:2px;'>查看当前账号可用额度、今日配额消耗与积分收支流水</div></div>"
      + "<button id='fc-bill-close' style='border:0;background:#e2e8f0;border-radius:7px;padding:6px 14px;cursor:pointer;font-weight:600;'>关闭</button></div>"
      + "<div id='fc-bill-body'>加载中…</div></div>";
    document.body.appendChild(selfModalEl);
    document.getElementById("fc-bill-close").onclick = function () { selfModalEl.remove(); selfModalEl = null; };

    async function loadAndRender() {
      const bodyEl = document.getElementById("fc-bill-body");
      if (!bodyEl) return;
      const res = await authFetch(apiBase() + "/billing/summary?" + buildBillingQueryString(filterState), { cache: "no-store" });
      const payload = await res.json().catch(function () { return null; });
      if (!res.ok || !payload || !payload.ok) {
        bodyEl.innerHTML = "<p style='color:#dc2626;'>配额与账单加载失败：" + escapeHtml(payload && payload.error && payload.error.message || "") + "</p>";
        return;
      }
      const d = payload.data || {};
      const acc = d.account || {};
      const grp = acc.group || {};
      const sub = d.subscription || {};
      const rates = d.rates || {};
      const usage = d.usage_today || {};
      const quotas = d.quotas || {};
      const features = d.features || {};
      const summary = d.summary || {};
      const pagination = d.pagination || { total: 0, limit: 20, offset: 0, has_more: false };

      const subhead = document.getElementById("fc-bill-subhead");
      if (subhead) {
        const typeText = acc.is_sub_account
          ? ("class: sub · 独立空间 #" + Number(acc.tenant_id || 0) + " · 所属 main：" + (grp.owner_username || "-"))
          : (acc.is_admin
            ? ("class: admin · 独立空间 #" + Number(acc.tenant_id || 0))
            : ("class: main · 独立空间 #" + Number(acc.tenant_id || 0) + "（可建 sub " + Number(grp.used_sub_accounts || 0) + "/" + Number(grp.max_sub_accounts || 0) + "）"));
        subhead.textContent = (acc.username || "") + " · " + typeText + " · " + (sub.plan_name || sub.plan_code || "-") + "（剩 " + Number(sub.days_remaining || 0) + " 天）";
      }

      const featureItems = [
        ["allow_1688", "1688 店铺采集与铺货"],
        ["allow_image_edit", "AI 自由画布"],
        ["allow_toolbox", "AI 批量出图与文案"],
        ["export_enabled", "数据 JSON 导出"]
      ].map(function (pair) {
        const enabled = features[pair[0]] === true;
        return "<span style='display:inline-flex;align-items:center;gap:4px;padding:3px 9px;border-radius:999px;font-size:11px;font-weight:600;"
          + (enabled ? "background:#ecfdf5;color:#047857;border:1px solid #a7f3d0;" : "background:#f1f5f9;color:#94a3b8;border:1px solid #e2e8f0;") + "'>"
          + (enabled ? "✓ " : "✕ ") + escapeHtml(pair[1]) + "</span>";
      }).join("");

      const rows = (d.ledger || []).map(function (it) {
        const sign = Number(it.delta) >= 0 ? "+" + it.delta : String(it.delta);
        const color = Number(it.delta) >= 0 ? "#0f766e" : "#b91c1c";
        const detailText = formatLedgerDetail(it);
        return "<tr>"
          + "<td style='padding:7px 8px;border-bottom:1px solid #f1f5f9;white-space:nowrap;color:#475569;'>" + escapeHtml((it.created_at || "").slice(5, 19).replace("T", " ")) + "</td>"
          + "<td style='padding:7px 8px;border-bottom:1px solid #f1f5f9;'><b>" + escapeHtml(formatActionLabel(it.action_type, it.provider)) + "</b>"
          + (detailText ? ("<div style='font-size:11px;color:#64748b;margin-top:2px;'>" + escapeHtml(detailText) + "</div>") : "")
          + "</td>"
          + "<td style='padding:7px 8px;border-bottom:1px solid #f1f5f9;color:#64748b;'>" + escapeHtml(it.username || "-") + "</td>"
          + "<td style='padding:7px 8px;border-bottom:1px solid #f1f5f9;font-weight:700;color:" + color + ";white-space:nowrap;'>" + sign + "</td>"
          + "<td style='padding:7px 8px;border-bottom:1px solid #f1f5f9;white-space:nowrap;'>" + Number(it.balance_after || 0) + "</td>"
          + "</tr>";
      }).join("") || "<tr><td colspan='5' style='padding:14px;text-align:center;color:#64748b;'>暂无匹配的计费或充值流水</td></tr>";

      const redeemSection = !acc.can_redeem
        ? ("<div style='background:#f5f3ff;border:1px solid #ddd6fe;color:#5b21b6;border-radius:10px;padding:10px 12px;margin-bottom:14px;font-size:12px;'>"
          + "当前为 <b>class: sub</b> 子账号（独立空间 #" + Number(acc.tenant_id || 0) + "）：商品库与任务记录独立；套餐权益、配额、模型策略、采集风控与共享积分池均全量继承所属 main 主账号（" + escapeHtml(grp.owner_username || "主号") + "）。"
          + "</div>")
        : "";

      const pageNum = Math.floor(Number(pagination.offset || 0) / Number(pagination.limit || 20)) + 1;
      const totalPages = Math.max(1, Math.ceil(Number(pagination.total || 0) / Number(pagination.limit || 20)));

      const devQuotaCard = Object.assign({}, quotas.devices || {}, { label: "登录状态（单点限制）", unit: "台" });
      bodyEl.innerHTML = ""
        + "<div style='display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin-bottom:12px;'>"
        + "<div style='background:#f0fdfa;border:1px solid #99f6e4;border-radius:10px;padding:11px;'><div style='font-size:11px;color:#0f766e;'>当前可用积分</div><div style='font-size:22px;font-weight:800;color:#0f766e;'>" + Number(d.balance || 0) + "</div><div style='font-size:11px;color:#475569;'>今日净耗 " + Number(usage.credits_spent || 0) + " 积分</div></div>"
        + "<div style='background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:11px;'><div style='font-size:11px;color:#64748b;'>累计充值 / 划入</div><div style='font-size:20px;font-weight:700;color:#0f172a;'>+" + Number(summary.total_in || 0) + "</div><div style='font-size:11px;color:#64748b;'>含后台入账与划拨</div></div>"
        + "<div style='background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:11px;'><div style='font-size:11px;color:#64748b;'>累计消费 / 退还</div><div style='font-size:20px;font-weight:700;color:#b91c1c;'>-" + Number(summary.total_out || 0) + "</div><div style='font-size:11px;color:#0f766e;'>失败/结算退回 +" + Number(summary.total_refund || 0) + "</div></div>"
        + "<div style='background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:11px;font-size:11.5px;line-height:1.65;'><div style='font-weight:700;color:#334155;margin-bottom:2px;'>实时计费标准</div>"
        + "<div>AI 生图/修图：<b>" + Number(rates.tuba_image_cost || 0) + "</b> 分/张</div>"
        + "<div>AI 帮写 (" + escapeHtml(rates.kimi_billing_mode === "token" ? ("Token " + (rates.kimi_credits_per_1k_tokens || 2) + "/1k") : "固定") + ")：<b>" + Number(rates.kimi_brief_cost || 0) + "</b> 分" + (rates.kimi_billing_mode === "token" ? "起" : "/次") + "</div>"
        + "<div>AI Listing：<b>" + Number(rates.kimi_listing_cost || 0) + "</b> 分" + (rates.kimi_billing_mode === "token" ? "起" : "/次") + "</div></div>"
        + "</div>"
        + "<div style='display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;margin-bottom:10px;'>"
        + renderQuotaProgressCard(quotas.scored)
        + renderQuotaProgressCard(quotas.collected)
        + renderQuotaProgressCard(devQuotaCard)
        + "</div>"
        + "<div style='display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:9px 12px;margin-bottom:12px;font-size:12px;'>"
        + "<div style='display:flex;gap:14px;flex-wrap:wrap;color:#334155;'>"
        + "<span>今日单图修图：<b>" + Number(usage.image_edit_count || 0) + "</b> 次</span>"
        + "<span>今日工具箱生图：<b>" + Number(usage.toolbox_count || 0) + "</b> 张</span>"
        + "<span>今日生图 / 写作：<b>" + Number(usage.tuba_calls || 0) + " / " + Number(usage.kimi_calls || 0) + "</b> 次</span>"
        + "<span>RPM 限流：<b>" + (Number(quotas.rpm_limit || 0) > 0 ? (Number(quotas.rpm_limit) + "/分钟") : "不限") + "</b></span>"
        + "</div>"
        + "<div style='display:flex;gap:6px;flex-wrap:wrap;'>" + featureItems + "</div>"
        + "</div>"
        + redeemSection
        + "<form id='fc-ledger-filter-form' style='display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px;'>"
        + "<select name='action_type' style='padding:6px 8px;border:1px solid #cbd5e1;border-radius:6px;font-size:12px;'>"
        + "<option value=''>全部项目类型</option>"
        + Object.keys(ACTION_TYPE_LABELS).map(function (k) {
            return "<option value='" + k + "'" + (filterState.action_type === k ? " selected" : "") + ">" + escapeHtml(ACTION_TYPE_LABELS[k]) + "</option>";
          }).join("")
        + "</select>"
        + "<select name='direction' style='padding:6px 8px;border:1px solid #cbd5e1;border-radius:6px;font-size:12px;'>"
        + "<option value=''>全部收支</option>"
        + "<option value='in'" + (filterState.direction === "in" ? " selected" : "") + ">仅收入 (+)</option>"
        + "<option value='out'" + (filterState.direction === "out" ? " selected" : "") + ">仅支出 (-)</option>"
        + "</select>"
        + "<input name='date_from' type='date' value='" + escapeHtml(filterState.date_from) + "' style='padding:5px 8px;border:1px solid #cbd5e1;border-radius:6px;font-size:12px;' />"
        + "<span style='font-size:12px;color:#64748b;'>至</span>"
        + "<input name='date_to' type='date' value='" + escapeHtml(filterState.date_to) + "' style='padding:5px 8px;border:1px solid #cbd5e1;border-radius:6px;font-size:12px;' />"
        + "<input name='q' type='search' value='" + escapeHtml(filterState.q) + "' placeholder='搜索备注/模型/任务ID...' style='flex:1;min-width:140px;padding:6px 8px;border:1px solid #cbd5e1;border-radius:6px;font-size:12px;' />"
        + "<button type='submit' style='background:#0f766e;color:#fff;border:0;border-radius:6px;padding:6px 12px;cursor:pointer;font-size:12px;font-weight:600;'>筛选</button>"
        + "<button id='fc-ledger-reset-btn' type='button' style='background:#f1f5f9;color:#334155;border:1px solid #cbd5e1;border-radius:6px;padding:6px 10px;cursor:pointer;font-size:12px;'>重置</button>"
        + "</form>"
        + "<div style='border:1px solid #e2e8f0;border-radius:10px;overflow:auto;max-height:300px;'>"
        + "<table style='width:100%;border-collapse:collapse;font-size:12px;'>"
        + "<thead><tr style='background:#f8fafc;text-align:left;position:sticky;top:0;'><th style='padding:7px 8px;'>时间</th><th style='padding:7px 8px;'>项目与明细</th><th style='padding:7px 8px;'>操作账号</th><th style='padding:7px 8px;'>积分变动</th><th style='padding:7px 8px;'>结余</th></tr></thead>"
        + "<tbody>" + rows + "</tbody></table></div>"
        + "<div style='display:flex;justify-content:space-between;align-items:center;margin-top:10px;font-size:12px;color:#64748b;'>"
        + "<span>共 " + Number(pagination.total || 0) + " 条流水 · 第 " + pageNum + " / " + totalPages + " 页</span>"
        + "<div style='display:flex;gap:6px;'>"
        + "<button id='fc-ledger-prev' type='button' " + (Number(pagination.offset || 0) <= 0 ? "disabled " : "") + "style='border:1px solid #cbd5e1;background:#fff;border-radius:6px;padding:4px 10px;cursor:pointer;'>上一页</button>"
        + "<button id='fc-ledger-next' type='button' " + (!pagination.has_more ? "disabled " : "") + "style='border:1px solid #cbd5e1;background:#fff;border-radius:6px;padding:4px 10px;cursor:pointer;'>下一页</button>"
        + "</div></div>";

      const filterForm = document.getElementById("fc-ledger-filter-form");
      if (filterForm) {
        filterForm.onsubmit = function (e) {
          e.preventDefault();
          const fd = new FormData(filterForm);
          filterState.action_type = String(fd.get("action_type") || "");
          filterState.direction = String(fd.get("direction") || "");
          filterState.date_from = String(fd.get("date_from") || "");
          filterState.date_to = String(fd.get("date_to") || "");
          filterState.q = String(fd.get("q") || "").trim();
          filterState.offset = 0;
          loadAndRender();
        };
      }
      const resetBtn = document.getElementById("fc-ledger-reset-btn");
      if (resetBtn) {
        resetBtn.onclick = function () {
          filterState.action_type = "";
          filterState.provider = "";
          filterState.direction = "";
          filterState.date_from = "";
          filterState.date_to = "";
          filterState.q = "";
          filterState.offset = 0;
          loadAndRender();
        };
      }
      const prevBtn = document.getElementById("fc-ledger-prev");
      if (prevBtn) {
        prevBtn.onclick = function () {
          filterState.offset = Math.max(0, Number(filterState.offset || 0) - Number(filterState.limit || 20));
          loadAndRender();
        };
      }
      const nextBtn = document.getElementById("fc-ledger-next");
      if (nextBtn) {
        nextBtn.onclick = function () {
          filterState.offset = Number(filterState.offset || 0) + Number(filterState.limit || 20);
          loadAndRender();
        };
      }
      const billGroupBtn = document.getElementById("fc-bill-goto-group");
      if (billGroupBtn) {
        billGroupBtn.onclick = function () { openUserGroupModal(); };
      }
    }

    await loadAndRender();
  }

  async function openUserGroupModal() {
    if (selfModalEl) selfModalEl.remove();
    selfModalEl = document.createElement("div");
    selfModalEl.style.cssText = "position:fixed;inset:0;z-index:99998;background:rgba(15,23,42,.72);display:flex;align-items:center;justify-content:center;font-family:system-ui,sans-serif;";
    selfModalEl.innerHTML = "<div style='width:940px;max-width:96vw;max-height:90vh;overflow:auto;background:#fff;border-radius:16px;padding:22px;box-shadow:0 24px 60px rgba(0,0,0,.35);'>"
      + "<div style='display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;'>"
      + "<div><h3 style='margin:0;font-size:17px;color:#0f172a;'>子账号树状管理 (main → sub)</h3>"
      + "<div style='font-size:12px;color:#64748b;margin-top:2px;'>每个账号拥有独立商品库与任务记录；子账号自动全量继承主账号的套餐、配额、模型策略、风控与共享积分池</div></div>"
      + "<button id='fc-grp-close' style='border:0;background:#e2e8f0;border-radius:7px;padding:6px 14px;cursor:pointer;font-weight:600;'>关闭</button></div>"
      + "<div id='fc-grp-body'>加载中…</div></div>";
    document.body.appendChild(selfModalEl);
    document.getElementById("fc-grp-close").onclick = function () { selfModalEl.remove(); selfModalEl = null; };

    let createFormOpen = false;
    let treeExpanded = true;
    let activeMemberPanel = null; // { mode: 'billing', member, billingData }

    async function loadGroup() {
      const bodyEl = document.getElementById("fc-grp-body");
      if (!bodyEl) return;
      const res = await authFetch(apiBase() + "/sub-accounts", { cache: "no-store" });
      const payload = await res.json().catch(function () { return null; });
      if (!res.ok || !payload || !payload.ok) {
        bodyEl.innerHTML = "<p style='color:#dc2626;'>加载子账号列表失败：" + escapeHtml(payload && payload.error && payload.error.message || "") + "</p>";
        return;
      }
      const d = payload.data || {};
      const grp = d.group || {};

      if (!d.is_owner) {
        const currUser = currentProfile && currentProfile.user ? currentProfile.user : {};
        bodyEl.innerHTML = "<div style='border:1px solid #cbd5e1;border-radius:12px;padding:14px;background:#f8fafc;margin-bottom:10px;'>"
          + "<div style='display:flex;align-items:center;gap:8px;font-size:14px;font-weight:700;color:#0f172a;'>"
          + "<span style='background:#dbeafe;color:#1e40af;border-radius:999px;padding:2px 9px;font-size:11px;'>class: main</span>"
          + "<span>" + escapeHtml(grp.owner_username || "-") + "</span>"
          + "<span style='color:#64748b;font-weight:400;font-size:12px;'>独立空间 #" + Number(grp.owner_tenant_id || 0) + "</span></div></div>"
          + "<div style='margin-left:18px;border-left:2px solid #cbd5e1;padding-left:18px;position:relative;'>"
          + "<div style='position:relative;background:#fffbeb;border:1px solid #fde68a;border-radius:12px;padding:14px;font-size:13px;line-height:1.7;color:#78350f;'>"
          + "<span style='position:absolute;left:-20px;top:24px;width:18px;height:2px;background:#cbd5e1;'></span>"
          + "<div><span style='background:#fef3c7;color:#92400e;border-radius:999px;padding:2px 8px;font-size:11px;font-weight:700;'>class: sub（当前账号）</span> <b>" + escapeHtml(currUser.username || "") + "</b> <span style='font-size:12px;color:#64748b;'>独立空间 #" + Number(currUser.tenant_id || 0) + "</span></div>"
          + "<div style='margin-top:6px;'>您的工作台商品库与任务记录独立；套餐权益、配额、模型策略、采集风控与共享积分池均全量继承 main 主账号 <b>" + escapeHtml(grp.owner_username || "-") + "</b>，无需单独配置。</div>"
          + "<button id='fc-grp-goto-bill' type='button' style='margin-top:10px;background:#0f766e;color:#fff;border:0;border-radius:7px;padding:7px 14px;cursor:pointer;font-weight:600;'>查看我的配额与账单明细</button>"
          + "</div></div>";
        const gotoBtn = document.getElementById("fc-grp-goto-bill");
        if (gotoBtn) gotoBtn.onclick = function () { openBillingModal(); };
        return;
      }

      const ownerLimits = d.owner_limits || {};
      const members = (Array.isArray(d.members) ? d.members.slice() : []).sort(function (a, b) {
        return Number(a.user_id) - Number(b.user_id);
      });
      const maxSubs = Number(grp.max_sub_accounts || 0);
      const usedSubs = Number(grp.used_sub_accounts || 0);
      const remainingSubs = Math.max(0, maxSubs - usedSubs);
      const ownerUsername = (currentProfile && currentProfile.user && currentProfile.user.username) || grp.owner_username || "当前主账号";

      function buildInlineMemberDrawer(m) {
        if (!activeMemberPanel || !activeMemberPanel.member || Number(activeMemberPanel.member.user_id) !== Number(m.user_id)) {
          return "";
        }
        if (activeMemberPanel.mode === "billing") {
          const bd = activeMemberPanel.billingData || {};
          const bRows = (bd.ledger || []).map(function (it) {
            const sign = Number(it.delta) >= 0 ? "+" + it.delta : String(it.delta);
            const color = Number(it.delta) >= 0 ? "#0f766e" : "#b91c1c";
            return "<tr><td style='padding:5px 7px;border-bottom:1px solid #f1f5f9;'>" + escapeHtml((it.created_at || "").slice(5, 19).replace("T", " ")) + "</td>"
              + "<td style='padding:5px 7px;border-bottom:1px solid #f1f5f9;'>" + escapeHtml(formatActionLabel(it.action_type, it.provider)) + "</td>"
              + "<td style='padding:5px 7px;border-bottom:1px solid #f1f5f9;font-weight:700;color:" + color + ";'>" + sign + "</td>"
              + "<td style='padding:5px 7px;border-bottom:1px solid #f1f5f9;'>" + Number(it.balance_after || 0) + "</td></tr>";
          }).join("") || "<tr><td colspan='4' style='padding:10px;text-align:center;color:#64748b;'>暂无流水</td></tr>";
          return "<div style='background:#fff;border:1px solid #cbd5e1;border-radius:10px;padding:12px;margin-top:10px;'>"
            + "<div style='display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;'><b>子账号消耗流水 · " + escapeHtml(m.username) + "（共用主池余额 " + Number(bd.balance || 0) + " 积分）</b><button id='fc-sub-panel-close' type='button' style='border:0;background:transparent;cursor:pointer;font-size:14px;'>✕</button></div>"
            + "<div style='max-height:190px;overflow:auto;background:#fff;border:1px solid #e2e8f0;border-radius:8px;'><table style='width:100%;border-collapse:collapse;font-size:12px;'>"
            + "<thead><tr style='background:#f8fafc;text-align:left;'><th style='padding:5px 7px;'>时间</th><th style='padding:5px 7px;'>项目</th><th style='padding:5px 7px;'>变动</th><th style='padding:5px 7px;'>结余</th></tr></thead>"
            + "<tbody>" + bRows + "</tbody></table></div></div>";
        }
        return "";
      }

      const branchNodesHtml = members.length
        ? members.map(function (m, idx) {
            const usage = m.usage_today || {};
            const isLast = idx === members.length - 1;
            const stColor = m.status === "active" ? "#047857" : "#b91c1c";
            const stBg = m.status === "active" ? "#ecfdf5" : "#fef2f2";
            return "<div style='position:relative;background:#f8fafc;border:1px solid #e2e8f0;border-radius:11px;padding:12px 14px;'>"
              + "<span style='position:absolute;left:-20px;top:24px;width:18px;height:2px;background:#cbd5e1;'></span>"
              + (isLast ? "<span style='position:absolute;left:-22px;top:26px;bottom:-4px;width:4px;background:#fff;'></span>" : "")
              + "<div style='display:flex;justify-content:space-between;align-items:flex-start;gap:10px;flex-wrap:wrap;'>"
              + "<div>"
              + "<div style='display:flex;align-items:center;gap:6px;flex-wrap:wrap;'>"
              + "<span style='background:#fef3c7;color:#92400e;border-radius:999px;padding:1px 8px;font-size:11px;font-weight:700;'>class: sub #" + (idx + 1) + "</span>"
              + "<b style='font-size:13.5px;color:#0f172a;'>" + escapeHtml(m.username) + "</b>"
              + "<span style='display:inline-block;padding:1px 7px;border-radius:999px;font-size:11px;background:" + stBg + ";color:" + stColor + ";'>" + (m.status === "active" ? "启用中" : "已停用") + "</span>"
              + "<span style='font-size:11px;color:#64748b;'>独立空间 #" + Number(m.tenant_id || 0) + "</span>"
              + (m.contact ? ("<span style='font-size:11.5px;color:#64748b;'>· 备注：" + escapeHtml(m.contact) + "</span>") : "")
              + "</div>"
              + "<div style='font-size:11.5px;color:#475569;margin-top:5px;'>"
              + "共用主池（今日耗 <b>" + Number(usage.credits_spent || 0) + "</b> 分）"
              + " · 今日打分 <b>" + Number(usage.scored_count || 0) + "</b>"
              + " · 今日采集 <b>" + Number(usage.collected_count || 0) + "</b>"
              + " · " + (Number(m.active_devices_count || 0) > 0 ? "<span style='color:#047857;font-weight:600;'>单点在线</span>" : "离线")
              + " · 商品 " + Number(m.saved_products_count || 0)
              + "</div>"
              + "<div style='font-size:11px;color:#64748b;margin-top:3px;'>全量继承主账号套餐、模型、风控与配额上限，无需单独配置</div>"
              + "</div>"
              + "<div style='display:flex;gap:5px;flex-wrap:wrap;'>"
              + "<button data-subact='billing' data-uid='" + m.user_id + "' style='border:1px solid #cbd5e1;background:#fff;border-radius:6px;padding:4px 9px;cursor:pointer;font-size:11.5px;'>消耗明细</button>"
              + "<button data-subact='toggle' data-uid='" + m.user_id + "' data-next='" + (m.status === "active" ? "disabled" : "active") + "' style='border:1px solid #cbd5e1;background:#fff;border-radius:6px;padding:4px 9px;cursor:pointer;font-size:11.5px;'>" + (m.status === "active" ? "停用" : "启用") + "</button>"
              + "<button data-subact='kick' data-uid='" + m.user_id + "' style='border:1px solid #cbd5e1;background:#fff;border-radius:6px;padding:4px 9px;cursor:pointer;font-size:11.5px;'>踢下线</button>"
              + "<button data-subact='pwd' data-uid='" + m.user_id + "' style='border:1px solid #cbd5e1;background:#fff;border-radius:6px;padding:4px 9px;cursor:pointer;font-size:11.5px;'>改密</button>"
              + "<button data-subact='del' data-uid='" + m.user_id + "' style='border:1px solid #fecaca;background:#fef2f2;color:#b91c1c;border-radius:6px;padding:4px 9px;cursor:pointer;font-size:11.5px;'>删除</button>"
              + "</div></div>"
              + buildInlineMemberDrawer(m)
              + "</div>";
          }).join("")
        : ("<div style='position:relative;border:1px dashed #cbd5e1;border-radius:10px;padding:14px;color:#64748b;font-size:12px;background:#fafaf9;'>"
          + "<span style='position:absolute;left:-20px;top:22px;width:18px;height:2px;background:#cbd5e1;'></span>"
          + "<span style='position:absolute;left:-22px;top:24px;bottom:-4px;width:4px;background:#fff;'></span>"
          + (maxSubs > 0
            ? "当前主账号下暂无子账号节点，点击上方「+ 新增 sub 子账号」即可快速创建（自动继承主账号全部配置）。"
            : "当前账号可分配子账号名额为 0，请联系管理员开通或调整配额。")
          + "</div>");

      const createFormHtml = createFormOpen
        ? ("<form id='fc-sub-create-form' style='background:#f8fafc;border:1.5px solid #99f6e4;border-radius:12px;padding:14px;margin-bottom:12px;'>"
          + "<div style='font-size:13px;font-weight:700;color:#0f766e;margin-bottom:8px;'>新增子账号（自动全量继承主账号配置）</div>"
          + "<div style='display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-bottom:8px;font-size:12px;'>"
          + "<label>子账号用户名<input name='username' required minlength='3' placeholder='3~32位字母数字' style='width:100%;box-sizing:border-box;padding:5px 7px;border:1px solid #cbd5e1;border-radius:6px;margin-top:3px;' /></label>"
          + "<label>初始登录密码<input name='password' required minlength='6' value='Sub@" + Math.random().toString(36).slice(2, 8) + "' style='width:100%;box-sizing:border-box;padding:5px 7px;border:1px solid #cbd5e1;border-radius:6px;margin-top:3px;' /></label>"
          + "<label>备注 / 使用人<input name='contact' placeholder='如 运营A' style='width:100%;box-sizing:border-box;padding:5px 7px;border:1px solid #cbd5e1;border-radius:6px;margin-top:3px;' /></label>"
          + "</div>"
          + "<div style='font-size:11.5px;color:#475569;margin-bottom:10px;'>子账号将全量继承主账号的套餐权益、配额、功能权限、打分模型、采集风控与共享积分池，商品库与任务记录彼此独立。</div>"
          + "<button type='submit' style='background:#0f766e;color:#fff;border:0;border-radius:6px;padding:7px 14px;cursor:pointer;font-size:12px;font-weight:600;'>确认创建 sub 子账号</button>"
          + "</form>")
        : "";

      const ownerTenantId = (currentProfile && currentProfile.user && currentProfile.user.tenant_id) || grp.owner_tenant_id || 0;
      bodyEl.innerHTML = ""
        + "<div style='border:1.5px solid #cbd5e1;border-radius:12px;background:linear-gradient(180deg,#f8fafc,#ffffff);padding:14px;margin-bottom:12px;'>"
        + "<div style='display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:10px;'>"
        + "<div style='display:flex;align-items:center;gap:8px;flex-wrap:wrap;'>"
        + "<button id='fc-grp-tree-toggle' type='button' style='width:24px;height:24px;border:1px solid #cbd5e1;border-radius:6px;background:#fff;cursor:pointer;font-size:12px;' title='展开或折叠 sub 子账号列表'>" + (treeExpanded ? "▾" : "▸") + "</button>"
        + "<span style='background:#dbeafe;color:#1e40af;border-radius:999px;padding:2px 9px;font-size:11px;font-weight:700;'>class: main</span>"
        + "<b style='font-size:15px;color:#0f172a;'>" + escapeHtml(ownerUsername) + "</b>"
        + "<span style='font-size:12px;color:#64748b;'>主账号独立空间 #" + Number(ownerTenantId) + "</span>"
        + "</div>"
        + "<div style='display:flex;gap:8px;align-items:center;'>"
        + "<button id='fc-grp-toggle-create' type='button' " + (remainingSubs <= 0 ? "disabled " : "") + "style='background:" + (remainingSubs > 0 ? "#0f766e" : "#94a3b8") + ";color:#fff;border:0;border-radius:7px;padding:6px 12px;cursor:pointer;font-size:12px;font-weight:600;'>" + (remainingSubs > 0 ? (createFormOpen ? "收起创建表单" : "+ 新增 sub 子账号") : "sub 名额已满 (0 剩余)") + "</button>"
        + "</div></div>"
        + "<div style='display:grid;grid-template-columns:repeat(3,1fr);gap:10px;'>"
        + "<div style='background:#f5f3ff;border:1px solid #ddd6fe;border-radius:9px;padding:8px 11px;'>"
        + "<div style='font-size:11px;color:#5b21b6;'>可建 sub 名额（已建 / 上限 N）</div>"
        + "<div style='font-size:18px;font-weight:800;color:#4c1d95;'>" + usedSubs + " / " + maxSubs + " <span style='font-size:11.5px;font-weight:500;'>(剩 " + remainingSubs + " 个)</span></div></div>"
        + "<div style='background:#f0fdfa;border:1px solid #99f6e4;border-radius:9px;padding:8px 11px;'>"
        + "<div style='font-size:11px;color:#0f766e;'>主账号共享积分池</div>"
        + "<div style='font-size:18px;font-weight:800;color:#0f766e;'>" + Number(d.owner_balance || 0) + " <span style='font-size:11.5px;font-weight:500;'>(全队直连结算)</span></div></div>"
        + "<div style='background:#fff;border:1px solid #e2e8f0;border-radius:9px;padding:8px 11px;font-size:11.5px;color:#334155;'>"
        + "<div style='font-size:11px;color:#64748b;'>全队继承策略上限</div>"
        + "<div>打分 <b>" + Number(ownerLimits.daily_score_limit || 0) + "</b> · 采集 <b>" + Number(ownerLimits.daily_collect_limit || 0) + "</b> · 单点登录 <b>1 台</b> · RPM <b>" + (Number(ownerLimits.rpm_limit || 0) > 0 ? Number(ownerLimits.rpm_limit) : "不限") + "</b></div></div>"
        + "</div></div>"
        + createFormHtml
        + (treeExpanded
          ? ("<div style='margin-left:18px;border-left:2px solid #cbd5e1;padding-left:18px;display:flex;flex-direction:column;gap:10px;position:relative;'>" + branchNodesHtml + "</div>")
          : ("<div style='margin-left:18px;padding:8px 12px;border:1px dashed #cbd5e1;border-radius:8px;font-size:12px;color:#64748b;'>已折叠 " + members.length + " 个 sub 子账号，点击左侧 ▸ 按钮展开</div>"));

      const treeToggleBtn = document.getElementById("fc-grp-tree-toggle");
      if (treeToggleBtn) {
        treeToggleBtn.onclick = function () { treeExpanded = !treeExpanded; loadGroup(); };
      }

      const toggleBtn = document.getElementById("fc-grp-toggle-create");
      if (toggleBtn) {
        toggleBtn.onclick = function () { createFormOpen = !createFormOpen; loadGroup(); };
      }

      const createForm = document.getElementById("fc-sub-create-form");
      if (createForm) {
        createForm.onsubmit = async function (e) {
          e.preventDefault();
          const fd = new FormData(createForm);
          const reqBody = {
            username: String(fd.get("username") || "").trim(),
            password: String(fd.get("password") || ""),
            contact: String(fd.get("contact") || "").trim()
          };
          const r = await authFetch(apiBase() + "/sub-accounts", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(reqBody)
          });
          const out = await r.json().catch(function () { return null; });
          if (!r.ok || !out || !out.ok) { showToast((out && out.error && out.error.message) || "创建失败", "error"); return; }
          showToast("已创建独立子账号 (sub)：" + reqBody.username, "ok");
          createFormOpen = false;
          treeExpanded = true;
          await fetchMe().catch(function () {});
          loadGroup();
        };
      }

      bodyEl.querySelectorAll("[data-subact]").forEach(function (btn) {
        btn.onclick = async function () {
          const act = btn.getAttribute("data-subact");
          const uid = Number(btn.getAttribute("data-uid"));
          const member = members.find(function (x) { return Number(x.user_id) === uid; });
          if (!member) return;
          if (act === "billing") {
            const sameOpen = activeMemberPanel && activeMemberPanel.mode === "billing" && Number(activeMemberPanel.member.user_id) === uid;
            if (sameOpen) {
              activeMemberPanel = null;
              loadGroup();
              return;
            }
            const br = await authFetch(apiBase() + "/sub-accounts/" + uid + "/billing?limit=30", { cache: "no-store" });
            const bp = await br.json().catch(function () { return null; });
            if (!br.ok || !bp || !bp.ok) { showToast((bp && bp.error && bp.error.message) || "读取子账号账单失败", "error"); return; }
            activeMemberPanel = { mode: "billing", member: member, billingData: bp.data };
            loadGroup();
          } else if (act === "toggle") {
            const nextStatus = btn.getAttribute("data-next");
            const r = await authFetch(apiBase() + "/sub-accounts/" + uid, {
              method: "PATCH",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ status: nextStatus })
            });
            const out = await r.json().catch(function () { return null; });
            if (!r.ok || !out || !out.ok) { showToast((out && out.error && out.error.message) || "操作失败", "error"); return; }
            showToast(nextStatus === "active" ? "已启用 sub 子账号" : "已停用 sub 子账号", "ok");
            loadGroup();
          } else if (act === "kick") {
            const r = await authFetch(apiBase() + "/sub-accounts/" + uid, {
              method: "PATCH",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ force_logout: true })
            });
            const out = await r.json().catch(function () { return null; });
            if (!r.ok || !out || !out.ok) { showToast((out && out.error && out.error.message) || "操作失败", "error"); return; }
            showToast("已强制该 sub 子账号全端下线", "ok");
          } else if (act === "pwd") {
            const nextPwd = global.prompt("请输入子账号 " + member.username + " 的新密码（至少 6 位）：");
            if (!nextPwd) return;
            const r = await authFetch(apiBase() + "/sub-accounts/" + uid, {
              method: "PATCH",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ password: nextPwd })
            });
            const out = await r.json().catch(function () { return null; });
            if (!r.ok || !out || !out.ok) { showToast((out && out.error && out.error.message) || "改密失败", "error"); return; }
            showToast("子账号密码已重置", "ok");
          } else if (act === "del") {
            if (!global.confirm("确定删除独立子账号 " + member.username + "？其独立数据空间与缓存将被清除。")) return;
            const r = await authFetch(apiBase() + "/sub-accounts/" + uid, { method: "DELETE" });
            const out = await r.json().catch(function () { return null; });
            if (!r.ok || !out || !out.ok) { showToast((out && out.error && out.error.message) || "删除失败", "error"); return; }
            activeMemberPanel = null;
            showToast("已删除 sub 子账号", "ok");
            await fetchMe().catch(function () {});
            loadGroup();
          }
        };
      });

      const closeSubPanel = document.getElementById("fc-sub-panel-close");
      if (closeSubPanel) closeSubPanel.onclick = function () { activeMemberPanel = null; loadGroup(); };
    }

    await loadGroup();
  }

  async function openSelfAccountModal(defaultTab) {
    if (selfModalEl) selfModalEl.remove();
    let activeTab = defaultTab === "security" ? "security" : "pwd";
    selfModalEl = document.createElement("div");
    selfModalEl.style.cssText = "position:fixed;inset:0;z-index:99998;background:rgba(15,23,42,.72);display:flex;align-items:center;justify-content:center;font-family:system-ui,sans-serif;";
    selfModalEl.innerHTML = "<div style='width:560px;max-width:95vw;max-height:88vh;overflow:auto;background:#fff;border-radius:16px;padding:22px;box-shadow:0 24px 60px rgba(0,0,0,.35);'>"
      + "<div style='display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;'>"
      + "<h3 style='margin:0;font-size:17px;color:#0f172a;'>账号安全与设置</h3>"
      + "<button id='fc-self-close' type='button' style='border:0;background:#e2e8f0;border-radius:7px;padding:5px 12px;cursor:pointer;font-weight:600;'>关闭</button></div>"
      + "<div id='fc-self-tabs' style='display:flex;gap:6px;margin-bottom:14px;border-bottom:1px solid #e2e8f0;padding-bottom:10px;'>"
      + "<button type='button' data-selftab='pwd' style='padding:6px 12px;border-radius:8px;border:1px solid #cbd5e1;cursor:pointer;font-size:12px;font-weight:600;'>修改密码</button>"
      + "<button type='button' data-selftab='security' style='padding:6px 12px;border-radius:8px;border:1px solid #cbd5e1;cursor:pointer;font-size:12px;font-weight:600;'>设备与 API / MCP 令牌</button>"
      + "</div>"
      + "<div id='fc-self-body'>加载中…</div></div>";
    document.body.appendChild(selfModalEl);
    document.getElementById("fc-self-close").onclick = function () { selfModalEl.remove(); selfModalEl = null; };

    const [res, tokRes] = await Promise.all([
      authFetch(apiBase() + "/auth/devices"),
      authFetch(apiBase() + "/auth/api-tokens")
    ]);
    const payload = await res.json().catch(function () { return null; });
    const tokPayload = await tokRes.json().catch(function () { return null; });
    const devices = payload && payload.ok && payload.data && payload.data.devices ? payload.data.devices : [];
    const tokens = tokPayload && tokPayload.ok && tokPayload.data && tokPayload.data.tokens ? tokPayload.data.tokens : [];
    const devRows = devices.map(function (d) {
      return "<div style='display:flex;justify-content:space-between;align-items:center;padding:8px 0;border-bottom:1px solid #e2e8f0;font-size:12px;'>"
        + "<div><b>" + escapeHtml(d.device_name || d.client_type) + "</b><br><span style='color:#64748b;'>" + escapeHtml(formatLocalTime(d.last_seen_at)) + " (北京时间)</span></div>"
        + (d.revoked_at ? "<span style='color:#94a3b8;'>已下线</span>" : "<button data-kick-self='" + d.id + "' style='border:1px solid #fecaca;background:#fef2f2;color:#b91c1c;border-radius:6px;padding:3px 8px;cursor:pointer;'>下线此设备</button>")
        + "</div>";
    }).join("") || "<p style='color:#64748b;font-size:12px;'>暂无绑定设备</p>";

    function renderTokList(list) {
      const box = document.getElementById("fc-tok-list");
      if (!box) return;
      box.innerHTML = (list || []).map(function (t) {
        const active = Boolean(Number(t.is_active)), pending = Number(t.pending_credits || 0);
        const expired = Boolean(t.expires_at && Date.parse(t.expires_at) <= Date.now());
        const minimum = Number(t.minimum_budget == null ? Number(t.used_credits || 0) + pending : t.minimum_budget);
        const budget = t.max_credits === null || t.max_credits === undefined ? "" : Number(t.max_credits);
        const scopes = Array.isArray(t.scopes) && t.scopes.length ? t.scopes.join(", ") : "*";
        return "<div style='padding:9px 0;border-bottom:1px solid #e2e8f0;font-size:12px;'>"
          + "<div style='display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;'><div><b>" + escapeHtml(t.name) + "</b> · " + (expired ? "已过期" : active ? "已启用" : "已停用，可恢复")
          + " <code style='background:#f1f5f9;padding:1px 5px;border-radius:4px;'>" + escapeHtml(t.key_prefix) + "</code>"
          + "<br><span style='color:#64748b;'>权限范围：" + escapeHtml(scopes) + " · 已耗积分 " + Number(t.used_credits || 0) + (budget === "" ? " / 不限额" : " / 上限 " + budget)
          + (pending ? " · 待结算 " + pending + " · 预算至少 " + minimum : "") + "</span></div>"
          + "<button type='button' " + (expired && !active ? "disabled " : "") + "data-toggle-tok='" + Number(t.id) + "' data-enable='" + (active ? "0" : "1") + "' style='border:1px solid #cbd5e1;border-radius:6px;padding:3px 8px;cursor:pointer;'>" + (active ? "停用" : expired ? "先取消到期限制" : "恢复启用") + "</button></div>"
          + "<form data-budget-tok='" + Number(t.id) + "' data-minimum-budget='" + minimum + "' style='display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:8px;'>"
          + "<label>积分预算（留空不限） <input name='max_credits' type='number' min='0' step='1' value='" + budget + "' style='width:110px;padding:5px;border:1px solid #cbd5e1;border-radius:6px;'></label>"
          + (expired ? "<label><input type='checkbox' name='clear_expiry'> 取消到期限制（保存后生效，启停状态不变）</label>" : "")
          + "<button type='submit' style='border:1px solid #cbd5e1;border-radius:6px;padding:5px 8px;cursor:pointer;'>保存预算</button></form></div>";
      }).join("") || "<p style='color:#64748b;font-size:12px;'>暂无生成的 API Key</p>";
      async function updateToken(id, patch, message) {
        try {
          const response = await authFetch(apiBase() + "/auth/api-tokens/" + id, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch) });
          const payload = await response.json().catch(function () { return null; });
          if (!response.ok || !payload || !payload.ok) throw new Error((payload && payload.error && payload.error.message) || "API Key 更新失败");
          showToast(message, "ok");
          const rr = await authFetch(apiBase() + "/auth/api-tokens");
          const rp = await rr.json().catch(function () { return null; });
          if (!rr.ok || !rp || !rp.ok) throw new Error("API Key 列表刷新失败");
          renderTokList(rp.data.tokens || []);
        } catch (error) { showToast(error.message || "API Key 更新失败", "error"); }
      }
      box.querySelectorAll("[data-toggle-tok]").forEach(function (btn) {
        btn.onclick = function () {
          const active = btn.getAttribute("data-enable") === "1";
          return updateToken(btn.getAttribute("data-toggle-tok"), { is_active: active }, active ? "API Key 已恢复启用" : "API Key 已停用");
        };
      });
      box.querySelectorAll("[data-budget-tok]").forEach(function (form) {
        form.onsubmit = function (event) {
          event.preventDefault();
          const fd = new FormData(form), raw = String(fd.get("max_credits") || "").trim();
          const budget = raw === "" ? null : Number(raw), minimum = Number(form.getAttribute("data-minimum-budget") || 0);
          if (budget !== null && (!Number.isSafeInteger(budget) || budget < minimum)) {
            showToast("预算必须为非负整数且不低于已用及待结算合计 " + minimum + " 分，留空表示不限额。", "error"); return;
          }
          const patch = { max_credits: budget };
          if (fd.get("clear_expiry") === "on") patch.expires_at = null;
          return updateToken(form.getAttribute("data-budget-tok"), patch, "API Key 预算已更新，启停状态保持原设置");
        };
      });
    }

    function syncTabButtons() {
      if (!selfModalEl) return;
      selfModalEl.querySelectorAll("[data-selftab]").forEach(function (btn) {
        const isActive = btn.getAttribute("data-selftab") === activeTab;
        btn.style.background = isActive ? "#0f172a" : "#f8fafc";
        btn.style.borderColor = isActive ? "#0f172a" : "#cbd5e1";
        btn.style.color = isActive ? "#fff" : "#334155";
      });
    }

    function renderTabBody() {
      syncTabButtons();
      const bodyEl = document.getElementById("fc-self-body");
      if (!bodyEl) return;
      if (activeTab === "pwd") {
        const u = currentProfile && currentProfile.user ? currentProfile.user : {};
        bodyEl.innerHTML = "<div style='background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:10px 12px;margin-bottom:12px;font-size:12px;color:#334155;'>"
          + "当前登录账号：<b>" + escapeHtml(u.username || "-") + "</b>" + (u.is_sub_account ? "（子账号 · 独立空间 #" + Number(u.tenant_id || 0) + "）" : "（主账号 · 独立空间 #" + Number(u.tenant_id || 0) + "）")
          + "</div>"
          + "<form id='fc-self-pwd-form' style='display:flex;flex-direction:column;gap:10px;'>"
          + "<label style='font-size:12px;font-weight:600;color:#334155;'>原密码<input name='old_password' type='password' required autocomplete='current-password' placeholder='输入当前登录密码' style='width:100%;box-sizing:border-box;padding:9px 10px;border:1px solid #cbd5e1;border-radius:8px;margin-top:4px;font-size:13px;' /></label>"
          + "<label style='font-size:12px;font-weight:600;color:#334155;'>新密码<input name='new_password' type='password' required minlength='6' autocomplete='new-password' placeholder='输入新密码（至少 6 位）' style='width:100%;box-sizing:border-box;padding:9px 10px;border:1px solid #cbd5e1;border-radius:8px;margin-top:4px;font-size:13px;' /></label>"
          + "<label style='font-size:12px;font-weight:600;color:#334155;'>确认新密码<input name='confirm_password' type='password' required minlength='6' autocomplete='new-password' placeholder='再次输入新密码' style='width:100%;box-sizing:border-box;padding:9px 10px;border:1px solid #cbd5e1;border-radius:8px;margin-top:4px;font-size:13px;' /></label>"
          + "<button type='submit' style='background:#0f766e;color:#fff;border:0;border-radius:8px;padding:10px;cursor:pointer;font-weight:700;font-size:13px;'>保存新密码</button>"
          + "</form>";
        document.getElementById("fc-self-pwd-form").onsubmit = async function (e) {
          e.preventDefault();
          const fd = new FormData(e.target);
          const oldPwd = String(fd.get("old_password") || "");
          const newPwd = String(fd.get("new_password") || "");
          const confirmPwd = String(fd.get("confirm_password") || "");
          if (newPwd !== confirmPwd) {
            showToast("两次输入的新密码不一致", "error");
            return;
          }
          const r = await authFetch(apiBase() + "/auth/change-password", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ old_password: oldPwd, new_password: newPwd })
          });
          const out = await r.json().catch(function () { return null; });
          if (!r.ok || !out || !out.ok) {
            showToast((out && out.error && out.error.message) || "修改密码失败", "error");
            return;
          }
          writeSession(null);
          if (global.sessionStorage) global.sessionStorage.removeItem("pod_cloud_authorized");
          alert("密码修改成功，请重新登录。");
          global.location.reload();
        };
        return;
      }

      bodyEl.innerHTML = "<div style='background:#f0fdfa;border:1px solid #99f6e4;border-radius:9px;padding:9px 11px;margin-bottom:10px;font-size:12px;color:#0f766e;'>"
        + "<b>单点登录隔离已启用</b>：每个账号仅允许 1 处在线，异地登录将自动踢下线。API / MCP 令牌可按作用域授权给外部 Agent。"
        + "</div>"
        + "<h4 style='margin:0 0 8px;font-size:13px;'>当前授权设备</h4>" + devRows
        + "<h4 style='margin:16px 0 8px;font-size:13px;'>API / MCP 令牌管理 (sk-ss-...)</h4>"
        + "<div id='fc-new-tok-banner' style='display:none;background:#ecfdf5;border:1px solid #6ee7b7;color:#065f46;border-radius:8px;padding:8px 10px;margin-bottom:8px;font-size:12px;word-break:break-all;'></div>"
        + "<form id='fc-api-token-form' style='display:flex;gap:6px;margin-bottom:8px;flex-wrap:wrap;'>"
        + "<input name='name' required placeholder='令牌名称（如 MCP Agent）' style='flex:2;min-width:130px;padding:6px 8px;border:1px solid #cbd5e1;border-radius:6px;font-size:12px;' />"
        + "<select name='scope_preset' style='padding:6px 8px;border:1px solid #cbd5e1;border-radius:6px;font-size:12px;'>"
        + "<option value='all'>全部权限 (*)</option>"
        + "<option value='readonly_mcp'>只读 + MCP 诊断</option>"
        + "<option value='canvas_products'>画布与商品创作</option>"
        + "<option value='ali1688_ops'>1688 店铺与铺货</option>"
        + "</select>"
        + "<input name='max_credits' type='number' min='1' placeholder='限额积分' style='width:90px;padding:6px 8px;border:1px solid #cbd5e1;border-radius:6px;font-size:12px;' />"
        + "<button type='submit' style='background:#0f766e;color:#fff;border:0;border-radius:6px;padding:6px 12px;cursor:pointer;font-size:12px;'>+ 生成令牌</button>"
        + "</form><div id='fc-tok-list'></div>";

      renderTokList(tokens);
      bodyEl.querySelectorAll("[data-kick-self]").forEach(function (btn) {
        btn.onclick = async function () {
          await authFetch(apiBase() + "/auth/devices/" + btn.getAttribute("data-kick-self"), { method: "DELETE" });
          showToast("已下线指定设备", "ok");
          openSelfAccountModal("security");
        };
      });
      document.getElementById("fc-api-token-form").onsubmit = async function (e) {
        e.preventDefault();
        const fd = new FormData(e.target);
        const presetMap = {
          all: ["*"],
          readonly_mcp: ["mcp:invoke", "products:read", "canvas:read", "ali1688:read", "dev3d:read", "account:read"],
          canvas_products: ["mcp:invoke", "products:read", "products:write", "canvas:read", "canvas:write", "canvas:run", "account:read"],
          ali1688_ops: ["mcp:invoke", "products:read", "products:write", "ali1688:read", "ali1688:scrape", "ali1688:publish", "ali1688:traffic", "account:read"]
        };
        const preset = String(fd.get("scope_preset") || "all");
        const body = { name: fd.get("name"), scopes: presetMap[preset] || ["*"] };
        if (fd.get("max_credits") !== "") body.max_credits = Number(fd.get("max_credits"));
        const r = await authFetch(apiBase() + "/auth/api-tokens", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body)
        });
        const out = await r.json().catch(function () { return null; });
        if (!r.ok || !out || !out.ok) { showToast((out && out.error && out.error.message) || "生成失败", "error"); return; }
        const key = out.data.plaintext_key;
        const ban = document.getElementById("fc-new-tok-banner");
        ban.style.display = "block";
        ban.innerHTML = "<b>请立即复制保存（仅显示一次）：</b><br><code>" + escapeHtml(key) + "</code>";
        e.target.reset();
        const lr = await authFetch(apiBase() + "/auth/api-tokens");
        const lp = await lr.json().catch(function () { return null; });
        renderTokList(lp && lp.ok && lp.data && lp.data.tokens ? lp.data.tokens : []);
        showToast("已生成 API Key", "ok");
      };
    }

    selfModalEl.querySelectorAll("[data-selftab]").forEach(function (btn) {
      btn.onclick = function () {
        activeTab = btn.getAttribute("data-selftab") || "pwd";
        renderTabBody();
      };
    });
    renderTabBody();
  }

  /** Open the dark-slate Client API Usage Monitor modal (today / 7d / 30d with interactive SVG line chart). */
  async function openUsageDashboardModal() {
    if (selfModalEl) selfModalEl.remove();
    let range = "today";
    let category = "all";
    let chartMetric = "calls"; // calls | credits | latency
    let autoRefresh = true;
    let pollTimer = null;
    let lastData = null;

    selfModalEl = document.createElement("div");
    selfModalEl.style.cssText = "position:fixed;inset:0;z-index:99998;background:rgba(2,6,23,.78);backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;font-family:system-ui,sans-serif;";
    selfModalEl.innerHTML = "<div style='width:1060px;max-width:96vw;max-height:92vh;overflow:auto;background:#0b0f17;color:#e2e8f0;border:1px solid #1e293b;border-radius:18px;padding:22px;box-shadow:0 24px 70px rgba(0,0,0,.6);'>"
      + "<div style='display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap;margin-bottom:16px;'>"
      + "<div>"
      + "<div style='font-size:11px;letter-spacing:.08em;color:#64748b;text-transform:uppercase;'>API 监控</div>"
      + "<h3 style='margin:2px 0 4px;font-size:22px;font-weight:800;color:#f8fafc;'>API 用量总览</h3>"
      + "<div style='font-size:12px;color:#94a3b8;'>观察实时调用趋势、积分消耗与响应耗时（北京时间 UTC+8）</div>"
      + "</div>"
      + "<div style='display:flex;gap:8px;align-items:center;flex-wrap:wrap;'>"
      + "<label style='display:inline-flex;align-items:center;gap:5px;font-size:12px;color:#94a3b8;background:#131823;border:1px solid #232b3b;border-radius:8px;padding:6px 10px;cursor:pointer;'><input id='fc-usg-auto' type='checkbox' checked /> 实时刷新 (10s)</label>"
      + "<button id='fc-usg-refresh' type='button' style='background:#131823;color:#e2e8f0;border:1px solid #2c3548;border-radius:8px;padding:7px 14px;cursor:pointer;font-size:12px;font-weight:600;'>↻ 刷新数据</button>"
      + "<button id='fc-usg-close' type='button' style='background:#1e293b;color:#e2e8f0;border:1px solid #334155;border-radius:8px;padding:7px 14px;cursor:pointer;font-size:12px;font-weight:600;'>关闭</button>"
      + "</div></div>"
      + "<div style='display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;background:#111622;border:1px solid #1e293b;border-radius:12px;padding:10px 14px;margin-bottom:14px;'>"
      + "<div id='fc-usg-ranges' style='display:flex;gap:6px;flex-wrap:wrap;align-items:center;'>"
      + "<span style='font-size:12px;color:#94a3b8;margin-right:4px;'>时间范围：</span>"
      + "<button type='button' data-urange='today' style='padding:5px 12px;border-radius:8px;border:1px solid #334155;cursor:pointer;font-size:12px;font-weight:600;'>今天</button>"
      + "<button type='button' data-urange='7d' style='padding:5px 12px;border-radius:8px;border:1px solid #334155;cursor:pointer;font-size:12px;font-weight:600;'>近 7 天</button>"
      + "<button type='button' data-urange='30d' style='padding:5px 12px;border-radius:8px;border:1px solid #334155;cursor:pointer;font-size:12px;font-weight:600;'>近 30 天</button>"
      + "</div>"
      + "<div style='display:flex;gap:8px;align-items:center;flex-wrap:wrap;'>"
      + "<span style='font-size:12px;color:#94a3b8;'>调用类型：</span>"
      + "<select id='fc-usg-cat' style='background:#171e2e;color:#e2e8f0;border:1px solid #2c3548;border-radius:8px;padding:5px 10px;font-size:12px;'>"
      + "<option value='all'>全部调用</option>"
      + "<option value='image'>图像生成 (画布/工具箱)</option>"
      + "<option value='text'>文本生成 (文案/VLM)</option>"
      + "<option value='other'>工作台/1688/MCP</option>"
      + "</select>"
      + "<span id='fc-usg-sync-ts' style='font-size:11px;color:#64748b;'></span>"
      + "</div></div>"
      + "<div id='fc-usg-body'><div style='padding:40px;text-align:center;color:#94a3b8;'>正在加载后端实时监控数据…</div></div>"
      + "</div>";
    document.body.appendChild(selfModalEl);

    function closeUsageModal() {
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
      if (selfModalEl) { selfModalEl.remove(); selfModalEl = null; }
    }
    document.getElementById("fc-usg-close").onclick = closeUsageModal;
    let usageBackdropArmed = false;
    selfModalEl.onpointerdown = function (ev) { usageBackdropArmed = Boolean(ev && ev.target === selfModalEl && (ev.button === undefined || ev.button === 0)); };
    selfModalEl.onpointercancel = function () { usageBackdropArmed = false; };
    selfModalEl.onpointerup = function (ev) {
      const shouldClose = usageBackdropArmed && ev && ev.target === selfModalEl;
      usageBackdropArmed = false;
      if (shouldClose) closeUsageModal();
    };

    function formatLatency(ms) {
      const v = Math.max(0, Number(ms || 0));
      if (v >= 1000) return (v / 1000).toFixed(1) + "s";
      return Math.round(v) + "ms";
    }

    function buildLineChartHtml(series) {
      const pts = Array.isArray(series) ? series : [];
      if (!pts.length) return "<div style='padding:40px;text-align:center;color:#64748b;'>暂无趋势样本</div>";
      const W = 680, H = 228, padL = 46, padR = 18, padT = 18, padB = 30;
      const plotW = W - padL - padR, plotH = H - padT - padB;
      const getVal1 = (p) => chartMetric === "credits" ? Number(p.credits || 0) : (chartMetric === "latency" ? Number(p.avg_latency_ms || 0) : Number(p.success || 0));
      const getVal2 = (p) => chartMetric === "calls" ? Number(p.failed || 0) : 0;
      const maxRaw = Math.max(4, ...pts.map((p) => Math.max(getVal1(p), getVal2(p))));
      const stepX = pts.length > 1 ? plotW / (pts.length - 1) : 0;
      const xAt = (i) => pts.length === 1 ? padL + plotW / 2 : padL + i * stepX;
      const yAt = (v) => padT + plotH - (Math.max(0, Number(v || 0)) / maxRaw) * plotH;

      let gridHtml = "";
      for (let i = 0; i <= 4; i += 1) {
        const val = Math.round((maxRaw * i) / 4);
        const y = yAt(val).toFixed(1);
        const unitLabel = chartMetric === "latency" ? (val >= 1000 ? (val / 1000).toFixed(1) + "s" : val + "ms") : (chartMetric === "credits" ? val + "分" : val + "次");
        gridHtml += "<line x1='" + padL + "' y1='" + y + "' x2='" + (W - padR) + "' y2='" + y + "' stroke='#1e293b' stroke-dasharray='3,3' />";
        gridHtml += "<text x='" + (padL - 8) + "' y='" + (Number(y) + 4) + "' text-anchor='end' font-size='10.5' fill='#64748b'>" + unitLabel + "</text>";
      }

      const color1 = chartMetric === "credits" ? "#f59e0b" : (chartMetric === "latency" ? "#a855f7" : "#3b82f6");
      const pts1 = [], pts2 = [];
      let dotsHtml = "", xTicksHtml = "";
      const labelEvery = pts.length > 18 ? Math.ceil(pts.length / 7) : (pts.length > 8 ? Math.ceil(pts.length / 6) : 1);

      pts.forEach(function (p, i) {
        const cx = xAt(i).toFixed(1);
        const y1 = yAt(getVal1(p)).toFixed(1);
        pts1.push(cx + "," + y1);
        dotsHtml += "<circle class='fc-usg-dot' data-idx='" + i + "' cx='" + cx + "' cy='" + y1 + "' r='3.6' fill='" + color1 + "' stroke='#0b0f17' stroke-width='1.5' style='cursor:pointer;' />";
        if (chartMetric === "calls") {
          const y2 = yAt(getVal2(p)).toFixed(1);
          pts2.push(cx + "," + y2);
          dotsHtml += "<circle class='fc-usg-dot' data-idx='" + i + "' cx='" + cx + "' cy='" + y2 + "' r='" + (getVal2(p) > 0 ? "3.4" : "2") + "' fill='#ef4444' stroke='#0b0f17' stroke-width='1.2' opacity='" + (getVal2(p) > 0 ? "1" : "0.35") + "' style='cursor:pointer;' />";
        }
        if (i % labelEvery === 0 || i === pts.length - 1) {
          xTicksHtml += "<text x='" + cx + "' y='" + (H - 8) + "' text-anchor='middle' font-size='10.5' fill='#64748b'>" + escapeHtml(p.label) + "</text>";
        }
      });

      const baseY = (padT + plotH).toFixed(1);
      const areaPath = pts.length > 1
        ? ("M " + xAt(0).toFixed(1) + "," + baseY + " L " + pts1.join(" L ") + " L " + xAt(pts.length - 1).toFixed(1) + "," + baseY + " Z")
        : "";
      const poly1 = pts.length > 1 ? ("<polyline fill='none' stroke='" + color1 + "' stroke-width='2.4' stroke-linejoin='round' stroke-linecap='round' points='" + pts1.join(" ") + "' />") : "";
      const poly2 = chartMetric === "calls" && pts.length > 1 ? ("<polyline fill='none' stroke='#ef4444' stroke-width='2' stroke-linejoin='round' stroke-linecap='round' points='" + pts2.join(" ") + "' />") : "";

      return "<div style='position:relative;'>"
        + "<svg viewBox='0 0 " + W + " " + H + "' style='width:100%;height:auto;display:block;'>"
        + "<defs><linearGradient id='fcUsgArea' x1='0' y1='0' x2='0' y2='1'><stop offset='0%' stop-color='" + color1 + "' stop-opacity='0.28' /><stop offset='100%' stop-color='" + color1 + "' stop-opacity='0.01' /></linearGradient></defs>"
        + gridHtml
        + "<line x1='" + padL + "' y1='" + baseY + "' x2='" + (W - padR) + "' y2='" + baseY + "' stroke='#334155' />"
        + (areaPath ? ("<path d='" + areaPath + "' fill='url(#fcUsgArea)' />") : "")
        + poly1 + poly2 + xTicksHtml + dotsHtml
        + "</svg>"
        + "<div id='fc-usg-tip' style='display:none;position:absolute;top:10px;left:16px;background:rgba(15,23,42,.95);border:1px solid #334155;color:#f8fafc;border-radius:8px;padding:7px 10px;font-size:11.5px;pointer-events:none;box-shadow:0 8px 24px rgba(0,0,0,.4);'></div>"
        + "</div>";
    }

    function renderUsageBody(d) {
      lastData = d;
      const bodyEl = document.getElementById("fc-usg-body");
      if (!bodyEl) return;
      const sum = d.summary || {};
      const brk = sum.breakdown || {};
      const errs = sum.errors || {};
      const rate = Number(sum.success_rate !== undefined ? sum.success_rate : 100);
      const circ = 2 * Math.PI * 42;
      const dashOk = (Math.max(0, Math.min(100, rate)) / 100) * circ;
      const syncEl = document.getElementById("fc-usg-sync-ts");
      if (syncEl && d.generated_at) {
        const ms = Date.parse(d.generated_at);
        syncEl.textContent = Number.isFinite(ms) ? ("更新于 " + new Date(ms + 8 * 60 * 60 * 1000).toISOString().slice(11, 19)) : "";
      }

      const callTypeNames = { image: "图像生成", text: "AI 文本", scoring: "AI 打分", other: "工作台/同步" };
      const recentHtml = (d.recent_calls || []).slice(0, 20).map(function (c) {
        const ms = Date.parse(c.ts);
        const tStr = Number.isFinite(ms) ? new Date(ms + 8 * 60 * 60 * 1000).toISOString().slice(5, 19).replace("T", " ") : "";
        const ok = Number(c.status) < 400;
        return "<tr style='border-bottom:1px solid #1e293b;'>"
          + "<td style='padding:7px 10px;color:#94a3b8;white-space:nowrap;'>" + escapeHtml(tStr) + "</td>"
          + "<td style='padding:7px 10px;'><span style='background:#172554;color:#93c5fd;padding:2px 7px;border-radius:999px;font-size:11px;'>" + escapeHtml(callTypeNames[c.call_type] || c.call_type) + "</span></td>"
          + "<td style='padding:7px 10px;font-family:ui-monospace,Consolas,monospace;color:#e2e8f0;word-break:break-all;'>" + escapeHtml(c.method + " " + c.path) + "</td>"
          + "<td style='padding:7px 10px;white-space:nowrap;'><span style='padding:2px 7px;border-radius:999px;font-size:11px;font-weight:700;background:" + (ok ? "rgba(16,185,129,.18)" : "rgba(239,68,68,.2)") + ";color:" + (ok ? "#34d399" : "#f87171") + ";'>" + Number(c.status || 0) + "</span></td>"
          + "<td style='padding:7px 10px;color:#cbd5e1;white-space:nowrap;'>" + formatLatency(c.duration_ms) + "</td>"
          + "</tr>";
      }).join("") || "<tr><td colspan='5' style='padding:18px;text-align:center;color:#64748b;'>当前时间窗口暂无实时 API 调用记录</td></tr>";

      const rangeText = range === "today" ? "今天 · 按小时汇总" : (range === "7d" ? "近 7 天 · 按天汇总" : "近 30 天 · 按天汇总");
      const legendHtml = chartMetric === "calls"
        ? "<span style='color:#93c5fd;'>● 成功调用</span> <span style='color:#f87171;margin-left:10px;'>● 失败调用</span>"
        : (chartMetric === "credits" ? "<span style='color:#fbbf24;'>● 消耗积分</span>" : "<span style='color:#c084fc;'>● 平均耗时 (ms)</span>");

      bodyEl.innerHTML = ""
        + "<div style='display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin-bottom:14px;'>"
        + "<div style='background:#131823;border:1px solid #1e293b;border-radius:12px;padding:14px;'>"
        + "<div style='font-size:12px;color:#94a3b8;'>总调用</div>"
        + "<div style='font-size:26px;font-weight:800;color:#f8fafc;margin:4px 0;'>" + Number(sum.total_calls || 0) + "</div>"
        + "<div style='font-size:11.5px;color:#64748b;'>图像 " + Number(brk.image || 0) + " · 文本 " + Number(brk.text || 0) + " · 打分 " + Number(brk.scoring || 0) + "</div></div>"
        + "<div style='background:#131823;border:1px solid #1e293b;border-radius:12px;padding:14px;'>"
        + "<div style='font-size:12px;color:#94a3b8;'>成功率</div>"
        + "<div style='font-size:26px;font-weight:800;color:#10b981;margin:4px 0;'>" + rate.toFixed(1) + "%</div>"
        + "<div style='font-size:11.5px;color:#64748b;'>成功 " + Number(sum.success_calls || 0) + " 次 · 失败 " + Number(sum.failed_calls || 0) + " 次</div></div>"
        + "<div style='background:#131823;border:1px solid #1e293b;border-radius:12px;padding:14px;'>"
        + "<div style='font-size:12px;color:#94a3b8;'>平均响应耗时</div>"
        + "<div style='font-size:26px;font-weight:800;color:#fbbf24;margin:4px 0;'>" + formatLatency(sum.avg_latency_ms) + "</div>"
        + "<div style='font-size:11.5px;color:#64748b;'>P95 " + formatLatency(sum.p95_latency_ms) + "</div></div>"
        + "<div style='background:#131823;border:1px solid #1e293b;border-radius:12px;padding:14px;'>"
        + "<div style='font-size:12px;color:#94a3b8;'>积分消耗 / 当前结余</div>"
        + "<div style='font-size:26px;font-weight:800;color:#38bdf8;margin:4px 0;'>" + Number(sum.credits_spent || 0) + " <span style='font-size:13px;color:#94a3b8;font-weight:500;'>/ 剩 " + Number(d.balance || 0) + "</span></div>"
        + "<div style='font-size:11.5px;color:#64748b;'>失败/结算退回 +" + Number(sum.credits_refunded || 0) + " 分</div></div>"
        + "</div>"
        + "<div style='display:grid;grid-template-columns:2.1fr 1fr;gap:12px;margin-bottom:14px;'>"
        + "<div style='background:#131823;border:1px solid #1e293b;border-radius:12px;padding:14px;'>"
        + "<div style='display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px;'>"
        + "<div><div style='font-size:14px;font-weight:700;color:#f8fafc;'>调用趋势（折线图）</div><div style='font-size:11.5px;color:#64748b;'>" + rangeText + " · 北京时间</div></div>"
        + "<div id='fc-usg-metrics' style='display:flex;gap:4px;background:#0b0f17;padding:3px;border-radius:8px;border:1px solid #1e293b;'>"
        + "<button type='button' data-umetric='calls' style='padding:4px 10px;border:0;border-radius:6px;cursor:pointer;font-size:11.5px;font-weight:600;'>调用量</button>"
        + "<button type='button' data-umetric='credits' style='padding:4px 10px;border:0;border-radius:6px;cursor:pointer;font-size:11.5px;font-weight:600;'>消耗积分</button>"
        + "<button type='button' data-umetric='latency' style='padding:4px 10px;border:0;border-radius:6px;cursor:pointer;font-size:11.5px;font-weight:600;'>响应耗时</button>"
        + "</div></div>"
        + "<div style='display:flex;justify-content:space-between;align-items:center;font-size:11.5px;margin-bottom:4px;'><div>" + legendHtml + "</div><span style='color:#64748b;'>悬停折线节点查看明细</span></div>"
        + buildLineChartHtml(d.series || [])
        + "</div>"
        + "<div style='background:#131823;border:1px solid #1e293b;border-radius:12px;padding:14px;display:flex;flex-direction:column;justify-content:space-between;'>"
        + "<div><div style='font-size:14px;font-weight:700;color:#f8fafc;'>请求健康度</div><div style='font-size:11.5px;color:#64748b;margin-top:2px;'>按最终请求结果实时统计</div></div>"
        + "<div style='display:flex;align-items:center;justify-content:center;gap:18px;margin:12px 0;'>"
        + "<svg width='116' height='116' viewBox='0 0 116 116'>"
        + "<circle cx='58' cy='58' r='42' fill='none' stroke='#1e293b' stroke-width='11' />"
        + "<circle cx='58' cy='58' r='42' fill='none' stroke='#14b8a6' stroke-width='11' stroke-dasharray='" + dashOk.toFixed(1) + " " + circ.toFixed(1) + "' stroke-linecap='round' transform='rotate(-90 58 58)' />"
        + "<text x='58' y='56' text-anchor='middle' font-size='18' font-weight='800' fill='#f8fafc'>" + rate.toFixed(1) + "%</text>"
        + "<text x='58' y='74' text-anchor='middle' font-size='11' fill='#94a3b8'>成功率</text>"
        + "</svg>"
        + "<div style='font-size:12.5px;line-height:2;'>"
        + "<div><span style='color:#14b8a6;'>●</span> 成功 <b>" + Number(sum.success_calls || 0) + "</b></div>"
        + "<div><span style='color:#ef4444;'>●</span> 失败 <b>" + Number(sum.failed_calls || 0) + "</b></div>"
        + "</div></div>"
        + "<div style='display:grid;grid-template-columns:1fr 1fr;gap:8px;border-top:1px solid #1e293b;padding-top:10px;font-size:11.5px;color:#94a3b8;'>"
        + "<div style='display:flex;justify-content:space-between;'><span>限流 (429)</span><b style='color:#e2e8f0;'>" + Number(errs.rate_limit_429 || 0) + "</b></div>"
        + "<div style='display:flex;justify-content:space-between;'><span>额度不足 (402)</span><b style='color:#e2e8f0;'>" + Number(errs.quota_or_credit_402 || 0) + "</b></div>"
        + "<div style='display:flex;justify-content:space-between;'><span>鉴权异常</span><b style='color:#e2e8f0;'>" + Number(errs.auth_401_403 || 0) + "</b></div>"
        + "<div style='display:flex;justify-content:space-between;'><span>其他失败</span><b style='color:#e2e8f0;'>" + Number(errs.other_4xx_5xx || 0) + "</b></div>"
        + "</div></div></div>"
        + "<div style='background:#131823;border:1px solid #1e293b;border-radius:12px;padding:14px;'>"
        + "<div style='font-size:13px;font-weight:700;color:#f8fafc;margin-bottom:8px;'>最近实时调用明细（最新 20 条）</div>"
        + "<div style='max-height:210px;overflow:auto;border:1px solid #1e293b;border-radius:8px;'>"
        + "<table style='width:100%;border-collapse:collapse;font-size:12px;'>"
        + "<thead><tr style='background:#0f172a;text-align:left;color:#94a3b8;position:sticky;top:0;'><th style='padding:7px 10px;'>本地时间</th><th style='padding:7px 10px;'>类型</th><th style='padding:7px 10px;'>请求接口</th><th style='padding:7px 10px;'>状态</th><th style='padding:7px 10px;'>耗时</th></tr></thead>"
        + "<tbody>" + recentHtml + "</tbody></table></div></div>";

      bodyEl.querySelectorAll("[data-umetric]").forEach(function (btn) {
        const active = btn.getAttribute("data-umetric") === chartMetric;
        btn.style.background = active ? "#273248" : "transparent";
        btn.style.color = active ? "#f8fafc" : "#94a3b8";
        btn.onclick = function () {
          chartMetric = btn.getAttribute("data-umetric") || "calls";
          if (lastData) renderUsageBody(lastData);
        };
      });

      const tip = document.getElementById("fc-usg-tip");
      const pts = d.series || [];
      bodyEl.querySelectorAll(".fc-usg-dot").forEach(function (dot) {
        dot.onmouseenter = function () {
          const p = pts[Number(dot.getAttribute("data-idx"))];
          if (!p || !tip) return;
          tip.innerHTML = "<b>" + escapeHtml(p.key) + "</b> · 成功 " + Number(p.success || 0) + " / 失败 " + Number(p.failed || 0)
            + " · 耗积分 " + Number(p.credits || 0) + " · 平均耗时 " + formatLatency(p.avg_latency_ms);
          tip.style.display = "block";
        };
        dot.onmouseleave = function () { if (tip) tip.style.display = "none"; };
      });
    }

    function syncRangeButtons() {
      if (!selfModalEl) return;
      selfModalEl.querySelectorAll("[data-urange]").forEach(function (btn) {
        const active = btn.getAttribute("data-urange") === range;
        btn.style.background = active ? "#2563eb" : "#171e2e";
        btn.style.borderColor = active ? "#3b82f6" : "#2c3548";
        btn.style.color = active ? "#fff" : "#cbd5e1";
      });
    }

    async function loadUsage() {
      syncRangeButtons();
      const qs = new URLSearchParams({ range: range, category: category });
      const res = await authFetch(apiBase() + "/auth/usage?" + qs.toString(), { cache: "no-store" });
      const payload = await res.json().catch(function () { return null; });
      if (!res.ok || !payload || !payload.ok) {
        const bodyEl = document.getElementById("fc-usg-body");
        if (bodyEl) bodyEl.innerHTML = "<div style='padding:24px;color:#f87171;'>监控数据加载失败：" + escapeHtml((payload && payload.error && payload.error.message) || ("HTTP " + res.status)) + "</div>";
        return;
      }
      renderUsageBody(payload.data || {});
    }

    selfModalEl.querySelectorAll("[data-urange]").forEach(function (btn) {
      btn.onclick = function () {
        range = btn.getAttribute("data-urange") || "today";
        loadUsage();
      };
    });
    document.getElementById("fc-usg-cat").onchange = function (e) {
      category = e.target.value || "all";
      loadUsage();
    };
    document.getElementById("fc-usg-refresh").onclick = loadUsage;
    const autoCb = document.getElementById("fc-usg-auto");
    autoCb.onchange = function () {
      autoRefresh = autoCb.checked;
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
      if (autoRefresh) {
        pollTimer = setInterval(function () {
          if (selfModalEl && document.getElementById("fc-usg-body")) loadUsage().catch(function () {});
        }, 10000);
      }
    };
    pollTimer = setInterval(function () {
      if (selfModalEl && document.getElementById("fc-usg-body")) loadUsage().catch(function () {});
    }, 10000);

    await loadUsage();
  }

  function ensureLoginModalStyles() {
    if (document.getElementById("fc-login-modal-styles")) return;
    const style = document.createElement("style");
    style.id = "fc-login-modal-styles";
    style.textContent = [
      ".fc-auth-backdrop{position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;padding:20px;background:rgba(10,10,12,0.62);backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);font-family:'Inter',-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif;animation:fcAuthFade .22s ease both;}",
      ".fc-auth-card{position:relative;width:410px;max-width:100%;border-radius:24px;padding:30px 28px 26px;background:rgba(255,253,250,0.96);color:#141413;border:1px solid rgba(20,20,19,0.12);box-shadow:0 30px 80px -20px rgba(20,20,19,0.34),inset 0 1px 0 rgba(255,255,255,0.9);animation:fcAuthPop .28s cubic-bezier(.22,1,.36,1) both;}",
      "[data-theme='obsidian'] .fc-auth-card{background:rgba(20,20,25,0.94);color:#f4f3ee;border:1px solid rgba(255,255,255,0.14);box-shadow:0 32px 90px -16px rgba(0,0,0,0.78),inset 0 1px 0 rgba(255,255,255,0.08);}",
      ".fc-auth-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:18px;}",
      ".fc-auth-brand{display:flex;align-items:center;gap:12px;}",
      ".fc-auth-logo{width:38px;height:38px;border-radius:11px;overflow:hidden;flex-shrink:0;box-shadow:0 8px 20px -6px rgba(255,100,34,0.4);}",
      ".fc-auth-title{margin:0;font-size:19px;font-weight:800;letter-spacing:-0.025em;line-height:1.25;}",
      ".fc-auth-sub{margin:4px 0 0;font-size:12.5px;color:#726d65;line-height:1.45;}",
      "[data-theme='obsidian'] .fc-auth-sub{color:#9a958d;}",
      ".fc-auth-close{width:32px;height:32px;border-radius:999px;border:1px solid rgba(20,20,19,0.12);background:transparent;color:#726d65;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;transition:all .16s ease;}",
      ".fc-auth-close:hover{border-color:#141413;color:#141413;background:rgba(20,20,19,0.05);}",
      "[data-theme='obsidian'] .fc-auth-close{border-color:rgba(255,255,255,0.14);color:#9a958d;}",
      "[data-theme='obsidian'] .fc-auth-close:hover{border-color:#f4f3ee;color:#f4f3ee;background:rgba(255,255,255,0.08);}",
      ".fc-auth-tabs{display:none;gap:4px;padding:4px;border-radius:999px;background:#efece5;border:1px solid rgba(20,20,19,0.08);margin-bottom:16px;}",
      "[data-theme='obsidian'] .fc-auth-tabs{background:#1b1b22;border-color:rgba(255,255,255,0.09);}",
      ".fc-auth-tab{flex:1;padding:7px 12px;border-radius:999px;border:0;background:transparent;color:#726d65;cursor:pointer;font-size:12.5px;font-weight:650;transition:all .18s ease;}",
      ".fc-auth-tab.is-active{background:#141413;color:#ffffff;box-shadow:0 4px 12px rgba(0,0,0,0.14);}",
      "[data-theme='obsidian'] .fc-auth-tab{color:#9a958d;}",
      "[data-theme='obsidian'] .fc-auth-tab.is-active{background:#ff783b;color:#ffffff;}",
      ".fc-auth-field{margin-bottom:13px;}",
      ".fc-auth-lbl{display:block;font-size:12px;font-weight:650;color:#4a4640;margin-bottom:6px;}",
      "[data-theme='obsidian'] .fc-auth-lbl{color:#c9c4bc;}",
      ".fc-auth-input{width:100%;box-sizing:border-box;padding:11px 13px;border-radius:12px;border:1px solid rgba(20,20,19,0.15);background:#f6f4ef;color:#141413;font-size:14px;outline:none;transition:border-color .16s ease,box-shadow .16s ease,background-color .16s ease;}",
      ".fc-auth-input:focus{border-color:#ff6422;background:#ffffff;box-shadow:0 0 0 3px rgba(255,100,34,0.16);}",
      "[data-theme='obsidian'] .fc-auth-input{border-color:rgba(255,255,255,0.14);background:#0c0c10;color:#f4f3ee;}",
      "[data-theme='obsidian'] .fc-auth-input:focus{border-color:#ff783b;background:#121218;box-shadow:0 0 0 3px rgba(255,120,59,0.2);}",
      ".fc-auth-err{min-height:18px;font-size:12px;font-weight:550;color:#e11d48;margin:2px 0 12px;}",
      "[data-theme='obsidian'] .fc-auth-err{color:#fb7185;}",
      ".fc-auth-submit{width:100%;height:44px;border:0;border-radius:999px;background:linear-gradient(135deg,#ff6422 0%,#e9502d 100%);color:#ffffff;font-weight:700;font-size:14px;letter-spacing:0.01em;cursor:pointer;box-shadow:0 12px 26px -10px rgba(255,100,34,0.6),0 0 0 1px rgba(255,255,255,0.15) inset;transition:transform .15s ease,filter .18s ease,box-shadow .18s ease;}",
      ".fc-auth-submit:hover{filter:brightness(1.06);box-shadow:0 16px 32px -10px rgba(255,100,34,0.72);transform:translateY(-1px);}",
      ".fc-auth-submit:active{transform:scale(0.985);}",
      ".fc-auth-foot{margin-top:14px;padding-top:12px;border-top:1px solid rgba(20,20,19,0.08);font-size:11.5px;color:#8a857c;text-align:center;}",
      "[data-theme='obsidian'] .fc-auth-foot{border-top-color:rgba(255,255,255,0.08);color:#7f7a72;}",
      "@keyframes fcAuthFade{from{opacity:0}to{opacity:1}}",
      "@keyframes fcAuthPop{from{opacity:0;transform:translateY(10px) scale(.97)}to{opacity:1;transform:translateY(0) scale(1)}}"
    ].join("");
    document.head.appendChild(style);
  }

  function openLoginModal(initialError, options) {
    const modalOpts = options && typeof options === "object" ? options : {};
    const dismissible = Boolean(modalOpts.dismissible);
    return new Promise(function (resolve) {
      ensureLoginModalStyles();
      if (authModalEl) authModalEl.remove();
      authModalEl = document.createElement("div");
      authModalEl.className = "fc-auth-backdrop";
      authModalEl.setAttribute("role", "dialog");
      authModalEl.setAttribute("aria-modal", "true");
      authModalEl.setAttribute("aria-labelledby", "fc-auth-title");
      let isRegisterMode = false;
      const closeBtnHtml = dismissible
        ? "<button id='fc-login-close' class='fc-auth-close' type='button' aria-label='返回首页'><svg width='15' height='15' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='2.2'><path d='M18 6 6 18M6 6l12 12'/></svg></button>"
        : "";
      const brandSvg = "<svg viewBox='0 0 64 64' fill='none' style='width:100%;height:100%;display:block;'><rect width='64' height='64' rx='16' fill='#141413'/><path d='M44.5 23.2a19.5 8.5 -26 1 1 -8.5 -5.8' stroke='#ff783b' stroke-width='3.2' stroke-linecap='round' fill='none'/><path d='M29.8 14.5C31.2 25.2 35.8 29.8 46.5 31.2C35.8 32.6 31.2 37.2 29.8 47.9C28.4 37.2 23.8 32.6 13.1 31.2C23.8 29.8 28.4 25.2 29.8 14.5Z' fill='#fffdfb'/><path d='M46.8 12.2C47.4 16.4 49.1 18.1 53.3 18.7C49.1 19.3 47.4 21 46.8 25.2C46.2 21 44.5 19.3 40.3 18.7C44.5 18.1 46.2 16.4 46.8 12.2Z' fill='#e9f968'/></svg>";
      authModalEl.innerHTML = ""
        + "<form id='fc-login-form' class='fc-auth-card'>"
        + "<div class='fc-auth-head'>"
        + "<div class='fc-auth-brand'>"
        + "<span class='fc-auth-logo' aria-hidden='true'>" + brandSvg + "</span>"
        + "<div><h2 id='fc-auth-title' class='fc-auth-title'>登录星绘空间</h2>"
        + "<p id='fc-auth-sub' class='fc-auth-sub'>输入工作台账号与密码，立即进入选品与创作空间</p></div>"
        + "</div>"
        + closeBtnHtml
        + "</div>"
        + "<div id='fc-auth-mode-tabs' class='fc-auth-tabs'>"
        + "<button id='fc-tab-login' class='fc-auth-tab is-active' type='button'>账号登录</button>"
        + "<button id='fc-tab-reg' class='fc-auth-tab' type='button'>自助注册</button>"
        + "</div>"
        + "<div class='fc-auth-field'>"
        + "<label class='fc-auth-lbl' for='fc-login-user'>账号</label>"
        + "<input id='fc-login-user' class='fc-auth-input' required autocomplete='username' placeholder='请输入工作台账号' />"
        + "</div>"
        + "<div class='fc-auth-field'>"
        + "<label class='fc-auth-lbl' for='fc-login-pass'>密码</label>"
        + "<input id='fc-login-pass' class='fc-auth-input' type='password' required autocomplete='current-password' placeholder='请输入登录密码' />"
        + "</div>"
        + "<div id='fc-reg-contact-wrap' class='fc-auth-field' style='display:none;'>"
        + "<label class='fc-auth-lbl' for='fc-reg-contact'>联系方式（可选）</label>"
        + "<input id='fc-reg-contact' class='fc-auth-input' type='text' placeholder='微信 / 手机号 / 邮箱' />"
        + "</div>"
        + "<div id='fc-login-err' class='fc-auth-err'>" + escapeHtml(initialError || "") + "</div>"
        + "<button id='fc-auth-submit' class='fc-auth-submit' type='submit'>登录工作台</button>"
        + "<div class='fc-auth-foot'>主账号共享积分池统一结算 · 多租户数据隔离</div>"
        + "</form>";
      document.body.appendChild(authModalEl);
      let onModalKeyDown = null;
      const cleanupModalListeners = function () {
        if (onModalKeyDown) {
          document.removeEventListener("keydown", onModalKeyDown);
          onModalKeyDown = null;
        }
      };
      if (dismissible) {
        const closeModal = function () {
          cleanupModalListeners();
          if (authModalEl) {
            authModalEl.remove();
            authModalEl = null;
          }
          resolve(null);
        };
        onModalKeyDown = function (ev) {
          if (ev.key === "Escape") closeModal();
        };
        document.addEventListener("keydown", onModalKeyDown);
        const closeBtn = document.getElementById("fc-login-close");
        if (closeBtn) closeBtn.onclick = closeModal;
        authModalEl.addEventListener("click", function (ev) {
          if (ev.target === authModalEl) closeModal();
        });
      }

      function syncAuthMode() {
        document.getElementById("fc-tab-login").classList.toggle("is-active", !isRegisterMode);
        document.getElementById("fc-tab-reg").classList.toggle("is-active", isRegisterMode);
        document.getElementById("fc-reg-contact-wrap").style.display = isRegisterMode ? "block" : "none";
        document.getElementById("fc-auth-title").textContent = isRegisterMode ? "注册星绘空间新账号" : "登录星绘空间";
        document.getElementById("fc-auth-submit").textContent = isRegisterMode ? "立即注册并登录" : "登录工作台";
      }

      rawFetch(apiBase() + "/auth/public-config").then(function (r) { return r.json(); }).then(function (p) {
        const d = p && p.ok && p.data ? p.data : null;
        if (d && d.registration_enabled) {
          document.getElementById("fc-auth-mode-tabs").style.display = "flex";
          document.getElementById("fc-auth-sub").textContent = "开放试用注册（赠 " + Number(d.initial_credits || 0) + " 积分 · " + Number(d.valid_days || 7) + " 天）";
          document.getElementById("fc-tab-login").onclick = function () { isRegisterMode = false; syncAuthMode(); };
          document.getElementById("fc-tab-reg").onclick = function () { isRegisterMode = true; syncAuthMode(); };
        }
      }).catch(function () {});

      const form = document.getElementById("fc-login-form");
      form.onsubmit = async function (e) {
        e.preventDefault();
        const errEl = document.getElementById("fc-login-err");
        errEl.textContent = "";
        const username = document.getElementById("fc-login-user").value.trim();
        const password = document.getElementById("fc-login-pass").value;
        const contact = document.getElementById("fc-reg-contact") ? document.getElementById("fc-reg-contact").value.trim() : "";
        try {
          const endpoint = isRegisterMode ? "/auth/register" : "/auth/login";
          const res = await rawFetch(apiBase() + endpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              username: username,
              password: password,
              contact: contact,
              device_fingerprint: getDeviceFingerprint(),
              device_name: navigator.platform || "Web 工作台",
              client_type: "web"
            })
          });
          const payload = await res.json().catch(function () { return null; });
          if (!res.ok || !payload || !payload.ok) {
            throw new Error((payload && payload.error && payload.error.message) || (isRegisterMode ? "注册失败" : "登录失败"));
          }
          writeSession(payload.data, { bumpGeneration: true });
          currentProfile = payload.data;
          notifyProfileUpdated();
          cleanupModalListeners();
          authModalEl.remove();
          authModalEl = null;
          renderTopBar();
          resolve(currentProfile);
        } catch (err) {
          errEl.textContent = err.message || "请求失败";
        }
      };
    });
  }

  async function fetchMe() {
    const sess = readSession();
    if (!sess || !sess.access_token) throw new Error("AUTH_REQUIRED");
    const expectedGen = Number(sess.sessionGeneration !== undefined ? sess.sessionGeneration : sessionGeneration);
    const expectedKey = readJwtIdentityKey(sess.access_token);
    const res = await authFetch(apiBase() + "/auth/me", { cache: "no-store" });
    const payload = await res.json().catch(function () { return null; });
    if (!res.ok || !payload || !payload.ok) {
      throw new Error((payload && payload.error && payload.error.message) || "登录态失效");
    }
    const latest = readSession();
    const latestGen = latest && latest.sessionGeneration !== undefined ? Number(latest.sessionGeneration) : sessionGeneration;
    const latestKey = latest ? readJwtIdentityKey(latest.access_token) : "";
    const payloadUser = payload.data && payload.data.user
      ? (String(payload.data.user.tenant_id ?? "") + ":" + String(payload.data.user.id ?? ""))
      : "";
    if (!latest || !latest.access_token || latestGen !== expectedGen
      || (expectedKey && latestKey && expectedKey !== latestKey)
      || (payloadUser && latestKey && payloadUser !== latestKey)) {
      const changedErr = new Error("登录会话已切换，请使用新账号重试。");
      changedErr.status = changedErr.statusCode = 409;
      changedErr.code = "CLIENT_SESSION_CHANGED";
      throw changedErr;
    }
    currentProfile = payload.data;
    notifyProfileUpdated();
    renderTopBar();
    return currentProfile;
  }

  async function refreshProfile() {
    try {
      return await fetchMe();
    } catch (_) {
      return currentProfile;
    }
  }

  function getProfile() {
    return currentProfile;
  }

  async function tryRestoreSession() {
    try {
      return await fetchMe();
    } catch (_) {
      return null;
    }
  }

  async function ensureAuthenticated() {
    const profile = await tryRestoreSession();
    if (profile) return profile;
    return openLoginModal("");
  }

  async function logout() {
    const sess = readSession();
    const headers = { "Content-Type": "application/json" };
    if (sess && sess.access_token) headers.Authorization = "Bearer " + sess.access_token;
    await rawFetch(apiBase() + "/auth/logout", { method: "POST", headers: headers,
      body: JSON.stringify({ refresh_token: sess && sess.refresh_token }) }).catch(function () {});
    writeSession(null, { bumpGeneration: true }); currentProfile = null;
    global.location.reload();
  }

  global.FashionClipAuth = {
    logout: logout,
    fetch: authFetch,
    getDeviceFingerprint: getDeviceFingerprint,
    readSession: readSession,
    tryRestoreSession: tryRestoreSession,
    ensureAuthenticated: ensureAuthenticated,
    fetchMe: fetchMe,
    refreshProfile: refreshProfile,
    getProfile: getProfile,
    estimateCredits: estimateCredits,
    openBillingModal: function (opts) { return openBillingModal(opts); },
    openUsageDashboardModal: openUsageDashboardModal,
    openUserGroupModal: openUserGroupModal,
    openSelfAccountModal: openSelfAccountModal,
    connectTicketSse: connectTicketSse,
    openLoginModal: openLoginModal,
    showToast: showToast
  };
})(window);
