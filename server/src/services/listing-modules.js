"use strict";

const {appError} = require("../kernel/errors");
const {shopBinding} = require("./ali1688-draft.service");
const {digest} = require("./listing-preview");
const {readListing} = require("./ali1688-listing-reader");
const {matchRecommendations,publicPicture}=require("./listing-recommendations");

const changed = () => appError("店铺、类目或运费规则已变化，请同步模板并重新预检。",409,"LISTING_MODULE_CHANGED");
const connection = shop => digest([shopBinding(shop),shop.cdp,shop.mcp_url,shop.login_status]);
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

  attributes({cat_id,parent},tenant) {
    const category=this.store.module(tenant,null,"category",cat_id);
    const base=this.store.module(tenant,null,"rules",cat_id);
    const linked=parent && base && this.store.module(tenant,null,"rules",digest([cat_id,base.signature,parent]));
    return {cat_id,category,rules:linked || base,needs_link:!!(parent && !linked &&
      base?.attributes.some(a=>a.id==="p-275934765"))};
  }

  async recommend(input,tenant) {
    const {shop_id,cat_id,parent,platform,platform_id,version,recommend}=input;
    const shop=this.seller.sellerShop(shop_id,tenant);
    this.seller._assertShopResumed(shop);
    if (!shopBinding(shop) || shop.login_status!=="online") throw unavailable();
    const product=this.seller._publishProduct(platform,platform_id,{version});
    if (String(product.cat_id)!==cat_id) throw changed();
    const picture=recommend && publicPicture(product.gallery_image_urls[0]);
    const base=this.store.module(tenant,null,"rules",cat_id);
    if (parent && !base) throw changed();
    const key=parent?digest([cat_id,base.signature,parent]):cat_id;
    const old=this.store.module(tenant,null,"rules",key);
    const result=await this.read(this.seller,shop,cat_id,null,{parent,picture});
    this.seller._assertPublishVersion(platform,platform_id,version);
    const current=this.seller.sellerShop(shop_id,tenant);
    this.seller._assertShopResumed(current);
    if (connection(current)!==connection(shop) ||
        base?.version!==this.store.module(tenant,null,"rules",cat_id)?.version) throw changed();
    const signature=digest(result.rules);
    if (old && old.signature!==signature) throw changed();
    if (!old) this.store.saveModule(tenant,null,"rules",key,{...result.rules,signature},null);
    const info=this.attributes({cat_id,parent},tenant);
    const original=Object.fromEntries(product.attributes_json.map(a=>[a.name??a.Name,a.value??a.Value]));
    return {...info,shop_id,version,platform_id,status:!recommend?"disabled":!picture?"awaiting_upload":
      result.failed?"unavailable":"ready",...matchRecommendations(result.recommendations,result.rules,
        {...info.category?.attributes,...Object.fromEntries(Object.entries(original).filter(([,v])=>v))})};
  }

  load(shop, cat, contentId) {
    const read=(kind,id)=>id ? this.store.module(shop.tenant_id,null,kind,id) : undefined;
    const category=read("category",cat);
    const id=contentId || category?.content_id || "default";
    return {category,content:read("content",id),content_id:id,rules:read("rules",cat),logistics:this.logistics(shop)};
  }

  get({shop_id,cat_id,content_id},tenant) {
    const shop=this.seller.sellerShop(shop_id,tenant);
    return {shop_id,cat_id,...this.load(shop,cat_id,content_id),content_ids:this.store.moduleNames(tenant)};
  }

  save(input,tenant) {
    const {kind,expected_version,...data}=input;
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
    const key=digest([connection(shop),input.cat_id,!!input.refresh_rules]);
    if (!this.pending.has(key)) this.pending.set(key,this.refresh(shop,input).finally(()=>this.pending.delete(key)));
    return this.pending.get(key);
  }

  async refresh(shop,{cat_id,refresh_rules}) {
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
    const next={address:remote.address,addresses:remote.addresses,freight:[...rows.values()],stale:false,
      checked_at:new Date().toISOString()};
    save(next);
    const signature=digest(remote.rules);
    if (!rules || refresh_rules && rules.signature!==signature) {
      const latest=this.store.module(tenant,null,"rules",cat_id);
      if (latest?.signature!==signature)
        this.store.saveModule(tenant,null,"rules",cat_id,{...remote.rules,signature},rules?.version ?? null);
      this.seller._publish({resource:"ali1688",action:"listing_module",ids:[cat_id]},null,tenant);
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
    if (!expected?.freight_id) return;
    const remote=await this.read(this.seller,shop,payload.cat_id,expected.freight_id);
    const row=remote.freight.find(f=>f.id===expected.freight_id);
    if (!row || row.rate_digest!==expected.rate_digest || remote.address!==expected.address ||
        digest(remote.rules)!==expected.rules_digest) throw changed();
    if (expected.parent) {
      const linked=await this.read(this.seller,shop,payload.cat_id,null,{parent:expected.parent});
      if (digest(linked.rules)!==expected.linked_digest) throw changed();
    }
  }
}
module.exports={ListingModules};
