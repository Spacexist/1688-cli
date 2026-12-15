const z = require("zod");
const { productDraftSchema } = require("../../schemas/product-draft.schema");
const { createCanvasBoardRouter, boardGraphSchema } = require("../../routes/canvas-board.routes");
const toolboxRouteModule = require("../../routes/toolbox.routes");
const providerRouteModule = require("../../routes/provider.routes");

/** Visual Free-Canvas, AI Image Generation & Copywriting Toolbox module manifest. */
function createCanvasModule({ canvasBoardService, canvasBoardController, toolbox, providerController, authMiddleware }) {
  return {
    id: "canvas",
    version: "1.0.0",
    description: "Visual node-graph free canvas, AI image generation/editing queue, templates & multilingual copywriting.",

    mountHttp(app) {
      app.use("/api/v1", providerRouteModule.createProviderRouter({
        providerController,
        authMiddleware
      }));
      app.use("/api/v1", toolboxRouteModule.createToolboxRouter({
        service: toolbox,
        authMiddleware
      }));
      app.use("/api/v1", createCanvasBoardRouter({
        controller: canvasBoardController,
        authMiddleware
      }));
    },

    registerCapabilities(registry) {
      const node = boardGraphSchema.shape.nodes.element.omit({
        running: true, run_id: true, settled_run_id: true, generated: true, replySummary: true
      }).strict();
      const connection = boardGraphSchema.shape.edges.element.strict();
      registry.register({
        name: "canvas.patch_board", module: "canvas", title: "按版本增量编辑画布",
        description: "Add nodes, update fields by ID, and connect or disconnect edges. Preserve other layout and product data. Use attached image URLs. Does not execute paid tasks.",
        scope: "canvas:write", feature: "allow_toolbox", risk: "write", idempotent: false,
        inputSchema: z.strictObject({
          board_id: z.string().min(1).max(120), version: z.number().int().positive(),
          add: z.array(node).max(300).optional(),
          update: z.array(node.omit({ type: true }).partial().required({ id: true })).max(300).optional(),
          connect: z.array(connection).max(600).optional(), disconnect: z.array(connection).max(600).optional()
        }),
        handler: (input, ctx) => {
          ctx.assertScope("canvas:read");
          return canvasBoardService.patchBoard(input, boardGraphSchema);
        }
      });
      registry.register({
        name: "canvas.list_boards",
        module: "canvas",
        title: "List Canvas Boards",
        description: "List all free-canvas boards belonging to the current tenant.",
        scope: "canvas:read",
        feature: "allow_toolbox",
        risk: "read",
        idempotent: true,
        inputSchema: z.object({}).strict(),
        handler: async () => canvasBoardService.listBoards()
      });

      registry.register({
        name: "canvas.get_board",
        module: "canvas",
        title: "Get Canvas Board Graph",
        description: "Read full node graph, edges, groups, version, and product draft of one canvas board.",
        scope: "canvas:read",
        feature: "allow_toolbox",
        risk: "read",
        idempotent: true,
        inputSchema: z.object({
          board_id: z.string().min(1).max(120)
        }),
        handler: async (input) => canvasBoardService.readBoard(input.board_id)
      });

      registry.register({
        name: "canvas.create_board",
        module: "canvas",
        title: "Create Canvas Board",
        description: "Create a new free-canvas board in the current tenant workspace.",
        scope: "canvas:write",
        feature: "allow_toolbox",
        risk: "write",
        idempotent: false,
        inputSchema: z.object({
          title: z.string().trim().min(1).max(80).optional()
        }),
        handler: async (input) => canvasBoardService.createBoard(input)
      });

      registry.register({
        name: "canvas.rename_board",
        module: "canvas",
        title: "Rename Canvas Board",
        description: "Rename an existing canvas board.",
        scope: "canvas:write",
        feature: "allow_toolbox",
        risk: "write",
        idempotent: true,
        inputSchema: z.object({
          board_id: z.string().min(1).max(120),
          title: z.string().trim().min(1).max(80)
        }),
        handler: async (input) => canvasBoardService.renameBoard(input.board_id, input.title)
      });

      registry.register({
        name: "canvas.delete_board",
        module: "canvas",
        title: "Delete Canvas Board",
        description: "Permanently delete a canvas board from the current tenant workspace.",
        scope: "canvas:write",
        feature: "allow_toolbox",
        risk: "write",
        idempotent: true,
        inputSchema: z.object({
          board_id: z.string().min(1).max(120)
        }),
        handler: async (input) => canvasBoardService.deleteBoard(input.board_id)
      });

      registry.register({
        name: "canvas.queue_status",
        module: "canvas",
        title: "Get AI Image Queue Status",
        description: "Inspect active concurrency and pending tasks in the AI image generation queue.",
        scope: "canvas:read",
        feature: "allow_toolbox",
        risk: "read",
        idempotent: true,
        inputSchema: z.object({}).strict(),
        handler: async () => ({ queue_status: canvasBoardService.getQueueStatus() })
      });

      registry.register({
        name: "canvas.list_templates",
        module: "canvas",
        title: "List Canvas Scene Templates",
        description: "List built-in and custom visual/cover templates available in the free canvas.",
        scope: "canvas:read",
        feature: "allow_toolbox",
        risk: "read",
        idempotent: true,
        inputSchema: z.object({}).strict(),
        handler: async () => canvasBoardService.listTemplates()
      });

      registry.register({
        name: "canvas.save_product_draft",
        module: "canvas",
        title: "Save Product Draft from Canvas",
        description: "Persist a structured product draft (title, category, images, SKUs, listing) into the product archive. Supply version 0 for a new custom ID. For updates include platform, platform_id and the latest version. Omitted fields are preserved. Supply the full SKU list and use existing sku_id values to retain omitted row fields.",
        scope: "products:write",
        feature: "allow_toolbox",
        risk: "write",
        idempotent: false,
        inputSchema: productDraftSchema,
        handler: async (input, ctx) => canvasBoardService.saveProduct(input, ctx.requestId)
      });

      registry.register({
        name: "canvas.generate_copywriting",
        module: "canvas",
        title: "Generate Product Copywriting (Paid)",
        description: "Run AI copywriting/listing generation for a canvas board node (consumes tenant credits).",
        scope: "canvas:run",
        feature: "allow_toolbox",
        risk: "paid",
        idempotent: false,
        inputSchema: z.object({
          board_id: z.string().min(1).max(120),
          node_id: z.string().min(1).max(120),
          target_platform: z.string().max(60).optional(),
          language: z.string().max(60).optional(),
          mode: z.enum(["listing", "1688_cn", "social"]).optional(),
          brief: z.string().max(3000).optional(),
          client_operation_id: z.string().max(120).optional()
        }),
        handler: async (input, ctx) => canvasBoardService.generateCopywriting(input.board_id, {
          node_id: input.node_id,
          target_platform: input.target_platform,
          language: input.language,
          mode: input.mode,
          brief: input.brief,
          client_operation_id: input.client_operation_id || ctx.idempotencyKey || undefined
        }, ctx.requestId)
      });
    },

    registerResources(registry) {
      registry.registerResource({
        uri: "starspace://canvas/boards",
        module: "canvas",
        name: "Tenant Canvas Boards",
        description: "List of visual free-canvas boards for the authenticated tenant.",
        scope: "canvas:read",
        read: async () => canvasBoardService.listBoards()
      });
    }
  };
}

module.exports = { createCanvasModule };
