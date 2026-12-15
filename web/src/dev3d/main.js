import { importModel, listModels, modelScope } from "./local-models.js";
import { esc, on, store, toast } from "../canvas/store.js";
import { safeUrl, saveBlob } from "../canvas/assets.js";
import { spawnBatchImageUrlsToCanvas } from "../canvas/canvas-engine.js";
import { dev3dApi } from "./api.js";
import { calculateBom } from "./pricing.js";
import { createRendererInstance, registerPartPrimitive, registerRendererBackend } from "./renderer-core.js";
import { BUILTIN_CATALOG, createDefaultDraft, dev3dStore } from "./store.js";

let renderer = null;
let initialized = false;
let interactionsInstalled = false;
const schemeKey = () => "starspace_dev3d_schemes_v1:" + modelScope();
const LS_CUSTOM_PARTS_KEY = "starspace_dev3d_parts_v1";

function readLocalJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeLocalJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    toast("本机保存失败，请检查浏览器存储空间", "err");
    return false;
  }
}

function clearRgbForView() {
  if (dev3dStore.view.env === "white") return [0.985, 0.985, 0.99];
  return [0.055, 0.058, 0.082];
}

function findPart(id, slot) {
  const parts = dev3dStore.catalog.parts || [];
  return parts.find((p) => p.id === id && (!slot || p.slot === slot))
    || parts.find((p) => !slot || p.slot === slot);
}

function findPlating(id) {
  const list = dev3dStore.catalog.platings || BUILTIN_CATALOG.platings;
  return list.find((p) => p.id === id) || list[0];
}

function findStone(id) {
  const list = dev3dStore.catalog.stones || BUILTIN_CATALOG.stones;
  return list.find((s) => s.id === id) || list[0];
}

function allDraftNodes() {
  const d = dev3dStore.draft;
  return [
    { uid: d.master.uid, label: "A", isMaster: true, node: d.master },
    ...d.pendants.map((p, idx) => ({
      uid: p.uid,
      label: String.fromCharCode(66 + idx),
      isMaster: false,
      node: p
    }))
  ];
}

function selectedEntry() {
  const all = allDraftNodes();
  return all.find((x) => x.uid === dev3dStore.selectedUid) || all[0];
}

function isDescendant(candidateUid, targetUid) {
  let curId = candidateUid;
  const seen = new Set();
  while (curId && curId !== "a" && !seen.has(curId)) {
    seen.add(curId);
    if (curId === targetUid) return true;
    const node = dev3dStore.draft.pendants.find((p) => p.uid === curId);
    curId = node?.parentUid || "";
  }
  return false;
}

function currentBom() {
  const d = dev3dStore.draft;
  const firstP = d.pendants[0];
  const selCompat = {
    masterId: d.master.partId,
    connectorId: firstP?.connectorId || "conn-single-ring",
    pendantId: firstP?.partId || "pendant-none",
    platingId: d.master.colors.platingId,
    stoneId: d.master.colors.stoneId
  };
  return calculateBom(dev3dStore.catalog, selCompat, dev3dStore.pricingOverrides, d);
}

function buildSceneNodes(overridePlatingId = null) {
  const d = dev3dStore.draft;
  return [
    {
      uid: d.master.uid,
      parentUid: null,
      part: findPart(d.master.partId, "master"),
      connector: null,
      plating: findPlating(overridePlatingId || d.master.colors.platingId),
      stones: d.master.colors.stones?.map(findStone),
      accents: d.master.colors.accents?.map(findStone),
      stone: findStone(d.master.colors.stoneId),
      accent: findStone(d.master.colors.accentId)
    },
    ...d.pendants.map((p) => ({
      uid: p.uid,
      parentUid: p.parentUid || "a",
      part: findPart(p.partId, "pendant"),
      connector: findPart(p.connectorId || "conn-single-ring", "connector"),
      plating: findPlating(overridePlatingId || p.colors.platingId),
      connectorPlating: findPlating(overridePlatingId || p.colors.connectorPlatingId || p.colors.platingId),
      stones: p.colors.stones?.map(findStone),
      accents: p.colors.accents?.map(findStone),
      stone: findStone(p.colors.stoneId),
      accent: findStone(p.colors.accentId)
    }))
  ];
}

function syncSceneToRenderer(overridePlatingId = null, overrideBg = null) {
  if (!renderer) return Promise.resolve();
  return Promise.resolve(
    renderer.setScene({
      nodes: buildSceneNodes(overridePlatingId),
      clearRgb: overrideBg || clearRgbForView()
    })
  ).catch((err) => toast(err?.message || "3D 模型加载失败", "err"));
}

function ensureRendererMounted() {
  const canvas = document.getElementById("dev3dGlCanvas");
  if (!canvas) return false;
  if (!renderer) renderer = createRendererInstance("threejs");
  const ok = renderer.mount(canvas);
  if (ok) void syncSceneToRenderer();
  return ok;
}

function renderPaletteBlock(entry) {
  const { node, label } = entry;
  const part = findPart(node.partId, entry.isMaster ? "master" : "pendant");
  const hit = dev3dStore.pick?.uid === entry.uid ? dev3dStore.pick : null;
  const connector = hit?.layer === "connector";
  const partLayers = hit ? [connector ? "metal" : hit.layer] : part.layers || ["metal"];
  const active = (key, id) => {
    if (connector) return (node.colors.connectorPlatingId || node.colors.platingId) === id;
    const list = node.colors[key.slice(0, -2) + "s"];
    if (list?.length) return hit ? list[hit.index] === id : list.every(value => value === id);
    return node.colors[key] === id;
  };
  const selectedName = connector ? findPart(node.connectorId, "connector").name : part.name;
  const suffix = hit?.count > 1 ? ` · 第 ${hit.index + 1} 颗` : "";
  const platings = dev3dStore.catalog.platings || BUILTIN_CATALOG.platings;
  const stones = dev3dStore.catalog.stones || BUILTIN_CATALOG.stones;
  const stoneGroups = ["锆石", "刚玉", "珍珠"].filter(group =>
    (part.renderer?.primitive === "pearl_drop") === (group === "珍珠")
  ).map(group => ({ label: group, items: stones.filter(st => st.group === group) }));

  const lockBtn = (layerKey) => {
    if (connector) return "";
    const locked = Boolean(node.locks?.[layerKey]);
    return `<button type="button" class="fc-d3-lock-btn ${locked ? "is-locked" : ""}" data-dev3d-lock="${layerKey}">${locked ? "已锁定" : "锁定"}</button>`;
  };

  return `
    <div class="fc-d3-block">
      <div class="fc-d3-sec-head">
        <strong>${esc(label + " · " + selectedName + suffix)}</strong>
      </div>

      ${partLayers.includes("metal") ? `
        <div class="fc-d3-sec-head" style="font-weight:550;font-size:11px;margin-top:2px;">
          <span>电镀金属色</span>
          ${lockBtn("metal")}
        </div>
        <div class="fc-d3-swatches">
          ${platings.map((pl) => `
            <button type="button" class="fc-d3-swatch ${active("platingId", pl.id) ? "active" : ""}" data-dev3d-color="plating|${esc(pl.id)}" ${!connector && node.locks?.metal ? "disabled" : ""}>
              <span class="fc-d3-dot" style="background:linear-gradient(135deg, ${esc(pl.swatch)}, ${esc(pl.swatch2 || pl.swatch)})"></span>
              <span>${esc(pl.name)}</span>
            </button>`).join("")}
        </div>` : ""}

      ${partLayers.includes("stone") ? `
        <div class="fc-d3-sec-head" style="font-weight:550;font-size:11px;margin-top:4px;">
          <span>主石颜色</span>
          ${lockBtn("stone")}
        </div>
        ${stoneGroups.map((g) => `
          <div style="font-size:10px;color:var(--text-3);margin-top:2px;">${g.label}</div>
          <div class="fc-d3-stone-dots">
            ${g.items.map((st) => `
              <button type="button" class="fc-d3-stone-btn ${active("stoneId", st.id) ? "active" : ""}" data-dev3d-color="stone|${esc(st.id)}" ${!connector && node.locks?.stone ? "disabled" : ""}>
                <span class="fc-d3-dot" style="background:${esc(st.swatch)}"></span>
                <span>${esc(st.name)}</span>
              </button>`).join("")}
          </div>`).join("")}` : ""}

      ${partLayers.includes("accent") ? `
        <div class="fc-d3-sec-head" style="font-weight:550;font-size:11px;margin-top:4px;">
          <span>副石 / 围钻</span>
          ${lockBtn("accent")}
        </div>
        <div class="fc-d3-stone-dots">
          ${stones.filter((s) => s.group !== "珍珠").slice(0, 8).map((st) => `
            <button type="button" class="fc-d3-stone-btn ${active("accentId", st.id) ? "active" : ""}" data-dev3d-color="accent|${esc(st.id)}" ${!connector && node.locks?.accent ? "disabled" : ""}>
              <span class="fc-d3-dot" style="background:${esc(st.swatch)}"></span>
              <span>${esc(st.name)}</span>
            </button>`).join("")}
        </div>` : ""}
    </div>`;
}

function partIcon(primitive) {
  const paths = {
    twisted_hoop: "M24 5a18 18 0 1 0 .1 0 M24 10a13 13 0 1 0 .1 0",
    stud_halo: "M24 5a18 18 0 1 0 .1 0 M24 11l12 12-12 12-12-12z",
    arch_hook: "M15 40V18a11 11 0 1 1 22 0v10M15 34h-4v6h8v-6z",
    star_pave: "M24 3l4 13 10-7-6 11 13 4-13 4 6 11-10-7-4 13-4-13-10 7 6-11-13-4 13-4-6-11 10 7Z",
    four_star: "M24 3Q26 22 45 24Q26 26 24 45Q22 26 3 24Q22 22 24 3Z",
    pearl_drop: "M24 3v10m-6 1h12M24 14a14 14 0 1 0 .1 0M15 26q1-5 6-6",
    pear_gem: "M24 5C22 10 10 20 10 29a14 14 0 0 0 28 0C38 20 26 10 24 5ZM24 5l-7 24 7 14 7-14zM10 29h28",
    round_gem: "M24 5a19 19 0 1 0 .1 0M24 5l16 27H8zM24 43L8 15h32z",
    clover_gem: "M24 12a10 10 0 1 1 12 12 10 10 0 1 1-12 12 10 10 0 1 1-12-12 10 10 0 1 1 12-12Z",
    tassel_chain: "M13 12h22M16 13v21M24 13v30M32 13v25M24 5v7",
    single_ring: "M24 10a14 14 0 1 0 4 1",
    chain_links: "M24 4a7 7 0 1 0 .1 0M24 17a7 7 0 1 0 .1 0M24 30a7 7 0 1 0 .1 0"
  };
  return `<svg aria-hidden="true" viewBox="0 0 48 48"><path d="${paths[primitive] || "M24 5L42 15V33L24 43 6 33V15ZM6 15L24 25 42 15M24 25V43"}"/></svg>`;
}

function selectPart(part) {
  const { node } = selectedEntry();
  if (part.slot === "connector") {
    const previous = findPart(node.connectorId, "connector");
    const price = Number(node.quote_price ?? findPart(node.partId).base_cost);
    node.quote_price = Math.max(0, Number((price - Number(previous?.base_cost ?? 0) + Number(part.base_cost ?? 0)).toFixed(2)));
    node.connectorId = part.id;
  } else if (node.partId !== part.id) {
    delete node.colors.stones;
    delete node.colors.accents;
    node.partId = part.id;
    node.quote_price = Number((Number(part.base_cost ?? 0) + Number(node.connectorId ? findPart(node.connectorId, "connector")?.base_cost ?? 0 : 0)).toFixed(2));
    const pearl = part.renderer?.primitive === "pearl_drop";
    if (pearl !== (findStone(node.colors.stoneId).kind === "pearl")) {
      node.colors.stoneId = dev3dStore.catalog.stones.find(s => (s.kind === "pearl") === pearl)?.id;
    }
  }
  renderLeftPanel();
  renderRightPanel();
  void syncSceneToRenderer();
}

function installGlbImport(ws) {
  function prepare(file) {
    if (!file || !/\.glb$/i.test(file.name)) return toast("请选择 .glb 文件", "err");
    const input = document.getElementById("d3Local");
    const transfer = new DataTransfer();
    transfer.items.add(file);
    input.files = transfer.files;
    document.getElementById("d3pName").value = file.name.slice(0, -4).slice(0, 60);
  }
  ws.addEventListener("dragover", e => e.preventDefault());
  ws.addEventListener("drop", e => {
    e.preventDefault();
    dev3dStore.newPartModalOpen = true;
    dev3dStore.pick = null;
      dev3dStore.leftTab = "assembly";
    renderLeftPanel();
    prepare(e.dataTransfer.files[0]);
  });
  ws.addEventListener("change", e => {
    if (e.target.id === "d3Local" && e.target.files.length) prepare(e.target.files[0]);
  });
}

function renderLeftPanel() {
  const panel = document.getElementById("dev3dLeftPanel");
  if (!panel) return;

  const d = dev3dStore.draft;
  const parts = dev3dStore.catalog.parts || BUILTIN_CATALOG.parts;



  const allEntries = allDraftNodes();
  const sel = selectedEntry();
  document.getElementById("d3SchemeName").value = d.name;
  const archive = document.getElementById("d3Schemes");
  archive.textContent = `开发总表 (${dev3dStore.schemes.length})`;
  archive.classList.toggle("accent", dev3dStore.leftTab === "schemes");

  const head = `
    <div class="fc-d3-head">
      <div class="fc-d3-tabs" role="tablist">
        <button type="button" class="${dev3dStore.leftTab === "assembly" ? "active" : ""}" data-dev3d-tab="assembly">配件</button>
        <button type="button" class="${dev3dStore.leftTab === "palette" ? "active" : ""}" data-dev3d-tab="palette">配色</button>
      </div>
      <button type="button" class="fc-mini-btn accent" data-dev3d-act="toggle-new-part" title="导入 .glb 模型或自建配件">+ 导入 GLB</button>
    </div>`;

  if (dev3dStore.leftTab === "schemes") {
    const filter = dev3dStore.schemeFilter || "all";
    const list = dev3dStore.schemes.filter((s) => filter === "all" || s.decision === filter);
    panel.innerHTML = `${head}
      <div class="fc-d3-body">
        <div class="fc-d3-tabs" style="width:100%;justify-content:space-between;">
          ${[["all", "全部"], ["pending", "待评估"], ["go", "做"], ["stop", "不做"]].map(([k, lbl]) => `
            <button type="button" style="flex:1;" class="${filter === k ? "active" : ""}" data-dev3d-filter="${k}">${lbl}</button>`).join("")}
        </div>
        ${list.length ? list.map((s) => `
          <div class="fc-d3-scheme-card">
            <div class="fc-d3-sec-head">
              <strong style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(s.title)}</strong>
              <strong class="fc-mono" style="color:var(--accent-copper)">¥${Number(s.bom?.total_cost || 0).toFixed(2)}</strong>
            </div>
            <div class="fc-d3-form-row">
              <select class="fc-d3-sel" data-dev3d-scheme-dec="${esc(s.id)}">
                <option value="pending" ${s.decision === "pending" ? "selected" : ""}>待评估</option>
                <option value="go" ${s.decision === "go" ? "selected" : ""}>做</option>
                <option value="stop" ${s.decision === "stop" ? "selected" : ""}>不做</option>
              </select>
              ${s.decision === "go" ? `
                <select class="fc-d3-sel" data-dev3d-scheme-stage="${esc(s.id)}">
                  ${[["waiting", "待排期"], ["design", "待设计"], ["samplePending", "待打样"], ["sampling", "打样中"], ["done", "已定版"]].map(([k, lbl]) => `
                    <option value="${k}" ${s.stage === k ? "selected" : ""}>${lbl}</option>`).join("")}
                </select>` : `
                <button type="button" class="fc-mini-btn accent" data-dev3d-load-scheme="${esc(s.id)}">打开拼版</button>`}
            </div>
            <div class="fc-d3-row-top">
              <input class="fc-d3-inp" style="height:26px;font-size:11px;" placeholder="备注或不做原因" value="${esc(s.note || "")}" data-dev3d-scheme-note="${esc(s.id)}" />
              <div style="display:flex;gap:4px;">
                ${s.decision === "go" ? `<button type="button" class="fc-mini-btn accent" data-dev3d-load-scheme="${esc(s.id)}">打开</button>` : ""}
                <button type="button" class="fc-mini-btn" data-dev3d-del-scheme="${esc(s.id)}">删除</button>
              </div>
            </div>
          </div>`).join("") : '<div class="fc-empty-note">暂无开发方案，点「存开发方案」即可录入。</div>'}
      </div>`;
    return;
  }

  function renderBranch(entry) {
    const children = allEntries.filter(e => e.node.parentUid === entry.uid && !e.isMaster);
    const name = findPart(entry.node.partId).name;
    const link = entry.isMaster ? "主件" : findPart(entry.node.connectorId, "connector")?.name || "直连";
    const active = entry.uid === sel.uid;
    return `<li>
      <div class="d3-branch ${active ? "is-current" : ""}">
        <button type="button" data-node="${esc(entry.uid)}" aria-pressed="${active}" title="${esc(name)}">
          <b>${entry.label}</b><span>${esc(name)}</span><small>${esc(link)}</small>
        </button>
        <button type="button" data-dev3d-act="add-pendant" data-parent="${esc(entry.uid)}"
          title="在 ${entry.label} 下添加挂件" aria-label="在 ${entry.label} 下添加挂件">＋</button>
      </div>
      ${children.length ? `<ul>${children.map(renderBranch).join("")}</ul>` : ""}
    </li>`;
  }
  const current = sel.node;
  const slot = sel.isMaster ? "master" : "pendant";
  const choices = allEntries.filter(x => x.uid !== sel.uid && !isDescendant(x.uid, sel.uid));
  const cards = (kind, selected) => parts.filter(p => p.slot === kind && p.renderer?.primitive !== "none").map(p => `
    <button type="button" class="d3-part ${p.id === selected ? "active" : ""}" data-part="${esc(p.id)}">
      ${partIcon(p.renderer?.primitive)}
      <span>${esc(p.name)}</span>
    </button>`).join("");
  panel.innerHTML = `${head}
    <div class="fc-d3-body">
      <form id="dev3dNewPartForm" class="fc-d3-form-box" ${dev3dStore.newPartModalOpen ? "" : "hidden"}>
        <div class="fc-d3-sec-head">
          <span>新增自定义 3D 配件</span>
          <button type="button" class="fc-mini-btn" data-dev3d-act="close-new-part">收起</button>
        </div>
        <div class="fc-d3-form-row">
          <select id="d3pSlot" class="fc-d3-sel">
            <option value="master">主件</option>
            <option value="pendant">挂件</option>
            <option value="connector">连接环</option>
          </select>
          <input id="d3pCode" class="fc-d3-inp" placeholder="编号 A-208" maxlength="32" />
        </div>
        <label>本机模型（仅本账号在本浏览器可用）<input type="file" id="d3Local" accept=".glb"></label>
        <input id="d3pName" class="fc-d3-inp" placeholder="配件名称 *" required maxlength="60" />
        <div class="fc-d3-form-row">
          <input id="d3pCost" class="fc-d3-inp" type="number" step="0.05" min="0" placeholder="进价 ¥" value="2.00" />
          <input id="d3pGltf" class="fc-d3-inp" placeholder=".glb 地址（可选）" maxlength="500" />
        </div>
        <button type="submit" class="fc-grad-btn" style="height:28px;border-radius:8px;">保存到配件库</button>
      </form>

      ${dev3dStore.leftTab === "palette" ? `
        ${renderPaletteBlock(sel)}` : `
        <div class="fc-d3-sec-head"><strong>${sel.label} · ${sel.isMaster ? "主件" : "挂件"}</strong>
          ${sel.isMaster ? "" : `<button class="fc-mini-btn" data-dev3d-del-node="${esc(sel.uid)}">移除挂件</button>`}
        </div>
        <div class="d3-grid">${cards(slot, current.partId)}</div>
        ${sel.isMaster ? "" : `
          <div class="fc-d3-sec-head">连接件
            <select class="fc-d3-sel" style="width:auto" aria-label="挂接位置" data-dev3d-node-parent="${esc(sel.uid)}">
              ${choices.map(pr => `<option value="${esc(pr.uid)}" ${current.parentUid === pr.uid ? "selected" : ""}>挂到 ${pr.label}</option>`).join("")}
            </select>
          </div>
          <div class="d3-grid">${cards("connector", current.connectorId)}</div>`}
        <button class="fc-chip-btn d3-drop" data-dev3d-act="toggle-new-part">拖入 .glb 或添加自定义配件</button>`}
    </div>
    <section class="d3-tree" aria-label="装配结构">
      <div class="fc-d3-sec-head">装配结构 <small>点 ＋ 挂到该配件下</small></div>
      <ul>${renderBranch(allEntries[0])}</ul>
    </section>`;
  const tree = panel.querySelector(".d3-tree > ul");
  const row = tree.querySelector(".is-current");
  if (row) tree.scrollTop = Math.max(0, row.offsetTop - tree.clientHeight + row.offsetHeight + 4);
  const slotSelect = document.getElementById("d3pSlot");
  if (slotSelect) slotSelect.value = slot;
}

function renderBomHeroHtml(bom) {
  return `
    <div class="fc-d3-cost-hero">
      <small>单套参考成本 · ${bom.total_weight_g.toFixed(1)}g</small>
      <strong>¥${bom.total_cost.toFixed(2)}</strong>
      <div class="fc-d3-cost-refs">
        <span>批发 ¥${bom.wholesale_price.toFixed(2)}</span>
        <span>·</span>
        <span>零售 ¥${bom.retail_price.toFixed(2)}</span>
      </div>
    </div>
    <details class="fc-d3-details">
      <summary>核算明细（材料 ¥${bom.base_cost.toFixed(2)} + 工艺 ¥${bom.process_cost.toFixed(2)}）</summary>
      <dl>
        ${(bom.prices || []).map((p) => `<div><dt>${esc(p.label)} · ${esc(p.name)}</dt><dd>¥${Number(p.amount).toFixed(2)}</dd></div>`).join("")}
        ${(bom.charges || []).map((c) => `<div><dt>${esc(c.name)}</dt><dd>¥${Number(c.amount).toFixed(2)}</dd></div>`).join("")}
      </dl>
    </details>`;
}

function renderRightPanel() {
  const panel = document.getElementById("dev3dRightPanel");
  if (!panel) return;
  const bom = currentBom();
  const d = dev3dStore.draft;
  const products = Array.isArray(store.products) ? store.products : [];
  const ov = dev3dStore.pricingOverrides;

  panel.innerHTML = `
    <div class="fc-d3-head">
      <button class="fc-mini-btn" data-dev3d-act="fold">${panel.classList.contains("folded") ? "展开核价" : "收起核价"}</button>
      <button class="fc-mini-btn" data-dev3d-act="params">工艺参数</button>
      <button type="button" class="fc-mini-btn" data-dev3d-act="reset-draft">重置方案</button>
    </div>
    <div class="fc-d3-body">
      <div id="dev3dBomHero" style="display:flex;flex-direction:column;gap:8px;">
        ${renderBomHeroHtml(bom)}
      </div>

      <details class="fc-d3-details">
        <summary>调整进价（含连接件）</summary>
        ${allDraftNodes().map(e => `<label class="d3-price">${e.label} ${esc(findPart(e.node.partId).name)}
          <input type="number" min="0" step=".01" class="fc-d3-inp" data-dev3d-node-price="${esc(e.uid)}" value="${Number(e.node.quote_price ?? 0)}">
        </label>`).join("")}
      </details>
        ${products.length ? `
          <select id="d3ProductSelect" class="fc-d3-sel" title="关联现有商品">
            <option value="">关联商品：不绑定</option>
            ${products.slice(0, 60).map((pr) => {
              const key = `${pr.platform}:${pr.platform_id}`;
              return `<option value="${esc(key)}" ${d.productKey === key ? "selected" : ""}>${esc(pr.product_name || pr.title || pr.name || pr.platform_id)}</option>`;
            }).join("")}
          </select>` : ""}
      <dialog id="d3Params" class="fc-glass-hi">
        <div class="fc-d3-sec-head">工艺参数 · 实时核价 <button class="fc-mini-btn" data-dev3d-act="done">完成</button></div>
        <div class="fc-d3-param-grid">
          <label>电镀 (元/件)<input type="number" step="0.05" min="0" class="fc-d3-inp" data-dev3d-param="plating" value="${ov.plating}" /></label>
          <label>换色 (元/件)<input type="number" step="0.05" min="0" class="fc-d3-inp" data-dev3d-param="recolor" value="${ov.recolor}" /></label>
          <label>组装 (元/挂件)<input type="number" step="0.05" min="0" class="fc-d3-inp" data-dev3d-param="assembly" value="${ov.assembly}" /></label>
          <label>串联加价 (元/层)<input type="number" step="0.05" min="0" class="fc-d3-inp" data-dev3d-param="serial" value="${ov.serial}" /></label>
          <label>包装 (元/套)<input type="number" step="0.05" min="0" class="fc-d3-inp" data-dev3d-param="packing" value="${ov.packing}" /></label>
          <label>损耗率 (%)<input type="number" step="0.5" min="0" max="80" class="fc-d3-inp" data-dev3d-param="loss" value="${ov.loss}" /></label>
          <label>批发倍率<input type="number" step="0.1" min="1" class="fc-d3-inp" data-dev3d-param="wholesale" value="${ov.wholesale}" /></label>
          <label>零售倍率<input type="number" step="0.1" min="1" class="fc-d3-inp" data-dev3d-param="retail" value="${ov.retail}" /></label>
        </div>
      </dialog>
      <details class="fc-d3-details">
        <summary>批量出图</summary>
        <button class="fc-chip-btn" data-dev3d-act="shoot-3">三视图</button>
        <button class="fc-chip-btn" data-dev3d-act="export-matrix">${dev3dStore.catalog.platings.length} 色白底图</button>
      </details>
    </div>
    <div class="fc-d3-foot">
      <button type="button" class="fc-grad-btn" data-dev3d-act="shoot-one">发画布出实拍</button>
      <button type="button" class="fc-chip-btn" data-dev3d-act="save-scheme">存开发方案</button>
    </div>`;
}

async function captureViewsToCanvas(shotsSpec) {
  if (!ensureRendererMounted()) {
    toast("当前浏览器未启用 WebGL 渲染。", "err");
    return;
  }
  const prevCam = renderer.getCamera();
  const items = [];
  const refs = [];
  try {
    for (const shot of shotsSpec) {
      if (shot.cam) renderer.setCamera(shot.cam);
      const bg = shot.whiteBg ? [0.985, 0.985, 0.99] : clearRgbForView();
      await renderer.setScene({
        nodes: buildSceneNodes(shot.platingId || null),
        clearRgb: bg
      });
      const blob = await renderer.captureBlob(1024, bg);
      const ref = await saveBlob(blob);
      refs.push(ref);
      items.push({ img: safeUrl(ref), title: shot.title, tag: "3D开发" });
    }
  } finally {
    renderer.setCamera(prevCam);
    void syncSceneToRenderer();
  }
  dev3dStore.recentSnapshots = refs;
  setWorkspaceMode("canvas");
  spawnBatchImageUrlsToCanvas(items);
}

async function handleSaveScheme() {
  const d = dev3dStore.draft;
  const bom = currentBom();
  const title = (document.getElementById("d3SchemeName")?.value || d.name || "").trim() || "未命名 3D 方案";
  d.name = title;
  const firstP = d.pendants[0];
  const payload = {
    title,
    product_key: d.productKey || "",
    decision: "pending",
    stage: "review",
    selection: {
      masterId: d.master.partId,
      connectorId: firstP?.connectorId || "conn-single-ring",
      pendantId: firstP?.partId || "pendant-none",
      platingId: d.master.colors.platingId,
      stoneId: d.master.colors.stoneId
    },
    draft: {
      master: { ...d.master, colors: { ...d.master.colors }, locks: { ...d.master.locks } },
      pendants: d.pendants.map((p) => ({ ...p, colors: { ...p.colors }, locks: { ...p.locks } }))
    },
    pricing_overrides: { ...dev3dStore.pricingOverrides },
    snapshot_refs: dev3dStore.recentSnapshots.slice(0, 6)
  };
  const usesLocalModel = allDraftNodes().some(({ node }) =>
    [node.partId, node.connectorId].some(id => id?.startsWith("glb-")));
  if (!usesLocalModel) {
    try {
      const res = await dev3dApi.createScheme(payload);
      if (res?.scheme) {
        dev3dStore.schemes.unshift(res.scheme);
        dev3dStore.leftTab = "schemes";
        renderLeftPanel();
        toast("已存入开发总表");
        return;
      }
    } catch (_) {
      // Graceful local persistence fallback if server restarted/offline
    }
  }
  const localScheme = {
    ...payload,
    id: `local-${Date.now().toString(36)}`,
    bom,
    updated_at: new Date().toISOString()
  };
  const existing = dev3dStore.schemes.filter(s => String(s.id).startsWith("local-"));
  if (!writeLocalJson(schemeKey(), [localScheme, ...existing])) return;
  dev3dStore.schemes.unshift(localScheme);
  dev3dStore.leftTab = "schemes";
  renderLeftPanel();
  toast("已存到本地开发总表");
}

function hydrateCatalogAndSchemes(cat, sch) {
  const localParts = readLocalJson(LS_CUSTOM_PARTS_KEY, []);
  const serverParts = Array.isArray(cat?.parts) ? cat.parts : BUILTIN_CATALOG.parts;
  const mergedParts = [...serverParts, ...(dev3dStore.models || [])];
  for (const lp of localParts) {
    if (!mergedParts.some((p) => p.id === lp.id)) mergedParts.push(lp);
  }
  dev3dStore.catalog = {
    ...BUILTIN_CATALOG,
    ...(cat || {}),
    platings: cat?.platings?.length ? cat.platings : BUILTIN_CATALOG.platings,
    stones: cat?.stones?.length ? cat.stones : BUILTIN_CATALOG.stones,
    parts: mergedParts
  };
  const localSchemes = readLocalJson(schemeKey(), []);
  const serverSchemes = Array.isArray(sch?.schemes) ? sch.schemes : [];
  dev3dStore.schemes = [...serverSchemes, ...localSchemes];
}

async function loadDev3dData() {
  dev3dStore.models = await listModels().catch(() => []);
  try {
    const [cat, sch] = await Promise.all([dev3dApi.getCatalog(), dev3dApi.listSchemes()]);
    hydrateCatalogAndSchemes(cat, sch);
  } catch (_) {
    hydrateCatalogAndSchemes(null, null);
  }
  dev3dStore.catalogLoaded = true;
  renderLeftPanel();
  renderRightPanel();
  void syncSceneToRenderer();
}

export function setWorkspaceMode(mode) {
  const next = mode === "dev3d" ? "dev3d" : "canvas";
  if (dev3dStore.workspaceMode === next) return;
  dev3dStore.workspaceMode = next;
  const is3d = next === "dev3d";

  document.querySelectorAll("[data-ws-mode]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.wsMode === next);
  });

  const dev3dEl = document.getElementById("dev3dWorkspace");
  if (dev3dEl) dev3dEl.hidden = !is3d;
  document.getElementById("d3TitleBar").hidden = !is3d;
  document.getElementById("btnBoardTitle").hidden = is3d;

  if (is3d) {
    renderLeftPanel();
    renderRightPanel();
    ensureRendererMounted();
    if (!dev3dStore.catalogLoaded) void loadDev3dData();
  }
}

function updateBomLive() {
  const hero = document.getElementById("dev3dBomHero");
  if (!hero) return;
  const expanded = hero.querySelector("details")?.open;
  hero.innerHTML = renderBomHeroHtml(currentBom());
  if (expanded) hero.querySelector("details").open = true;
}

function installInteractions() {
  if (interactionsInstalled) return;
  interactionsInstalled = true;

  document.querySelectorAll("[data-ws-mode]").forEach((btn) => {
    btn.addEventListener("click", () => setWorkspaceMode(btn.dataset.wsMode));
  });

  const ws = document.getElementById("dev3dWorkspace");
  if (!ws) return;

  document.getElementById("d3SchemeName").addEventListener("input", e => { dev3dStore.draft.name = e.target.value; });
  document.getElementById("d3Schemes").addEventListener("click", () => {
    dev3dStore.leftTab = dev3dStore.leftTab === "schemes" ? "assembly" : "schemes";
    renderLeftPanel();
  });
  installGlbImport(ws);
  const canvas = document.getElementById("dev3dGlCanvas");
  let press = null;
  canvas.addEventListener("pointerdown", e => {
    press = e.button === 0 && e.isPrimary ? { id: e.pointerId, x: e.clientX, y: e.clientY } : null;
  });
  canvas.addEventListener("pointercancel", () => { press = null; });
  canvas.addEventListener("pointermove", e => {
    if (press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 5) press = null;
  });
  canvas.addEventListener("pointerup", e => {
    const start = press;
    press = null;
    if (!start || start.id !== e.pointerId || Math.hypot(e.clientX - start.x, e.clientY - start.y) > 5) return;
    const hit = renderer?.pick?.(e.clientX, e.clientY);
    if (!hit) return;
    dev3dStore.pick = hit;
    dev3dStore.selectedUid = hit.uid;
    dev3dStore.leftTab = "palette";
    dev3dStore.newPartModalOpen = false;
    renderLeftPanel();
    const mark = document.createElement("span");
    const box = ws.getBoundingClientRect();
    mark.className = "d3-hit";
    mark.style.left = (e.clientX - box.left) + "px";
    mark.style.top = (e.clientY - box.top) + "px";
    ws.append(mark);
    setTimeout(() => mark.remove(), 520);
  });
  ws.addEventListener("click", async (e) => {
    const tabBtn = e.target.closest("[data-dev3d-tab]");
    if (tabBtn) {
      dev3dStore.pick = null;
      dev3dStore.leftTab = tabBtn.dataset.dev3dTab;
      renderLeftPanel();
      return;
    }

    const filterBtn = e.target.closest("[data-dev3d-filter]");
    if (filterBtn) {
      dev3dStore.schemeFilter = filterBtn.dataset.dev3dFilter;
      renderLeftPanel();
      return;
    }

    const delNodeBtn = e.target.closest("[data-dev3d-del-node]");
    if (delNodeBtn) {
      e.stopPropagation();
      const uid = delNodeBtn.dataset.dev3dDelNode;
      const victim = dev3dStore.draft.pendants.find((p) => p.uid === uid);
      if (victim) {
        for (const child of dev3dStore.draft.pendants) {
          if (child.parentUid === uid) child.parentUid = victim.parentUid || "a";
        }
        dev3dStore.draft.pendants = dev3dStore.draft.pendants.filter((p) => p.uid !== uid);
        if (dev3dStore.selectedUid === uid) {
          dev3dStore.selectedUid = dev3dStore.draft.pendants.at(-1)?.uid || "a";
        }
        renderLeftPanel();
        renderRightPanel();
        void syncSceneToRenderer();
      }
      return;
    }

    const node = e.target.closest("[data-node]");
    if (node) {
      dev3dStore.pick = null;
      dev3dStore.selectedUid = node.dataset.node;
      renderLeftPanel();
      return;
    }
    const card = e.target.closest("[data-part]");
    if (card) {
      selectPart(findPart(card.dataset.part));
      return;
    }
    const env = e.target.closest("[data-env]");
    if (env) {
      dev3dStore.view.env = env.dataset.env;
      ws.querySelectorAll("[data-env]").forEach(b => b.classList.toggle("active", b === env));
      void syncSceneToRenderer();
      return;
    }

    const lockBtn = e.target.closest("[data-dev3d-lock]");
    if (lockBtn) {
      const key = lockBtn.dataset.dev3dLock;
      const sel = selectedEntry();
      sel.node.locks[key] = !sel.node.locks[key];
      renderLeftPanel();
      return;
    }

    const colorBtn = e.target.closest("[data-dev3d-color]");
    if (colorBtn && !colorBtn.disabled) {
      const [layer, val] = colorBtn.dataset.dev3dColor.split("|");
      const sel = selectedEntry();
      const key = layer === "plating" ? "metal" : layer;
      const { node } = sel;
      const hit = dev3dStore.pick?.uid === sel.uid ? dev3dStore.pick : null;
      if (hit?.layer === "connector") {
        node.colors.connectorPlatingId = val;
      } else if (!node.locks?.[key]) {
        if (hit?.count > 1 && hit.layer === layer) {
          const list = node.colors[layer + "s"] ||= Array(hit.count).fill(node.colors[layer + "Id"]);
          list[hit.index] = val;
        } else {
          if (layer === "plating" && node.connectorId) node.colors.connectorPlatingId ??= node.colors.platingId;
          node.colors[layer + "Id"] = val;
          delete node.colors[layer + "s"];
        }
      }
      renderLeftPanel();
      updateBomLive();
      void syncSceneToRenderer();
      return;
    }

    const camBtn = e.target.closest("[data-dev3d-cam]");
    if (camBtn) {
      const preset = camBtn.dataset.dev3dCam;
      if (preset === "reset") renderer?.setCamera();
      else if (preset === "front") renderer?.setCamera({ yaw: 0, pitch: 0.04, zoom: 2.55 });
      else if (preset === "iso") renderer?.setCamera({ yaw: Math.PI / 4, pitch: 0.22, zoom: 2.58 });
      else if (preset === "side") renderer?.setCamera({ yaw: Math.PI / 2, pitch: 0.06, zoom: 2.55 });
      return;
    }

    const loadScheme = e.target.closest("[data-dev3d-load-scheme]");
    if (loadScheme) {
      const s = dev3dStore.schemes.find((x) => x.id === loadScheme.dataset.dev3dLoadScheme);
      if (s) {
        const nodes = [s.draft?.master, ...(s.draft?.pendants || [])];
        if (nodes.some(n => [n?.partId, n?.connectorId].some(id => id?.startsWith("glb-") && !dev3dStore.catalog.parts.some(p => p.id === id)))) {
          toast("此方案使用的本机模型不可用", "err");
          return;
        }
        if (s.draft?.master) {
          dev3dStore.draft = {
            name: s.title,
            productKey: s.product_key || "",
            master: structuredClone(s.draft.master),
            pendants: structuredClone(s.draft.pendants || [])
          };
        } else if (s.selection) {
          const fresh = createDefaultDraft();
          fresh.name = s.title;
          fresh.master.partId = s.selection.masterId || "master-hoop";
          fresh.master.colors.platingId = s.selection.platingId || "14k";
          fresh.master.colors.stoneId = s.selection.stoneId || "white-zircon";
          fresh.pendants = s.selection.pendantId && s.selection.pendantId !== "pendant-none"
            ? [{
                uid: "p-1",
                partId: s.selection.pendantId,
                parentUid: "a",
                connectorId: s.selection.connectorId || "conn-single-ring",
                colors: { platingId: s.selection.platingId || "14k", stoneId: s.selection.stoneId || "white-zircon", accentId: "white-zircon" },
                locks: { metal: false, stone: false, accent: false },
                quote_price: Number(findPart(s.selection.pendantId)?.base_cost ?? 1.95)
              }]
            : [];
          dev3dStore.draft = fresh;
        }
        if (s.pricing_overrides) dev3dStore.pricingOverrides = { ...dev3dStore.pricingOverrides, ...s.pricing_overrides };
        dev3dStore.selectedUid = "a";
        dev3dStore.pick = null;
        dev3dStore.leftTab = "assembly";
        renderLeftPanel();
        renderRightPanel();
        void syncSceneToRenderer();
        toast(`已打开「${s.title}」`);
      }
      return;
    }

    const delScheme = e.target.closest("[data-dev3d-del-scheme]");
    if (delScheme) {
      const id = delScheme.dataset.dev3dDelScheme;
      if (String(id).startsWith("local-")) {
        const remaining = dev3dStore.schemes.filter(s => s.id !== id && String(s.id).startsWith("local-"));
        if (!writeLocalJson(schemeKey(), remaining)) return;
      } else {
        try { await dev3dApi.deleteScheme(id); }
        catch (err) { toast(err.message || "删除失败，请刷新确认", "err"); return; }
      }
      dev3dStore.schemes = dev3dStore.schemes.filter(s => s.id !== id);
      renderLeftPanel();
      toast("已移除方案");
      return;
    }

    const actBtn = e.target.closest("[data-dev3d-act]");
    if (!actBtn) return;
    const act = actBtn.dataset.dev3dAct;
    if (act === "toggle-new-part") {
      dev3dStore.newPartModalOpen = !dev3dStore.newPartModalOpen;
      dev3dStore.pick = null;
      dev3dStore.leftTab = "assembly";
      renderLeftPanel();
    } else if (act === "close-new-part") {
      dev3dStore.newPartModalOpen = false;
      renderLeftPanel();
    } else if (act === "add-pendant") {
      if (dev3dStore.draft.pendants.length >= 12) return toast("每套最多可添加 12 个挂件", "warn");
      const parent = allDraftNodes().find(e => e.uid === actBtn.dataset.parent) || selectedEntry();
      const uid = `p-${crypto.randomUUID().slice(0, 12)}`;
      const fallbackPendant = findPart("pendant-clover", "pendant") || findPart(null, "pendant");
      dev3dStore.draft.pendants.push({
        uid,
        partId: fallbackPendant?.id || "pendant-drop",
        parentUid: parent.uid,
        connectorId: "conn-single-ring",
        colors: { platingId: parent.node.colors.platingId, accentId: parent.node.colors.accentId, stoneId: findStone(parent.node.colors.stoneId).kind === "pearl" ? "white-zircon" : parent.node.colors.stoneId },
        locks: { metal: false, stone: false, accent: false },
        quote_price: Number(fallbackPendant?.base_cost ?? 1.95)
      });
      dev3dStore.pick = null;
      dev3dStore.leftTab = "assembly";
      dev3dStore.selectedUid = uid;
      renderLeftPanel();
      renderRightPanel();
      void syncSceneToRenderer();
    } else if (act === "reset-draft") {
      dev3dStore.draft = createDefaultDraft();
      dev3dStore.selectedUid = "a";
      renderLeftPanel();
      renderRightPanel();
      void syncSceneToRenderer();
    } else if (act === "params") {
      document.getElementById("d3Params").showModal();
    } else if (act === "done") {
      document.getElementById("d3Params").close();
    } else if (act === "fold") {
      const folded = document.getElementById("dev3dRightPanel").classList.toggle("folded");
      actBtn.textContent = folded ? "展开核价" : "收起核价";
    } else if (act === "save-scheme") {
      await handleSaveScheme();
    } else if (act === "shoot-one") {
      const name = dev3dStore.draft.name || "3D耳饰";
      await captureViewsToCanvas([{ title: `${name}·当前视角`, whiteBg: dev3dStore.view.env === "white" }]);
    } else if (act === "shoot-3") {
      const name = dev3dStore.draft.name || "3D耳饰";
      await captureViewsToCanvas([
        { title: `${name}·正视`, whiteBg: true, cam: { yaw: 0, pitch: 0.04, zoom: 2.55 } },
        { title: `${name}·45°`, whiteBg: true, cam: { yaw: Math.PI / 4, pitch: 0.22, zoom: 2.58 } },
        { title: `${name}·侧面`, whiteBg: true, cam: { yaw: Math.PI / 2, pitch: 0.06, zoom: 2.55 } }
      ]);
    } else if (act === "export-matrix") {
      const name = dev3dStore.draft.name || "3D耳饰";
      const shots = (dev3dStore.catalog.platings || BUILTIN_CATALOG.platings).map((pl) => ({
        platingId: pl.id,
        title: `${name}·${pl.name}`,
        whiteBg: true,
        cam: { yaw: 0.35, pitch: 0.16, zoom: 2.55 }
      }));
      await captureViewsToCanvas(shots);
    }
  });

  ws.addEventListener("input", (e) => {
    const priceUid = e.target.dataset?.dev3dNodePrice;
    if (priceUid) {
      const val = e.target.value === "" ? "" : Number(e.target.value);
      if (priceUid === "a") dev3dStore.draft.master.quote_price = val;
      else {
        const p = dev3dStore.draft.pendants.find((x) => x.uid === priceUid);
        if (p) p.quote_price = val;
      }
      updateBomLive();
      return;
    }
    const paramKey = e.target.dataset?.dev3dParam;
    if (paramKey) {
      dev3dStore.pricingOverrides[paramKey] = Number(e.target.value) || 0;
      updateBomLive();
    }
  });

  ws.addEventListener("change", async (e) => {
    if (e.target.id === "d3ProductSelect") {
      dev3dStore.draft.productKey = e.target.value;
      return;
    }
    const parentUid = e.target.dataset?.dev3dNodeParent;
    if (parentUid) {
      const p = dev3dStore.draft.pendants.find((x) => x.uid === parentUid);
      if (p) {
        p.parentUid = e.target.value;
        renderLeftPanel();
        updateBomLive();
        void syncSceneToRenderer();
      }
      return;
    }
    const decId = e.target.dataset?.dev3dSchemeDec;
    const stageId = e.target.dataset?.dev3dSchemeStage;
    const noteId = e.target.dataset?.dev3dSchemeNote;
    const schemeId = decId || stageId || noteId;
    if (schemeId) {
      const s = dev3dStore.schemes.find((x) => x.id === schemeId);
      if (!s) return;
      const patch = decId ? { decision: e.target.value }
        : stageId ? { stage: e.target.value }
        : { note: e.target.value.slice(0, 1000) };
      if (String(schemeId).startsWith("local-")) {
        const local = dev3dStore.schemes.filter(x => String(x.id).startsWith("local-"));
        if (!writeLocalJson(schemeKey(), local.map(x => x === s ? { ...s, ...patch } : x))) {
          renderLeftPanel();
          return;
        }
      } else {
        e.target.disabled = true;
        try {
          await dev3dApi.updateScheme(schemeId, patch);
        } catch (err) {
          renderLeftPanel();
          toast(err.message || "更新失败，请重新确认", "err");
          return;
        } finally {
          e.target.disabled = false;
        }
      }
      Object.assign(s, patch);
      if (decId) renderLeftPanel();
      toast("已更新开发总表");
    }
  });

  ws.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (e.target.id !== "dev3dNewPartForm") return;
    const slot = document.getElementById("d3pSlot")?.value || "master";
    const code = document.getElementById("d3pCode")?.value.trim() || "";
    const name = document.getElementById("d3pName")?.value.trim() || "";
    const baseCost = Number(document.getElementById("d3pCost")?.value || 0);
    const gltfUrl = document.getElementById("d3pGltf")?.value.trim() || "";
    if (!name) return;
    const payload = {
      slot,
      code,
      name,
      base_cost: baseCost,
      layers: gltfUrl ? ["metal"] : ["metal", "stone", "accent"],
      dimensions_mm: { width: 12, height: 12, depth: 4 },
      renderer: gltfUrl ? { kind: "gltf", gltfUrl } : { kind: "procedural", primitive: slot === "pendant" ? "four_star" : "twisted_hoop" }
    };
    const file = document.getElementById("d3Local")?.files[0];
    if (file) {
      try {
        const part = await importModel(file, payload);
        (dev3dStore.models ||= []).push(part);
        dev3dStore.catalog.parts.push(part);
        dev3dStore.newPartModalOpen = false;
        if (slot === "master") dev3dStore.selectedUid = "a";
        else if (selectedEntry().isMaster) {
          if (!dev3dStore.draft.pendants.length) ws.querySelector('[data-dev3d-act="add-pendant"]').click();
          dev3dStore.selectedUid = dev3dStore.draft.pendants[0].uid;
        }
        selectPart(part);
        toast("已导入本机配件库");
      } catch (err) { toast(err.message || "无法导入 GLB", "err"); }
      return;
    }
    try {
      await dev3dApi.createPart(payload);
      dev3dStore.newPartModalOpen = false;
      await loadDev3dData();
      toast("已添加 3D 配件");
    } catch (_) {
      const localPart = { ...payload, id: `local-p-${Date.now().toString(36)}`, custom: true };
      const existing = readLocalJson(LS_CUSTOM_PARTS_KEY, []);
      existing.push(localPart);
      if (!writeLocalJson(LS_CUSTOM_PARTS_KEY, existing)) return;
      dev3dStore.newPartModalOpen = false;
      dev3dStore.catalog.parts.push(localPart);
      renderLeftPanel();
      toast("已存到本地配件库");
    }
  });
}

export function initDev3dWorkspace() {
  if (initialized) return;
  initialized = true;
  installInteractions();
  on("theme-change", () => {
    if (dev3dStore.workspaceMode === "dev3d") void syncSceneToRenderer();
  });
}

export function disposeDev3dWorkspace() {
  renderer?.dispose();
  renderer = null;
}

globalThis.StarSpaceDev3d = Object.freeze({
  registerPartPrimitive,
  registerRendererBackend,
  setWorkspaceMode
});
