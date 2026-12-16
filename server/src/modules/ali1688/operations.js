const z = require("zod");
const { shopTerms, approvalSchema, matrixQuery, orderImportSchema, cdpIdSchema, cdpConfigSchema, publishConfigSchema, minOrderSchema, batchIdSchema,
  productionRunSchema, productionRunParams, reconcileSchema } = require("../../schemas/ali1688.schemas");

const shop_id = z.number().int().positive();
const preflightOnly = productionRunSchema.extend({ goal: z.enum(["preflight"]) });
const getRun = productionRunParams.extend({ detail: z.boolean().optional() });
const canReadRuns = ctx => ctx.hasScope("products:read") && (ctx.role === "admin" || ctx.features?.allow_1688 === true);
const product = z.strictObject({
  platform: z.enum(["temu", "tiktok", "shein", "1688"]),
  platform_id: z.string().trim().min(1).max(120),
  version: z.number().int().positive().optional(),
  shop_terms: shopTerms,
  listing_options: require("../../schemas/ali1688.schemas").listingOptions,
  config_versions: z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/)).optional(),
  cat_id: z.string().trim().max(40).optional(),
  cargo_number: z.string().trim().max(80).optional(),
  final_digest:z.string().regex(/^[a-f0-9]{64}$/).optional(),
  existing_draft_id: productionRunSchema.shape.existing_draft_id,
  min_order: minOrderSchema.describe("Minimum order quantity in selling units.")
});
const targets = z.strictObject({
  shop_ids: z.array(shop_id).min(1).max(20),
  products: z.array(product).min(1).max(50)
});
function items(input) {
  const unique = new Set(input.products.map(p => p.platform + ":" + p.platform_id));
  if (unique.size !== input.products.length || new Set(input.shop_ids).size !== input.shop_ids.length) {
    throw Object.assign(new Error("目标店铺或商品重复。"), { code: "DUPLICATE_PUBLISH_TARGET", statusCode: 400 });
  }
  return input.products.map(({ platform, platform_id, ...rest }) => ({
    product_platform: platform, product_platform_id: platform_id, shop_ids: input.shop_ids, ...rest
  }));
}

function registerOperations(registry, service) {
  const write = { module: "ali1688", feature: "allow_1688", scope: "ali1688:publish", risk: "write", idempotent: false };
  const read = { ...write, scope: "ali1688:read", risk: "read", idempotent: true };
  registry.register({ ...write, scope: "ali1688:approve", name: "ali1688.approve_shop_draft", title: "批准并提交本店已核验草稿",
    risk: "external_action", description: "Only with explicit approval for one verified shop draft. Requires products:read, ali1688:read and ali1688:publish. Replay the same key to inspect the original task.",
    inputSchema: approvalSchema,
    discoverySchema: ctx => ctx.hasScope("ali1688:publish") && ctx.hasScope("ali1688:read") && ctx.hasScope("products:read") && approvalSchema,
    handler: (input, ctx) => {
      for (const scope of ["ali1688:publish", "ali1688:read", "products:read"]) ctx.assertScope(scope);
      return service.matrix.approve(input, ctx.tenantId, ctx.requestId);
    }
  });
  registry.register({ ...read, scope: "ali1688:orders", name: "ali1688.matrix_summary", title: "分店经营和订单摘要",
    description: "Requires ali1688:read. Filter saved summaries by shop or order ID. Imported orders are not online verification.",
    inputSchema: matrixQuery, discoverySchema: ctx => ctx.hasScope("ali1688:read") && matrixQuery,
    handler: (input, ctx) => { ctx.assertScope("ali1688:read"); return service.matrix.summary(input, ctx.tenantId); }
  });
  registry.register({ ...write, scope: "ali1688:orders", name: "ali1688.import_order_summaries", title: "分店导入脱敏订单摘要",
    description: "Requires ali1688:traffic. Save newer local order status snapshots only. No customer details or external writes.",
    inputSchema: orderImportSchema, discoverySchema: ctx => ctx.hasScope("ali1688:traffic") && orderImportSchema,
    handler: (input, ctx) => { ctx.assertScope("ali1688:traffic"); return service.matrix.importOrders(input, ctx.tenantId); }
  });
  registry.register({...read,name:"ali1688.list_cdp",title:"列出店铺浏览器路由",
    description:"List tenant CDP routes and saved settings without opening windows.",inputSchema:z.strictObject({}),
    handler:(_,ctx)=>service.browserRoutes(ctx.tenantId)});
  registry.register({...write,name:"ali1688.configure_cdp",title:"配置浏览器 IP 和端口",
    description:"Configure a dedicated, local Chrome profile for one shop. Close the route first.",
    inputSchema:cdpConfigSchema.extend({id:cdpIdSchema}),
    discoverySchema:ctx=>(ctx.role==="admin" || (ctx.role==="owner" && !ctx.isSubAccount)) && cdpConfigSchema.extend({id:cdpIdSchema}),
    handler:({id,...config},ctx)=>service.browserRoute(id,"config",config,ctx.tenantId)});
  registry.register({...write,name:"ali1688.login_cdp",title:"打开店铺浏览器登录窗口",
    description:"Open or reuse the named visible browser only when interactive login is requested. Window ready does not mean logged in.",
    inputSchema:z.strictObject({id:cdpIdSchema}),
    handler:({id},ctx)=>service.browserRoute(id,"login",{},ctx.tenantId)});
  registry.register({
    ...write, name: "ali1688.create_shop", title: "新增本机店铺",
    description: "Create a new local shop with a server-assigned port. Use get_login_qr next. No credentials or remote endpoints accepted.",
    inputSchema: z.strictObject({ name: z.string().trim().min(1).max(60) }),
    handler: (input, ctx) => ({ shop: service.upsertShop(input, ctx.tenantId) })
  });
  registry.register({
    ...write, name: "ali1688.update_shop_config", title: "更新店铺发品设置",
    description: "Patch category, shipping, template or album settings. Unspecified values are preserved.",
    inputSchema: z.strictObject({ shop_id, patch: publishConfigSchema.omit({ album_used: true }).strict()
      .refine(p => Object.keys(p).length > 0) }),
    handler: ({ shop_id, patch }, ctx) => ({ shop: service.updateShopConfig(shop_id, patch, ctx.tenantId) })
  });
  registry.register({
    ...write, name: "ali1688.get_login_qr", title: "获取店铺登录二维码",
    description: "Start a login for the specified shop. Display the temporary QR only to its operator and check get_shop_status after scanning.",
    inputSchema: z.strictObject({ shop_id }),
    handler: async ({ shop_id }, ctx) => {
      ctx.assertScope("ali1688:read");
      const data = await service.getShopQrcode(shop_id, ctx.tenantId, ctx.requestId);
      const img = !data.is_logged_in && /^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(data.img || "") ? data.img : undefined;
      return { shop_id, is_logged_in: !!data.is_logged_in, timeout: data.timeout, img };
    }
  });
  registry.register({
    ...read, name: "ali1688.get_scrape_job", title: "查询采集任务与入库商品",
    description: "Read a single job, including progress, baseline and imported product IDs and versions.",
    inputSchema: z.strictObject({ job_id: z.string().min(1).max(100) }),
    handler: ({ job_id }, ctx) => ({ job: service.getScrapeJob(job_id, ctx.tenantId) })
  });
  registry.register({
    ...read, name: "ali1688.prepare_publish", title: "逐店预检发品资料",
    description: "Local dry run. Check versions, assets, active tasks, price and stock. No login or platform call. Separate draft and live blockers.",
    inputSchema: targets.extend({multi_shop: z.boolean().optional()}),
    handler: (input, ctx) => {
      ctx.assertScope("products:read");
      return service.preparePublish({ items: items(input), multi_shop: input.multi_shop }, ctx.tenantId);
    }
  });
  registry.register({
    ...read, name: "ali1688.create_production_run", title: "创建单店生产任务", risk: "external_action",
    description: "Requires products:read. Preflight checks one saved version offline. Draft requires ali1688:publish, checks for duplicates, then reopens the draft. Supply existing_draft_id to check only that ID. Reuse request_key only for identical requests.",
    inputSchema: productionRunSchema,
    discoverySchema: ctx => canReadRuns(ctx) && (ctx.hasScope("ali1688:publish") ? productionRunSchema : preflightOnly),
    handler: (input, ctx) => {
      ctx.assertScope("products:read");
      if (input.goal === "draft") ctx.assertScope("ali1688:publish");
      return service.production.create(input, ctx.tenantId, ctx.requestId);
    }
  });
  registry.register({
    ...read, name: "ali1688.get_production_run", title: "查询生产任务进度与回执",
    description: "Requires products:read. Read a saved run by id, including blockers and receipts. Set detail=true for the full report. Never resubmits.",
    inputSchema: getRun,
    discoverySchema: ctx => canReadRuns(ctx) && getRun,
    handler: (input, ctx) => {
      ctx.assertScope("products:read");
      return service.production.get(input, ctx.tenantId);
    }
  });
  registry.register({
    ...write, name: "ali1688.publish_batch", title: "创建店铺草稿或正式上架",
    risk: "external_action",
    description: "Draft first. Supply request_key and versions. Single-shop live requires approved verified drafts, final_digest and confirm=true. For matrix, approve each verified draft separately with approve_shop_draft.",
    inputSchema: targets.extend({
      multi_shop: z.boolean().optional(),
      mode: z.enum(["draft", "publish"]).optional(),
      confirm: z.boolean().optional(),
      request_key: z.string().trim().min(1).max(120).optional(),
      wait_seconds: z.number().int().min(0).max(90).optional().describe("Wait for this batch and include its delivery snapshot. A timeout does not cancel or resend."),
      verify_after_submit: z.boolean().optional().describe("Sync after live receipt. Requires ali1688:read and ali1688:traffic.")
    }),
    handler: (input, ctx) => {
      if (input.verify_after_submit) {
        ctx.assertScope("ali1688:read");
        ctx.assertScope("ali1688:traffic");
      }
      if (input.wait_seconds) ctx.assertScope("ali1688:read");
      return service.startMultiShopPublish({
        items: items(input), multi_shop: input.multi_shop, mode: input.mode === "publish" ? "live" : "draft",
        confirm: input.confirm === true, verify_after_submit: input.verify_after_submit === true,
        request_key: input.request_key, wait_seconds: input.wait_seconds
      }, ctx.tenantId, ctx.requestId);
    }
  });
  registry.register({
    ...write, name: "ali1688.retry_publish_task", title: "恢复失败或暂停的发品任务",
    risk: "external_action",
    description: "Retry a failed or paused task after fixing its cause. The original mode cannot be changed. Live retries need fresh explicit confirmation.",
    inputSchema: z.strictObject({ task_id: z.string().min(1).max(100), version: z.number().int().positive(),
      mode: z.enum(["draft", "publish"]), confirm: z.boolean().optional() }),
    handler: async (input, ctx) => ({ task: await service.retryPublishTask(input.task_id, ctx.tenantId, ctx.requestId,
      { version: input.version, expectedMode: input.mode === "publish" ? "live" : "draft", confirm: input.confirm }) })
  });
  registry.register({
    ...write, scope: "ali1688:traffic", name: "ali1688.reconcile_publish_batch", title: "按批次回查草稿与在售结果",
    description: "Requires ali1688:read. Reopen drafts by ID, look up uncertain drafts by exact cargo number, and sync submitted offer IDs. Never resubmit.",
    inputSchema: reconcileSchema.extend({ batch_id: batchIdSchema }),
    handler: ({ batch_id, existing_draft_id, shop_id }, ctx) => {
      ctx.assertScope("ali1688:read");
      return service.reconcilePublishBatch(batch_id, ctx.tenantId, ctx.requestId, existing_draft_id, shop_id);
    }
  });
}
module.exports = { registerOperations };
