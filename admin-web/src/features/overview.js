/** Overview dashboard: human-readable business KPIs, trend chart, workflow funnel, module activity & system health. */
export function registerOverviewFeatures(adminContext) {
  const s = adminContext.state;
  const { esc, fmtNum, fmtMb, fmtTime, adminApi, toast } = adminContext.actions;

  async function loadOverview() {
    const days = Number(s.overviewDays || 14);
    const ov = await adminApi("/overview?days=" + days);
    s.overviewData = ov;
    if (s.activeView === "overview") renderOverview();
  }

  function setOverviewDays(days) {
    s.overviewDays = [1, 7, 14, 30].includes(Number(days)) ? Number(days) : 14;
    loadOverview().catch((e) => toast(e.message, false));
  }

  function fmtLatency(ms) {
    if (ms === null || ms === undefined || !Number.isFinite(Number(ms))) return "暂无数据";
    const val = Number(ms);
    if (val >= 1000) return (val / 1000).toFixed(1) + " 秒";
    return Math.round(val) + " 毫秒";
  }

  function renderTrendBars(trends, is24h) {
    const list = Array.isArray(trends) ? trends : [];
    if (!list.length) return '<div class="sx-empty">暂无业务调用趋势数据</div>';
    const maxVal = Math.max(
      1,
      ...list.map((d) => Number(d.image_gen || 0) + Number(d.copy_vlm || 0) + Number(d.mcp_calls || 0) + Number(d.products_added || 0))
    );
    const cols = list.map((d, idx) => {
      const img = Number(d.image_gen || 0);
      const copy = Number(d.copy_vlm || 0);
      const mcp = Number(d.mcp_calls || 0);
      const prod = Number(d.products_added || 0);
      const tot = img + copy + mcp + prod;
      const pct = tot > 0 ? Math.max(5, Math.round((tot / maxVal) * 100)) : 0;
      const segH = (n) => (tot > 0 && n > 0 ? Math.max(3, Math.round((n / tot) * pct)) : 0);
      const title = `${d.full_label || d.date}\nAI 生图: ${img} 次\n文案与策划: ${copy} 次\nMCP 助手调用: ${mcp} 次\n新增商品档案: ${prod} 件`;
      const showLbl = !is24h || idx % 3 === 0 || idx === list.length - 1;
      const lbl = showLbl ? (d.label || d.date) : "";
      return `
        <div class="sx-bar-col" title="${esc(title)}">
          <div class="sx-bar-stack">
            ${prod > 0 ? `<div class="sx-bar-seg product" style="height:${segH(prod)}%"></div>` : ""}
            ${mcp > 0 ? `<div class="sx-bar-seg mcp" style="height:${segH(mcp)}%"></div>` : ""}
            ${copy > 0 ? `<div class="sx-bar-seg copy" style="height:${segH(copy)}%"></div>` : ""}
            ${img > 0 ? `<div class="sx-bar-seg image" style="height:${segH(img)}%"></div>` : ""}
          </div>
          <span class="sx-bar-lbl" style="${is24h ? "font-size:9.5px;min-height:13px;" : ""}">${esc(lbl)}</span>
        </div>`;
    }).join("");
    return `
      <div class="sx-chart-box">${cols}</div>
      <div style="display:flex;gap:14px;flex-wrap:wrap;padding-top:10px;font-size:11.5px;color:var(--muted);">
        <span><span class="sx-dot" style="display:inline-block;background:var(--accent);margin-right:5px;"></span>AI 生图</span>
        <span><span class="sx-dot" style="display:inline-block;background:var(--cyan);margin-right:5px;"></span>文案与视觉策划</span>
        <span><span class="sx-dot" style="display:inline-block;background:var(--purple);margin-right:5px;"></span>MCP 助手调用</span>
        <span><span class="sx-dot" style="display:inline-block;background:var(--green);margin-right:5px;"></span>新增商品档案</span>
      </div>`;
  }

  function renderWorkflowCard(ov) {
    const f = ov.funnel || {};
    const saved = Math.max(0, Number(f.saved_products || 0));
    const boards = Math.max(0, Number(f.canvas_boards || 0));
    const aiImgs = Math.max(0, Number(f.ai_succeeded_images || 0));
    const pubTasks = Math.max(0, Number(f.ali1688_publish_tasks || 0));
    const base = Math.max(1, saved, boards, aiImgs, pubTasks);
    const bar = (label, val, unit, color) => {
      const pct = val > 0 ? Math.max(4, Math.min(100, Math.round((val / base) * 100))) : 0;
      return `
        <div class="sx-funnel-row">
          <span style="color:var(--text2);font-weight:600;">${esc(label)}</span>
          <div class="sx-progress"><span style="width:${pct}%;background:${color};"></span></div>
          <span class="mono" style="text-align:right;font-weight:700;">${fmtNum(val)} ${esc(unit)}</span>
        </div>`;
    };

    const succ = Number(f.ai_succeeded_tasks || 0);
    const fail = Number(f.ai_failed_tasks || 0);
    const totalDone = succ + fail;
    const successRate = totalDone > 0 ? Number(((succ / totalDone) * 100).toFixed(1)) : null;

    return `
      <div class="sx-card">
        <div class="sx-card-head">
          <div>
            <h3>从创作到 1688 铺货业务链路</h3>
            <p>直观查看全站商品建档、画布创作、AI 出图与多店铺货的推进情况</p>
          </div>
          <span class="sx-pill green">实时统计</span>
        </div>
        ${bar("商品档案库", saved, "件", "var(--green)")}
        ${bar("自由画布项目", boards, "块", "var(--accent)")}
        ${bar("AI 成功生图", aiImgs, "次", "var(--cyan)")}
        ${bar("1688 铺货任务", pubTasks, "条", "var(--purple)")}
        <div class="sx-grid sx-g3" style="margin-top:14px;">
          <div style="padding:10px;border-radius:8px;background:var(--panel2);border:1px solid var(--border);">
            <div style="font-size:11px;color:var(--muted);">AI 生图成功率</div>
            <div class="mono" style="font-size:16px;font-weight:700;margin-top:3px;color:${successRate === null ? "var(--text)" : (successRate >= 85 ? "var(--green)" : (successRate >= 50 ? "var(--amber)" : "var(--red)"))};">${successRate === null ? "暂无记录" : (successRate + "%")}</div>
            <div style="font-size:10.5px;color:var(--muted);">成功 ${fmtNum(succ)} 次 · 失败 ${fmtNum(fail)} 次</div>
          </div>
          <div style="padding:10px;border-radius:8px;background:var(--panel2);border:1px solid var(--border);">
            <div style="font-size:11px;color:var(--muted);">近 30 天失败自动退分</div>
            <div class="mono" style="font-size:16px;font-weight:700;margin-top:3px;color:var(--green);">${Number(f.auto_refund_rate_pct || 0)}%</div>
            <div style="font-size:10.5px;color:var(--muted);">退回 ${fmtNum(f.auto_refund_count_30d)} 笔 · 共 ${fmtNum(f.auto_refund_credits_30d)} 积分</div>
          </div>
          <div style="padding:10px;border-radius:8px;background:var(--panel2);border:1px solid var(--border);">
            <div style="font-size:11px;color:var(--muted);">近 24h 模型响应速度</div>
            <div class="mono" style="font-size:16px;font-weight:700;margin-top:3px;">${esc(fmtLatency(f.avg_inference_ms_24h))}</div>
            <div style="font-size:10.5px;color:var(--muted);">生图与文案请求平均耗时</div>
          </div>
        </div>
      </div>`;
  }

  function renderModuleActivityCard(ov) {
    const mod = ov.modules || {};
    const rows = [
      { label: "AI 生图调用", val: Number(mod.image_gen || 0), unit: "次", color: "var(--accent)" },
      { label: "文案与视觉策划", val: Number(mod.copy_vlm || 0), unit: "次", color: "var(--cyan)" },
      { label: "新建自由画布", val: Number(mod.canvas_boards || 0), unit: "块", color: "var(--accent2)" },
      { label: "新增商品档案", val: Number(mod.products_added || 0), unit: "件", color: "var(--green)" },
      { label: "1688 同行采集", val: Number(mod.ali1688_scrapes || 0), unit: "次", color: "var(--purple)" },
      { label: "1688 多店铺货", val: Number(mod.ali1688_publishes || 0), unit: "条", color: "var(--purple)" },
      { label: "3D 首饰开发", val: Number(mod.dev3d_tasks || 0), unit: "次", color: "var(--amber)" },
      { label: "MCP 助手调用", val: Number(mod.mcp_calls || 0), unit: "次", color: "var(--cyan)" }
    ];
    const maxV = Math.max(1, ...rows.map((r) => r.val));
    const is24h = Number(s.overviewDays) === 1 || ov.granularity === "hour";
    return `
      <div class="sx-card">
        <div class="sx-card-head">
          <div>
            <h3>${is24h ? "近 24 小时各业务模块使用热度" : `近 ${Number(s.overviewDays || 14)} 天各业务模块使用热度`}</h3>
            <p>期间全站共消耗 ${fmtNum(mod.credits_spent)} 积分 · 统计来自真实业务记录</p>
          </div>
        </div>
        ${rows.map((r) => `
          <div style="margin-bottom:9px;">
            <div style="display:flex;justify-content:space-between;font-size:11.5px;margin-bottom:4px;">
              <span>${esc(r.label)}</span>
              <span class="mono" style="font-weight:700;">${fmtNum(r.val)} ${esc(r.unit)}</span>
            </div>
            <div class="sx-progress"><span style="width:${r.val > 0 ? Math.max(3, Math.min(100, Math.round((r.val / maxV) * 100))) : 0}%;background:${r.color};"></span></div>
          </div>`).join("")}
      </div>`;
  }

  function renderOverview() {
    const body = document.getElementById("sxViewBody");
    if (!body) return;
    const ov = s.overviewData;
    if (!ov) {
      body.innerHTML = '<div class="sx-card"><div class="sx-empty">正在加载控制台总览数据...</div></div>';
      return;
    }
    const k = ov.kpis || {};
    const eng = ov.engineering || {};
    const ch = eng.channels || {};
    const dist = ov.plan_distribution || {};
    const sec = ov.traffic_security || {};
    const chActiveTotal = Number(ch.image_active || 0) + Number(ch.kimi_active || 0);
    const chAllTotal = Number(ch.image_total || 0) + Number(ch.kimi_total || 0);
    const shopTotal = Number(k.ali1688_shops_total || 0);
    const shopOnline = Number(k.ali1688_shops_online || 0);
    const shopWarn = Number(k.ali1688_shops_warn || 0);
    const shopPill = shopWarn > 0
      ? `<span class="sx-pill amber">${fmtNum(shopWarn)} 店需验证</span>`
      : (shopTotal === 0 ? '<span class="sx-pill">暂未绑定</span>' : `<span class="sx-pill green">在线 ${fmtNum(shopOnline)} 店</span>`);

    const kpisHtml = `
      <div class="sx-grid sx-g4" style="margin-bottom:14px;">
        <div class="sx-kpi clickable" style="cursor:pointer;" data-act="go-view" data-view="users" title="点击管理全部客户账号与在线设备">
          <div class="sx-kpi-label"><span>客户与核心资产</span><span class="sx-pill orange">在线 ${fmtNum(k.active_devices)} 设备</span></div>
          <div class="sx-kpi-val">${fmtNum(k.active_users)} <span style="font-size:14px;color:var(--muted);">/ ${fmtNum(k.total_users)} 人</span></div>
          <div class="sx-kpi-sub">商品 ${fmtNum(k.total_products)} · 画布 ${fmtNum(k.canvas_boards)} · 3D 方案 ${fmtNum(k.dev3d_schemes)}</div>
        </div>
        <div class="sx-kpi clickable" style="cursor:pointer;" data-act="go-view" data-view="billing" data-sub="ledger" title="点击查看今日积分消耗明细">
          <div class="sx-kpi-label"><span>今日积分消耗</span><span class="sx-pill purple">全站余额 ${fmtNum(k.total_credits_balance)}</span></div>
          <div class="sx-kpi-val">${fmtNum(k.credits_spent_today)} <span style="font-size:14px;color:var(--muted);">积分</span></div>
          <div class="sx-kpi-sub">AI 生图 ${fmtNum(k.image_calls_today)} 次 · 文案策划 ${fmtNum(k.copy_calls_today)} 次</div>
        </div>
        <div class="sx-kpi clickable" style="cursor:pointer;" data-act="go-view" data-view="assets" data-sub="ali1688" title="点击进入 1688 店铺矩阵状态大盘">
          <div class="sx-kpi-label"><span>1688 店铺矩阵</span>${shopPill}</div>
          <div class="sx-kpi-val">${fmtNum(shopOnline)} <span style="font-size:14px;color:var(--muted);">/ ${fmtNum(shopTotal)} 店</span></div>
          <div class="sx-kpi-sub">采集进行中 ${fmtNum(k.ali1688_scrape_active)} · 铺货中 ${fmtNum(k.ali1688_publish_active)} · 同行 ${fmtNum(k.ali1688_companies_total)} 家 →</div>
        </div>
        <div class="sx-kpi clickable" style="cursor:pointer;" data-act="go-view" data-view="mcp" data-sub="tokens" title="点击查看 MCP 授权令牌与 AI 模型渠道状态">
          <div class="sx-kpi-label"><span>AI 渠道与 MCP 助手</span><span class="sx-pill ${chActiveTotal > 0 ? "green" : "amber"}">${chActiveTotal > 0 ? `渠道 ${chActiveTotal}/${chAllTotal}` : "渠道待配置"}</span></div>
          <div class="sx-kpi-val">${fmtNum(k.active_api_tokens)} <span style="font-size:14px;color:var(--muted);">个令牌</span></div>
          <div class="sx-kpi-sub">近 24h MCP 调用 ${fmtNum(k.mcp_calls_24h)} 次${Number(k.mcp_blocked_24h || 0) > 0 ? ` · <span style="color:var(--amber);">拦截 ${fmtNum(k.mcp_blocked_24h)} 次</span>` : " · 安全护栏正常"}</div>
        </div>
      </div>`;

    const is24h = Number(s.overviewDays) === 1 || ov.granularity === "hour";
    const trendCard = `
      <div class="sx-card">
        <div class="sx-card-head">
          <div>
            <h3>${is24h ? "近 24 小时业务调用趋势" : `近 ${Number(s.overviewDays || 14)} 天业务调用趋势`}</h3>
            <p>最近刷新：${esc(fmtTime(ov.generated_at))}（鼠标悬停柱状图可看各项明细）</p>
          </div>
          <div style="display:flex;gap:6px;">
            ${[[1, "24 小时"], [7, "7 天"], [14, "14 天"], [30, "30 天"]].map(([d, label]) => `<button type="button" class="sx-btn sx-btn-xs ${Number(s.overviewDays) === d ? "sx-btn-primary" : ""}" data-act="overview-days" data-days="${d}">${label}</button>`).join("")}
          </div>
        </div>
        ${renderTrendBars(ov.trends, is24h)}
      </div>`;

    const planCard = `
      <div class="sx-card">
        <div class="sx-card-head">
          <div>
            <h3>套餐分布与到期提醒</h3>
            <p>3 天内到期 ${fmtNum(dist.expiring_soon)} · 已过期 ${fmtNum(dist.expired)} · 已停用 ${fmtNum(dist.suspended)}</p>
          </div>
          <button type="button" class="sx-btn sx-btn-xs" data-act="go-view" data-view="users">管理账号 →</button>
        </div>
        <div class="sx-grid sx-g3" style="margin-bottom:12px;">
          <div style="padding:8px 10px;border-radius:8px;background:var(--panel2);border:1px solid var(--border);"><div style="font-size:11px;color:var(--muted);">试用版</div><div class="mono" style="font-size:17px;font-weight:700;">${fmtNum(dist.trial)}</div></div>
          <div style="padding:8px 10px;border-radius:8px;background:var(--panel2);border:1px solid var(--border);"><div style="font-size:11px;color:var(--muted);">基础版</div><div class="mono" style="font-size:17px;font-weight:700;">${fmtNum(dist.basic)}</div></div>
          <div style="padding:8px 10px;border-radius:8px;background:var(--panel2);border:1px solid var(--border);"><div style="font-size:11px;color:var(--muted);">专业版</div><div class="mono" style="font-size:17px;font-weight:700;color:var(--accent2);">${fmtNum(dist.pro)}</div></div>
        </div>
        ${Array.isArray(ov.expiring_soon_list) && ov.expiring_soon_list.length ? `
          <div class="sx-table-wrap">
            <table class="sx-table">
              <thead><tr><th>客户</th><th>当前套餐</th><th>到期时间</th><th>操作</th></tr></thead>
              <tbody>
                ${ov.expiring_soon_list.slice(0, 6).map((x) => `
                  <tr>
                    <td><b>${esc(x.username)}</b></td>
                    <td><span class="sx-pill">${esc(x.plan_name || x.plan_code)}</span></td>
                    <td class="mono">${esc(fmtTime(x.expires_at))}</td>
                    <td><button type="button" class="sx-btn sx-btn-xs" data-act="open-user" data-id="${Number(x.user_id)}">去续费</button></td>
                  </tr>`).join("")}
              </tbody>
            </table>
          </div>` : '<div class="sx-empty" style="padding:14px;">未来 3 天没有即将到期的客户主账号</div>'}
      </div>`;

    const topTenants = Array.isArray(ov.top_tenants_today) ? ov.top_tenants_today : [];
    const tenantsCard = `
      <div class="sx-card">
        <div class="sx-card-head">
          <div>
            <h3>今日活跃客户</h3>
            <p>按今日积分消耗与 AI / MCP 调用活跃度排序</p>
          </div>
          <button type="button" class="sx-btn sx-btn-xs" data-act="go-view" data-view="billing" data-sub="customers">全部账单 →</button>
        </div>
        ${topTenants.length ? `
          <div class="sx-table-wrap"><table class="sx-table">
            <thead><tr><th>客户账号</th><th>套餐</th><th>今日耗积分</th><th>生图 / 文案</th><th>MCP 调用</th></tr></thead>
            <tbody>${topTenants.map((t) => `
              <tr>
                <td><b>${esc(t.username)}</b> <span class="mono" style="color:var(--muted);">#${Number(t.tenant_id)}</span></td>
                <td><span class="sx-pill">${esc(t.plan_name || t.plan_code || "—")}</span></td>
                <td class="mono" style="font-weight:700;color:var(--accent2);">${fmtNum(t.credits_spent)}</td>
                <td class="mono">${fmtNum(t.image_calls)} / ${fmtNum(t.copy_calls)}</td>
                <td class="mono">${fmtNum(t.mcp_calls)}</td>
              </tr>`).join("")}
            </tbody>
          </table></div>` : '<div class="sx-empty" style="padding:18px;">今天还没有产生客户消费或调用记录</div>'}
      </div>`;

    const healthCard = `
      <div class="sx-card">
        <div class="sx-card-head">
          <div>
            <h3>系统运行状态</h3>
            <p>数据库、上游模型渠道、图片存储与网关防护实时状态</p>
          </div>
          <button type="button" class="sx-btn sx-btn-xs" data-act="go-view" data-view="security">查看安全日志 →</button>
        </div>
        <div class="sx-grid sx-g2">
          <div style="padding:10px 12px;border-radius:8px;background:var(--panel2);border:1px solid var(--border);cursor:pointer;" data-act="go-view" data-view="channels" data-sub="pool">
            <div style="font-size:11px;color:var(--muted);">AI 模型渠道</div>
            <div class="mono" style="font-weight:700;margin-top:3px;">生图 ${fmtNum(ch.image_active)}/${fmtNum(ch.image_total)} · 文案 ${fmtNum(ch.kimi_active)}/${fmtNum(ch.kimi_total)}</div>
            <div style="font-size:11px;color:var(--muted);">多渠道自动切换 · 支持一键测活</div>
          </div>
          <div style="padding:10px 12px;border-radius:8px;background:var(--panel2);border:1px solid var(--border);cursor:pointer;" data-act="go-view" data-view="assets" data-sub="storage">
            <div style="font-size:11px;color:var(--muted);">图片存储空间</div>
            <div class="mono" style="font-weight:700;margin-top:3px;">已用 ${fmtMb(k.storage_used_mb)}</div>
            <div style="font-size:11px;color:var(--muted);">共 ${fmtNum(k.total_images)} 张图 · 排队中生图 ${fmtNum(k.running_ai_tasks)} 个</div>
          </div>
          <div style="padding:10px 12px;border-radius:8px;background:var(--panel2);border:1px solid var(--border);cursor:pointer;" data-act="go-view" data-view="databases">
            <div style="font-size:11px;color:var(--muted);">本地业务数据库</div>
            <div class="mono" style="font-weight:700;margin-top:3px;">主库 ${fmtMb(eng.db_size_mb)}</div>
            <div style="font-size:11px;color:var(--muted);">运行正常 · 日志缓存 ${fmtMb(eng.wal_size_mb)}</div>
          </div>
          <div style="padding:10px 12px;border-radius:8px;background:var(--panel2);border:1px solid var(--border);cursor:pointer;" data-act="go-view" data-view="security">
            <div style="font-size:11px;color:var(--muted);">近 1 小时网关安全</div>
            <div class="mono" style="font-weight:700;margin-top:3px;">高危 IP ${fmtNum(sec.high_risk_ips || 0)} 个</div>
            <div style="font-size:11px;color:var(--muted);">总请求 ${fmtNum(sec.total_requests_1h || 0)} 次 · 未授权/拒访 ${fmtNum((sec.auth_fail_1h || 0) + (sec.forbidden_1h || 0))} 次</div>
          </div>
        </div>
      </div>`;

    body.innerHTML = kpisHtml
      + `<div class="sx-grid sx-g-main">${trendCard}${planCard}</div>`
      + `<div class="sx-grid sx-g-main" style="margin-top:12px;">${renderWorkflowCard(ov)}${renderModuleActivityCard(ov)}</div>`
      + `<div class="sx-grid sx-g2" style="margin-top:12px;">${tenantsCard}${healthCard}</div>`;
  }

  return {
    loadOverview,
    renderOverview,
    setOverviewDays
  };
}
