import { safeUrl } from "./api.js";
import { esc, fmtNum, store } from "./store.js";
import { renderMultiShopTrafficSvg } from "./views-shops.js";

import { sellerReminders } from "./views-seller.js";
import { renderProductionRuns } from "./views-production.js";
import { studioLink } from "./views-products.js";

const SVG_ARROW_UR = `<svg class="ico ico-xs" viewBox="0 0 24 24"><path d="M7 17 17 7M7 7h10v10"/></svg>`;
const SVG_PLUS = `<svg class="ico ico-xs" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>`;
const SVG_PRODUCT_FALLBACK = `<svg class="ico" viewBox="0 0 24 24"><circle cx="12" cy="13" r="6"/><path d="M9 5h6l-1.5 2.5h-3L9 5Z"/></svg>`;

function deltaSpan(v) {
  if (v === null || v === undefined || !Number.isFinite(Number(v)) || Number(v) === 0) return "";
  const n = Number(v);
  return `<span class="ov-metric-delta ${n < 0 ? "is-neg" : ""}">${n > 0 ? "+" : ""}${n.toFixed(1)}%</span>`;
}

function numCell(v) {
  return v === null || v === undefined ? "—" : fmtNum(v);
}

function renderHourlyDualSvg(hourly) {
  const pair = hourly?.gmv || hourly?.uv || null;
  if (!pair || (!pair.current?.length && !pair.yesterday?.length)) {
    return '<div class="ov-empty" style="padding:18px 0;">暂无今日分时数据，同步卖家或生意参谋后显示</div>';
  }
  const now = pair.current || [];
  const prev = pair.yesterday || [];
  const peak = Math.max(...now.filter(Number.isFinite), ...prev.filter(Number.isFinite), 1);
  const x = i => 8 + (i * 584) / Math.max(1, Math.max(now.length, prev.length, 24) - 1);
  const y = v => 104 - (92 * Number(v || 0)) / peak;
  const pathOf = arr => arr.map((v, i) => v == null ? "" : `${arr[i - 1] == null ? "M" : "L"}${x(i).toFixed(1)} ${y(v).toFixed(1)}`).join(" ");
  return `<svg class="ov-cockpit-svg" viewBox="0 0 600 116" preserveAspectRatio="none" role="img" aria-label="今日与昨日分时走势">
    <path d="M8 12H592M8 43H592M8 74H592M8 104H592" stroke="var(--border)" stroke-dasharray="3 4"/>
    <path d="${pathOf(prev)}" fill="none" stroke="var(--text-3)" stroke-width="1.5" stroke-dasharray="4 4" vector-effect="non-scaling-stroke"/>
    <path d="${pathOf(now)}" fill="none" stroke="var(--text-1)" stroke-width="2" vector-effect="non-scaling-stroke"/>
  </svg>
  <div class="ov-cockpit-axis"><span>00:00</span><span>06:00</span><span>12:00</span><span>18:00</span><span>23:00</span></div>`;
}

function renderSingleShopCockpit(shops, ops) {
  if (!shops.length) {
    return `<section class="ov-card"><div class="ov-empty">尚未接入 1688 店铺，请先前往「多店管理」绑定店铺。</div></section>`;
  }
  const activeId = Number(store.opsShopId || ops?.cockpit?.shop?.shop_id || shops[0].id);
  const shopRow = (ops?.shops || []).find(s => Number(s.shop_id) === activeId) || ops?.cockpit?.shop || null;
  const shopMeta = shops.find(s => Number(s.id) === activeId) || shops[0];
  const sellerSnap = (store.seller?.summaries || []).find(s => Number(s.shop_id) === activeId) || null;
  const groups = sellerSnap?.groups || {};
  const todo = shopRow?.todo || {
    shipping: groups.shipping?.value ?? null,
    urgent: groups.urgent?.value ?? null,
    urged: groups.urged?.value ?? null,
    unpaid: groups.unpaid?.value ?? null,
    refunds: groups.refunds?.value ?? null,
    low_stock: null,
    live_offers: sellerSnap?.coverage ?? null
  };
  const cockpit = (ops?.cockpit && Number(ops.cockpit.shop?.shop_id) === activeId) ? ops.cockpit : null;
  const sycm = cockpit?.sycm || {};
  const lt = sycm.live_today || null;
  const ly = sycm.live_yesterday || null;
  const peer = sycm.peer_benchmark || null;
  const rank = sycm.shop_rank || shopRow?.shop_rank || null;
  const flowSources = Array.isArray(sycm.flow_sources) ? sycm.flow_sources.slice(0, 8) : [];
  const searchKeywords = Array.isArray(sycm.search_keywords) ? sycm.search_keywords.slice(0, 8) : [];
  const payRank = Array.isArray(sycm.pay_rank) ? sycm.pay_rank.slice(0, 6) : [];
  const newBuyerRank = Array.isArray(sycm.new_buyer_rank) ? sycm.new_buyer_rank.slice(0, 6) : [];
  const insights = Array.isArray(sycm.insights) ? sycm.insights : [];
  const ads = sycm.ads || { status: "pending_capture", spend: null, impressions: null, clicks: null, roi: null };
  const sellerSugs = (cockpit?.seller_suggestions || []).slice(0, 6);
  const trendMetric = ["gmv", "uv", "reveal", "orders"].includes(store.trendTab) ? store.trendTab : "gmv";
  const singleTrendSvg = shopRow ? renderMultiShopTrafficSvg({
    labels: sycm.labels || ops?.labels || [],
    shops: [shopRow]
  }, 150, trendMetric) : "";

  const peerGrade = (mine, peerVal) => {
    if (mine == null || peerVal == null || Number(peerVal) <= 0) return "";
    const ratio = Number(mine) / Number(peerVal);
    return ratio >= 1.05 ? "优秀" : ratio >= 0.9 ? "持平" : ratio >= 0.55 ? "略低" : "极低";
  };
  const funnelRows = peer ? [
    ["展现次数", peer.reveal_cnt?.my ?? shopRow?.reveal_cnt ?? 0, peer.reveal_cnt?.peer ?? null, peerGrade(peer.reveal_cnt?.my, peer.reveal_cnt?.peer)],
    ["点击率", peer.click_rate?.my != null ? `${peer.click_rate.my}%` : `${Number(shopRow?.ctr || 0).toFixed(2)}%`, peer.click_rate?.peer != null ? `${peer.click_rate.peer}%` : null, peerGrade(peer.click_rate?.my, peer.click_rate?.peer)],
    ["访客数", peer.uv?.my ?? shopRow?.uv ?? 0, peer.uv?.peer ?? null, peerGrade(peer.uv?.my, peer.uv?.peer)],
    ["浏览量", peer.pv?.my ?? shopRow?.pv ?? 0, peer.pv?.peer ?? null, peerGrade(peer.pv?.my, peer.pv?.peer)],
    ["支付转化", peer.pay_rate?.my != null ? `${peer.pay_rate.my}%` : `${Number(shopRow?.pay_rate || 0).toFixed(2)}%`, peer.pay_rate?.peer != null ? `${peer.pay_rate.peer}%` : null, peerGrade(peer.pay_rate?.my, peer.pay_rate?.peer)],
    ["支付买家", peer.pay_buyers?.my ?? 0, peer.pay_buyers?.peer ?? null, peerGrade(peer.pay_buyers?.my, peer.pay_buyers?.peer)],
    ["支付金额", `¥${fmtNum(peer.pay_amt?.my ?? shopRow?.gmv ?? 0)}`, peer.pay_amt?.peer != null ? `¥${fmtNum(peer.pay_amt.peer)}` : null, peerGrade(peer.pay_amt?.my, peer.pay_amt?.peer)]
  ] : [
    ["展现次数", fmtNum(shopRow?.reveal_cnt || 0), null, ""],
    ["访客数", fmtNum(shopRow?.uv || 0), null, ""],
    ["点击率", `${Number(shopRow?.ctr || 0).toFixed(2)}%`, null, ""],
    ["支付金额", `¥${fmtNum(shopRow?.gmv || 0)}`, null, ""]
  ];

  const renderRankList = (list, mode) => list.length ? `
    <div class="ov-list">
      ${list.map((it, idx) => {
        const href = safeUrl(it.detail_url || (it.offer_id ? `https://detail.1688.com/offer/${it.offer_id}.html` : ""));
        return `<div class="ov-list-item">
          <div class="ov-row" style="min-width:0;flex:1;gap:8px;">
            <span class="ov-badge ov-mono">${idx + 1}</span>
            <div class="ov-thumb">${safeUrl(it.image_url) ? `<img src="${esc(safeUrl(it.image_url))}" alt="" loading="lazy">` : SVG_PRODUCT_FALLBACK}</div>
            <div style="min-width:0;">
              <div class="ov-ellipsis" style="font-weight:500;">${esc(it.title || it.offer_id)}</div>
              <div class="ov-mono" style="font-size:11.5px;color:var(--text-3);">
                ${mode === "pay"
                  ? `成交 ¥${fmtNum(it.pay_amt)} · 买家 ${fmtNum(it.pay_buyers)} · 访客 ${fmtNum(it.uv)}`
                  : `访客 ${fmtNum(it.uv)} · 展现 ${fmtNum(it.reveal_cnt)} · CTR ${esc(it.ctr)}%`}
              </div>
            </div>
          </div>
          ${href ? `<a class="ov-btn-soft" href="${esc(href)}" target="_blank" rel="noopener noreferrer">原品 ${SVG_ARROW_UR}</a>` : ""}
        </div>`;
      }).join("")}
    </div>` : `<div class="ov-empty" style="padding:18px 0;">暂无${mode === "pay" ? "支付" : "访客"}排行数据，点击「同步生意参谋」后显示</div>`;

  return `
    <section class="ov-cockpit-bar">
      <div class="ov-cockpit-shops" role="tablist" aria-label="选择店铺">
        ${shops.map(s => `<button type="button" class="ov-shop-tab ${Number(s.id) === activeId ? "active" : ""}" data-ops-shop="${esc(s.id)}">
          <span class="ov-dot ${s.login_status === "online" ? "ok" : "warn"}"></span>${esc(s.name)}
        </button>`).join("")}
      </div>
      <div class="ov-row" style="gap:8px;">
        <button type="button" class="ov-btn-soft" data-ops-sync-seller="${esc(activeId)}">同步待办</button>
        <button type="button" class="ov-btn-soft" data-ops-sync-traffic="${esc(activeId)}">同步生意参谋</button>
      </div>
    </section>

    ${insights.length ? `
      <section class="sycm-insights" aria-label="经营建议">
        ${insights.map(msg => `<span class="sycm-insight-pill ${/待发货|超时|低于|偏低|提醒|未同步|下降/.test(msg) ? "is-warn" : ""}">${esc(msg)}</span>`).join("")}
      </section>
    ` : ""}

    <section class="ov-todo-strip" aria-label="今日履约待办">
      <div class="ov-todo-cell"><span>待发货</span><strong>${numCell(todo.shipping)}</strong><small>催发 ${numCell(todo.urged)}</small></div>
      <div class="ov-todo-cell ${Number(todo.urgent || 0) > 0 ? "is-warn" : ""}"><span>即将超时</span><strong>${numCell(todo.urgent)}</strong><small>24h 履约</small></div>
      <div class="ov-todo-cell"><span>待付款</span><strong>${numCell(todo.unpaid)}</strong><small>跟单转化</small></div>
      <div class="ov-todo-cell ${Number(todo.refunds || 0) > 0 ? "is-err" : ""}"><span>退货退款中</span><strong>${numCell(todo.refunds)}</strong><small>售后处理</small></div>
      <div class="ov-todo-cell ${Number(todo.low_stock || 0) > 0 ? "is-warn" : ""}"><span>低库存</span><strong>${numCell(todo.low_stock)}</strong><small>在售 ${numCell(todo.live_offers)}</small></div>
    </section>

    <!-- Block 1 & 2: Today Realtime + Diagnostic Funnel -->
    <section class="ov-grid ov-g21">
      <div class="ov-card">
        <div class="ov-card-head">
          <h2 class="ov-card-title">今日实时概况 · ${esc(shopMeta.name)}</h2>
          ${rank ? `<span class="ov-badge">${esc(rank.cate2 || rank.cate1 || "行业")} 第 ${esc(rank.rank)} 名</span>` : ""}
        </div>
        <div class="ov-live-grid">
          <div><small>今日成交</small><strong>${lt ? `¥${fmtNum(lt.gmv)}` : `¥${fmtNum(shopRow?.gmv || 0)}`}</strong><span>${ly ? `昨 ¥${fmtNum(ly.gmv)}` : `${store.trendDays}日累计`}</span></div>
          <div><small>支付订单</small><strong>${lt ? fmtNum(lt.orders) : fmtNum(shopRow?.order_count || 0)}</strong><span>${ly ? `昨 ${fmtNum(ly.orders)}` : `${store.trendDays}日累计`}</span></div>
          <div><small>实时访客</small><strong>${lt ? fmtNum(lt.uv) : fmtNum(shopRow?.uv || 0)}</strong><span>${ly ? `昨 ${fmtNum(ly.uv)}` : `${store.trendDays}日累计`}</span></div>
          <div><small>实时浏览</small><strong>${lt ? fmtNum(lt.pv) : fmtNum(shopRow?.pv || 0)}</strong><span>${ly ? `昨 ${fmtNum(ly.pv)}` : `${store.trendDays}日累计`}</span></div>
        </div>
        ${renderHourlyDualSvg(sycm.hourly || groups.hour?.value)}
      </div>

      <div class="ov-card">
        <div class="ov-card-head">
          <h2 class="ov-card-title">店铺诊断漏斗</h2>
          <span style="font-size:11.5px;color:var(--text-3);">${store.trendDays}日对比</span>
        </div>
        <div class="ov-funnel-list">
          ${funnelRows.map(([label, mine, peerVal, grade]) => `
            <div class="ov-funnel-row">
              <div class="ov-funnel-k">${esc(label)}</div>
              <div class="ov-funnel-v">
                <strong>${esc(typeof mine === "number" ? fmtNum(mine) : mine)}</strong>
                ${peerVal != null ? `<small>同行 ${esc(typeof peerVal === "number" ? fmtNum(peerVal) : peerVal)}</small>` : ""}
              </div>
              ${grade ? `<span class="ov-badge">${esc(grade)}</span>` : ""}
            </div>
          `).join("")}
        </div>
      </div>
    </section>

    <!-- Single-Shop Trend Curve -->
    <section class="ov-card">
      <div class="ov-card-head">
        <h2 class="ov-card-title">核心指标趋势 · ${store.trendDays}日</h2>
        <div class="ov-seg">
          ${[["gmv", "成交额"], ["uv", "访客"], ["reveal", "展现"], ["orders", "订单"]].map(([k, lbl]) => `
            <button type="button" class="${trendMetric === k ? "active" : ""}" data-trend-tab="${k}">${lbl}</button>
          `).join("")}
        </div>
      </div>
      ${singleTrendSvg || '<div class="ov-empty" style="padding:18px 0;">同步生意参谋后显示单店趋势曲线</div>'}
    </section>

    <!-- Block 3: Traffic Sources + Search Keywords -->
    <section class="sycm-split-grid">
      <div class="ov-card">
        <div class="ov-card-head">
          <h2 class="ov-card-title">二级流量来源</h2>
          <span style="font-size:11.5px;color:var(--text-3);">人均浏览 ${Number(sycm.summary?.avg_pvs || 0).toFixed(2)} 页</span>
        </div>
        ${flowSources.length ? `
          <table class="sycm-rank-table">
            <thead><tr><th>渠道来源</th><th class="num">访客 UV</th><th class="num">占比</th><th class="num">环比</th></tr></thead>
            <tbody>
              ${flowSources.map(s => {
                const delta = s.delta_pct;
                const deltaTxt = delta == null || !Number.isFinite(Number(delta)) ? "—" : `${Number(delta) > 0 ? "+" : ""}${Number(delta).toFixed(1)}%`;
                return `<tr>
                  <td>${esc(s.source_name || s.name || "其他")}${s.parent ? ` <small style="color:var(--text-3);">${esc(s.parent)}</small>` : ""}</td>
                  <td class="num">${fmtNum(s.uv || 0)}</td>
                  <td class="num">${s.share_pct != null ? `${Number(s.share_pct).toFixed(1)}%` : "—"}</td>
                  <td class="num" style="color:${Number(delta) > 0 ? "var(--ok)" : Number(delta) < 0 ? "var(--danger)" : "var(--text-3)"};">${esc(deltaTxt)}</td>
                </tr>`;
              }).join("")}
            </tbody>
          </table>
        ` : `<div class="ov-empty" style="padding:18px 0;">暂无流量来源明细，点击「同步生意参谋」获取</div>`}
      </div>

      <div class="ov-card">
        <div class="ov-card-head">
          <h2 class="ov-card-title">入店搜索词排行</h2>
          <span style="font-size:11.5px;color:var(--text-3);">Top ${searchKeywords.length}</span>
        </div>
        ${searchKeywords.length ? `
          <table class="sycm-rank-table">
            <thead><tr><th>搜索词</th><th class="num">展现</th><th class="num">访客 UV</th><th class="num">点击率</th></tr></thead>
            <tbody>
              ${searchKeywords.map(k => `<tr>
                <td>${esc(k.keyword || k.word || "—")}</td>
                <td class="num">${fmtNum(k.reveal_cnt || 0)}</td>
                <td class="num">${fmtNum(k.uv || 0)}</td>
                <td class="num" style="color:${Number(k.ctr || 0) >= 8 ? "var(--ok)" : "var(--text-1)"};">${k.ctr != null ? `${Number(k.ctr).toFixed(2)}%` : "—"}</td>
              </tr>`).join("")}
            </tbody>
          </table>
        ` : `<div class="ov-empty" style="padding:18px 0;">暂无入店搜索词数据，点击「同步生意参谋」获取</div>`}
      </div>
    </section>

    <!-- Block 4: Pay Rank + New Buyer Rank -->
    <section class="sycm-split-grid">
      <div class="ov-card">
        <div class="ov-card-head">
          <h2 class="ov-card-title">商品支付榜</h2>
          <button type="button" class="ov-btn-soft" data-go-nav="seller">全部商品 ${SVG_ARROW_UR}</button>
        </div>
        ${renderRankList(payRank, "pay")}
      </div>

      <div class="ov-card">
        <div class="ov-card-head">
          <h2 class="ov-card-title">商品访客 / 拉新榜</h2>
          <span style="font-size:11.5px;color:var(--text-3);">按访客与买家排序</span>
        </div>
        ${renderRankList(newBuyerRank, "new")}
      </div>
    </section>

    <!-- Ads Placeholder (P1) + Seller Suggestions -->
    <section class="ov-card">
      <div class="ov-card-head">
        <h2 class="ov-card-title">数字营销 / 广告投放数据</h2>
        <span class="ov-badge">${ads.status === "connected" ? "已接入" : "广告抓包待接入（P1 预留）"}</span>
      </div>
      <div class="sycm-ads-placeholder">
        <div class="sycm-ads-cell"><span>广告花费</span><strong>${ads.spend != null ? `¥${fmtNum(ads.spend)}` : "—"}</strong></div>
        <div class="sycm-ads-cell"><span>广告展现</span><strong>${ads.impressions != null ? fmtNum(ads.impressions) : "—"}</strong></div>
        <div class="sycm-ads-cell"><span>广告点击</span><strong>${ads.clicks != null ? fmtNum(ads.clicks) : "—"}</strong></div>
        <div class="sycm-ads-cell"><span>投产比 ROI</span><strong>${ads.roi != null ? esc(ads.roi) : "—"}</strong></div>
      </div>
    </section>

    ${sellerSugs.length ? `
      <section class="ov-card">
        <div class="ov-card-head">
          <h2 class="ov-card-title">1688 卖家中心诊断建议</h2>
          <button type="button" class="ov-btn-soft" data-go-nav="seller">去处理 ${SVG_ARROW_UR}</button>
        </div>
        <div class="ov-list">
          ${sellerSugs.map(it => `<div class="ov-list-item">
            <div style="min-width:0;flex:1;">
              <div class="ov-ellipsis" style="font-weight:500;">${esc(it.title || it.offer_id)}</div>
              <div style="font-size:11.5px;color:var(--warn);">${esc((it.tasks?.names || []).join(" · "))}</div>
            </div>
            <span class="ov-mono" style="font-size:11.5px;color:var(--text-3);">库存 ${numCell(it.stock)}</span>
          </div>`).join("")}
        </div>
      </section>
    ` : ""}
  `;
}

export function renderDashboardView() {
  const ops = store.opsOverview || null;
  const ov = ops || store.trafficOverview || {};
  const trSum = ov.summary || {};
  const peer = (ops?.cockpit?.sycm?.peer_benchmark || ov.peer_benchmark) || {};
  const lt = (ops?.cockpit?.sycm?.live_today || ov.live_today) || null;
  const ly = (ops?.cockpit?.sycm?.live_yesterday || ov.live_yesterday) || null;
  const rank = (ops?.cockpit?.sycm?.shop_rank || ov.shop_rank) || null;

  const shops = store.shops || [];
  const hasShops = shops.length > 0;
  const shopMetrics = ov.shops || [];
  const byShop = new Map(shopMetrics.map(m => [String(m.shop_id), m]));
  const ranked = [...shops].sort((a, b) => (byShop.get(String(b.id))?.gmv ?? -1) - (byShop.get(String(a.id))?.gmv ?? -1));
  const warnShops = shops.filter(s => s.login_status !== "online");
  const pubTasks = store.publishTasks || [];
  const linkedTasks = new Set(store.seller.runs.map(r => r.task_id).filter(Boolean));
  const failedPub = pubTasks.filter(t => !linkedTasks.has(t.id) &&
    ["failed", "paused_human", "submitted", "unconfirmed"].includes(t.status)).slice(0, 3);

  const ps = store.productSummary || {};
  const totalProd = Number(ps.total || 0);
  const anomalies = Array.isArray(ov.anomalies) ? ov.anomalies.slice(0, 3) : [];
  const lowCtrItems = (ov.items || []).filter(it => it.reveal_cnt >= 20 && it.ctr > 0 && it.ctr < 5).sort((a, b) => b.reveal_cnt - a.reveal_cnt).slice(0, 3);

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
  const totalShipping = trSum.todo?.shipping ?? (store.seller?.summaries || []).reduce((acc, s) => acc + Number(s.groups?.shipping?.value || 0), 0);
  const totalUrgent = trSum.todo?.urgent ?? (store.seller?.summaries || []).reduce((acc, s) => acc + Number(s.groups?.urgent?.value || 0), 0);

  const gmvVal = Number(trSum.gmv || 0);
  const uvVal = Number(trSum.uv || 0);
  const ctrVal = Number(trSum.ctr || 0);
  const payRateVal = Number(trSum.pay_rate || 0);

  const gmvCls = gmvVal > 0 ? "is-copper" : "is-zero";
  const uvCls = uvVal > 0 ? "" : "is-zero";
  const ctrCls = ctrVal <= 0 ? "is-zero" : (ctrVal < 3 ? "is-warn" : "is-ok");

  const modeHeader = `
    <div class="ov-mode-bar">
      <div class="ov-seg" role="tablist" aria-label="经营视角">
        <button type="button" class="${store.opsMode !== "shop" ? "active" : ""}" data-ops-mode="all">全店总览</button>
        <button type="button" class="${store.opsMode === "shop" ? "active" : ""}" data-ops-mode="shop">单店驾驶舱</button>
      </div>
      <div class="ov-seg">
        <button type="button" class="${store.trendDays === 7 ? "active" : ""}" data-trend-days="7">近 7 天</button>
        <button type="button" class="${store.trendDays === 30 ? "active" : ""}" data-trend-days="30">近 30 天</button>
      </div>
    </div>
  `;

  if (store.opsMode === "shop") {
    return `${renderProductionRuns()}${modeHeader}${renderSingleShopCockpit(shops, ops)}`;
  }

  return `
    ${renderProductionRuns()}
    ${modeHeader}

    <!-- Row 1: Compact Unified Monochrome Metric Ribbon -->
    <section class="ov-metric-ribbon" aria-label="核心经营指标">
      <div class="ov-metric-cell is-click" data-ops-mode="shop" title="点击进入单店驾驶舱">
        <div class="ov-metric-main">
          <span class="ov-metric-label">全店 GMV · ${store.trafficDays}日</span>
          <div class="ov-metric-val-row">
            <span class="ov-metric-val ${gmvCls}">¥${fmtNum(gmvVal)}</span>
            ${deltaSpan(trSum.gmv_delta_pct)}
          </div>
        </div>
        <span class="ov-metric-meta">${fmtNum(trSum.order_count || 0)} 单</span>
      </div>

      <div class="ov-metric-cell is-click" data-ops-mode="shop" title="点击进入单店驾驶舱">
        <div class="ov-metric-main">
          <span class="ov-metric-label">全店访客 · ${store.trafficDays}日</span>
          <div class="ov-metric-val-row">
            <span class="ov-metric-val ${uvCls}">${fmtNum(uvVal)}</span>
            ${deltaSpan(trSum.uv_delta_pct ?? peer.uv?.delta_pct)}
          </div>
        </div>
        <span class="ov-metric-meta">展现 ${fmtNum(trSum.reveal_cnt || 0)}</span>
      </div>

      <div class="ov-metric-cell is-click" data-ops-mode="shop" title="点击进入单店驾驶舱">
        <div class="ov-metric-main">
          <span class="ov-metric-label">点击 / 转化</span>
          <div class="ov-metric-val-row">
            <span class="ov-metric-val ${ctrCls}">${ctrVal.toFixed(2)}%</span>
          </div>
        </div>
        <span class="ov-metric-meta">转化 ${payRateVal.toFixed(2)}%</span>
      </div>

      <div class="ov-metric-cell is-click" data-ops-mode="shop">
        <div class="ov-metric-main">
          <span class="ov-metric-label">总待发货</span>
          <div class="ov-metric-val-row">
            <span class="ov-metric-val ${totalUrgent > 0 ? "is-warn" : ""}">${fmtNum(totalShipping)}</span>
          </div>
        </div>
        <span class="ov-metric-meta">${totalUrgent > 0 ? `超时风险 ${totalUrgent}` : `${shops.length} 家店铺`}</span>
      </div>

      <div class="ov-metric-cell is-click" data-go-nav="products">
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

    <details class="ov-legacy-fold">
      <summary>
        <span>展开：近期采品与发品任务流水</span>
        <span class="ov-badge">${store.scrapeJobs.length} 采品 · ${pubTasks.length} 发品</span>
      </summary>
      <div style="display:grid;gap:14px;">
        <div class="ov-tpl-grid">
          ${[
            ["竞对采品", "sourcing", store.scrapeJobs, "succeeded", "已采集"],
            ["商品发品", "publish", pubTasks, "draft", "已存草稿"]
          ].map(([title, nav, tasks, finished, label]) => {
            const count = (...states) => tasks.filter(t => states.includes(t.status)).length;
            const blocked = count("failed", "paused_human", "unconfirmed", "partial");
            return `
              <div class="ov-card">
                <div class="ov-row between">
                  <h3 class="ov-card-title">${title}</h3>
                  <button type="button" class="ov-btn-soft" data-go-nav="${nav}">查看 ${SVG_ARROW_UR}</button>
                </div>
                <div class="ov-row wrap">
                  <span>进行中 ${count("queued", "running")}</span>
                  <span>${label} ${count(finished)}</span>
                  ${nav === "publish" ? `<span>待核实 ${count("submitted")}</span><span>已核实 ${tasks.filter(t => t.status === "live" && t.stage === "seller_verified").length}</span>` : ""}
                  <span class="ov-badge${blocked ? " warn" : ""}">待处理 ${blocked}</span>
                </div>
              </div>
            `;
          }).join("")}
        </div>
        ${hasSourcingItems ? `
          <div class="ov-board-grid">
            ${activeTemplates.map(tpl => `
              <div class="ov-card" style="padding:13px 14px;gap:8px;">
                <div class="ov-row between">
                  <span class="ov-ellipsis" style="font-weight:600;">${esc(tpl.name)}</span>
                  <span class="ov-badge ac">竞品监控</span>
                </div>
                <div class="ov-row between" style="font-size:12px;color:var(--text-3);">
                  <span class="ov-mono">已采 ${tpl.run_count} 次 · ${tpl.last_count || 0} 款</span>
                  <button class="ov-btn-secondary ov-btn-sm ov-btn-pill" type="button" data-run-tpl="${tpl.id}">立即抓</button>
                </div>
              </div>
            `).join("")}
          </div>
        ` : ""}
      </div>
    </details>

    <!-- Row 3: Conditional 1688 Multi-Shop Band (Hidden when 0 shops & 0 alerts) -->
    ${hasShops ? `
      <section class="ov-grid ov-g21">
        <div class="ov-card">
          <div class="ov-card-head">
            <h2 class="ov-card-title">多店走势 · ${store.trendDays}日</h2>
            <div class="ov-seg">
              ${[["gmv", "成交额"], ["uv", "访客"], ["reveal", "展现"], ["orders", "订单"]].map(([k, lbl]) => `
                <button type="button" class="${trendMetric === k ? "active" : ""}" data-trend-tab="${k}">${lbl}</button>
              `).join("")}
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
                  ${studioLink(p)}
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
