import { esc, store, toast, uid } from "./store.js";
import { getBlob, safeUrl, saveBlob } from "./assets.js";

const COLORS = [
  { label: "荧光黄", val: "rgba(255,224,51,0.58)", hex: "#ffe033" },
  { label: "荧光红", val: "rgba(248,113,113,0.65)", hex: "#f87171" },
  { label: "荧光绿", val: "rgba(52,211,153,0.60)", hex: "#34d399" }
];
const RATIOS = [
  ["", "原图比例"],
  ["1:1", "1:1"],
  ["3:4", "3:4"],
  ["4:3", "4:3"],
  ["9:16", "9:16"],
  ["16:9", "16:9"]
];
const CLOSE_X_SVG = '<svg class="ico ico-xs" viewBox="0 0 24 24"><path d="M18 6 6 18M6 6l12 12"/></svg>';

let session = null;

function tracePolyline(ctx, pts) {
  if (!pts || !pts.length) return;
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  if (pts.length === 1) ctx.lineTo(pts[0][0] + 0.01, pts[0][1]);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
  ctx.stroke();
}

function drawStrokesOnCtx(ctx, strokes, isErase) {
  for (const st of strokes) {
    ctx.save();
    const sz = Math.max(4, Number(st.size || 24));
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    if (st.tool === "eraser" || st.tool === "restore") {
      ctx.globalCompositeOperation = "destination-out";
      ctx.strokeStyle = "#000";
      ctx.lineWidth = sz;
      tracePolyline(ctx, st.pts);
    } else if (isErase) {
      ctx.strokeStyle = "rgba(239, 68, 68, 0.56)";
      ctx.lineWidth = sz;
      tracePolyline(ctx, st.pts);
    } else if (st.tool === "rect") {
      ctx.strokeStyle = st.color;
      ctx.fillStyle = st.color;
      ctx.lineWidth = 3;
      ctx.strokeRect(st.x0, st.y0, st.x1 - st.x0, st.y1 - st.y0);
      ctx.globalAlpha = 0.25;
      ctx.fillRect(st.x0, st.y0, st.x1 - st.x0, st.y1 - st.y0);
    } else if (st.tool === "circle") {
      ctx.strokeStyle = st.color;
      ctx.fillStyle = st.color;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.ellipse((st.x0 + st.x1) / 2, (st.y0 + st.y1) / 2, Math.max(2, Math.abs(st.x1 - st.x0) / 2), Math.max(2, Math.abs(st.y1 - st.y0) / 2), 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.globalAlpha = 0.25;
      ctx.fill();
    } else {
      ctx.strokeStyle = st.color;
      ctx.lineWidth = st.tool === "highlighter" ? sz : Math.max(3, Math.round(sz * 0.45));
      tracePolyline(ctx, st.pts);
    }
    ctx.restore();
  }
}

function redrawOverlayCanvas() {
  if (!session) return;
  const cvs = document.getElementById("drDrawCanvas");
  if (!cvs) return;
  const ctx = cvs.getContext("2d");
  ctx.clearRect(0, 0, cvs.width, cvs.height);
  if (session.mode === "erase") {
    drawStrokesOnCtx(ctx, session.eraseStrokes, true);
  } else {
    if (session.strokes.length) drawStrokesOnCtx(ctx, session.strokes, false);
    if (session.eraseStrokes.length && session.mode !== "annotate") {
      drawStrokesOnCtx(ctx, session.eraseStrokes, true);
    }
  }
}

async function buildCompositeBlob(effectiveMode) {
  const blob = await getBlob(session.imageUrl);
  if (!blob) throw new Error("无法加载待精修原图。");
  const bmp = await createImageBitmap(blob);
  try {
    const w = bmp.width, h = bmp.height;
    if (effectiveMode === "resize" && session.ratio && session.resizeStrategy === "outpaint") {
      const [rw, rh] = session.ratio.split(":").map(Number);
      const targetRatio = rw / rh;
      const curRatio = w / h;
      let outW = w, outH = h;
      if (Math.abs(curRatio - targetRatio) < 0.06) {
        outW = Math.round(w / 0.78);
        outH = Math.round(h / 0.78);
      } else if (curRatio < targetRatio) {
        outW = Math.round(h * targetRatio);
      } else {
        outH = Math.round(w / targetRatio);
      }
      const scale = Math.min(1, 2048 / Math.max(outW, outH));
      const cw = Math.max(64, Math.round(outW * scale));
      const ch = Math.max(64, Math.round(outH * scale));
      const dw = Math.max(32, Math.round(w * scale));
      const dh = Math.max(32, Math.round(h * scale));
      const out = document.createElement("canvas");
      out.width = cw;
      out.height = ch;
      const ctx = out.getContext("2d");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, cw, ch);
      ctx.drawImage(bmp, Math.floor((cw - dw) / 2), Math.floor((ch - dh) / 2), dw, dh);
      return await new Promise(resolve => out.toBlob(resolve, "image/png"));
    }

    const hasStrokes = session.strokes.length > 0;
    const hasErase = session.eraseStrokes.length > 0;
    const validPins = session.pins.filter(p => p.comment.trim());
    if (!hasStrokes && !hasErase && !validPins.length) return null;

    const maxEdge = 2048;
    const scale = Math.min(1, maxEdge / Math.max(w, h));
    const cw = Math.max(64, Math.round(w * scale));
    const ch = Math.max(64, Math.round(h * scale));
    const out = document.createElement("canvas");
    out.width = cw;
    out.height = ch;
    const ctx = out.getContext("2d");
    ctx.drawImage(bmp, 0, 0, cw, ch);

    if (hasStrokes || hasErase) {
      const srcCvs = document.getElementById("drDrawCanvas");
      if (srcCvs && srcCvs.width && srcCvs.height) {
        ctx.drawImage(srcCvs, 0, 0, cw, ch);
      }
    }
    if (validPins.length) {
      const r = Math.max(14, Math.round(Math.min(cw, ch) * 0.025));
      validPins.forEach((pin, idx) => {
        const px = pin.x * cw;
        const py = pin.y * ch;
        ctx.save();
        ctx.beginPath();
        ctx.arc(px, py, r, 0, Math.PI * 2);
        ctx.fillStyle = "#ef4444";
        ctx.fill();
        ctx.lineWidth = Math.max(2, Math.round(r * 0.18));
        ctx.strokeStyle = "#ffffff";
        ctx.stroke();
        ctx.fillStyle = "#ffffff";
        ctx.font = `700 ${Math.round(r * 1.15)}px sans-serif`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(String(idx + 1), px, py + 1);
        ctx.restore();
      });
    }
    return await new Promise(resolve => out.toBlob(resolve, "image/png"));
  } finally {
    bmp.close();
  }
}

function renderModal() {
  const body = document.getElementById("maskModalBody");
  if (!body || !session) return;
  const s = session;
  const annotateCount = s.strokes.length;
  const eraseCount = s.eraseStrokes.length;
  const validPins = s.pins.filter(p => p.comment.trim());
  const validPinCount = validPins.length;
  const activePin = s.activePinId ? s.pins.find(p => p.id === s.activePinId) : null;
  const imgCost = Number(store.rates?.image_cost || 4);

  let subBarHtml = "";
  if (s.mode === "annotate") {
    const showSize = ["highlighter", "brush", "eraser"].includes(s.tool);
    const showColors = ["highlighter", "brush", "rect", "circle"].includes(s.tool);
    subBarHtml = `
      <div class="mask-sub-bar">
        ${[["highlighter", "荧光涂抹"], ["brush", "画笔"], ["rect", "矩形"], ["circle", "圆圈"], ["eraser", "橡皮擦"]].map(([k, l]) =>
          `<button class="mask-sub-btn ${s.tool === k ? "active" : ""}" data-dr-tool="${k}" type="button">${l}</button>`
        ).join("")}
        ${showSize ? `<span class="mask-sub-sep"></span><label class="mask-size-wrap"><input type="range" min="6" max="64" value="${s.brushSize}" id="drBrushRange"><span class="mask-size-val" id="drBrushVal">${s.brushSize}px</span></label>` : ""}
        ${showColors ? `<span class="mask-sub-sep"></span>${COLORS.map(c =>
          `<button type="button" class="mask-swatch ${s.color === c.val ? "active" : ""}" data-dr-color="${c.val}" title="${c.label}" style="background:${c.hex};"></button>`
        ).join("")}` : ""}
        <span class="mask-sub-sep"></span>
        <button class="mask-sub-btn" id="drUndoStroke" type="button" ${!annotateCount ? "disabled" : ""}>撤销</button>
        <button class="mask-sub-btn" id="drClearStrokes" type="button" ${!annotateCount ? "disabled" : ""}>清空</button>
      </div>
    `;
  } else if (s.mode === "comment") {
    subBarHtml = `
      <div class="mask-sub-bar">
        ${s.pins.length ? `
          <div class="mask-pin-list">
            ${s.pins.map((pin, idx) => `
              <div class="mask-pin-chip ${pin.id === s.activePinId ? "active" : ""}" data-dr-pin-select="${esc(pin.id)}" title="${esc(pin.comment || "点击输入评论")}">
                <span class="mask-pin-chip-num">${idx + 1}</span>
                <span class="mask-pin-chip-txt">${esc(pin.comment || "待输入…")}</span>
                <button class="mask-pin-chip-del" data-dr-pin-del="${esc(pin.id)}" type="button" aria-label="删除">${CLOSE_X_SVG}</button>
              </div>
            `).join("")}
          </div>
          <button class="mask-sub-btn" id="drClearPins" type="button">清空</button>
        ` : '<span class="mask-sub-hint">点击图片任意位置添加编号图钉评论（可拖拽调整位置）</span>'}
      </div>
    `;
  } else if (s.mode === "erase") {
    subBarHtml = `
      <div class="mask-sub-bar">
        <button class="mask-sub-btn ${s.eraseTool === "erase" ? "active" : ""}" data-dr-erase-tool="erase" type="button">涂抹擦除</button>
        <button class="mask-sub-btn ${s.eraseTool === "restore" ? "active" : ""}" data-dr-erase-tool="restore" type="button">还原区域</button>
        <span class="mask-sub-sep"></span>
        <label class="mask-size-wrap"><input type="range" min="8" max="72" value="${s.brushSize}" id="drBrushRange"><span class="mask-size-val" id="drBrushVal">${s.brushSize}px</span></label>
        <span class="mask-sub-sep"></span>
        <button class="mask-sub-btn" id="drUndoStroke" type="button" ${!eraseCount ? "disabled" : ""}>撤销</button>
        <button class="mask-sub-btn" id="drClearStrokes" type="button" ${!eraseCount ? "disabled" : ""}>清空</button>
      </div>
    `;
  } else if (s.mode === "resize") {
    subBarHtml = `
      <div class="mask-sub-bar">
        ${RATIOS.map(([val, lbl]) =>
          `<button class="mask-sub-btn ${s.ratio === val ? "active" : ""}" data-dr-ratio="${val}" type="button">${lbl}</button>`
        ).join("")}
        <span class="mask-sub-sep"></span>
        <button class="mask-sub-btn ${s.resizeStrategy === "outpaint" ? "active" : ""}" data-dr-strategy="outpaint" type="button">智能扩图</button>
        <button class="mask-sub-btn ${s.resizeStrategy === "reframe" ? "active" : ""}" data-dr-strategy="reframe" type="button">智能重构图</button>
      </div>
    `;
  } else if (s.pins.length) {
    subBarHtml = `
      <div class="mask-sub-bar">
        <div class="mask-pin-list">
          ${s.pins.map((pin, idx) => `
            <div class="mask-pin-chip ${pin.id === s.activePinId ? "active" : ""}" data-dr-pin-select="${esc(pin.id)}">
              <span class="mask-pin-chip-num">${idx + 1}</span>
              <span class="mask-pin-chip-txt">${esc(pin.comment || "待输入…")}</span>
              <button class="mask-pin-chip-del" data-dr-pin-del="${esc(pin.id)}" type="button">${CLOSE_X_SVG}</button>
            </div>
          `).join("")}
        </div>
      </div>
    `;
  }

  const promptPlaceholder = s.mode === "comment"
    ? "可选：补充全局修改要求，或直接按图钉评论生成…"
    : (s.mode === "erase"
      ? "可选：补充擦除后的补全说明（留空可直接智能擦除）…"
      : (s.mode === "resize"
        ? "可选：描述扩图延伸出的背景氛围（留空按原图自然延展）…"
        : "描述修改内容（例如：换浅色木质桌面背景、增强金属光泽）…"));

  const actionLabel = s.whiteBg
    ? "生成纯白底"
    : (validPinCount
      ? `按 ${validPinCount} 条评论修改`
      : (s.mode === "erase" || (eraseCount && !annotateCount)
        ? "开始擦除"
        : (s.ratio
          ? (s.resizeStrategy === "outpaint" ? `智能扩图 ${s.ratio}` : `调整为 ${s.ratio}`)
          : "开始生成")));

  const pinsHtml = s.pins.map((pin, idx) => `
    <button class="mask-pin ${pin.id === s.activePinId ? "active" : ""}" type="button" data-pin-id="${esc(pin.id)}" style="left:${(pin.x * 100).toFixed(2)}%;top:${(pin.y * 100).toFixed(2)}%;" title="${esc(pin.comment || "点击输入评论")}">${idx + 1}</button>
  `).join("");

  let pinPopoverHtml = "";
  if (activePin) {
    const openLeft = activePin.x >= 0.5;
    const topPct = Math.max(8, Math.min(72, activePin.y * 100 - 8));
    const posStyle = openLeft
      ? `right:calc(${((1 - activePin.x) * 100).toFixed(2)}% + 18px);top:${topPct.toFixed(1)}%;`
      : `left:calc(${(activePin.x * 100).toFixed(2)}% + 18px);top:${topPct.toFixed(1)}%;`;
    pinPopoverHtml = `
      <div class="mask-pin-popover" style="${posStyle}" id="drPinPopover">
        <textarea id="drPinTextarea" rows="2" placeholder="描述此处要修改的内容…">${esc(activePin.comment || "")}</textarea>
        <div class="mask-pin-popover-foot">
          <button class="fc-mini-btn danger" data-dr-pin-del="${esc(activePin.id)}" type="button">删除</button>
          <button class="fc-mini-btn accent" id="drPinDoneBtn" type="button">完成</button>
        </div>
      </div>
    `;
  }

  const frameCls = [
    "mask-frame",
    s.mode === "comment" ? "is-comment" : (!s.mode || s.mode === "resize" || s.mode === "white_bg" ? "is-idle" : "")
  ].filter(Boolean).join(" ");

  const frameHtml = `
    <div class="${frameCls}" id="drFrame">
      <div class="mask-frame-clip">
        <img id="drBaseImg" src="${safeUrl(s.imageUrl)}" alt="" referrerpolicy="no-referrer">
        <canvas id="drDrawCanvas"></canvas>
      </div>
      ${pinsHtml}
      ${pinPopoverHtml}
    </div>
  `;
  const showOutpaint = s.mode === "resize" && s.ratio && s.resizeStrategy === "outpaint";

  body.innerHTML = `
    <header class="mask-lb-top">
      <div class="mask-lb-top-left">
        <div class="mask-hud-pill">
          <svg class="ico ico-xs" viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/></svg>
          <span>${esc(s.label)}</span>
        </div>
      </div>
      <div class="mask-lb-top-right">
        <div class="mask-hud-pill mask-zoom-cap">
          <button class="mask-hud-icon" id="drZoomOut" type="button" title="缩小">−</button>
          <button class="mask-hud-btn" id="drZoomReset" type="button" title="重置 100%">${Math.round(s.zoom * 100)}%</button>
          <button class="mask-hud-icon" id="drZoomIn" type="button" title="放大">+</button>
        </div>
        <button class="mask-lb-close" id="drCloseBtn" type="button" title="关闭 (ESC)" aria-label="关闭">${CLOSE_X_SVG}</button>
      </div>
    </header>

    <div class="mask-lb-stage" id="drStage">
      <div class="mask-viewport" id="drViewport" style="transform:scale(${s.zoom});">
        ${showOutpaint ? `<div class="mask-outpaint-box"><span class="mask-outpaint-badge">扩图区域 · ${esc(s.ratio)}</span>${frameHtml}</div>` : frameHtml}
      </div>
    </div>

    <div class="mask-lb-dock">
      ${subBarHtml}

      <div class="mask-gpt-bar">
        <button class="mask-gpt-btn ${s.mode === "annotate" ? "active" : ""} ${annotateCount ? "has-badge" : ""}" ${annotateCount ? `data-badge="${annotateCount}"` : ""} data-dr-mode="annotate" type="button">
          <svg class="ico ico-sm" viewBox="0 0 24 24"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/></svg>
          <span>标注</span>
        </button>
        <button class="mask-gpt-btn ${s.mode === "comment" ? "active" : ""} ${validPinCount ? "has-badge" : ""}" ${validPinCount ? `data-badge="${validPinCount}"` : ""} data-dr-mode="comment" type="button">
          <svg class="ico ico-sm" viewBox="0 0 24 24"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z"/><path d="M12 8v6M9 11h6"/></svg>
          <span>添加评论</span>
        </button>
        <button class="mask-gpt-btn ${s.whiteBg ? "active" : ""}" id="drWhiteBgBtn" type="button" title="一键移除杂乱背景并替换为纯白电商底">
          <svg class="ico ico-sm" viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="3"/><path d="M8 15c1-2.5 2.3-4 4-4s3 1.5 4 4"/><circle cx="12" cy="8.5" r="1.5"/></svg>
          <span>白底图</span>
        </button>
        <button class="mask-gpt-btn ${s.mode === "erase" ? "active" : ""} ${eraseCount ? "has-badge" : ""}" ${eraseCount ? `data-badge="${eraseCount}"` : ""} data-dr-mode="erase" type="button">
          <svg class="ico ico-sm" viewBox="0 0 24 24"><path d="m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21"/><path d="M22 21H7"/><path d="m5 11 9 9"/></svg>
          <span>擦除</span>
        </button>
        <button class="mask-gpt-btn ${s.mode === "resize" ? "active" : ""} ${s.ratio ? "has-badge" : ""}" ${s.ratio ? `data-badge="${esc(s.ratio)}"` : ""} data-dr-mode="resize" type="button">
          <svg class="ico ico-sm" viewBox="0 0 24 24"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>
          <span>调整大小</span>
        </button>
      </div>

      <div class="mask-prompt-pill">
        <textarea id="drPromptInput" rows="1" placeholder="${esc(promptPlaceholder)}">${esc(s.prompt)}</textarea>
        <span class="mask-cost-tag">${imgCost} 积分</span>
        <button class="mask-send-btn" id="drSaveAndRunBtn" type="button">
          <svg class="ico ico-sm" viewBox="0 0 24 24"><path d="M12 19V5"/><path d="m5 12 7-7 7 7"/></svg>
          <span>${esc(actionLabel)}</span>
        </button>
      </div>
    </div>
  `;

  // Top controls & stage click-outside
  body.querySelector("#drCloseBtn")?.addEventListener("click", closeMaskEditor);
  body.querySelector("#drZoomOut")?.addEventListener("click", () => { s.zoom = Math.max(0.5, Math.round((s.zoom - 0.25) * 100) / 100); renderModal(); });
  body.querySelector("#drZoomIn")?.addEventListener("click", () => { s.zoom = Math.min(2.5, Math.round((s.zoom + 0.25) * 100) / 100); renderModal(); });
  body.querySelector("#drZoomReset")?.addEventListener("click", () => { s.zoom = 1; renderModal(); });
  body.querySelector("#drStage")?.addEventListener("click", e => {
    if (e.target.id === "drStage") {
      if (s.activePinId) { s.activePinId = ""; renderModal(); }
      else closeMaskEditor();
    }
  });
  body.querySelector("#drStage")?.addEventListener("wheel", e => {
    e.preventDefault();
    const step = e.deltaY < 0 ? 0.15 : -0.15;
    s.zoom = Math.max(0.5, Math.min(2.5, Math.round((s.zoom + step) * 100) / 100));
    const vp = document.getElementById("drViewport");
    const zl = document.getElementById("drZoomReset");
    if (vp) vp.style.transform = `scale(${s.zoom})`;
    if (zl) zl.textContent = `${Math.round(s.zoom * 100)}%`;
  }, { passive: false });

  // Mode buttons (toggle off on re-click to return cleanly to pure prompt view!)
  body.querySelectorAll("[data-dr-mode]").forEach(btn => {
    btn.addEventListener("click", () => {
      const m = btn.dataset.drMode;
      s.whiteBg = false;
      s.mode = s.mode === m ? "" : m;
      s.activePinId = "";
      renderModal();
    });
  });
  body.querySelector("#drWhiteBgBtn")?.addEventListener("click", () => {
    s.whiteBg = !s.whiteBg;
    s.mode = s.whiteBg ? "white_bg" : "";
    s.activePinId = "";
    renderModal();
  });

  // Sub-bar tool controls
  body.querySelectorAll("[data-dr-tool]").forEach(btn => {
    btn.addEventListener("click", () => { s.tool = btn.dataset.drTool; renderModal(); });
  });
  body.querySelectorAll("[data-dr-erase-tool]").forEach(btn => {
    btn.addEventListener("click", () => { s.eraseTool = btn.dataset.drEraseTool; renderModal(); });
  });
  body.querySelectorAll("[data-dr-color]").forEach(btn => {
    btn.addEventListener("click", () => { s.color = btn.dataset.drColor; renderModal(); });
  });
  body.querySelectorAll("[data-dr-ratio]").forEach(btn => {
    btn.addEventListener("click", () => { s.ratio = btn.dataset.drRatio; renderModal(); });
  });
  body.querySelectorAll("[data-dr-strategy]").forEach(btn => {
    btn.addEventListener("click", () => { s.resizeStrategy = btn.dataset.drStrategy; renderModal(); });
  });
  body.querySelector("#drBrushRange")?.addEventListener("input", e => {
    s.brushSize = Number(e.target.value || 24);
    const lbl = document.getElementById("drBrushVal");
    if (lbl) lbl.textContent = `${s.brushSize}px`;
  });
  body.querySelector("#drUndoStroke")?.addEventListener("click", () => {
    if (s.mode === "erase") s.eraseStrokes.pop(); else s.strokes.pop();
    renderModal();
  });
  body.querySelector("#drClearStrokes")?.addEventListener("click", () => {
    if (s.mode === "erase") s.eraseStrokes = []; else s.strokes = [];
    s.preserveExistingMask = false;
    renderModal();
  });
  body.querySelector("#drClearPins")?.addEventListener("click", () => {
    s.pins = []; s.activePinId = ""; renderModal();
  });

  // Pin chips & inline popover
  body.querySelectorAll("[data-dr-pin-select]").forEach(chip => {
    chip.addEventListener("click", () => {
      s.activePinId = chip.dataset.drPinSelect;
      renderModal();
      queueMicrotask(() => document.getElementById("drPinTextarea")?.focus());
    });
  });
  body.querySelectorAll("[data-dr-pin-del]").forEach(btn => {
    btn.addEventListener("click", e => {
      e.stopPropagation();
      const id = btn.dataset.drPinDel;
      s.pins = s.pins.filter(p => p.id !== id);
      if (s.activePinId === id) s.activePinId = "";
      renderModal();
    });
  });
  body.querySelector("#drPinPopover")?.addEventListener("mousedown", e => e.stopPropagation());
  body.querySelector("#drPinTextarea")?.addEventListener("input", e => {
    if (activePin) activePin.comment = e.target.value;
  });
  body.querySelector("#drPinTextarea")?.addEventListener("keydown", e => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); s.activePinId = ""; renderModal(); }
    else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); s.activePinId = ""; renderModal(); }
  });
  body.querySelector("#drPinDoneBtn")?.addEventListener("click", () => {
    s.activePinId = ""; renderModal();
  });

  // Draggable Pins on Image
  const frameEl = body.querySelector("#drFrame");
  frameEl?.querySelectorAll(".mask-pin").forEach(pinBtn => {
    pinBtn.addEventListener("mousedown", e => {
      e.stopPropagation();
      const pid = pinBtn.dataset.pinId;
      const pin = s.pins.find(x => x.id === pid);
      if (!pin) return;
      const sx = e.clientX, sy = e.clientY;
      let moved = false;
      const onMove = ev => {
        if (Math.hypot(ev.clientX - sx, ev.clientY - sy) > 4) moved = true;
        if (!moved) return;
        const r = frameEl.getBoundingClientRect();
        if (!r.width || !r.height) return;
        pin.x = Math.max(0.02, Math.min(0.98, (ev.clientX - r.left) / r.width));
        pin.y = Math.max(0.02, Math.min(0.98, (ev.clientY - r.top) / r.height));
        pinBtn.style.left = `${(pin.x * 100).toFixed(2)}%`;
        pinBtn.style.top = `${(pin.y * 100).toFixed(2)}%`;
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        if (!moved) {
          s.activePinId = s.activePinId === pid ? "" : pid;
          renderModal();
          if (s.activePinId) queueMicrotask(() => document.getElementById("drPinTextarea")?.focus());
        } else {
          renderModal();
        }
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    });
  });

  // Prompt capsule input & Enter-to-submit
  const promptEl = body.querySelector("#drPromptInput");
  promptEl?.addEventListener("input", e => { s.prompt = e.target.value; });
  promptEl?.addEventListener("keydown", e => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      commit(true);
    }
  });

  // Canvas drawing & comment drop
  const baseImg = body.querySelector("#drBaseImg");
  const drawCvs = body.querySelector("#drDrawCanvas");
  const syncCanvasSize = () => {
    if (!baseImg || !drawCvs) return;
    const w = Math.max(100, Math.round(baseImg.clientWidth || 500));
    const h = Math.max(100, Math.round(baseImg.clientHeight || 500));
    if (drawCvs.width !== w || drawCvs.height !== h) {
      drawCvs.width = w;
      drawCvs.height = h;
    }
    redrawOverlayCanvas();
  };
  if (baseImg?.complete) syncCanvasSize();
  else baseImg?.addEventListener("load", syncCanvasSize, { once: true });

  drawCvs?.addEventListener("mousedown", e => {
    if (e.button !== 0) return;
    const rect = drawCvs.getBoundingClientRect();
    const x = (e.clientX - rect.left) * (drawCvs.width / Math.max(1, rect.width));
    const y = (e.clientY - rect.top) * (drawCvs.height / Math.max(1, rect.height));
    if (s.mode === "comment") {
      const id = uid("pin");
      s.pins.push({
        id,
        x: Math.max(0.02, Math.min(0.98, (e.clientX - rect.left) / Math.max(1, rect.width))),
        y: Math.max(0.02, Math.min(0.98, (e.clientY - rect.top) / Math.max(1, rect.height))),
        comment: ""
      });
      s.activePinId = id;
      renderModal();
      queueMicrotask(() => document.getElementById("drPinTextarea")?.focus());
      return;
    }
    if (s.mode !== "annotate" && s.mode !== "erase") return;
    const list = s.mode === "erase" ? s.eraseStrokes : s.strokes;
    const stroke = (s.mode === "annotate" && (s.tool === "rect" || s.tool === "circle"))
      ? { tool: s.tool, color: s.color, size: s.brushSize, x0: x, y0: y, x1: x, y1: y }
      : { tool: s.mode === "erase" ? s.eraseTool : s.tool, color: s.color, size: s.brushSize, pts: [[x, y]] };
    list.push(stroke);
    redrawOverlayCanvas();

    const onMove = ev => {
      const mx = (ev.clientX - rect.left) * (drawCvs.width / Math.max(1, rect.width));
      const my = (ev.clientY - rect.top) * (drawCvs.height / Math.max(1, rect.height));
      if (stroke.pts) stroke.pts.push([mx, my]);
      else { stroke.x1 = mx; stroke.y1 = my; }
      redrawOverlayCanvas();
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      renderModal();
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  });

  const commit = async (runNow) => {
    const valid = s.pins.filter(p => p.comment.trim());
    const hasPrompt = Boolean(String(s.prompt || "").trim());
    const hasDraw = s.strokes.length > 0 || s.eraseStrokes.length > 0;
    if (!s.whiteBg && !hasPrompt && !valid.length && !hasDraw && !s.ratio) {
      toast("请输入修改内容，或先选择标注、评论、白底图、擦除或调整大小。", "warn");
      promptEl?.focus();
      return;
    }
    const runBtn = body.querySelector("#drSaveAndRunBtn");
    if (runBtn) runBtn.disabled = true;
    try {
      const effectiveMode = s.whiteBg
        ? "white_bg"
        : (valid.length
          ? "comment"
          : (s.eraseStrokes.length && !s.strokes.length
            ? "erase"
            : (s.strokes.length
              ? "annotate"
              : (s.ratio ? "resize" : "auto"))));
      const compositeBlob = await buildCompositeBlob(effectiveMode);
      const keepExisting = !compositeBlob && s.preserveExistingMask && s.existingMaskAssetUrl && effectiveMode === s.initialMode && !s.whiteBg;
      const maskAssetUrl = compositeBlob ? await saveBlob(compositeBlob) : (keepExisting ? s.existingMaskAssetUrl : "");
      const payload = {
        maskSubMode: effectiveMode,
        whiteBg: Boolean(s.whiteBg),
        ratio: s.ratio || "",
        maskResizeStrategy: s.resizeStrategy,
        maskPins: valid,
        maskAssetUrl,
        prompt: String(s.prompt || "").trim(),
        runNow
      };
      const cb = s.onApply;
      closeMaskEditor();
      if (typeof cb === "function") await cb(payload);
    } catch (error) {
      toast(error.message || "提交精修失败", "err");
      if (runBtn) runBtn.disabled = false;
    }
  };

  body.querySelector("#drSaveAndRunBtn")?.addEventListener("click", () => commit(true));
}

export function openMaskEditor({ imageUrl, label, node, direct = false, onApply }) {
  if (!imageUrl) {
    toast("无法加载图片", "warn");
    return;
  }
  const initialMode = direct
    ? ""
    : (["annotate", "comment", "erase", "resize", "white_bg"].includes(node?.maskSubMode) ? node.maskSubMode : (node?.whiteBg ? "white_bg" : ""));
  session = {
    imageUrl,
    label: label || node?.title || "精修",
    direct: Boolean(direct),
    mode: initialMode,
    initialMode,
    whiteBg: Boolean(node?.whiteBg),
    existingMaskAssetUrl: String(node?.maskAssetUrl || ""),
    preserveExistingMask: Boolean(node?.maskAssetUrl),
    tool: "highlighter",
    eraseTool: "erase",
    color: COLORS[0].val,
    brushSize: 24,
    zoom: 1,
    ratio: node?.ratio || "",
    resizeStrategy: node?.maskResizeStrategy || "outpaint",
    prompt: String(node?.prompt || ""),
    strokes: [],
    eraseStrokes: [],
    pins: Array.isArray(node?.maskPins) ? node.maskPins.map(p => ({ ...p })) : [],
    activePinId: "",
    onApply
  };
  const modal = document.getElementById("maskModal");
  if (modal) modal.hidden = false;
  renderModal();
  queueMicrotask(() => document.getElementById("drPromptInput")?.focus());
}

export function closeMaskEditor() {
  session = null;
  const modal = document.getElementById("maskModal");
  if (modal) modal.hidden = true;
}
