"use strict";

const { createHash } = require("node:crypto");
const { account, loginRequired } = require("./ali1688-page");

const urls = ["https://work.1688.com/home/seller.htm", "https://offer-new.1688.com/popular/publish.htm",
  "https://picman.1688.com/album/picman/picker.htm"];
const sessionNames = new Set(["cookie1","cookie2","cookie17","sgcookie","__cn_logon__","__cn_logon_id__","unb","lid","_nk_"]);

// A change detector only. Identity always comes from a fresh seller workbench.
// No cookie values or digests go into a product, the CLI response or storage.
async function marker(page) {
  const {cookies} = await page.send("Network.getCookies", {urls});
  const selected = cookies.filter(c=>sessionNames.has(c.name) && c.value);
  if (!selected.some(c=>c.name==="cookie2" || c.name==="sgcookie") ||
      !selected.some(c=>c.name==="unb" || c.name==="__cn_logon_id__")) return "";
  const values=selected.map(c=>JSON.stringify([c.domain,c.path,c.name,c.value])).sort();
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

// A new closure for each queued task. Only reuse a positive check for up to
// 30 seconds, on the same profile, while the login session remains unchanged.
function publishSession(client, shop) {
  const identity = s=>JSON.stringify([s.tenant_id,s.id,s.login_username,s.cdp]);
  const binding = identity(shop);
  let stamp="", expires=0, checking;
  async function refresh() {
    stamp="";
    return client.page(shop,async page=>{
      const before=await marker(page);
      const current=await account(page);
      const after=await marker(page);
      if (current!==shop.login_username || identity(shop)!==binding) throw loginRequired();
      if (before && before===after) {
        stamp=after;
        expires=Date.now()+30000;
      }
      return current;
    });
  }
  return async (target,page)=>{
    if (!target.cdp || !target.login_username || identity(target)!==binding) throw loginRequired();
    // A call without an existing task page is a mandatory fresh verification.
    if (!page) return refresh();
    const current=await marker(page);
    if (stamp && stamp===current && Date.now()<expires) return target.login_username;
    checking ??= refresh().finally(()=>{checking=null;});
    const username=await checking;
    if (stamp && stamp!==await marker(page)) throw loginRequired();
    return username;
  };
}

module.exports={publishSession};
