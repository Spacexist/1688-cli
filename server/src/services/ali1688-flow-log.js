"use strict";
const fs=require("node:fs");
const path=require("node:path");
const {createHash}=require("node:crypto");
const {getQuotaDateString}=require("../context/quota-calendar");
const {getCurrentRequestContext}=require("../context/request-context");

// Only identifiers, counters and controlled stage/error names. Never copy request bodies,
// exception text, shop details, notes, image URLs or values read from seller pages.
function createFlowLog(directory) {
  fs.mkdirSync(directory,{recursive:true});
  let warned=false;
  const code=s=>typeof s==="string" && /^[A-Z][A-Z_0-9]{1,63}$/.test(s);
  return function flow(stage,d={}) {
    try {
      if (!/^[a-z_]{2,48}$/.test(stage)) return;
      const row={ts:new Date().toISOString(),stage};
      const request=d.request_id || getCurrentRequestContext()?.requestId;
      if (/^[a-z0-9]{5,15}-[a-z0-9]{1,8}$/.test(request)) row.request_id=request;
      for(const key of ["tenant_id","shop_id","version","images","skus","missing","differences","elapsed_ms","count",
        "total","cached","read","uploaded","item_ms"])
        if(Number.isSafeInteger(d[key]) && d[key]>=0) row[key]=d[key];
      if(/^pt1688_[a-f0-9]{16}$/.test(d.task_id)) row.task_id=d.task_id;
      if(/^pub1688_[a-f0-9]{16}$/.test(d.batch_id)) row.batch_id=d.batch_id;
      if(/^[1-9]\d{0,23}$/.test(d.draft_id)) row.draft_id=d.draft_id;
      if(["draft","live"].includes(d.mode)) row.mode=d.mode;
      if(d.platform_id) row.product=createHash("sha256").update(String(d.platform_id)).digest("hex").slice(0,12);
      if(code(d.code)) row.code=d.code;
      if(Array.isArray(d.blockers)) row.blockers=[...new Set(d.blockers.map(i=>i.code).filter(code))].slice(0,30);
      // Preserve write order up to and including the single-click boundary.
      fs.appendFileSync(path.join(directory,"offer-flow-"+getQuotaDateString()+".jsonl"),JSON.stringify(row)+"\n",{mode:0o600});
    } catch {
      if (!warned) console.warn("1688 flow log unavailable");
      warned=true;
    }
  };
}
module.exports={createFlowLog};
