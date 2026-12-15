"use strict";
const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { inspectImage } = require("../server/src/services/image-content");
const { readSource } = require("./plan.cjs");

const kinds = { main:"主图", sku:"SKU", detail:"详情图" };
const hash = data => createHash("sha256").update(data).digest("hex");
const safe = text => text.replace(/[^\p{L}\p{N}_-]/gu,"_");
const escape = text => String(text).replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;");

function preview(product, rows) {
  const cards = rows.map(row => `<article>
    <header><h2>${escape(row.name)}</h2><span>${escape(row.id)}　·　${escape(row.size)}　·　¥${escape(row.price)}</span></header>
    <div>${Object.entries(kinds).map(([kind,label])=>`<a href="${row[kind]}">
      <img src="${row[kind]}" alt="${escape(row.name)}${label}"><b>${label}</b></a>`).join("")}</div>
  </article>`).join("");
  return `<!doctype html><html lang="zh-CN"><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' file:; style-src 'unsafe-inline'">
<title>${escape(product.product_name)}</title>
<style>
*{box-sizing:border-box}body{margin:0 auto;max-width:1160px;background:#faf8f2;color:#143e34;font:16px/1.7 system-ui,sans-serif;padding:4vw}
h1,h2{font-family:"Noto Serif CJK SC","SimSun",serif;line-height:1.35;margin:.45em 0}h1{font-size:clamp(25px,3.3vw,40px)}
small{color:#876737;letter-spacing:2px}p{max-width:52em;color:#53665f}
article{border-top:1px solid #d4cbb6;margin:32px 0}header{display:flex;justify-content:space-between;align-items:center;gap:4px;flex-wrap:wrap;padding:12px 0}
div{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:18px}a{background:#fff;padding:10px;text-align:center;color:inherit;text-decoration:none}
img{width:100%;aspect-ratio:4/5;display:block;object-fit:contain}b{font-size:14px}a:hover{box-shadow:0 4px 18px #22443518}
@media(max-width:660px){div{grid-template-columns:1fr}img{aspect-ratio:auto}header{display:block}}
</style>
<body><small>商品预览　/　${escape(product.cargo_number)}　/　${rows.length} 款</small>
<h1>${escape(product.product_name)}</h1><p>${escape(product.listing_json.description)}</p>
<p>点击图片查看原尺寸。商品属性、库存和销售单位以最终确认资料为准。</p>${cards}</body></html>\n`;
}

async function exportProduct({out, plan, receipt, product, request}) {
  const dir = path.resolve(out);
  const exists = await fs.lstat(dir).catch(error => { if (error.code !== "ENOENT") throw error; });
  if (exists && !exists.isDirectory()) throw Error("导出位置必须是目录");
  if (!exists) await fs.mkdir(path.dirname(dir), {recursive:true});
  const dest = exists ? await fs.realpath(dir) : await fs.mkdtemp(dir + ".tmp-");
  const files = [];
  // Existing exports are read-only. Accept them only if every byte matches.
  async function write(file, bytes, legacy) {
    const name = path.join(dest, file);
    if (exists) {
      const actual = (await fs.realpath(name)) === name && hash(await fs.readFile(name));
      if (actual !== hash(bytes) && (legacy === undefined || actual !== hash(legacy))) {
        throw Error("已有文件与本次结果不一致，请指定新的导出目录 " + file);
      }
    } else {
      await fs.mkdir(path.dirname(name), {recursive:true});
      await fs.writeFile(name,bytes,{flag:"wx"});
    }
  }
  const json = data => JSON.stringify(data,null,2)+"\n";
  try {
    const { platform_id, version, product_name, cargo_number, attributes_json, price_currency, listing_json } = product;
    const { title, description, keywords, language, bullet_points } = listing_json;
    const material = { platform_id, version, product_name, cargo_number, attributes_json, price_currency,
      listing_json:{title,description,keywords,language,bullet_points}, gallery:[], sku:[], details:[] };
    const rows = [], layouts = [], sources = [], slots = new Map(receipt.layouts.map(row=>[row.sku_id+"/"+row.kind, row]));
    const bySku = new Map(product.sku.map(row=>[row.sku_id,row]));
    for (const [index,style] of plan.body.styles.entries()) {
      const sku = bySku.get(style.sku_id);
      const row = {id:style.sku_id, name:style.name, size:style.size, price:sku.sku_price};
      const urls = {main:product.gallery_image_urls[index], sku:sku.sku_image_url, detail:product.detail_image_urls[index]};
      for (const [kind,folder] of Object.entries(kinds)) {
        const record = slots.get(row.id+"/"+kind);
        const route = urls[kind].split("?")[0];
        if (!record || record.source_sha256 !== style[kind].asset_id || !route.endsWith("/result-"+record.sha256)) {
          throw Error("商品图片回读不一致 " + row.id + " " + kind);
        }
        const bytes = await request(route,{binary:true});
        const {width,height} = inspectImage(bytes,{sha256:record.sha256,mime:"image/png"});
        const file = folder+"/"+String(index+1).padStart(2,"0")+"-"+safe(row.name)+".png";
        await write(file,bytes);
        row[kind] = file;
        layouts.push({...record,file,width,height});
        files.push({file,sha256:record.sha256,width,height});
      }
      rows.push(row);
      material.gallery.push(row.main);
      material.details.push(row.detail);
      const {sku_id,SubSku1,SubSku2,sku_price,sku_stock} = sku;
      material.sku.push({sku_id,SubSku1,SubSku2,sku_price,sku_stock,sku_image:row.sku});
    }
    for (const [sha256,name] of plan.sources) {
      const {buffer,width,height,mime} = await readSource(plan.root,name,sha256);
      const ext = {"image/jpeg":"jpg","image/png":"png","image/webp":"webp","image/gif":"gif"}[mime];
      const file = "AI生成原图/"+String(sources.length+1).padStart(2,"0")+"-"+safe(path.parse(name).name).slice(0,60)+"."+ext;
      await write(file,buffer);
      sources.push({file,sha256});
      files.push({file,sha256,width,height});
    }
    const originals = new Map(sources.map(s => [s.sha256, s.file]));
    const tasks = plan.sourceTasks.map(({sha256, ...task}) => ({
      ...task, file: originals.get(sha256), status: "succeeded"
    }));
    const manifest = {platform_id,version,template_id:receipt.template_id,digest:receipt.digest,
      credits:0, sources, layouts, files};
    await write("商品资料.json",json(material));
    // Old exports lack the task mapping. Replay checks their exact bytes without modifying them.
    await write("制图清单.json",json({...manifest, tasks}),json(manifest));
    await write("商品预览.html",preview(material,rows));
    if (!exists) await fs.rename(dest,dir);
    return {out:dir, export_reused:Boolean(exists)};
  } catch (error) {
    if (!exists) await fs.rm(dest,{recursive:true,force:true});
    else if (error.code==="ENOENT") throw Error("已有导出目录缺少文件，请指定新的导出目录");
    throw error;
  }
}
module.exports = {exportProduct};
