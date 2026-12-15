/** Customer-PK billing database, window-synced credit ledger dashboard, interactive charts & pricing rates. */
export function registerBillingFeatures(adminContext) {
  const s = adminContext.state;
  const { esc, fmtNum, fmtTime, adminApi, adminApiDownload, openModal, closeModal, openDrawer, toast } = adminContext.actions;

  function getBjDateStr(offsetDays) {
    const ms = Date.now() + 8 * 3600000 + Number(offsetDays || 0) * 86400000;
    return new Date(ms).toISOString().slice(0, 10);
  }

  function fmtAxisNum(val) {
    const n = Number(val || 0);
    if (!Number.isFinite(n)) return "0";
    if (n >= 100000) return (n / 10000).toFixed(0) + "w";
    if (n >= 10000) return (n / 10000).toFixed(1).replace(/\.0$/, "") + "w";
    if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, "") + "k";
    return String(Math.round(n));
  }

  function buildLedgerQueryParams(includePaging) {
    const f = s.billingFilters || {};
    const qs = new URLSearchParams();
    if (f.tenant_id) qs.set("tenant_id", String(f.tenant_id));
    if (f.scope_mode) qs.set("scope_mode", String(f.scope_mode));
    if (f.view_mode) qs.set("view_mode", String(f.view_mode));
    if (f.type && f.type !== "all") qs.set("type", String(f.type));
    if (f.q) qs.set("q", String(f.q));
    if (f.start_at || f.end_at) {
      if (f.start_at) qs.set("start_at", String(f.start_at));
      if (f.end_at) qs.set("end_at", String(f.end_at));
    } else if (f.date_from || f.date_to) {
      if (f.date_from) qs.set("date_from", String(f.date_from));
      if (f.date_to) qs.set("date_to", String(f.date_to));
    } else if (f.minutes && Number(f.minutes) > 0) {
      qs.set("minutes", String(f.minutes));
    }
    if (includePaging) {
      const lim = Math.max(10, Math.min(200, Number(f.limit || (s.billingLedger && s.billingLedger.limit) || 40)));
      qs.set("limit", String(lim));
      qs.set("offset", String((s.billingLedger && s.billingLedger.offset) || 0));
    }
    return qs;
  }

  async function loadBillingData() {
    const [customersRes, ratesRes, ledgerRes] = await Promise.all([
      adminApi("/billing/customers"),
      adminApi("/billing-rates"),
      fetchLedgerFromServer()
    ]);
    s.billingData = customersRes;
    s.billingRates = ratesRes && ratesRes.rates ? ratesRes.rates : null;
    s.billingLedger = ledgerRes;
    if (s.activeView === "billing") renderBilling();
  }

  async function fetchLedgerFromServer() {
    const qs = buildLedgerQueryParams(true);
    return adminApi("/billing/ledger?" + qs.toString());
  }

  async function loadBillingLedger(resetOffset) {
    if (resetOffset && s.billingLedger) s.billingLedger.offset = 0;
    s.billingLedger = await fetchLedgerFromServer();
    if (s.activeView === "billing") renderBilling();
  }

  function filterBillingToCustomer(tenantId, scopeMode) {
    if (!s.billingFilters) {
      s.billingFilters = { tenant_id: "", scope_mode: "pool", view_mode: "events", type: "credit_only", q: "", preset: "all", minutes: "", date_from: "", date_to: "", start_at: "", end_at: "", limit: 40 };
    }
    const tid = String(tenantId || "");
    s.billingFilters.tenant_id = tid;
    if (scopeMode === "actor" || scopeMode === "pool") {
      s.billingFilters.scope_mode = scopeMode;
    } else if (!tid) {
      s.billingFilters.scope_mode = "pool";
    }
    s.subTabs.billing = "ledger";
    if (typeof adminContext.actions.renderSubTabs === "function") adminContext.actions.renderSubTabs();
    if (s.billingLedger) s.billingLedger.offset = 0;
    loadBillingLedger(true).catch((e) => toast(e.message, false));
  }

  function setBillingViewMode(mode) {
    if (!s.billingFilters) s.billingFilters = { tenant_id: "", scope_mode: "pool", view_mode: "events", type: "credit_only", q: "", preset: "all", minutes: "", date_from: "", date_to: "", start_at: "", end_at: "", limit: 40 };
    s.billingFilters.view_mode = String(mode) === "raw" ? "raw" : "events";
    if (s.billingLedger) s.billingLedger.offset = 0;
    return loadBillingLedger(true);
  }

  function setBillingScopeMode(scopeMode) {
    if (!s.billingFilters) s.billingFilters = { tenant_id: "", scope_mode: "pool", view_mode: "events", type: "credit_only", q: "", preset: "all", minutes: "", date_from: "", date_to: "", start_at: "", end_at: "", limit: 40 };
    s.billingFilters.scope_mode = String(scopeMode) === "actor" ? "actor" : "pool";
    if (s.billingLedger) s.billingLedger.offset = 0;
    return loadBillingLedger(true);
  }

  function openQuickCreditModal(tenantId, defaultDelta) {
    const customers = (s.billingData && s.billingData.customers) || [];
    const target = customers.find((c) => Number(c.tenant_id) === Number(tenantId));
    const title = target ? `客户积分调账 · ${target.username}` : `租户 #${Number(tenantId)} 积分调账`;
    openModal(title, target ? `当前主账号共享积分池可用余额：${fmtNum(target.credits_balance)} 积分（主/子账号统一结算）` : "", `
      <form id="sxQuickCreditForm">
        <div class="sx-field">
          <label>调整积分额（正数充值，负数扣减）</label>
          <input id="sxQcDelta" class="sx-input sx-input-full mono" type="number" step="1" value="${Number(defaultDelta || 1000)}" required />
          <small>负数不可超出当前余额，调账将实时写入 credit_ledger 审计账本。</small>
        </div>
        <div class="sx-field">
          <label>调账备注</label>
          <input id="sxQcNote" class="sx-input sx-input-full" type="text" value="管理员后台调账" maxlength="200" />
        </div>
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px;">
          <button type="button" class="sx-btn" data-act="close-modal">取消</button>
          <button type="submit" class="sx-btn sx-btn-primary">确认调账</button>
        </div>
      </form>
    `);
    const form = document.getElementById("sxQuickCreditForm");
    if (form) {
      form.addEventListener("submit", (e) => {
        e.preventDefault();
        submitQuickCredit(Number(tenantId)).catch((err) => toast(err.message, false));
      });
    }
  }

  async function submitQuickCredit(tenantId) {
    const delta = Number(document.getElementById("sxQcDelta")?.value || 0);
    const note = String(document.getElementById("sxQcNote")?.value || "").trim();
    if (!Number.isInteger(delta) || delta === 0) {
      throw new Error("请输入非零整数积分。");
    }
    await adminApi(`/tenants/${Number(tenantId)}/credits`, {
      method: "POST",
      body: JSON.stringify({ delta, note })
    });
    closeModal();
    toast(`租户 #${tenantId} 已完成积分调账 (${delta > 0 ? "+" : ""}${delta})`);
    await Promise.all([loadBillingData(), adminContext.actions.loadAccountsData().catch(() => null)]);
  }

  async function exportBillingCsv() {
    const qs = buildLedgerQueryParams(false);
    await adminApiDownload("/billing/export?" + qs.toString(), `billing-ledger-${Date.now()}.csv`);
    toast("账单流水 CSV 导出已开始下载");
  }

  async function saveBillingRates() {
    let multipliers = {};
    const rawMult = String(document.getElementById("sxRateMultJson")?.value || "{}").trim();
    try {
      multipliers = JSON.parse(rawMult || "{}");
    } catch (_) {
      throw new Error("模型倍率 JSON 格式无效。");
    }
    const payload = {
      credits_per_yuan: Number(document.getElementById("sxRateCreditsPerYuan")?.value || 10),
      tuba_image_cost: Number(document.getElementById("sxRateTuba")?.value || 0),
      kimi_brief_cost: Number(document.getElementById("sxRateKimiBrief")?.value || 0),
      canvas_plan_cost: Number(document.getElementById("sxRateCanvasPlanCost")?.value ?? 2),
      canvas_plan_always: String(document.getElementById("sxRateCanvasPlanAlways")?.value || "true") === "true",
      kimi_listing_cost: Number(document.getElementById("sxRateKimiListing")?.value || 0),
      kimi_billing_mode: String(document.getElementById("sxRateKimiMode")?.value || "fixed"),
      kimi_credits_per_1k_tokens: Number(document.getElementById("sxRateKimiPer1k")?.value || 1),
      model_multipliers: multipliers
    };
    const res = await adminApi("/billing-rates", { method: "PUT", body: JSON.stringify(payload) });
    s.billingRates = res && res.rates ? res.rates : payload;
    toast("全站积分计费单价与倍率已更新");
    renderBilling();
  }

  function setLedgerDatePreset(preset) {
    if (!s.billingFilters) s.billingFilters = { tenant_id: "", scope_mode: "pool", view_mode: "events", type: "credit_only", q: "", preset: "all", minutes: "", date_from: "", date_to: "", start_at: "", end_at: "", limit: 40 };
    const f = s.billingFilters;
    const key = String(preset || "all");
    f.start_at = "";
    f.end_at = "";
    f.minutes = "";
    f.date_from = "";
    f.date_to = "";
    if (key === "1h") {
      f.preset = "1h";
      f.minutes = "60";
    } else if (key === "6h") {
      f.preset = "6h";
      f.minutes = "360";
    } else if (key === "24h") {
      f.preset = "24h";
      f.minutes = "1440";
    } else if (key === "today") {
      const today = getBjDateStr(0);
      f.preset = "today";
      f.date_from = today;
      f.date_to = today;
    } else if (key === "yesterday") {
      const yest = getBjDateStr(-1);
      f.preset = "yesterday";
      f.date_from = yest;
      f.date_to = yest;
    } else if (key === "7d") {
      f.preset = "7d";
      f.date_from = getBjDateStr(-6);
      f.date_to = getBjDateStr(0);
    } else if (key === "30d") {
      f.preset = "30d";
      f.date_from = getBjDateStr(-29);
      f.date_to = getBjDateStr(0);
    } else {
      f.preset = "all";
    }
    return loadBillingLedger(true);
  }

  function setBillingChartMode(mode) {
    const allowed = new Set(["spend", "flow", "ops", "count"]);
    s.billingChartMode = allowed.has(String(mode)) ? String(mode) : "spend";
    if (s.activeView === "billing" && s.subTabs.billing === "ledger") renderBilling();
  }

  function eventCategoryPillClass(cat, isFree, recordKind) {
    if (isFree) return recordKind === "collect" ? "green" : "cyan";
    const map = {
      canvas_vlm: "purple",
      storyboard: "orange",
      retouch: "cyan",
      copywriting: "green",
      topup: "green",
      refund: "cyan",
      llm_scoring: "amber",
      admin_deduct: "red"
    };
    return map[String(cat || "")] || "";
  }

  function openLedgerDetailDrawer(idx, kindOverride) {
    const ledger = s.billingLedger || {};
    const viewMode = kindOverride === "raw"
      ? "raw"
      : (kindOverride === "event" ? "events" : ((s.billingFilters && s.billingFilters.view_mode) || "events"));

    if (viewMode === "events" && Array.isArray(ledger.events)) {
      const ev = ledger.events[Number(idx)];
      if (!ev) return;
      const isFree = Boolean(ev.is_free);
      const pillCls = eventCategoryPillClass(ev.event_category, isFree, ev.record_kind);
      const childItems = Array.isArray(ev.child_items) ? ev.child_items : [];
      const netColor = isFree
        ? "var(--muted)"
        : (ev.inflow > 0 && ev.gross_out === 0 ? "var(--green)" : (ev.net_spent === 0 && ev.gross_out > 0 ? "var(--cyan)" : "var(--red)"));
      const netText = isFree
        ? "0 积分"
        : (ev.inflow > 0 && ev.gross_out === 0
          ? `+${fmtNum(ev.inflow)}`
          : (ev.net_spent === 0 && ev.gross_out > 0 ? "0（全额退还）" : `-${fmtNum(ev.net_spent)}`));
      const topCardsHtml = `
        <div class="sx-grid sx-g3" style="margin-bottom:12px;">
          <div class="sx-card">
            <div style="font-size:11px;color:var(--muted);">实扣净额 / 业务结果</div>
            <div class="mono" style="font-size:18px;font-weight:800;color:${netColor};margin-top:4px;">${netText}</div>
            <div style="font-size:11px;color:var(--muted);margin-top:2px;">
              ${isFree ? `${fmtNum(ev.quantity || 1)} ${esc(ev.quantity_unit || "件")}（0 积分作业）` : `原预扣 -${fmtNum(ev.gross_out || 0)} · 自动退分 +${fmtNum(ev.refund || 0)}`}
            </div>
          </div>
          <div class="sx-card">
            <div style="font-size:11px;color:var(--muted);">余额变动快照</div>
            <div class="mono" style="font-size:14px;font-weight:700;margin-top:6px;">
              ${isFree ? "不涉及积分余额" : `${fmtNum(ev.balance_before ?? 0)} → ${fmtNum(ev.balance_after ?? 0)}`}
            </div>
            <div style="font-size:11px;color:var(--muted);margin-top:2px;">开始 ${esc(fmtTime(ev.started_at || ev.created_at))}</div>
          </div>
          <div class="sx-card">
            <div style="font-size:11px;color:var(--muted);">业务类型 / 合并步骤</div>
            <div style="margin-top:6px;"><span class="sx-pill ${pillCls}">${esc(ev.event_category_label || ev.action_label)}</span></div>
            <div class="mono" style="font-size:11px;color:var(--muted);margin-top:4px;">合并 ${fmtNum(childItems.length || 1)} 笔底层记录 · ${fmtNum(ev.quantity || 1)} ${esc(ev.quantity_unit || "笔")}</div>
          </div>
        </div>`;

      const childrenHtml = childItems.length ? `
        <div class="sx-card" style="margin-bottom:12px;">
          <div class="sx-card-head"><div><h3>本次业务拆账明细（共 ${childItems.length} 步）</h3><p>按时间倒序列出关联的推理、生图、补扣及自动退分记录</p></div></div>
          <div class="sx-table-wrap"><table class="sx-table">
            <thead><tr><th>#ID / 时间</th><th>操作账号</th><th>子步骤类型</th><th>积分变动</th><th>余额</th><th>说明</th></tr></thead>
            <tbody>${childItems.map((ch) => `
              <tr>
                <td class="mono" style="white-space:nowrap;"><div>${esc(fmtTime(ch.created_at))}</div><div style="font-size:10.5px;color:var(--muted);">#${esc(String(ch.id))}</div></td>
                <td><b>${esc(ch.username)}</b></td>
                <td><span class="sx-pill">${esc(ch.action_label || ch.action_type)}</span> <span class="mono" style="font-size:10.5px;color:var(--muted);">${esc(ch.provider || "")}</span></td>
                <td class="mono" style="font-weight:700;color:${ch.is_free ? "var(--muted)" : (ch.delta >= 0 ? "var(--green)" : "var(--red)")};">${ch.is_free ? `0 (${fmtNum(ch.quantity || 1)}件)` : `${ch.delta >= 0 ? "+" : ""}${fmtNum(ch.delta)}`}</td>
                <td class="mono">${ch.is_free ? "—" : fmtNum(ch.balance_after)}</td>
                <td style="font-size:11.5px;">${esc(ch.summary || ch.resource || "—")}</td>
              </tr>`).join("")}
            </tbody>
          </table></div>
        </div>` : "";

      openDrawer(
        `${ev.event_category_label || "业务事件详情"} · ${ev.username}`,
        `${fmtTime(ev.created_at)} · 主账号钱包 ${ev.customer_pk} · 操作人 ${ev.username}`,
        `${topCardsHtml}
          <div class="sx-card" style="margin-bottom:12px;">
            <div class="sx-card-head">
              <div><h3>摘要与链路排查</h3></div>
              ${ev.request_id ? `<div style="display:flex;gap:6px;flex-wrap:wrap;"><button type="button" class="sx-btn sx-btn-xs" data-act="open-invocation-by-req" data-reqid="${esc(ev.request_id)}">查看 AI 推理 / 返回 JSON →</button><button type="button" class="sx-btn sx-btn-xs sx-btn-primary" data-act="open-traffic-detail" data-reqid="${esc(ev.request_id)}" data-idx="-1">查看关联网络请求 →</button></div>` : ""}
            </div>
            <div style="font-size:13px;font-weight:600;margin-bottom:4px;">${esc(ev.event_title || ev.summary || "—")}</div>
            ${ev.event_subtitle ? `<div style="font-size:12px;color:var(--muted);margin-bottom:8px;">${esc(ev.event_subtitle)}</div>` : ""}
            <div class="sx-grid sx-g2" style="font-size:12px;">
              <div><span style="color:var(--muted);">归属主账号（共享池）：</span><b>${esc(ev.customer_pk)}</b> <span class="mono" style="color:var(--muted);">#${Number(ev.billing_tenant_id || ev.tenant_id || 0)}</span></div>
              <div><span style="color:var(--muted);">操作账号：</span><b>${esc(ev.username)}</b> <span class="mono" style="color:var(--muted);">#${Number(ev.tenant_id || 0)}</span></div>
              <div><span style="color:var(--muted);">关联商品：</span><span>${esc(ev.product_name || "—")}</span></div>
              <div><span style="color:var(--muted);">请求编号：</span><span class="mono">${esc(ev.request_id || "—")}</span></div>
            </div>
          </div>
          ${childrenHtml}
          <div class="sx-card">
            <div class="sx-card-head"><div><h3>扩展元数据 (meta)</h3></div></div>
            <pre class="sx-term" style="max-height:260px;">${esc(JSON.stringify(ev.meta || {}, null, 2))}</pre>
          </div>`
      );
      return;
    }

    const items = Array.isArray(ledger.items) ? ledger.items : [];
    const it = items[Number(idx)];
    if (!it) return;
    const isFree = Boolean(it.is_free);
    const kind = String(it.record_kind || (isFree ? "collect" : "credit"));
    const m = (it.meta && typeof it.meta === "object") ? it.meta : {};

    let topCardsHtml = "";
    if (kind === "collect") {
      topCardsHtml = `
        <div class="sx-grid sx-g3" style="margin-bottom:12px;">
          <div class="sx-card">
            <div style="font-size:11px;color:var(--muted);">积分消耗</div>
            <div class="mono" style="font-size:16px;font-weight:800;color:var(--muted);margin-top:4px;">0 积分</div>
            <div style="font-size:11px;color:var(--muted);margin-top:2px;">免费操作 · 计入每日商品入库额度</div>
          </div>
          <div class="sx-card">
            <div style="font-size:11px;color:var(--muted);">入库数量 / 来源</div>
            <div class="mono" style="font-size:16px;font-weight:800;color:var(--green);margin-top:4px;">${fmtNum(it.quantity || 1)} ${esc(it.quantity_unit || "件")} · ${esc(it.provider || "1688")}</div>
            <div style="font-size:11px;color:var(--muted);margin-top:2px;">${m.workspace_deleted ? "工作区已删（归档保留）" : "商品库在库"}</div>
          </div>
          <div class="sx-card">
            <div style="font-size:11px;color:var(--muted);">类目 / 店铺</div>
            <div style="margin-top:6px;"><span class="sx-pill green">${esc(it.action_label || "商品入库")}</span></div>
            <div style="font-size:11px;color:var(--muted);margin-top:4px;">${esc(m.product_category || m.shop_name || "—")}</div>
          </div>
        </div>`;
    } else {
      const balBefore = it.balance_before !== undefined ? it.balance_before : (Number(it.balance_after || 0) - Number(it.delta || 0));
      topCardsHtml = `
        <div class="sx-grid sx-g3" style="margin-bottom:12px;">
          <div class="sx-card">
            <div style="font-size:11px;color:var(--muted);">变动积分</div>
            <div class="mono" style="font-size:18px;font-weight:800;color:${it.delta >= 0 ? "var(--green)" : "var(--red)"};margin-top:4px;">${it.delta >= 0 ? "+" : ""}${fmtNum(it.delta)}</div>
          </div>
          <div class="sx-card">
            <div style="font-size:11px;color:var(--muted);">变动前 → 变动后余额</div>
            <div class="mono" style="font-size:14px;font-weight:700;margin-top:6px;">${fmtNum(balBefore)} → ${fmtNum(it.balance_after)}</div>
          </div>
          <div class="sx-card">
            <div style="font-size:11px;color:var(--muted);">类型 / 服务商</div>
            <div style="margin-top:6px;"><span class="sx-pill">${esc(it.action_label || it.action_type)}</span> <span class="mono" style="font-size:11px;color:var(--muted);">${esc(it.provider || "—")}</span></div>
          </div>
        </div>`;
    }

    openDrawer(
      `${isFree ? "免费入库明细（0 积分）" : "积分流水明细"} · #${it.id} ${it.action_label || it.action_type}`,
      `${fmtTime(it.created_at)} · 主账号钱包 ${it.customer_pk} · 操作账号 ${it.username}`,
      `${topCardsHtml}
        <div class="sx-card" style="margin-bottom:12px;">
          <div class="sx-card-head">
            <div><h3>业务归属与关联标识</h3></div>
            ${it.request_id ? `<div style="display:flex;gap:6px;flex-wrap:wrap;"><button type="button" class="sx-btn sx-btn-xs" data-act="open-invocation-by-req" data-reqid="${esc(it.request_id)}">查看 AI 推理 / 返回 JSON →</button><button type="button" class="sx-btn sx-btn-xs sx-btn-primary" data-act="open-traffic-detail" data-reqid="${esc(it.request_id)}" data-idx="-1">查看关联网络请求 →</button></div>` : ""}
          </div>
          <div class="sx-grid sx-g2" style="font-size:12px;">
            <div><span style="color:var(--muted);">归属主账号：</span><b>${esc(it.customer_pk)}</b> <span class="mono" style="color:var(--muted);">#${Number(it.billing_tenant_id || it.tenant_id || 0)}</span></div>
            <div><span style="color:var(--muted);">操作账号：</span><b>${esc(it.username)}</b> <span class="mono" style="color:var(--muted);">#${Number(it.tenant_id || 0)}</span></div>
            <div><span style="color:var(--muted);">业务类型：</span><span class="mono">${esc(it.action_type || "—")}</span></div>
            <div><span style="color:var(--muted);">请求编号：</span><span class="mono">${esc(it.request_id || "—")}</span></div>
            <div style="grid-column:1 / -1;"><span style="color:var(--muted);">资源标识：</span><span class="mono" style="word-break:break-all;">${esc(it.resource || "—")}</span></div>
            <div style="grid-column:1 / -1;"><span style="color:var(--muted);">流水简介：</span><span>${esc(it.summary || "—")}</span></div>
          </div>
        </div>
        <div class="sx-card">
          <div class="sx-card-head"><div><h3>扩展元数据 (meta)</h3></div></div>
          <pre class="sx-term" style="max-height:320px;">${esc(JSON.stringify(m, null, 2))}</pre>
        </div>`
    );
  }

  function describeLedgerWindow(ledger) {
    const f = s.billingFilters || {};
    const tr = ledger && ledger.trend ? ledger.trend : null;
    const granMap = { "10m": "按 10 分钟", hour: "按小时", day: "按天", month: "按月" };
    const granLabel = granMap[tr && tr.granularity] || "按时段";
    if (f.start_at || f.end_at) {
      return {
        scope: `${(f.start_at || "最早").replace("T", " ")} ~ ${(f.end_at || "现在").replace("T", " ")}`,
        granLabel
      };
    }
    const presetLabels = {
      "1h": "近 1 小时",
      "6h": "近 6 小时",
      "24h": "近 24 小时",
      today: `今日 (${getBjDateStr(0)})`,
      yesterday: `昨日 (${getBjDateStr(-1)})`,
      "7d": "近 7 天",
      "30d": "近 30 天",
      all: tr && tr.date_from && tr.date_to ? `全部时间 (${tr.date_from} ~ ${tr.date_to})` : "全部时间"
    };
    if (f.preset && presetLabels[f.preset]) {
      return { scope: presetLabels[f.preset], granLabel };
    }
    if (f.date_from || f.date_to) {
      return { scope: `${f.date_from || "最早"} ~ ${f.date_to || "现在"}`, granLabel };
    }
    return { scope: presetLabels.all, granLabel };
  }

  function renderLedgerTrendChart(ledger) {
    const tr = ledger && ledger.trend && Array.isArray(ledger.trend.points) ? ledger.trend : null;
    const pts = tr ? tr.points : [];
    const mode = s.billingChartMode || "spend";
    const winMeta = describeLedgerWindow(ledger);
    const tSum = (tr && tr.totals) || {
      inflow: 0, outflow: 0, tuba_out: 0, kimi_out: 0, other_out: 0, refund: 0, net_spent: 0,
      tx_count: 0, scoring_calls: 0, scoring_items: 0, collect_count: 0, free_count: 0, activity_count: 0
    };

    const modeSubtitle = mode === "spend"
      ? "聚焦积分消耗与自动退款（AI 生图 / 文案与推理 / 其他扣减堆叠柱 + 退款折线），不会被大额充值压扁"
      : (mode === "flow"
        ? "对比同时间段内的充值入账与积分消耗（量级悬殊时自动启用左右双纵轴）"
        : "展示每个时间段内的积分变动与商品入库笔数");

    if (!pts.length) {
      return `
        <div class="sx-card" style="margin-bottom:14px;">
          <div class="sx-card-head">
            <div><h3>流水趋势仪表盘 · ${esc(winMeta.scope)}</h3><p>${esc(modeSubtitle)}</p></div>
          </div>
          <div class="sx-empty">当前筛选区间暂无可绘制的流水样本</div>
        </div>`;
    }

    const W = 920;
    const H = 236;
    const padL = 50;
    const maxIn = Math.max(0, ...pts.map((p) => Number(p.inflow || 0)));
    const maxOut = Math.max(0, ...pts.map((p) => Number(p.outflow || 0)));
    const maxScore = Math.max(0, ...pts.map((p) => Number(p.scoring_items || 0)));
    const maxCollect = Math.max(0, ...pts.map((p) => Number(p.collect_count || 0)));
    const useDualAxis = (mode === "flow" && maxIn > 0 && maxOut > 0 && (maxIn > maxOut * 6 || maxOut > maxIn * 6))
      || (mode === "ops" && maxScore > 0 && maxCollect > 0 && (maxScore > maxCollect * 6 || maxCollect > maxScore * 6));
    const padR = useDualAxis ? 52 : 18;
    const padT = 18;
    const padB = 30;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const slotW = plotW / Math.max(1, pts.length);
    const xCenter = (idx) => padL + slotW * (idx + 0.5);

    let leftMax = 10;
    let rightMax = 10;
    let leftTickColor = "var(--muted)";
    let rightTickColor = "var(--accent2)";
    if (mode === "spend") {
      leftMax = Math.max(5, ...pts.map((p) => Math.max(Number(p.outflow || 0), Number(p.refund || 0))));
    } else if (mode === "flow") {
      if (useDualAxis) {
        leftMax = Math.max(5, maxIn);
        rightMax = Math.max(5, maxOut);
        leftTickColor = "var(--green)";
        rightTickColor = "var(--accent2)";
      } else {
        leftMax = Math.max(5, maxIn, maxOut);
        rightMax = leftMax;
      }
    } else if (mode === "ops") {
      if (useDualAxis) {
        leftMax = Math.max(5, maxScore);
        rightMax = Math.max(5, maxCollect);
        leftTickColor = "var(--cyan)";
        rightTickColor = "var(--green)";
      } else {
        leftMax = Math.max(5, maxScore, maxCollect);
        rightMax = leftMax;
      }
    } else {
      leftMax = Math.max(4, ...pts.map((p) => Number(p.activity_count !== undefined ? p.activity_count : p.tx_count || 0)));
    }
    const yLeft = (v) => padT + plotH - (Math.max(0, Number(v || 0)) / leftMax) * plotH;
    const yRight = (v) => padT + plotH - (Math.max(0, Number(v || 0)) / rightMax) * plotH;
    const baseY = padT + plotH;

    const yTicks = [0, 0.25, 0.5, 0.75, 1];
    const gridSvg = yTicks.map((ratio) => {
      const y = (padT + plotH * (1 - ratio)).toFixed(1);
      const lVal = fmtAxisNum(leftMax * ratio);
      const rHtml = useDualAxis
        ? `<text x="${W - padR + 8}" y="${Number(y) + 3.5}" text-anchor="start" fill="${rightTickColor}" font-size="10.5" class="mono">${esc(fmtAxisNum(rightMax * ratio))}</text>`
        : "";
      return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="${ratio === 0 ? "var(--chart-axis)" : "var(--chart-grid)"}" stroke-dasharray="${ratio === 0 ? "none" : "3 4"}" stroke-width="1"/>`
        + `<text x="${padL - 8}" y="${Number(y) + 3.5}" text-anchor="end" fill="${useDualAxis ? leftTickColor : "var(--muted)"}" font-size="10.5" class="mono">${esc(lVal)}</text>`
        + rHtml;
    }).join("");

    const maxTicks = 10;
    const tickStep = Math.max(1, Math.ceil(pts.length / maxTicks));
    const xLabelsSvg = pts.map((p, idx) => {
      const show = idx === 0 || idx === pts.length - 1 || idx % tickStep === 0;
      if (!show) return "";
      return `<text x="${xCenter(idx).toFixed(1)}" y="${H - 8}" text-anchor="middle" fill="var(--muted)" font-size="10.5" class="mono">${esc(p.label)}</text>`;
    }).join("");

    let seriesSvg = "";
    const barW = Math.max(4, Math.min(26, slotW * (mode === "flow" || mode === "ops" ? 0.34 : 0.58)));

    if (mode === "spend") {
      const bars = pts.map((p, idx) => {
        const cx = xCenter(idx);
        const x = (cx - barW / 2).toFixed(1);
        const tuba = Math.max(0, Number(p.tuba_out || 0));
        const kimi = Math.max(0, Number(p.kimi_out || 0));
        const other = Math.max(0, Number(p.other_out || 0));
        let curTop = baseY;
        const segs = [];
        const pushSeg = (val, fill) => {
          if (val <= 0) return;
          const h = Math.max(2, (val / leftMax) * plotH);
          const y = Math.max(padT, curTop - h);
          segs.push(`<rect x="${x}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1, curTop - y).toFixed(1)}" rx="2" fill="${fill}"/>`);
          curTop = y;
        };
        pushSeg(tuba, "var(--accent)");
        pushSeg(kimi, "var(--purple)");
        pushSeg(other, "var(--amber)");
        return segs.join("");
      }).join("");

      const refundLinePts = pts.map((p, idx) => `${xCenter(idx).toFixed(1)},${yLeft(p.refund).toFixed(1)}`).join(" ");
      const refundDots = pts.map((p, idx) => {
        if (Number(p.refund || 0) <= 0) return "";
        return `<circle cx="${xCenter(idx).toFixed(1)}" cy="${yLeft(p.refund).toFixed(1)}" r="3.5" fill="var(--cyan)" stroke="var(--panel)" stroke-width="1.5"/>`;
      }).join("");
      seriesSvg = bars
        + (pts.length > 1 ? `<polyline fill="none" stroke="var(--cyan)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" points="${refundLinePts}"/>` : "")
        + refundDots;
    } else if (mode === "flow") {
      seriesSvg = pts.map((p, idx) => {
        const cx = xCenter(idx);
        const inVal = Math.max(0, Number(p.inflow || 0));
        const outVal = Math.max(0, Number(p.outflow || 0));
        const inY = yLeft(inVal);
        const outY = yRight(outVal);
        const inH = inVal > 0 ? Math.max(2, baseY - inY) : 0;
        const outH = outVal > 0 ? Math.max(2, baseY - outY) : 0;
        const gap = 2;
        const x1 = (cx - barW - gap / 2).toFixed(1);
        const x2 = (cx + gap / 2).toFixed(1);
        return (inH > 0 ? `<rect x="${x1}" y="${(baseY - inH).toFixed(1)}" width="${barW.toFixed(1)}" height="${inH.toFixed(1)}" rx="2" fill="var(--green)"/>` : "")
          + (outH > 0 ? `<rect x="${x2}" y="${(baseY - outH).toFixed(1)}" width="${barW.toFixed(1)}" height="${outH.toFixed(1)}" rx="2" fill="var(--accent)"/>` : "");
      }).join("");
    } else if (mode === "ops") {
      seriesSvg = pts.map((p, idx) => {
        const cx = xCenter(idx);
        const scVal = Math.max(0, Number(p.scoring_items || 0));
        const colVal = Math.max(0, Number(p.collect_count || 0));
        const scY = yLeft(scVal);
        const colY = yRight(colVal);
        const scH = scVal > 0 ? Math.max(2, baseY - scY) : 0;
        const colH = colVal > 0 ? Math.max(2, baseY - colY) : 0;
        const gap = 2;
        const x1 = (cx - barW - gap / 2).toFixed(1);
        const x2 = (cx + gap / 2).toFixed(1);
        return (scH > 0 ? `<rect x="${x1}" y="${(baseY - scH).toFixed(1)}" width="${barW.toFixed(1)}" height="${scH.toFixed(1)}" rx="2" fill="var(--cyan)"/>` : "")
          + (colH > 0 ? `<rect x="${x2}" y="${(baseY - colH).toFixed(1)}" width="${barW.toFixed(1)}" height="${colH.toFixed(1)}" rx="2" fill="var(--green)"/>` : "");
      }).join("");
    } else {
      seriesSvg = pts.map((p, idx) => {
        const cx = xCenter(idx);
        const x = (cx - barW / 2).toFixed(1);
        const creditCnt = Math.max(0, Number(p.tx_count || 0));
        const scoreCnt = Math.max(0, Number(p.scoring_calls || 0));
        const collectCnt = Math.max(0, Number(p.collect_count || 0));
        let curTop = baseY;
        const segs = [];
        const pushSeg = (val, fill) => {
          if (val <= 0) return;
          const h = Math.max(2, (val / leftMax) * plotH);
          const y = Math.max(padT, curTop - h);
          segs.push(`<rect x="${x}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1, curTop - y).toFixed(1)}" rx="2" fill="${fill}"/>`);
          curTop = y;
        };
        pushSeg(creditCnt, "var(--purple)");
        pushSeg(scoreCnt, "var(--cyan)");
        pushSeg(collectCnt, "var(--green)");
        return segs.join("");
      }).join("");
    }

    const hitRectsSvg = pts.map((p, idx) => {
      const rx = (padL + idx * slotW).toFixed(1);
      return `<rect class="sx-chart-hit" data-led-pt="${idx}" x="${rx}" y="${padT}" width="${Math.max(4, slotW).toFixed(1)}" height="${plotH}" fill="transparent"/>`;
    }).join("");

    const legendHtml = mode === "spend"
      ? `<span><span class="sx-dot" style="display:inline-block;background:var(--accent);margin-right:5px;"></span>AI 生图 (-${fmtNum(tSum.tuba_out)})</span>
         <span><span class="sx-dot" style="display:inline-block;background:var(--purple);margin-right:5px;"></span>文案与视觉策划 (-${fmtNum(tSum.kimi_out)})</span>
         ${tSum.other_out > 0 ? `<span><span class="sx-dot" style="display:inline-block;background:var(--amber);margin-right:5px;"></span>其他/人工扣减 (-${fmtNum(tSum.other_out)})</span>` : ""}
         <span><span class="sx-dot" style="display:inline-block;background:var(--cyan);margin-right:5px;"></span>自动退款 (+${fmtNum(tSum.refund)})</span>`
      : (mode === "flow"
        ? `<span><span class="sx-dot" style="display:inline-block;background:var(--green);margin-right:5px;"></span>充值/赠分${useDualAxis ? "（左轴）" : ""} (+${fmtNum(tSum.inflow)})</span>
           <span><span class="sx-dot" style="display:inline-block;background:var(--accent);margin-right:5px;"></span>总消耗/扣减${useDualAxis ? "（右轴）" : ""} (-${fmtNum(tSum.outflow)})</span>`
        : `<span><span class="sx-dot" style="display:inline-block;background:var(--purple);margin-right:5px;"></span>积分变动 (${fmtNum(tSum.tx_count)} 笔)</span>
           <span><span class="sx-dot" style="display:inline-block;background:var(--green);margin-right:5px;"></span>商品入库 (${fmtNum(tSum.collect_count)} 件)</span>`);

    return `
      <div class="sx-card" style="margin-bottom:14px;">
        <div class="sx-card-head" style="margin-bottom:10px;flex-wrap:wrap;">
          <div>
            <h3>
              积分收支趋势 · ${esc(winMeta.scope)}
              <span class="sx-pill" style="font-size:10px;">${esc(winMeta.granLabel)}</span>
              ${useDualAxis ? '<span class="sx-pill cyan" style="font-size:10px;">双纵轴显示</span>' : ""}
            </h3>
            <p>${esc(modeSubtitle)}</p>
          </div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <div class="sx-seg-tabs">
              <button type="button" class="sx-seg-tab ${mode === "spend" ? "active" : ""}" data-act="billing-chart-mode" data-mode="spend">消耗与退款</button>
              <button type="button" class="sx-seg-tab ${mode === "flow" ? "active" : ""}" data-act="billing-chart-mode" data-mode="flow">充值 vs 消耗</button>
              <button type="button" class="sx-seg-tab ${mode === "count" ? "active" : ""}" data-act="billing-chart-mode" data-mode="count">流水笔数</button>
            </div>
          </div>
        </div>
        <div class="sx-chart-stage" id="sxLedgerChartStage">
          <svg viewBox="0 0 ${W} ${H}" class="sx-chart-svg" role="img" aria-label="流水趋势图">
            ${gridSvg}
            <line id="sxLedgerCrosshair" x1="-10" y1="${padT}" x2="-10" y2="${baseY}" stroke="var(--accent)" stroke-opacity="0.55" stroke-dasharray="3 3" stroke-width="1" style="display:none;"/>
            ${seriesSvg}
            ${xLabelsSvg}
            ${hitRectsSvg}
          </svg>
          <div id="sxLedgerChartTip" class="sx-chart-tip"></div>
        </div>
        <div class="sx-chart-foot">
          <div class="sx-chart-legend">${legendHtml}</div>
          <span class="mono" style="font-size:11px;">图表合计与下方筛选汇总严格一致 · 移动鼠标查看分时段明细</span>
        </div>
      </div>`;
  }

  function bindLedgerChartHover(points) {
    const stage = document.getElementById("sxLedgerChartStage");
    const tip = document.getElementById("sxLedgerChartTip");
    const crosshair = document.getElementById("sxLedgerCrosshair");
    if (!stage || !tip || !Array.isArray(points) || !points.length) return;
    const hits = stage.querySelectorAll("[data-led-pt]");
    const showPoint = (idx, el) => {
      const p = points[idx];
      if (!p) return;
      if (crosshair && el) {
        const cx = Number(el.getAttribute("x") || 0) + Number(el.getAttribute("width") || 0) / 2;
        crosshair.setAttribute("x1", cx.toFixed(1));
        crosshair.setAttribute("x2", cx.toFixed(1));
        crosshair.style.display = "";
      }
      const totalCnt = p.activity_count !== undefined ? p.activity_count : p.tx_count;
      tip.innerHTML = `
        <div class="sx-chart-tip-title">${esc(p.full_label || p.label)} · 共 ${fmtNum(totalCnt)} 笔</div>
        <div class="sx-chart-tip-row"><span style="color:#34d399;">充值 / 赠金</span><b class="mono">+${fmtNum(p.inflow)}</b></div>
        <div class="sx-chart-tip-row"><span style="color:#fb923c;">AI 生图消耗</span><b class="mono">-${fmtNum(p.tuba_out)}</b></div>
        <div class="sx-chart-tip-row"><span style="color:#a5b4fc;">文案与推理消耗</span><b class="mono">-${fmtNum(p.kimi_out)}</b></div>
        ${Number(p.other_out || 0) > 0 ? `<div class="sx-chart-tip-row"><span style="color:#fbbf24;">其他 / 人工扣减</span><b class="mono">-${fmtNum(p.other_out)}</b></div>` : ""}
        <div class="sx-chart-tip-row"><span style="color:#22d3ee;">自动退款</span><b class="mono">+${fmtNum(p.refund)}</b></div>
        <div class="sx-chart-tip-row" style="margin-top:3px;padding-top:3px;border-top:1px solid rgba(148,163,184,0.2);"><span>净消耗</span><b class="mono">${fmtNum(p.net_spent)} 积分</b></div>
        <div class="sx-chart-tip-row" style="margin-top:3px;padding-top:3px;border-top:1px solid rgba(148,163,184,0.2);"><span style="color:#34d399;">新增商品入库</span><b class="mono">${fmtNum(p.collect_count || 0)} 件</b></div>`;
      tip.classList.add("visible");
    };
    hits.forEach((el) => {
      el.addEventListener("mouseenter", () => showPoint(Number(el.dataset.ledPt), el));
    });
    stage.addEventListener("mouseleave", () => {
      tip.classList.remove("visible");
      if (crosshair) crosshair.style.display = "none";
    });
  }

  function renderBilling() {
    const body = document.getElementById("sxViewBody");
    if (!body) return;
    const sub = s.subTabs.billing || "customers";
    const data = s.billingData || { customers: [], totals: {} };
    const totals = data.totals || {};

    const lifetimeKpis = `
      <div class="sx-grid sx-g4" style="margin-bottom:14px;">
        <div class="sx-kpi">
          <div class="sx-kpi-label"><span>主客户共享积分余额</span><span class="sx-pill orange">共 ${fmtNum(totals.customer_count)} 家</span></div>
          <div class="sx-kpi-val">${fmtNum(totals.total_balance)}</div>
          <div class="sx-kpi-sub">子账号与主账号统一从主账号积分池扣费</div>
        </div>
        <div class="sx-kpi">
          <div class="sx-kpi-label"><span>累计充值与赠分</span><span class="sx-pill green">总入账</span></div>
          <div class="sx-kpi-val">${fmtNum(totals.total_in)}</div>
          <div class="sx-kpi-sub">不含内部转账，统计真实充值与赠送</div>
        </div>
        <div class="sx-kpi">
          <div class="sx-kpi-label"><span>累计积分消耗</span><span class="sx-pill orange">今日 ${fmtNum(totals.spent_today)}</span></div>
          <div class="sx-kpi-val">${fmtNum(totals.total_spent)}</div>
          <div class="sx-kpi-sub">AI 生图 ${fmtNum(totals.tuba_spent)} · 文案与推理 ${fmtNum(totals.kimi_spent)}</div>
        </div>
        <div class="sx-kpi">
          <div class="sx-kpi-label"><span>失败自动退回</span><span class="sx-pill cyan">兜底退款</span></div>
          <div class="sx-kpi-val">${fmtNum(totals.total_refund)}</div>
          <div class="sx-kpi-sub">AI 生图失败或超时时系统自动退回</div>
        </div>
      </div>`;

    if (sub === "customers") {
      const list = Array.isArray(data.customers) ? data.customers : [];
      const kw = String(s.billingCustomerQuery || "").trim().toLowerCase();
      const filtered = kw
        ? list.filter((c) => `${c.username} ${c.tenant_name} ${c.plan_name}`.toLowerCase().includes(kw))
        : list;

      body.innerHTML = lifetimeKpis + `
        <div class="sx-card">
          <div class="sx-toolbar">
            <div class="sx-toolbar-left">
              <input id="sxBillCustSearch" class="sx-input" type="search" placeholder="搜索主账号名称或套餐..." value="${esc(s.billingCustomerQuery || "")}" />
            </div>
            <div class="sx-toolbar-left">
              <button type="button" class="sx-btn sx-btn-sm" data-act="export-billing-csv">导出账单 CSV</button>
            </div>
          </div>
          ${filtered.length ? `
            <div class="sx-table-wrap"><table class="sx-table">
              <thead><tr><th>主账号</th><th>团队成员</th><th>当前余额</th><th>累计充值</th><th>AI 生图 / 文案消耗</th><th>商品入库</th><th>自动退款</th><th>今日消耗</th><th>操作</th></tr></thead>
              <tbody>
                ${filtered.map((c) => `
                  <tr>
                    <td>
                      <b>${esc(c.username)}</b> <span class="mono" style="color:var(--muted);">#${c.tenant_id}</span>
                      <div style="font-size:11px;color:var(--muted);">${esc(c.plan_name)}</div>
                    </td>
                    <td>
                      <span class="sx-pill orange">共享积分池</span>
                      <div style="font-size:11px;color:var(--muted);margin-top:3px;">含 ${fmtNum(c.sub_count)} 个子账号</div>
                    </td>
                    <td class="mono"><b style="color:var(--accent2);">${fmtNum(c.credits_balance)}</b></td>
                    <td class="mono">${fmtNum(c.total_in)}</td>
                    <td class="mono">${fmtNum(c.tuba_spent)} / ${fmtNum(c.kimi_spent)}</td>
                    <td class="mono">
                      <div><span style="color:var(--green);">${fmtNum(c.total_collected || 0)} 件</span></div>
                      <div style="font-size:10.5px;color:var(--muted);">今日 ${fmtNum(c.collected_today || 0)} 件</div>
                    </td>
                    <td class="mono" style="color:var(--green);">${fmtNum(c.total_refund)}</td>
                    <td class="mono">${fmtNum(c.spent_today)}</td>
                    <td>
                      <div style="display:flex;gap:5px;flex-wrap:wrap;">
                        <button type="button" class="sx-btn sx-btn-xs sx-btn-primary" data-act="quick-credit" data-id="${c.tenant_id}">充值/扣分</button>
                        <button type="button" class="sx-btn sx-btn-xs" data-act="bill-user-ledger" data-id="${c.tenant_id}">查看明细</button>
                      </div>
                    </td>
                  </tr>`).join("")}
              </tbody>
            </table></div>` : '<div class="sx-empty">没有匹配的客户账单记录</div>'}
        </div>`;

      const inp = document.getElementById("sxBillCustSearch");
      if (inp) {
        inp.addEventListener("input", () => {
          s.billingCustomerQuery = inp.value;
          renderBilling();
        });
      }
      return;
    }

    if (sub === "ledger") {
      const ledger = s.billingLedger || { items: [], events: [], events_total: 0, total: 0, limit: 40, offset: 0, summary: null, trend: null, actors_breakdown: [], account_options: [] };
      const rawItems = Array.isArray(ledger.items) ? ledger.items : [];
      const events = Array.isArray(ledger.events) ? ledger.events : [];
      const sum = ledger.summary || {};
      const f = s.billingFilters || {};
      const viewMode = f.view_mode === "raw" ? "raw" : "events";
      const scopeMode = f.scope_mode === "actor" ? "actor" : "pool";
      const activePreset = f.start_at || f.end_at ? "custom" : (f.preset || "all");
      const winMeta = describeLedgerWindow(ledger);
      const pageLimit = Math.max(10, Number(ledger.limit || f.limit || 40));
      const curPage = Math.floor(Number(ledger.offset || 0) / pageLimit) + 1;
      const activeTotal = viewMode === "events" ? Number(ledger.events_total ?? events.length) : Number(ledger.total || 0);
      const totalPages = Math.max(1, Math.ceil(activeTotal / pageLimit));
      const hasMore = viewMode === "events" ? Boolean(ledger.events_has_more) : Boolean(ledger.has_more);

      const acctOptions = Array.isArray(ledger.account_options) && ledger.account_options.length
        ? ledger.account_options
        : ((data && data.customers) || []).map((c) => ({
          tenant_id: c.tenant_id, parent_tenant_id: null, billing_tenant_id: c.tenant_id,
          username: c.username, customer_pk: c.username, role: "owner", credits_balance: c.credits_balance
        }));
      const mainAcctOpts = acctOptions.filter((a) => !a.parent_tenant_id);
      const subAcctOpts = acctOptions.filter((a) => Boolean(a.parent_tenant_id));
      const actors = Array.isArray(ledger.actors_breakdown) ? ledger.actors_breakdown : [];
      const selectedAcct = f.tenant_id
        ? (acctOptions.find((a) => String(a.tenant_id) === String(f.tenant_id))
          || actors.find((a) => String(a.tenant_id) === String(f.tenant_id))
          || null)
        : null;
      const isSelectedSub = Boolean(selectedAcct && selectedAcct.parent_tenant_id);

      const custOptions = `
        <optgroup label="主账号（共享池）">
          ${mainAcctOpts.map((a) => `<option value="${a.tenant_id}" ${String(f.tenant_id) === String(a.tenant_id) ? "selected" : ""}>${esc(a.username)} (#${a.tenant_id})</option>`).join("")}
        </optgroup>
        ${subAcctOpts.length ? `
          <optgroup label="子账号（操作人）">
            ${subAcctOpts.map((a) => `<option value="${a.tenant_id}" ${String(f.tenant_id) === String(a.tenant_id) ? "selected" : ""}>└─ ${esc(a.username)} · 属 ${esc(a.customer_pk)}</option>`).join("")}
          </optgroup>` : ""}`;

      const topBarActors = actors.slice(0, isSelectedSub || f.tenant_id ? 10 : 6);
      const actorStripHtml = topBarActors.length > (f.tenant_id ? 1 : 0)
        ? `<div style="margin-top:10px;padding-top:10px;border-top:1px solid var(--border);display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <span style="font-size:11px;color:var(--muted);">${f.tenant_id ? "池内成员消耗：" : "消耗排行："}</span>
            ${topBarActors.map((a) => `<button type="button" class="sx-actor-chip ${String(f.tenant_id) === String(a.tenant_id) && scopeMode === "actor" ? "active" : ""}" data-act="focus-ledger-account" data-id="${a.tenant_id}" data-scope="actor">
              <span>${esc(a.username)}</span>
              <b class="mono" style="color:var(--accent2);">${fmtNum(a.net_spent)}分</b>
            </button>`).join("")}
          </div>`
        : "";

      const summaryTitle = f.tenant_id
        ? `${selectedAcct ? selectedAcct.username : ("#" + f.tenant_id)} · ${winMeta.scope}`
        : `全站账单 · ${winMeta.scope}`;
      const summaryRolePill = f.tenant_id
        ? (isSelectedSub
          ? `<span class="sx-pill">子账号 · 属 ${esc(selectedAcct.customer_pk || "主池")}</span>`
          : `<span class="sx-pill orange">${scopeMode === "actor" ? "仅本人操作" : "全队共享池"}</span>`)
        : "";

      const summaryCardHtml = `
        <div class="sx-card ${f.tenant_id ? "sx-spend-focus" : ""}" style="margin-bottom:14px;">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:10px;">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
              <h3 style="margin:0;font-size:14.5px;">${esc(summaryTitle)}</h3>
              ${summaryRolePill}
            </div>
            ${f.tenant_id ? `<button type="button" class="sx-btn sx-btn-xs" data-act="focus-ledger-account" data-id="" data-scope="pool">查看全部账号</button>` : ""}
          </div>
          <div class="sx-grid sx-g4">
            <div>
              <div style="font-size:11px;color:var(--muted);">净消耗积分</div>
              <div class="sx-spend-big">${fmtNum(sum.net_spent || 0)}</div>
              <div class="mono" style="font-size:11px;color:var(--muted);margin-top:2px;">原扣 ${fmtNum(sum.total_out || 0)} · 退 ${fmtNum(sum.total_refund || 0)}</div>
            </div>
            <div>
              <div style="font-size:11px;color:var(--muted);">消耗构成</div>
              <div class="mono" style="font-size:15px;font-weight:700;margin-top:5px;">AI 生图 <span style="color:var(--accent2);">${fmtNum(sum.tuba_out || 0)}</span> · 文案推理 <span style="color:var(--purple);">${fmtNum(sum.kimi_out || 0)}</span></div>
              ${sum.admin_deduct_out ? `<div class="mono" style="font-size:11px;color:var(--muted);margin-top:2px;">人工扣减 ${fmtNum(sum.admin_deduct_out || 0)}</div>` : ""}
            </div>
            <div>
              <div style="font-size:11px;color:var(--muted);">充值入账</div>
              <div class="mono" style="font-size:15px;font-weight:700;color:var(--green);margin-top:5px;">+${fmtNum(sum.total_in || 0)}</div>
              <div class="mono" style="font-size:11px;color:var(--muted);margin-top:2px;">${selectedAcct ? `当前余额 ${fmtNum(selectedAcct.credits_balance)}` : `总池余额 ${fmtNum(totals.total_balance)}`}</div>
            </div>
            <div>
              <div style="font-size:11px;color:var(--muted);">业务记录</div>
              <div class="mono" style="font-size:15px;font-weight:700;margin-top:5px;">${fmtNum(ledger.events_total ?? events.length)} 件事</div>
              <div class="mono" style="font-size:11px;color:var(--muted);margin-top:2px;">底层 ${fmtNum(ledger.total || 0)} 笔明细</div>
            </div>
          </div>
          ${actorStripHtml}
        </div>`;

      const presets = [
        ["today", "今日"],
        ["yesterday", "昨日"],
        ["7d", "近 7 天"],
        ["30d", "近 30 天"],
        ["all", "全部"]
      ];

      const tableHtml = viewMode === "events"
        ? (events.length ? `
          <div class="sx-table-wrap"><table class="sx-table">
            <thead><tr><th>时间</th><th>账号</th><th>干了什么</th><th>积分变动</th><th>余额</th></tr></thead>
            <tbody>
              ${events.map((ev, idx) => {
                const isFree = Boolean(ev.is_free);
                const pillCls = eventCategoryPillClass(ev.event_category, isFree, ev.record_kind);
                let deltaCell = "";
                if (isFree) {
                  deltaCell = `<span style="color:var(--muted);">0 · ${fmtNum(ev.quantity || 1)}${esc(ev.quantity_unit || "件")}</span>`;
                } else if (ev.inflow > 0 && ev.gross_out === 0) {
                  deltaCell = `<b style="color:var(--green);">+${fmtNum(ev.inflow)}</b>`;
                } else if (ev.net_spent === 0 && ev.gross_out > 0) {
                  deltaCell = `<span class="sx-pill cyan">0 全退</span>`;
                } else {
                  deltaCell = `<b style="color:var(--red);">-${fmtNum(ev.net_spent || 0)}</b>`
                    + (ev.refund > 0 ? `<div style="font-size:10.5px;color:var(--muted);">原-${fmtNum(ev.gross_out)} 退+${fmtNum(ev.refund)}</div>` : "");
                }
                const actorSub = ev.customer_pk && ev.customer_pk !== ev.username
                  ? `<div style="font-size:10.5px;color:var(--muted);">属 ${esc(ev.customer_pk)}</div>`
                  : "";
                return `
                  <tr class="clickable" data-act="open-ledger-detail" data-kind="event" data-idx="${idx}" title="点击查看拆账明细">
                    <td class="mono" style="white-space:nowrap;">
                      <div>${esc(fmtTime(ev.created_at))}</div>
                      ${ev.item_count > 1 ? `<div style="font-size:10.5px;color:var(--muted);">${ev.item_count} 步合单</div>` : ""}
                    </td>
                    <td style="white-space:nowrap;"><b>${esc(ev.username)}</b>${actorSub}</td>
                    <td style="min-width:260px;">
                      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                        <span class="sx-pill ${pillCls}" style="font-size:10.5px;">${esc(ev.event_category_label || ev.action_label)}</span>
                        <span class="sx-ev-title">${esc(ev.event_title || ev.summary || "—")}</span>
                      </div>
                      ${ev.event_subtitle ? `<div class="sx-ev-sub">${esc(ev.event_subtitle)}</div>` : ""}
                    </td>
                    <td class="mono" style="white-space:nowrap;">${deltaCell}</td>
                    <td class="mono">${isFree || ev.balance_after === null ? `<span style="color:var(--muted);font-size:11px;">—</span>` : fmtNum(ev.balance_after)}</td>
                  </tr>`;
              }).join("")}
            </tbody>
          </table></div>` : '<div class="sx-empty">该时间段暂无符合条件的记录</div>')
        : (rawItems.length ? `
          <div class="sx-table-wrap"><table class="sx-table">
            <thead><tr><th>时间</th><th>账号</th><th>类型</th><th>摘要</th><th>变动</th><th>余额</th></tr></thead>
            <tbody>
              ${rawItems.map((it, idx) => {
                const isFree = Boolean(it.is_free);
                const pillCls = isFree ? (it.record_kind === "collect" ? "green" : "cyan") : "";
                const deltaHtml = isFree
                  ? `<span style="color:var(--muted);">0 (${fmtNum(it.quantity || 0)}${esc(it.quantity_unit || "件")})</span>`
                  : `<b style="color:${it.delta >= 0 ? "var(--green)" : "var(--red)"};">${it.delta >= 0 ? "+" : ""}${fmtNum(it.delta)}</b>`;
                const actorSub = it.customer_pk && it.customer_pk !== it.username
                  ? `<div style="font-size:10.5px;color:var(--muted);">属 ${esc(it.customer_pk)}</div>`
                  : "";
                return `
                  <tr class="clickable" data-act="open-ledger-detail" data-kind="raw" data-idx="${idx}">
                    <td class="mono" style="white-space:nowrap;">${esc(fmtTime(it.created_at))}</td>
                    <td style="white-space:nowrap;"><b>${esc(it.username)}</b>${actorSub}</td>
                    <td style="white-space:nowrap;"><span class="sx-pill ${pillCls}">${esc(it.action_label || it.action_type)}</span></td>
                    <td style="max-width:360px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${esc([it.summary, it.resource, it.request_id].filter(Boolean).join(" | "))}">${esc(it.summary || (it.meta && it.meta.note) || it.resource || "—")}</td>
                    <td class="mono" style="white-space:nowrap;">${deltaHtml}</td>
                    <td class="mono">${isFree ? "—" : fmtNum(it.balance_after)}</td>
                  </tr>`;
              }).join("")}
            </tbody>
          </table></div>` : '<div class="sx-empty">该时间段暂无流水记录</div>');

      const shownCount = viewMode === "events" ? events.length : rawItems.length;
      const paginatorHtml = shownCount ? `
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-top:12px;">
          <span class="mono" style="font-size:11.5px;color:var(--muted);">共 ${fmtNum(activeTotal)} ${viewMode === "events" ? "件事件" : "条明细"} · 第 ${curPage} / ${totalPages} 页</span>
          <div style="display:flex;gap:6px;align-items:center;">
            <button type="button" class="sx-btn sx-btn-xs" data-act="ledger-prev" ${ledger.offset <= 0 ? "disabled" : ""}>上一页</button>
            <button type="button" class="sx-btn sx-btn-xs" data-act="ledger-next" ${!hasMore ? "disabled" : ""}>下一页</button>
          </div>
        </div>` : "";

      const collapsibleTrendHtml = `
        <details class="sx-card" style="margin-top:14px;">
          <summary style="cursor:pointer;font-size:12.5px;font-weight:600;color:var(--text2);list-style:none;">▾ 展开时段消耗趋势图（${esc(winMeta.scope)}）</summary>
          <div style="margin-top:12px;">${renderLedgerTrendChart(ledger)}</div>
        </details>`;

      body.innerHTML = summaryCardHtml + `
        <div class="sx-card">
          <div class="sx-timebar">
            <div class="sx-time-presets">
              ${presets.map(([k, lbl]) => `<button type="button" class="sx-btn sx-btn-xs ${activePreset === k ? "sx-btn-primary" : ""}" data-act="ledger-date-preset" data-preset="${k}">${lbl}</button>`).join("")}
              <input id="sxLedFrom" class="sx-input mono" type="date" style="margin-left:6px;" value="${esc(f.date_from || "")}" />
              <span style="color:var(--muted);font-size:11px;">~</span>
              <input id="sxLedTo" class="sx-input mono" type="date" value="${esc(f.date_to || "")}" />
            </div>
            <div style="display:flex;align-items:center;gap:8px;">
              <div class="sx-seg-tabs">
                <button type="button" class="sx-seg-tab ${viewMode === "events" ? "active" : ""}" data-act="set-billing-view-mode" data-mode="events">按业务归并</button>
                <button type="button" class="sx-seg-tab ${viewMode === "raw" ? "active" : ""}" data-act="set-billing-view-mode" data-mode="raw">原始拆账</button>
              </div>
              <button type="button" class="sx-btn sx-btn-xs" data-act="export-billing-csv">导出 CSV</button>
            </div>
          </div>
          <div class="sx-toolbar" style="flex-wrap:wrap;gap:8px;">
            <div class="sx-toolbar-left" style="flex-wrap:wrap;gap:6px;">
              <select id="sxLedTenant" class="sx-select"><option value="">全部账号</option>${custOptions}</select>
              ${f.tenant_id && !isSelectedSub ? `
                <label style="display:inline-flex;align-items:center;gap:4px;font-size:11.5px;color:var(--text2);cursor:pointer;">
                  <input id="sxLedScopeActor" type="checkbox" ${scopeMode === "actor" ? "checked" : ""} /> 仅本人（不含子账号）
                </label>` : ""}
              <select id="sxLedType" class="sx-select">
                ${[
                  ["credit_only", "仅积分流水（默认）"],
                  ["tuba", "AI 生图与画布出图"],
                  ["kimi", "文案与视觉策划"],
                  ["topup", "充值 / 赠分"],
                  ["refund", "自动退分"],
                  ["all", "全部记录（含 0 分入库）"]
                ].map(([k, lbl]) =>
                  `<option value="${k}" ${f.type === k ? "selected" : ""}>${lbl}</option>`).join("")}
              </select>
              <input id="sxLedSearch" class="sx-input" style="width:190px;" type="search" placeholder="搜账号 / 商品名..." value="${esc(f.q || "")}" />
              <button type="button" class="sx-btn sx-btn-sm sx-btn-primary" data-act="apply-ledger-filter">查询</button>
              <button type="button" class="sx-btn sx-btn-sm" data-act="reset-ledger-filter">重置</button>
            </div>
          </div>
          ${tableHtml}
          ${paginatorHtml}
        </div>
        ${collapsibleTrendHtml}`;

      bindLedgerChartHover(ledger.trend && ledger.trend.points);
      return;
    }

    const r = s.billingRates || { credits_per_yuan: 10, tuba_image_cost: 5, kimi_brief_cost: 1, kimi_listing_cost: 1, kimi_billing_mode: "fixed", kimi_credits_per_1k_tokens: 1, model_multipliers: {} };
    const cpy = Math.max(1, Number(r.credits_per_yuan || 10));
    const tubaCost = Number(r.tuba_image_cost || 0);
    body.innerHTML = lifetimeKpis + `
      <div class="sx-card" style="max-width:780px;">
        <div class="sx-card-head">
          <div>
            <h3>全站积分计费单价与兑换比例</h3>
            <p>客户端工作台扣费与展示规则均实时读取本配置（当前 1 元 = ${fmtNum(cpy)} 积分，单张生图约合 ¥${(tubaCost / cpy).toFixed(2)}）</p>
          </div>
        </div>
        <div class="sx-grid sx-g2">
          <div class="sx-field">
            <label>1 元兑换积分数（元 → 积分）</label>
            <input id="sxRateCreditsPerYuan" class="sx-input sx-input-full mono" type="number" min="1" max="100000" value="${cpy}" />
            <small>用于套餐价格与积分折算显示（例如填 10 表示 1 元 = 10 积分，100 元 = ${fmtNum(cpy * 100)} 积分）</small>
          </div>
          <div class="sx-field">
            <label>单张 AI 生图标准消耗（积分/张）</label>
            <input id="sxRateTuba" class="sx-input sx-input-full mono" type="number" min="0" max="10000" value="${tubaCost}" />
          </div>
          <div class="sx-field">
            <label>工作台 AI 文案帮写消耗（积分/次）</label>
            <input id="sxRateKimiBrief" class="sx-input sx-input-full mono" type="number" min="0" max="10000" value="${Number(r.kimi_brief_cost || 0)}" />
          </div>
          <div class="sx-field">
            <label>自由画布 VLM 推理规划消耗（积分/次）</label>
            <input id="sxRateCanvasPlanCost" class="sx-input sx-input-full mono" type="number" min="0" max="10000" value="${Number(r.canvas_plan_cost ?? r.kimi_brief_cost ?? 2)}" />
            <small>每次自由画布点击发送触发 VLM 对话推理与拆图时的固定消耗（默认 2 分）</small>
          </div>
          <div class="sx-field">
            <label>自由画布规划模式开关</label>
            <select id="sxRateCanvasPlanAlways" class="sx-select sx-input-full">
              <option value="true" ${r.canvas_plan_always !== false ? "selected" : ""}>始终走 VLM 自主决定张数与配图（推荐）</option>
              <option value="false" ${r.canvas_plan_always === false ? "selected" : ""}>兼容旧版（按手动张数，单图直出）</option>
            </select>
          </div>
          <div class="sx-field">
            <label>AI 多语种 Listing / 合规改写消耗</label>
            <input id="sxRateKimiListing" class="sx-input sx-input-full mono" type="number" min="0" max="10000" value="${Number(r.kimi_listing_cost || 0)}" />
          </div>
          <div class="sx-field">
            <label>AI 文案与推理计费模式</label>
            <select id="sxRateKimiMode" class="sx-select sx-input-full">
              <option value="fixed" ${r.kimi_billing_mode !== "token" ? "selected" : ""}>fixed（按次固定扣费）</option>
              <option value="token" ${r.kimi_billing_mode === "token" ? "selected" : ""}>token（按实际用量折算）</option>
            </select>
          </div>
          <div class="sx-field">
            <label>AI 文案与推理每 1K Tokens 积分折算（Token 模式生效）</label>
            <input id="sxRateKimiPer1k" class="sx-input sx-input-full mono" type="number" step="0.1" min="0.1" max="1000" value="${Number(r.kimi_credits_per_1k_tokens || 1)}" />
          </div>
        </div>
        <div class="sx-field">
          <label>指定模型额外倍率 JSON（例如 {"gpt-image-2": 1.2, "deepseek-chat": 1}）</label>
          <textarea id="sxRateMultJson" class="sx-textarea">${esc(JSON.stringify(r.model_multipliers || {}, null, 2))}</textarea>
        </div>
        <div style="display:flex;justify-content:flex-end;">
          <button type="button" class="sx-btn sx-btn-primary" data-act="save-billing-rates">保存计费配置</button>
        </div>
      </div>`;
  }

  return {
    loadBillingData,
    renderBilling,
    loadBillingLedger,
    openQuickCreditModal,
    submitQuickCredit,
    filterBillingToCustomer,
    setLedgerDatePreset,
    setBillingChartMode,
    setBillingViewMode,
    setBillingScopeMode,
    openLedgerDetailDrawer,
    exportBillingCsv,
    saveBillingRates
  };
}
