/** Customer account directory, family grouping, creation modal & 4-tab slide-over detail drawer. */
export function registerAccountFeatures(adminContext) {
  const s = adminContext.state;
  const {
    esc,
    fmtNum,
    fmtMb,
    fmtTime,
    resolveAccountClass,
    renderAccountClassBadge,
    adminApi,
    openModal,
    closeModal,
    openDrawer,
    closeDrawer,
    toast
  } = adminContext.actions;

  const FEATURE_LABELS = [
    ["allow_1688", "启用 1688 店铺采集、铺货与流量分析"],
    ["allow_image_edit", "启用 AI 自由画布与视觉生成"],
    ["allow_toolbox", "启用 AI 批量出图与商品文案能力"],
    ["export_enabled", "允许商品数据 JSON 导出"]
  ];

  async function loadAccountsData() {
    const res = await adminApi("/users");
    s.allUsers = Array.isArray(res.users) ? res.users : [];
    s.allPlans = Array.isArray(res.plans) ? res.plans : [];
    if (s.activeView === "users") renderUsers();
    if (s.drawerUserId) await refreshOpenUserDrawer(s.drawerUserId);
  }

  function findUserById(userId) {
    return (s.allUsers || []).find((u) => Number(u.user_id) === Number(userId)) || null;
  }

  function renderStatusBadge(u) {
    const st = String(u.effective_status || u.user_status || "active");
    if (st === "active") return '<span class="sx-pill green">正常</span>';
    if (st === "expired") return '<span class="sx-pill amber">到期</span>';
    if (st === "parent_disabled") return '<span class="sx-pill red">主停用</span>';
    return '<span class="sx-pill red">停用</span>';
  }

  function formatExpiryMeta(expiresAt) {
    if (!expiresAt) return { text: "永久 / 未设置", warn: false };
    const ts = Date.parse(expiresAt);
    if (!Number.isFinite(ts)) return { text: String(expiresAt).slice(0, 10), warn: false };
    const dateStr = String(expiresAt).slice(0, 10);
    const daysLeft = Math.ceil((ts - Date.now()) / 86400000);
    if (daysLeft <= 0) return { text: dateStr, warn: true };
    if (daysLeft <= 3) return { text: `${dateStr} (剩${daysLeft}天)`, warn: true };
    return { text: dateStr, warn: false };
  }

  function toggleTreeMain(tenantId) {
    const tid = Number(tenantId);
    if (!s.collapsedMainTenants) s.collapsedMainTenants = new Set();
    if (s.collapsedMainTenants.has(tid)) s.collapsedMainTenants.delete(tid);
    else s.collapsedMainTenants.add(tid);
    renderUsers();
  }

  function expandAllTrees() {
    if (!s.collapsedMainTenants) s.collapsedMainTenants = new Set();
    s.collapsedMainTenants.clear();
    renderUsers();
  }

  function collapseAllTrees() {
    if (!s.collapsedMainTenants) s.collapsedMainTenants = new Set();
    s.collapsedMainTenants.clear();
    for (const u of (s.allUsers || [])) {
      if (resolveAccountClass(u) === "main") {
        s.collapsedMainTenants.add(Number(u.tenant_id));
      }
    }
    renderUsers();
  }

  function toBeijingDateStr(isoOrMs) {
    const ts = isoOrMs === undefined
      ? Date.now()
      : (typeof isoOrMs === "number" ? isoOrMs : Date.parse(String(isoOrMs || "")));
    if (!Number.isFinite(ts)) return "";
    return new Date(ts + 8 * 3600000).toISOString().slice(0, 10);
  }

  function setDrawerWalletPreset(preset) {
    if (!s.drawerWalletFilters) s.drawerWalletFilters = { preset: "30d", date_from: "", date_to: "", scope_mode: "", view_mode: "events" };
    s.drawerWalletFilters.preset = String(preset || "30d");
    s.drawerWalletFilters.date_from = "";
    s.drawerWalletFilters.date_to = "";
    if (s.drawerUserId) refreshOpenUserDrawer(s.drawerUserId).catch((e) => toast(e.message, false));
  }

  function applyDrawerWalletFilter() {
    if (!s.drawerWalletFilters) s.drawerWalletFilters = { preset: "30d", date_from: "", date_to: "", scope_mode: "", view_mode: "events" };
    const fromVal = String(document.getElementById("sxDuWalletFrom")?.value || "").trim();
    const toVal = String(document.getElementById("sxDuWalletTo")?.value || "").trim();
    s.drawerWalletFilters.date_from = fromVal;
    s.drawerWalletFilters.date_to = toVal;
    s.drawerWalletFilters.preset = (fromVal || toVal) ? "custom" : "all";
    if (s.drawerUserId) refreshOpenUserDrawer(s.drawerUserId).catch((e) => toast(e.message, false));
  }

  function setDrawerWalletMode(viewMode, scopeMode) {
    if (!s.drawerWalletFilters) s.drawerWalletFilters = { preset: "30d", date_from: "", date_to: "", scope_mode: "", view_mode: "events" };
    if (viewMode === "events" || viewMode === "raw") s.drawerWalletFilters.view_mode = viewMode;
    if (scopeMode === "pool" || scopeMode === "actor") s.drawerWalletFilters.scope_mode = scopeMode;
    if (s.drawerUserId) refreshOpenUserDrawer(s.drawerUserId).catch((e) => toast(e.message, false));
  }

  function toggleTodayRegisteredFilter() {
    if (!s.userFilters) s.userFilters = { q: "", cls: "all", plan: "all", status: "all", reg_date: "all" };
    s.userFilters.reg_date = s.userFilters.reg_date === "today" ? "all" : "today";
    renderUsers();
  }

  function renderUsers() {
    const body = document.getElementById("sxViewBody");
    if (!body) return;
    if (!s.collapsedMainTenants) s.collapsedMainTenants = new Set();
    const f = Object.assign({ q: "", cls: "all", plan: "all", status: "all", reg_date: "all" }, s.userFilters || {});
    const todayBeij = toBeijingDateStr();
    const sevenDaysAgoMs = Date.now() - 7 * 86400000;
    const isRegToday = (u) => Boolean(u && u.created_at && toBeijingDateStr(u.created_at) === todayBeij);
    const subTab = s.subTabs.users || "all";
    const kw = String(f.q || "").trim().toLowerCase();
    const allUsers = Array.isArray(s.allUsers) ? s.allUsers : [];

    const mains = allUsers.filter((u) => resolveAccountClass(u) === "main");
    const subs = allUsers.filter((u) => resolveAccountClass(u) === "sub");
    const admins = allUsers.filter((u) => resolveAccountClass(u) === "admin");
    const todayCustomers = allUsers.filter((u) => resolveAccountClass(u) !== "admin" && isRegToday(u));
    const byTenant = new Map(allUsers.map((u) => [Number(u.tenant_id), u]));
    const subsByParent = new Map();
    for (const sub of subs) {
      const pt = Number(sub.parent_tenant_id || 0);
      if (!subsByParent.has(pt)) subsByParent.set(pt, []);
      subsByParent.get(pt).push(sub);
    }

    const matchesAccount = (u) => {
      const cls = resolveAccountClass(u);
      if (f.plan !== "all" && String(u.plan_code || "") !== f.plan) return false;
      if (f.status !== "all" && String(u.effective_status || "") !== f.status) return false;
      if (f.reg_date === "today" && !isRegToday(u)) return false;
      if (f.reg_date === "7d") {
        const createdMs = Date.parse(String(u.created_at || ""));
        if (!Number.isFinite(createdMs) || createdMs < sevenDaysAgoMs) return false;
      }
      if (kw) {
        const hay = `${u.username} ${u.tenant_id} ${u.owner_username || ""} ${u.contact || ""} ${u.plan_name || ""}`.toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      if (f.cls !== "all" && cls !== f.cls) return false;
      if (subTab !== "all" && cls !== subTab) return false;
      return true;
    };

    const effectiveClassFilter = subTab !== "all" ? subTab : (f.cls !== "all" ? f.cls : "all");
    const hasSearchOrAttrFilter = Boolean(kw || f.plan !== "all" || f.status !== "all" || f.reg_date !== "all");
    const treeRows = [];

    if (effectiveClassFilter === "sub") {
      for (const sub of subs) {
        if (!matchesAccount(sub)) continue;
        const parent = byTenant.get(Number(sub.parent_tenant_id || 0)) || null;
        treeRows.push({ u: sub, isChild: true, childCount: 0, collapsed: false, parent });
      }
    } else if (effectiveClassFilter === "admin") {
      for (const adm of admins) {
        if (!matchesAccount(adm)) continue;
        treeRows.push({ u: adm, isChild: false, childCount: 0, collapsed: false, parent: null });
      }
    } else {
      const placedSubIds = new Set();
      for (const m of mains) {
        const children = subsByParent.get(Number(m.tenant_id)) || [];
        const mOk = matchesAccount(m);
        const cMatch = effectiveClassFilter === "main" ? [] : children.filter(matchesAccount);
        if (!mOk && !cMatch.length) continue;
        const collapsed = effectiveClassFilter === "main"
          ? true
          : (!hasSearchOrAttrFilter && s.collapsedMainTenants.has(Number(m.tenant_id)));
        treeRows.push({
          u: m,
          isChild: false,
          childCount: children.length,
          collapsed,
          parent: null,
          hideToggle: effectiveClassFilter === "main"
        });
        if (!collapsed && effectiveClassFilter !== "main") {
          const visibleChildren = hasSearchOrAttrFilter ? (cMatch.length ? cMatch : (mOk ? children : [])) : children;
          for (const ch of visibleChildren) {
            placedSubIds.add(Number(ch.user_id));
            treeRows.push({ u: ch, isChild: true, childCount: 0, collapsed: false, parent: m });
          }
        }
      }
      if (effectiveClassFilter === "all") {
        for (const sub of subs) {
          if (placedSubIds.has(Number(sub.user_id))) continue;
          if (byTenant.has(Number(sub.parent_tenant_id || 0))) continue;
          if (!matchesAccount(sub)) continue;
          treeRows.push({ u: sub, isChild: true, childCount: 0, collapsed: false, parent: null });
        }
        for (const adm of admins) {
          if (!matchesAccount(adm)) continue;
          treeRows.push({ u: adm, isChild: false, childCount: 0, collapsed: false, parent: null, hideToggle: true });
        }
      }
    }

    const needAct = allUsers.filter((u) => String(u.effective_status || u.user_status || "active") !== "active").length;
    const totalPool = mains.reduce((sum, u) => sum + Number(u.credits_balance || 0), 0);

    const summary = `
      <div class="sx-grid sx-g5" style="margin-bottom:14px;">
        <div class="sx-kpi">
          <div class="sx-kpi-label"><span>主账号租户</span><span class="sx-pill purple">MAIN</span></div>
          <div class="sx-kpi-val">${fmtNum(mains.length)}</div>
          <div class="sx-kpi-sub">独立套餐与统一共享积分池</div>
        </div>
        <div class="sx-kpi">
          <div class="sx-kpi-label"><span>子账号成员</span><span class="sx-pill cyan">SUB</span></div>
          <div class="sx-kpi-val">${fmtNum(subs.length)}</div>
          <div class="sx-kpi-sub">自动继承主账号套餐与积分池</div>
        </div>
        <div class="sx-kpi clickable" data-act="toggle-today-users" style="cursor:pointer;${f.reg_date === "today" ? "border-color:var(--accent);box-shadow:0 0 0 1px var(--accent);" : ""}">
          <div class="sx-kpi-label"><span>今日新注册</span><span class="sx-pill ${todayCustomers.length ? "orange" : "green"}">${esc(todayBeij)}</span></div>
          <div class="sx-kpi-val" style="color:${todayCustomers.length ? "var(--accent2)" : "var(--muted)"};">${fmtNum(todayCustomers.length)}</div>
          <div class="sx-kpi-sub">${f.reg_date === "today" ? "已过滤今日注册 · 点击恢复全部" : "点击仅看今日注册客户"}</div>
        </div>
        <div class="sx-kpi">
          <div class="sx-kpi-label"><span>需处理异常</span><span class="sx-pill ${needAct ? "amber" : "green"}">${needAct ? "待跟进" : "全部正常"}</span></div>
          <div class="sx-kpi-val" style="color:${needAct ? "var(--amber)" : "var(--green)"};">${fmtNum(needAct)}</div>
          <div class="sx-kpi-sub">订阅到期或已停用账号</div>
        </div>
        <div class="sx-kpi">
          <div class="sx-kpi-label"><span>全平台共享积分总池</span><span class="sx-pill orange">主账号统一池</span></div>
          <div class="sx-kpi-val" style="color:var(--accent2);">${fmtNum(totalPool)}</div>
          <div class="sx-kpi-sub">按主账号聚合结算，无子池割裂</div>
        </div>
      </div>`;

    const planOptions = (s.allPlans || []).map((p) =>
      `<option value="${esc(p.code)}" ${f.plan === p.code ? "selected" : ""}>${esc(p.name)}</option>`
    ).join("");

    const toolbar = `
      <div class="sx-toolbar">
        <div class="sx-toolbar-left" style="flex:1;">
          <input id="sxUserSearch" class="sx-input" style="min-width:200px;flex:1;max-width:320px;" type="search" placeholder="搜索账号名、所属主账号、联系人备注..." value="${esc(f.q || "")}" />
          <select id="sxUserClassFilter" class="sx-select">
            <option value="all" ${f.cls === "all" ? "selected" : ""}>全部层级</option>
            <option value="main" ${f.cls === "main" ? "selected" : ""}>主账号</option>
            <option value="sub" ${f.cls === "sub" ? "selected" : ""}>子账号</option>
            <option value="admin" ${f.cls === "admin" ? "selected" : ""}>管理员</option>
          </select>
          <select id="sxUserStatusFilter" class="sx-select">
            <option value="all" ${f.status === "all" ? "selected" : ""}>全部状态</option>
            <option value="active" ${f.status === "active" ? "selected" : ""}>正常使用</option>
            <option value="expired" ${f.status === "expired" ? "selected" : ""}>订阅到期</option>
            <option value="disabled" ${f.status === "disabled" ? "selected" : ""}>已停用</option>
          </select>
          <select id="sxUserPlanFilter" class="sx-select"><option value="all">全部套餐</option>${planOptions}</select>
          <select id="sxUserRegFilter" class="sx-select">
            <option value="all" ${f.reg_date === "all" ? "selected" : ""}>全部注册时间</option>
            <option value="today" ${f.reg_date === "today" ? "selected" : ""}>仅看今日注册</option>
            <option value="7d" ${f.reg_date === "7d" ? "selected" : ""}>近 7 天注册</option>
          </select>
          <button type="button" class="sx-btn sx-btn-sm ${f.reg_date === "today" ? "sx-btn-primary" : ""}" data-act="toggle-today-users">今日新注册 (${fmtNum(todayCustomers.length)})</button>
        </div>
        <div class="sx-toolbar-left">
          <button type="button" class="sx-btn sx-btn-sm" data-act="tree-expand-all">展开全部</button>
          <button type="button" class="sx-btn sx-btn-sm" data-act="tree-collapse-all">折叠子账号</button>
          <button type="button" class="sx-btn sx-btn-sm sx-btn-primary" data-act="open-create-user">+ 开通新账号</button>
        </div>
      </div>`;

    const rowsHtml = treeRows.length ? treeRows.map(({ u, isChild, childCount, collapsed, parent, hideToggle }) => {
      const cls = resolveAccountClass(u);
      const inheritedSrc = isChild && parent ? parent : u;
      const usage = u.usage_today || {};
      const lim = (u.effective_limits && u.effective_limits.daily_collect_limit !== undefined)
        ? u.effective_limits
        : (inheritedSrc.effective_limits || {});
      const collected = Number(usage.collected_count || 0);
      const collectLim = Math.max(1, Number(lim.daily_collect_limit || 30));
      const coPct = Math.min(100, Math.round((collected / collectLim) * 100));
      const aiToday = Number(usage.tuba_calls || 0) + Number(usage.kimi_calls || 0);
      const exp = formatExpiryMeta(isChild && parent ? (parent.expires_at || u.expires_at) : u.expires_at);
      const ownerName = (parent && parent.username) || u.owner_username || "主账号";
      const isOnline = Number(u.active_devices_count || 0) > 0;
      const planCode = String(u.plan_code || "").toLowerCase();
      const planPillCls = planCode === "pro" ? "green" : (planCode === "basic" ? "purple" : "amber");
      const teamSpentToday = Number(u.team_credits_spent_today !== undefined ? u.team_credits_spent_today : (usage.credits_spent || 0));
      const ownSpentToday = Number(usage.credits_spent || 0);
      const feat = (u.effective_features && Object.keys(u.effective_features).length)
        ? u.effective_features
        : (inheritedSrc.effective_features || {});
      const featChips = [
        ["allow_1688", "1688 矩阵"],
        ["allow_image_edit", "自由画布"],
        ["allow_toolbox", "AI 批图文案"],
        ["export_enabled", "导出"]
      ].map(([fk, fl]) => {
        const enabled = Boolean(feat[fk]);
        return `<span class="sx-pill ${enabled ? "green" : ""}" style="font-size:10px;${enabled ? "" : "opacity:0.55;"}">${fl} ${enabled ? "开" : "关"}</span>`;
      }).join("");

      const currentAdminId = Number(s.adminSession && s.adminSession.user && s.adminSession.user.id || 0);
      const isSelf = currentAdminId > 0 && Number(u.user_id) === currentAdminId;
      const regToday = isRegToday(u);
      return `
        <tr class="clickable ${isChild ? "is-sub" : ""}" data-act="open-user" data-id="${Number(u.user_id)}">
          <td class="${isChild ? "sx-tree-indent" : ""}">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              ${!isChild && !hideToggle && childCount > 0
                ? `<button type="button" class="sx-btn sx-btn-xs sx-tree-toggle" data-act="toggle-tree-main" data-tid="${Number(u.tenant_id)}" title="${collapsed ? "展开子账号" : "折叠子账号"}">${collapsed ? "▸" : "▾"}</button>`
                : ""}
              <b>${esc(u.username)}</b>
              ${renderAccountClassBadge(u)}
              ${renderStatusBadge(u)}
              ${regToday ? '<span class="sx-pill orange">今日新注册</span>' : ""}
              ${isOnline ? '<span class="sx-dot" title="当前在线"></span>' : ""}
            </div>
            <div style="font-size:11px;color:var(--muted);margin-top:3px;">
              ${u.contact ? esc(u.contact) + " · " : ""}${isChild ? `隶属 ${esc(ownerName)}` : `租户 #${Number(u.tenant_id)}`} · 注册 ${esc(fmtTime(u.created_at))} · 最近 ${esc(fmtTime(u.last_online_at))}${!isChild && cls === "main" ? ` · 子账号 ${childCount}/${Number(u.max_sub_accounts || 0)}` : ""}
            </div>
          </td>
          <td>
            ${isChild
              ? '<span class="sx-pill green">继承主账号</span>'
              : `<span class="sx-pill ${planPillCls}">${esc(u.plan_name || u.plan_code || "—")}</span>`}
            <div class="mono" style="font-size:11px;color:${exp.warn ? "var(--amber)" : "var(--muted)"};margin-top:4px;">${esc(exp.text)}</div>
          </td>
          <td style="min-width:160px;">
            <div style="display:flex;justify-content:space-between;font-size:11px;"><span>今日入库</span><span class="mono"><b>${fmtNum(collected)}</b>/${fmtNum(lim.daily_collect_limit || 0)}</span></div>
            <div class="sx-mini-prog"><span class="${coPct > 85 ? "amber" : "green"}" style="width:${coPct}%;"></span></div>
            <div style="display:flex;justify-content:space-between;font-size:11px;margin-top:5px;color:var(--muted);"><span>今日 AI 调用</span><span class="mono"><b>${fmtNum(aiToday)}</b> 次</span></div>
          </td>
          <td>
            ${isChild
              ? `<span class="sx-pill orange">共用 ${esc(ownerName)} 池</span><div class="mono" style="font-size:11px;color:var(--muted);margin-top:4px;">今日贡献消耗 -${fmtNum(ownSpentToday)}</div>`
              : `<div class="mono" style="font-size:15px;font-weight:700;color:var(--accent2);">${fmtNum(u.credits_balance)}</div><div class="mono" style="font-size:11px;color:var(--muted);margin-top:2px;">今日全队耗 -${fmtNum(teamSpentToday)}</div>`}
          </td>
          <td>
            <div style="display:flex;gap:4px;flex-wrap:wrap;">${featChips}</div>
            <div style="font-size:11px;color:var(--muted);margin-top:4px;">RPM ${Number(lim.rpm_limit || 0) > 0 ? fmtNum(lim.rpm_limit) + "/分" : "不限"} · 在线 ${Number(u.active_devices_count || 0)} 台</div>
          </td>
          <td style="text-align:right;white-space:nowrap;">
            <div style="display:inline-flex;gap:5px;flex-wrap:wrap;justify-content:flex-end;">
              <button type="button" class="sx-btn sx-btn-xs sx-btn-primary" data-act="open-user" data-id="${Number(u.user_id)}">治理抽屉 →</button>
              ${!isChild
                ? `<button type="button" class="sx-btn sx-btn-xs" data-act="open-user-wallet" data-id="${Number(u.user_id)}">充值</button>`
                : `<button type="button" class="sx-btn sx-btn-xs" data-act="open-user-wallet" data-id="${Number(u.user_id)}">消费流水</button>`}
              ${!isSelf ? `<button type="button" class="sx-btn sx-btn-xs sx-btn-danger" data-act="open-delete-user" data-id="${Number(u.user_id)}">删除</button>` : ""}
            </div>
          </td>
        </tr>`;
    }).join("") : '<tr><td colspan="6"><div class="sx-empty">没有符合当前条件的客户账号</div></td></tr>';

    body.innerHTML = summary + `<div class="sx-card">${toolbar}<div class="sx-table-wrap"><table class="sx-table">
      <thead><tr><th>账号树 & 状态</th><th>套餐与有效期</th><th>今日用量 / 上限</th><th>共享积分池</th><th>功能权限 & 速率</th><th style="text-align:right;">管控操作</th></tr></thead>
      <tbody>${rowsHtml}</tbody>
    </table></div></div>`;

    const searchInp = document.getElementById("sxUserSearch");
    if (searchInp) {
      searchInp.addEventListener("input", () => {
        s.userFilters.q = searchInp.value;
        renderUsers();
      });
    }
    const clsSel = document.getElementById("sxUserClassFilter");
    if (clsSel) {
      clsSel.addEventListener("change", () => {
        s.userFilters.cls = clsSel.value;
        renderUsers();
      });
    }
    const planSel = document.getElementById("sxUserPlanFilter");
    if (planSel) {
      planSel.addEventListener("change", () => {
        s.userFilters.plan = planSel.value;
        renderUsers();
      });
    }
    const statusSel = document.getElementById("sxUserStatusFilter");
    if (statusSel) {
      statusSel.addEventListener("change", () => {
        s.userFilters.status = statusSel.value;
        renderUsers();
      });
    }
    const regSel = document.getElementById("sxUserRegFilter");
    if (regSel) {
      regSel.addEventListener("change", () => {
        if (!s.userFilters) s.userFilters = { q: "", cls: "all", plan: "all", status: "all", reg_date: "all" };
        s.userFilters.reg_date = regSel.value;
        renderUsers();
      });
    }
  }

  function openCreateUserModal() {
    const mainOwners = (s.allUsers || []).filter((u) => resolveAccountClass(u) === "main");
    const planOptions = (s.allPlans || []).map((p) => `<option value="${esc(p.code)}" ${p.code === "trial" ? "selected" : ""}>${esc(p.name)} (${esc(p.code)})</option>`).join("");
    const parentOptions = mainOwners.map((m) => `<option value="${Number(m.user_id)}">${esc(m.username)} (#${Number(m.tenant_id)})</option>`).join("");

    openModal("开通新客户 / 子账号", "即时创建租户沙箱、初始套餐与共享积分池", `
      <form id="sxCreateUserForm">
        <div class="sx-grid sx-g2">
          <div class="sx-field">
            <label>账号层级 *</label>
            <select id="sxCuClass" class="sx-select sx-input-full">
              <option value="main">MAIN 客户主账号</option>
              <option value="sub">SUB 团队子账号</option>
              <option value="admin">ADMIN 系统管理员</option>
            </select>
          </div>
          <div class="sx-field">
            <label>用户名 *</label>
            <input id="sxCuUsername" class="sx-input sx-input-full" type="text" required minlength="2" placeholder="例如 team_brand01" />
          </div>
          <div class="sx-field">
            <label>登录密码 *</label>
            <input id="sxCuPassword" class="sx-input sx-input-full" type="password" required minlength="6" placeholder="至少 6 位" />
          </div>
          <div class="sx-field">
            <label>联系方式 / 备注</label>
            <input id="sxCuContact" class="sx-input sx-input-full" type="text" placeholder="微信 / 手机号 / 公司名" />
          </div>
        </div>
        <div id="sxCuParentBox" class="sx-field hidden">
          <label>隶属客户主账号（创建 sub 时必选）*</label>
          <select id="sxCuParentUser" class="sx-select sx-input-full">
            <option value="">-- 请选择所属主账号 --</option>
            ${parentOptions}
          </select>
          <small>子账号无需单独配置：将全量继承所选主账号的套餐有效期、配额上限、功能权限与共享积分池。</small>
        </div>
        <div id="sxCuMainFields">
          <div class="sx-grid sx-g2">
            <div class="sx-field">
              <label>订阅套餐</label>
              <select id="sxCuPlan" class="sx-select sx-input-full">${planOptions}</select>
            </div>
            <div class="sx-field">
              <label>有效天数</label>
              <input id="sxCuDays" class="sx-input sx-input-full mono" type="number" min="1" max="3650" value="30" />
            </div>
          </div>
          <div class="sx-field">
            <label>子账号上限覆盖（留空用套餐默认）</label>
            <input id="sxCuMaxSubs" class="sx-input sx-input-full mono" type="number" min="0" placeholder="可选整数" />
            <small>新账号初始积分由后端按所选套餐的全局配额统一控制；所有主账号统一使用共享积分池，旗下子账号直接消耗主账号积分余额。</small>
          </div>
        </div>
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px;">
          <button type="button" class="sx-btn" data-act="close-modal">取消</button>
          <button type="submit" class="sx-btn sx-btn-primary">确认开通账号</button>
        </div>
      </form>
    `);

    const clsSel = document.getElementById("sxCuClass");
    const parentBox = document.getElementById("sxCuParentBox");
    const mainBox = document.getElementById("sxCuMainFields");
    if (clsSel) {
      clsSel.addEventListener("change", () => {
        const val = clsSel.value;
        if (parentBox) parentBox.classList.toggle("hidden", val !== "sub");
        if (mainBox) mainBox.classList.toggle("hidden", val === "sub");
      });
    }
    const form = document.getElementById("sxCreateUserForm");
    if (form) {
      form.addEventListener("submit", (e) => {
        e.preventDefault();
        submitCreateUser().catch((err) => toast(err.message, false));
      });
    }
  }

  async function submitCreateUser() {
    const cls = String(document.getElementById("sxCuClass")?.value || "main");
    const payload = {
      account_class: cls,
      username: String(document.getElementById("sxCuUsername")?.value || "").trim(),
      password: String(document.getElementById("sxCuPassword")?.value || ""),
      contact: String(document.getElementById("sxCuContact")?.value || "").trim()
    };
    if (cls === "sub") {
      const parentUid = String(document.getElementById("sxCuParentUser")?.value || "").trim();
      if (!parentUid) throw new Error("请选择子账号所属的客户主账号。");
      payload.parent_user_id = Number(parentUid);
    } else {
      payload.plan_code = String(document.getElementById("sxCuPlan")?.value || "trial");
      payload.valid_days = Number(document.getElementById("sxCuDays")?.value || 30);
      const maxSubs = String(document.getElementById("sxCuMaxSubs")?.value || "").trim();
      if (maxSubs !== "") payload.max_sub_accounts = Number(maxSubs);
    }
    await adminApi("/users", { method: "POST", body: JSON.stringify(payload) });
    closeModal();
    toast("新账号 " + payload.username + " 开通成功");
    await loadAccountsData();
  }

  async function refreshOpenUserDrawer(userId) {
    const u = findUserById(userId);
    if (!u) return;
    s.drawerUserId = Number(u.user_id);
    const cls = resolveAccountClass(u);
    const isSub = cls === "sub";
    const parentUser = isSub
      ? ((s.allUsers || []).find((x) => Number(x.tenant_id) === Number(u.parent_tenant_id)) || null)
      : null;
    const ownerName = (parentUser && parentUser.username) || u.owner_username || ("#" + Number(u.parent_tenant_id || 0));
    const drawerTabs = isSub
      ? [["overview", "概览与继承策略"], ["wallet", "共享池与消费流水"]]
      : [["overview", "概览与会员配额"], ["wallet", "积分池与流水"]];
    const requestedTab = s.drawerUserTab || "overview";
    const tab = drawerTabs.some(([id]) => id === requestedTab) ? requestedTab : "overview";
    s.drawerUserTab = tab;

    let devicesHtml = "";
    let ledgerHtml = "";

    if (tab === "overview") {
      try {
        const res = await adminApi(`/users/${Number(u.user_id)}/devices`);
        const devs = Array.isArray(res.devices) ? res.devices : [];
        devicesHtml = devs.length ? `
          <div class="sx-table-wrap"><table class="sx-table">
            <thead><tr><th>设备名称 / 类型</th><th>IP 与最近活跃</th><th>状态</th><th>操作</th></tr></thead>
            <tbody>${devs.map((d) => `
              <tr>
                <td><b>${esc(d.device_name || d.device_fingerprint)}</b><div class="mono" style="font-size:10.5px;color:var(--muted);">${esc(d.client_type || "web")}</div></td>
                <td class="mono">${esc(d.last_ip || "—")}<div style="font-size:10.5px;color:var(--muted);">${esc(fmtTime(d.last_seen_at))}</div></td>
                <td>${d.revoked_at ? '<span class="sx-pill red">已吊销</span>' : '<span class="sx-pill green">授权中</span>'}</td>
                <td>${d.revoked_at ? "—" : `<button type="button" class="sx-btn sx-btn-xs sx-btn-danger" data-act="revoke-device" data-id="${Number(d.id)}" data-uid="${Number(u.user_id)}">踢下线</button>`}</td>
              </tr>`).join("")}
            </tbody>
          </table></div>` : '<div class="sx-empty">暂无设备授权记录</div>';
      } catch (err) {
        devicesHtml = `<div class="sx-notice warn">${esc(err.message)}</div>`;
      }
    } else if (tab === "wallet") {
      try {
        const dw = s.drawerWalletFilters || (s.drawerWalletFilters = { preset: "30d", date_from: "", date_to: "", scope_mode: "", view_mode: "events" });
        const bjDate = (offset) => new Date(Date.now() + 8 * 3600000 + Number(offset || 0) * 86400000).toISOString().slice(0, 10);
        const qs = new URLSearchParams({ limit: "100" });
        if (dw.preset === "today") {
          const d = bjDate(0);
          qs.set("date_from", d);
          qs.set("date_to", d);
        } else if (dw.preset === "yesterday") {
          const d = bjDate(-1);
          qs.set("date_from", d);
          qs.set("date_to", d);
        } else if (dw.preset === "7d") {
          qs.set("date_from", bjDate(-6));
          qs.set("date_to", bjDate(0));
        } else if (dw.preset === "30d") {
          qs.set("date_from", bjDate(-29));
          qs.set("date_to", bjDate(0));
        } else if (dw.preset === "custom") {
          if (dw.date_from) qs.set("date_from", dw.date_from);
          if (dw.date_to) qs.set("date_to", dw.date_to);
        }
        if (!isSub && dw.scope_mode) qs.set("scope_mode", dw.scope_mode);

        const res = await adminApi(`/tenants/${Number(u.tenant_id)}/credits/ledger?${qs.toString()}`);
        const sum = res.summary || {};
        const viewMode = dw.view_mode === "raw" ? "raw" : "events";
        const events = Array.isArray(res.events) ? res.events : [];
        const rows = Array.isArray(res.ledger) ? res.ledger : [];
        const presetLabelMap = { today: "今日", yesterday: "昨日", "7d": "近 7 天", "30d": "近 30 天", all: "全部", custom: `${dw.date_from || "最早"} ~ ${dw.date_to || "今日"}` };
        const walletToolbarHtml = `
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:10px;">
            <div class="sx-time-presets">
              ${[["today", "今日"], ["7d", "近 7 天"], ["30d", "近 30 天"], ["all", "全部"]].map(([k, lbl]) =>
                `<button type="button" class="sx-btn sx-btn-xs ${dw.preset === k ? "sx-btn-primary" : ""}" data-act="drawer-wallet-preset" data-preset="${k}">${lbl}</button>`).join("")}
            </div>
            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
              ${!isSub ? `
                <button type="button" class="sx-btn sx-btn-xs ${dw.scope_mode === "actor" ? "sx-btn-primary" : ""}" data-act="drawer-wallet-mode" data-scope="${dw.scope_mode === "actor" ? "pool" : "actor"}">${dw.scope_mode === "actor" ? "仅本人 ✓" : "看全队池"}</button>` : ""}
              <button type="button" class="sx-btn sx-btn-xs" data-act="drawer-wallet-mode" data-mode="${viewMode === "events" ? "raw" : "events"}">${viewMode === "events" ? "看拆账明细" : "看人话汇总"}</button>
              <button type="button" class="sx-btn sx-btn-xs sx-btn-primary" data-act="bill-user-ledger" data-id="${Number(u.tenant_id)}" data-scope="${isSub || dw.scope_mode === "actor" ? "actor" : "pool"}">按日期精查 →</button>
            </div>
          </div>
          <div style="padding:10px 12px;border-radius:10px;background:var(--panel2);border:1px solid var(--border);margin-bottom:12px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
            <div style="font-size:12.5px;">
              <b>${esc(presetLabelMap[dw.preset] || "本时段")}净消耗：</b>
              <span class="mono" style="font-size:18px;font-weight:800;color:var(--accent2);">${fmtNum(sum.net_spent || 0)}</span> 积分
            </div>
            <div class="mono" style="font-size:11.5px;color:var(--muted);">
              原扣 -${fmtNum(sum.total_out || 0)} · 退 +${fmtNum(sum.total_refund || 0)} · 充值 +${fmtNum(sum.total_in || 0)}
            </div>
          </div>`;

        const tableBodyHtml = viewMode === "events"
          ? (events.length ? `
            <div class="sx-table-wrap"><table class="sx-table">
              <thead><tr><th>时间</th><th>干了什么</th><th>实扣</th><th>余额</th></tr></thead>
              <tbody>${events.map((ev) => {
                const netDisp = ev.inflow > 0 && ev.gross_out === 0
                  ? `<span style="color:var(--green);font-weight:700;">+${fmtNum(ev.inflow)}</span>`
                  : (ev.net_spent === 0 && ev.gross_out > 0
                    ? `<span class="sx-pill cyan">0 全退</span>`
                    : `<span style="color:var(--red);font-weight:700;">-${fmtNum(ev.net_spent || 0)}</span>${ev.refund > 0 ? `<div style="font-size:10px;color:var(--muted);">原-${fmtNum(ev.gross_out)} 退+${fmtNum(ev.refund)}</div>` : ""}`);
                return `
                  <tr>
                    <td class="mono" style="white-space:nowrap;">${esc(fmtTime(ev.created_at))}</td>
                    <td>
                      <span class="sx-pill" style="font-size:10px;margin-right:4px;">${esc(ev.event_category_label || ev.action_label)}</span>
                      <span class="sx-ev-title">${esc(ev.event_title || ev.summary || "—")}</span>
                      ${ev.event_subtitle ? `<div class="sx-ev-sub">${esc(ev.event_subtitle)}</div>` : ""}
                    </td>
                    <td class="mono" style="white-space:nowrap;">${netDisp}</td>
                    <td class="mono">${ev.balance_after === null ? "—" : fmtNum(ev.balance_after)}</td>
                  </tr>`;
              }).join("")}
              </tbody>
            </table></div>` : '<div class="sx-empty">该时间段暂无消费或入账记录</div>')
          : (rows.length ? `
            <div class="sx-table-wrap"><table class="sx-table">
              <thead><tr><th>时间</th><th>类型</th><th>摘要</th><th>变动</th><th>余额</th></tr></thead>
              <tbody>${rows.map((it) => `
                <tr>
                  <td class="mono">${esc(fmtTime(it.created_at))}</td>
                  <td><span class="sx-pill">${esc(it.action_label || it.action_type)}</span></td>
                  <td style="font-size:11.5px;">${esc(it.summary || (it.meta && it.meta.note) || it.resource || "—")}</td>
                  <td class="mono" style="color:${it.delta >= 0 ? "var(--green)" : "var(--red)"};">${it.delta >= 0 ? "+" : ""}${fmtNum(it.delta)}</td>
                  <td class="mono">${fmtNum(it.balance_after)}</td>
                </tr>`).join("")}
              </tbody>
            </table></div>` : '<div class="sx-empty">该时间段暂无流水记录</div>');

        ledgerHtml = walletToolbarHtml + tableBodyHtml;
      } catch (err) {
        ledgerHtml = `<div class="sx-notice warn">${esc(err.message)}</div>`;
      }
    }

    const tabsHtml = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:14px;">
        <div class="sx-subtabs" style="margin-bottom:0;">
          ${drawerTabs.map(([id, label]) =>
            `<button type="button" class="sx-subtab ${tab === id ? "active" : ""}" data-act="user-drawer-tab" data-tab="${id}">${label}</button>`).join("")}
        </div>
        <button type="button" class="sx-btn sx-btn-xs" data-act="traffic-filter-user" data-user="${esc(u.username)}">查实时 API 日志 →</button>
      </div>`;

    let panelHtml = "";
    if (tab === "overview") {
      const ov = u.override_limits || {};
      const inheritedSrc = isSub && parentUser ? parentUser : u;
      const feat = (u.effective_features && Object.keys(u.effective_features).length)
        ? u.effective_features
        : (inheritedSrc.effective_features || {});
      const ownFeat = (ov && ov.features) || {};
      const lim = (u.effective_limits && u.effective_limits.daily_collect_limit !== undefined)
        ? u.effective_limits
        : (inheritedSrc.effective_limits || {});
      const planOptions = (s.allPlans || []).map((p) => `<option value="${esc(p.code)}" ${u.plan_code === p.code ? "selected" : ""}>${esc(p.name)}</option>`).join("");
      const subInheritCardHtml = (() => {
        const expIso = (parentUser && parentUser.expires_at) || u.expires_at;
        const featPills = FEATURE_LABELS.map(([fk, label]) => {
          const enabled = Boolean(feat[fk]);
          return `<span class="sx-pill ${enabled ? "green" : ""}" style="${enabled ? "" : "opacity:0.5;"}">${enabled ? "✓ " : "✕ "}${esc(label)}</span>`;
        }).join("");

        return `
          <div class="sx-card" style="margin-bottom:12px;">
            <div class="sx-card-head">
              <div>
                <h3>全量继承所属主账号配置</h3>
                <p>所属主账号：<b>${esc(ownerName)}</b> · 套餐到期：${esc(fmtTime(expIso))}</p>
              </div>
              <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                <span class="sx-pill green">全部继承主账号</span>
                ${parentUser ? `<button type="button" class="sx-btn sx-btn-xs sx-btn-primary" data-act="open-user" data-id="${Number(parentUser.user_id)}">前往主账号配置 →</button>` : ""}
              </div>
            </div>
            <div class="sx-notice" style="margin-bottom:12px;">
              子账号无需单独配置：套餐权益、每日配额上限、功能权限与共享积分池均自动全量继承所属主账号。
            </div>
            <div class="sx-grid sx-g2" style="margin-bottom:10px;">
              <div style="padding:10px 12px;border-radius:10px;background:var(--panel2);border:1px solid var(--border);">
                <div style="font-size:11px;color:var(--muted);">继承套餐</div>
                <div style="font-size:14px;font-weight:700;margin-top:3px;">${esc((parentUser && parentUser.plan_name) || u.plan_name || "—")}</div>
                <div class="mono" style="font-size:11px;color:var(--muted);margin-top:2px;">到期 ${esc(fmtTime(expIso))}</div>
              </div>
              <div style="padding:10px 12px;border-radius:10px;background:var(--panel2);border:1px solid var(--border);">
                <div style="font-size:11px;color:var(--muted);">继承每日配额与速率</div>
                <div class="mono" style="font-size:13px;font-weight:700;margin-top:3px;">采集 ${fmtNum(lim.daily_collect_limit || 0)} · 速率 ${Number(lim.rpm_limit || 0) > 0 ? fmtNum(lim.rpm_limit) + "/分" : "不限"}</div>
                <div class="mono" style="font-size:11px;color:var(--muted);margin-top:2px;">单设备登录隔离</div>
              </div>
            </div>
            <div>
              <div style="font-size:11px;color:var(--muted);margin-bottom:6px;">继承功能权限</div>
              <div style="display:flex;gap:6px;flex-wrap:wrap;">${featPills}</div>
            </div>
          </div>`;
      })();

      const mainSubscriptionCardHtml = `
        <div class="sx-card" style="margin-bottom:12px;">
          <div class="sx-card-head"><div><h3>会员订阅与配额覆写</h3><p>到期时间：${esc(fmtTime(u.expires_at))}</p></div></div>
          <div class="sx-grid sx-g3">
            <div class="sx-field"><label>绑定套餐</label><select id="sxDuPlan" class="sx-select sx-input-full">${planOptions}</select></div>
            <div class="sx-field"><label>续期天数 (+天)</label><input id="sxDuExtendDays" class="sx-input sx-input-full mono" type="number" min="0" max="3650" value="0" /></div>
            <div class="sx-field"><label>订阅状态</label><select id="sxDuSubStatus" class="sx-select sx-input-full"><option value="active" ${u.sub_status === "active" ? "selected" : ""}>正常生效</option><option value="trial" ${u.sub_status === "trial" ? "selected" : ""}>试用中</option><option value="suspended" ${u.sub_status === "suspended" ? "selected" : ""}>已暂停</option></select></div>
          </div>
          <div class="sx-grid sx-g2">
            <div class="sx-field"><label>每日入库商品上限（留空按套餐）</label><input id="sxDuCollectLim" class="sx-input sx-input-full mono" type="number" min="0" value="${ov.daily_collect_limit !== undefined ? Number(ov.daily_collect_limit) : ""}" placeholder="当前 ${Number(lim.daily_collect_limit || 0)}" /></div>
            <div class="sx-field"><label>每分钟请求速率上限 (RPM)</label><input id="sxDuRpmLim" class="sx-input sx-input-full mono" type="number" min="1" value="${ov.rpm_limit !== undefined ? Number(ov.rpm_limit) : ""}" placeholder="当前 ${Number(lim.rpm_limit || 120)}" /></div>
          </div>
          <div style="margin:6px 0 10px;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;">
            ${FEATURE_LABELS.map(([fk, label]) => {
              const checked = ownFeat[fk] !== undefined ? Boolean(ownFeat[fk]) : Boolean(feat[fk]);
              return `<label style="display:flex;align-items:center;gap:7px;font-size:11.5px;cursor:pointer;"><input type="checkbox" class="sx-du-feat" data-fkey="${fk}" ${checked ? "checked" : ""} /><span>${esc(label)}</span></label>`;
            }).join("")}
          </div>
          <div style="display:flex;justify-content:flex-end;">
            <button type="button" class="sx-btn sx-btn-sm sx-btn-primary" data-act="save-user-sub" data-tid="${Number(u.tenant_id)}" data-uid="${Number(u.user_id)}">保存会员与功能权限</button>
          </div>
        </div>`;

      panelHtml = `
        <div class="sx-card" style="margin-bottom:12px;">
          <div class="sx-card-head"><div><h3>安全与账号状态</h3><p>重置密码或停用后立即踢出该账号全端会话</p></div>${renderStatusBadge(u)}</div>
          <div class="sx-grid sx-g2">
            <div class="sx-field"><label>账号状态</label><select id="sxDuStatus" class="sx-select sx-input-full"><option value="active" ${u.user_status === "active" ? "selected" : ""}>active（启用）</option><option value="disabled" ${u.user_status !== "active" ? "selected" : ""}>disabled（停用/冻结）</option></select></div>
            <div class="sx-field"><label>联系方式</label><input id="sxDuContact" class="sx-input sx-input-full" type="text" value="${esc(u.contact || "")}" /></div>
            <div class="sx-field"><label>重置新密码（留空则不改）</label><input id="sxDuPassword" class="sx-input sx-input-full" type="password" placeholder="至少 6 位" /></div>
            ${cls === "main"
              ? `<div class="sx-field"><label>子账号上限覆盖</label><input id="sxDuMaxSub" class="sx-input sx-input-full mono" type="number" min="0" value="${u.sub_account_limit_override !== null && u.sub_account_limit_override !== undefined ? Number(u.sub_account_limit_override) : ""}" placeholder="默认遵循套餐" /></div>`
              : ""}
          </div>
          <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;">
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              <button type="button" class="sx-btn sx-btn-sm sx-btn-danger" data-act="quick-logout-user" data-id="${Number(u.user_id)}">强制全端下线</button>
              ${Number(u.user_id) !== Number(s.adminSession && s.adminSession.user && s.adminSession.user.id || 0)
                ? `<button type="button" class="sx-btn sx-btn-sm sx-btn-danger" data-act="open-delete-user" data-id="${Number(u.user_id)}">删除账号</button>`
                : ""}
            </div>
            <button type="button" class="sx-btn sx-btn-sm sx-btn-primary" data-act="save-user-profile" data-id="${Number(u.user_id)}">保存账号安全设置</button>
          </div>
        </div>

        ${isSub ? subInheritCardHtml : mainSubscriptionCardHtml}

        <div class="sx-card">
          <div class="sx-card-head"><div><h3>登录授权设备</h3><p>历史及当前绑定终端指纹与 IP</p></div></div>
          ${devicesHtml}
        </div>`;
    } else if (tab === "wallet") {
      const poolTenantId = Number(u.billing_tenant_id || u.parent_tenant_id || u.tenant_id);
      panelHtml = isSub
        ? `
          <div class="sx-card" style="margin-bottom:12px;">
            <div class="sx-card-head">
              <div>
                <h3>所属主账号共享积分池</h3>
                <p>归属主账号 <b>${esc(ownerName)}</b> 共享池 (#${poolTenantId}) · 可用余额 <b class="mono" style="color:var(--accent2);">${fmtNum(u.credits_balance)}</b> 积分</p>
              </div>
              <span class="sx-pill orange">继承主账号共享池</span>
            </div>
            <div class="sx-notice" style="margin-bottom:${parentUser ? "12px" : "0"};">
              子账号不单独持有余额也不做单独调账，所有生图与文案消耗均直接从所属主账号共享积分池扣费；如需充值或调账，请前往所属主账号操作。
            </div>
            ${parentUser ? `
              <div style="display:flex;justify-content:flex-end;">
                <button type="button" class="sx-btn sx-btn-sm sx-btn-primary" data-act="open-user-wallet" data-id="${Number(parentUser.user_id)}">前往主账号调账 →</button>
              </div>` : ""}
          </div>
          <div class="sx-card">
            <div class="sx-card-head"><div><h3>消费时段统计与业务流水</h3></div></div>
            ${ledgerHtml}
          </div>`
        : `
          <div class="sx-card" style="margin-bottom:12px;">
            <div class="sx-card-head">
              <div>
                <h3>主账号共享积分池与快捷调账</h3>
                <p>当前主账号共享积分池 (#${poolTenantId}) · 可用余额 <b class="mono" style="color:var(--accent2);">${fmtNum(u.credits_balance)}</b> 积分</p>
              </div>
              <span class="sx-pill orange">主/子统一共享池</span>
            </div>
            <div class="sx-notice" style="margin-bottom:12px;">
              所有旗下子账号均直接消耗当前主账号共享积分池，无需给子账号单独划拨积分，充值后立即全队生效。
            </div>
            <div class="sx-grid sx-g3" style="align-items:end;">
              <div class="sx-field" style="margin-bottom:0;"><label>增减积分额（+/-）</label><input id="sxDuCreditDelta" class="sx-input sx-input-full mono" type="number" step="1" value="1000" /></div>
              <div class="sx-field" style="margin-bottom:0;"><label>备注</label><input id="sxDuCreditNote" class="sx-input sx-input-full" type="text" value="管理员人工调账" /></div>
              <button type="button" class="sx-btn sx-btn-primary" data-act="drawer-adjust-credit" data-tid="${poolTenantId}" data-uid="${Number(u.user_id)}">执行调账</button>
            </div>
          </div>
          <div class="sx-card">
            <div class="sx-card-head"><div><h3>消费时段统计与业务流水</h3></div></div>
            ${ledgerHtml}
          </div>`;
    }

    openDrawer(
      `账号治理 · ${u.username}`,
      `租户 #${Number(u.tenant_id)} · ${resolveAccountClass(u).toUpperCase()} · ${u.plan_name || "未开通"} · 创建于 ${fmtTime(u.created_at)}`,
      tabsHtml + panelHtml
    );
  }

  function openUserDrawer(userId, initialTab) {
    s.drawerUserTab = String(initialTab || "overview");
    refreshOpenUserDrawer(Number(userId)).catch((e) => toast(e.message, false));
  }

  function setUserDrawerTab(tab) {
    s.drawerUserTab = String(tab || "overview");
    if (s.drawerUserId) refreshOpenUserDrawer(s.drawerUserId).catch((e) => toast(e.message, false));
  }

  async function saveUserProfileUpdate(userId) {
    const payload = {
      status: String(document.getElementById("sxDuStatus")?.value || "active"),
      contact: String(document.getElementById("sxDuContact")?.value || "").trim()
    };
    const pw = String(document.getElementById("sxDuPassword")?.value || "");
    if (pw) payload.password = pw;
    const maxSubEl = document.getElementById("sxDuMaxSub");
    if (maxSubEl && !maxSubEl.disabled) {
      payload.max_sub_accounts = maxSubEl.value.trim() === "" ? null : Number(maxSubEl.value);
    }
    await adminApi(`/users/${Number(userId)}`, { method: "PATCH", body: JSON.stringify(payload) });
    toast("账号安全与基本信息已保存");
    await loadAccountsData();
  }

  async function quickToggleUserStatus(userId, nextStatus) {
    await adminApi(`/users/${Number(userId)}`, { method: "PATCH", body: JSON.stringify({ status: nextStatus }) });
    toast(nextStatus === "active" ? "账号已恢复启用" : "账号已停用并断开所有终端会话");
    await loadAccountsData();
  }

  async function quickForceLogout(userId) {
    await adminApi(`/users/${Number(userId)}`, { method: "PATCH", body: JSON.stringify({ force_logout: true }) });
    toast("已强制踢出该账号全部在线设备与 Refresh Token");
    await loadAccountsData();
  }

  function openDeleteUserModal(userId) {
    const u = findUserById(userId);
    if (!u) return;
    const cls = resolveAccountClass(u);
    const subList = cls === "main"
      ? (s.allUsers || []).filter((x) => resolveAccountClass(x) === "sub" && Number(x.parent_tenant_id) === Number(u.tenant_id))
      : [];
    const clsLabel = cls === "admin" ? "管理员" : (cls === "sub" ? "子账号" : "客户主账号");
    openModal(
      `确认删除账号 · ${u.username}`,
      `租户 #${Number(u.tenant_id)} · ${clsLabel}`,
      `
        <div class="sx-notice warn" style="margin-bottom:12px;">
          <b>高危操作提示：</b>删除后将立即吊销该账号的所有在线登录会话、Refresh Token 与 API Key，并从账号总库与统计中移除（历史财务流水与操作审计记录将继续保留，原用户名会自动释放可供重新开户）。
        </div>
        ${subList.length ? `
          <div class="sx-notice warn" style="margin-bottom:12px;border-color:rgba(239,68,68,0.45);color:var(--red);">
            该主账号名下还有 <b>${subList.length}</b> 个子账号（${esc(subList.map((x) => x.username).join("、"))}），删除主账号将<b>一并删除</b>所有旗下子账号！
          </div>` : ""}
        <div style="font-size:12px;color:var(--text2);margin-bottom:14px;">
          即将删除：<b>${esc(u.username)}</b>（#${Number(u.tenant_id)}${cls === "main" ? ` · 当前共享池余额 ${fmtNum(u.credits_balance)} 积分` : ""}）
        </div>
        <div style="display:flex;justify-content:flex-end;gap:8px;">
          <button type="button" class="sx-btn" data-act="close-modal">取消</button>
          <button type="button" class="sx-btn sx-btn-danger" data-act="confirm-delete-user" data-id="${Number(u.user_id)}">确认删除账号</button>
        </div>
      `
    );
  }

  async function confirmDeleteUser(userId) {
    const res = await adminApi(`/users/${Number(userId)}`, { method: "DELETE" });
    closeModal();
    if (Number(s.drawerUserId) === Number(userId)) {
      closeDrawer();
    }
    const extra = res && Number(res.deleted_sub_count || 0) > 0
      ? `（同时移除 ${Number(res.deleted_sub_count)} 个旗下子账号）`
      : "";
    toast(`已删除账号 ${(res && res.username) || ("#" + userId)}${extra}`);
    await loadAccountsData();
  }

  async function revokeUserDevice(deviceId, userId) {
    await adminApi(`/devices/${Number(deviceId)}`, { method: "DELETE" });
    toast("已吊销选中设备会话");
    await loadAccountsData();
    if (userId) await refreshOpenUserDrawer(userId);
  }

  async function saveUserSubscription(tenantId, userId) {
    const u = findUserById(userId);
    const isSub = u && resolveAccountClass(u) === "sub";
    const features = {};
    for (const chk of document.querySelectorAll(".sx-du-feat")) {
      features[chk.dataset.fkey] = Boolean(chk.checked);
    }
    const override_limits = { features };
    const coLim = String(document.getElementById("sxDuCollectLim")?.value || "").trim();
    const rpmLim = String(document.getElementById("sxDuRpmLim")?.value || "").trim();
    if (coLim !== "") override_limits.daily_collect_limit = Number(coLim);
    if (rpmLim !== "") override_limits.rpm_limit = Number(rpmLim);

    const payload = { override_limits };
    if (!isSub) {
      payload.plan_code = String(document.getElementById("sxDuPlan")?.value || "");
      const ext = Number(document.getElementById("sxDuExtendDays")?.value || 0);
      if (ext > 0) payload.extend_days = ext;
      payload.status = String(document.getElementById("sxDuSubStatus")?.value || "active");
    }
    await adminApi(`/tenants/${Number(tenantId)}/subscription`, { method: "PUT", body: JSON.stringify(payload) });
    toast("会员套餐与功能配额覆盖已保存");
    await loadAccountsData();
  }

  async function adjustUserCreditsFromDrawer(tenantId, userId) {
    const delta = Number(document.getElementById("sxDuCreditDelta")?.value || 0);
    const note = String(document.getElementById("sxDuCreditNote")?.value || "").trim();
    if (!Number.isInteger(delta) || delta === 0) throw new Error("请输入非零整数积分。");
    await adminApi(`/tenants/${Number(tenantId)}/credits`, {
      method: "POST",
      body: JSON.stringify({ delta, note })
    });
    toast(`调账成功 (${delta > 0 ? "+" : ""}${delta})`);
    await loadAccountsData();
    if (userId) await refreshOpenUserDrawer(userId);
  }

  return {
    loadAccountsData,
    renderUsers,
    toggleTreeMain,
    expandAllTrees,
    collapseAllTrees,
    openCreateUserModal,
    submitCreateUser,
    openUserDrawer,
    setUserDrawerTab,
    saveUserProfileUpdate,
    quickToggleUserStatus,
    quickForceLogout,
    openDeleteUserModal,
    confirmDeleteUser,
    revokeUserDevice,
    saveUserSubscription,
    adjustUserCreditsFromDrawer,
    toggleTodayRegisteredFilter,
    setDrawerWalletPreset,
    applyDrawerWalletFilter,
    setDrawerWalletMode
  };
}
