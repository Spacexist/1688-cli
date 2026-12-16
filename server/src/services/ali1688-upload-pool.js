"use strict";

// One pool per tenant/shop/account binding. Each worker retains its own picker
// while draining this task, and never reuses another task's page or credentials.
const pools=new Map();
const maxTabs=4;
function runUploadWorkers(binding,items,open,upload){
  if(!items.length)return Promise.resolve();
  const pool=pools.get(binding) || {active:0,queue:[]};
  pools.set(binding,pool);
  const done=Promise.withResolvers();
  const batch={items,open,upload,done,active:0,failed:false};
  pool.queue.push(batch);
  pump(binding,pool);
  return done.promise;
}

function pump(binding,pool){
  while(pool.active<maxTabs && pool.queue.length){
    const batch=pool.queue[0];
    if(batch.failed || !batch.items.length){
      pool.queue.shift();
      continue;
    }
    const first=batch.items.shift();
    pool.active++;
    batch.active++;
    run(batch,first).finally(()=>{
      pool.active--;
      batch.active--;
      if(!batch.active && (batch.failed || !batch.items.length)){
        if(batch.failed)batch.done.reject(batch.error);
        else batch.done.resolve();
      }
      pump(binding,pool);
    });
  }
  if(!pool.active)pools.delete(binding);
}

async function run(batch,first){
  const stop=error=>{
    if(!batch.failed){batch.failed=true;batch.error=error;}
  };
  try{
    await batch.open(async page=>{
      try{
        for(let item=first;item && !batch.failed;item=batch.items.shift()){
          await batch.upload(page,item,()=>batch.failed);
        }
      }catch(error){
        // Stop siblings before waiting for the failed tab to close.
        stop(error);
        throw error;
      }
    });
  }catch(error){
    stop(error);
  }
}
module.exports={runUploadWorkers};
