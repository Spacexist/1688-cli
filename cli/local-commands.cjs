// Local file access stays within the explicitly configured product directory.
const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { importTool, prepareProduct } = require("./local-product.cjs");
const uploadTool = {
  name: "local_attach_image",
  description: "Upload one original image relative to the configured product folder. Use the returned image_url in canvas_save_product_draft or canvas_patch_board.",
  inputSchema: { type: "object", properties: { file: { type: "string", minLength: 1, maxLength: 500 } },
    required: ["file"], additionalProperties: false },
  annotations: { title: "附加本机商品原图", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }
};

async function original(root, file) {
  if (typeof file !== "string" || !file || file.length > 500 || /[:\x00]/.test(file) ||
    path.isAbsolute(file) || file.split(/[\\/]/).includes("..")) throw Error("需要相对图片路径");
  const base = await fs.realpath(root);
  const target = await fs.realpath(path.join(base, file));
  const rel = path.relative(base, target);
  if (path.isAbsolute(rel) || rel.split(path.sep)[0] === "..") throw Error("图片不在已指定的商品目录内");
  const mime = new Map([[".jpg","image/jpeg"],[".jpeg","image/jpeg"],[".png","image/png"],[".webp","image/webp"],[".gif","image/gif"]])
    .get(path.extname(target).toLowerCase());
  if (!mime) throw Error("只支持 JPG、PNG、WebP 和 GIF");
  const handle = await fs.open(target, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > 12 * 1024 * 1024) throw Error("原图须在 12 MB 以内");
    const bytes = await handle.readFile();
    if (bytes.length !== stat.size) throw Error("文件已变动");
    const prefix = bytes.subarray(0, 12).toString("hex");
    const types = { "image/png": /^89504e470d0a1a0a/, "image/jpeg": /^ffd8ff/, "image/gif": /^47494638/, "image/webp": /^52494646.{8}57454250/ };
    if (!types[mime].test(prefix)) throw Error("图片内容与扩展名不匹配");
    return { bytes, mime, digest: createHash("sha256").update(bytes).digest("hex") };
  } finally { await handle.close(); }
}

const templatesTool = {
  name: "local_list_publish_templates",
  description: "Read the configured shop template export. Check shop, category, materials and conflicts. Never applies the template or publishes.",
  inputSchema: { type: "object", properties: { category_id: { type: "string" }, subject: { type: "string" } }, additionalProperties: false },
  annotations: { title: "查询本机店铺模板快照", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
};

async function templateSnapshot(file, { category_id, subject } = {}) {
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw Error("invalid template file");
  const data = JSON.parse(await fs.readFile(file, "utf8"));
  const templates = [];
  for (const group of data.groups) {
    // The exported editor uses category 0 for the shared detail block.
    // Include it in the captured category, without claiming other categories match.
    const shared = group.type === "description-smartdesign" && String(group.category_id) === "0";
    if (category_id && String(group.category_id) !== category_id && !(shared && String(data.category_id) === category_id)) continue;
    for (const template of group.templates) {
      if (subject && subject !== template.subject) continue;
      const c = template.comps;
      const components = (c.groupList || []).flatMap(g => g.components || []);
      const attrs = Object.entries(c.catProp || {}).filter(([, v]) => typeof v?.text === "string")
        .map(([id, v]) => ({ id, text: v.text }));
      const grades = new Set([c.title || "", ...attrs.map(a => a.text)]
        .flatMap(s => s.toUpperCase().match(/F136|G23|316L/g) || []));
      const images = components.map(c => c.src).filter(url => /^https:\/\/[a-z0-9.-]+\.alicdn\.com\//i.test(url));
      const offers = components.flatMap(c => c.items || []).map(i => ({ offer_id: String(i.itemId), title: i.title }));
      templates.push({ id:template.id ?? template.template_id, group: group.name, type: group.type, category_id: group.category_id, subject: template.subject,
        modified: template.gmt_modified, title: c.title, attrs, images, offers,
        warnings: grades.size > 1 ? ["材质牌号不一致，须核实 " + [...grades].join(" / ")] : [] });
    }
  }
  return { source: "local_snapshot", shop: data.shop, captured: data.captured, category: data.category, category_id:data.category_id, templates };
}

function makeLocalCommands({ STARSPACE_URL, STARSPACE_TOKEN, STARSPACE_ASSET_DIR, STARSPACE_TEMPLATE_FILE }) {
  const url = new URL(STARSPACE_URL);
  if (!STARSPACE_TOKEN || url.username || url.password ||
    !(url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1","localhost","[::1]"].includes(url.hostname)))) {
    throw Error("需要令牌及 HTTPS 或回环地址");
  }
  async function send(route, body, headers) {
    const res = await fetch(new URL(route, url.origin), {
      method: body===undefined?"GET":"POST", body, headers: { ...headers, Authorization: "Bearer " + STARSPACE_TOKEN },
      redirect: "error", signal: AbortSignal.timeout(180000)
    });
    if (!res.ok) {
      if (route === "/api/v1/cache/assets") {
        const error = (await res.json().catch(() => null))?.error;
        if (/^IMAGE_STOR(E|AGE)_/.test(error?.code)) {
          throw Object.assign(Error("服务器未能保存原图，请检查磁盘空间、目录权限和工作区配额。"), { code: error.code });
        }
      }
      throw Error("工作台返回 HTTP " + res.status);
    }
    if (res.status === 202 || res.status === 204) return;
    return res.json();
  }
  const route="/api/v1/cli/commands";
  const catalog=async()=> (await send(route)).data.capabilities.map(c=>({name:c.command_name,inputSchema:c.input_schema}));
  const allowed=tools=>tools.some(t=>t.name==="canvas_save_product_draft");
  const canPrepare=tools=>allowed(tools) && ["ali1688_prepare_publish","products_get_detail"].every(name=>tools.some(t=>t.name===name));
  async function invoke(name,args) {
    if (!/^[a-z0-9_.-]+$/i.test(name)) throw Error("Invalid command name");
    const res=await fetch(new URL(route+"/"+name,url.origin),{method:"POST",redirect:"error",
      headers:{Authorization:"Bearer "+STARSPACE_TOKEN,"Content-Type":"application/json"},
      body:JSON.stringify(args || {}),signal:AbortSignal.timeout(180000)});
    const body=await res.json();
    return {isError:!res.ok || !body.ok,structuredContent:body.ok?body.data:body.error};
  }
  async function attach(file, byDigest) {
    const { bytes, mime, digest } = await original(STARSPACE_ASSET_DIR, file);
    if (byDigest?.has(digest)) return byDigest.get(digest);
    const result = await send("/api/v1/cache/assets", bytes, { "Content-Type": mime,
      "X-Image-Bytes": String(bytes.length), "X-Image-Sha256": digest });
    if (!result?.data?.image_url) throw Error("IMAGE_NOT_ATTACHED");
    const asset = { image_url: result.data.image_url, sha256: digest, bytes: bytes.length,
      asset_id: result.data.asset_id, image_storage: result.data.image_storage };
    byDigest?.set(digest, asset);
    return asset;
  }
  return async function command(name,args) {
    if (name==="list") {
      const tools=await catalog();
      if (STARSPACE_ASSET_DIR && allowed(tools)) tools.push(uploadTool);
      if (STARSPACE_ASSET_DIR && canPrepare(tools)) tools.push(importTool);
      if (STARSPACE_TEMPLATE_FILE && tools.some(t=>t.name==="ali1688_list_shops")) tools.push(templatesTool);
      return tools;
    }
    if ([uploadTool.name,templatesTool.name,importTool.name].includes(name)) {
      const reply=(structuredContent,isError)=>({structuredContent,isError});
      const access=await catalog();
      if (name === templatesTool.name) {
        if (!STARSPACE_TEMPLATE_FILE || !access.some(t => t.name === "ali1688_list_shops")) {
          return reply({ code: "TEMPLATES_NOT_ENABLED" }, true);
        }
        try { return reply(await templateSnapshot(STARSPACE_TEMPLATE_FILE, args), false); }
        catch { return reply({ code: "INVALID_TEMPLATE_SNAPSHOT" }, true); }
      }
      if (!STARSPACE_ASSET_DIR || !allowed(access)) {
        return reply({ code: "ATTACH_NOT_ENABLED" }, true);
      }
      if (name === importTool.name) {
        if (!canPrepare(access)) return reply({ code: "PREPARE_NOT_ENABLED" }, true);
        try {
          // Do not reuse expiring URLs across imports.
          const byDigest = new Map();
          const data = await prepareProduct(STARSPACE_ASSET_DIR, args, file => attach(file, byDigest), invoke);
          const image_storage = byDigest.values().next().value?.image_storage;
          return reply({ ...data, image_storage }, !data.saved || !!data.preflight_error);
        } catch (error) {
          if (/^IMAGE_STOR(E|AGE)_/.test(error.code)) return reply({ code: error.code, message: error.message }, true);
          return reply({ code: "PREPARE_INCOMPLETE", message: "请核对商品资料、图片、连接和商品库版本，未向店铺提交。" }, true);
        }
      }
      try { return reply(await attach(args?.file), false); }
      catch (error) {
        if (/^IMAGE_STOR(E|AGE)_/.test(error.code)) return reply({ code: error.code, message: error.message }, true);
        return reply({ code: "INVALID_LOCAL_IMAGE", message: "请核对指定商品目录内的图片、格式和大小。" }, true);
      }
    }
    return invoke(name,args);
  };
}

module.exports={makeLocalCommands,templateSnapshot,localTools:[uploadTool,importTool,templatesTool]};
