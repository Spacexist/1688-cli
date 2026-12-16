"use strict";
const {appError}=require("../kernel/errors");
const {inspectImage}=require("./image-content");
const fail=()=>appError("请检查店铺图片管家、不公开相册容量及图片上传结果。",409,"PUBLISH_FORM_INVALID");
const fs=require("node:fs"),path=require("node:path"),{createHash}=require("node:crypto");
function cacheFile(binding,album,sha) {
  if(!process.env.STORAGE_ROOT)return null;
  const key=createHash("sha256").update(JSON.stringify([binding,album,sha])).digest("hex");
  return path.resolve(process.env.STORAGE_ROOT,"runtime","offer-images",key);
}

const {runUploadWorkers}=require("./ali1688-upload-pool");

async function pickerUrl(page) {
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
  if(!picker || new URL(picker).origin!=="https://picman.1688.com" ||
     new URL(picker).pathname!=="/album/picman/picker.htm")throw fail();
  return picker;
}

async function openPicker(page,picker) {
  await page.navigate(picker);
  const selected=await page.run(async()=>{
    let clicked=false;
    for(let i=0;i<75;i++){
      if(!clicked){
        const el=[...document.querySelectorAll("li,a,button,span,div")].find(e=>!e.children.length&&e.innerText?.trim()==="我的电脑");
        if(el){el.click();clicked=true;}
      }
      if(clicked && document.querySelector(".uploader input[type=file]") &&
          [...document.querySelectorAll("select")].some(s=>s.offsetHeight && s.options.length))return true;
      await new Promise(r=>setTimeout(r,120));
    }
    return false;
  });
  await page.check();
  if(!selected)throw fail();
}

async function upload(page,file,album,sha) {
  let id,invalid=false,timer;
  const done=Promise.withResolvers();
  page.onBlocked=()=>done.resolve(false);
  page.onNetwork=(method,p)=>{
    if(method==="Network.responseReceived" &&
        p.response.url.split("?")[0]==="https://picman.1688.com/album/ajax/image_upload_ajax.json"){
      if(id || p.response.status!==200 || p.response.fromDiskCache || p.response.fromServiceWorker){
        invalid=true;done.resolve(false);
      }else id=p.requestId;
    }
    if(id && id===p.requestId){
      if(method==="Network.loadingFinished")done.resolve(true);
      if(method==="Network.loadingFailed")done.resolve(false);
    }
  };
  try{
    const selected=await page.run(async(file,album,sha)=>{
      const selects=[...document.querySelectorAll("select")].filter(e=>e.offsetHeight);
      if(selects.length!==1)return false;
      const s=selects[0];
      const ops=[...s.options].filter(o=>o.parentNode.label==="不公开" && o.title===album && !o.disabled && !o.innerText.includes("已满"));
      if(ops.length!==1)return false;
      if(s.selectedOptions[0]!==ops[0]){
        s.value=ops[0].value;
        s.dispatchEvent(new Event("change",{bubbles:true}));
        await new Promise(r=>setTimeout(r,400));
      }
      if(!s.isConnected || s.selectedOptions[0]!==ops[0] || document.querySelector("input[type=checkbox]:checked"))return false;
      const field=document.querySelector(".uploader input[type=file]");
      if(!field || field.disabled)return false;
      const dt=new DataTransfer();
      const bytes=Uint8Array.from(atob(file.Data),c=>c.charCodeAt(0));
      dt.items.add(new File([bytes],sha.slice(0,20)+(file.Mime==="image/png"?".png":".jpg"),{type:file.Mime}));
      field.files=dt.files;field.dispatchEvent(new Event("change",{bubbles:true}));
      return true;
    },file,album,sha);
    if(!selected)throw fail();
    timer=setTimeout(()=>done.resolve(false),25000);
    const ok=await done.promise;
    await page.check();
    if(!ok || invalid)throw fail();
    const r=await page.send("Network.getResponseBody",{requestId:id});
    const data=JSON.parse(r.base64Encoded?Buffer.from(r.body,"base64").toString():r.body);
    if(invalid || data.result!=="success"||data.imgUrls?.length!==1)throw fail();
    const u=new URL(data.imgUrls[0],"https://picman.1688.com");
    if(!validUrl(u.href))throw fail();
    return u.href;
  }finally{clearTimeout(timer);page.onNetwork=null;page.onBlocked=null;}
}

const pendingUploads=new Map();
const validUrl=url=>/^https:\/\/cbu\d+\.alicdn\.com\/[A-Za-z0-9/_.!-]+$/.test(url);

function planImages(images,album,binding,white){
  return Object.entries(images).map(([key,file])=>{
    const {width,height,sha256,bytes}=inspectImage(Buffer.from(file.Data,"base64"));
    if(bytes>5*1024*1024 || !["image/png","image/jpeg"].includes(file.Mime))throw fail();
    if(key===white && (bytes>=5*1024*1024 || width!==height || width<800))
      throw appError("白底图需为正方形，边长至少 800 像素且小于 5 MB。",409,"PUBLISH_FORM_INVALID");
    const path=cacheFile(binding,album,sha256);
    const saved=path && fs.existsSync(path) && fs.readFileSync(path,"utf8");
    return {key,file,width,height,sha256,path,url:validUrl(saved)?saved:null,
      identity:JSON.stringify([binding,album,sha256])};
  });
}

async function uploadImages(page,images,album,binding,verify,log,white){
  if(!album||!binding)throw fail();
  const mapped={},plan=planImages(images,album,binding,white);
  const total=plan.length,owned=[],start=Date.now();
  let count=0,cached=0,started=0;
  log("image_plan",{total});

  // Reserve all misses before awaiting anything. Followers wait outside the pool,
  // so two products sharing the same photos never block one another's workers.
  const results=Promise.allSettled(plan.map(async item=>{
    const {key,width,height,identity}=item;
    let url=item.url,hit=true;
    if(!url){
      let pending=pendingUploads.get(identity);
      if(!pending){
        item.done=Promise.withResolvers();
        pending=item.done.promise;
        pendingUploads.set(identity,pending);
        owned.push(item);
        hit=false;
      }
      url=await pending;
    }
    if(hit)cached++;else count++;
    log(hit?"image_cached":"image_uploaded",{total,cached,uploaded:count,item_ms:Date.now()-(item.start||start)});
    mapped[key]={url,imageWidth:width,imageHeight:height,scale:1};
  }));
  try{
    if(owned.length){
      const picker=await pickerUrl(page);
      await runUploadWorkers(binding,owned.slice(),action=>page.withUploadPage(async worker=>{
        await openPicker(worker,picker);
        return action(worker);
      }),async(worker,item,stopped)=>{
        item.start=Date.now();
        await verify(worker);
        if(stopped())return;
        log("image_upload",{count:++started});
        const url=await upload(worker,item.file,album,item.sha256);
        if(item.path){
          fs.mkdirSync(path.dirname(item.path),{recursive:true});
          fs.writeFileSync(item.path,url,{mode:0o600});
        }
        item.done.resolve(url);
      });
    }
    const failed=(await results).find(r=>r.status==="rejected");
    if(failed)throw failed.reason;
    return {mapped,count};
  }catch(error){
    for(const item of owned)item.done.reject(error);
    throw error;
  }finally{
    for(const item of owned)pendingUploads.delete(item.identity);
  }
}
module.exports={uploadImages,cacheFile};
