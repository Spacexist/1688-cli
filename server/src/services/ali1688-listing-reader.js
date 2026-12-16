"use strict";

const { connectCdp, readActiveCdpUrl, resolveShopProfileDir } = require("./ali1688-cdp");
const { withPage, loginRequired, unavailable } = require("./ali1688-page");
const { newDraftPage } = require("./ali1688-popular-receipt");
const { digest } = require("./listing-preview");

// Runs in the isolated world of a new, verified shop tab. Never evaluate the
// page's script or export the session token, address text or filled values.
async function readPage(cat, selected, options) {
  const scripts = [...document.scripts].filter(s=>!s.src).map(s=>s.textContent);
  const init = scripts.find(s=>s.includes("window.context =") && s.includes('"cbuSendAddress"'));
  const args = init?.match(/return c\}\)\((\{[\s\S]*\})\);?\s*$/);
  if (!args) return null;
  const [,response] = JSON.parse("["+args[1]+"]");
  const result = response?.result;
  if (String(result?.global?.systemParam?.catId)!==cat || result.global.renderData?.operator!=="new") return null;
  const fields = name => result.data[name]?.fields;
  const addresses = fields("cbuSendAddress");
  const address = String(addresses?.value?.value ?? "");
  const ids = addresses?.dataSource?.map(item=>String(item.value));
  const id = v => /^[1-9]\d{0,23}$/.test(v) && (typeof v==="string" || Number.isSafeInteger(v));
  if (!options && (!ids?.includes(address) || !ids.every(id) || new Set(ids).size!==ids.length)) return null;
  // Retain administrative area names only, without contact or house numbers.
  const locations=(addresses?.dataSource || []).map(({value,text},i)=>({
    id:String(value),label:String(text || "").trim().match(/^([\u4e00-\u9fff]{1,12}(?:省|市|自治区))\s+([\u4e00-\u9fff]{1,12}(?:市|州|盟|地区))(?:\s+([\u4e00-\u9fff]{1,12}[市区县旗]))?(?:\s+[\u4e00-\u9fff]{1,12}(?:街道|镇|乡))?(?=\s|$)/)?.[0] || "发货地址 "+(i+1)
  }));
  const region=locations.find(item=>item.id===address)?.label;
  const modes=(fields("freight")?.dataSource || ["T"]).filter(v=>["T","C","F"].includes(v));
  const token = scripts.map(s=>s.match(/window\.csrfToken\s*=\s*\{[^}]*?\btokenValue["']?\s*:\s*["']([^"']+)["']/)?.[1]).find(Boolean);
  if (!token) return null;
  const signal = AbortSignal.timeout(30000);
  async function query(optType, templateId,extra) {
    const params = new URLSearchParams({optType,_csrf:token,...extra});
    if (templateId) params.set("templateId",templateId);
    const res = await fetch("/popular/simpleAsyncQuery.json?"+params,{
      signal,credentials:"same-origin",cache:"no-store",redirect:"error"
    });
    if (!res.ok) throw Error("query");
    const json = await res.json();
    if (json?.success!==true) throw Error("query");
    return json.data;
  }
  const list = options || !modes.includes("T") ? [] : await query("freightTemplateAsyncQuery");
  const official=new Set();
  if (!options && modes.includes("C") && Array.isArray(list)) {
    const result=await query("officialFreightTemplateAsyncQuery",null,{sendGoodAddressId:address,catId:cat});
    if (result?.allowOpen && Array.isArray(result.templateList)) {
      for (const row of result.templateList) {
        official.add(String(row?.id));
        list.push(row);
      }
    }
  }
  if (!Array.isArray(list) || list.length>200 || list.some(row=>!id(row?.id)) ||
      new Set(list.map(row=>String(row.id))).size!==list.length) return null;
  const freight = [];
  for (const row of list) {
    const key = String(row.id);
    if (selected && key!==selected) continue;
    const item = await query("fullFreightTemplateAsyncQuery",key);
    if (!id(item?.id) || String(item.id)!==key || typeof item.isWeightBased!=="boolean" ||
        !Array.isArray(item.subTemplateList) || !item.name) return null;
    freight.push({id:key, name:String(item.name).slice(0,120), weight:item.isWeightBased,
      ...(official.has(key)?{mode:"C",origin:address}:{}),
      type:item.type, cod:row.isCodTemplate===true, rates:item.subTemplateList.map(t=>({
        code:t.chargeType, unit:t.chargeTypeName, rates:t.rateDescns?.map(r=>[r.areaDescn,r.feeDescn])
      }))});
  }
  let source = fields("catProp").dataSource;
  if (options?.parent) {
    const parent=source.find(a=>a.name==="p-275934765");
    const matches=parent?.dataSource.filter(o=>o.text===options.parent);
    if (matches?.length!==1) return null;
    const params=new URLSearchParams({optType:"cbuRender",catId:cat,_csrf:token});
    const res=await fetch("/popular/simpleAsyncRender.htm?"+params,{
      signal,method:"POST",credentials:"same-origin",redirect:"error",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({global:result.global,data:{catProp:{custom:[],spuId:null,[parent.name]:matches[0]}}})
    });
    const response=res.ok && await res.json();
    if (response?.code!==0) return null;
    source=response.data.data.catProp.fields.dataSource;
  }
  const props = list => list.map(a=>({
    id:a.name, fid:String(a.propertyId),label:a.label, required:a.required===true, custom:a.customizable===true, image:a.supportImg===true,
    multiple:a.uiType==="checkbox", options:(a.dataSource || []).map(o=>[String(o.value),String(o.text)])
  }));
  const rules = {attributes:props(source),axes:props(fields("saleProp").dataSource),
    title_limit:fields("title").maxLength, image_limit:fields("primaryPicture").maxItems};
  if (![rules.title_limit,rules.image_limit].every(n=>Number.isInteger(n) && n>0) ||
      [...rules.attributes,...rules.axes].some(a=>!/^p-\d+(?:-\d+)*$/.test(a.id) || !a.label)) return null;
  if (options) return {rules};
  return {address,addresses:ids,region,locations,modes,freight,rules};
}

async function readListingPage(page, cat, selected, options) {
  const {url} = await page.navigate("https://offer-new.1688.com/popular/publish.htm?catId="+cat+"&operator=new");
  if (!newDraftPage(url,cat)) throw unavailable();
  const data = await page.run(readPage,cat,selected,options);
  if ((await page.check()).url.href!==url.href || !data) throw unavailable();
  if (options) return data;
  data.freight = data.freight.map(row=>({id:row.id,name:row.name,weight:row.weight,
    mode:row.mode || "T",origin:row.origin,
    units:[...new Set(row.rates.map(r=>r.unit).filter(Boolean))], rate_digest:digest(row),
    rates:row.rates.flatMap(r=>(r.rates || []).map(([area,fee])=>({
      unit:String(r.unit || "").slice(0,24),area:String(area || "").slice(0,1500),fee:String(fee || "").slice(0,500)
    })))}));
  return data;
}

async function readListing(seller, shop, cat, selected, options) {
  const client = seller.clientFor(shop);
  const verify = async () => {
    const login = await client.checkLoginStatus(shop);
    if (login?.is_logged_in!==true || !shop.login_username || login.username!==shop.login_username) throw loginRequired();
  };
  await verify();
  const read = page=>readListingPage(page,cat,selected,options);
  let result;
  if (client.page) result = await client.page(shop,read);
  else {
    const url = await readActiveCdpUrl(resolveShopProfileDir(shop,seller.processManager?.runtimeDirectory));
    if (!url) throw unavailable();
    result = await withPage(await connectCdp(url),read);
  }
  await verify();
  return result;
}
module.exports = {readListing,readListingPage};
