const z = require("zod");
const { scrapeTemplateSchema, updateScrapeTemplateSchema, runBatchTemplatesSchema } = require("../../schemas/ali1688.schemas");

function registerCompetitors(registry, service) {
  registry.register({
    name:"ali1688.new_arrivals",module:"ali1688",title:"查看全站共享的竞对新品与选款雷达",
    description:"读取共享竞对新品，包含多店撞款共振聚类、价格/销量/换主图动态脉冲，以及按当前工作区隔离比对的本店缺口与同款预警。支持 signal=all|resonance|pulse|gap|threat|owned。",
    scope:"account:read",risk:"read",idempotent:true,
    inputSchema:require("../../schemas/ali1688.schemas").arrivalsQuery,
    handler:(query, ctx)=>service.listNewArrivals(query, ctx.tenantId)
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
    description: "添加竞对关注。company_url 支持店铺上新页（https://xxx.1688.com/page/newofferlist.htm）或单品详情页（https://detail.1688.com/offer/<id>.html，采集时自动定位所属店铺）。翻页数 max_pages 由后端控制且默认 1（仅抓第 1 页拿今天最新上新，常规调用无需传 max_pages）。轻量“新品发布”模式请设 share_new=true（仅抓 listing/price/image，不抓详情页不入池）；如需回查近 3~365 天历史可设 share_new=false 并按需调大 max_pages，再用 ali1688_get_company_products(days=3) 查询。",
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
    description: "Start asynchronous checks for tracked template IDs. Default per-shop policy sets competitors.concurrency=1, so when scanning multiple templates on one shop either call one template_id at a time (waiting for completion) or raise concurrency via ali1688_ops_policy. Poll ali1688_list_scrape_jobs, then read ali1688_new_arrivals or ali1688_get_company_products.",
    inputSchema: runBatchTemplatesSchema.strict(),
    handler: (input, ctx) => service.runScrapeTemplatesBatch({ ...input, template_ids: [...new Set(input.template_ids)] }, ctx.tenantId, ctx.requestId)
  });
}

module.exports = { registerCompetitors };
