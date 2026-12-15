"use strict";
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const {once} = require("node:events");
const {config,storage,host,origin,port,secret,proof} = require("./runtime.cjs");
const {prepare}=require("./collection.cjs");
const {parameterDigest}=require("../../server/src/services/billable-operation");
const {createApp}=require("../../server/src/app");
const {runWithTenantContext}=require("../../server/src/db/tenant-context");
const {attachGracefulShutdown}=require("../../server/src/server-lifecycle");
const file = name=>path.join(storage,name);
const load = (name, fallback)=>fs.existsSync(file(name))?JSON.parse(fs.readFileSync(file(name),"utf8")):fallback;
const write=(name,data)=>fs.writeFileSync(file(name),JSON.stringify(data,null,2),{mode:0o600});
const assets = new Set(["index.html","lab.css","lab.js","assembly.css","assembly.js"]);
const mimes={".html":"text/html",".js":"text/javascript",".css":"text/css"};
async function boot(){
  const c=config();
  const app=createApp({config:c,ali1688ProcessManager:null});
  const l=app.locals;
  const {db,images,authService,products,imageProduction}=l;
  const username="starspace_lab";
  let user=db.prepare("SELECT id,tenant_id FROM users WHERE username=?").get(username);
  if(!user) ({user}=await authService.createUserWithTenantAsync({
    username,password:secret()+"Aa1!",tenantName:"本机制图与组装",planCode:"pro",initialCredits:90
  }));
  const tenant=user.tenant_id;
  let key=load("client.key",null);
  if(!key){
    key=authService.createApiToken(tenant,user.id,{name:"本机制图与组装",scopes:["account:read","canvas:read","canvas:run","canvas:write","products:read","products:write"]}).plaintext_key;
    write("client.key",key);
  }
  const bearer="Bearer "+key;
  const withUser=fn=>runWithTenantContext(authService.verifyBearerRequest(bearer,host),fn);
  // A desktop TUN proxy can return a synthetic DNS record for the original CDN.
  // Keep the normal host, TLS, address and size checks on the supplier download.
  const {downloadSupplierImage}=require("../../server/src/services/safe-image-download");
  images.forTenant(tenant).download=(url,options)=>downloadSupplierImage(url,{
    ...options,allowProxyFakeIp:process.argv.includes("--tuba-proxy") && new URL(url).origin==="https://img.tuba.ink"
  });
  const plan=await withUser(()=>prepare(l,process.argv[2]));
  const {identity,recipe}=plan;
  function state() {
    const product=products.getProductView(identity.platform,identity.platform_id);
    const {jobs,estimate,channel}=imageProduction.list(identity);
    const tasks=plan.tasks.map(t=>{
      const prior=imageProduction.repository.previous({key:parameterDigest(t.request_body.request_key),
        digest:parameterDigest({action:"generate",input:t.request_body})});
      const job=prior && jobs.find(j=>j.job_id===prior.job_id);
      return {...t,sourceUrl:images.resignValue(t.sourceUrl), referenceUrl:images.resignValue(t.referenceUrl),job:job||null};
    });
    const balance=db.prepare("SELECT credits_balance n FROM tenants WHERE id=?").get(tenant).n;
    const debits=db.prepare("SELECT COUNT(*) n, COALESCE(-SUM(delta),0) spent FROM credit_ledger WHERE tenant_id=? AND action_type='tuba_image' AND delta<0").get(tenant);
    const assembled=load("assembled.json",null);
    return {series:recipe.series,product:images.resignValue(product),tasks,originals:images.resignValue(plan.originals),
      units:estimate.unit_credits,balance,debits,channel:channel.configured && channel.supports_reference,
      layouts:images.resignValue(assembled?.layouts||[]),assembled:Boolean(assembled)};
  }
  const server=http.createServer(async (req,res)=>{
    const json=(data,status=200)=>{res.writeHead(status,{"Content-Type":"application/json; charset=utf-8"});res.end(JSON.stringify(data));};
    res.setHeader("Cache-Control","no-store");
    res.setHeader("X-Frame-Options","DENY");
    res.setHeader("Referrer-Policy","no-referrer");
    res.setHeader("Cross-Origin-Resource-Policy","same-origin");
    res.setHeader("Content-Security-Policy","default-src 'self'; img-src 'self' blob: data:; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'");
    try{
      if(req.headers.host!==host+":"+port || (req.headers.origin && req.headers.origin!==origin)) return res.writeHead(403).end();
      const cli=req.headers.authorization===bearer;
      const method=req.method, p=req.url.split("?")[0];
      const nonce=req.headers["x-lab-challenge"];
      if(method==="GET" && p==="/lab/ready" && /^[a-f0-9]{64}$/.test(nonce||"")) {
        return json({proof:proof(key,nonce)});
      }
      const asset=p==="/"?"index.html":p.slice(1);
      if(method==="GET" && assets.has(asset) && fs.existsSync(path.join(__dirname,asset))){
        res.setHeader("Content-Type",mimes[path.extname(asset)]+"; charset=utf-8");
        return res.end(fs.readFileSync(path.join(__dirname,asset)));
      }
      if(method==="GET" && (/^\/api\/v1\/cache\/image\/\d+\/ephemeral\/(result|input)-[a-f0-9]{64}$/.test(p)||p==="/api/v1/health")) return app(req,res);
      const ui=req.headers["x-lab"]==="1" && req.headers["sec-fetch-site"]==="same-origin" && (method==="GET"||req.headers.origin===origin);
      if(!cli&&!ui) return res.writeHead(403).end();
      if(method==="GET" && p==="/lab/state") return json({ok:true,data:withUser(state)});
      if(cli && method==="POST" && p==="/lab/stop"){
        if(withUser(state).tasks.some(t=>["queued","generating"].includes(t.job?.status))) return json({ok:false,error:{message:"制图未结束，请稍后停止。"}},409);
        json({ok:true,data:{stopped:true}});
        return setImmediate(()=>server.lifecycle.shutdown().then(()=>process.exit(0)));
      }
      if(cli && method==="POST" && p==="/lab/assemble"){
        const build=require("./finish.cjs");
        const result=await withUser(()=>build(l,state,storage,plan));
        return json({ok:true,data:result});
      }
      if(method==="POST" && ["/api/v1/cache/assets","/api/v1/canvas/products/save"].includes(p)){
        if(!cli && !load("assembled.json",null)) return json({ok:false,error:{message:"组装完成后再编辑。"}},409);
        req.headers.authorization=bearer;
        return app(req,res);
      }
      if(cli && method==="POST" && ["/api/v1/production/images/generate","/api/v1/production/images/resume-download"].includes(p)) return app(req,res);
      return res.writeHead(404).end();
    }catch(error){
      if(!res.headersSent) json({ok:false,error:{code:error.code||"LAB",message:String(error.message).slice(0,165)}},error.statusCode||500);
      else res.end();
    }
  });
  server.lifecycle=attachGracefulShutdown(server,app,{onShutdown:()=>process.exit(0)});
  await once(server.listen(port,host),"listening");
  console.log("StarSpace CLI ready",origin);
}
boot().catch(e=>{console.error(e.code||e.name,String(e.message).slice(0,150));process.exit(1);});
