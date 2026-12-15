const z = require("zod");
const routeModule = require("../../routes/api.routes");
const { reviewNoteSchema } = require("../../schemas/product-draft.schema");
const { registerImageOperations, createImageProductionRouter } = require("./image-production");

/** Product Master Archive, Media Cache & SSE Events module manifest. */
function createProductsModule({ products, studio, imageProduction, productController, configController, imageController, events, authMiddleware, authService, readLiveConfig }) {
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
        description: "List saved products. Use studio_status (all, pending, rework or approved) for the Studio queue and its counts.",
        scope: "products:read",
        risk: "read",
        idempotent: true,
        inputSchema: z.object({
          platform: z.enum(["temu", "tiktok", "shein", "1688"]).optional(),
          q: z.string().max(120).optional(),
          studio_status: z.enum(["all", "pending", "rework", "approved"]).optional(),
          page: z.number().int().min(1).optional(),
          limit: z.number().int().min(1).max(100).optional()
        }),
        handler: async (input) => {
          const limit = input.limit || 50;
          const query = { platform: input.platform, q: input.q, offset: ((input.page || 1) - 1) * limit, limit };
          return input.studio_status
            ? studio.listProducts({ ...query, status: input.studio_status })
            : products.getWorkbenchSummary({ ...query, view: "summary" });
        }
      });

      registry.register({
        name: "products.get_detail",
        module: "products",
        title: "Get Product Detail",
        description: "Fetch a product with SKUs, images, attributes and listing. Set include_studio for the review_note, stage status, validation, open revisions and agent state.",
        scope: "products:read",
        risk: "read",
        idempotent: true,
        inputSchema: z.object({
          platform: z.enum(["temu", "tiktok", "shein", "1688"]),
          platform_id: z.string().min(1).max(160),
          include_studio: z.boolean().optional()
        }),
        handler: async (input) => input.include_studio
          ? studio.getWorkspace(input.platform, input.platform_id)
          : { product: products.getProductView(input.platform, input.platform_id) }
      });

      registry.register({
        name: "products.save_review_note",
        module: "products",
        title: "Save Studio Review Note",
        description: "Save one product note without changing the listing or requesting rework. Pass product_id and version from review_note in products_get_detail with include_studio=true. Empty text clears the note. Re-read on conflict.",
        scope: "products:write",
        risk: "write",
        idempotent: true,
        inputSchema: reviewNoteSchema.extend({
          platform: z.enum(["temu", "tiktok", "shein", "1688"]),
          platform_id: z.string().min(1).max(160)
        }),
        handler: async ({ platform, platform_id, ...note }) => studio.saveReviewNote(platform, platform_id, note)
      });

      registry.register({
        name: "products.delete_one",
        module: "products",
        title: "Delete One Product",
        description: "Remove a single workspace product and archive its reviews. Supply the expected version to reject stale deletes. Does not change a platform listing.",
        scope: "products:write",
        risk: "write",
        idempotent: true,
        inputSchema: z.object({
          platform: z.enum(["temu", "tiktok", "shein", "1688"]),
          platform_id: z.string().min(1).max(160),
          version: z.number().int().positive().optional()
        }),
        handler: async (input, ctx) => products.deleteOne(input.platform, input.platform_id, ctx.requestId, input.version)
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
