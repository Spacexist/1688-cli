const { registerShopTools, mountShopRoutes } = require("./shop-operations");
const z = require("zod");
const { sellerQuerySchema, offerIdSchema, batchIdSchema, shopPollingSchema, autoFillAttributesSchema } = require("../../schemas/ali1688.schemas");
const { registerOperations } = require("./operations");
const { createAli1688Router } = require("../../routes/ali1688.routes");
const { registerCompetitors } = require("./competitors");
const { competitorQuerySchema } = require("../../schemas/ali1688.schemas");

/** 1688 Multi-Shop Matrix, Company Scraping, Publishing & Business Advisor Traffic module manifest. */
function createAli1688Module({ ali1688Service, ali1688Controller, ali1688ProcessManager, authMiddleware }) {
  return {
    id: "ali1688",
    version: "1.0.0",
    description: "1688 multi-shop matrix bindings, peer company scraping, multi-shop publishing & traffic analytics.",

    mountHttp(app) {
      mountShopRoutes(app, authMiddleware, ali1688Service);
      app.use("/api/v1", createAli1688Router({
        controller: ali1688Controller,
        authMiddleware
      }));
    },

    registerCapabilities(registry) {
      registerShopTools(registry, ali1688Service);
      registerCompetitors(registry, ali1688Service);
      require("./listing").registerListing(registry, ali1688Service);
      registry.register({
        name: "ali1688.list_shops",
        module: "ali1688",
        title: "List 1688 Bound Shops",
        description: "List all 1688 shops configured for the current tenant (credentials redacted).",
        scope: "ali1688:read",
        risk: "read",
        idempotent: true,
        inputSchema: z.object({}).strict(),
        handler: async (_input, ctx) => ({ shops: ali1688Service.listShops(ctx.tenantId) })
      });

      registry.register({
        name: "ali1688.get_shop_status",
        module: "ali1688",
        title: "Check 1688 Shop Login Status",
        description: "Query live login session health of one bound 1688 shop via the shop's local Chrome session.",
        scope: "ali1688:read",
        risk: "read",
        idempotent: true,
        inputSchema: z.object({
          shop_id: z.number().int().positive()
        }),
        handler: async (input, ctx) => ali1688Service.checkShopStatus(input.shop_id, ctx.tenantId, ctx.requestId)
      });

      registry.register({
        name: "ali1688.list_companies",
        module: "ali1688",
        title: "List Scraped 1688 Companies",
        description: "List peer 1688 supplier/company profiles already scraped into the current tenant workspace.",
        scope: "ali1688:read",
        risk: "read",
        idempotent: true,
        inputSchema: z.object({}).strict(),
        handler: async (_input, ctx) => ({ companies: ali1688Service.listCompanies(ctx.tenantId) })
      });

      registry.register({
        name: "ali1688.get_company_products",
        module: "ali1688",
        title: "Get Scraped Products of 1688 Company",
        description: "Read the latest snapshot, or view=history across runs. Use days=1/7/30 or any 1–365 for recent published items including today in Beijing. view=new compares the last scan with all older scans. Missing dates excluded from days.",
        scope: "ali1688:read",
        feature: "allow_1688",
        risk: "read",
        idempotent: true,
        inputSchema: competitorQuerySchema.extend({ company_id: z.number().int().positive() }).strict(),
        handler: async ({ company_id, ...query }, ctx) => ali1688Service.getCompanyWithProducts(company_id, ctx.tenantId, query)
      });

      registry.register({
        name: "ali1688.scrape_company",
        module: "ali1688",
        title: "Start 1688 Company Scrape Job",
        description: "Trigger an asynchronous scrape job against a 1688 company/shop URL using a bound shop.",
        scope: "ali1688:scrape",
        feature: "allow_1688",
        featureMessage: "当前套餐暂未开放 1688 店铺功能。",
        risk: "write",
        idempotent: false,
        inputSchema: z.object({
          shop_id: z.number().int().positive(),
          company_url: z.string().url().max(2048),
          limit: z.number().int().min(1).max(100).optional(),
          include_detail: z.boolean().optional(),
          import_to_products: z.boolean().optional()
        }),
        handler: async (input, ctx) => ali1688Service.startCompanyScrape({
          shop_id: input.shop_id, company_url: input.company_url, max_products: input.limit,
          include_details: input.include_detail, ingest_to_pool: input.import_to_products
        }, ctx.tenantId, ctx.requestId)
      });

      registry.register({
        name: "ali1688.list_scrape_jobs",
        module: "ali1688",
        title: "List 1688 Scrape Jobs",
        description: "Inspect recent asynchronous 1688 company scrape jobs and their progress.",
        scope: "ali1688:read",
        risk: "read",
        idempotent: true,
        inputSchema: z.object({
          limit: z.number().int().min(1).max(100).optional()
        }),
        handler: async (input, ctx) => ({ jobs: ali1688Service.listScrapeJobs(input.limit, ctx.tenantId) })
      });

      registry.register({
        name: "ali1688.list_publish_tasks",
        module: "ali1688",
        title: "List 1688 Multi-Shop Publish Tasks",
        description: "List queued, running, succeeded, and failed 1688 product publishing tasks.",
        scope: "ali1688:read",
        risk: "read",
        idempotent: true,
        inputSchema: z.object({
          shop_id: z.number().int().positive().optional(),
          limit: z.number().int().min(1).max(100).optional()
        }),
        handler: async (input, ctx) => ({
          tasks: ali1688Service.listPublishTasks({ shop_id: input.shop_id || null, limit: input.limit }, ctx.tenantId)
        })
      });

      registerOperations(registry, ali1688Service);

      const sellerTool = { module: "ali1688", feature: "allow_1688", scope: "ali1688:read", risk: "read", idempotent: true };
      const shopId = z.number().int().positive();
      registry.register({
        ...sellerTool, name: "ali1688.seller_overview", title: "卖家经营与订单待办",
        description: "Read saved seller metrics, coverage and timestamps. Includes recent production runs with products:read. Archive data is historical.",
        inputSchema: z.strictObject({}),
        handler: (_, ctx) => ali1688Service.sellerOverview(ctx.tenantId, ctx.hasScope("products:read"))
      });
      registry.register({
        ...sellerTool, name: "ali1688.list_seller_offers", title: "检索店铺商品",
        description: "Search the saved shop catalog by title or offer ID. Partial coverage, 20 rows per page.",
        inputSchema: sellerQuerySchema.extend({ shop_id: shopId }).strict(),
        handler: ({ shop_id, ...query }, ctx) => ali1688Service.sellerOffers(shop_id, query, ctx.tenantId)
      });
      registry.register({
        ...sellerTool, name: "ali1688.get_seller_offer", title: "查询单品状态与诊断",
        description: "Read the exact shop offer ID from the saved snapshot. Missing rows do not imply delisting.",
        inputSchema: z.strictObject({ shop_id: shopId, offer_id: offerIdSchema }),
        handler: (input, ctx) => ali1688Service.sellerOffer(input.shop_id, input.offer_id, ctx.tenantId)
      });
      registry.register({
        ...sellerTool, name: "ali1688.sync_seller", title: "同步单店卖家数据",
        description: "Refresh seller metrics and match submitted offers from the authorized shop browser. Requires read and traffic scopes.",
        scope: "ali1688:traffic", risk: "write", idempotent: false,
        inputSchema: z.strictObject({ shop_id: shopId }),
        handler: (input, ctx) => {
          ctx.assertScope("ali1688:read");
          return ali1688Service.syncSeller(input.shop_id, ctx.tenantId, ctx.requestId);
        }
      });
      registry.register({
        ...sellerTool, name: "ali1688.get_publish_delivery", title: "查询铺货批次交付单",
        description: "Read per-shop draft and offer IDs, verified listing links, failures and pending checks by batch ID. Only verified live listings count as delivered.",
        inputSchema: z.strictObject({ batch_id: batchIdSchema, shop_id: shopId.optional() }),
        handler: (input, ctx) => ali1688Service.publishDelivery(input.batch_id, ctx.tenantId, input.shop_id)
      });

      registry.register({
        name: "ali1688.operations_overview",
        module: "ali1688",
        title: "Get Converged 1688 Operations Overview",
        description: "Return unified all-shops overview (GMV, UV, CTR, conversion, total pending shipments) and single-shop cockpit (daily order todos, SYCM live/hourly trends, peer funnel benchmark, and diagnostic items).",
        scope: "ali1688:read",
        risk: "read",
        idempotent: true,
        inputSchema: z.object({
          days: z.union([z.literal(7), z.literal(30)]).optional(),
          shop_id: z.number().int().positive().optional()
        }),
        handler: async (input, ctx) => ali1688Service.getOperationsOverview({
          days: input.days || 7,
          shop_id: input.shop_id || null
        }, ctx.tenantId)
      });

      registry.register({
        name: "ali1688.traffic_overview",
        module: "ali1688",
        title: "Get 1688 Multi-Shop Traffic Overview",
        description: "Aggregate 7-day or 30-day GMV, UV, impressions, CTR, and conversion diagnostics across 1688 shops.",
        scope: "ali1688:read",
        risk: "read",
        idempotent: true,
        inputSchema: z.object({
          days: z.union([z.literal(7), z.literal(30)]).optional(),
          shop_id: z.number().int().positive().optional()
        }),
        handler: async (input, ctx) => ali1688Service.getTrafficOverview({
          days: input.days || 7,
          shop_id: input.shop_id || null
        }, ctx.tenantId)
      });

      registry.register({
        name: "ali1688.auto_fill_attributes",
        module: "ali1688",
        title: "AI 识图自动选择 1688 商品属性",
        description: "Analyze product images and title via Vision + DeepSeek against synced 1688 category legal attribute rules and suggest (or apply=true to save) compliant attribute values.",
        scope: "products:write",
        risk: "write",
        idempotent: false,
        inputSchema: autoFillAttributesSchema,
        handler: async (input, ctx) => ali1688Service.autoFillAttributes(input, ctx.tenantId, ctx.requestId)
      });

      registry.register({
        name: "ali1688.configure_shop_polling",
        module: "ali1688",
        title: "Configure 1688 Shop 3-Tier Polling",
        description: "Enable or disable per-shop 1h operations data polling (seller + traffic) and 24h template/logistics/private-album polling. Set hours to 0 to disable.",
        scope: "ali1688:traffic",
        feature: "allow_1688",
        risk: "write",
        idempotent: true,
        inputSchema: shopPollingSchema.extend({
          shop_id: z.number().int().positive()
        }),
        handler: async ({ shop_id, ...body }, ctx) => ali1688Service.configureShopPolling(shop_id, body, ctx.tenantId)
      });

      registry.register({
        name: "ali1688.sync_shop_traffic",
        module: "ali1688",
        title: "Sync 1688 Shop Business Advisor Traffic",
        description: "Pull fresh Business Advisor (生意参谋) traffic metrics from a bound 1688 shop.",
        scope: "ali1688:traffic",
        feature: "allow_1688",
        risk: "write",
        idempotent: true,
        inputSchema: z.object({
          shop_id: z.number().int().positive(),
          days: z.union([z.literal(7), z.literal(30)]).optional()
        }),
        handler: async (input, ctx) => ali1688Service.syncShopTraffic(input.shop_id, input.days || 7, ctx.tenantId, ctx.requestId)
      });
    },


    hasActiveWork() {
      return Boolean(ali1688Service && typeof ali1688Service.hasActiveWork === "function" && ali1688Service.hasActiveWork());
    },

    async shutdown() {
      if (ali1688ProcessManager && typeof ali1688ProcessManager.closeAll === "function") {
        await ali1688ProcessManager.closeAll();
      }
    }
  };
}

module.exports = { createAli1688Module };
