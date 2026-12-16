"use strict";
const {setTimeout:delay}=require("node:timers/promises");
const {appError}=require("../kernel/errors");
const {inspectImage}=require("./image-content");
const fail=()=>appError("请检查店铺图片管家、不公开相册容量及图片上传结果。",409,"PUBLISH_FORM_INVALID");
const fs=require("node:fs"),path=require("node:path"),{createHash}=require("node:crypto");
function cacheFile(binding,album,sha) {
  if(!process.env.STORAGE_ROOT)return null;
  const key=createHash("sha256").update(JSON.stringify([binding,album,sha])).digest("hex");
  return path.resolve(process.env.STORAGE_ROOT,"runtime","offer-images",key);
}

async function openPicker(page) {
  const picker=await page.run(async()=>{
    const first=document.querySelector(".picture-sort-item .picture-hover-wrap .picture-cover-content");
    if(!first)return null;
    first.click();
    for(let i=0;i<50;i++){
      const frame=document.querySelector("iframe.picker-frame");
      if(frame?.src?.startsWith("https://picman.1688.com/album/picman/picker.htm"))return frame.src;
      await new Promise(r=>setTimeout(r,150));
    }
  });
  if(!picker||new URL(picker).pathname!=="/album/picman/picker.htm")throw fail();
  await page.navigate(picker);
  const selected=await page.run(async()=>{
    for(let i=0;i<50;i++){
      const el=[...document.querySelectorAll("li,a,button,span,div")].find(e=>!e.children.length&&e.innerText?.trim()==="我的电脑");
      if(el){el.click();return true;}
      await new Promise(r=>setTimeout(r,150));
    }
  });
  if(!selected)throw fail();
  await delay(1100);
  await page.check();
}

async function upload(page, file, album, sha) {
  let id,done=false;
  page.onNetwork=(method,p)=>{
    if(method==="Network.responseReceived" && p.response.url.split("?")[0]==="https://picman.1688.com/album/ajax/image_upload_ajax.json" && p.response.status===200)id=p.requestId;
    if(method==="Network.loadingFinished" && id && id===p.requestId)done=true;
  };
  try{
    const selected=await page.run(async(file,album,sha)=>{
      const selects=[...document.querySelectorAll("select")].filter(e=>e.offsetHeight);
      if(selects.length!==1)return false;
      const s=selects[0];
      const ops=[...s.options].filter(o=>o.parentNode.label==="不公开" && o.title===album && !o.disabled && !o.innerText.includes("已满"));
      if(ops.length!==1)return false;
      s.value=ops[0].value;
      s.dispatchEvent(new Event("change",{bubbles:true}));
      await new Promise(r=>setTimeout(r,400));
      if(s.selectedOptions[0]!==ops[0] || document.querySelector("input[type=checkbox]:checked"))return false;
      const field=document.querySelector(".uploader input[type=file]");
      if(!field)return false;
      const dt=new DataTransfer();
      const bytes=Uint8Array.from(atob(file.Data),c=>c.charCodeAt(0));
      dt.items.add(new File([bytes],sha.slice(0,20)+(file.Mime==="image/png"?".png":".jpg"),{type:file.Mime}));
      field.files=dt.files;field.dispatchEvent(new Event("change",{bubbles:true}));
      return true;
    },file,album,sha);
    if(!selected)throw fail();
    for(let i=0;i<100&&!done;i++)await delay(250);
    await page.check();
    if(!done)throw fail();
    const r=await page.send("Network.getResponseBody",{requestId:id});
    const data=JSON.parse(r.base64Encoded?Buffer.from(r.body,"base64").toString():r.body);
    if(data.result!=="success"||data.imgUrls?.length!==1)throw fail();
    const u=new URL(data.imgUrls[0],"https://picman.1688.com");
    if(!/^https:\/\/cbu\d+\.alicdn\.com\/[A-Za-z0-9/_.!-]+$/.test(u.href))throw fail();
    return u.href;
  }finally{page.onNetwork=null;}
}

// Sharing is limited to identical files in the same account and private album.
const pendingUploads=new Map();
async function uploadImages(page,images,album,binding,verify,log,white){
  if(!album||!binding)throw fail();
  const mapped={};
  let count=0,cached=0;
  const total=Object.keys(images).length;
  log("image_plan",{total});
  for(const [key,file] of Object.entries(images)){
    const start=Date.now();
    const {width,height,sha256,bytes}=inspectImage(Buffer.from(file.Data,"base64"));
    if(bytes>5*1024*1024 || !["image/png","image/jpeg"].includes(file.Mime))throw fail();
    if(key===white && (bytes>=5*1024*1024 || width!==height || width<800))
      throw appError("白底图需为正方形，边长至少 800 像素且小于 5 MB。",409,"PUBLISH_FORM_INVALID");
    const filePath=cacheFile(binding,album,sha256);
    let url;
    if(filePath && fs.existsSync(filePath)){
      const saved=fs.readFileSync(filePath,"utf8");
      if(/^https:\/\/cbu\d+\.alicdn\.com\/[A-Za-z0-9/_.!-]+$/.test(saved))url=saved;
    }
    const keyOfUpload=JSON.stringify([binding,album,sha256]);
    const pending=pendingUploads.get(keyOfUpload);
    if(!url && pending)url=await pending;
    const hit=Boolean(url);
    if(!hit){
      const work=(async()=>{
        if(!count)await openPicker(page);
        await verify();
        log("image_upload",{count:count+1});
        const uploaded=await upload(page,file,album,sha256);
        if(filePath){
          fs.mkdirSync(path.dirname(filePath),{recursive:true});
          fs.writeFileSync(filePath,uploaded,{mode:0o600});
        }
        return uploaded;
      })();
      pendingUploads.set(keyOfUpload,work);
      try{url=await work;count++;}
      finally{pendingUploads.delete(keyOfUpload);}
    }else cached++;
    log(hit?"image_cached":"image_uploaded",{total,cached,uploaded:count,item_ms:Date.now()-start});
    mapped[key]={url,imageWidth:width,imageHeight:height,scale:1};
  }
  return {mapped,count};
}
module.exports={uploadImages,cacheFile};
