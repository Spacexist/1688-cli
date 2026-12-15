import { getBlob, safeUrl } from "./assets.js";
import { drawCoverComposite, drawSkuComposite } from "../../../shared/cover-composite.mjs";
export { SKU_LAYOUTS, getSkuLayout, parseCoverSize } from "../../../shared/cover-composite.mjs";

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

function createCanvas(width, height) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function exportImage(canvas, mime, label) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error(label + "套版导出失败。")), mime, 0.94);
  });
}

export async function renderCoverComposite(template, productSource, options = {}) {
  const [blank, product, mark] = await Promise.all([
    loadImageFromSource(template.blank),
    loadImageFromSource(productSource),
    template.photoLayout?.mark ? loadImageFromSource(template.photoLayout.mark) : null
  ]);
  return exportImage(drawCoverComposite(createCanvas, template, blank, product, mark, options), "image/jpeg", "主图");
}

export async function renderSkuComposite(template, productSource, options = {}) {
  const [background, product] = await Promise.all([
    loadImageFromSource(template.blank),
    productSource ? loadImageFromSource(productSource) : null
  ]);
  return exportImage(drawSkuComposite(createCanvas, template, background, product, options), "image/png", "SKU ");
}
