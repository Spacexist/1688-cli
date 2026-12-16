const z = require("zod");
const { publishBatchSchema } = require("../../schemas/ali1688.schemas");
const shop_id = z.number().int().positive();
const cat_id = z.string().regex(/^[1-9]\d{0,19}$/);
const request_key = z.string().trim().min(1).max(120);
const field = z.string().regex(/^(?:title|unit|process|description|send_address|freight_template|album_name|gallery_image_urls|detail_image_urls|related_offers|attr\.[\p{L}\p{N}（）() _-]{1,60})$/u);
const short = z.string().trim().min(1).max(120);
const snapshot = z.strictObject({
  id:short, shop:short, cat_id, captured:short, modified:short,
  fields:z.record(field,z.string().trim().max(2000).refine(s => !/data:|blob:|https?:\/\/|[a-z0-9+/]{128}/i.test(s)))
    .refine(obj => Object.keys(obj).length <= 80 && Object.entries(obj).every(([k,v]) =>
      k === "description" || v.length <= (k.startsWith("attr.") ? 600 : 120))),
  required:z.array(field).max(80).optional()
});
const row = z.strictObject({
  task_id:short,final_digest:z.string().regex(/^[a-f0-9]{64}$/),
  decision:z.enum(["approved","returned"]),reason:z.string().trim().max(300).optional()
}).refine(r => r.decision !== "returned" || r.reason, "退回请填写原因");

const version = z.number().int().positive().nullable();
const templateText = z.string().trim().max(2000).refine(v=>!/data:|blob:|https?:\/\/|[a-z0-9+/]{128}/i.test(v));
const contentId = z.string().trim().min(1).max(60);
const freightId = z.string().regex(/^[1-9]\d{0,23}$/);
const moduleInput = z.discriminatedUnion("kind",[
  z.strictObject({kind:z.literal("product_freight"),shop_id,expected_version:z.number().int().positive(),
    product_platform_id:short,product_version:z.number().int().positive(),previous_id:freightId.nullable(),freight_id:freightId.nullable(),
    address_id:freightId.nullable().optional(),previous_address:freightId.nullable().optional(),
    freight_type:z.enum(["T","C","F"]).optional(),previous_type:z.enum(["T","C","F"]).optional()}),
  z.strictObject({kind:z.literal("category"),cat_id,expected_version:version,content_id:contentId,
    attributes:z.record(z.string().trim().min(1).max(60),templateText).refine(o=>Object.keys(o).length<=80 &&
      !Object.keys(o).some(k=>/货号|商家编码|库存|单价|价格|运费|地址|相册|图片|草稿/.test(k))),
    required:z.array(short).max(80).optional()}),
  z.strictObject({kind:z.literal("content"),content_id:contentId,expected_version:version,
    title_prefix:templateText.pipe(z.string().max(60)),description:templateText,
    axes:z.array(z.string().trim().min(1).max(40)).max(2),image_axis:z.number().int().min(0).max(1).optional(),
    require_white:z.boolean(),require_detail:z.boolean(),unit:z.string().trim().max(12).optional()}),
  z.strictObject({kind:z.literal("logistics"),shop_id,expected_version:version,
    freight_id:z.string().regex(/^[1-9]\d{0,23}$/),alias:z.string().trim().max(60),
    note:z.string().trim().max(160),enabled:z.boolean()})
]);
const actions = [
  ["listing_attributes","读取当前类目的共用属性定义和可选值","read",z.strictObject({cat_id,parent:short.optional()}),
    (s,i,t)=>s.listing.modules.attributes(i,t)],
  ["listing_modules","读取工作区共用模板和本店物流","read",z.union([
    z.strictObject({shop_id,cat_id:cat_id.optional(),content_id:contentId.optional()}),z.strictObject({archive:z.literal(true)})]),
    (s,i,t)=>s.listing.modules.get(i,t)],
  ["save_listing_module","保存共用类目、内容模板或本店运费设置","publish",moduleInput,
    (s,i,t)=>s.listing.modules.save(i,t)],
  ["sync_listing_modules","核验本店地址和运费，读取普通发品类目规则","publish",z.strictObject({shop_id,cat_id,parent:short.optional(),refresh_rules:z.boolean().optional()}),
    (s,i,t)=>s.listing.modules.sync(i,t)],
  ["listing_preview","预览单店上传字段","read",z.strictObject({shop_id,
    products:z.array(publishBatchSchema.shape.items.element.omit({shop_ids:true}).extend({
      version:z.number().int().positive()}).strict()).min(1).max(50)}),
    (s,input,t) => s.preparePublish({items:input.products.map(p => ({...p,shop_ids:[input.shop_id]}))},t,{production:true,detailed:true})],
  ["listing_templates","读取店铺类目模板及离线版本","read",z.strictObject({shop_id,cat_id}),
    (s,i,t) => s.listing.templates(i,t)],
  ["select_listing_template","选用离线模板或取消选用","publish",z.strictObject({shop_id,cat_id,request_key,
    expected_version:z.number().int().positive().nullable(),snapshot:snapshot.nullable()}),
    (s,i,t) => s.listing.select(i,t)],
  ["review_listing","逐款批准或退回已核验草稿","approve",z.strictObject({shop_id,request_key,rows:z.array(row).min(1).max(50)}),
    (s,i,t) => s.listing.review(i,t)],
  ["record_listing_receipt","补录原任务的人工商品号，等待卖家回查","publish",z.strictObject({
    shop_id,task_id:short,request_key,offer_id:z.string().regex(/^[1-9]\d{0,23}$/),final_digest:z.string().regex(/^[a-f0-9]{64}$/)
  }),(s,i,t) => s.listing.recordReceipt(i,t)],
  ["delivery_center","跨批次查询单店交付及导出 CSV","read",z.strictObject({shop_id,query:short.optional(),
    batch_id:short.optional(),status:short.optional(),from:z.iso.datetime().optional(),to:z.iso.datetime().optional(),
    csv:z.boolean().optional()}),(s,i,t) => s.listing.center(i,t)]
].map(([name,title,scope,schema,handle]) => ({name,title,scope:"ali1688:" + scope,schema,handle}));

function registerListing(registry, service) {
  for (const {name,title,scope,schema,handle} of actions) {
    registry.register({name:"ali1688." + name,module:"ali1688",title,
      description:title + "。仅限当前工作区与选定店铺，不提交平台。审批须有逐款授权，使用交付中心返回的任务号及字段摘要。",
      scope,feature:"allow_1688",risk:scope === "ali1688:read" ? "read" : "write",idempotent:true,inputSchema:schema,
      discoverySchema:ctx => ctx.hasScope("products:read") && ctx.hasScope("ali1688:read") && schema,
      handler:(input,ctx) => {
        ctx.assertScope("products:read");
        ctx.assertScope("ali1688:read");
        return handle(service,input,ctx.tenantId);
      }});
  }
}
module.exports = {actions,registerListing};
