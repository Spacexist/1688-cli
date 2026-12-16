"use strict";
const {setTimeout:delay}=require("node:timers/promises");
const {appError}=require("../kernel/errors");
const manage="https://offer.1688.com/app/pages-group/manage-home/index.html?growthStage=all&lifecycle=draft";
const root="https://offer-new.1688.com/popular/publish.htm";
const incomplete=()=>appError("未完整核对草稿箱，未新建。",409,"DRAFT_CHECK_INCOMPLETE");

// The current list does not display cargo numbers. Read the seller's own paginated
// results, then compare p-1398 in all drafts of this category, including untitled ones.
async function draftIndex(page,cat) {
  const pending=new Set(), pages=new Map();
  page.onNetwork=(method,p)=>{
    if (method==="Network.responseReceived" && p.type==="XHR") {
      const url=new URL(p.response.url);
      if(url.origin==="https://h5api.m.1688.com" &&
         url.pathname==="/h5/mtop.1688.offermanagedetailqueryservice.querydraftoffers/1.0/" && p.response.status===200)
        pending.add(p.requestId);
    }
    if(method==="Network.loadingFinished" && pending.delete(p.requestId)) {
      page.send("Network.getResponseBody",{requestId:p.requestId}).then(r=>{
        const text=r.base64Encoded?Buffer.from(r.body,"base64").toString():r.body;
        const data=JSON.parse(text.slice(text.indexOf("{"),text.lastIndexOf("}")+1)).data;
        if(Array.isArray(data?.datas))pages.set(+data.index,data);
      }).catch(()=>{});
    }
  };
  const seen=new Set(),ids=[];
  try{
    await page.navigate(manage);
    let total;
    for(let i=1;i<=25;i++){
      for(let j=0;j<60&&!pages.has(i);j++)await delay(200);
      const data=pages.get(i);
      if(!data || (await page.check()).url.href!==manage)throw incomplete();
      total??=+data.total;
      const size=+data.pageSize;
      if(!Number.isSafeInteger(total)||total<0||+data.total!==total||!Number.isSafeInteger(size)||size<1||
         seen.size!==(i-1)*size||data.datas.length!==Math.min(size,total-seen.size))throw incomplete();
      for(const row of data.datas){
        const id=String(row._id);
        if(!/^(?:[1-9]\d{0,23}|[0-9a-f]{24})$/.test(id)||seen.has(id)||!row.categoryId)throw incomplete();
        seen.add(id);
        if(String(row.categoryId)===cat)ids.push({id,modified:row.modifyDate});
      }
      const more=seen.size<total;
      const valid=await page.run(async (i,total,more,expected)=>{
        for(let j=0;j<30;j++){
          const tab=document.querySelector(".ant-tabs-tab-active")?.innerText.replace(/\s/g,"");
          const rows=[...document.querySelectorAll(".ant-table-row")].filter(e=>e.offsetHeight);
          if(tab==="草稿箱("+total+")" && rows.length===expected.length && rows.every((e,k)=>e.dataset.rowKey===expected[k])){
            if(!more)return true;
            if(Number(document.querySelector(".ant-pagination-item-active")?.innerText)!==i)return false;
            const next=document.querySelectorAll('.ant-pagination-next[aria-disabled="false"]');
            if(next.length!==1)return false;
            next[0].click();return true;
          }
          await new Promise(r=>setTimeout(r,100));
        }
        return false;
      },i,total,more,data.datas.map(r=>String(r._id)));
      if(!valid)throw incomplete();
      if(!more)return ids;
    }
    throw incomplete();
  } finally {page.onNetwork=null;}
}

const scanned=new Map();
async function checkIndex(page,cat,cargo,ids,binding) {
  if(!ids.length)return "";
  if(!cargo)throw incomplete();
  await page.navigate(root+"?catId="+cat+"&operator=new");
  const matches=[];
  for(const {id,modified} of ids){
    const key=JSON.stringify([binding,cat,id,modified]);
    const entry=binding && modified && scanned.get(key);
    const cached=entry && Date.now()-entry.at<300000;
    const state=cached?entry.cargo:await page.run(async (id,cat)=>{
      const res=await fetch("/popular/publish.htm?draftId="+id+"&operator=draft2offer",
        {credentials:"same-origin",redirect:"error",cache:"no-store",signal:AbortSignal.timeout(15000)});
      if(!res.ok)return res.status;
      const doc=new DOMParser().parseFromString(await res.text(),"text/html");
      const init=[...doc.scripts].find(s=>!s.src&&s.textContent.includes("window.context =")&&s.textContent.includes('"cbuSendAddress"'));
      const args=init?.textContent.match(/return c\}\)\((\{[\s\S]*\})\);?\s*$/);
      if(!args)return null;
      const r=JSON.parse("["+args[1]+"]")[1].result;
      const sys=r.global.systemParam;
      if(String(sys.draftId)!==id||String(sys.catId)!==cat||!r.data.catProp?.fields)return null;
      const code=r.data.catProp.fields.value?.["p-1398"];
      if(code!=null && typeof code!=="string")return null;
      return (code||"").trim();
    },id,cat);
    await page.check();
    if(state===429)throw appError("请稍后核对草稿箱。",429,"RATE_LIMIT");
    if(typeof state!=="string"||state.length>100)throw incomplete();
    if(binding && modified && !cached){
      if(scanned.size>=500)scanned.delete(scanned.keys().next().value);
      scanned.set(key,{at:Date.now(),cargo:state});
    }
    if(state===cargo)matches.push(id);
  }
  if(matches.length>1)throw incomplete();
  return matches[0]||"";
}
module.exports={draftIndex,checkIndex};
