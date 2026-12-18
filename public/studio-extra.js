const METAL_LIST = [
  { id: 'keep', name: '保持原电镀', short: '原电镀', hex: '', sw: 'sw-keep', isKeep: true },
  { id: 'silver', name: '白金银', short: '白金银', hex: '#e5e7eb', sw: 'sw-silver' },
  { id: '14k', name: '14K浅金', short: '14K浅金', hex: '#f3d479', sw: 'sw-14k' },
  { id: '18k', name: '18K金', short: '18K金', hex: '#e5b849', sw: 'sw-gold' },
  { id: 'champagne', name: '香槟金', short: '香槟金', hex: '#dfc5a2', sw: 'sw-champagne' },
  { id: 'rose', name: '玫瑰金', short: '玫瑰金', hex: '#e6a08c', sw: 'sw-rose' },
  { id: 'coffee', name: '咖啡金', short: '咖啡金', hex: '#8e6748', sw: 'sw-coffee' },
  { id: 'black', name: '枪黑色', short: '枪黑', hex: '#27272a', sw: 'sw-black' },
  { id: 'vintage', name: '复古做旧银', short: '复古银', hex: '#71717a', sw: 'sw-vintage' }
];

const METAL_FINISHES = ['镜面抛光', '拉丝哑光', '喷砂磨砂', '复古做旧'];

const GEM_LIST = [
  { id: 'keep', name: '保持原色', short: '原色', hex: '', isKeep: true },
  { id: 'white', name: '透明白钻', short: '白钻', hex: '#f4f4f5' },
  { id: 'pink', name: '浅粉钻', short: '浅粉', hex: '#f9a8d4' },
  { id: 'rose', name: '玫红钻', short: '玫红', hex: '#ec4899' },
  { id: 'ruby', name: '红宝石', short: '红宝', hex: '#dc2626' },
  { id: 'ice', name: '冰蓝钻', short: '冰蓝', hex: '#7dd3fc' },
  { id: 'royal', name: '深蓝宝石', short: '深蓝', hex: '#2563eb' },
  { id: 'turq', name: '绿松石蓝', short: '松石', hex: '#22d3ee' },
  { id: 'olive', name: '橄榄绿', short: '橄榄绿', hex: '#84cc16' },
  { id: 'emerald', name: '祖母绿', short: '祖母绿', hex: '#10b981' },
  { id: 'lavender', name: '浅紫钻', short: '浅紫', hex: '#c4b5fd' },
  { id: 'citrine', name: '柠檬黄', short: '柠檬黄', hex: '#fde047' },
  { id: 'black', name: '黑钻', short: '黑钻', hex: '#27272a' }
];

const GEM_MATS = ['锆石', '蛋面', '珍珠', '猫眼'];

const QUICK_METALS = METAL_LIST.filter(m => ['14k', '18k', 'champagne', 'rose', 'coffee', 'black'].includes(m.id));
const QUICK_GEMS = GEM_LIST.filter(g => ['pink', 'rose', 'ruby', 'ice', 'turq', 'olive'].includes(g.id));

const PINBAN_METALS = [
  { id: '银色', label: '银色', sw: 'sw-silver' },
  { id: '18K金', label: '18K金', sw: 'sw-gold' },
  { id: '玫瑰金', label: '玫瑰金', sw: 'sw-rose' },
  { id: '枪黑色', label: '枪黑', sw: 'sw-black' }
];

const PATH_MARKERS = [
  { stroke: '#ff1e42', glow: 'rgba(255,30,66,0.34)', name: '亮红色粗实线路径' },
  { stroke: '#2563eb', glow: 'rgba(37,99,235,0.34)', name: '亮蓝色粗实线路径' },
  { stroke: '#16a34a', glow: 'rgba(22,163,74,0.34)', name: '亮绿色粗实线路径' },
  { stroke: '#9333ea', glow: 'rgba(147,51,234,0.34)', name: '亮紫色粗实线路径' }
];

let dragJustEnded = false;

function buildSmoothSvgPath(pts) {
  if (!pts || pts.length < 2) return '';
  if (pts.length === 2) {
    return `M ${pts[0].x} ${pts[0].y} L ${pts[1].x} ${pts[1].y}`;
  }
  let d = `M ${pts[0].x} ${pts[0].y}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(pts.length - 1, i + 2)];
    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = p1.y + (p2.y - p0.y) / 6;
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = p2.y - (p3.y - p1.y) / 6;
    d += ` C ${cp1x.toFixed(2)} ${cp1y.toFixed(2)}, ${cp2x.toFixed(2)} ${cp2y.toFixed(2)}, ${p2.x} ${p2.y}`;
  }
  return d;
}

function drawSmoothCanvasPath(g, pts, size) {
  if (!pts || pts.length < 2) return;
  const px = (v) => (v / 100) * size;
  g.beginPath();
  g.moveTo(px(pts[0].x), px(pts[0].y));
  if (pts.length === 2) {
    g.lineTo(px(pts[1].x), px(pts[1].y));
    return;
  }
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(pts.length - 1, i + 2)];
    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = p1.y + (p2.y - p0.y) / 6;
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = p2.y - (p3.y - p1.y) / 6;
    g.bezierCurveTo(px(cp1x), px(cp1y), px(cp2x), px(cp2y), px(p2.x), px(p2.y));
  }
}

async function renderPenGuideDataUrl(imgUrl, pathSpecs) {
  const size = 1024;
  const img = await new Promise((resolve, reject) => {
    const im = new Image();
    im.crossOrigin = 'anonymous';
    im.onload = () => resolve(im);
    im.onerror = () => reject(new Error('加载白底原图失败'));
    im.src = imgUrl;
  });

  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const g = canvas.getContext('2d');
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, size, size);

  // Exact object-fit: contain matching .rcm-stage img (padding: 0)
  const scale = Math.min(size / img.naturalWidth, size / img.naturalHeight);
  const dw = img.naturalWidth * scale;
  const dh = img.naturalHeight * scale;
  const dx = (size - dw) / 2;
  const dy = (size - dh) / 2;
  g.drawImage(img, dx, dy, dw, dh);

  for (const spec of pathSpecs) {
    const pts = spec.points || [];
    if (pts.length < 2) continue;
    const marker = PATH_MARKERS[spec.markerIdx % PATH_MARKERS.length];

    g.save();
    g.lineCap = 'round';
    g.lineJoin = 'round';

    // Outer translucent glow
    drawSmoothCanvasPath(g, pts, size);
    g.strokeStyle = marker.glow;
    g.lineWidth = 28;
    g.stroke();

    // Crisp solid core spine line
    drawSmoothCanvasPath(g, pts, size);
    g.strokeStyle = marker.stroke;
    g.lineWidth = 11;
    g.stroke();

    // Clear anchor dots along the spine
    for (const pt of pts) {
      const cx = (pt.x / 100) * size;
      const cy = (pt.y / 100) * size;
      g.beginPath();
      g.arc(cx, cy, 9, 0, Math.PI * 2);
      g.fillStyle = '#ffffff';
      g.fill();
      g.lineWidth = 4;
      g.strokeStyle = marker.stroke;
      g.stroke();
    }
    g.restore();
  }

  return canvas.toDataURL('image/png');
}

let ctx = null;

const pbUi = {
  mode: 'single', // 'single' | 'batch'
  selM: [],
  selB: ['none'],
  selC: [],
  joint1: 'direct', // 'direct' | 'oval' | 'vert'
  joint2: 'vert',   // 'direct' | 'oval' | 'vert'
  tightness: 10,    // positive clean gap (4..24), strictly 0-clipping!
  metal: '银色',
  scale: 100,
  uploadSlot: 'main'
};

const cutoutCache = new Map(); // url -> Promise<{ canvas, w, h }>

function loadCutoutAsset(url) {
  if (!url) return Promise.resolve(null);
  if (cutoutCache.has(url)) return cutoutCache.get(url);

  const prom = new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      try {
        const maxDim = 640;
        const sc = Math.min(1, maxDim / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
        const w = Math.max(1, Math.round(img.naturalWidth * sc));
        const h = Math.max(1, Math.round(img.naturalHeight * sc));
        const c = document.createElement('canvas');
        c.width = w; c.height = h;
        const g = c.getContext('2d', { willReadFrequently: true });
        g.drawImage(img, 0, 0, w, h);
        const id = g.getImageData(0, 0, w, h);
        const d = id.data;
        const total = w * h;
        const isBg = new Uint8Array(total);
        const queue = new Int32Array(total);
        let qh = 0, qt = 0;

        const isNearWhite = (idx, minV, maxChroma) => {
          const o = idx * 4;
          if (d[o + 3] < 20) return true;
          const r = d[o], gr = d[o + 1], b = d[o + 2];
          const mn = r < gr ? (r < b ? r : b) : (gr < b ? gr : b);
          const mx = r > gr ? (r > b ? r : b) : (gr > b ? gr : b);
          return mn >= minV && (mx - mn) <= maxChroma;
        };

        // 1. 4-edge BFS exterior white background removal
        const tryPush = (idx) => {
          if (!isBg[idx] && isNearWhite(idx, 232, 18)) {
            isBg[idx] = 1;
            queue[qt++] = idx;
          }
        };
        for (let x = 0; x < w; x++) { tryPush(x); tryPush((h - 1) * w + x); }
        for (let y = 0; y < h; y++) { tryPush(y * w); tryPush(y * w + (w - 1)); }
        while (qh < qt) {
          const cur = queue[qh++];
          const x = cur % w, y = (cur - x) / w;
          if (x > 0) tryPush(cur - 1);
          if (x + 1 < w) tryPush(cur + 1);
          if (y > 0) tryPush(cur - w);
          if (y + 1 < h) tryPush(cur + w);
        }

        // 2. Remove enclosed pure-white ring holes / hollow cavities (>= 36px pure white islands)
        const seenCav = new Uint8Array(total);
        const cavBuf = new Int32Array(total);
        for (let i = 0; i < total; i++) {
          if (isBg[i] || seenCav[i]) continue;
          if (!isNearWhite(i, 246, 8)) continue;
          let ch = 0, ct = 0;
          seenCav[i] = 1;
          cavBuf[ct++] = i;
          while (ch < ct) {
            const cur = cavBuf[ch++];
            const x = cur % w, y = (cur - x) / w;
            const checkN = (ni) => {
              if (!isBg[ni] && !seenCav[ni] && isNearWhite(ni, 243, 10)) {
                seenCav[ni] = 1;
                cavBuf[ct++] = ni;
              }
            };
            if (x > 0) checkN(cur - 1);
            if (x + 1 < w) checkN(cur + 1);
            if (y > 0) checkN(cur - w);
            if (y + 1 < h) checkN(cur + w);
          }
          if (ct >= 36) {
            for (let k = 0; k < ct; k++) isBg[cavBuf[k]] = 1;
          }
        }

        // 3. Apply alpha & tight bounding box
        let minX = w, minY = h, maxX = -1, maxY = -1;
        for (let i = 0; i < total; i++) {
          if (isBg[i]) {
            d[i * 4 + 3] = 0;
          } else {
            const o = i * 4;
            const mn = Math.min(d[o], d[o + 1], d[o + 2]);
            // Soft fringe anti-alias on pixels touching bg
            const x = i % w, y = (i - x) / w;
            const touchesBg = (x > 0 && isBg[i - 1]) || (x + 1 < w && isBg[i + 1]) || (y > 0 && isBg[i - w]) || (y + 1 < h && isBg[i + w]);
            if (touchesBg && mn > 215) {
              d[o + 3] = Math.round(d[o + 3] * Math.max(0.15, (252 - mn) / 38));
            }
            if (d[o + 3] > 28) {
              if (x < minX) minX = x;
              if (x > maxX) maxX = x;
              if (y < minY) minY = y;
              if (y > maxY) maxY = y;
            }
          }
        }
        g.putImageData(id, 0, 0);

        if (maxX < minX || maxY < minY) {
          resolve({ canvas: c, w, h });
          return;
        }
        const pad = 2;
        const bx = Math.max(0, minX - pad);
        const by = Math.max(0, minY - pad);
        const bw = Math.min(w - bx, (maxX - minX + 1) + pad * 2);
        const bh = Math.min(h - by, (maxY - minY + 1) + pad * 2);
        const trimmed = document.createElement('canvas');
        trimmed.width = bw; trimmed.height = bh;
        trimmed.getContext('2d').drawImage(c, bx, by, bw, bh, 0, 0, bw, bh);
        resolve({ canvas: trimmed, w: bw, h: bh });
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = url;
  });

  cutoutCache.set(url, prom);
  return prom;
}

function drawVerticalJumpRing(g, cx, topY, rw, rh, metal = '银色') {
  const palettes = {
    '18K金': ['#784b06', '#eab308', '#fef9c3', '#f59e0b', '#6b4104'],
    '玫瑰金': ['#7c3525', '#e6a08c', '#fff1ec', '#d97b66', '#6d2a1b'],
    '枪黑色': ['#111114', '#52525b', '#d4d4d8', '#3f3f46', '#09090b'],
    '银色': ['#52525b', '#d4d4d8', '#ffffff', '#a1a1aa', '#3f3f46']
  };
  const cols = palettes[metal] || palettes['银色'];
  const x = cx - rw / 2;
  const r = rw / 2;

  g.save();
  // Soft shadow behind the vertical cylinder
  g.shadowColor = 'rgba(0,0,0,0.22)';
  g.shadowBlur = Math.max(2, rw * 0.45);
  g.shadowOffsetY = 1;

  // Rounded vertical capsule path
  g.beginPath();
  g.moveTo(x + r, topY);
  g.lineTo(x + rw - r, topY);
  g.arc(cx, topY + r, r, -Math.PI / 2, 0);
  g.lineTo(x + rw, topY + rh - r);
  g.arc(cx, topY + rh - r, r, 0, Math.PI);
  g.lineTo(x, topY + r);
  g.arc(cx, topY + r, r, Math.PI, -Math.PI / 2);
  g.closePath();

  const grad = g.createLinearGradient(x, topY, x + rw, topY);
  grad.addColorStop(0, cols[0]);
  grad.addColorStop(0.24, cols[1]);
  grad.addColorStop(0.5, cols[2]);
  grad.addColorStop(0.76, cols[3]);
  grad.addColorStop(1, cols[4]);
  g.fillStyle = grad;
  g.fill();

  g.shadowColor = 'transparent';
  g.lineWidth = Math.max(1, rw * 0.08);
  g.strokeStyle = 'rgba(0,0,0,0.28)';
  g.stroke();

  // Inner metallic vertical reflection groove
  const gx = cx - rw * 0.12;
  g.beginPath();
  g.moveTo(gx, topY + r * 0.9);
  g.lineTo(gx, topY + rh - r * 0.9);
  g.strokeStyle = 'rgba(255,255,255,0.68)';
  g.lineWidth = Math.max(1, rw * 0.16);
  g.lineCap = 'round';
  g.stroke();
  g.restore();
}

async function renderPinbanCompositeToCanvas(canvas, spec) {
  const size = spec.size || 600;
  canvas.width = size;
  canvas.height = size;
  const g = canvas.getContext('2d');
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, size, size);

  const [mA, bA, cA, rA] = await Promise.all([
    loadCutoutAsset(spec.mainUrl),
    spec.midUrl ? loadCutoutAsset(spec.midUrl) : Promise.resolve(null),
    loadCutoutAsset(spec.bottomUrl),
    spec.ringUrl ? loadCutoutAsset(spec.ringUrl) : Promise.resolve(null)
  ]);
  if (!mA || !cA) return false;

  const gap = Math.max(4, Number(spec.tightness) || 10);
  const cScaleFactor = (Number(spec.scale) || 100) / 100;

  // Normalized geometry units
  const mRatio = 132 / Math.max(mA.w * 0.88, mA.h);
  const mw = mA.w * mRatio, mh = mA.h * mRatio;

  let bw = 0, bh = 0;
  if (bA) {
    const bRatio = 152 / Math.max(bA.w * 0.88, bA.h);
    bw = bA.w * bRatio; bh = bA.h * bRatio;
  }

  const cRatio = (188 * cScaleFactor) / Math.max(cA.w * 1.12, cA.h);
  const cw = cA.w * cRatio, ch = cA.h * cRatio;

  // Build strictly ZERO-CLIPPING vertical stack (positive white gaps between all elements!)
  const layers = []; // { kind: 'img'|'oval'|'vert', asset?, y, w, h, z }
  let curY = 0;
  layers.push({ kind: 'img', asset: mA, w: mw, h: mh, y: curY, z: 2 });
  curY += mh;

  const addJointAndNext = (jointMode, nextAsset, nw, nh) => {
    if (jointMode === 'oval') {
      const rw = 34;
      const rh = rA ? rw * (rA.h / rA.w) : 24;
      const subGap = Math.max(3, gap * 0.65);
      curY += subGap;
      layers.push({ kind: 'oval', asset: rA, w: rw, h: rh, y: curY, z: 2 });
      curY += rh + subGap;
      layers.push({ kind: 'img', asset: nextAsset, w: nw, h: nh, y: curY, z: 2 });
      curY += nh;
    } else if (jointMode === 'vert') {
      const rw = 10;
      const rh = 28;
      const subGap = Math.max(3, gap * 0.65);
      curY += subGap;
      layers.push({ kind: 'vert', w: rw, h: rh, y: curY, z: 2 });
      curY += rh + subGap;
      layers.push({ kind: 'img', asset: nextAsset, w: nw, h: nh, y: curY, z: 2 });
      curY += nh;
    } else {
      // 'direct': clean zero-clip gap; AI pulls & interlocks 90° referencing real photo
      curY += gap;
      layers.push({ kind: 'img', asset: nextAsset, w: nw, h: nh, y: curY, z: 2 });
      curY += nh;
    }
  };

  if (bA) {
    addJointAndNext(spec.joint1 || 'direct', bA, bw, bh);
    addJointAndNext(spec.joint2 || 'vert', cA, cw, ch);
  } else {
    addJointAndNext(spec.joint1 || 'direct', cA, cw, ch);
  }

  // Fit entire stack inside 84% of canvas centered cleanly
  let minY = Infinity, maxY = -Infinity, maxW = 0;
  for (const ly of layers) {
    if (ly.y < minY) minY = ly.y;
    if (ly.y + ly.h > maxY) maxY = ly.y + ly.h;
    if (ly.w > maxW) maxW = ly.w;
  }
  const totalH = Math.max(1, maxY - minY);
  const totalW = Math.max(1, maxW);
  const fit = Math.min((size * 0.84) / totalH, (size * 0.78) / totalW);
  const cx = size / 2;
  const offY = (size - totalH * fit) / 2 - minY * fit;

  // Draw sorted by z-order so connectors interleave naturally
  layers.sort((a, b) => a.z - b.z);
  for (const ly of layers) {
    const dw = ly.w * fit;
    const dh = ly.h * fit;
    const dx = cx - dw / 2;
    const dy = offY + ly.y * fit;
    if (ly.kind === 'img' && ly.asset) {
      g.drawImage(ly.asset.canvas, dx, dy, dw, dh);
    } else if (ly.kind === 'oval') {
      if (ly.asset) {
        g.drawImage(ly.asset.canvas, dx, dy, dw, dh);
      } else {
        g.save();
        g.beginPath();
        g.ellipse(cx, dy + dh / 2, dw / 2, dh / 2, 0, 0, Math.PI * 2);
        g.lineWidth = Math.max(2, dw * 0.14);
        g.strokeStyle = '#9ca3af';
        g.stroke();
        g.restore();
      }
    } else if (ly.kind === 'vert') {
      drawVerticalJumpRing(g, cx, dy, dw, dh, spec.metal || '银色');
    }
  }
  return true;
}

let pbPreviewSeq = 0;
async function refreshPinbanLiveCanvas() {
  const canvas = document.getElementById('pbLiveCanvas');
  if (!canvas || !ctx?.ui?.state) return;
  const parts = ctx.ui.state.pinbanParts || {};
  const m = (parts.main || []).find(x => x.id === pbUi.selM[0]);
  const b = pbUi.selB[0] && pbUi.selB[0] !== 'none' ? (parts.mid || []).find(x => x.id === pbUi.selB[0]) : null;
  const c = (parts.bottom || []).find(x => x.id === pbUi.selC[0]);
  if (!m || !c) return;
  const seq = ++pbPreviewSeq;
  const tmp = document.createElement('canvas');
  const ok = await renderPinbanCompositeToCanvas(tmp, {
    mainUrl: m.url,
    midUrl: b ? b.url : '',
    bottomUrl: c.url,
    ringUrl: parts.ringUrl || '',
    joint1: pbUi.joint1,
    joint2: pbUi.joint2,
    scale: pbUi.scale,
    tightness: pbUi.tightness,
    metal: pbUi.metal,
    size: 560
  });
  if (!ok || seq !== pbPreviewSeq) return;
  const live = document.getElementById('pbLiveCanvas');
  if (!live) return;
  live.width = tmp.width;
  live.height = tmp.height;
  live.getContext('2d').drawImage(tmp, 0, 0);
}

const rcm = {
  open: false,
  prodId: null,
  tab: 'metal', // 'metal' | 'gem'
  wholeMetal: { ...METAL_LIST[0], finish: '镜面抛光' },
  metalDraft: {}, // zoneId -> { ...metal, finish }
  activeMetalTarget: 'whole',
  wholeGem: { ...GEM_LIST[0], mat: '锆石' },
  gemDraft: {}, // zoneId -> { ...gem, mat }
  activeGemId: null,
  gemRule: 'all', // 'all' | 'one' | 'grad' | 'contrast' | 'custom'
  gemPalette: null
};

const colDlg = {
  open: false,
  mode: 'add', // 'add' | 'config'
  name: '',
  metal: { ...METAL_LIST[0], finish: '镜面抛光' },
  gem: { ...GEM_LIST[2], mat: '锆石' },
  rule: 'all'
};

/* ---------- Dark Glass Custom HSV Color Picker ---------- */
const cp = { open: false, h: 330, s: 0.75, v: 0.92, onChange: null };

function hexToHsv(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return { h: 330, s: 0.75, v: 0.92 };
  const r = parseInt(m[1].slice(0, 2), 16) / 255;
  const g = parseInt(m[1].slice(2, 4), 16) / 255;
  const b = parseInt(m[1].slice(4, 6), 16) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  let h = 0;
  if (d !== 0) {
    if (max === r) h = 60 * (((g - b) / d) % 6);
    else if (max === g) h = 60 * ((b - r) / d + 2);
    else h = 60 * ((r - g) / d + 4);
  }
  if (h < 0) h += 360;
  return { h, s: max === 0 ? 0 : d / max, v: max };
}

function hsvToHex(h, s, v) {
  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;
  let r = 0, g = 0, b = 0;
  if (h < 60) { r = c; g = x; }
  else if (h < 120) { r = x; g = c; }
  else if (h < 180) { g = c; b = x; }
  else if (h < 240) { g = x; b = c; }
  else if (h < 300) { r = x; b = c; }
  else { r = c; b = x; }
  const to2 = (n) => Math.round((n + m) * 255).toString(16).padStart(2, '0');
  return `#${to2(r)}${to2(g)}${to2(b)}`;
}

function syncDarkPickerDom() {
  const svBox = document.getElementById('cpSvBox');
  const svThumb = document.getElementById('cpSvThumb');
  const hueThumb = document.getElementById('cpHueThumb');
  const prev = document.getElementById('cpPreview');
  const inp = document.getElementById('cpHexInput');
  if (!svBox) return;
  const hex = hsvToHex(cp.h, cp.s, cp.v);
  svBox.style.background = `hsl(${Math.round(cp.h)}, 100%, 50%)`;
  svThumb.style.left = `${(cp.s * 100).toFixed(1)}%`;
  svThumb.style.top = `${((1 - cp.v) * 100).toFixed(1)}%`;
  hueThumb.style.left = `${((cp.h / 360) * 100).toFixed(1)}%`;
  prev.style.background = hex;
  if (document.activeElement !== inp) inp.value = hex.toUpperCase();
}

function openDarkColorPicker(anchorEl, initialHex, onChange) {
  const pop = document.getElementById('darkColorPicker');
  if (!pop) return;
  const hsv = hexToHsv(initialHex || '#ec4899');
  cp.h = hsv.h; cp.s = hsv.s; cp.v = hsv.v;
  cp.onChange = onChange;
  cp.open = true;
  pop.classList.add('open');
  syncDarkPickerDom();

  const rect = anchorEl.getBoundingClientRect();
  const pw = 236, ph = 216;
  let left = rect.left + rect.width / 2 - pw / 2;
  let top = rect.top - ph - 10;
  if (top < 12) top = rect.bottom + 10;
  left = Math.max(12, Math.min(window.innerWidth - pw - 12, left));
  top = Math.max(12, Math.min(window.innerHeight - ph - 12, top));
  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;
}

function closeDarkColorPicker() {
  cp.open = false;
  cp.onChange = null;
  document.getElementById('darkColorPicker')?.classList.remove('open');
}

function initDarkColorPickerEvents() {
  const pop = document.getElementById('darkColorPicker');
  const svBox = document.getElementById('cpSvBox');
  const hueBar = document.getElementById('cpHueBar');
  const hexInp = document.getElementById('cpHexInput');
  if (!pop || !svBox || !hueBar) return;

  const emit = () => {
    syncDarkPickerDom();
    if (cp.onChange) cp.onChange(hsvToHex(cp.h, cp.s, cp.v));
  };

  const bindDrag = (el, updateFn) => {
    el.onpointerdown = (e) => {
      e.preventDefault();
      e.stopPropagation();
      const apply = (ev) => {
        const r = el.getBoundingClientRect();
        const x = Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width));
        const y = Math.max(0, Math.min(1, (ev.clientY - r.top) / r.height));
        updateFn(x, y);
        emit();
      };
      apply(e);
      const onMove = (ev) => apply(ev);
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    };
  };

  bindDrag(svBox, (x, y) => { cp.s = x; cp.v = 1 - y; });
  bindDrag(hueBar, (x) => { cp.h = Math.min(359.9, x * 360); });

  hexInp.oninput = () => {
    const val = hexInp.value.trim();
    if (/^#?[0-9a-f]{6}$/i.test(val)) {
      const hsv = hexToHsv(val);
      cp.h = hsv.h; cp.s = hsv.s; cp.v = hsv.v;
      emit();
    }
  };
  document.getElementById('cpDone').onclick = closeDarkColorPicker;
  document.addEventListener('pointerdown', (e) => {
    if (!cp.open) return;
    if (e.target.closest('#darkColorPicker') || e.target.closest('[data-open-picker]')) return;
    closeDarkColorPicker();
  });
}

function isDarkHex(hex) {
  if (!hex || hex[0] !== '#' || hex.length < 7) return false;
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return (r * 0.299 + g * 0.587 + b * 0.114) < 145;
}

export function initStudioExtra(context) {
  ctx = context;

  // Pinban part uploader
  const pbInput = document.getElementById('fileAddPinbanPart');
  if (pbInput) {
    pbInput.onchange = async (e) => {
      const files = ctx.filterImageFiles(e.target.files);
      e.target.value = '';
      if (!files.length) return;
      ctx.showToast(`正在上传 ${files.length} 个零件...`);
      const items = await Promise.all(files.map(async f => ({
        filename: f.name,
        name: f.name.replace(/\.[^.]+$/, ''),
        dataUrl: await ctx.readFileAsDataUrl(f)
      })));
      await ctx.api('/api/pinban/parts', 'POST', { slot: pbUi.uploadSlot, items });
      ctx.showToast(`已上传 ${files.length} 个零件`);
      await ctx.fetchState();
    };
  }

  // Recolor product uploader
  const rcInput = document.getElementById('fileAddRecolorProds');
  if (rcInput) {
    rcInput.onchange = async (e) => {
      const files = ctx.filterImageFiles(e.target.files);
      e.target.value = '';
      if (!files.length) return;
      ctx.showToast(`正在上传 ${files.length} 张白底原款...`);
      const items = await Promise.all(files.map(async f => ({
        filename: f.name,
        name: f.name.replace(/\.[^.]+$/, ''),
        dataUrl: await ctx.readFileAsDataUrl(f)
      })));
      await ctx.api('/api/recolor/products', 'POST', { items });
      ctx.showToast(`已导入 ${files.length} 张换色原款`);
      await ctx.fetchState();
    };
  }

  // Modal static controls
  document.getElementById('rcmClose').onclick = closeRecolorZoneModal;
  document.getElementById('rcmCancel').onclick = closeRecolorZoneModal;
  document.getElementById('recolorZoneModal').onclick = (e) => {
    if (e.target.id === 'recolorZoneModal') closeRecolorZoneModal();
  };
  document.getElementById('rcmToolMetal').onclick = () => { rcm.tab = 'metal'; renderRecolorZoneModal(); };
  document.getElementById('rcmToolGem').onclick = () => { rcm.tab = 'gem'; renderRecolorZoneModal(); };
  document.getElementById('rcmAiDetect').onclick = triggerModalAiDetect;
  document.getElementById('rcmUndoPt').onclick = undoLastPenAnchor;
  document.getElementById('rcmClearPins').onclick = clearModalActivePins;
  document.getElementById('rcmStage').onclick = onModalStageClick;
  document.getElementById('rcmSaveTpl').onclick = saveModalAsTemplate;
  document.getElementById('rcmApply').onclick = applyModalAndGenerate;

  // Add custom col / config modal controls
  document.getElementById('addRcColClose').onclick = closeAddColModal;
  document.getElementById('addRcColCancel').onclick = closeAddColModal;
  document.getElementById('addRecolorColModal').onclick = (e) => {
    if (e.target.id === 'addRecolorColModal') closeAddColModal();
  };
  document.getElementById('addRcColConfirm').onclick = confirmAddCustomCol;

  initDarkColorPickerEvents();
}

export function closeExtraModals() {
  closeDarkColorPicker();
  closeRecolorZoneModal();
  closeAddColModal();
}

/* ============================================================================
   TAB 1: 配件拼版 (Accessory Pinban)
============================================================================ */
function ensurePbSelections() {
  const parts = ctx.ui.state?.pinbanParts || { main: [], mid: [], bottom: [] };
  const mIds = new Set((parts.main || []).map(x => x.id));
  const bIds = new Set(['none', ...(parts.mid || []).map(x => x.id)]);
  const cIds = new Set((parts.bottom || []).map(x => x.id));

  pbUi.selM = pbUi.selM.filter(id => mIds.has(id));
  pbUi.selB = pbUi.selB.filter(id => bIds.has(id));
  pbUi.selC = pbUi.selC.filter(id => cIds.has(id));

  if (!pbUi.selM.length && parts.main?.length) pbUi.selM = [parts.main[0].id];
  if (!pbUi.selB.length) pbUi.selB = ['none'];
  if (!pbUi.selC.length && parts.bottom?.length) pbUi.selC = [parts.bottom[0].id];
}

export function renderPinbanWorkspace() {
  const wrap = document.getElementById('pinbanScroll');
  if (!wrap || !ctx?.ui?.state) return;
  const { esc, DL_ICON } = ctx;
  const parts = ctx.ui.state.pinbanParts || { main: [], mid: [], bottom: [], ringUrl: '' };
  const items = ctx.ui.state.pinbanItems || [];
  ensurePbSelections();

  const firstM = (parts.main || []).find(x => x.id === pbUi.selM[0]);
  const firstB = pbUi.selB[0] && pbUi.selB[0] !== 'none' ? (parts.mid || []).find(x => x.id === pbUi.selB[0]) : null;
  const firstC = (parts.bottom || []).find(x => x.id === pbUi.selC[0]);
  const comboCount = pbUi.selM.length * Math.max(1, pbUi.selB.length) * pbUi.selC.length;
  const hasParts = (parts.main?.length || 0) > 0 && (parts.bottom?.length || 0) > 0;

  const renderSlot = (slotKey, num, title, list, selArr, includeNone = false) => {
    const noneTile = includeNone ? `
      <div class="pb-part-tile none-tile ${selArr.includes('none') ? 'selected' : ''}" data-pb-pick="${slotKey}" data-id="none">
        <span>无 B 件</span>
        <span style="font-size:9px;color:var(--text-3);">2件直连</span>
      </div>
    ` : '';
    const tiles = (list || []).map(part => `
      <div class="pb-part-tile ${selArr.includes(part.id) ? 'selected' : ''}" data-pb-pick="${slotKey}" data-id="${esc(part.id)}" title="${esc(part.name)}">
        <button class="pb-part-del" data-pb-del-part="${slotKey}::${esc(part.id)}" title="删除零件">×</button>
        <img class="pb-part-img" src="${part.url}" alt="${esc(part.name)}" loading="lazy" />
        <div class="pb-part-name">${esc(part.name)}</div>
      </div>
    `).join('');
    return `
      <div class="pb-slot-group">
        <div class="pb-slot-head">
          <span class="pb-slot-title"><span class="pb-slot-num">${num}</span>${title}</span>
          <button class="btn btn-sm" data-pb-upload="${slotKey}">+ 上传</button>
        </div>
        <div class="pb-part-grid">${noneTile}${tiles || (!includeNone ? `<div style="grid-column:1/-1;font-size:11px;color:var(--text-3);padding:10px;text-align:center;border:1px dashed var(--border);border-radius:8px;">暂无素材，点上传或导入样例</div>` : '')}</div>
      </div>
    `;
  };

  const galleryHtml = items.length ? items.map(it => {
    const cls = [
      'pb-card',
      it.deleted ? 'is-deleted' : '',
      it.status === 'failed' ? 'is-failed' : '',
      (it.versions?.length > 1) ? 'has-multi' : ''
    ].filter(Boolean).join(' ');

    let mediaHtml = '';
    let isDarkBg = false;
    if (it.deleted) {
      isDarkBg = true;
      mediaHtml = `<div class="cell-state-box"><div class="state-title">已删除</div><button class="btn btn-sm" data-pb-act="restore" data-id="${it.id}">恢复</button></div>`;
    } else if (it.status === 'running' || it.status === 'queued') {
      isDarkBg = true;
      mediaHtml = ctx.renderProgressCellInner(`data-ring-pb="${it.id}"`, it, `data-pb-act="cancel" data-id="${it.id}"`);
    } else if (it.status === 'failed') {
      isDarkBg = true;
      mediaHtml = `
        <button class="cell-del" data-pb-act="del" data-id="${it.id}" style="opacity:0.8;">×</button>
        <div class="cell-state-box">
          <div class="cell-failed-title">拼版失败</div>
          <div class="state-desc" title="${esc(it.errorMsg)}">${esc(it.errorMsg || '请求超时')}</div>
          <button class="btn btn-sm btn-danger" data-pb-act="run" data-id="${it.id}">重跑</button>
        </div>
      `;
    } else if (!it.versions?.length) {
      isDarkBg = true;
      mediaHtml = `
        <button class="cell-del" data-pb-act="del" data-id="${it.id}" style="opacity:0.8;">×</button>
        <div class="cell-state-box">
          <div class="state-title">待生成</div>
          <button class="btn btn-sm btn-primary" data-pb-act="run" data-id="${it.id}">生成</button>
        </div>
      `;
    } else {
      const v = it.versions[it.activeVer] || it.versions[it.versions.length - 1];
      const url = v.jpgUrl || v.url;
      const verPills = it.versions.length > 1
        ? it.versions.map((vo, idx) => `<button class="ver-pill ${idx === it.activeVer ? 'active' : ''}" data-pb-act="set-ver" data-id="${it.id}" data-ver="${idx}">v${vo.ver}</button>`).join('')
        : '';
      mediaHtml = `
        <img src="${url}" alt="${esc(it.label)}" loading="lazy" />
        <button class="cell-del" data-pb-act="del" data-id="${it.id}" title="删除">×</button>
        <button class="cell-dl" data-pb-act="dl" data-id="${it.id}" title="单独下载">${DL_ICON}</button>
        <div class="cell-bottom">
          <div class="ver-pills">${verPills}</div>
          <div class="cell-hover-only">
            <button class="cell-act" data-pb-act="open-lb" data-id="${it.id}">改图</button>
          </div>
        </div>
      `;
    }

    const doneReady = !it.deleted && it.status === 'done' && it.versions?.length > 0;
    return `
      <div class="${cls}">
        <div class="pb-card-media ${isDarkBg ? 'is-dark-bg' : ''}" data-pb-dbl="${it.id}">${mediaHtml}</div>
        <div class="pb-card-foot">
          <div class="pb-card-title" title="${esc(it.label)}">${esc(it.label)}</div>
          <div class="pb-card-sub">
            <span>${esc(it.id)} · ${esc(it.metal)} · 吊坠${it.scale || 100}%</span>
            <button style="color:var(--text-3);font-size:11px;" data-pb-act="hard-del" data-id="${it.id}" title="彻底移除">删</button>
          </div>
          ${doneReady ? `
            <div class="pb-handoff-row">
              <button class="pb-handoff-btn" data-pb-act="to-recolor" data-id="${it.id}">去换色 →</button>
              <button class="pb-handoff-btn" data-pb-act="to-scene" data-id="${it.id}">去换场景 →</button>
            </div>
          ` : ''}
        </div>
      </div>
    `;
  }).join('') : `
    <div class="sku-empty-box">
      <div style="font-size:14px;font-weight:600;color:var(--text);">配件拼版出图区</div>
      <div style="font-size:12px;">在左侧选好「主件 + B件(可选) + C件」，点立即生成，成图可直接送去换色或换场景</div>
      ${!hasParts ? `<button class="btn btn-primary" id="btnPbSeedEmpty">导入样例配件素材</button>` : ''}
    </div>
  `;

  const jointOpts = [
    { id: 'direct', label: '直扣' },
    { id: 'oval', label: '椭圆环 O' },
    { id: 'vert', label: '侧竖环 |' }
  ];
  const hasMidSelected = pbUi.selB.some(id => id !== 'none');
  const j1Label = hasMidSelected ? '接缝1（主→B）' : '接缝（主→C）';

  wrap.innerHTML = `
    <div class="pb-layout">
      <!-- 左栏：零件素材货架（可内部滚动） -->
      <div class="pb-shelf">
        <div class="pb-panel-head">
          <span class="pb-panel-title">零件库</span>
          <div style="display:flex;align-items:center;gap:5px;">
            <button class="btn btn-sm" id="btnPbSeed">样例</button>
            <div class="pb-mode-seg">
              <button class="pb-mode-btn ${pbUi.mode === 'single' ? 'active' : ''}" data-pb-mode="single">单拼</button>
              <button class="pb-mode-btn ${pbUi.mode === 'batch' ? 'active' : ''}" data-pb-mode="batch">批量</button>
            </div>
          </div>
        </div>

        ${renderSlot('main', '1', '主件 / 耳钉头', parts.main, pbUi.selM, false)}
        ${renderSlot('mid', '2', 'B件（可选中段）', parts.mid, pbUi.selB, true)}
        ${renderSlot('bottom', '3', 'C件（底部吊坠）', parts.bottom, pbUi.selC, false)}

        <div class="pb-ring-bar">
          <div style="display:flex;align-items:center;gap:6px;">
            ${parts.ringUrl ? `<img class="pb-ring-thumb" src="${parts.ringUrl}" alt="椭圆环" />` : `<span style="width:22px;height:22px;border-radius:4px;border:1px dashed var(--border-strong);display:inline-flex;align-items:center;justify-content:center;">○</span>`}
            <span>椭圆扣环素材${parts.ringUrl ? '（已加载）' : ''}</span>
          </div>
          <button class="btn btn-sm" data-pb-upload="ring">${parts.ringUrl ? '替换' : '+ 上传'}</button>
        </div>
      </div>

      <!-- 中栏：固定视觉中心 · 实时去底拼版大舞台（零滚动） -->
      <div class="pb-stage-col">
        <div class="pb-panel-head">
          <span class="pb-panel-title">0穿模拼版舞台</span>
          <span style="font-size:11px;color:var(--text-3);">${firstB ? '3件拼' : '2件拼'} · 自动附真品打样图</span>
        </div>

        <div class="pb-canvas-wrap">
          ${firstM && firstC
            ? `<canvas id="pbLiveCanvas" width="560" height="560"></canvas>`
            : `<span style="font-size:12px;color:#71717a;">请在左侧选择主件与 C 件</span>`}
        </div>

        <div class="pb-joint-controls">
          <div class="pb-joint-row">
            <span class="pb-joint-lbl">${j1Label}</span>
            <div class="pb-joint-seg">
              ${jointOpts.map(o => `<button class="pb-joint-btn ${pbUi.joint1 === o.id ? 'active' : ''}" data-pb-j1="${o.id}">${o.label}</button>`).join('')}
            </div>
          </div>
          ${hasMidSelected ? `
            <div class="pb-joint-row">
              <span class="pb-joint-lbl">接缝2（B→C）</span>
              <div class="pb-joint-seg">
                ${jointOpts.map(o => `<button class="pb-joint-btn ${pbUi.joint2 === o.id ? 'active' : ''}" data-pb-j2="${o.id}">${o.label}</button>`).join('')}
              </div>
            </div>
          ` : ''}
        </div>

        <div class="pb-sliders-2">
          <div class="pb-slider-box">
            <div class="pb-slider-head"><span>C件比例</span><b id="pbScaleVal">${pbUi.scale}%</b></div>
            <input type="range" id="pbScaleSlider" min="70" max="130" value="${pbUi.scale}" />
          </div>
          <div class="pb-slider-box">
            <div class="pb-slider-head"><span>零件留缝</span><b id="pbTightVal">${pbUi.tightness}px</b></div>
            <input type="range" id="pbTightSlider" min="4" max="24" value="${pbUi.tightness}" />
          </div>
        </div>

        <div class="pb-gen-bar">
          <div class="pb-metal-orbs" title="统一电镀色">
            ${PINBAN_METALS.map(m => `<button class="pb-morb ${m.sw} ${pbUi.metal === m.id ? 'active' : ''}" data-pb-metal="${m.id}" title="${m.label}"></button>`).join('')}
          </div>
          <button class="btn btn-primary" id="btnPbGenerate" style="flex:1;height:36px;font-weight:600;" ${comboCount ? '' : 'disabled'}>
            ▶ 生成拼版 (${comboCount} 张)
          </button>
        </div>
      </div>

      <!-- 右栏：拼版成果墙（独立滚动） -->
      <div class="pb-right">
        <div class="pb-gallery">${galleryHtml}</div>
      </div>
    </div>
  `;

  bindPinbanEvents();
  refreshPinbanLiveCanvas();
}

function bindPinbanEvents() {
  const wrap = document.getElementById('pinbanScroll');
  if (!wrap) return;

  const seedFn = async () => {
    try {
      ctx.showToast('正在从样例包导入配件素材...');
      const res = await ctx.api('/api/pinban/seed-samples', 'POST', {});
      ctx.showToast(res.added ? `已导入 ${res.added} 个配件素材` : '样例素材已在库中');
      await ctx.fetchState();
    } catch (e) { ctx.showToast(e.message); }
  };
  const btnSeed = wrap.querySelector('#btnPbSeed');
  if (btnSeed) btnSeed.onclick = seedFn;
  const btnSeedEmpty = wrap.querySelector('#btnPbSeedEmpty');
  if (btnSeedEmpty) btnSeedEmpty.onclick = seedFn;

  wrap.querySelectorAll('[data-pb-mode]').forEach(btn => {
    btn.onclick = () => {
      pbUi.mode = btn.dataset.pbMode;
      if (pbUi.mode === 'single') {
        pbUi.selM = pbUi.selM.slice(0, 1);
        pbUi.selB = pbUi.selB.slice(0, 1);
        pbUi.selC = pbUi.selC.slice(0, 1);
      }
      renderPinbanWorkspace();
    };
  });

  wrap.querySelectorAll('[data-pb-upload]').forEach(btn => {
    btn.onclick = () => {
      pbUi.uploadSlot = btn.dataset.pbUpload;
      document.getElementById('fileAddPinbanPart').click();
    };
  });

  wrap.querySelectorAll('[data-pb-del-part]').forEach(btn => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      const [slot, id] = btn.dataset.pbDelPart.split('::');
      await ctx.api(`/api/pinban/parts/${encodeURIComponent(slot)}/${encodeURIComponent(id)}`, 'DELETE');
      await ctx.fetchState();
    };
  });

  wrap.querySelectorAll('[data-pb-pick]').forEach(tile => {
    tile.onclick = (e) => {
      if (e.target.closest('button')) return;
      const slot = tile.dataset.pbPick;
      const id = tile.dataset.id;
      const arrKey = slot === 'main' ? 'selM' : (slot === 'mid' ? 'selB' : 'selC');
      if (pbUi.mode === 'single') {
        pbUi[arrKey] = [id];
      } else {
        const cur = pbUi[arrKey];
        if (cur.includes(id)) {
          if (cur.length > 1) pbUi[arrKey] = cur.filter(x => x !== id);
        } else {
          pbUi[arrKey] = [...cur, id];
        }
      }
      renderPinbanWorkspace();
    };
  });

  wrap.querySelectorAll('[data-pb-j1]').forEach(btn => {
    btn.onclick = () => { pbUi.joint1 = btn.dataset.pbJ1; renderPinbanWorkspace(); };
  });
  wrap.querySelectorAll('[data-pb-j2]').forEach(btn => {
    btn.onclick = () => { pbUi.joint2 = btn.dataset.pbJ2; renderPinbanWorkspace(); };
  });

  const slider = wrap.querySelector('#pbScaleSlider');
  if (slider) {
    slider.oninput = () => {
      pbUi.scale = Number(slider.value);
      const vEl = wrap.querySelector('#pbScaleVal');
      if (vEl) vEl.textContent = `${pbUi.scale}%`;
      refreshPinbanLiveCanvas();
    };
  }
  const tightSlider = wrap.querySelector('#pbTightSlider');
  if (tightSlider) {
    tightSlider.oninput = () => {
      pbUi.tightness = Number(tightSlider.value);
      const vEl = wrap.querySelector('#pbTightVal');
      if (vEl) vEl.textContent = `${pbUi.tightness}px`;
      refreshPinbanLiveCanvas();
    };
  }

  wrap.querySelectorAll('[data-pb-metal]').forEach(btn => {
    btn.onclick = () => { pbUi.metal = btn.dataset.pbMetal; renderPinbanWorkspace(); };
  });

  const genBtn = wrap.querySelector('#btnPbGenerate');
  if (genBtn) {
    genBtn.onclick = async () => {
      const parts = ctx.ui.state.pinbanParts || {};
      const combos = [];
      genBtn.disabled = true;
      const oldTxt = genBtn.textContent;
      genBtn.textContent = '合成预拼图中...';
      try {
        for (const mId of pbUi.selM) {
          const m = (parts.main || []).find(x => x.id === mId);
          for (const bId of pbUi.selB) {
            const b = bId !== 'none' ? (parts.mid || []).find(x => x.id === bId) : null;
            for (const cId of pbUi.selC) {
              const c = (parts.bottom || []).find(x => x.id === cId);
              if (!m || !c) continue;
              const off = document.createElement('canvas');
              const ok = await renderPinbanCompositeToCanvas(off, {
                mainUrl: m.url,
                midUrl: b ? b.url : '',
                bottomUrl: c.url,
                ringUrl: parts.ringUrl || '',
                joint1: pbUi.joint1,
                joint2: pbUi.joint2,
                scale: pbUi.scale,
                tightness: pbUi.tightness,
                metal: pbUi.metal,
                size: 1024
              });
              const draftDataUrl = ok ? off.toDataURL('image/png') : '';
              combos.push({
                mId, bId, cId,
                metal: pbUi.metal,
                scale: pbUi.scale,
                joint1: pbUi.joint1,
                joint2: pbUi.joint2,
                tightness: pbUi.tightness,
                draftDataUrl
              });
            }
          }
        }
        if (!combos.length) return;
        await ctx.api('/api/pinban/items', 'POST', { items: combos, autoRun: true });
        ctx.showToast(`已带高精预拼图提交 ${combos.length} 张 3D 穿扣精修`);
        await ctx.fetchState();
      } catch (e) {
        ctx.showToast(e.message);
      } finally {
        genBtn.disabled = false;
        genBtn.textContent = oldTxt;
      }
    };
  }

  wrap.querySelectorAll('[data-pb-dbl]').forEach(el => {
    el.ondblclick = (e) => {
      if (e.target.closest('button')) return;
      const it = (ctx.ui.state.pinbanItems || []).find(x => x.id === el.dataset.pbDbl);
      if (it && !it.deleted && it.versions?.length) ctx.openPinbanLightbox(it.id);
    };
  });

  wrap.querySelectorAll('[data-pb-act]').forEach(btn => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      const act = btn.dataset.pbAct;
      const id = btn.dataset.id;
      try {
        if (act === 'run') {
          await ctx.api('/api/pinban/items/generate', 'POST', { items: [{ id }] });
          ctx.showToast('已提交拼版重跑');
        } else if (act === 'cancel') {
          await ctx.api('/api/tasks/cancel-key', 'POST', { key: `pinban::${id}` });
          await ctx.fetchState();
        } else if (act === 'del') {
          await ctx.api(`/api/pinban/items/${encodeURIComponent(id)}`, 'PATCH', { deleted: true });
          await ctx.fetchState();
        } else if (act === 'restore') {
          await ctx.api(`/api/pinban/items/${encodeURIComponent(id)}`, 'PATCH', { deleted: false });
          await ctx.fetchState();
        } else if (act === 'hard-del') {
          await ctx.api(`/api/pinban/items/${encodeURIComponent(id)}`, 'DELETE');
          await ctx.fetchState();
        } else if (act === 'set-ver') {
          await ctx.api(`/api/pinban/items/${encodeURIComponent(id)}`, 'PATCH', { activeVer: Number(btn.dataset.ver) });
          await ctx.fetchState();
        } else if (act === 'dl') {
          const it = (ctx.ui.state.pinbanItems || []).find(x => x.id === id);
          const v = it?.versions?.[it.activeVer] || it?.versions?.[it.versions.length - 1];
          if (v) ctx.downloadUrl(v.jpgUrl || v.url, `${it.id}_${it.label}.jpg`);
        } else if (act === 'open-lb') {
          ctx.openPinbanLightbox(id);
        } else if (act === 'to-recolor') {
          await ctx.api(`/api/pinban/items/${encodeURIComponent(id)}/to-recolor`, 'POST', {});
          ctx.showToast('已送入「批量换色」');
          await ctx.fetchState();
          ctx.switchMainTab('recolor');
        } else if (act === 'to-scene') {
          await ctx.api(`/api/pinban/items/${encodeURIComponent(id)}/to-scene`, 'POST', {});
          ctx.showToast('已送入「批量换场景」');
          await ctx.fetchState();
          ctx.switchMainTab('scene');
        }
      } catch (err) { ctx.showToast(err.message); }
    };
  });
}

export async function handleRunAllPinban() {
  const items = (ctx.ui.state?.pinbanItems || []).filter(it => !it.deleted && (it.status === 'idle' || it.status === 'failed' || !it.versions?.length));
  if (!items.length) return ctx.showToast('右侧队列暂无待生成的拼版任务，请在左侧点「立即生成拼版」');
  await ctx.api('/api/pinban/items/generate', 'POST', { items: items.map(x => ({ id: x.id })) });
  ctx.showToast(`已提交 ${items.length} 张拼版并发生成`);
}

export async function handleRetryFailedPinban() {
  const items = (ctx.ui.state?.pinbanItems || []).filter(it => !it.deleted && it.status === 'failed');
  if (!items.length) return;
  await ctx.api('/api/pinban/items/generate', 'POST', { items: items.map(x => ({ id: x.id })) });
  ctx.showToast(`已重跑 ${items.length} 个失败拼版`);
}

/* ============================================================================
   TAB 2: 批量换色与电镀 (Batch Recolor & Electroplating Matrix)
============================================================================ */
export function renderRecolorWorkspace() {
  const wrap = document.getElementById('recolorScroll');
  if (!wrap || !ctx?.ui?.state) return;
  const { esc, DL_ICON } = ctx;
  const prods = ctx.ui.state.recolorProducts || [];
  const cols = ctx.ui.state.recolorCols || [];
  const cells = ctx.ui.state.recolorCells || {};
  const userTpls = ctx.ui.state.recolorTemplates || [];

  const userTplsHtml = userTpls.length ? `
    <span class="rc-sep"></span>
    <div class="rc-bar-group" style="flex-wrap:wrap;">
      <span class="rc-bar-lbl">我的模板</span>
      ${userTpls.map(t => `
        <span class="rc-chip" data-rc-utpl="${esc(t.id)}" style="cursor:pointer;">
          <span>${esc(t.name)}</span>
          <button class="rc-chip-del" data-rc-del-utpl="${esc(t.id)}" title="删除模板">×</button>
        </span>
      `).join('')}
    </div>
  ` : '';

  const barHtml = `
    <div class="rc-bar">
      <div class="rc-bar-group">
        <span class="rc-bar-lbl">电镀</span>
        ${QUICK_METALS.map(m => `<button class="rc-orb ${m.sw}" data-rc-qmetal="${m.id}" title="一键加「${m.name}」列并生成"></button>`).join('')}
      </div>
      <span class="rc-sep"></span>
      <div class="rc-bar-group">
        <span class="rc-bar-lbl">锆石</span>
        ${QUICK_GEMS.map(g => `<button class="rc-orb" style="background:${g.hex};" data-rc-qgem="${g.id}" title="一键加「全${g.short}」列并生成"></button>`).join('')}
      </div>
      ${userTplsHtml}
      <span class="rc-bar-spacer"></span>
      <button class="btn btn-sm" id="btnRcCustomCol">+ 自定义列</button>
    </div>
  `;

  function formatColSpecLines(col) {
    const r = col.recipe || {};
    // 1. Metal summary
    let metalTxt = '保持原色';
    if (Array.isArray(r.metalPaths) && r.metalPaths.length) {
      metalTxt = r.metalPaths.map((mp, i) => {
        const fin = mp.finish && mp.finish !== '镜面抛光' ? `·${mp.finish}` : '';
        return `钢笔${r.metalPaths.length > 1 ? `L${i + 1}` : ''}${mp.name}${fin}`;
      }).join(' / ');
    } else if (Array.isArray(r.metalZones) && r.metalZones.length) {
      const ch = r.metalZones.filter(m => !m.isKeep);
      metalTxt = ch.length ? `局部${ch.map(m => m.name).join('/')}` : '保持原色';
    } else if (r.metal && !r.metal.isKeep) {
      const fin = r.metal.finish && r.metal.finish !== '镜面抛光' ? `·${r.metal.finish}` : '';
      metalTxt = `整件${r.metal.name}${fin}`;
    }

    // 2. Gem summary
    let gemTxt = '保持原色';
    if (Array.isArray(r.gemZones) && r.gemZones.length) {
      const ch = r.gemZones.map((g, idx) => ({ g, idx })).filter(x => !x.g.isKeep);
      if (ch.length) {
        const parts = ch.map(x => `#${x.idx + 1}${x.g.name.replace(/钻$/, '')}`);
        gemTxt = ch.length < r.gemZones.length ? `${parts.join(' ')} (余原色)` : parts.join(' ');
      }
    } else if (r.rule === 'grad' && Array.isArray(r.palette)) {
      gemTxt = `渐变：${r.palette.map(p => p.name.replace(/透明|钻$/g, '')).join('→')}`;
    } else if (r.rule === 'contrast' && Array.isArray(r.palette)) {
      gemTxt = `撞色：${r.palette.map(p => p.name.replace(/透明|钻$/g, '')).join('/')}`;
    } else if (r.rule === 'one' && r.gem && !r.gem.isKeep) {
      gemTxt = `只换1颗${r.gem.name}·${r.gem.mat || '锆石'}`;
    } else if (r.gem && !r.gem.isKeep) {
      gemTxt = `全换${r.gem.name}·${r.gem.mat || '锆石'}`;
    }
    return { metalTxt, gemTxt };
  }

  let matrixHtml = `
    <div class="rc-matrix" style="grid-template-columns: var(--left-col) repeat(${cols.length}, var(--cell-size));">
      <div class="rc-corner">
        <div class="corner-title">
          <span>白底款 × 配色</span>
          <span style="font-family:ui-monospace,monospace;font-size:11px;color:var(--text-3);">${prods.length}×${cols.length}</span>
        </div>
        <div class="rc-corner-actions">
          <button class="btn btn-prod-accent" id="btnRcUploadProds">+ 传白底款</button>
          <button class="btn" id="btnRcConfigCols">配色配置</button>
        </div>
      </div>
  `;

  for (const col of cols) {
    const { metalTxt, gemTxt } = formatColSpecLines(col);
    const hasPen = Boolean(col.guideUrl || col.recipe?.metalPaths?.length);
    const dotsHtml = `
      <span class="rc-dot-metal ${esc(col.metalSw || 'sw-silver')}" title="${esc(metalTxt)}"></span>
      ${(col.dots || []).slice(0, 4).map(hex => `<span class="rc-dot-gem" style="background:${esc(hex)};"></span>`).join('')}
    `;
    matrixHtml += `
      <div class="rc-col-head" title="电镀：${esc(metalTxt)}&#10;宝石：${esc(gemTxt)}">
        <button class="rc-col-del" data-rc-act="del-col" data-cid="${esc(col.id)}" title="删除此配色列">×</button>
        <div style="display:flex;flex-direction:column;gap:4px;">
          <div class="rc-col-top">
            <div class="rc-col-dots">${dotsHtml}</div>
            ${hasPen ? `<span class="rc-col-badge">钢笔</span>` : (col.multiOnly ? `<span class="rc-col-badge" style="background:rgba(56,189,248,0.14);border-color:rgba(56,189,248,0.34);color:#7dd3fc;">多颗</span>` : '')}
          </div>
          <div class="rc-col-name">${esc(col.name)}</div>
          <div class="rc-col-specs">
            <div class="rc-spec-line"><span class="rc-spec-k">电镀</span><span class="rc-spec-v">${esc(metalTxt)}</span></div>
            <div class="rc-spec-line"><span class="rc-spec-k">宝石</span><span class="rc-spec-v">${esc(gemTxt)}</span></div>
          </div>
        </div>
        <button class="btn-run-axis btn-run-col" data-rc-act="run-col" data-cid="${esc(col.id)}">▶ 跑这列</button>
      </div>
    `;
  }

  for (const p of prods) {
    const zCnt = (p.zones || []).length;
    const pCnt = (p.metalPaths || []).filter(mp => (mp.points || []).length >= 2).length;
    const zoneTag = p.detectStatus === 'analyzing'
      ? `<span class="rc-zone-pill">AI 识位中...</span>`
      : ((zCnt || pCnt) ? `<span class="rc-zone-pill">${zCnt ? `${zCnt}宝石` : ''}${zCnt && pCnt ? '·' : ''}${pCnt ? `${pCnt}连线` : ''}</span>` : '');

    matrixHtml += `
      <div class="rc-prod-cell">
        <div class="product-top">
          <div class="rc-prod-thumb">
            <img src="${p.url}" alt="${esc(p.name)}" loading="lazy" />
            <div class="product-thumb-hover">
              <button class="mini-chip del" data-rc-act="del-prod" data-pid="${esc(p.id)}">删</button>
            </div>
          </div>
          <div class="product-info">
            <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;">
              <span class="product-code">${esc(p.id)}</span>
              ${zoneTag}
            </div>
            <div class="product-name" data-rc-act="rename-prod" data-pid="${esc(p.id)}" title="点击改名">${esc(p.name)}</div>
          </div>
        </div>
        <div style="display:flex;flex-direction:column;gap:6px;">
          <button class="btn-run-axis btn-run-row" data-rc-act="run-row" data-pid="${esc(p.id)}">▶ 跑这行</button>
          <button class="rc-zone-btn" data-rc-act="open-zone" data-pid="${esc(p.id)}">调电镀 / 宝石</button>
        </div>
      </div>
    `;

    for (const col of cols) {
      const key = `${p.id}_${col.id}`;
      const cell = cells[key] || { key, productId: p.id, colId: col.id, status: 'idle', versions: [], activeVer: 0, deleted: false };
      const isSingleSkipped = col.multiOnly && p.zones?.length === 1 && !cell.versions?.length && cell.status === 'idle';

      const cls = [
        'rc-gen-cell',
        cell.deleted ? 'is-deleted' : '',
        cell.status === 'failed' ? 'is-failed' : '',
        (cell.versions?.length > 1) ? 'has-multi' : '',
        (!cell.versions?.length || cell.status !== 'done') ? 'is-dark' : ''
      ].filter(Boolean).join(' ');

      if (cell.deleted) {
        matrixHtml += `<div class="${cls}"><div class="cell-state-box"><div class="state-title">已删除</div><button class="btn btn-sm" data-rc-act="restore-cell" data-key="${esc(key)}">恢复</button></div></div>`;
      } else if (cell.status === 'running' || cell.status === 'queued') {
        matrixHtml += `<div class="${cls}">${ctx.renderProgressCellInner(`data-ring-rc="${esc(key)}"`, cell, `data-rc-act="cancel-cell" data-key="${esc(key)}"`)}</div>`;
      } else if (cell.status === 'failed') {
        matrixHtml += `
          <div class="${cls}">
            <button class="cell-del" data-rc-act="del-cell" data-key="${esc(key)}" style="opacity:0.8;">×</button>
            <div class="cell-state-box">
              <div class="cell-failed-title">换色失败</div>
              <div class="state-desc" title="${esc(cell.errorMsg)}">${esc(cell.errorMsg || '请求超时')}</div>
              <button class="btn btn-sm btn-danger" data-rc-act="run-one" data-key="${esc(key)}">重跑</button>
            </div>
          </div>
        `;
      } else if (isSingleSkipped) {
        matrixHtml += `
          <div class="${cls}">
            <div class="rc-skip-box">
              <span>单颗宝石款跳过</span>
              <button class="btn btn-sm btn-ghost" data-rc-act="run-one" data-key="${esc(key)}">仍要生成</button>
            </div>
          </div>
        `;
      } else if (!cell.versions?.length) {
        matrixHtml += `
          <div class="${cls}">
            <button class="cell-del" data-rc-act="del-cell" data-key="${esc(key)}" style="opacity:0.75;">×</button>
            <div class="cell-state-box">
              <div class="state-title">${esc(col.name)}</div>
              <button class="btn btn-sm btn-primary" data-rc-act="run-one" data-key="${esc(key)}">生成</button>
            </div>
          </div>
        `;
      } else {
        const v = cell.versions[cell.activeVer] || cell.versions[cell.versions.length - 1];
        const url = v.jpgUrl || v.url;
        const verPills = cell.versions.length > 1
          ? cell.versions.map((vo, idx) => `<button class="ver-pill ${idx === cell.activeVer ? 'active' : ''}" data-rc-act="set-ver" data-key="${esc(key)}" data-ver="${idx}">v${vo.ver}</button>`).join('')
          : '';
        matrixHtml += `
          <div class="${cls}" data-rc-dbl="${esc(key)}">
            <img class="gen-img" src="${url}" alt="${esc(p.name)}-${esc(col.name)}" loading="lazy" />
            <button class="cell-del" data-rc-act="del-cell" data-key="${esc(key)}" title="删除">×</button>
            <button class="cell-dl" data-rc-act="dl-cell" data-key="${esc(key)}" title="单独下载">${DL_ICON}</button>
            <div class="cell-bottom">
              <div class="ver-pills">${verPills}</div>
              <div class="cell-hover-only">
                <button class="cell-act" data-rc-act="to-scene" data-key="${esc(key)}" title="送入批量换场景">换场景 →</button>
                <button class="cell-act" data-rc-act="open-lb" data-key="${esc(key)}">改图</button>
              </div>
            </div>
          </div>
        `;
      }
    }
  }

  matrixHtml += `</div>`;

  const emptyHint = !prods.length ? `
    <div class="sku-empty-box" style="margin-top:14px;">
      <div style="font-size:14px;font-weight:600;color:var(--text);">还没有白底原款</div>
      <div style="font-size:12px;">上传白底饰品图或导入样例款，即可一键批量换电镀层、换锆石颜色或点图精调</div>
      <div style="display:flex;gap:8px;">
        <button class="btn" id="btnRcUploadEmpty">+ 传白底款</button>
        <button class="btn btn-primary" id="btnRcSeedEmpty">导入样例款（四瓣花 / 蛇形方钻）</button>
      </div>
    </div>
  ` : '';

  wrap.innerHTML = barHtml + matrixHtml + emptyHint;
  bindRecolorEvents();
}

async function addColAndRunAll(colSpec) {
  const res = await ctx.api('/api/recolor/cols', 'POST', { ...colSpec, prepend: true });
  const col = res.col;
  await ctx.fetchState();
  const prods = ctx.ui.state.recolorProducts || [];
  const targets = prods
    .filter(p => !(col.multiOnly && p.zones?.length === 1))
    .map(p => ({ key: `${p.id}_${col.id}` }));
  if (targets.length) {
    await ctx.api('/api/recolor/generate', 'POST', { items: targets });
    ctx.showToast(`已新增「${col.name}」并提交 ${targets.length} 张换色`);
  } else {
    ctx.showToast(`已新增配色列「${col.name}」`);
  }
}

function bindRecolorEvents() {
  const wrap = document.getElementById('recolorScroll');
  if (!wrap) return;

  const seedFn = async () => {
    try {
      ctx.showToast('正在导入换色样例款...');
      const res = await ctx.api('/api/recolor/seed-samples', 'POST', {});
      ctx.showToast(res.created?.length ? `已导入 ${res.created.length} 个白底样例款` : '样例款已在列表中');
      await ctx.fetchState();
    } catch (e) { ctx.showToast(e.message); }
  };

  wrap.querySelector('#btnRcUploadProds')?.addEventListener('click', () => document.getElementById('fileAddRecolorProds').click());
  wrap.querySelector('#btnRcUploadEmpty')?.addEventListener('click', () => document.getElementById('fileAddRecolorProds').click());
  wrap.querySelector('#btnRcConfigCols')?.addEventListener('click', openConfigColsModal);
  wrap.querySelector('#btnRcSeedEmpty')?.addEventListener('click', seedFn);
  wrap.querySelector('#btnRcCustomCol')?.addEventListener('click', openAddColModal);

  // Quick metal orbs
  wrap.querySelectorAll('[data-rc-qmetal]').forEach(btn => {
    btn.onclick = async () => {
      const m = METAL_LIST.find(x => x.id === btn.dataset.rcQmetal);
      if (!m) return;
      try {
        await addColAndRunAll({
          name: `电镀 · ${m.short}`,
          metalLabel: m.name,
          metalSw: m.sw,
          dots: [],
          multiOnly: false,
          recipe: { metal: { name: m.name, hex: m.hex, finish: '镜面抛光' }, gem: { isKeep: true }, rule: 'all' }
        });
      } catch (e) { ctx.showToast(e.message); }
    };
  });

  // Quick gem orbs
  wrap.querySelectorAll('[data-rc-qgem]').forEach(btn => {
    btn.onclick = async () => {
      const g = GEM_LIST.find(x => x.id === btn.dataset.rcQgem);
      if (!g) return;
      try {
        await addColAndRunAll({
          name: `全${g.short}`,
          metalLabel: '原电镀',
          metalSw: 'sw-silver',
          dots: [g.hex],
          multiOnly: false,
          recipe: { metal: { isKeep: true }, gem: { name: g.name, hex: g.hex, mat: '锆石' }, rule: 'all' }
        });
      } catch (e) { ctx.showToast(e.message); }
    };
  });

  // Saved user templates
  wrap.querySelectorAll('[data-rc-utpl]').forEach(chip => {
    chip.onclick = async (e) => {
      if (e.target.closest('[data-rc-del-utpl]')) return;
      const t = (ctx.ui.state.recolorTemplates || []).find(x => x.id === chip.dataset.rcUtpl);
      if (!t) return;
      try {
        await addColAndRunAll({
          name: t.name, metalLabel: t.metalLabel, metalSw: t.metalSw,
          dots: t.dots, multiOnly: t.multiOnly, recipe: t.recipe
        });
      } catch (err) { ctx.showToast(err.message); }
    };
  });
  wrap.querySelectorAll('[data-rc-del-utpl]').forEach(btn => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      await ctx.api(`/api/recolor/templates/${encodeURIComponent(btn.dataset.rcDelUtpl)}`, 'DELETE');
      ctx.showToast('已删除配色模板');
      await ctx.fetchState();
    };
  });

  // Double click cell -> Lightbox
  wrap.querySelectorAll('[data-rc-dbl]').forEach(el => {
    el.ondblclick = (e) => {
      if (e.target.closest('button')) return;
      const cell = ctx.ui.state.recolorCells?.[el.dataset.rcDbl];
      if (cell && !cell.deleted && cell.versions?.length) ctx.openRecolorLightbox(cell.key);
    };
  });

  // Matrix actions
  wrap.querySelectorAll('[data-rc-act]').forEach(btn => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      const act = btn.dataset.rcAct;
      const pid = btn.dataset.pid;
      const cid = btn.dataset.cid;
      const key = btn.dataset.key;
      try {
        if (act === 'del-col') {
          await ctx.api(`/api/recolor/cols/${encodeURIComponent(cid)}`, 'DELETE');
          await ctx.fetchState();
        } else if (act === 'del-prod') {
          if (!confirm('确认删除这个白底原款及对应换色图？')) return;
          await ctx.api(`/api/recolor/products/${encodeURIComponent(pid)}`, 'DELETE');
          await ctx.fetchState();
        } else if (act === 'rename-prod') {
          const p = (ctx.ui.state.recolorProducts || []).find(x => x.id === pid);
          const nn = prompt('修改款式名称：', p?.name || '');
          if (nn && nn.trim()) {
            await ctx.api(`/api/recolor/products/${encodeURIComponent(pid)}`, 'PATCH', { name: nn.trim() });
            await ctx.fetchState();
          }
        } else if (act === 'open-zone') {
          openRecolorZoneModal(pid);
        } else if (act === 'run-row') {
          const p = (ctx.ui.state.recolorProducts || []).find(x => x.id === pid);
          const cols = ctx.ui.state.recolorCols || [];
          const items = cols
            .filter(col => !(col.multiOnly && p?.zones?.length === 1))
            .map(col => ctx.ui.state.recolorCells?.[`${pid}_${col.id}`])
            .filter(c => c && !c.deleted)
            .map(c => ({ key: c.key }));
          if (!items.length) return ctx.showToast('该行没有可生成的配色');
          await ctx.api('/api/recolor/generate', 'POST', { items });
          ctx.showToast(`已提交本行 ${items.length} 张并发换色`);
        } else if (act === 'run-col') {
          const col = (ctx.ui.state.recolorCols || []).find(x => x.id === cid);
          const prods = ctx.ui.state.recolorProducts || [];
          const items = prods
            .filter(p => !(col?.multiOnly && p.zones?.length === 1))
            .map(p => ctx.ui.state.recolorCells?.[`${p.id}_${cid}`])
            .filter(c => c && !c.deleted)
            .map(c => ({ key: c.key }));
          if (!items.length) return ctx.showToast('该列没有可生成的款式');
          await ctx.api('/api/recolor/generate', 'POST', { items });
          ctx.showToast(`已提交本列 ${items.length} 张并发换色`);
        } else if (act === 'run-one') {
          await ctx.api('/api/recolor/generate', 'POST', { items: [{ key }] });
          ctx.showToast('已提交换色生成');
        } else if (act === 'cancel-cell') {
          await ctx.api('/api/tasks/cancel-key', 'POST', { key });
          await ctx.fetchState();
        } else if (act === 'del-cell') {
          await ctx.api(`/api/recolor/cells/${encodeURIComponent(key)}`, 'PATCH', { deleted: true });
          await ctx.fetchState();
        } else if (act === 'restore-cell') {
          await ctx.api(`/api/recolor/cells/${encodeURIComponent(key)}`, 'PATCH', { deleted: false });
          await ctx.fetchState();
        } else if (act === 'set-ver') {
          await ctx.api(`/api/recolor/cells/${encodeURIComponent(key)}`, 'PATCH', { activeVer: Number(btn.dataset.ver) });
          await ctx.fetchState();
        } else if (act === 'dl-cell') {
          const cell = ctx.ui.state.recolorCells?.[key];
          const p = (ctx.ui.state.recolorProducts || []).find(x => x.id === cell?.productId);
          const col = (ctx.ui.state.recolorCols || []).find(x => x.id === cell?.colId);
          const v = cell?.versions?.[cell.activeVer] || cell?.versions?.[cell.versions.length - 1];
          if (v) ctx.downloadUrl(v.jpgUrl || v.url, `${p?.id || 'RC'}_${p?.name || ''}_${col?.name || ''}.jpg`);
        } else if (act === 'open-lb') {
          ctx.openRecolorLightbox(key);
        } else if (act === 'to-scene') {
          await ctx.api(`/api/recolor/cells/${encodeURIComponent(key)}/to-scene`, 'POST', {});
          ctx.showToast('已送入「批量换场景」');
          await ctx.fetchState();
          ctx.switchMainTab('scene');
        }
      } catch (err) { ctx.showToast(err.message); }
    };
  });
}

export async function handleRunAllRecolor() {
  const prods = ctx.ui.state?.recolorProducts || [];
  const cols = ctx.ui.state?.recolorCols || [];
  const items = [];
  for (const p of prods) {
    for (const col of cols) {
      if (col.multiOnly && p.zones?.length === 1) continue;
      const cell = ctx.ui.state.recolorCells?.[`${p.id}_${col.id}`];
      if (cell && !cell.deleted && (cell.status === 'idle' || cell.status === 'failed' || !cell.versions?.length)) {
        items.push({ key: cell.key });
      }
    }
  }
  if (!items.length) return ctx.showToast('当前有效换色格均已有成图');
  await ctx.api('/api/recolor/generate', 'POST', { items });
  ctx.showToast(`已提交 ${items.length} 张换色任务（${ctx.ui.stats.concurrency} 路并发）`);
}

export async function handleRetryFailedRecolor() {
  const items = Object.values(ctx.ui.state?.recolorCells || [])
    .filter(c => !c.deleted && c.status === 'failed')
    .map(c => ({ key: c.key }));
  if (!items.length) return;
  await ctx.api('/api/recolor/generate', 'POST', { items });
  ctx.showToast(`已重跑 ${items.length} 个失败换色任务`);
}

/* ============================================================================
   ZERO-SCROLL MINIMAL MODAL: 电镀层 | 锆石/宝石 (默认 0 点 · 真实 DeepSeek AI 识位)
============================================================================ */
function getModalProd() {
  return (ctx.ui.state?.recolorProducts || []).find(x => x.id === rcm.prodId) || null;
}

function openRecolorZoneModal(prodId) {
  rcm.open = true;
  rcm.prodId = prodId;
  rcm.tab = 'metal';
  rcm.wholeMetal = { ...METAL_LIST[0], finish: '镜面抛光' };
  rcm.metalDraft = {};
  rcm.activeMetalTarget = 'whole';
  rcm.wholeGem = { ...GEM_LIST[0], mat: '锆石' };
  rcm.gemDraft = {};
  rcm.gemRule = 'all';
  rcm.gemPalette = null;

  const p = getModalProd();
  rcm.activeGemId = p?.zones?.[0]?.id != null ? String(p.zones[0].id) : null;

  document.getElementById('recolorZoneModal').classList.add('open');
  renderRecolorZoneModal();
}

function closeRecolorZoneModal() {
  rcm.open = false;
  closeDarkColorPicker();
  document.getElementById('recolorZoneModal').classList.remove('open');
}

export function syncRecolorModalIfOpen() {
  if (!rcm.open) return;
  const p = getModalProd();
  if (!p) { closeRecolorZoneModal(); return; }
  if (!rcm.activeGemId && p.zones?.length) rcm.activeGemId = String(p.zones[0].id);
  if (rcm.activeGemId && !(p.zones || []).some(z => String(z.id) === String(rcm.activeGemId))) {
    rcm.activeGemId = p.zones?.[0]?.id != null ? String(p.zones[0].id) : null;
  }
  if (rcm.activeMetalTarget !== 'whole' && !(p.metalPaths || []).some(mp => String(mp.id) === String(rcm.activeMetalTarget))) {
    rcm.activeMetalTarget = 'whole';
  }
  renderRecolorZoneModal();
}

function getZoneGem(zoneId) {
  return rcm.gemDraft[String(zoneId)] || { ...GEM_LIST[0], mat: '锆石' };
}

function getPathMetal(pathId) {
  return rcm.metalDraft[String(pathId)] || { ...METAL_LIST[0], finish: '镜面抛光' };
}

async function triggerModalAiDetect() {
  const p = getModalProd();
  if (!p || p.detectStatus === 'analyzing') return;
  try {
    await ctx.api(`/api/recolor/products/${encodeURIComponent(p.id)}/detect`, 'POST', {});
    await ctx.fetchState();
  } catch (e) { ctx.showToast(e.message); }
}

async function undoLastPenAnchor() {
  const p = getModalProd();
  if (!p || rcm.tab !== 'metal' || rcm.activeMetalTarget === 'whole') return;
  const paths = (p.metalPaths || []).map(mp => ({ ...mp, points: [...(mp.points || [])] }));
  const idx = paths.findIndex(mp => String(mp.id) === String(rcm.activeMetalTarget));
  if (idx < 0) return;
  paths[idx].points.pop();
  if (!paths[idx].points.length) {
    delete rcm.metalDraft[String(paths[idx].id)];
    paths.splice(idx, 1);
    rcm.activeMetalTarget = paths.length ? String(paths[paths.length - 1].id) : 'whole';
  }
  await ctx.api(`/api/recolor/products/${encodeURIComponent(p.id)}`, 'PATCH', { metalPaths: paths });
  await ctx.fetchState();
}

async function clearModalActivePins() {
  const p = getModalProd();
  if (!p) return;
  if (rcm.tab === 'metal') {
    rcm.metalDraft = {};
    rcm.activeMetalTarget = 'whole';
    await ctx.api(`/api/recolor/products/${encodeURIComponent(p.id)}`, 'PATCH', { metalPaths: [], metalZones: [] });
  } else {
    rcm.gemDraft = {};
    rcm.activeGemId = null;
    await ctx.api(`/api/recolor/products/${encodeURIComponent(p.id)}`, 'PATCH', { zones: [] });
  }
  await ctx.fetchState();
}

async function onModalStageClick(e) {
  if (dragJustEnded) { dragJustEnded = false; return; }
  if (e.target.closest('.rcm-pin') || e.target.closest('.rcm-anchor')) return;
  const p = getModalProd();
  if (!p) return;
  const rect = e.currentTarget.getBoundingClientRect();
  const x = Math.max(2, Math.min(98, Math.round(((e.clientX - rect.left) / rect.width) * 1000) / 10));
  const y = Math.max(2, Math.min(98, Math.round(((e.clientY - rect.top) / rect.height) * 1000) / 10));

  if (rcm.tab === 'metal') {
    const paths = (p.metalPaths || []).map(mp => ({ ...mp, points: [...(mp.points || [])] }));
    let target = rcm.activeMetalTarget !== 'whole'
      ? paths.find(mp => String(mp.id) === String(rcm.activeMetalTarget))
      : null;

    if (!target) {
      const n = paths.length + 1;
      const id = `L${Date.now().toString().slice(-4)}${n}`;
      target = { id, label: `连线${n}`, points: [] };
      paths.push(target);
      rcm.activeMetalTarget = id;
      // Seamless inheritance: if user already picked a whole-metal color (e.g. Rose Gold), carry it onto L1!
      if (!rcm.wholeMetal.isKeep) {
        rcm.metalDraft[id] = { ...rcm.wholeMetal };
        rcm.wholeMetal = { ...METAL_LIST[0], finish: '镜面抛光' };
      }
    }
    target.points.push({ x, y });
    await ctx.api(`/api/recolor/products/${encodeURIComponent(p.id)}`, 'PATCH', { metalPaths: paths });
  } else {
    const cur = [...(p.zones || [])];
    const n = cur.length + 1;
    const id = `G${Date.now().toString().slice(-4)}${n}`;
    cur.push({ id, label: `宝石${n}`, position: `位置(${Math.round(x)}%,${Math.round(y)}%)`, x: Math.round(x), y: Math.round(y) });
    rcm.activeGemId = id;
    rcm.gemRule = 'custom';
    await ctx.api(`/api/recolor/products/${encodeURIComponent(p.id)}`, 'PATCH', { zones: cur });
  }
  await ctx.fetchState();
}

function buildModalRecipePayload() {
  const p = getModalProd();
  const zones = p?.zones || [];
  const metalPaths = p?.metalPaths || [];

  // 1. Metal (Pen spine paths OR whole-piece electroplating)
  const coloredPaths = [];
  metalPaths.forEach((mp, idx) => {
    const d = getPathMetal(mp.id);
    if (!d.isKeep && Array.isArray(mp.points) && mp.points.length >= 2) {
      const marker = PATH_MARKERS[idx % PATH_MARKERS.length];
      coloredPaths.push({
        id: String(mp.id),
        idx,
        markerIdx: idx,
        markerName: marker.name,
        label: mp.label || `连线${idx + 1}`,
        points: mp.points,
        name: d.name,
        short: d.short || d.name,
        hex: d.hex,
        sw: d.sw,
        finish: d.finish || '镜面抛光',
        isKeep: false
      });
    }
  });

  let metalRecipePart = {};
  let metalLabel = '原电镀';
  let metalSw = 'sw-silver';
  let metalSummary = '原电镀';

  if (coloredPaths.length) {
    metalRecipePart = {
      metalPaths: coloredPaths.map(cp => ({
        id: cp.id,
        label: cp.label,
        markerName: cp.markerName,
        points: cp.points,
        name: cp.name,
        hex: cp.hex,
        finish: cp.finish,
        isKeep: false
      }))
    };
    const first = coloredPaths[0];
    metalSw = first.sw || 'sw-gold';
    metalLabel = coloredPaths.length > 1 ? '多线分色电镀' : `路径${first.short}`;
    metalSummary = coloredPaths.map(cp => `L${cp.idx + 1}${cp.short}`).join('/');
  } else if (!rcm.wholeMetal.isKeep) {
    metalRecipePart = { metal: { name: rcm.wholeMetal.name, hex: rcm.wholeMetal.hex, finish: rcm.wholeMetal.finish || '镜面抛光' } };
    metalLabel = rcm.wholeMetal.short || rcm.wholeMetal.name;
    metalSw = rcm.wholeMetal.sw || 'sw-gold';
    const fin = rcm.wholeMetal.finish && rcm.wholeMetal.finish !== '镜面抛光' ? `(${rcm.wholeMetal.finish})` : '';
    metalSummary = `整件${metalLabel}${fin}`;
  } else {
    metalRecipePart = { metal: { isKeep: true } };
  }

  // 2. Gem
  let gemRecipePart = {};
  let gemDots = [];
  let gemSummary = '宝石原色';
  let multiOnly = false;

  if (zones.length > 0 && rcm.gemRule === 'custom') {
    const changed = zones.filter(z => rcm.gemDraft[String(z.id)] && !rcm.gemDraft[String(z.id)].isKeep);
    if (changed.length) {
      gemRecipePart = {
        gemZones: zones.map(z => {
          const d = getZoneGem(z.id);
          return { id: String(z.id), label: z.label, position: z.position, x: z.x, y: z.y, name: d.name, hex: d.hex, mat: d.mat || '锆石', isKeep: Boolean(d.isKeep) };
        })
      };
      gemDots = changed.map(z => getZoneGem(z.id).hex).filter(Boolean);
      const parts = changed.map(z => {
        const idx = zones.indexOf(z) + 1;
        const d = getZoneGem(z.id);
        return `#${idx}${d.short || d.name}`;
      });
      gemSummary = changed.length === zones.length ? parts.join('/') : `${parts.join('/')} · 其余保原色`;
      multiOnly = zones.length > 1 && changed.length < zones.length;
    } else {
      gemRecipePart = { gem: { isKeep: true }, rule: 'all' };
    }
  } else if ((rcm.gemRule === 'grad' || rcm.gemRule === 'contrast') && Array.isArray(rcm.gemPalette)) {
    gemRecipePart = { rule: rcm.gemRule, mat: rcm.wholeGem.mat || '锆石', palette: rcm.gemPalette };
    gemDots = rcm.gemPalette.map(x => x.hex).filter(Boolean);
    gemSummary = rcm.gemRule === 'grad' ? '渐变撞色' : '四色撞色';
    multiOnly = true;
  } else if (rcm.gemRule === 'one' && !rcm.wholeGem.isKeep) {
    gemRecipePart = { rule: 'one', gem: { name: rcm.wholeGem.name, hex: rcm.wholeGem.hex, mat: rcm.wholeGem.mat || '锆石' } };
    gemDots = rcm.wholeGem.hex ? [rcm.wholeGem.hex] : [];
    gemSummary = `只换1颗${rcm.wholeGem.short || rcm.wholeGem.name}`;
    multiOnly = true;
  } else if (!rcm.wholeGem.isKeep) {
    gemRecipePart = { rule: 'all', gem: { name: rcm.wholeGem.name, hex: rcm.wholeGem.hex, mat: rcm.wholeGem.mat || '锆石' } };
    gemDots = rcm.wholeGem.hex ? [rcm.wholeGem.hex] : [];
    const matTag = rcm.wholeGem.mat && rcm.wholeGem.mat !== '锆石' ? rcm.wholeGem.mat : '';
    gemSummary = `全${rcm.wholeGem.short || rcm.wholeGem.name}${matTag}`;
  } else {
    gemRecipePart = { gem: { isKeep: true }, rule: 'all' };
  }

  const nameParts = [];
  if (metalSummary !== '原电镀') nameParts.push(metalSummary);
  if (gemSummary !== '宝石原色') nameParts.push(gemSummary);
  const name = (nameParts.join(' + ') || '原色微调').slice(0, 24);
  const summaryText = `${metalSummary} · ${gemSummary}`;

  return {
    name,
    metalLabel,
    metalSw,
    dots: gemDots,
    multiOnly,
    summaryText,
    coloredPaths,
    recipe: { ...metalRecipePart, ...gemRecipePart }
  };
}

function renderRecolorZoneModal() {
  const p = getModalProd();
  if (!p) return;
  const { esc } = ctx;
  const zones = p.zones || [];
  const metalPaths = p.metalPaths || [];
  const isAnalyzing = p.detectStatus === 'analyzing';

  document.getElementById('rcmTitle').textContent = `${p.name}`;
  const subParts = [];
  if (metalPaths.length) subParts.push(`${metalPaths.length} 条电镀连线`);
  if (zones.length) subParts.push(`${zones.length} 颗宝石`);
  document.getElementById('rcmSub').textContent = isAnalyzing
    ? 'DeepSeek 正在识位...'
    : (subParts.length ? subParts.join(' · ') : '未连线 · 整件生效');

  document.getElementById('rcmImg').src = p.url;
  document.getElementById('rcmToolMetal').classList.toggle('active', rcm.tab === 'metal');
  document.getElementById('rcmToolGem').classList.toggle('active', rcm.tab === 'gem');

  const aiBtn = document.getElementById('rcmAiDetect');
  aiBtn.disabled = isAnalyzing;
  aiBtn.textContent = isAnalyzing ? '识别中...' : 'AI 识位';

  const activePath = rcm.activeMetalTarget !== 'whole'
    ? metalPaths.find(mp => String(mp.id) === String(rcm.activeMetalTarget))
    : null;
  const undoBtn = document.getElementById('rcmUndoPt');
  if (undoBtn) {
    undoBtn.style.display = (rcm.tab === 'metal' && activePath && (activePath.points || []).length > 0) ? 'inline-flex' : 'none';
  }

  // Render smooth SVG pen paths on #rcmSvg
  const svgEl = document.getElementById('rcmSvg');
  if (svgEl) {
    const dimPaths = rcm.tab !== 'metal';
    svgEl.innerHTML = metalPaths.map((mp, idx) => {
      const pts = mp.points || [];
      if (pts.length < 2) return '';
      const marker = PATH_MARKERS[idx % PATH_MARKERS.length];
      const isAct = rcm.tab === 'metal' && String(rcm.activeMetalTarget) === String(mp.id);
      const d = buildSmoothSvgPath(pts);
      const op = dimPaths ? 0.34 : (isAct ? 1 : 0.72);
      return `
        <g opacity="${op}">
          <path d="${d}" fill="none" stroke="${marker.glow}" stroke-width="${isAct ? 3.8 : 2.8}" stroke-linecap="round" stroke-linejoin="round" />
          <path d="${d}" fill="none" stroke="${marker.stroke}" stroke-width="${isAct ? 1.55 : 1.15}" stroke-linecap="round" stroke-linejoin="round" />
        </g>
      `;
    }).join('');
  }

  // Render draggable pen anchors + round gem pins
  const pinsWrap = document.getElementById('rcmPins');
  let pinsHtml = '';
  metalPaths.forEach((mp, pIdx) => {
    const mpId = String(mp.id);
    const marker = PATH_MARKERS[pIdx % PATH_MARKERS.length];
    const dim = rcm.tab !== 'metal';
    (mp.points || []).forEach((pt, ptIdx) => {
      pinsHtml += `<div class="rcm-anchor ${ptIdx === 0 ? 'is-first' : ''} ${dim ? 'dimmed' : ''}"
        data-anchor-pid="${esc(mpId)}" data-anchor-idx="${ptIdx}"
        style="left:${pt.x}%;top:${pt.y}%;border-color:${marker.stroke};"
        title="拖动微调位置 · 右键删除此锚点"></div>`;
    });
  });

  zones.forEach((z, idx) => {
    const zId = String(z.id);
    const d = getZoneGem(zId);
    const active = rcm.tab === 'gem' && String(rcm.activeGemId) === zId;
    const dim = rcm.tab !== 'gem';
    const bg = d.isKeep ? '#ffffff' : (d.hex || '#f9a8d4');
    const fg = isDarkHex(bg) ? '#fff' : '#09090b';
    pinsHtml += `<div class="rcm-pin ${active ? 'active' : ''} ${dim ? 'dimmed' : ''}" data-rcm-gpin="${esc(zId)}" style="left:${z.x}%;top:${z.y}%;background:${bg};color:${fg};" title="${esc(z.label || `#${idx + 1}`)}">${idx + 1}</div>`;
  });
  pinsWrap.innerHTML = pinsHtml;

  // Bind draggable + right-click delete on pen anchors
  pinsWrap.querySelectorAll('.rcm-anchor').forEach(el => {
    const mpId = el.dataset.anchorPid;
    const ptIdx = Number(el.dataset.anchorIdx);

    el.oncontextmenu = async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const paths = (p.metalPaths || []).map(mp => ({ ...mp, points: [...(mp.points || [])] }));
      const idx = paths.findIndex(mp => String(mp.id) === String(mpId));
      if (idx < 0) return;
      paths[idx].points.splice(ptIdx, 1);
      if (!paths[idx].points.length) {
        delete rcm.metalDraft[String(mpId)];
        paths.splice(idx, 1);
        rcm.activeMetalTarget = paths.length ? String(paths[paths.length - 1].id) : 'whole';
      }
      await ctx.api(`/api/recolor/products/${encodeURIComponent(p.id)}`, 'PATCH', { metalPaths: paths });
      await ctx.fetchState();
    };

    el.onpointerdown = (e) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      rcm.tab = 'metal';
      rcm.activeMetalTarget = mpId;
      const stage = document.getElementById('rcmStage');
      const rect = stage.getBoundingClientRect();
      let moved = false;

      const onMove = (ev) => {
        moved = true;
        const nx = Math.max(2, Math.min(98, Math.round(((ev.clientX - rect.left) / rect.width) * 1000) / 10));
        const ny = Math.max(2, Math.min(98, Math.round(((ev.clientY - rect.top) / rect.height) * 1000) / 10));
        const target = (p.metalPaths || []).find(mp => String(mp.id) === String(mpId));
        if (target && target.points[ptIdx]) {
          target.points[ptIdx].x = nx;
          target.points[ptIdx].y = ny;
          el.style.left = `${nx}%`;
          el.style.top = `${ny}%`;
          // Instant live SVG curve redraw while dragging!
          if (svgEl) {
            svgEl.innerHTML = (p.metalPaths || []).map((mp, idx) => {
              const pts = mp.points || [];
              if (pts.length < 2) return '';
              const mk = PATH_MARKERS[idx % PATH_MARKERS.length];
              const isAct = String(rcm.activeMetalTarget) === String(mp.id);
              const d = buildSmoothSvgPath(pts);
              return `
                <g opacity="${isAct ? 1 : 0.72}">
                  <path d="${d}" fill="none" stroke="${mk.glow}" stroke-width="${isAct ? 3.8 : 2.8}" stroke-linecap="round" stroke-linejoin="round" />
                  <path d="${d}" fill="none" stroke="${mk.stroke}" stroke-width="${isAct ? 1.55 : 1.15}" stroke-linecap="round" stroke-linejoin="round" />
                </g>
              `;
            }).join('');
          }
        }
      };

      const onUp = async () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        if (moved) {
          dragJustEnded = true;
          await ctx.api(`/api/recolor/products/${encodeURIComponent(p.id)}`, 'PATCH', { metalPaths: p.metalPaths || [] });
          await ctx.fetchState();
        } else {
          renderRecolorZoneModal();
        }
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    };
  });

  pinsWrap.querySelectorAll('[data-rcm-gpin]').forEach(el => {
    el.onclick = (e) => {
      e.stopPropagation();
      rcm.tab = 'gem';
      rcm.activeGemId = el.dataset.rcmGpin;
      rcm.gemRule = 'custom';
      renderRecolorZoneModal();
    };
  });

  // Render BOTH 电镀层 + 锆石/宝石 simultaneously on ONE clean page!
  const body = document.getElementById('rcmPanelBody');
  const curMetalObj = rcm.activeMetalTarget === 'whole' ? rcm.wholeMetal : getPathMetal(rcm.activeMetalTarget);
  const activeMetalIdx = metalPaths.findIndex(x => String(x.id) === String(rcm.activeMetalTarget));
  const curMetalVal = `${rcm.activeMetalTarget === 'whole' ? '整件' : `L${activeMetalIdx + 1}`} · ${curMetalObj.short || curMetalObj.name}`;
  const canAddNewPath = activePath && (activePath.points || []).length >= 2 && metalPaths.length < PATH_MARKERS.length;

  const usePerZone = zones.length > 0 && rcm.activeGemId && rcm.gemRule === 'custom';
  const curGem = usePerZone ? getZoneGem(rcm.activeGemId) : rcm.wholeGem;
  const activeGemIdx = zones.findIndex(x => String(x.id) === String(rcm.activeGemId));
  const curGemVal = `${usePerZone ? `#${activeGemIdx + 1}` : '全部'} · ${curGem.short || curGem.name}`;

  body.innerHTML = `
    <div class="rcm-section ${rcm.tab === 'metal' ? 'is-active' : ''}" data-rcm-focus="metal">
      <div class="rcm-sec-top">
        <span class="rcm-sec-title">电镀层 <span class="rcm-sec-val">${esc(curMetalVal)}</span></span>
        <div class="rcm-pills">
          <button class="rcm-pill ${rcm.activeMetalTarget === 'whole' ? 'active' : ''}" data-rcm-mtarget="whole">整件</button>
          ${metalPaths.map((mp, idx) => {
            const mpId = String(mp.id);
            const mk = PATH_MARKERS[idx % PATH_MARKERS.length];
            const ptsLen = (mp.points || []).length;
            const d = getPathMetal(mpId);
            const tag = ptsLen < 2 ? `${ptsLen}点` : (d.isKeep ? `${ptsLen}点` : d.short);
            return `
              <span class="rcm-pill ${String(rcm.activeMetalTarget) === mpId ? 'active' : ''}" data-rcm-mtarget="${esc(mpId)}" style="cursor:pointer;">
                <span class="rcm-pill-dot" style="background:${mk.stroke};"></span>
                L${idx + 1} ${esc(tag)}
                <button class="rcm-pill-x" data-rcm-del-mpath="${esc(mpId)}" title="删除">×</button>
              </span>
            `;
          }).join('')}
          ${canAddNewPath ? `<button class="rcm-pill" id="btnRcmNewPath">+ 新线</button>` : ''}
        </div>
      </div>

      <div class="rcm-orbs-row">
        ${METAL_LIST.map(m => `
          <button class="rcm-orb ${m.sw} ${curMetalObj.id === m.id ? 'active' : ''}" data-rcm-mcol="${m.id}" title="${m.name}">${m.isKeep ? '⊘' : ''}</button>
        `).join('')}
        <button class="rcm-orb rainbow ${curMetalObj.id === 'custom' ? 'active has-custom' : ''}" id="rcmMetalPickerBtn" data-open-picker="1"
          style="${curMetalObj.id === 'custom' ? `--custom-hex:${curMetalObj.hex};` : ''}" title="暗黑自由取色"></button>
      </div>

      <div class="rcm-mats">
        ${METAL_FINISHES.map(f => `<button class="rcm-mat ${(curMetalObj.finish || '镜面抛光') === f ? 'active' : ''}" data-rcm-mfin="${f}">${f}</button>`).join('')}
      </div>
    </div>

    <div class="rcm-section ${rcm.tab === 'gem' ? 'is-active' : ''}" data-rcm-focus="gem">
      <div class="rcm-sec-top">
        <span class="rcm-sec-title">锆石 / 宝石 <span class="rcm-sec-val">${esc(curGemVal)}</span></span>
        <div class="rcm-quick-links">
          <button class="rcm-qlink" data-rcm-preset="one">只换1颗</button>
          <button class="rcm-qlink" data-rcm-preset="pgrad">粉渐变</button>
          <button class="rcm-qlink" data-rcm-preset="bgrad">蓝渐变</button>
          <button class="rcm-qlink" data-rcm-preset="four">四色</button>
        </div>
      </div>

      <div class="rcm-pills">
        <button class="rcm-pill ${!usePerZone ? 'active' : ''}" data-rcm-gtarget="all">全部</button>
        ${zones.map((z, idx) => {
          const zId = String(z.id);
          const d = getZoneGem(zId);
          const isAct = usePerZone && String(rcm.activeGemId) === zId;
          return `
            <span class="rcm-pill ${isAct ? 'active' : ''}" data-rcm-gtarget="${esc(zId)}" style="cursor:pointer;">
              <span class="rcm-pill-dot" style="${d.isKeep ? 'border:1px dashed rgba(255,255,255,0.45);' : `background:${d.hex};`}"></span>
              #${idx + 1}
              <button class="rcm-pill-x" data-rcm-del-gpin="${esc(zId)}" title="删除">×</button>
            </span>
          `;
        }).join('')}
      </div>

      <div class="rcm-orbs-row">
        ${GEM_LIST.map(g => `
          <button class="rcm-orb ${g.isKeep ? 'sw-keep' : ''} ${curGem.id === g.id ? 'active' : ''}"
            ${!g.isKeep ? `style="background:${g.hex};"` : ''} data-rcm-gcol="${g.id}" title="${g.name}">${g.isKeep ? '⊘' : ''}</button>
        `).join('')}
        <button class="rcm-orb rainbow ${curGem.id === 'custom' ? 'active has-custom' : ''}" id="rcmGemPickerBtn" data-open-picker="1"
          style="${curGem.id === 'custom' ? `--custom-hex:${curGem.hex};` : ''}" title="暗黑自由取色"></button>
      </div>

      <div class="rcm-mats">
        ${GEM_MATS.map(m => `<button class="rcm-mat ${(curGem.mat || '锆石') === m ? 'active' : ''}" data-rcm-gmat="${m}">${m}</button>`).join('')}
      </div>
    </div>
  `;

  // Bind Metal section events
  body.querySelectorAll('[data-rcm-mtarget]').forEach(el => {
    el.onclick = (e) => {
      if (e.target.closest('[data-rcm-del-mpath]')) return;
      rcm.tab = 'metal';
      rcm.activeMetalTarget = el.dataset.rcmMtarget;
      renderRecolorZoneModal();
    };
  });
  body.querySelector('#btnRcmNewPath')?.addEventListener('click', async () => {
    rcm.tab = 'metal';
    const paths = (p.metalPaths || []).map(mp => ({ ...mp, points: [...(mp.points || [])] }));
    const n = paths.length + 1;
    const id = `L${Date.now().toString().slice(-4)}${n}`;
    paths.push({ id, label: `连线${n}`, points: [] });
    rcm.activeMetalTarget = id;
    await ctx.api(`/api/recolor/products/${encodeURIComponent(p.id)}`, 'PATCH', { metalPaths: paths });
    await ctx.fetchState();
  });
  body.querySelectorAll('[data-rcm-del-mpath]').forEach(btn => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      const delId = String(btn.dataset.rcmDelMpath);
      delete rcm.metalDraft[delId];
      const next = (p.metalPaths || []).filter(x => String(x.id) !== delId);
      if (String(rcm.activeMetalTarget) === delId) {
        rcm.activeMetalTarget = next.length ? String(next[next.length - 1].id) : 'whole';
      }
      await ctx.api(`/api/recolor/products/${encodeURIComponent(p.id)}`, 'PATCH', { metalPaths: next });
      await ctx.fetchState();
    };
  });
  body.querySelectorAll('[data-rcm-mcol]').forEach(btn => {
    btn.onclick = () => {
      rcm.tab = 'metal';
      const m = METAL_LIST.find(x => x.id === btn.dataset.rcmMcol);
      if (!m) return;
      if (rcm.activeMetalTarget === 'whole') {
        rcm.wholeMetal = { ...m, finish: rcm.wholeMetal.finish || '镜面抛光' };
      } else {
        const prev = getPathMetal(rcm.activeMetalTarget);
        rcm.metalDraft[String(rcm.activeMetalTarget)] = { ...m, finish: prev.finish || '镜面抛光' };
      }
      renderRecolorZoneModal();
    };
  });
  body.querySelector('#rcmMetalPickerBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    rcm.tab = 'metal';
    openDarkColorPicker(e.currentTarget, curMetalObj.hex || '#d4af37', (hex) => {
      const custom = { id: 'custom', name: `定制金(${hex})`, short: hex, hex, sw: '', isKeep: false };
      if (rcm.activeMetalTarget === 'whole') {
        rcm.wholeMetal = { ...custom, finish: rcm.wholeMetal.finish || '镜面抛光' };
      } else {
        const prev = getPathMetal(rcm.activeMetalTarget);
        rcm.metalDraft[String(rcm.activeMetalTarget)] = { ...custom, finish: prev.finish || '镜面抛光' };
      }
      renderRecolorZoneModal();
    });
  });
  body.querySelectorAll('[data-rcm-mfin]').forEach(btn => {
    btn.onclick = () => {
      rcm.tab = 'metal';
      const fin = btn.dataset.rcmMfin;
      if (rcm.activeMetalTarget === 'whole') rcm.wholeMetal.finish = fin;
      else {
        const prev = getPathMetal(rcm.activeMetalTarget);
        rcm.metalDraft[String(rcm.activeMetalTarget)] = { ...prev, finish: fin };
      }
      renderRecolorZoneModal();
    };
  });

  // Bind Gem section events
  body.querySelectorAll('[data-rcm-preset]').forEach(btn => {
    btn.onclick = () => { rcm.tab = 'gem'; applyGemPreset(btn.dataset.rcmPreset, zones); };
  });
  body.querySelectorAll('[data-rcm-gtarget]').forEach(el => {
    el.onclick = (e) => {
      if (e.target.closest('[data-rcm-del-gpin]')) return;
      rcm.tab = 'gem';
      const t = el.dataset.rcmGtarget;
      if (t === 'all') {
        rcm.gemRule = 'all';
      } else {
        rcm.activeGemId = t;
        rcm.gemRule = 'custom';
      }
      renderRecolorZoneModal();
    };
  });
  body.querySelectorAll('[data-rcm-del-gpin]').forEach(btn => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      const delId = String(btn.dataset.rcmDelGpin);
      delete rcm.gemDraft[delId];
      const next = (p.zones || []).filter(x => String(x.id) !== delId);
      if (String(rcm.activeGemId) === delId) rcm.activeGemId = next[0]?.id != null ? String(next[0].id) : null;
      if (!next.length) rcm.gemRule = 'all';
      await ctx.api(`/api/recolor/products/${encodeURIComponent(p.id)}`, 'PATCH', { zones: next });
      await ctx.fetchState();
    };
  });
  body.querySelectorAll('[data-rcm-gcol]').forEach(btn => {
    btn.onclick = () => {
      rcm.tab = 'gem';
      const g = GEM_LIST.find(x => x.id === btn.dataset.rcmGcol);
      if (!g) return;
      if (usePerZone) {
        const prev = getZoneGem(rcm.activeGemId);
        rcm.gemDraft[String(rcm.activeGemId)] = { ...g, mat: prev.mat || '锆石' };
      } else {
        rcm.wholeGem = { ...g, mat: rcm.wholeGem.mat || '锆石' };
        if (rcm.gemRule !== 'one') rcm.gemRule = 'all';
      }
      renderRecolorZoneModal();
    };
  });
  body.querySelector('#rcmGemPickerBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    rcm.tab = 'gem';
    openDarkColorPicker(e.currentTarget, curGem.hex || '#ec4899', (hex) => {
      const custom = { id: 'custom', name: `定制色(${hex})`, short: hex, hex, isKeep: false };
      if (usePerZone) {
        const prev = getZoneGem(rcm.activeGemId);
        rcm.gemDraft[String(rcm.activeGemId)] = { ...custom, mat: prev.mat || '锆石' };
      } else {
        rcm.wholeGem = { ...custom, mat: rcm.wholeGem.mat || '锆石' };
        if (rcm.gemRule !== 'one') rcm.gemRule = 'all';
      }
      renderRecolorZoneModal();
    });
  });
  body.querySelectorAll('[data-rcm-gmat]').forEach(btn => {
    btn.onclick = () => {
      rcm.tab = 'gem';
      const mat = btn.dataset.rcmGmat;
      if (usePerZone) {
        const prev = getZoneGem(rcm.activeGemId);
        rcm.gemDraft[String(rcm.activeGemId)] = { ...prev, mat };
      } else {
        rcm.wholeGem.mat = mat;
      }
      renderRecolorZoneModal();
    };
  });

  const built = buildModalRecipePayload();
  document.getElementById('rcmSummary').textContent = built.summaryText;
}

function applyGemPreset(preset, zones) {
  const byId = (id) => GEM_LIST.find(x => x.id === id) || GEM_LIST[0];
  const mat = rcm.wholeGem.mat || '锆石';
  const fillFromPalette = (palette) => {
    if (zones.length) {
      rcm.gemRule = 'custom';
      rcm.gemDraft = {};
      zones.forEach((z, idx) => {
        const g = palette[idx % palette.length];
        rcm.gemDraft[String(z.id)] = { ...g, mat };
      });
      rcm.activeGemId = String(zones[0].id);
    } else {
      rcm.gemPalette = palette.map(g => ({ name: g.name, hex: g.hex, mat }));
    }
  };

  if (preset === 'one') {
    const rose = { ...byId('rose'), mat };
    if (zones.length) {
      rcm.gemRule = 'custom';
      rcm.gemDraft = {};
      const target = zones[2] || zones[0];
      zones.forEach(z => { rcm.gemDraft[String(z.id)] = String(z.id) === String(target.id) ? rose : { ...GEM_LIST[0], mat }; });
      rcm.activeGemId = String(target.id);
    } else {
      rcm.gemRule = 'one';
      rcm.wholeGem = rose;
    }
  } else if (preset === 'pgrad') {
    rcm.gemRule = zones.length ? 'custom' : 'grad';
    fillFromPalette([byId('pink'), byId('white'), byId('rose'), byId('pink')]);
  } else if (preset === 'bgrad') {
    rcm.gemRule = zones.length ? 'custom' : 'grad';
    fillFromPalette([byId('ice'), byId('white'), byId('royal'), byId('turq')]);
  } else if (preset === 'four') {
    rcm.gemRule = zones.length ? 'custom' : 'contrast';
    fillFromPalette([byId('pink'), byId('olive'), byId('ice'), byId('citrine')]);
  } else if (preset === 'same') {
    const pick = rcm.wholeGem.isKeep ? { ...byId('pink'), mat } : { ...rcm.wholeGem };
    rcm.wholeGem = pick;
    rcm.gemRule = 'all';
    rcm.gemDraft = {};
  }
  renderRecolorZoneModal();
}

async function saveModalAsTemplate() {
  const built = buildModalRecipePayload();
  const name = prompt('保存为常用模板名称：', built.name);
  if (!name || !name.trim()) return;
  try {
    await ctx.api('/api/recolor/templates', 'POST', {
      name: name.trim(),
      metalLabel: built.metalLabel,
      metalSw: built.metalSw,
      dots: built.dots,
      multiOnly: built.multiOnly,
      recipe: built.recipe
    });
    ctx.showToast(`已保存常用模板「${name.trim()}」`);
    await ctx.fetchState();
  } catch (e) { ctx.showToast(e.message); }
}

async function applyModalAndGenerate() {
  const p = getModalProd();
  if (!p) return;
  const incomplete = (p.metalPaths || []).some(mp => (mp.points || []).length === 1 && !getPathMetal(mp.id).isKeep);
  if (incomplete) {
    ctx.showToast('钢笔路径至少点 2 个锚点才能连成线');
    return;
  }
  const built = buildModalRecipePayload();
  try {
    let guideDataUrl = '';
    if (built.coloredPaths && built.coloredPaths.length) {
      guideDataUrl = await renderPenGuideDataUrl(p.url, built.coloredPaths);
    }
    const res = await ctx.api('/api/recolor/cols', 'POST', {
      name: built.name,
      metalLabel: built.metalLabel,
      metalSw: built.metalSw,
      dots: built.dots,
      multiOnly: built.multiOnly,
      guideDataUrl,
      recipe: built.recipe,
      prepend: true
    });
    const col = res.col;
    closeRecolorZoneModal();
    await ctx.fetchState();
    await ctx.api('/api/recolor/generate', 'POST', { items: [{ key: `${p.id}_${col.id}` }] });
    ctx.showToast(guideDataUrl ? `已带钢笔路径图提交「${p.name} · ${col.name}」` : `已提交「${p.name} · ${col.name}」生成`);
  } catch (e) { ctx.showToast(e.message); }
}

/* ============================================================================
   + 自定义列 & 配色配置 MODAL
============================================================================ */
function openAddColModal() {
  colDlg.open = true;
  colDlg.mode = 'add';
  colDlg.name = '';
  colDlg.metal = { ...METAL_LIST[0], finish: '镜面抛光' };
  colDlg.gem = { ...GEM_LIST[2], mat: '锆石' };
  colDlg.rule = 'all';
  document.getElementById('addRcColTitle').textContent = '自定义配色列';
  document.getElementById('addRcColConfirm').style.display = 'inline-flex';
  document.getElementById('addRcColCancel').textContent = '取消';
  document.getElementById('addRecolorColModal').classList.add('open');
  renderAddColModal();
}

function openConfigColsModal() {
  colDlg.open = true;
  colDlg.mode = 'config';
  document.getElementById('addRcColTitle').textContent = '配色方案配置';
  document.getElementById('addRcColConfirm').style.display = 'none';
  document.getElementById('addRcColCancel').textContent = '完成';
  document.getElementById('addRecolorColModal').classList.add('open');
  renderConfigColsModal();
}

function closeAddColModal() {
  colDlg.open = false;
  closeDarkColorPicker();
  document.getElementById('addRecolorColModal').classList.remove('open');
}

function renderConfigColsModal() {
  const body = document.getElementById('addRcColBody');
  if (!body) return;
  const cols = ctx.ui.state?.recolorCols || [];
  body.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
      <span style="font-size:12px;color:var(--text-2);">当前矩阵共 <b style="color:#fff;">${cols.length}</b> 个配色列</span>
      <button class="btn btn-sm btn-primary" id="cfgAddNewCol">+ 新增自定义列</button>
    </div>
    <div class="cfg-col-list">
      ${cols.length ? cols.map(c => `
        <div class="cfg-col-row">
          <div style="display:flex;align-items:center;gap:8px;min-width:0;">
            <span class="rc-dot-metal ${ctx.esc(c.metalSw || 'sw-silver')}"></span>
            ${(c.dots || []).slice(0, 3).map(h => `<span class="rc-dot-gem" style="background:${ctx.esc(h)};"></span>`).join('')}
            <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${ctx.esc(c.name)}</span>
          </div>
          <button class="btn btn-sm btn-ghost" style="color:#fca5a5;" data-cfg-del-col="${ctx.esc(c.id)}">移除</button>
        </div>
      `).join('') : `<div style="text-align:center;color:var(--text-3);padding:18px;font-size:12px;">暂无配色列</div>`}
    </div>
  `;
  body.querySelector('#cfgAddNewCol')?.addEventListener('click', openAddColModal);
  body.querySelectorAll('[data-cfg-del-col]').forEach(btn => {
    btn.onclick = async () => {
      await ctx.api(`/api/recolor/cols/${encodeURIComponent(btn.dataset.cfgDelCol)}`, 'DELETE');
      await ctx.fetchState();
      renderConfigColsModal();
    };
  });
}

function renderAddColModal() {
  const body = document.getElementById('addRcColBody');
  if (!body) return;
  const autoName = `${colDlg.metal.isKeep ? '' : colDlg.metal.short + '+'}${colDlg.gem.isKeep ? '原钻' : (colDlg.rule === 'one' ? '单颗' : '全') + colDlg.gem.short}`;
  body.innerHTML = `
    <div class="field-group">
      <label class="field-label">列名（留空自动命名：${ctx.esc(autoName)}）</label>
      <input class="field-input" id="addRcColName" value="${ctx.esc(colDlg.name)}" placeholder="${ctx.esc(autoName)}" />
    </div>
    <div>
      <div class="rcm-sec-top" style="margin-bottom:6px;"><span class="rcm-sec-title">电镀层</span><span class="rcm-sec-val">${ctx.esc(colDlg.metal.name)}</span></div>
      <div class="rcm-orbs-row">
        ${METAL_LIST.map(m => `<button class="rcm-orb ${m.sw} ${colDlg.metal.id === m.id ? 'active' : ''}" data-ac-m="${m.id}" title="${m.name}">${m.isKeep ? '⊘' : ''}</button>`).join('')}
        <button class="rcm-orb rainbow ${colDlg.metal.id === 'custom' ? 'active has-custom' : ''}" id="acMetalPickerBtn" data-open-picker="1"
          style="${colDlg.metal.id === 'custom' ? `--custom-hex:${colDlg.metal.hex};` : ''}" title="暗黑自由取色"></button>
      </div>
    </div>
    <div>
      <div class="rcm-sec-top" style="margin-bottom:6px;"><span class="rcm-sec-title">宝石颜色</span><span class="rcm-sec-val">${ctx.esc(colDlg.gem.name)} · ${ctx.esc(colDlg.gem.mat)}</span></div>
      <div class="rcm-orbs-row">
        ${GEM_LIST.map(g => `<button class="rcm-orb ${g.isKeep ? 'sw-keep' : ''} ${colDlg.gem.id === g.id ? 'active' : ''}" style="${g.isKeep ? '' : `background:${g.hex};`}" data-ac-g="${g.id}" title="${g.name}">${g.isKeep ? '⊘' : ''}</button>`).join('')}
        <button class="rcm-orb rainbow ${colDlg.gem.id === 'custom' ? 'active has-custom' : ''}" id="acGemPickerBtn" data-open-picker="1"
          style="${colDlg.gem.id === 'custom' ? `--custom-hex:${colDlg.gem.hex};` : ''}" title="暗黑自由取色"></button>
      </div>
    </div>
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
      <div class="rcm-mats">
        ${GEM_MATS.map(m => `<button class="rcm-mat ${colDlg.gem.mat === m ? 'active' : ''}" data-ac-mat="${m}">${m}</button>`).join('')}
      </div>
      <div class="rcm-mats">
        <button class="rcm-mat ${colDlg.rule === 'all' ? 'active' : ''}" data-ac-rule="all">全部宝石</button>
        <button class="rcm-mat ${colDlg.rule === 'one' ? 'active' : ''}" data-ac-rule="one">只换1颗</button>
      </div>
    </div>
  `;

  body.querySelector('#addRcColName')?.addEventListener('input', (e) => { colDlg.name = e.target.value; });
  body.querySelectorAll('[data-ac-m]').forEach(btn => {
    btn.onclick = () => {
      const m = METAL_LIST.find(x => x.id === btn.dataset.acM);
      if (m) { colDlg.metal = { ...m, finish: '镜面抛光' }; renderAddColModal(); }
    };
  });
  body.querySelector('#acMetalPickerBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    openDarkColorPicker(e.currentTarget, colDlg.metal.hex || '#d4af37', (hex) => {
      colDlg.metal = { id: 'custom', name: `定制金(${hex})`, short: hex, hex, sw: '', isKeep: false, finish: '镜面抛光' };
      renderAddColModal();
    });
  });
  body.querySelectorAll('[data-ac-g]').forEach(btn => {
    btn.onclick = () => {
      const g = GEM_LIST.find(x => x.id === btn.dataset.acG);
      if (g) { colDlg.gem = { ...g, mat: colDlg.gem.mat || '锆石' }; renderAddColModal(); }
    };
  });
  body.querySelector('#acGemPickerBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    openDarkColorPicker(e.currentTarget, colDlg.gem.hex || '#ec4899', (hex) => {
      colDlg.gem = { id: 'custom', name: `定制色(${hex})`, short: hex, hex, isKeep: false, mat: colDlg.gem.mat || '锆石' };
      renderAddColModal();
    });
  });
  body.querySelectorAll('[data-ac-mat]').forEach(btn => {
    btn.onclick = () => { colDlg.gem.mat = btn.dataset.acMat; renderAddColModal(); };
  });
  body.querySelectorAll('[data-ac-rule]').forEach(btn => {
    btn.onclick = () => { colDlg.rule = btn.dataset.acRule; renderAddColModal(); };
  });
}

async function confirmAddCustomCol() {
  const autoName = `${colDlg.metal.isKeep ? '' : colDlg.metal.short + '+'}${colDlg.gem.isKeep ? '原钻' : (colDlg.rule === 'one' ? '单颗' : '全') + colDlg.gem.short}`;
  const name = (colDlg.name || '').trim() || autoName;
  const recipe = {
    metal: colDlg.metal.isKeep ? { isKeep: true } : { name: colDlg.metal.name, hex: colDlg.metal.hex, finish: colDlg.metal.finish || '镜面抛光' },
    gem: colDlg.gem.isKeep ? { isKeep: true } : { name: colDlg.gem.name, hex: colDlg.gem.hex, mat: colDlg.gem.mat || '锆石' },
    rule: colDlg.rule
  };
  try {
    closeAddColModal();
    await addColAndRunAll({
      name,
      metalLabel: colDlg.metal.isKeep ? '原电镀' : colDlg.metal.short,
      metalSw: colDlg.metal.isKeep ? 'sw-silver' : colDlg.metal.sw,
      dots: colDlg.gem.isKeep ? [] : (colDlg.gem.hex ? [colDlg.gem.hex] : []),
      multiOnly: colDlg.rule === 'one',
      recipe
    });
  } catch (e) { ctx.showToast(e.message); }
}
