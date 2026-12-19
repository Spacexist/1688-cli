import { safeUrl } from "./api.js";
import { esc, fmtNum, fmtTime, store } from "./store.js";
import { pageHead } from "./page-head.js";

function jobStatusBadge(status) {
  const s = String(status || "");
  if (s === "succeeded") return '<span class="ov-badge ok">已完成</span>';
  if (s === "running" || s === "queued") return '<span class="ov-badge info">采集中</span>';
  if (s === "paused_human") return '<span class="ov-badge warn">需验证</span>';
  if (s === "partial") return '<span class="ov-badge warn">部分入库</span>';
  if (s === "failed") return '<span class="ov-badge err">失败</span>';
  return '<span class="ov-badge">待运行</span>';
}

function jobSummary(job) {
  const p = job.progress || {};
  if (job.error_message) return job.error_message;
  if (p.stage !== "completed") return p.stage || "排队中";
  if (p.feed) return [p.scheduled?"自动检查":"手动检查", "新增 "+p.feed.added+" 款","更新 "+p.feed.changed+" 款",
    p.feed.missing_date?"缺少日期 "+p.feed.missing_date+" 款":"",p.feed.pending_images?"待补图 "+p.feed.pending_images+" 款":""].filter(Boolean).join(" · ");
  const change = p.baseline ? "首次建档" : p.new_count != null ? "首次发现 " + p.new_count + " 款" : "";
  return [p.scheduled ? "定时" : "", "已采 " + (job.products?.length || 0) + " 款", change,
    p.ingest_enabled === false ? "仅预览" : "入库 " + (p.ingested_count || 0) + " 款",
    p.skipped_count ? "跳过 " + p.skipped_count + " 款" : ""].filter(Boolean).join(" · ");
}

export function renderSourcingView() {
  const templates = store.scrapeTemplates || [];
  const shops = store.shops || [];
  const jobs = store.scrapeJobs || [];
  const companies = store.companies || [];
  const co = store.activeCompany;
  const offers = store.companyProducts || [];
  const history = store.competitorHistory;

  const categories = ["全部", ...new Set(templates.map(t => t.category).filter(Boolean))];
  const visibleTpls = store.templateCategoryFilter === "全部"
    ? templates
    : templates.filter(t => t.category === store.templateCategoryFilter);
  const selCount = store.selectedTemplateIds.size;

  const shopNameOf = sid => {
    if (!sid) return "自动选在线店";
    const f = shops.find(s => Number(s.id) === Number(sid));
    return f ? f.name : `店铺 #${sid}`;
  };

  return `
    ${pageHead("02", "RADAR", "监控竞品", "公开新品全站可见。采集账号、备注和任务仅工作区可见。")}
    <div class="ar-manage"><button type="button" class="ov-btn-secondary" data-ar-return>← 共享新品</button>
      <span>公开新品全站可见 · 采集账号、备注和任务仅工作区可见</span></div>
    <section class="ov-card">
      <div class="ov-card-head">
        <div>
          <h2 class="ov-card-title">关注的竞对</h2>

        </div>
        <div class="ov-row wrap">
          ${selCount > 0 ? `
            <button class="ov-btn-secondary ov-btn-sm" type="button" data-act="clear-tpl-sel">取消选中 (${selCount})</button>
            <button class="ov-btn-primary ov-btn-sm" type="button" data-act="run-selected-tpls">批量采集 (${selCount})</button>
          ` : `
            <button class="ov-btn-secondary ov-btn-sm" type="button" data-act="select-all-tpls" ${visibleTpls.length ? "" : "disabled"}>全选当前</button>
          `}
          <button class="ov-btn-primary ov-btn-sm" type="button" data-act="open-tpl-modal">+ 添加竞对</button>
        </div>
      </div>

      ${categories.length > 1 ? `
        <div class="ov-row wrap">
          <div class="ov-seg">
            ${categories.map(cat => `
              <button type="button" class="${store.templateCategoryFilter === cat ? "active" : ""}" data-tpl-cat="${esc(cat)}">${esc(cat)}</button>
            `).join("")}
          </div>
        </div>
      ` : ""}

      ${visibleTpls.length ? `
        <div class="ov-tpl-grid">
          ${visibleTpls.map(t => {
            const checked = store.selectedTemplateIds.has(t.id);
            return `
              <article class="ov-tpl-card ${checked ? "is-sel" : ""}">
                <div class="ov-row between" style="align-items:flex-start;">
                  <label class="ov-row" style="cursor:pointer;min-width:0;flex:1;">
                    <input type="checkbox" data-tpl-check="${t.id}" ${checked ? "checked" : ""}>
                    <div style="min-width:0;">
                      <div class="ov-ellipsis" style="font-weight:700;font-size:13.5px;">${esc(t.name)}</div>
                      <div class="ov-ellipsis" style="font-size:11px;color:var(--text-3);">${esc(t.company_url)}</div>
                    </div>
                  </label>
                  ${t.last_status ? jobStatusBadge(t.last_status) : '<span class="ov-badge">未运行</span>'}
                </div>

                <div class="ov-row wrap" style="gap:6px;">
                  ${t.category ? `<span class="ov-badge ac">${esc(t.category)}</span>` : ""}
                  <span class="ov-badge">${esc(shopNameOf(t.shop_id))}</span>
                  <span class="ov-badge ov-mono">${t.max_pages}页 · ${t.max_products}款</span>
                  ${t.include_details ? `<span class="ov-badge info">含详情×${t.detail_limit}</span>` : ""}
                  ${t.share_new ? '<span class="ov-badge ok">两日增量</span>' : t.ingest_to_pool ? '<span class="ov-badge ok">自动保存</span>' : '<span class="ov-badge">仅预览</span>'}
                </div>

                ${t.interval_hours ? `<div class="ov-row wrap"><span class="ov-badge info">每 ${t.interval_hours} 小时</span>
                  <span style="font-size:12px">下次 ${esc(fmtTime(t.next_at))}</span>
                  ${t.schedule_error ? `<span class="ov-badge warn">${esc(t.schedule_error)}</span>` : ""}</div>` : ""}
                ${t.notes ? `<div style="font-size:11.5px;color:var(--text-2);">${esc(t.notes)}</div>` : ""}

                <div class="ov-row between wrap" style="border-top:1px solid var(--border);padding-top:9px;margin-top:auto;">
                  <span style="font-size:11px;color:var(--text-3);">
                    ${t.last_run_at ? `上次 ${fmtTime(t.last_run_at)} · ${t.last_count} 款 (共 ${t.run_count} 次)` : "尚未执行过采集"}
                  </span>
                  <div class="ov-row" style="gap:5px;">
                    <button class="ov-btn-secondary ov-btn-sm" type="button" data-edit-tpl="${t.id}">编辑</button>
                    <button class="ov-btn-secondary ov-btn-sm ov-btn-danger" type="button" data-del-tpl="${t.id}">取消关注</button>
                    <button class="ov-btn-primary ov-btn-sm" type="button" data-run-tpl="${t.id}">采集</button>
                  </div>
                </div>
              </article>
            `;
          }).join("")}
        </div>
      ` : '<div class="ov-empty">暂无关注的竞对，添加店铺后可定时检查新品。</div>'}
    </section>

    <!-- 2. Ad-hoc Quick Scrape + Recent Scrape Job Queue -->
    <section class="ov-grid ov-g2">
      <div class="ov-card">
        <div class="ov-card-head">
          <div>
            <h2 class="ov-card-title">临时快速采店</h2>

          </div>
        </div>
        <form id="ovQuickScrapeForm" class="ov-list">
          <div class="ov-field">
            <label>1688 竞对店铺主页 URL</label>
            <input id="ovQuickUrl" class="ov-input" type="url" name="company_url" placeholder="https://shopxxxx.1688.com/" required>
          </div>
          <div class="ov-form-grid">
            <div class="ov-field">
              <label>执行店铺账号</label>
              <select class="ov-select" name="shop_id">
                <option value="">自动选择在线店铺</option>
                ${shops.map(s => `<option value="${s.id}">${esc(s.name)} (${esc(s.login_status)})</option>`).join("")}
              </select>
            </div>
            <div class="ov-field">
              <label>抓取上限（款数）</label>
              <input class="ov-input" type="number" name="max_products" min="1" max="100" value="24">
            </div>
          </div>
          <div class="ov-row between wrap">
            <label class="ov-row" style="font-size:12px;color:var(--text-2);cursor:pointer;">
              <input type="checkbox" name="ingest_to_pool"> 另存到我的商品库
            </label>
            <div class="ov-row">
              <button class="ov-btn-secondary" type="button" data-act="save-quick-as-tpl">关注竞对</button>
              <button class="ov-btn-primary" type="submit">立即采集</button>
            </div>
          </div>
        </form>
      </div>

      <div class="ov-card">
        <div class="ov-card-head">
          <div>
            <h2 class="ov-card-title">近期采集任务流水</h2>

          </div>
          <button class="ov-btn-secondary ov-btn-sm" type="button" data-act="refresh-sourcing">刷新</button>
        </div>
        <div class="ov-list" style="max-height:240px;overflow-y:auto;">
          ${jobs.length ? jobs.slice(0, 10).map(j => `
            <div class="ov-list-item">
              <div style="min-width:0;flex:1;">
                <div class="ov-ellipsis" style="font-weight:600;">${esc(j.company?.company_name || j.target_url)}</div>
                <div style="font-size:11px;color:var(--text-3);">
                  ${fmtTime(j.created_at)} · ${esc(jobSummary(j))}
                </div>
              </div>
              <div class="ov-row">
                ${jobStatusBadge(j.status)}
                ${j.status === "paused_human" ? '<button class="ov-btn-secondary ov-btn-sm" type="button" data-go-nav="publish">去验证</button>' : ""}
              </div>
            </div>
          `).join("") : '<div class="ov-empty">暂无采集任务记录</div>'}
        </div>
      </div>
    </section>

    <!-- 3. Scraped Competitor Factory Dossier & Product Wall -->
    <section class="ov-card">
      <div class="ov-card-head">
        <div>
          <h2 class="ov-card-title">竞对新品与历史</h2>

        </div>
      </div>

      ${companies.length ? `
        <div class="ov-row wrap">
          ${companies.map(c => `
            <button type="button" class="ov-btn-secondary ov-btn-sm ${co?.id === c.id ? "ov-btn-primary" : ""}" data-pick-company="${c.id}">
              ${esc(c.company_name || c.shop_url)} (${fmtNum(c.product_count)})
            </button>
          `).join("")}
        </div>
      ` : '<div class="ov-empty">尚未采集过任何竞对公司</div>'}

      ${co ? (() => {
        const m = co.metrics || {};
        const href = safeUrl(co.shop_url);
        return `
          <div class="ov-list-item" style="flex-wrap:wrap;">
            <div>
              <div class="ov-row">
                <strong>${esc(co.company_name || co.shop_url)}</strong>
                ${co.location ? `<span class="ov-badge">${esc(co.location)}</span>` : ""}
                ${m.tp_years ? `<span class="ov-badge ac">${esc(m.tp_years)}</span>` : ""}
              </div>
              <div style="font-size:11.5px;color:var(--text-3);margin-top:4px;">
                30日GMV: <b class="ov-mono">${esc(m.rep_gmv_30d || "—")}</b> ·
                90日买家: <b class="ov-mono">${esc(m.byr_cnt_90d || "—")}</b> ·
                回头率: <b class="ov-mono">${esc(m.repeat_rate || "—")}</b> ·
                回复率: <b class="ov-mono">${esc(m.response_rate || "—")}</b> ·
                48h揽收: <b class="ov-mono">${esc(m.pickup_rate_48h || "—")}</b>
              </div>
            </div>
            ${href ? `<a class="ov-btn-secondary ov-btn-sm" href="${esc(href)}" target="_blank" rel="noopener noreferrer">打开原店 ↗</a>` : ""}
          </div>
        `;
      })() : ""}

      ${co ? `<div class="ov-row wrap">
        <div class="ov-seg" aria-label="筛选竞对商品">
          ${[["latest","本次采集"],["new","本次新增"],["1","今天"],["7","近 7 天"],["30","近 30 天"],["history","全部历史"]].map(([key,label]) =>
            `<button type="button" data-offer-filter="${key}" class="${history.filter === key ? "active" : ""}" aria-pressed="${history.filter === key}">${label}</button>`).join("")}
        </div>
        <span class="ov-badge">${fmtNum(history.total)} 款</span>
        ${["1","7","30"].includes(history.filter) ? `<small>按北京时间的上架日期筛选，未计入日期未知的 ${fmtNum(history.unknown)} 款</small>` : ""}
        ${history.filter === "new" ? `<small>${history.baseline ? "首次采集作为基线，下次起对比新增" : "本次首次发现的商品，可能早已上架"}</small>` : ""}
        ${history.total > history.limit ? `<button type="button" class="ov-btn-secondary ov-btn-sm" data-offer-page="${history.page-1}" ${history.page <= 1 ? "disabled" : ""}>上一页</button>
          <span>${history.page} / ${Math.ceil(history.total / history.limit)}</span>
          <button type="button" class="ov-btn-secondary ov-btn-sm" data-offer-page="${history.page+1}" ${history.page*history.limit >= history.total ? "disabled" : ""}>下一页</button>` : ""}
      </div>` : ""}
      ${offers.length ? `
        <div class="ov-offer-grid">
          ${offers.map(p => {
            const img = safeUrl(p.image_url);
            const offerHref = safeUrl(p.url);
            const price = p.price ? `¥${esc(p.price)}` : "议价";
            return `
              <div class="ov-offer-card">
                <div class="ov-offer-thumb">
                  ${img ? `<img src="${esc(img)}" alt="" loading="lazy">` : '<div class="ov-empty" style="border:0;height:100%;display:grid;place-items:center;">无图</div>'}
                  <span class="ov-offer-price">${price}</span>
                </div>
                <div class="ov-offer-body">
                  <div class="ov-offer-title" title="${esc(p.title || "")}">${esc(p.title || p.offer_id || "1688 新品")}</div>
                  <div style="font-size:11px;color:var(--text-3);margin-top:auto;">
                    ${p.new_in_latest ? "新发现 · " : ""}${p.published_date ? "上架 " + esc(p.published_date) : "上架日期未知"}<br>首次发现 ${esc(fmtTime(p.first_seen))}
                  </div>
                  <div class="ov-row between" style="gap:5px;">
                    ${p.platform_id ? `<button class="ov-btn-primary ov-btn-sm" type="button" data-open-prod="1688:${esc(p.platform_id)}">编辑商品</button>` : img ? `<a class="ov-btn-secondary ov-btn-sm" href="${esc(img)}" target="_blank" rel="noopener noreferrer">查看图片</a>` : ""}
                    ${offerHref ? `<a class="ov-btn-secondary ov-btn-sm" href="${esc(offerHref)}" target="_blank" rel="noopener noreferrer">原品</a>` : ""}
                  </div>
                </div>
              </div>
            `;
          }).join("")}
        </div>
      ` : (co ? '<div class="ov-empty">此范围暂无商品</div>' : "")}
    </section>
  `;
}

export function renderScrapeTemplateModal(tpl = null) {
  const shops = store.shops || [];
  const isEdit = Boolean(tpl && tpl.id);
  const compact = isEdit ? tpl.share_new : true;
  const selectedShop = tpl?.shop_id || (!isEdit && (shops.find(s => s.login_status === "online")?.id || shops[0]?.id));
  const preShops = new Set((tpl?.auto_publish_shop_ids || []).map(Number));

  return `
    <div class="ov-row between">
      <h2 class="ov-card-title">${isEdit ? "编辑监控竞品" : "贴链接监控竞品（每 3 小时自动抓新品）"}</h2>
      <button class="ov-btn-secondary ov-btn-sm" type="button" data-close-modal="1">关闭</button>
    </div>
    <form id="ovScrapeTplForm" class="ov-list" data-tpl-id="${isEdit ? tpl.id : ""}">
      <div class="ov-field">
        <label>1688 竞品店铺或商品链接 *</label>
        <input class="ov-input" type="url" name="company_url" value="${esc(tpl?.company_url || "")}" placeholder="直接粘贴 https://detail.1688.com/offer/xxx.html 或店铺主页链接" required autofocus>
      </div>
      <div class="ov-field">
        <label>备注店名（选填，留空自动从链接识别）</label>
        <input class="ov-input" name="name" value="${esc(tpl?.name || "")}" placeholder="如：义乌星映饰品（可不填）" maxlength="80">
      </div>
      ${!isEdit ? `
        <label class="ov-row" style="font-size:12.5px;color:var(--text-1);cursor:pointer;gap:7px;">
          <input type="checkbox" name="run_now" value="1" checked> 添加后立刻抓一轮（后续每 3 小时自动抓第 1 页近 2 天新品）
        </label>
      ` : ""}
      ${!shops.length ? `<div class="ov-list-item" style="border-color:var(--warn-bd);color:var(--warn);font-size:12px;">当前还没绑定 1688 店铺，请先去「5. 多店管理」登录或粘贴一家店铺 Cookie。</div>` : ""}

      <details class="sw-prompt-fold" ${isEdit ? "open" : ""}>
        <summary>更多设置（默认每 3 小时 · 第 1 页 · 仅保存标题/价格/主图）</summary>
        <div class="ov-form-grid" style="margin-top:10px;">
          <div class="ov-field">
            <label>执行采集账号</label>
            <select class="ov-select" name="shop_id">
              ${shops.length ? "" : `<option value="">请先添加店铺</option>`}
              ${shops.map(s => `<option value="${s.id}" ${Number(selectedShop) === s.id ? "selected" : ""}>${esc(s.name)} (${s.login_status === "online" ? "在线" : "待登录"})</option>`).join("")}
            </select>
          </div>
          <div class="ov-field">
            <label>定时检查频率</label>
            <select class="ov-select" name="interval_hours">
              ${[3, 1, 6, 12, 24, 0].map(h => `<option value="${h}" ${(tpl?.interval_hours ?? 3) === h ? "selected" : ""}>${h === 3 ? "每 3 小时（推荐）" : h ? "每 " + h + " 小时" : "关闭，仅手动采集"}</option>`).join("")}
            </select>
          </div>
          <div class="ov-field">
            <label>品类标签（选填）</label>
            <input class="ov-input" name="category" value="${esc(tpl?.category || "")}" placeholder="如：耳饰 / 胸针" maxlength="40">
          </div>
          <div class="ov-field">
            <label>单次上限（款）</label>
            <input class="ov-input" type="number" name="max_products" min="1" max="100" value="${Number(tpl?.max_products || 40)}">
          </div>
          ${compact ? "" : `<div class="ov-field">
            <label>翻页数 (1-5)</label>
            <input class="ov-input" type="number" name="max_pages" min="1" max="5" value="${Number(tpl?.max_pages || 1)}">
          </div>
          <div class="ov-field">
            <label>详情图采样上限</label>
            <input class="ov-input" type="number" name="detail_limit" min="1" max="10" value="${Number(tpl?.detail_limit || 5)}">
          </div>`}
          <div class="ov-field full">
            <label>备注说明（选填）</label>
            <input class="ov-input" name="notes" value="${esc(tpl?.notes || "")}" placeholder="选品重点或跟进备注" maxlength="400">
          </div>
        </div>
        ${compact ? `<input type="hidden" name="share_new" value="1">` : `<div class="ov-row wrap" style="gap:16px;margin-top:8px;">
          <label class="ov-row" style="font-size:12px;cursor:pointer;">
            <input type="checkbox" name="include_details" ${tpl?.include_details ? "checked" : ""}> 抓取商品详情页
          </label>
          <label class="ov-row" style="font-size:12px;cursor:pointer;">
            <input type="checkbox" name="ingest_to_pool" ${tpl?.ingest_to_pool === false ? "" : "checked"}> 自动写入商品库
          </label>
        </div>`}
        ${shops.length && !compact ? `
          <div class="ov-field" style="margin-top:8px;">
            <label>默认关联铺货店铺（可选）</label>
            <div class="ov-row wrap">
              ${shops.map(s => `
                <label class="ov-badge" style="cursor:pointer;">
                  <input type="checkbox" name="auto_publish_shop_ids" value="${s.id}" ${preShops.has(s.id) ? "checked" : ""}> ${esc(s.name)}
                </label>
              `).join("")}
            </div>
          </div>
        ` : ""}
      </details>

      <div class="ov-row" style="justify-content:flex-end;">
        <button class="ov-btn-secondary" type="button" data-close-modal="1">取消</button>
        <button class="ov-btn-primary" type="submit" ${!shops.length ? "disabled" : ""}>${isEdit ? "保存修改" : "添加并开始盯竞品"}</button>
      </div>
    </form>
  `;
}
