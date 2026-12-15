const crypto = require("node:crypto");
const zlib = require("node:zlib");
const { downloadError } = require("./safe-image-download");

const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
function invalid(message = "图片内容损坏或传输不完整。") { throw downloadError(message, "IMAGE_CONTENT_INVALID"); }
function crc32(bytes) { return zlib.crc32(bytes); }
function validatePng(buffer) {
  let width, height, bitDepth, color, interlace, palette = false, ended = false, afterIdat = false;
  const chunks = [];
  for (let offset = 8; offset < buffer.length;) {
    if (offset + 12 > buffer.length) invalid();
    const length = buffer.readUInt32BE(offset), type = buffer.toString("ascii", offset + 4, offset + 8), end = offset + length + 12;
    if (!/^[A-Za-z]{4}$/.test(type) || end > buffer.length || crc32(buffer.subarray(offset + 4, end - 4)) !== buffer.readUInt32BE(end - 4)) invalid("PNG 图片分块或 CRC 校验失败。");
    const data = buffer.subarray(offset + 8, end - 4);
    if (offset === 8 && (type !== "IHDR" || length !== 13)) invalid();
    if (type === "IHDR") {
      if (offset !== 8 || length !== 13) invalid();
      width = data.readUInt32BE(0); height = data.readUInt32BE(4); bitDepth = data[8]; color = data[9]; interlace = data[12];
      const depths = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
      if (!width || !height || width * height > 40000000 || !depths[color]?.includes(bitDepth) || data[10] !== 0 || data[11] !== 0 || interlace > 1) invalid();
    } else if (type === "PLTE") {
      if (palette || chunks.length || !length || length % 3 || length > 768 || (color === 3 && length / 3 > 2 ** bitDepth)) invalid();
      palette = true;
    } else if (type === "IDAT") {
      if (afterIdat || (color === 3 && !palette)) invalid();
      chunks.push(data);
    } else if (type === "IEND") {
      if (length || !chunks.length) invalid();
      ended = true;
      break;
    } else {
      if (chunks.length) afterIdat = true;
      // An unknown critical chunk cannot safely be interpreted by this validator.
      if (type[0] === type[0].toUpperCase()) invalid("PNG 包含不支持的关键分块。");
    }
    offset = end;
  }
  if (!ended) invalid("PNG 图片缺少完整结尾。");
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[color];
  const passes = interlace ? [[0,0,8,8],[4,0,8,8],[0,4,4,8],[2,0,4,4],[0,2,2,4],[1,0,2,2],[0,1,1,2]] : [[0,0,1,1]];
  const rows = passes.map(([x, y, dx, dy]) => { const w = Math.max(0, Math.ceil((width - x) / dx)), h = Math.max(0, Math.ceil((height - y) / dy)); return { count: w ? h : 0, bytes: Math.ceil(w * channels * bitDepth / 8) }; });
  const expected = rows.reduce((sum, row) => sum + row.count * (row.bytes + 1), 0);
  if (expected > 160 * 1024 * 1024) invalid("PNG 解码后体积过大。");
  const compressed = Buffer.concat(chunks);
  let decoded;
  try { const result = zlib.inflateSync(compressed, { maxOutputLength: expected + 1, info: true }); decoded = result.buffer; if (result.engine.bytesWritten !== compressed.length) invalid(); }
  catch (_) { invalid("PNG 像素数据不完整或无法解压。"); }
  if (decoded.length !== expected) invalid("PNG 像素数据与声明尺寸不一致。");
  let offset = 0;
  for (const row of rows) for (let line = 0; line < row.count; line++) { if (decoded[offset] > 4) invalid("PNG 像素行过滤器无效。"); offset += row.bytes + 1; }
  return { width, height };
}
function validateJpeg(buffer) {
  let offset = 2, width = 0, height = 0, frame = false, scan = false, quantization = false, entropyBytes = 0;
  while (offset < buffer.length) {
    if (buffer[offset++] !== 255) invalid();
    while (offset < buffer.length && buffer[offset] === 255) offset++;
    if (offset >= buffer.length) break;
    const marker = buffer[offset++];
    if (marker === 217) { if (!frame || !scan || !quantization || !entropyBytes) invalid(); return { width, height }; }
    if (marker === 0 || marker === 216 || marker >= 208 && marker <= 215 || offset + 2 > buffer.length) invalid();
    if (marker === 1) continue;
    const length = buffer.readUInt16BE(offset), end = offset + length;
    if (length < 2 || end > buffer.length) invalid();
    if ([192,193,194,195,197,198,199,201,202,203,205,206,207].includes(marker)) {
      if (frame || length < 11) invalid();
      const components = buffer[offset + 7];
      if (components < 1 || components > 4 || length !== 8 + 3 * components) invalid();
      height = buffer.readUInt16BE(offset + 3); width = buffer.readUInt16BE(offset + 5); frame = true;
    }
    if (marker === 220 && length === 4 && frame && !height) { height = buffer.readUInt16BE(offset + 2); }
    if (marker === 219) { if (length < 67) invalid(); quantization = true; }
    offset = end;
    if (marker === 218) {
      if (!frame || length < 8 || length !== 6 + 2 * buffer[end - length + 2]) invalid();
      scan = true;
      const start = offset;
      while (offset < buffer.length) {
        if (buffer[offset] !== 255) { offset++; continue; }
        const next = buffer[offset + 1];
        if (next === 0 || next >= 208 && next <= 215) { offset += 2; continue; }
        if (next === 255) { offset++; continue; }
        break;
      }
      entropyBytes += offset - start;
    }
  }
  invalid("JPEG 图片缺少完整结尾。");
}
function validateGifPixels(data, minimum, count, colors) {
  if (minimum < 2 || minimum > 8) invalid();
  const clear = 1 << minimum, end = clear + 1, prefix = new Uint16Array(4096), suffix = new Uint8Array(4096);
  let bits = minimum + 1, next = end + 1, bit = 0, previous = -1, first = 0, produced = 0, ended = false;
  while (bit + bits <= data.length * 8) {
    let code = 0;
    for (let index = 0; index < bits; index++) code |= ((data[(bit + index) >> 3] >> ((bit + index) & 7)) & 1) << index;
    bit += bits;
    if (code === clear) { bits = minimum + 1; next = end + 1; previous = -1; continue; }
    if (code === end) { ended = true; break; }
    const input = code, stack = [];
    if (code > next || code >= 4096) invalid("GIF LZW 数据无效。");
    if (code === next) { if (previous < 0) invalid(); stack.push(first); code = previous; }
    while (code >= clear) { if (code >= next || stack.length >= 4096) invalid(); stack.push(suffix[code]); code = prefix[code]; }
    first = code; stack.push(first);
    if (stack.some(value => value >= colors) || (produced += stack.length) > count) invalid("GIF 像素数据与尺寸不一致。");
    if (previous >= 0 && next < 4096) { prefix[next] = previous; suffix[next] = first; next++; if (next === 1 << bits && bits < 12) bits++; }
    previous = input;
  }
  if (!ended || produced !== count) invalid("GIF 像素数据未完整传输。");
}
function validateGif(buffer) {
  if (buffer.length < 14) invalid();
  const width = buffer.readUInt16LE(6), height = buffer.readUInt16LE(8), packed = buffer[10];
  const globalColors = packed & 128 ? 1 << ((packed & 7) + 1) : 0;
  let offset = 13 + globalColors * 3, frames = 0, pixels = 0;
  function blocks() {
    const chunks = [];
    for (;;) { if (offset >= buffer.length) invalid(); const length = buffer[offset++]; if (!length) return Buffer.concat(chunks); if (offset + length > buffer.length) invalid(); chunks.push(buffer.subarray(offset, offset + length)); offset += length; }
  }
  while (offset < buffer.length) {
    const marker = buffer[offset++];
    if (marker === 59) { if (!frames) invalid(); return { width, height }; }
    if (marker === 33) { if (offset >= buffer.length) invalid(); offset++; blocks(); continue; }
    if (marker !== 44 || offset + 9 > buffer.length) invalid();
    const x = buffer.readUInt16LE(offset), y = buffer.readUInt16LE(offset + 2), w = buffer.readUInt16LE(offset + 4), h = buffer.readUInt16LE(offset + 6), flags = buffer[offset + 8]; offset += 9;
    if (!w || !h || x + w > width || y + h > height || (pixels += w * h) > 40000000) invalid("GIF 画面尺寸无效或解码体积过大。");
    const localColors = flags & 128 ? 1 << ((flags & 7) + 1) : 0, colors = localColors || globalColors;
    offset += localColors * 3;
    if (!colors || offset >= buffer.length) invalid();
    const minimum = buffer[offset++]; validateGifPixels(blocks(), minimum, w * h, colors); frames++;
  }
  invalid("GIF 图片缺少完整结尾。");
}
function validateWebp(buffer, allowAnimation = true) {
  const riffEnd = buffer.readUInt32LE(4) + 8;
  if (riffEnd < 12 || riffEnd > buffer.length) invalid("WebP 图片长度不完整。");
  let width = 0, height = 0, image = false;
  for (let offset = 12; offset < riffEnd;) {
    if (offset + 8 > riffEnd) invalid();
    const type = buffer.toString("ascii", offset, offset + 4), length = buffer.readUInt32LE(offset + 4), start = offset + 8, end = start + length;
    if (end > riffEnd) invalid();
    if (type === "VP8X") { if (offset !== 12 || length !== 10) invalid(); width = 1 + buffer.readUIntLE(start + 4, 3); height = 1 + buffer.readUIntLE(start + 7, 3); }
    if (type === "VP8 ") {
      if (length < 11 || (buffer[start] & 1) || !buffer.subarray(start + 3, start + 6).equals(Buffer.from([157,1,42]))) invalid();
      if (!width) { width = buffer.readUInt16LE(start + 6) & 16383; height = buffer.readUInt16LE(start + 8) & 16383; } image = true;
    }
    if (type === "VP8L") {
      if (length < 6 || buffer[start] !== 47 || buffer[start + 4] >> 5) invalid();
      const bits = buffer.readUInt32LE(start + 1);
      if (!width) { width = (bits & 16383) + 1; height = ((bits >>> 14) & 16383) + 1; } image = true;
    }
    if (type === "ANMF") {
      if (!allowAnimation || length < 25) invalid();
      const inner = buffer.subarray(start + 16, end), riff = Buffer.alloc(12); riff.write("RIFF"); riff.writeUInt32LE(inner.length + 4, 4); riff.write("WEBP", 8);
      validateWebp(Buffer.concat([riff, inner]), false); image = true;
    }
    offset = Math.min(riffEnd, end + (length & 1));
  }
  if (!image) invalid("WebP 缺少图片像素分块。");
  return { width, height };
}
/** Validate format, dimensions and transport integrity before accepting transient image bytes. */
function inspectImage(buffer, declared = {}) {
  if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > MAX_IMAGE_BYTES) throw downloadError("图片为空或超过 12MB。", "IMAGE_SIZE_INVALID", 413);
  let width = 0, height = 0, mime = "";
  if (buffer.length >= 33 && buffer.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) {
    mime = "image/png"; ({ width, height } = validatePng(buffer));
  } else if (buffer.length > 10 && /^GIF8[79]a$/.test(buffer.subarray(0, 6).toString())) {
    mime = "image/gif"; ({ width, height } = validateGif(buffer));
  } else if (buffer.length > 16 && buffer[0] === 255 && buffer[1] === 216) {
    mime = "image/jpeg";
    ({ width, height } = validateJpeg(buffer));
  } else if (buffer.length >= 30 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") {
    mime = "image/webp";
    ({ width, height } = validateWebp(buffer));
  }
  const min = Number(declared.minDimension ?? 32);
  if (!mime || Math.min(width, height) < min || width * height > 40000000) throw downloadError("图片格式或分辨率无效，请上传完整原图。", "IMAGE_CONTENT_INVALID");
  const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");
  if ((declared.bytes !== undefined && Number(declared.bytes) !== buffer.length)
    || (declared.sha256 && declared.sha256 !== sha256)
    || (declared.mime && declared.mime !== mime)) throw downloadError("图片大小、格式或 SHA-256 校验不一致。", "IMAGE_INTEGRITY_MISMATCH");
  return { sha256, bytes: buffer.length, mime, width, height };
}

function decodeDataImage(source) {
  const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([a-zA-Z0-9+/]+={0,2})$/.exec(String(source || ""));
  if (!match || match[2].length % 4 !== 0 || match[2].length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4) return null;
  const buffer = Buffer.from(match[2], "base64");
  if (buffer.toString("base64") !== match[2]) throw downloadError("图片 Base64 无效。", "IMAGE_BASE64_INVALID");
  return { buffer, mimeType: match[1], ...inspectImage(buffer, { mime: match[1] }) };
}

module.exports = { inspectImage, decodeDataImage, MAX_IMAGE_BYTES };
