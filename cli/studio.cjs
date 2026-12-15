"use strict";

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { createHash } = require("node:crypto");

const MIME_BY_EXT = new Map([
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".png", "image/png"],
  [".webp", "image/webp"],
  [".gif", "image/gif"]
]);

const MAGIC_BY_MIME = {
  "image/png": /^89504e470d0a1a0a/,
  "image/jpeg": /^ffd8ff/,
  "image/gif": /^47494638/,
  "image/webp": /^52494646.{8}57454250/
};

function cliError(code, message) {
  return Object.assign(new Error(message), { code });
}

function configFilePath() {
  return process.env.STARSPACE_CLI_CONFIG
    ? path.resolve(process.env.STARSPACE_CLI_CONFIG)
    : path.join(os.homedir(), ".starspace", "studio-cli.json");
}

function readSavedConfig() {
  const file = configFilePath();
  if (!fs.existsSync(file)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (_) {
    return {};
  }
}

function writeSavedConfig(data) {
  const file = configFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(data, null, 2), { mode: 0o600 });
  return file;
}

function resolveConnection(opts = {}, requireToken = true) {
  const saved = readSavedConfig();
  const rawUrl = opts.url || process.env.STARSPACE_URL || saved.url || "http://127.0.0.1:3018";
  const token = opts.token || process.env.STARSPACE_TOKEN || saved.token || "";
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (_) {
    throw cliError("STUDIO_CONFIG_INVALID", "服务器地址无效，请检查 STARSPACE_URL 或 --url。");
  }
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname);
  if (!(parsed.protocol === "https:" || (parsed.protocol === "http:" && loopback))) {
    throw cliError("STUDIO_CONFIG_INVALID", "仅允许 HTTPS 地址或本机回环 HTTP 地址。");
  }
  if (requireToken && !token) {
    throw cliError("STUDIO_AUTH_REQUIRED", "缺少认证令牌，请设置 STARSPACE_TOKEN 或先运行 starspace login。");
  }
  return { origin: parsed.origin, token };
}

function studioUrl(origin, platform, platformId, step) {
  const qs = new URLSearchParams({ platform, id: platformId });
  if (step) qs.set("step", step);
  return `${origin}/studio?${qs.toString()}`;
}

function createHttpClient(conn) {
  const uploadedBySha = new Map();

  async function request(method, route, body, extra = {}) {
    const headers = { ...(extra.headers || {}) };
    if (conn.token) headers.Authorization = "Bearer " + conn.token;
    let payload;
    if (extra.binary) {
      payload = body;
    } else if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const timeoutMs = Number(extra.timeoutMs || 180000);
    const res = await fetch(new URL(route, conn.origin), {
      method,
      headers,
      body: payload,
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs)
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.ok) {
      throw cliError(
        json?.error?.code || ("HTTP_" + res.status),
        json?.error?.message || `服务器返回 HTTP ${res.status}`
      );
    }
    return json.data;
  }

  async function uploadImage(filePath) {
    const resolved = path.resolve(filePath);
    const stat = await fsp.stat(resolved).catch(() => null);
    if (!stat || !stat.isFile()) {
      throw cliError("IMAGE_FILE_NOT_FOUND", `找不到图片文件：${filePath}`);
    }
    if (stat.size < 1 || stat.size > 12 * 1024 * 1024) {
      throw cliError("IMAGE_TOO_LARGE", `图片须在 12MB 以内：${filePath}`);
    }
    const ext = path.extname(resolved).toLowerCase();
    const mime = MIME_BY_EXT.get(ext);
    if (!mime) {
      throw cliError("IMAGE_TYPE_UNSUPPORTED", `仅支持 JPG/PNG/WebP/GIF：${filePath}`);
    }
    const bytes = await fsp.readFile(resolved);
    const magic = bytes.subarray(0, 12).toString("hex");
    if (!MAGIC_BY_MIME[mime].test(magic)) {
      throw cliError("IMAGE_CONTENT_MISMATCH", `图片文件头与扩展名不匹配：${filePath}`);
    }
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (uploadedBySha.has(sha256)) return uploadedBySha.get(sha256);

    const data = await request("POST", "/api/v1/cache/assets", bytes, {
      binary: true,
      headers: {
        "Content-Type": mime,
        "X-Image-Bytes": String(bytes.length),
        "X-Image-Sha256": sha256
      }
    });
    const out = { image_url: data.image_url, sha256, asset_id: data.asset_id, file: resolved };
    uploadedBySha.set(sha256, out);
    return out;
  }

  async function resolveImageRef(ref, baseDir) {
    const raw = String(ref || "").trim();
    if (!raw) return "";
    if (/^(?:https?:\/\/|\/api\/v1\/cache\/image\/)/i.test(raw)) return raw;
    const target = baseDir && !path.isAbsolute(raw) ? path.resolve(baseDir, raw) : path.resolve(raw);
    const uploaded = await uploadImage(target);
    return uploaded.image_url;
  }

  return { request, uploadImage, resolveImageRef };
}

async function scanImageFolder(dirPath) {
  const resolved = path.resolve(dirPath);
  const entries = await fsp.readdir(resolved, { withFileTypes: true });
  return entries
    .filter(e => e.isFile() && MIME_BY_EXT.has(path.extname(e.name).toLowerCase()))
    .map(e => path.join(resolved, e.name))
    .sort((a, b) => a.localeCompare(b, "zh-CN", { numeric: true }));
}

async function readJsonFile(filePath) {
  const resolved = path.resolve(filePath);
  const raw = (await fsp.readFile(resolved, "utf8")).replace(/^\uFEFF/, "");
  return { dir: path.dirname(resolved), data: JSON.parse(raw) };
}

function parseInlineAttrs(raw) {
  const text = String(raw || "").trim();
  if (!text) return [];
  if (text.startsWith("[") || text.startsWith("{")) {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed;
    return Object.entries(parsed).map(([name, value]) => ({ name, value: String(value ?? "") }));
  }
  return text.split(/[;\n]+/).map(part => {
    const m = /^([^=:：]+)[=:：](.*)$/.exec(part.trim());
    return m ? { name: m[1].trim(), value: m[2].trim() } : null;
  }).filter(Boolean);
}

function parseSimpleCsv(raw) {
  const lines = String(raw || "").split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (lines.length < 2) return [];
  const headers = lines[0].split(",").map(h => h.trim().replace(/^"|"$/g, ""));
  return lines.slice(1).map(line => {
    const cols = line.split(",").map(c => c.trim().replace(/^"|"$/g, ""));
    const obj = {};
    headers.forEach((h, i) => { obj[h] = cols[i] ?? ""; });
    return obj;
  });
}

async function maybeWait(client, conn, platform, platformId, step, values) {
  if (!values.wait) return null;
  const timeoutSec = values.timeout ? Number(values.timeout) : 300;
  const timeoutMs = Math.max(2000, Math.min(600000, Math.round(timeoutSec * 1000)));
  const qs = new URLSearchParams({ step: step || "all", timeout_ms: String(timeoutMs) });
  return client.request(
    "GET",
    `/api/v1/studio/products/${encodeURIComponent(platform)}/${encodeURIComponent(platformId)}/wait?${qs.toString()}`,
    undefined,
    { timeoutMs: timeoutMs + 10000 }
  );
}

async function runLogin(values) {
  const conn = resolveConnection(values, false);
  if (values.token) {
    const client = createHttpClient(conn);
    const me = await client.request("GET", "/api/v1/auth/me");
    const savedAt = writeSavedConfig({ url: conn.origin, token: conn.token });
    return { url: conn.origin, username: me.user?.username || "", saved_to: savedAt };
  }
  if (!values.username || !values.password) {
    throw cliError("CLI_ARGUMENTS", "请提供 --token，或同时提供 --username 和 --password。");
  }
  const client = createHttpClient({ origin: conn.origin, token: "" });
  const data = await client.request("POST", "/api/v1/auth/login", {
    username: values.username,
    password: values.password,
    device_fingerprint: "cli-" + os.hostname()
  });
  const savedAt = writeSavedConfig({ url: conn.origin, token: data.access_token });
  return { url: conn.origin, username: data.user?.username || values.username, saved_to: savedAt };
}

async function runInit(values) {
  const conn = resolveConnection(values);
  const client = createHttpClient(conn);
  const platform = String(values.platform || "1688").toLowerCase();
  let body = { platform };

  if (values.file) {
    const { dir, data } = await readJsonFile(values.file);
    body = { ...data, platform: data.platform || platform };
    if (Array.isArray(body.gallery_image_urls)) {
      body.gallery_image_urls = await Promise.all(body.gallery_image_urls.map(u => client.resolveImageRef(u, dir)));
    }
    if (Array.isArray(body.detail_image_urls)) {
      body.detail_image_urls = await Promise.all(body.detail_image_urls.map(u => client.resolveImageRef(u, dir)));
    }
    if (Array.isArray(body.sku)) {
      for (const row of body.sku) {
        if (row.sku_image_url) row.sku_image_url = await client.resolveImageRef(row.sku_image_url, dir);
      }
    }
  }

  if (values.folder) {
    const files = await scanImageFolder(values.folder);
    const uploaded = [];
    for (const file of files) uploaded.push((await client.uploadImage(file)).image_url);
    body.gallery_image_urls = [...(body.gallery_image_urls || []), ...uploaded];
    if (!body.product_name && !values.title) body.product_name = path.basename(path.resolve(values.folder));
  }

  if (values.id) body.platform_id = values.id;
  if (values.title) body.product_name = values.title;
  if (values.cargo) body.cargo_number = values.cargo;
  if (values.category) body.product_category = values.category;
  if (values.attrs) body.attributes_json = parseInlineAttrs(values.attrs);

  const ws = await client.request("POST", "/api/v1/studio/products", body);
  const pid = ws.product.platform_id;
  const plat = ws.product.platform;
  const url = studioUrl(conn.origin, plat, pid, "images");
  const review = await maybeWait(client, conn, plat, pid, "images", values);
  return {
    platform: plat,
    platform_id: pid,
    version: ws.product.version,
    studio_url: url,
    gallery_count: (ws.product.gallery_image_urls || []).length,
    sku_count: (ws.product.sku || []).length,
    ...(review ? { review } : {})
  };
}

async function runGenImages(values) {
  if (!values.id) throw cliError("CLI_ARGUMENTS", "请提供 --id 指定商品编号。");
  const conn = resolveConnection(values);
  const client = createHttpClient(conn);
  const platform = String(values.platform || "1688").toLowerCase();
  const payload = { revision_id: values.revision || undefined, summary: values.summary || undefined };
  let baseDir = process.cwd();

  if (values.file) {
    const { dir, data } = await readJsonFile(values.file);
    baseDir = dir;
    Object.assign(payload, data);
    if (Array.isArray(payload.gallery_image_urls)) {
      payload.gallery_image_urls = await Promise.all(payload.gallery_image_urls.map(u => client.resolveImageRef(u, dir)));
    }
    if (Array.isArray(payload.lineage)) {
      for (const item of payload.lineage) {
        if (item.url) item.url = await client.resolveImageRef(item.url, dir);
        if (item.result_url) item.result_url = await client.resolveImageRef(item.result_url, dir);
        if (item.original_url) item.original_url = await client.resolveImageRef(item.original_url, dir);
        if (item.reference_url) item.reference_url = await client.resolveImageRef(item.reference_url, dir);
      }
    }
  }

  const origUrl = values.original ? await client.resolveImageRef(values.original, baseDir) : "";
  const sceneUrl = values.scene ? await client.resolveImageRef(values.scene, baseDir) : "";

  if (values.replace) {
    const m = /^(\d+):(.+)$/.exec(values.replace.trim());
    if (!m) throw cliError("CLI_ARGUMENTS", "--replace 格式须为 <索引>:<图片路径>，例如 2:./new.png");
    const uploaded = await client.resolveImageRef(m[2].trim(), baseDir);
    payload.replace_slots = [{ group: "gallery", index: Number(m[1]), url: uploaded, original_url: origUrl, reference_url: sceneUrl }];
  } else {
    const fileList = [];
    if (values.folder) fileList.push(...(await scanImageFolder(values.folder)));
    if (values.files) fileList.push(...values.files.split(",").map(s => s.trim()).filter(Boolean));
    if (fileList.length) {
      const urls = [];
      const lineage = Array.isArray(payload.lineage) ? payload.lineage : [];
      for (const file of fileList) {
        const u = await client.resolveImageRef(file, baseDir);
        urls.push(u);
        if (origUrl || sceneUrl) {
          lineage.push({ result_url: u, original_url: origUrl, reference_url: sceneUrl });
        }
      }
      payload.gallery_image_urls = urls;
      if (lineage.length) payload.lineage = lineage;
    }
  }

  const ws = await client.request(
    "POST",
    `/api/v1/studio/products/${encodeURIComponent(platform)}/${encodeURIComponent(values.id)}/stages/images`,
    payload
  );
  const url = studioUrl(conn.origin, platform, values.id, "images");
  const review = await maybeWait(client, conn, platform, values.id, "images", values);
  return {
    step: "images",
    platform,
    platform_id: values.id,
    version: ws.product.version,
    gallery_count: (ws.product.gallery_image_urls || []).length,
    studio_url: url,
    ...(review ? { review } : {})
  };
}

async function runGenSku(values) {
  if (!values.id) throw cliError("CLI_ARGUMENTS", "请提供 --id 指定商品编号。");
  if (!values.file) throw cliError("CLI_ARGUMENTS", "请使用 --file 提供 SKU JSON 或 CSV 文件。");
  const conn = resolveConnection(values);
  const client = createHttpClient(conn);
  const platform = String(values.platform || "1688").toLowerCase();
  const resolved = path.resolve(values.file);
  const dir = path.dirname(resolved);
  const raw = (await fsp.readFile(resolved, "utf8")).replace(/^\uFEFF/, "");
  let rows;
  if (resolved.toLowerCase().endsWith(".csv")) {
    rows = parseSimpleCsv(raw).map(r => ({
      sku_id: r.sku_id || r["SKU编码"] || undefined,
      SubSku1: r.SubSku1 || r["规格1"] || r["款式"] || "",
      SubSku2: r.SubSku2 || r["规格2"] || r["尺寸"] || "",
      sku_price: r.sku_price || r["价格"] || "",
      sku_stock: r.sku_stock === "" || r.sku_stock === undefined ? null : Number(r.sku_stock),
      sku_length: r.sku_length || r["长"] || "",
      sku_width: r.sku_width || r["宽"] || "",
      sku_height: r.sku_height || r["高"] || "",
      sku_weight: r.sku_weight || r["重量"] || 0,
      sku_image_url: r.sku_image_url || r.sku_image || r["图片"] || ""
    }));
  } else {
    const parsed = JSON.parse(raw);
    rows = Array.isArray(parsed) ? parsed : (parsed.sku || []);
  }
  for (const row of rows) {
    if (row.sku_image_url) row.sku_image_url = await client.resolveImageRef(row.sku_image_url, dir);
  }
  const ws = await client.request(
    "POST",
    `/api/v1/studio/products/${encodeURIComponent(platform)}/${encodeURIComponent(values.id)}/stages/sku`,
    { sku: rows, revision_id: values.revision || undefined, summary: values.summary || undefined }
  );
  const url = studioUrl(conn.origin, platform, values.id, "sku");
  const review = await maybeWait(client, conn, platform, values.id, "sku", values);
  return {
    step: "sku",
    platform,
    platform_id: values.id,
    version: ws.product.version,
    sku_count: (ws.product.sku || []).length,
    studio_url: url,
    ...(review ? { review } : {})
  };
}

async function runGenListing(values) {
  if (!values.id) throw cliError("CLI_ARGUMENTS", "请提供 --id 指定商品编号。");
  const conn = resolveConnection(values);
  const client = createHttpClient(conn);
  const platform = String(values.platform || "1688").toLowerCase();
  const payload = { revision_id: values.revision || undefined, summary: values.summary || undefined };

  if (values.file) {
    const { data } = await readJsonFile(values.file);
    Object.assign(payload, data);
  }
  if (values.auto) {
    payload.auto_generate = true;
    payload.language = values.language || "中文";
    payload.brief = values.brief || "";
  }
  if (values.title) payload.product_name = values.title;
  if (values.category) payload.product_category = values.category;
  if (values.cargo) payload.cargo_number = values.cargo;
  if (values.attrs) payload.attributes_json = parseInlineAttrs(values.attrs);

  const ws = await client.request(
    "POST",
    `/api/v1/studio/products/${encodeURIComponent(platform)}/${encodeURIComponent(values.id)}/stages/listing`,
    payload
  );
  const url = studioUrl(conn.origin, platform, values.id, "listing");
  const review = await maybeWait(client, conn, platform, values.id, "listing", values);
  return {
    step: "listing",
    platform,
    platform_id: values.id,
    version: ws.product.version,
    title: ws.product.product_name,
    attributes_count: (ws.product.attributes_json || []).length,
    validation: ws.validation,
    studio_url: url,
    ...(review ? { review } : {})
  };
}

async function runGenDetail(values) {
  if (!values.id) throw cliError("CLI_ARGUMENTS", "请提供 --id 指定商品编号。");
  const conn = resolveConnection(values);
  const client = createHttpClient(conn);
  const platform = String(values.platform || "1688").toLowerCase();
  const payload = { revision_id: values.revision || undefined, summary: values.summary || undefined };
  let baseDir = process.cwd();

  if (values.file) {
    const { dir, data } = await readJsonFile(values.file);
    baseDir = dir;
    Object.assign(payload, data);
    if (Array.isArray(payload.detail_image_urls)) {
      payload.detail_image_urls = await Promise.all(payload.detail_image_urls.map(u => client.resolveImageRef(u, dir)));
    }
  }

  const fileList = [];
  if (values.folder) fileList.push(...(await scanImageFolder(values.folder)));
  if (values.files) fileList.push(...values.files.split(",").map(s => s.trim()).filter(Boolean));
  if (fileList.length) {
    payload.detail_image_urls = [];
    for (const file of fileList) payload.detail_image_urls.push(await client.resolveImageRef(file, baseDir));
  }

  const ws = await client.request(
    "POST",
    `/api/v1/studio/products/${encodeURIComponent(platform)}/${encodeURIComponent(values.id)}/stages/detail`,
    payload
  );
  const url = studioUrl(conn.origin, platform, values.id, "detail");
  const review = await maybeWait(client, conn, platform, values.id, "detail", values);
  return {
    step: "detail",
    platform,
    platform_id: values.id,
    version: ws.product.version,
    detail_count: (ws.product.detail_image_urls || []).length,
    studio_url: url,
    ...(review ? { review } : {})
  };
}

async function runCompose(values) {
  if (!values.id) throw cliError("CLI_ARGUMENTS", "请提供 --id 指定商品编号。");
  const conn = resolveConnection(values);
  const client = createHttpClient(conn);
  const platform = String(values.platform || "1688").toLowerCase();
  const body = {
    template_id: values.template || "jewelry-v1",
    series: values.series || undefined,
    frame: values.frame ? Number(values.frame) : undefined,
    dimension_ring: Boolean(values.ring),
    ring_size_text: values["ring-text"] || undefined,
    apply: true
  };
  const ws = await client.request(
    "POST",
    `/api/v1/studio/products/${encodeURIComponent(platform)}/${encodeURIComponent(values.id)}/compose`,
    body
  );
  const url = studioUrl(conn.origin, platform, values.id, "compose");
  const review = await maybeWait(client, conn, platform, values.id, "compose", values);
  return {
    step: "compose",
    credits: 0,
    platform,
    platform_id: values.id,
    version: ws.product.version,
    compose_result: ws.compose_result,
    studio_url: url,
    ...(review ? { review } : {})
  };
}

async function runReviewWait(values) {
  if (!values.id) throw cliError("CLI_ARGUMENTS", "请提供 --id 指定商品编号。");
  const conn = resolveConnection(values);
  const client = createHttpClient(conn);
  const platform = String(values.platform || "1688").toLowerCase();
  const step = values.step || "all";
  const timeoutSec = values.timeout ? Number(values.timeout) : 300;
  const timeoutMs = Math.max(2000, Math.min(600000, Math.round(timeoutSec * 1000)));
  const qs = new URLSearchParams({ step, timeout_ms: String(timeoutMs) });
  if (values.since) qs.set("since", values.since);
  const url = studioUrl(conn.origin, platform, values.id, step === "all" ? undefined : step);
  if (!values.json) {
    console.error(`等待精编工作台审核：${url}`);
  }
  const result = await client.request(
    "GET",
    `/api/v1/studio/products/${encodeURIComponent(platform)}/${encodeURIComponent(values.id)}/wait?${qs.toString()}`,
    undefined,
    { timeoutMs: timeoutMs + 10000 }
  );
  return { ...result, studio_url: url };
}

async function runFeedback(values) {
  const conn = resolveConnection(values);
  const client = createHttpClient(conn);
  if (values.rev) {
    return client.request("GET", `/api/v1/studio/revisions/${encodeURIComponent(values.rev)}`);
  }
  const qs = new URLSearchParams();
  if (values.id) {
    qs.set("platform", String(values.platform || "1688").toLowerCase());
    qs.set("platform_id", values.id);
  }
  if (values.pending || !values.id) qs.set("status", "open");
  return client.request("GET", "/api/v1/studio/revisions" + (qs.toString() ? "?" + qs.toString() : ""));
}

async function runUpload(values) {
  if (!values.id) throw cliError("CLI_ARGUMENTS", "请提供 --id 指定商品编号。");
  const conn = resolveConnection(values);
  const client = createHttpClient(conn);
  const platform = String(values.platform || "1688").toLowerCase();
  const ws = await client.request(
    "POST",
    `/api/v1/studio/products/${encodeURIComponent(platform)}/${encodeURIComponent(values.id)}/stages/upload`,
    { force: Boolean(values.force), summary: values.summary || undefined }
  );
  return {
    step: "upload",
    platform,
    platform_id: values.id,
    version: ws.product.version,
    validation: ws.validation,
    studio_url: studioUrl(conn.origin, platform, values.id, "upload")
  };
}

async function executeStudio(kind, values) {
  switch (kind) {
    case "login": return runLogin(values);
    case "init": return runInit(values);
    case "gen images": return runGenImages(values);
    case "gen sku": return runGenSku(values);
    case "gen listing": return runGenListing(values);
    case "gen detail": return runGenDetail(values);
    case "compose": return runCompose(values);
    case "review wait": return runReviewWait(values);
    case "feedback": return runFeedback(values);
    case "upload": return runUpload(values);
    default: throw cliError("CLI_ARGUMENTS", `未知 Studio 命令：${kind}`);
  }
}

module.exports = { executeStudio };
