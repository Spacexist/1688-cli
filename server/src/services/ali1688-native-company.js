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

const NON_SHOP_HOSTS = new Set([
  "1688.com", "www.1688.com", "m.1688.com", "detail.1688.com", "s.1688.com",
  "work.1688.com", "login.1688.com", "pass.1688.com", "verify.1688.com", "sec.1688.com",
  "air.1688.com", "cart.1688.com", "order.1688.com", "trade.1688.com", "page.1688.com",
  "help.1688.com", "rule.1688.com", "member.1688.com", "club.1688.com", "view.1688.com",
  "dj.1688.com", "open.1688.com", "fuwu.1688.com", "p4psearch.1688.com", "offer.1688.com",
  "offer-new.1688.com", "picman.1688.com", "sycm.1688.com", "re.1688.com", "show.1688.com",
  "blog.1688.com", "baike.1688.com", "news.1688.com", "info.1688.com", "index.1688.com",
  "cbu.1688.com", "winport.m.1688.com", "shop.1688.com", "h5api.m.1688.com", "mtop.1688.com",
  "buyer.1688.com", "seller.1688.com", "my.1688.com", "home.1688.com", "app.1688.com",
  "kj.1688.com", "factory.1688.com", "jinpai.1688.com", "sale.1688.com", "act.1688.com",
  "im.1688.com", "baozhang.1688.com", "corp.1688.com", "trust.1688.com", "ai.1688.com",
  "vip.1688.com", "plus.1688.com", "daixiao.1688.com", "fenxiao.1688.com", "fxg.1688.com",
  "smart.1688.com", "widget.1688.com", "laputa.1688.com", "pages.1688.com", "tao.1688.com",
  "pinpai.1688.com", "search.1688.com", "b2b.1688.com", "pay.1688.com", "service.1688.com",
  "msg.1688.com", "feedback.1688.com", "about.1688.com", "legal.1688.com", "jubao.1688.com",
  "110.1688.com", "survey.1688.com", "guize.1688.com", "peixun.1688.com", "college.1688.com",
  "bbs.1688.com", "live.1688.com", "video.1688.com", "img.1688.com", "static.1688.com",
  "shili.1688.com", "chao.1688.com", "huopin.1688.com", "tuan.1688.com", "huo.1688.com",
  "youxuan.1688.com", "pin.1688.com", "cross.1688.com", "global.1688.com", "oversea.1688.com",
  "export.1688.com", "market.1688.com", "industry.1688.com", "brand.1688.com", "enterprise.1688.com",
  "procurement.1688.com", "caigou.1688.com", "go.1688.com", "link.1688.com", "click.1688.com",
  "log.1688.com", "mmstat.1688.com", "cbu01.alicdn.com"
]);

function extractOfferShopLink(nonShopHosts) {
  const skip = new Set(nonShopHosts);
  const byOrigin = new Map();
  const isShopHost = host => {
    if (!host || !host.endsWith(".1688.com") || skip.has(host)) return false;
    const sub = host.slice(0, -".1688.com".length);
    if (!sub || sub.includes(".") || sub.length < 3) return false;
    return true;
  };
  const addCandidate = (rawUrl, score, source) => {
    if (!rawUrl || typeof rawUrl !== "string") return;
    const cleaned = rawUrl
      .replace(/\\u002[fF]/g, "/")
      .replace(/\\\//g, "/")
      .trim();
    try {
      const normalized = cleaned.startsWith("//") ? "https:" + cleaned : cleaned.replace(/^http:\/\//i, "https://");
      const u = new URL(normalized, location.href);
      const host = u.hostname.toLowerCase();
      if (u.protocol !== "https:" || !isShopHost(host)) return;
      const isShopPattern = /^shop[0-9a-z-]{4,}\.1688\.com$/i.test(host);
      const finalScore = score + (isShopPattern ? 15 : 0);
      const keepPath = /^\/page\/(?:new)?offerlist\.htm/i.test(u.pathname) || /^\/winport\//i.test(u.pathname);
      const href = u.origin + (keepPath ? u.pathname + u.search : "/page/newofferlist.htm");
      const prev = byOrigin.get(u.origin);
      if (!prev || finalScore > prev.score) {
        byOrigin.set(u.origin, { href, score: finalScore, source, raw: u.origin + u.pathname });
      }
    } catch {}
  };

  let companyName = "";
  const scripts = [...document.querySelectorAll("script")].map(s => s.textContent || "").filter(t => t.length > 20);
  for (const text of scripts) {
    if (!companyName) {
      const nm = /"(?:sellerCompanyName|companyName|shopName)"\s*:\s*"([^"\\]{2,60})"/.exec(text);
      if (nm?.[1]) companyName = nm[1].trim();
    }
    for (const m of text.matchAll(/"(?:winportUrl|sellerWinportUrl|shopUrl|companyUrl|domainUrl|newOfferListUrl|offerListUrl|memberUrl)"\s*:\s*"((?:https?:)?(?:\\\/|\/){2}[^"\s<>]+)"/gi)) {
      addCandidate(m[1], 160, "script_url");
    }
    for (const m of text.matchAll(/"(?:companyDomain|shopDomain|winportDomain|domain)"\s*:\s*"([a-z0-9-]{3,}\.1688\.com)"/gi)) {
      addCandidate("https://" + m[1] + "/page/newofferlist.htm", 150, "script_domain");
    }
    for (const m of text.matchAll(/https?:(?:\\\/|\/){2}([a-z0-9-]{3,}\.1688\.com)(?:\\\/|\/)(page(?:\\\/|\/)(?:newofferlist|offerlist|creditdetail|companyinfo|index)\.html?|winport(?:\\\/|\/)[^"'\s<>]+)/gi)) {
      addCandidate("https://" + m[1] + "/" + m[2].replace(/\\\//g, "/"), 140, "script_path");
    }
  }

  for (const a of document.querySelectorAll('a[href*="1688.com"]')) {
    const raw = a.href || a.getAttribute("href") || "";
    try {
      const u = new URL(raw, location.href);
      const host = u.hostname.toLowerCase();
      if (u.protocol !== "https:" || !isShopHost(host)) continue;
      const p = u.pathname.toLowerCase();
      const inShopBox = Boolean(a.closest('[class*="shop"],[class*="company"],[class*="supplier"],[class*="seller"],[class*="winport"]'));
      const label = (a.innerText || a.title || "").trim();
      let score = 0;
      if (/^\/page\/newofferlist\.htm/.test(p)) score = 145;
      else if (/^\/page\/offerlist\.htm/.test(p)) score = 135;
      else if (/^\/page\/creditdetail\.htm/.test(p)) score = 130;
      else if (/^\/page\/companyinfo\.htm/.test(p)) score = 125;
      else if (/^\/page\/contactinfo\.htm/.test(p)) score = 120;
      else if (/^\/page\/index\.html?/.test(p)) score = 115;
      else if (/^\/winport\//.test(p)) score = 110;
      else if (/^shop[0-9a-z-]{4,}\.1688\.com$/i.test(host)) score = 105;
      else if ((p === "/" || p === "") && (inShopBox || /进店|店铺|公司|厂|商行|全部商品|上新|新品/.test(label))) score = 70;
      if (score <= 0) continue;
      if (inShopBox) score += 10;
      addCandidate(u.href, score, "dom_link");
    } catch {}
  }

  const candidates = [...byOrigin.values()].sort((x, y) => y.score - x.score);
  if (!companyName) {
    const nameEl = document.querySelector('.shop-name,.company-name,[class*="shopName"],[class*="companyName"],a[href*=".1688.com/page/creditdetail"],a[href*=".1688.com/page/companyinfo"]');
    companyName = (nameEl?.innerText || "").trim().split("\n")[0].slice(0, 60);
  }
  return {
    href: candidates[0]?.href || "",
    source: candidates[0]?.source || "",
    company_name: companyName,
    top: candidates.slice(0, 5)
  };
}

async function resolveOfferToShop(page, target) {
  const offerId = /^\/offer\/(\d+)\.html$/i.exec(target.pathname)?.[1];
  if (target.hostname.toLowerCase() !== "detail.1688.com" || !offerId) {
    return { target, fallbackName: "", resolvedFromOffer: false };
  }
  const cleanOffer = `https://detail.1688.com/offer/${offerId}.html`;
  await page.navigate(cleanOffer);
  const resolved = await settled(
    () => page.run(extractOfferShopLink, [...NON_SHOP_HOSTS]),
    s => Boolean(s && s.href),
    5000
  );
  await page.check();
  if (!resolved?.href) {
    console.warn(`[ali1688-company] offer=${offerId} shop link not found`);
    throw appError(
      "无法从单品页识别所属店铺网址（商品可能已下架或需登录验证）。Agent 修正方式：请改传该店店铺上新页网址（如 https://shopXXXX.1688.com/page/newofferlist.htm）后重试。",
      409,
      "SHOP_URL_NOT_FOUND"
    );
  }
  const shopTarget = checkedUrl(resolved.href);
  if (shopTarget.hostname.toLowerCase() === "detail.1688.com") {
    throw appError(
      "单品页未能解析出独立店铺域名。Agent 修正方式：请向用户索取店铺主页或上新页链接（*.1688.com/page/newofferlist.htm）。",
      409,
      "SHOP_URL_NOT_FOUND"
    );
  }
  console.info(`[ali1688-company] offer=${offerId} resolved=${shopTarget.href} source=${resolved.source || "-"} company=${resolved.company_name || "-"} candidates=${(resolved.top || []).map(c => `${c.raw}(${c.score}/${c.source})`).join(",")}`);
  return { target: shopTarget, fallbackName: resolved.company_name || "", resolvedFromOffer: true };
}

async function collectCompany(page, input) {
  const rawTarget = checkedUrl(input.company_url);
  const { target, fallbackName, resolvedFromOffer } = await resolveOfferToShop(page, rawTarget);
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
  while (next && seen.size < Math.min(input.max_pages || 1,5) && !seen.has(next) && products.size < max) {
    const url = checkedUrl(next);
    if (url.origin !== list.origin || url.pathname !== list.pathname || url.searchParams.get("memberId") !== member) break;
    seen.add(next);
    const loaded = await capture(page,next);
    if (loaded.url.pathname !== list.pathname || loaded.url.searchParams.get("memberId") !== member) {
      console.warn(`[ali1688-company] redirect mismatch expected=${list.href} actual=${loaded.url.href}`);
      throw appError(`店铺列表跳转到其他页面（${loaded.url.origin}${loaded.url.pathname}），已停止采集。`,409,"COLLECTION_INCOMPLETE");
    }
    if(loaded.entries.length) {
      const result=await jsonList(page,loaded.entries,member,Math.min(input.max_pages || 1,5),max,input.recent_since);
      const label=input.recent_since ? await page.run(()=>document.body?.innerText.split("\n").slice(0,6)
        .map(s=>s.trim()).find(s=>/^.{2,55}(?:公司|厂|商行|工作室|经营部|贸易部)(?:[（(][^<>()\r\n（）]{1,12}[）)])?$/.test(s)) || "") : "";
      company={company_name:label||fallbackName||target.hostname,shop_url:target.href,offer_list_url:list.href,member_id:result.member};
      for(const p of result.products)products.set(p.offer_id,p);
      source="shop_json";
      jsonPages=result.pages;
      break;
    }
    const result = await readList(page,max,seen.size === 1);
    company ??= {...result.company,company_name:result.company.company_name || fallbackName || target.hostname,
      shop_url:target.href,offer_list_url:list.href,member_id:member || ""};
    for (const p of result.products) {
      if (!products.has(p.offer_id)) products.set(p.offer_id,{...p,image_url:publicImage(p.image_url)});
      if (products.size >= max) break;
    }
    next = result.next;
  }
  if (!products.size) {
    console.warn(`[ali1688-company] empty list target=${list.href} fromOffer=${resolvedFromOffer}`);
    throw appError(
      resolvedFromOffer
        ? `从单品页解析到 ${list.href}，但未能确认可见商品列表。Agent 修正方式：请核对该店真实上新页网址（*.1688.com/page/newofferlist.htm）后用 ali1688_update_competitor 更新 company_url 重试。`
        : "无法确认可见商品列表，请核对店铺和页面。",
      409,
      "COLLECTION_INCOMPLETE"
    );
  }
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
