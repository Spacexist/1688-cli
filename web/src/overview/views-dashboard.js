import { safeUrl } from "./api.js";
import { esc, fmtNum, fmtTime, store } from "./store.js";
import { renderMultiShopTrafficSvg } from "./views-shops.js";

import { sellerReminders } from "./views-seller.js";

const SVG_ARROW_UR = `<svg class="ico ico-xs" viewBox="0 0 24 24"><path d="M7 17 17 7M7 7h10v10"/></svg>`;
const SVG_PLUS = `<svg class="ico ico-xs" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>`;
const SVG_PRODUCT_FALLBACK = `<svg class="ico" viewBox="0 0 24 24"><circle cx="12" cy="13" r="6"/><path d="M9 5h6l-1.5 2.5h-3L9 5Z"/></svg>`;

const BOARD_ACCENTS = [
  { color: "#e58352", bg: "rgba(229, 131, 82, 0.28)", bd: "rgba(229, 131, 82, 0.48)" },
  { color: "#8b7cf6", bg: "rgba(139, 124, 246, 0.26)", bd: "rgba(139, 124, 246, 0.46)" },
  { color: "#34d399", bg: "rgba(52, 211, 153, 0.24)", bd: "rgba(52, 211, 153, 0.42)" }
];

function deltaSpan(v) {
  if (v === null || v === undefined || !Number.isFinite(Number(v)) || Number(v) === 0) return "";
  const n = Number(v);
  return `<span class="ov-metric-delta ${n < 0 ? "is-neg" : ""}">${n > 0 ? "+" : ""}${n.toFixed(1)}%</span>`;
}

export function renderDashboardView() {
  const ov = store.trafficOverview || {};
  const trSum = ov.summary || {};
  const peer = ov.peer_benchmark || {};
  const lt = ov.live_today || null;
  const ly = ov.live_yesterday || null;
  const rank = ov.shop_rank || null;

  const shops = store.shops || [];
  const hasShops = shops.length > 0;
  const shopMetrics = ov.shops || [];
  const byShop = new Map(shopMetrics.map(m => [String(m.shop_id), m]));
  const ranked = [...shops].sort((a, b) => (byShop.get(String(b.id))?.gmv ?? -1) - (byShop.get(String(a.id))?.gmv ?? -1));
  const warnShops = shops.filter(s => s.login_status !== "online");
  const pubTasks = store.publishTasks || [];
  const failedPub = pubTasks.filter(t => ["failed", "paused_human", "submitted", "unconfirmed"].includes(t.status)).slice(0, 3);

  const ps = store.productSummary || {};
  const totalProd = Number(ps.total || 0);
  const anomalies = Array.isArray(ov.anomalies) ? ov.anomalies.slice(0, 3) : [];
  const lowCtrItems = (ov.items || []).filter(it => it.reveal_cnt >= 20 && it.ctr > 0 && it.ctr < 5).sort((a, b) => b.reveal_cnt - a.reveal_cnt).slice(0, 3);

  const recentBoards = (store.boards || []).slice(0, 6);
  const recentProducts = (store.products || []).slice(0, 8);
  const activeTemplates = (store.scrapeTemplates || []).slice(0, 6);
  const recentCompanies = (store.companies || []).slice(0, 6);
  const hasSourcingItems = Boolean(activeTemplates.length || recentCompanies.length);

  const minAlbumRem = shops.reduce((min, s) => {
    const cap = Number(s.publish_config?.album_capacity ?? 500);
    const used = Number(s.publish_config?.album_used || 0);
    return Math.min(min, Math.max(0, cap - used));
  }, hasShops ? Infinity : 0);

  const trendMetric = ["gmv", "uv", "reveal", "orders"].includes(store.trendTab) ? store.trendTab : "gmv";
  const trendSvg = hasShops ? renderMultiShopTrafficSvg(ov, 155, trendMetric) : "";
  const hasAlerts = Boolean(anomalies.length || warnShops.length || failedPub.length || lowCtrItems.length);

  const gmvVal = Number(trSum.gmv || 0);
  const uvVal = Number(trSum.uv || 0);
  const ctrVal = Number(trSum.ctr || 0);
  const payRateVal = Number(trSum.pay_rate || 0);

  const gmvCls = gmvVal > 0 ? "is-copper" : "is-zero";
  const uvCls = uvVal > 0 ? "" : "is-zero";
  const ctrCls = ctrVal <= 0 ? "is-zero" : (ctrVal < 3 ? "is-warn" : "is-ok");

  const showTemplates = hasSourcingItems && store.dashWorkTab === "templates";

  return `
    ${lt ? `
      <section class="ov-live-bar">
        <div class="ov-row wrap" style="gap:16px;">
          <span class="ov-row" style="gap:6px;font-weight:700;color:var(--ok);"><span class="ov-dot ok"></span>今日实时</span>
          <span class="ov-live-kv">成交 <b style="color:var(--accent-copper);">¥${fmtNum(lt.gmv)}</b>${ly ? `<small>昨 ¥${fmtNum(ly.gmv)}</small>` : ""}</span>
          <span class="ov-live-kv">访客 <b>${fmtNum(lt.uv)}</b>${ly ? `<small>昨 ${fmtNum(ly.uv)}</small>` : ""}</span>
          <span class="ov-live-kv">浏览 <b>${fmtNum(lt.pv)}</b>${ly ? `<small>昨 ${fmtNum(ly.pv)}</small>` : ""}</span>
          <span class="ov-live-kv">订单 <b>${fmtNum(lt.orders)}</b>${ly ? `<small>昨 ${fmtNum(ly.orders)}</small>` : ""}</span>
        </div>
        <div class="ov-row" style="gap:8px;">
          ${rank ? `<span class="ov-badge ac">${esc(rank.cate2 || rank.cate1)} · 第 ${esc(rank.rank)} 名</span>` : ""}
          <button class="ov-btn-soft" type="button" data-go-nav="traffic">流量诊断 ${SVG_ARROW_UR}</button>
        </div>
      </section>
    ` : ""}

    <!-- Row 1: Compact Unified 4-Cell Glass Metric Ribbon (Zero Semantic-Color Noise) -->
    <section class="ov-metric-ribbon" aria-label="核心经营指标">
      <div class="ov-metric-cell is-click" data-go-nav="traffic">
        <div class="ov-metric-main">
          <span class="ov-metric-label">GMV · ${store.trafficDays}日</span>
          <div class="ov-metric-val-row">
            <span class="ov-metric-val ${gmvCls}">¥${fmtNum(gmvVal)}</span>
            ${deltaSpan(trSum.gmv_delta_pct)}
          </div>
        </div>
        <span class="ov-metric-meta">${fmtNum(trSum.order_count || 0)} 单</span>
      </div>

      <div class="ov-metric-cell is-click" data-go-nav="traffic">
        <div class="ov-metric-main">
          <span class="ov-metric-label">访客 · ${store.trafficDays}日</span>
          <div class="ov-metric-val-row">
            <span class="ov-metric-val ${uvCls}">${fmtNum(uvVal)}</span>
            ${deltaSpan(trSum.uv_delta_pct ?? peer.uv?.delta_pct)}
          </div>
        </div>
        <span class="ov-metric-meta">展现 ${fmtNum(trSum.reveal_cnt || 0)}</span>
      </div>

      <div class="ov-metric-cell is-click" data-go-nav="traffic">
        <div class="ov-metric-main">
          <span class="ov-metric-label">点击 / 转化</span>
          <div class="ov-metric-val-row">
            <span class="ov-metric-val ${ctrCls}">${ctrVal.toFixed(2)}%</span>
          </div>
        </div>
        <span class="ov-metric-meta">转化 ${payRateVal.toFixed(2)}%</span>
      </div>

      <div class="ov-metric-cell is-click" data-go-nav="${hasShops ? "publish" : "products"}">
        <div class="ov-metric-main">
          <span class="ov-metric-label">在库商品</span>
          <div class="ov-metric-val-row">
            <span class="ov-metric-val">${fmtNum(totalProd)}</span>
          </div>
        </div>
        <span class="ov-metric-meta">${hasShops ? `相册最低余 ${minAlbumRem}` : "未绑 1688 店"}</span>
      </div>
    </section>

    ${sellerReminders()}

    <!-- Row 2: Creation-First Visual Recent Boards Grid -->
    <section class="ov-section">
      <div class="ov-section-head">
        <div class="ov-section-title-group">
          ${hasSourcingItems ? `
            <div class="ov-seg">
              <button type="button" class="${!showTemplates ? "active" : ""}" data-dash-work-tab="boards">最近画布 (${recentBoards.length})</button>
              <button type="button" class="${showTemplates ? "active" : ""}" data-dash-work-tab="templates">竞对采品 (${activeTemplates.length + recentCompanies.length})</button>
            </div>
          ` : `
            <h2 class="ov-section-title">最近画布</h2>
            <span class="ov-section-count">${recentBoards.length}</span>
          `}
        </div>
        <div class="ov-row">
          ${showTemplates
            ? `<button class="ov-btn-secondary ov-btn-sm ov-btn-pill" type="button" data-go-nav="sourcing">管理模板</button>`
            : `<button class="ov-btn-secondary ov-btn-sm ov-btn-pill" type="button" data-create-board>${SVG_PLUS}<span>新画布</span></button>`}
        </div>
      </div>

      ${!showTemplates ? (
        recentBoards.length ? `
          <div class="ov-board-grid">
            ${recentBoards.map((bd, idx) => {
              const acc = BOARD_ACCENTS[idx % BOARD_ACCENTS.length];
              return `
                <a class="ov-board-card" href="/canvas?board=${encodeURIComponent(bd.id)}">
                  <div class="ov-board-preview">
                    <div class="ov-board-node-img" style="--node-bg:${acc.bg};--node-bd:${acc.bd};"></div>
                    <svg class="ov-board-wire" viewBox="0 0 24 14" fill="none" aria-hidden="true">
                      <path d="M1 7 C10 7, 14 7, 23 7" stroke="${acc.color}" stroke-width="1.5" stroke-dasharray="3 2"/>
                    </svg>
                    <div class="ov-board-node-card">
                      <span class="ov-board-skel"></span>
                      <span class="ov-board-skel is-short"></span>
                    </div>
                  </div>
                  <div class="ov-board-foot">
                    <div class="ov-board-meta">
                      <span class="ov-board-name">${esc(bd.title || "创作画布")}</span>
                      <span class="ov-board-sub">${Number(bd.node_count || 0)} 节点 · ${fmtTime(bd.updated_at)}</span>
                    </div>
                    <span class="ov-circle-ico" aria-hidden="true">${SVG_ARROW_UR}</span>
                  </div>
                </a>
              `;
            }).join("")}
          </div>
        ` : `
          <div class="ov-shelf" style="flex-direction:row;align-items:center;justify-content:space-between;">
            <span style="color:var(--text-3);font-size:12.5px;">暂无画布</span>
            <button class="ov-btn-secondary ov-btn-sm ov-btn-pill" type="button" data-create-board>${SVG_PLUS}<span>新画布</span></button>
          </div>
        `
      ) : `
        <div class="ov-board-grid">
          ${activeTemplates.map(tpl => `
            <div class="ov-card" style="padding:13px 14px;gap:8px;">
              <div class="ov-row between">
                <span class="ov-ellipsis" style="font-weight:600;">${esc(tpl.name)}</span>
                <span class="ov-badge ac">模板</span>
              </div>
              <div class="ov-row between" style="font-size:12px;color:var(--text-3);">
                <span class="ov-mono">已采 ${tpl.run_count} 次 · ${tpl.last_count || 0} 款</span>
                <button class="ov-btn-secondary ov-btn-sm ov-btn-pill" type="button" data-run-tpl="${tpl.id}">采集</button>
              </div>
            </div>
          `).join("")}
          ${recentCompanies.map(c => `
            <div class="ov-card" style="padding:13px 14px;gap:8px;">
              <div class="ov-ellipsis" style="font-weight:600;">${esc(c.company_name || c.shop_url)}</div>
              <div class="ov-row between" style="font-size:12px;color:var(--text-3);">
                <span class="ov-mono">${fmtNum(c.product_count)} 款 · ${esc(c.location || "1688 工厂")}</span>
                <button class="ov-btn-soft" type="button" data-view-company="${esc(c.id)}">查看 ${SVG_ARROW_UR}</button>
              </div>
            </div>
          `).join("")}
        </div>
      `}
    </section>

    <!-- Row 3: Conditional 1688 Multi-Shop Band (Hidden when 0 shops & 0 alerts) -->
    ${hasShops ? `
      <section class="ov-grid ov-g21">
        <div class="ov-card">
          <div class="ov-card-head">
            <h2 class="ov-card-title">多店走势</h2>
            <div class="ov-row wrap">
              <div class="ov-seg">
                ${[["gmv", "成交额"], ["uv", "访客"], ["reveal", "展现"], ["orders", "订单"]].map(([k, lbl]) => `
                  <button type="button" class="${trendMetric === k ? "active" : ""}" data-trend-tab="${k}">${lbl}</button>
                `).join("")}
              </div>
              <div class="ov-seg">
                <button type="button" class="${store.trendDays === 7 ? "active" : ""}" data-trend-days="7">7日</button>
                <button type="button" class="${store.trendDays === 30 ? "active" : ""}" data-trend-days="30">30日</button>
              </div>
            </div>
          </div>
          ${trendSvg || '<div class="ov-empty">同步生意参谋后显示走势</div>'}
        </div>

        <div class="ov-card">
          <div class="ov-card-head">
            <h2 class="ov-card-title">店铺排行</h2>
            <button class="ov-btn-soft" type="button" data-go-nav="publish">管理 ${SVG_ARROW_UR}</button>
          </div>
          <div class="ov-shelf-list">
            ${ranked.map(s => {
              const m = byShop.get(String(s.id));
              const cfg = s.publish_config || {};
              const cap = Math.max(1, Number(cfg.album_capacity ?? 500));
              const rem = Math.max(0, cap - Number(cfg.album_used || 0));
              const online = s.login_status === "online";
              return `
                <div class="ov-rank-row" data-drill-shop="${esc(s.id)}">
                  <div class="ov-row" style="min-width:0;flex:1;">
                    <span class="ov-dot ${online ? "ok" : "warn"}"></span>
                    <div style="min-width:0;">
                      <div class="ov-ellipsis" style="font-size:12.5px;font-weight:600;">${esc(s.name)}</div>
                      <div class="ov-mono" style="font-size:11.5px;color:var(--text-3);">UV ${fmtNum(m?.uv || 0)} · 相册余 ${rem}</div>
                    </div>
                  </div>
                  <strong class="ov-mono" style="font-size:12.5px;color:${(m?.gmv || 0) > 0 ? "var(--accent-copper)" : "var(--text-3)"};">¥${fmtNum(m?.gmv || 0)}</strong>
                </div>
              `;
            }).join("")}
          </div>
        </div>
      </section>
    ` : ""}

    ${hasAlerts ? `
      <section class="ov-card">
        <div class="ov-card-head">
          <h2 class="ov-card-title">待处理提醒</h2>
          <button class="ov-btn-soft" type="button" data-go-nav="traffic">查看全部 ${SVG_ARROW_UR}</button>
        </div>
        <div class="ov-list">
          ${anomalies.map(a => `
            <div class="ov-list-item">
              <div class="ov-row" style="min-width:0;flex:1;">
                <span class="ov-dot warn"></span>
                <div style="min-width:0;">
                  <div class="ov-ellipsis" style="font-weight:600;">${esc(a.message)}</div>
                  <div style="font-size:11.5px;color:var(--text-3);">${esc(a.shop_name || "生意参谋")}</div>
                </div>
              </div>
              <button class="ov-btn-soft" type="button" data-go-nav="traffic">查看</button>
            </div>
          `).join("")}
          ${warnShops.slice(0, 3).map(s => `
            <div class="ov-list-item">
              <div class="ov-row" style="min-width:0;">
                <span class="ov-dot warn"></span>
                <span style="font-weight:600;">${esc(s.name)} · ${s.login_status === "verification_required" ? "需验证" : "未登录"}</span>
              </div>
              <button class="ov-btn-soft" type="button" data-go-nav="publish">处理</button>
            </div>
          `).join("")}
          ${failedPub.map(t => `
            <div class="ov-list-item">
              <div style="min-width:0;">
                <div class="ov-ellipsis" style="font-weight:600;">${t.status === "failed" ? "发品失败" : "发品待核对"} · ${esc(t.product_name || t.product_platform_id)}</div>
                <div style="font-size:11.5px;color:var(--danger);">${esc(t.error_message || t.status)}</div>
              </div>
              ${t.status === "failed"
                ? `<button class="ov-btn-secondary ov-btn-sm ov-btn-pill" type="button" data-retry-pub="${esc(t.id)}">重试</button>`
                : `<button class="ov-btn-soft" type="button" data-go-nav="publish">查看</button>`}
            </div>
          `).join("")}
          ${lowCtrItems.map(it => {
            const href = safeUrl(it.detail_url || (it.offer_id ? `https://detail.1688.com/offer/${it.offer_id}.html` : ""));
            return `
              <div class="ov-list-item">
                <div class="ov-row" style="min-width:0;flex:1;">
                  <div class="ov-thumb">${safeUrl(it.image_url) ? `<img src="${esc(safeUrl(it.image_url))}" alt="" loading="lazy">` : SVG_PRODUCT_FALLBACK}</div>
                  <div style="min-width:0;">
                    <div class="ov-ellipsis" style="font-weight:600;">${esc(it.title)}</div>
                    <div class="ov-mono" style="font-size:11.5px;color:var(--warn);">展现 ${fmtNum(it.reveal_cnt)} · CTR ${esc(it.ctr)}%</div>
                  </div>
                </div>
                ${href ? `<a class="ov-btn-soft" href="${esc(href)}" target="_blank" rel="noopener noreferrer">原品 ${SVG_ARROW_UR}</a>` : ""}
              </div>
            `;
          }).join("")}
        </div>
      </section>
    ` : ""}

    <!-- Row 4: Clean Frameless Product Shelf -->
    <section class="ov-shelf">
      <div class="ov-section-head">
        <div class="ov-section-title-group">
          <h2 class="ov-section-title">商品档案</h2>
          <span class="ov-section-count">${fmtNum(totalProd)}</span>
        </div>
        <button class="ov-btn-soft" type="button" data-go-nav="products">全部 ${SVG_ARROW_UR}</button>
      </div>

      ${recentProducts.length ? `
        <div class="ov-shelf-list">
          ${recentProducts.map(p => {
            const img = safeUrl(p.main_image_url || p.gallery_image_urls?.[0] || "");
            const pKey = `${p.platform}:${p.platform_id}`;
            const cat = p.product_category ? esc(p.product_category) : "未分类";
            const highRisk = Number(p.compliance?.highCount || 0);
            return `
              <div class="ov-shelf-row">
                <div class="ov-shelf-main">
                  <div class="ov-thumb">${img ? `<img src="${esc(img)}" alt="" loading="lazy">` : SVG_PRODUCT_FALLBACK}</div>
                  <div class="ov-shelf-info">
                    <div class="ov-shelf-title">${esc(p.product_name || p.platform_id)}</div>
                    <div class="ov-shelf-sub">
                      <span>${cat} · ${Number(p.gallery_count || 0)} 图 · ${Number(p.sku_count || 0)} SKU</span>
                      ${highRisk > 0 ? `<span class="ov-badge err">风险词 ${highRisk}</span>` : ""}
                    </div>
                  </div>
                </div>
                <div class="ov-shelf-actions">
                  <a class="ov-btn-secondary ov-btn-sm ov-btn-pill" href="/canvas?product=${encodeURIComponent(pKey)}">进画布</a>
                  <button class="ov-btn-soft" type="button" data-publish-product="${esc(pKey)}">发多店</button>
                  <button class="ov-btn-soft" type="button" data-open-prod="${esc(pKey)}">编辑</button>
                </div>
              </div>
            `;
          }).join("")}
        </div>
      ` : `
        <div class="ov-row between" style="padding:8px 4px;color:var(--text-3);font-size:12.5px;">
          <span>暂无商品</span>
          <button class="ov-btn-secondary ov-btn-sm ov-btn-pill" type="button" data-act="new-product-modal">${SVG_PLUS}<span>新建商品</span></button>
        </div>
      `}
    </section>
  `;
}
