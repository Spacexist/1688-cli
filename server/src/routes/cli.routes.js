"use strict";
const express = require("express");
const { createExecutionContext } = require("../kernel/execution-context");
const { CommandPolicy } = require("../kernel/command-policy");
const { appError } = require("../kernel/errors");

function createCliRouter({capabilityRegistry:registry,authService,authMiddleware:auth}) {
  const router=express.Router();
  const policy=new CommandPolicy({authService});
  router.use(auth.requireAuth, auth.requireActiveSubscription, auth.requireScope("cli:invoke"));
  const context=req=>createExecutionContext(req.auth,{
    actorType:req.auth.apiTokenId?"cli":"session", requestId:req.requestId,
    idempotencyKey:req.get("Idempotency-Key") || "", clientIp:req.clientIp || req.ip || ""
  });
  router.get("/commands",(req,res)=>{
    const {capabilities}=registry.toManifest(context(req));
    res.json({ok:true,data:{capabilities},error:null,meta:{request_id:req.requestId}});
  });
  router.post("/commands/:name",async(req,res)=>{
    const command=registry.get(req.params.name);
    if (!command) throw appError("未知命令。",404,"UNKNOWN_COMMAND");
    const data=await policy.executeCapability(registry,command,req.body,context(req));
    res.json({ok:true,data,error:null,meta:{request_id:req.requestId}});
  });
  return router;
}
module.exports={createCliRouter};
