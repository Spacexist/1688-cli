const dns = require("node:dns").promises;
const https = require("node:https");
const net = require("node:net");

const MULTI_LABEL_PUBLIC_SUFFIXES = new Set([
  "com.cn", "net.cn", "org.cn", "gov.cn", "edu.cn", "ac.cn",
  "co.uk", "org.uk", "gov.uk", "ac.uk",
  "com.au", "net.au", "org.au",
  "co.jp", "ne.jp", "or.jp",
  "com.hk", "com.tw", "com.sg", "com.my", "com.br", "com.tr",
  "r2.dev", "pages.dev", "workers.dev", "vercel.app", "netlify.app", "github.io"
]);

function downloadError(message, code = "IMAGE_SOURCE_BLOCKED", statusCode = 400) {
  return Object.assign(new Error(message), { code, statusCode });
}

/** Validate and normalize one exact hostname or safe *.domain.tld wildcard entry. */
function normalizeResultHostEntry(raw) {
  const value = String(raw || "").trim().toLowerCase();
  if (!value) return "";
  const isWildcard = value.startsWith("*.");
  const domain = isWildcard ? value.slice(2) : value;
  if (!domain || domain.includes("*") || !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)) {
    return "";
  }
  if (isWildcard) {
    const labels = domain.split(".");
    if (labels.length < 2) return "";
    if (labels.length === 2 && MULTI_LABEL_PUBLIC_SUFFIXES.has(domain)) return "";
    return "*." + domain;
  }
  return domain;
}

/** Match a target hostname against exact hostnames and safe *.domain.tld wildcard patterns. */
function matchesResultHost(host, allowedEntries) {
  const cleanHost = String(host || "").trim().toLowerCase();
  if (!cleanHost) return false;
  for (const rawEntry of (Array.isArray(allowedEntries) ? allowedEntries : [])) {
    const entry = normalizeResultHostEntry(rawEntry);
    if (!entry) continue;
    if (entry.startsWith("*.")) {
      const suffix = entry.slice(2);
      if (cleanHost === suffix || cleanHost.endsWith("." + suffix)) {
        return true;
      }
    } else if (cleanHost === entry) {
      return true;
    }
  }
  return false;
}

/** Deny special-purpose, local and mapped addresses before opening the TLS connection. */
function isPublicAddress(address) {
  let value = String(address || "").toLowerCase().split("%")[0];
  if (net.isIP(value) === 6) {
    // URL canonicalization folds leading-zero and expanded IPv6 spellings before range checks.
    value = new URL("http://[" + value + "]").hostname.slice(1, -1);
  }
  if (value.startsWith("::ffff:")) {
    const tail = value.slice(7);
    if (net.isIP(tail) === 4) return isPublicAddress(tail);
    const parts = tail.split(":");
    if (parts.length === 2 && parts.every(p => /^[0-9a-f]{1,4}$/.test(p))) {
      const high = parseInt(parts[0], 16), low = parseInt(parts[1], 16);
      return isPublicAddress([high >> 8, high & 255, low >> 8, low & 255].join("."));
    }
    return false;
  }
  if (net.isIP(value) === 4) {
    const [a, b, c] = value.split(".").map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || b === 0 || (b === 88 && c === 99)))
      || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
      || (a === 203 && b === 0 && c === 113));
  }
  // Only global unicast; exclude transition, documentation and benchmarking blocks.
  if (net.isIP(value) !== 6 || !/^[23]/.test(value)) return false;
  const [first, second = ""] = value.split(":");
  const next = parseInt(second || "0", 16);
  return !(first === "2001" && (next < 0x200 || next === 0xdb8))
    && first !== "2002" && first !== "3ffe" && !(first === "3fff" && next < 0x1000);
}

/** Match RFC 2544 198.18.0.0/15 (used by Clash/mihomo/Surge TUN Fake-IP proxies on desktop). */
function isProxyFakeIpAddress(address) {
  let value = String(address || "").toLowerCase().split("%")[0];
  if (net.isIP(value) === 6) {
    value = new URL("http://[" + value + "]").hostname.slice(1, -1);
  }
  if (value.startsWith("::ffff:")) {
    const tail = value.slice(7);
    if (net.isIP(tail) === 4) return isProxyFakeIpAddress(tail);
    const parts = tail.split(":");
    if (parts.length === 2 && parts.every(p => /^[0-9a-f]{1,4}$/.test(p))) {
      const high = parseInt(parts[0], 16), low = parseInt(parts[1], 16);
      return isProxyFakeIpAddress([high >> 8, high & 255, low >> 8, low & 255].join("."));
    }
    return false;
  }
  if (net.isIP(value) !== 4) return false;
  const [a, b] = value.split(".").map(Number);
  return a === 198 && (b === 18 || b === 19);
}

/** Check whether a resolved IP is safe for supplier image download (strict public IP, plus optional proxy Fake-IP). */
function isAllowedDownloadAddress(address, options = {}) {
  if (isPublicAddress(address)) return true;
  const allowFakeIp = options.allowProxyFakeIp !== undefined
    ? Boolean(options.allowProxyFakeIp)
    : /^(?:1|true|yes)$/i.test(String(process.env.ALLOW_PROXY_FAKE_IP || "").trim());
  return allowFakeIp && isProxyFakeIpAddress(address);
}

function isPlatformHost(host) {
  return ["alicdn.com", "tbcdn.cn", "kwcdn.com", "taobao.com", "tmall.com", "1688.com", "temu.com", "tiktok.com", "byteimg.com", "ibyteimg.com", "ibytedtos.com", "ttwstatic.com",
    "tiktokcdn.com", "tiktokcdn-us.com", "tiktokcdn-eu.com", "tiktokcdn-uk.com", "tiktokcdn-sg.com", "tiktokcdn-my.com", "tiktokcdn-th.com", "tiktokcdn-vn.com", "tiktokcdn-ph.com", "tiktokcdn-id.com", "tiktokcdn-in.com",
    "media-amazon.com", "ssl-images-amazon.com", "images-amazon.com", "ltwebstatic.com", "sheincdn.com", "img.shein.com"].some(s => host === s || host.endsWith("." + s));
}

/** Download only declared supplier result hosts, pin DNS to the validated TLS connection and cap streaming bytes. */
async function downloadSupplierImage(source, options = {}) {
  let url;
  try { url = new URL(String(source)); } catch (_) { throw downloadError("生成图片地址无效。"); }
  const host = url.hostname.toLowerCase();
  const allowed = Array.isArray(options.allowedHosts) ? options.allowedHosts : [];
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")
    || isPlatformHost(host) || !matchesResultHost(host, allowed)) {
    throw Object.assign(downloadError("生成图片必须来自已配置的 HTTPS 供应商结果域名。", "IMAGE_RESULT_HOST_BLOCKED"), {
      blocked_host: host,
      failure_url: url.toString()
    });
  }
  return downloadPublicImage(url, options);
}

// Offer readback and upload only accept original files on the Alibaba CDN.
// Keep this allowlist independent of the provider/AI download policy.
async function downloadOfferImage(source, signal) {
  const url = new URL(source);
  if (url.protocol !== "https:" || url.username || url.password || url.port ||
      !/\.(?:alicdn|aliimg)\.com$/.test(url.hostname)) {
    throw downloadError("仅支持阿里图片原图地址。", "IMAGE_SOURCE_BLOCKED");
  }
  return downloadPublicImage(url, {timeoutMs:12000, signal});
}

async function downloadPublicImage(url, options) {
  const host = url.hostname;
  const lookup = options.lookup || dns.lookup;
  const addresses = await lookup(host, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(row => !isAllowedDownloadAddress(row.address, options))) {
    throw downloadError("图片域名解析到了非公网地址。", "IMAGE_PRIVATE_ADDRESS");
  }
  const selected = addresses[0];
  const configuredBytes = Number(options.maxBytes);
  const maxBytes = Number.isSafeInteger(configuredBytes) && configuredBytes > 0 ? Math.min(configuredBytes, 12 * 1024 * 1024) : 12 * 1024 * 1024;
  const rawDeadlineMs = Number(options.timeoutMs);
  const effectiveDeadlineMs = Math.max(1, Math.min(300000, Number.isFinite(rawDeadlineMs) && rawDeadlineMs > 0 ? rawDeadlineMs : 240000));
  const rawIdleMs = Number(options.idleTimeoutMs);
  const effectiveIdleMs = Math.max(1, Math.min(effectiveDeadlineMs, Number.isFinite(rawIdleMs) && rawIdleMs > 0 ? rawIdleMs : Math.min(35000, effectiveDeadlineMs)));
  return new Promise((resolve, reject) => {
    let settled = false, deadlineTimer, idleTimer, request;
    const startedAt = Date.now();
    let lastEmitAt = 0, lastEmitBytes = 0, smoothedBps = 0, progressBytes = 0, progressTotal = 0;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      clearTimeout(idleTimer);
      if (error) reject(error); else resolve(result);
    };
    const timeout = () => { const error = downloadError("生成图片下载超时。", "IMAGE_DOWNLOAD_TIMEOUT", 504); finish(error); request.destroy(error); };
    const resetIdle = () => {
      if (settled) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(timeout, effectiveIdleMs);
    };
    const emitProgress = force => {
      if (settled || typeof options.onProgress !== "function") return;
      const now = Date.now();
      if (!force && now - lastEmitAt < 850) return;
      let speedBps = 0;
      if (progressBytes > 0) {
        const dtMs = Math.max(1, now - (lastEmitAt || startedAt));
        const deltaBytes = Math.max(0, progressBytes - lastEmitBytes);
        const instBps = (deltaBytes * 1000) / dtMs;
        const avgBps = (progressBytes * 1000) / Math.max(1, now - startedAt);
        smoothedBps = smoothedBps > 0 ? (0.65 * instBps + 0.35 * smoothedBps) : avgBps;
        speedBps = Math.max(0, Math.round(smoothedBps));
      }
      lastEmitAt = now;
      lastEmitBytes = progressBytes;
      try {
        options.onProgress({
          bytes: progressBytes,
          total_bytes: progressTotal,
          speed_bps: speedBps,
          elapsed_ms: Math.max(0, now - startedAt)
        });
      } catch (_) {}
    };
    request = (options.request || https.request)(url, {
      method: "GET", signal: options.signal, servername: host, rejectUnauthorized: true,
      lookup: (_hostname, settings, callback) => settings && settings.all
        ? callback(null, [selected]) : callback(null, selected.address, selected.family),
      headers: { Accept: "image/png,image/jpeg,image/webp,image/gif" }
    }, response => {
      const fail = error => { finish(error); response.destroy(); };
      response.on("error", error => finish(error));
      response.on("aborted", () => finish(downloadError("生成图片连接提前中断。", "IMAGE_DOWNLOAD_INTERRUPTED", 502)));
      if (response.statusCode >= 300 && response.statusCode < 400) return fail(downloadError("生成图片不允许重定向。", "IMAGE_REDIRECT_BLOCKED"));
      if (response.statusCode !== 200) return fail(downloadError("生成图片下载失败。", "IMAGE_HTTP_" + response.statusCode, 502));
      const mimeType = String(response.headers["content-type"] || "").split(";")[0].toLowerCase();
      if (!["image/png", "image/jpeg", "image/webp", "image/gif"].includes(mimeType)) return fail(downloadError("生成结果不是受支持的图片。", "IMAGE_CONTENT_TYPE"));
      const declaredLength = response.headers["content-length"] === undefined ? null : Number(response.headers["content-length"]);
      if (declaredLength !== null && (!Number.isSafeInteger(declaredLength) || declaredLength < 1)) return fail(downloadError("生成图片长度声明无效。", "IMAGE_CONTENT_LENGTH"));
      if (declaredLength > maxBytes) return fail(downloadError("图片超过上传上限。", "IMAGE_TOO_LARGE", 413));
      progressTotal = declaredLength || 0;
      resetIdle();
      emitProgress(true);
      const chunks = []; let bytes = 0;
      response.on("data", chunk => {
        if (settled) return;
        bytes += chunk.length;
        if (bytes > maxBytes) return fail(downloadError("图片超过上传上限。", "IMAGE_TOO_LARGE", 413));
        chunks.push(chunk);
        progressBytes = bytes;
        resetIdle();
        emitProgress(false);
      });
      response.on("end", () => {
        if (!bytes || (declaredLength !== null && bytes !== declaredLength)) return fail(downloadError("生成图片未完整传输。", "IMAGE_DOWNLOAD_INTERRUPTED", 502));
        progressBytes = bytes;
        emitProgress(true);
        finish(null, { mimeType, buffer: Buffer.concat(chunks, bytes) });
      });
    });
    deadlineTimer = setTimeout(timeout, effectiveDeadlineMs);
    resetIdle();
    request.setTimeout(effectiveIdleMs, timeout);
    request.on("error", error => finish(error));
    request.end();
  });
}

module.exports = {
  downloadOfferImage,
  downloadSupplierImage,
  isPublicAddress,
  isProxyFakeIpAddress,
  isAllowedDownloadAddress,
  isPlatformHost,
  downloadError,
  normalizeResultHostEntry,
  matchesResultHost
};
