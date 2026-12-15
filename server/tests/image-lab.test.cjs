const test = require("node:test");
const assert = require("node:assert/strict");
const {parseRecipe} = require("../../scripts/image-lab/collection.cjs");
const {pendingJobs} = require("../../scripts/image-lab/cli.cjs");

test("CLI validates SKU and scene mapping, including filenames, before any charge", () => {
  const plan = {
    series:"试样",platform_id:"lab-1",cargo_number:"X01",title:"首饰",description:"",keywords:"",
    styles:[{sku_id:"01",name:"花",size:"5cm",price:"1.00"}],
    scenes:["main","detail","sku"].map(kind=>({kind,name:kind,file:kind+".jpg"})),
    shots:[1,2,3].map(scene=>({sku:1,scene,photo:"flower.jpg",prompt:"换场景"}))
  };
  assert.equal(parseRecipe(plan).shots[0].frame,1);
  assert.throws(()=>parseRecipe({...plan,scenes:plan.scenes.map(row=>({...row,name:"同名"}))}));
  assert.throws(()=>parseRecipe({...plan,styles:[{...plan.styles[0],price:"12345678901"}]}));
  assert.throws(()=>parseRecipe({...plan,shots:[plan.shots[0],...plan.shots.slice(0,2)]}));
  assert.throws(()=>parseRecipe({...plan,shots:plan.shots.slice(0,2)}));
  plan.shots[1].photo="../flower.jpg";
  assert.throws(()=>parseRecipe(plan));
});

test("CLI keeps a total budget across restarts and never resubmits a known task", () => {
  const s={channel:true,product:{version:1},units:10,debits:{spent:10},balance:20,
    tasks:[1,2,3].map(id=>({id,request_body:{request_key:String(id),count:1,max_credits:10,version:1}}))};
  s.tasks[0].job={status:"succeeded"};
  assert.deepEqual(pendingJobs(s,30).map(t=>t.id),[2,3]);
  assert.throws(()=>pendingJobs(s,29));
  assert.throws(()=>pendingJobs(s,NaN));
  s.tasks[1].job={status:"unconfirmed"};
  assert.throws(()=>pendingJobs(s,30));
  s.tasks[1].job.status="failed";
  assert.deepEqual(pendingJobs(s,30).map(t=>t.id),[3]);
  s.tasks[2].job={status:"succeeded"};
  s.balance=0;
  assert.deepEqual(pendingJobs(s,30),[]);
});
