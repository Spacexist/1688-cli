import { api, apiBase } from "./api.js";
import { store, esc } from "./store.js";
import { pageHead } from "./page-head.js";

const filters = { period: "recent", date_from: "", date_to: "", signal: "all", source: "", q: "", page: 1 };
let current = null, error = "", request = 0, reading;
export const browsing = () => store.activeNav === "sourcing" && !store.manageSources;

function safeUrl(raw) {
  return /^https:\/\/[\w.-]+\.1688\.com\//i.test(String(raw || "")) ? String(raw) : "#";
}

function shortShop(name) {
  return String(name || "").replace(/^(义乌市|广州市|深圳市|东莞市)|有限公司$/g, "");
}

function formatTimeLabel(published, today, yesterday) {
  const text = String(published || "");
  const d = text.slice(0, 10);
  const label = d === today ? "今天" : d === yesterday ? "昨天" : d;
  return label + text.slice(10);
}

export async function loadArrivals(patch = {}) {
  Object.assign(filters, { page: 1 }, patch);
  const seq = ++request;
  reading?.abort();
  reading = new AbortController();
  const params = new URLSearchParams();
  if (filters.date_from || filters.date_to) {
    if (filters.date_from) params.set("date_from", filters.date_from);
    if (filters.date_to) params.set("date_to", filters.date_to);
  } else {
    params.set("period", filters.period);
  }
  if (filters.signal && filters.signal !== "all") params.set("signal", filters.signal);
  if (filters.source) params.set("source", filters.source);
  if (filters.q) params.set("q", filters.q);
  params.set("page", String(filters.page));
  try {
    const response = await api.get("/1688/new-arrivals?" + params, { skipHydrate: true, signal: reading.signal });
    if (seq !== request || store.disposed) return;
    current = response;
    error = "";
  } catch (e) {
    if (seq === request) {
      current = null;
      error = e.status === 404 ? "请重启星绘后端以启用共享新品。" : e.message || "加载失败";
    }
  }
}

const periods = [["recent", "近 2 天"], ["7d", "近 7 天"], ["30d", "近 30 天"], ["history", "全部"]];
const signalTabs = [
  ["all", "全部"],
  ["resonance", "多店撞款"],
  ["pulse", "异动脉冲"],
  ["gap", "本店缺口"],
  ["threat", "同款预警"]
];

function pulsePills(row) {
  const pills = [];
  const res = row.resonance;
  const p = row.pulse;
  if (res) {
    pills.push(`<span class="ar-pill is-res">${res.shop_count}店撞款</span>`);
  }
  if (p?.has_pulse) {
    if (p.types.includes("cover_swapped")) pills.push(`<span class="ar-pill is-swap">刚换主图</span>`);
    if (p.types.includes("sales_surge") && p.sales_delta > 0) pills.push(`<span class="ar-pill is-surge">销 +${p.sales_delta}</span>`);
    if (p.types.includes("price_drop") && p.price_delta_pct !== null) pills.push(`<span class="ar-pill is-drop">${p.price_delta_pct}%</span>`);
    else if (p.types.includes("moq_drop")) pills.push(`<span class="ar-pill is-drop">降起订</span>`);
  }
  return pills.slice(0, 2).join("");
}

function catalogBadge(row) {
  const c = row.catalog;
  if (!c) return "";
  if (c.status === "threat") return `<span class="ar-cat is-threat">${esc(c.label || "同款预警")}</span>`;
  if (c.status === "owned") return `<span class="ar-cat is-owned">本店已有</span>`;
  if (c.status === "gap") return `<span class="ar-cat is-gap">本店缺口</span>`;
  return "";
}

function productCard(row) {
  const timeText = formatTimeLabel(row.published, current?.today, current?.yesterday);
  const pills = pulsePills(row);
  const cat = catalogBadge(row);
  const isOwnedQuiet = row.catalog?.status === "owned" && filters.signal === "all";
  const hasPrevPrice = row.pulse?.types?.includes("price_drop") && row.pulse.prev_price;
  const metaParts = [];
  if (row.moq) metaParts.push(`${row.moq}起批`);
  if (row.sales_count !== null && row.sales_count !== undefined) metaParts.push(`销${row.sales_count}`);

  return `<article class="ar-item${isOwnedQuiet ? " is-owned" : ""}${row.catalog?.status === "threat" ? " is-threat" : ""}" data-ar-open="${esc(row.offer_id)}" tabindex="0" role="button" aria-label="${esc(row.listing)}">
    <div class="ar-photo">
      <span>${row.image ? "" : "暂无主图"}</span>
      ${row.image ? `<img data-cover="${esc(row.image)}" loading="lazy" decoding="async" alt="" referrerpolicy="no-referrer">` : ""}
      <time>${esc(timeText)}</time>
      <a class="ar-ext" href="${esc(safeUrl(row.url))}" target="_blank" rel="noopener noreferrer" title="打开 1688 原商品" aria-label="打开 1688 原商品">↗</a>
    </div>
    <div class="ar-text">
      <div class="ar-line">
        <div class="ar-price-wrap">
          <strong>${row.price ? `<small>¥</small>${esc(row.price)}` : "询价"}</strong>
          ${hasPrevPrice ? `<s class="ar-old-price">¥${esc(row.pulse.prev_price)}</s>` : ""}
        </div>
        ${cat}
      </div>
      <div class="ar-title" title="${esc(row.listing)}">${esc(row.listing)}</div>
      ${pills ? `<div class="ar-pills-row">${pills}</div>` : ""}
      <div class="ar-sub">
        <span class="ov-ellipsis" title="${esc(row.shop)}">${esc(shortShop(row.shop))}</span>
        ${metaParts.length ? `<em class="ar-meta-num">${esc(metaParts.join(" · "))}</em>` : ""}
      </div>
    </div>
  </article>`;
}

function renderResonanceStrip(clusters) {
  if (!Array.isArray(clusters) || !clusters.length) return "";
  if (filters.signal !== "all" && filters.signal !== "resonance") return "";
  return `<section class="ar-radar-strip" aria-label="多店撞款共振雷达">
    <div class="ar-radar-head">
      <div class="ar-radar-title">
        <span class="ar-radar-dot"></span>
        <strong>多店撞款共振雷达</strong>
        <small>${clusters.length} 组跨店同款趋势 · 点击并排比价看图</small>
      </div>
    </div>
    <div class="ar-clusters">
      ${clusters.slice(0, 6).map(cl => {
        const range = cl.min_price && cl.max_price
          ? (cl.min_price === cl.max_price ? `¥${cl.min_price}` : `¥${cl.min_price}~¥${cl.max_price}`)
          : "待核价";
        return `<button type="button" class="ar-cluster" data-ar-cluster="${esc(cl.cluster_id)}">
          <div class="ar-cl-thumbs">
            ${cl.items.slice(0, 3).map(it => `<span class="ar-cl-thumb">${it.image ? `<img data-cover="${esc(it.image)}" loading="lazy" decoding="async" alt="" referrerpolicy="no-referrer">` : ""}</span>`).join("")}
          </div>
          <div class="ar-cl-info">
            <div class="ar-cl-top">
              <strong class="ov-ellipsis" title="${esc(cl.label)}">${esc(cl.label)}</strong>
              <span class="ar-pill is-res">${cl.shop_count}店撞款</span>
            </div>
            <div class="ar-cl-meta">
              <span class="ar-cl-price">${esc(range)}${cl.price_spread_pct > 0 ? ` <em>价差 ${cl.price_spread_pct}%</em>` : ""}</span>
              <span class="ar-cl-kind">${esc(cl.match_label || "同元素共振")}</span>
            </div>
          </div>
        </button>`;
      }).join("")}
    </div>
  </section>`;
}

export function renderArrivals() {
  const { counts = {}, range_counts = {}, sources = [], items = [], total = 0, limit = 30, today = "", signals = null, clusters = [] } = current || {};
  const { period, date_from, date_to, signal, source, q, page } = filters;
  const pages = Math.ceil(total / limit);
  const customRange = Boolean(date_from || date_to);
  const hasFilters = Boolean(source || q || customRange || period !== "recent" || signal !== "all");
  const tabCount = key => key === "7d" ? (range_counts.d7 ?? "") : key === "30d" ? (range_counts.d30 ?? "") : (counts[key] ?? 0);
  const libraryTotal = Number(counts.history || 0);
  const recentCount = Number(counts.recent || 0);
  const d7 = Number(range_counts.d7 || 0);
  const d30 = Number(range_counts.d30 || 0);
  const sourceCount = sources.length;
  const gapCount = Number(signals?.gap || 0);
  const pulseCount = Number(signals?.pulse || 0);
  const threatCount = Number(signals?.threat || 0);
  const resonanceCount = Number(signals?.resonance || 0);
  const briefing = !libraryTotal
    ? "还没有入库的竞品新品。贴上 1688 店铺链接后，采集完成会自动出现在这里。"
    : recentCount
      ? `近两天入库 <b>${recentCount}</b> 款。当前结果 <b>${total}</b> 款，本店缺口 <b>${gapCount}</b>，异动脉冲 <b>${pulseCount}</b>${threatCount ? `，同款预警 <b>${threatCount}</b>` : ""}。`
      : `近两天暂无新入库。库内共 <b>${libraryTotal}</b> 款，近 7 天 <b>${d7}</b> 款，监控来源 <b>${sourceCount}</b> 家。${gapCount ? `当前筛选下本店缺口 <b>${gapCount}</b> 款。` : "可先查看全部，再决定是否跟进。"}`;

  return `${pageHead("02", "RADAR", "盯竞品", `竞品新品库 ${libraryTotal} 款，当前结果 ${total} 款。采集完成后新品会自动入库。`, `<div class="ov-row" style="gap:8px;">
        <button type="button" class="ov-btn-primary ov-btn-sm" data-act="open-tpl-modal">+ 贴链接监控（3h）</button>
        <button type="button" class="ov-btn-secondary ov-btn-sm" data-ar-manage>管理已监控竞品</button>
      </div>`)}
    <section class="ar-hero" aria-label="竞品雷达概况">
      <div class="ar-hero-l">
        <div class="ov-hero-lab"><i class="ov-live-dot"></i>竞品新品库</div>
        <div class="ar-hero-num ov-spectrum">${libraryTotal}<small>款</small></div>
        <div class="ov-hero-meta">
          <span><small>近 2 天</small><b>${recentCount}</b></span>
          <span><small>近 7 天</small><b>${d7}</b></span>
          <span><small>近 30 天</small><b>${d30}</b></span>
          <span><small>监控来源</small><b>${sourceCount}</b></span>
          <span><small>当前结果</small><b>${total}</b></span>
        </div>
      </div>
      <div class="ar-hero-r">
        <div class="ov-ai-badge">雷达提示</div>
        <p class="ov-ai-text">${briefing}</p>
        <div class="ov-ai-actions">
          ${libraryTotal && !items.length ? `<button type="button" class="ov-btn-primary" data-ar-clear>查看全部 ${libraryTotal} 款</button>` : ""}
          <button type="button" class="ov-btn-secondary" data-act="open-tpl-modal">贴链接监控</button>
          <button type="button" class="ov-btn-soft" data-ar-manage>管理已监控竞品</button>
        </div>
      </div>
    </section>
    ${signals ? `<div class="ar-health-lab">当前筛选信号</div>
    <section class="ar-health" role="group" aria-label="雷达信号筛选">
      ${signalTabs.map(([key, label]) => {
        const count = signals[key] ?? 0;
        const hint = key === "resonance" ? "跨店同款" : key === "pulse" ? "价量主图变动" : key === "gap" ? "本店尚未覆盖" : key === "threat" ? "与本店同款" : "当前筛选全部";
        const tone = key === "resonance" ? " is-res" : key === "pulse" ? " is-pulse" : key === "threat" ? " is-threat" : key === "gap" ? " is-gap" : "";
        return `<button type="button" class="ar-health-card${tone}" data-ar-signal="${key}" aria-pressed="${signal === key}">
          <span>${label}</span>
          <strong>${count}</strong>
          <em>${hint}</em>
        </button>`;
      }).join("")}
    </section>` : ""}
    <div class="ar-panel">
    <div class="ar-tools">
      <div class="ar-tabs" role="group" aria-label="入库时间">
        ${periods.map(([key, label]) => `<button type="button" data-ar-period="${key}" aria-pressed="${!customRange && period === key}">${label}${tabCount(key) !== "" ? ` <b>${tabCount(key)}</b>` : ""}</button>`).join("")}
      </div>
      <div class="ar-tools-right">
        <div class="ar-date-box">
          <span>入库日期</span>
          <input type="date" class="ar-date-input" data-ar-date="from" value="${esc(date_from)}" aria-label="起始日期">
          <span>–</span>
          <input type="date" class="ar-date-input" data-ar-date="to" value="${esc(date_to)}" aria-label="截止日期">
          ${customRange ? `<button type="button" class="ov-btn-soft" data-ar-clear-dates>清除</button>` : ""}
        </div>
        <select class="ov-select" data-ar-shop aria-label="竞对店铺"><option value="">全部店铺</option>
          ${sources.map(s => `<option value="${esc(s.source)}" ${s.source === source ? "selected" : ""}>${esc(s.shop)}</option>`).join("")}
        </select>
      </div>
    </div>
    ${q ? `<button type="button" class="ar-key" data-ar-clear>搜索「${esc(q)}」 ×</button>` : ""}
  </div>
  ${!error ? renderResonanceStrip(clusters) : ""}
  ${error ? `<div class="ov-empty">${esc(error)} <button class="ov-btn-secondary" data-ar-page="${page}">重试</button></div>` :
    items.length ? `<section class="ar-grid${items.length <= 2 ? " is-few" : ""}" aria-label="竞对商品">${items.map(productCard).join("")}</section>` :
      `<div class="ov-empty ar-empty">
        <div class="ar-empty-mark" aria-hidden="true"></div>
        <strong>${hasFilters ? "当前条件下暂无匹配新品" : "近两天暂无新品"}</strong>
        <p>${libraryTotal ? `库内仍有 ${libraryTotal} 款，近 7 天 ${d7} 款。可查看全部，或继续监控新店。` : (hasFilters ? "切换时间范围或清除筛选条件" : "采集完成后新品将自动入库展示")}</p>
        <div class="ov-ai-actions">
          <button type="button" class="ov-btn-primary" data-ar-clear>查看全部</button>
          <button type="button" class="ov-btn-secondary" data-ar-manage>管理已监控竞品</button>
        </div>
      </div>`}
  ${pages > 1 ? `<div class="ar-pages"><button class="ov-btn-secondary" data-ar-page="${page - 1}" ${page === 1 ? "disabled" : ""}>上一页</button>
     ${page} / ${pages}<button class="ov-btn-secondary" data-ar-page="${page + 1}" ${page >= pages ? "disabled" : ""}>下一页</button></div>` : ""}`;
}

function eventLabel(ev) {
  if (ev.type === "price_drop") return `降价：¥${ev.old_value} → ¥${ev.new_value}`;
  if (ev.type === "price_up") return `涨价：¥${ev.old_value} → ¥${ev.new_value}`;
  if (ev.type === "moq_drop") return `起订量下调：${ev.old_value} → ${ev.new_value}`;
  if (ev.type === "moq_up") return `起订量上调：${ev.old_value} → ${ev.new_value}`;
  if (ev.type === "sales_surge") return `销量跃升：${ev.old_value} → ${ev.new_value} (+${Number(ev.new_value) - Number(ev.old_value)})`;
  if (ev.type === "cover_swapped") return "竞对更换主图（可对照换图前后效果）";
  return ev.type;
}

function renderItemDrawer(row) {
  const cluster = row.resonance && Array.isArray(current?.clusters)
    ? current.clusters.find(c => c.cluster_id === row.resonance.cluster_id)
    : null;
  const p = row.pulse || {};
  const cat = row.catalog || null;

  return `<div class="ar-drawer">
    <header class="ar-dw-head">
      <div>
        <div class="ar-dw-sub">${esc(shortShop(row.shop))} · 上新 ${esc(row.published)}</div>
        <h2>${esc(row.listing)}</h2>
      </div>
      <button type="button" class="ov-ico-btn" data-close-drawer aria-label="关闭">✕</button>
    </header>
    <div class="ar-dw-body">
      ${p.prev_image ? `<section class="ar-dw-sec">
        <div class="ar-dw-sec-head"><strong>换主图前后对比</strong><small>${esc((p.cover_changed_at || "").slice(0, 16).replace("T", " "))}</small></div>
        <div class="ar-swap-pair">
          <figure><div class="ar-dw-pic"><img data-cover="${esc(p.prev_image)}" alt="" referrerpolicy="no-referrer"></div><figcaption>换图前（旧主图）</figcaption></figure>
          <figure class="is-now"><div class="ar-dw-pic"><img data-cover="${esc(row.image)}" alt="" referrerpolicy="no-referrer"></div><figcaption>换图后（当前主图）</figcaption></figure>
        </div>
      </section>` : `<div class="ar-dw-hero">
        <div class="ar-dw-pic">${row.image ? `<img data-cover="${esc(row.image)}" alt="" referrerpolicy="no-referrer">` : "<span>暂无主图</span>"}</div>
        <div class="ar-dw-kv">
          <div><small>列表报价</small><strong>${row.price ? `¥${esc(row.price)}` : "询价"}${p.prev_price ? ` <s>¥${esc(p.prev_price)}</s>` : ""}</strong></div>
          <div><small>起订量</small><strong>${row.moq ? esc(row.moq) : "未标明"}${p.prev_moq ? ` <small>(原 ${esc(p.prev_moq)})</small>` : ""}</strong></div>
          <div><small>平台销量</small><strong>${row.sales_count !== null && row.sales_count !== undefined ? esc(row.sales_count) : "未知"}${p.sales_delta > 0 ? ` <em>+${p.sales_delta}</em>` : ""}</strong></div>
          <div><small>1688 编号</small><strong class="mono">${esc(row.offer_id)}</strong></div>
        </div>
      </div>`}

      ${p.events?.length ? `<section class="ar-dw-sec">
        <div class="ar-dw-sec-head"><strong>动态异动脉冲记录</strong><small>基于真实前后快照对比</small></div>
        <ul class="ar-ev-list">
          ${p.events.map(ev => `<li><span>${esc(eventLabel(ev))}</span><time>${esc(String(ev.at || "").slice(5, 16).replace("T", " "))}</time></li>`).join("")}
        </ul>
      </section>` : ""}

      ${cat ? `<section class="ar-dw-sec">
        <div class="ar-dw-sec-head"><strong>本店商品库攻防比对</strong>${catalogBadge(row)}</div>
        ${cat.status === "gap"
          ? `<p class="ar-dw-note">当前工作区商品库尚未匹配到同款，属于<strong>本店缺口新品</strong>，可直接评估跟进。</p>`
          : `<div class="ar-own-card${cat.status === "threat" ? " is-threat" : ""}">
              <div class="ar-own-title">${esc(cat.own_title || cat.own_platform_id)}</div>
              <div class="ar-own-meta">
                ${cat.own_cargo ? `<span>货号 ${esc(cat.own_cargo)}</span>` : ""}
                ${cat.own_price ? `<span>本店最低 ¥${esc(cat.own_price)}</span>` : ""}
                ${cat.price_diff_pct !== null && cat.price_diff_pct !== undefined ? `<strong>竞对价差 ${cat.price_diff_pct > 0 ? "+" : ""}${cat.price_diff_pct}%</strong>` : ""}
              </div>
              ${cat.reasons?.length ? `<div class="ar-own-reasons">${cat.reasons.map(r => `<span>${esc(r)}</span>`).join("")}</div>` : ""}
              <a class="ov-btn-secondary ar-studio-link" href="/studio?platform=1688&id=${encodeURIComponent(cat.own_platform_id)}">去商品精编查看本店同款 ↗</a>
            </div>`}
      </section>` : ""}

      ${cluster ? `<section class="ar-dw-sec">
        <div class="ar-dw-sec-head"><strong>多店撞款并排对比 · ${cluster.shop_count} 家</strong><small>${esc(cluster.match_label)}</small></div>
        <div class="ar-cl-compare">
          ${cluster.items.map(it => `<a class="ar-cl-row${it.offer_id === row.offer_id ? " is-cur" : ""}" href="${esc(safeUrl(it.url))}" target="_blank" rel="noopener noreferrer">
            <span class="ar-cl-row-pic">${it.image ? `<img data-cover="${esc(it.image)}" alt="" referrerpolicy="no-referrer">` : ""}</span>
            <span class="ar-cl-row-main">
              <b>${esc(shortShop(it.shop))}</b>
              <small class="ov-ellipsis">${esc(it.listing)}</small>
            </span>
            <span class="ar-cl-row-price">
              <strong>${it.price ? `¥${esc(it.price)}` : "询价"}</strong>
              <small>${it.moq ? `${it.moq}起批` : ""}${it.sales_count !== null ? ` · 销${it.sales_count}` : ""}</small>
            </span>
          </a>`).join("")}
        </div>
      </section>` : ""}
    </div>
    <footer class="ar-dw-foot">
      <button type="button" class="ov-btn-secondary" data-close-drawer>关闭</button>
      <button type="button" class="ov-btn-primary" data-ar-to-drv="${esc(row.offer_id)}" data-drv-title="${esc(row.listing)}" data-drv-img="${esc(row.image || "")}">送入爆款衍生（image2.6 生 5 张）</button>
      <a class="ov-btn-secondary" href="${esc(safeUrl(row.url))}" target="_blank" rel="noopener noreferrer">1688 原品 ↗</a>
    </footer>
  </div>`;
}

function renderClusterDrawer(cluster) {
  return `<div class="ar-drawer">
    <header class="ar-dw-head">
      <div>
        <div class="ar-dw-sub">${esc(cluster.match_label)} · ${cluster.shop_count} 家竞对撞款 · ${cluster.item_count} 条上新</div>
        <h2>${esc(cluster.label)}</h2>
      </div>
      <button type="button" class="ov-ico-btn" data-close-drawer aria-label="关闭">✕</button>
    </header>
    <div class="ar-dw-body">
      <div class="ar-dw-kv">
        <div><small>撞款店铺数</small><strong>${cluster.shop_count} 家</strong></div>
        <div><small>竞对价带</small><strong>${cluster.min_price ? `¥${esc(cluster.min_price)} ~ ¥${esc(cluster.max_price)}` : "待核价"}</strong></div>
        <div><small>高低价差</small><strong>${cluster.price_spread_pct}%</strong></div>
        <div><small>最新上新</small><strong>${esc(cluster.latest_published)}</strong></div>
      </div>
      <section class="ar-dw-sec">
        <div class="ar-dw-sec-head"><strong>同款竞对并排对比（按低价优先）</strong></div>
        <div class="ar-cl-compare">
          ${cluster.items.map((it, idx) => `<a class="ar-cl-row" href="${esc(safeUrl(it.url))}" target="_blank" rel="noopener noreferrer">
            <span class="ar-cl-row-pic">${it.image ? `<img data-cover="${esc(it.image)}" alt="" referrerpolicy="no-referrer">` : ""}</span>
            <span class="ar-cl-row-main">
              <b>${idx === 0 && it.price ? `<i class="ar-low-tag">最低价</i> ` : ""}${esc(shortShop(it.shop))}</b>
              <small class="ov-ellipsis">${esc(it.listing)}</small>
            </span>
            <span class="ar-cl-row-price">
              <strong>${it.price ? `¥${esc(it.price)}` : "询价"}</strong>
              <small>${it.moq ? `${it.moq}起批` : ""}${it.sales_count !== null ? ` · 销${it.sales_count}` : ""}</small>
            </span>
          </a>`).join("")}
        </div>
      </section>
    </div>
    <footer class="ar-dw-foot">
      <button type="button" class="ov-btn-secondary" data-close-drawer>关闭</button>
    </footer>
  </div>`;
}

let dispose = () => {};
let disposeDrawerImages = () => {};

async function loadImageInto(img, signal, urls) {
  const src = img.dataset.cover;
  if (!src) return;
  if (src.startsWith("/1688/new-arrivals/images/")) {
    const response = await window.FashionClipAuth.fetch(apiBase() + src, { signal, cache: "default" });
    if (!response.ok) throw Error();
    const data = await response.blob();
    if (signal.aborted || !img.isConnected) return;
    img.src = URL.createObjectURL(data);
    urls.push(img.src);
  } else if (/^https:\/\/[\w.-]+\.alicdn\.com\//.test(src)) {
    img.src = src;
  } else {
    throw Error();
  }
  await img.decode();
  img.classList.add("ready");
}

function hydrateDrawerCovers(box) {
  disposeDrawerImages();
  if (!box) return;
  const controller = new AbortController(), urls = [];
  const imgs = [...box.querySelectorAll("img[data-cover]")];
  let active = 0;
  const pump = () => {
    while (!controller.signal.aborted && active < 4 && imgs.length) {
      const img = imgs.shift();
      active++;
      loadImageInto(img, controller.signal, urls).catch(() => {}).finally(() => { active--; pump(); });
    }
  };
  pump();
  disposeDrawerImages = () => {
    controller.abort();
    urls.forEach(url => URL.revokeObjectURL(url));
    disposeDrawerImages = () => {};
  };
}

export function observeCovers(main) {
  dispose();
  if (!browsing()) return;
  const controller = new AbortController(), urls = [], queue = new Set();
  let active = 0;
  const observer = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      if (isIntersecting) queue.add(target);
      else queue.delete(target);
    }
    pump();
  }, { root: main, rootMargin: "120px 0px" });
  function pump() {
    while (!controller.signal.aborted && active < 4 && queue.size) {
      const img = queue.values().next().value;
      queue.delete(img);
      observer.unobserve(img);
      active++;
      loadImageInto(img, controller.signal, urls).catch(() => {
        if (img.isConnected && img.previousElementSibling) img.previousElementSibling.textContent = "图片暂不可用";
      }).finally(() => { active--; pump(); });
    }
  }
  main.querySelectorAll("img[data-cover]").forEach(img => observer.observe(img));
  dispose = () => {
    observer.disconnect();
    controller.abort();
    queue.clear();
    urls.forEach(url => URL.revokeObjectURL(url));
    dispose = () => {};
  };
}

export function disposeArrivals() {
  dispose();
  disposeDrawerImages();
  reading?.abort();
  request++;
}

export function bindArrivals(main, render, manage, openDrawer) {
  function showDrawer(html) {
    if (typeof openDrawer === "function") openDrawer(html);
    else {
      const host = document.getElementById("ovDrawerHost");
      const box = document.getElementById("ovDrawerBox");
      if (host && box) { box.innerHTML = html; host.hidden = false; }
    }
    hydrateDrawerCovers(document.getElementById("ovDrawerBox"));
  }
  async function update(patch) {
    await loadArrivals(patch);
    if (browsing()) { main.scrollTop = 0; render(); }
  }
  main.addEventListener("click", e => {
    if (e.target.closest(".ar-ext")) return;
    const clBtn = e.target.closest("[data-ar-cluster]");
    if (clBtn) {
      const cluster = current?.clusters?.find(c => c.cluster_id === clBtn.dataset.arCluster);
      if (cluster) showDrawer(renderClusterDrawer(cluster));
      return;
    }
    const card = e.target.closest("[data-ar-open]");
    if (card) {
      const row = current?.items?.find(x => x.offer_id === card.dataset.arOpen);
      if (row) showDrawer(renderItemDrawer(row));
      return;
    }
    const el = e.target.closest("button");
    if (!el) return;
    if (el.hasAttribute("data-ar-manage")) return manage(true);
    if (el.hasAttribute("data-ar-return")) return manage(false);
    if (el.hasAttribute("data-ar-clear")) {
      const search = document.getElementById("ovGlobalSearch");
      if (search) search.value = "";
      return update({ q: "", source: "", signal: "all", period: "history", date_from: "", date_to: "" });
    }
    if (el.hasAttribute("data-ar-clear-dates")) return update({ date_from: "", date_to: "", period: "recent" });
    if (el.dataset.arPeriod) update({ period: el.dataset.arPeriod, date_from: "", date_to: "" });
    if (el.dataset.arSignal) update({ signal: el.dataset.arSignal });
    if (el.dataset.arPage) update({ page: +el.dataset.arPage });
  });
  main.addEventListener("keydown", e => {
    if (e.key !== "Enter" && e.key !== " ") return;
    const card = e.target.closest("[data-ar-open]");
    if (!card || e.target.closest("a,button")) return;
    e.preventDefault();
    const row = current?.items?.find(x => x.offer_id === card.dataset.arOpen);
    if (row) showDrawer(renderItemDrawer(row));
  });
  main.addEventListener("change", e => {
    if (e.target.matches("[data-ar-shop]")) update({ source: e.target.value });
    if (e.target.matches('[data-ar-date="from"]')) update({ date_from: e.target.value });
    if (e.target.matches('[data-ar-date="to"]')) update({ date_to: e.target.value });
  });
}
