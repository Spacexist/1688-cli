/** Produce ordinary UTF-8 ZIP files locally with Blob-backed zero-copy payloads. */
const encoder = new TextEncoder();
const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  let crc = n;
  for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  return crc >>> 0;
});

const ZIP32_MAX_BYTES = 0xffffffff;
const DEFAULT_MAX_ZIP_BYTES = 2 * 1024 * 1024 * 1024;

export function crc32(bytes, seed = 0) {
  let crc = (seed ^ 0xffffffff) >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[i]) & 255];
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export async function crc32Blob(blob, signal) {
  signal?.throwIfAborted();
  if (!(blob instanceof Blob)) return 0;
  if (typeof blob.stream === "function") {
    const reader = blob.stream().getReader();
    let crc = 0;
    try {
      for (;;) {
        signal?.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.length) crc = crc32(value, crc);
      }
      return crc >>> 0;
    } finally {
      reader.releaseLock();
    }
  }
  return crc32(new Uint8Array(await blob.arrayBuffer()));
}

function block(size) {
  const data = new Uint8Array(size);
  return { data, view: new DataView(data.buffer) };
}

export function estimateZipEntryBytes(name, payloadSize) {
  const nameBytes = encoder.encode(String(name || "").replace(/\\/g, "/")).length;
  return 30 + 46 + nameBytes * 2 + Math.max(0, Number(payloadSize || 0));
}

export function createLocalZip(entries, options = {}) {
  if (entries.length > 65535) throw new Error("导出文件过多，请分批导出。");
  const rawMax = Number(options.maxBytes);
  const maxBytes = Number.isFinite(rawMax) && rawMax > 0 ? Math.min(ZIP32_MAX_BYTES, rawMax) : DEFAULT_MAX_ZIP_BYTES;
  const chunks = [], central = [];
  let offset = 0, centralBytes = 0;
  for (const entry of entries) {
    const name = String(entry.name).replace(/\\/g, "/");
    if (!name || name.startsWith("/") || name.split("/").some(part => part === "..")) throw new Error("ZIP 文件名无效。");
    const path = encoder.encode(name);
    if (path.length > 65535) throw new Error("ZIP 文件名过长。");
    let dataSize, crc, payloadPart;
    if (entry.blob instanceof Blob) {
      dataSize = entry.blob.size;
      crc = (Number(entry.crc32 || 0)) >>> 0;
      payloadPart = entry.blob;
    } else {
      const bytes = entry.bytes instanceof Uint8Array ? entry.bytes : new Uint8Array(entry.bytes || []);
      dataSize = bytes.length;
      crc = entry.crc32 !== undefined ? (Number(entry.crc32) >>> 0) : crc32(bytes);
      payloadPart = bytes;
    }
    const localHeaderBytes = 30 + path.length;
    const centralRecordBytes = 46 + path.length;
    if (offset + localHeaderBytes + dataSize + centralBytes + centralRecordBytes + 22 > maxBytes) {
      throw new Error("导出包体积超出当前分包上限，请缩小范围后重试。");
    }
    const local = block(30), directory = block(46);
    local.view.setUint32(0, 0x04034b50, true); local.view.setUint16(4, 20, true); local.view.setUint16(6, 0x0800, true);
    local.view.setUint32(14, crc, true); local.view.setUint32(18, dataSize, true); local.view.setUint32(22, dataSize, true); local.view.setUint16(26, path.length, true);
    chunks.push(local.data, path);
    if (dataSize > 0) chunks.push(payloadPart);
    directory.view.setUint32(0, 0x02014b50, true); directory.view.setUint16(4, 20, true); directory.view.setUint16(6, 20, true); directory.view.setUint16(8, 0x0800, true);
    directory.view.setUint32(16, crc, true); directory.view.setUint32(20, dataSize, true); directory.view.setUint32(24, dataSize, true); directory.view.setUint16(28, path.length, true); directory.view.setUint32(42, offset, true);
    central.push(directory.data, path);
    centralBytes += centralRecordBytes;
    offset += localHeaderBytes + dataSize;
  }
  const end = block(22);
  end.view.setUint32(0, 0x06054b50, true);
  end.view.setUint16(8, entries.length, true);
  end.view.setUint16(10, entries.length, true);
  end.view.setUint32(12, centralBytes, true);
  end.view.setUint32(16, offset, true);
  return new Blob([...chunks, ...central, end.data], { type: "application/zip" });
}
