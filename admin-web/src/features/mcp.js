/** MCP & Agent governance view: Scoped API tokens with emergency revocation, invocation audit log, and capability catalog. */
export function registerMcpFeatures(adminContext) {
  const s = adminContext.state;
  const { esc, fmtNum, fmtTime, adminApi, openModal, closeModal, toast } = adminContext.actions;

  const MODULE_META = {
    identity: { label: "账号与额度", color: "purple" },
    products: { label: "商品档案", color: "green" },
    canvas: { label: "自由画布", color: "orange" },
    ali1688: { label: "1688 店铺矩阵", color: "cyan" },
    dev3d: { label: "3D 首饰开发台", color: "amber" },
    core: { label: "系统基础", color: "" }
  };

  const RISK_META = {
    read: { label: "只读", pill: "green", desc: "仅查询信息，不修改业务数据，不扣积分" },
    write: { label: "写入", pill: "cyan", desc: "会新建或修改租户自己的商品/画布/配置" },
    paid: { label: "扣积分", pill: "purple", desc: "调用上游 AI 生图或大模型，按单价消耗积分" },
    external_action: { label: "外部高危", pill: "orange", desc: "会操作外部 1688 店铺，直接上架必须人工确认 (confirm: true)" }
  };

  const SCOPE_LABELS = {
    "*": { label: "全部权限", cls: "orange" },
    "mcp:invoke": { label: "MCP 接入", cls: "purple" },
    "account:read": { label: "查看账号额度", cls: "" },
    "products:*": { label: "商品全部权限", cls: "green" },
    "products:read": { label: "查看商品", cls: "" },
    "products:write": { label: "编辑商品", cls: "green" },
    "canvas:*": { label: "画布全部权限", cls: "orange" },
    "canvas:read": { label: "查看画布", cls: "" },
    "canvas:write": { label: "编辑画布", cls: "cyan" },
    "canvas:run": { label: "画布 AI 生图", cls: "purple" },
    "ali1688:*": { label: "1688 全部权限", cls: "cyan" },
    "ali1688:read": { label: "查看 1688", cls: "" },
    "ali1688:scrape": { label: "1688 采集", cls: "cyan" },
    "ali1688:publish": { label: "1688 铺货", cls: "amber" },
    "ali1688:approve": { label: "1688 上架审批", cls: "amber" },
    "ali1688:orders": { label: "分店订单摘要", cls: "cyan" },
    "operations:*": { label: "店铺运营全部权限", cls: "amber" },
    "operations:read": { label: "运营查询", cls: "" },
    "operations:collect": { label: "运营采集", cls: "cyan" },
    "operations:edit": { label: "运营变更", cls: "amber" },
    "operations:approve": { label: "运营复核", cls: "amber" },
    "operations:export": { label: "运营导出", cls: "cyan" },
    "operations:orders": { label: "运营订单", cls: "cyan" },
    "operations:ship": { label: "发货待办", cls: "amber" },
    "operations:refund": { label: "退款待办", cls: "amber" },
    "operations:admin": { label: "运营规则管理", cls: "amber" },
    "operations:publish": { label: "运营上架待办", cls: "amber" },
    "operations:draft": { label: "运营草稿", cls: "amber" },
    "operations:image": { label: "运营制图", cls: "cyan" },
    "ali1688:traffic": { label: "1688 流量同步", cls: "cyan" },
    "dev3d:*": { label: "3D 全部权限", cls: "amber" },
    "dev3d:read": { label: "查看 3D", cls: "" },
    "dev3d:write": { label: "编辑 3D", cls: "amber" }
  };

  const ERROR_LABELS = {
    SCOPE_INSUFFICIENT: "令牌权限不足，已自动拒绝",
    EXTERNAL_ACTION_CONFIRMATION_REQUIRED: "直接上架未传人工确认 (confirm: true)，安全护栏已拦截",
    SUBSCRIPTION_EXPIRED: "客户套餐已到期",
    ACCOUNT_SUSPENDED: "客户账号已被停用",
    FEATURE_DISABLED: "当前套餐未开通该功能"
  };

  function renderScopePills(scopes) {
    const list = Array.isArray(scopes) ? scopes : [];
    if (!list.length) return '<span class="sx-pill">无权限</span>';
    if (list.includes("*")) {
      return '<span class="sx-pill orange" title="原始范围: *">全部权限</span>';
    }
    return list.slice(0, 6).map((sc) => {
      const meta = SCOPE_LABELS[sc] || { label: sc, cls: "" };
      return `<span class="sx-pill ${meta.cls}" title="原始范围: ${esc(sc)}">${esc(meta.label)}</span>`;
    }).join(" ") + (list.length > 6 ? ` <span class="sx-pill">+${list.length - 6}</span>` : "");
  }

  function renderOutcomePill(call) {
    const out = String(call.outcome || "ok");
    const reason = call.error_code ? (ERROR_LABELS[call.error_code] || call.error_code) : "";
    if (out === "ok") return '<span class="sx-pill green">执行成功</span>';
    if (out === "blocked") {
      return `<span class="sx-pill amber">安全拦截</span>${reason ? `<div style="font-size:10.5px;color:var(--muted);margin-top:3px;">${esc(reason)}</div>` : ""}`;
    }
    return `<span class="sx-pill red">执行失败</span>${reason ? `<div style="font-size:10.5px;color:var(--muted);margin-top:3px;">${esc(reason)}</div>` : ""}`;
  }

  async function loadMcpData() {
    s.mcpGovData = await adminApi("/mcp/overview");
    if (s.activeView === "mcp") renderMcp();
  }

  function openRevokeMcpTokenModal(tokenId, tokenName, username) {
    openModal(
      "确认停用外部授权令牌",
      `令牌将立即失效，使用该令牌的 AI 助手与脚本会马上断开访问。`,
      `
        <div style="padding:10px 12px;border-radius:8px;background:var(--panel2);border:1px solid var(--border);margin-bottom:14px;font-size:12.5px;">
          <div>所属客户：<b>${esc(username || "—")}</b></div>
          <div style="margin-top:4px;">令牌名称：<b>${esc(tokenName || ("令牌 #" + tokenId))}</b></div>
        </div>
        <div style="display:flex;justify-content:flex-end;gap:8px;">
          <button type="button" class="sx-btn" data-act="close-modal">取消</button>
          <button type="button" class="sx-btn sx-btn-danger" data-act="confirm-revoke-mcp-token" data-id="${Number(tokenId)}">确认立即停用</button>
        </div>`
    );
  }

  async function confirmRevokeMcpToken(tokenId) {
    await adminApi(`/mcp/tokens/${Number(tokenId)}/revoke`, { method: "POST" });
    closeModal();
    toast("已立即停用该授权令牌");
    await loadMcpData();
  }

  function renderTokensTab(data) {
    const tokens = Array.isArray(data.tokens) ? data.tokens : [];
    return `
      <div class="sx-card">
        <div class="sx-card-head">
          <div>
            <h3>全站外部 AI 助手授权令牌 (API / MCP Key)</h3>
            <p>客户在工作台创建独立令牌供 Claude / Cursor / 自动化脚本接入；发现泄露或滥用时，管理员可一键紧急停用。</p>
          </div>
          <span class="sx-pill purple">接入端点: POST /mcp</span>
        </div>
        ${tokens.length ? `
          <div class="sx-table-wrap"><table class="sx-table">
            <thead><tr><th>所属客户</th><th>令牌名称与前缀</th><th>授权权限范围</th><th>积分预算进度</th><th>最近使用 / 创建时间</th><th>状态</th><th>操作</th></tr></thead>
            <tbody>${tokens.map((t) => {
              const hasCap = t.max_credits !== null && t.max_credits !== undefined && Number(t.max_credits) > 0;
              const pct = hasCap ? Math.min(100, Math.round((Number(t.used_credits || 0) / Number(t.max_credits)) * 100)) : 0;
              const statusPill = t.is_active
                ? '<span class="sx-pill green">生效中</span>'
                : (t.is_revoked ? '<span class="sx-pill red">已停用</span>' : '<span class="sx-pill amber">已过期</span>');
              return `
                <tr>
                  <td><b>${esc(t.username)}</b> <span class="mono" style="color:var(--muted);">#${Number(t.tenant_id)}</span></td>
                  <td>
                    <div><b>${esc(t.name || "未命名令牌")}</b></div>
                    <div class="mono" style="font-size:11px;color:var(--muted);">${esc(t.key_prefix)}••••</div>
                  </td>
                  <td style="max-width:280px;"><div style="display:flex;gap:4px;flex-wrap:wrap;">${renderScopePills(t.scopes)}</div></td>
                  <td style="min-width:150px;">
                    ${hasCap ? `
                      <div class="mono" style="font-size:11px;margin-bottom:4px;">${fmtNum(t.used_credits)} / ${fmtNum(t.max_credits)} 积分 (${pct}%)</div>
                      <div class="sx-progress"><span class="${pct >= 90 ? "red" : "green"}" style="width:${pct}%;"></span></div>` : `<span class="mono" style="font-size:11.5px;color:var(--muted);">已用 ${fmtNum(t.used_credits)} · 不设单独上限</span>`}
                  </td>
                  <td class="mono" style="font-size:11px;">
                    <div>最近：${esc(fmtTime(t.last_used_at))}</div>
                    <div style="color:var(--muted);">创建：${esc(fmtTime(t.created_at))}</div>
                  </td>
                  <td>${statusPill}</td>
                  <td>
                    ${t.is_active
                      ? `<button type="button" class="sx-btn sx-btn-xs sx-btn-danger" data-act="revoke-mcp-token" data-id="${Number(t.id)}" data-name="${esc(t.name)}" data-user="${esc(t.username)}">立即停用</button>`
                      : '<span style="font-size:11px;color:var(--muted);">已失效</span>'}
                  </td>
                </tr>`;
            }).join("")}
            </tbody>
          </table></div>` : '<div class="sx-empty">目前还没有任何客户签发外部 AI 助手令牌</div>'}
      </div>`;
  }

  function renderCallsTab(data) {
    const calls = Array.isArray(data.recent_calls) ? data.recent_calls : [];
    return `
      <div class="sx-card">
        <div class="sx-card-head">
          <div>
            <h3>AI 助手最近调用与安全拦截记录</h3>
            <p>完整记录每一次外部 Agent 通过 MCP 调用业务工具的执行结果，包含权限拒绝与高危操作拦截。</p>
          </div>
          <span class="sx-pill">展示最近 ${fmtNum(calls.length)} 条</span>
        </div>
        ${calls.length ? `
          <div class="sx-table-wrap"><table class="sx-table">
            <thead><tr><th>调用时间</th><th>客户账号</th><th>调用能力与模块</th><th>风险分级</th><th>结果与拦截原因</th><th>耗时</th></tr></thead>
            <tbody>${calls.map((c) => {
              const mod = MODULE_META[c.module] || MODULE_META.core;
              const risk = RISK_META[c.risk] || RISK_META.read;
              return `
                <tr>
                  <td class="mono" style="font-size:11px;">${esc(fmtTime(c.created_at))}</td>
                  <td>
                    <b>${esc(c.username)}</b>
                    <div style="font-size:10.5px;color:var(--muted);">${c.actor_type === "mcp" ? `令牌 #${c.api_token_id || "—"}` : "网页会话"}</div>
                  </td>
                  <td>
                    <div class="mono" style="font-weight:700;">${esc(c.tool)}</div>
                    <span class="sx-pill ${mod.color}" style="margin-top:3px;">${esc(mod.label)}</span>
                  </td>
                  <td><span class="sx-pill ${risk.pill}">${esc(risk.label)}</span></td>
                  <td>${renderOutcomePill(c)}</td>
                  <td class="mono">${c.duration_ms !== null && c.duration_ms !== undefined ? (fmtNum(c.duration_ms) + " ms") : "—"}</td>
                </tr>`;
            }).join("")}
            </tbody>
          </table></div>` : '<div class="sx-empty">还没有收到过 MCP 工具调用记录</div>'}
      </div>`;
  }

  function renderToolsTab(data) {
    const caps = Array.isArray(data.capabilities) ? data.capabilities : [];
    const resources = Array.isArray(data.resources) ? data.resources : [];
    const providers = Array.isArray(data.downstream_providers) ? data.downstream_providers : [];

    const guardrailBanner = `
      <div class="sx-card" style="margin-bottom:12px;">
        <div class="sx-card-head">
          <div>
            <h3>四级安全护栏说明</h3>
            <p>所有开放给外部 AI 助手的工具均按风险分级管控，确保 Agent 不会越权扣费或误上架线上店铺。</p>
          </div>
          <span class="sx-pill green">租户强隔离</span>
        </div>
        <div class="sx-grid sx-g4">
          ${Object.entries(RISK_META).map(([, meta]) => `
            <div style="padding:10px 12px;border-radius:8px;background:var(--panel2);border:1px solid var(--border);">
              <span class="sx-pill ${meta.pill}">${esc(meta.label)}</span>
              <div style="font-size:11.5px;color:var(--muted);margin-top:6px;line-height:1.5;">${esc(meta.desc)}</div>
            </div>`).join("")}
        </div>
      </div>`;

    const downstreamCard = `
      <div class="sx-card" style="margin-bottom:12px;">
        <div class="sx-card-head">
          <div>
            <h3>已接入的下游外部 MCP 服务</h3>
            <p>由星绘后端统一托管并调度的本地或第三方 MCP 节点</p>
          </div>
        </div>
        ${providers.length ? `
          <div class="sx-grid sx-g2">
            ${providers.map((p) => `
              <div style="padding:12px;border-radius:8px;background:var(--panel2);border:1px solid var(--border);">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
                  <b>${esc(p.name)}</b>
                  <span class="sx-pill ${p.connected ? "green" : "amber"}">${p.connected ? "已注册接入" : "未连接"}</span>
                </div>
                <div style="font-size:11.5px;color:var(--muted);margin-top:6px;">${esc(p.description || "—")}</div>
                <div class="mono" style="font-size:10.5px;color:var(--muted);margin-top:6px;">标识: ${esc(p.id)} · 协议: ${esc(p.transport)}</div>
              </div>`).join("")}
          </div>` : '<div class="sx-empty">暂无外部下游 MCP 节点</div>'}
      </div>`;

    const grouped = new Map();
    for (const c of caps) {
      const k = c.module || "core";
      if (!grouped.has(k)) grouped.set(k, []);
      grouped.get(k).push(c);
    }

    const groupsHtml = Array.from(grouped.entries()).map(([modKey, list]) => {
      const mod = MODULE_META[modKey] || { label: modKey, color: "" };
      return `
        <div class="sx-card" style="margin-bottom:12px;">
          <div class="sx-card-head">
            <div>
              <h3>${esc(mod.label)}（${list.length} 项工具）</h3>
            </div>
            <span class="sx-pill ${mod.color}">${esc(modKey)}</span>
          </div>
          <div class="sx-table-wrap"><table class="sx-table">
            <thead><tr><th>工具名称</th><th>说明</th><th>风险分级</th><th>所需令牌权限</th></tr></thead>
            <tbody>${list.map((c) => {
              const risk = RISK_META[c.risk] || RISK_META.read;
              const scMeta = SCOPE_LABELS[c.scope] || { label: c.scope || "登录即可", cls: "" };
              return `
                <tr>
                  <td>
                    <b>${esc(c.title)}</b>
                    <div class="mono" style="font-size:10.5px;color:var(--muted);">${esc(c.mcp_name)}</div>
                  </td>
                  <td style="font-size:12px;color:var(--text2);">${esc(c.description || "—")}</td>
                  <td><span class="sx-pill ${risk.pill}">${esc(risk.label)}</span></td>
                  <td><span class="sx-pill ${scMeta.cls}" title="${esc(c.scope || "")}">${esc(scMeta.label)}</span></td>
                </tr>`;
            }).join("")}
            </tbody>
          </table></div>
        </div>`;
    }).join("");

    const resourcesCard = resources.length ? `
      <div class="sx-card">
        <div class="sx-card-head">
          <div>
            <h3>只读上下文资源（${resources.length} 项）</h3>
            <p>供外部 AI 助手直接读取业务摘要，无需额外调用查询工具</p>
          </div>
        </div>
        <div class="sx-table-wrap"><table class="sx-table">
          <thead><tr><th>资源名称</th><th>资源地址 (URI)</th><th>用途说明</th></tr></thead>
          <tbody>${resources.map((r) => `
            <tr>
              <td><b>${esc(r.name)}</b></td>
              <td class="mono" style="font-size:11.5px;">${esc(r.uri)}</td>
              <td style="font-size:12px;color:var(--text2);">${esc(r.description || "—")}</td>
            </tr>`).join("")}
          </tbody>
        </table></div>
      </div>` : "";

    return guardrailBanner + downstreamCard + groupsHtml + resourcesCard;
  }

  function renderMcp() {
    const body = document.getElementById("sxViewBody");
    if (!body) return;
    const data = s.mcpGovData;
    if (!data) {
      body.innerHTML = '<div class="sx-card"><div class="sx-empty">正在加载 AI 助手 (MCP) 治理数据...</div></div>';
      return;
    }
    const sum = data.summary || {};
    const sub = s.subTabs.mcp || "tokens";

    const kpisHtml = `
      <div class="sx-grid sx-g4" style="margin-bottom:14px;">
        <div class="sx-kpi">
          <div class="sx-kpi-label"><span>已开放 AI 工具</span><span class="sx-pill purple">${fmtNum(sum.resources_total)} 项只读资源</span></div>
          <div class="sx-kpi-val">${fmtNum(sum.tools_total)} <span style="font-size:14px;color:var(--muted);">个</span></div>
          <div class="sx-kpi-sub">只读 ${fmtNum(sum.risk_counts?.read)} · 写入 ${fmtNum(sum.risk_counts?.write)} · 扣分 ${fmtNum(sum.risk_counts?.paid)} · 高危 ${fmtNum(sum.risk_counts?.external_action)}</div>
        </div>
        <div class="sx-kpi">
          <div class="sx-kpi-label"><span>生效授权令牌</span><span class="sx-pill green">按模块限权</span></div>
          <div class="sx-kpi-val">${fmtNum(sum.tokens_active)} <span style="font-size:14px;color:var(--muted);">/ ${fmtNum(sum.tokens_total)}</span></div>
          <div class="sx-kpi-sub">全站客户签发的 API / MCP Key 数量</div>
        </div>
        <div class="sx-kpi">
          <div class="sx-kpi-label"><span>近 24 小时助手调用</span><span class="sx-pill cyan">实时审计</span></div>
          <div class="sx-kpi-val">${fmtNum(sum.calls_24h)} <span style="font-size:14px;color:var(--muted);">次</span></div>
          <div class="sx-kpi-sub">执行异常 ${fmtNum(sum.errors_24h)} 次</div>
        </div>
        <div class="sx-kpi">
          <div class="sx-kpi-label"><span>安全护栏拦截</span><span class="sx-pill ${Number(sum.blocked_24h || 0) > 0 ? "amber" : "green"}">${Number(sum.blocked_24h || 0) > 0 ? "已成功拦截" : "无违规"}</span></div>
          <div class="sx-kpi-val">${fmtNum(sum.blocked_24h)} <span style="font-size:14px;color:var(--muted);">次</span></div>
          <div class="sx-kpi-sub">包含权限不足与未确认直接上架拦截</div>
        </div>
      </div>`;

    let content = "";
    if (sub === "calls") content = renderCallsTab(data);
    else if (sub === "tools") content = renderToolsTab(data);
    else content = renderTokensTab(data);

    body.innerHTML = kpisHtml + content;
  }

  return {
    loadMcpData,
    renderMcp,
    openRevokeMcpTokenModal,
    confirmRevokeMcpToken
  };
}
