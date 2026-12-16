"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { setTimeout: wait } = require("node:timers/promises");
const { appError } = require("../kernel/errors");
const { inspectImage } = require("./image-content");
const { downloadOfferImage } = require("./safe-image-download");
const { draftUrl } = require("./ali1688-draft.service");
const { newDraftPage, watchReceipt } = require("./ali1688-popular-receipt");
const {dispatchCode}=require("../../../shared/ali1688-trade.mjs");

const offer = "https://offer.1688.com";
const origins = [offer, "https://offer-new.1688.com"];
const listPaths = new Set(["/app/pages-group/draft-list/index.html", "/app/pages-group/draft-manage/index.html",
  "/offer/manage/draftList.htm", "/offer/manage/offerDraftList.htm"]);
const validId = value => typeof value === "string" && /^[1-9]\d{0,23}$/.test(value);
const invalid = msg => appError(msg,409,"PUBLISH_FORM_INVALID");
const incomplete = () => appError("无法完整核对原草稿，请检查草稿箱和商品字段。",409,"DRAFT_CHECK_INCOMPLETE");
const limit = 48 * 1024 * 1024;

// Only repository-owned source is included in function declarations. All business values
// are CDP arguments. Release archives stage the exact same files inside the server tree.
let scripts;
function controls() {
  if (scripts) return scripts;
  const dir = path.join(__dirname,"ali1688-pages");
  const read = name => fs.readFileSync(path.join(dir,name + ".js"),"utf8");
  const fields = read("offer_fields");
  const bind = name => `(...args) => (${read(name)})((${fields})(), ...args)`;
  scripts = {list:bind("draft_list"), read:bind("draft_read"), fill:bind("offer_form"), receipt:read("offer_receipt")};
  return scripts;
}

const pick = (obj, keys) => Object.fromEntries(keys.map(k => [k,obj?.[k]]));
const measure = (v, zero=false) => v == null || v === "" ||
  (/^\d+(?:\.\d+)?$/.test(String(v)) && Number.isFinite(+v) && (zero || +v>0));

// Match the page contract of the shop form. Never pass account, approval,
// tenant or task metadata beyond the identifiers required by the form.
function pageRequest(shop, input) {
  const live = input.mode === "live";
  const p = input.product;
  if (input.shop_id !== shop.id || !shop.login_username || input.expected_username !== shop.login_username ||
      !input.task_id || !/^[1-9]\d{0,19}$/.test(input.cat_id) || !p?.title?.trim() ||
      (input.draft_id && !validId(input.draft_id)) ||
      (live ? input.confirm !== true || !validId(input.draft_id) : input.mode !== "draft" || input.confirm === true)) {
    throw invalid("请核对目标店、类目、草稿号、标题及提交授权。");
  }
  const product = pick(p,["unit","process","min_order","title","gallery_image_urls","detail_image_urls","white_image_url"]);
  const code=dispatchCode(p.sale_terms);
  if (!code) throw invalid("请为整款商品选择一个发货时间。");
  product.sale_terms={mode:"sku",custom:false,dispatch:[{end:"",code}]};
  product.shop_config = pick(p.shop_config,["send_address","freight_template","freight_type","user_category"]);
  product.listing_json = pick(p.listing_json,["description","bullet_points","highlights","keywords"]);
  product.attributes_json = (p.attributes_json || []).map(a=>({Name:a.name ?? a.Name,Value:a.value ?? a.Value}));
  product.sku = (p.sku || []).map(row=>pick(row,["sku_id","SubSku1","SubSku2","sku_price","sku_stock",
    "sku_image_url","sku_image_urls","sku_weight","sku_length","sku_width","sku_height"]));
  if (!product.sku.length || product.sku.length > 200 || p.gallery_image_urls?.length > 40 || p.detail_image_urls?.length > 60 ||
      (p.min_order != null && (!Number.isSafeInteger(p.min_order) || p.min_order<1))) {
    throw invalid("请核对图片、规格数量和起订量。");
  }
  let stock = 0;
  for (const row of product.sku) {
    if (!/^\d+(\.\d{1,2})?$/.test(row.sku_price) || !Number.isFinite(+row.sku_price) || +row.sku_price<=0 ||
        !/^\d+$/.test(row.sku_stock) || +row.sku_stock>2147483647 || !measure(row.sku_weight,true) ||
        !["sku_length","sku_width","sku_height"].every(k=>measure(row[k]))) throw invalid("请核对规格价格、库存、重量与尺寸。");
    stock += Number(row.sku_stock);
  }
  if (live && (stock < (p.min_order || 1) || !p.min_order || !p.unit || !input.cargo_number?.trim() || !p.gallery_image_urls?.length))
    throw invalid("正式提交需要货号、销售单位、主图和满足起订量的库存。");
  return {...pick(input,["mode","task_id","draft_id","confirm","cargo_number"]),cat_id:String(input.cat_id),product};
}

async function imageBytes(url, tenant, assets, signal) {
  const match = /^\/api\/v1\/cache\/image\/(\d+)\/ephemeral\/(?:input|result)-([a-f0-9]{64})(?:\?.*)?$/.exec(url);
  const image = match ? (Number(match[1]) === tenant && assets?.get(match[2])) : await downloadOfferImage(url,signal);
  const info = inspectImage(image?.buffer, {sha256:match?.[2]});
  return {...info,buffer:image.buffer};
}

async function imagesForForm(product, tenant, assets) {
  const refs = new Set([...(product.gallery_image_urls || []),...(product.detail_image_urls || []),
    ...product.sku.flatMap(row=>[row.sku_image_url,...(row.sku_image_urls || [])].filter(Boolean))]);
  const images = Object.create(null);
  const signal = AbortSignal.timeout(45000);
  let total = 0;
  for (const url of refs) {
    const image = await imageBytes(url,tenant,assets,signal).catch(()=>null);
    if (!image || (total+=image.bytes)>limit) throw invalid("原图缺失、来源不受支持或超过单款图片上限。");
    images[url] = {Mime:image.mime,Data:image.buffer.toString("base64")};
  }
  return images;
}

async function verifyOriginals(result) {
  const seen = new Map();
  const signal = AbortSignal.timeout(25000);
  let bytes = 0;
  for (const {field,digest,src} of result.originals) {
    if (!seen.has(src) && bytes < limit && !signal.aborted) {
      const file = await downloadOfferImage(src,signal).then(image=>inspectImage(image.buffer)).catch(()=>null);
      bytes += file?.bytes || 0;
      seen.set(src,bytes<=limit && file?.sha256);
    }
    const actual = seen.get(src);
    if (!actual) result.missing.push(field);
    else if (actual !== digest) result.differences.push({field,expected:digest,actual});
  }
}

async function findDraft(page, cargo) {
  let target = offer + "/app/pages-group/manage-home/index.html";
  for (let i=0;i<2;i++) {
    await page.navigate(target);
    const value = await page.run(controls().list, String(cargo || "").trim());
    await page.check();
    if (value?.complete && (value.draftID === "" || validId(value.draftID))) return value.draftID;
    if (!listPaths.has(value?.listPath)) break;
    target = offer + value.listPath;
  }
  throw incomplete();
}

function usePopularDraft(req,p) {
  return req.cat_id==="1037271" && p.listing_modules?.freight_type==="T" &&
    !!p.listing_modules.freight_id && !!p.category_values && !!p.shop_binding &&
    !!p.shop_config?.album_name && p.shop_config.album_name!=="默认相册";
}

async function inspectDraft(page, shop, input) {
  const req = pageRequest(shop,input);
  if (req.mode !== "draft") throw incomplete();
  const modern=usePopularDraft(req,input.product);
  let id=req.draft_id;
  if(!id && modern){
    const {draftIndex,checkIndex}=require("./ali1688-draft-index");
    const ids=await draftIndex(page,req.cat_id);
    id=await checkIndex(page,req.cat_id,req.cargo_number,ids,input.product.shop_binding);
  } else if(!id)id=await findDraft(page,req.cargo_number);
  const receipt = {shop_id:shop.id,task_id:req.task_id,complete:true,found:Boolean(id),reopened:Boolean(id),missing:[],differences:[]};
  if (!id) return {receipt};
  await page.navigate(draftUrl(id), origins);
  const {readSaved,expectedPictures}=require("./ali1688-popular-read");
  const result = modern ? await page.run(readSaved,{...req,draft_id:id},input.product.listing_modules,
    input.product.category_values,expectedPictures(input.product)) : await page.run(controls().read,{...req,draft_id:id});
  await page.check();
  if (!result?.reopened || result.draft_id !== id || ![result.missing,result.differences,result.originals].every(Array.isArray)) throw incomplete();
  await verifyOriginals(result);
  await page.check();
  return {receipt:{...receipt,draft_id:id,missing:result.missing,differences:result.differences},
    originals:result.originals.map(({field,digest,src})=>({Field:field,Digest:digest,Src:src}))};
}

async function publish(page, shop, input, assets, verify, log=()=>{}) {
  const req = pageRequest(shop,input);
  const live = req.mode === "live";
  let uploaded = 0, originals, origin;
  if (live) {
    const check = await inspectDraft(page,shop,{...input,mode:"draft",confirm:false});
    if (!check.receipt.reopened || check.receipt.draft_id !== req.draft_id ||
        check.receipt.missing.length || check.receipt.differences.length) throw invalid("草稿有缺项或差异，请重新核对并审批。");
    originals = check.originals;
    origin = (await page.check()).url.origin;
  } else {
    if (req.draft_id) throw invalid("已知草稿号，请先回查。");
    const images = await imagesForForm(req.product,shop.tenant_id,assets);
    if(usePopularDraft(req,input.product)) {
      return require("./ali1688-popular-draft").saveDraft(page,req,input,images,verify,log);
    }
    uploaded = Object.keys(images).length;
    log("open_form",{images:uploaded});
    const {url} = await page.navigate(offer+"/offer/post/fillProductInfo.htm?catId="+req.cat_id,origins);
    origin = url.origin;
    if (!newDraftPage(url,req.cat_id)) throw invalid("未进入同类目新建草稿页。");
    if (origin !== offer && (!req.cargo_number || !req.product.unit || !req.product.min_order ||
        !req.product.gallery_image_urls?.length || !req.product.sku.length)) throw invalid("新版草稿的必填项不完整。");
    await verify();
    if ((await page.check()).url.href !== url.href) throw invalid("发布页已变化，请核对类目和商品。");
    log("fill_form");
    const problem = await page.run(controls().fill,req,images,origin);
    await page.check();
    if (problem !== "") throw invalid(String(problem || "无法填写发布表单").slice(0,240));
  }
  await verify();
  if ((await page.check()).url.origin !== origin || await page.run(controls().receipt,origin,req.mode,true) !== "")
    throw invalid("页面已变化或存在旧回执，请人工核对。");
  // Never retry a click, including after a navigation or interrupted WebSocket.
  const network = watchReceipt(page,{...req,modules:input.product.listing_modules,categoryValues:input.product.category_values});
  let clicked;
  try {
    log("click_attempt");
    clicked = live ? await page.run(controls().read,req,originals) :
      await page.run((id,origin)=>{
        const act = window.__starspaceOffer;
        if (location.origin !== origin || !act || act.id !== id) return false;
        delete window.__starspaceOffer;
        return act.submit();
      },req.task_id,origin);
    if (clicked === true) {
      log("await_receipt");
      const deadline = Date.now()+30000;
      let candidate = "";
      while (Date.now()<deadline) {
        await wait(250);
        const {url} = await page.check();
        const dom = await page.run(controls().receipt,origin,req.mode,true);
        if (dom === null || network?.conflict || (dom && network?.id && dom !== network.id)) break;
        if (network?.pending) continue;
        const id = network?.id || dom;
        if (network && validId(id)) {
          const ids = (live ? ["offerId"] : ["draftId","offerDraftId"]).flatMap(k=>url.searchParams.getAll(k));
          if (url.origin !== origin || ids.some(value=>value !== id) || (candidate && candidate !== id)) break;
          // Allow the success message / redirect to catch up with the response.
          if (!candidate) { candidate = id; continue; }
        }
        if (validId(id)) return {shop_id:shop.id,task_id:req.task_id,uploaded_images:uploaded,[live?"offer_id":"draft_id"]:id};
      }
    }
  } catch (error) {
    error.uncertain = true;
    throw error;
  } finally {
    if (network) page.onNetwork = null;
  }
  if (clicked === false) throw invalid("发布控件或字段已变化，未提交。");
  throw Object.assign(appError("未取得可信回执，请按原任务回查。",409,"PUBLISH_UNCONFIRMED"),{uncertain:true});
}

module.exports = { inspectDraft, publish, pageRequest, imagesForForm };
