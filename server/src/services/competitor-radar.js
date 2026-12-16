"use strict";

const { createHash } = require("node:crypto");

const CATEGORY_RULES = [
  ["耳骨钉", "耳饰", /耳骨钉|耳蜗钉|耳屏钉|拧螺丝耳钉|平底耳钉/],
  ["耳钉", "耳饰", /耳钉/],
  ["耳扣", "耳饰", /耳扣|耳圈|耳环/],
  ["耳线", "耳饰", /耳线|耳坠|流苏耳/],
  ["耳夹", "耳饰", /耳夹|无耳洞/],
  ["项链", "颈饰", /项链|锁骨链|吊坠|颈链|毛衣链/],
  ["手链", "手饰", /手链|手镯|手串|手环/],
  ["戒指", "手饰", /戒指|指环|尾戒|开口戒/],
  ["胸针", "配饰", /胸针|领针|别针/],
  ["发饰", "配饰", /发夹|抓夹|发圈|发箍|发簪/]
];

const MATERIAL_TOKENS = [
  ["F136", /\bf136\b/i],
  ["G23", /\bg23\b/i],
  ["钛钢", /钛钢|不锈钢|316l/i],
  ["纯钛", /纯钛|医用钛/],
  ["S925银", /s?925|纯银|银针/i],
  ["18K金", /18k|镀金|保色金/i],
  ["锆石", /锆石|水钻|彩钻|蓝钻|粉钻|闪钻/],
  ["珍珠", /珍珠|巴洛克/],
  ["水晶", /水晶|猫眼石|玛瑙|玉髓|贝母|天然石/],
  ["铜镀", /铜镀|黄铜|微镶铜/]
];

const MOTIF_TOKENS = [
  "四叶草", "爱心", "心形", "蝴蝶结", "蝴蝶", "花朵", "花瓣", "山茶花", "玫瑰", "樱花",
  "郁金香", "铃兰", "雏菊", "流苏", "链条", "星轨", "星星", "星芒", "月亮", "日月",
  "水滴", "镂空", "微镶", "满钻", "排钻", "麦穗", "十字架", "字母", "蛇骨", "麻花",
  "竹节", "祥云", "平安扣", "莫比乌斯", "圆球", "豆豆", "外螺纹", "内螺纹", "螺丝",
  "免摘", "青柠", "橄榄绿", "冰蓝", "粉钻", "蓝钻", "彩钻", "珍珠", "水波纹", "几何",
  "海星", "贝壳", "羽毛", "皇冠", "翅膀", "莲花", "祥云", "葫芦", "福字", "豌豆",
  "法式", "C形", "U形", "方形", "菱形", "椭圆", "水母", "猫眼", "太阳花", "雪花"
];

const STOP_WORDS = [
  "跨境", "新款", "新品", "批发", "工厂", "直销", "爆款", "热卖", "小众", "高级感",
  "高级", "轻奢", "气质", "百搭", "一件代发", "代发", "现货", "饰品", "首饰", "配饰",
  "韩版", "韩国", "欧美", "ins", "设计感", "复古", "时尚", "简约", "极简", "百搭款",
  "防过敏", "不过敏", "不掉色", "网红", "抖音", "小红书", "同款", "源头", "厂家",
  "女款", "女士", "女生", "春夏", "秋冬", "夏季", "冬季", "秋季", "春季", "2024", "2025", "2026",
  "个性", "甜酷", "温柔", "通勤", "日常", "精致", "超闪", "显白", "气质款", "热销", "特价"
];
const STOP_RE = new RegExp(STOP_WORDS.join("|"), "gi");

function parseNum(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Compute 64-bit dual-axis difference hash (32H + 32V = 16 hex chars) via native Canvas. */
async function computeCoverDhash(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 24) return "";
  const { loadImage, createCanvas } = require("@napi-rs/canvas");
  const img = await loadImage(bytes);
  if (!img || img.width < 16 || img.height < 16) return "";

  function sampleGray(w, h) {
    const canvas = createCanvas(w, h);
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(img, 0, 0, w, h);
    const { data } = ctx.getImageData(0, 0, w, h);
    const gray = new Float64Array(w * h);
    let minLum = 255, maxLum = 0;
    for (let i = 0; i < w * h; i++) {
      const o = i * 4;
      const lum = data[o] * 0.299 + data[o + 1] * 0.587 + data[o + 2] * 0.114;
      gray[i] = lum;
      if (lum < minLum) minLum = lum;
      if (lum > maxLum) maxLum = lum;
    }
    return { gray, contrast: maxLum - minLum };
  }

  const horiz = sampleGray(5, 8);
  const vert = sampleGray(8, 5);
  if (Math.max(horiz.contrast, vert.contrast) < 8) return "";

  let bits = 0n;
  let ones = 0;
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 4; x++) {
      const bit = horiz.gray[y * 5 + x] > horiz.gray[y * 5 + x + 1] ? 1n : 0n;
      if (bit) ones++;
      bits = (bits << 1n) | bit;
    }
  }
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 8; x++) {
      const bit = vert.gray[y * 8 + x] > vert.gray[(y + 1) * 8 + x] ? 1n : 0n;
      if (bit) ones++;
      bits = (bits << 1n) | bit;
    }
  }
  if (ones < 4 || ones > 60) return "";
  return bits.toString(16).padStart(16, "0");
}

/** Popcount Hamming distance between two 16-char hex dHashes (0 = identical, 64 = max). */
function dhashDistance(a, b) {
  if (!a || !b || !/^[0-9a-f]{16}$/i.test(a) || !/^[0-9a-f]{16}$/i.test(b)) return 64;
  let x = BigInt("0x" + a) ^ BigInt("0x" + b);
  let dist = 0;
  while (x > 0n) {
    x &= x - 1n;
    dist++;
  }
  return dist;
}

/** Extract normalized category, materials, motifs, and clean bigrams for jewelry titles. */
function extractJewelryProfile(title, price, dhash = "") {
  const raw = String(title || "").trim();
  let subtype = "", family = "";
  for (const [sub, fam, re] of CATEGORY_RULES) {
    if (re.test(raw)) {
      subtype = sub;
      family = fam;
      break;
    }
  }
  const materials = [];
  for (const [label, re] of MATERIAL_TOKENS) {
    if (re.test(raw)) materials.push(label);
  }
  const motifs = [];
  for (const m of MOTIF_TOKENS) {
    if (raw.includes(m)) motifs.push(m);
  }
  const cleaned = raw
    .replace(STOP_RE, " ")
    .replace(/[^\u4e00-\u9fa5a-zA-Z0-9]+/g, " ")
    .toLowerCase()
    .trim();
  const bigrams = new Set();
  for (const seg of cleaned.split(/\s+/)) {
    if (!seg) continue;
    if (/^[a-z0-9]+$/.test(seg)) {
      if (seg.length >= 2) bigrams.add(seg);
      continue;
    }
    if (seg.length === 1) continue;
    if (seg.length === 2) {
      bigrams.add(seg);
      continue;
    }
    for (let i = 0; i < seg.length - 1; i++) {
      bigrams.add(seg.slice(i, i + 2));
    }
  }
  return {
    raw,
    subtype,
    family,
    materials: new Set(materials),
    motifs: new Set(motifs),
    bigrams,
    price: parseNum(price),
    dhash: /^[0-9a-f]{16}$/i.test(dhash || "") ? String(dhash).toLowerCase() : ""
  };
}

function setIntersect(a, b) {
  const out = [];
  for (const item of a) if (b.has(item)) out.push(item);
  return out;
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const item of a) if (b.has(item)) inter++;
  const union = a.size + b.size - inter;
  return union ? inter / union : 0;
}

function priceCompatible(pA, pB, maxRatio = 3.5) {
  if (pA === null || pB === null || pA <= 0 || pB <= 0) return true;
  const ratio = Math.max(pA, pB) / Math.min(pA, pB);
  return ratio <= maxRatio;
}

/** Decide whether two jewelry listings match visually or semantically. */
function matchProfiles(a, b) {
  if (a.family && b.family && a.family !== b.family) {
    return { matched: false, score: 0, reason: "", hamming: null, shared_tokens: [] };
  }
  const hamming = dhashDistance(a.dhash, b.dhash);
  const sameFamily = Boolean(a.family && a.family === b.family);
  const visualLimit = sameFamily ? 10 : 7;
  if (hamming <= visualLimit && priceCompatible(a.price, b.price, hamming <= 5 ? 5 : 3.5)) {
    return {
      matched: true,
      reason: "visual",
      score: Math.round((1 - hamming / 64) * 100),
      hamming,
      shared_tokens: [...setIntersect(a.motifs, b.motifs), ...setIntersect(a.materials, b.materials)].slice(0, 4)
    };
  }
  if (!priceCompatible(a.price, b.price, 3.5)) return { matched: false, score: 0, reason: "", hamming: null, shared_tokens: [] };
  const sharedMotifs = setIntersect(a.motifs, b.motifs);
  const sharedMaterials = setIntersect(a.materials, b.materials);
  const sameSubtype = Boolean(a.subtype && a.subtype === b.subtype);
  const bgJaccard = jaccard(a.bigrams, b.bigrams);

  if (sameFamily && sharedMotifs.length >= 2) {
    return {
      matched: true,
      reason: "motif",
      score: Math.min(95, 65 + sharedMotifs.length * 10 + (sameSubtype ? 6 : 0) + sharedMaterials.length * 4),
      hamming: null,
      shared_tokens: [...sharedMotifs, ...sharedMaterials].slice(0, 4)
    };
  }
  if (sameFamily && sharedMotifs.length >= 1 && (bgJaccard >= 0.24 || (sameSubtype && sharedMaterials.length >= 1 && bgJaccard >= 0.16))) {
    return {
      matched: true,
      reason: "motif",
      score: Math.min(92, Math.round(58 + bgJaccard * 40 + sharedMaterials.length * 5)),
      hamming: null,
      shared_tokens: [...sharedMotifs, ...sharedMaterials].slice(0, 4)
    };
  }
  if (bgJaccard >= 0.45 && (sameFamily || (!a.family && !b.family))) {
    return {
      matched: true,
      reason: "title",
      score: Math.min(90, Math.round(50 + bgJaccard * 50)),
      hamming: null,
      shared_tokens: [...sharedMotifs, ...sharedMaterials].slice(0, 4)
    };
  }
  return { matched: false, score: 0, reason: "", hamming: null, shared_tokens: [] };
}

/** Build cross-shop resonance clusters (requires >= 2 distinct competitor shops). */
function buildResonanceClusters(rows) {
  const capped = rows.slice(0, 600);
  const profiles = capped.map(r => extractJewelryProfile(r.listing, r.price, r.cover_dhash));
  const parent = capped.map((_, i) => i);
  const find = i => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const unite = (i, j) => {
    const ri = find(i), rj = find(j);
    if (ri !== rj) parent[rj] = ri;
  };
  const edgeMeta = new Map();

  for (let i = 0; i < capped.length; i++) {
    for (let j = i + 1; j < capped.length; j++) {
      if (capped[i].source === capped[j].source) continue;
      const m = matchProfiles(profiles[i], profiles[j]);
      if (!m.matched) continue;
      unite(i, j);
      const key = `${i}:${j}`;
      edgeMeta.set(key, m);
    }
  }

  const groups = new Map();
  for (let i = 0; i < capped.length; i++) {
    const root = find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(i);
  }

  const clusters = [];
  const byOfferId = new Map();

  for (const indices of groups.values()) {
    if (indices.length < 2) continue;
    const shops = new Set(indices.map(i => capped[i].source));
    if (shops.size < 2) continue;

    let hasVisual = false;
    const tokenCounts = new Map();
    const subtypeCounts = new Map();
    for (let a = 0; a < indices.length; a++) {
      const p = profiles[indices[a]];
      if (p.subtype) subtypeCounts.set(p.subtype, (subtypeCounts.get(p.subtype) || 0) + 1);
      for (const t of p.motifs) tokenCounts.set(t, (tokenCounts.get(t) || 0) + 2);
      for (const t of p.materials) tokenCounts.set(t, (tokenCounts.get(t) || 0) + 1);
      for (let b = a + 1; b < indices.length; b++) {
        const meta = edgeMeta.get(`${indices[a]}:${indices[b]}`) || edgeMeta.get(`${indices[b]}:${indices[a]}`);
        if (meta?.reason === "visual") hasVisual = true;
      }
    }

    const members = indices
      .map(i => capped[i])
      .sort((a, b) => {
        const pa = parseNum(a.price), pb = parseNum(b.price);
        if (pa !== null && pb !== null && pa !== pb) return pa - pb;
        return String(b.published || "").localeCompare(String(a.published || ""));
      });

    const prices = members.map(m => parseNum(m.price)).filter(v => v !== null && v > 0);
    const minPrice = prices.length ? Math.min(...prices) : null;
    const maxPrice = prices.length ? Math.max(...prices) : null;
    const spreadPct = minPrice && maxPrice && minPrice > 0 ? Math.round(((maxPrice - minPrice) / minPrice) * 100) : 0;

    const topTokens = [...tokenCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([t]) => t)
      .slice(0, 2);
    const topSubtype = [...subtypeCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || "";
    const label = [...topTokens, topSubtype].filter((v, idx, arr) => v && arr.indexOf(v) === idx).join(" · ")
      || members[0].listing.slice(0, 14);
    const latestPublished = members.reduce((max, m) => (m.published > max ? m.published : max), "");
    const clusterId = "res_" + createHash("sha256").update(members.map(m => m.offer_id).sort().join(",")).digest("hex").slice(0, 12);

    const cluster = {
      cluster_id: clusterId,
      label,
      match_reason: hasVisual ? "visual" : "motif",
      match_label: hasVisual ? "视觉同款" : "同元素共振",
      shop_count: shops.size,
      item_count: members.length,
      min_price: minPrice !== null ? String(minPrice) : "",
      max_price: maxPrice !== null ? String(maxPrice) : "",
      price_spread_pct: spreadPct,
      latest_published: latestPublished,
      items: members.map(m => ({
        offer_id: m.offer_id,
        shop: m.shop,
        source: m.source,
        listing: m.listing,
        price: m.price,
        moq: m.moq || "",
        sales_count: m.sales_count >= 0 ? m.sales_count : null,
        published: m.published,
        image: m.image,
        url: m.url
      }))
    };
    clusters.push(cluster);

    const summary = {
      cluster_id: clusterId,
      label,
      match_reason: cluster.match_reason,
      match_label: cluster.match_label,
      shop_count: shops.size,
      item_count: members.length,
      min_price: cluster.min_price,
      max_price: cluster.max_price,
      price_spread_pct: spreadPct
    };
    for (const m of members) byOfferId.set(m.offer_id, summary);
  }

  clusters.sort((a, b) => b.shop_count - a.shop_count || b.item_count - a.item_count || b.latest_published.localeCompare(a.latest_published));
  return { clusters, byOfferId };
}

/** Build verified snapshot-delta pulse descriptor for one listing. */
function buildPulse(row, events = []) {
  const types = [];
  const priceNow = parseNum(row.price);
  const pricePrev = parseNum(row.prev_price);
  let priceDeltaPct = null;
  if (priceNow !== null && pricePrev !== null && pricePrev > 0 && priceNow !== pricePrev) {
    priceDeltaPct = Math.round(((priceNow - pricePrev) / pricePrev) * 1000) / 10;
    types.push(priceNow < pricePrev ? "price_drop" : "price_up");
  }

  const moqNow = parseNum(row.moq);
  const moqPrev = parseNum(row.prev_moq);
  if (moqNow !== null && moqPrev !== null && moqPrev > 0 && moqNow > 0 && moqNow < moqPrev) {
    types.push("moq_drop");
  }

  const salesCount = Number.isInteger(row.sales_count) && row.sales_count >= 0 ? row.sales_count : null;
  const prevSales = Number.isInteger(row.prev_sales_count) && row.prev_sales_count >= 0 ? row.prev_sales_count : null;
  const salesDelta = Number.isInteger(row.sales_delta) && row.sales_delta > 0 ? row.sales_delta : 0;
  if (salesDelta > 0) {
    types.push("sales_surge");
  }

  const hasCoverSwap = Boolean(row.prev_cover && row.cover && row.prev_cover !== row.cover);
  if (hasCoverSwap) {
    types.push("cover_swapped");
  }

  return {
    has_pulse: types.length > 0,
    types,
    sales_count: salesCount,
    prev_sales: prevSales,
    sales_delta: salesDelta,
    prev_price: pricePrev !== null ? String(row.prev_price) : "",
    price_delta_pct: priceDeltaPct,
    prev_moq: moqPrev !== null ? String(row.prev_moq) : "",
    prev_image: hasCoverSwap ? "/1688/new-arrivals/images/" + row.prev_cover : "",
    cover_changed_at: hasCoverSwap ? (row.cover_changed_at || "") : "",
    events: Array.isArray(events) ? events.slice(0, 6) : []
  };
}

/** Extract safe tenant-private catalog summary (no tenant_id/shop_id/sku_rows). */
function normalizeOwnProduct(record) {
  let payload = {};
  try {
    payload = typeof record.payload_json === "string" ? JSON.parse(record.payload_json) : (record.payload_json || {});
  } catch {}
  const title = String(payload.product_name || payload.title || "").trim();
  const cargo = String(payload.cargo_number || payload.merchant_code || "").trim();
  const prices = [];
  const directPrice = parseNum(payload.price);
  if (directPrice !== null && directPrice > 0) prices.push(directPrice);
  const skus = Array.isArray(payload.sku) ? payload.sku : (Array.isArray(payload.sku_rows) ? payload.sku_rows : []);
  for (const s of skus) {
    const p = parseNum(s?.sku_price ?? s?.price);
    if (p !== null && p > 0) prices.push(p);
  }
  const minPrice = prices.length ? Math.min(...prices) : null;
  return {
    platform_id: String(record.platform_id || ""),
    bound_offer_id: String(payload.bound_1688_platform_id || ""),
    title,
    cargo,
    min_price: minPrice,
    profile: extractJewelryProfile(title, minPrice)
  };
}

/** Match each competitor listing strictly against the caller tenant's own product catalog. */
function matchTenantCatalog(rows, ownProductRows = [], pulseMap = new Map()) {
  const ownList = ownProductRows.map(normalizeOwnProduct).filter(p => p.title || p.platform_id);
  const byOfferId = new Map();

  for (const row of rows) {
    if (!ownList.length) {
      byOfferId.set(row.offer_id, { status: "gap", label: "本店缺口" });
      continue;
    }
    const compProfile = extractJewelryProfile(row.listing, row.price, row.cover_dhash);
    let best = null;
    let bestMatch = null;
    for (const own of ownList) {
      if (own.platform_id === row.offer_id || (own.bound_offer_id && own.bound_offer_id === row.offer_id)) {
        best = own;
        bestMatch = { matched: true, reason: "exact_id", score: 100 };
        break;
      }
      if (!own.title) continue;
      const m = matchProfiles(compProfile, own.profile);
      if (m.matched && (!bestMatch || m.score > bestMatch.score)) {
        best = own;
        bestMatch = m;
      }
    }

    if (!best) {
      byOfferId.set(row.offer_id, { status: "gap", label: "本店缺口" });
      continue;
    }

    const compPrice = parseNum(row.price);
    const ownPrice = best.min_price;
    let priceDiffPct = null;
    if (compPrice !== null && compPrice > 0 && ownPrice !== null && ownPrice > 0) {
      priceDiffPct = Math.round(((compPrice - ownPrice) / ownPrice) * 1000) / 10;
    }

    const pulse = pulseMap.get(row.offer_id);
    const reasons = [];
    if (priceDiffPct !== null && priceDiffPct <= -10) {
      reasons.push(`竞对比本店低 ${Math.abs(priceDiffPct)}%`);
    }
    if (pulse?.types?.includes("sales_surge")) {
      reasons.push(`同款竞对销量 +${pulse.sales_delta}`);
    }
    if (pulse?.types?.includes("cover_swapped")) {
      reasons.push("同款竞对刚换主图测款");
    }

    const isThreat = reasons.length > 0;
    byOfferId.set(row.offer_id, {
      status: isThreat ? "threat" : "owned",
      label: isThreat ? (priceDiffPct !== null && priceDiffPct <= -10 ? `低 ${Math.abs(priceDiffPct)}%` : "同款预警") : "本店已有",
      own_platform_id: best.platform_id,
      own_title: best.title,
      own_cargo: best.cargo,
      own_price: ownPrice !== null ? String(ownPrice) : "",
      price_diff_pct: priceDiffPct,
      match_reason: bestMatch.reason,
      reasons
    });
  }

  return byOfferId;
}

module.exports = {
  computeCoverDhash,
  dhashDistance,
  extractJewelryProfile,
  matchProfiles,
  buildResonanceClusters,
  buildPulse,
  matchTenantCatalog
};
