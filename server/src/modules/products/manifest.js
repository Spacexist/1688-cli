const z = require("zod");
const routeModule = require("../../routes/api.routes");
const { registerImageOperations, createImageProductionRouter } = require("./image-production");

/** Product Master Archive, Media Cache & SSE Events module manifest. */
function createProductsModule({ products, imageProduction, productController, configController, imageController, events, authMiddleware, authService, readLiveConfig }) {
  return {
    id: "products",
    version: "1.0.0",
    description: "Tenant-isolated product master archive, module versioning, media asset cache & workbench SSE events.",

    mountHttp(app) {
      app.use("/api/v1/production/images", createImageProductionRouter(imageProduction, authMiddleware));
      app.use("/api/v1", routeModule.createApiRouter({
        productController,
        configController,
        imageController,
        events,
        authMiddleware,
        authService,
        readLiveConfig
      }));
    },

    registerCapabilities(registry) {
      registerImageOperations(registry, imageProduction);
      registry.register({
        name: "products.list_summary",
        module: "products",
        title: "List Saved Products Summary",
        description: "List paginated summary records of products stored in the current tenant archive.",
        scope: "products:read",
        risk: "read",
        idempotent: true,
        inputSchema: z.object({
          platform: z.enum(["temu", "tiktok", "shein", "1688"]).optional(),
          q: z.string().max(120).optional(),
          page: z.number().int().min(1).optional(),
          limit: z.number().int().min(1).max(100).optional()
        }),
        handler: async (input) => products.getWorkbenchSummary({
          view: "summary",
          platform: input.platform,
          q: input.q,
          offset: ((input.page || 1) - 1) * (input.limit || 50),
          limit: input.limit
        })
      });

      registry.register({
        name: "products.get_detail",
        module: "products",
        title: "Get Product Detail",
        description: "Fetch the full structured record (title, SKUs, gallery, detail images, attributes, listing) for one product.",
        scope: "products:read",
        risk: "read",
        idempotent: true,
        inputSchema: z.object({
          platform: z.enum(["temu", "tiktok", "shein", "1688"]),
          platform_id: z.string().min(1).max(160)
        }),
        handler: async (input) => ({ product: products.getProductView(input.platform, input.platform_id) })
      });

      registry.register({
        name: "products.delete_one",
        module: "products",
        title: "Delete One Product",
        description: "Delete a single product entry from the current tenant product archive.",
        scope: "products:write",
        risk: "write",
        idempotent: true,
        inputSchema: z.object({
          platform: z.enum(["temu", "tiktok", "shein", "1688"]),
          platform_id: z.string().min(1).max(160)
        }),
        handler: async (input, ctx) => products.deleteOne(input.platform, input.platform_id, ctx.requestId)
      });

      registry.register({
        name: "products.export_json",
        module: "products",
        title: "Export Products JSON",
        description: "Return canonical JSON snapshot of saved products in the current tenant workspace.",
        scope: "products:read",
        feature: "export_enabled",
        risk: "read",
        idempotent: true,
        inputSchema: z.object({}).strict(),
        handler: async () => products.getExportJson()
      });
    },

    registerResources(registry) {
      registry.registerResource({
        uri: "starspace://products/summary",
        module: "products",
        name: "Tenant Product Archive Summary",
        description: "Paginated summary list of the tenant's saved products.",
        scope: "products:read",
        read: async () => products.getWorkbenchSummary({ view: "summary", page: 1, limit: 50 })
      });
    }
  };
}

module.exports = { createProductsModule };
