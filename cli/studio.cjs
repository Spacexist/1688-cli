"use strict";

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { createHash } = require("node:crypto");
const timers = require("node:timers/promises");
const { retryAfterMs } = require("../shared/http-client");

const {
  invalid, objectValue, numberOption, parseJson, parseSkuCsv, normalizeSku, rename, listingFields, applyVersion
} = require("./studio-input.cjs");

const UPLOAD_PATH = "/api/v1/cache/assets";
const REQUEST_TIMEOUT_MS = 180000;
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

function cliError(code, message, details) {
  return Object.assign(new Error(message), { code, details });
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
    const timeoutMs = Number(extra.timeoutMs || REQUEST_TIMEOUT_MS);
    const res = await fetch(new URL(route, conn.origin), {
      method,
      headers,
      body: payload,
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs)
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.ok) {
      const error = cliError(
        json?.error?.code || ("HTTP_" + res.status),
        json?.error?.message || `服务器返回 HTTP ${res.status}`,
        json?.error?.details
      );
      if (route === UPLOAD_PATH && method === "POST" && res.status === 429
        && json?.ok === false && json.data == null && error.code === "IMAGE_CPU_BUSY") {
        error.busyDelayMs = retryAfterMs(res, json);
      }
      throw error;
    }
    return json.data;
  }

  // Only a rejected image inspection is known to precede storage. Never replay a business action.
  async function uploadBytes(bytes, headers) {
    const deadline = Date.now() + REQUEST_TIMEOUT_MS;
    let budget = 30000;
    for (let attempt = 0; ; attempt++) {
      try {
        return await request("POST", UPLOAD_PATH, bytes, {
          binary: true, headers, timeoutMs: Math.max(1, deadline - Date.now())
        });
      } catch (error) {
        if (attempt >= 6 || error.busyDelayMs === undefined) throw error;
        const base = Math.min(4000, 350 * 2 ** attempt);
        const wait = Math.ceil(Math.max(base, error.busyDelayMs) + Math.random() * base);
        if (wait > budget || Date.now() + wait >= deadline) throw error;
        budget -= wait;
        await timers.setTimeout(wait);
        if (Date.now() >= deadline) throw error;
      }
    }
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

    const data = await uploadBytes(bytes, {
      "Content-Type": mime,
      "X-Image-Bytes": String(bytes.length),
      "X-Image-Sha256": sha256
    });
    const out = { image_url: data.image_url, sha256, asset_id: data.asset_id, file: resolved };
    uploadedBySha.set(sha256, out);
    return out;
  }

  async function resolveImageRef(ref, baseDir, exportRoot) {
    if (typeof ref !== "string" || !ref.trim()) invalid("图片路径不能为空。");
    const raw = ref.trim();
    if (/^(?:https?:\/\/|\/api\/v1\/cache\/image\/)/i.test(raw)) return raw;
    let target = path.resolve(baseDir, raw);
    if (exportRoot) {
      // Resolve symlinks as well as ".." before accepting paths from a portable product bundle.
      const within = (dir, file) => {
        const rel = path.relative(dir, file);
        return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
      };
      if (!within(baseDir, target)) invalid("导出包中的图片必须位于商品目录内。");
      target = await fsp.realpath(target);
      if (!within(exportRoot, target)) invalid("导出包中的图片不能链接到商品目录外。");
    }
    return (await uploadImage(target)).image_url;
  }

  return { request, resolveImageRef, localCommands() {
    return require("./local-commands.cjs").makeLocalCommands({
      STARSPACE_URL:conn.origin,STARSPACE_TOKEN:conn.token,
      STARSPACE_ASSET_DIR:process.env.STARSPACE_ASSET_DIR,STARSPACE_TEMPLATE_FILE:process.env.STARSPACE_TEMPLATE_FILE
    });
  } };
}

async function scanImageFolder(dirPath) {
  const resolved = path.resolve(dirPath);
  const entries = await fsp.readdir(resolved, { withFileTypes: true });
  const files = entries
    .filter(e => e.isFile() && MIME_BY_EXT.has(path.extname(e.name).toLowerCase()))
    .map(e => path.join(resolved, e.name))
    .sort((a, b) => a.localeCompare(b, "zh-CN", { numeric: true }));
  if (!files.length) invalid("目录中没有可用的 JPG、PNG、WebP 或 GIF 图片。");
  return files;
}

function platformName(raw = "1688") {
  const name = String(raw).trim().toLowerCase();
  if (!["1688", "temu", "tiktok", "shein"].includes(name)) invalid("平台类型无效。");
  return name;
}

function requireId(value) {
  const id = String(value ?? "").trim();
  if (!id || id === "." || id === ".." || id.length > 120) invalid("请提供有效的 --id 商品编号。");
  return id;
}

function productRoute(platform, id) {
  return "/api/v1/studio/products/" + platformName(platform) + "/" + encodeURIComponent(requireId(id));
}

function timeoutMs(value = "300") {
  if (!/^\d+(?:\.\d+)?$/.test(value) || !Number.isFinite(Number(value)) || Number(value) <= 0) {
    invalid("--timeout 须为正数，单位为秒。");
  }
  return Math.max(2000, Math.min(600000, Math.round(Number(value) * 1000)));
}

async function fileBody(file, step) {
  if (!file && step === "sku") invalid("请使用 --file 提供 SKU JSON 或 CSV 文件。");
  if (!file) return { body: {}, dir: process.cwd(), exported: false };
  const dir = path.dirname(path.resolve(file));
  const raw = await fsp.readFile(file, "utf8");
  let body = step === "sku" && /\.csv$/i.test(file) ? parseSkuCsv(raw) : parseJson(raw, file);
  if (step === "sku" && Array.isArray(body)) body = { sku: body };
  objectValue(body, file);
  if (step === "sku" && !Array.isArray(body.sku)) invalid("SKU 文件须为数组或包含 sku 数组的对象。");

  const exported = Object.hasOwn(body, "gallery") || Object.hasOwn(body, "details") ||
    (Array.isArray(body.sku) && body.sku.some(r => r && Object.hasOwn(r, "sku_image")));
  if (step === "init" && Array.isArray(body.gallery) && Array.isArray(body.details) && Array.isArray(body.sku)) {
    // The offline receipt version is unrelated to the target server's product version.
    delete body.version;
  }
  if (["init", "update", "images"].includes(step)) rename(body, "gallery", "gallery_image_urls");
  if (["init", "update", "detail"].includes(step)) rename(body, "details", "detail_image_urls");
  if (["init", "update", "sku"].includes(step) && body.sku !== undefined) normalizeSku(body.sku);
  return { body, dir, exported };
}

async function resolveMedia(client, input, step) {
  const { body, dir, exported } = input;
  const root = exported ? await fsp.realpath(dir) : null;
  const resolve = raw => client.resolveImageRef(raw, dir, root);
  async function fields(target, names) {
    for (const key of names) {
      if (target[key] !== undefined && target[key] !== "") target[key] = await resolve(target[key]);
    }
  }
  async function group(target, key) {
    if (target[key] === undefined) return;
    if (!Array.isArray(target[key])) invalid(key + " 须为图片数组。");
    const urls = [];
    for (const ref of target[key]) urls.push(await resolve(ref));
    target[key] = urls;
  }
  if (["init", "update", "images"].includes(step)) {
    await fields(body, ["main_image_url","white_image_url"]);
    await group(body, "gallery_image_urls");
  }
  if (["init", "update", "detail"].includes(step)) await group(body, "detail_image_urls");
  if (["init", "update", "sku"].includes(step)) {
    for (const row of body.sku || []) {
      await fields(row, ["sku_image_url"]);
      await group(row, "sku_image_urls");
    }
  }
  if (step !== "images" && step !== "detail") return;
  for (const key of ["lineage", "replace_slots"]) {
    if (body[key] === undefined) continue;
    if (!Array.isArray(body[key])) invalid(key + " 须为数组。");
    for (const item of body[key]) {
      objectValue(item, key);
      if (key === "replace_slots") {
        if ((step === "detail" && item.group !== "detail") || !["gallery", "detail"].includes(item.group) ||
            !Number.isSafeInteger(item.index) || item.index < 0 || !(item.url || item.result_url)) {
          invalid("请核对 replace_slots 的用途、索引和图片。");
        }
      } else if (!item.url && !item.result_url) invalid("lineage 缺少成图。");
      await fields(item, ["url", "result_url", "original_url", "reference_url", "previous_url"]);
    }
  }
}

async function prepareInput(client, values, step) {
  const input = await fileBody(values.file, step);
  const { body, dir } = input;
  applyVersion(body, values.version, step === "init");
  if (["init", "update", "listing"].includes(step)) listingFields(body, values);
  if (step === "init") {
    body.platform = platformName(values.platform ?? body.platform);
    if (values.id !== undefined || body.platform_id !== undefined) body.platform_id = requireId(values.id ?? body.platform_id);
  }
  if (step === "update") {
    if (body.platform_id !== undefined && requireId(body.platform_id) !== values.id) invalid("文件中的商品编号与 --id 不符。");
    if (body.platform !== undefined && platformName(body.platform) !== platformName(values.platform)) invalid("文件中的平台与 --platform 不符。");
  }
  if (step === "listing") {
    if (values.auto) {
      body.auto_generate = true;
      body.language = values.language || "中文";
      body.brief = values.brief || "";
    } else if (body.auto_generate) invalid("自动生成文案需显式传 --auto。");
  }
  if (["images", "detail", "sku", "listing"].includes(step)) {
    if (values.revision) body.revision_id = values.revision;
    if (values.summary) body.summary = values.summary;
  }
  if (values.replace) {
    if (values.files || values.folder || body.replace_slots) invalid("--replace 不能与其他替换来源混用。");
    const match = /^(\d+):(.+)$/.exec(values.replace.trim());
    if (!match) invalid("--replace 格式须为 <索引>:<图片路径>。");
    body.replace_slots = [{ group: step === "detail" ? "detail" : "gallery", index: Number(match[1]), url: match[2],
      original_url: values.original, reference_url: values.scene }];
  }
  const files = values.folder ? await scanImageFolder(values.folder) : [];
  if (values.files !== undefined) {
    const refs = values.files.split(",").map(s => s.trim());
    if (refs.some(s => !s)) invalid("--files 包含空路径。");
    files.push(...refs);
  }
  if (step === "init" && values.folder && !body.product_name) body.product_name = path.basename(path.resolve(values.folder));
  if (step === "images" && !files.length && !Array.isArray(body.gallery_image_urls) &&
      !body.main_image_url && !body.replace_slots?.length) invalid("请提供主图或替换项。");
  if (step === "detail" && !files.length && !Array.isArray(body.detail_image_urls) &&
      !body.replace_slots?.length) invalid("请提供详情图。");
  if (files.length && step !== "init" && body[step === "images" ? "gallery_image_urls" : "detail_image_urls"] !== undefined) {
    invalid("请勿同时指定文件中的图片数组与 --folder 或 --files。");
  }
  if (["listing", "update"].includes(step) &&
      !Object.keys(body).some(k => !["platform", "platform_id", "version", "revision_id", "summary"].includes(k))) {
    invalid("请提供需要更新的商品字段。");
  }
  // Pin before the first image transfer. An edit during an upload must cause a conflict, not a silent overwrite.
  if (step !== "init" && body.version === undefined) {
    try {
      const ws = await client.request("GET", productRoute(values.platform, values.id));
      applyVersion(body, ws.product.version);
    } catch (err) {
      // Legacy write-only stage clients cannot read. PUT still requires an explicit expected version.
      if (step === "update" || err.code !== "SCOPE_INSUFFICIENT") throw err;
    }
  }
  if (step==="init" && body.platform==="1688") {
    require("./studio-input.cjs").checkGallery(body.category_id,
      [...(Array.isArray(body.gallery_image_urls)?body.gallery_image_urls:[]),...files],body.white_image_url);
  }
  await resolveMedia(client, input, step);
  if (files.length) {
    const key = step === "detail" ? "detail_image_urls" : "gallery_image_urls";
    body[key] ??= [];
    for (const file of files) body[key].push(await client.resolveImageRef(file, dir));
  }
  if (step === "images" && !values.replace && (values.original || values.scene)) {
    const original = values.original && await client.resolveImageRef(values.original, dir);
    const reference = values.scene && await client.resolveImageRef(values.scene, dir);
    const results = body.gallery_image_urls || [body.main_image_url].filter(Boolean);
    if (!results.length) invalid("请指定原图或场景图对应的成图。");
    body.lineage ??= [];
    for (const url of results) {
      const existing = body.lineage.find(item => (item.result_url || item.url) === url);
      const entry = existing || { result_url: url };
      if (original) entry.original_url = original;
      if (reference) entry.reference_url = reference;
      if (!existing) body.lineage.push(entry);
    }
  }
  return body;
}

function waitForReview(client, platform, id, step, values) {
  const timeout = timeoutMs(values.timeout);
  const qs = new URLSearchParams({ step, timeout_ms: String(timeout) });
  if (values.since) qs.set("since", values.since);
  return client.request("GET", productRoute(platform, id) + "/wait?" + qs, undefined, { timeoutMs: timeout + 10000 });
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

async function runStage(client, conn, values, step) {
  const platform = platformName(values.platform);
  const route = step === "init" ? "/api/v1/studio/products" : productRoute(platform, values.id);
  let body;
  if (step === "compose") {
    body = {
      template_id: values.template || "jewelry-v1",
      series: values.series,
      frame: values.frame === undefined ? undefined : Number(values.frame),
      dimension_ring: Boolean(values.ring),
      ring_size_text: values["ring-text"],
      revision_id: values.revision,
      apply: true
    };
    if (body.frame !== undefined && !Number.isFinite(body.frame)) invalid("--frame 须为有效数字。");
    applyVersion(body, values.version);
  } else if (step === "upload") {
    body = { force: Boolean(values.force), summary: values.summary };
    applyVersion(body, values.version);
  } else {
    body = await prepareInput(client, values, step);
  }
  if (step === "update") return client.request("PUT", route, body);
  const suffix = step === "init" ? "" : step === "compose" ? "/compose" : "/stages/" + step;
  const ws = await client.request("POST", route + suffix, body);
  const p = ws.product;
  const stage = step === "init" ? "images" : step;
  const out = { platform: p.platform, platform_id: p.platform_id, version: p.version,
    studio_url: studioUrl(conn.origin, p.platform, p.platform_id, stage) };
  if (ws.image_storage) {
    const { mode, label } = ws.image_storage;
    out.image_storage = { mode, label };
  }
  if (step !== "init") out.step = step;
  if (stage === "images") {
    out.gallery_count = p.gallery_image_urls?.length || 0;
    if (p.white_image_url) out.has_white_image = true;
  }
  if (step === "init" || step === "sku") out.sku_count = p.sku?.length || 0;
  if (step === "init" || step === "detail") out.detail_count = p.detail_image_urls?.length || 0;
  if (step === "listing") {
    out.title = p.product_name;
    out.attributes_count = p.attributes_json?.length || 0;
  }
  if (step === "listing" || step === "upload") out.validation = ws.validation;
  if (step === "compose") {
    out.credits = 0;
    out.compose_result = ws.compose_result;
  }
  if (values.wait) {
    out.review = await waitForReview(client, p.platform, p.platform_id, stage, {
      ...values, since: ws.pipeline?.stages?.[stage]?.updated_at
    });
  }
  return out;
}

async function listData(client, values, revisions) {
  if (values.rev) {
    if (values.id || values.limit || values.offset || values.pending) invalid("--rev 不能与列表筛选参数混用。");
    const result = await client.request("GET", "/api/v1/studio/revisions/" + encodeURIComponent(requireId(values.rev)));
    if (values.platform && result.revision?.platform !== values.platform) {
      throw cliError("STUDIO_REVISION_NOT_FOUND", "指定平台没有这条修单。");
    }
    return result;
  }
  const qs = new URLSearchParams();
  if (values.platform || values.id) qs.set("platform", platformName(values.platform));
  if (values.limit !== undefined) qs.set("limit", numberOption(values.limit, "--limit", 1, 100));
  if (values.offset !== undefined) qs.set("offset", numberOption(values.offset, "--offset"));
  if (revisions) {
    if (values.id) qs.set("platform_id", values.id);
    if (values.pending || !values.id) qs.set("status", "open");
  } else {
    if (values.q) qs.set("q", values.q);
    if (values.status) {
      if (!["all", "pending", "rework", "approved"].includes(values.status)) invalid("--status 筛选条件无效。");
      qs.set("status", values.status);
    }
  }
  const route = revisions ? "/api/v1/studio/revisions" : "/api/v1/studio/products";
  return client.request("GET", route + (qs.size ? "?" + qs : ""));
}

async function executeStudio(kind, values) {
  if (kind === "login") return runLogin(values);
  if (values.platform !== undefined) values.platform = platformName(values.platform);
  if (values.id !== undefined || !["init", "product list", "feedback"].includes(kind)) values.id = requireId(values.id);
  if (values.timeout !== undefined) timeoutMs(values.timeout);
  for (const flag of ["file", "folder", "title", "cargo", "replace", "rev", "revision", "original", "scene"]) {
    if (values[flag] !== undefined && !values[flag].trim()) invalid("--" + flag + " 不能为空。");
  }
  const conn = resolveConnection(values);
  const client = createHttpClient(conn);
  const platform = platformName(values.platform);
  switch (kind) {
    case "product get": return client.request("GET", productRoute(platform, values.id));
    case "product list": return listData(client, values, false);
    case "product delete": {
      const id = values.id;
      const version = numberOption(values.version ??
        (await client.request("GET", productRoute(platform, id))).product.version, "--version", 1);
      // Never retry a conflict against a newer revision. Limit CLI output to this specific target.
      await client.request("DELETE", "/api/v1/products/" + platform + "/" + encodeURIComponent(id) + "?version=" + version);
      return { deleted: true, platform, platform_id: id, version };
    }
    case "feedback": return listData(client, values, true);
    case "review wait": {
      const step = values.step || "all";
      const url = studioUrl(conn.origin, platform, values.id, step === "all" ? undefined : step);
      if (!values.json) console.error("等待精编工作台审核：" + url);
      const result = await waitForReview(client, platform, values.id, step, values);
      return { ...result, studio_url: url };
    }
    case "product update":
    case "init":
    case "gen images":
    case "gen sku":
    case "gen listing":
    case "gen detail":
    case "compose":
    case "upload":
      return runStage(client, conn, values, kind.split(" ").at(-1));
    default: invalid("未知 Studio 命令：" + kind);
  }
}

function studioClient(values) {
  return createHttpClient(resolveConnection(values));
}

module.exports = { executeStudio, studioClient };
