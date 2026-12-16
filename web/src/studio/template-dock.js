/** Right Dock: Cover/SKU Template Studio (real cover-templates + custom transparent PNG upload) & per-image rework chips. */
import { esc } from "../shared-app/bootstrap.js";
import { stageUrls } from "./media-library.js";

const ISSUE_TAGS = [
  "主体变形/少配件",
  "场景杂物干扰",
  "光影发假",
  "留白不够套版",
  "需换场景参考图"
];

function extractMaterialClaims(tpl) {
  const hay = `${tpl?.name || ""} ${tpl?.material || ""}`.toUpperCase();
  const claims = [];
  if (hay.includes("F136")) claims.push("F136");
  if (hay.includes("G23")) claims.push("G23");
  if (hay.includes("316L")) claims.push("316L");
  return claims;
}

function hasMaterialConflict(tpl, draft) {
  const claims = extractMaterialClaims(tpl);
  if (!claims.length || !draft) return "";
  const attrText = (draft.attributes_json || []).map(a => `${a.name || ""}:${a.value || ""}`).join(" ");
  const prodText = `${draft.product_name || ""} ${attrText}`.toUpperCase();
  if (!prodText.trim()) return "";
  const missing = claims.filter(c => !prodText.includes(c));
  if (missing.length && !prodText.includes("钛")) {
    return `模板含 ${missing.join("/")} 材质标示，当前商品资料未见对应材质`;
  }
  return "";
}

export function createTemplateDock({ api, state, showToast, renderStage, reloadProduct }) {
  const dock = {
    activeTab: "templates", // "templates" | "review"
    kind: "cover", // "cover" | "sku"
    shop: "全部",
    applying: false,
    uploading: false
  };

  const byId = id => document.getElementById(id);

  function catalog() {
    return state.workspace?.cover_catalog || { main_templates: [], sku_templates: [] };
  }

  function currentTemplates() {
    const c = catalog();
    return dock.kind === "sku" ? (c.sku_templates || []) : (c.main_templates || []);
  }

  function setTab(tab) {
    dock.activeTab = tab === "review" ? "review" : "templates";
    const tplPane = byId("stDockTemplates");
    const revPane = byId("stDockReview");
    if (tplPane) tplPane.hidden = dock.activeTab !== "templates";
    if (revPane) revPane.hidden = dock.activeTab !== "review";
    document.querySelectorAll("[data-dock-tab]").forEach(btn => {
      const on = btn.dataset.dockTab === dock.activeTab;
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-selected", String(on));
    });
  }

  function renderIssueChips() {
    const host = byId("stIssueChips");
    if (!host) return;
    host.innerHTML = ISSUE_TAGS.map(tag =>
      `<button type="button" class="issue-chip" data-issue-tag="${esc(tag)}">+ ${esc(tag)}</button>`
    ).join("");
  }

  function renderTemplates() {
    const host = byId("stDockTemplates");
    if (!host) return;
    if (!state.workspace || !state.draft) {
      host.innerHTML = "";
      return;
    }
    const list = currentTemplates();
    const shops = ["全部", ...Array.from(new Set(list.map(t => t.shop).filter(Boolean)))];
    if (!shops.includes(dock.shop)) dock.shop = "全部";
    const visible = dock.shop === "全部" ? list : list.filter(t => t.shop === dock.shop);
    const activeTpl = state.previewTemplate || null;
    const conflict = activeTpl ? hasMaterialConflict(activeTpl, state.draft) : "";

    host.innerHTML = `
      <div class="tpl-toolbar">
        <div class="tpl-seg" role="group" aria-label="模板类型">
          <button type="button" class="${dock.kind === "cover" ? "active" : ""}" data-tpl-kind="cover">主图模板</button>
          <button type="button" class="${dock.kind === "sku" ? "active" : ""}" data-tpl-kind="sku">SKU 模板</button>
        </div>
        <button type="button" class="mini-btn" data-tpl-upload>+ 上传 PNG</button>
      </div>

      ${shops.length > 1 ? `<div class="tpl-shops">
        ${shops.map(s => `<button type="button" class="tpl-shop-chip ${dock.shop === s ? "active" : ""}" data-tpl-shop="${esc(s)}">${esc(s)}</button>`).join("")}
      </div>` : ""}

      ${conflict ? `<div class="tpl-warn" role="alert">${esc(conflict)}</div>` : ""}

      <div class="tpl-grid">
        ${visible.length ? visible.map(t => {
          const on = activeTpl && activeTpl.id === t.id;
          const thumb = t.example || t.blank || "";
          return `<button type="button" class="tpl-card ${on ? "active" : ""}" data-tpl-pick="${esc(t.id)}" title="${esc(t.name)}">
            <span class="tpl-thumb">${thumb ? `<img src="${esc(thumb)}" alt="" loading="lazy">` : ""}</span>
            <span class="tpl-name">${esc(t.name)}</span>
            ${t.custom ? `<span class="tpl-del" data-tpl-del="${esc(t.id)}" title="删除自定义模板">×</span>` : ""}
          </button>`;
        }).join("") : `<div class="tpl-empty">暂无可用模板，点击右上角「+ 上传 PNG」添加透明套框</div>`}
      </div>

      ${activeTpl ? `<div class="tpl-apply-bar">
        <div class="tpl-active-meta">
          <strong>${esc(activeTpl.name)}</strong>
          <span>${esc(activeTpl.shop || "自定义")}</span>
        </div>
        <div class="tpl-apply-actions">
          <button type="button" class="mini-btn" data-tpl-clear>取消预览</button>
          <button type="button" class="mini-btn accent" data-tpl-apply ${dock.applying ? "disabled" : ""}>${dock.applying ? "套版中…" : "应用到当前图位"}</button>
        </div>
      </div>` : ""}
    `;
  }

  function openUploadModal() {
    const modal = byId("stModal");
    if (!modal) return;
    byId("stModalTitle").textContent = "上传透明 PNG 套图模板";
    byId("stModalSub").textContent = "上传后自动叠加预览，无需配置坐标";
    byId("stModalBody").innerHTML = `
      <div class="tpl-form">
        <label class="field-block"><span>模板名称</span><input id="tplUpName" type="text" maxlength="60" placeholder="如：恒光夏季主图框"></label>
        <div class="tpl-form-row">
          <label class="field-block"><span>类型</span>
            <select id="tplUpKind"><option value="cover">主图模板</option><option value="sku">SKU 模板</option></select>
          </label>
          <label class="field-block"><span>适用店铺</span><input id="tplUpShop" type="text" maxlength="30" value="自定义" placeholder="店铺名"></label>
        </div>
        <label class="field-block"><span>透明底 PNG 文件</span><input id="tplUpFile" type="file" accept="image/png"></label>
      </div>
    `;
    byId("stModalFoot").innerHTML = `
      <button type="button" class="pill-btn" data-close-tpl-modal>取消</button>
      <button type="button" class="pill-btn primary" id="btnTplUpSubmit">保存模板</button>
    `;
    modal.classList.add("open");
    byId("stModalFoot").querySelector("[data-close-tpl-modal]").onclick = () => modal.classList.remove("open");
    byId("btnTplUpSubmit").onclick = async () => {
      if (dock.uploading) return;
      const name = String(byId("tplUpName")?.value || "").trim();
      const kind = byId("tplUpKind")?.value === "sku" ? "sku" : "cover";
      const shop = String(byId("tplUpShop")?.value || "").trim() || "自定义";
      const file = byId("tplUpFile")?.files?.[0];
      if (!name) return showToast("请输入模板名称", "warn");
      if (!file) return showToast("请选择透明 PNG 文件", "warn");
      dock.uploading = true;
      byId("btnTplUpSubmit").disabled = true;
      try {
        const asset = await api.uploadAsset(file);
        const saved = await api.saveCustomCoverTemplate({
          kind,
          platform: "1688",
          shop,
          material: "自定义",
          name,
          blank: asset.image_url,
          example: asset.image_url,
          photoFraction: 1,
          photoLayout: { fit: "cover", overlay: true }
        });
        const tpl = saved?.template;
        if (tpl && state.workspace) {
          state.workspace.cover_catalog = state.workspace.cover_catalog || { main_templates: [], sku_templates: [] };
          const key = kind === "sku" ? "sku_templates" : "main_templates";
          state.workspace.cover_catalog[key] = [tpl, ...(state.workspace.cover_catalog[key] || [])];
          dock.kind = kind;
          dock.shop = "全部";
          state.previewTemplate = tpl;
          renderTemplates();
          renderStage();
        }
        modal.classList.remove("open");
        showToast("已保存自定义模板", "ok");
      } catch (err) {
        showToast(err.message || "上传模板失败", "err");
      } finally {
        dock.uploading = false;
        const btn = byId("btnTplUpSubmit");
        if (btn) btn.disabled = false;
      }
    };
  }

  async function applyTemplate() {
    const tpl = state.previewTemplate;
    const prod = state.workspace?.product;
    if (!tpl || !prod || dock.applying) return;
    if (state.dirty) return showToast("请先保存当前商品改动，再执行套版", "warn");
    const gallery = stageUrls(state);
    const activeUrl = gallery[state.stageIndex];
    if (!activeUrl) return showToast("当前图位暂无图片可套版", "warn");
    dock.applying = true;
    renderTemplates();
    try {
      const target = dock.kind === "sku" && state.draft?.sku?.[0]?.sku_id
        ? { kind: "sku", sku_id: state.draft.sku[0].sku_id }
        : { kind: "gallery", index: state.stageIndex };
      const reqBase = `studio-tpl-${prod.platform_id}-${Date.now()}`;
      const composed = await api.composeCover({
        platform: prod.platform,
        platform_id: prod.platform_id,
        version: prod.version,
        target,
        source: { image_url: activeUrl },
        template_id: tpl.id,
        request_key: reqBase + "-c"
      });
      const candId = composed?.candidates?.[0]?.candidate_id;
      if (!candId) throw new Error("套版未生成可用成图");
      await api.adoptCover({
        candidate_id: candId,
        version: prod.version,
        request_key: reqBase + "-a"
      });
      state.previewTemplate = null;
      await reloadProduct(prod.platform, prod.platform_id);
      showToast("套版已应用到当前图位（0 积分）", "ok");
    } catch (err) {
      showToast(err.message || "套版失败", "err");
    } finally {
      dock.applying = false;
      renderTemplates();
    }
  }

  function bind() {
    document.addEventListener("click", async e => {
      const tabBtn = e.target.closest("[data-dock-tab]");
      if (tabBtn) { setTab(tabBtn.dataset.dockTab); return; }

      const kindBtn = e.target.closest("[data-tpl-kind]");
      if (kindBtn) { dock.kind = kindBtn.dataset.tplKind; dock.shop = "全部"; renderTemplates(); return; }

      const shopBtn = e.target.closest("[data-tpl-shop]");
      if (shopBtn) { dock.shop = shopBtn.dataset.tplShop; renderTemplates(); return; }

      const delBtn = e.target.closest("[data-tpl-del]");
      if (delBtn) {
        e.stopPropagation();
        const id = delBtn.dataset.tplDel;
        try {
          await api.deleteCustomCoverTemplate(id);
          const c = state.workspace?.cover_catalog;
          if (c) {
            c.main_templates = (c.main_templates || []).filter(x => x.id !== id);
            c.sku_templates = (c.sku_templates || []).filter(x => x.id !== id);
          }
          if (state.previewTemplate?.id === id) { state.previewTemplate = null; renderStage(); }
          renderTemplates();
          showToast("已删除自定义模板", "ok");
        } catch (err) { showToast(err.message || "删除失败", "err"); }
        return;
      }

      const pickBtn = e.target.closest("[data-tpl-pick]");
      if (pickBtn) {
        const id = pickBtn.dataset.tplPick;
        const found = currentTemplates().find(t => t.id === id) || null;
        state.previewTemplate = state.previewTemplate?.id === id ? null : found;
        renderTemplates();
        renderStage();
        return;
      }

      if (e.target.closest("[data-tpl-clear]")) {
        state.previewTemplate = null;
        renderTemplates();
        renderStage();
        return;
      }

      if (e.target.closest("[data-tpl-upload]")) { openUploadModal(); return; }
      if (e.target.closest("[data-tpl-apply]")) { await applyTemplate(); return; }

      const issueBtn = e.target.closest("[data-issue-tag]");
      if (issueBtn) {
        const tag = issueBtn.dataset.issueTag;
        const ta = byId("stNoteText");
        if (!ta) return;
        const prefix = `[主图 #${(state.stageIndex || 0) + 1}] `;
        const line = prefix + tag;
        ta.value = ta.value.trim() ? `${ta.value.trim()}\n${line}` : line;
        ta.dispatchEvent(new Event("input", { bubbles: true }));
        ta.focus();
      }
    });
    renderIssueChips();
    setTab("templates");
  }

  return {
    bind,
    setTab,
    render() {
      renderTemplates();
      renderIssueChips();
    }
  };
}
