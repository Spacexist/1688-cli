"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const path=require("node:path");
const fs=require("node:fs");
const {spawn}=require("node:child_process");
const {once}=require("node:events");
const {setTimeout:delay}=require("node:timers/promises");
const {connectCdp,readActiveCdpUrl}=require("../src/services/ali1688-cdp");
const express=require("express");
const chrome=process.env.TEST_CHROME_BIN;
test("Studio and Overview render isolated shop workflows on desktop and mobile",{
  skip:!chrome && "set TEST_CHROME_BIN",timeout:60000
},async t=>{
  const app=express();
  app.get("/src/auth-bootstrap.js",(_,res)=>res.type("js").send(`
    const p = {platform:"1688",platform_id:"A",product_name:"多规格耳钉",version:3,cargo_number:"F-00221",
      category_id:"333",gallery_image_urls:["/a.png","/b.png","/c.png"],sku_count:2,
      sku:[{sku_id:"gold",sku_price:"4.24",sku_stock:0},{sku_id:"silver",sku_price:"4.60",sku_stock:12}]};
    const record = {...p,task_id:"t",batch_id:"batch1",draft_id:"789",status:"draft",stage:"draft_check_pending",
      draft_url:"https://offer.1688.com/offer/post/fillProductInfo.htm?operator=draft2offer&offerDraftId=789",
      draft_check:{differences:[{field:"sku[gold].sku_stock",expected:0,actual:"<script>"}]}};
    window.writes=[];
    const rules={attributes:[{id:"p-1",label:"风格分类",required:true,options:[["7","简约"]]}],axes:[{label:"颜色"}],image_limit:5};
    const modules={shop_id:1,cat_id:"333",rules,content_ids:["饰品"],content_id:"饰品",
      logistics:{address:"12",region:"浙江省 金华市 义乌市",version:4,checked_at:"2026-01-01T00:00:00Z",
        freight:[{id:"31",name:"标准",enabled:true,weight:true,rates:[{area:"全国",fee:"首重 3 元"}]}]}};
    window.FashionClipAuth={
      connectTicketSse:({onmessage})=>{window.changeCat=cat=>{p.category_id=cat;p.version++;
        onmessage({data:JSON.stringify({resource:"product",action:"updated",ids:["1688","A"],version:p.version})})};return {close(){}}},
      ensureAuthenticated:async()=>({tenant:{id:1},user:{username:"运营",id:1},features:{allow_1688:true}}),
      fetch:async(url,opts)=>{
        const path=new URL(url,location.href).pathname.split("/api/v1/")[1];
        const result = {
          "studio/products":{items:[p],total:1,counts:{all:1}},
          "studio/products/1688/A":{product:p,stages:{},review_note:{text:"核实规格图",version:2,product_id:1},
            attribute_catalog:{"122700007":{fields:[{name:"造型",required:true,values:["圆形"]},
              {name:"品牌",recommended:true,values:[],custom:true},
              {name:"佩戴方式",uiType:"input",maxLength:50,values:[],custom:true},
              {name:"货号",uiType:"input",maxLength:50,values:[],custom:true},
              {name:"珍珠类型",uiType:"input",maxLength:50,values:[],custom:true}],limit:3}},
            attribute_options:p.category_id==="333"?[{name:"风格分类",styleGroups:[{parents:["简约"],values:["百搭风"]}],values:["简约","复古风","甜美风"]}]:[{name:"造型",values:["圆形","方形"]}]},
          "1688/shops":{shops:[{id:1,name:"模拟店",login_username:"fixture"}]},
          "1688/listing_modules":modules,
          "1688/listing_templates":{modules,shop_id:1,cat_id:"333",versions:[],settings:{}},
          "1688/delivery_center":{items:[record],counts:{total:1,approval:0,check:1,attention:0,verified:0},batches:[]},
          "1688/listing_preview":{items:[{...p,fields:[],blockers:[],final_digest:"d"}]}
        }[path];
        if(!result) writes.push(path);
        return Response.json({ok:true,data:result});
      }
    };
  `));
  app.get("/src/overview/main.js",(_,res)=>res.type("js").send("document.querySelector('#ovBoot').hidden=true;document.querySelector('#ovApp').hidden=false;"));
  app.use("/spacexist",express.static(path.resolve(__dirname,"../../admin-web")));
  app.get("/admin-draft-fixture",(_,res)=>res.type("html").send('<html data-theme="obsidian"><head><meta charset="utf-8"><link rel="stylesheet" href="/spacexist/admin.css"></head><body><main id="sxViewBody"></main></body></html>'));
  app.use("/shared",express.static(path.resolve(__dirname,"../../shared")));
  app.use(express.static(path.resolve(__dirname,"../../web")));
  const server=app.listen(0,"127.0.0.1");
  await once(server,"listening");
  const url="http://127.0.0.1:"+server.address().port;
  const dir=fs.mkdtempSync(path.join(require("node:os").tmpdir(),"starspace-ui-"));
  const child=spawn(chrome,["--headless=new","--no-first-run","--disable-background-networking",
    "--disable-component-update","--disable-sync","--remote-debugging-port=0","--user-data-dir="+dir,
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1","--no-proxy-server","about:blank"],
    {stdio:"ignore",windowsHide:true});
  let cdp;
  t.after(async()=>{
    server.closeAllConnections();server.close();
    if(cdp) await cdp.send("Browser.close",{},undefined,3000).catch(()=>{});
    cdp?.close();
    if(child.exitCode===null && !child.signalCode) {
      const done=once(child,"exit"), timer=setTimeout(()=>child.kill(),3000);
      await done; clearTimeout(timer);
    }
    await fs.promises.rm(dir,{recursive:true,force:true,maxRetries:5});
  });
  let ws;
  for(let i=0;i<100 && !(ws=await readActiveCdpUrl(dir));i++) await delay(100);
  cdp=await connectCdp(ws);
  const {targetId}=await cdp.send("Target.createTarget",{url:"about:blank"});
  const {sessionId}=await cdp.send("Target.attachToTarget",{targetId,flatten:true});
  const send=(method,params)=>cdp.send(method,params,sessionId);
  await send("Page.enable");
  async function evaluate(expression) {
    const {result,exceptionDetails}=await send("Runtime.evaluate",{expression,awaitPromise:true,returnByValue:true});
    assert.ok(!exceptionDetails,exceptionDetails?.exception?.description || "page script failed");
    return result.value;
  }
  async function visit(route) {
    const loaded=new Promise(resolve=>{cdp.onEvent=e=>{if(e.sessionId===sessionId && e.method==="Page.loadEventFired") resolve();};});
    await send("Page.navigate",{url:url+route});
    await loaded;
  }
  async function check(fn) {
    for(const width of [1366,1440,1920,360,390]) {
      await send("Emulation.setDeviceMetricsOverride",{width,height:844,deviceScaleFactor:1,mobile:width<720});
      assert.equal(await evaluate("("+fn+")("+width+")"),"",String(width));
    }
  }
  await visit("/admin-draft-fixture");
  await send("Emulation.setDeviceMetricsOverride",{width:1366,height:844,deviceScaleFactor:1,mobile:false});
  assert.equal(await evaluate(`(async()=>{
    const {registerAssetsFeatures}=await import("/spacexist/src/features/assets.js");
    const {registerNavigationFeatures}=await import("/spacexist/src/features/navigation.js");
    let saved=5,puts=0;
    const ctx={state:{activeView:"assets",subTabs:{assets:"ali1688"}},actions:{
      esc:String,fmtNum:n=>String(n||0),toast:()=>{},adminApi:async (route,opts)=>{
        if(route==="/ali1688/overview")return {shops:[]};
        if(route!=="/ali1688/draft-concurrency")throw Error(route);
        if(opts?.method==="PUT"){saved=JSON.parse(opts.body).per_shop;puts++;}
        return {per_shop:saved};
      }
    }};
    Object.assign(ctx.actions,registerAssetsFeatures(ctx));
    const nav=registerNavigationFeatures(ctx);
    await ctx.actions.loadAssetsData();
    const field=()=>document.querySelector("#sxDraftConcurrency");
    if(field().value!=="5"||field().options.length!==5||!field().offsetWidth)return "default";
    field().value="3";
    await nav.handleDelegatedAction(document.querySelector('[data-act="save-draft-concurrency"]'));
    await ctx.actions.loadAssetsData();
    return field().value==="3"&&puts===1?"":"save";
  })()`),"");
  await visit("/studio.html");
  await check(async width=>{
     const el=s=>document.querySelector(s), click=s=>el(s)?.click();
     const wait=async fn=>{for(let i=0;i<100;i++){if(fn())return true;await new Promise(r=>setTimeout(r,20))}};
     if(!await wait(()=>!el("#stConsole").hidden)) return el("#stBootText").innerText;
     if(width===1366){
       if(!el('[data-target="white"]') || el('[data-act="pick-sku-to-gallery"]'))return "white image slot";
       if(!await wait(()=>el('#sec-listing + #sec-logistics [data-shipping="rate"]')))return "missing shipping panel";
       if(!el("#sec-logistics").innerText.includes("义乌市") || el('[data-shipping="rate"]').value!=="")return "shipping address or implicit selection";
       if(!el('select[data-field="unit"]') || !el('#sec-logistics [data-trade="code"]') ||
         !el('[data-field="min_order"]') || !el('[data-sku-field="sku_price"]') || el('#sec-dispatch,[data-tier],[data-trade="mode"]') ||
         el('#sec-logistics [data-shipping="method"]').value!=="T")return "trade form";
       changeCat("444");
       if(!await wait(()=>el('#stProductCategory')?.value==="444" && el('[data-property="造型"]')))return "CLI category update";
       changeCat("333");
       if(!await wait(()=>el('#stProductCategory')?.value==="333" && el('[data-property="风格分类"]')))return "CLI category restore";
       if(el("#sec-listing-head").innerText.includes("333") || el("#sec-listing [data-field=category_id]"))return "exposed category id";
     }
     click('[data-act="stage-pick"][data-index="2"]');
     click('[data-filter="pending"]');
     await new Promise(r=>setTimeout(r,50));
     el("#centerScroll").scrollTop=100;
     const top=el("#centerScroll").scrollTop;
     click("#stConsole");
     if(!await wait(()=>el("#listing[open] #lsAll"))) return el("#listing").innerText;
     const check=()=>[...document.querySelectorAll("#listing main,#lsBody,#listing header,#listing .ls-table,#lsDrawer[open]")].find(e=>e.scrollWidth>e.clientWidth+2 || e.getBoundingClientRect().right>width+1);
     if(check())return "table overflow: "+check().outerHTML.slice(0,80);
     if(el('[data-choice="freight_id"]').value!=="")return "implicit freight";
     click("#lsAll");
     el("#lsFreight").value="31";
     click('[data-op="apply-rate"]');
     if(!await wait(()=>el('[data-choice="freight_id"]')?.value==="31" && !el("#listing[aria-busy]")))return "bulk freight";
     click('[data-op="tab-template"]');
     if(!await wait(()=>el("#lsCat") && !el("#listing[aria-busy]")))return "template panel";
     el("#lsCat").value="333";
     click('[data-op="templates"]');
     if(!await wait(()=>el("#lsContentEditor") && !el("#listing[aria-busy]")))return "shared template";
     el("#lsContentEditor").open=true;
     if(check())return "template overflow: "+check().outerHTML.slice(0,80);
     click('[data-op="card-check"]');
     if(!await wait(()=>el("#lsStatus")?.value==="check"))return "filter";
     click('[data-op="detail"]');
     if(!await wait(()=>el("#lsDrawer[open]")))return "drawer";
     const drawer = el("#lsDrawer");
     if(!drawer.innerText.includes("789")|| !drawer.innerText.includes("sku[gold].sku_stock")|| drawer.querySelector("script"))return "receipt";
     if(check())return "drawer overflow: "+check().outerHTML.slice(0,80);
     click('[data-op="close"]');
     await wait(()=>!el("#listing[aria-busy]"));
     if(width===1440)history.back();else click('[data-op="back"]');
     if(!await wait(()=>!el("#listing").open))return "back";
     if(el("#centerScroll").scrollTop!==top || !el('.film-item.active[data-index="2"]') ||
         !el('.f-chip.active[data-filter="pending"]') || el("#stNoteText").value!=="核实规格图") return "lost state";
     if(width===390){
       if(el("#sec-listing").innerText.includes("包装重量") || el("#sec-listing .facts-grid"))return "old facts";
       if(!el('#sec-sku [data-field="unit"]') || !el('#sec-sku [data-sku-field="sku_id"]'))return "sku fields";
       click('[data-property="风格分类"]');
       if(document.querySelectorAll(".pick-options button").length!==3)return "local options";
       click('.pick-options button');
       if(el('[data-property="风格分类"]').innerText!=="简约")return "suggestion not applied";
       if(!el('[data-property="风格"]'))return "missing linked style";
       click('[data-property="风格"]');
       click('.pick-options button');
       if(!el('[data-property="风格"]').innerText.includes("百搭风"))return "linked option";
       click('[data-property="风格分类"]');
       click('.pick-options button:nth-child(2)');
       if(el('[data-property="风格分类"]').innerText!=="复古风" || document.querySelectorAll('[data-property="风格分类"]').length!==1)return "duplicate key";
       if(el('[data-property="风格"]'))return "stale style";
       changeCat("444");
       await new Promise(r=>setTimeout(r,100));
       if(el('#stProductCategory').value!=="333")return "dirty edit overwritten";
       click("#stProductCategory");
       if(document.querySelectorAll(".pick-groups button").length!==3)return "unexpected groups";
       click('.pick-groups [data-group="耳饰"]');
       if(document.querySelectorAll(".pick-options button").length!==3)return "unexpected ear categories";
       click('.pick-options button:nth-child(3)');
       if(el("#stProductCategory").value!=="122700007" || !el('[data-property="佩戴方式"]'))return "name-only selector";
       const wearing=el('input[data-property="佩戴方式"]');
       const cargo=el('input[data-property="货号"]');
       if(cargo?.value!=="F-00221" || cargo.maxLength!==50)return "product cargo";
       cargo.value="STYLE-02";
       cargo.dispatchEvent(new Event("input",{bubbles:true}));
       if(wearing?.maxLength!==50 || !el('[data-more][aria-expanded=true]'))return "expanded inputs";
       wearing.value="耳钩";
       wearing.dispatchEvent(new Event("input",{bubbles:true}));
       if(wearing.nextElementSibling.textContent!=="2/50")return "input counter";
       click('[data-more]');
       if(el('input[data-property="货号"]')?.value!=="STYLE-02" || el('[data-sku-field="sku_id"]')?.value!=="gold")return "product and SKU cargo mixed";
       if(el('[data-property="珍珠类型"]') || !el('[data-property="品牌"]') || el('[data-property="佩戴方式"]')?.value!=="耳钩")return "collapsed attributes";
       click('[data-more]');
       if(!el('[data-property="珍珠类型"]'))return "expand again";
       if(el("#sec-listing").scrollWidth>el("#sec-listing").clientWidth+2)return "mobile attributes overflow";
     }
     return writes.join(",")
   });
  await visit("/overview.html");
  await send("Emulation.setDeviceMetricsOverride",{width:1366,height:750,deviceScaleFactor:1,mobile:false});
  const metrics=await evaluate("("+(async()=>{
    const {store}=await import("/src/overview/store.js");
    const {api}=await import("/src/overview/api.js");
    const ar=await import("/src/overview/arrivals.js");
    store.activeNav="sourcing";
    const main=document.querySelector("#ovMain");
    const wait=ms=>new Promise(r=>setTimeout(r,ms));
    const items=Array.from({length:30},(_,i)=>({offer_id:String(i),shop:"测试公司",listing:"耳钉 <script>",
      price:"0",published:"2026-12-16 12:00",url:"https://detail.1688.com/offer/"+i+".html",image:"/1688/new-arrivals/images/"+i+".png"}));
    const before=api.get;
    api.get=async()=>({items,total:30,today:"2026-12-16"});
    let active=0,peak=0,reads=0;
    window.FashionClipAuth={fetch:async()=>{
      reads++;peak=Math.max(peak,++active);await wait(20);active--;
      return new Response(Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="),c=>c.charCodeAt(0)),{headers:{"Content-Type":"image/png"}});
    }};
    await ar.loadArrivals();
    main.innerHTML=ar.renderArrivals();
    ar.observeCovers(main);
    for(let i=0;i<100 && (!reads||active||!main.querySelector(".ready"));i++)await wait(25);
    const first=reads;
    main.scrollTop=main.scrollHeight;
    for(let i=0;i<100 && reads<=first;i++) await wait(25);
    const result={first,peak,reads,unsafe:!!main.querySelector("script"),overflow:main.scrollWidth>main.clientWidth};
    ar.disposeArrivals();api.get=before;store.activeNav="dashboard";main.scrollTop=0;
    return result;
  })+")()");
  assert.ok(metrics.first>0 && metrics.first<30 && metrics.reads>metrics.first && metrics.peak<=4 &&
    !metrics.unsafe && !metrics.overflow,JSON.stringify(metrics));
  t.diagnostic("Shared arrivals "+JSON.stringify(metrics));
  await evaluate("("+(async () => {
		const {store}=await import("/src/overview/store.js");
		const {renderDashboardView}=await import("/src/overview/views-dashboard.js");
		const draft_url="https://offer.1688.com/offer/post/fillProductInfo.htm?operator=draft2offer&offerDraftId=123";
		const task={goal:"draft",shop_id:1,shop_name:"模拟店",version:3,cargo_number:"TEST-01",product_name:"单只耳钉",
			updated_at:"2026-01-02T01:07:00Z",batch_id:"batch-"+"b".repeat(40)};
		const draft={...task,status:"draft",draft_id:"123",draft_url};
		const received={source:"created",received_at:"2026-01-02T01:05:00Z",reopened:false,verified:false,missing:[],differences:[]};
		const read={...received,checked_at:"2026-01-02T01:06:00Z",reopened:true};
		store.seller.runs=[
			{...draft,id:"verified",stage:"draft_verified",draft_check:{...read,verified:true}},
			{...draft,id:"changed",stage:"draft_mismatch",draft_check:{...read,source:"existing",missing:["packed_weight_g","处理工艺"],
				differences:[{field:"sku_stock",expected:1,actual:0},{field:"detail_image_urls[1]",expected:"a".repeat(64),actual:"<img src=x>"}]}},
			{...draft,id:"blocked",stage:"draft_check_pending",error_message:"请核对登录账号",draft_check:{...received,source:"reconciled"}},
			{...draft,id:"opening",stage:"draft_received",draft_check:received},
			{...task,id:"lookup",status:"running",stage:"reading_draft"},
			{...task,id:"known",goal:"preflight",status:"completed",existing_draft_id:"123",can_queue_draft:false},
			{...draft,id:"legacy",shop_id:2,status:"draft",draft_url:"https://example.invalid/"},
			{...draft,id:"stale",stage:"draft_check_pending",draft_check:{...read,verified:true}},
		];
		document.querySelector("#ovMain").innerHTML=renderDashboardView();
		for(const el of document.querySelectorAll("[data-run]"))el.open=true;
	})+")()");
  await check(width => {
				document.documentElement.dataset.theme=width===390||width===1440?"alabaster":"obsidian";
				const row=id=>document.querySelector('[data-run="'+id+'"]');
				const has=(id,...parts)=>parts.every(v=>row(id).innerText.includes(v));
				if(innerWidth!==width || !row("changed").offsetWidth) return "viewport";
				if(document.querySelector(".ov-run")!==row("changed") || !has("changed","草稿有差异","详情图第 2 张","包装重量","处理工艺","<img src=x>")) return "mismatch";
				if(row("changed").querySelector("img") || row("changed").querySelector("td:last-child").textContent!=="0") return "unsafe / missing zero";
				if(!has("blocked","回查受阻","请核对登录账号","尚未重新打开") || !has("opening","正在回查","收到草稿号")) return "receipt";
				if(!has("lookup","读取指定草稿") || !has("known","仅回查","原草稿号 123") || row("known").querySelector("a")) return "lookup";
				if(!has("verified","草稿已核验","已重新打开","回查时间") || document.querySelectorAll(".ov-run .ok").length!==1) return "verification";
				if(!has("stale","回查受阻","上次回查时间")) return "stale receipt";
				if(!has("legacy","待回查") || row("legacy").querySelector("a") || !row("verified").querySelector("a")) return "link";
				for(const el of document.querySelectorAll(".ov-runs,.ov-run,.ov-run summary,.ov-run-detail,.ov-run-diff,td,th")){
					if(el.scrollWidth>el.clientWidth+1 || el.getBoundingClientRect().right>width) return "overflow "+el.className;
				}
				return "";
			});
});
