"use strict";
const path=require("node:path");
const fs=require("node:fs/promises");
const {createHash}=require("node:crypto");
const {origin}=require("./runtime.cjs");
const {inspectImage}=require("../../server/src/services/image-content");
const {createCanvas,loadImage}=require("../../server/node_modules/@napi-rs/canvas");
const nn = i=>String(i+1).padStart(2,"0");
const safe = s=>String(s).replace(/[^a-zA-Z0-9\u4e00-\u9fff_-]/g,"").slice(0,35)||"商品";

async function exportProduct(s,folder,readImage=fetch) {
  if(!s.assembled || !folder)throw Error("请先组装，再指定一个新导出目录。");
  const dest=path.resolve(folder);
  await fs.mkdir(dest);
  const p=s.product;
  const rows=[];
  const first=new Map();
  async function save(url,stem){
    const key=/^\/api\/v1\/cache\/image\/\d+\/ephemeral\/(?:input|result)-([a-f0-9]{64})(?:\?|$)/.exec(url);
    if(!key || new URL(url,origin).origin!==origin)throw Error("仅可导出当前工作区原图");
    const res=await readImage(origin+url,{redirect:"error"});
    if(!res.ok)throw Error("原图读取失败 "+res.status);
    const data=Buffer.from(await res.arrayBuffer());
    const hash=createHash("sha256").update(data).digest("hex");
    if(key[1]!==hash)throw Error("文件摘要不匹配");
    const {mime,width,height}=inspectImage(data);
    const file=stem+"."+({"image/jpeg":"jpg","image/png":"png","image/webp":"webp","image/gif":"gif"}[mime]);
    await fs.mkdir(path.dirname(path.join(dest,file)),{recursive:true});
    await fs.writeFile(path.join(dest,file),data,{flag:"wx"});
    rows.push({file,sha256:hash,width,height});
    first.set(hash,file);
    return file;
  }
  const gallery=[],details=[],sku=[];
  const names=p.sku.map(r=>safe(r.SubSku1.replace(/^.*?[:：]/,"")));
  for(const [i,url] of p.gallery_image_urls.entries())gallery.push(await save(url,"主图/"+nn(i)+"-"+(names[i]||"主图")));
  for(const [i,r] of p.sku.entries()){
    const {sku_id,SubSku1,SubSku2,sku_price,sku_stock}=r;
    const sku_image=r.sku_image_url?await save(r.sku_image_url,"SKU/"+nn(i)+"-"+names[i]):undefined;
    sku.push({sku_id,SubSku1,SubSku2,sku_price,sku_stock,sku_image});
  }
  for(const [i,url] of p.detail_image_urls.entries())details.push(await save(url,"详情图/"+nn(i)+"-"+(names[i]||"详情")));
  const tasks=[];
  for(const t of s.tasks){
    const candidate=t.job.candidates[0];
    const file=await save(candidate.image_url,"场景成图/"+t.id+"-"+safe(t.name)+"-"+safe(t.sceneName));
    const sku_id=t.request_body?.target?.sku_id ?? t.sku_id ?? t.job.target?.sku_id ?? p.sku[t.sku]?.sku_id;
    tasks.push({id:t.id,sku_id,sku:t.name,scene:t.sceneName,file,job_id:t.job.job_id,status:candidate.status,credits:candidate.credits_cost});
  }
  const {product_name,cargo_number,category_id,unit,min_order,attributes_json,price_currency}=p;
  const {title,language,description,keywords,bullet_points}=p.listing_json;
  const product={product_name,cargo_number,category_id:category_id||undefined,unit:unit||undefined,min_order:min_order||undefined,
    attributes_json,price_currency,listing_json:{title,language,description,keywords,bullet_points},gallery,sku,details};
  const write=(name,data)=>fs.writeFile(path.join(dest,name),JSON.stringify(data,null,2)+"\n",{flag:"wx"});
  await write("商品资料.json",product);
  await write("制图清单.json",{version:p.version,debits:s.debits, tasks,files:rows,layouts:s.layouts.map(l=>({file:first.get(l.sha256),source:l.source,kind:l.kind}))});
  if([gallery,sku,details].every(group=>group.length===3)&&sku.every(s=>s.sku_image)){
    const canvas=createCanvas(1540,1850),ctx=canvas.getContext("2d");
    ctx.fillStyle="#f5f3ed"; ctx.fillRect(0,0,1540,1850);
    ctx.fillStyle="#153d35";ctx.font='bold 54px "Microsoft YaHei"';
    ctx.fillText(s.series,60,89);
    ctx.font='28px "Microsoft YaHei"';ctx.fillText("主图    /    SKU 规格图    /    详情图",1015,84);
    const groups=[gallery,sku.map(s=>s.sku_image),details];
    for (const [row,group] of groups.entries()) for(const [i,file] of group.entries()){
      const img=await loadImage(await fs.readFile(path.join(dest,file)));
      const w=460;const h=w*img.height/img.width;
      ctx.drawImage(img,60+i*480,135+row*488,w,h);
    }
    ctx.font='24px "Microsoft YaHei"';ctx.fillText("本地商品    /    "+safe(p.cargo_number)+"     ·     第 "+p.version+" 版",60,1780);
    ctx.fillText("仅供核对    ·    未提交店铺",1172,1780);
    await fs.writeFile(path.join(dest,"商品总览.jpg"),await canvas.encode("jpeg",92),{flag:"wx"});
  }
  return {folder:dest,images:rows.length,skus:sku.length,version:p.version};
}
module.exports={exportProduct};
