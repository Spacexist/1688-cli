import { esc, fmtNum, fmtTime, store } from "./store.js";
import { pageHead } from "./page-head.js";

const state = store.seller;
const icon = path => `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`;
const arrow = icon("M5 12h14m-6-6 6 6-6 6");
const box = icon("M3 7l9-5 9 5v10l-9 5-9-5ZM3 7l9 5 9-5M12 12v10M7 5l9 5");
const clock = icon("M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM12 6v6l4 2");
const truck = icon("M2 17V5h12v12H8m-6 0h2m10-9h4l4 5v4h-2m-4 0h-2M8 17a2 2 0 1 0-4 0 2 2 0 0 0 4 0Zm12 0a2 2 0 1 0-4 0 2 2 0 0 0 4 0Z");
const back = icon("M4 11a8 8 0 1 1 2 7M4 5v6h6");
const cash = icon("M4 4h14v4M3 6v12q0 2 2 2h16V8H5q-4-2 0-4M21 12h-5v4h5");
const num = value => value == null ? "—" : fmtNum(value);
const money = value => value == null ? "—" : "¥" + value.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const date = at => at ? esc(new Date(at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })) : "尚未同步";
const action = (name, value = "") => `type="button" data-seller-action="${name}" data-value="${esc(value)}"`;

function field(summary, key) {
  const x = summary?.groups[key];
  return num(x?.value) + (x && x.at !== summary.synced_at ? `<small class="sl-old">上次 · ${fmtTime(x.at)}</small>` : "");
}

export function sellerReminders() {
  if (!store.shops.length) return "";
  return `<section class="ov-card sl-remind">
    <div class="ov-card-head"><h2 class="ov-card-title">店铺待办</h2><button class="ov-btn-soft" data-go-nav="seller">卖家工作台 ${arrow}</button></div>
    ${store.shops.map(shop => {
      const s = state.summaries.find(x => x.shop_id === shop.id);
      return `<button class="sl-reminder" ${action("open",shop.id)}><b>${esc(shop.name)}</b>
      ${s ? `<span>待发货 <strong>${field(s,"shipping")}</strong></span><span>即将超时 <strong>${field(s,"urgent")}</strong></span><span>退货退款中 <strong>${field(s,"refunds")}</strong></span>
      <small>${s.source === "archive" ? "归档" : "更新"} · ${fmtTime(s.synced_at)}</small>` : `<small>${state.summaryError ? "暂时无法读取" : "查看并同步"}</small>`}${arrow}</button>`;
    }).join("")}
  </section>`;
}

function orderStrip(s) {
  return `<section class="sl-orders" aria-label="订单待办">
    ${[
      ["shipping","待发货",truck,"urged","催发货"],
      ["urgent","即将超时",clock,null,"含在待发货中"],
      ["unpaid","待付款",cash,"receiving","待收货"],
      ["refunds","退货退款中",back,null,"含等待买家处理"]
    ].map(([key,label,svg,sub,desc]) => `<div class="sl-order">
      <span class="sl-icon">${svg}</span><div>${label}<b>${field(s,key)}</b><small>${desc} ${sub ? field(s,sub) : ""}</small></div>
    </div>`).join("")}
    </section>`;
}

function chart(pair, label) {
  const now = pair?.current || [], prev = pair?.yesterday || [];
  const peak = Math.max(...now, ...prev, 1);
  const x = i => 8 + i * 584 / 23;
  const y = v => 103 - 93 * v / peak;
  function line(data, cls) {
    if (!data.length) return "";
    const d = data.map((v,i) => v == null ? "" : `${data[i-1] == null ? "M":"L"}${x(i)} ${y(v)}`).join(" ");
    return `<path class="${cls}" d="${d}" fill="none" vector-effect="non-scaling-stroke"/>`;
  }
  const end = now.length-1;
  const format = state.metric === "gmv" ? money : num;
  const readings = Array.from({length:24},(_,h) =>
    String(h).padStart(2,"0") + ":00　当日 " + format(now[h]) + "　前一日 " + format(prev[h]));
  const initial = Math.max(0,end);
  return `<div class="sl-plot" style="--hour:${initial}">
    <output class="sl-readout">${readings[initial]}</output>
    <div class="sl-graph">
    <input type="range" min="0" max="23" step="1" value="${initial}" aria-label="查看每小时累计${label}" aria-valuetext="${readings[initial]}" data-readings="${esc(JSON.stringify(readings))}">
    <svg viewBox="0 0 600 112" preserveAspectRatio="none" role="img" aria-label="${label}分时累计，当日和前一日">
      <path d="M8 10H592M8 41H592M8 72H592M8 103H592" stroke="var(--border)" stroke-dasharray="3 4"/>
      ${line(prev,"sl-previous")}${line(now,"sl-current")}
      ${now[end] == null ? "" : `<circle cx="${x(end)}" cy="${y(now[end])}" r="4" fill="var(--accent-copper)"/>`}
    </svg></div>
    <div class="sl-axis">${["00","06","12","18","23"].map(h => `<span>${h}:00</span>`).join("")}</div></div>`;
}

function trends(s) {
  const {day,hour} = s.groups;
  const labels = { uv: "访客", gmv: "成交额", pv: "浏览", orders: "订单" };
  const key = state.metric;
  const info = day?.value[key];
  const format = key === "gmv" ? money : num;
  return `<section class="ov-card sl-trends">
    <div class="ov-card-head"><h2 class="ov-card-title">分时走势</h2>
      <div class="ov-seg">${Object.entries(labels).map(([k,label]) => `<button ${action("metric",k)} aria-pressed="${key===k}" class="${key===k?"active":""}">${label}</button>`).join("")}</div>
    </div>
    <div class="sl-legend"><span>当日累计 <b>${format(info?.current)}</b></span><span>前一日全天 <b>${format(info?.yesterday)}</b></span></div>
    ${day && day.at !== s.synced_at ? `<small>日统计 · ${date(day.at)}</small>` : ""}
    ${hour?.value[key] ? chart(hour.value[key],labels[key]) : '<div class="ov-empty">未获得分时数据</div>'}
    ${hour && hour.at !== day?.at ? `<small>小时统计 · ${date(hour.at)}</small>` : ""}
  </section>`;
}

function assortment(s) {
  return `<section class="ov-card sl-assort">
    <div class="ov-card-head"><h2 class="ov-card-title">店铺商品</h2><small>平台筛选总数</small></div>
    <div class="sl-pairs">${[["all","全部商品"],["valid","上架中"],["sold_out","售罄"],["expired","未上架"],["auditing","审核中"]]
      .map(([key,label])=>`<div><span>${label}</span><strong>${field(s,key)}</strong></div>`).join("")}</div>
    <small>各项可能重叠 · 已收录 ${num(s.coverage)} 款</small>
  </section>`;
}

function ads(s) {
  const industry = s.groups.industry?.value;
  return `<details class="ov-card sl-ads"><summary>推广概况 <span>预警 ${field(s,"warnings")} · 异常计划 ${field(s,"campaigns")}</span></summary>
    <div class="sl-ad-body"><div>可用现金余额 <b>${field(s,"cash")}</b></div><div>前一日现金消耗 <b>${field(s,"cash_cost")}</b></div>
    ${industry ? `<div>${esc(industry.name)} · ${esc(industry.date)}　店铺流量 ${num(industry.shop)} / 类目流量 ${num(industry.category)}</div>` : ""}
    </div><small>金额为平台接口原值，单位待核实。仅供查看。${s.groups.industry && s.groups.industry.at !== s.synced_at ? " 类目数据更新于 " + date(s.groups.industry.at) : ""}</small></details>`;
}

function diagnostic(row) {
  if (row.stock === 0 || row.low_stock) return ["warn",row.stock === 0 ? "库存为零" : "低库存"];
  if (row.metrics?.exposure === 0) return ["iris","零曝光"];
  if (row.metrics?.exposure > 0 && row.metrics.gmv === 0) return ["warn","有曝光未成交"];
  if (row.metrics?.gmv > 0) return ["ok","有成交"];
  return ["","暂无诊断"];
}

function productRows(items, s) {
  return items.map(row => {
    const m = row.metrics;
    const [tone,reason] = diagnostic(row);
    const old = row.updated_at !== s.synced_at || (m && m.at !== s.synced_at) || (row.tasks && row.tasks.at !== s.synced_at);
    return `<button class="sl-row" ${action("detail",row.offer_id)}>
      <span class="sl-title"><span>${esc(row.title)}</span><small>${esc(row.status)} · ${esc(row.offer_id)} ${old ? " · 历史记录" : ""}</small></span>
      <span data-label="库存">${num(row.stock)}</span><span data-label="7天搜索曝光">${num(m?.exposure)}</span>
      <span data-label="30天成交额">${money(m?.gmv)}</span>
      <span class="sl-tag ${tone}">${reason}</span><span class="sl-link">查看 ${arrow}</span></button>`;
  }).join("");
}

function catalog(s) {
  const {filter,query,list,error,loading} = state;
  const page = list?.page || 1;
  const pages = list ? Math.ceil(list.total / list.limit) : 0;
  const filters = [["all","全部"],["stock","库存预警"],["unseen","零曝光"],["unconverted","有曝光未成交"],["suggestions","平台建议"]];
  return `<section class="ov-card sl-catalog" aria-busy="${loading}">
    <div class="ov-card-head"><h2 class="ov-card-title">单品诊断　<small>${list ? num(list.total)+" 款" : ""}</small></h2>
      <form data-seller-search><input class="ov-input" type="search" placeholder="商品名或商品 ID" aria-label="在收录商品中搜索" maxlength="100" name="query" value="${esc(query)}"><button class="ov-btn-secondary">搜索</button></form></div>
    <div class="sl-filters">${filters.map(([value,label])=>`<button ${action("filter",value)} aria-pressed="${value===filter}">${label}</button>`).join("")}</div>
    ${filter==="unconverted"?'<small>近 7 天有搜索曝光，近 30 天成交额为零。两个指标的统计周期不同。</small>':""}
    ${loading ? '<div class="ov-empty">正在读取商品…</div>' : error ? `<div class="ov-empty">${esc(error)} <button class="ov-btn-soft" ${action("retry")}>重试</button></div>` :
      list?.items.length ? `<div class="sl-table">
        <div class="sl-row sl-head"><span>商品信息</span><span>库存</span><span>7天搜索曝光</span><span>30天成交额</span><span>优先关注</span><span></span></div>
        ${productRows(list.items,s)}</div>
        <div class="sl-pages"><small>按已收录商品筛选 · 缺失值显示为 —</small>
        <div class="ov-row"><button ${action("page",page-1)} class="ov-btn-secondary" ${page<=1?"disabled":""}>上一页</button>${page} / ${pages}
        <button ${action("page",page+1)} class="ov-btn-secondary" ${page>=pages?"disabled":""}>下一页</button></div></div>` :
        `<div class="ov-empty">${query || filter!=="all" ? `没有匹配商品 <button class="ov-btn-soft" ${action("clear")}>清除筛选</button>` : "尚未收录商品明细"}</div>`}
  </section>`;
}

export function sellerDetail(row) {
  const m = row.metrics;
  return `<div class="ov-card-head"><h2 class="ov-card-title">单品诊断</h2><button class="ov-btn-secondary" type="button" data-close-drawer>关闭</button></div>
    <div class="sl-detail"><h3>${esc(row.title)}</h3><small>${esc(row.status)} · ${row.offer_id} · ${date(row.updated_at)}</small>
    <div class="sl-pairs">${[["单价",money(row.price)],["库存",num(row.stock)],["7天搜索曝光",num(m?.exposure)],["30天成交额",money(m?.gmv)],["30天买家",num(m?.buyers)],["销量",num(m?.sales)]].map(([label,value])=>`<div>${label}<strong>${value}</strong></div>`).join("")}</div>
    <small>流量数据 · ${date(m?.at)}</small>
    <h3>平台建议</h3><small>${date(row.tasks?.at)}</small>
    ${row.tasks?.names.length ? `<ul>${row.tasks.names.map(t=>`<li>${esc(t)}</li>`).join("")}</ul>` : "<p>暂无平台建议</p>"}
    <a class="ov-btn-secondary" href="https://detail.1688.com/offer/${row.offer_id}.html" rel="noopener noreferrer" target="_blank">在 1688 查看商品 ${arrow}</a></div>`;
}

export function renderSeller() {
  const id = state.shopId;
  const s = state.summaries.find(x => x.shop_id === id);
  const archive = s?.source === "archive";
  const busy = state.busy.has(id);
  const header = `<div class="sl-toolbar">
    <div class="sl-source"><select class="ov-select" aria-label="选择店铺" data-seller-shop>${store.shops.map(x => `<option value="${x.id}" ${id === x.id ? "selected" : ""}>${esc(x.name)}</option>`).join("")}</select>
      <span>${s ? (archive ? "离线归档" : "最近同步") + " · " + date(s.synced_at) : "尚未同步"}</span></div>
    <div class="ov-row"><button class="ov-btn-soft" data-go-nav="publish">管理店铺 ${arrow}</button>
    ${archive || state.summaryError ? "" : `<button class="ov-btn-primary" ${action("sync")} ${busy ? "disabled" : ""}>${busy?"正在同步…":"同步卖家数据"}</button>`}</div>
  </div>`;
  return `<div class="sl-page">
    ${pageHead("09", "SELLER", "卖家工作台", "按店查看待发货、库存和分时走势。")}
    ${id ? header : ""}
    ${state.summaryError ? `<div class="ov-empty" role="alert">${esc(state.summaryError)}</div>` : ""}
    ${state.summaryError ? "" : !s ? `<section class="ov-card sl-empty"><span class="sl-icon">${box}</span>
      <h2>${id ? "等待首次同步" : "连接你的 1688 店铺"}</h2>
      <p>${id ? "登录店铺后，点击「同步卖家数据」查看订单待办、商品库存与分时走势。" : "在多店矩阵绑定店铺后，即可按店查看发货提醒、商品库存和单品表现。"}</p>
      <button class="ov-btn-secondary" data-go-nav="publish">前往多店矩阵 ${arrow}</button></section>` :
      `${orderStrip(s)}<div class="sl-panels">${trends(s)}${assortment(s)}</div>${ads(s)}${catalog(s)}`}
  </div>`;
}
