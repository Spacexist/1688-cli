/** Bottom quick-publish bar and one-click 1688 draft / live publish drawer for /studio. */
import { esc } from "../shared-app/bootstrap.js";
import { createScopedApi } from "../shared-app/http.js";
import { preparePublishAssets } from "../ali1688/publish-assets.js";
import { freightOptions } from "./listing-modules.js";

const STAGE_LABEL = {
  queued: "排队中",
  open_form: "正在打开 1688 发品页",
  upload_images: "正在上传原图到私密相册",
  assemble_form: "正在组装规格与属性",
  draft_request: "正在提交草稿",
  draft_received: "收到草稿号，正在重开核验",
  reading_draft: "正在读取并核验草稿",
  draft_verified: "草稿已核验一致",
  draft_mismatch: "草稿存在缺项或差异",
  draft_check_pending: "待重开草稿核验",
  live_request: "正在提交正式上架",
  submitted: "已提交审核，待核实在售",
  seller_verified: "已核实在售",
  failed: "执行失败",
  paused_human: "需要人工验证"
};

const safe1688Link = (url) => /^https:\/\/(?:offer|offer-new|detail)\.1688\.com\//.test(String(url || "")) ? String(url) : "";
const productKey = (p) => `${p.platform}:${p.platform_id}`;
const isRunningTask = (t) => Boolean(t && (["queued", "running"].includes(t.status) || ["draft_received", "reading_draft"].includes(t.stage)));

function summarizeSkus(product) {
  const rows = Array.isArray(product?.sku) ? product.sku : [];
  const prices = rows.map(r => Number(r.sku_price)).filter(n => Number.isFinite(n) && n > 0);
  const stock = rows.reduce((s, r) => s + (Number.isFinite(Number(r.sku_stock)) && Number(r.sku_stock) > 0 ? Number(r.sku_stock) : 0), 0);
  const priceText = !prices.length ? "未填价"
    : Math.min(...prices) === Math.max(...prices) ? `¥${Math.min(...prices).toFixed(2)}`
    : `¥${Math.min(...prices).toFixed(2)} ~ ¥${Math.max(...prices).toFixed(2)}`;
  return { count: rows.length, stock, priceText };
}

function blockerTarget(text) {
  const s = String(text || "");
  if (/属性|材质|类目|标题|货号|工艺/.test(s)) return "#sec-listing";
  if (/SKU|规格|价格|库存|起订|重量|单位/.test(s)) return "#sec-sku";
  if (/图|白底/.test(s)) return "#sec-images";
  if (/物流|运费|地址|相册|发货/.test(s)) return "#sec-logistics";
  return "#sec-listing";
}

function findMatchingTask(center, product) {
  if (!center?.items?.length || !product) return null;
  const k = productKey(product);
  const same = center.items.filter(t => `${t.product_platform}:${t.product_platform_id}` === k);
  return same.find(t => Number(t.version) === Number(product.version)) || same[0] || null;
}

export function installQuickPublish({ barRoot, dialogRoot, shared, state, showToast, saveBeforePublish, reloadProduct, refreshLogistics }) {
  if (!barRoot || !dialogRoot) return { refreshBar() {}, close() {} };
  const api = createScopedApi({ getTenantId: () => state.tenantId, isDisposed: () => state.disposed });

  let barSeq = 0;
  let lastCenter = null;
  let lastShopId = null;
  let pollTimer = null;

  const modal = {
    intent: "draft", // "draft" | "live"
    busy: false,
    loaded: false,
    confirmed: false,
    shops: [],
    shop: null,
    modules: null,
    preview: null,
    center: null,
    task: null,
    statusText: "",
    errorText: ""
  };

  function stopPoll() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function currentShopFromShared() {
    const snap = shared.logisticsSnapshot;
    if (snap?.shop) return snap.shop;
    const shops = snap?.shops || modal.shops || [];
    return shops.find(s => s.id === shared.shopId)
      || shops.find(s => s.login_status === "online")
      || shops[0]
      || null;
  }

  function renderBar() {
    const product = state.workspace?.product;
    if (!product || product.platform !== "1688") {
      barRoot.hidden = true;
      return;
    }
    barRoot.hidden = false;
    const shop = currentShopFromShared();
    const task = lastShopId === shop?.id ? findMatchingTask(lastCenter, product) : null;
    const sameVer = task && Number(task.version) === Number(product.version);
    const album = String(shop?.publish_config?.album_name || "").trim();
    const albumWarn = Boolean(shop && (!album || album === "默认相册"));

    let statusPill = '<span class="qp-pill">未存草稿</span>';
    if (sameVer && task.status === "live" && task.stage === "seller_verified") {
      statusPill = `<span class="qp-pill ok">已在售 #${esc(task.offer_id)}</span>`;
    } else if (sameVer && task.status === "submitted") {
      statusPill = `<span class="qp-pill warn">已提交审核 #${esc(task.offer_id)}</span>`;
    } else if (sameVer && task.stage === "draft_verified") {
      statusPill = `<span class="qp-pill ok">草稿已核验 #${esc(task.draft_id)}</span>`;
    } else if (sameVer && task.stage === "draft_mismatch") {
      statusPill = `<span class="qp-pill warn">草稿有差异 #${esc(task.draft_id)}</span>`;
    } else if (sameVer && task.status === "failed") {
      statusPill = `<span class="qp-pill err" title="${esc(task.error_message || "")}">发品失败：${esc((task.error_message || "请点右侧重查或重试").slice(0, 26))}</span>`;
    } else if (sameVer && isRunningTask(task)) {
      statusPill = `<span class="qp-pill info">${esc(STAGE_LABEL[task.stage] || "执行中")}…</span>`;
    } else if (sameVer && task.draft_id) {
      statusPill = `<span class="qp-pill info">草稿 #${esc(task.draft_id)}</span>`;
    } else if (task?.draft_id) {
      statusPill = `<span class="qp-pill">旧版草稿 #${esc(task.draft_id)}</span>`;
    }

    const shopBadge = shop
      ? `<span class="qp-shop"><span class="qp-dot ${shop.login_status === "online" ? "ok" : "warn"}"></span>${esc(shop.name)}</span>`
      : `<span class="qp-shop"><span class="qp-dot"></span>未绑定 1688 店铺</span>`;

    barRoot.innerHTML = `
      <div class="qp-bar-left">
        ${shopBadge}
        ${statusPill}
        ${state.dirty ? `<span class="qp-dirty-hint">有未保存修改 · 提交前将自动保存</span>` : ""}
      </div>
      <div class="qp-bar-actions">
        <button type="button" class="mini-btn" data-qpub="draft" ${!shop ? "disabled" : ""}>存 1688 草稿</button>
        <button type="button" class="mini-btn accent qp-live-btn" data-qpub="live" ${!shop ? "disabled" : ""}>一键正式上架</button>
      </div>
    `;
  }

  async function refreshBar() {
    const ticket = ++barSeq;
    renderBar();
    const product = state.workspace?.product;
    const shop = currentShopFromShared();
    if (!product || product.platform !== "1688" || !shop) return;
    try {
      const center = await api.post("/1688/delivery_center", { shop_id: shop.id });
      if (ticket !== barSeq || state.disposed) return;
      lastCenter = center;
      lastShopId = shop.id;
      renderBar();
    } catch {
      // Keep bottom bar silent on passive read failure.
    }
  }

  function currentChoice(modules, product) {
    const k = productKey(product);
    const saved = modules?.product_shipping?.[k] || {};
    const choice = {};
    if (saved.address_id) choice.address_id = saved.address_id;
    if (saved.freight_type === "F") choice.freight_type = "F";
    else if (saved.freight_id) choice.freight_id = saved.freight_id;
    return choice;
  }

  async function loadModalState({ keepError = false } = {}) {
    const product = state.workspace?.product;
    if (!product) return;
    if (!keepError) modal.errorText = "";
    const { shops } = await api.get("/1688/shops");
    modal.shops = shops || [];
    const targetId = modal.shop?.id || shared.shopId || (modal.shops.length === 1 ? modal.shops[0].id : modal.shops[0]?.id);
    modal.shop = modal.shops.find(s => s.id === targetId) || modal.shops[0] || null;
    if (!modal.shop) {
      modal.modules = null;
      modal.preview = null;
      modal.center = null;
      modal.task = null;
      renderDialog();
      return;
    }
    shared.select(modal.shop.id);
    const [modules, center] = await Promise.all([
      api.post("/1688/listing_modules", { shop_id: modal.shop.id, cat_id: product.category_id || undefined }),
      api.post("/1688/delivery_center", { shop_id: modal.shop.id })
    ]);
    modal.modules = modules;
    modal.center = center;
    lastCenter = center;
    lastShopId = modal.shop.id;
    modal.task = findMatchingTask(center, product);

    const choice = currentChoice(modules, product);
    const previewRes = await api.post("/1688/listing_preview", {
      shop_id: modal.shop.id,
      products: [{
        product_platform: product.platform,
        product_platform_id: product.platform_id,
        version: product.version,
        ...(Object.keys(choice).length ? { listing_options: { [modal.shop.id]: choice } } : {})
      }]
    });
    modal.preview = previewRes.items?.[0] || null;
    modal.loaded = true;
    renderBar();
    renderDialog();

    stopPoll();
    if (dialogRoot.open && isRunningTask(modal.task)) {
      pollTimer = setTimeout(() => {
        if (dialogRoot.open && !modal.busy) loadModalState({ keepError: true }).catch(() => {});
      }, 1800);
    }
  }

  function renderDialog() {
    const product = state.workspace?.product;
    if (!dialogRoot.open || !product) return;
    const shop = modal.shop;
    const logi = modal.modules?.logistics;
    const logiValid = Boolean(shop && logi?.address && !logi.stale);
    const savedShip = modal.modules?.product_shipping?.[productKey(product)] || {};
    const selectedFreight = savedShip.freight_type === "F" ? "" : (savedShip.freight_id || "");
    const availableFreights = (logi?.freight || []).filter(f => (f.mode || "T") === (savedShip.freight_type || "T") && f.enabled && !f.removed);
    const albumName = String(shop?.publish_config?.album_name || "").trim();
    const albumInvalid = !albumName || albumName === "默认相册";
    const albums = Array.isArray(logi?.albums) && logi.albums.length ? logi.albums : (shop?.polling?.albums || []);

    const skuInfo = summarizeSkus(product);
    const blockers = modal.preview?.blockers || [];
    const task = modal.task;
    const sameVer = Boolean(task && Number(task.version) === Number(product.version));
    const draftVerified = Boolean(
      sameVer && task.stage === "draft_verified" && task.draft_id &&
      !(task.draft_check?.missing?.length) && !(task.draft_check?.differences?.length)
    );
    const running = isRunningTask(sameVer ? task : null);
    const alreadyLive = Boolean(sameVer && ["submitted", "live"].includes(task.status));

    const canSubmitDraft = Boolean(
      !modal.busy && !running && shop && shop.login_status === "online" &&
      !albumInvalid && blockers.length === 0 && !alreadyLive
    );
    const canSubmitLive = Boolean(
      !modal.busy && !running && shop && shop.login_status === "online" &&
      draftVerified && modal.confirmed && !alreadyLive
    );

    const draftLink = safe1688Link(task?.draft_url);
    const offerLink = safe1688Link(task?.offer_url || (task?.offer_id ? `https://detail.1688.com/offer/${task.offer_id}.html` : ""));

    dialogRoot.toggleAttribute("aria-busy", modal.busy);
    if (!modal.loaded && modal.busy) {
      dialogRoot.innerHTML = `<div class="qp-shell">
        <header class="qp-head">
          <div><h3>${modal.intent === "live" ? "一键正式上架 · 1688" : "保存并核验 1688 草稿"}</h3>
          <p class="qp-sub">${esc(product.product_name || product.platform_id)} · v${product.version}</p></div>
          <div class="qp-head-right"><button type="button" class="mini-btn" data-qp="close" disabled>关闭</button></div>
        </header>
        <div class="qp-body"><div class="qp-alert info">正在读取店铺物流、不公开相册与本地预检…</div></div>
      </div>`;
      return;
    }
    dialogRoot.innerHTML = `
      <div class="qp-shell">
        <header class="qp-head">
          <div>
            <h3>${modal.intent === "live" ? "一键正式上架 · 1688" : "保存并核验 1688 草稿"}</h3>
            <p class="qp-sub">${esc(product.product_name || product.platform_id)} · v${product.version} · ${skuInfo.count} SKU · ${skuInfo.priceText} · 总库存 ${skuInfo.stock}</p>
          </div>
          <div class="qp-head-right">
            <button type="button" class="mini-btn" data-qp="refresh" ${modal.busy ? "disabled" : ""}>刷新预检</button>
            <button type="button" class="mini-btn" data-qp="close" ${modal.busy ? "disabled" : ""}>关闭</button>
          </div>
        </header>

        <div class="qp-steps">
          <span class="qp-step ${draftVerified || alreadyLive ? "is-done" : "is-active"}">1. 预检并存 1688 草稿</span>
          <span class="qp-step-arrow">→</span>
          <span class="qp-step ${alreadyLive ? "is-done" : draftVerified ? "is-active" : ""}">2. 审批并正式上架</span>
        </div>

        <div class="qp-body">
          ${modal.errorText ? `<div class="qp-alert err">${esc(modal.errorText)}</div>` : ""}
          ${modal.statusText ? `<div class="qp-alert info">${esc(modal.statusText)}</div>` : ""}

          <div class="qp-grid">
            <div class="qp-row">
              <label>目标店铺</label>
              <div class="qp-control">
                <select class="s-select" data-qp-field="shop" ${modal.busy ? "disabled" : ""}>
                  ${modal.shops.map(s => `<option value="${s.id}" ${s.id === shop?.id ? "selected" : ""}>${esc(s.name)}（${s.login_status === "online" ? "在线" : "待登录"}）</option>`).join("")}
                </select>
                ${shop && shop.login_status !== "online" ? `<a class="mini-btn" href="/overview#publish" target="_blank" rel="noopener">去登录/粘贴Cookie ↗</a>` : ""}
              </div>
            </div>

            <div class="qp-row">
              <label>发货与运费</label>
              <div class="qp-control">
                <span class="qp-meta-chip">${esc(logiValid ? (logi.region || "已同步地址") : "物流待同步")}</span>
                ${logiValid ? `<select class="s-select" data-qp-field="freight" ${modal.busy ? "disabled" : ""}>
                  ${freightOptions(modal.modules, selectedFreight, savedShip.freight_type === "F")}
                </select>` : `<button type="button" class="mini-btn" data-qp="sync-modules" ${modal.busy ? "disabled" : ""}>立即同步本店物流与相册</button>`}
                ${logiValid && !selectedFreight && savedShip.freight_type !== "F" && availableFreights.length === 1
                  ? `<button type="button" class="mini-btn accent" data-qp="quick-freight" ${modal.busy ? "disabled" : ""}>选用「${esc(availableFreights[0].alias || availableFreights[0].name)}」</button>` : ""}
              </div>
            </div>

            <div class="qp-row">
              <label>私密相册</label>
              <div class="qp-control">
                ${albums.length ? `
                  <select class="s-select" data-qp-field="album" ${modal.busy ? "disabled" : ""}>
                    ${albumInvalid ? `<option value="" selected disabled>请选择「不公开」相册</option>` : ""}
                    ${!albumInvalid && !albums.some(a => a.name === albumName) ? `<option value="${esc(albumName)}" selected>${esc(albumName)}（当前）</option>` : ""}
                    ${albums.map(a => `<option value="${esc(a.name)}" ${a.name === albumName ? "selected" : ""} ${a.full ? "disabled" : ""}>${esc(a.name)}${a.used != null && a.capacity != null ? ` · 余 ${Math.max(0, a.capacity - a.used)}/${a.capacity}` : ""}${a.full ? " · 已满" : ""}</option>`).join("")}
                  </select>
                ` : `
                  <input type="text" class="s-input qp-album-input" data-qp-album-input placeholder="输入图片管家「不公开」相册名" value="${esc(albumInvalid ? "" : albumName)}" ${modal.busy ? "disabled" : ""}>
                  <button type="button" class="mini-btn" data-qp="save-album" ${modal.busy ? "disabled" : ""}>保存相册</button>
                `}
                ${albumInvalid ? `<span class="qp-warn-txt">新版发品不能用默认相册</span>` : `<span class="qp-ok-txt">已就绪</span>`}
              </div>
            </div>
          </div>

          ${blockers.length ? `
            <div class="qp-blockers">
              <div class="qp-blockers-head" style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
                <span>当前有 ${blockers.length} 项待补齐（补齐后即可提交）</span>
                ${blockers.some(b => /属性|材质|工艺|风格|造型|颜色|必填/.test(String(b))) && product.category_id
                  ? `<button type="button" class="mini-btn accent" data-qp="ai-attrs" ${modal.busy ? "disabled" : ""}>AI 一键补齐属性</button>` : ""}
              </div>
              <ul>
                ${blockers.map(b => `
                  <li>
                    <span>${esc(b)}</span>
                    <button type="button" class="qp-jump" data-qp-jump="${esc(blockerTarget(b))}">去修改 →</button>
                  </li>
                `).join("")}
              </ul>
            </div>
          ` : `<div class="qp-ready-bar">本地预检全部通过 · 货号 ${esc(product.cargo_number || product.platform_id)} · ${product.gallery_image_urls?.length || 0} 张主图</div>`}

          ${sameVer && task ? `
            <div class="qp-receipt ${draftVerified || task.stage === "seller_verified" ? "is-ok" : task.status === "failed" || task.stage === "draft_mismatch" ? "is-err" : ""}">
              <div class="qp-receipt-head">
                <strong>当前版本任务回执 · ${esc(STAGE_LABEL[task.stage] || task.status)}</strong>
                <div class="qp-receipt-links">
                  ${draftLink ? `<a href="${esc(draftLink)}" target="_blank" rel="noopener">查看 1688 草稿 #${esc(task.draft_id)} ↗</a>` : task.draft_id ? `<span>草稿 #${esc(task.draft_id)}</span>` : ""}
                  ${offerLink && task.offer_id ? `<a href="${esc(offerLink)}" target="_blank" rel="noopener">查看 1688 商品 #${esc(task.offer_id)} ↗</a>` : ""}
                </div>
              </div>
              ${task.error_message ? `<div class="qp-receipt-err">${esc(task.error_message)}</div>` : ""}
              ${task.draft_check?.missing?.length ? `<div class="qp-receipt-err">草稿缺项：${esc(task.draft_check.missing.join("、"))}</div>` : ""}
              ${task.draft_check?.differences?.length ? `<div class="qp-receipt-err">草稿差异：${esc(task.draft_check.differences.map(d => `${d.field} (期望 ${d.expected} / 实际 ${d.actual})`).join("；"))}</div>` : ""}
              ${task.status === "submitted" && task.batch_id ? `<div class="qp-receipt-actions"><button type="button" class="mini-btn" data-qp="reconcile" ${modal.busy ? "disabled" : ""}>同步核实在售状态</button></div>` : ""}
            </div>
          ` : ""}

          ${draftVerified && !alreadyLive ? `
            <label class="qp-confirm-box">
              <input type="checkbox" data-qp-field="confirm" ${modal.confirmed ? "checked" : ""} ${modal.busy ? "disabled" : ""}>
              <span>我已核对 <b>${esc(shop.name)}</b>、版本 v${product.version}、SKU 价格（${esc(skuInfo.priceText)}）与总库存（${skuInfo.stock}），确认正式上架到 1688。</span>
            </label>
          ` : modal.intent === "live" && !alreadyLive ? `
            <div class="qp-note-box">1688 正式上架前需先完成第 1 步「存草稿并核验一致」，核验通过后即可在此处一键审批上架，无需切页。</div>
          ` : ""}
        </div>

        <footer class="qp-foot">
          <button type="button" class="mini-btn" data-qp="close" ${modal.busy ? "disabled" : ""}>取消</button>
          <div class="qp-foot-right">
            ${!alreadyLive ? `<button type="button" class="mini-btn ${!draftVerified ? "accent" : ""}" data-qp="submit-draft" ${canSubmitDraft ? "" : "disabled"}>
              ${running ? "执行中…" : draftVerified ? "重新核验/另存草稿" : modal.intent === "live" ? "第 1 步：先存草稿并核验" : "保存并核验 1688 草稿"}
            </button>` : ""}
            ${draftVerified && !alreadyLive ? `<button type="button" class="pill-btn primary" data-qp="submit-live" ${canSubmitLive ? "" : "disabled"}>
              ${modal.busy ? "提交中…" : "审批并正式上架"}
            </button>` : ""}
          </div>
        </footer>
      </div>
    `;
  }

  async function runBusy(fn) {
    if (modal.busy) return;
    modal.busy = true;
    modal.errorText = "";
    renderDialog();
    try {
      await fn();
    } catch (err) {
      modal.errorText = err?.message || "操作失败，请稍后重试。";
    } finally {
      modal.busy = false;
      renderDialog();
    }
  }

  async function saveFreightSelection(freightId) {
    const product = state.workspace?.product;
    const info = modal.modules?.logistics;
    const saved = modal.modules?.product_shipping?.[productKey(product)] || {};
    if (!modal.shop || !product || !info) return;
    await api.post("/1688/save_listing_module", {
      kind: "product_freight",
      shop_id: modal.shop.id,
      product_platform_id: product.platform_id,
      product_version: product.version,
      expected_version: info.version,
      address_id: saved.address_id || null,
      previous_address: saved.address_id || null,
      previous_type: saved.freight_type || "T",
      freight_type: freightId ? "T" : (saved.freight_type || "T"),
      previous_id: saved.freight_id || null,
      freight_id: freightId || null
    });
    refreshLogistics?.();
    await loadModalState();
  }

  async function submitDraft() {
    const product = state.workspace?.product;
    if (!modal.shop || !product || !modal.preview) return;
    modal.statusText = "正在校验并上传商品图片到本机缓存…";
    renderDialog();
    await preparePublishAssets(api, state.profile, [{
      product_platform: product.platform,
      product_platform_id: product.platform_id,
      version: product.version
    }]);
    const choice = currentChoice(modal.modules, product);
    modal.statusText = "已入队，正在打开 1688 发品页保存草稿…";
    renderDialog();
    await api.post("/1688/publish/batch", {
      mode: "draft",
      request_key: `qpub-draft-${product.platform_id}-v${product.version}-${modal.shop.id}-${crypto.randomUUID().slice(0, 8)}`,
      items: [{
        product_platform: product.platform,
        product_platform_id: product.platform_id,
        product_name: product.product_name,
        version: product.version,
        cat_id: product.category_id || undefined,
        cargo_number: product.cargo_number || undefined,
        final_digest: modal.preview.final_digest,
        shop_ids: [modal.shop.id],
        ...(Object.keys(choice).length ? { listing_options: { [modal.shop.id]: choice } } : {})
      }]
    });
    modal.statusText = "草稿任务已启动，正在自动跟踪回执与核验进度…";
    await loadModalState({ keepError: true });
    showToast("1688 草稿已提交，正在核验回执", "ok");
  }

  async function submitLive() {
    const product = state.workspace?.product;
    const task = modal.task;
    if (!modal.shop || !product || !task || !modal.preview) return;
    if (task.approval !== "approved") {
      modal.statusText = "正在记录当前版本上架审批…";
      renderDialog();
      await api.post("/1688/review_listing", {
        shop_id: modal.shop.id,
        request_key: `qpub-approve-${task.task_id}-${crypto.randomUUID().slice(0, 8)}`,
        rows: [{
          task_id: task.task_id,
          final_digest: modal.preview.final_digest,
          decision: "approved"
        }]
      });
    }
    const choice = currentChoice(modal.modules, product);
    modal.statusText = "正在重开已核验草稿并正式提交上架…";
    renderDialog();
    await api.post("/1688/publish/batch", {
      mode: "live",
      confirm: true,
      request_key: `qpub-live-${product.platform_id}-v${product.version}-${modal.shop.id}-${crypto.randomUUID().slice(0, 8)}`,
      items: [{
        product_platform: product.platform,
        product_platform_id: product.platform_id,
        product_name: product.product_name,
        version: product.version,
        cat_id: product.category_id || undefined,
        cargo_number: product.cargo_number || undefined,
        final_digest: modal.preview.final_digest,
        shop_ids: [modal.shop.id],
        ...(Object.keys(choice).length ? { listing_options: { [modal.shop.id]: choice } } : {})
      }]
    });
    modal.confirmed = false;
    modal.statusText = "正式上架任务已提交，正在等待平台回执…";
    await loadModalState({ keepError: true });
    showToast("已提交 1688 正式上架", "ok");
  }

  async function open(intent = "draft") {
    if (!state.workspace?.product) return;
    if (state.dirty) {
      const ok = await saveBeforePublish?.();
      if (!ok) return;
    }
    modal.intent = intent;
    modal.loaded = false;
    modal.confirmed = false;
    modal.statusText = "";
    modal.errorText = "";
    modal.shop = currentShopFromShared();
    if (!dialogRoot.open) dialogRoot.showModal();
    await runBusy(() => loadModalState());
  }

  function close() {
    if (modal.busy) return;
    stopPoll();
    if (dialogRoot.open) dialogRoot.close();
  }

  barRoot.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-qpub]");
    if (!btn || btn.disabled) return;
    open(btn.dataset.qpub);
  });

  dialogRoot.addEventListener("cancel", (e) => {
    if (modal.busy) e.preventDefault();
    else stopPoll();
  });

  dialogRoot.addEventListener("change", (e) => {
    const field = e.target.dataset.qpField;
    if (!field) return;
    if (field === "confirm") {
      modal.confirmed = Boolean(e.target.checked);
      renderDialog();
    } else if (field === "shop") {
      const nextId = Number(e.target.value);
      modal.shop = modal.shops.find(s => s.id === nextId) || null;
      modal.confirmed = false;
      if (modal.shop) shared.select(modal.shop.id);
      runBusy(async () => {
        refreshLogistics?.();
        await loadModalState();
      });
    } else if (field === "freight") {
      runBusy(() => saveFreightSelection(e.target.value));
    } else if (field === "album") {
      const val = String(e.target.value || "").trim();
      if (!val || !modal.shop) return;
      runBusy(async () => {
        await api.patch(`/1688/shops/${modal.shop.id}/config`, { album_name: val });
        refreshLogistics?.();
        await loadModalState();
        showToast("已保存不公开相册", "ok");
      });
    }
  });

  dialogRoot.addEventListener("click", (e) => {
    const jump = e.target.closest("[data-qp-jump]");
    if (jump) {
      close();
      const target = document.querySelector(jump.dataset.qpJump);
      target?.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    const btn = e.target.closest("[data-qp]");
    if (!btn || btn.disabled) return;
    const act = btn.dataset.qp;
    if (act === "close") return close();
    if (act === "refresh") return runBusy(() => loadModalState());
    if (act === "sync-modules" && modal.shop) {
      const cat = state.workspace?.product?.category_id || modal.shop.publish_config?.default_cat_id;
      if (!cat) {
        modal.errorText = "请先在商品顶部选择类目后再同步。";
        renderDialog();
        return;
      }
      return runBusy(async () => {
        modal.statusText = "正在同步店铺发货地址、运费模板与不公开相册…";
        renderDialog();
        await api.post("/1688/sync_listing_modules", { shop_id: modal.shop.id, cat_id: String(cat) });
        refreshLogistics?.();
        await loadModalState();
        showToast("已同步本店物流与相册", "ok");
      });
    }
    if (act === "quick-freight") {
      const logi = modal.modules?.logistics;
      const avail = (logi?.freight || []).filter(f => (f.mode || "T") === "T" && f.enabled && !f.removed);
      if (avail.length === 1) return runBusy(() => saveFreightSelection(avail[0].id));
    }
    if (act === "save-album" && modal.shop) {
      const input = dialogRoot.querySelector("[data-qp-album-input]");
      const val = String(input?.value || "").trim();
      if (!val || val === "默认相册") {
        modal.errorText = "请输入图片管家「不公开」分组下的有效相册名称（不能填默认相册）。";
        renderDialog();
        return;
      }
      return runBusy(async () => {
        await api.patch(`/1688/shops/${modal.shop.id}/config`, { album_name: val });
        refreshLogistics?.();
        await loadModalState();
        showToast("已保存不公开相册", "ok");
      });
    }
    if (act === "ai-attrs" && modal.shop) {
      const product = state.workspace?.product;
      if (!product) return;
      return runBusy(async () => {
        modal.statusText = "正在调用 AI 识图 + DeepSeek 自动补齐 1688 必填属性…";
        renderDialog();
        const res = await api.post("/1688/auto_fill_attributes", {
          platform: product.platform,
          platform_id: product.platform_id,
          cat_id: product.category_id || modal.shop.publish_config?.default_cat_id || undefined,
          shop_id: modal.shop.id,
          apply: true
        });
        if (reloadProduct) await reloadProduct(product.platform, product.platform_id);
        await loadModalState();
        showToast(res?.filled_count ? `AI 已自动补齐 ${res.filled_count} 项属性并重新预检` : "AI 分析完成，请核对剩余缺项", "ok");
      });
    }
    if (act === "submit-draft") return runBusy(submitDraft);
    if (act === "submit-live") return runBusy(submitLive);
    if (act === "reconcile" && modal.task?.batch_id) {
      return runBusy(async () => {
        modal.statusText = "正在同步卖家列表核实在售状态…";
        renderDialog();
        await api.post(`/1688/publish-batches/${encodeURIComponent(modal.task.batch_id)}/reconcile`, { shop_id: modal.shop.id });
        await loadModalState();
        showToast("已完成只读回查", "ok");
      });
    }
  });

  return { refreshBar, open, close };
}
