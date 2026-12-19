import { safeUrl } from "./api.js";
import { esc, fmtNum, store } from "./store.js";
import { renderMultiShopTrafficSvg } from "./views-shops.js";

import { sellerReminders } from "./views-seller.js";
import { renderProductionRuns } from "./views-production.js";
import { studioLink } from "./views-products.js";
import { pageHead } from "./page-head.js";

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

function sumSeries(shops, field) {
  const len = Math.max(0, ...shops.map(s => (Array.isArray(s[field]) ? s[field].length : 0)));
  return Array.from({ length: len }, (_, i) => shops.reduce((acc, s) => acc + Number((s[field] || [])[i] || 0), 0));
}

function sparkline(arr, color) {
  const vals = (arr || []).map(Number).filter(Number.isFinite);
  if (vals.length < 2) return "";
  const w = 96, h = 30, max = Math.max(...vals), min = Math.min(...vals);
  const pts = vals.map((v, i) => [i * (w / (vals.length - 1)), h - 3 - ((v - min) / Math.max(1e-6, max - min)) * (h - 6)]);
  const d = pts.map((p, i) => `${i ? "L" : "M"}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(" ");
  const last = pts[pts.length - 1];
  return `<svg class="ov-spark" viewBox="0 0 ${w} ${h}" aria-hidden="true"><path d="${d}" fill="none" stroke="${color}" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/><circle cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="2.4" fill="${color}"/></svg>`;
}

function itemMark(it) {
  if (Number(it.pay_amt || 0) > 0) return ["ok", "有成交"];
  if (Number(it.reveal_cnt || 0) >= 20 && Number(it.ctr || 0) > 0 && Number(it.ctr || 0) < 5) return ["warn", "低点击"];
  if (Number(it.ctr || 0) >= 10) return ["ok", "高点击"];
  return ["", "观察"];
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
  const traffic = store.trafficOverview || {};
  const ov = ops || traffic;
  const trSum = ov.summary || traffic.summary || {};
  const peer = (ops?.cockpit?.sycm?.peer_benchmark || traffic.peer_benchmark || ov.peer_benchmark) || {};
  const lt = (traffic.live_today || ops?.cockpit?.sycm?.live_today || ov.live_today) || null;
  const ly = (traffic.live_yesterday || ops?.cockpit?.sycm?.live_yesterday || ov.live_yesterday) || null;
  const rank = (ops?.cockpit?.sycm?.shop_rank || traffic.shop_rank || ov.shop_rank) || null;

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
  const anomalies = (Array.isArray(ov.anomalies) ? ov.anomalies : (traffic.anomalies || [])).slice(0, 3);
  const lowCtrAll = (ov.items || traffic.items || []).filter(it => it.reveal_cnt >= 20 && it.ctr > 0 && it.ctr < 5).sort((a, b) => b.reveal_cnt - a.reveal_cnt);
  const lowCtrItems = lowCtrAll.slice(0, 3);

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
  const trendSvg = hasShops ? renderMultiShopTrafficSvg(ov, 248, trendMetric) : "";
  const hasAlerts = Boolean(anomalies.length || warnShops.length || lowCtrItems.length);
  const totalShipping = trSum.todo?.shipping ?? (store.seller?.summaries || []).reduce((acc, s) => acc + Number(s.groups?.shipping?.value || 0), 0);
  const totalUrgent = trSum.todo?.urgent ?? (store.seller?.summaries || []).reduce((acc, s) => acc + Number(s.groups?.urgent?.value || 0), 0);
  const onlineShops = shops.filter(s => s.login_status === "online").length;
  const gmvSeries = sumSeries(shopMetrics, "series_gmv");
  const uvSeries = sumSeries(shopMetrics, "series_uv");
  const orderSeries = sumSeries(shopMetrics, "series_orders");
  const revealSeries = sumSeries(shopMetrics, "series_reveal");
  const trendSeries = trendMetric === "uv" ? uvSeries : trendMetric === "orders" ? orderSeries : trendMetric === "reveal" ? revealSeries : gmvSeries;
  const trendPeak = trendSeries.length ? Math.max(...trendSeries) : 0;
  const trendPeakAt = trendSeries.indexOf(trendPeak);
  const trendAvg = trendSeries.length ? trendSeries.reduce((a, v) => a + v, 0) / trendSeries.length : 0;
  const rankItems = [...(ov.items || traffic.items || [])].sort((a, b) => (Number(b.pay_amt || 0) - Number(a.pay_amt || 0)) || (Number(b.uv || 0) - Number(a.uv || 0))).slice(0, 8);
  const flowSources = (ov.flow_sources || traffic.flow_sources || []).slice(0, 5);
  const keywords = (ov.search_keywords || traffic.search_keywords || []).slice(0, 6);
  const topShop = ranked[0];
  const topItem = rankItems[0];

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
    return `${renderProductionRuns()}${pageHead("01", "COCKPIT", "单店驾驶舱", "按店查看今日实时、漏斗和商品排行。", modeHeader)}${renderSingleShopCockpit(shops, ops)}`;
  }

  const briefing = !hasShops
    ? "还没有接入 1688 店铺。先到多店管理完成登录，再同步生意参谋。"
    : `近 ${store.trafficDays} 日全店成交 <b>¥${fmtNum(gmvVal)}</b>，访客 <b>${fmtNum(uvVal)}</b>，点击率 <b>${ctrVal.toFixed(2)}%</b>。${
        topShop ? `<b>${esc(topShop.name)}</b> 贡献成交 <b>¥${fmtNum(byShop.get(String(topShop.id))?.gmv || 0)}</b>。` : ""
      }${warnShops.length ? `<span class="ov-hl-err">${warnShops.length} 家店铺当前未登录</span>，数据可能停更。` : "店铺登录状态正常。"}${
        lt ? ` 今日实时访客 <b>${fmtNum(lt.uv)}</b>，成交 <b>¥${fmtNum(lt.gmv)}</b>。` : ""
      }${topItem ? ` 当前访客最高的是 <b>${esc(String(topItem.title || "").slice(0, 18))}${String(topItem.title || "").length > 18 ? "…" : ""}</b>。` : ""}${
        lowCtrAll.length ? ` 另有 <span class="ov-hl-warn">${lowCtrAll.length} 款低点击商品</span>，可先换场景图。` : ""
      }`;

  return `
    ${renderProductionRuns()}
    ${pageHead("01", "COCKPIT", "经营总览", `近 ${store.trafficDays} 日全店成交、访客、店铺对比和商品排行。点店铺行可进入单店驾驶舱。`, modeHeader)}

    <section class="ov-hero" aria-label="全店成交">
      <div class="ov-hero-l">
        <div class="ov-hero-lab"><i class="ov-live-dot"></i>全店成交 · ${store.trafficDays}日${lt ? " · 含今日实时" : ""}</div>
        <div class="ov-hero-num ov-spectrum"><small>¥</small>${fmtNum(gmvVal)}</div>
        <div class="ov-hero-meta">
          <span><small>订单</small><b>${fmtNum(trSum.order_count || 0)}</b></span>
          <span><small>均单</small><b>¥${(trSum.order_count ? gmvVal / Number(trSum.order_count) : 0).toLocaleString("zh-CN", { maximumFractionDigits: 1 })}</b></span>
          <span><small>今日实时</small><b>${lt ? `¥${fmtNum(lt.gmv)}` : "—"}</b></span>
          <span><small>昨日全天</small><b>${ly ? `¥${fmtNum(ly.gmv)}` : "—"}</b></span>
          ${trSum.gmv_delta_pct != null ? `<span class="${Number(trSum.gmv_delta_pct) < 0 ? "down" : "up"}"><small>环比</small><b>${Number(trSum.gmv_delta_pct) > 0 ? "+" : ""}${Number(trSum.gmv_delta_pct).toFixed(1)}%</b></span>` : ""}
        </div>
        ${lt ? `
          <div class="ov-live-strip">
            <span>今日实时</span>
            <b>访客 ${fmtNum(lt.uv)}</b>
            <b>浏览 ${fmtNum(lt.pv)}</b>
            <b>订单 ${fmtNum(lt.orders)}</b>
            <b>成交 ¥${fmtNum(lt.gmv)}</b>
          </div>
        ` : ""}
        ${ranked.some(s => Number(byShop.get(String(s.id))?.gmv || 0) > 0) ? `
          <div class="ov-share-bar" aria-hidden="true">
            ${ranked.map((s, i) => {
              const share = gmvVal > 0 ? (Number(byShop.get(String(s.id))?.gmv || 0) / gmvVal) * 100 : 0;
              const colors = ["#a58bff", "#f4c552", "#46d6ea", "#f2708f"];
              return share > 0 ? `<i style="width:${share.toFixed(1)}%;background:${colors[i % colors.length]}"></i>` : "";
            }).join("")}
          </div>
          <div class="ov-share-legend">
            ${ranked.map((s, i) => {
              const colors = ["#a58bff", "#f4c552", "#46d6ea", "#f2708f"];
              return `<span><i class="ov-dot" style="background:${colors[i % colors.length]}"></i>${esc(s.name)} <b class="ov-mono">¥${fmtNum(byShop.get(String(s.id))?.gmv || 0)}</b></span>`;
            }).join("")}
          </div>
        ` : ""}
      </div>
      <div class="ov-hero-r">
        <div class="ov-ai-badge">经营提示</div>
        <p class="ov-ai-text">${briefing}</p>
        <div class="ov-ai-actions">
          <a class="ov-btn-primary" href="/overview#scene-swap" data-nav="scene-swap">去换场景图</a>
          <button type="button" class="ov-btn-secondary" data-go-nav="publish">处理店铺异常</button>
          <button type="button" class="ov-btn-soft" data-go-nav="sourcing">看同行上新</button>
        </div>
      </div>
    </section>

    <section class="ov-health" aria-label="经营健康度">
      <div><span>在线店铺</span><strong>${onlineShops}<small> / ${shops.length}</small></strong><em>${warnShops.length ? `${warnShops.length} 家待处理` : "全部在线"}</em></div>
      <div><span>待发货</span><strong>${fmtNum(totalShipping)}</strong><em>${totalUrgent > 0 ? `超时风险 ${totalUrgent}` : "履约正常"}</em></div>
      <div><span>低点击商品</span><strong>${fmtNum(lowCtrAll.length)}</strong><em>展现充足但点击偏低</em></div>
      <div><span>在库商品</span><strong>${fmtNum(totalProd)}</strong><em>可进入商品精编</em></div>
    </section>

    <section class="ov-kpis" aria-label="核心经营指标">
      <button type="button" class="ov-kpi-card" data-ops-mode="shop">
        <div class="ov-kpi-top"><span>全店访客 · ${store.trafficDays}日</span>${deltaSpan(trSum.uv_delta_pct ?? peer.uv?.delta_pct)}</div>
        <div class="ov-kpi-val">${fmtNum(uvVal)}</div>
        <div class="ov-kpi-foot"><span>展现 ${fmtNum(trSum.reveal_cnt || 0)}</span>${sparkline(uvSeries, "var(--accent)")}</div>
      </button>
      <button type="button" class="ov-kpi-card" data-ops-mode="shop">
        <div class="ov-kpi-top"><span>点击率</span><span class="ov-badge ${ctrCls === "is-warn" ? "warn" : ctrCls === "is-ok" ? "ok" : ""}">${ctrVal < 3 && ctrVal > 0 ? "偏低" : "点击"}</span></div>
        <div class="ov-kpi-val">${ctrVal.toFixed(2)}<small>%</small></div>
        <div class="ov-kpi-foot"><span>支付转化 ${payRateVal.toFixed(2)}%</span>${sparkline(revealSeries, "var(--ok)")}</div>
      </button>
      <button type="button" class="ov-kpi-card" data-ops-mode="shop">
        <div class="ov-kpi-top"><span>支付订单</span>${deltaSpan(trSum.orders_delta_pct)}</div>
        <div class="ov-kpi-val">${fmtNum(trSum.order_count || 0)}<small>单</small></div>
        <div class="ov-kpi-foot"><span>待发货 ${fmtNum(totalShipping)}</span>${sparkline(orderSeries, "var(--warn)")}</div>
      </button>
      <button type="button" class="ov-kpi-card" data-go-nav="traffic">
        <div class="ov-kpi-top"><span>成交 GMV</span>${deltaSpan(trSum.gmv_delta_pct)}</div>
        <div class="ov-kpi-val"><small>¥</small>${fmtNum(gmvVal)}</div>
        <div class="ov-kpi-foot"><span>在库 ${fmtNum(totalProd)} 款</span>${sparkline(gmvSeries, "#f4c552")}</div>
      </button>
    </section>

    ${sellerReminders()}

    ${hasShops ? `
      <section class="ov-duo">
        <div class="ov-card">
          <div class="ov-card-head">
            <h2 class="ov-card-title">多店走势 · ${store.trendDays}日</h2>
            <div class="ov-seg">
              ${[["gmv", "成交额"], ["uv", "访客"], ["reveal", "展现"], ["orders", "订单"]].map(([k, lbl]) => `
                <button type="button" class="${trendMetric === k ? "active" : ""}" data-trend-tab="${k}">${lbl}</button>
              `).join("")}
            </div>
          </div>
          <div class="ov-trend-sum">
            <div>区间合计<b>${trendMetric === "gmv" ? `¥${fmtNum(trendSeries.reduce((a, v) => a + v, 0))}` : fmtNum(trendSeries.reduce((a, v) => a + v, 0))}</b></div>
            <div>日均<b>${trendMetric === "gmv" ? `¥${fmtNum(trendAvg)}` : (Number.isInteger(trendAvg) ? fmtNum(trendAvg) : trendAvg.toFixed(1))}</b></div>
            <div>峰值 · ${esc((ov.labels || [])[trendPeakAt] || "—").slice(5)}<b>${trendMetric === "gmv" ? `¥${fmtNum(trendPeak)}` : fmtNum(trendPeak)}</b></div>
            <div>今日实时<b>${lt ? (trendMetric === "gmv" ? `¥${fmtNum(lt.gmv)}` : trendMetric === "orders" ? fmtNum(lt.orders) : fmtNum(lt.uv)) : "—"}</b></div>
          </div>
          ${trendSvg || '<div class="ov-empty">同步生意参谋后显示走势</div>'}
        </div>

        <div class="ov-card">
          <div class="ov-card-head">
            <h2 class="ov-card-title">店铺对比</h2>
            <button class="ov-btn-soft" type="button" data-go-nav="publish">管理 ${SVG_ARROW_UR}</button>
          </div>
          <div class="ov-cmp-wrap">
            <table class="ov-cmp">
              <thead><tr><th>店铺</th><th>成交</th><th>访客</th><th>订单</th><th>点击率</th></tr></thead>
              <tbody>
                ${ranked.map((s, i) => {
                  const m = byShop.get(String(s.id)) || {};
                  const online = s.login_status === "online";
                  const colors = ["#a58bff", "#f4c552", "#46d6ea", "#f2708f"];
                  const maxGmv = Math.max(...ranked.map(row => Number(byShop.get(String(row.id))?.gmv || 0)), 1);
                  const gmv = Number(m.gmv || 0);
                  return `
                    <tr class="ov-cmp-row" data-drill-shop="${esc(s.id)}" tabindex="0" role="button" aria-label="进入 ${esc(s.name)} 单店驾驶舱">
                      <td>
                        <span class="ov-shop-chip"><i class="ov-gem" style="--c:${colors[i % colors.length]}"></i>${esc(s.name)}</span>
                        <small>${online ? "在线" : "未登录"}</small>
                      </td>
                      <td><b>¥${fmtNum(gmv)}</b><span class="ov-gbar"><i style="width:${((gmv / maxGmv) * 100).toFixed(1)}%"></i></span></td>
                      <td><b>${fmtNum(m.uv || 0)}</b></td>
                      <td><b>${fmtNum(m.order_count || 0)}</b></td>
                      <td><b>${Number(m.ctr || 0).toFixed(2)}%</b></td>
                    </tr>`;
                }).join("")}
              </tbody>
            </table>
          </div>
          <p class="ov-cmp-foot">点任意一行，只看这家店。</p>
        </div>
      </section>

      <section class="ov-card">
        <div class="ov-card-head">
          <h2 class="ov-card-title">商品排行 · ${store.trafficDays}日</h2>
          <button class="ov-btn-soft" type="button" data-go-nav="traffic">全部流量 ${SVG_ARROW_UR}</button>
        </div>
        ${rankItems.length ? `
          <div class="ov-goods">
            ${rankItems.map((it, i) => {
              const [tone, label] = itemMark(it);
              const img = safeUrl(it.image_url);
              const href = safeUrl(it.detail_url || (it.offer_id ? `https://detail.1688.com/offer/${it.offer_id}.html` : ""));
              return `
                <article class="ov-good">
                  <a class="ov-good-media" href="${esc(href || "#")}" ${href ? 'target="_blank" rel="noopener noreferrer"' : ""}>
                    ${img ? `<img src="${esc(img)}" alt="" loading="lazy">` : SVG_PRODUCT_FALLBACK}
                    <span class="ov-badge ${tone}">${label}</span>
                    <b class="ov-good-rank${i === 0 ? " top" : ""}">${String(i + 1).padStart(2, "0")}</b>
                  </a>
                  <div class="ov-good-body">
                    <div class="ov-good-shop">${esc(it.shop_name || "")}</div>
                    <div class="ov-good-title" title="${esc(it.title)}">${esc(it.title)}</div>
                    <div class="ov-good-micro">
                      <div>访客<b>${fmtNum(it.uv || 0)}</b></div>
                      <div>点击率<b>${Number(it.ctr || 0).toFixed(2)}%</b></div>
                      <div>成交<b>¥${fmtNum(it.pay_amt || 0)}</b></div>
                    </div>
                  </div>
                </article>`;
            }).join("")}
          </div>
        ` : '<div class="ov-empty">同步生意参谋后显示商品排行</div>'}
      </section>

      <section class="ov-duo">
        <div class="ov-card">
          <div class="ov-card-head">
            <h2 class="ov-card-title">流量来源</h2>
            <button class="ov-btn-soft" type="button" data-go-nav="traffic">明细 ${SVG_ARROW_UR}</button>
          </div>
          ${flowSources.length ? `
            <div class="ov-flow">
              ${flowSources.map(f => `
                <div>
                  <div class="ov-flow-top"><span>${esc(f.name)}</span><b>${fmtNum(f.uv || 0)} · ${Number(f.share_pct || 0).toFixed(1)}%</b></div>
                  <i style="width:${Math.max(4, Number(f.share_pct || 0))}%"></i>
                </div>
              `).join("")}
            </div>
          ` : '<div class="ov-empty">同步后显示流量来源</div>'}
        </div>
        <div class="ov-card">
          <div class="ov-card-head">
            <h2 class="ov-card-title">入店搜索词</h2>
            <span class="ov-badge">${keywords.length} 条</span>
          </div>
          ${keywords.length ? `
            <div class="ov-kw">
              ${keywords.map(k => `
                <div>
                  <span>${esc(k.keyword || k.word || "—")}</span>
                  <b>${fmtNum(k.uv || 0)} 访客</b>
                  <em>${k.ctr != null ? `${Number(k.ctr).toFixed(1)}%` : "—"}</em>
                </div>
              `).join("")}
            </div>
          ` : '<div class="ov-empty">同步后显示搜索词</div>'}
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
  `;
}
