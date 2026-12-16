const z = require("zod");
const { scrapeTemplateSchema, updateScrapeTemplateSchema, runBatchTemplatesSchema } = require("../../schemas/ali1688.schemas");

function registerCompetitors(registry, service) {
  registry.register({
    name:"ali1688.new_arrivals",module:"ali1688",title:"查看全站共享的竞对新品",
    description:"仅读取服务器已保存的公开商品。支持今天、昨天、两天、历史、店铺域名和关键词，每页 30 款。",
    scope:"account:read",risk:"read",idempotent:true,
    inputSchema:require("../../schemas/ali1688.schemas").arrivalsQuery,
    handler:query=>service.feed.list(query)
  });
  const write = { module: "ali1688", feature: "allow_1688", scope: "ali1688:scrape", risk: "write", idempotent: false };
  const id = z.number().int().positive();
  registry.register({
    ...write, name: "ali1688.list_competitors", title: "查看关注的竞对",
    description: "List tracked competitor templates including their IDs, collection settings, schedule and last run.",
    scope: "ali1688:read", risk: "read", idempotent: true,
    inputSchema: z.strictObject({}),
    handler: (_, ctx) => ({ competitors: service.listScrapeTemplates(ctx.tenantId) })
  });
  registry.register({
    ...write, name: "ali1688.add_competitor", title: "添加竞对",
    description: "share_new=true 按北京时间采集今天和昨天上新的公开商品，默认每小时检查，需指定 shop_id。interval_hours=0 关闭定时。仅公开商品信息供全站用户查看。",
    inputSchema: scrapeTemplateSchema.strict(),
    handler: (input, ctx) => ({ competitor: service.createScrapeTemplate(input, ctx.tenantId) })
  });
  registry.register({
    ...write, name: "ali1688.update_competitor", title: "编辑竞对",
    description: "Change specified fields of a tracked competitor. Set interval_hours=0 to stop scheduled checks.",
    inputSchema: z.strictObject({ id, patch: updateScrapeTemplateSchema.strict().refine(p => Object.keys(p).length > 0) }),
    handler: ({ id, patch }, ctx) => ({ competitor: service.updateScrapeTemplate(id, patch, ctx.tenantId) })
  });
  registry.register({
    ...write, name: "ali1688.remove_competitor", title: "取消关注竞对",
    description: "Stop tracking one competitor by template ID. Keeps all collected products and historical snapshots.",
    inputSchema: z.strictObject({ id }),
    handler: ({ id }, ctx) => ({ id, removed: service.deleteScrapeTemplate(id, ctx.tenantId), history_kept: true })
  });
  registry.register({
    ...write, name: "ali1688.check_competitors", title: "检查竞对上新",
    description: "Start asynchronous checks for 1–20 tracked template IDs. Read jobs and then get_company_products using the returned company_id.",
    inputSchema: runBatchTemplatesSchema.strict(),
    handler: (input, ctx) => service.runScrapeTemplatesBatch({ ...input, template_ids: [...new Set(input.template_ids)] }, ctx.tenantId, ctx.requestId)
  });
}

module.exports = { registerCompetitors };
