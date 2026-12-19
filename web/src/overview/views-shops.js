import { renderPublisher } from "../ali1688/publish.js";
import { categoryLabel, categoryOptions, shopCategory } from "../ali1688/categories.js";
import { safeUrl } from "./api.js";
import { esc, fmtNum, fmtTime, store } from "./store.js";
import { pageHead } from "./page-head.js";

function statusMeta(st) {
  const s = String(st || "unknown");
  if (s === "online") return { cls: "ok", text: "在线" };
  if (s === "verification_required") return { cls: "warn", text: "需验证" };
  if (s === "login_required") return { cls: "warn", text: "未登录" };
  if (s === "offline") return { cls: "err", text: "离线" };
  return { cls: "", text: "待检" };
}

function taskBadge(status) {
  if (status === "submitted") return '<span class="ov-badge warn">待核实上架</span>';
  if (status === "live") return '<span class="ov-badge ok">已上架</span>';
  if (status === "draft") return '<span class="ov-badge info">草稿待核验</span>';
  if (status === "paused_human") return '<span class="ov-badge warn">需验证</span>';
  if (status === "unconfirmed") return '<span class="ov-badge warn">待核对</span>';
  if (status === "failed") return '<span class="ov-badge err">失败</span>';
  return '<span class="ov-badge info">执行中</span>';
}

function sourceLabel(source) {
  if (source === "seller") return "卖家";
  if (source === "traffic") return "流量";
  return "竞品";
}

function shopPoll(shop) {
  return shop.polling || { data: { enabled: false, hours: 0 }, template: { enabled: false, hours: 0 }, competitors_count: 0, paused_sources: [] };
}

function albumText(cfg) {
  const name = String(cfg.album_name || "").trim();
  const used = Number(cfg.album_used || 0);
  const cap = Number(cfg.album_capacity ?? 500);
  if (!name) return "未设置";
  return `${name} · ${used}/${cap}`;
}

export function renderPublishMatrixView() {
  const shops = store.shops || [];
  const online = shops.filter(s => s.login_status === "online").length;
  const needLogin = shops.filter(s => s.login_status !== "online").length;
  const pausedShops = shops.filter(s => (shopPoll(s).paused_sources || []).length);
  const pollOn = shops.filter(s => {
    const poll = shopPoll(s);
    return Boolean(poll.data?.enabled || poll.template?.enabled);
  }).length;
  const competitors = shops.reduce((sum, s) => sum + Number(shopPoll(s).competitors_count || 0), 0);
  const bound = shops.filter(s => s.cdp).length;
  const pausedNames = pausedShops.map(s => s.name).filter(Boolean);
  const briefing = !shops.length
    ? "还没有接入 1688 店铺。添加后可用浏览器登录或粘贴 Cookie，登录状态、发品模板和相册都在这里维护。"
    : `当前 <b>${fmtNum(shops.length)}</b> 家店铺，在线 <b>${fmtNum(online)}</b> 家。${needLogin ? `另有 <b>${fmtNum(needLogin)}</b> 家待登录。` : "全部店铺已在线。"}${pausedNames.length ? ` <b>${esc(pausedNames.join("、"))}</b> 采集已暂停，请先浏览器登录或导入 Cookie，再刷新状态。` : "采集通道正常。"}${competitors ? ` 已盯竞品 <b>${fmtNum(competitors)}</b> 家。` : ""}`;

  return `
    ${pageHead("06", "SHOPS", "多店管理", shops.length ? `${fmtNum(shops.length)} 家店铺。登录状态、发品模板和相册都在这里维护。` : "添加 1688 店铺后，可在这里维护登录、模板和相册。", `<button class="ov-btn-secondary ov-btn-sm" type="button" data-act="new-shop-modal">+ 添加 1688 店铺</button>`)}
    <section class="sh-hero" aria-label="多店管理概况">
      <div class="sh-hero-l">
        <div class="ov-hero-lab"><i class="ov-live-dot"></i>店铺矩阵</div>
        <div class="sh-hero-num ov-spectrum">${fmtNum(shops.length)}<small>家</small></div>
        <div class="ov-hero-meta">
          <span><small>在线</small><b>${fmtNum(online)}</b></span>
          <span><small>待登录</small><b>${fmtNum(needLogin)}</b></span>
          <span><small>采集暂停</small><b>${fmtNum(pausedShops.length)}</b></span>
          <span><small>已盯竞品</small><b>${fmtNum(competitors)}</b></span>
        </div>
      </div>
      <div class="sh-hero-r">
        <div class="ov-ai-badge">店铺提示</div>
        <p class="ov-ai-text">${briefing}</p>
        <div class="ov-ai-actions">
          <button type="button" class="ov-btn-primary" data-act="new-shop-modal">+ 添加 1688 店铺</button>
          <button type="button" class="ov-btn-secondary" data-go-nav="dashboard">去经营总览</button>
        </div>
      </div>
    </section>
    <section class="sh-health" aria-label="店铺健康">
      <div><span>接入店铺</span><strong>${fmtNum(shops.length)}</strong><em>${bound ? `${fmtNum(bound)} 家已分配独立浏览器` : "等待添加店铺"}</em></div>
      <div><span>在线店铺</span><strong>${fmtNum(online)}</strong><em>${online ? "可同步经营与发品" : "登录后才能采集"}</em></div>
      <div><span>自动轮询</span><strong>${fmtNum(pollOn)}</strong><em>${pollOn ? "后台静默拉起无头浏览器" : "尚未开启自动轮询"}</em></div>
      <div><span>采集暂停</span><strong>${fmtNum(pausedShops.length)}</strong><em>${pausedShops.length ? "先登录再刷新状态" : "暂无暂停"}</em></div>
    </section>
    ${shops.length ? `
      <div class="sh-board">
        ${shops.map(s => {
          const st = statusMeta(s.login_status);
          const cfg = s.publish_config || {};
          const poll = shopPoll(s);
          const pausedSources = Array.isArray(poll.paused_sources) ? poll.paused_sources : [];
          const pausedNeedsLogin = pausedSources.some(x => x.awaiting_login) || s.login_status !== "online";
          const autoPollOn = Boolean(poll.data?.enabled || poll.template?.enabled);
          const cat = categoryLabel(shopCategory(s)) || "未确认类目";
          const browser = s.cdp?.port ? `端口 ${s.cdp.port}` : "首次登录后分配";
          const checked = s.verified_at ? `核验 ${fmtTime(s.verified_at)}` : s.last_checked_at ? `检查 ${fmtTime(s.last_checked_at)}` : "尚未核验";
          return `
            <article class="ov-tpl-card sh-board-card">
              <div class="sh-board-head">
                <div class="sh-board-id">
                  <span class="ov-dot" style="background:${esc(cfg.accent_color || "#e58352")};width:10px;height:10px;"></span>
                  <div>
                    <strong class="ov-ellipsis">${esc(s.name)}</strong>
                    <small>${esc(s.login_username || "未登录")} · ${esc(checked)}</small>
                  </div>
                </div>
                <span class="ov-badge ${st.cls}">${esc(st.text)}</span>
              </div>

              ${pausedSources.length ? `
                <div class="matrix-alert sh-alert">
                  采集已暂停（${esc(pausedSources.map(x => sourceLabel(x.source)).join("/"))}）：${pausedNeedsLogin ? "请先点「浏览器登录」或「导入 Cookie」，再点「刷新状态」自动恢复" : "请点「刷新状态」自动恢复采集"}
                </div>
              ` : ""}

              <div class="sh-facts">
                <div><span>默认类目</span><b>${esc(cat)}</b></div>
                <div><span>不公开相册</span><b>${esc(albumText(cfg))}</b></div>
                <div><span>主图套版</span><b>${esc(cfg.template_shop || "未绑定")}</b></div>
                <div><span>独立浏览器</span><b>${esc(browser)}</b></div>
                <div><span>运费模板</span><b>${esc(cfg.freight_template || "未同步")}</b></div>
                <div><span>已盯竞品</span><b>${fmtNum(poll.competitors_count || 0)} 家</b></div>
              </div>

              <div class="shop-poll-strip">
                <div class="shop-poll-row">
                  <span>后台自动轮询 <b>1h 经营 · 3h 竞品 · 24h 运费</b></span>
                  <div class="shop-poll-ops">
                    <button type="button" class="ov-btn-secondary ov-btn-sm ${autoPollOn ? "is-poll-on" : ""}" data-shop-poll-all="${s.id}" data-enabled="${autoPollOn ? "1" : "0"}">${autoPollOn ? "自动中" : "开启"}</button>
                    <button type="button" class="ov-btn-secondary ov-btn-sm" data-shop-sync-data="${s.id}">立即同步</button>
                  </div>
                </div>
                <div class="shop-poll-meta">
                  <span>经营 ${poll.data?.enabled ? "1h" : "关"} · 模板 ${poll.template?.enabled ? "24h" : "关"} · 后台静默拉起无头浏览器</span>
                  ${poll.data?.last_error || poll.template?.last_error ? `<span class="is-warn">${esc(poll.data?.last_error || poll.template?.last_error)}</span>` : poll.template?.next_at || poll.data?.next_at ? `<span>下次 ${fmtTime(poll.template?.next_at || poll.data.next_at)}</span>` : ""}
                </div>
              </div>

              <div class="sh-board-ops">
                <button class="ov-btn-secondary ov-btn-sm" type="button" data-shop-cfg="${s.id}">发品模板</button>
                <button class="ov-btn-secondary ov-btn-sm" type="button" data-shop-login="${s.id}">浏览器登录</button>
                <button class="ov-btn-secondary ov-btn-sm" type="button" data-shop-ck="${s.id}">导入 Cookie</button>
                <button class="ov-btn-secondary ov-btn-sm" type="button" data-shop-check="${s.id}">刷新状态</button>
                <button class="ov-btn-secondary ov-btn-sm ov-btn-danger" type="button" data-shop-del="${s.id}">删</button>
              </div>
            </article>
          `;
        }).join("")}
      </div>
    ` : `<div class="ov-empty sh-empty"><strong>暂无 1688 店铺</strong><p>点右上角「+ 添加 1688 店铺」，支持扫码登录或粘贴 Cookie。</p><button type="button" class="ov-btn-primary" data-act="new-shop-modal">+ 添加 1688 店铺</button></div>`}
  `;
}

const OV_TR_METRICS = {
  uv: { label: "访客 UV", field: "series_uv", fmt: v => Math.round(v).toLocaleString("zh-CN") },
  gmv: { label: "成交 GMV", field: "series_gmv", fmt: v => "¥" + (v >= 1000 ? (v / 1000).toFixed(1) + "k" : Math.round(v)) },
  reveal: { label: "展现曝光", field: "series_reveal", fmt: v => v >= 1000 ? (v / 1000).toFixed(1) + "k" : String(Math.round(v)) },
  pv: { label: "浏览 PV", field: "series_pv", fmt: v => Math.round(v).toLocaleString("zh-CN") },
  orders: { label: "支付订单", field: "series_orders", fmt: v => String(Math.round(v)) },
  ctr: { label: "点击率 CTR", field: "series_ctr", fmt: v => Number(v).toFixed(1) + "%" }
};

function ovDeltaPill(v) {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return "";
  const n = Number(v);
  const cls = n > 0 ? "ok" : n < 0 ? "err" : "";
  return `<span class="ov-badge ${cls} ov-mono">${n > 0 ? "+" : ""}${n.toFixed(1)}%</span>`;
}

export function renderMultiShopTrafficSvg(ov, height = 195, metricKey = "uv") {
  const labels = ov?.labels || [];
  const shops = ov?.shops || [];
  if (!labels.length || !shops.length) return "";
  const mKey = OV_TR_METRICS[metricKey] ? metricKey : "uv";
  const meta = OV_TR_METRICS[mKey];
  const getSer = (s) => Array.isArray(s[meta.field]) ? s[meta.field] : (s.series || []);
  const flat = shops.flatMap(getSer);
  const max = Math.max(...flat, mKey === "ctr" ? 1 : 5) * 1.18;
  const min = 0;
  const span = Math.max(0.01, max - min);
  const W = 760, H = height, padL = 50, padR = 20, padT = 22, padB = 26;
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const xAt = (i, len) => padL + (len > 1 ? (i / (len - 1)) * plotW : plotW / 2);
  const yAt = (v) => padT + plotH - ((v - min) / span) * plotH;
  return `
    <svg viewBox="0 0 ${W} ${H}" style="width:100%;height:${height}px;overflow:visible;display:block;">
      <defs>
        <linearGradient id="ovTrAreaGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="${esc(shops[0]?.accent_color || "#e58352")}" stop-opacity="0.24"/>
          <stop offset="100%" stop-color="${esc(shops[0]?.accent_color || "#e58352")}" stop-opacity="0.01"/>
        </linearGradient>
      </defs>
      ${[0, 0.5, 1].map(r => {
        const v = min + r * span;
        const y = yAt(v).toFixed(1);
        return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="var(--border)" stroke-dasharray="${r === 0 ? "0" : "3 3"}"/><text x="${padL - 8}" y="${Number(y) + 3}" text-anchor="end" fill="var(--text-3)" font-size="10" font-family="monospace">${esc(meta.fmt(v))}</text>`;
      }).join("")}
      ${shops.slice(0, 6).map(s => {
        const ser = getSer(s);
        const pts = ser.map((v, i) => ({ x: xAt(i, ser.length), y: yAt(v), v, dt: labels[i] || "" }));
        const line = pts.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
        const area = pts.length && shops.length === 1 ? `${pts[0].x.toFixed(1)},${(padT + plotH).toFixed(1)} ${line} ${pts[pts.length - 1].x.toFixed(1)},${(padT + plotH).toFixed(1)}` : "";
        const showVals = shops.length === 1 && pts.length <= 10;
        return `
          ${area ? `<polygon points="${area}" fill="url(#ovTrAreaGrad)"/>` : ""}
          <polyline points="${line}" fill="none" stroke="${esc(s.accent_color || "#e58352")}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
          ${pts.map(p => `<g><circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="3.4" fill="var(--bg-surface-solid)" stroke="${esc(s.accent_color || "#e58352")}" stroke-width="2"><title>${esc(s.name)} ${esc(p.dt)} ${meta.label}: ${esc(meta.fmt(p.v))}</title></circle>${showVals ? `<text x="${p.x.toFixed(1)}" y="${(p.y - 8).toFixed(1)}" text-anchor="middle" fill="var(--text-2)" font-size="10" font-family="monospace">${esc(meta.fmt(p.v))}</text>` : ""}</g>`).join("")}
        `;
      }).join("")}
      ${labels.map((dt, i) => {
        const step = labels.length > 10 ? 5 : 1;
        if (i % step !== 0 && i !== labels.length - 1) return "";
        const x = xAt(i, labels.length);
        return `<text x="${x.toFixed(1)}" y="${H - 4}" text-anchor="middle" fill="var(--text-3)" font-size="10" font-family="monospace">${esc(dt.slice(5))}</text>`;
      }).join("")}
    </svg>
    <div class="ov-row wrap" style="gap:12px;font-size:11.5px;color:var(--text-2);margin-top:4px;">
      ${shops.slice(0, 6).map(s => `<span class="ov-row" style="gap:5px;"><span class="ov-dot" style="background:${esc(s.accent_color || "#e58352")};"></span>${esc(s.name)} · UV ${fmtNum(s.uv)} · GMV ¥${fmtNum(s.gmv)}</span>`).join("")}
    </div>
  `;
}

export function renderTrafficView() {
  const ov = store.trafficOverview || {
    days: store.trafficDays,
    labels: [],
    summary: { reveal_cnt: 0, uv: 0, pv: 0, ctr: 0, pay_rate: 0, inquiry_count: 0, order_count: 0, gmv: 0, avg_order_value: 0, low_ctr_count: 0 },
    shops: [],
    items: [],
    flow_sources: [],
    search_keywords: [],
    anomalies: [],
    competitor_calendar: [],
    competitor_offers: []
  };
  const sum = ov.summary || {};
  const peer = ov.peer_benchmark || {};
  const shops = ov.shops || [];
  const rawItems = ov.items || [];
  const filteredItems = rawItems.filter(it => {
    if (store.trafficFilter === "paid") return Number(it.pay_amt || 0) > 0 || Number(it.pay_count || 0) > 0;
    if (store.trafficFilter === "low_ctr") return it.reveal_cnt >= 20 && it.ctr > 0 && it.ctr < 5;
    if (store.trafficFilter === "rising") return it.uv_delta_pct !== null && it.uv_delta_pct > 0;
    return true;
  });
  const items = [...filteredItems].sort((a, b) => {
    if (store.trafficSort === "pay_amt") return (b.pay_amt - a.pay_amt) || (b.pay_count - a.pay_count);
    if (store.trafficSort === "reveal_cnt") return (b.reveal_cnt - a.reveal_cnt) || (b.uv - a.uv);
    if (store.trafficSort === "ctr_asc") return (a.ctr || 999) - (b.ctr || 999);
    return (b.uv - a.uv) || (b.pay_amt - a.pay_amt);
  });

  const lt = ov.live_today;
  const ly = ov.live_yesterday;
  const rank = ov.shop_rank;
  const flowSources = ov.flow_sources || [];
  const keywords = ov.search_keywords || [];
  const paidCount = rawItems.filter(it => Number(it.pay_amt || 0) > 0 || Number(it.pay_count || 0) > 0).length;
  const lowCtrCount = rawItems.filter(it => it.reveal_cnt >= 20 && it.ctr > 0 && it.ctr < 5).length;
  const risingCount = rawItems.filter(it => it.uv_delta_pct !== null && it.uv_delta_pct > 0).length;
  const compCal = ov.competitor_calendar || [];
  const totalNew = compCal.reduce((a, c) => a + Number(c.count || 0), 0);

  return `
    ${pageHead("07", "TRAFFIC", "流量明细", `近 ${store.trafficDays} 日展现、访客和成交。可按店铺筛选后同步生意参谋。`)}
    ${lt ? `
      <section class="ov-live-bar">
        <div class="ov-row wrap" style="gap:16px;">
          <span class="ov-row" style="gap:6px;font-weight:700;color:var(--ok);"><span class="ov-dot ok"></span>生意参谋 · 今日实时</span>
          <span class="ov-live-kv">访客 <b>${fmtNum(lt.uv)}</b>${ly ? `<small>昨 ${fmtNum(ly.uv)}</small>` : ""}</span>
          <span class="ov-live-kv">浏览 <b>${fmtNum(lt.pv)}</b>${ly ? `<small>昨 ${fmtNum(ly.pv)}</small>` : ""}</span>
          <span class="ov-live-kv">订单 <b>${fmtNum(lt.orders)}</b>${ly ? `<small>昨 ${fmtNum(ly.orders)}</small>` : ""}</span>
          <span class="ov-live-kv">成交 <b style="color:var(--accent-copper);">¥${fmtNum(lt.gmv)}</b>${ly ? `<small>昨 ¥${fmtNum(ly.gmv)}</small>` : ""}</span>
        </div>
        <div class="ov-row" style="gap:8px;">
          ${rank ? `<span class="ov-badge ac">${esc(rank.cate2 || rank.cate1)} · 第 ${rank.rank} 名</span>` : ""}
        </div>
      </section>
    ` : ""}

    ${(ov.anomalies || []).length ? `
      <section class="ov-row wrap" style="gap:8px;">
        ${ov.anomalies.map(a => `<span class="ov-badge warn" style="padding:5px 10px;font-size:12px;">⚠ ${esc(a.message)}</span>`).join("")}
      </section>
    ` : ""}

    <section class="ov-grid ov-g3">
      <div class="ov-kpi">
        <div class="ov-kpi-top"><span>展现曝光 (${store.trafficDays}日)</span>${ovDeltaPill(sum.reveal_delta_pct)}</div>
        <div class="ov-kpi-val">${fmtNum(sum.reveal_cnt || 0)}</div>
        <div class="ov-kpi-sub"><span>${peer.reveal_cnt ? `同行均值 ${fmtNum(peer.reveal_cnt.peer)}` : "自然 + 搜索展现"}</span></div>
      </div>
      <div class="ov-kpi">
        <div class="ov-kpi-top"><span>访客 UV</span>${ovDeltaPill(sum.uv_delta_pct ?? peer.uv?.delta_pct)}</div>
        <div class="ov-kpi-val">${fmtNum(sum.uv || 0)}</div>
        <div class="ov-kpi-sub"><span>${peer.uv ? `同行均值 ${fmtNum(peer.uv.peer)}` : `总浏览 ${fmtNum(sum.pv || 0)}`}</span></div>
      </div>
      <div class="ov-kpi">
        <div class="ov-kpi-top"><span>浏览量 PV</span><span class="ov-badge">人均 ${Number(sum.avg_pvs || 0).toFixed(2)} 页</span></div>
        <div class="ov-kpi-val">${fmtNum(sum.pv || 0)}</div>
        <div class="ov-kpi-sub"><span>有效页面访问深度</span></div>
      </div>
      <div class="ov-kpi">
        <div class="ov-kpi-top"><span>点击率 CTR</span>${peer.click_rate ? `<span class="ov-badge ${sum.ctr >= peer.click_rate.peer ? "ok" : "warn"}">${sum.ctr >= peer.click_rate.peer ? "优于同行" : "低于同行"}</span>` : ""}</div>
        <div class="ov-kpi-val" style="color:${sum.ctr > 0 && sum.ctr < 3 ? "var(--warn)" : "var(--ok)"};">${Number(sum.ctr || 0).toFixed(2)}%</div>
        <div class="ov-kpi-sub"><span>${peer.click_rate ? `同行同层均值 ${peer.click_rate.peer}%` : "点击 / 展现"}</span></div>
      </div>
      <div class="ov-kpi">
        <div class="ov-kpi-top"><span>支付订单 / 买家</span>${ovDeltaPill(sum.orders_delta_pct)}</div>
        <div class="ov-kpi-val">${fmtNum(sum.order_count || 0)} <span style="font-size:13px;color:var(--text-3);font-weight:500;">/ ${fmtNum(sum.inquiry_count || 0)}</span></div>
        <div class="ov-kpi-sub"><span>支付转化 ${Number(sum.pay_rate || 0).toFixed(2)}%${peer.pay_rate ? ` · 同行 ${peer.pay_rate.peer}%` : ""}</span></div>
      </div>
      <div class="ov-kpi">
        <div class="ov-kpi-top"><span>成交 GMV</span>${ovDeltaPill(sum.gmv_delta_pct)}</div>
        <div class="ov-kpi-val" style="color:var(--accent-copper);">¥${fmtNum(sum.gmv || 0)}</div>
        <div class="ov-kpi-sub"><span>客单 / 笔均 ¥${fmtNum(Math.round(sum.avg_order_value || 0))}${peer.pay_amt ? ` · 同行 ¥${fmtNum(peer.pay_amt.peer)}` : ""}</span></div>
      </div>
    </section>

    <section class="ov-card">
      <div class="ov-toolbar">
        <div class="ov-row wrap">
          <div class="ov-seg">
            ${Object.entries(OV_TR_METRICS).map(([k, cfg]) => `
              <button type="button" class="${store.trafficMetric === k ? "active" : ""}" data-tr-metric="${k}">${cfg.label}</button>
            `).join("")}
          </div>
          <div class="ov-seg">
            <button type="button" class="${store.trafficDays === 7 ? "active" : ""}" data-tr-days="7">近 7 天</button>
            <button type="button" class="${store.trafficDays === 30 ? "active" : ""}" data-tr-days="30">近 30 天</button>
          </div>
          <select id="ovTrafficShopSelect" class="ov-select">
            <option value="all">全部店铺 (${store.shops.length})</option>
            ${store.shops.map(s => `<option value="${s.id}" ${String(store.trafficShopScope) === String(s.id) ? "selected" : ""}>${esc(s.name)}</option>`).join("")}
          </select>
        </div>
        <div class="ov-row wrap">
          <button class="ov-btn-secondary ov-btn-sm" type="button" data-act="open-traffic-ingest">+ 手工录入</button>
          <button class="ov-btn-primary ov-btn-sm" type="button" data-sync-traffic="${esc(store.trafficShopScope)}" ${store.trafficSyncing ? "disabled" : ""}>${store.trafficSyncing ? "同步中…" : "同步流量"}</button>
        </div>
      </div>

      ${renderMultiShopTrafficSvg(ov, 195, store.trafficMetric)}

      ${shops.length > 1 ? `
        <div class="ov-table-wrap">
          <table class="ov-table">
            <thead><tr><th>店铺</th><th>展现</th><th>UV / 环比</th><th>PV</th><th>CTR</th><th>支付订单</th><th>支付转化</th><th>GMV</th></tr></thead>
            <tbody>
              ${shops.map(s => `
                <tr>
                  <td><div class="ov-row"><span class="ov-dot" style="background:${esc(s.accent_color || "#e58352")};"></span><strong>${esc(s.name)}</strong></div></td>
                  <td class="ov-mono">${fmtNum(s.reveal_cnt || 0)}</td>
                  <td class="ov-mono"><b>${fmtNum(s.uv)}</b> ${ovDeltaPill(s.uv_delta_pct)}</td>
                  <td class="ov-mono">${fmtNum(s.pv || 0)}</td>
                  <td class="ov-mono" style="color:${s.ctr > 0 && s.ctr < 3 ? "var(--warn)" : "var(--ok)"};">${s.ctr}%</td>
                  <td class="ov-mono">${fmtNum(s.order_count || 0)}</td>
                  <td class="ov-mono">${Number(s.pay_rate || 0).toFixed(2)}%</td>
                  <td class="ov-mono" style="color:var(--accent-copper);font-weight:700;">¥${fmtNum(s.gmv)}</td>
                </tr>
              `).join("")}
            </tbody>
          </table>
        </div>
      ` : ""}
    </section>

    <section class="ov-grid ov-g2">
      <div class="ov-card">
        <div class="ov-card-head">
          <div><h2 class="ov-card-title">流量来源渠道构成</h2></div>
        </div>
        ${flowSources.length ? `
          <div class="ov-list" style="gap:10px;">
            ${flowSources.map(f => `
              <div>
                <div class="ov-row between" style="font-size:12px;margin-bottom:4px;">
                  <span style="font-weight:600;">${esc(f.name)} <small style="color:var(--text-3);font-weight:400;">${esc(f.parent)}</small></span>
                  <span class="ov-mono"><b>${fmtNum(f.uv)}</b> UV (${f.share_pct}%) ${ovDeltaPill(f.delta_pct)}</span>
                </div>
                <div class="ov-prog"><span style="width:${Math.max(4, Math.min(100, f.share_pct))}%"></span></div>
              </div>
            `).join("")}
          </div>
        ` : '<div class="ov-empty">同步生意参谋后自动加载流量渠道</div>'}
      </div>

      <div class="ov-card">
        <div class="ov-card-head">
          <div><h2 class="ov-card-title">进店热搜关键词 Top</h2></div>
        </div>
        ${keywords.length ? `
          <div class="ov-table-wrap">
            <table class="ov-table">
              <thead><tr><th>搜索关键词</th><th style="text-align:right;">展现</th><th style="text-align:right;">访客</th><th style="text-align:right;">点击率</th></tr></thead>
              <tbody>
                ${keywords.slice(0, 8).map(k => `
                  <tr>
                    <td style="font-weight:550;">${esc(k.keyword)}</td>
                    <td class="ov-mono" style="text-align:right;">${fmtNum(k.reveal_cnt)}</td>
                    <td class="ov-mono" style="text-align:right;"><b>${fmtNum(k.uv)}</b></td>
                    <td class="ov-mono" style="text-align:right;color:${k.ctr >= 8 ? "var(--ok)" : "var(--text-2)"};">${k.ctr}%</td>
                  </tr>
                `).join("")}
              </tbody>
            </table>
          </div>
        ` : '<div class="ov-empty">同步生意参谋后自动加载进店热搜词</div>'}
      </div>
    </section>

    <section class="ov-card">
      <div class="ov-toolbar">
        <div class="ov-row wrap">
          <h2 class="ov-card-title" style="margin-right:8px;">单品流量与成交明细</h2>
          <div class="ov-seg">
            <button type="button" class="${store.trafficFilter === "all" ? "active" : ""}" data-tr-filter="all">全部 (${rawItems.length})</button>
            <button type="button" class="${store.trafficFilter === "paid" ? "active" : ""}" data-tr-filter="paid">有成交 (${paidCount})</button>
            <button type="button" class="${store.trafficFilter === "low_ctr" ? "active" : ""}" data-tr-filter="low_ctr">低点击 (${lowCtrCount})</button>
            <button type="button" class="${store.trafficFilter === "rising" ? "active" : ""}" data-tr-filter="rising">访客上涨 (${risingCount})</button>
          </div>
        </div>
        <div class="ov-seg">
          ${[["uv", "访客↓"], ["pay_amt", "成交额↓"], ["reveal_cnt", "展现↓"], ["ctr_asc", "点击率↑"]].map(([k, lbl]) => `
            <button type="button" class="${store.trafficSort === k ? "active" : ""}" data-tr-sort="${k}">${lbl}</button>
          `).join("")}
        </div>
      </div>

      ${items.length ? `
        <div class="ov-table-wrap">
          <table class="ov-table">
            <thead>
              <tr>
                <th>商品（点击打开 1688 原品）</th>
                <th style="text-align:right;">展现</th>
                <th style="text-align:right;">访客 / 环比</th>
                <th style="text-align:right;">点击率 CTR</th>
                <th style="text-align:right;">支付转化</th>
                <th style="text-align:right;">成交件数</th>
                <th style="text-align:right;">成交额</th>
              </tr>
            </thead>
            <tbody>
              ${items.map(it => {
                const img = safeUrl(it.image_url);
                const href = safeUrl(it.detail_url || (it.offer_id ? `https://detail.1688.com/offer/${it.offer_id}.html` : ""));
                const isLow = it.reveal_cnt >= 20 && it.ctr > 0 && it.ctr < 5;
                return `
                  <tr>
                    <td>
                      <div class="ov-row" style="min-width:220px;max-width:360px;">
                        <div class="ov-thumb">${img ? `<img src="${esc(img)}" alt="" loading="lazy">` : ""}</div>
                        <div style="min-width:0;">
                          ${href
                            ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer" class="ov-ellipsis" style="display:block;font-weight:600;color:var(--text-1);text-decoration:none;" title="${esc(it.title)}">${esc(it.title)}</a>`
                            : `<div class="ov-ellipsis" style="font-weight:600;" title="${esc(it.title)}">${esc(it.title)}</div>`}
                          <div style="font-size:11px;color:var(--text-3);">${esc(it.shop_name)} · ID ${esc(it.offer_id)}</div>
                        </div>
                      </div>
                    </td>
                    <td class="ov-mono" style="text-align:right;color:var(--text-2);">${fmtNum(it.reveal_cnt || 0)}</td>
                    <td class="ov-mono" style="text-align:right;"><b>${fmtNum(it.uv)}</b> ${ovDeltaPill(it.uv_delta_pct)}</td>
                    <td class="ov-mono" style="text-align:right;font-weight:700;color:${isLow ? "var(--warn)" : "var(--ok)"};">${Number(it.ctr || 0).toFixed(2)}%</td>
                    <td class="ov-mono" style="text-align:right;">${it.pay_rate > 0 ? `${Number(it.pay_rate).toFixed(2)}%` : "—"}</td>
                    <td class="ov-mono" style="text-align:right;">${fmtNum(it.pay_count || 0)}</td>
                    <td class="ov-mono" style="text-align:right;font-weight:700;color:${it.pay_amt > 0 ? "var(--accent-copper)" : "var(--text-3)"};">${it.pay_amt > 0 ? `¥${fmtNum(it.pay_amt)}` : "—"}</td>
                  </tr>
                `;
              }).join("")}
            </tbody>
          </table>
        </div>
      ` : '<div class="ov-empty">当前筛选条件下暂无单品数据，点击右上角「同步流量」拉取生意参谋明细</div>'}
    </section>
  `;
}

export function renderShopModal(mode, shop = null) {
  if (mode === "cdp" && shop) {
    const c = shop.cdp || {ip:"127.0.0.1",port:9221+shop.id%5000,language:"zh-CN",width:1366,height:900};
    return `
      <div class="ov-row between"><h2 class="ov-card-title">cdp-${shop.id} · ${esc(shop.name)}</h2><button class="ov-btn-secondary" data-close-modal="1">关闭</button></div>
      <p>独立资料目录 · tenant_${shop.tenant_id}/cdp/${shop.id}/profile</p>
      <p>${shop.cdp ? "修改前请关闭该实例。" : "首次保存会切换到独立的 Chrome 目录，需要重新登录。"}仅限本机使用，保存后不会弹出浏览器。</p>
      <form id="ovShopCdpForm" data-shop-id="${shop.id}" class="ov-grid">
        <label class="ov-field">本机回环 IP<input class="ov-input" name="ip" value="${esc(c.ip)}" required></label>
        <label class="ov-field">CDP 端口<input class="ov-input" type="number" min="1024" max="65535" name="port" value="${esc(c.port)}" required></label>
        <label class="ov-field">浏览器语言<select class="ov-select" name="language">${["zh-CN","zh-TW","en-US","ja-JP"].map(l=>`<option ${l===c.language?"selected":""}>${l}</option>`).join("")}</select></label>
        <label class="ov-field">窗口宽度<input class="ov-input" name="width" type="number" min="800" max="3840" value="${esc(c.width)}" required></label>
        <label class="ov-field">窗口高度<input class="ov-input" name="height" type="number" min="600" max="2160" value="${esc(c.height)}" required></label>
        <button class="ov-btn-primary" type="submit">保存浏览器设置</button>
      </form>`;
  }
  if (mode === "new") {
    return `
      <div class="ov-row between"><h2 class="ov-card-title">连接 1688 店铺</h2><button class="ov-btn-secondary ov-btn-sm" type="button" data-close-modal="1">关闭</button></div>
      <form id="ovNewShopForm" class="ov-list">
        <div class="ov-field"><label>店铺备注名（可选）</label><input class="ov-input" name="name" placeholder="留空自动命名，如：1688 店铺 1" maxlength="60"></div>
        <div class="ov-field"><label>粘贴 1688 Cookie（选填：留空则浏览器登录）</label><textarea class="ov-textarea" name="cookies" autocomplete="off" spellcheck="false" rows="4" placeholder="粘贴 Cookie Header 或 JSON 数组；若打算扫码登录可直接留空并点下方「浏览器登录」"></textarea></div>
        <div class="ov-row" style="justify-content:flex-end;">
          <button class="ov-btn-secondary" type="button" data-close-modal="1">取消</button>
          <button class="ov-btn-secondary" type="submit" data-connect-action="cookie">Cookie 登录</button>
          <button class="ov-btn-primary" type="submit" data-connect-action="browser">浏览器登录</button>
        </div>
      </form>
    `;
  }
  if (mode === "ck" && shop) {
    return `
      <div class="ov-row between"><h2 class="ov-card-title">导入 Cookie · ${esc(shop.name)}</h2><button class="ov-btn-secondary ov-btn-sm" type="button" data-close-modal="1">关闭</button></div>
      ${shop.cdp ? `<button class="ov-btn-secondary" type="button" data-shop-reset="${shop.id}">清除本店 Cookie</button>` : ""}
      <form id="ovShopCkForm" class="ov-list" data-shop-id="${shop.id}">
        <div class="ov-field"><label>Cookie Header 或 JSON 数组</label><textarea class="ov-textarea" name="cookies" autocomplete="off" spellcheck="false" rows="5" placeholder="粘贴 1688 Cookie..." required></textarea></div>
        <div class="ov-row" style="justify-content:flex-end;">
          <button class="ov-btn-primary" type="submit">导入并验态</button>
        </div>
      </form>
    `;
  }
  if (mode === "cfg" && shop) {
    const cfg = shop.publish_config || {};
    const tShops = ["", "恒光", "夜兰", "芙宁娜1", "晴光", "正樾"];
    const albums = Array.isArray(shop.polling?.albums) ? shop.polling.albums : [];
    const curAlbum = String(cfg.album_name || "").trim();
    const albumIsDefault = !curAlbum || curAlbum === "默认相册";
    return `
      <div class="ov-row between"><h2 class="ov-card-title">发品模板与相册 · ${esc(shop.name)}</h2><button class="ov-btn-secondary ov-btn-sm" type="button" data-close-modal="1">关闭</button></div>
      <form id="ovShopCfgForm" class="ov-list" data-shop-id="${shop.id}">
        <div class="ov-form-grid">
          <div class="ov-field"><label>主图套版店</label><select class="ov-select" name="template_shop">${tShops.map(t => `<option value="${esc(t)}" ${cfg.template_shop === t ? "selected" : ""}>${t || "不绑定"}</option>`).join("")}</select></div>
          <div class="ov-field"><label for="ovCatSelect">默认类目</label>
            <select id="ovCatSelect" class="ov-select">${categoryOptions(shopCategory(shop))}</select>
            <input type="hidden" name="default_cat_id" value="${esc(shopCategory(shop))}"></div>
          <div class="ov-field full"><label>不公开相册（新版 1688 草稿必填，不能用默认相册）</label>
            ${albums.length ? `<select class="ov-select" name="album_name">
              ${albumIsDefault ? `<option value="默认相册" selected>默认相册（请改为下方不公开相册）</option>` : ""}
              ${!albumIsDefault && !albums.some(a => a.name === curAlbum) ? `<option value="${esc(curAlbum)}" selected>${esc(curAlbum)}（当前）</option>` : ""}
              ${albums.map(a => `<option value="${esc(a.name)}" ${a.name === curAlbum ? "selected" : ""} ${a.full ? "disabled" : ""}>${esc(a.name)}${a.used != null && a.capacity != null ? ` · 余 ${Math.max(0, a.capacity - a.used)}/${a.capacity}` : ""}${a.full ? " · 已满" : ""}</option>`).join("")}
            </select>` : `<input class="ov-input" name="album_name" value="${esc(curAlbum)}" placeholder="填图片管家「不公开」分组下的相册名（点卡片「模板底座 · 同步」可自动拉取）">`}
          </div>
          <div class="ov-field full"><label>发货地址</label><input class="ov-input" name="send_address" value="${esc(cfg.send_address || "")}" placeholder="同步模板底座后自动带出"></div>
          <div class="ov-field"><label>运费模板</label><input class="ov-input" name="freight_template" value="${esc(cfg.freight_template || "")}"></div>
          <div class="ov-field"><label>店铺自定义分类</label><input class="ov-input" name="user_category" value="${esc(cfg.user_category || "")}"></div>
        </div>
        <div class="ov-row" style="justify-content:flex-end;"><button class="ov-btn-primary" type="submit">保存配置</button></div>
      </form>
    `;
  }
  if (mode === "traffic_ingest") {
    return `
      <div class="ov-row between"><h2 class="ov-card-title">录入 1688 店铺流量快照</h2><button class="ov-btn-secondary ov-btn-sm" type="button" data-close-modal="1">关闭</button></div>
      <form id="ovTrafficIngestForm" class="ov-list">
        <div class="ov-form-grid">
          <div class="ov-field"><label>目标店铺</label><select class="ov-select" name="shop_id" required>${store.shops.map(s => `<option value="${s.id}">${esc(s.name)}</option>`).join("")}</select></div>
          <div class="ov-field"><label>统计日期</label><input class="ov-input" type="date" name="stat_date" value="${new Date().toISOString().slice(0, 10)}" required></div>
          <div class="ov-field"><label>访客 UV</label><input class="ov-input" type="number" min="0" name="uv" required></div>
          <div class="ov-field"><label>点击率 CTR (%)</label><input class="ov-input" type="number" min="0" max="100" step="0.01" name="ctr" value="0"></div>
          <div class="ov-field"><label>询盘 / 加购</label><input class="ov-input" type="number" min="0" name="inquiry_count" value="0"></div>
          <div class="ov-field"><label>成交 GMV (¥)</label><input class="ov-input" type="number" min="0" step="0.01" name="gmv" value="0"></div>
        </div>
        <div class="ov-row" style="justify-content:flex-end;"><button class="ov-btn-primary" type="submit">保存快照</button></div>
      </form>
    `;
  }
  return "";
}

export function renderShopDelivery({counts, items, shops}) {
  const summary = shops.map(s => {
    const name = items.find(t => t.shop_id === s.shop_id)?.shop_name;
    return `<div>${esc(name)} · 已核实在售 ${s.verified} · 保留草稿 ${s.drafts}</div>`;
  }).join("");
  return `<div class="ov-row between"><h2>分店交付单</h2><button class="ov-btn-secondary" data-close-drawer>关闭</button></div>
    <p>共 ${counts.total} 行 · 已核实在售 ${counts.verified} · 保留草稿 ${counts.drafts}</p>
    <div class="matrix-meta">${summary}</div>
    <div class="matrix-summary matrix-delivery">${items.map(t => {
      const approval = t.matrix?.approval;
      const evidence = t.draft_check;
      const reason = [...(evidence?.missing || []), ...(evidence?.differences || []).map(d =>
        `${d.field} · 预期 ${d.expected} · 平台 ${d.actual}`)];
      const link = t.verified ? t.url : t.draft_url;
      return `<article><strong>${esc(t.shop_name)} · ${esc(t.cargo_number || t.product_platform_id)} · v${t.product_version || "—"}</strong>
        <div>${esc(t.product_name)}</div>
        <div>${t.stage === "draft_verified" ? "草稿已核验" : taskBadge(t.status)}
          ${link ? `<a href="${esc(link)}" target="_blank" rel="noopener noreferrer">${t.verified ? "查看在售商品" : "打开草稿"}</a>` : ""}</div>
        <div>草稿号 ${esc(t.draft_id || t.source_draft_id || "—")} · 商品号 ${esc(t.offer_id || "—")}</div>
        ${approval ? `<div>审批人 #${approval.user} · ${fmtTime(approval.at)}</div>` : ""}
        ${t.error_message ? `<p class="matrix-alert">${esc(t.error_message)}</p>` : ""}
        ${reason.map(r => `<div class="matrix-alert">${esc(r)}</div>`).join("")}
        <div class="matrix-meta">${esc(t.task_id)} · ${fmtTime(t.updated_at)}</div>
      </article>`;
    }).join("")}</div>`;
}
