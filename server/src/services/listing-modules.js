"use strict";

const {appError} = require("../kernel/errors");
const {shopBinding} = require("./ali1688-draft.service");
const {digest} = require("./listing-preview");
const {readListing} = require("./ali1688-listing-reader");

const changed = () => appError("店铺、类目或运费规则已变化，请同步模板并重新预检。",409,"LISTING_MODULE_CHANGED");
const connection = shop => digest([shopBinding(shop),shop.cdp,shop.login_status]);
const unavailable = () => appError("未能核验默认发货地址和运费，请检查账号和普通发品类目后重新同步。",409,"LOGISTICS_UNVERIFIED");

class ListingModules {
  constructor(seller, store) {
    this.seller=seller;
    this.store=store;
    this.read=readListing;
    this.pending=new Map();
  }

  logistics(shop) {
    const binding=shopBinding(shop);
    return binding ? this.store.module(shop.tenant_id,shop.id,"logistics",binding) : undefined;
  }

  catalog(tenant) {
    return Object.fromEntries(this.store.categoryIds().map(category_id=>{
      const info=this.attributes({cat_id:category_id},tenant);
      return [category_id,{fields:this.choices({category_id},tenant,info),limit:info.rules?.maxCustomItems ?? 3}];
    }));
  }

  attributes({cat_id,parent},tenant) {
    const category=this.store.module(tenant,null,"category",cat_id);
    const base=this.store.module(tenant,null,"rules",cat_id);
    const linked=parent && base && this.store.module(tenant,null,"rules",digest([cat_id,base.signature,parent]));
    return {cat_id,category,rules:linked || base || this.store.categoryTemplate(cat_id),needs_link:!!(parent && !linked &&
      base?.attributes.some(a=>a.id==="p-275934765"))};
  }

  // Product reads expose only local options, never a shop session or a platform lookup.
  choices(product,tenant,info) {
    const parent=product.attributes_json?.find(a=>a.name==="流行元素分类")?.value;
    const {rules,category}=info || this.attributes({cat_id:String(product.category_id),parent},tenant);
    // Existing synced rules don't carry presentation hints. Keep their option lists and signatures intact.
    const preset=rules?.signature && this.store.categoryTemplate(product.category_id);
    const options=new Map();
    const style=product.attributes_json?.find(a=>a.name==="风格分类")?.value;
    const {styleGroups,withStyle}=require("./listing-style");
    const groups=styleGroups(preset || rules);
    for (const field of withStyle(rules,groups,style)?.attributes || []) {
      if (field.label==="包装重量") continue;
      const values=[...new Set(field.options.map(([,text])=>text).filter(Boolean))];
      const display=preset?.attributes.find(a=>a.id===field.id && a.label===field.label) || field;
      options.set(field.label,{name:field.label,values,required:!!field.required,custom:!!field.custom,
        ...(field.id==="p-18066441" && groups ? {styleGroups:groups.map(g=>({parents:g.parents,values:g.options.map(o=>o[1])}))}:{}),
        ...(display.recommended?{recommended:true}:{}),
        ...(display.uiType==="input" && !values.length?{uiType:"input",maxLength:display.maxLength}:{}),
        multiple:field.multiple===true,...(field.id.startsWith("p-275934765-")?{parent}:{})});
    }
    for (const [name,value] of Object.entries(category?.attributes || {})) {
      if (!value || name==="货号" || name==="包装重量") continue;
      const key=name==="工艺" && options.has("处理工艺")?"处理工艺":name;
      const row=options.get(key) || {name:key,values:[],custom:true};
      if (row.custom || row.values.includes(value)) row.values=[value,...row.values.filter(v=>v!==value)];
      options.set(key,row);
    }
    for (const name of category?.required || []) {
      if (name==="包装重量") continue;
      const key=name==="工艺" && options.has("处理工艺")?"处理工艺":name;
      const row=options.get(key) || {name:key,values:[],custom:true};
      row.required=true;
      options.set(key,row);
    }
    return [...options.values()].sort((a,b)=>Number(!!b.required)-Number(!!a.required));
  }

  load(shop, cat, contentId) {
    const read=(kind,id)=>id ? this.store.module(shop.tenant_id,null,kind,id) : undefined;
    const category=read("category",cat);
    const id=contentId || category?.content_id || "default";
    const rules=read("rules",cat);
    const preset=cat ? this.store.categoryTemplate(cat) : undefined;
    return {category,content:read("content",id),content_id:id,rules,preset,logistics:this.logistics(shop)};
  }

  get({shop_id,cat_id,content_id,archive},tenant) {
    if (archive) return {archive:this.store.logisticsArchive(tenant)};
    const shop=this.seller.sellerShop(shop_id,tenant);
    const shipping=this.store.productFreight(tenant,shop.id,shopBinding(shop));
    return {shop_id,cat_id,...this.load(shop,cat_id,content_id),content_ids:this.store.moduleNames(tenant),
      product_shipping:shipping,product_freight:Object.fromEntries(Object.entries(shipping).map(([key,row])=>[key,row.freight_id]))};
  }

  productChoice(shop,item) {
    const choice=item.listing_options?.[shop.id];
    if (item.product_platform!=="1688") return choice;
    const id=item.product_platform_id;
    const saved=this.store.productFreight(shop.tenant_id,shop.id,shopBinding(shop),id)["1688:"+id];
    if (!saved) return choice;
    const merged={...choice};
    if (saved.address_id && !merged.address_id) merged.address_id=saved.address_id;
    if (choice?.freight_id===undefined && !choice?.freight_type) {
      if (saved.freight_type==="F") merged.freight_type="F";
      else if (saved.freight_id) merged.freight_id=saved.freight_id;
    }
    return merged;
  }

  save(input,tenant) {
    const {kind,expected_version,...data}=input;
    if (kind==="product_freight") {
      const shop=this.seller.sellerShop(input.shop_id,tenant);
      const binding=shopBinding(shop);
      if (!binding) throw unavailable();
      return this.store.setProductFreight(tenant,shop.id,binding,input);
    }
    if (kind==="logistics") {
      const shop=this.seller.sellerShop(input.shop_id,tenant);
      const old=this.logistics(shop);
      const row=old?.freight?.find(f=>f.id===input.freight_id && !f.removed);
      if (!row) throw changed();
      Object.assign(row,{alias:input.alias,note:input.note,enabled:input.enabled});
      const {version,updated_at,...next}=old;
      return this.store.saveModule(tenant,shop.id,kind,shopBinding(shop),next,expected_version);
    }
    if (kind==="category" && data.content_id!=="default" && !this.store.module(tenant,null,"content",data.content_id))
      throw appError("请先保存引用的内容模板。",409,"CONTENT_REQUIRED");
    if (kind==="content" && (new Set(data.axes).size!==data.axes.length ||
        data.image_axis!=null && !data.axes[data.image_axis])) throw appError("请核对规格维度和规格图对应列。",400,"INVALID_AXES");
    const saved=this.store.saveModule(tenant,null,kind,kind==="category"?data.cat_id:data.content_id,data,expected_version);
    this.seller._publish({resource:"ali1688",action:"listing_module",ids:[data.cat_id || ""]},null,tenant);
    return saved;
  }

  sync(input,tenant) {
    const shop=this.seller.sellerShop(input.shop_id,tenant);
    if (!shopBinding(shop) || shop.login_status!=="online") throw unavailable();
    this.seller._assertShopResumed(shop);
    const key=digest([connection(shop),input.cat_id,input.parent,!!input.refresh_rules]);
    if (!this.pending.has(key)) {
      const start=Date.now();
      const trace=(stage,code)=>this.seller.flow?.(stage,{tenant_id:tenant,shop_id:shop.id,elapsed_ms:Date.now()-start,code});
      trace("template_sync");
      this.pending.set(key,this.refresh(shop,input).then(result=>{
        trace("template_synced");
        return result;
      },err=>{
        trace("template_failed",err.code);
        throw err;
      }).finally(()=>this.pending.delete(key)));
    }
    return this.pending.get(key);
  }

  async refresh(shop,{cat_id,refresh_rules,parent}) {
    const tenant=shop.tenant_id;
    const old=this.logistics(shop);
    const rules=this.store.module(tenant,null,"rules",cat_id);
    const save = data => this.store.saveModule(tenant,shop.id,"logistics",shopBinding(shop),data,old?.version ?? null);
    const assertSame = () => {
      const current=this.seller.sellerShop(shop.id,tenant);
      if (connection(current)!==connection(shop)) throw changed();
      this.seller._assertShopResumed(current);
    };
    let remote;
    try {
      remote=await this.read(this.seller,shop,cat_id);
    } catch (e) {
      assertSame();
      const {version,updated_at,...prior}=old || {freight:[]};
      if (!prior.stale) save({...prior,stale:true});
      if (["LOGIN_REQUIRED","VERIFICATION_REQUIRED","RATE_LIMIT"].includes(e.code)) throw e;
      throw unavailable();
    }
    assertSame();
    const rows=new Map((old?.freight || []).map(row=>[row.id,{...row,removed:true}]));
    for (const row of remote.freight) {
      const prior=rows.get(row.id);
      rows.set(row.id,{...row,alias:prior?.alias || "",note:prior?.note || "",enabled:prior?.enabled ?? true,removed:false});
    }
    const next={address:remote.address,addresses:remote.addresses,region:remote.region,locations:remote.locations,
      modes:remote.modes,freight:[...rows.values()],stale:false,
      checked_at:new Date().toISOString()};
    save(next);
    const signature=digest(remote.rules);
    if (!rules || refresh_rules && rules.signature!==signature) {
      const latest=this.store.module(tenant,null,"rules",cat_id);
      if (latest?.signature!==signature)
        this.store.saveModule(tenant,null,"rules",cat_id,{...remote.rules,signature},rules?.version ?? null);
      this.seller._publish({resource:"ali1688",action:"listing_module",ids:[cat_id]},null,tenant);
    }
    if (parent && (refresh_rules || !rules || signature===rules.signature)) {
      const key=digest([cat_id,signature,parent]);
      const prior=this.store.module(tenant,null,"rules",key);
      const linked=await this.read(this.seller,shop,cat_id,null,{parent});
      assertSame();
      const value=digest(linked.rules);
      if (prior?.signature!==value)
        this.store.saveModule(tenant,null,"rules",key,{...linked.rules,signature:value},prior?.version ?? null);
    }
    const result=this.get({shop_id:shop.id,cat_id},tenant);
    return {...result,rules_changed:result.rules.signature!==signature};
  }

  async afterLogin(shop) {
    const cat_id=this.seller.repository.production?.shopCategory(shop.id,shop.tenant_id);
    if (!cat_id) return "category_required";
    try {
      const result=await this.sync({shop_id:shop.id,cat_id},shop.tenant_id);
      return result.rules_changed?"rules_changed":"ready";
    } catch (error) {
      if (["LOGIN_REQUIRED","VERIFICATION_REQUIRED","RATE_LIMIT"].includes(error.code)) throw error;
      return "refresh_required";
    }
  }

  async verify(shop,payload) {
    const expected=payload.listing_modules;
    if (!expected?.freight_id && expected?.freight_type!=="F") return;
    const remote=await this.read(this.seller,shop,payload.cat_id,expected.freight_id);
    const row=remote.freight.find(f=>f.id===expected.freight_id);
    if ((expected.freight_type==="F" ? !remote.modes?.includes("F") : !row || row.rate_digest!==expected.rate_digest ||
          (row.mode || "T")!==(expected.freight_type || "T") || row.origin && row.origin!==expected.address) ||
        (payload.listing_choice?.address_id ? !remote.addresses.includes(expected.address) : remote.address!==expected.address) ||
        digest(remote.rules)!==expected.rules_digest) throw changed();
    if (expected.parent) {
      const linked=await this.read(this.seller,shop,payload.cat_id,null,{parent:expected.parent});
      if (digest(linked.rules)!==expected.linked_digest) throw changed();
    }
  }
}
module.exports={ListingModules};
