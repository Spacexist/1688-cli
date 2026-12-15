const fs = require("node:fs");
const path = require("node:path");

function makeTestConfig(tmpDir) {
  const storageRoot = path.join(tmpDir, "storage");
  fs.mkdirSync(storageRoot, { recursive: true });
  return {
    runtimeMode: "cloud",
    server: { host: "127.0.0.1", port: 0, corsOrigins: ["http://127.0.0.1:*"] },
    storage: {
      storageRoot,
      dbFilePath: path.join(storageRoot, "business.db"),
      weightsDbFilePath: path.join(storageRoot, "weights.db"),
      permanentProductsDbFilePath: path.join(storageRoot, "permanent_products.db"),
      tenantsDirectory: path.join(storageRoot, "tenants"),
      weightsDirectory: path.join(storageRoot, "weights"),
      runtimeDirectory: path.join(storageRoot, "runtime"),
      historyLimit: 50
    },
    security: {
      jwtSecret: "a".repeat(64),
      imageUrlSignSecret: "b".repeat(64),
      encryptionMasterKey: "c".repeat(64),
      internalScoringSecret: "d".repeat(64),
      useXAccelRedirect: false
    },
    scoring: { internalUrl: "http://127.0.0.1:19999", internalSecret: "d".repeat(64) },
    image_cpu_pool: { workers: 0 }
  };
}

module.exports = { makeTestConfig };
