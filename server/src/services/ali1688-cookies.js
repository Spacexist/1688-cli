"use strict";
const { appError } = require("../kernel/errors");

const invalid = () => appError("请提供有效的 1688 Cookie 请求头或 JSON 数组。",400,"INVALID_SHOP_COOKIES");

// Restrict mutations to the selected shop's dedicated Chrome profile and 1688 domains.
// Neither raw credentials nor CDP error payloads may enter a response or task record.
function parseShopCookies(input) {
  let rows=input;
  if (typeof rows==="string") {
    const raw=rows.trim();
    if (raw.startsWith("[")) {
      try { rows=JSON.parse(raw); } catch { throw invalid(); }
    } else {
      rows=raw.replace(/^cookie:\s*/i,"").split(";").map(v=>v.trim()).filter(Boolean).map(pair=>{
        const at=pair.indexOf("=");
        if (at<=0) throw invalid();
        return {name:pair.slice(0,at).trim(),value:pair.slice(at+1).trim()};
      });
    }
  }
  if (!Array.isArray(rows) || !rows.length || rows.length>500) throw invalid();
  const seen=new Set();
  return rows.map(row=>{
    if (!row || typeof row.name!=="string" || typeof row.value!=="string") throw invalid();
    const {name,value}=row;
    const domain=String(row.domain || ".1688.com").toLowerCase();
    const path=row.path || "/";
    if (!/^[!#$%&'*+\-.^_~|0-9a-zA-Z]+$/.test(name) || /[\x00-\x1f;\x7f]/.test(value) ||
        Buffer.byteLength(name+value)>4096 || !/^\.?(?:[a-z0-9-]+\.)*1688\.com$/.test(domain) ||
        typeof path!=="string" || !/^\/[^\s;]*$/.test(path)) throw invalid();
    const key=JSON.stringify([name,domain,path]);
    if (seen.has(key)) throw invalid();
    seen.add(key);
    const cookie={name,value,path,secure:true,httpOnly:row.httpOnly===true || row.http_only===true,
      url:"https://"+domain.replace(/^\./,"")+"/"};
    if (!row.hostOnly && !name.startsWith("__Host-")) cookie.domain=domain;
    const expires=row.expirationDate ?? row.expires;
    if (expires!=null && expires!==-1 && expires!==0 && row.session!==true) {
      if (!Number.isFinite(expires) || expires<=Date.now()/1000) throw invalid();
      cookie.expires=expires;
    }
    const sameSite=new Map([["lax","Lax"],["strict","Strict"],["none","None"],["no_restriction","None"]]).get(String(row.sameSite).toLowerCase());
    if (sameSite) cookie.sameSite=sameSite;
    return cookie;
  });
}

async function clearShopDomain(page) {
  // A single origin misses host-only cookies on seller subdomains and non-root paths.
  const {cookies}=await page.send("Network.getAllCookies");
  for (const {name,domain,path,partitionKey} of cookies) {
    if (/(^|\.)1688\.com$/i.test(domain))
      await page.send("Network.deleteCookies",{name,domain,path,partitionKey});
  }
}

async function setShopCookies(page,cookies,{fresh=false}={}) {
  try {
    if (!cookies) return await page.send("Network.clearBrowserCookies");
    if (!fresh) await clearShopDomain(page);
    if (cookies.length===0) return; // Discard a rejected import without clearing other domains.
    try {
      await page.send("Network.setCookies",{cookies});
    } catch (err) {
      if (!fresh) await clearShopDomain(page);
      throw err;
    }
  } catch {
    throw appError("店铺浏览器未能更新登录态，请重新核对。",409,"COOKIE_UPDATE_FAILED");
  }
}
module.exports={parseShopCookies,setShopCookies};
