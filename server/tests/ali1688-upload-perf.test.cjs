"use strict";

const {test}=require("node:test");
const assert=require("node:assert/strict");
const {createCanvas}=require("@napi-rs/canvas");
const {uploadImages}=require("../src/services/ali1688-private-images");
const {inspectImage}=require("../src/services/image-content");
const {NativeShopClient}=require("../src/services/ali1688-native.client");

function images(count,offset=0){
  const out={};
  for(let i=0;i<count;i++){
    const buffer=createCanvas(40+offset+i,48).toBuffer("image/png");
    out["img"+i]={Mime:"image/png",Data:buffer.toString("base64")};
  }
  return out;
}
const hash=file=>inspectImage(Buffer.from(file.Data,"base64")).sha256;
const cdn=id=>"https://cbu01.alicdn.com/img/ibank/"+id+".png";
const picker="https://picman.1688.com/album/picman/picker.htm";
const endpoint="https://picman.1688.com/album/ajax/image_upload_ajax.json";
const nothing=()=>{};

function fixture(t){
  const root=process.env.STORAGE_ROOT;
  delete process.env.STORAGE_ROOT;
  t.after(()=>{if(root!==undefined)process.env.STORAGE_ROOT=root;});
  const state={active:0,max:0,opened:0,started:[],closed:0,events:[],checks:0,delay:12};
  state.page={
    run:async()=>picker,
    async withUploadPage(action){
      state.max=Math.max(state.max,++state.active);
      state.opened++;
      const worker={
        async navigate(url){assert.equal(url,picker);},
        async check(){},
        async run(fn,file,album,id){
          if(!file)return true;
          assert.equal(album,"album");
          assert.equal(hash(file),id);
          this.id=id;
          const requestId="req-"+state.started.length;
          state.started.push(id);
          this.requestId=requestId;
          const onNetwork=this.onNetwork;
          onNetwork("Network.responseReceived",{requestId,response:{url:endpoint,status:200}});
          onNetwork("Network.loadingFinished",{requestId:"unrelated"});
          if(state.fail===id)onNetwork("Network.loadingFailed",{requestId});
          else setTimeout(()=>onNetwork("Network.loadingFinished",{requestId}),state.delay+(state.started.length%4)*4);
          return true;
        },
        async send(method,{requestId}){
          assert.equal(method,"Network.getResponseBody");
          assert.equal(requestId,this.requestId);
          return {body:JSON.stringify({result:"success",imgUrls:[cdn(this.id)]})};
        }
      };
      try{return await action(worker);}
      finally{state.active--;state.closed++;assert.ok(!worker.onNetwork);}
    }
  };
  state.run=(files,binding="shop",verify=()=>{state.checks++;})=>uploadImages(
    state.page,files,"album",binding,verify,(stage,meta)=>state.events.push({stage,...meta}));
  return state;
}

test("one shop shares four upload tabs, maps out-of-order replies by image and joins in-flight originals",async t=>{
  const x=fixture(t),a=images(7),b=images(5,20);
  const [first,second,shared]=await Promise.all([x.run(a),x.run(b),x.run({...a,alias:a.img1})]);
  assert.equal(x.max,4);
  assert.equal(x.started.length,12);
  assert.equal(x.checks,12);
  assert.equal(x.active,0);
  assert.equal(x.closed,x.opened);
  assert.deepEqual([first.count,second.count,shared.count],[7,5,0]);
  for(const [result,files] of [[first,a],[second,b],[shared,a]]){
    for(const [key,file] of Object.entries(files))assert.equal(result.mapped[key].url,cdn(hash(file)));
  }
  assert.deepEqual(shared.mapped.alias,first.mapped.img1);
  assert.equal(x.events.filter(e=>e.stage==="image_cached").length,8);
});

test("independent shop bindings have independent slots and upload receipts",async t=>{
  const x=fixture(t),files=images(4);
  await Promise.all([x.run(files,"A"),x.run(files,"B")]);
  assert.equal(x.max,8);
  assert.equal(x.started.length,8);
});

test("upload failure drains active tabs, fails followers, stops new work and releases reservations",async t=>{
  const x=fixture(t),files=images(9);
  x.fail=hash(files.img0);
  const outcomes=await Promise.allSettled([x.run(files),x.run(files)]);
  assert.ok(outcomes.every(r=>r.reason?.code==="PUBLISH_FORM_INVALID"));
  assert.ok(x.started.length<=4);
  assert.equal(x.active,0);
  x.fail="";
  const recovery=await x.run(files);
  assert.equal(recovery.count,9);
  assert.equal(x.active,0);
});

test("a stale binding or invalid white image cannot start an upload",async t=>{
  const x=fixture(t),files=images(7);
  await assert.rejects(x.run(files,"shop",()=>{throw Object.assign(Error(),{code:"LOGIN_REQUIRED"});}),{code:"LOGIN_REQUIRED"});
  assert.equal(x.started.length,0);
  assert.equal(x.active,0);
  await assert.rejects(uploadImages(x.page,files,"album","shop",nothing,nothing,"img6"),{code:"PUBLISH_FORM_INVALID"});
  assert.equal(x.started.length,0);
});

test("a task reuses a verified seller only with stable browser identity; a write forces a fresh seller check",async()=>{
  const shop={tenant_id:1,id:2,cdp:{port:1111},login_username:"shop-a"};
  const client=new NativeShopClient();
  let opens=0,username="shop-a",sessionValue="alpha";
  const page={
    async send(method){
      assert.equal(method,"Network.getCookies");
      return {cookies:sessionValue?[{name:"cookie2",value:sessionValue},{name:"unb",value:"mock"}]:[]};
    },
    async navigate(){opens++;},async run(){return username;},async check(){}
  };
  client.page=async(_shop,action)=>action(page);
  const guard=client.createPublishSession(shop);
  await client.checkLoginStatus(shop,guard);
  for(let n=0;n<7;n++)await client.verify(shop,username,guard,page);
  assert.equal(opens,1);
  sessionValue="rotated";
  await Promise.all(Array.from({length:4},()=>client.verify(shop,username,guard,page)));
  assert.equal(opens,2);
  await client.verify(shop,username,guard);
  assert.equal(opens,3);
  await assert.rejects(client.verify({...shop,id:3},username,guard,page),{code:"LOGIN_REQUIRED"});
  await assert.rejects(client.verify({...shop,tenant_id:4},username,guard,page),{code:"LOGIN_REQUIRED"});
  username="shop-b";
  sessionValue="changed";
  await assert.rejects(client.verify(shop,"shop-a",guard,page),{code:"LOGIN_REQUIRED"});
  username="shop-a";sessionValue="";
  const count=opens;
  await client.verify(shop,username,guard,page);
  await client.verify(shop,username,guard,page);
  assert.equal(opens,count+2);
});
