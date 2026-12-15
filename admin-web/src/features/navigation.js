/** Sidebar navigation, subtabs, live topbar heartbeat, Ctrl+K command palette & global event delegation. */
export function registerNavigationFeatures(adminContext) {
  const s = adminContext.state;
  const a = adminContext.actions;
  const { esc, fmtNum, adminApi, readSession, writeSession, cleanupLiveResources, showLogin, showShell, openModal, closeModal, closeDrawer, toast } = a;

  const NAV_GROUPS = [
    {
      label: "总控概览",
      items: [
        { id: "overview", title: "控制台总览", sub: "一眼看清客户账号、1688 店铺矩阵、AI 生图与 MCP 运行状态", icon: "◉", subtabs: [] }
      ]
    },
    {
      label: "客户与账务",
      items: [
        { id: "users", title: "客户账号", sub: "管理主账号与子账号（子账号共享主账号套餐和积分）、在线设备与封禁状态", icon: "◎", subtabs: [["all", "全部账号"], ["main", "客户主账号"], ["sub", "子账号"], ["admin", "管理员"]] },
        { id: "billing", title: "积分与账单", sub: "查看客户积分余额、消费与充值明细、设置各项 AI 功能扣分单价", icon: "◈", subtabs: [["customers", "客户余额总览"], ["ledger", "积分收支明细"], ["rates", "功能扣分单价"]] },
        { id: "commerce", title: "套餐与系统设置", sub: "调整各档套餐额度、控制自助注册与全站公告、限制同时生图并发数", icon: "◆", subtabs: [["plans", "套餐档位配置"], ["governance", "注册与全站公告"], ["concurrency", "生图并发限制"]] }
      ]
    },
    {
      label: "业务与 AI 助手",
      items: [
        { id: "assets", title: "商品与 1688 矩阵", sub: "查看全站商品档案、1688 店铺在线与铺货状态、管理图片空间配额", icon: "▤", subtabs: [["saved", "商品档案"], ["ali1688", "1688 店铺矩阵"], ["storage", "空间配额与清理"]] },
        { id: "mcp", title: "AI 助手 (MCP)", sub: "管理外部 AI 助手授权令牌、查看调用与安全拦截记录、浏览已开放工具清单", icon: "✦", subtabs: [["tokens", "授权令牌管理"], ["calls", "调用与拦截记录"], ["tools", "已开放能力清单"]] }
      ]
    },
    {
      label: "模型渠道与安全",
      items: [
        { id: "channels", title: "AI 模型渠道", sub: "配置生图与文案大模型渠道、测活与查余额、排查失败任务和调用流水", icon: "⇄", subtabs: [["pool", "渠道列表与测活"], ["queue", "生图队列与排障"], ["telemetry", "模型调用明细"]] },
        { id: "security", title: "安全与日志", sub: "查看访问流量分析、封禁异常 IP、解锁误锁账号、审阅操作审计与实时日志", icon: "⚑", subtabs: [["traffic", "访问流量分析"], ["blocklist", "IP 黑名单"], ["policy", "安全策略与解锁"], ["audit", "操作审计记录"], ["logs", "实时运行日志"]] },
        { id: "databases", title: "数据库查看", sub: "只读查看后台 SQLite 业务数据表与字段结构（密码与密钥已自动隐藏）", icon: "⛁", subtabs: [["data", "表数据预览"], ["schema", "表结构说明"]] }
      ]
    }
  ];

  function findNavMeta(viewId) {
    for (const grp of NAV_GROUPS) {
      for (const it of grp.items) {
        if (it.id === viewId) return it;
      }
    }
    return NAV_GROUPS[0].items[0];
  }

  function renderSidebar() {
    const nav = document.getElementById("sxNav");
    if (!nav) return;
    const usersCount = (s.allUsers || []).length;
    const coolingCh = (s.allChannels || []).filter((c) => c.is_cooling_down).length;
    const blkCount = (s.securityBlocklist || []).length;
    const mcpBlocked = Number(s.overviewData?.kpis?.mcp_blocked_24h || 0);

    nav.innerHTML = NAV_GROUPS.map((grp) => `
      <div class="sx-nav-group-label">${esc(grp.label)}</div>
      ${grp.items.map((item) => {
        let badgeHtml = "";
        if (item.id === "users" && usersCount > 0) badgeHtml = `<span class="sx-nav-badge">${fmtNum(usersCount)}</span>`;
        if (item.id === "mcp" && mcpBlocked > 0) badgeHtml = `<span class="sx-nav-badge warn">${mcpBlocked} 拦截</span>`;
        if (item.id === "channels" && coolingCh > 0) badgeHtml = `<span class="sx-nav-badge warn">${coolingCh} 冷却</span>`;
        if (item.id === "security" && blkCount > 0) badgeHtml = `<span class="sx-nav-badge danger">${blkCount} 封禁</span>`;
        return `
          <button type="button" class="sx-nav-btn ${s.activeView === item.id ? "active" : ""}" data-act="go-view" data-view="${esc(item.id)}">
            <span class="sx-nav-left"><span style="font-size:13px;">${item.icon}</span><span>${esc(item.title)}</span></span>
            ${badgeHtml}
          </button>`;
      }).join("")}
    `).join("");
  }

  function renderSubTabs() {
    const el = document.getElementById("sxSubTabs");
    if (!el) return;
    const meta = findNavMeta(s.activeView);
    const tabs = meta.subtabs || [];
    if (!tabs.length) {
      el.innerHTML = "";
      return;
    }
    const curr = s.subTabs[s.activeView] || tabs[0][0];
    el.innerHTML = `<div class="sx-subtabs">${tabs.map(([id, label]) => `
      <button type="button" class="sx-subtab ${curr === id ? "active" : ""}" data-act="switch-subtab" data-view="${esc(s.activeView)}" data-sub="${esc(id)}">${esc(label)}</button>`).join("")}</div>`;
  }

  async function refreshActiveView() {
    const v = s.activeView;
    if (v === "overview") return a.loadOverview();
    if (v === "users") return a.loadAccountsData();
    if (v === "billing") return a.loadBillingData();
    if (v === "commerce") return a.loadCommerceData();
    if (v === "assets") return a.loadAssetsData();
    if (v === "mcp") return a.loadMcpData();
    if (v === "channels") return a.loadChannelsData();
    if (v === "security") return a.loadSecurityData();
    if (v === "databases") return a.loadDatabasesData();
  }

  async function switchView(viewId, subTab) {
    cleanupLiveResources({ keepHeartbeat: true });
    const meta = findNavMeta(viewId || "overview");
    s.activeView = meta.id;
    if (subTab && meta.subtabs.some(([id]) => id === subTab)) {
      s.subTabs[meta.id] = subTab;
    }
    const titleEl = document.getElementById("sxPageTitle");
    const subEl = document.getElementById("sxPageSub");
    if (titleEl) titleEl.textContent = meta.title;
    if (subEl) subEl.textContent = meta.sub;
    renderSidebar();
    renderSubTabs();
    try {
      await refreshActiveView();
    } catch (err) {
      if (err.message !== "AUTH_REQUIRED") toast(err.message, false);
    }
    renderSidebar();
  }

  async function switchSubTab(viewId, subId) {
    cleanupLiveResources({ keepHeartbeat: true });
    s.activeView = viewId;
    s.subTabs[viewId] = subId;
    renderSubTabs();
    try {
      await refreshActiveView();
    } catch (err) {
      if (err.message !== "AUTH_REQUIRED") toast(err.message, false);
    }
    renderSidebar();
  }

  async function refreshHeartbeatBar() {
    if (!s.adminSession || !s.adminSession.access_token) return;
    try {
      const [chRes, secRes] = await Promise.all([
        adminApi("/channels").catch(() => null),
        adminApi("/security/blocklist").catch(() => null)
      ]);
      if (chRes && Array.isArray(chRes.channels)) {
        s.allChannels = chRes.channels;
        const chDot = document.getElementById("sxHbChannelDot");
        const chTxt = document.getElementById("sxHbChannelText");
        const active = chRes.channels.filter((c) => c.is_active && !c.is_cooling_down).length;
        const cooling = chRes.channels.filter((c) => c.is_cooling_down).length;
        if (chDot && chTxt) {
          chDot.className = "sx-dot " + (cooling > 0 ? "warn" : (active > 0 ? "" : "off"));
          chTxt.textContent = cooling > 0 ? `AI 渠道: ${active} 正常 / ${cooling} 异常冷却` : `AI 渠道: ${active}/${chRes.channels.length} 正常`;
        }
      }
      if (secRes) {
        const bl = Array.isArray(secRes.blocked_ips) ? secRes.blocked_ips : (Array.isArray(secRes) ? secRes : []);
        s.securityBlocklist = bl;
        const sDot = document.getElementById("sxHbSecurityDot");
        const sTxt = document.getElementById("sxHbSecurityText");
        if (sDot && sTxt) {
          sDot.className = "sx-dot " + (bl.length > 0 ? "warn" : "");
          sTxt.textContent = bl.length > 0 ? `已封禁: ${bl.length} 个 IP` : "安全状态: 正常";
        }
      }
    } catch (_) {}
  }

  function startHeartbeatLoop() {
    if (s.heartbeatTimer) return;
    refreshHeartbeatBar();
    s.heartbeatTimer = a.registerTimer(setInterval(() => {
      refreshHeartbeatBar();
    }, 15000));
  }

  function buildCommandItems(query) {
    const q = String(query || "").trim().toLowerCase();
    const items = [];
    for (const grp of NAV_GROUPS) {
      for (const nav of grp.items) {
        items.push({ kind: "页面", title: nav.title, desc: nav.sub, action: () => switchView(nav.id) });
        for (const [subId, subTitle] of (nav.subtabs || [])) {
          items.push({ kind: nav.title, title: `${nav.title} / ${subTitle}`, desc: "直达子视图", action: () => switchView(nav.id, subId) });
        }
      }
    }
    items.push({ kind: "操作", title: "开通新客户主账号或子账号", desc: "弹出开号表单", action: () => a.openCreateUserModal() });
    items.push({ kind: "操作", title: "安全清理租户无引用临时缓存", desc: "清理 transfer/temp 孤儿临时图", action: () => a.cleanupTempStorageCache(null, 0) });
    items.push({ kind: "操作", title: "刷新全站实时数据", desc: "重新拉取当前面板接口", action: () => refreshActiveView() });
    for (const u of (s.allUsers || []).slice(0, 60)) {
      const isSub = a.resolveAccountClass(u) === "sub";
      items.push({
        kind: "客户",
        title: `治理客户：${u.username} (#${u.tenant_id})`,
        desc: `${u.plan_name || u.plan_code} · ${isSub ? `共用 ${u.owner_username || "主账号"} 积分池` : `共享积分池余额 ${fmtNum(u.credits_balance)}`}`,
        action: async () => {
          await switchView("users");
          a.openUserDrawer(u.user_id);
        }
      });
    }
    const filtered = q
      ? items.filter((it) => `${it.kind} ${it.title} ${it.desc}`.toLowerCase().includes(q))
      : items.slice(0, 14);
    return filtered.slice(0, 16);
  }

  function renderCommandList() {
    const listEl = document.getElementById("sxCmdList");
    if (!listEl) return;
    const matched = buildCommandItems(s.cmdQuery);
    s._cmdMatched = matched;
    if (!matched.length) {
      listEl.innerHTML = '<div class="sx-empty" style="padding:18px;">未找到匹配的页面、命令或客户</div>';
      return;
    }
    if (s.cmdIndex >= matched.length) s.cmdIndex = 0;
    listEl.innerHTML = matched.map((it, idx) => `
      <button type="button" class="sx-cmd-item ${idx === s.cmdIndex ? "selected" : ""}" data-act="exec-cmd" data-idx="${idx}">
        <div>
          <b style="font-size:12.5px;">${esc(it.title)}</b>
          <div style="font-size:11px;color:var(--muted);">${esc(it.desc)}</div>
        </div>
        <span class="sx-pill">${esc(it.kind)}</span>
      </button>`).join("");
  }

  function openCommandPalette() {
    const mask = document.getElementById("sxCmdMask");
    const inp = document.getElementById("sxCmdInput");
    s.cmdOpen = true;
    s.cmdQuery = "";
    s.cmdIndex = 0;
    if (inp) inp.value = "";
    renderCommandList();
    if (mask) mask.classList.add("open");
    if (inp) setTimeout(() => inp.focus(), 20);
  }

  function closeCommandPalette() {
    const mask = document.getElementById("sxCmdMask");
    s.cmdOpen = false;
    if (mask) mask.classList.remove("open");
  }

  async function executeCommandItem(idx) {
    const list = Array.isArray(s._cmdMatched) ? s._cmdMatched : [];
    const target = list[Number(idx)];
    closeCommandPalette();
    if (target && typeof target.action === "function") {
      await target.action();
    }
  }

  async function handleDelegatedAction(el) {
    const act = el.dataset.act;
    if (!act) return;
    if (act === "go-view") return switchView(el.dataset.view, el.dataset.sub);
    if (act === "switch-subtab") return switchSubTab(el.dataset.view, el.dataset.sub);
    if (act === "close-modal") return closeModal();
    if (act === "close-drawer") return closeDrawer();
    if (act === "exec-cmd") return executeCommandItem(Number(el.dataset.idx));
    if (act === "overview-days") return a.setOverviewDays(Number(el.dataset.days));

    if (act === "open-create-user") return a.openCreateUserModal();
    if (act === "toggle-today-users") return a.toggleTodayRegisteredFilter();
    if (act === "toggle-tree-main") return a.toggleTreeMain(Number(el.dataset.tid));
    if (act === "tree-expand-all") return a.expandAllTrees();
    if (act === "tree-collapse-all") return a.collapseAllTrees();
    if (act === "open-user") return a.openUserDrawer(Number(el.dataset.id));
    if (act === "open-user-wallet") return a.openUserDrawer(Number(el.dataset.id), "wallet");
    if (act === "quick-toggle-user") return a.quickToggleUserStatus(Number(el.dataset.id), el.dataset.next);
    if (act === "quick-logout-user") return a.quickForceLogout(Number(el.dataset.id));
    if (act === "open-delete-user") return a.openDeleteUserModal(Number(el.dataset.id));
    if (act === "confirm-delete-user") return a.confirmDeleteUser(Number(el.dataset.id));
    if (act === "user-drawer-tab") return a.setUserDrawerTab(el.dataset.tab);
    if (act === "revoke-device") return a.revokeUserDevice(Number(el.dataset.id), Number(el.dataset.uid));
    if (act === "save-user-profile") return a.saveUserProfileUpdate(Number(el.dataset.id));
    if (act === "save-user-sub") return a.saveUserSubscription(Number(el.dataset.tid), Number(el.dataset.uid));
    if (act === "drawer-adjust-credit") return a.adjustUserCreditsFromDrawer(Number(el.dataset.tid), Number(el.dataset.uid));

    if (act === "drawer-wallet-preset") return a.setDrawerWalletPreset(el.dataset.preset || "30d");
    if (act === "apply-drawer-wallet-filter") return a.applyDrawerWalletFilter();
    if (act === "drawer-wallet-mode") return a.setDrawerWalletMode(el.dataset.mode || "", el.dataset.scope || "");

    if (act === "export-billing-csv") return a.exportBillingCsv();
    if (act === "quick-credit") return a.openQuickCreditModal(Number(el.dataset.id));
    if (act === "bill-user-ledger") return a.filterBillingToCustomer(el.dataset.id, el.dataset.scope || "");
    if (act === "focus-ledger-account") return a.filterBillingToCustomer(el.dataset.id, el.dataset.scope || "pool");
    if (act === "set-billing-view-mode") return a.setBillingViewMode(el.dataset.mode || "events");
    if (act === "set-billing-scope-mode") return a.setBillingScopeMode(el.dataset.scope || "pool");
    if (act === "billing-chart-mode") return a.setBillingChartMode(el.dataset.mode || "spend");
    if (act === "open-ledger-detail") return a.openLedgerDetailDrawer(Number(el.dataset.idx), el.dataset.kind || "");
    if (act === "apply-ledger-filter") {
      if (!s.billingFilters) s.billingFilters = { tenant_id: "", scope_mode: "pool", view_mode: "events", type: "credit_only", q: "", preset: "all", minutes: "", date_from: "", date_to: "", start_at: "", end_at: "", limit: 40 };
      s.billingFilters.tenant_id = String(document.getElementById("sxLedTenant")?.value || "");
      const actorChk = document.getElementById("sxLedScopeActor");
      if (actorChk) s.billingFilters.scope_mode = actorChk.checked ? "actor" : "pool";
      s.billingFilters.type = String(document.getElementById("sxLedType")?.value || "credit_only");
      s.billingFilters.q = String(document.getElementById("sxLedSearch")?.value || "").trim();
      const dateFrom = String(document.getElementById("sxLedFrom")?.value || "").trim();
      const dateTo = String(document.getElementById("sxLedTo")?.value || "").trim();
      if (dateFrom || dateTo) {
        s.billingFilters.date_from = dateFrom;
        s.billingFilters.date_to = dateTo;
        s.billingFilters.start_at = "";
        s.billingFilters.end_at = "";
        s.billingFilters.minutes = "";
        s.billingFilters.preset = "custom";
      } else if (s.billingFilters.preset === "custom") {
        s.billingFilters.date_from = "";
        s.billingFilters.date_to = "";
        s.billingFilters.preset = "all";
      }
      return a.loadBillingLedger(true);
    }
    if (act === "reset-ledger-filter") {
      const curView = (s.billingFilters && s.billingFilters.view_mode) || "events";
      s.billingFilters = { tenant_id: "", scope_mode: "pool", view_mode: curView, type: "credit_only", q: "", preset: "all", minutes: "", date_from: "", date_to: "", start_at: "", end_at: "", limit: 40 };
      return a.loadBillingLedger(true);
    }
    if (act === "ledger-date-preset") return a.setLedgerDatePreset(el.dataset.preset || "all");
    if (act === "ledger-date-today") return a.setLedgerDatePreset("today");
    if (act === "ledger-date-clear") return a.setLedgerDatePreset("all");
    if (act === "ledger-prev" && s.billingLedger) {
      const lim = Number(s.billingFilters?.limit || s.billingLedger.limit || 40);
      s.billingLedger.offset = Math.max(0, Number(s.billingLedger.offset || 0) - lim);
      return a.loadBillingLedger(false);
    }
    if (act === "ledger-next" && s.billingLedger) {
      const lim = Number(s.billingFilters?.limit || s.billingLedger.limit || 40);
      s.billingLedger.offset = Number(s.billingLedger.offset || 0) + lim;
      return a.loadBillingLedger(false);
    }
    if (act === "save-billing-rates") return a.saveBillingRates();

    if (act === "save-plan") return a.savePlanConfig(el.dataset.code);
    if (act === "save-governance") return a.saveGovernanceSettings();
    if (act === "save-image-concurrency") return a.saveImageConcurrencyConfig(el.dataset.scope || "commerce");

    if (act === "save-api-policy") return a.saveApiPolicy();
    if (act === "saved-page") return a.setSavedPage(el.dataset.page);
    if (act === "reset-saved-dates") { Object.assign(s.savedFilters, {date:"",date_from:"",date_to:"",page:1}); return a.loadAssetsData(); }
    if (act === "apply-saved-filter") {
      s.savedFilters.tenant_id = String(document.getElementById("sxSavedUser")?.value || "");
      s.savedFilters.platform = String(document.getElementById("sxSavedPlat")?.value || "");
      s.savedFilters.q = String(document.getElementById("sxSavedSearch")?.value || "");
      Object.assign(s.savedFilters, {date:"",date_from:document.getElementById("sxSavedFrom")?.value || "",date_to:document.getElementById("sxSavedTo")?.value || "",page:1});
      return a.loadAssetsData();
    }
    if (act === "saved-date-chip") {
      Object.assign(s.savedFilters, {date:"",date_from:String(el.dataset.date || ""),date_to:String(el.dataset.date || ""),page:1});
      return a.loadAssetsData();
    }
    if (act === "export-saved-json") return a.exportSavedProductsJson();
    if (act === "open-saved-detail") return a.openSavedProductDrawer(el.dataset.tid, el.dataset.plat, el.dataset.pid);
    if (act === "open-storage-quota") return a.openStorageQuotaModal(Number(el.dataset.tid), Number(el.dataset.quota), el.dataset.user);
    if (act === "cleanup-storage-all") return a.cleanupTempStorageCache(null, 0);
    if (act === "cleanup-storage-tenant") return a.cleanupTempStorageCache(Number(el.dataset.tid), 0);
    if (act === "revoke-mcp-token") return a.openRevokeMcpTokenModal(Number(el.dataset.id), el.dataset.name || "", el.dataset.user || "");
    if (act === "confirm-revoke-mcp-token") return a.confirmRevokeMcpToken(Number(el.dataset.id));

    if (act === "open-channel-modal") return a.openChannelModal(el.dataset.id ? Number(el.dataset.id) : null, el.dataset.kind || "");
    if (act === "test-channel") return a.testUpstreamChannel(Number(el.dataset.id));
    if (act === "channel-balance") return a.queryChannelBalanceAction(Number(el.dataset.id));
    if (act === "refresh-channel-balances") return a.refreshAllChannelBalances();
    if (act === "channel-health") return a.updateChannelHealthAction(Number(el.dataset.id), el.dataset.action);
    if (act === "delete-channel") return a.deleteUpstreamChannel(Number(el.dataset.id));
    if (act === "open-legacy-endpoints") return a.openLegacyEndpointsDrawer();
    if (act === "save-legacy-endpoints") return a.saveLegacyEndpoints();
    if (act === "test-legacy-endpoint") return a.testLegacyEndpointConfig(el.dataset.kind);
    if (act === "legacy-endpoint-balance") return a.queryLegacyEndpointBalance(el.dataset.kind);
    if (act === "open-failure-detail") return a.openFailureDetailDrawer(el.dataset.id);
    if (act === "set-image-task-filter") return a.setImageTaskFilter(el.dataset.status || "all");
    if (act === "refresh-image-tasks") return a.loadChannelsData();
    if (act === "inv-chart-mode") return a.setInvocationChartMode(el.dataset.mode || "status");
    if (act === "inv-time-preset") return a.setInvocationTimePreset(el.dataset.preset || "24h");
    if (act === "inv-page") return a.setInvocationPage(Number(el.dataset.page || 1));
    if (act === "reset-inv-filter") return a.resetInvocationFilters();
    if (act === "apply-inv-filter") {
      if (!s.modelInvocationFilters) s.modelInvocationFilters = { category: "", status: "", model: "", model_id: "", tenant_id: "", username: "", q: "", only_errors: false, preset: "24h", minutes: "1440", date_from: "", date_to: "", start_at: "", end_at: "", page: 1, limit: 50 };
      const f = s.modelInvocationFilters;
      f.category = String(document.getElementById("sxInvCat")?.value || "");
      f.status = String(document.getElementById("sxInvStatus")?.value || "");
      f.model = String(document.getElementById("sxInvModel")?.value || "");
      f.username = String(document.getElementById("sxInvUser")?.value || "").trim();
      f.q = String(document.getElementById("sxInvQ")?.value || "").trim();
      f.limit = Number(document.getElementById("sxInvLimit")?.value || f.limit || 50);
      f.only_errors = Boolean(document.getElementById("sxInvOnlyErr")?.checked);
      const startAt = String(document.getElementById("sxInvStartAt")?.value || "").trim();
      const endAt = String(document.getElementById("sxInvEndAt")?.value || "").trim();
      if (startAt || endAt) {
        f.start_at = startAt;
        f.end_at = endAt;
        f.date_from = "";
        f.date_to = "";
        f.minutes = "";
        f.preset = "custom";
      } else if (f.preset === "custom") {
        f.start_at = "";
        f.end_at = "";
        f.preset = "24h";
        f.minutes = "1440";
      }
      f.page = 1;
      return a.loadChannelsData();
    }
    if (act === "open-invocation-detail") return a.openInvocationDetailDrawer(Number(el.dataset.id));
    if (act === "open-invocation-by-req") return a.openInvocationByRequestId(el.dataset.reqid || "");

    if (act === "run-traffic-ai") return a.openTrafficAiDiagnosisDrawer();
    if (act === "export-traffic-jsonl") return a.exportTrafficJsonl();
    if (act === "traffic-filter-user") return a.filterTrafficByAccount(el.dataset.user || "");
    if (act === "traffic-filter-ep") return a.filterTrafficByEndpoint(el.dataset.ep || "");
    if (act === "traffic-page") return a.setTrafficPage(Number(el.dataset.page || 1));
    if (act === "traffic-time-preset") return a.setTrafficTimePreset(el.dataset.preset || "120");
    if (act === "reset-traffic-filter") return a.resetTrafficFilters();
    if (act === "apply-traffic-filter") {
      if (!s.trafficFilters) s.trafficFilters = {};
      s.trafficFilters.username = String(document.getElementById("sxTrUser")?.value || "").trim();
      const startAt = String(document.getElementById("sxTrStartAt")?.value || "").trim();
      const endAt = String(document.getElementById("sxTrEndAt")?.value || "").trim();
      const selDate = String(document.getElementById("sxTrDate")?.value || "").trim();
      if (startAt || endAt) {
        s.trafficFilters.start_at = startAt;
        s.trafficFilters.end_at = endAt;
        s.trafficFilters.date = "";
        s.trafficFilters.date_from = "";
        s.trafficFilters.date_to = "";
        s.trafficFilters.minutes = "0";
      } else if (selDate) {
        s.trafficFilters.start_at = "";
        s.trafficFilters.end_at = "";
        s.trafficFilters.date = selDate;
        s.trafficFilters.date_from = "";
        s.trafficFilters.date_to = "";
        s.trafficFilters.minutes = "0";
      } else {
        s.trafficFilters.start_at = "";
        s.trafficFilters.end_at = "";
        s.trafficFilters.date = "";
      }
      s.trafficFilters.route_group = String(document.getElementById("sxTrGroup")?.value || "");
      s.trafficFilters.status = String(document.getElementById("sxTrStatus")?.value || "");
      s.trafficFilters.limit = Number(document.getElementById("sxTrLimit")?.value || 50);
      s.trafficFilters.ip = String(document.getElementById("sxTrIp")?.value || "").trim();
      s.trafficFilters.q = String(document.getElementById("sxTrQ")?.value || "").trim();
      s.trafficFilters.only_suspicious = Boolean(document.getElementById("sxTrOnlySus")?.checked);
      s.trafficFilters.only_core = Boolean(document.getElementById("sxTrOnlyCore")?.checked);
      s.trafficFilters.page = 1;
      return a.loadSecurityData();
    }
    if (act === "open-traffic-detail") return a.openTrafficDetailDrawer(el.dataset.reqid || "", el.dataset.idx !== undefined ? Number(el.dataset.idx) : -1);
    if (act === "open-audit-detail") return a.openAuditDetailDrawer(Number(el.dataset.idx));
    if (act === "open-live-log-detail") return a.openLiveLogDetailDrawer(el.dataset.reqid || "", Number(el.dataset.eid || 0));
    if (act === "live-log-mode") return a.setLiveLogMode(el.dataset.mode || "live");
    if (act === "live-hist-preset") return a.setLiveHistoryPreset(el.dataset.preset || "1h");
    if (act === "live-hist-page") return a.setLiveHistoryPage(Number(el.dataset.page || 1));
    if (act === "reset-live-hist-filter") return a.resetLiveHistoryFilters();
    if (act === "apply-live-hist-filter") {
      if (!s.liveHistoryFilters) s.liveHistoryFilters = { preset: "1h", minutes: "60", start_at: "", end_at: "", date_from: "", date_to: "", username: "", route_group: "", status: "", q: "", only_suspicious: false, page: 1, limit: 50 };
      const hf = s.liveHistoryFilters;
      hf.username = String(document.getElementById("sxHistUser")?.value || "").trim();
      hf.route_group = String(document.getElementById("sxHistGroup")?.value || "");
      hf.status = String(document.getElementById("sxHistStatus")?.value || "");
      hf.q = String(document.getElementById("sxHistQ")?.value || "").trim();
      hf.only_suspicious = Boolean(document.getElementById("sxHistOnlyErr")?.checked);
      hf.only_core = Boolean(document.getElementById("sxHistOnlyCore")?.checked);
      const startAt = String(document.getElementById("sxHistStartAt")?.value || "").trim();
      const endAt = String(document.getElementById("sxHistEndAt")?.value || "").trim();
      if (startAt || endAt) {
        hf.start_at = startAt;
        hf.end_at = endAt;
        hf.date_from = "";
        hf.date_to = "";
        hf.minutes = "0";
        hf.preset = "custom";
      } else if (hf.preset === "custom") {
        hf.start_at = "";
        hf.end_at = "";
        hf.preset = "1h";
        hf.minutes = "60";
      }
      hf.page = 1;
      return a.loadSecurityData();
    }
    if (act === "toggle-live-logs-pause") return a.toggleLiveLogsPause();
    if (act === "clear-live-logs") return a.clearLiveLogsView();
    if (act === "apply-live-log-filter") {
      if (!s.liveLogFilters) s.liveLogFilters = {};
      s.liveLogFilters.username = String(document.getElementById("sxLiveUser")?.value || "").trim();
      s.liveLogFilters.q = String(document.getElementById("sxLiveQ")?.value || "").trim();
      s.liveLogFilters.direction = String(document.getElementById("sxLiveDir")?.value || "");
      s.liveLogFilters.mergeReq = Boolean(document.getElementById("sxLiveMerge")?.checked);
      s.liveLogFilters.hideStatic = Boolean(document.getElementById("sxLiveHideStatic")?.checked);
      s.liveLogFilters.hideAdminPoll = Boolean(document.getElementById("sxLiveHideAdminPoll")?.checked);
      s.liveLogFilters.onlyErrors = Boolean(document.getElementById("sxLiveOnlyErr")?.checked);
      return a.renderSecurity();
    }
    if (act === "quick-block-ip") return a.blockIpAddress(el.dataset.ip, "高危异常流量手工封禁");
    if (act === "block-ip-submit") {
      const ip = String(document.getElementById("sxSecBlockIp")?.value || "").trim();
      const mins = String(document.getElementById("sxSecBlockMin")?.value || "").trim();
      const reason = String(document.getElementById("sxSecBlockReason")?.value || "").trim();
      return a.blockIpAddress(ip, reason, mins ? Number(mins) : null);
    }
    if (act === "unblock-ip") return a.unblockIpAddress(el.dataset.ip);
    if (act === "unlock-account") return a.unlockLockedAccount(el.dataset.user);
    if (act === "save-security-policy") return a.saveSecurityPolicyConfig();
    if (act === "reset-security-policy-defaults") return a.resetSecurityPolicyDefaults();
    if (act === "apply-audit-filter") {
      if (!s.auditFilters) s.auditFilters = { username: "", q: "", date_from: "", date_to: "" };
      s.auditFilters.username = String(document.getElementById("sxAuditUser")?.value || "").trim();
      s.auditFilters.q = String(document.getElementById("sxAuditSearch")?.value || "").trim();
      s.auditFilters.date_from = String(document.getElementById("sxAuditFrom")?.value || "").trim();
      s.auditFilters.date_to = String(document.getElementById("sxAuditTo")?.value || "").trim();
      return a.loadSecurityData();
    }
    if (act === "reset-audit-filter") {
      s.auditFilters = { username: "", q: "", date_from: "", date_to: "" };
      return a.loadSecurityData();
    }
    if (act === "export-audit-csv") return a.exportAuditLogsCsv();

    if (act === "db-toggle-conn") return a.toggleDbTreeNode(el.dataset.db || "");
    if (act === "db-select-table") return a.selectDbTable(el.dataset.db || "", el.dataset.table || "");
    if (act === "db-sort-col") return a.sortDbColumn(el.dataset.col || "");
    if (act === "db-page") return a.setDbPage(Number(el.dataset.page || 1));
    if (act === "db-apply-filter") return a.applyDbTableFilter();
    if (act === "db-reset-filter") return a.resetDbTableFilter();
    if (act === "db-open-row") return a.openDbRowDrawer(Number(el.dataset.idx || 0));
    if (act === "db-refresh-table") return a.fetchDbTableData();
    if (act === "db-copy-json") return a.copyDbPageJson();
  }

  function initAdminApp() {
    document.addEventListener("click", (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      if (target.id === "sxDrawerMask") { closeDrawer(); return; }
      if (target.id === "sxModalMask") { closeModal(); return; }
      if (target.id === "sxCmdMask") { closeCommandPalette(); return; }
      const actEl = target.closest("[data-act]");
      if (actEl) {
        if (actEl.tagName === "BUTTON") event.preventDefault();
        Promise.resolve(handleDelegatedAction(actEl)).catch((err) => {
          if (err && err.message !== "AUTH_REQUIRED") toast(err.message || "操作失败", false);
        });
      }
    });

    document.addEventListener("input", (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target && target.id === "sxDbTableFilterInput") {
        a.filterDbTableList(target.value);
      }
    });

    document.addEventListener("change", (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      if (target.id === "sxLedTenant" || target.id === "sxLedScopeActor" || target.id === "sxLedType") {
        Promise.resolve(handleDelegatedAction({ dataset: { act: "apply-ledger-filter" } })).catch((err) => toast(err.message || "筛选失败", false));
      } else if (target.id === "sxTrOnlyCore" || target.id === "sxTrOnlySus") {
        Promise.resolve(handleDelegatedAction({ dataset: { act: "apply-traffic-filter" } })).catch((err) => toast(err.message || "筛选失败", false));
      } else if (target.id === "sxHistOnlyCore" || target.id === "sxHistOnlyErr") {
        Promise.resolve(handleDelegatedAction({ dataset: { act: "apply-live-hist-filter" } })).catch((err) => toast(err.message || "筛选失败", false));
      }
    });

    document.addEventListener("keydown", (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (event.key === "Enter" && target && target.id === "sxDbFilterQ") {
        event.preventDefault();
        Promise.resolve(a.applyDbTableFilter()).catch((err) => toast(err.message || "查询失败", false));
        return;
      }
      if ((event.ctrlKey || event.metaKey) && String(event.key).toLowerCase() === "k") {
        event.preventDefault();
        if (s.cmdOpen) closeCommandPalette();
        else openCommandPalette();
        return;
      }
      if (event.key === "Escape") {
        if (s.cmdOpen) closeCommandPalette();
        else if (document.getElementById("sxModalMask")?.classList.contains("open")) closeModal();
        else if (document.getElementById("sxDrawerMask")?.classList.contains("open")) closeDrawer();
      }
      if (s.cmdOpen) {
        const list = Array.isArray(s._cmdMatched) ? s._cmdMatched : [];
        if (event.key === "ArrowDown" && list.length) {
          event.preventDefault();
          s.cmdIndex = (s.cmdIndex + 1) % list.length;
          renderCommandList();
        } else if (event.key === "ArrowUp" && list.length) {
          event.preventDefault();
          s.cmdIndex = (s.cmdIndex - 1 + list.length) % list.length;
          renderCommandList();
        } else if (event.key === "Enter" && list.length) {
          event.preventDefault();
          executeCommandItem(s.cmdIndex).catch((err) => toast(err.message, false));
        }
      }
    });

    const cmdInp = document.getElementById("sxCmdInput");
    if (cmdInp) {
      cmdInp.addEventListener("input", () => {
        s.cmdQuery = cmdInp.value;
        s.cmdIndex = 0;
        renderCommandList();
      });
    }

    document.getElementById("sxCmdBtn")?.addEventListener("click", openCommandPalette);
    document.getElementById("sxDrawerClose")?.addEventListener("click", closeDrawer);
    document.getElementById("sxModalClose")?.addEventListener("click", closeModal);
    document.getElementById("sxRefreshBtn")?.addEventListener("click", () => {
      refreshActiveView().then(() => toast("已刷新当前视图数据")).catch((e) => toast(e.message, false));
    });
    document.getElementById("sxCreateUserQuickBtn")?.addEventListener("click", () => {
      Promise.resolve(a.allUsers && s.allUsers.length ? null : a.loadAccountsData().catch(() => null))
        .then(() => a.openCreateUserModal());
    });

    document.getElementById("sxLogoutBtn")?.addEventListener("click", async () => {
      cleanupLiveResources();
      if (s.adminSession && s.adminSession.refresh_token) {
        await s.fetch(s.API_PREFIX + "/auth/logout", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ refresh_token: s.adminSession.refresh_token })
        }).catch(() => {});
      }
      writeSession(null);
      showLogin();
    });

    const loginForm = document.getElementById("sxLoginForm");
    if (loginForm) {
      loginForm.addEventListener("submit", async (event) => {
        event.preventDefault();
        const username = String(document.getElementById("sxLoginUsername")?.value || "").trim();
        const password = String(document.getElementById("sxLoginPassword")?.value || "");
        const btn = document.getElementById("sxLoginBtn");
        if (btn) btn.disabled = true;
        try {
          const resp = await s.fetch(s.API_PREFIX + "/auth/login", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Device-Fingerprint": a.getDeviceFingerprint()
            },
            body: JSON.stringify({
              username,
              password,
              device_fingerprint: a.getDeviceFingerprint()
            })
          });
          const payload = await resp.json().catch(() => null);
          if (!resp.ok || !payload || !payload.ok || !payload.data) {
            throw new Error((payload && payload.error && payload.error.message) || "管理员登录失败。");
          }
          writeSession(payload.data);
          showShell();
          startHeartbeatLoop();
          await Promise.all([
            a.loadAccountsData().catch(() => null),
            switchView("overview")
          ]);
        } catch (err) {
          showLogin(err.message);
        } finally {
          if (btn) btn.disabled = false;
        }
      });
    }

    const existing = readSession();
    if (existing && existing.access_token) {
      showShell();
      startHeartbeatLoop();
      Promise.all([
        a.loadAccountsData().catch(() => null),
        switchView("overview")
      ]).catch(() => {
        cleanupLiveResources();
        showLogin("登录会话校验失败，请重新登录。");
      });
    } else {
      showLogin();
    }
  }

  return {
    NAV_GROUPS,
    renderSidebar,
    renderSubTabs,
    refreshActiveView,
    switchView,
    switchSubTab,
    refreshHeartbeatBar,
    startHeartbeatLoop,
    openCommandPalette,
    closeCommandPalette,
    renderCommandList,
    executeCommandItem,
    handleDelegatedAction,
    initAdminApp
  };
}
