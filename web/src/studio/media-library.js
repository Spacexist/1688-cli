import { esc } from "../shared-app/bootstrap.js";
import { findLineage, stripQuery } from "./state.js";

function unique(items) {
  const seen = new Set();
  return items.filter(({url}) => {
    const key = stripQuery(url);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// A review may contain many more scenes than the listing has cover photos.
// Keep its order independent from the editable gallery and from SKU positions.
export function reviewScenes(workspace) {
  const entries = Object.values(workspace?.pipeline?.media_lineage || {});
  const scenes = entries.filter(item => item.result_url && !item.composed && (item.reference_url ||
      (item.original_url && stripQuery(item.original_url) !== stripQuery(item.result_url))));
  return unique(scenes.map((item, i) => ({
    url: item.result_url,
    title: item.versions?.find(v => stripQuery(v.url) === stripQuery(item.result_url))?.label || `成图 ${i + 1}`
  })));
}

export function stageUrls(state) {
  return state.mediaMode === "review" ? state.scenes.map(item => item.url) : state.draft.gallery_image_urls;
}

export function libraryGroups(state) {
  const { draft, workspace, scenes } = state;
  const items = (urls, label) => urls.map((url, i) => ({url, title: `${label} ${i + 1}`}));
  const product = unique([
    ...items(draft.gallery_image_urls, "主图"),
    ...draft.sku.flatMap(row => unique([row.sku_image_url, ...(row.sku_image_urls || [])]
      .map(url => ({url, title: row.SubSku1 || row.sku_id || "规格图"})))),
    ...items(draft.detail_image_urls, "详情图")
  ]);
  const sources = [...scenes, ...product].map(({url}) => findLineage(workspace, url)).filter(Boolean);
  const templates = product.filter(item => findLineage(workspace, item.url)?.composed);
  return [
    ["套版成品", templates],
    ["商品用图", product.filter(item => !templates.includes(item))],
    ["场景成图", scenes],
    ["商品原图", unique(items(sources.map(s => s.original_url), "原图"))],
    ["场景参考", unique(items(sources.map(s => s.reference_url), "参考图"))]
  ].filter(([, group]) => group.length);
}

export function renderMediaMode(state) {
  const library = state.mediaMode === "library";
  const shelf = document.getElementById("mediaLibrary");
  for (const button of document.querySelectorAll("[data-media-mode]")) {
    button.setAttribute("aria-pressed", String(button.dataset.mediaMode === state.mediaMode));
  }
  shelf.hidden = !library;
  for (const id of ["sec-images","sec-sku","sec-detail","sec-listing"]) {
    document.getElementById(id).hidden = library;
  }
  if (!library) return shelf.replaceChildren();
  const groups = libraryGroups(state);
  shelf.innerHTML = `<section class="section-card">
    <div class="sec-head"><div class="sec-title">图片套版 <span class="badge neutral">0 积分</span></div>
    <button type="button" class="mini-btn accent" data-media-tool="compose">预览套版</button></div>
    <div class="media-hint">按规格图制作主图、SKU 图和详情图。单规格也可以使用首张主图。</div>
    </section>` + groups.map(([name, group], g) => `
    <section class="section-card">
      <div class="sec-title">${name} <span class="badge neutral">${group.length}</span></div>
      <div class="media-shelf">${group.map(({url,title},i) => `
        <button type="button" data-media-group="${g}" data-media-index="${i}" title="${esc(title)} · 放大查看">
          <img loading="lazy" src="${esc(url)}" alt=""><span>${esc(title)}</span>
        </button>`).join("")}
      </div>
    </section>`).join("");
}
