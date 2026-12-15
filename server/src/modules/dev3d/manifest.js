const z = require("zod");
const { createDev3dRouter } = require("../../routes/dev3d.routes");

/** 3D Jewelry Development Workbench module manifest. */
function createDev3dModule({ dev3dService, dev3dController, authMiddleware }) {
  return {
    id: "dev3d",
    version: "1.0.0",
    description: "3D jewelry component catalog, assembly schemes, BOM pricing overrides & Image-to-3D jobs.",

    mountHttp(app) {
      app.use("/api/v1", createDev3dRouter({
        controller: dev3dController,
        authMiddleware
      }));
    },

    registerCapabilities(registry) {
      registry.register({
        name: "dev3d.get_catalog",
        module: "dev3d",
        title: "Get 3D Parts Catalog",
        description: "List built-in and tenant-custom 3D master/connector/pendant components and material palettes.",
        scope: "dev3d:read",
        risk: "read",
        idempotent: true,
        inputSchema: z.object({}).strict(),
        handler: async () => dev3dService.listCatalog()
      });

      registry.register({
        name: "dev3d.list_schemes",
        module: "dev3d",
        title: "List 3D Assembly Schemes",
        description: "List saved 3D jewelry development schemes and cost estimates for the current tenant.",
        scope: "dev3d:read",
        risk: "read",
        idempotent: true,
        inputSchema: z.object({}).strict(),
        handler: async () => dev3dService.listSchemes()
      });

      registry.register({
        name: "dev3d.create_scheme",
        module: "dev3d",
        title: "Create 3D Assembly Scheme",
        description: "Create and persist a new 3D assembly scheme with plating/stone selection and optional BOM pricing overrides.",
        scope: "dev3d:write",
        risk: "write",
        idempotent: false,
        inputSchema: z.object({
          title: z.string().trim().min(1).max(100),
          code: z.string().max(48).optional(),
          note: z.string().max(1000).optional(),
          selection: z.object({
            masterId: z.string().min(1).max(80),
            connectorId: z.string().max(80).optional(),
            pendantId: z.string().max(80).optional(),
            platingId: z.string().min(1).max(64),
            stoneId: z.string().min(1).max(64)
          })
        }),
        handler: async (input) => ({ scheme: dev3dService.createScheme(input) })
      });
    },

    registerResources(registry) {
      registry.registerResource({
        uri: "starspace://dev3d/catalog",
        module: "dev3d",
        name: "3D Jewelry Catalog",
        description: "Built-in and custom 3D parts and materials available to the authenticated tenant.",
        scope: "dev3d:read",
        read: async () => dev3dService.listCatalog()
      });
    }
  };
}

module.exports = { createDev3dModule };
