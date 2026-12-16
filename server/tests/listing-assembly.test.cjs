"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {assemble}=require("../src/services/listing-assembly");
const {matchRecommendations,publicPicture}=require("../src/services/listing-recommendations");

test("only uniquely matched, non-factual, blank suggestions are eligible",()=>{
  const attr=(fid,label,options)=>({fid,id:"p-"+fid,label,options});
  const rules={attributes:[attr("1","风格分类",[["10","简约"]]),attr("2","材质",[["22","银"]]),
    {...attr("3","造型",[["30","星"],["31","月"]]),multiple:true}]};
  const data={cpv:[{fid:1,name:"风格分类",vids:[10],values:["简约"]},{fid:2,name:"材质",vids:[22],values:["银"]},
    {fid:3,name:"造型",vids:[30],values:["星","月"]}]};
  const hints=matchRecommendations(data,rules);
  assert.deepEqual(hints.suggestions.map(s=>s.eligible),[true,false,false]);
  assert.equal(matchRecommendations(data,rules,{"风格分类":"甜美"}).suggestions[0].eligible,false);
  data.cpv[0].vids=[11];
  assert.equal(matchRecommendations(data,rules).suggestions[0].valid,false);
  assert.deepEqual(matchRecommendations({hotWords:["风格"]},rules),{titles:[],suggestions:[],hot_words:["风格"]});
  assert.equal(publicPicture("/api/v1/cache/image/1/file"),"");
  assert.equal(publicPicture("https://img.alicdn.com/x.png?token=secret"),"");
});

test("assembly puts white last, preserves commercial SKU rows, checks required fields and weight",()=>{
  const shop={tenant_id:1,id:2,login_username:"fixture",publish_config:{}};
  const p={title:"耳饰",listing_json:{},attributes_json:[{name:"材质",value:"银"}],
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
  p.packed_weight_g=5;
  const {payload,blockers}=build();
  assert.deepEqual(blockers,[]);
  assert.deepEqual(payload.gallery_image_urls,["main","third","white"]);
  assert.deepEqual(payload.detail_image_urls,["a","b"]);
  assert.equal(payload.category_values["p-2"].text,"银");
  assert.equal(payload.sku.length,3);
  assert.equal(payload.sku[1].sku_image_url,"red");
  assert.equal(payload.sku[0].sku_stock,0);
  assert.equal(p.sku[1].sku_image_url,undefined);
  modules.rules.image_limit=2;
  assert.equal(build().blockers[0].code,"IMAGE_LIMIT");
});
