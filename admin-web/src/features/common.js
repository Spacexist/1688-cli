/** Shared HTTP client, session persistence, escaping, live stream lifecycle & drawer/modal helpers. */
export function registerCommonFeatures(adminContext) {
  const s = adminContext.state;
  const http = globalThis.FashionClipHttp;

  function esc(val) {
    return String(val === undefined || val === null ? "" : val)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fmtNum(val, fallback) {
    const n = Number(val);
    return Number.isFinite(n) ? n.toLocaleString("zh-CN") : (fallback !== undefined ? fallback : "—");
  }

  function fmtMb(mb) {
    const n = Number(mb);
    if (!Number.isFinite(n)) return "—";
    if (n >= 1024) return (n / 1024).toFixed(2) + " GB";
    return n.toFixed(1) + " MB";
  }

  function fmtTime(iso) {
    if (!iso) return "—";
    const ms = Date.parse(String(iso));
    if (!Number.isFinite(ms)) return String(iso);
    const d = new Date(ms);
    const pad = (x) => String(x).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function resolveAccountClass(u) {
    const c = String((u && (u.account_class || u.class)) || "").trim().toLowerCase();
    if (c === "admin" || c === "main" || c === "sub") return c;
    if (u && (u.role === "admin" || u.account_type === "admin")) return "admin";
    if (u && (u.parent_user_id || u.parent_tenant_id || u.role === "member" || u.account_type === "sub")) return "sub";
    return "main";
  }

  function renderAccountClassBadge(u) {
    const cls = resolveAccountClass(u);
    if (cls === "admin") return '<span class="sx-pill red">ADMIN 管理员</span>';
    if (cls === "sub") return '<span class="sx-pill cyan">SUB 子账号</span>';
    return '<span class="sx-pill purple">MAIN 主账号</span>';
  }

  function toast(msg, ok) {
    const wrap = document.getElementById("sxToasts");
    if (!wrap) return;
    const node = document.createElement("div");
    node.className = "sx-toast " + (ok === false ? "err" : "ok");
    node.innerHTML = `<span class="sx-dot ${ok === false ? "off" : ""}"></span><span>${esc(msg)}</span>`;
    wrap.appendChild(node);
    setTimeout(() => { node.remove(); }, 3400);
  }

  function getDeviceFingerprint() {
    let id = localStorage.getItem(s.DEVICE_KEY);
    if (!id || id.length < 8) {
      id = "sxadmin-" + Math.random().toString(36).slice(2, 10) + "-" + Date.now().toString(36);
      localStorage.setItem(s.DEVICE_KEY, id);
    }
    return id;
  }

  function readSession() {
    try {
      const p = JSON.parse(localStorage.getItem(s.STORAGE_KEY) || "null");
      s.adminSession = p && p.access_token ? p : null;
    } catch (_) {
      s.adminSession = null;
    }
    return s.adminSession;
  }

  function writeSession(data) {
    if (!data || !data.access_token) {
      s.adminSession = null;
      localStorage.removeItem(s.STORAGE_KEY);
      return;
    }
    s.adminSession = {
      access_token: data.access_token,
      refresh_token: data.refresh_token || "",
      user: data.user || (s.adminSession && s.adminSession.user) || null
    };
    localStorage.setItem(s.STORAGE_KEY, JSON.stringify(s.adminSession));
  }

  async function refreshAdminSession() {
    if (s.refreshPromise) return s.refreshPromise;
    if (!s.adminSession || !s.adminSession.refresh_token) throw new Error("AUTH_REQUIRED");
    s.refreshPromise = s.fetch(s.API_PREFIX + "/auth/refresh", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Device-Fingerprint": getDeviceFingerprint()
      },
      body: JSON.stringify({
        refresh_token: s.adminSession.refresh_token,
        device_fingerprint: getDeviceFingerprint()
      })
    }).then(async (resp) => {
      const payload = await resp.json().catch(() => null);
      if (!resp.ok || !payload || !payload.ok || !payload.data) {
        writeSession(null);
        throw new Error((payload && payload.error && payload.error.message) || "会话过期，请重新登录。");
      }
      writeSession(payload.data);
      return s.adminSession;
    }).finally(() => {
      s.refreshPromise = null;
    });
    return s.refreshPromise;
  }

  let authFetchFn = null;
  function getAuthFetch() {
    if (!authFetchFn) {
      authFetchFn = http.createAuthenticatedFetch({
        fetch: (...args) => s.fetch(...args),
        getSession: () => s.adminSession || readSession(),
        headers: () => ({ "X-Device-Fingerprint": getDeviceFingerprint() }),
        refresh: () => refreshAdminSession(),
        onRefreshError: () => {
          cleanupLiveResources();
          showLogin("管理员会话已过期，请重新登录。");
        }
      });
    }
    return authFetchFn;
  }

  async function adminApi(pathname, options) {
    const opts = Object.assign({}, options || {});
    const isFormOrBin = opts.body && (typeof opts.body !== "string" || opts.rawBody);
    const headers = new Headers(opts.headers || {});
    if (opts.body && !isFormOrBin && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    const resp = await getAuthFetch()(s.API_PREFIX + pathname, Object.assign({}, opts, { headers }));
    if (resp.status === 401) {
      writeSession(null);
      cleanupLiveResources();
      showLogin("管理员认证已失效，请重新登录。");
      throw new Error("AUTH_REQUIRED");
    }
    return http.readJsonResponse(resp, { envelope: true });
  }

  async function adminApiDownload(pathname, fallbackFilename) {
    const resp = await getAuthFetch()(s.API_PREFIX + pathname, { method: "GET" });
    if (!resp.ok) {
      const payload = await resp.json().catch(() => null);
      throw new Error((payload && payload.error && payload.error.message) || ("下载失败 HTTP " + resp.status));
    }
    const blob = await resp.blob();
    const disp = resp.headers.get("content-disposition") || "";
    const match = disp.match(/filename=([^;]+)/i);
    const filename = (match && match[1] ? match[1].replace(/["']/g, "").trim() : fallbackFilename) || "download.dat";
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  function registerTimer(timerId) {
    if (timerId) s.liveTimers.add(timerId);
    return timerId;
  }

  function unregisterTimer(timerId) {
    if (timerId) {
      clearInterval(timerId);
      clearTimeout(timerId);
      s.liveTimers.delete(timerId);
    }
  }

  function openAdminEventStream(pathname, channel, initialTicket, after) {
    let firstTicket = initialTicket;
    const sse = http.createTicketSse({
      async requestTicket() {
        if (firstTicket) {
          const t = firstTicket;
          firstTicket = null;
          return t;
        }
        const out = await adminApi("/events/ticket", {
          method: "POST",
          body: JSON.stringify({ channel })
        });
        return out.ticket;
      },
      url(ticket) {
        const lastId = after ? after() : 0;
        return s.API_PREFIX + pathname + "?ticket=" + encodeURIComponent(ticket) + (lastId > 0 ? "&after=" + lastId : "");
      }
    });
    s.liveStreams.add(sse);
    return {
      sse,
      close() {
        s.liveStreams.delete(sse);
        sse.close();
      }
    };
  }

  function cleanupLiveResources(options) {
    const keepHeartbeat = Boolean(options && options.keepHeartbeat);
    for (const stream of Array.from(s.liveStreams)) {
      try { stream.close(); } catch (_) {}
      s.liveStreams.delete(stream);
    }
    for (const id of Array.from(s.liveTimers)) {
      if (keepHeartbeat && id === s.heartbeatTimer) continue;
      clearInterval(id);
      clearTimeout(id);
      s.liveTimers.delete(id);
      if (id === s.heartbeatTimer) s.heartbeatTimer = null;
    }
  }

  function showLogin(errorText) {
    const loginEl = document.getElementById("sxLoginScreen");
    const appEl = document.getElementById("sxAppShell");
    const errEl = document.getElementById("sxLoginError");
    if (appEl) appEl.classList.add("hidden");
    if (loginEl) loginEl.classList.remove("hidden");
    if (errEl) {
      if (errorText) {
        errEl.textContent = String(errorText);
        errEl.classList.remove("hidden");
      } else {
        errEl.classList.add("hidden");
      }
    }
  }

  function showShell() {
    const loginEl = document.getElementById("sxLoginScreen");
    const appEl = document.getElementById("sxAppShell");
    if (loginEl) loginEl.classList.add("hidden");
    if (appEl) appEl.classList.remove("hidden");
    const nameEl = document.getElementById("sxAdminName");
    const avatarEl = document.getElementById("sxAdminAvatar");
    const uname = s.adminSession && s.adminSession.user && s.adminSession.user.username ? String(s.adminSession.user.username) : "admin";
    if (nameEl) nameEl.textContent = uname;
    if (avatarEl) avatarEl.textContent = uname.slice(0, 1).toUpperCase();
  }

  function openModal(title, subtitle, bodyHtml) {
    const mask = document.getElementById("sxModalMask");
    const titleEl = document.getElementById("sxModalTitle");
    const subEl = document.getElementById("sxModalSub");
    const bodyEl = document.getElementById("sxModalBody");
    if (titleEl) titleEl.textContent = title || "操作";
    if (subEl) subEl.textContent = subtitle || "";
    if (bodyEl) bodyEl.innerHTML = bodyHtml || "";
    if (mask) mask.classList.add("open");
  }

  function closeModal() {
    const mask = document.getElementById("sxModalMask");
    if (mask) mask.classList.remove("open");
  }

  function openDrawer(title, subtitle, bodyHtml) {
    const mask = document.getElementById("sxDrawerMask");
    const titleEl = document.getElementById("sxDrawerTitle");
    const subEl = document.getElementById("sxDrawerSub");
    const bodyEl = document.getElementById("sxDrawerBody");
    if (titleEl) titleEl.textContent = title || "详情";
    if (subEl) subEl.textContent = subtitle || "";
    if (bodyEl) bodyEl.innerHTML = bodyHtml || "";
    if (mask) mask.classList.add("open");
  }

  function closeDrawer() {
    const mask = document.getElementById("sxDrawerMask");
    if (mask) mask.classList.remove("open");
    s.drawerUserId = null;
  }

  return {
    esc,
    fmtNum,
    fmtMb,
    fmtTime,
    resolveAccountClass,
    renderAccountClassBadge,
    toast,
    getDeviceFingerprint,
    readSession,
    writeSession,
    refreshAdminSession,
    adminApi,
    adminApiDownload,
    registerTimer,
    unregisterTimer,
    openAdminEventStream,
    cleanupLiveResources,
    showLogin,
    showShell,
    openModal,
    closeModal,
    openDrawer,
    closeDrawer
  };
}
