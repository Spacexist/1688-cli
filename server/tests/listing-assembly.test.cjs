"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {assemble}=require("../src/services/listing-assembly");
test("assembly puts white last, preserves commercial SKU rows, checks required fields and weight",()=>{
  const shop={tenant_id:1,id:2,login_username:"fixture",publish_config:{}};
  const p={sale_terms:{mode:"sku",custom:false,dispatch:[{end:"",code:"ssbxsfh"}]},title:"耳饰",listing_json:{},attributes_json:[{name:"材质",value:"银"}],
    gallery_image_urls:["main","white","third"],detail_image_urls:["a","b"],
    sku:[{sku_id:"a",SubSku1:"红",SubSku2:"银",sku_price:"10",sku_stock:0,sku_image_url:"red"},
      {sku_id:"b",SubSku1:"红",SubSku2:"金",sku_price:"12",sku_stock:2},
      {sku_id:"c",SubSku1:"蓝",SubSku2:"银",sku_price:"14",sku_stock:3}]};
  const modules={content_id:"c",category:{version:4,attributes:{材质:"铜"}},
    content:{version:2,require_white:true,axes:["颜色","纯度"],image_axis:0},
    rules:{title_limit:60,image_limit:3,axes:[{label:"颜色",image:true},{label:"纯度"}],
      attributes:[{label:"材质",id:"p-2",required:true,options:[["21","银"]]}]},
    logistics:{address:"2",freight:[{id:"3",weight:true,enabled:true,rate_digest:"one"}]}};
  const build=()=>assemble(p,shop,"333",null,modules,{freight_id:"3",white_index:1});
  assert.equal(build().blockers[0].code,"WEIGHT_REQUIRED");
  for (const row of p.sku) row.sku_weight=5;
  const {payload,blockers}=build();
  assert.deepEqual(blockers,[]);
  assert.deepEqual(payload.gallery_image_urls,["main","third","white"]);
  assert.deepEqual(payload.detail_image_urls,["a","b"]);
  assert.equal(payload.category_values["p-2"].text,"银");
  assert.equal(payload.sku.length,3);
  assert.deepEqual(payload.sku.map(row=>row.sku_price),["10","12","14"]);
  assert.deepEqual(payload.sale_terms,p.sale_terms);
  assert.equal(payload.sku[1].sku_image_url,"red");
  assert.equal(payload.sku[0].sku_stock,0);
  assert.equal(p.sku[1].sku_image_url,undefined);
  modules.rules.image_limit=2;
  assert.equal(build().blockers[0].code,"IMAGE_LIMIT");
});

test("legacy terms cannot override SKU prices or pass assembly without freight modules",()=>{
  const shop={tenant_id:1,id:2,publish_config:{}};
  const slot={end:"",code:"ssbxsfh"};
  const legacy={mode:"quantity",custom:false,prices:[{from:"10",price:"1"}],dispatch:[slot]};
  for (const sale_terms of [undefined,legacy,{mode:"sku",custom:false,dispatch:[slot,slot]}]) {
    const product={sale_terms,min_order:3,attributes_json:[],listing_json:{},sku:[{sku_price:"10"},{sku_price:"12"}]};
    const {payload,blockers}=assemble(product,shop,"333",null,{});
    assert.deepEqual(blockers.map(x=>x.code),["TRADE_INVALID"]);
    assert.deepEqual(payload.sku.map(row=>row.sku_price),["10","12"]);
    assert.equal(payload.min_order,3);
  }
});
