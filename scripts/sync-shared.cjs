const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const requiredShared = [
  "shared/http-client.js",
  "shared/image-transfer.js",
  "shared/api-policy.js",
  "shared/ali1688-trade.mjs",
  "shared/product-contract.js"
];

const missing = requiredShared.filter((rel) => !fs.existsSync(path.join(root, rel)));
if (missing.length) {
  console.error("Missing shared contract modules:", missing.join(", "));
  process.exitCode = 1;
} else {
  console.log("Shared contract modules verified (" + requiredShared.length + " active contracts).");
}
