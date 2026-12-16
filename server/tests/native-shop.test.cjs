"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { createHash } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const { createCanvas } = require("@napi-rs/canvas");
const { Ali1688ProcessManager } = require("../src/services/ali1688-process.manager");
const { Ali1688Service } = require("../src/services/ali1688.service");
const { Ali1688TrafficFetcher } = require("../src/services/ali1688-traffic.fetcher");
const { fetchSeller } = require("../src/services/ali1688-seller.fetcher");
const { pageRequest, imagesForForm } = require("../src/services/ali1688-native-offer");
const { checkFrames, checkedUrl } = require("../src/services/ali1688-page");

const shop = {tenant_id:1,id:3,login_username:"seller-a",cdp:{ip:"127.0.0.1",port:9234}};
const buffer = createCanvas(64,64).toBuffer("image/png");
const hash = createHash("sha256").update(buffer).digest("hex");
const assets = new Map([[hash,{buffer}]]);
const product = {title:"模拟商品",unit:"只",min_order:1,sale_terms:{mode:"sku",custom:false,dispatch:[{end:"",code:"ssbxsfh"}]},
  sku:[{sku_id:"gold",SubSku1:"颜色:金色",sku_price:"3.50",sku_stock:2},
    {sku_id:"silver",SubSku1:"颜色:银色",sku_price:"5.25",sku_stock:1}],
  gallery_image_urls:["/api/v1/cache/image/1/ephemeral/input-"+hash],approval_id:"must-not-leak"};
const draft = {shop_id:3,expected_username:"seller-a",mode:"draft",task_id:"t1",cat_id:"123",cargo_number:"A01",product};
const live = {...draft,mode:"live",confirm:true,draft_id:"345"};

test("Cookie parsing restricts origins, preserves header values, and redacts browser errors",async()=>{
  const {parseShopCookies,setShopCookies}=require("../src/services/ali1688-cookies");
  const header=parseShopCookies("Cookie: uid=abc==; sid=test");
  assert.equal(header[0].domain,".1688.com");
  assert.equal(header[0].value,"abc==");
  const row=parseShopCookies('[{"name":"sid","value":"demo","domain":"work.1688.com","sameSite":"strict","httpOnly":true}]')[0];
  assert.equal(row.sameSite,"Strict");
  assert.equal(row.httpOnly,true);
  for(const raw of ["[bad","sid=x; sid=y","sid=bad\r\nX: value",[{name:"uid",value:"x",domain:".1688.com.invalid"}],
      [{name:"uid",value:"x",domain:"other1688.com"}],[{name:"sid",value:"secret",expires:1}]]) {
    assert.throws(()=>parseShopCookies(raw),{code:"INVALID_SHOP_COOKIES"});
  }
  await assert.rejects(setShopCookies({send:async()=>{throw Error("secret")}},header),
    err=>err.code==="COOKIE_UPDATE_FAILED" && !err.message.includes("secret"));
});

test("CDP binding selects only the shop's native browser",async()=>{
  const manager = new Ali1688ProcessManager({});
  manager.router.connect = async input=>assert.equal(input,shop);
  const service = new Ali1688Service({repository:{},processManager:manager});
  assert.equal(await manager.ensureStarted(shop),true);
  assert.equal(service.clientFor(shop),manager.nativeClient);
  await assert.rejects(manager.ensureStarted({...shop,cdp:null}),{code:"CDP_UNBOUND"});
  manager.router.connect = async()=>{throw Object.assign(Error(),{code:"LOGIN_REQUIRED"});};
  await assert.rejects(manager.ensureStarted(shop),{code:"LOGIN_REQUIRED"});
});

test("native forms restrict tenant, original assets, approval, stock and identity",async()=>{
  for (const patch of [{shop_id:2},{expected_username:"b"},{confirm:false},{draft_id:""},
      {product:{...product,min_order:4}},{product:{...product,sku:[{sku_price:1,sku_stock:null}]}}]) {
    assert.throws(()=>pageRequest(shop,{...live,...patch}),{code:"PUBLISH_FORM_INVALID"});
  }
  for (const sale_terms of [undefined,{...product.sale_terms,mode:"quantity"},
       {...product.sale_terms,dispatch:[]},{...product.sale_terms,dispatch:Array(2).fill({end:"",code:"ssbxsfh"})}])
    assert.throws(()=>pageRequest(shop,{...live,product:{...product,sale_terms}}),{code:"PUBLISH_FORM_INVALID"});
  const projected = pageRequest(shop,live);
  assert.equal(projected.product.approval_id,undefined);
  assert.equal(projected.expected_username,undefined);
  await assert.rejects(imagesForForm(product,2,assets),{code:"PUBLISH_FORM_INVALID"});
  await assert.rejects(imagesForForm(product,1,new Map()),{code:"PUBLISH_FORM_INVALID"});
  await assert.rejects(imagesForForm({...product,gallery_image_urls:["https://example.com/x.png"]},1,assets),{code:"PUBLISH_FORM_INVALID"});
  for (const url of ["https://1688.com.example.org","https://127.0.0.1","file:///test","http://shop.1688.com/"]) assert.throws(()=>checkedUrl(url));
  assert.throws(()=>checkFrames({frame:{url:"https://work.1688.com/"},childFrames:[
    {frame:{url:"https://verify.1688.com/"}}]}),{code:"VERIFICATION_REQUIRED"});
});

const chrome = process.env.TEST_CHROME_BIN;
test("native WebSocket with isolated Chrome: account, shop cards, draft readback, approved submit and uncertain outcome",
  {skip:!chrome && "set TEST_CHROME_BIN",timeout:120000},async t=>{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"studio-browser-"));
  const manager = new Ali1688ProcessManager({binaryPath:"",runtimeDirectory:dir});
  const router = manager.router;
  const profile = router.profile(shop);
  fs.mkdirSync(profile,{recursive:true});
  const child = spawn(chrome,["--headless=new","--no-first-run","--disable-background-networking",
    "--disable-component-update","--disable-sync","--remote-debugging-port=0","--user-data-dir="+profile,
    "--host-resolver-rules=MAP * ~NOTFOUND","--proxy-server=http://127.0.0.1:1","about:blank"],
    {stdio:"ignore",windowsHide:true});
  t.after(async()=>{
    const transport = router.listeners.get(router.key(shop))?.transport;
    if (transport) await transport.send("Browser.close",{},undefined,2000).catch(()=>{});
    await manager.closeAll();
    if (child.exitCode===null && !child.signalCode) {
      const exited=once(child,"exit");
      const timer=setTimeout(()=>child.kill(),3000);
      await exited;
      clearTimeout(timer);
    }
    await fs.promises.rm(dir,{recursive:true,force:true,maxRetries:5});
  });
  for (let i=0;i<100 && !await router.endpoint(shop);i++) await delay(100);
  assert.ok(await router.endpoint(shop));
  // The fixed alias can be ephemeral in a test. No test uses a real store.
  const net = require("node:net");
  const tmp = net.createServer().listen(0,"127.0.0.1");
  await once(tmp,"listening");
  shop.cdp.port = tmp.address().port;
  await new Promise(resolve=>tmp.close(resolve));
  await manager.ensureStarted(shop);
  const client = manager.nativeClient, lease = client.openCdp.bind(client);
  let status = 200, identity="seller-a", draftFound=false, loseReceipt=false, clicks=0, limitedHost="";
  let popular = false, conflicting = false, posts = 0;
  let sellerLoads=0,editorLoads=0,pickerLoads=0;
  const uploads=[];
  const checkButton = (label,attr,text) => `<button onclick="console.log('fixture-submit');document.querySelector('output').innerText='${text}'">${label}</button><output role="status" ${attr}></output>`;
  function documentFor(url) {
    if(url.hostname==="work.1688.com" && url.pathname==="/home/seller.htm")sellerLoads++;
    if(url.hostname==="picman.1688.com" && url.pathname==="/album/picman/picker.htm"){
      pickerLoads++;
      return '<button>我的电脑</button><select><optgroup label="不公开"><option title="album" value="1">album</option></optgroup></select>'+
        '<div class="uploader"><input type="file"></div><script>document.querySelector("input").onchange=e=>'+
        'fetch("/album/ajax/image_upload_ajax.json?name="+e.target.files[0].name,{method:"POST",body:e.target.files[0]})</script>';
    }
    if(url.hostname==="picman.1688.com" && url.pathname==="/album/ajax/image_upload_ajax.json"){
      const name=url.searchParams.get("name");
      uploads.push(name);
      return JSON.stringify({result:"success",imgUrls:["https://cbu01.alicdn.com/img/ibank/"+name]});
    }
    if(url.hostname==="offer-new.1688.com" && url.searchParams.get("catId")==="1037271"){
      if(url.pathname==="/popular/draftSubmit.htm")return JSON.stringify({success:true,data:{draftId:"678"}});
      editorLoads++;
      const result={global:{systemParam:{catId:1037271,edit:false,isItemEdit:false,contextPath:"/popular"},
        renderData:{operator:"new"}},data:{cbuSendAddress:{fields:{dataSource:[{value:55}]}},
          quotationType:{fields:{dataSource:[{value:1}]}},description:{fields:{value:{detailList:[{}]}}},
          freight:{fields:{value:{}}}}};
      return '<div class="picture-sort-item"><button class="picture-hover-wrap"><span class="picture-cover-content">图片</span></button></div>'+
        '<iframe class="picker-frame" srcdoc="picker" src="https://picman.1688.com/album/picman/picker.htm"></iframe>'+
        '<script>window.csrfToken={tokenValue:"fixture"};window.context = (function(c){return c})({},'+JSON.stringify({result})+');</script>';
    }
    if (url.hostname==="sycm.1688.com") {
      if (url.pathname.endsWith("/home")) return "<script>history.replaceState(null,'','?dateRange=2026-12-01')</script>";
      if (url.pathname.endsWith("/commDate.json")) return JSON.stringify({data:{updateDay:"2026-12-01"}});
      if (url.pathname.endsWith("/deviceConstitute.json")) return JSON.stringify({data:{statDate:[Date.UTC(2026,11,1)],pcUv:[12]}});
      return "{}";
    }
    if (url.hostname === "work.1688.com") return popular ? `<div class="topbar-main-box"><div class="topbar-box-right">
      <div class="user-box"><div class="user-name-action"><div class="user-name-box">
      <span class="user-name ">${identity}</span></div></div></div></div></div><main><span class="user-name">ignored</span></main>` :
      '<header><span data-login-id="'+identity+'">商家</span></header>';
    if (url.hostname === "sample.1688.com") {
      if (url.searchParams.has("page")) return `<main></main><script>
        setTimeout(() => document.querySelector('main').innerHTML =
          '<a href="https://detail.1688.com/offer/125.html">翻页商品</a>', 100);
      </script>`;
      return `<div class="company-name">模拟公司</div><main style="height:3200px"></main>
        <script>
          const list = document.querySelector('main');
          setTimeout(() => list.innerHTML = '<a href="https://detail.1688.com/offer/123.html">首屏商品</a>', 80);
          window.addEventListener('scroll', () => {
            if (scrollY !== 620) return;
            setTimeout(() => {
              list.innerHTML = '<a href="https://detail.1688.com/offer/124.html">延迟商品</a>' +
                '<a href="https://detail.1688.com/offer/124.html">重复商品</a>' +
                '<a rel="next" href="?page=2">下一页</a>';
            }, 150);
          }, {once:true});
        </script>`;
    }
    if (url.hostname === "detail.1688.com") return `<main></main><script>
      setTimeout(() => document.querySelector("main").innerHTML =
        '<div class="od-gallery-list"><img data-original-src="https://fixture.alicdn.com/product.png"></div>' +
        '<div data-sku-id="sku-test" data-stock="0"></div>', 120);
    </script>`;
    if (url.pathname.includes("manage-home")) return draftFound ?
      '<div data-draft-list data-total="1"><div data-cargo-number="A01" data-draft-id="345">A01</div></div>' :
      '<div data-draft-list data-total="0" data-complete="true">草稿箱为空</div>';
    const reopened = url.searchParams.has("offerDraftId");
    const fields = `<select name="quotationType"><option value="2">区间报价</option>
      <option value="1" ${reopened?"selected":""}>按产品规格报价</option></select>
      <select name="serviceCode"><option value="">请选择时间</option>
      <option value="ssbxsfh" ${reopened?"selected":""}>48小时发货</option></select>
      <input name="subject" value="模拟商品"><input name="cargoNumber" value="A01"><input name="unit" value="只">
      <input name="catId" value="123"><input name="minOrder" value="1">`+
      product.sku.slice().reverse().map(row=>`<div data-sku-row>
        <input name="skuId" value="${row.sku_id}"><input name="SubSku1" value="${row.SubSku1}">
        <input name="price" value="${reopened?row.sku_price:""}"><input name="stock" value="${reopened?row.sku_stock:""}"></div>`).join("");
    if (url.hostname==="offer-new.1688.com") {
      if (url.searchParams.get("catId")==="333") {
        const field=fields=>({fields});
        const data={title:field({maxLength:60}),primaryPicture:field({maxItems:5}),
          cbuSendAddress:field({dataSource:[{value:7,text:"private"},{value:8,text:"浙江省 金华市 义乌市 private"}],value:{value:8}}),
          catProp:field({dataSource:[{name:"p-3",propertyId:3,label:"风格分类",dataSource:[{value:7,text:"简约"}]}]}),
          saleProp:field({dataSource:[]})};
        const result={data,global:{systemParam:{catId:333},renderData:{operator:"new"}}};
        return '<script>window.csrfToken = { tokenValue:"fixture" };' +
          'window.context = (function(a,b){var c=b;return c})({},'+JSON.stringify({result})+');</script>';
      }
      if (url.pathname==="/popular/simpleAsyncQuery.json") {
        const opt=url.searchParams.get("optType");
        const data=opt==="freightTemplateAsyncQuery"?[{id:"44"}]:opt==="fullFreightTemplateAsyncQuery"?
          {id:44,name:"标准",isWeightBased:true,subTemplateList:[{chargeTypeName:"重量",rateDescns:[{areaDescn:"全国",feeDescn:"首重 3 元"}]}]}:
          null;
        return JSON.stringify({success:url.searchParams.get("_csrf")==="fixture",data});
      }
      const publishing = url.searchParams.has("offerDraftId");
      if (url.pathname === "/popular/qualityCal.htm") return JSON.stringify({code:0,data:{data:{offerStar:4}}});
      if (url.pathname === "/popular/draftSubmit.htm" || url.pathname === "/popular/submit.htm") {
        posts++;
        return JSON.stringify(url.pathname.endsWith("/submit.htm") ?
          {code:0,message:"SUCCESS",data:{offerId:567}} : {success:true,data:{draftId:"345"}});
      }
      const body = {global:{renderData:{operator:publishing?"draft2offer":"new"},
        systemParam:{catId:123,contextPath:"/popular",edit:false,isItemEdit:false}},
        formValues:{title:"模拟商品",catProp:{"p-1398":"A01"},beginAmount:1,cbuUnit:{unit:"只"},
          buyerProtection:{selectedServices:{dsc:[{logicGroupId:"1",offerMode:"step",steps:[{from:1}]}]}}}};
      return fields+(publishing?'<div data-field="mainImage"><img data-sha256="'+hash+'"></div>':'<input type="file" name="images">')+
        `<button>${publishing?"发布":"保存草稿"}</button><output role="status" data-draft-id="987"></output>
        <script>document.querySelector("button").onclick=async()=>{
          console.log("fixture-submit");
          const payload=${JSON.stringify(body)};
          const form=payload.formValues;
          form.quotationType={value:document.querySelector('[name=quotationType]').value};
          form.buyerProtection.selectedServices.dsc[0].steps[0].value=document.querySelector('[name=serviceCode]').value;
          form.skuTable=[...document.querySelectorAll('[data-sku-row]')].map(row=>({
            sku_cargoNumber:row.querySelector('[name=skuId]').value,sku_price:row.querySelector('[name=price]').value
          }));
          const response=await fetch("/popular/${publishing?"submit":"draftSubmit"}.htm?catId=123",{
            method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload)});
          if (!${publishing}) {
            const {data:{draftId}}=await response.json();
            payload.global.systemParam.draftId=draftId;
            history.replaceState(null,"",location.href+"&draftId="+draftId);
            await fetch("/popular/qualityCal.htm?catId=123&draftId="+draftId,{
              method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload)});
          }
          if (${conflicting}) document.querySelector("output").innerText="保存草稿成功";
        }</script>`;
    }
    if (url.searchParams.has("offerDraftId")) return fields+'<div data-field="mainImage"><img data-sha256="'+hash+'"></div>'+
      checkButton("发布",'data-offer-id="567"',"发布成功");
    return fields+'<input type="file" name="images">'+checkButton("保存草稿",'data-draft-id="345"',"保存草稿成功");
  }
  client.openCdp = async (...args)=>{
    const raw = await lease(...args);
    let submitted=false;
    const proxy = {close:raw.close,onEvent:null,async send(method,params,sid,timeout) {
      if(method==="Page.navigate") {
        await raw.send("Fetch.enable",{},sid);
        await raw.send("Runtime.enable",{},sid);
      }
      if(submitted && loseReceipt && method==="Page.getFrameTree") throw Error("fixture disconnected");
      return raw.send(method,params,sid,timeout);
    }};
    let session;
    const send = proxy.send;
    proxy.send=async(...args)=>{
      const result=await send(...args);
      if(args[0]==="Target.attachToTarget") session=result.sessionId;
      return result;
    };
    raw.onEvent=e=>{
      if(!session || e.sessionId!==session) return;
      if(e.method==="Runtime.consoleAPICalled" && e.params.args[0]?.value==="fixture-submit"){submitted=true; clicks++;}
      if(e.method!=="Fetch.requestPaused") return proxy.onEvent?.(e);
      const url = new URL(e.params.request.url);
      const doc = e.params.resourceType==="Document";
      if (popular && doc && url.hostname==="offer.1688.com" && url.pathname==="/offer/post/fillProductInfo.htm") {
        const op = url.searchParams.has("offerDraftId") ? "draft2offer&offerDraftId=345" : "new";
        raw.send("Fetch.fulfillRequest",{requestId:e.params.requestId,responseCode:302,
          responseHeaders:[{name:"Location",value:"https://offer-new.1688.com/popular/publish.htm?catId=123&channelType=pcDefault&operator="+op}]
        },session).catch(()=>{});
        return;
      }
      raw.send("Fetch.fulfillRequest",{requestId:e.params.requestId,responseCode:limitedHost===url.hostname ? 429 : status,
        responseHeaders:[{name:"Content-Type",value:(doc ? "text/html" : "application/json")+"; charset=utf-8"}],
        body:Buffer.from((doc?"<!doctype html>":"")+documentFor(url)).toString("base64")
      },session).catch(()=>{});
    };
    return proxy;
  };
  // No external network or real account is involved. Check the fixture value by name only.
  const {parseShopCookies}=require("../src/services/ali1688-cookies");
  const present=()=>client.page(shop,async page=>{
    const result=await page.send("Network.getCookies",{urls:["https://work.1688.com/"]});
    return result.cookies.some(row=>row.name==="test_login" && row.value==="fixture" && row.secure);
  });
  await client.updateCookies(shop,parseShopCookies("test_login=fixture"));
  assert.equal(await present(),true);
  const candidate=parseShopCookies("test_candidate=new");
  const contexts=()=>client.page(shop,async p=>(await p.client.send("Target.getBrowserContexts")).browserContextIds);
  const before=await contexts();
  assert.equal(await client.verifyCookies(shop,candidate),"seller-a");
  await assert.rejects(client.verifyCookies({...shop,login_username:"other"},candidate),{code:"LOGIN_REQUIRED"});
  assert.deepEqual(await contexts(),before);
  assert.equal(await present(),true);
  await client.page(shop,async page=>{
    const rows=(await page.send("Network.getCookies",{urls:["https://work.1688.com/"]})).cookies;
    assert.ok(!rows.some(c=>c.name==="test_candidate"));
    await page.send("Network.setCookies",{cookies:[
      {name:"nested",value:"old",url:"https://work.1688.com/",path:"/private"},
      {name:"unrelated",value:"keep",url:"https://example.org/"}
    ]});
  });
  await client.updateCookies(shop,candidate);
  assert.equal(await present(),false);
  await client.page(shop,async page=>{
    const rows=(await page.send("Network.getCookies",{urls:["https://work.1688.com/private","https://example.org/"]})).cookies;
    assert.deepEqual(rows.map(c=>c.name).sort(),["test_candidate","unrelated"]);
  });
  await client.updateCookies(shop,parseShopCookies("test_login=fixture"));
  await client.updateCookies(shop,null);
  assert.equal(await present(),false);
  const logins=await Promise.all([client.checkLoginStatus(shop),client.checkLoginStatus(shop)]);
  assert.deepEqual(logins.map(x=>x.username),["seller-a","seller-a"]);
  // Seven distinct originals with separate CDP listeners. Browser requests above
  // are all fulfilled locally and never reach a platform.
  await client.updateCookies(shop,parseShopCookies("cookie2=fixture; unb=local"));
  const files=new Map(),refs=[];
  for(let i=0;i<7;i++){
    const buffer=createCanvas(60+i,60).toBuffer("image/png");
    const sha=createHash("sha256").update(buffer).digest("hex");
    files.set(sha,{buffer});refs.push("/api/v1/cache/image/1/ephemeral/input-"+sha);
  }
  const input={...draft,cat_id:"1037271",product:{...product,shop_binding:"test-"+path.basename(dir),
    shop_config:{album_name:"album"},listing_modules:{address:"55",freight_type:"T",freight_id:"44",weight:false},
    category_values:{},gallery_image_urls:refs.slice(0,4),detail_image_urls:refs.slice(4)}};
  const session=client.createPublishSession(shop);
  const beforeSellerLoads=sellerLoads;
  await client.checkLoginStatus(shop,session);
  const received=await client.publishOffer(shop,input,files,()=>{},()=>{},session);
  assert.equal(received.draft_id,"678");
  assert.equal(received.uploaded_images,7);
  assert.deepEqual(uploads.sort(),[...files.keys()].map(k=>k.slice(0,20)+".png").sort());
  assert.equal(editorLoads,1);
  assert.equal(pickerLoads,4);
  assert.equal(sellerLoads-beforeSellerLoads,2);
  assert.equal(client.active,0);
  await client.updateCookies(shop,null);
  const {readListingPage}=require("../src/services/ali1688-listing-reader");
  const listing=await client.page(shop,page=>readListingPage(page,"333"));
  assert.equal(listing.address,"8");
  assert.equal(listing.region,"浙江省 金华市 义乌市");
  assert.deepEqual(listing.freight[0].rates,[{unit:"重量",area:"全国",fee:"首重 3 元"}]);
  assert.equal(listing.freight[0].id,"44");
  assert.equal(listing.freight[0].weight,true);
  assert.doesNotMatch(JSON.stringify(listing),/private|fixture|tokenValue/);
  const transport = router.listeners.get(router.key(shop)).transport;
  const traffic = new Ali1688TrafficFetcher({runtimeDirectory:dir});
  const result = await traffic.fetchShopTraffic({shop,shopClient:client});
  assert.equal(result.snapshots[0].uv,12);
  limitedHost="air.1688.com";
  await assert.rejects(fetchSeller({shop,runtimeDirectory:dir,shopClient:client}),{code:"RATE_LIMIT"});
  limitedHost="";
  assert.equal(router.listeners.get(router.key(shop)).transport,transport);
  const data=await client.scrapeCompany(shop,{company_url:"https://sample.1688.com/",max_pages:2,include_details:true,detail_limit:1});
  assert.deepEqual(data.products.map(row=>row.offer_id),["123","124","125"]);
  assert.equal(data.stats.pages_visited,2);
  assert.deepEqual(data.products[0].gallery_image_urls,["https://fixture.alicdn.com/product.png"]);
  assert.equal(data.products[0].sku_rows[0].stock,"0");
  assert.equal(data.products[1].sku_rows,undefined);
  const capped=await client.scrapeCompany(shop,{company_url:"https://sample.1688.com/",max_products:1});
  assert.deepEqual(capped.products.map(row=>row.offer_id),["123"]);
  assert.equal(capped.stats.pages_visited,1);
  status=429;
  await assert.rejects(client.checkLoginStatus(shop),{code:"RATE_LIMIT"});
  status=200;
  identity="seller-b";
  await assert.rejects(client.publishOffer(shop,draft,assets,()=>{}),{code:"LOGIN_REQUIRED"});
  identity="seller-a";
  await assert.rejects(client.checkDraft(shop,draft),{code:"DRAFT_CHECK_INCOMPLETE"});
  assert.equal((await client.publishOffer(shop,draft,assets,()=>{})).draft_id,"345");
  draftFound=true;
  const check=await client.checkDraft(shop,{...draft,draft_id:"345"});
  assert.equal(check.draft_id,"345");
  assert.deepEqual(check.differences,[]);
  assert.deepEqual(check.missing,[]);
  let grants=0;
  await assert.rejects(client.publishOffer(shop,live,null,()=>{
    if (++grants===2) throw Error("revoked");
  }),/revoked/);
  await assert.rejects(client.publishOffer(shop,{...live,product:{...product,title:"已改名"}},null,()=>{}),{code:"PUBLISH_FORM_INVALID"});
  assert.equal(clicks,1);
  assert.equal((await client.publishOffer(shop,live,null,()=>{})).offer_id,"567");
  assert.equal(clicks,2);
  loseReceipt=true;
  await assert.rejects(client.publishOffer(shop,live,null,()=>{}),{uncertain:true});
  assert.equal(clicks,3);
  loseReceipt=false;
  popular=true;
  assert.equal((await client.publishOffer(shop,draft,assets,()=>{})).draft_id,"345");
  assert.equal((await client.publishOffer(shop,live,null,()=>{})).offer_id,"567");
  conflicting=true;
  await assert.rejects(client.publishOffer(shop,draft,assets,()=>{}),{code:"PUBLISH_UNCONFIRMED",uncertain:true});
  assert.equal(posts,3);
  assert.equal(clicks,6);
  assert.equal(client.active,0);
  assert.equal(router.listeners.get(router.key(shop)).transport.subscribers.size,0);
});
