import { esc, toast } from "./store.js";
import { getBlob, safeUrl } from "./assets.js";

let items = [];
let currentIndex = 0;
let compareEnabled = false;
let comparePct = 50;

function downloadBlobFile(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function downloadCanvasImage(url, title = "画布成图") {
  try {
    const blob = await getBlob(url);
    if (!blob) throw new Error("无法读取该图片数据。");
    const ext = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" }[blob.type] || "png";
    const safeName = String(title || "画布成图").replace(/[\\/:*?"<>|]+/g, "-").slice(0, 48);
    downloadBlobFile(blob, `${safeName}.${ext}`);
  } catch (error) {
    toast(error.message || "下载失败", "err");
  }
}

function renderLightbox() {
  const modal = document.getElementById("lightboxModal");
  const body = document.getElementById("lightboxBody");
  if (!modal || !body || !items.length) return;
  const item = items[currentIndex] || items[0];
  const hasCompare = Boolean(item.compareUrl);
  const showingCompare = hasCompare && compareEnabled;

  body.innerHTML = `
    <div class="fc-lb-stage" id="lbStage">
      <img src="${safeUrl(item.url)}" alt="${esc(item.title)}" referrerpolicy="no-referrer">
      ${showingCompare ? `
        <div class="fc-lb-compare-clip" id="lbClip" style="clip-path:inset(0 ${100 - comparePct}% 0 0);">
          <img src="${safeUrl(item.compareUrl)}" alt="原图" referrerpolicy="no-referrer">
        </div>
        <div class="fc-lb-divider" id="lbDivider" style="left:${comparePct}%;">
          <div class="fc-lb-handle">⇆</div>
        </div>
      ` : ""}
    </div>
    <div class="fc-lb-bar">
      <span style="font-weight:650;font-size:12.5px;max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(item.title)}</span>
      ${items.length > 1 ? `
        <button class="fc-lb-btn" data-lb-step="-1" type="button">← 上一张</button>
        <span style="font-size:11.5px;opacity:.75;">${currentIndex + 1} / ${items.length}</span>
        <button class="fc-lb-btn" data-lb-step="1" type="button">下一张 →</button>
      ` : ""}
      ${hasCompare ? `<button class="fc-lb-btn ${showingCompare ? "primary" : ""}" data-lb-compare type="button">${showingCompare ? "退出对比" : "原图对比"}</button>` : ""}
      <button class="fc-lb-btn primary" data-lb-download type="button">⬇ 下载高清图</button>
      <button class="fc-lb-btn" data-lb-close type="button">关闭</button>
    </div>
  `;

  body.querySelector("[data-lb-close]")?.addEventListener("click", closeLightbox);
  body.querySelector("[data-lb-download]")?.addEventListener("click", () => downloadCanvasImage(item.url, item.title));
  body.querySelector("[data-lb-compare]")?.addEventListener("click", () => {
    compareEnabled = !compareEnabled;
    renderLightbox();
  });
  body.querySelectorAll("[data-lb-step]").forEach(btn => {
    btn.addEventListener("click", () => stepLightbox(Number(btn.dataset.lbStep)));
  });

  const divider = body.querySelector("#lbDivider");
  const stage = body.querySelector("#lbStage");
  if (divider && stage) {
    divider.addEventListener("mousedown", ev => {
      ev.preventDefault();
      const move = e => {
        const rect = stage.getBoundingClientRect();
        comparePct = Math.max(2, Math.min(98, ((e.clientX - rect.left) / Math.max(1, rect.width)) * 100));
        divider.style.left = `${comparePct}%`;
        const clip = body.querySelector("#lbClip");
        if (clip) clip.style.clipPath = `inset(0 ${100 - comparePct}% 0 0)`;
      };
      const up = () => {
        window.removeEventListener("mousemove", move);
        window.removeEventListener("mouseup", up);
      };
      window.addEventListener("mousemove", move);
      window.addEventListener("mouseup", up);
    });
  }
}

export function openLightbox(list, index = 0) {
  items = Array.isArray(list) ? list.filter(x => x && x.url) : [];
  if (!items.length) return;
  currentIndex = Math.max(0, Math.min(items.length - 1, Number(index || 0)));
  compareEnabled = false;
  comparePct = 50;
  const modal = document.getElementById("lightboxModal");
  if (modal) modal.hidden = false;
  renderLightbox();
}

export function stepLightbox(delta) {
  if (items.length <= 1) return;
  currentIndex = (currentIndex + delta + items.length) % items.length;
  compareEnabled = false;
  renderLightbox();
}

export function closeLightbox() {
  const modal = document.getElementById("lightboxModal");
  if (modal) modal.hidden = true;
}

export function isLightboxOpen() {
  const modal = document.getElementById("lightboxModal");
  return Boolean(modal && !modal.hidden);
}
