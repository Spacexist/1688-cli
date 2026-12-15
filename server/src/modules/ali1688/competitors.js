const z = require("zod");
const { scrapeTemplateSchema, updateScrapeTemplateSchema, runBatchTemplatesSchema } = require("../../schemas/ali1688.schemas");

function registerCompetitors(registry, service) {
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
    description: "Track a 1688 shop URL. Optional interval_hours 1/6/12/24 requires a bound shop_id. Default 0 is manual. Does not publish.",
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
