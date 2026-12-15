"use strict";
const { createCanvas, GlobalFonts, loadImage } = require("@napi-rs/canvas");
const { inspectImage } = require("./image-content");
const { withCanvasRenderer } = require("./canvas-render-queue");

// A Studio set also crops its source and may overlay a dimension ring. Pass the
// draw function directly so these steps can share one slot without queuing twice.
function withSceneRenderer(task) {
  return withCanvasRenderer(() => task(drawLayout));
}

function renderLayout(input) {
  return withSceneRenderer(draw => draw(input));
}

const ink = "#153D35";
const ivory = "#FAF8F1";
const gold = "#AE884B";
const silk = "#E2CA96";
const serif = ["Noto Serif CJK SC", "Source Han Serif SC", "Songti SC", "SimSun", "Noto Sans SC", "Microsoft YaHei"]
  .find(font => GlobalFonts.has(font));
const caption = ["Microsoft YaHei", "Noto Sans SC", "Noto Sans CJK SC", "PingFang SC"]
  .find(font => GlobalFonts.has(font));
const figures = '"Georgia", "Times New Roman", serif';

// Align the visible ink, so a numeral and a Chinese caption share an optical centre.
function text(ctx, value, x, y, px, spacing, color = ink, numeric = false, maxWidth = Infinity) {
  const face = px <= 36 ? caption || serif : serif || caption;
  ctx.font = px + "px " + (numeric ? figures : JSON.stringify(face));
  ctx.letterSpacing = spacing + "px";
  ctx.fillStyle = color;
  // Keep variable-length names inside the existing rule and border positions.
  if (ctx.measureText(value).width > maxWidth) {
    const scale = maxWidth / ctx.measureText(value).width;
    ctx.font = Math.floor(px * scale) + "px " + (numeric ? figures : JSON.stringify(face));
    ctx.letterSpacing = (spacing * scale) + "px";
  }
  const box = ctx.measureText(value);
  const left = x - (box.width - spacing) / 2;
  const baseline = y + (box.actualBoundingBoxAscent - box.actualBoundingBoxDescent) / 2;
  ctx.fillText(value, left, baseline);
  if (!numeric && face === serif && px > 45) {
    ctx.strokeStyle = color;
    ctx.lineWidth = 0.8;
    ctx.strokeText(value, left, baseline);
  }
}

function rule(ctx, x1, x2, y) {
  ctx.fillStyle = gold;
  ctx.fillRect(x1, y - 1, x2 - x1, 2);
}

function sparkle(ctx, x, y, r, color = gold) {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(x, y - r);
  ctx.quadraticCurveTo(x + 2, y - 2, x + r * 0.8, y);
  ctx.quadraticCurveTo(x + 2, y + 2, x, y + r);
  ctx.quadraticCurveTo(x - 2, y + 2, x - r * 0.8, y);
  ctx.quadraticCurveTo(x - 2, y - 2, x, y - r);
  ctx.fill();
}

function main(ctx, { title, name, number, size }) {
  text(ctx, title, 167, 1374, 36, 9, ink, false, 216);
  sparkle(ctx, 300, 1374, 16);
  text(ctx, number, 370, 1374, 42, 2, gold, true);
  rule(ctx, 432, 499, 1374);
  text(ctx, name, 720, 1374, 66, 14, ink, false, 400);
  rule(ctx, 941, 1008, 1374);
  text(ctx, "尺寸", 1102, 1374, 33, 7);
  text(ctx, size, 1280, 1374, 54, 2, ink, true, 234);
}

function sku(ctx, { title, name, number, size }) {
  ctx.fillStyle = ink;
  ctx.fillRect(0, 1040, 1200, 160);
  text(ctx, number, 114, 1120, 66, 2, silk, true);
  ctx.fillStyle = gold;
  ctx.fillRect(201, 1074, 2, 92);
  text(ctx, title, 375, 1085, 26, 6, silk, false, 290);
  text(ctx, name, 375, 1146, 51, 7, ivory, false, 290);
  rule(ctx, 562, 666, 1120);
  sparkle(ctx, 696, 1120, 17, silk);
  rule(ctx, 726, 830, 1120);
  text(ctx, "尺寸", 1000, 1085, 26, 6, silk);
  text(ctx, size, 1000, 1145, 61, 2, ivory, true, 294);
}

function detail(ctx, { title, name, number, size }) {
  text(ctx, title, 149, 60, 40, 12, ink, false, 234);
  rule(ctx, 299, 893, 60);
  sparkle(ctx, 929, 60, 17);
  text(ctx, "款式", 1016, 60, 29, 6);
  text(ctx, number, 1120, 60, 44, 2, ink, true);
  text(ctx, name, 600, 1324, 76, 15);
  rule(ctx, 302, 440, 1427);
  text(ctx, "尺寸", 530, 1427, 31, 5);
  text(ctx, size, 663, 1427, 45, 1, ink, true, 169);
  rule(ctx, 760, 898, 1427);
}

const layouts = {
  main: { width: 1440, height: 1440, top: 34, side: 1276, draw: main },
  sku: { width: 1200, height: 1200, top: 16, side: 1024, draw: sku },
  detail: { width: 1200, height: 1500, top: 120, side: 1110, draw: detail }
};

async function drawLayout({ kind, photo, name, number, size, title, frame = 1 }) {
  if (!Object.hasOwn(layouts, kind)) throw Error("请选择主图、规格图或详情图。");
  if (!serif && !caption) throw Error("请先安装中文字体。");
  if (!Buffer.isBuffer(photo)) throw Error("套版需要本地图片二进制。");
  const original = inspectImage(photo);
  if (original.width !== original.height) throw Error("套版需要方形场景图。");
  if (!Number.isFinite(frame) || frame < 0.25 || frame > 1) throw Error("请核对取景范围。");
  if (!title || !name || !number || !size) throw Error("请核对系列、款名、编号和尺寸。");

  const { width, height, top, side, draw } = layouts[kind];
  const image = await loadImage(photo);
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = ivory;
  ctx.fillRect(0, 0, width, height);
  draw(ctx, { name, number, size, title });
  // Apply the reviewed framing at layout time. The source file stays intact.
  ctx.imageSmoothingQuality = "high";
  const area = Math.round(image.width * frame), offset = Math.floor((image.width-area)/2);
  ctx.drawImage(image, offset, offset, area, area, (width - side) / 2, top, side, side);
  return canvas.encode("png");
}

module.exports = { renderLayout, withSceneRenderer };
