/** Gateway traffic analytics, account-centric API call logs, full req/resp inspection, IP blocklist, lock policy, audit & live SSE console. */
export function registerSecurityFeatures(adminContext) {
  const s = adminContext.state;
  const {
    esc,
    fmtNum,
    fmtTime,
    adminApi,
    adminApiDownload,
    openAdminEventStream,
    openDrawer,
    toast
  } = adminContext.actions;

  let logsSseHandle = null;
  let lastLogEventId = 0;

  function formatBytesShort(bytes) {
    const n = Number(bytes || 0);
    if (!Number.isFinite(n) || n <= 0) return "0 B";
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
    return (n / (1024 * 1024)).toFixed(2) + " MB";
  }

  function renderMethodPill(method) {
    const m = String(method || "GET").trim().toUpperCase();
    const cls = m === "DELETE" ? "red" : (m === "POST" ? "purple" : (m === "PUT" || m === "PATCH" ? "amber" : "cyan"));
    return `<span class="sx-pill ${cls}" style="font-size:10px;font-family:var(--mono);">${esc(m)}</span>`;
  }

  function formatRouteGroupLabel(g) {
    const map = {
      canvas: "自由画布",
      ali1688: "1688 矩阵",
      dev3d: "3D 开发台",
      mcp: "MCP 助手",
      toolbox: "AI 批量出图/文案",
      image_edit: "AI 单图生成",
      workbench: "商品档案",
      client_auth: "客户账号与登录",
      cache_asset: "图片读取缓存",
      spacexist_admin: "管理后台",
      spacexist_auth: "后台登录",
      api_other: "其他业务接口",
      static_asset: "静态资源",
      web_or_scan: "网页/扫描"
    };
    return map[String(g || "")] || String(g || "其他");
  }

  function summarizeTrafficEvent(ev) {
    if (ev && ev.summary) return String(ev.summary);
    const p = String((ev && (ev.path || ev.url)) || "").split("?")[0];
    const m = String((ev && ev.method) || "GET").toUpperCase();
    if (p.indexOf("/api/v1/spacexist/overview") === 0) return "查询后台总览统计";
    if (p.indexOf("/api/v1/spacexist/endpoints") === 0) return m === "GET" ? "查询上游生图接口配置" : "更新上游生图接口配置";
    if (p.indexOf("/api/v1/spacexist/channels") === 0) return "查询/维护上游 AI 渠道";
    if (p.indexOf("/api/v1/spacexist/users") === 0) return m === "DELETE" ? "后台删除账号" : (m === "POST" ? "后台开通新账号" : "查询客户账号总库");
    if (p.indexOf("/api/v1/spacexist/security/blocklist") === 0) return m === "GET" ? "查询 IP 黑名单" : "维护 IP 黑名单";
    if (p.indexOf("/api/v1/spacexist/security/policy") === 0) return m === "GET" ? "查询主动防御策略" : "保存主动防御策略";
    if (p.indexOf("/api/v1/spacexist/traffic-logs") === 0) return "查询全站 API 调用日志";
    if (p.indexOf("/api/v1/spacexist/image-tasks") === 0) return "查询在途与历史生图任务";
    if (p.indexOf("/api/v1/spacexist/billing") === 0) return "查询全站积分账单";
    if (p.indexOf("/api/v1/images/direct-tasks") === 0) return "提交 AI 单图精修 / 局部重绘";
    if (p.indexOf("/api/v1/images/edits") === 0) return "AI 单图编辑生成";
    if (p.indexOf("/api/v1/canvas/") === 0) return "自由画布管理与生成";
    if (p.indexOf("/api/v1/ali1688/") === 0) return "1688 店铺采集/铺货/流量服务";
    if (p.indexOf("/api/v1/dev3d/") === 0) return "3D 开发台资源与配置";
    if (p.indexOf("/mcp") === 0 || p.indexOf("/api/v1/mcp") === 0) return "MCP Agent 工具协议调用";
    if (p === "/api/v1/toolbox/batches/status") return "批量轮询 AI 生图进度";
    if (p.indexOf("/api/v1/toolbox/batches") === 0) return m === "POST" ? "提交 AI 生图/精修任务" : "查询 AI 生图任务状态";
    if (p.indexOf("/api/v1/toolbox") === 0) return "AI 套图/文案/合规工具调用";
    if (p.indexOf("/api/v1/billing") === 0) return "查询积分余额与消费账单";
    if (p.indexOf("/api/v1/cache/") === 0) return m === "GET" ? "读取本地缓存参考图" : "上传/缓存商品参考图";
    if (p.indexOf("/api/v1/workbench") === 0) return "拉取工作台商品队列";
    if (p.indexOf("/api/v1/products") === 0) return "工作台商品采集或编辑保存";
    if (p.indexOf("/api/v1/sub-accounts") === 0) return "团队子账号管理操作";
    if (p.indexOf("/api/v1/auth") === 0) return "账号登录/会话与权限检查";
    if (p.indexOf("/spacexist/") === 0) return "加载管理后台页面脚本/样式";
    return formatRouteGroupLabel(ev && ev.route_group);
  }

  function hasPayloadData(obj) {
    if (!obj || typeof obj !== "object") return false;
    return Array.isArray(obj) ? obj.length > 0 : Object.keys(obj).length > 0;
  }

  function renderReqRespBlock(reqObj, respObj, metaObj, chain) {
    const reqText = JSON.stringify(hasPayloadData(reqObj) ? reqObj : { note: "暂无请求报文（历史记录或服务重启前的请求）" }, null, 2);
    const respText = JSON.stringify(hasPayloadData(respObj) ? respObj : { note: "暂无响应报文（历史记录或未捕获响应）" }, null, 2);
    const chainHtml = Array.isArray(chain) && chain.length > 1
      ? `
        <div class="sx-card" style="margin-top:12px;">
          <div class="sx-card-head"><div><h3>请求全链路时序 (${chain.length} 步)</h3><p>同一 request_id 在网关内部的流转步骤</p></div></div>
          <div class="sx-table-wrap"><table class="sx-table">
            <thead><tr><th>时间</th><th>方向</th><th>事件标签</th><th>状态 / 耗时</th></tr></thead>
            <tbody>${chain.map((step) => `
              <tr>
                <td class="mono">${esc(String(step.time || "").slice(11) || "—")}</td>
                <td><span class="sx-pill">${esc(step.direction || step.flow_label || "INFO")}</span></td>
                <td class="mono" style="word-break:break-all;">${esc(step.label || "")}</td>
                <td class="mono">${step.status ? step.status : "—"}${step.duration_ms != null ? ` · ${step.duration_ms}ms` : ""}</td>
              </tr>`).join("")}
            </tbody>
          </table></div>
        </div>`
      : "";
    const metaHtml = hasPayloadData(metaObj)
      ? `
        <div class="sx-card" style="margin-top:12px;">
          <div class="sx-card-head"><div><h3>附加元数据 (Meta)</h3></div></div>
          <pre class="sx-term" style="max-height:180px;">${esc(JSON.stringify(metaObj, null, 2))}</pre>
        </div>`
      : "";
    return `
      <div class="sx-grid sx-g2">
        <div class="sx-card">
          <div class="sx-card-head"><div><h3>完整请求 (Request)</h3><p>URL / Query / Headers / Body（敏感密钥已脱敏）</p></div></div>
          <pre class="sx-term" style="max-height:360px;">${esc(reqText)}</pre>
        </div>
        <div class="sx-card">
          <div class="sx-card-head"><div><h3>完整响应 (Response)</h3><p>Status / 耗时 / 响应正文</p></div></div>
          <pre class="sx-term" style="max-height:360px;">${esc(respText)}</pre>
        </div>
      </div>
      ${metaHtml}
      ${chainHtml}`;
  }

  function getBjDateStr(offsetDays) {
    const ms = Date.now() + 8 * 3600000 + Number(offsetDays || 0) * 86400000;
    return new Date(ms).toISOString().slice(0, 10);
  }

  function fmtAxisNum(val) {
    const n = Number(val || 0);
    if (!Number.isFinite(n)) return "0";
    if (n >= 10000) return (n / 10000).toFixed(1).replace(/\.0$/, "") + "w";
    if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, "") + "k";
    return String(Math.round(n));
  }

  function buildTrafficQueryString(filtersOverride) {
    const tf = filtersOverride || s.trafficFilters || {};
    const qs = new URLSearchParams();
    qs.set("page", String(Math.max(1, Number(tf.page || 1))));
    qs.set("limit", String(Math.max(10, Math.min(200, Number(tf.limit || 50)))));
    if (tf.start_at || tf.end_at) {
      if (tf.start_at) qs.set("start_at", String(tf.start_at));
      if (tf.end_at) qs.set("end_at", String(tf.end_at));
      qs.set("minutes", "0");
    } else if (tf.date_from || tf.date_to) {
      if (tf.date_from) qs.set("date_from", String(tf.date_from));
      if (tf.date_to) qs.set("date_to", String(tf.date_to));
      qs.set("minutes", "0");
    } else if (tf.date) {
      qs.set("date", String(tf.date));
      qs.set("minutes", "0");
    } else {
      qs.set("minutes", String(tf.minutes !== undefined && tf.minutes !== "" ? tf.minutes : "120"));
    }
    if (tf.username) qs.set("username", String(tf.username));
    if (tf.route_group) qs.set("route_group", String(tf.route_group));
    if (tf.status) qs.set("status", String(tf.status));
    if (tf.flag) qs.set("flag", String(tf.flag));
    if (tf.ip) qs.set("ip", String(tf.ip));
    if (tf.q) qs.set("q", String(tf.q));
    if (tf.only_suspicious) qs.set("only_suspicious", "1");
    if (tf.only_core !== false) qs.set("only_core", "1");
    return qs.toString();
  }

  async function loadSecurityData() {
    const sub = s.subTabs.security || "traffic";
    if (sub === "traffic" || sub === "blocklist" || sub === "policy") {
      stopLogsSse();
      const [tRes, blkRes, polRes, apiRes] = await Promise.all([
        adminApi("/traffic-logs?" + buildTrafficQueryString()),
        adminApi("/security/blocklist"),
        adminApi("/security/policy"), adminApi("/api-policy")
      ]);
      s.trafficData = tRes || {};
      s.apiPolicyData = apiRes || {};
      s.securityBlocklist = Array.isArray(blkRes.blocked_ips) ? blkRes.blocked_ips : (Array.isArray(blkRes) ? blkRes : []);
      s.securityPolicyData = (polRes && polRes.policy) || polRes || {};
      if (polRes && polRes.defaults) s.securityPolicyDefaults = polRes.defaults;
      if (polRes && Array.isArray(polRes.flag_options)) s.securityPolicyFlagOptions = polRes.flag_options;
    } else if (sub === "audit") {
      stopLogsSse();
      const af = s.auditFilters || { username: "", q: "", date_from: "", date_to: "" };
      const qs = new URLSearchParams({ limit: "80" });
      if (af.q) qs.set("q", String(af.q));
      if (af.username) qs.set("username", String(af.username));
      if (af.date_from) qs.set("date_from", String(af.date_from));
      if (af.date_to) qs.set("date_to", String(af.date_to));
      s.auditData = await adminApi("/audit-logs?" + qs.toString());
    } else if (sub === "logs") {
      if (s.liveLogMode === "history") {
        stopLogsSse();
        const [histRes, cfgRes] = await Promise.all([
          adminApi("/traffic-logs?" + buildTrafficQueryString(s.liveHistoryFilters)),
          s.serverConfigData ? Promise.resolve(s.serverConfigData) : adminApi("/server-config").catch(() => null)
        ]);
        s.liveHistoryData = histRes || {};
        if (cfgRes) s.serverConfigData = cfgRes;
      } else {
        const [logsRes, cfgRes] = await Promise.all([
          adminApi("/logs"),
          adminApi("/server-config").catch(() => null)
        ]);
        s.logsSnapshot = logsRes || { logs: [] };
        const logsArr = Array.isArray(s.logsSnapshot.logs) ? s.logsSnapshot.logs : [];
        if (logsArr.length) lastLogEventId = Math.max(lastLogEventId, ...logsArr.map((x) => Number(x.event_id || 0)));
        s.serverConfigData = cfgRes;
        connectServerLogsSse();
      }
    }
    if (s.activeView === "security") renderSecurity();
  }

  function stopLogsSse() {
    if (logsSseHandle) {
      logsSseHandle.close();
      logsSseHandle = null;
    }
  }

  function connectServerLogsSse() {
    if (logsSseHandle) return;
    const handle = openAdminEventStream("/logs/events", "logs", null, () => lastLogEventId);
    logsSseHandle = handle;
    handle.sse.onmessage = (event) => {
      if (s.activeView !== "security" || s.subTabs.security !== "logs") {
        stopLogsSse();
        return;
      }
      try {
        const parsed = JSON.parse(String(event.data || "{}"));
        const entry = (parsed && parsed.entry && typeof parsed.entry === "object") ? parsed.entry : parsed;
        if (!entry || (!entry.event_id && !entry.label && !entry.direction)) return;
        if (entry.event_id) lastLogEventId = Math.max(lastLogEventId, Number(entry.event_id));
        if (!s.logsSnapshot) s.logsSnapshot = { logs: [] };
        if (!Array.isArray(s.logsSnapshot.logs)) s.logsSnapshot.logs = [];
        if (entry.event_id && s.logsSnapshot.logs.some((x) => Number(x.event_id) === Number(entry.event_id))) return;
        s.logsSnapshot.logs.push(entry);
        if (s.logsSnapshot.logs.length > 500) s.logsSnapshot.logs.shift();
        if (!s.liveLogFilters || !s.liveLogFilters.paused) {
          renderSecurity();
        }
      } catch (_) {}
    };
  }

  async function filterTrafficByAccount(username) {
    if (!s.trafficFilters) s.trafficFilters = { minutes: "120", date: "", date_from: "", date_to: "", username: "", route_group: "", status: "", flag: "", ip: "", q: "", only_suspicious: false, page: 1, limit: 50 };
    s.trafficFilters.username = String(username || "").trim();
    s.trafficFilters.page = 1;
    if (s.activeView !== "security" || s.subTabs.security !== "traffic") {
      if (adminContext.actions.closeDrawer) adminContext.actions.closeDrawer();
      await adminContext.actions.switchView("security", "traffic");
      return;
    }
    await loadSecurityData();
    const anchor = document.getElementById("sxTrafficEventsCard");
    if (anchor && typeof anchor.scrollIntoView === "function") anchor.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  async function filterTrafficByEndpoint(endpoint) {
    if (!s.trafficFilters) s.trafficFilters = { minutes: "120", date: "", date_from: "", date_to: "", username: "", route_group: "", status: "", flag: "", ip: "", q: "", only_suspicious: false, page: 1, limit: 50 };
    s.trafficFilters.q = String(endpoint || "").trim();
    s.trafficFilters.page = 1;
    await loadSecurityData();
    const anchor = document.getElementById("sxTrafficEventsCard");
    if (anchor && typeof anchor.scrollIntoView === "function") anchor.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  async function setTrafficPage(pageNum) {
    if (!s.trafficFilters) s.trafficFilters = { minutes: "120", date: "", date_from: "", date_to: "", username: "", route_group: "", status: "", flag: "", ip: "", q: "", only_suspicious: false, page: 1, limit: 50 };
    const totalPages = Math.max(1, Number((s.trafficData && s.trafficData.total_pages) || 1));
    s.trafficFilters.page = Math.max(1, Math.min(totalPages, Number(pageNum || 1)));
    await loadSecurityData();
    const anchor = document.getElementById("sxTrafficEventsCard");
    if (anchor && typeof anchor.scrollIntoView === "function") anchor.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  async function resetTrafficFilters() {
    s.trafficFilters = { minutes: "120", date: "", date_from: "", date_to: "", start_at: "", end_at: "", username: "", route_group: "", status: "", flag: "", ip: "", q: "", only_suspicious: false, only_core: true, page: 1, limit: 50 };
    await loadSecurityData();
  }

  async function setTrafficTimePreset(preset) {
    if (!s.trafficFilters) s.trafficFilters = { minutes: "120", date: "", date_from: "", date_to: "", start_at: "", end_at: "", username: "", route_group: "", status: "", flag: "", ip: "", q: "", only_suspicious: false, page: 1, limit: 50 };
    const tf = s.trafficFilters;
    tf.date = "";
    tf.date_from = "";
    tf.date_to = "";
    tf.start_at = "";
    tf.end_at = "";
    tf.page = 1;
    const key = String(preset || "120");
    if (key === "today") {
      const t = getBjDateStr(0);
      tf.date_from = t; tf.date_to = t; tf.minutes = "0";
    } else if (key === "yesterday") {
      const y = getBjDateStr(-1);
      tf.date_from = y; tf.date_to = y; tf.minutes = "0";
    } else if (key === "7d") {
      tf.date_from = getBjDateStr(-6); tf.date_to = getBjDateStr(0); tf.minutes = "0";
    } else {
      tf.minutes = key;
    }
    await loadSecurityData();
  }

  async function setLiveLogMode(mode) {
    s.liveLogMode = mode === "history" ? "history" : "live";
    await loadSecurityData();
  }

  async function setLiveHistoryPreset(preset) {
    if (!s.liveHistoryFilters) s.liveHistoryFilters = { preset: "1h", minutes: "60", start_at: "", end_at: "", username: "", route_group: "", status: "", q: "", only_suspicious: false, page: 1, limit: 50 };
    const hf = s.liveHistoryFilters;
    const key = String(preset || "1h");
    hf.start_at = "";
    hf.end_at = "";
    hf.date_from = "";
    hf.date_to = "";
    hf.minutes = "";
    hf.page = 1;
    hf.preset = key;
    if (key === "15m") hf.minutes = "15";
    else if (key === "1h") hf.minutes = "60";
    else if (key === "6h") hf.minutes = "360";
    else if (key === "24h") hf.minutes = "1440";
    else if (key === "today") { const t = getBjDateStr(0); hf.date_from = t; hf.date_to = t; hf.minutes = "0"; }
    else if (key === "yesterday") { const y = getBjDateStr(-1); hf.date_from = y; hf.date_to = y; hf.minutes = "0"; }
    else if (key === "7d") { hf.date_from = getBjDateStr(-6); hf.date_to = getBjDateStr(0); hf.minutes = "0"; }
    else { hf.preset = "all"; hf.minutes = "0"; }
    s.liveLogMode = "history";
    await loadSecurityData();
  }

  async function setLiveHistoryPage(pageNum) {
    if (!s.liveHistoryFilters) return;
    const totalPages = Math.max(1, Number((s.liveHistoryData && s.liveHistoryData.total_pages) || 1));
    s.liveHistoryFilters.page = Math.max(1, Math.min(totalPages, Number(pageNum || 1)));
    await loadSecurityData();
  }

  async function resetLiveHistoryFilters() {
    s.liveHistoryFilters = { preset: "1h", minutes: "60", start_at: "", end_at: "", date_from: "", date_to: "", username: "", route_group: "", status: "", q: "", only_suspicious: false, only_core: true, page: 1, limit: 50 };
    await loadSecurityData();
  }

  async function saveApiPolicy() {
    const payload = {};
    for (const input of document.querySelectorAll("[data-api-policy-key]")) payload[input.dataset.apiPolicyKey] = Number(input.value);
    const result = await adminApi("/api-policy", { method:"PUT", body:JSON.stringify(payload) });
    s.apiPolicyData = { ...s.apiPolicyData, policy:result.policy }; toast("请求配置已保存，客户端会自动获取新配置");
  }

  async function exportTrafficJsonl() {
    await adminApiDownload("/traffic-logs/ai-report?format=jsonl&" + buildTrafficQueryString(), `traffic-${Date.now()}.jsonl`);
    toast("流量日志 JSONL 已开始下载");
  }

  async function openTrafficDetailDrawer(requestId, eventIdx) {
    const events = (s.trafficData && Array.isArray(s.trafficData.events)) ? s.trafficData.events : [];
    const fallbackEv = Number.isInteger(Number(eventIdx)) && events[Number(eventIdx)] ? events[Number(eventIdx)] : null;
    const rid = String(requestId || (fallbackEv && fallbackEv.request_id) || "").trim();
    let detail = { event: fallbackEv, req: null, resp: null, chain: [] };
    if (rid && rid !== "-") {
      try {
        const res = await adminApi(`/traffic-logs/detail/${encodeURIComponent(rid)}`);
        if (res) {
          detail = {
            event: res.event || fallbackEv,
            req: res.req || null,
            resp: res.resp || null,
            chain: Array.isArray(res.chain) ? res.chain : []
          };
        }
      } catch (_) {}
    }
    const ev = detail.event || fallbackEv || {};
    const fullUrl = ev.url || ev.path || (detail.req && detail.req.url) || "";
    const method = ev.method || (detail.req && detail.req.method) || "GET";
    const status = ev.status || (detail.resp && detail.resp.status) || 200;
    const dur = ev.duration_ms !== undefined ? ev.duration_ms : (detail.resp && detail.resp.duration_ms);
    const who = ev.username || ev.attempted_user || "匿名";
    openDrawer(
      `完整网络请求 · ${method} ${fullUrl}`,
      `账号 ${who}${ev.tenant_id ? " (#" + ev.tenant_id + ")" : ""} · IP ${ev.ip || "—"} · ReqID ${rid || "—"} · ${fmtTime(ev.ts)}`,
      `
        <div class="sx-grid sx-g4" style="margin-bottom:12px;">
          <div class="sx-card"><div style="font-size:11px;color:var(--muted);">操作账号 (主键)</div><b>${esc(who)}</b><div class="mono" style="font-size:10.5px;color:var(--muted);">${esc(ev.role || "—")} · ${esc(ev.client_type || "web")}</div></div>
          <div class="sx-card"><div style="font-size:11px;color:var(--muted);">状态码 / 耗时</div><b class="mono">${Number(status)} · ${dur !== undefined && dur !== null ? dur + " ms" : "—"}</b><div class="mono" style="font-size:10.5px;color:var(--muted);">${esc(ev.error_code || "OK")}</div></div>
          <div class="sx-card"><div style="font-size:11px;color:var(--muted);">分组 / 流量体积</div><b class="mono">${esc(ev.route_group || "api")}</b><div class="mono" style="font-size:10.5px;color:var(--muted);">${formatBytesShort(ev.req_bytes)} ↑ / ${formatBytesShort(ev.res_bytes)} ↓</div></div>
          <div class="sx-card"><div style="font-size:11px;color:var(--muted);">来源 IP / 模型渠道</div><b class="mono">${esc(ev.ip || "—")}</b><div class="mono" style="font-size:10.5px;color:var(--muted);">${esc(ev.channel_name || ev.model_code || "—")}</div></div>
        </div>
        ${ev.error_message ? `<div class="sx-notice warn" style="margin-bottom:12px;"><b>错误详情：</b>${esc(ev.error_message)}</div>` : ""}
        <div class="sx-card" style="margin-bottom:12px;">
          <div style="font-size:11px;color:var(--muted);margin-bottom:4px;">请求简介与完整 URL</div>
          <div style="font-size:13px;font-weight:700;color:var(--text);margin-bottom:5px;">${esc(summarizeTrafficEvent(ev))}</div>
          <div class="mono" style="font-size:11.5px;word-break:break-all;"><b>${esc(method)}</b> ${esc(fullUrl)}</div>
          <div class="mono" style="font-size:10.5px;color:var(--muted);margin-top:4px;word-break:break-all;">UA: ${esc(ev.user_agent || "—")}</div>
        </div>
        ${renderReqRespBlock(detail.req, detail.resp, null, detail.chain)}
      `
    );
  }

  function openAuditDetailDrawer(idx) {
    const logs = (s.auditData && Array.isArray(s.auditData.logs)) ? s.auditData.logs : [];
    const row = logs[Number(idx)];
    if (!row) return;
    openDrawer(
      `审计操作完整报文 · #${row.id} ${row.action}`,
      `操作人 ${row.username || ("#" + (row.user_id || 0))} · 租户 ${row.tenant_id ? "#" + row.tenant_id : "全站"} · IP ${row.ip || "—"} · ${fmtTime(row.created_at)}`,
      `
        <div class="sx-card" style="margin-bottom:12px;">
          <div style="font-size:11px;color:var(--muted);margin-bottom:4px;">目标资源与原始请求</div>
          <div class="mono" style="font-size:11.5px;word-break:break-all;">${renderMethodPill(row.request_method || "POST")} ${esc(row.request_url || row.resource || "—")}</div>
        </div>
        ${renderReqRespBlock(row.req || row.request_json, row.resp || row.response_json, row.meta, [])}
      `
    );
  }

  async function openLiveLogDetailDrawer(requestId, eventId) {
    const logs = (s.logsSnapshot && Array.isArray(s.logsSnapshot.logs)) ? s.logsSnapshot.logs : [];
    const rid = String(requestId || "").trim();
    const target = logs.find((x) => Number(x.event_id) === Number(eventId))
      || (rid ? logs.find((x) => String(x.request_id) === rid && x.direction === "SEND") : null)
      || (rid ? logs.find((x) => String(x.request_id) === rid) : null);
    if (rid && rid !== "-") {
      return openTrafficDetailDrawer(rid, -1);
    }
    if (!target) return;
    const p = target.payload || {};
    openDrawer(
      `实时服务端事件 · #${target.event_id || ""}`,
      `${target.time || ""} · ${target.direction || "INFO"} · 账号 ${target.username || "系统"}`,
      renderReqRespBlock(p.req || p, p.resp || p.body || null, null, [])
    );
  }

  function toggleLiveLogsPause() {
    if (!s.liveLogFilters) s.liveLogFilters = { username: "", q: "", direction: "", mergeReq: true, hideStatic: true, onlyErrors: false, paused: false };
    s.liveLogFilters.paused = !s.liveLogFilters.paused;
    renderSecurity();
  }

  function clearLiveLogsView() {
    if (s.logsSnapshot) s.logsSnapshot.logs = [];
    renderSecurity();
  }

  async function blockIpAddress(ip, reason, durationMinutes) {
    const cleanIp = String(ip || "").trim();
    if (!cleanIp) throw new Error("请输入需要封禁的 IP 地址。");
    await adminApi("/security/blocklist", {
      method: "POST",
      body: JSON.stringify({
        ip: cleanIp,
        reason: reason || "管理员人工安全封禁",
        duration_minutes: durationMinutes ? Number(durationMinutes) : null
      })
    });
    toast("已将 IP " + cleanIp + " 加入主动防线黑名单");
    await loadSecurityData();
  }

  async function unblockIpAddress(ip) {
    await adminApi(`/security/blocklist/${encodeURIComponent(String(ip || ""))}`, { method: "DELETE" });
    toast("已解封 IP " + ip);
    await loadSecurityData();
  }

  async function unlockLockedAccount(username) {
    await adminApi(`/security/account-locks/${encodeURIComponent(String(username || ""))}`, { method: "DELETE" });
    toast("已解除账号 " + username + " 的登录失败锁定");
    await loadSecurityData();
  }

  const FALLBACK_BAN_FLAG_OPTIONS = [
    { key: "vuln_scan_pattern", label: "高危敏感路径扫描 (vuln_scan_pattern)", hint: "访问匹配扫描规则的路径（如 .env / .git / wp-login / ../）。" },
    { key: "admin_probe", label: "管理后台未授权探测 (admin_probe)", hint: "未授权或非管理员探测 /spacexist/* 接口返回 401/403。" },
    { key: "token_reuse_alert", label: "Refresh Token 重放告警 (token_reuse_alert)", hint: "已失效 Refresh Token 被重复提交。" },
    { key: "auth_fail", label: "普通 401 鉴权失败 (auth_fail)", hint: "任意接口返回 401（含 Token 过期并发重试）；默认关闭以防误封。" },
    { key: "suspicious_ua", label: "异常扫描器 UA (suspicious_ua)", hint: "命中扫描器 UA 且返回 4xx/5xx；默认关闭。" }
  ];

  function parseRuleLines(elementId, splitWhitespace) {
    const raw = String(document.getElementById(elementId)?.value ?? "");
    const re = splitWhitespace ? /[\r\n,\s;]+/ : /[\r\n,;]+/;
    return raw.split(re).map((x) => x.trim()).filter(Boolean);
  }

  function getEffectiveSecurityDefaults() {
    return Object.assign({
      auto_ban_enabled: true,
      auto_ban_threshold: 120,
      auto_ban_window_sec: 60,
      auto_ban_minutes: 5,
      auto_ban_flags: ["vuln_scan_pattern", "admin_probe", "token_reuse_alert"],
      auto_ban_exempt_authenticated: true,
      auto_ban_exempt_loopback: true,
      auto_ban_whitelist_ips: [],
      auto_ban_whitelist_paths: ["/config.json", "/favicon.ico", "/robots.txt"],
      scan_require_error_status: true,
      scan_path_patterns: [],
      suspicious_ua_patterns: [],
      login_max_failures: 15,
      account_max_failures: 20,
      account_lock_window_sec: 300,
      trust_proxy_mode: "loopback",
      trusted_proxies: [],
      log_retention_days: 0
    }, s.securityPolicyDefaults || {});
  }

  function renderPolicySwitchRow({ id, dataAttr, checked, title, subtitle }) {
    const attrHtml = id ? `id="${esc(id)}"` : dataAttr;
    return `
      <div class="sx-switch-row">
        <div style="min-width:0;padding-right:8px;"><b>${esc(title)}</b><div style="font-size:11px;color:var(--muted);margin-top:2px;">${esc(subtitle)}</div></div>
        <label class="sx-switch"><input ${attrHtml} type="checkbox" ${checked ? "checked" : ""} /><span class="sx-switch-track"></span></label>
      </div>`;
  }

  function resetSecurityPolicyDefaults() {
    const d = getEffectiveSecurityDefaults();
    s.securityPolicyData = Object.assign({}, d, {
      auto_ban_flags: Array.isArray(d.auto_ban_flags) ? d.auto_ban_flags.slice() : [],
      auto_ban_whitelist_ips: Array.isArray(d.auto_ban_whitelist_ips) ? d.auto_ban_whitelist_ips.slice() : [],
      auto_ban_whitelist_paths: Array.isArray(d.auto_ban_whitelist_paths) ? d.auto_ban_whitelist_paths.slice() : [],
      scan_path_patterns: Array.isArray(d.scan_path_patterns) ? d.scan_path_patterns.slice() : [],
      suspicious_ua_patterns: Array.isArray(d.suspicious_ua_patterns) ? d.suspicious_ua_patterns.slice() : [],
      trusted_proxies: Array.isArray(d.trusted_proxies) ? d.trusted_proxies.slice() : []
    });
    renderSecurity();
    toast("已填入推荐宽松默认规则，请点击「保存防线与风控规则」生效");
  }

  async function saveSecurityPolicyConfig() {
    const d = getEffectiveSecurityDefaults();
    const autoBanFlags = Array.from(document.querySelectorAll("[data-sec-ban-flag]:checked"))
      .map((el) => String(el.dataset.secBanFlag || "").trim())
      .filter(Boolean);
    const payload = {
      auto_ban_enabled: Boolean(document.getElementById("sxSpAutoBan")?.checked),
      auto_ban_threshold: Number(document.getElementById("sxSpBanTh")?.value ?? d.auto_ban_threshold),
      auto_ban_window_sec: Number(document.getElementById("sxSpBanWin")?.value ?? d.auto_ban_window_sec),
      auto_ban_minutes: Number(document.getElementById("sxSpBanMin")?.value ?? d.auto_ban_minutes),
      auto_ban_flags: autoBanFlags,
      auto_ban_exempt_authenticated: Boolean(document.getElementById("sxSpExemptAuth")?.checked),
      auto_ban_exempt_loopback: Boolean(document.getElementById("sxSpExemptLoopback")?.checked),
      scan_require_error_status: Boolean(document.getElementById("sxSpScanRequireErr")?.checked),
      auto_ban_whitelist_ips: parseRuleLines("sxSpWhitelistIps", true),
      auto_ban_whitelist_paths: parseRuleLines("sxSpWhitelistPaths", false),
      scan_path_patterns: parseRuleLines("sxSpScanPatterns", false),
      suspicious_ua_patterns: parseRuleLines("sxSpUaPatterns", false),
      login_max_failures: Number(document.getElementById("sxSpLoginFail")?.value ?? d.login_max_failures),
      account_max_failures: Number(document.getElementById("sxSpAcctFail")?.value ?? d.account_max_failures),
      account_lock_window_sec: Number(document.getElementById("sxSpLockWin")?.value ?? d.account_lock_window_sec),
      trust_proxy_mode: String(document.getElementById("sxSpProxyMode")?.value || "loopback"),
      trusted_proxies: parseRuleLines("sxSpProxies", true),
      log_retention_days: Number(document.getElementById("sxSpRetain")?.value ?? d.log_retention_days)
    };
    const updated = await adminApi("/security/policy", { method: "PUT", body: JSON.stringify(payload) });
    s.securityPolicyData = (updated && updated.policy) || updated || payload;
    if (updated && updated.defaults) s.securityPolicyDefaults = updated.defaults;
    if (updated && Array.isArray(updated.flag_options)) s.securityPolicyFlagOptions = updated.flag_options;
    toast("主动防御阈值、风控规则与代理可信配置已生效");
    renderSecurity();
  }

  async function openTrafficAiDiagnosisDrawer() {
    toast("正在汇总近 2 小时可疑请求并调用 Kimi 执行安全研判...");
    const res = await adminApi("/traffic-logs/ai-diagnose", {
      method: "POST",
      body: JSON.stringify({
        minutes: Number((s.trafficFilters && s.trafficFilters.minutes) || 120),
        date: (s.trafficFilters && s.trafficFilters.date) || undefined,
        date_from: s.trafficFilters?.date_from || undefined,
        date_to: s.trafficFilters?.date_to || undefined,
        start_at: s.trafficFilters?.start_at || undefined,
        end_at: s.trafficFilters?.end_at || undefined
      })
    });
    const diagnosis = res && (res.analysis_markdown || res.diagnosis || res.report || res.analysis || res);
    const text = typeof diagnosis === "string"
      ? diagnosis
      : (diagnosis && diagnosis.markdown) || JSON.stringify(diagnosis, null, 2);
    openDrawer(
      "Kimi AI 安全态势智能研判报告",
      `采样时间窗口：最近 ${(s.trafficFilters && s.trafficFilters.minutes) || 120} 分钟 · ${fmtTime(res.generated_at || new Date().toISOString())}`,
      `<pre class="sx-term" style="max-height:76vh;line-height:1.7;">${esc(text)}</pre>`
    );
  }

  async function exportAuditLogsCsv() {
    const af = s.auditFilters || {};
    const qs = new URLSearchParams({ format: "csv" });
    if (af.username) qs.set("username", String(af.username));
    if (af.q) qs.set("q", String(af.q));
    if (af.date_from) qs.set("date_from", String(af.date_from));
    if (af.date_to) qs.set("date_to", String(af.date_to));
    await adminApiDownload("/audit-logs/export?" + qs.toString(), `audit-logs-${Date.now()}.csv`);
    toast("审计日志 CSV 已开始下载");
  }

  function isStaticNoise(entry) {
    const lbl = String(entry && entry.label || "");
    return /\.(css|js|png|jpg|jpeg|webp|gif|svg|ico|woff2?|ttf|map)(\?|\s|$)/i.test(lbl)
      || lbl.includes("/api/v1/cache/image/")
      || lbl.includes("/api/v1/cache/assets");
  }

  function isAdminPollNoise(entry) {
    const st = Number((entry && entry.status) || 0);
    if (st >= 400) return false;
    const lbl = String(entry && entry.label || "");
    return /\/api\/v1\/spacexist\/(?:channels|security\/blocklist|logs|queue|events\/ticket|traffic-logs)(\?|\s|$)/i.test(lbl)
      || /\s+\/api\/v1\/toolbox\/batches\/status(\?|\s|$)/i.test(lbl)
      || /^(?:GET)\s+\/api\/v1\/toolbox\/batches(?:\?|\s|\/)/i.test(lbl)
      || /^(?:PUT)\s+\/api\/v1\/studio\/canvases\//i.test(lbl)
      || /\s+\/api\/v1\/events\/ticket(\?|\s|$)/i.test(lbl)
      || /^(?:GET)\s+\/api\/v1\/auth\/me(\?|\s|$)/i.test(lbl);
  }

  function parseLiveEntryLine(entry) {
    const raw = String(entry && entry.label || "").trim();
    const m = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\S+)/i.exec(raw);
    if (m) {
      const method = m[1].toUpperCase();
      const url = m[2];
      const summary = summarizeTrafficEvent({ method, url, path: url.split("?")[0] });
      return { method, url, summary };
    }
    return { method: "", url: raw, summary: entry && entry.flow_label ? String(entry.flow_label) : "服务端事件" };
  }

  function renderTrafficTimelineChart(timeline, prefix, titleText) {
    const pts = Array.isArray(timeline) ? timeline : [];
    if (!pts.length) return "";
    const W = 920;
    const H = 176;
    const padL = 46;
    const padR = 16;
    const padT = 14;
    const padB = 26;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const slotW = plotW / Math.max(1, pts.length);
    const xCenter = (idx) => padL + slotW * (idx + 0.5);
    const baseY = padT + plotH;
    const maxY = Math.max(4, ...pts.map((p) => Number(p.total || 0)));
    const yAt = (v) => padT + plotH - (Math.max(0, Number(v || 0)) / maxY) * plotH;
    const barW = Math.max(3, Math.min(20, slotW * 0.62));
    const totalSum = pts.reduce((a, p) => a + Number(p.total || 0), 0);
    const abnSum = pts.reduce((a, p) => a + Number(p.abnormal || 0), 0);

    const gridSvg = [0, 0.5, 1].map((r) => {
      const y = (padT + plotH * (1 - r)).toFixed(1);
      return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="${r === 0 ? "var(--chart-axis)" : "var(--chart-grid)"}" stroke-dasharray="${r === 0 ? "none" : "3 4"}" stroke-width="1"/>`
        + `<text x="${padL - 8}" y="${Number(y) + 3.5}" text-anchor="end" fill="var(--muted)" font-size="10" class="mono">${esc(fmtAxisNum(maxY * r))}</text>`;
    }).join("");

    const tickStep = Math.max(1, Math.ceil(pts.length / 8));
    const xLabelsSvg = pts.map((p, idx) => {
      if (idx !== 0 && idx !== pts.length - 1 && idx % tickStep !== 0) return "";
      const rawLbl = String(p.minute || "");
      const shortLbl = rawLbl.length > 11 ? rawLbl.slice(5) : rawLbl;
      return `<text x="${xCenter(idx).toFixed(1)}" y="${H - 6}" text-anchor="middle" fill="var(--muted)" font-size="10" class="mono">${esc(shortLbl)}</text>`;
    }).join("");

    const barsSvg = pts.map((p, idx) => {
      const tot = Math.max(0, Number(p.total || 0));
      const abn = Math.min(tot, Math.max(0, Number(p.abnormal || 0)));
      const ok = tot - abn;
      const x = (xCenter(idx) - barW / 2).toFixed(1);
      let curTop = baseY;
      let out = "";
      if (ok > 0) {
        const h = Math.max(2, (ok / maxY) * plotH);
        const y = Math.max(padT, curTop - h);
        out += `<rect x="${x}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1, curTop - y).toFixed(1)}" rx="1.5" fill="var(--cyan)"/>`;
        curTop = y;
      }
      if (abn > 0) {
        const h = Math.max(2, (abn / maxY) * plotH);
        const y = Math.max(padT, curTop - h);
        out += `<rect x="${x}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1, curTop - y).toFixed(1)}" rx="1.5" fill="var(--red)"/>`;
      }
      return out;
    }).join("");

    const hitSvg = pts.map((p, idx) => `<rect class="sx-chart-hit" data-tl-pt="${idx}" x="${(padL + idx * slotW).toFixed(1)}" y="${padT}" width="${Math.max(4, slotW).toFixed(1)}" height="${plotH}" fill="transparent"/>`).join("");

    return `
      <div class="sx-card" style="margin-bottom:14px;">
        <div class="sx-card-head" style="margin-bottom:8px;">
          <div>
            <h3>${esc(titleText || "请求流量时序分布")}</h3>
            <p>按北京时间自动分桶展示总请求与 4xx/5xx/风险标记异常请求分布</p>
          </div>
          <div style="display:flex;gap:6px;align-items:center;">
            <span class="sx-pill cyan">正常 ${fmtNum(totalSum - abnSum)}</span>
            <span class="sx-pill ${abnSum > 0 ? "red" : "green"}">异常 ${fmtNum(abnSum)}</span>
          </div>
        </div>
        <div class="sx-chart-stage" id="${esc(prefix)}Stage">
          <svg viewBox="0 0 ${W} ${H}" class="sx-chart-svg" role="img" aria-label="请求时序图">
            ${gridSvg}
            <line id="${esc(prefix)}Cross" x1="-10" y1="${padT}" x2="-10" y2="${baseY}" stroke="var(--accent)" stroke-opacity="0.5" stroke-dasharray="3 3" stroke-width="1" style="display:none;"/>
            ${barsSvg}
            ${xLabelsSvg}
            ${hitSvg}
          </svg>
          <div id="${esc(prefix)}Tip" class="sx-chart-tip"></div>
        </div>
      </div>`;
  }

  function bindTimelineHover(timeline, prefix) {
    const stage = document.getElementById(`${prefix}Stage`);
    const tip = document.getElementById(`${prefix}Tip`);
    const cross = document.getElementById(`${prefix}Cross`);
    if (!stage || !tip || !Array.isArray(timeline) || !timeline.length) return;
    stage.querySelectorAll("[data-tl-pt]").forEach((el) => {
      el.addEventListener("mouseenter", () => {
        const p = timeline[Number(el.dataset.tlPt)];
        if (!p) return;
        if (cross) {
          const cx = Number(el.getAttribute("x") || 0) + Number(el.getAttribute("width") || 0) / 2;
          cross.setAttribute("x1", cx.toFixed(1));
          cross.setAttribute("x2", cx.toFixed(1));
          cross.style.display = "";
        }
        const tot = Number(p.total || 0);
        const abn = Number(p.abnormal || 0);
        tip.innerHTML = `
          <div class="sx-chart-tip-title">${esc(p.minute || "")}</div>
          <div class="sx-chart-tip-row"><span style="color:#22d3ee;">总请求</span><b class="mono">${fmtNum(tot)}</b></div>
          <div class="sx-chart-tip-row"><span style="color:#34d399;">正常请求</span><b class="mono">${fmtNum(Math.max(0, tot - abn))}</b></div>
          <div class="sx-chart-tip-row"><span style="color:#f87171;">异常 / 拦截</span><b class="mono">${fmtNum(abn)}</b></div>`;
        tip.classList.add("visible");
      });
    });
    stage.addEventListener("mouseleave", () => {
      tip.classList.remove("visible");
      if (cross) cross.style.display = "none";
    });
  }

  function renderSecurity() {
    const body = document.getElementById("sxViewBody");
    if (!body) return;
    const sub = s.subTabs.security || "traffic";

    if (sub === "traffic") {
      const td = s.trafficData || {};
      const tf = s.trafficFilters || { minutes: "120", date: "", date_from: "", date_to: "", username: "", route_group: "", status: "", flag: "", ip: "", q: "", only_suspicious: false, page: 1, limit: 50 };
      const sus = Array.isArray(td.suspicious_ips) ? td.suspicious_ips : [];
      const topUsers = Array.isArray(td.top_users) ? td.top_users : [];
      const topEps = Array.isArray(td.top_endpoints) ? td.top_endpoints : [];
      const events = Array.isArray(td.events) ? td.events : [];
      const eventsTotal = Number(td.events_total !== undefined ? td.events_total : events.length);
      const curPage = Math.max(1, Number(td.page || tf.page || 1));
      const pageLimit = Math.max(10, Number(td.limit || tf.limit || 50));
      const totalPages = Math.max(1, Number(td.total_pages || Math.ceil(eventsTotal / pageLimit) || 1));
      const pageStart = eventsTotal ? ((curPage - 1) * pageLimit + 1) : 0;
      const pageEnd = Math.min(eventsTotal, (curPage - 1) * pageLimit + events.length);
      const availFiles = Array.isArray(td.available_files) ? td.available_files : [];
      const windowLabelMap = { "15": "近 15 分钟", "60": "近 1 小时", "120": "近 2 小时", "360": "近 6 小时", "1440": "近 24 小时", "4320": "近 3 天", "10080": "近 7 天", "43200": "近 30 天", "0": "全部留存历史" };
      const scopeLabel = (tf.start_at || tf.end_at)
        ? `${(tf.start_at || "最早").replace("T", " ")} ~ ${(tf.end_at || "现在").replace("T", " ")}`
        : (tf.date_from || tf.date_to)
          ? `${tf.date_from || "最早"} 至 ${tf.date_to || "现在"}`
          : tf.date ? `全天 (${tf.date})` : (windowLabelMap[String(tf.minutes ?? "120")] || `近 ${tf.minutes} 分钟`);
      const todayStr = getBjDateStr(0);
      const yestStr = getBjDateStr(-1);
      const activeTrafficPreset = (tf.start_at || tf.end_at) ? "custom"
        : (tf.date_from === todayStr && tf.date_to === todayStr) ? "today"
          : (tf.date_from === yestStr && tf.date_to === yestStr) ? "yesterday"
            : (tf.date_from === getBjDateStr(-6) && tf.date_to === todayStr) ? "7d"
              : (tf.date_from || tf.date_to || tf.date) ? "custom" : String(tf.minutes ?? "120");

      const knownUsernames = Array.from(new Set([
        ...topUsers.map((u) => String(u.username || "")),
        ...(s.allUsers || []).map((u) => String(u.username || ""))
      ].filter(Boolean))).sort();

      const dateOpts = ['<option value="">实时滚动窗口</option>'].concat(availFiles.map((f) => {
        const m = String(f).match(/^traffic-(\d{4}-\d{2}-\d{2})\.jsonl$/);
        if (!m) return "";
        return `<option value="${esc(m[1])}" ${tf.date === m[1] ? "selected" : ""}>历史日期 ${esc(m[1])}</option>`;
      })).join("");

      body.innerHTML = `
        <div class="sx-grid sx-g4" style="margin-bottom:14px;">
          <div class="sx-kpi">
            <div class="sx-kpi-label"><span>${esc(scopeLabel)} 总请求</span><span class="sx-pill">唯一 IP ${fmtNum(td.unique_ips || 0)}</span></div>
            <div class="sx-kpi-val">${fmtNum(td.total_requests || 0)}</div>
            <div class="sx-kpi-sub">活跃账号 ${fmtNum(td.unique_users || 0)} · 平均 ${fmtNum(td.avg_latency_ms || 0)}ms · P95 ${fmtNum(td.p95_latency_ms || 0)}ms</div>
          </div>
          <div class="sx-kpi">
            <div class="sx-kpi-label"><span>鉴权 / 扫描拦截</span><span class="sx-pill amber">401/403/404</span></div>
            <div class="sx-kpi-val">${fmtNum((td.status_counts?.["401"] || 0) + (td.status_counts?.["403"] || 0))} <span style="font-size:14px;color:var(--muted);">/ ${fmtNum(td.status_counts?.["404"] || 0)}</span></div>
            <div class="sx-kpi-sub">429 限流 ${fmtNum(td.status_counts?.["429"] || 0)} · 402 欠费 ${fmtNum(td.status_counts?.["402"] || 0)} · 5xx ${fmtNum(td.status_counts?.["5xx"] || 0)}</div>
          </div>
          <div class="sx-kpi">
            <div class="sx-kpi-label"><span>高危预警 IP</span><span class="sx-pill ${sus.filter((x) => x.risk_level === "high").length ? "red" : "green"}">${sus.filter((x) => x.risk_level === "high").length ? "待核查" : "正常"}</span></div>
            <div class="sx-kpi-val">${fmtNum(sus.filter((x) => x.risk_level === "high").length)}</div>
            <div class="sx-kpi-sub">黑名单拦截中：${fmtNum((s.securityBlocklist || []).length)}</div>
          </div>
          <div class="sx-kpi">
            <div class="sx-kpi-label"><span>AI 智能攻防研判</span><span class="sx-pill purple">Kimi 驱动</span></div>
            <div style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap;">
              <button type="button" class="sx-btn sx-btn-xs sx-btn-purple" data-act="run-traffic-ai">✦ AI 研判</button>
              <button type="button" class="sx-btn sx-btn-xs" data-act="export-traffic-jsonl">导出 JSONL</button>
              <button type="button" class="sx-btn sx-btn-xs" data-act="go-view" data-view="security" data-sub="logs">实时流 →</button>
            </div>
          </div>
        </div>

        ${renderTrafficTimelineChart(td.timeline, "sxTrafficTl", `流量时序趋势 · ${scopeLabel}`)}

        <div class="sx-card" style="margin-bottom:14px;">
          <div class="sx-card-head">
            <div>
              <h3>按账号实时 API 调用总览（账号为主键）</h3>
              <p>点击任意账号的「看全部 API 请求」立即聚焦查看该用户的完整网络调用明细与入参/出参</p>
            </div>
            <span class="sx-pill purple">活跃账号 ${fmtNum(topUsers.length)}</span>
          </div>
          ${topUsers.length ? `
            <div class="sx-table-wrap"><table class="sx-table">
              <thead><tr><th>账号 (主键)</th><th>请求总数 & 成败</th><th>主要 API 分组</th><th>高频调用接口</th><th>平均耗时 / 请求量</th><th>来源 IP / 客户端</th><th style="text-align:right;">操作</th></tr></thead>
              <tbody>${topUsers.map((u) => {
                const groupsHtml = Object.entries(u.route_groups || {})
                  .sort((a, b) => b[1] - a[1])
                  .slice(0, 3)
                  .map(([g, cnt]) => `<span class="sx-pill" style="font-size:10px;">${esc(formatRouteGroupLabel(g))}:${cnt}</span>`)
                  .join(" ");
                const isSelected = tf.username && String(tf.username).toLowerCase() === String(u.username || "").toLowerCase();
                return `
                  <tr ${isSelected ? 'style="background:rgba(249,115,22,0.08);"' : ""}>
                    <td>
                      <b>${esc(u.username)}</b> <span class="sx-pill" style="font-size:10px;">${esc(u.role || "owner")}</span>
                      <div class="mono" style="font-size:10.5px;color:var(--muted);margin-top:2px;">租户 #${esc(u.tenant_id || "—")} · 最近 ${esc(fmtTime(u.last_seen))}</div>
                    </td>
                    <td class="mono">
                      <b>${fmtNum(u.total)}</b>
                      <div style="font-size:10.5px;color:var(--muted);margin-top:2px;">
                        <span style="color:var(--green);">2xx:${fmtNum(u.ok_2xx)}</span> ·
                        <span style="color:${u.err_4xx ? "var(--amber)" : "var(--muted)"};">4xx:${fmtNum(u.err_4xx)}</span> ·
                        <span style="color:${u.err_5xx ? "var(--red)" : "var(--muted)"};">5xx:${fmtNum(u.err_5xx)}</span>
                      </div>
                    </td>
                    <td><div style="display:flex;gap:4px;flex-wrap:wrap;">${groupsHtml || "—"}</div></td>
                    <td class="mono" style="font-size:10.5px;color:var(--text2);max-width:240px;word-break:break-all;">${esc((u.sample_paths || []).slice(0, 2).join(" | ") || "—")}</td>
                    <td class="mono"><b>${fmtNum(u.avg_latency_ms)} ms</b><div style="font-size:10.5px;color:var(--muted);">${formatBytesShort(u.total_req_bytes)}</div></td>
                    <td class="mono">${esc((u.ips || [])[0] || "—")}${u.ip_count > 1 ? ` <span class="sx-pill amber" style="font-size:10px;">${u.ip_count} IP</span>` : ""}<div style="font-size:10.5px;color:var(--muted);">${esc(u.last_client_type || "web")}</div></td>
                    <td style="text-align:right;white-space:nowrap;">
                      <button type="button" class="sx-btn sx-btn-xs ${isSelected ? "sx-btn-primary" : ""}" data-act="traffic-filter-user" data-user="${esc(u.username)}">${isSelected ? "已聚焦 ✓" : "看全部 API 请求 →"}</button>
                    </td>
                  </tr>`;
              }).join("")}
              </tbody>
            </table></div>` : '<div class="sx-empty">当前窗口暂无已登录账号的 API 调用记录</div>'}
        </div>

        <div id="sxTrafficEventsCard" class="sx-card" style="margin-bottom:14px;">
          <div class="sx-card-head">
            <div>
              <h3>实时完整 API 网络请求日志 ${tf.username ? `<span class="sx-pill orange" style="margin-left:6px;">聚焦账号：${esc(tf.username)}</span>` : ""}</h3>
              <p>完整记录每个账号调用的 HTTP Method、完整 URL（含 Query）、状态码、耗时、字节体积；点击「完整报文」查看 Request Headers/Body 与 Response</p>
            </div>
            <span class="mono" style="font-size:11.5px;color:var(--muted);">共 ${fmtNum(eventsTotal)} 条匹配 · 第 ${curPage} / ${totalPages} 页</span>
          </div>
          <div class="sx-timebar">
            <div class="sx-time-presets">
              <span style="font-size:11.5px;color:var(--muted);margin-right:2px;">时间</span>
              ${[["60", "近 1h"], ["today", "今日"], ["yesterday", "昨日"], ["7d", "近 7 天"], ["0", "全部"]].map(([k, lbl]) => `<button type="button" class="sx-btn sx-btn-xs ${activeTrafficPreset === k ? "sx-btn-primary" : ""}" data-act="traffic-time-preset" data-preset="${k}">${lbl}</button>`).join("")}
            </div>
            <div class="sx-time-inputs">
              <label class="sx-time-label">起 <input id="sxTrStartAt" class="sx-input mono" type="datetime-local" value="${esc(tf.start_at || "")}" /></label>
              <label class="sx-time-label">止 <input id="sxTrEndAt" class="sx-input mono" type="datetime-local" value="${esc(tf.end_at || "")}" /></label>
              <button type="button" class="sx-btn sx-btn-xs sx-btn-primary" data-act="apply-traffic-filter">应用</button>
              <button type="button" class="sx-btn sx-btn-xs" data-act="reset-traffic-filter">重置</button>
            </div>
          </div>
          <div class="sx-toolbar" style="flex-wrap:wrap;">
            <div class="sx-toolbar-left" style="flex-wrap:wrap;gap:6px;">
              <input id="sxTrUser" class="sx-input" list="sxTrUserList" style="width:145px;" placeholder="按账号筛选..." value="${esc(tf.username || "")}" />
              <datalist id="sxTrUserList">${knownUsernames.map((un) => `<option value="${esc(un)}"></option>`).join("")}</datalist>
              <select id="sxTrDate" class="sx-select">${dateOpts}</select>
              <select id="sxTrGroup" class="sx-select">
                <option value="">全部业务模块</option>
                ${[["canvas", "自由画布"], ["ali1688", "1688 店铺矩阵"], ["dev3d", "3D 开发台"], ["mcp", "AI 助手 (MCP)"], ["toolbox", "AI 批图/文案"], ["image_edit", "AI 单图生成"], ["workbench", "商品档案"], ["client_auth", "客户账号与登录"], ["spacexist_admin", "管理后台"], ["api_other", "其他接口"]].map(([g, l]) => `<option value="${g}" ${tf.route_group === g ? "selected" : ""}>${l}</option>`).join("")}
              </select>
              <select id="sxTrStatus" class="sx-select">
                <option value="">全部状态</option>
                ${["2xx", "4xx", "5xx", "401", "402", "403", "404", "429"].map((st) => `<option value="${st}" ${tf.status === st ? "selected" : ""}>${st}</option>`).join("")}
              </select>
              <select id="sxTrLimit" class="sx-select">
                ${[20, 50, 100, 200].map((sz) => `<option value="${sz}" ${pageLimit === sz ? "selected" : ""}>每页 ${sz} 条</option>`).join("")}
              </select>
              <input id="sxTrIp" class="sx-input mono" style="width:120px;" placeholder="来源 IP..." value="${esc(tf.ip || "")}" />
              <input id="sxTrQ" class="sx-input" style="width:175px;" placeholder="API 路径 / ReqID / 错误..." value="${esc(tf.q || "")}" />
              <label style="display:inline-flex;align-items:center;gap:5px;font-size:11.5px;color:var(--text2);cursor:pointer;">
                <input id="sxTrOnlyCore" type="checkbox" ${tf.only_core !== false ? "checked" : ""} /> 过滤轮询/读图
              </label>
              <label style="display:inline-flex;align-items:center;gap:5px;font-size:11.5px;color:var(--text2);cursor:pointer;">
                <input id="sxTrOnlySus" type="checkbox" ${tf.only_suspicious ? "checked" : ""} /> 仅看异常
              </label>
              <button type="button" class="sx-btn sx-btn-sm sx-btn-primary" data-act="apply-traffic-filter">查询</button>
            </div>
          </div>
          ${events.length ? `
            <div class="sx-table-wrap"><table class="sx-table">
              <thead><tr><th>时间 / ReqID</th><th>账号 (主键) & IP</th><th>完整 API 请求 (Method + URL)</th><th>请求简介</th><th>状态 / 耗时 / 流量</th><th>标记 / 操作</th></tr></thead>
              <tbody>${events.map((e, idx) => {
                const stNum = Number(e.status || 200);
                const stCls = stNum >= 500 ? "red" : (stNum >= 400 ? "amber" : "green");
                const fullUrl = e.url || e.path || "";
                const summaryText = summarizeTrafficEvent(e);
                const who = e.username
                  ? `<b>${esc(e.username)}</b>${e.client_type ? ` <span style="font-size:10px;color:var(--muted);">· ${esc(e.client_type)}</span>` : ""}`
                  : (e.attempted_user ? `<span style="color:var(--amber);">尝试:${esc(e.attempted_user)}</span>` : '<span style="color:var(--muted);">匿名</span>');
                const flagsHtml = (e.flags || []).map((fl) => `<span class="sx-pill ${fl === "admin_probe" || fl === "vuln_scan_pattern" || fl === "token_reuse_alert" ? "red" : "amber"}" style="font-size:10px;">${esc(fl)}</span>`).join(" ");
                return `
                  <tr class="clickable" data-act="open-traffic-detail" data-reqid="${esc(e.request_id || "")}" data-idx="${idx}">
                    <td class="mono" style="white-space:nowrap;">
                      <div><b>${esc(fmtTime(e.ts))}</b></div>
                      <div style="font-size:10.5px;color:var(--muted);">${esc(String(e.request_id || "—").slice(0, 14))}</div>
                    </td>
                    <td style="white-space:nowrap;">
                      <div>${who}</div>
                      <div class="mono" style="font-size:10.5px;color:var(--muted);margin-top:2px;">${esc(e.ip || "—")}${e.tenant_id ? ` · #${Number(e.tenant_id)}` : ""}</div>
                    </td>
                    <td style="min-width:240px;max-width:380px;">
                      <div style="display:flex;align-items:flex-start;gap:6px;">
                        ${renderMethodPill(e.method)}
                        <span class="mono" style="font-size:11.5px;word-break:break-all;color:var(--text);">${esc(fullUrl)}</span>
                      </div>
                      ${e.error_code && stNum >= 400 ? `<div style="font-size:10.5px;color:var(--red);margin-top:3px;">${esc(e.error_code)}${e.error_message ? " · " + esc(e.error_message) : ""}</div>` : ""}
                    </td>
                    <td style="min-width:170px;max-width:260px;font-size:12px;color:var(--text2);line-height:1.45;">
                      ${esc(summaryText)}
                    </td>
                    <td class="mono" style="white-space:nowrap;">
                      <div><span class="sx-pill ${stCls}">${stNum}</span> <b>${fmtNum(e.duration_ms || 0)} ms</b></div>
                      <div style="font-size:10.5px;color:var(--muted);margin-top:2px;">${formatBytesShort(e.req_bytes)} ↑ / ${formatBytesShort(e.res_bytes)} ↓</div>
                    </td>
                    <td style="white-space:nowrap;">
                      <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;">
                        ${flagsHtml || `<span class="sx-pill" style="font-size:10px;">${esc(e.route_group || "正常")}</span>`}
                        <button type="button" class="sx-btn sx-btn-xs sx-btn-primary" data-act="open-traffic-detail" data-reqid="${esc(e.request_id || "")}" data-idx="${idx}">完整报文</button>
                      </div>
                    </td>
                  </tr>`;
              }).join("")}
              </tbody>
            </table></div>
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-top:10px;font-size:12px;color:var(--muted);">
              <span class="mono">显示第 ${fmtNum(pageStart)} – ${fmtNum(pageEnd)} 条，共 ${fmtNum(eventsTotal)} 条（支持多日及全部留存历史翻页）</span>
              <div style="display:flex;gap:6px;align-items:center;">
                <button type="button" class="sx-btn sx-btn-xs" data-act="traffic-page" data-page="1" ${curPage <= 1 ? "disabled" : ""}>首页</button>
                <button type="button" class="sx-btn sx-btn-xs" data-act="traffic-page" data-page="${curPage - 1}" ${curPage <= 1 ? "disabled" : ""}>上一页</button>
                <span class="mono" style="color:var(--text);font-weight:700;">${curPage} / ${totalPages}</span>
                <button type="button" class="sx-btn sx-btn-xs" data-act="traffic-page" data-page="${curPage + 1}" ${curPage >= totalPages ? "disabled" : ""}>下一页</button>
                <button type="button" class="sx-btn sx-btn-xs" data-act="traffic-page" data-page="${totalPages}" ${curPage >= totalPages ? "disabled" : ""}>末页</button>
              </div>
            </div>` : '<div class="sx-empty">当前筛选条件下暂无 API 请求记录</div>'}
        </div>

        <div class="sx-grid sx-g2">
          <div class="sx-card">
            <div class="sx-card-head"><div><h3>高频调用接口 TOP 15</h3><p>点击任意接口路径立即筛选该 API 的全部调用明细</p></div></div>
            ${topEps.length ? `
              <div class="sx-table-wrap"><table class="sx-table">
                <thead><tr><th>接口路径</th><th>分组</th><th>次数</th><th>异常</th><th>均耗</th></tr></thead>
                <tbody>${topEps.map((ep) => {
                  const pathOnly = String(ep.endpoint || "").split(" ").slice(1).join(" ");
                  return `
                    <tr class="clickable" data-act="traffic-filter-ep" data-ep="${esc(pathOnly)}">
                      <td class="mono" style="font-size:11px;word-break:break-all;"><b>${esc(ep.endpoint)}</b></td>
                      <td><span class="sx-pill" style="font-size:10px;">${esc(ep.route_group || "—")}</span></td>
                      <td class="mono"><b>${fmtNum(ep.count)}</b></td>
                      <td class="mono">${ep.err_count > 0 ? `<span class="sx-pill amber">${fmtNum(ep.err_count)}</span>` : "0"}</td>
                      <td class="mono">${fmtNum(ep.avg_latency_ms || 0)} ms</td>
                    </tr>`;
                }).join("")}
                </tbody>
              </table></div>` : '<div class="sx-empty">暂无接口统计</div>'}
          </div>
          <div class="sx-card">
            <div class="sx-card-head"><div><h3>可疑 IP 风险画像</h3><p>自动识别暴破、404 路径探测与高频异常刷取</p></div></div>
            ${sus.length ? `
              <div class="sx-table-wrap"><table class="sx-table">
                <thead><tr><th>来源 IP & 关联账号</th><th>请求 / 失败</th><th>风险级别</th><th>操作</th></tr></thead>
                <tbody>${sus.slice(0, 20).map((ip) => `
                  <tr>
                    <td class="mono"><b>${esc(ip.ip)}</b><div style="font-size:10.5px;color:var(--muted);">${Array.isArray(ip.usernames) && ip.usernames.length ? "账号: " + esc(ip.usernames.join(", ")) : esc((ip.sample_paths || []).slice(0, 2).join(", "))}</div></td>
                    <td class="mono">${fmtNum(ip.total)} / ${fmtNum((ip.auth_fail || 0) + (ip.not_found_404 || 0))}</td>
                    <td><span class="sx-pill ${ip.risk_level === "high" ? "red" : (ip.risk_level === "medium" ? "amber" : "green")}">${esc(ip.risk_level || "low")} (${fmtNum(ip.risk_score || 0)})</span></td>
                    <td><button type="button" class="sx-btn sx-btn-xs sx-btn-danger" data-act="quick-block-ip" data-ip="${esc(ip.ip)}">封禁</button></td>
                  </tr>`).join("")}
                </tbody>
              </table></div>` : '<div class="sx-empty">当前窗口未发现可疑扫描或异常爆发 IP</div>'}
          </div>
        </div>`;
      bindTimelineHover(td.timeline, "sxTrafficTl");
      return;
    }

    if (sub === "blocklist") {
      const list = s.securityBlocklist || [];
      body.innerHTML = `
        <div class="sx-card" style="margin-bottom:12px;">
          <div class="sx-card-head"><div><h3>手动添加黑名单 IP</h3><p>加入后网关将在中间件层第一时间返回 403 阻断所有请求</p></div></div>
          <div class="sx-grid sx-g4" style="align-items:end;">
            <div class="sx-field" style="margin-bottom:0;"><label>目标 IP 地址 *</label><input id="sxSecBlockIp" class="sx-input sx-input-full mono" placeholder="例如 203.0.113.9" /></div>
            <div class="sx-field" style="margin-bottom:0;"><label>封禁时长（分钟，留空永久）</label><input id="sxSecBlockMin" class="sx-input sx-input-full mono" type="number" min="1" placeholder="60" /></div>
            <div class="sx-field" style="margin-bottom:0;"><label>封禁原因</label><input id="sxSecBlockReason" class="sx-input sx-input-full" value="异常高频扫描或恶意脚本" /></div>
            <button type="button" class="sx-btn sx-btn-danger" data-act="block-ip-submit">确认封禁 IP</button>
          </div>
        </div>
        <div class="sx-card">
          <div class="sx-card-head"><div><h3>生效中的黑名单列表</h3></div><span class="sx-pill red">${fmtNum(list.length)} 个生效中</span></div>
          ${list.length ? `
            <div class="sx-table-wrap"><table class="sx-table">
              <thead><tr><th>封禁 IP</th><th>封禁理由</th><th>到期时间</th><th>来源</th><th>操作</th></tr></thead>
              <tbody>${list.map((b) => `
                <tr>
                  <td class="mono"><b>${esc(b.ip)}</b></td>
                  <td>${esc(b.reason || "—")}</td>
                  <td class="mono">${b.expires_at ? esc(fmtTime(b.expires_at)) : '<span class="sx-pill red">永久</span>'}</td>
                  <td><span class="sx-pill">${esc(b.source || b.mode || "manual")}</span></td>
                  <td><button type="button" class="sx-btn sx-btn-xs" data-act="unblock-ip" data-ip="${esc(b.ip)}">解封</button></td>
                </tr>`).join("")}
              </tbody>
            </table></div>` : '<div class="sx-empty">黑名单为空</div>'}
        </div>`;
      return;
    }

    if (sub === "policy") {
      const d = getEffectiveSecurityDefaults();
      const p = Object.assign({}, d, s.securityPolicyData || {});
      const api = s.apiPolicyData || {};
      const locks = (s.trafficData && Array.isArray(s.trafficData.account_locks) && s.trafficData.account_locks) || [];
      const flagOptions = (Array.isArray(s.securityPolicyFlagOptions) && s.securityPolicyFlagOptions.length)
        ? s.securityPolicyFlagOptions
        : FALLBACK_BAN_FLAG_OPTIONS;
      const activeBanFlags = new Set(Array.isArray(p.auto_ban_flags) ? p.auto_ban_flags : d.auto_ban_flags);
      body.innerHTML = `
        <div class="sx-card" style="margin-bottom:14px;">
          <div class="sx-card-head"><div><h3>请求频率与点击规划配置</h3><p>查询、保存、模型提交和点击规划分别计数；修改后自动下发，客户端在下次刷新配置时生效。</p></div></div>
          <div class="sx-grid sx-g3">
            ${Object.entries(api.fields || {}).map(([key, field]) => `<div class="sx-field"><label for="sxApi_${esc(key)}">${esc(field[3])}</label><input id="sxApi_${esc(key)}" data-api-policy-key="${esc(key)}" class="sx-input sx-input-full mono" type="number" min="${Number(field[1])}" max="${Number(field[2])}" step="1" value="${Number(api.policy?.[key] ?? field[0])}" /></div>`).join("")}
          </div>
          <button type="button" class="sx-btn sx-btn-primary" data-act="save-api-policy">保存请求配置</button>
        </div>
        <div class="sx-grid sx-g-main">
          <div class="sx-card">
            <div class="sx-card-head">
              <div><h3>主动风控防御规则与代理可信策略</h3><p>支持热更新自动封禁阈值、触发信号开关、误封豁免与黑白名单规则（保存后立即生效）</p></div>
            </div>
            ${renderPolicySwitchRow({
              id: "sxSpAutoBan",
              checked: p.auto_ban_enabled !== false,
              title: "自动封禁高频恶意探测 IP",
              subtitle: "仅对下方勾选的「风控触发信号」累加计数；达窗口阈值后自动临时拉黑"
            })}
            <div class="sx-grid sx-g3" style="margin-top:10px;">
              <div class="sx-field"><label>自动封禁阈值 (次)</label><input id="sxSpBanTh" class="sx-input sx-input-full mono" type="number" min="5" max="5000" value="${Number(p.auto_ban_threshold ?? d.auto_ban_threshold)}" /></div>
              <div class="sx-field"><label>统计窗口 (秒)</label><input id="sxSpBanWin" class="sx-input sx-input-full mono" type="number" min="10" max="3600" value="${Number(p.auto_ban_window_sec ?? d.auto_ban_window_sec)}" /></div>
              <div class="sx-field"><label>自动封禁时长 (分钟)</label><input id="sxSpBanMin" class="sx-input sx-input-full mono" type="number" min="1" max="10080" value="${Number(p.auto_ban_minutes ?? d.auto_ban_minutes)}" /></div>
              <div class="sx-field"><label>IP 登录失败上限</label><input id="sxSpLoginFail" class="sx-input sx-input-full mono" type="number" min="3" max="200" value="${Number(p.login_max_failures ?? d.login_max_failures)}" /></div>
              <div class="sx-field"><label>同账号失败锁阈值</label><input id="sxSpAcctFail" class="sx-input sx-input-full mono" type="number" min="3" max="200" value="${Number(p.account_max_failures ?? d.account_max_failures)}" /></div>
              <div class="sx-field"><label>账号锁定窗口 (秒)</label><input id="sxSpLockWin" class="sx-input sx-input-full mono" type="number" min="10" max="86400" value="${Number(p.account_lock_window_sec ?? d.account_lock_window_sec)}" /></div>
            </div>

            <div style="margin:10px 0 6px;font-size:12px;font-weight:700;color:var(--text);">防误封豁免开关</div>
            ${renderPolicySwitchRow({
              id: "sxSpExemptAuth",
              checked: p.auto_ban_exempt_authenticated !== false,
              title: "已登录合法请求免自动封禁",
              subtitle: "持有有效会话或 API Token 的请求（哪怕触发 404/慢请求）不计入 IP 自动封禁"
            })}
            ${renderPolicySwitchRow({
              id: "sxSpExemptLoopback",
              checked: p.auto_ban_exempt_loopback !== false,
              title: "本机回环地址免自动封禁 (127.0.0.1 / ::1)",
              subtitle: "建议保持开启，避免本机直连调试误封"
            })}
            ${renderPolicySwitchRow({
              id: "sxSpScanRequireErr",
              checked: p.scan_require_error_status !== false,
              title: "仅 4xx/5xx 异常状态判定敏感路径扫描",
              subtitle: "开启后正常 200/304 响应不触发 vuln_scan_pattern（目录穿越 ../ 除外）"
            })}

            <div style="margin:12px 0 6px;font-size:12px;font-weight:700;color:var(--text);">计入自动封禁的风控触发信号</div>
            ${flagOptions.map((opt) => renderPolicySwitchRow({
              dataAttr: `data-sec-ban-flag="${esc(opt.key)}"`,
              checked: activeBanFlags.has(opt.key),
              title: opt.label,
              subtitle: opt.hint
            })).join("")}

            <div class="sx-grid sx-g2" style="margin-top:12px;">
              <div class="sx-field">
                <label for="sxSpWhitelistIps">免封禁 IP 白名单（每行或逗号分隔，支持末段通配 192.168.1.*）</label>
                <textarea id="sxSpWhitelistIps" class="sx-textarea" placeholder="例如：&#10;39.172.147.11&#10;192.168.1.*">${esc((p.auto_ban_whitelist_ips || []).join("\n"))}</textarea>
              </div>
              <div class="sx-field">
                <label for="sxSpWhitelistPaths">忽略检测路径白名单（每行一条，支持前缀通配 /assets/*）</label>
                <textarea id="sxSpWhitelistPaths" class="sx-textarea" placeholder="/config.json&#10;/favicon.ico&#10;/robots.txt">${esc((p.auto_ban_whitelist_paths || []).join("\n"))}</textarea>
              </div>
              <div class="sx-field">
                <label for="sxSpScanPatterns">高危扫描路径规则（正则/关键字，忽略大小写，每行一条）</label>
                <textarea id="sxSpScanPatterns" class="sx-textarea">${esc((p.scan_path_patterns || []).join("\n"))}</textarea>
              </div>
              <div class="sx-field">
                <label for="sxSpUaPatterns">异常扫描 UA 规则（仅 4xx/5xx 且非健康检查时触发，每行一条）</label>
                <textarea id="sxSpUaPatterns" class="sx-textarea">${esc((p.suspicious_ua_patterns || []).join("\n"))}</textarea>
              </div>
            </div>

            <div class="sx-grid sx-g2">
              <div class="sx-field">
                <label>反向代理信任模式</label>
                <select id="sxSpProxyMode" class="sx-select sx-input-full">
                  <option value="loopback" ${p.trust_proxy_mode === "loopback" ? "selected" : ""}>loopback（推荐：本机 Nginx/Caddy 反代）</option>
                  <option value="none" ${p.trust_proxy_mode === "none" ? "selected" : ""}>none（直连不信任 X-Forwarded-For）</option>
                  <option value="all" ${p.trust_proxy_mode === "all" ? "selected" : ""}>all（信任多层网关）</option>
                </select>
              </div>
              <div class="sx-field"><label>流量与调用日志留存天数（0 永久保留）</label><input id="sxSpRetain" class="sx-input sx-input-full mono" type="number" min="0" value="${Number(p.log_retention_days ?? 0)}" /></div>
            </div>
            <div class="sx-field"><label>可信反代 IP 白名单（每行或逗号分隔）</label><textarea id="sxSpProxies" class="sx-textarea">${esc((p.trusted_proxies || []).join("\n"))}</textarea></div>
            <div style="display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap;">
              <button type="button" class="sx-btn" data-act="reset-security-policy-defaults">恢复推荐宽松默认</button>
              <button type="button" class="sx-btn sx-btn-primary" data-act="save-security-policy">保存防线与风控规则</button>
            </div>
          </div>

          <div class="sx-card">
            <div class="sx-card-head"><div><h3>密码错锁账号列表</h3><p>触发连续错密保护的账号可一键提前解锁</p></div></div>
            ${locks.length ? `
              <div class="sx-table-wrap"><table class="sx-table">
                <thead><tr><th>用户名</th><th>解锁时间</th><th>操作</th></tr></thead>
                <tbody>${locks.map((l) => `
                  <tr>
                    <td><b>${esc(l.username || l.key)}</b></td>
                    <td class="mono">${esc(fmtTime(l.locked_until || l.expires_at))}</td>
                    <td><button type="button" class="sx-btn sx-btn-xs sx-btn-primary" data-act="unlock-account" data-user="${esc(l.username || l.key)}">立即解锁</button></td>
                  </tr>`).join("")}
                </tbody>
              </table></div>` : '<div class="sx-empty">当前没有被失败锁定的账号</div>'}
          </div>
        </div>`;
      return;
    }

    if (sub === "audit") {
      const ad = s.auditData || { logs: [], total: 0 };
      const logs = Array.isArray(ad.logs) ? ad.logs : [];
      const af = s.auditFilters || { username: "", q: "", date_from: "", date_to: "" };
      body.innerHTML = `
        <div class="sx-card">
          <div class="sx-toolbar">
            <div class="sx-toolbar-left">
              <input id="sxAuditUser" class="sx-input" style="width:140px;" type="search" placeholder="按操作账号..." value="${esc(af.username || "")}" />
              <input id="sxAuditSearch" class="sx-input" style="width:200px;" type="search" placeholder="搜索动作 / API 路径 / 资源..." value="${esc(af.q || "")}" />
              <label class="sx-time-label">起 <input id="sxAuditFrom" class="sx-input mono" type="date" value="${esc(af.date_from || "")}" /></label>
              <label class="sx-time-label">止 <input id="sxAuditTo" class="sx-input mono" type="date" value="${esc(af.date_to || "")}" /></label>
              <button type="button" class="sx-btn sx-btn-sm sx-btn-primary" data-act="apply-audit-filter">查询审计日志</button>
              ${(af.username || af.q || af.date_from || af.date_to) ? '<button type="button" class="sx-btn sx-btn-sm" data-act="reset-audit-filter">重置</button>' : ""}
            </div>
            <div class="sx-toolbar-left">
              <span class="mono" style="font-size:11.5px;color:var(--muted);">共 ${fmtNum(ad.total || logs.length)} 条操作留痕</span>
              <button type="button" class="sx-btn sx-btn-sm" data-act="export-audit-csv">导出审计 CSV</button>
            </div>
          </div>
          ${logs.length ? `
            <div class="sx-table-wrap"><table class="sx-table">
              <thead><tr><th>时间</th><th>操作账号</th><th>操作动作</th><th>完整请求 / 目标资源</th><th>操作</th></tr></thead>
              <tbody>${logs.map((l, idx) => `
                <tr class="clickable" data-act="open-audit-detail" data-idx="${idx}">
                  <td class="mono" style="white-space:nowrap;">${esc(fmtTime(l.created_at))}</td>
                  <td><b>${esc(l.username || ("#" + (l.user_id || 0)))}</b><div class="mono" style="font-size:10.5px;color:var(--muted);">${l.tenant_id ? "#" + l.tenant_id : "全站"} · ${esc(l.ip || "—")}</div></td>
                  <td><span class="sx-pill purple">${esc(l.action)}</span></td>
                  <td class="mono" style="max-width:340px;word-break:break-all;">${l.request_method ? renderMethodPill(l.request_method) + " " : ""}${esc(l.request_url || l.resource || "—")}</td>
                  <td><button type="button" class="sx-btn sx-btn-xs sx-btn-primary" data-act="open-audit-detail" data-idx="${idx}">完整报文</button></td>
                </tr>`).join("")}
              </tbody>
            </table></div>` : '<div class="sx-empty">暂无审计操作日志</div>'}
        </div>`;
      return;
    }

    const cfg = s.serverConfigData || {};
    const isHistoryMode = s.liveLogMode === "history";
    const modeSwitchHtml = `
      <div class="sx-seg-tabs">
        <button type="button" class="sx-seg-tab ${!isHistoryMode ? "active" : ""}" data-act="live-log-mode" data-mode="live">实时 SSE 流</button>
        <button type="button" class="sx-seg-tab ${isHistoryMode ? "active" : ""}" data-act="live-log-mode" data-mode="history">按时间回溯查询</button>
      </div>`;

    if (isHistoryMode) {
      const hd = s.liveHistoryData || { events: [], total_requests: 0, events_total: 0, page: 1, total_pages: 1, limit: 50, timeline: [] };
      const hf = s.liveHistoryFilters || { preset: "1h", minutes: "60", start_at: "", end_at: "", username: "", route_group: "", status: "", q: "", only_suspicious: false, page: 1, limit: 50 };
      const events = Array.isArray(hd.events) ? hd.events : [];
      const curPage = Math.max(1, Number(hd.page || hf.page || 1));
      const pageLimit = Math.max(10, Number(hd.limit || hf.limit || 50));
      const totalPages = Math.max(1, Number(hd.total_pages || 1));
      const eventsTotal = Number(hd.events_total !== undefined ? hd.events_total : events.length);
      const pageStart = eventsTotal ? ((curPage - 1) * pageLimit + 1) : 0;
      const pageEnd = Math.min(eventsTotal, (curPage - 1) * pageLimit + events.length);
      const activePreset = (hf.start_at || hf.end_at) ? "custom" : (hf.preset || "1h");
      const knownUsers = Array.from(new Set((s.allUsers || []).map((u) => String(u.username || "")).filter(Boolean))).sort();

      body.innerHTML = `
        <div class="sx-grid sx-g4" style="margin-bottom:14px;">
          <div class="sx-kpi">
            <div class="sx-kpi-label"><span>回溯窗口总请求</span><span class="sx-pill purple">持久化归档</span></div>
            <div class="sx-kpi-val">${fmtNum(hd.total_requests || 0)}</div>
            <div class="sx-kpi-sub">匹配当前条件 ${fmtNum(eventsTotal)} 条 · 活跃账号 ${fmtNum(hd.unique_users || 0)}</div>
          </div>
          <div class="sx-kpi">
            <div class="sx-kpi-label"><span>异常与拦截</span><span class="sx-pill amber">4xx / 5xx</span></div>
            <div class="sx-kpi-val">${fmtNum((hd.status_counts?.["401"] || 0) + (hd.status_counts?.["403"] || 0) + (hd.status_counts?.["404"] || 0) + (hd.status_counts?.["429"] || 0) + (hd.status_counts?.["5xx"] || 0))}</div>
            <div class="sx-kpi-sub">429 ${fmtNum(hd.status_counts?.["429"] || 0)} · 5xx ${fmtNum(hd.status_counts?.["5xx"] || 0)} · 402 ${fmtNum(hd.status_counts?.["402"] || 0)}</div>
          </div>
          <div class="sx-kpi">
            <div class="sx-kpi-label"><span>响应时延</span><span class="sx-pill">ms</span></div>
            <div class="sx-kpi-val">${fmtNum(hd.avg_latency_ms || 0)} <span style="font-size:13px;color:var(--muted);">ms</span></div>
            <div class="sx-kpi-sub">P95 ${fmtNum(hd.p95_latency_ms || 0)} ms · 唯一 IP ${fmtNum(hd.unique_ips || 0)}</div>
          </div>
          <div class="sx-kpi">
            <div class="sx-kpi-label"><span>控制台模式</span><span class="sx-pill cyan">历史时间回溯</span></div>
            <div style="margin-top:8px;">${modeSwitchHtml}</div>
          </div>
        </div>
        ${renderTrafficTimelineChart(hd.timeline, "sxHistTl", "历史控制台请求时序分布")}
        <div class="sx-card">
          <div class="sx-card-head">
            <div>
              <h3>后端流水按时间回溯控制台（traffic_archive）</h3>
              <p>可按分钟级起止时间回放全部历史 API 业务流水，点击任意行查看完整请求与响应报文</p>
            </div>
            ${modeSwitchHtml}
          </div>
          <div class="sx-timebar">
            <div class="sx-time-presets">
              <span style="font-size:11.5px;color:var(--muted);margin-right:2px;">时间窗口</span>
              ${[["15m", "近 15m"], ["1h", "近 1h"], ["6h", "近 6h"], ["today", "今日"], ["yesterday", "昨日"], ["24h", "近 24h"], ["7d", "近 7 天"], ["all", "全部历史"]].map(([k, lbl]) => `<button type="button" class="sx-btn sx-btn-xs ${activePreset === k ? "sx-btn-primary" : ""}" data-act="live-hist-preset" data-preset="${k}">${lbl}</button>`).join("")}
            </div>
            <div class="sx-time-inputs">
              <label class="sx-time-label">起 <input id="sxHistStartAt" class="sx-input mono" type="datetime-local" value="${esc(hf.start_at || "")}" /></label>
              <label class="sx-time-label">止 <input id="sxHistEndAt" class="sx-input mono" type="datetime-local" value="${esc(hf.end_at || "")}" /></label>
              <button type="button" class="sx-btn sx-btn-xs sx-btn-primary" data-act="apply-live-hist-filter">查询</button>
              <button type="button" class="sx-btn sx-btn-xs" data-act="reset-live-hist-filter">重置</button>
            </div>
          </div>
          <div class="sx-toolbar">
            <div class="sx-toolbar-left">
              <input id="sxHistUser" class="sx-input" list="sxHistUserList" style="width:140px;" placeholder="按账号过滤..." value="${esc(hf.username || "")}" />
              <datalist id="sxHistUserList">${knownUsers.map((un) => `<option value="${esc(un)}"></option>`).join("")}</datalist>
              <select id="sxHistGroup" class="sx-select">
                <option value="">全部业务模块</option>
                ${[["canvas", "自由画布"], ["ali1688", "1688 店铺矩阵"], ["dev3d", "3D 开发台"], ["mcp", "AI 助手 (MCP)"], ["toolbox", "AI 批图/文案"], ["image_edit", "AI 单图生成"], ["workbench", "商品档案"], ["client_auth", "客户账号与登录"], ["spacexist_admin", "管理后台"], ["api_other", "其他接口"]].map(([g, l]) => `<option value="${g}" ${hf.route_group === g ? "selected" : ""}>${l}</option>`).join("")}
              </select>
              <select id="sxHistStatus" class="sx-select">
                <option value="">全部状态</option>
                ${["2xx", "4xx", "5xx", "401", "402", "403", "404", "429"].map((st) => `<option value="${st}" ${hf.status === st ? "selected" : ""}>${st}</option>`).join("")}
              </select>
              <input id="sxHistQ" class="sx-input" style="width:200px;" placeholder="路径 / ReqID / 错误..." value="${esc(hf.q || "")}" />
              <label style="display:inline-flex;align-items:center;gap:4px;font-size:11.5px;color:var(--text2);cursor:pointer;">
                <input id="sxHistOnlyCore" type="checkbox" ${hf.only_core !== false ? "checked" : ""} /> 只看核心业务
              </label>
              <label style="display:inline-flex;align-items:center;gap:4px;font-size:11.5px;color:var(--text2);cursor:pointer;">
                <input id="sxHistOnlyErr" type="checkbox" ${hf.only_suspicious ? "checked" : ""} /> 仅看 4xx/5xx
              </label>
              <button type="button" class="sx-btn sx-btn-sm sx-btn-primary" data-act="apply-live-hist-filter">筛选</button>
            </div>
          </div>
          ${events.length ? `
            <div class="sx-table-wrap"><table class="sx-table">
              <thead><tr><th>时间 / ReqID</th><th>账号 & IP</th><th>状态 / 耗时</th><th>业务操作与请求路径</th><th>操作</th></tr></thead>
              <tbody>${events.map((e) => {
                const stNum = Number(e.status || 200);
                const stCls = stNum >= 500 ? "red" : (stNum >= 400 ? "amber" : "green");
                const fullUrl = e.url || e.path || "";
                const summaryText = summarizeTrafficEvent(e);
                return `
                  <tr class="clickable" data-act="open-traffic-detail" data-reqid="${esc(e.request_id || "")}" data-idx="-1">
                    <td class="mono" style="white-space:nowrap;">
                      <div><b>${esc(fmtTime(e.ts))}</b></div>
                      <div style="font-size:10.5px;color:var(--muted);">${esc(String(e.request_id || "—").slice(0, 14))}</div>
                    </td>
                    <td style="white-space:nowrap;">
                      ${e.username ? `<b>@${esc(e.username)}</b>` : '<span style="color:var(--muted);">匿名</span>'}
                      <div class="mono" style="font-size:10.5px;color:var(--muted);">${esc(e.ip || "—")}</div>
                    </td>
                    <td class="mono" style="white-space:nowrap;">
                      <span class="sx-pill ${stCls}">${stNum}</span>
                      <span style="margin-left:4px;font-size:11px;color:var(--muted);">${fmtNum(e.duration_ms || 0)} ms</span>
                    </td>
                    <td style="min-width:260px;">
                      <div class="sx-console-summary">${renderMethodPill(e.method)} <span style="margin-left:4px;">${esc(summaryText)}</span></div>
                      <div class="sx-console-path">${esc(fullUrl)}</div>
                      ${e.error_message && stNum >= 400 ? `<div style="font-size:10.5px;color:var(--red);margin-top:2px;">${esc(e.error_code ? `[${e.error_code}] ` : "")}${esc(e.error_message)}</div>` : ""}
                    </td>
                    <td style="white-space:nowrap;"><button type="button" class="sx-btn sx-btn-xs sx-btn-primary" data-act="open-traffic-detail" data-reqid="${esc(e.request_id || "")}" data-idx="-1">完整报文</button></td>
                  </tr>`;
              }).join("")}
              </tbody>
            </table></div>
            <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-top:12px;">
              <span class="mono" style="font-size:11.5px;color:var(--muted);">显示第 ${fmtNum(pageStart)} – ${fmtNum(pageEnd)} 条，共 ${fmtNum(eventsTotal)} 条 · 第 ${curPage} / ${totalPages} 页</span>
              <div style="display:flex;gap:6px;align-items:center;">
                <button type="button" class="sx-btn sx-btn-xs" data-act="live-hist-page" data-page="1" ${curPage <= 1 ? "disabled" : ""}>首页</button>
                <button type="button" class="sx-btn sx-btn-xs" data-act="live-hist-page" data-page="${curPage - 1}" ${curPage <= 1 ? "disabled" : ""}>上一页</button>
                <span class="mono" style="font-size:11.5px;font-weight:700;">${curPage} / ${totalPages}</span>
                <button type="button" class="sx-btn sx-btn-xs" data-act="live-hist-page" data-page="${curPage + 1}" ${curPage >= totalPages ? "disabled" : ""}>下一页</button>
                <button type="button" class="sx-btn sx-btn-xs" data-act="live-hist-page" data-page="${totalPages}" ${curPage >= totalPages ? "disabled" : ""}>末页</button>
              </div>
            </div>` : '<div class="sx-empty">当前时间窗口暂无归档请求流水</div>'}
        </div>`;
      bindTimelineHover(hd.timeline, "sxHistTl");
      return;
    }

    const logItems = (s.logsSnapshot && Array.isArray(s.logsSnapshot.logs) && s.logsSnapshot.logs) || [];
    const lf = s.liveLogFilters || { username: "", q: "", direction: "", mergeReq: true, hideStatic: true, hideAdminPoll: true, onlyErrors: false, paused: false };
    const uFilter = String(lf.username || "").trim().toLowerCase();
    const qFilter = String(lf.q || "").trim().toLowerCase();

    const filteredLogs = logItems.filter((entry) => {
      const dir = String(entry.direction || "INFO").toUpperCase();
      if (lf.hideStatic && isStaticNoise(entry)) return false;
      if (lf.hideAdminPoll !== false && isAdminPollNoise(entry)) return false;
      if (lf.mergeReq && !lf.direction && (dir === "RECEIVE" || dir === "RECEIVE BODY")) return false;
      if (lf.direction && dir !== lf.direction) return false;
      const st = entry.status !== null && entry.status !== undefined ? Number(entry.status) : null;
      const isErr = (st !== null && st >= 400) || dir === "ERROR";
      if (lf.onlyErrors && !isErr) return false;
      const actor = String(entry.username || (entry.payload && entry.payload.actor && entry.payload.actor.username) || "").toLowerCase();
      if (uFilter && !actor.includes(uFilter)) return false;
      if (qFilter) {
        const parsed = parseLiveEntryLine(entry);
        const hay = [entry.label, parsed.summary, entry.request_id, actor, entry.ip, st, entry.flow_label].map((x) => String(x || "").toLowerCase()).join(" ");
        if (!hay.includes(qFilter)) return false;
      }
      return true;
    }).slice(-200).reverse();

    const liveErrCnt = filteredLogs.filter((e) => (e.status !== null && e.status !== undefined && Number(e.status) >= 400) || String(e.direction || "").toUpperCase() === "ERROR").length;
    const liveDurs = filteredLogs.map((e) => e.duration_ms).filter((d) => d !== null && d !== undefined && Number.isFinite(Number(d))).map(Number);
    const liveAvgMs = liveDurs.length ? Math.round(liveDurs.reduce((a, b) => a + b, 0) / liveDurs.length) : 0;
    const liveUsers = Array.from(new Set(logItems.map((x) => x.username || (x.payload && x.payload.actor && x.payload.actor.username)).filter(Boolean))).sort();

    body.innerHTML = `
      <div class="sx-grid sx-g4" style="margin-bottom:14px;">
        <div class="sx-kpi">
          <div class="sx-kpi-label"><span>当前可见 / 内存缓冲</span><span class="sx-pill ${lf.paused ? "amber" : "green"}">${lf.paused ? "已暂停" : "SSE 推送中"}</span></div>
          <div class="sx-kpi-val">${fmtNum(filteredLogs.length)} <span style="font-size:13px;color:var(--muted);">/ ${fmtNum(logItems.length)}</span></div>
          <div class="sx-kpi-sub">运行模式 ${esc(cfg.config?.runtimeMode || cfg.runtimeMode || "cloud")}${lf.hideAdminPoll !== false ? " · 已过滤后台心跳" : ""}</div>
        </div>
        <div class="sx-kpi">
          <div class="sx-kpi-label"><span>异常事件 (4xx / 5xx)</span><span class="sx-pill ${liveErrCnt > 0 ? "red" : "green"}">${liveErrCnt > 0 ? "需关注" : "正常"}</span></div>
          <div class="sx-kpi-val" style="color:${liveErrCnt > 0 ? "var(--red)" : "var(--green)"};">${fmtNum(liveErrCnt)}</div>
          <div class="sx-kpi-sub">实时流中的错误响应与上游失败</div>
        </div>
        <div class="sx-kpi">
          <div class="sx-kpi-label"><span>可见请求平均耗时</span><span class="sx-pill">ms</span></div>
          <div class="sx-kpi-val">${fmtNum(liveAvgMs)} <span style="font-size:13px;color:var(--muted);">ms</span></div>
          <div class="sx-kpi-sub">基于当前展示的 ${fmtNum(liveDurs.length)} 条计时请求</div>
        </div>
        <div class="sx-kpi">
          <div class="sx-kpi-label"><span>想按时间查历史？</span><span class="sx-pill cyan">支持回溯</span></div>
          <div style="margin-top:8px;">${modeSwitchHtml}</div>
        </div>
      </div>
      <div class="sx-card">
        <div class="sx-card-head">
          <div>
            <h3>实时完整网络请求流（SSE Live Stream）</h3>
            <p>自动解析 HTTP Method 与中文业务摘要，默认隐藏后台 15s 心跳轮询；点击任意行查看完整 Req/Resp 报文</p>
          </div>
          <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
            ${modeSwitchHtml}
            <button type="button" class="sx-btn sx-btn-xs" data-act="toggle-live-logs-pause">${lf.paused ? "恢复推送" : "暂停滚动"}</button>
            <button type="button" class="sx-btn sx-btn-xs" data-act="clear-live-logs">清空视图</button>
          </div>
        </div>
        <div class="sx-toolbar" style="flex-wrap:wrap;">
          <div class="sx-toolbar-left" style="flex-wrap:wrap;gap:6px;">
            <input id="sxLiveUser" class="sx-input" list="sxLiveUserList" style="width:145px;" placeholder="按账号过滤..." value="${esc(lf.username || "")}" />
            <datalist id="sxLiveUserList">${liveUsers.map((un) => `<option value="${esc(un)}"></option>`).join("")}</datalist>
            <input id="sxLiveQ" class="sx-input" style="width:200px;" placeholder="搜索业务摘要 / 路径 / ReqID / IP..." value="${esc(lf.q || "")}" />
            <select id="sxLiveDir" class="sx-select">
              <option value="" ${!lf.direction ? "selected" : ""}>全部流向</option>
              <option value="SEND" ${lf.direction === "SEND" ? "selected" : ""}>SEND（完整 API 响应）</option>
              <option value="RECEIVE" ${lf.direction === "RECEIVE" ? "selected" : ""}>RECEIVE（请求进入）</option>
              <option value="OUTBOUND" ${lf.direction === "OUTBOUND" ? "selected" : ""}>OUTBOUND（上游请求）</option>
              <option value="UPSTREAM" ${lf.direction === "UPSTREAM" ? "selected" : ""}>UPSTREAM（上游返回）</option>
            </select>
            <label style="display:inline-flex;align-items:center;gap:4px;font-size:11.5px;color:var(--text2);cursor:pointer;">
              <input id="sxLiveMerge" type="checkbox" ${lf.mergeReq ? "checked" : ""} /> 只看完成结果
            </label>
            <label style="display:inline-flex;align-items:center;gap:4px;font-size:11.5px;color:var(--text2);cursor:pointer;">
              <input id="sxLiveHideStatic" type="checkbox" ${lf.hideStatic ? "checked" : ""} /> 隐藏静态资源
            </label>
            <label style="display:inline-flex;align-items:center;gap:4px;font-size:11.5px;color:var(--text2);cursor:pointer;">
              <input id="sxLiveHideAdminPoll" type="checkbox" ${lf.hideAdminPoll !== false ? "checked" : ""} /> 隐藏后台轮询
            </label>
            <label style="display:inline-flex;align-items:center;gap:4px;font-size:11.5px;color:var(--text2);cursor:pointer;">
              <input id="sxLiveOnlyErr" type="checkbox" ${lf.onlyErrors ? "checked" : ""} /> 仅看 4xx/5xx
            </label>
            <button type="button" class="sx-btn sx-btn-xs sx-btn-primary" data-act="apply-live-log-filter">应用筛选</button>
          </div>
        </div>
        ${filteredLogs.length ? `
          <div class="sx-table-wrap"><table class="sx-table">
            <thead><tr><th>完整时间 / ReqID</th><th>账号 (主键) & IP</th><th>状态 / 流向 / 耗时</th><th>业务摘要与请求路径</th><th>操作</th></tr></thead>
            <tbody>${filteredLogs.map((entry) => {
              const actor = entry.username || (entry.payload && entry.payload.actor && entry.payload.actor.username) || "";
              const st = entry.status !== null && entry.status !== undefined ? Number(entry.status) : null;
              const stCls = st !== null ? (st >= 500 ? "red" : (st >= 400 ? "amber" : "green")) : "purple";
              const fullTime = String(entry.time || "—");
              const parsed = parseLiveEntryLine(entry);
              return `
                <tr class="clickable" data-act="open-live-log-detail" data-reqid="${esc(entry.request_id || "")}" data-eid="${Number(entry.event_id || 0)}">
                  <td class="mono" style="white-space:nowrap;">
                    <div><b>${esc(fullTime)}</b></div>
                    <div style="font-size:10.5px;color:var(--muted);">${esc(String(entry.request_id || "—").slice(0, 14))}</div>
                  </td>
                  <td style="white-space:nowrap;">
                    ${actor ? `<b>@${esc(actor)}</b>` : '<span style="color:var(--muted);">匿名/系统</span>'}
                    <div class="mono" style="font-size:10.5px;color:var(--muted);">${esc(entry.ip || "—")}</div>
                  </td>
                  <td class="mono" style="white-space:nowrap;">
                    <div><span class="sx-pill ${stCls}">${st !== null ? st : esc(entry.direction || "INFO")}</span>${entry.duration_ms != null ? `<span style="margin-left:5px;font-size:11px;font-weight:700;">${fmtNum(entry.duration_ms)} ms</span>` : ""}</div>
                    <div style="font-size:10px;color:var(--muted);margin-top:2px;">${esc(entry.flow_label || entry.direction || "")}</div>
                  </td>
                  <td style="min-width:260px;">
                    <div class="sx-console-summary">${parsed.method ? renderMethodPill(parsed.method) + " " : ""}<span>${esc(parsed.summary)}</span></div>
                    <div class="sx-console-path">${esc(parsed.url || entry.label || "")}</div>
                  </td>
                  <td style="white-space:nowrap;">
                    <button type="button" class="sx-btn sx-btn-xs sx-btn-primary" data-act="open-live-log-detail" data-reqid="${esc(entry.request_id || "")}" data-eid="${Number(entry.event_id || 0)}">完整报文</button>
                  </td>
                </tr>`;
            }).join("")}
            </tbody>
          </table></div>` : '<div class="sx-empty">当前筛选下暂无实时网络请求（可切换到「按时间回溯查询」查看历史归档，或取消勾选「隐藏后台轮询」）</div>'}
      </div>`;
  }

  return {
    loadSecurityData,
    saveApiPolicy,
    renderSecurity,
    filterTrafficByAccount,
    filterTrafficByEndpoint,
    setTrafficPage,
    setTrafficTimePreset,
    resetTrafficFilters,
    exportTrafficJsonl,
    openTrafficDetailDrawer,
    openAuditDetailDrawer,
    openLiveLogDetailDrawer,
    setLiveLogMode,
    setLiveHistoryPreset,
    setLiveHistoryPage,
    resetLiveHistoryFilters,
    toggleLiveLogsPause,
    clearLiveLogsView,
    blockIpAddress,
    unblockIpAddress,
    unlockLockedAccount,
    saveSecurityPolicyConfig,
    resetSecurityPolicyDefaults,
    openTrafficAiDiagnosisDrawer,
    exportAuditLogsCsv,
    connectServerLogsSse
  };
}
