"use strict";

const {isDeepStrictEqual}=require("node:util");
const {dispatchCode}=require("../../../shared/ali1688-trade.mjs");
const origin = "https://offer-new.1688.com";
const idPattern = /^[1-9]\d{0,23}$/;

function only(params, name, value) {
  const values = params.getAll(name);
  return values.length === 1 && values[0] === value;
}

function newDraftPage(url, catId) {
  const q = url.searchParams;
  if (!only(q,"catId",catId) || (q.has("categoryId") && !only(q,"categoryId",catId)) ||
      ["draftId","offerDraftId","offerId"].some(key=>q.has(key)) ||
      q.getAll("channelType").includes("pcExcel") ||
      ["edit","isItemEdit"].some(key=>q.has(key) && !only(q,key,"false"))) return false;
  if (url.origin === "https://offer.1688.com")
    return url.pathname === "/offer/post/fillProductInfo.htm" && !q.has("operator");
  return url.origin === origin && url.pathname === "/popular/publish.htm" &&
    (!q.has("operator") || only(q,"operator","new"));
}

function matchesForm(url, raw, req) {
  if (!only(url.searchParams,"catId",req.cat_id) || !raw || raw.length > 2_000_000) return false;
  let payload;
  try { payload = JSON.parse(raw); } catch { return false; }
  const system = payload?.global?.systemParam, form = payload?.formValues;
  if (String(system?.catId) !== req.cat_id || system.contextPath !== "/popular" ||
      form?.title !== req.product.title || !req.cargo_number ||
      form.catProp?.["p-1398"] !== req.cargo_number) return false;
  const expected=req.modules;
  if (expected?.freight_type && (form.freight?.freightType!==expected.freight_type ||
      String(form.cbuSendAddress?.value)!==expected.address)) return false;
  const code=dispatchCode(req.product.sale_terms);
  if (!code || form.cbuUnit?.unit!==req.product.unit || Number(form.beginAmount)!==req.product.min_order ||
      Number(form.quotationType?.value)!==1 || form.priceRange?.length) return false;
  const groups=form.buyerProtection?.selectedServices?.dsc;
  if (!Array.isArray(groups)) return false;
  const services=groups.filter(g=>String(g?.logicGroupId)==="1");
  if (services.length!==1 || services[0].offerMode!=="step") return false;
  const steps=services[0].steps;
  if (!Array.isArray(steps) || steps.length!==1 || steps[0]?.value!==code || Number(steps[0].from)!==1 ||
      (steps[0].end!=null && steps[0].end!=="")) return false;
  const sku=req.product.sku;
  if (!Array.isArray(form.skuTable) || !sku?.length) return false;
  const rows=form.skuTable.filter(row=>row && (row.sku_status==null || Number(row.sku_status)===1));
  if (rows.length!==sku.length) return false;
  // Match by merchant SKU even when the platform reorders the rows.
  const used=new Set();
  for (const item of sku) {
    const id=String(item.sku_id || "").trim();
    const hasCode=id && !/^sku-[0-9a-f-]{36}$/i.test(id);
    const matches=hasCode?rows.filter(r=>String(r.sku_cargoNumber ?? "").trim()===id):rows;
    if (matches.length!==1 || used.has(matches[0]) || Number(matches[0].sku_price)!==Number(item.sku_price) ||
        !(Number(item.sku_price)>0)) return false;
    used.add(matches[0]);
  }
  if (expected?.freight_id && (String(form.cbuSendAddress?.value)!==expected.address ||
      String(form.freight?.freightId)!==expected.freight_id || form.freight?.isNeedWeight!==expected.weight)) return false;
  for (const [name,selected] of Object.entries(req.categoryValues || {})) {
    const rows=[selected].flat(), actual=[form.catProp?.[name]].flat();
    if (rows.length!==actual.length || rows.some(row=>!actual.some(value=>
      (value?.text ?? value)===row.text && (row.value==null || String(value?.value)===row.value)))) return false;
  }
  const ids = ["draftId","offerDraftId"].flatMap(key=>
    [...url.searchParams.getAll(key),system[key],form[key]].filter(v=>v!=null));
  if(req.approvedForm){
    if(req.mode!=="live" || req.confirm!==true || !only(url.searchParams,"draftId",req.draft_id) ||
       String(system.draftId)!==req.draft_id || system.edit!==false || system.isItemEdit || system.offerId ||
       payload.global.renderData?.operator!=="draft2offer" || url.searchParams.has("offerId") ||
       (url.searchParams.has("sameProductOfferId") && !only(url.searchParams,"sameProductOfferId",req.draft_id)) ||
       !isDeepStrictEqual(form,req.approvedForm))return false;
  }
  if (req.mode === "live") return ids.every(id=>String(id) === req.draft_id);
  return !ids.length && system.edit === false && system.isItemEdit === false &&
    payload.global.renderData?.operator === "new";
}

function receiptId(raw, mode) {
  if (typeof raw !== "string" || raw.length > 65536) return "";
  let result;
  try { result = JSON.parse(raw); } catch { return ""; }
  const data = result?.data;
  if (!data || result.success === false || result.error || (result.code != null && result.code !== 0)) return "";
  const draft = mode === "draft";
  if (draft ? result.success !== true || data.offerId != null :
      result.code !== 0 || result.message !== "SUCCESS" || data.draftId != null) return "";
  const id = draft ? data.draftId : data.offerId;
  if (typeof id !== "string" && !Number.isSafeInteger(id)) return "";
  return idPattern.test(String(id)) ? String(id) : "";
}

// Armed only during this task's single click. ShopPage already isolates the CDP
// session. Bind to the original document even if it navigates after the POST.
function watchReceipt(page, req) {
  const {href,frameId,loaderId} = page;
  const doc = new URL(href);
  if (doc.origin !== origin || doc.pathname !== "/popular/publish.htm") return null;
  const draft = req.mode === "draft";
  if(req.approvedForm && (!only(doc.searchParams,"operator","draft2offer") ||
      !only(doc.searchParams,"draftId",req.draft_id) || doc.searchParams.has("offerDraftId") ||
      doc.searchParams.has("offerId")))return null;
  if (draft ? !newDraftPage(doc,req.cat_id) :
      !req.draft_id || !["offerDraftId","draftId"].some(k=>only(doc.searchParams,k,req.draft_id))) return null;
  const expected = draft ? "/popular/draftSubmit.htm" : "/popular/submit.htm";
  const state = {pending:false, conflict:false, id:""};
  let requestId, received = false;
  const reject = () => { state.conflict = true; state.pending = false; state.id = ""; };
  page.onNetwork = (method,p) => {
    if (state.conflict) return;
    if (method === "Network.requestWillBeSent") {
      if (requestId && p.requestId === requestId) return reject(); // redirect
      if (p.frameId !== frameId || p.loaderId !== loaderId || p.request.method !== "POST" ||
          !p.request.url.startsWith(origin + "/popular/")) return;
      const url = new URL(p.request.url);
      if (!["/popular/draftSubmit.htm","/popular/submit.htm"].includes(url.pathname)) return;
      if (requestId || p.redirectResponse || url.pathname !== expected || !matchesForm(url,p.request.postData,req))
        return reject();
      requestId = p.requestId;
      state.pending = true;
      return;
    }
    if (!requestId || p.requestId !== requestId) return;
    if (method === "Network.loadingFailed") return reject();
    if (method === "Network.responseReceived") {
      if (p.response.status !== 200 || p.response.fromDiskCache || p.response.fromServiceWorker ||
          p.response.url.split("?")[0] !== origin + expected) return reject();
      received = true;
    }
    if (method !== "Network.loadingFinished") return;
    if (!received || p.encodedDataLength > 131072) return reject();
    page.send("Network.getResponseBody",{requestId},3500).then(({body,base64Encoded})=>{
      if (state.conflict) return;
      state.id = receiptId(base64Encoded ? Buffer.from(body,"base64").toString("utf8") : body,req.mode);
      state.pending = false;
      if (!state.id) reject();
    }).catch(reject);
  };
  return state;
}

module.exports = { newDraftPage, receiptId, watchReceipt };
