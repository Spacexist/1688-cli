"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),os=require("node:os");
const {createFlowLog}=require("../src/services/ali1688-flow-log");
const {formFields}=require("../src/services/ali1688-popular-draft");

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
  const sku={sku_id:"A",SubSku1:"颜色:银",sku_price:"4.24",sku_stock:0,sku_weight:6,sku_image_url:"image"};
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
  fields.skuTable[0].sku_price=2;
  fields.primaryPicture.imageList[0].url="img/ibank/wrong.jpg";
  fields.buyerProtection.selectedServices.dsc[0].steps.push({value:"drfh"});
  const diff=await run();
  assert.ok(diff.missing.includes("dispatch"));
  assert.deepEqual(Array.from(diff.differences,d=>d.field),["gallery[0]","sku[0].sku_price"]);
});

test("draft index checks all pages, tolerates legacy IDs and rejects incomplete pages",async()=>{
  const {draftIndex,checkIndex}=require("../src/services/ali1688-draft-index");
  const id="aa0011223344556677889911";
  let href,missing=false;
  const reply=i=>{
    page.onNetwork("Network.responseReceived",{requestId:i,type:"XHR",response:{status:200,
      url:"https://h5api.m.1688.com/h5/mtop.1688.offermanagedetailqueryservice.querydraftoffers/1.0/"}});
    page.onNetwork("Network.loadingFinished",{requestId:i});
  };
  const page={navigate:async target=>{href=target;if(target.includes("manage-home"))reply(1);},
    check:async()=>({url:new URL(href)}),
    send:async(_,p)=>({body:JSON.stringify({data:{total:2,index:p.requestId,pageSize:1,
      datas:p.requestId===1?[{_id:id,categoryId:1}]:missing?[]:[{_id:"123",categoryId:1}]}})}),
    run:async(_,key)=>{
      if(typeof key==="string")return key==="123"?"A":"";
      if(key===1)reply(2);
      return true;
    }};
  const rows=await draftIndex(page,"1");
  assert.equal(rows.length,2);
  assert.equal(await checkIndex(page,"1","A",rows),"123");
  missing=true;
  await assert.rejects(draftIndex(page,"1"),{code:"DRAFT_CHECK_INCOMPLETE"});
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
