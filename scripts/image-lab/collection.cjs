"use strict";
const fs = require("node:fs");
const path = require("node:path");
const {createHash} = require("node:crypto");
const {z} = require("../../server/node_modules/zod");
const {storage} = require("./runtime.cjs");
const {productDraftSchema} = require("../../server/src/schemas/product-draft.schema");

const fileName = z.string().max(180).regex(/^[^\\/:<>?|*"\x00-\x1f]+\.(png|jpe?g|webp)$/i);
const short = z.string().trim().min(1).max(60);
const recipeSchema = z.strictObject({
  series: short.max(8), platform_id: short.regex(/^[a-z0-9_-]+$/i), cargo_number:short, title:z.string().trim().min(1).max(400),
  description:z.string().max(12000), keywords:z.string().max(2000),
  styles:z.array(z.strictObject({sku_id:short, name:short.max(8),size:short.max(10),price:z.string().regex(/^\d{1,10}(\.\d{1,2})?$/).refine(v=>Number(v)>0)})).min(1).max(10),
  scenes:z.array(z.strictObject({name:short,kind:z.enum(["main","sku","detail"]),file:fileName})).length(3),
  shots:z.array(z.strictObject({sku:z.number().int().positive(),scene:z.number().int().positive(),photo:fileName,
    prompt:z.string().trim().min(1).max(9500),frame:z.number().min(0.25).max(1).default(1)})).min(3).max(30)
});
function parseRecipe(raw){
  const recipe=recipeSchema.parse(raw);
  const {styles,scenes,shots}=recipe;
  if(new Set(styles.map(r=>r.sku_id)).size!==styles.length || new Set(scenes.map(r=>r.kind)).size!==3 ||
    new Set(scenes.map(r=>r.name)).size!==scenes.length ||
    shots.length!==styles.length*3 || new Set(shots.map(r=>r.sku+"-"+r.scene)).size!==shots.length ||
    shots.some(r=>r.sku>styles.length||r.scene>3)) throw Error("款式与场景须逐个对应，编码不得重复。");
  return recipe;
}
const load=file=>JSON.parse(fs.readFileSync(file,"utf8").replace(/^\uFEFF/,""));
const write=(file,value)=>fs.writeFileSync(file,JSON.stringify(value,null,2),{flag:"wx",mode:0o600});
async function prepare(locals,folder){
  const cache=path.join(storage,"inputs.json"), file=path.join(storage,"recipe.json");
  const requested=folder?parseRecipe(load(path.join(folder,"制图方案.json"))):null;
  const recipe=fs.existsSync(file)?parseRecipe(load(file)):requested;
  if(!recipe)throw Error("首次启动请传入含制图方案.json 的素材目录");
  if(requested && JSON.stringify(requested)!==JSON.stringify(recipe))throw Error("此工作区已有其他制图方案，请另选工作区。");
  const {styles,scenes,shots}=recipe;
  const identity={platform:"1688",platform_id:recipe.platform_id};
  if(fs.existsSync(cache))return {...load(cache),recipe,identity};
  if(!folder)throw Error("需要补充素材目录");
  const root=fs.realpathSync(folder),originals=[],seen=new Map();
  async function attach(dir,name,label){
    const candidate=path.join(root,dir,name);
    if(seen.has(candidate))return seen.get(candidate);
    const stat=fs.lstatSync(candidate);
    if(!stat.isFile() || stat.size>12*1024*1024 || fs.realpathSync(candidate)!==candidate)throw Error("请检查素材或目录链接");
    const data=fs.readFileSync(candidate);
    const image=await locals.images.putImageAsync(data,{sha256:createHash("sha256").update(data).digest("hex")});
    const url=image.image_url.split("?")[0];
    seen.set(candidate,url);
    originals.push({label,url,file:name,role:dir});
    return url;
  }
  for(const shot of shots) await attach("产品图",shot.photo,styles[shot.sku-1].name);
  const gallery=originals.map(i=>i.url);
  for(const scene of scenes) await attach("场景图",scene.file,scene.name);
  const unit=locals.imageProduction.generation.quote(1).unit_credits;
  const tasks=[];
  for(const shot of shots){
    const sku=shot.sku-1,scene=shot.scene-1,id=shot.sku+"-"+shot.scene;
    const sourceUrl=await attach("产品图",shot.photo),referenceUrl=await attach("场景图",scenes[scene].file);
    const prompt=shot.prompt;
    const request_key=createHash("sha256").update(JSON.stringify([identity,id,sourceUrl,referenceUrl,prompt])).digest("hex");
    tasks.push({id,sku,scene,name:styles[sku].name,sceneName:scenes[scene].name,sourceUrl,referenceUrl,prompt,
      request_body:{...identity,version:1,request_key,source:{image_url:sourceUrl},reference:{image_url:referenceUrl},
        target:{kind:"sku",sku_id:styles[sku].sku_id},prompt,ratio:"1:1",count:1,max_credits:unit}});
  }
  const draft=productDraftSchema.parse({...identity,version:0,product_name:recipe.title,cargo_number:recipe.cargo_number,
    main_image_url:gallery[0],gallery_image_urls:gallery,detail_image_urls:[],attributes_json:[],price_currency:"CNY",
    listing_json:{title:recipe.title,language:"中文",description:recipe.description,keywords:recipe.keywords},
    sku:styles.map(({sku_id,name,size,price},i)=>({sku_id,SubSku1:"款式:"+name,SubSku2:"尺寸:"+size,
      sku_price:price,sku_stock:null,sku_image_url:tasks.find(t=>t.sku===i).sourceUrl}))});
  if(!fs.existsSync(file))write(file,recipe);
  await locals.products.upsertCanvasProduct(draft,"image-lab-seed");
  write(cache,{originals,tasks});
  return {originals,tasks,identity,recipe};
}
module.exports={prepare,parseRecipe};
