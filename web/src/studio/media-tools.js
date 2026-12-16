import { esc } from "../shared-app/bootstrap.js";
import { stripQuery } from "./state.js";

// All writes use the selected version. The preview never alters the draft.
export function installMediaTools({state, api, canNavigate, openModal, closeModal, onSaved}) {
  const $ = id => document.getElementById(id);
  const roles = ["商品原图", "场景参考图", "当前成图"];
  let busy = false;

  async function open(tool) {
    if (busy || !state.workspace || !await canNavigate()) return;
    const ws = state.workspace;
    const { platform, platform_id, version, gallery_image_urls = [] } = ws.product;
    const attach = tool === "attach";
    const options = ws.pipeline?.compose_options || {};
    const series = options.series || ws.product.cargo_number || ws.product.product_name || "";
    const form = attach ? `
      <label class="field-block">对照组名称<input class="s-input" id="sceneName" maxlength="60" placeholder="款式 · 场景"></label>
      ${roles.map((role,i) => `<label class="field-block">${role}<input class="s-input" id="sceneFile${i}" type="file" accept="image/jpeg,image/png,image/webp" required></label>`).join("")}
      <p class="media-hint">只上传已有图片，每张不超过 12 MB。成图将加入主图，原图和参考图用于对照。</p>` : `
      <label class="field-block">系列名<input class="s-input" id="composeSeries" maxlength="8" value="${esc(String(series).slice(0,8))}" required></label>
      <label class="field-block">图片比例（25%–100%）<input class="s-input" id="composeFrame" type="number" min="25" max="100" value="${Math.round((options.frame || 1) * 100)}" required></label>
      <label><input type="checkbox" id="composeRing" ${options.dimension_ring ? "checked" : ""}> 显示尺寸标注</label>
      <div id="composePreview" class="media-preview"></div>`;
    openModal(attach ? "添加对照图" : "图片套版", `<form id="mediaForm">${form}
      <output id="mediaResult" role="status"></output></form>`, {
      sub: attach ? "保存到当前商品 · 不发起生图" : "预览后确认保存到商品 · 0 积分",
      footHtml: `<button type="button" class="pill-btn" id="mediaCancel">取消</button>
        <button type="submit" form="mediaForm" class="pill-btn primary" id="mediaSubmit">${attach ? "上传并保存" : "生成预览"}</button>`
    });
    const submit = $("mediaSubmit"), formEl = $("mediaForm"), output = $("mediaResult");
    let preview = null;
    $("mediaCancel").onclick = closeModal;
    formEl.oninput = () => {
      output.textContent = "";
      if (!attach) {
        preview = null;
        $("composePreview").replaceChildren();
        submit.textContent = "生成预览";
      }
    };
    formEl.onsubmit = async event => {
      event.preventDefault();
      if (busy) return;
      if (ws !== state.workspace || state.dirty || state.saving) {
        output.textContent = "商品已变化，请关闭窗口并重新核对。";
        return;
      }
      busy = state.saving = true;
      $("stModal").setAttribute("aria-busy", "true");
      formEl.inert = true;
      submit.disabled = $("mediaCancel").disabled = $("btnModalClose").disabled = true;
      output.textContent = attach ? "正在上传…" : preview ? "正在保存…" : "正在套版…";
      let saved;
      try {
        if (attach) {
          const files = roles.map((_, i) => $("sceneFile" + i).files[0]);
          if (files.some(file => !file?.size || file.size > 12 * 1024 * 1024)) throw Error("请为每个位置选择不超过 12 MB 的图片。");
          const urls = [];
          for (const file of files) urls.push((await api.uploadAsset(file)).image_url);
          const [original_url, reference_url, result_url] = urls;
          const exists = gallery_image_urls.some(u => stripQuery(u) === stripQuery(result_url));
          if (state.scenes.some(item => stripQuery(item.url) === stripQuery(result_url))) throw Error("该成图已有对照记录，请选择其他成图。");
          const label = $("sceneName").value.trim() || `成图 ${state.scenes.length + 1}`;
          saved = await api.attachScene(platform, platform_id, {
            version, gallery_image_urls: exists ? gallery_image_urls : [...gallery_image_urls, result_url],
            lineage: [{original_url, reference_url, result_url, label}], summary:"已添加一组对照图"
          });
        } else {
          const params = preview || {version, series:$("composeSeries").value.trim(),
            frame:Number($("composeFrame").value) / 100, dimension_ring:$("composeRing").checked};
          const response = await api.composeProduct(platform, platform_id, {...params, apply:Boolean(preview)});
          if (!preview) {
            const result = response.compose_result;
            $("composePreview").innerHTML = Array.from({length:result.sku_count},(_,i) =>
              `<img alt="主图 ${i+1}" src="${esc(result.gallery_image_urls[i])}"><img alt="详情图 ${i+1}" src="${esc(result.detail_image_urls[i])}">`).join("");
            output.textContent = `预览主图与详情图，共 ${result.sku_count} 组。保存将更新主图、规格图和详情图。`;
            preview = params;
            submit.textContent = "确认套版并保存";
            return;
          }
          saved = response;
        }
      } catch (err) {
        output.textContent = err.message || "操作失败，请核对商品版本。";
      } finally {
        busy = state.saving = false;
        $("stModal").removeAttribute("aria-busy");
        formEl.inert = false;
        submit.disabled = $("mediaCancel").disabled = $("btnModalClose").disabled = false;
      }
      if (saved) {
        closeModal();
        onSaved(saved, attach);
      }
    };
  }
  $("stWorkspace").addEventListener("click", e => {
    const button = e.target.closest("[data-media-tool]");
    if (button) open(button.dataset.mediaTool);
  });
}
