import { renderTemplateToDataUrl } from '/template-engine.js';

const DL_ICON = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`;
const RING_R = 24;
const RING_C = +(2 * Math.PI * RING_R).toFixed(2);
const WB_RING_R = 7;
const WB_RING_C = +(2 * Math.PI * WB_RING_R).toFixed(2);

const ui = {
  state: null,
  stats: { running: 0, queued: 0, paused: false, isBusy: false, concurrency: 3, avgSec: 45 },
  config: null,
  isLocalWin: false,
  catalog: { shops: ['恒光', '芙宁娜1', '正樾', '夜兰'], mainTemplates: [], skuTemplates: [] },
  drawerOpen: window.innerWidth >= 1220,
  tplKind: 'main', // 'main' | 'sku'
  tplShop: '全部',
  draggingTemplateId: null,
  focusedKey: null,
  replaceTarget: null, // { type: 'product'|'scene'|'whitebg'|'cell', id }
  lb: {
    open: false,
    key: null,
    zoom: 100,
    pinMode: false,
    pins: [],
    editingPin: null
  }
};

const reapplyingKeys = new Set();

function calcRingProgress(startedAt, avgSec = 45) {
  if (!startedAt) return { pct: 6, sec: 0, slow: false };
  const sec = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  const target = Math.max(25, Math.min(90, avgSec || 45));
  const ratio = sec / target;
  const pct = ratio <= 1
    ? 6 + 82 * (1 - Math.pow(1 - ratio, 1.7))
    : 88 + 11 * (1 - Math.exp(-(ratio - 1) * 0.9));
  return { pct: Math.min(99, Math.max(6, Math.round(pct))), sec, slow: sec > target * 1.35 };
}

let toastTimer = null;
function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
}

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function coordsToAreaLabel(xPct, yPct) {
  const col = xPct < 33 ? '左侧' : (xPct > 67 ? '右侧' : '中部');
  const row = yPct < 33 ? '上方' : (yPct > 67 ? '下方' : '中间');
  if (col === '中部' && row === '中间') return '画面正中心';
  if (col === '中部') return `画面正${row}`;
  if (row === '中间') return `画面${col}中部`;
  return `画面${col.replace('侧', '')}${row.replace('方', '')}角`;
}

async function api(url, method = 'GET', body = null) {
  const opts = { method, headers: {} };
  if (body !== null) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(url, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(new Error('读取文件失败'));
    r.readAsDataURL(file);
  });
}

function filterImageFiles(fileList) {
  return Array.from(fileList || [])
    .filter(f => /\.(jpe?g|png|webp|bmp|gif)$/i.test(f.name) && f.size > 0)
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
}

function getAllTemplates() {
  const customs = ui.state?.customTemplates || [];
  return [...customs, ...(ui.catalog.mainTemplates || []), ...(ui.catalog.skuTemplates || [])];
}

function findTemplateById(id) {
  return getAllTemplates().find(t => t.id === id) || null;
}

function getVisibleScenes() {
  if (!ui.state) return [];
  const pr = ui.state.presets.find(p => p.id === ui.state.activePresetId);
  if (!pr) return ui.state.scenes;
  return ui.state.scenes.filter(s => pr.sceneIds.includes(s.id));
}

function getVisibleCells() {
  if (!ui.state) return [];
  const scenes = getVisibleScenes();
  const out = [];
  for (const p of ui.state.products) {
    for (const s of scenes) {
      const c = ui.state.cells[`${p.id}_${s.id}`];
      if (c) out.push(c);
    }
  }
  return out;
}

function getCurrentVerObj(cell) {
  if (!cell || !cell.versions || !cell.versions.length) return null;
  return cell.versions[cell.activeVer] || cell.versions[cell.versions.length - 1];
}

function getCellDisplayUrl(cell) {
  const v = getCurrentVerObj(cell);
  if (!v) return '';
  if (cell.templateRender && !cell.templateRender.needsReapply) {
    return cell.templateRender.jpgUrl || cell.templateRender.url || v.jpgUrl || v.url;
  }
  return v.jpgUrl || v.url;
}

function downloadUrl(url, filename) {
  const sep = url.includes('?') ? '&' : '?';
  const a = document.createElement('a');
  a.href = `${url}${sep}download=${encodeURIComponent(filename)}`;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  showToast(`已开始下载：${filename}`);
}

/* ================= STATE SYNC, SSE & AUTO RE-APPLY TEMPLATES ================= */
let isFetching = false;
async function fetchState() {
  if (isFetching) return;
  isFetching = true;
  try {
    const data = await api('/api/state');
    ui.state = data.state;
    ui.stats = data.stats;
    ui.config = data.config;
    ui.isLocalWin = Boolean(data.isLocalWin);
    renderAll();
    checkNeedsTemplateReapply();
  } finally {
    isFetching = false;
  }
}

async function loadCatalog() {
  try {
    const res = await fetch('/templates/catalog.json');
    if (res.ok) ui.catalog = await res.json();
  } catch (err) {
    console.warn('catalog load failed:', err);
  }
  renderDrawer();
}

// If an AI cell finished a new version (v2) while having a template attached, automatically re-render the template!
function checkNeedsTemplateReapply() {
  if (!ui.state) return;
  for (const cell of Object.values(ui.state.cells)) {
    if (cell.status === 'done' && !cell.deleted && cell.templateRender?.needsReapply && !reapplyingKeys.has(cell.key)) {
      const tpl = findTemplateById(cell.templateRender.templateId);
      if (!tpl) continue;
      reapplyingKeys.add(cell.key);
      renderAndSaveTemplateOnCell(cell.key, tpl, cell.templateRender.skuFields || {}, cell.templateRender.transform || null, true)
        .finally(() => reapplyingKeys.delete(cell.key));
    }
  }
}

function connectSSE() {
  const dot = document.getElementById('sseDot');
  let es = null;
  const open = () => {
    es = new EventSource('/api/events');
    es.onopen = () => dot.classList.remove('offline');
    es.onerror = () => {
      dot.classList.add('offline');
      try { es.close(); } catch {}
      setTimeout(open, 3000);
    };
    es.onmessage = async (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.stats) ui.stats = msg.stats;
        if (msg.toast) showToast(msg.toast);
        if (msg.type === 'state' || msg.type === 'cell_update' || msg.type === 'product_update' || msg.type === 'config') {
          await fetchState();
        } else {
          renderTopbar();
        }
      } catch {}
    };
  };
  open();

  setInterval(() => {
    if (ui.stats?.isBusy) fetchState().catch(() => {});
  }, 5000);

  setInterval(() => {
    if (!ui.state) return;
    document.querySelectorAll('[data-ring-cell]').forEach(wrap => {
      const cell = ui.state.cells[wrap.dataset.ringCell];
      if (!cell || cell.status !== 'running') return;
      const { pct, sec, slow } = calcRingProgress(cell.startedAt, ui.stats?.avgSec);
      const offset = RING_C * (1 - pct / 100);
      const bar = wrap.querySelector('.ring-bar');
      const pctEl = wrap.querySelector('.ring-pct');
      const metaEl = wrap.querySelector('.ring-meta');
      if (bar) { bar.style.strokeDashoffset = offset.toFixed(1); bar.classList.toggle('slow', slow); }
      if (pctEl) pctEl.textContent = `${pct}%`;
      if (metaEl) {
        const retryTag = cell.attempt > 1 ? `重试 ${cell.attempt}/${cell.maxAttempts} · ` : '';
        metaEl.textContent = slow ? `${retryTag}${sec}s 仍在生成` : `${retryTag}${sec}s`;
      }
    });
    document.querySelectorAll('[data-ring-wb]').forEach(wrap => {
      const p = ui.state.products.find(x => x.id === wrap.dataset.ringWb);
      if (!p || p.whiteBgStatus !== 'running') return;
      const { pct, sec } = calcRingProgress(p.whiteBgStartedAt, ui.stats?.avgSec);
      const bar = wrap.querySelector('.wb-ring-bar');
      const lbl = wrap.querySelector('.whitebg-label');
      if (bar) bar.style.strokeDashoffset = (WB_RING_C * (1 - pct / 100)).toFixed(1);
      if (lbl) lbl.textContent = `白底图 ${pct}% (${sec}s)`;
    });
  }, 500);
}

/* ================= RENDER ================= */
function renderAll() {
  if (!ui.state) return;
  renderTopbar();
  renderMatrix();
  renderDrawer();
  if (ui.lb.open) renderLightbox();
}

function renderTopbar() {
  const sel = document.getElementById('presetSelect');
  if (ui.state.presets.length > 1) {
    sel.style.display = 'inline-block';
    sel.innerHTML = ui.state.presets.map(p => {
      const cnt = p.sceneIds.filter(id => ui.state.scenes.some(s => s.id === id)).length;
      return `<option value="${esc(p.id)}" ${p.id === ui.state.activePresetId ? 'selected' : ''}>${esc(p.name)} (${cnt})</option>`;
    }).join('');
  } else {
    sel.style.display = 'none';
  }

  const cells = getVisibleCells();
  const readyCount = cells.filter(c => c.status === 'done' && !c.deleted).length;
  const failedCount = cells.filter(c => c.status === 'failed' && !c.deleted).length;
  const wbCount = ui.state.products.filter(p => p.whiteBg).length;

  const busyPill = document.getElementById('busyPill');
  if (ui.stats.paused) {
    busyPill.style.display = 'inline-flex';
    busyPill.textContent = `已暂停 · 排队 ${ui.stats.queued}`;
  } else if (ui.stats.isBusy) {
    busyPill.style.display = 'inline-flex';
    busyPill.textContent = `并发 ${ui.stats.running}/${ui.stats.concurrency} · 排队 ${ui.stats.queued}`;
  } else {
    busyPill.style.display = 'none';
  }

  const runBtn = document.getElementById('btnRunAll');
  if (ui.stats.isBusy) {
    runBtn.textContent = `急停 (${ui.stats.queued})`;
    runBtn.className = 'btn btn-danger';
  } else {
    runBtn.textContent = '一键全跑';
    runBtn.className = 'btn btn-primary';
  }

  const retryBtn = document.getElementById('btnRetryFailed');
  retryBtn.style.display = failedCount > 0 ? 'inline-flex' : 'none';
  retryBtn.textContent = `重跑失败 (${failedCount})`;

  document.getElementById('btnExport').textContent = `按产品导出 (${readyCount + wbCount})`;

  const drawer = document.getElementById('tplDrawer');
  const toggleBtn = document.getElementById('btnToggleDrawer');
  drawer.classList.toggle('collapsed', !ui.drawerOpen);
  toggleBtn.classList.toggle('active-drawer', ui.drawerOpen);
}

function renderDrawer() {
  const customs = (ui.state?.customTemplates || []).filter(t => t.kind === ui.tplKind);
  const builtins = ui.tplKind === 'sku' ? (ui.catalog.skuTemplates || []) : (ui.catalog.mainTemplates || []);
  const allInKind = [...customs, ...builtins];

  const mainCount = (ui.catalog.mainTemplates?.length || 0) + (ui.state?.customTemplates || []).filter(t => t.kind === 'main').length;
  const skuCount = (ui.catalog.skuTemplates?.length || 0) + (ui.state?.customTemplates || []).filter(t => t.kind === 'sku').length;
  document.getElementById('tabMainTpl').textContent = `主图模板 (${mainCount})`;
  document.getElementById('tabSkuTpl').textContent = `SKU 模板 (${skuCount})`;
  document.getElementById('tabMainTpl').classList.toggle('active', ui.tplKind === 'main');
  document.getElementById('tabSkuTpl').classList.toggle('active', ui.tplKind === 'sku');

  // Build shop list dynamically (preserving shop order: 恒光 / 芙宁娜1 / 正樾 / 夜兰 + any custom shop)
  const shopSet = new Set(['全部', ...(ui.catalog.shops || [])]);
  allInKind.forEach(t => { if (t.shop) shopSet.add(t.shop); });
  const shops = Array.from(shopSet);
  if (!shops.includes(ui.tplShop)) ui.tplShop = '全部';

  const shopTabs = document.getElementById('tplShopTabs');
  shopTabs.innerHTML = shops.map(shop => {
    const cnt = shop === '全部' ? allInKind.length : allInKind.filter(t => t.shop === shop).length;
    if (shop !== '全部' && cnt === 0) return '';
    return `<button class="tpl-shop-pill ${shop === ui.tplShop ? 'active' : ''}" data-shop="${esc(shop)}">${esc(shop)}</button>`;
  }).join('');

  shopTabs.querySelectorAll('[data-shop]').forEach(btn => {
    btn.onclick = () => { ui.tplShop = btn.dataset.shop; renderDrawer(); };
  });

  const filtered = ui.tplShop === '全部' ? allInKind : allInKind.filter(t => t.shop === ui.tplShop);
  const grid = document.getElementById('tplGrid');
  grid.innerHTML = filtered.map(t => `
    <div class="tpl-card" draggable="true" data-tpl-id="${esc(t.id)}" title="${esc(t.name)}（拖到格子/行/列直接套版）">
      <div class="tpl-card-img-wrap">
        <img src="${esc(t.example || t.blank)}" alt="${esc(t.name)}" loading="lazy" />
        <span class="tpl-shop-tag">${esc(t.shop)}</span>
        ${t.isCustom ? `<button class="tpl-card-del" data-del-tpl="${esc(t.id)}" title="删除自定义模板">×</button>` : ''}
      </div>
      <div class="tpl-card-name">${esc(t.name)}</div>
    </div>
  `).join('');

  grid.querySelectorAll('.tpl-card').forEach(card => {
    const tplId = card.dataset.tplId;
    card.ondragstart = (e) => {
      ui.draggingTemplateId = tplId;
      card.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'copy';
      e.dataTransfer.setData('text/plain', tplId);
    };
    card.ondragend = () => {
      ui.draggingTemplateId = null;
      card.classList.remove('dragging');
      document.querySelectorAll('.drop-over').forEach(el => el.classList.remove('drop-over'));
    };
  });

  grid.querySelectorAll('[data-del-tpl]').forEach(btn => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      await api(`/api/templates/${encodeURIComponent(btn.dataset.delTpl)}`, 'DELETE');
      showToast('已删除自定义模板');
      await fetchState();
    };
  });
}

function renderMatrix() {
  const grid = document.getElementById('matrixGrid');
  const scenes = getVisibleScenes();
  grid.style.gridTemplateColumns = `var(--left-col) repeat(${scenes.length}, var(--cell-size)) 72px`;

  let html = `
    <div class="corner-cell">
      <div>
        <div class="corner-title">
          <span>原图 × 场景</span>
          <span style="font-family:ui-monospace,monospace;font-size:11px;color:var(--text-3);">${ui.state.products.length}×${scenes.length}</span>
        </div>
        <div class="corner-legend">
          <span class="legend-item"><span class="legend-dot prod"></span>左列原图</span>
          <span class="legend-item"><span class="legend-dot scene"></span>顶栏场景</span>
        </div>
      </div>
      <div class="corner-actions">
        <button class="btn btn-prod-accent" id="btnCornerProdFolder">+ 传产品文件夹</button>
        <button class="btn btn-scene-accent" id="btnCornerSceneFolder">+ 传场景文件夹</button>
      </div>
    </div>
  `;

  scenes.forEach(s => {
    html += `
      <div class="scene-head" data-drop-col="${s.id}">
        <div class="scene-thumb-wrap">
          <img src="${s.url}" alt="${esc(s.name)}" loading="lazy" />
          <div class="scene-head-hover">
            <button class="mini-chip" data-act="rep-scene" data-id="${s.id}">替换</button>
            <button class="mini-chip del" data-act="del-scene" data-id="${s.id}">删除</button>
          </div>
        </div>
        <div class="scene-meta">
          <span class="scene-name" data-act="rename-scene" data-id="${s.id}" title="点击改名">${esc(s.name)}</span>
          <span class="scene-code">${s.id}</span>
        </div>
        <button class="btn-run-axis btn-run-col" data-act="run-col" data-id="${s.id}">▶ 跑这列</button>
      </div>
    `;
  });

  html += `<button class="add-scene-col" id="btnAddSceneSingle"><span style="font-size:18px;line-height:1;">+</span><span>加场景</span></button>`;

  ui.state.products.forEach(p => {
    const hasDeletedInRow = scenes.some(s => ui.state.cells[`${p.id}_${s.id}`]?.deleted);

    let wbHtml = '';
    if (p.whiteBgStatus === 'running' || p.whiteBgStatus === 'queued') {
      const { pct, sec } = p.whiteBgStatus === 'running' ? calcRingProgress(p.whiteBgStartedAt, ui.stats?.avgSec) : { pct: 0, sec: 0 };
      const wbOff = (WB_RING_C * (1 - pct / 100)).toFixed(1);
      wbHtml = `
        <div class="whitebg-bar" data-ring-wb="${p.id}">
          <svg class="wb-ring-svg" viewBox="0 0 18 18">
            <circle class="wb-ring-track" cx="9" cy="9" r="${WB_RING_R}"/>
            <circle class="wb-ring-bar" cx="9" cy="9" r="${WB_RING_R}" stroke-dasharray="${WB_RING_C}" stroke-dashoffset="${p.whiteBgStatus === 'running' ? wbOff : WB_RING_C * 0.75}"/>
          </svg>
          <span class="whitebg-label">${p.whiteBgStatus === 'running' ? `白底图 ${pct}% (${sec}s)` : '白底图排队中...'}</span>
        </div>
      `;
    } else if (p.whiteBg) {
      wbHtml = `
        <div class="whitebg-bar">
          <div class="whitebg-preview-mini" data-act="open-wb" data-id="${p.id}" title="查看/修改白底图">
            <img src="${p.whiteBg.jpgUrl || p.whiteBg.url}" alt="白底图" />
          </div>
          <span class="whitebg-label">白底图</span>
          <div class="whitebg-ops">
            <button class="whitebg-op" data-act="open-wb" data-id="${p.id}" title="改图/替换">✎</button>
            <button class="whitebg-op" data-act="dl-wb" data-id="${p.id}" title="下载">↓</button>
            <button class="whitebg-op del" data-act="del-wb" data-id="${p.id}" title="删除">×</button>
          </div>
        </div>
      `;
    } else if (p.whiteBgStatus === 'failed') {
      wbHtml = `
        <div class="whitebg-bar" style="border-color:rgba(239,68,68,0.4);">
          <button class="whitebg-trigger" data-act="gen-wb" data-id="${p.id}" style="color:#fca5a5;" title="${esc(p.whiteBgError)}">
            <span>!</span><span>白底失败 · 重试</span>
          </button>
        </div>
      `;
    } else {
      wbHtml = `
        <div class="whitebg-bar">
          <button class="whitebg-trigger" data-act="gen-wb" data-id="${p.id}">
            <span>◻</span><span>白底图</span>
          </button>
        </div>
      `;
    }

    html += `
      <div class="product-cell" data-drop-row="${p.id}">
        <div class="product-top">
          <div class="product-thumb-wrap">
            <img src="${p.url}" alt="${esc(p.name)}" loading="lazy" />
            <div class="product-thumb-hover">
              <button class="mini-chip" data-act="rep-prod" data-id="${p.id}">替换</button>
              <button class="mini-chip del" data-act="del-prod" data-id="${p.id}">删除</button>
            </div>
          </div>
          <div class="product-info">
            <div>
              <div class="product-code">${p.id}</div>
              <div class="product-name" data-act="rename-prod" data-id="${p.id}" title="点击改名">${esc(p.name)}</div>
            </div>
          </div>
        </div>
        <div class="row-action-strip">
          <button class="btn-run-axis btn-run-row" data-act="run-row" data-id="${p.id}">▶ 跑这行</button>
          ${hasDeletedInRow ? `<button class="row-restore-btn" data-act="restore-row" data-id="${p.id}" title="恢复本行已删格子">恢复</button>` : ''}
        </div>
        ${wbHtml}
      </div>
    `;

    scenes.forEach(s => {
      const cell = ui.state.cells[`${p.id}_${s.id}`];
      if (!cell) return;
      const hasTpl = Boolean(cell.templateRender);
      const cls = [
        'gen-cell',
        ui.focusedKey === cell.key ? 'is-focused' : '',
        cell.deleted ? 'is-deleted' : '',
        cell.status === 'failed' ? 'is-failed' : '',
        (cell.versions.length > 1 || hasTpl) ? 'has-multi' : ''
      ].filter(Boolean).join(' ');

      if (cell.deleted) {
        html += `
          <div class="${cls}" data-cell="${cell.key}">
            <div class="cell-state-box">
              <div class="state-title">已删除</div>
              <button class="btn btn-sm" data-act="restore-cell" data-key="${cell.key}">恢复</button>
            </div>
          </div>
        `;
      } else if (cell.status === 'running' || cell.status === 'queued') {
        const isRunning = cell.status === 'running';
        const { pct, sec, slow } = isRunning ? calcRingProgress(cell.startedAt, ui.stats?.avgSec) : { pct: 0, sec: 0, slow: false };
        const offset = (RING_C * (1 - pct / 100)).toFixed(1);
        const retryTag = cell.attempt > 1 ? `重试 ${cell.attempt}/${cell.maxAttempts} · ` : '';
        html += `
          <div class="${cls}" data-cell="${cell.key}">
            <button class="ring-cancel" data-act="cancel-cell" data-key="${cell.key}" title="取消此任务">取消</button>
            <div class="cell-state-box" data-ring-cell="${cell.key}">
              <div class="ring-wrap">
                <svg class="ring-svg" viewBox="0 0 58 58">
                  <circle class="ring-track" cx="29" cy="29" r="${RING_R}"/>
                  <circle class="ring-bar ${isRunning ? (slow ? 'slow' : '') : 'queued'}" cx="29" cy="29" r="${RING_R}"
                    ${isRunning ? `stroke-dasharray="${RING_C}" stroke-dashoffset="${offset}"` : ''}/>
                </svg>
                <span class="ring-pct">${isRunning ? `${pct}%` : '排队'}</span>
              </div>
              <div class="ring-meta">${isRunning ? (slow ? `${retryTag}${sec}s 仍在生成` : `${retryTag}${sec}s`) : (ui.stats.paused ? '后台已暂停' : '等待并发空位')}</div>
            </div>
          </div>
        `;
      } else if (cell.status === 'failed') {
        html += `
          <div class="${cls}" data-cell="${cell.key}">
            <button class="cell-del" data-act="del-cell" data-key="${cell.key}" title="删除" style="opacity:0.8;">×</button>
            <div class="cell-state-box">
              <div class="cell-failed-title">生成失败</div>
              <div class="state-desc" title="${esc(cell.errorMsg)}">${esc(cell.errorMsg || '请求超时')}</div>
              <div style="display:flex;gap:5px;">
                <button class="btn btn-sm btn-danger" data-act="run-one" data-key="${cell.key}">重跑</button>
                <button class="btn btn-sm" data-act="upload-cell" data-key="${cell.key}">上传</button>
              </div>
            </div>
          </div>
        `;
      } else if (!cell.versions.length) {
        html += `
          <div class="${cls}" data-cell="${cell.key}">
            <button class="cell-del" data-act="del-cell" data-key="${cell.key}" title="删除" style="opacity:0.75;">×</button>
            <div class="cell-state-box">
              <div class="state-title">待生成</div>
              <div style="display:flex;gap:5px;">
                <button class="btn btn-sm btn-primary" data-act="run-one" data-key="${cell.key}">生成</button>
                <button class="btn btn-sm" data-act="upload-cell" data-key="${cell.key}">上传</button>
              </div>
            </div>
          </div>
        `;
      } else {
        const displayUrl = getCellDisplayUrl(cell);
        const leftPills = [];
        if (hasTpl) {
          leftPills.push(`<span class="tpl-applied-badge" title="${esc(cell.templateRender.templateName)}">${esc(cell.templateRender.templateShop || '已套')}</span>`);
        }
        if (cell.versions.length > 1) {
          leftPills.push(...cell.versions.map((v, idx) => `<button class="ver-pill ${idx === cell.activeVer ? 'active' : ''}" data-act="set-ver" data-key="${cell.key}" data-ver="${idx}">v${v.ver}</button>`));
        }

        html += `
          <div class="${cls}" data-cell="${cell.key}" data-drop-cell="${cell.key}">
            <img class="gen-img" src="${displayUrl}" alt="${esc(p.name)}-${esc(s.name)}" loading="lazy" />
            <button class="cell-del" data-act="del-cell" data-key="${cell.key}" title="删除">×</button>
            <button class="cell-dl" data-act="dl-cell" data-key="${cell.key}" title="单独下载">${DL_ICON}</button>
            <div class="cell-bottom">
              <div class="ver-pills">${leftPills.join('')}</div>
              <div class="cell-hover-only">
                ${hasTpl ? `<button class="cell-act" data-act="tune-tpl" data-key="${cell.key}" title="微调底图位置/缩放">微调</button>` : ''}
                ${hasTpl ? `<button class="cell-act" data-act="clear-tpl" data-key="${cell.key}" title="去掉模板，还原原成图">去模板</button>` : ''}
                <button class="cell-act" data-act="open-lb" data-key="${cell.key}">改图</button>
              </div>
            </div>
          </div>
        `;
      }
    });

    html += `<div class="add-scene-spacer"></div>`;
  });

  grid.innerHTML = html;
  bindMatrixEvents();
}

/* ================= DRAG-AND-DROP TEMPLATE APPLICATION ================= */
async function renderAndSaveTemplateOnCell(key, tpl, skuFields = {}, transform = null, silent = false) {
  const cell = ui.state.cells[key];
  const v = getCurrentVerObj(cell);
  if (!cell || !v) return;
  const prod = ui.state.products.find(x => x.id === cell.productId);
  const effectiveSku = tpl.kind === 'sku' ? {
    style: skuFields.style ?? prod?.name ?? prod?.id ?? '',
    color: skuFields.color ?? '',
    size: skuFields.size ?? tpl.skuExample?.size ?? '',
    charmSize: skuFields.charmSize ?? tpl.skuExample?.charmSize ?? ''
  } : null;

  const dataUrl = await renderTemplateToDataUrl({
    template: tpl,
    photoUrl: v.url,
    skuFields: effectiveSku || {},
    transform: transform || { zoom: 1, offsetX: 0, offsetY: 0 },
    outputSize: 1200
  });

  await api(`/api/cells/${encodeURIComponent(key)}/template`, 'POST', {
    templateId: tpl.id,
    templateName: tpl.name,
    templateShop: tpl.shop,
    templateKind: tpl.kind,
    skuFields: effectiveSku,
    transform: transform || { zoom: 1, offsetX: 0, offsetY: 0 },
    dataUrl
  });
  if (!silent) showToast(`已套用「${tpl.shop} · ${tpl.name}」`);
}

async function applyTemplateToKeys(tplId, keys) {
  const tpl = findTemplateById(tplId);
  if (!tpl) return;
  const validKeys = keys.filter(k => {
    const c = ui.state.cells[k];
    return c && !c.deleted && c.status === 'done' && c.versions.length > 0;
  });
  if (!validKeys.length) return showToast('请先生成成图，再拖模板套版');

  // If SKU template with text fields, show a wide live-preview dialog so user sees real-time typography on the big image!
  if (tpl.kind === 'sku' && tpl.skuLayout) {
    const firstCell = ui.state.cells[validKeys[0]];
    const firstVer = getCurrentVerObj(firstCell);
    const firstProd = ui.state.products.find(x => x.id === firstCell.productId);
    const ex = tpl.skuExample || {};
    const needCharm = Boolean(tpl.skuLayout?.hasCharmSize);
    const measureLabel = tpl.skuLayout?.measurement?.label || tpl.skuLayout?.text?.sizeLabel || '头部尺寸 (mm)';

    openDialog(
      `SKU 套版预览 — ${tpl.shop} · ${tpl.name} (${validKeys.length} 张)`,
      `
        <div class="sku-live-layout">
          <div>
            <img id="skuLivePreview" class="sku-live-img" src="${esc(tpl.example || tpl.blank)}" alt="实时预览" />
          </div>
          <div style="display:flex;flex-direction:column;gap:12px;">
            <div class="field-group">
              <label class="field-label">款号 / 货号</label>
              <input id="skuStyleInp" class="field-input" value="${esc(firstProd?.name || ex.style || '')}" />
            </div>
            <div class="field-group">
              <label class="field-label">颜色（可选）</label>
              <input id="skuColorInp" class="field-input" value="${esc(ex.color || '')}" placeholder="如：浅金色 / 白金色" />
            </div>
            <div class="field-group">
              <label class="field-label">${esc(measureLabel)}</label>
              <input id="skuSizeInp" class="field-input" value="${esc(ex.size || '')}" placeholder="如：10 × 11" />
            </div>
            ${needCharm ? `
              <div class="field-group">
                <label class="field-label">吊坠尺寸 (mm)</label>
                <input id="skuCharmInp" class="field-input" value="${esc(ex.charmSize || '')}" placeholder="如：12.6*15.3" />
              </div>
            ` : ''}
          </div>
        </div>
      `,
      `
        <button class="btn" id="dlgCancelSku">取消</button>
        <button class="btn btn-primary" id="dlgApplySku">立即合成 (${validKeys.length} 张)</button>
      `,
      { wide: true }
    );

    const readSkuFields = () => ({
      style: document.getElementById('skuStyleInp').value.trim(),
      color: document.getElementById('skuColorInp').value.trim(),
      size: document.getElementById('skuSizeInp').value.trim(),
      charmSize: document.getElementById('skuCharmInp')?.value.trim() || ''
    });

    let skuTimer = null;
    const refreshSkuPreview = () => {
      clearTimeout(skuTimer);
      skuTimer = setTimeout(async () => {
        try {
          const url = await renderTemplateToDataUrl({ template: tpl, photoUrl: firstVer.url, skuFields: readSkuFields(), outputSize: 720 });
          const img = document.getElementById('skuLivePreview');
          if (img) img.src = url;
        } catch {}
      }, 80);
    };
    ['skuStyleInp', 'skuColorInp', 'skuSizeInp', 'skuCharmInp'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.oninput = refreshSkuPreview;
    });
    refreshSkuPreview();

    document.getElementById('dlgCancelSku').onclick = closeDialog;
    document.getElementById('dlgApplySku').onclick = async () => {
      const skuFields = readSkuFields();
      closeDialog();
      showToast(`正在合成 ${validKeys.length} 张 SKU 套图...`);
      for (const k of validKeys) {
        await renderAndSaveTemplateOnCell(k, tpl, skuFields, null, true);
      }
      await fetchState();
      showToast(`已完成 ${validKeys.length} 张「${tpl.shop}」SKU 套图`);
    };
    return;
  }

  // Main Cover Template / Custom Transparent PNG: instant 0-popup render!
  showToast(validKeys.length > 1 ? `正在批量合成 ${validKeys.length} 张套图...` : `正在合成「${tpl.shop}」套图...`);
  for (const k of validKeys) {
    await renderAndSaveTemplateOnCell(k, tpl, {}, null, true);
  }
  await fetchState();
  showToast(validKeys.length > 1 ? `已批量套用 ${validKeys.length} 张「${tpl.shop}」模板` : `已套用「${tpl.shop} · ${tpl.name}」`);
}

function openTuneTemplateDialog(key) {
  const cell = ui.state.cells[key];
  const v = getCurrentVerObj(cell);
  const tr = cell?.templateRender;
  if (!cell || !v || !tr) return;
  const tpl = findTemplateById(tr.templateId);
  if (!tpl) return showToast('未找到模板定义');

  const tf = { zoom: tr.transform?.zoom ?? 1, offsetX: tr.transform?.offsetX ?? 0, offsetY: tr.transform?.offsetY ?? 0 };
  openDialog(
    `${tr.templateShop} · ${tr.templateName}（直接拖动图片挪位置 · 滚轮缩放）`,
    `
      <img id="tunePreviewImg" class="stage-hero-img" src="${tr.url || tr.jpgUrl}" alt="微调预览" />
      <div class="stage-float-dock">
        <div class="stage-sliders">
          <div class="stage-slider-item">
            <label><span>缩放</span><b id="tuneZoomVal">${Math.round(tf.zoom * 100)}%</b></label>
            <input type="range" id="tuneZoom" min="60" max="180" value="${Math.round(tf.zoom * 100)}" />
          </div>
          <div class="stage-slider-item">
            <label><span>左右</span><b id="tuneXVal">${tf.offsetX}%</b></label>
            <input type="range" id="tuneX" min="-35" max="35" value="${tf.offsetX}" />
          </div>
          <div class="stage-slider-item">
            <label><span>上下</span><b id="tuneYVal">${tf.offsetY}%</b></label>
            <input type="range" id="tuneY" min="-35" max="35" value="${tf.offsetY}" />
          </div>
        </div>
        <div class="stage-dock-actions">
          <button class="btn" id="tuneReset">重置</button>
          <button class="btn btn-primary" id="tuneSave">保存套图</button>
        </div>
      </div>
    `,
    '',
    { stage: true }
  );

  let previewTimer = null;
  const syncSliders = () => {
    document.getElementById('tuneZoom').value = Math.round(tf.zoom * 100);
    document.getElementById('tuneX').value = Math.round(tf.offsetX);
    document.getElementById('tuneY').value = Math.round(tf.offsetY);
    document.getElementById('tuneZoomVal').textContent = `${Math.round(tf.zoom * 100)}%`;
    document.getElementById('tuneXVal').textContent = `${Math.round(tf.offsetX)}%`;
    document.getElementById('tuneYVal').textContent = `${Math.round(tf.offsetY)}%`;
  };
  const renderNow = () => {
    syncSliders();
    clearTimeout(previewTimer);
    previewTimer = setTimeout(async () => {
      const dataUrl = await renderTemplateToDataUrl({ template: tpl, photoUrl: v.url, skuFields: tr.skuFields || {}, transform: tf, outputSize: 800 });
      const img = document.getElementById('tunePreviewImg');
      if (img) img.src = dataUrl;
    }, 45);
  };

  document.getElementById('tuneZoom').oninput = () => { tf.zoom = Number(document.getElementById('tuneZoom').value) / 100; renderNow(); };
  document.getElementById('tuneX').oninput = () => { tf.offsetX = Number(document.getElementById('tuneX').value); renderNow(); };
  document.getElementById('tuneY').oninput = () => { tf.offsetY = Number(document.getElementById('tuneY').value); renderNow(); };

  // Direct drag-to-pan and wheel-to-zoom on the big hero preview image!
  const heroImg = document.getElementById('tunePreviewImg');
  let dragStart = null;
  heroImg.onmousedown = (e) => {
    e.preventDefault();
    dragStart = { x: e.clientX, y: e.clientY, ox: tf.offsetX, oy: tf.offsetY };
  };
  const onMove = (e) => {
    if (!dragStart) return;
    const rect = heroImg.getBoundingClientRect();
    tf.offsetX = Math.max(-35, Math.min(35, Math.round(dragStart.ox + ((e.clientX - dragStart.x) / rect.width) * 100)));
    tf.offsetY = Math.max(-35, Math.min(35, Math.round(dragStart.oy + ((e.clientY - dragStart.y) / rect.height) * 100)));
    renderNow();
  };
  const onUp = () => { dragStart = null; };
  window.addEventListener('mousemove', onMove);
  window.addEventListener('mouseup', onUp);
  heroImg.onwheel = (e) => {
    e.preventDefault();
    const delta = e.deltaY < 0 ? 0.06 : -0.06;
    tf.zoom = Math.max(0.6, Math.min(1.8, +(tf.zoom + delta).toFixed(2)));
    renderNow();
  };

  const cleanup = () => {
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', onUp);
  };
  activeDialogCleanup = cleanup;
  document.getElementById('tuneReset').onclick = () => { tf.zoom = 1; tf.offsetX = 0; tf.offsetY = 0; renderNow(); };
  document.getElementById('tuneSave').onclick = async () => {
    closeDialog();
    showToast('正在保存微调后的高清套图...');
    await renderAndSaveTemplateOnCell(key, tpl, tr.skuFields || {}, tf, true);
    await fetchState();
    showToast('底图位置微调已保存');
  };
}

function bindMatrixEvents() {
  document.getElementById('btnCornerProdFolder').onclick = () => document.getElementById('folderAddProducts').click();
  document.getElementById('btnCornerSceneFolder').onclick = () => document.getElementById('folderAddScenes').click();
  document.getElementById('btnAddSceneSingle').onclick = () => document.getElementById('fileAddScenes').click();

  const grid = document.getElementById('matrixGrid');

  // Wire template drag-and-drop onto Cells, Rows, and Columns!
  const attachDropZone = (el, getKeys) => {
    el.ondragover = (e) => {
      if (!ui.draggingTemplateId) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      el.classList.add('drop-over');
    };
    el.ondragleave = () => el.classList.remove('drop-over');
    el.ondrop = async (e) => {
      el.classList.remove('drop-over');
      const tplId = ui.draggingTemplateId || e.dataTransfer.getData('text/plain');
      if (!tplId) return;
      e.preventDefault();
      try {
        await applyTemplateToKeys(tplId, getKeys());
      } catch (err) {
        showToast(`套版失败：${err.message}`);
      }
    };
  };

  grid.querySelectorAll('[data-drop-cell]').forEach(el => {
    attachDropZone(el, () => [el.dataset.dropCell]);
  });
  grid.querySelectorAll('[data-drop-row]').forEach(el => {
    const pId = el.dataset.dropRow;
    attachDropZone(el, () => getVisibleScenes().map(s => `${pId}_${s.id}`));
  });
  grid.querySelectorAll('[data-drop-col]').forEach(el => {
    const sId = el.dataset.dropCol;
    attachDropZone(el, () => ui.state.products.map(p => `${p.id}_${sId}`));
  });

  grid.querySelectorAll('.gen-cell').forEach(el => {
    const key = el.dataset.cell;
    el.onclick = (e) => {
      if (e.target.closest('button')) return;
      ui.focusedKey = key;
      renderMatrix();
    };
    el.ondblclick = (e) => {
      if (e.target.closest('button')) return;
      const cell = ui.state.cells[key];
      if (cell && !cell.deleted && cell.versions.length) openLightbox(key);
    };
  });

  grid.querySelectorAll('[data-act]').forEach(btn => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      const act = btn.dataset.act;
      const id = btn.dataset.id;
      const key = btn.dataset.key;
      try {
        if (act === 'dl-cell') {
          const c = ui.state.cells[key];
          const p = ui.state.products.find(x => x.id === c.productId);
          const s = ui.state.scenes.find(x => x.id === c.sceneId);
          const v = getCurrentVerObj(c);
          const url = getCellDisplayUrl(c);
          const tag = c.templateRender ? `_${c.templateRender.templateShop || '套版'}` : `_v${v.ver}`;
          downloadUrl(url, `${p.id}_${p.name}_${s.name}${tag}.jpg`);
        } else if (act === 'open-lb') {
          openLightbox(key);
        } else if (act === 'tune-tpl') {
          openTuneTemplateDialog(key);
        } else if (act === 'clear-tpl') {
          await api(`/api/cells/${encodeURIComponent(key)}/template`, 'DELETE');
          showToast('已去掉模板，还原原成图');
          await fetchState();
        } else if (act === 'set-ver') {
          const c = ui.state.cells[key];
          await api(`/api/cells/${encodeURIComponent(key)}`, 'PATCH', { activeVer: Number(btn.dataset.ver) });
          await fetchState();
          // If this cell had a template, seamlessly re-render it onto the switched version
          if (c?.templateRender) {
            const tpl = findTemplateById(c.templateRender.templateId);
            if (tpl) {
              await renderAndSaveTemplateOnCell(key, tpl, c.templateRender.skuFields || {}, c.templateRender.transform || null, true);
              await fetchState();
            }
          }
        } else if (act === 'del-cell') {
          await api(`/api/cells/${encodeURIComponent(key)}`, 'PATCH', { deleted: true });
          await fetchState();
        } else if (act === 'restore-cell') {
          await api(`/api/cells/${encodeURIComponent(key)}`, 'PATCH', { deleted: false });
          await fetchState();
        } else if (act === 'upload-cell') {
          ui.replaceTarget = { type: 'cell', id: key };
          document.getElementById('fileReplaceSingle').click();
        } else if (act === 'run-one') {
          await api('/api/tasks/generate', 'POST', { items: [{ key }] });
          showToast('已提交异步生成');
        } else if (act === 'cancel-cell') {
          await api('/api/tasks/cancel-key', 'POST', { key });
          showToast('已取消该任务');
          await fetchState();
        } else if (act === 'run-row') {
          const items = getVisibleScenes()
            .map(s => ui.state.cells[`${id}_${s.id}`])
            .filter(c => c && !c.deleted)
            .map(c => ({ key: c.key }));
          if (!items.length) return showToast('该行没有可生成的格子');
          await api('/api/tasks/generate', 'POST', { items });
          showToast(`已提交本行 ${items.length} 张异步生成`);
        } else if (act === 'run-col') {
          const items = ui.state.products
            .map(p => ui.state.cells[`${p.id}_${id}`])
            .filter(c => c && !c.deleted)
            .map(c => ({ key: c.key }));
          if (!items.length) return showToast('该列没有可生成的格子');
          await api('/api/tasks/generate', 'POST', { items });
          showToast(`已提交本列 ${items.length} 张异步生成`);
        } else if (act === 'restore-row') {
          await api(`/api/products/${encodeURIComponent(id)}/restore-row`, 'POST');
          await fetchState();
        } else if (act === 'rename-prod') {
          const p = ui.state.products.find(x => x.id === id);
          const nn = prompt('修改产品名称/货号：', p.name);
          if (nn && nn.trim()) { await api(`/api/products/${encodeURIComponent(id)}`, 'PATCH', { name: nn.trim() }); await fetchState(); }
        } else if (act === 'rename-scene') {
          const s = ui.state.scenes.find(x => x.id === id);
          const nn = prompt('修改场景名称：', s.name);
          if (nn && nn.trim()) { await api(`/api/scenes/${encodeURIComponent(id)}`, 'PATCH', { name: nn.trim() }); await fetchState(); }
        } else if (act === 'rep-prod') {
          ui.replaceTarget = { type: 'product', id };
          document.getElementById('fileReplaceSingle').click();
        } else if (act === 'del-prod') {
          if (!confirm('确认删除这一行产品及对应成图？')) return;
          await api(`/api/products/${encodeURIComponent(id)}`, 'DELETE');
          await fetchState();
        } else if (act === 'rep-scene') {
          ui.replaceTarget = { type: 'scene', id };
          document.getElementById('fileReplaceSingle').click();
        } else if (act === 'del-scene') {
          if (!confirm('确认删除这一列场景及对应成图？')) return;
          await api(`/api/scenes/${encodeURIComponent(id)}`, 'DELETE');
          await fetchState();
        } else if (act === 'gen-wb') {
          await api(`/api/products/${encodeURIComponent(id)}/whitebg`, 'POST', {});
          showToast('已提交白底图异步生成');
        } else if (act === 'open-wb') {
          openWhiteBgDialog(id);
        } else if (act === 'dl-wb') {
          const p = ui.state.products.find(x => x.id === id);
          if (p?.whiteBg) downloadUrl(p.whiteBg.jpgUrl || p.whiteBg.url, `00_白底图_${p.id}_${p.name}.jpg`);
        } else if (act === 'del-wb') {
          await api(`/api/products/${encodeURIComponent(id)}/whitebg`, 'DELETE');
          await fetchState();
        }
      } catch (err) {
        showToast(`操作失败：${err.message}`);
      }
    };
  });
}

/* ================= LIGHTBOX (HUGE 3-PANEL COMPARE + OPENAI PIN COMMENTS) ================= */
function openLightbox(key) {
  ui.lb.open = true;
  ui.lb.key = key;
  ui.lb.zoom = 100;
  ui.lb.pinMode = true;
  ui.lb.pins = [];
  ui.lb.editingPin = null;
  ui.focusedKey = key;
  document.getElementById('lbCommentInput').value = '';
  document.getElementById('lightboxModal').classList.add('open');
  renderLightbox();
}
function closeLightbox() {
  ui.lb.open = false;
  ui.lb.editingPin = null;
  document.getElementById('lightboxModal').classList.remove('open');
}

function renderPins() {
  const layer = document.getElementById('pinLayer');
  const pane = document.getElementById('lbResPane');
  pane.classList.toggle('pin-active', ui.lb.pinMode);
  document.getElementById('lbPinModeBtn').classList.toggle('active', ui.lb.pinMode);

  let html = ui.lb.pins.map((pin, idx) => `
    <div class="img-pin" data-pin-idx="${idx}" style="left:${pin.xPct}%;top:${pin.yPct}%;" title="${esc(pin.area)}：${esc(pin.text)}">
      ${idx + 1}
    </div>
  `).join('');

  if (ui.lb.editingPin) {
    const ep = ui.lb.editingPin;
    const leftStyle = ep.xPct > 55 ? `right:${100 - ep.xPct + 3}%` : `left:${Math.min(ep.xPct + 3, 62)}%`;
    const topStyle = ep.yPct > 65 ? `bottom:${100 - ep.yPct + 3}%` : `top:${Math.min(ep.yPct + 3, 68)}%`;
    html += `
      <div class="img-pin" style="left:${ep.xPct}%;top:${ep.yPct}%;pointer-events:none;">+</div>
      <div class="pin-popover" id="pinPopover" style="${leftStyle};${topStyle};">
        <div class="pin-pop-head">
          <span>${esc(ep.area)}</span>
          <button id="pinPopCancel" style="color:#a1a1aa;font-size:13px;">×</button>
        </div>
        <input class="pin-pop-input" id="pinPopInput" placeholder="写这里要怎么改..." value="${esc(ep.text || '')}" />
        <div class="pin-pop-actions">
          ${ep.editIndex !== undefined ? `<button class="btn btn-sm btn-danger" id="pinPopDelete">删</button>` : ''}
          <button class="btn btn-sm btn-primary" id="pinPopSave">确定</button>
        </div>
      </div>
    `;
  }

  layer.innerHTML = html;

  layer.querySelectorAll('[data-pin-idx]').forEach(el => {
    el.onclick = (e) => {
      e.stopPropagation();
      const idx = Number(el.dataset.pinIdx);
      ui.lb.editingPin = { ...ui.lb.pins[idx], editIndex: idx };
      renderPins();
    };
  });

  if (ui.lb.editingPin) {
    const inp = document.getElementById('pinPopInput');
    document.getElementById('pinPopover').onclick = (e) => e.stopPropagation();
    setTimeout(() => inp?.focus(), 0);

    const savePin = () => {
      const text = inp.value.trim();
      if (!text) { ui.lb.editingPin = null; renderLightbox(); return; }
      const ep = ui.lb.editingPin;
      if (ep.editIndex !== undefined) ui.lb.pins[ep.editIndex].text = text;
      else ui.lb.pins.push({ id: Date.now(), xPct: ep.xPct, yPct: ep.yPct, area: ep.area, text });
      ui.lb.editingPin = null;
      renderLightbox();
    };

    document.getElementById('pinPopSave').onclick = savePin;
    document.getElementById('pinPopCancel').onclick = () => { ui.lb.editingPin = null; renderPins(); };
    if (document.getElementById('pinPopDelete')) {
      document.getElementById('pinPopDelete').onclick = () => {
        ui.lb.pins.splice(ui.lb.editingPin.editIndex, 1);
        ui.lb.editingPin = null;
        renderLightbox();
      };
    }
    inp.onkeydown = (e) => {
      if (e.key === 'Enter') { e.preventDefault(); savePin(); }
      if (e.key === 'Escape') { e.stopPropagation(); ui.lb.editingPin = null; renderPins(); }
    };
  }
}

function renderLightbox() {
  const cell = ui.state?.cells?.[ui.lb.key];
  if (!cell || !cell.versions.length) { closeLightbox(); return; }
  const p = ui.state.products.find(x => x.id === cell.productId);
  const s = ui.state.scenes.find(x => x.id === cell.sceneId);
  const v = getCurrentVerObj(cell);

  document.getElementById('lbTitle').textContent = `${p.id} ${p.name} × ${s.id} ${s.name}`;
  document.getElementById('lbZoomLabel').textContent = `${ui.lb.zoom}%`;

  const verWrap = document.getElementById('lbVerTabs');
  verWrap.innerHTML = cell.versions.map((verObj, idx) => `
    <button class="ver-pill ${idx === cell.activeVer ? 'active' : ''}" data-lb-ver="${idx}">v${verObj.ver}</button>
  `).join('');
  verWrap.querySelectorAll('[data-lb-ver]').forEach(b => {
    b.onclick = async () => {
      await api(`/api/cells/${encodeURIComponent(cell.key)}`, 'PATCH', { activeVer: Number(b.dataset.lbVer) });
      await fetchState();
    };
  });

  document.getElementById('lbImgFrame').style.transform = `scale(${ui.lb.zoom / 100})`;
  document.getElementById('lbOrigImg').src = p.url;
  document.getElementById('lbSceneImg').src = s.url;
  document.getElementById('lbResImg').src = cell.templateRender ? cell.templateRender.url : v.url;
  const tplNote = cell.templateRender ? ` · 已套${cell.templateRender.templateShop}` : '';
  document.getElementById('lbResLabel').textContent = `生成成图 v${v.ver}${tplNote}`;
  document.getElementById('lbWhiteBgBtn').innerHTML =
    `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="3"/></svg>` +
    (p.whiteBg ? '白底图（查看/改）' : '白底图');

  renderPins();

  const histRow = document.getElementById('lbHistoryRow');
  const prevTags = (cell.comments || []).map((c, idx) => `
    <span class="hist-tag">历史 #${idx + 1} ${esc(c)} <button data-lb-delc="${idx}">×</button></span>
  `);
  const pinTags = ui.lb.pins.map((pin, idx) => `
    <span class="hist-tag pin-tag">点${idx + 1} [${esc(pin.area)}] ${esc(pin.text)} <button data-lb-delpin="${idx}">×</button></span>
  `);

  const allTags = [...prevTags, ...pinTags];
  if (allTags.length) {
    histRow.style.display = 'flex';
    histRow.innerHTML = allTags.join('');
    histRow.querySelectorAll('[data-lb-delc]').forEach(b => {
      b.onclick = async () => {
        await api(`/api/cells/${encodeURIComponent(cell.key)}`, 'PATCH', { removeCommentIdx: Number(b.dataset.lbDelc) });
        await fetchState();
      };
    });
    histRow.querySelectorAll('[data-lb-delpin]').forEach(b => {
      b.onclick = () => { ui.lb.pins.splice(Number(b.dataset.lbDelpin), 1); renderLightbox(); };
    });
  } else {
    histRow.style.display = 'none';
  }
}

/* ================= DIALOGS ================= */
let activeDialogCleanup = null;
function openDialog(title, bodyHtml, footHtml, opts = {}) {
  if (activeDialogCleanup) { activeDialogCleanup(); activeDialogCleanup = null; }
  const backdrop = document.getElementById('dialogBackdrop');
  const card = backdrop.querySelector('.dialog-card');
  const closeBtn = document.getElementById('dialogClose');
  backdrop.classList.toggle('stage-open', Boolean(opts.stage));
  if (card) {
    card.classList.toggle('wide', Boolean(opts.wide));
    card.classList.toggle('stage-mode', Boolean(opts.stage));
  }
  closeBtn.textContent = opts.stage ? '×' : '关闭';
  document.getElementById('dialogTitle').textContent = title;
  document.getElementById('dialogBody').innerHTML = bodyHtml;
  document.getElementById('dialogFoot').innerHTML = footHtml;
  backdrop.classList.add('open');
}
function closeDialog() {
  if (activeDialogCleanup) { activeDialogCleanup(); activeDialogCleanup = null; }
  const backdrop = document.getElementById('dialogBackdrop');
  backdrop.classList.remove('open', 'stage-open');
}

function openWhiteBgDialog(productId) {
  const p = ui.state.products.find(x => x.id === productId);
  if (!p) return;
  if (!p.whiteBg) {
    api(`/api/products/${encodeURIComponent(productId)}/whitebg`, 'POST', {})
      .then(() => showToast('已提交白底图异步生成'))
      .catch(e => showToast(e.message));
    return;
  }
  openDialog(
    `${p.id} ${p.name} — 白底图`,
    `
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px;">
        <div>
          <div class="field-label" style="margin-bottom:6px;">产品原图</div>
          <img src="${p.url}" style="width:100%;aspect-ratio:1/1;object-fit:cover;border-radius:12px;border:1px solid var(--border);" />
        </div>
        <div>
          <div class="field-label" style="margin-bottom:6px;">当前白底图 ${p.whiteBg.jpgSizeKb ? `(${p.whiteBg.jpgSizeKb}KB JPG)` : ''}</div>
          <img src="${p.whiteBg.url}" style="width:100%;aspect-ratio:1/1;object-fit:cover;border-radius:12px;border:1px solid var(--border);background:#fff;" />
        </div>
      </div>
      <div class="field-group">
        <label class="field-label">不满意可写修改意见重画：</label>
        <input id="wbCommentInput" class="field-input" placeholder="输入修改意见，直接重新生成..." />
      </div>
    `,
    `
      <button class="btn btn-danger" id="dlgDelWb">删除</button>
      <button class="btn" id="dlgUploadWb">上传替换</button>
      <button class="btn" id="dlgDlWb">下载</button>
      <button class="btn btn-primary" id="dlgRegenWb">异步重画</button>
    `,
    { wide: true }
  );
  document.getElementById('dlgDelWb').onclick = async () => {
    await api(`/api/products/${encodeURIComponent(p.id)}/whitebg`, 'DELETE');
    closeDialog(); showToast('已删除白底图'); await fetchState();
  };
  document.getElementById('dlgUploadWb').onclick = () => {
    ui.replaceTarget = { type: 'whitebg', id: p.id };
    document.getElementById('fileReplaceSingle').click();
  };
  document.getElementById('dlgDlWb').onclick = () => {
    downloadUrl(p.whiteBg.jpgUrl || p.whiteBg.url, `00_白底图_${p.id}_${p.name}.jpg`);
  };
  document.getElementById('dlgRegenWb').onclick = async () => {
    const comment = document.getElementById('wbCommentInput').value.trim();
    await api(`/api/products/${encodeURIComponent(p.id)}/whitebg`, 'POST', { comment });
    closeDialog(); showToast('已提交白底图异步重画');
  };
}

async function openExportDialog() {
  try {
    const { plan } = await api(`/api/export/plan?presetId=${encodeURIComponent(ui.state.activePresetId)}`);
    if (!plan.totalFiles) return showToast('当前没有已生成的成图可导出');

    const treeHtml = plan.folders.map(folder => `
      <div class="export-folder">📁 ${esc(folder.name)}/ (${folder.files.length}张 · ≤${plan.maxKb}KB JPG)</div>
      ${folder.files.map(f => `<div class="export-file">├─ ${esc(f.filename)} (${f.sizeKb}KB)</div>`).join('')}
    `).join('');

    openDialog(
      `按产品导出（共 ${plan.folders.length} 个产品 · ${plan.totalFiles} 张）`,
      `<div class="export-tree">${treeHtml}</div>`,
      `
        <button class="btn" id="dlgCancelExp">取消</button>
        ${ui.isLocalWin ? `<button class="btn" id="dlgExpFolder">导出到本地文件夹</button>` : ''}
        <button class="btn btn-primary" id="dlgExpZip">下载 ZIP 压缩包</button>
      `
    );

    document.getElementById('dlgCancelExp').onclick = closeDialog;
    const folderBtn = document.getElementById('dlgExpFolder');
    if (folderBtn) {
      folderBtn.onclick = async () => {
        try {
          const res = await api('/api/export/run', 'POST', { presetId: ui.state.activePresetId, openFolder: true, makeZip: false });
          closeDialog();
          showToast(`已导出 ${res.totalFiles} 张到 ${res.batchName}`);
        } catch (e) { showToast(e.message); }
      };
    }
    document.getElementById('dlgExpZip').onclick = async () => {
      try {
        showToast('正在打包 ZIP...');
        const res = await api('/api/export/run', 'POST', { presetId: ui.state.activePresetId, openFolder: false, makeZip: true });
        closeDialog();
        if (res.zipUrl) {
          const a = document.createElement('a');
          a.href = res.zipUrl;
          a.download = `${res.batchName}.zip`;
          document.body.appendChild(a); a.click(); document.body.removeChild(a);
          showToast(`已打包下载 ${res.totalFiles} 张`);
        }
      } catch (e) { showToast(e.message); }
    };
  } catch (err) {
    showToast(err.message);
  }
}

/* ================= UPLOAD HANDLERS ================= */
async function uploadProducts(fileList) {
  const files = filterImageFiles(fileList);
  if (!files.length) return;
  showToast(`正在上传 ${files.length} 张原图...`);
  for (let i = 0; i < files.length; i += 5) {
    const chunk = files.slice(i, i + 5);
    const items = await Promise.all(chunk.map(async f => ({
      filename: f.name,
      name: f.name.replace(/\.[^.]+$/, ''),
      dataUrl: await readFileAsDataUrl(f)
    })));
    await api('/api/products', 'POST', { items });
  }
  showToast(`已导入 ${files.length} 张原图`);
  await fetchState();
}

async function uploadScenes(fileList, isFolder) {
  const files = filterImageFiles(fileList);
  if (!files.length) return;
  const folderName = isFolder && files[0].webkitRelativePath
    ? files[0].webkitRelativePath.split('/')[0]
    : '';
  showToast(`正在上传 ${files.length} 张场景图...`);
  const items = await Promise.all(files.map(async f => ({
    filename: f.name,
    name: f.name.replace(/\.[^.]+$/, ''),
    dataUrl: await readFileAsDataUrl(f)
  })));
  await api('/api/scenes', 'POST', { items, folderName });
  showToast(folderName ? `已导入场景文件夹「${folderName}」(${files.length} 张)` : `已新增 ${files.length} 张场景图`);
  await fetchState();
}

/* ================= WIRE EVENTS ================= */
document.getElementById('presetSelect').onchange = async (e) => {
  ui.state.activePresetId = e.target.value;
  renderAll();
  await api('/api/presets/select', 'POST', { presetId: e.target.value });
};

document.getElementById('btnAddProduct').onclick = () => document.getElementById('fileAddProducts').click();
document.getElementById('btnExport').onclick = openExportDialog;
document.getElementById('btnToggleDrawer').onclick = () => { ui.drawerOpen = !ui.drawerOpen; renderTopbar(); };
document.getElementById('btnCloseDrawer').onclick = () => { ui.drawerOpen = false; renderTopbar(); };

document.querySelectorAll('[data-tpl-kind]').forEach(btn => {
  btn.onclick = () => { ui.tplKind = btn.dataset.tplKind; renderDrawer(); };
});

document.getElementById('btnUploadCustomPng').onclick = () => document.getElementById('fileUploadCustomTpl').click();
document.getElementById('fileUploadCustomTpl').onchange = async (e) => {
  const f = e.target.files?.[0];
  e.target.value = '';
  if (!f) return;
  const dataUrl = await readFileAsDataUrl(f);
  const shopChoices = [...(ui.catalog.shops || []), '自定义'];
  const defaultShop = ui.tplShop !== '全部' ? ui.tplShop : '恒光';

  openDialog(
    '上传自定义透明 PNG 模板',
    `
      <div class="dialog-hero-stage">
        <img src="${dataUrl}" style="width:320px;height:320px;object-fit:contain;border-radius:12px;border:1px solid var(--border);background:repeating-conic-gradient(#222 0% 25%, #16161a 0% 50%) 50% / 16px 16px;" />
      </div>
      <div class="field-row">
        <div class="field-group">
          <label class="field-label">归属店铺</label>
          <select id="customTplShop" class="field-input">
            ${shopChoices.map(s => `<option value="${esc(s)}" ${s === defaultShop ? 'selected' : ''}>${esc(s)}</option>`).join('')}
          </select>
        </div>
        <div class="field-group">
          <label class="field-label">模板名称</label>
          <input id="customTplName" class="field-input" value="${esc(f.name.replace(/\.[^.]+$/, ''))}" />
        </div>
      </div>
    `,
    `
      <button class="btn" id="dlgCancelCTpl">取消</button>
      <button class="btn btn-primary" id="dlgSaveCTpl">保存模板</button>
    `
  );
  document.getElementById('dlgCancelCTpl').onclick = closeDialog;
  document.getElementById('dlgSaveCTpl').onclick = async () => {
    const shop = document.getElementById('customTplShop').value;
    const name = document.getElementById('customTplName').value.trim() || f.name;
    await api('/api/templates', 'POST', { kind: ui.tplKind, shop, name, filename: f.name, dataUrl });
    closeDialog();
    showToast(`已添加「${shop}」自定义模板`);
    await fetchState();
  };
};

document.getElementById('btnRunAll').onclick = async () => {
  if (ui.stats.isBusy) {
    await api('/api/tasks/stop', 'POST', { abortInFlight: false });
    return;
  }
  const items = getVisibleCells()
    .filter(c => !c.deleted && (c.status === 'idle' || c.status === 'failed' || !c.versions.length))
    .map(c => ({ key: c.key }));
  if (!items.length) {
    if (!confirm('当前有效格子都已有成图，要全部重跑吗？')) return;
    const allItems = getVisibleCells().filter(c => !c.deleted).map(c => ({ key: c.key }));
    await api('/api/tasks/generate', 'POST', { items: allItems });
    showToast(`已提交全量 ${allItems.length} 张异步生成`);
    return;
  }
  await api('/api/tasks/generate', 'POST', { items });
  showToast(`已提交 ${items.length} 张任务（${ui.stats.concurrency} 路并发）`);
};

document.getElementById('btnRetryFailed').onclick = async () => {
  const items = getVisibleCells()
    .filter(c => c.status === 'failed' && !c.deleted)
    .map(c => ({ key: c.key }));
  if (!items.length) return;
  await api('/api/tasks/generate', 'POST', { items });
  showToast(`已重跑 ${items.length} 个失败任务`);
};

document.getElementById('fileAddProducts').onchange = async (e) => { await uploadProducts(e.target.files); e.target.value = ''; };
document.getElementById('folderAddProducts').onchange = async (e) => { await uploadProducts(e.target.files); e.target.value = ''; };
document.getElementById('fileAddScenes').onchange = async (e) => { await uploadScenes(e.target.files, false); e.target.value = ''; };
document.getElementById('folderAddScenes').onchange = async (e) => { await uploadScenes(e.target.files, true); e.target.value = ''; };

document.getElementById('fileReplaceSingle').onchange = async (e) => {
  const f = e.target.files?.[0];
  if (!f || !ui.replaceTarget) return;
  const dataUrl = await readFileAsDataUrl(f);
  const { type, id } = ui.replaceTarget;
  try {
    if (type === 'product') {
      await api(`/api/products/${encodeURIComponent(id)}`, 'PATCH', { dataUrl, filename: f.name });
      showToast('已替换原图');
    } else if (type === 'scene') {
      await api(`/api/scenes/${encodeURIComponent(id)}`, 'PATCH', { dataUrl, filename: f.name });
      showToast('已替换场景图');
    } else if (type === 'whitebg') {
      await api(`/api/products/${encodeURIComponent(id)}/whitebg`, 'POST', { dataUrl, filename: f.name });
      showToast('已替换白底图');
      await fetchState();
      openWhiteBgDialog(id);
    } else if (type === 'cell') {
      await api(`/api/cells/${encodeURIComponent(id)}`, 'PATCH', { dataUrl, filename: f.name });
      showToast('已替换当前格');
    }
    await fetchState();
  } catch (err) {
    showToast(err.message);
  }
  e.target.value = '';
};

// Lightbox controls & pin clicking
document.getElementById('lbClose').onclick = closeLightbox;
document.getElementById('lightboxModal').onclick = (e) => { if (e.target.id === 'lightboxModal') closeLightbox(); };
document.getElementById('lbZoomIn').onclick = () => { ui.lb.zoom = Math.min(160, ui.lb.zoom + 15); renderLightbox(); };
document.getElementById('lbZoomOut').onclick = () => { ui.lb.zoom = Math.max(70, ui.lb.zoom - 15); renderLightbox(); };
document.getElementById('lbPinModeBtn').onclick = () => {
  ui.lb.pinMode = !ui.lb.pinMode;
  ui.lb.editingPin = null;
  renderPins();
  if (ui.lb.pinMode) showToast('直接在右侧生成图上点击具体位置写评论');
};
document.getElementById('pinLayer').onclick = (e) => {
  if (!ui.lb.pinMode) return;
  if (e.target.closest('.img-pin') || e.target.closest('.pin-popover')) return;
  const rect = e.currentTarget.getBoundingClientRect();
  const xPct = Math.round(((e.clientX - rect.left) / rect.width) * 1000) / 10;
  const yPct = Math.round(((e.clientY - rect.top) / rect.height) * 1000) / 10;
  ui.lb.editingPin = { xPct, yPct, area: coordsToAreaLabel(xPct, yPct), text: '' };
  renderPins();
};
document.getElementById('lbDownloadBtn').onclick = (e) => {
  e.stopPropagation();
  const c = ui.state.cells[ui.lb.key];
  const p = ui.state.products.find(x => x.id === c.productId);
  const s = ui.state.scenes.find(x => x.id === c.sceneId);
  const v = getCurrentVerObj(c);
  const url = getCellDisplayUrl(c);
  const tag = c.templateRender ? `_${c.templateRender.templateShop || '套版'}` : `_v${v.ver}`;
  downloadUrl(url, `${p.id}_${p.name}_${s.name}${tag}.jpg`);
};
document.getElementById('lbWhiteBgBtn').onclick = () => {
  const c = ui.state.cells[ui.lb.key];
  if (c) openWhiteBgDialog(c.productId);
};
document.getElementById('lbRegenBtn').onclick = async () => {
  if (ui.lb.editingPin) {
    const popInp = document.getElementById('pinPopInput');
    const popText = popInp ? popInp.value.trim() : '';
    if (popText) {
      if (ui.lb.editingPin.editIndex !== undefined) ui.lb.pins[ui.lb.editingPin.editIndex].text = popText;
      else ui.lb.pins.push({ id: Date.now(), xPct: ui.lb.editingPin.xPct, yPct: ui.lb.editingPin.yPct, area: ui.lb.editingPin.area, text: popText });
    }
  }
  const globalText = document.getElementById('lbCommentInput').value.trim();
  const parts = ui.lb.pins.map(pin => `[${pin.area}] ${pin.text}`);
  if (globalText) parts.push(globalText);
  const mergedComment = parts.join('；');

  const key = ui.lb.key;
  document.getElementById('lbCommentInput').value = '';
  ui.lb.pins = [];
  ui.lb.editingPin = null;
  closeLightbox();
  await api('/api/tasks/generate', 'POST', { items: [{ key, comment: mergedComment }] });
  showToast('已提交后台异步重画（原图+场景图）');
};
document.getElementById('lbCommentInput').onkeydown = (e) => {
  if (e.key === 'Enter') { e.preventDefault(); document.getElementById('lbRegenBtn').click(); }
};

document.getElementById('dialogClose').onclick = closeDialog;
document.getElementById('dialogBackdrop').onclick = (e) => { if (e.target.id === 'dialogBackdrop') closeDialog(); };

// Keyboard shortcuts
document.addEventListener('keydown', async (e) => {
  const tag = document.activeElement?.tagName;
  if (e.key === 'Escape') { closeDialog(); closeLightbox(); return; }
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !ui.state) return;
  const scenes = getVisibleScenes();
  const prods = ui.state.products;
  if (!prods.length || !scenes.length) return;
  const cur = ui.state.cells[ui.focusedKey];
  let r = cur ? prods.findIndex(p => p.id === cur.productId) : 0;
  let c = cur ? scenes.findIndex(s => s.id === cur.sceneId) : 0;
  if (r < 0) r = 0; if (c < 0) c = 0;

  if (e.key === 'ArrowRight') { e.preventDefault(); c = (c + 1) % scenes.length; ui.focusedKey = `${prods[r].id}_${scenes[c].id}`; renderMatrix(); }
  else if (e.key === 'ArrowLeft') { e.preventDefault(); c = (c - 1 + scenes.length) % scenes.length; ui.focusedKey = `${prods[r].id}_${scenes[c].id}`; renderMatrix(); }
  else if (e.key === 'ArrowDown') { e.preventDefault(); r = (r + 1) % prods.length; ui.focusedKey = `${prods[r].id}_${scenes[c].id}`; renderMatrix(); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); r = (r - 1 + prods.length) % prods.length; ui.focusedKey = `${prods[r].id}_${scenes[c].id}`; renderMatrix(); }
  else if (e.key === 'Delete' || e.key === 'Backspace') {
    e.preventDefault();
    const cell = ui.state.cells[ui.focusedKey];
    if (cell) {
      await api(`/api/cells/${encodeURIComponent(cell.key)}`, 'PATCH', { deleted: !cell.deleted });
      await fetchState();
    }
  } else if (e.key === 'Enter') {
    const cell = ui.state.cells[ui.focusedKey];
    if (cell && !cell.deleted && cell.versions.length) openLightbox(cell.key);
  }
});

// Boot
Promise.all([loadCatalog(), fetchState()])
  .then(connectSSE)
  .catch(err => showToast(`初始化失败：${err.message}`));
