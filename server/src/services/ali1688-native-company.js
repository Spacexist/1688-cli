"use strict";

const { checkedUrl } = require("./ali1688-page");
const { appError } = require("../kernel/errors");
const { setTimeout: wait } = require("node:timers/promises");

const { capture, jsonList, parseSku, publicImage } = require("./ali1688-company-data");

// Compatibility for older pages that never request the JSON modules.
function cards(limit) {
  const selector = 'a[href*="detail.1688.com/offer/"]';
  const text = (root,sel) => root.querySelector(sel)?.innerText?.trim().slice(0,300) || "";
  const image = node => node?.dataset.src || node?.dataset.lazyloadSrc || node?.currentSrc || node?.src || "";
  const items = new Map();
  for (const link of document.querySelectorAll(selector)) {
    if (!link.getClientRects().length || link.hostname !== "detail.1688.com") continue;
    const id = /^\/offer\/(\d+)\.html$/.exec(link.pathname)?.[1];
    if (!id || items.has(id)) continue;
    const root = link.closest("li,.offer-list-row,.offer-card,.common-offer-card") || link;
    const img = root.querySelector("img");
    const title = (link.title || img?.alt || text(root,".title,.offer-title,.subject") || link.innerText).trim().slice(0,400);
    if (!title) continue;
    const price = text(root,".price,.price-num");
    items.set(id,{offer_id:id,title,url:"https://detail.1688.com/offer/"+id+".html",
      price_text:price,price:/^[¥￥]?\s*(\d+(?:\.\d+)?)$/.exec(price)?.[1] || "",
      image_url:image(img),sales_count:text(root,".sale-num,.sold,.booked"),
      gmt_create:root.getAttribute("data-gmt-create") || ""});
    if (items.size >= limit) break;
  }
  const next = [...document.querySelectorAll('a[rel="next"],a.next,a.next-next,a[title="下一页"]')]
    .find(el=>el.getClientRects().length && el.getAttribute("aria-disabled") !== "true" && el.origin===location.origin &&
      el.pathname===location.pathname && el.search!==location.search);
  return {company:{company_name:text(document,".shop-name,.company-name,.header-company-name,[data-company-name],.enterprise-name"),
    location:text(document,".company-address,.address,.location"),tp_years:text(document,".tp-year,.tp-age")},
    products:[...items.values()],next:next?.href};
}

function detail() {
  const gallery = [...document.querySelectorAll(".detail-gallery-turn img,.od-gallery-list img,.detail-gallery-img img")]
    .map(img=>img.dataset.originalSrc || img.dataset.src || img.currentSrc || img.src).slice(0,40);
  const sku = [...document.querySelectorAll("[data-sku-id]")].slice(0,200).map(el=>({
    sku_id:el.dataset.skuId,subSku1:el.dataset.spec || "",price:el.dataset.price || "",stock:el.dataset.stock || ""
  }));
  return {gallery,sku};
}

// Chrome's load event can precede asynchronous rendering. Poll the rendered data
// from Node so background-tab timer throttling cannot extend the wait indefinitely.
async function settled(read, ready, timeout) {
  const deadline = performance.now() + timeout;
  let last, since, snapshot;
  for (;;) {
    snapshot = await read();
    const now = performance.now();
    const key = JSON.stringify(snapshot);
    if (key !== last) {
      last = key;
      since = now;
    }
    if (now >= deadline || (ready(snapshot) && now - since >= 400)) return snapshot;
    await wait(Math.min(200, deadline - now));
  }
}

async function readList(page, limit, firstPage) {
  const listUrl = page.href;
  const loader = page.loaderId;
  const checkList = async () => {
    await page.check();
    if (listUrl !== page.href || loader !== page.loaderId) {
      throw appError("读取期间商品列表发生跳转，请重新核对店铺。",409,"COLLECTION_INCOMPLETE");
    }
  };
  const read = () => page.run(cards, limit);
  const before = await settled(read, s => s.products.length > 0, 4000);
  await checkList();
  if (!firstPage || before.products.length >= limit) return before;

  // Trigger lazy loading once on the first list, never in a login or publish tab.
  const scrolled = await page.run(async () => {
    const root = document.scrollingElement;
    if (!root || root.scrollHeight <= root.clientHeight + root.scrollTop) return false;
    const top = root.scrollTop;
    const moved = new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        document.removeEventListener("scroll", done);
        resolve();
      };
      const timer = setTimeout(() => {
        // Background tabs may defer the scroll event until the next paint.
        // Notify lazy loaders only if the document really moved.
        if (document.hidden && root.scrollTop > top) document.dispatchEvent(new Event("scroll", {bubbles:true}));
        done();
      }, 150);
      document.addEventListener("scroll", done, {once:true});
    });
    window.scrollBy({top:620,behavior:"instant"});
    await moved;
    return root.scrollTop > top;
  });
  await checkList();
  if (!scrolled) return before;

  const original = new Map(before.products.map(p => [p.offer_id, p]));
  const after = await settled(read, s => s.products.some(p => !original.has(p.offer_id)), 1600);
  await checkList();
  // Virtual lists may remove the previous rows while inserting the next batch.
  for (const row of after.products) {
    const prior = original.get(row.offer_id);
    if (prior) {
      for (const [key, value] of Object.entries(row)) if (value) prior[key] = value;
    } else if (original.size < limit) original.set(row.offer_id, row);
  }
  return {company:before.company, products:[...original.values()], next:after.next || before.next};
}

async function collectCompany(page, input) {
  const target = checkedUrl(input.company_url);
  const direct = /^\/page\/(?:new)?offerlist|^\/winport\//i.test(target.pathname);
  const list = direct ? new URL(target.href) : new URL("/page/newofferlist.htm",target);
  if (list.pathname==="/page/offerlist.htm" && (!list.searchParams.has("sortType") || list.searchParams.get("sortType")==="timeup") &&
      [...list.searchParams.keys()].every(k=>["sortType","memberId"].includes(k))) {
    list.pathname="/page/newofferlist.htm";
    list.searchParams.delete("sortType");
  }
  list.hash = "";
  const member = target.searchParams.get("memberId");
  if (member) list.searchParams.set("memberId",member);
  let source="visible_cards",jsonPages=0;
  const seen = new Set(), products = new Map();
  const max = Math.min(input.max_products || 40,100);
  let company, next = list.href;
  while (next && seen.size < Math.min(input.max_pages || 2,5) && !seen.has(next) && products.size < max) {
    const url = checkedUrl(next);
    if (url.origin !== list.origin || url.pathname !== list.pathname || url.searchParams.get("memberId") !== member) break;
    seen.add(next);
    const loaded = await capture(page,next);
    if (loaded.url.pathname !== list.pathname || loaded.url.searchParams.get("memberId") !== member) {
      throw appError("店铺列表跳转到其他页面，已停止采集。",409,"COLLECTION_INCOMPLETE");
    }
    if(loaded.entries.length) {
      const result=await jsonList(page,loaded.entries,member,Math.min(input.max_pages || 2,5),max,input.recent_since);
      const label=input.recent_since ? await page.run(()=>document.body?.innerText.split("\n").slice(0,6)
        .map(s=>s.trim()).find(s=>/^.{2,55}(?:公司|厂|商行)$/.test(s)) || "") : "";
      company={company_name:label||target.hostname,shop_url:target.href,offer_list_url:list.href,member_id:result.member};
      for(const p of result.products)products.set(p.offer_id,p);
      source="shop_json";
      jsonPages=result.pages;
      break;
    }
    const result = await readList(page,max,seen.size === 1);
    company ??= {...result.company,company_name:result.company.company_name || target.hostname,
      shop_url:target.href,offer_list_url:list.href,member_id:member || ""};
    for (const p of result.products) {
      if (!products.has(p.offer_id)) products.set(p.offer_id,{...p,image_url:publicImage(p.image_url)});
      if (products.size >= max) break;
    }
    next = result.next;
  }
  if (!products.size) throw appError("无法确认可见商品列表，请核对店铺和页面。",409,"COLLECTION_INCOMPLETE");
  const rows = [...products.values()];
  if (input.include_details) {
    for (const row of rows.slice(0,Math.min(input.detail_limit || 5,10))) {
      const {url,entries} = await capture(page,row.url,row.offer_id);
      if (url.pathname !== new URL(row.url).pathname) continue;
      if(entries.length) {
        const data=parseSku(entries.at(-1).body,row.offer_id);
        if(data.gallery.length)row.gallery_image_urls=[...new Set(data.gallery)];
        row.sku_rows=data.sku;
        row.sku_source="shop_json";
        continue;
      }
      if(source==="shop_json") {
        row.sku_source="unavailable";
        continue;
      }
      const data = await settled(() => page.run(detail), s => s.gallery.some(Boolean) && s.sku.length > 0, 2600);
      await page.check();
      row.gallery_image_urls = [...new Set(data.gallery.map(publicImage).filter(Boolean))];
      row.sku_rows = data.sku;
    }
  }
  return {company,products:rows,fetched_at:new Date().toISOString(),stats:{pages_visited:jsonPages || seen.size,source}};
}

module.exports = { collectCompany };
