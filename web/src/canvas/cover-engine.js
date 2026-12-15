import { getBlob, safeUrl } from "./assets.js";

/** Exact Hengguang Main-Cover & SKU Layout Compositing Engine (pure Vanilla Canvas 2D). */

const LINEAR_RGB = Array.from({ length: 256 }, (_, value) => {
  const c = value / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
});

const SKU_DIAMETER_COL = { key: "diameter", label: "内径" };
const SKU_TEXT_SAMPLES = { width: 16, height: 12, data: new Uint8Array(16 * 12 * 4).fill(255) };
const SKU_LINE_SPACING = 1.15;
const SKU_DARK_LUMINANCE = 0.24;

const skuStraightHoopLayout = {
  size: 1440,
  photo: { x: 0, y: 0, width: 1440, height: 1202, background: "#fff" },
  text: {
    x: 808, baseline: 1091, lineHeight: 73, fontSize: 45, width: 590,
    finalLines: ["到手钛钢螺纹杆直杆耳扣一只！"],
    separator: { x: 781, fieldWidth: 371, finalWidth: 630, offset: 11, rise: 7 }
  },
  measurement: SKU_DIAMETER_COL
};

const skuHengguangInnerThreadLayout = {
  size: 1200,
  photo: { x: 0, y: 0, width: 832, height: 848, background: "#fcfcfc" },
  text: {
    x: 869, baseline: 528, lineHeight: 43, fontSize: 36, width: 310, clear: [855, 398, 345, 228],
    finalLines: ["穿戴：1.2*6mm", "到手成品耳钉一只！"]
  },
  wearingSize: "1.2 × 6 mm"
};

const skuYelanInnerThreadLayout = {
  size: 1440,
  photo: { x: 29, y: 33, width: 873, height: 1371, radius: 19, background: "#fff" },
  text: {
    x: 361, baseline: 1130, lineHeight: 75, fontSize: 46, width: 491,
    finalLines: ["穿戴：1.2*6mm", "到手内螺纹耳骨钉一只！"]
  },
  wearingSize: "1.2 × 6 mm"
};

const skuYelanExternalThreadLayout = {
  size: 1440,
  photo: { x: 0, y: 0, width: 1440, height: 1064, background: "#fff" },
  text: {
    x: 850, baseline: 1271, lineHeight: 74, fontSize: 55, width: 575, sizeLabel: "尺寸",
    finalLines: ["穿戴：0.8*6mm", "到手外螺纹耳骨钉一只！"]
  },
  wearingSize: "0.8 × 6 mm"
};

const skuYelanStraightHoopLayout = {
  size: 1440,
  photo: skuYelanExternalThreadLayout.photo,
  text: { x: 783, baseline: 1311, lineHeight: 68, fontSize: 51, width: 638, finalLines: ["到手316L钛钢直杆耳扣一只！"] },
  measurement: SKU_DIAMETER_COL
};

const skuYelanCurvedHoopLayout = {
  ...skuYelanStraightHoopLayout,
  text: { x: 873, baseline: 1307, lineHeight: 71, fontSize: 54, width: 548, finalLines: ["到手弯杆耳扣一只！"] }
};

const skuQingguangCurvedHoopLayout = {
  size: 1440,
  photo: { x: 0, y: 0, width: 888, height: 1440, background: "#000" },
  text: { x: 973, firstBaseline: 962, lineHeight: 68, fontSize: 45, width: 447, finalLines: ["到手弯杆耳扣一只！"] },
  measurement: SKU_DIAMETER_COL
};

const skuQingguangStraightHoopLayout = {
  ...skuQingguangCurvedHoopLayout,
  text: { ...skuQingguangCurvedHoopLayout.text, x: 919, firstBaseline: 984, width: 506, finalLines: ["到手螺纹杆直杆耳扣一只！"] }
};

const skuHengguangCurvedHoopLayout = {
  size: 1440,
  photo: { x: 0, y: 0, width: 1440, height: 1440, background: "#fff" },
  text: {
    x: 587, baseline: 1259, lineHeight: 81, fontSize: 41, width: 331,
    finalLines: ["到手弯杆耳扣一只！"],
    separator: { x: 565, fieldWidth: 353, finalWidth: 353, offset: 10, rise: 5 }
  },
  measurement: SKU_DIAMETER_COL
};

const skuFuningnaCurvedHoopLayout = {
  size: 1200,
  photo: { x: 392, y: 0, width: 808, height: 1200, background: "#282828" },
  text: {
    x: 130, baseline: 212, lineHeight: 79, fontSize: 24, width: 226,
    finalLines: ["到手弯杆耳扣一只！"],
    cards: { x: 106, y: 177, height: 52, icon: [29, 170, 64], clear: [20, 162, 372, 320] }
  },
  measurement: SKU_DIAMETER_COL
};

const skuFuningnaStraightHoopLayout = {
  ...skuFuningnaCurvedHoopLayout,
  size: 1440,
  photo: { x: 500, y: 0, width: 940, height: 1440, background: "#282828" },
  text: {
    x: 156, baseline: 255, lineHeight: 95, fontSize: 29, width: 272,
    finalLines: ["到手直杆耳扣一只！"],
    cards: { x: 128, y: 213, height: 62, icon: [34, 204, 78], clear: [24, 194, 476, 384] }
  }
};

const skuFuningnaSteelThreadLayout = {
  size: 1200,
  photo: { x: 417, y: 0, width: 783, height: 1200, background: "#282828" },
  text: {
    x: 122, baseline: 146, lineHeight: 83, fontSize: 25, width: 262,
    finalLines: ["穿戴：0.8*6mm", "到手双头可拧耳钉一只！"],
    cards: { x: 98, y: 105, height: 56, icon: [16, 98, 69], clear: [10, 92, 407, 415], background: "#fafafa" }
  },
  wearingSize: "0.8 × 6 mm"
};

const skuFuningnaInnerThreadLayout = {
  size: 1440,
  photo: { x: 0, y: 0, width: 1018, height: 1440, background: "#fff" },
  text: {
    x: 1048, firstBaseline: 1061, lineHeight: 50, fontSize: 40, width: 371, styleLabel: "货号",
    finalLines: ["穿戴：1.2*6mm", "内螺纹耳骨钉一只！"]
  },
  wearingSize: "1.2 × 6 mm"
};

const skuZhengyueInnerThreadLayout = {
  size: 1440,
  photo: { x: 604, y: 0, width: 836, height: 1440, background: "#333" },
  text: {
    x: 84, firstBaseline: 1005, lineHeight: 50, fontSize: 40, width: 482,
    finalLines: ["穿戴：1.2*6mm", "成品内螺纹耳骨钉一只！"]
  },
  wearingSize: "1.2 × 6 mm"
};

export const SKU_LAYOUTS = {
  "extended-thread": skuHengguangInnerThreadLayout,
  "hengguang-standard-thread": skuHengguangInnerThreadLayout,
  "yelan-standard-thread": skuYelanInnerThreadLayout,
  "yelan-extended-thread": {
    ...skuYelanInnerThreadLayout,
    text: { ...skuYelanInnerThreadLayout.text, x: 410, baseline: 1205, width: 470, sizeLabel: "尺寸" }
  },
  "funingna1-extended-thread": skuFuningnaInnerThreadLayout,
  "funingna1-standard-thread": {
    ...skuFuningnaInnerThreadLayout,
    photo: { ...skuFuningnaInnerThreadLayout.photo, background: "#282828" },
    text: { ...skuFuningnaInnerThreadLayout.text, x: 1053, firstBaseline: 1066 }
  },
  "qingguang-standard-thread": skuZhengyueInnerThreadLayout,
  "zhengyue-extended-thread": skuZhengyueInnerThreadLayout,
  "qingguang-copper-external-thread": {
    size: 1440,
    photo: { x: 0, y: 0, width: 827, height: 1440, background: "#fff" },
    text: {
      x: 920, firstBaseline: 550, lineHeight: 61, fontSize: 40, width: 486,
      finalLines: ["穿戴：0.8*6mm", "到手钛合金外螺纹", "双头可拧耳骨钉一只！"]
    },
    wearingSize: "0.8 × 6 mm"
  },
  "zhengyue-double-thread": {
    size: 1440,
    photo: { x: 0, y: 0, width: 827, height: 1440, background: "#000" },
    text: {
      x: 918, firstBaseline: 941, lineHeight: 61, fontSize: 40, width: 502,
      finalLines: ["穿戴：0.8*6mm", "到手双头可拧耳骨钉一只！"]
    },
    wearingSize: "0.8 × 6 mm"
  },
  "funingna1-copper-external-thread": {
    size: 1440,
    photo: { x: 500, y: 0, width: 940, height: 1440, background: "#fefcfd" },
    text: {
      x: 148, baseline: 173, lineHeight: 100, fontSize: 32, width: 314, sizeLabel: "尺寸",
      finalLines: ["穿戴：0.8*6mm", ["到手钛合金杆外螺纹耳", "钉一只！"]],
      cards: { x: 119, y: 127, height: 68, icon: [19, 117, 84], clear: [12, 108, 488, 548], background: "#fafafa" }
    },
    wearingSize: "0.8 × 6 mm"
  },
  "funingna1-double-thread": skuFuningnaSteelThreadLayout,
  "funingna1-single-thread": {
    ...skuFuningnaSteelThreadLayout,
    text: { ...skuFuningnaSteelThreadLayout.text, finalLines: ["穿戴：0.8*6mm", "到手外螺纹耳钉一只！"] }
  },
  "yelan-titanium-external-thread": skuYelanExternalThreadLayout,
  "yelan-copper-external-thread": {
    ...skuYelanExternalThreadLayout,
    text: {
      ...skuYelanExternalThreadLayout.text,
      x: 820, baseline: 1264, lineHeight: 61, fontSize: 48, width: 615,
      finalLines: ["穿戴：0.8*6mm", "到手钛合金外螺纹耳骨钉一只！"]
    }
  },
  "yelan-straight-hoop-no-charm": skuYelanStraightHoopLayout,
  "yelan-straight-hoop-charm": { ...skuYelanStraightHoopLayout, text: { ...skuYelanStraightHoopLayout.text, baseline: 1344 }, hasCharmSize: true },
  "yelan-curved-hoop-no-charm": skuYelanCurvedHoopLayout,
  "yelan-curved-hoop-charm": { ...skuYelanCurvedHoopLayout, text: { ...skuYelanCurvedHoopLayout.text, baseline: 1344 }, hasCharmSize: true },
  "qingguang-curved-hoop-no-charm": skuQingguangCurvedHoopLayout,
  "qingguang-curved-hoop-charm": { ...skuQingguangCurvedHoopLayout, hasCharmSize: true },
  "qingguang-straight-hoop-no-charm": skuQingguangStraightHoopLayout,
  "qingguang-straight-hoop-charm": { ...skuQingguangStraightHoopLayout, hasCharmSize: true },
  "hengguang-straight-hoop-no-charm": skuStraightHoopLayout,
  "hengguang-straight-hoop-charm": { ...skuStraightHoopLayout, hasCharmSize: true },
  "hengguang-curved-hoop-no-charm": skuHengguangCurvedHoopLayout,
  "hengguang-curved-hoop-charm": { ...skuHengguangCurvedHoopLayout, text: { ...skuHengguangCurvedHoopLayout.text, baseline: 1319 }, hasCharmSize: true },
  "funingna1-curved-hoop-no-charm": skuFuningnaCurvedHoopLayout,
  "funingna1-curved-hoop-charm": {
    ...skuFuningnaCurvedHoopLayout,
    photo: { ...skuFuningnaCurvedHoopLayout.photo, x: 417, width: 783 },
    text: {
      ...skuFuningnaCurvedHoopLayout.text,
      baseline: 134,
      cards: { ...skuFuningnaCurvedHoopLayout.text.cards, y: 99, icon: [26, 90, 64], clear: [20, 82, 397, 400] }
    },
    hasCharmSize: true
  },
  "funingna1-straight-hoop-no-charm": skuFuningnaStraightHoopLayout,
  "funingna1-straight-hoop-charm": {
    ...skuFuningnaStraightHoopLayout,
    text: { ...skuFuningnaStraightHoopLayout.text, cards: { ...skuFuningnaStraightHoopLayout.text.cards, clear: [24, 194, 476, 480] } },
    hasCharmSize: true
  },
  "hengguang-double-thread": {
    size: 1440,
    photo: { x: 0, y: 0, width: 1440, height: 1204, background: "#fff" },
    text: {
      x: 960, baseline: 1008, lineHeight: 72, fontSize: 45, width: 415, sizeLabel: "尺寸",
      finalLines: ["穿戴：0.8*6mm", "外螺纹耳骨钉一只！"],
      separator: { x: 932, fieldWidth: 445, finalWidth: 445, offset: 11, rise: 7 }
    },
    wearingSize: "0.8 × 6 mm"
  },
  "hengguang-copper-external-thread": {
    size: 1440,
    photo: { x: 0, y: 0, width: 1440, height: 1207, background: "#fff" },
    text: {
      x: 835, baseline: 1016, lineHeight: 72, fontSize: 45, width: 582, sizeLabel: "尺寸",
      finalLines: ["穿戴：0.8*6mm", "到手钛合金外螺纹耳骨钉一只！"],
      separator: { x: 807, fieldWidth: 398, finalWidth: 615, offset: 11, rise: 7 }
    },
    wearingSize: "0.8 × 6 mm"
  }
};

export function getSkuLayout(name) {
  return name && Object.hasOwn(SKU_LAYOUTS, name) ? SKU_LAYOUTS[name] : null;
}

async function loadImageFromSource(source) {
  const blob = await getBlob(source);
  if (blob) {
    const objUrl = URL.createObjectURL(blob);
    try {
      const img = new Image();
      img.src = objUrl;
      await img.decode();
      return img;
    } finally {
      URL.revokeObjectURL(objUrl);
    }
  }
  const url = safeUrl(source);
  if (!url) throw new Error("图片地址无效。");
  const img = new Image();
  img.crossOrigin = "anonymous";
  img.src = url;
  await img.decode();
  return img;
}

function coverColumnBounds(width, layout) {
  const start = layout?.columnStartFraction ?? 0;
  const end = start + (layout?.columnFraction ?? 1);
  const x = Math.round(width * start);
  return { x, width: Math.max(1, Math.round(width * end) - x) };
}

function drawCoverPhoto(ctx, original, left, top, width, height, fit, upwardShift = 0) {
  if (fit === "cover") {
    const baseScale = Math.max(width / original.naturalWidth, height / original.naturalHeight);
    const scale = Math.max(baseScale, Math.min(baseScale * 1.06, (height + 2 * upwardShift) / original.naturalHeight));
    const sw = Math.min(original.naturalWidth, width / scale);
    const sh = Math.min(original.naturalHeight, height / scale);
    const room = original.naturalHeight - sh;
    const sTop = Math.min(room, room / 2 + upwardShift / scale);
    ctx.drawImage(original, (original.naturalWidth - sw) / 2, sTop, sw, sh, left, top, width, height);
    return;
  }
  const scale = Math.min(width / original.naturalWidth, height / original.naturalHeight);
  const pw = original.naturalWidth * scale;
  const ph = original.naturalHeight * scale;
  const topInset = Math.max(0, (height - ph) / 2 - upwardShift);
  ctx.drawImage(original, left + (width - pw) / 2, top + topInset, pw, ph);
}

function prepareCoverContrast(templateImg, textRegions) {
  const canvas = document.createElement("canvas");
  canvas.width = templateImg.naturalWidth;
  canvas.height = templateImg.naturalHeight;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  context.drawImage(templateImg, 0, 0);
  const lines = textRegions.map(({ x, y, width, height }) => {
    const black = context.getImageData(x, y, width, height);
    const white = context.createImageData(width, height);
    white.data.fill(255);
    for (let i = 3; i < white.data.length; i += 4) white.data[i] = black.data[i];
    return { x, y, black, white };
  });
  return { canvas, context, lines };
}

function prefersWhiteText(ctx, mask, x, y, width, height, darkLuminance = 0.179) {
  const { data } = ctx.getImageData(x, y, width, height);
  let balance = 0;
  for (let row = 0; row < mask.height; row++) {
    const pRow = Math.floor(row * height / mask.height);
    for (let col = 0; col < mask.width; col++) {
      const alpha = mask.data[(row * mask.width + col) * 4 + 3];
      if (!alpha) continue;
      const px = (pRow * width + Math.floor(col * width / mask.width)) * 4;
      const lum = 0.2126 * LINEAR_RGB[data[px]] + 0.7152 * LINEAR_RGB[data[px + 1]] + 0.0722 * LINEAR_RGB[data[px + 2]];
      balance += lum < darkLuminance ? alpha : -alpha;
    }
  }
  return balance > 0;
}

export function parseCoverSize(sizeStr = "1440×1440") {
  const parts = String(sizeStr || "1440×1440").split(/[×x*]/i).map(s => Number(s.trim()));
  const w = Number.isFinite(parts[0]) && parts[0] >= 200 && parts[0] <= 4096 ? Math.round(parts[0]) : 1440;
  const h = Number.isFinite(parts[1]) && parts[1] >= 200 && parts[1] <= 4096 ? Math.round(parts[1]) : w;
  return { width: w, height: h };
}

/** Composite one product image into a Main Cover template (100% faithful to Hengguang cover-render.js). */
export async function renderCoverComposite(template, productSource, options = {}) {
  const { width, height } = parseCoverSize(options.size || "1440×1440");
  const photoFit = options.fit || template.photoLayout?.fit || "cover";
  const [blankImg, productImg, markImg] = await Promise.all([
    loadImageFromSource(template.blank),
    loadImageFromSource(productSource),
    template.photoLayout?.mark ? loadImageFromSource(template.photoLayout.mark) : Promise.resolve(null)
  ]);

  const layout = template.photoLayout
    ? {
        ...template.photoLayout,
        fit: photoFit,
        mark: markImg,
        contrast: template.photoLayout.contrastText ? prepareCoverContrast(blankImg, template.photoLayout.contrastText) : null
      }
    : null;
  const photoFraction = Number(template.photoFraction ?? 1);
  const imageHeight = Math.round(blankImg.naturalHeight * photoFraction);

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: Boolean(layout?.contrast) });
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);
  ctx.imageSmoothingQuality = "high";

  if (layout?.columnFraction || layout?.overlay) {
    const scale = Math.min(width / blankImg.naturalWidth, height / blankImg.naturalHeight);
    const tplW = Math.round(blankImg.naturalWidth * scale);
    const tplH = Math.round(blankImg.naturalHeight * scale);
    const left = Math.round((width - tplW) / 2);
    const top = Math.round((height - tplH) / 2);
    const col = coverColumnBounds(tplW, layout);
    const photoLeft = left + col.x;
    const photoH = layout.overlay
      ? Math.max(1, Math.round(tplH * imageHeight / blankImg.naturalHeight))
      : tplH;
    if (!layout.overlay) {
      ctx.drawImage(blankImg, left, top, tplW, tplH);
      ctx.fillRect(photoLeft, top, col.width, photoH);
    }
    drawCoverPhoto(ctx, productImg, photoLeft, top, col.width, photoH, layout.fit);
    if (layout.overlay) {
      const contrast = layout.contrast;
      if (contrast) {
        for (const { x, y, black, white } of contrast.lines) {
          const useWhite = prefersWhiteText(
            ctx, black,
            left + Math.round(x * scale), top + Math.round(y * scale),
            Math.max(1, Math.round(black.width * scale)), Math.max(1, Math.round(black.height * scale))
          );
          contrast.context.putImageData(useWhite ? white : black, x, y);
        }
      }
      ctx.drawImage(contrast?.canvas ?? blankImg, left, top, tplW, tplH);
    }
    if (layout.mark) {
      ctx.drawImage(
        layout.mark,
        left + layout.markX * scale,
        top + layout.markY * scale,
        layout.mark.naturalWidth * scale,
        layout.mark.naturalHeight * scale
      );
    }
  } else {
    const footerH = Math.max(0, blankImg.naturalHeight - imageHeight);
    const footerScale = Math.min(width / blankImg.naturalWidth, height / blankImg.naturalHeight);
    const footerW = Math.round(blankImg.naturalWidth * footerScale);
    const footerOutH = footerH ? Math.max(1, Math.round(footerH * footerScale)) : 0;
    const photoH = height - footerOutH;
    drawCoverPhoto(ctx, productImg, 0, 0, width, photoH, photoFit);
    if (footerH > 0) {
      ctx.drawImage(blankImg, 0, imageHeight, blankImg.naturalWidth, footerH, Math.round((width - footerW) / 2), photoH, footerW, footerOutH);
    }
  }

  return await new Promise((resolve, reject) => {
    canvas.toBlob(b => (b ? resolve(b) : reject(new Error("主图套版导出失败。"))), "image/jpeg", 0.94);
  });
}

function skuTextColor(ctx, x, y, width, height) {
  const { a: sx, d: sy, e: ox, f: oy } = ctx.getTransform();
  try {
    const white = prefersWhiteText(
      ctx, SKU_TEXT_SAMPLES,
      Math.floor(ox + x * sx), Math.floor(oy + y * sy),
      Math.max(1, Math.ceil(width * sx)), Math.max(1, Math.ceil(height * sy)),
      SKU_DARK_LUMINANCE
    );
    return white ? "#fff" : "#000";
  } catch (_) {
    return "#000";
  }
}

function drawSkuCards(ctx, text, lines, background) {
  const { cards, x, baseline, lineHeight, fontSize, width } = text;
  const [iconX, iconY, iconSize] = cards.icon;
  const padding = x - cards.x;
  const rowHeight = Math.round(cards.height * 0.8);
  ctx.fillStyle = cards.background ?? "#fff";
  ctx.fillRect(...cards.clear);
  ctx.font = `${fontSize}px "Microsoft YaHei", "PingFang SC", sans-serif`;
  let offset = 0;
  for (const line of lines) {
    const rows = Array.isArray(line) ? line : [line];
    const extraH = rowHeight * (rows.length - 1);
    ctx.drawImage(background, iconX, iconY, iconSize, iconSize, iconX, iconY + offset, iconSize, iconSize);
    const textW = Math.max(...rows.map(r => ctx.measureText(r).width));
    const cardW = Math.ceil(Math.min(width, textW)) + 2 * padding;
    ctx.save();
    ctx.fillStyle = "#fafafa";
    ctx.strokeStyle = "#dedede";
    ctx.shadowColor = "rgba(0, 0, 0, 0.17)";
    ctx.shadowBlur = 4 * ctx.getTransform().a;
    ctx.beginPath();
    ctx.roundRect(cards.x, cards.y + offset, cardW, cards.height + extraH, Math.round(cards.height / 5));
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.stroke();
    ctx.restore();
    ctx.fillStyle = "#000";
    rows.forEach((row, idx) => ctx.fillText(row, x, baseline + offset + idx * rowHeight, width));
    offset += lineHeight + extraH;
  }
}

/** Composite one product image + SKU metadata into a SKU Layout template (faithful to Hengguang sku-batch.js). */
export async function renderSkuComposite(template, productSource, options = {}) {
  const { width, height } = parseCoverSize(options.size || "1440×1440");
  const photoFit = options.fit || "cover";
  const row = {
    style: String(options.style || "").trim(),
    color: String(options.color || "").trim(),
    size: String(options.skuSize || "").replace(/\s*(?:mm|毫米)$/i, "").trim(),
    charmSize: String(options.charmSize || "").replace(/\s*(?:mm|毫米)$/i, "").trim()
  };

  const [background, product] = await Promise.all([
    loadImageFromSource(template.blank),
    productSource ? loadImageFromSource(productSource) : Promise.resolve(null)
  ]);

  const fixedLayout = getSkuLayout(template.skuLayout);
  const logicalW = fixedLayout?.size ?? 1200;
  const logicalH = fixedLayout ? logicalW : Math.max(600, logicalW * height / width);

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);
  ctx.imageSmoothingQuality = "high";

  const frameScale = Math.min(width / logicalW, height / logicalH);
  ctx.translate((width - logicalW * frameScale) / 2, (height - logicalH * frameScale) / 2);
  ctx.scale(frameScale, frameScale);

  const contain = (img, x, y, w, h) => {
    const s = Math.min(w / img.naturalWidth, h / img.naturalHeight);
    const dw = img.naturalWidth * s, dh = img.naturalHeight * s;
    ctx.drawImage(img, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
  };
  if (background) contain(background, 0, 0, logicalW, logicalH);

  if (fixedLayout) {
    const { photo, text, size } = fixedLayout;
    const { x, y, width: pw, height: ph, radius } = photo;
    const measurement = fixedLayout.measurement?.label ?? text.sizeLabel ?? "头部";
    const measuredSize = row.size ? `${row.size} mm` : "";
    const style = row.style ? (text.styleLabel ? `${text.styleLabel}：${row.style}` : row.style) : "";
    const linesAbove = [style];
    if (row.color) linesAbove.push(text.cards ? row.color : `颜色：${row.color}`);
    if (fixedLayout.hasCharmSize && row.charmSize) linesAbove.push(`吊坠：${row.charmSize} mm`);
    const lines = [...linesAbove, measuredSize ? `${measurement}：${measuredSize}` : "", ...(text.finalLines ?? [])];

    const sep = text.separator;
    const origFirst = text.firstBaseline ?? (text.cards ? text.baseline : text.baseline - text.lineHeight * linesAbove.length);
    const lastBase = origFirst + text.lineHeight * (lines.length - 1);
    const sharesCol = text.x < x + pw && text.x + text.width > x;
    const photoBottom = y + ph;
    const textOverPhoto = sharesCol && origFirst - text.fontSize < photoBottom && lastBase > y;

    const activeLines = textOverPhoto ? lines.filter(Boolean) : lines;
    const compact = textOverPhoto && activeLines.length >= 4;
    const fontSize = Math.round(compact ? text.fontSize * 0.88 : text.fontSize);
    const origLh = Math.round(compact ? text.lineHeight * 0.74 : text.lineHeight);
    const gaps = Math.max(0, activeLines.length - 1);
    const textBelowPhoto = sharesCol && origFirst - text.fontSize >= photoBottom;
    const firstAllowed = (textBelowPhoto ? photoBottom : 0) + Math.ceil(fontSize * 0.9);
    const lastAllowed = size - 4 - Math.max(Math.ceil(fontSize * 0.25), sep ? sep.offset + Math.max(0, sep.rise) : 0);
    const lineHeight = Math.min(Math.round(origLh * SKU_LINE_SPACING), Math.floor((lastAllowed - firstAllowed) / Math.max(1, gaps)));
    const prefFirst = textOverPhoto ? lastBase - lineHeight * gaps : origFirst - Math.round((lineHeight - origLh) * gaps / 2);
    const firstBase = Math.max(firstAllowed, Math.min(prefFirst, lastAllowed - lineHeight * gaps));
    const blockTop = firstBase - fontSize;
    const upwardShift = textOverPhoto && activeLines.length ? ph * (compact ? 0.08 : 0.055) : 0;

    ctx.save();
    if (radius) { ctx.beginPath(); ctx.roundRect(x, y, pw, ph, radius); ctx.clip(); }
    ctx.fillStyle = photo.background;
    ctx.fillRect(x, y, pw, ph);
    if (product) drawCoverPhoto(ctx, product, x, y, pw, ph, photoFit, upwardShift);
    ctx.restore();

    if (text.cards) {
      drawSkuCards(ctx, text, lines.filter(Boolean), background);
    } else {
      if (text.clear) { ctx.fillStyle = photo.background; ctx.fillRect(...text.clear); }
      if (activeLines.length) {
        ctx.font = `${fontSize}px "Microsoft YaHei", "PingFang SC", sans-serif`;
        const vote = activeLines.reduce((acc, line, idx) => {
          if (!line) return acc;
          const b = firstBase + idx * lineHeight;
          const lw = Math.min(text.width, ctx.measureText(line).width);
          const col = skuTextColor(ctx, text.x, b - fontSize, lw, fontSize + (sep?.offset ?? 0));
          return acc + (col === "#fff" ? 1 : -1);
        }, 0);
        const blockH = fontSize + lineHeight * (activeLines.length - 1);
        ctx.fillStyle = vote === 0 ? skuTextColor(ctx, text.x, blockTop, text.width, blockH) : vote > 0 ? "#fff" : "#000";
        activeLines.forEach((line, idx) => {
          if (!line) return;
          const b = firstBase + idx * lineHeight;
          ctx.fillText(line, text.x, b, text.width);
          if (sep) {
            ctx.save();
            ctx.strokeStyle = ctx.fillStyle;
            ctx.lineWidth = 1;
            ctx.setLineDash([4, 3]);
            ctx.beginPath();
            ctx.moveTo(sep.x, b + sep.offset);
            ctx.lineTo(sep.x + (idx === activeLines.length - 1 ? sep.finalWidth : sep.fieldWidth), b + sep.offset + sep.rise);
            ctx.stroke();
            ctx.restore();
          }
        });
      }
    }
  } else if (product) {
    // Fallback for custom uploaded SKU blank overlay
    drawCoverPhoto(ctx, product, 0, 0, logicalW, logicalH, photoFit);
    if (background) contain(background, 0, 0, logicalW, logicalH);
  }

  return await new Promise((resolve, reject) => {
    canvas.toBlob(b => (b ? resolve(b) : reject(new Error("SKU 套版导出失败。"))), "image/png");
  });
}
