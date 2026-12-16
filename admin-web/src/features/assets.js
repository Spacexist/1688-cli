/** Business assets workspace: saved product archive, 1688 multi-shop fleet monitor, and tenant storage quota/cleanup. */
export function registerAssetsFeatures(adminContext) {
  const s = adminContext.state;
  const { esc, fmtNum, fmtMb, fmtTime, adminApi, adminApiDownload, openDrawer, openModal, closeModal, toast } = adminContext.actions;

  const SHOP_STATUS_MAP = {
    logged_in: { label: "在线可用", pill: "green" },
    online: { label: "在线可用", pill: "green" },
    ready: { label: "在线可用", pill: "green" },
    verification_required: { label: "需扫码 / 滑块验证", pill: "amber" },
    expired: { label: "登录已过期", pill: "amber" },
    error: { label: "连接异常", pill: "red" },
    logged_out: { label: "未登录", pill: "" },
    offline: { label: "未启动", pill: "" },
    unknown: { label: "未检测", pill: "" }
  };

  const JOB_STATUS_MAP = {
    queued: { label: "排队中", pill: "amber" },
    running: { label: "执行中", pill: "cyan" },
    succeeded: { label: "已完成", pill: "green" },
    completed: { label: "已完成", pill: "green" },
    draft_saved: { label: "已存草稿", pill: "green" },
    published: { label: "已上架", pill: "green" },
    failed: { label: "执行失败", pill: "red" },
    cancelled: { label: "已取消", pill: "" }
  };

  function statusPill(map, raw) {
    const key = String(raw || "").trim().toLowerCase();
    const hit = map[key] || { label: raw || "未知", pill: "" };
    return `<span class="sx-pill ${hit.pill}">${esc(hit.label)}</span>`;
  }

  async function loadAssetsData() {
    const sub = s.subTabs.assets || "saved";
    if (sub === "saved") {
      await fetchSavedData();
    } else if (sub === "ali1688") {
      [s.ali1688FleetData, s.draftConcurrency] = await Promise.all([
        adminApi("/ali1688/overview"),
        adminApi("/ali1688/draft-concurrency").catch(() => null)
      ]);
    } else if (sub === "storage") {
      s.storageData = await adminApi("/storage");
    }
    if (s.activeView === "assets") renderAssets();
  }

  async function fetchSavedData() {
    const f = s.savedFilters || {};
    const qs = new URLSearchParams();
    if (f.tenant_id) qs.set("tenant_id", String(f.tenant_id));
    if (f.platform) qs.set("platform", String(f.platform));
    if (f.date) qs.set("date", String(f.date));
    if (f.date_from) qs.set("date_from", f.date_from);
    if (f.date_to) qs.set("date_to", f.date_to);
    if (f.q) qs.set("q", String(f.q));
    qs.set("page", String(f.page || 1));
    qs.set("limit", String(f.limit || 50));
    s.savedData = await adminApi("/saved-data?" + qs.toString());
  }

  async function setSavedPage(page) {
    s.savedFilters.page = Math.max(1, Number(page) || 1);
    await loadAssetsData();
  }

  async function openSavedProductDrawer(tenantId, platform, platformId) {
    const detail = await adminApi(`/saved-data/${Number(tenantId)}/${encodeURIComponent(platform)}/${encodeURIComponent(platformId)}`);
    const rec = detail.record || {};
    openDrawer(
      `商品档案详情 · ${rec.product_name || platformId}`,
      `所属客户 ${detail.username} (#${detail.tenant_id}) · 渠道 ${platform} · 版本 v${detail.version} · 保存于 ${fmtTime(detail.saved_at)}`,
      `
        <div class="sx-grid sx-g3" style="margin-bottom:12px;">
          <div class="sx-card"><div style="font-size:11px;color:var(--muted);">商品编号</div><div class="mono" style="font-weight:700;">${esc(platformId)}</div></div>
          <div class="sx-card"><div style="font-size:11px;color:var(--muted);">SKU 规格数</div><div class="mono" style="font-weight:700;">${fmtNum(Array.isArray(rec.sku_rows) ? rec.sku_rows.length : 0)} 个</div></div>
          <div class="sx-card"><div style="font-size:11px;color:var(--muted);">主图数量</div><div class="mono" style="font-weight:700;">${fmtNum(Array.isArray(rec.main_images) ? rec.main_images.length : 0)} 张</div></div>
        </div>
        <div class="sx-card">
          <div class="sx-card-head"><div><h3>完整商品档案数据 (JSON)</h3></div></div>
          <pre class="sx-term">${esc(JSON.stringify(rec, null, 2))}</pre>
        </div>`
    );
  }

  async function exportSavedProductsJson() {
    const f = s.savedFilters || {};
    const qs = new URLSearchParams();
    if (f.tenant_id) qs.set("tenant_id", String(f.tenant_id));
    if (f.platform) qs.set("platform", String(f.platform));
    if (f.date) qs.set("date", String(f.date));
    if (f.date_from) qs.set("date_from", f.date_from);
    if (f.date_to) qs.set("date_to", f.date_to);
    if (f.q) qs.set("q", String(f.q));
    await adminApiDownload("/saved-data/export?" + qs.toString(), `products-archive-${Date.now()}.json`);
    toast("已开始下载商品档案 JSON");
  }

  function openStorageQuotaModal(tenantId, currQuotaMb, username) {
    openModal(`调整客户空间配额 · ${username || ("#" + tenantId)}`, "可设置范围 64 MB ~ 102400 MB (100 GB)", `
      <form id="sxQuotaForm">
        <div class="sx-field">
          <label>图片存储上限 (MB)</label>
          <input id="sxQuotaVal" class="sx-input sx-input-full mono" type="number" min="64" max="102400" value="${Number(currQuotaMb || 2048)}" required />
        </div>
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px;">
          <button type="button" class="sx-btn" data-act="close-modal">取消</button>
          <button type="submit" class="sx-btn sx-btn-primary">保存配额</button>
        </div>
      </form>
    `);
    const form = document.getElementById("sxQuotaForm");
    if (form) {
      form.addEventListener("submit", (e) => {
        e.preventDefault();
        saveTenantStorageQuota(tenantId).catch((err) => toast(err.message, false));
      });
    }
  }

  async function saveTenantStorageQuota(tenantId) {
    const quotaMb = Number(document.getElementById("sxQuotaVal")?.value || 2048);
    await adminApi(`/tenants/${Number(tenantId)}/storage-quota`, {
      method: "PUT",
      body: JSON.stringify({ storage_quota_mb: quotaMb })
    });
    closeModal();
    toast("客户图片存储上限已更新为 " + quotaMb + " MB");
    await loadAssetsData();
  }

  async function cleanupTempStorageCache(tenantId, maxAgeHours) {
    const res = await adminApi("/storage/cleanup", {
      method: "POST",
      body: JSON.stringify({
        tenant_id: tenantId ? Number(tenantId) : null,
        max_age_hours: maxAgeHours !== undefined ? Number(maxAgeHours) : 0
      })
    });
    toast(`安全清理完成：释放 ${res.cleaned_files} 个无用临时文件（${fmtMb(res.freed_mb)}）`);
    await loadAssetsData();
  }

  async function saveDraftConcurrency() {
    const field = document.getElementById("sxDraftConcurrency");
    const button = document.querySelector('[data-act="save-draft-concurrency"]');
    if (!field || !button || button.disabled) return;
    const per_shop = Number(field.value);
    if (!Number.isInteger(per_shop) || per_shop < 1 || per_shop > 5) return;
    button.disabled = field.disabled = true;
    try {
      s.draftConcurrency = await adminApi("/ali1688/draft-concurrency", {
        method: "PUT", body: JSON.stringify({ per_shop })
      });
      toast("已保存，每家店同时上传最多 " + s.draftConcurrency.per_shop + " 款草稿");
      if (s.activeView === "assets" && s.subTabs.assets === "ali1688") renderAssets();
    } finally {
      button.disabled = field.disabled = false;
    }
  }

  function renderAli1688Tab() {
    const data = s.ali1688FleetData || { summary: {}, shops: [], scrape_jobs: [], publish_tasks: [] };
    const sum = data.summary || {};
    const shops = Array.isArray(data.shops) ? data.shops : [];
    const scrapes = Array.isArray(data.scrape_jobs) ? data.scrape_jobs : [];
    const pubs = Array.isArray(data.publish_tasks) ? data.publish_tasks : [];

    return `
      <div class="sx-grid sx-g4" style="margin-bottom:14px;">
        <div class="sx-kpi">
          <div class="sx-kpi-label"><span>全站绑定 1688 店铺</span><span class="sx-pill ${Number(sum.shops_warn || 0) > 0 ? "amber" : "green"}">${Number(sum.shops_warn || 0) > 0 ? `${sum.shops_warn} 店需处理` : "状态平稳"}</span></div>
          <div class="sx-kpi-val">${fmtNum(sum.shops_online)} <span style="font-size:14px;color:var(--muted);">/ ${fmtNum(sum.shops_total)} 在线</span></div>
          <div class="sx-kpi-sub">未登录/离线 ${fmtNum(sum.shops_offline)} 店 · 需验证/异常 ${fmtNum(sum.shops_warn)} 店</div>
        </div>
        <div class="sx-kpi">
          <div class="sx-kpi-label"><span>同行与流量数据</span><span class="sx-pill cyan">已入库</span></div>
          <div class="sx-kpi-val">${fmtNum(sum.companies_total)} <span style="font-size:14px;color:var(--muted);">家同行</span></div>
          <div class="sx-kpi-sub">店铺经营流量快照 ${fmtNum(sum.traffic_snapshots_total)} 条</div>
        </div>
        <div class="sx-kpi">
          <div class="sx-kpi-label"><span>同行商品采集</span><span class="sx-pill ${Number(sum.scrape_running || 0) > 0 ? "cyan" : ""}">${Number(sum.scrape_running || 0) > 0 ? `进行中 ${sum.scrape_running}` : "当前空闲"}</span></div>
          <div class="sx-kpi-val">${fmtNum(sum.scrape_total)} <span style="font-size:14px;color:var(--muted);">条近期任务</span></div>
          <div class="sx-kpi-sub">失败 ${fmtNum(sum.scrape_failed)} 条</div>
        </div>
        <div class="sx-kpi">
          <div class="sx-kpi-label"><span>多店批量铺货</span><span class="sx-pill ${Number(sum.publish_failed || 0) > 0 ? "amber" : "green"}">成功 ${fmtNum(sum.publish_succeeded)}</span></div>
          <div class="sx-kpi-val">${fmtNum(sum.publish_total)} <span style="font-size:14px;color:var(--muted);">条近期任务</span></div>
          <div class="sx-kpi-sub">进行中 ${fmtNum(sum.publish_running)} · 失败 ${fmtNum(sum.publish_failed)}</div>
        </div>
      </div>

      <div class="sx-card" style="margin-bottom:12px;">
        <div class="sx-card-head">
          <div>
            <h3><label for="sxDraftConcurrency">单店草稿上传并发</label></h3>
            <p>每家店在同一批次内同时处理的商品数。保存后从下一批生效，正式上架仍按顺序执行。</p>
          </div>
          ${s.draftConcurrency ? `<div style="display:flex;align-items:center;gap:10px;flex-shrink:0">
            <select id="sxDraftConcurrency" class="sx-select">
              ${[1,2,3,4,5].map(n => `<option value="${n}" ${s.draftConcurrency.per_shop===n?"selected":""}>${n} 款${n===5?"（默认）":""}</option>`).join("")}
            </select>
            <button class="sx-btn sx-btn-primary" type="button" data-act="save-draft-concurrency">保存并发设置</button>
          </div>` : '<span class="sx-pill amber">设置读取失败，请刷新</span>'}
        </div>
      </div>

      <div class="sx-card" style="margin-bottom:12px;">
        <div class="sx-card-head">
          <div>
            <h3>全站 1688 店铺在线状态</h3>
            <p>按客户隔离管理本地浏览器节点；店铺登录凭证与代理密码已全程加密隐藏，后台仅展示运行状态。</p>
          </div>
          <span class="sx-pill">${fmtNum(shops.length)} 家店铺</span>
        </div>
        ${shops.length ? `
          <div class="sx-table-wrap"><table class="sx-table">
            <thead><tr><th>所属客户</th><th>店铺名称</th><th>1688 登录号</th><th>本地端口</th><th>登录状态</th><th>最近巡检时间</th></tr></thead>
            <tbody>${shops.map((sh) => `
              <tr>
                <td><b>${esc(sh.username)}</b> <span class="mono" style="color:var(--muted);">#${Number(sh.tenant_id)}</span></td>
                <td><b>${esc(sh.name || sh.shop_key)}</b><div class="mono" style="font-size:10.5px;color:var(--muted);">${esc(sh.shop_key)}</div></td>
                <td class="mono">${esc(sh.login_username || "未登录")}</td>
                <td class="mono">${sh.port ? (":" + sh.port) : "—"}</td>
                <td>${statusPill(SHOP_STATUS_MAP, sh.login_status)}</td>
                <td class="mono" style="font-size:11px;">${esc(fmtTime(sh.last_checked_at || sh.updated_at))}</td>
              </tr>`).join("")}
            </tbody>
          </table></div>` : '<div class="sx-empty">还没有客户绑定 1688 店铺，客户可在前台「1688 矩阵」添加店铺</div>'}
      </div>

      <div class="sx-grid sx-g2">
        <div class="sx-card">
          <div class="sx-card-head">
            <div>
              <h3>最近同行采集任务</h3>
              <p>展示全站最近 40 条同行店铺采集进度与报错原因</p>
            </div>
          </div>
          ${scrapes.length ? `
            <div class="sx-table-wrap"><table class="sx-table">
              <thead><tr><th>客户 / 执行店铺</th><th>目标链接</th><th>状态</th><th>时间</th></tr></thead>
              <tbody>${scrapes.slice(0, 15).map((j) => `
                <tr>
                  <td><b>${esc(j.username)}</b><div style="font-size:10.5px;color:var(--muted);">${esc(j.shop_name)}</div></td>
                  <td style="max-width:210px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${esc(j.target_url)}">
                    <span class="mono" style="font-size:11px;">${esc(j.target_url || "—")}</span>
                    ${j.error_message ? `<div style="font-size:10.5px;color:var(--red);">${esc(j.error_message)}</div>` : ""}
                  </td>
                  <td>${statusPill(JOB_STATUS_MAP, j.status)}</td>
                  <td class="mono" style="font-size:10.5px;">${esc(fmtTime(j.created_at))}</td>
                </tr>`).join("")}
              </tbody>
            </table></div>` : '<div class="sx-empty" style="padding:18px;">暂无同行采集记录</div>'}
        </div>

        <div class="sx-card">
          <div class="sx-card-head">
            <div>
              <h3>最近多店铺货任务</h3>
              <p>展示全站最近 40 条草稿保存与直接上架执行结果</p>
            </div>
          </div>
          ${pubs.length ? `
            <div class="sx-table-wrap"><table class="sx-table">
              <thead><tr><th>客户 / 目标店铺</th><th>商品与模式</th><th>状态</th><th>时间</th></tr></thead>
              <tbody>${pubs.slice(0, 15).map((t) => `
                <tr>
                  <td><b>${esc(t.username)}</b><div style="font-size:10.5px;color:var(--muted);">${esc(t.shop_name)}</div></td>
                  <td style="max-width:210px;">
                    <div style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;" title="${esc(t.product_name)}">${esc(t.product_name || "未命名商品")}</div>
                    <div style="margin-top:3px;">
                      <span class="sx-pill ${t.mode === "publish" ? "orange" : ""}">${t.mode === "publish" ? "直接上架" : "保存草稿"}</span>
                      ${t.offer_id ? `<span class="mono" style="font-size:10.5px;color:var(--muted);margin-left:4px;">#${esc(t.offer_id)}</span>` : ""}
                    </div>
                    ${t.error_message ? `<div style="font-size:10.5px;color:var(--red);margin-top:2px;">${esc(t.error_message)}</div>` : ""}
                  </td>
                  <td>${statusPill(JOB_STATUS_MAP, t.status)}</td>
                  <td class="mono" style="font-size:10.5px;">${esc(fmtTime(t.created_at))}</td>
                </tr>`).join("")}
              </tbody>
            </table></div>` : '<div class="sx-empty" style="padding:18px;">暂无多店铺货记录</div>'}
        </div>
      </div>`;
  }

  function renderAssets() {
    const body = document.getElementById("sxViewBody");
    if (!body) return;
    const sub = s.subTabs.assets || "saved";

    if (sub === "ali1688") {
      body.innerHTML = renderAli1688Tab();
      return;
    }

    if (sub === "saved") {
      const data = s.savedData || { total_items: 0, dates_available: [], users: [], groups: [] };
      const f = s.savedFilters || {};
      const userOpts = (data.users || []).map((u) => `<option value="${u.tenant_id}" ${String(f.tenant_id) === String(u.tenant_id) ? "selected" : ""}>${esc(u.username)} (${u.total_saved})</option>`).join("");
      const dateChips = (data.dates_available || []).slice(0, 10).map((d) => `
        <button type="button" class="sx-btn sx-btn-xs ${f.date === d.date ? "sx-btn-primary" : ""}" data-act="saved-date-chip" data-date="${esc(d.date)}">${esc(d.date)} (${d.count})</button>`).join("");

      const allItems = [];
      for (const g of (data.groups || [])) {
        for (const it of (g.items || [])) allItems.push(Object.assign({ saved_date: g.date }, it));
      }

      body.innerHTML = `
        <div class="sx-card">
          <div class="sx-toolbar">
            <div class="sx-toolbar-left">
              <select id="sxSavedUser" class="sx-select"><option value="">全部客户</option>${userOpts}</select>
              <select id="sxSavedPlat" class="sx-select">
                <option value="">全部来源</option>
                <option value="1688" ${f.platform === "1688" ? "selected" : ""}>1688</option>
                <option value="canvas" ${f.platform === "canvas" ? "selected" : ""}>自由画布建档</option>
                <option value="custom" ${f.platform === "custom" ? "selected" : ""}>手工建档</option>
              </select>
              <label>开始日期 <input id="sxSavedFrom" class="sx-input" type="date" value="${esc(f.date_from || f.date || "")}" /></label>
              <label>结束日期 <input id="sxSavedTo" class="sx-input" type="date" value="${esc(f.date_to || f.date || "")}" /></label>
              <button type="button" class="sx-btn sx-btn-sm" data-act="reset-saved-dates">全部日期</button>
              <input id="sxSavedSearch" class="sx-input" type="search" placeholder="搜索商品标题或编号..." value="${esc(f.q || "")}" />
              <button type="button" class="sx-btn sx-btn-sm sx-btn-primary" data-act="apply-saved-filter">查询</button>
            </div>
            <div class="sx-toolbar-left">
              <button type="button" class="sx-btn sx-btn-sm" data-act="export-saved-json">导出商品 JSON</button>
            </div>
          </div>
          ${dateChips ? `<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px;">
            <button type="button" class="sx-btn sx-btn-xs ${!f.date && !f.date_from && !f.date_to ? "sx-btn-primary" : ""}" data-act="saved-date-chip" data-date="">全部日期 (${fmtNum(data.total_matching_all_dates || 0)})</button>
            ${dateChips}
          </div>` : ""}
          ${allItems.length ? `
            <div class="sx-table-wrap"><table class="sx-table">
              <thead><tr><th>商品预览与标题</th><th>所属客户</th><th>来源与商品编号</th><th>保存日期 / 版本</th><th>操作</th></tr></thead>
              <tbody>${allItems.map((it) => `
                <tr>
                  <td>
                    <div style="display:flex;align-items:center;gap:10px;">
                      ${it.preview_image_url ? `<img class="sx-thumb" src="${esc(it.preview_image_url)}" alt="" />` : '<div class="sx-thumb"></div>'}
                      <div style="min-width:0;max-width:360px;">
                        <b style="display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(it.product_name || it.platform_id)}</b>
                        <span class="mono" style="font-size:10.5px;color:var(--muted);">规格 ${fmtNum(it.sku_count || 0)} 个 · 图片 ${fmtNum(it.image_count || 0)} 张</span>
                      </div>
                    </div>
                  </td>
                  <td><b>${esc(it.username)}</b> <span class="mono" style="color:var(--muted);">#${Number(it.tenant_id)}</span></td>
                  <td><span class="sx-pill">${esc(it.platform)}</span> <span class="mono">${esc(it.platform_id)}</span></td>
                  <td class="mono">${esc(it.saved_date)} · v${Number(it.version || 1)}</td>
                  <td><button type="button" class="sx-btn sx-btn-xs sx-btn-primary" data-act="open-saved-detail" data-tid="${Number(it.tenant_id)}" data-plat="${esc(it.platform)}" data-pid="${esc(it.platform_id)}">查看详情</button></td>
                </tr>`).join("")}
              </tbody>
            </table></div>` : '<div class="sx-empty">当前筛选条件下没有商品档案</div>'}
          <div class="sx-toolbar" style="margin-top:12px;flex-wrap:wrap;">
            <span>共 ${fmtNum(data.total_items || 0)} 件商品 · 第 ${Number(data.page || 1)} / ${Number(data.total_pages || 1)} 页</span>
            <div class="sx-toolbar-left">
              <button type="button" class="sx-btn sx-btn-sm" data-act="saved-page" data-page="${Number(data.page || 1) - 1}" ${Number(data.page || 1) <= 1 ? "disabled" : ""}>上一页</button>
              <button type="button" class="sx-btn sx-btn-sm" data-act="saved-page" data-page="${Number(data.page || 1) + 1}" ${Number(data.page || 1) >= Number(data.total_pages || 1) ? "disabled" : ""}>下一页</button>
            </div>
          </div>
        </div>`;
      return;
    }

    const st = s.storageData || { summary: {}, tenants: [] };
    const sum = st.summary || {};
    const rows = Array.isArray(st.tenants) ? st.tenants : [];
    body.innerHTML = `
      <div class="sx-grid sx-g4" style="margin-bottom:14px;">
        <div class="sx-kpi">
          <div class="sx-kpi-label"><span>全站图片实占空间</span><span class="sx-pill purple">${fmtNum(sum.tenant_count)} 个客户空间</span></div>
          <div class="sx-kpi-val">${fmtMb(sum.total_used_mb)}</div>
          <div class="sx-kpi-sub">总配额上限 ${fmtMb(sum.total_quota_mb)} · 共 ${fmtNum(sum.total_disk_files)} 个文件</div>
        </div>
        <div class="sx-kpi">
          <div class="sx-kpi-label"><span>已登记图片体积</span><span class="sx-pill">有效素材</span></div>
          <div class="sx-kpi-val">${fmtMb(sum.total_db_asset_mb)}</div>
          <div class="sx-kpi-sub">归属于商品档案与画布的正式图片</div>
        </div>
        <div class="sx-kpi">
          <div class="sx-kpi-label"><span>可安全清理临时缓存</span><span class="sx-pill green">可一键释放</span></div>
          <div class="sx-kpi-val">${fmtMb(sum.reclaimable_temp_mb)}</div>
          <div class="sx-kpi-sub">仅清理无引用的临时中转图片</div>
        </div>
        <div class="sx-kpi">
          <div class="sx-kpi-label"><span>一键清理缓存</span><span class="sx-pill orange">不删正式图</span></div>
          <div style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap;">
            <button type="button" class="sx-btn sx-btn-sm sx-btn-primary" data-act="cleanup-storage-all">立即清理临时缓存</button>
          </div>
          <div class="sx-kpi-sub" style="margin-top:6px;">不会删除商品主图、画布图或进行中任务素材</div>
        </div>
      </div>
      <div class="sx-card">
        <div class="sx-card-head">
          <div>
            <h3>各客户独立图片空间与配额</h3>
            <p>每个客户的图片文件彼此隔离存放，可按需调整存储上限或清理临时缓存</p>
          </div>
        </div>
        ${rows.length ? `
          <div class="sx-table-wrap"><table class="sx-table">
            <thead><tr><th>客户账号</th><th>已用空间 / 配额上限</th><th>商品图片</th><th>AI 生图 / 遮罩 / 临时</th><th>文件与商品数</th><th>操作</th></tr></thead>
            <tbody>${rows.map((r) => `
              <tr>
                <td><b>${esc(r.username)}</b> <span class="mono" style="color:var(--muted);">#${r.tenant_id}</span></td>
                <td style="min-width:190px;">
                  <div style="display:flex;justify-content:space-between;font-size:11px;margin-bottom:4px;" class="mono">
                    <span>${fmtMb(r.used_mb)}</span><span>${fmtMb(r.storage_quota_mb)} (${r.utilization_pct}%)</span>
                  </div>
                  <div class="sx-progress"><span class="${r.utilization_pct >= 90 ? "red" : "green"}" style="width:${Math.min(100, r.utilization_pct)}%;"></span></div>
                </td>
                <td class="mono">${fmtMb(r.buckets_mb?.products || 0)}</td>
                <td class="mono">${fmtMb(r.buckets_mb?.generated || 0)} / ${fmtMb(r.buckets_mb?.masks || 0)} / ${fmtMb(r.buckets_mb?.temp || 0)}</td>
                <td class="mono">${fmtNum(r.disk_files)} 个文件 · ${fmtNum(r.products_count)} 件商品</td>
                <td>
                  <div style="display:flex;gap:5px;flex-wrap:wrap;">
                    <button type="button" class="sx-btn sx-btn-xs sx-btn-primary" data-act="open-storage-quota" data-tid="${r.tenant_id}" data-quota="${r.storage_quota_mb}" data-user="${esc(r.username)}">调整上限</button>
                    <button type="button" class="sx-btn sx-btn-xs" data-act="cleanup-storage-tenant" data-tid="${r.tenant_id}">清理缓存</button>
                  </div>
                </td>
              </tr>`).join("")}
            </tbody>
          </table></div>` : '<div class="sx-empty">暂无客户空间统计数据</div>'}
      </div>`;
  }

  return {
    loadAssetsData,
    setSavedPage,
    renderAssets,
    openSavedProductDrawer,
    exportSavedProductsJson,
    openStorageQuotaModal,
    saveDraftConcurrency,
    saveTenantStorageQuota,
    cleanupTempStorageCache
  };
}
