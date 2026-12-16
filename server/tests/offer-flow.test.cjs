"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),os=require("node:os");
const {createFlowLog}=require("../src/services/ali1688-flow-log");
const {formFields}=require("../src/services/ali1688-popular-draft");

test("image progress counts album cache hits without including URLs or opening a picker",async t=>{
  const {cacheFile,uploadImages}=require("../src/services/ali1688-private-images");
  const prior=process.env.STORAGE_ROOT;
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"offer-progress-"));
  process.env.STORAGE_ROOT=dir;
  t.after(()=>{
    if(prior===undefined)delete process.env.STORAGE_ROOT;else process.env.STORAGE_ROOT=prior;
    fs.rmSync(dir,{recursive:true,force:true});
  });
  const Data="iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAJklEQVR4nO3NMQ0AAAwDoPo33arYsQQMkB6LQCAQCAQCgUAg+BIMi1X0pjxKe0gAAAAASUVORK5CYII=";
  const {sha256}=require("../src/services/image-content").inspectImage(Buffer.from(Data,"base64"));
  const target=cacheFile("shop","private",sha256);
  fs.mkdirSync(path.dirname(target),{recursive:true});
  fs.writeFileSync(target,"https://cbu01.alicdn.com/secret.jpg");
  const events=[];
  const result=await uploadImages(null,{key:{Mime:"image/png",Data}},"private","shop",assert.fail,(stage,meta)=>events.push({stage,...meta}));
  assert.equal(result.count,0);
  assert.equal(events[1].stage,"image_cached");
  assert.equal(events[1].cached,1);
  assert.equal(events[1].uploaded,0);
  assert.ok(events[1].item_ms>=0);
  assert.doesNotMatch(JSON.stringify(events),/secret|private/);
});

test("offer flow logs correlate tasks but do not accept secrets, page text, or raw products",t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"flow-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const log=createFlowLog(dir);
  const d={tenant_id:4,shop_id:42,task_id:"pt1688_0123456789abcdef",platform_id:"private",sku:"private",cookie:"private",body:"private",
    message:"private",code:"LOGIN_REQUIRED",blockers:[{code:"NO_SKU",message:"private"}]};
  log("queued",d);
  log("session_failed",{...d,elapsed_ms:120});
  const text=fs.readFileSync(path.join(dir,fs.readdirSync(dir)[0]),"utf8");
  assert.doesNotMatch(text,/private|cookie/);
  const rows=text.trim().split("\n").map(s=>JSON.parse(s));
  assert.deepEqual(rows.map(r=>r.stage),["queued","session_failed"]);
  assert.equal(rows[1].task_id,d.task_id);
  assert.equal(rows[1].elapsed_ms,120);
  assert.deepEqual(rows[0].blockers,["NO_SKU"]);
});

test("new draft maps SKU prices, one dispatch, private freight and escaped details without enabling publish",()=>{
  const product={title:"耳饰",min_order:2,unit:"只",gallery_image_urls:["a"],detail_image_urls:["a"],
    listing_json:{description:"<script>"},sale_terms:{mode:"sku",custom:false,dispatch:[{end:"",code:"ssbxsfh"}]},
    sku:["红","蓝"].map((v,i)=>({sku_id:"A"+i,SubSku1:"颜色:"+v,sku_price:i?"4.24":"6.46",sku_stock:0,sku_weight:"6",sku_image_url:"a"}))};
  const req={mode:"draft",cargo_number:"A",product};
  const modules={freight_type:"T",address:"12",freight_id:"25",weight:true};
  const images={a:{url:"https://cbu01.alicdn.com/a.jpg",imageWidth:1024,imageHeight:1024}};
  const f=formFields(req,modules,{"p-2":{text:"金属",value:"5"}},images);
  assert.deepEqual(f.skuTable.map(s=>s.sku_price),[6.46,4.24]);
  assert.equal(f.skuTable[0].sku_amountOnSale,0);
  assert.equal(f.officialLogistics.skuInfo[1].weight,6);
  assert.equal(f.officialLogistics.skuInfo[1].volume,undefined);
  const measured=structuredClone(product);
  Object.assign(measured.sku[0],{sku_length:"8",sku_width:"6",sku_height:"2"});
  Object.assign(measured.sku[1],{sku_length:0.1,sku_width:0.2,sku_height:3});
  const result=formFields({...req,product:measured},modules,{},images);
  assert.deepEqual(result.officialLogistics.skuInfo.map(x=>[x.key,x.volume]),[[result.skuTable[0].key,96],[result.skuTable[1].key,0.06]]);
  delete measured.sku[0].sku_width;
  assert.throws(()=>formFields({...req,product:measured},modules,{},images),{code:"PUBLISH_FORM_INVALID"});
  assert.equal(f.buyerProtection.selectedServices.dsc[0].steps.length,1);
  assert.equal(f.freight.freightId,25);
  assert.equal(f.catProp["p-1398"],"A");
  assert.doesNotMatch(f.content,/<script>/);
  for(const fields of [{mode:"live"},{draft_id:"34"}])assert.throws(()=>formFields({...req,...fields},modules,{},images),{code:"PUBLISH_FORM_INVALID"});
});

test("shop cookies reads stdin, deduplicates equal header pairs and keeps credentials out of output",async t=>{
  const {spawn}=require("node:child_process");
  const server=require("node:http").createServer(async (req,res)=>{
    let body="";
    for await (const buf of req)body+=buf;
    const reply=data=>res.end(JSON.stringify({ok:true,data}));
    if(req.method==="GET"&&req.url==="/api/v1/1688/shops")return reply({shops:[{id:1,name:"sample"}]});
    calls.push([req.url,JSON.parse(body)]);
    reply({shop:{login_status:"online"},import_result:{verified:true,imported_count:2,cookies:"do-not-print"}});
  });
  const calls=[];
  await new Promise(r=>server.listen(0,"127.0.0.1",r));
  t.after(()=>server.close());
  const run=header=>new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[path.resolve(__dirname,"../../tools/starspace.cjs"),"shop","--action","cookies",
      "--name","sample","--stdin","--apply","--json"],{env:{...process.env,STARSPACE_URL:"http://127.0.0.1:"+server.address().port,STARSPACE_TOKEN:"fixture"}});
    let out="";
    for(const pipe of [child.stdout,child.stderr])pipe.on("data",chunk=>out+=chunk);
    child.on("error",reject);child.on("close",status=>resolve({status,out}));
    child.stdin.end(header);
  });
  const good=await run("Cookie: a=do-not-print; a=do-not-print; b=x==");
  assert.equal(good.status,0);
  assert.doesNotMatch(good.out,/do-not-print/);
  assert.deepEqual(calls,[["/api/v1/1688/shops/1/cookies",{cookies:"a=do-not-print; b=x==",verify:true}]]);
  const conflict=await run("a=do-not-print; a=changed");
  assert.equal(conflict.status,1);
  assert.doesNotMatch(conflict.out,/do-not-print/);
  assert.equal(calls.length,1);
});

test("readback compares colour images, detail HTML, SKU price and dispatch from the reopened draft",async()=>{
  const {readSaved}=require("../src/services/ali1688-popular-read");
  const vm=require("node:vm");
  const sku={sku_id:"A",SubSku1:"颜色:银",sku_price:"4.24",sku_stock:0,sku_weight:6,
    sku_length:8,sku_width:6,sku_height:2,sku_image_url:"image"};
  const req={mode:"draft",cat_id:"1037271",cargo_number:"ABC",draft_id:"456",
    product:{title:"耳钉",unit:"只",min_order:2,sku:[sku],gallery_image_urls:["image"],detail_image_urls:["image"],
      listing_json:{description:"银色"},sale_terms:{dispatch:[{code:"ssbxsfh"}]}}};
  const src="https://cbu01.alicdn.com/img/ibank/sample.jpg";
  const modules={freight_type:"T",freight_id:"11",weight:true,address:"55"};
  const fields=formFields({...req,draft_id:undefined},modules,{}, {image:{url:src}});
  fields.primaryPicture.imageList[0].url="img/ibank/sample.jpg";
  fields.saleProp["p-3216"][0].imgUrl="img/ibank/sample.jpg";
  fields.description={detailList:[{contentUrl:"https://itemcdn.tmall.com/1688offer/fixture"}]};
  const run=()=>{
    const result={global:{systemParam:{catId:1037271,draftId:"456"}},
      data:Object.fromEntries(Object.entries(fields).map(([k,value])=>[k,{fields:{value}}]))};
    const context={req,modules,URL,AbortSignal,location:new URL("https://offer-new.1688.com/popular/publish.htm?draftId=456&operator=draft2offer"),
      document:{scripts:[{textContent:"window.context = (function(){return c})({},"+JSON.stringify({result})+");"}]},
      pictures:{image:src},fetch:async()=>({ok:true,text:async()=>'var offer_details='+JSON.stringify({content:fields.content})}),
      DOMParser:class{parseFromString(html){assert.match(html,/sample.jpg/);return {images:[{getAttribute:()=>src}],body:{textContent:"银色"}};}}};
    return vm.runInNewContext("("+readSaved+")(req,modules,{},pictures)",context);
  };
  const initial=await run();
  assert.equal(initial.missing.length+initial.differences.length,0);
  delete fields.officialLogistics.skuInfo[0].volume;
  assert.deepEqual([...(await run()).missing],["sku[0].volume"]);
  fields.officialLogistics.skuInfo[0].volume=96;
  fields.skuTable[0].sku_price=2;
  fields.primaryPicture.imageList[0].url="img/ibank/wrong.jpg";
  fields.buyerProtection.selectedServices.dsc[0].steps.push({value:"drfh"});
  const diff=await run();
  assert.ok(diff.missing.includes("dispatch"));
  assert.deepEqual(Array.from(diff.differences,d=>d.field),["gallery[0]","sku[0].sku_price"]);
});

test("only a specific draft ID can open the seller page, never a cargo search",async()=>{
  const {DraftService}=require("../src/services/ali1688-draft.service");
  const shop={id:1,login_username:"fixture"};
  let calls=0;
  const service=new DraftService({sellerShop:()=>shop,clientFor:()=>{calls++;}});
  await assert.rejects(service.inspect({shop_id:1,payload:{}},shop),{code:"DRAFT_CHECK_INCOMPLETE"});
  assert.equal(calls,0);
});

test("stud draft reserves the fifth slot, keeps SKU images and maps the conditional style",()=>{
  const {assemble}=require("../src/services/listing-assembly");
  const {withStyle,styleIssue}=require("../src/services/listing-style");
  const styleGroups=require("../src/db/ali1688-stud-styles.json");
  const rule={id:"p-18066441",label:"风格分类",required:true,options:[["1","时尚通勤"],["2","甜美风"]],styleGroups};
  const rules={attributes:[rule],image_limit:5,title_limit:60};
  const attrs=[{name:"风格分类",value:"时尚通勤"}];
  assert.ok(styleIssue(styleGroups,attrs));
  assert.equal(withStyle(rules,styleGroups,"甜美风").attributes.length,1);
  assert.equal(withStyle(rules,styleGroups,"时尚通勤").attributes[1].options.length,86);
  const shop={id:1,tenant_id:1,publish_config:{}};
  const modules={rules,content_id:"default",logistics:{address:"1",freight:[{id:"3",enabled:true,weight:false,mode:"T"}]}};
  const p={title:"样品",unit:"只",min_order:2,attributes_json:attrs,listing_json:{},sale_terms:{mode:"sku",custom:false,
    dispatch:[{end:"",code:"ssbxsfh"}]},gallery_image_urls:["main"],detail_image_urls:[],
    sku:[{sku_id:"S",SubSku1:"颜色:银",sku_image_url:"sku",sku_price:"9.90",sku_stock:0}]};
  const build=()=>assemble(p,shop,"1037271",null,modules,{freight_id:"3"});
  const blockers=build().blockers.map(b=>b.code);
  assert.ok(blockers.includes("NO_WHITE_IMAGE")&&blockers.includes("ATTRIBUTE_REQUIRED"));
  attrs.push({name:"风格",value:"百搭风"});
  p.white_image_url="white";
  const {payload,blockers:errors}=build();
  assert.deepEqual(errors,[]);
  assert.equal(payload.category_values["p-18066441-401"].text,"百搭风");
  const f=formFields({product:payload,cargo_number:"T",mode:"draft"},payload.listing_modules,payload.category_values,
    {main:{url:"main"},white:{url:"white"},sku:{url:"sku"}});
  assert.deepEqual(f.primaryPicture.imageList.map(x=>x.url),["main",undefined,undefined,undefined,"white"]);
  assert.equal(f.saleProp["p-3216"][0].imgUrl,"sku");
  assert.deepEqual(p.gallery_image_urls,["main"]);
  attrs[0].value="甜美风";
  assert.ok(build().blockers.some(b=>b.code==="LINKED_ATTRIBUTES_INVALID"));
});

// ---- Consolidated from listing-assembly.test.cjs ----
(() => {
"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {assemble}=require("../src/services/listing-assembly");
test("assembly puts white last, preserves commercial SKU rows, checks required fields and weight",()=>{
  const shop={tenant_id:1,id:2,login_username:"fixture",publish_config:{}};
  const p={sale_terms:{mode:"sku",custom:false,dispatch:[{end:"",code:"ssbxsfh"}]},title:"耳饰",listing_json:{},attributes_json:[{name:"材质",value:"银"}],
    gallery_image_urls:["main","white","third"],detail_image_urls:["a","b"],
    sku:[{sku_id:"a",SubSku1:"红",SubSku2:"银",sku_price:"10",sku_stock:0,sku_image_url:"red"},
      {sku_id:"b",SubSku1:"红",SubSku2:"金",sku_price:"12",sku_stock:2},
      {sku_id:"c",SubSku1:"蓝",SubSku2:"银",sku_price:"14",sku_stock:3}]};
  const modules={content_id:"c",category:{version:4,attributes:{材质:"铜"}},
    content:{version:2,require_white:true,axes:["颜色","纯度"],image_axis:0},
    rules:{title_limit:60,image_limit:3,axes:[{label:"颜色",image:true},{label:"纯度"}],
      attributes:[{label:"材质",id:"p-2",required:true,options:[["21","银"]]}]},
    logistics:{address:"2",freight:[{id:"3",weight:true,enabled:true,rate_digest:"one"}]}};
  const build=()=>assemble(p,shop,"333",null,modules,{freight_id:"3",white_index:1});
  assert.equal(build().blockers[0].code,"WEIGHT_REQUIRED");
  for (const row of p.sku) row.sku_weight=5;
  const {payload,blockers}=build();
  assert.deepEqual(blockers,[]);
  assert.deepEqual(payload.gallery_image_urls,["main","third","white"]);
  assert.deepEqual(payload.detail_image_urls,["a","b"]);
  assert.equal(payload.category_values["p-2"].text,"银");
  assert.equal(payload.sku.length,3);
  assert.deepEqual(payload.sku.map(row=>row.sku_price),["10","12","14"]);
  assert.deepEqual(payload.sale_terms,p.sale_terms);
  assert.equal(payload.sku[1].sku_image_url,"red");
  assert.equal(payload.sku[0].sku_stock,0);
  assert.equal(p.sku[1].sku_image_url,undefined);
  modules.rules.image_limit=2;
  assert.equal(build().blockers[0].code,"IMAGE_LIMIT");
});

test("legacy terms cannot override SKU prices or pass assembly without freight modules",()=>{
  const shop={tenant_id:1,id:2,publish_config:{}};
  const slot={end:"",code:"ssbxsfh"};
  const legacy={mode:"quantity",custom:false,prices:[{from:"10",price:"1"}],dispatch:[slot]};
  for (const sale_terms of [undefined,legacy,{mode:"sku",custom:false,dispatch:[slot,slot]}]) {
    const product={sale_terms,min_order:3,attributes_json:[],listing_json:{},sku:[{sku_price:"10"},{sku_price:"12"}]};
    const {payload,blockers}=assemble(product,shop,"333",null,{});
    assert.deepEqual(blockers.map(x=>x.code),["TRADE_INVALID"]);
    assert.deepEqual(payload.sku.map(row=>row.sku_price),["10","12"]);
    assert.equal(payload.min_order,3);
  }
});
})();
