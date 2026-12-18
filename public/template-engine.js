// Exact Canvas rendering engine ported from 恒光饰品工作台 (cover-render.js + sku-batch.js)
// Supports all 11 Main Cover templates, 33 SKU templates, custom transparent PNGs, and optional pan/zoom transform.

const imgCache = new Map();

export async function loadImage(src) {
  if (imgCache.has(src)) return imgCache.get(src);
  const p = new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`加载图片失败：${src}`));
    img.src = src;
  });
  imgCache.set(src, p);
  try {
    return await p;
  } catch (err) {
    imgCache.delete(src);
    throw err;
  }
}

const linearRgb = Array.from({ length: 256 }, (_, value) => {
  const c = value / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
});

function coverColumnBounds(width, layout) {
  const startFraction = layout?.columnStartFraction ?? 0;
  const endFraction = startFraction + (layout?.columnFraction ?? 1);
  const x = Math.round(width * startFraction);
  return { x, width: Math.max(1, Math.round(width * endFraction) - x) };
}

function drawCoverPhoto(ctx, original, left, top, width, height, fit = 'cover', upwardShift = 0, transform = null) {
  const userZoom = Math.max(0.5, Math.min(2.5, Number(transform?.zoom || 1)));
  const offXPct = Number(transform?.offsetX || 0); // -50..50
  const offYPct = Number(transform?.offsetY || 0); // -50..50

  ctx.save();
  ctx.beginPath();
  ctx.rect(left, top, width, height);
  ctx.clip();

  if (fit === 'cover') {
    const baseScale = Math.max(width / original.naturalWidth, height / original.naturalHeight);
    const autoScale = Math.max(baseScale, Math.min(baseScale * 1.06, (height + 2 * upwardShift) / original.naturalHeight));
    const scale = autoScale * userZoom;
    const drawW = original.naturalWidth * scale;
    const drawH = original.naturalHeight * scale;
    const dx = left + (width - drawW) / 2 + (offXPct / 100) * width;
    const dy = top + (height - drawH) / 2 - upwardShift + (offYPct / 100) * height;
    ctx.drawImage(original, dx, dy, drawW, drawH);
    ctx.restore();
    return;
  }

  const scale = Math.min(width / original.naturalWidth, height / original.naturalHeight) * userZoom;
  const drawW = original.naturalWidth * scale;
  const drawH = original.naturalHeight * scale;
  const dx = left + (width - drawW) / 2 + (offXPct / 100) * width;
  const dy = top + Math.max(0, (height - drawH) / 2 - upwardShift) + (offYPct / 100) * height;
  ctx.drawImage(original, dx, dy, drawW, drawH);
  ctx.restore();
}

function prepareCoverContrast(templateImg, textRegions) {
  const canvas = document.createElement('canvas');
  canvas.width = templateImg.naturalWidth;
  canvas.height = templateImg.naturalHeight;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.drawImage(templateImg, 0, 0);
  const lines = textRegions.map(({ x, y, width, height }) => {
    const black = context.getImageData(x, y, width, height);
    const white = context.createImageData(width, height);
    white.data.fill(255);
    for (let offset = 3; offset < white.data.length; offset += 4) {
      white.data[offset] = black.data[offset];
    }
    return { x, y, black, white };
  });
  return { canvas, context, lines };
}

function prefersWhiteText(ctx, mask, x, y, width, height, darkLuminance = 0.179) {
  const cw = ctx.canvas.width;
  const ch = ctx.canvas.height;
  const sx = Math.max(0, Math.min(cw - 1, Math.floor(x)));
  const sy = Math.max(0, Math.min(ch - 1, Math.floor(y)));
  const sw = Math.max(1, Math.min(cw - sx, Math.ceil(width)));
  const sh = Math.max(1, Math.min(ch - sy, Math.ceil(height)));
  const { data } = ctx.getImageData(sx, sy, sw, sh);
  let balance = 0;
  for (let row = 0; row < mask.height; row++) {
    const photoRow = Math.floor(row * sh / mask.height);
    for (let col = 0; col < mask.width; col++) {
      const alpha = mask.data[(row * mask.width + col) * 4 + 3];
      if (!alpha) continue;
      const pixel = (photoRow * sw + Math.floor(col * sw / mask.width)) * 4;
      const lum = 0.2126 * linearRgb[data[pixel]]
        + 0.7152 * linearRgb[data[pixel + 1]]
        + 0.0722 * linearRgb[data[pixel + 2]];
      balance += lum < darkLuminance ? alpha : -alpha;
    }
  }
  return balance > 0;
}

const skuTextSamples = { width: 16, height: 12, data: new Uint8Array(16 * 12 * 4).fill(255) };
const skuLineSpacing = 1.15;
const skuDarkLuminance = 0.24;

function skuTextColor(ctx, x, y, width, height) {
  const { a: scaleX, d: scaleY, e: offsetX, f: offsetY } = ctx.getTransform();
  try {
    const white = prefersWhiteText(
      ctx,
      skuTextSamples,
      Math.floor(offsetX + x * scaleX),
      Math.floor(offsetY + y * scaleY),
      Math.max(1, Math.ceil(width * scaleX)),
      Math.max(1, Math.ceil(height * scaleY)),
      skuDarkLuminance
    );
    return white ? '#fff' : '#000';
  } catch {
    return '#000';
  }
}

function drawSkuCards(ctx, text, lines, background) {
  const { cards, x, baseline, lineHeight, fontSize, width } = text;
  const [iconX, iconY, iconSize] = cards.icon;
  const padding = x - cards.x;
  const rowHeight = Math.round(cards.height * 0.8);
  ctx.fillStyle = cards.background ?? '#fff';
  ctx.fillRect(...cards.clear);
  ctx.font = `${fontSize}px "Microsoft YaHei", "PingFang SC", sans-serif`;
  let offset = 0;
  for (const line of lines) {
    const rows = Array.isArray(line) ? line : [line];
    const extraHeight = rowHeight * (rows.length - 1);
    ctx.drawImage(background, iconX, iconY, iconSize, iconSize, iconX, iconY + offset, iconSize, iconSize);
    const textWidth = Math.max(...rows.map(row => ctx.measureText(row).width));
    const cardWidth = Math.ceil(Math.min(width, textWidth)) + 2 * padding;
    ctx.save();
    ctx.fillStyle = '#fafafa';
    ctx.strokeStyle = '#dedede';
    ctx.shadowColor = 'rgba(0, 0, 0, 0.17)';
    ctx.shadowBlur = 4 * ctx.getTransform().a;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(cards.x, cards.y + offset, cardWidth, cards.height + extraHeight, Math.round(cards.height / 5));
    else ctx.rect(cards.x, cards.y + offset, cardWidth, cards.height + extraHeight);
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.stroke();
    ctx.restore();
    ctx.fillStyle = '#000';
    rows.forEach((row, index) => ctx.fillText(row, x, baseline + offset + index * rowHeight, width));
    offset += lineHeight + extraHeight;
  }
}

function drawSkuTemplate(ctx, layout, row, background, product, transform) {
  const { photo, text, size } = layout;
  const { x, y, width, height, radius } = photo;
  const measurement = layout.measurement?.label ?? text.sizeLabel ?? '头部';
  const measuredSize = row.size ? `${String(row.size).replace(/\s*mm$/i, '').trim()} mm` : '';
  const style = row.style ? (text.styleLabel ? `${text.styleLabel}：${row.style}` : row.style) : '';
  const linesAboveSize = [style];
  if (row.color) linesAboveSize.push(text.cards ? row.color : `颜色：${row.color}`);
  if (layout.hasCharmSize && row.charmSize) linesAboveSize.push(`吊坠：${String(row.charmSize).replace(/\s*mm$/i, '').trim()} mm`);
  const lines = [...linesAboveSize, measuredSize && `${measurement}：${measuredSize}`, ...(text.finalLines ?? [])];

  const separator = text.separator;
  const originalFirst = text.firstBaseline ?? (text.cards ? text.baseline : text.baseline - text.lineHeight * linesAboveSize.length);
  const lastBaseline = originalFirst + text.lineHeight * (lines.length - 1);
  const sharesPhotoColumn = text.x < x + width && text.x + text.width > x;
  const photoBottom = y + height;
  const textOverPhoto = sharesPhotoColumn && originalFirst - text.fontSize < photoBottom && lastBaseline > y;

  const activeLines = textOverPhoto ? lines.filter(Boolean) : lines;
  const compact = textOverPhoto && activeLines.length >= 4;
  const fontSize = Math.round(compact ? text.fontSize * 0.88 : text.fontSize);
  const originalLineHeight = Math.round(compact ? text.lineHeight * 0.74 : text.lineHeight);
  const gaps = Math.max(0, activeLines.length - 1);
  const textBelowPhoto = sharesPhotoColumn && originalFirst - text.fontSize >= photoBottom;
  const firstAllowed = (textBelowPhoto ? photoBottom : 0) + Math.ceil(fontSize * 0.9);
  const lastAllowed = size - 4 - Math.max(Math.ceil(fontSize * 0.25), separator ? separator.offset + Math.max(0, separator.rise) : 0);
  const lineHeight = Math.min(Math.round(originalLineHeight * skuLineSpacing), Math.floor((lastAllowed - firstAllowed) / Math.max(1, gaps)));
  const preferredFirst = textOverPhoto
    ? lastBaseline - lineHeight * gaps
    : originalFirst - Math.round((lineHeight - originalLineHeight) * gaps / 2);
  const firstBaseline = Math.max(firstAllowed, Math.min(preferredFirst, lastAllowed - lineHeight * gaps));
  const blockTop = firstBaseline - fontSize;
  const upwardShift = textOverPhoto && activeLines.length ? height * (compact ? 0.08 : 0.055) : 0;

  ctx.save();
  if (radius) {
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x, y, width, height, radius);
    else ctx.rect(x, y, width, height);
    ctx.clip();
  }
  ctx.fillStyle = photo.background;
  ctx.fillRect(x, y, width, height);
  if (product) {
    drawCoverPhoto(ctx, product, x, y, width, height, 'cover', upwardShift, transform);
  }
  ctx.restore();

  if (text.cards) {
    drawSkuCards(ctx, text, lines.filter(Boolean), background);
    return;
  }
  if (text.clear) {
    ctx.fillStyle = photo.background;
    ctx.fillRect(...text.clear);
  }
  if (!activeLines.length) return;
  ctx.font = `${fontSize}px "Microsoft YaHei", "PingFang SC", sans-serif`;
  const vote = activeLines.reduce((total, line, index) => {
    if (!line) return total;
    const baseline = firstBaseline + index * lineHeight;
    const lineWidth = Math.min(text.width, ctx.measureText(line).width);
    const color = skuTextColor(ctx, text.x, baseline - fontSize, lineWidth, fontSize + (separator?.offset ?? 0));
    return total + (color === '#fff' ? 1 : -1);
  }, 0);
  const blockHeight = fontSize + lineHeight * (activeLines.length - 1);
  ctx.fillStyle = vote === 0 ? skuTextColor(ctx, text.x, blockTop, text.width, blockHeight) : vote > 0 ? '#fff' : '#000';
  for (const [index, line] of activeLines.entries()) {
    if (!line) continue;
    const baseline = firstBaseline + index * lineHeight;
    ctx.fillText(line, text.x, baseline, text.width);
    if (separator) {
      const { x: left, fieldWidth, finalWidth, offset, rise } = separator;
      ctx.save();
      ctx.strokeStyle = ctx.fillStyle;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(left, baseline + offset);
      ctx.lineTo(left + (index === activeLines.length - 1 ? finalWidth : fieldWidth), baseline + offset + rise);
      ctx.stroke();
      ctx.restore();
    }
  }
}

/**
 * Render ANY template (Main Cover / SKU / Custom Transparent PNG) onto a product photo!
 * Returns JPEG DataURL (1200x1200).
 */
export async function renderTemplateToDataUrl({ template, photoUrl, skuFields = {}, transform = null, outputSize = 1200 }) {
  const [tplImg, photoImg] = await Promise.all([
    loadImage(template.blank),
    loadImage(photoUrl)
  ]);

  const canvas = document.createElement('canvas');
  canvas.width = outputSize;
  canvas.height = outputSize;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, outputSize, outputSize);
  ctx.imageSmoothingQuality = 'high';

  // Case 1: SKU Template with fixed layout coordinates
  if (template.kind === 'sku' && template.skuLayout) {
    const layout = template.skuLayout;
    const size = layout.size || 1200;
    const frameScale = outputSize / size;
    ctx.save();
    ctx.scale(frameScale, frameScale);
    const scale = Math.min(size / tplImg.naturalWidth, size / tplImg.naturalHeight);
    const dw = tplImg.naturalWidth * scale;
    const dh = tplImg.naturalHeight * scale;
    ctx.drawImage(tplImg, (size - dw) / 2, (size - dh) / 2, dw, dh);
    drawSkuTemplate(ctx, layout, skuFields || {}, tplImg, photoImg, transform);
    ctx.restore();
    return canvas.toDataURL('image/jpeg', 0.92);
  }

  // Case 2: Main Cover Template (Overlay / Split Column / Footer Band) or Custom Transparent PNG
  const layout = template.photoLayout || { fit: 'cover', overlay: true };
  const photoFraction = template.photoFraction ?? 1;
  const imageHeight = Math.round(tplImg.naturalHeight * photoFraction);

  if (layout.columnFraction || layout.overlay) {
    const scale = Math.min(outputSize / tplImg.naturalWidth, outputSize / tplImg.naturalHeight);
    const tplW = Math.round(tplImg.naturalWidth * scale);
    const tplH = Math.round(tplImg.naturalHeight * scale);
    const left = Math.round((outputSize - tplW) / 2);
    const top = Math.round((outputSize - tplH) / 2);
    const col = coverColumnBounds(tplW, layout);
    const photoLeft = left + col.x;
    const photoH = layout.overlay
      ? Math.max(1, Math.round(tplH * imageHeight / tplImg.naturalHeight))
      : tplH;

    if (!layout.overlay) {
      ctx.drawImage(tplImg, left, top, tplW, tplH);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(photoLeft, top, col.width, photoH);
    }
    drawCoverPhoto(ctx, photoImg, photoLeft, top, col.width, photoH, layout.fit || 'cover', 0, transform);

    if (layout.overlay) {
      let overlaySource = tplImg;
      if (Array.isArray(layout.contrastText) && layout.contrastText.length) {
        const contrast = prepareCoverContrast(tplImg, layout.contrastText);
        for (const { x, y, black, white } of contrast.lines) {
          const useWhite = prefersWhiteText(
            ctx,
            black,
            left + Math.round(x * scale),
            top + Math.round(y * scale),
            Math.max(1, Math.round(black.width * scale)),
            Math.max(1, Math.round(black.height * scale))
          );
          contrast.context.putImageData(useWhite ? white : black, x, y);
        }
        overlaySource = contrast.canvas;
      }
      ctx.drawImage(overlaySource, left, top, tplW, tplH);
    }

    if (layout.mark) {
      const markImg = await loadImage(layout.mark);
      ctx.drawImage(
        markImg,
        left + (layout.markX || 0) * scale,
        top + (layout.markY || 0) * scale,
        markImg.naturalWidth * scale,
        markImg.naturalHeight * scale
      );
    }
  } else {
    // Bottom footer band template (e.g. 恒光直杆耳扣/双头外螺纹/外螺纹)
    const footerH = tplImg.naturalHeight - imageHeight;
    const footerScale = Math.min(outputSize / tplImg.naturalWidth, outputSize / tplImg.naturalHeight);
    const footerW = Math.round(tplImg.naturalWidth * footerScale);
    const footerOutH = Math.max(1, Math.round(footerH * footerScale));
    const photoH = outputSize - footerOutH;
    drawCoverPhoto(ctx, photoImg, 0, 0, outputSize, photoH, layout.fit || 'cover', 0, transform);
    ctx.drawImage(
      tplImg,
      0, imageHeight, tplImg.naturalWidth, footerH,
      Math.round((outputSize - footerW) / 2), photoH, footerW, footerOutH
    );
  }

  return canvas.toDataURL('image/jpeg', 0.92);
}
