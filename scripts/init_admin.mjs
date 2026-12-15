import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const configModule = require("../server/src/config/config-loader");
const sqliteModule = require("../server/src/db/sqlite");
const authServiceModule = require("../server/src/services/auth.service");

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const val = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : "true";
    args[key] = val;
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const config = configModule.readServerConfig();
  const db = sqliteModule.openSqliteDatabase(config.storage.dbFilePath);
  const authService = new authServiceModule.AuthService({
    db: db,
    jwtSecret: config.security.jwtSecret,
    weightsRootDir: config.storage.weightsDirectory
  });

  // 1. Auto-register default/model.pt if present under data/weights
  const defaultRel = args["model-file"] || "default/model.pt";
  const defaultAbs = path.resolve(config.storage.weightsDirectory, defaultRel);
  let registeredModel = null;
  if (fs.existsSync(defaultAbs)) {
    registeredModel = authService.registerScoringModel({
      code: "default_v1",
      name: "通用基础选品模型 v1",
      scope: "public",
      filePath: defaultRel,
      thresholdDefault: 0.97
    });
    console.log("[init] Registered default model:", registeredModel.code, "sha256=" + registeredModel.sha256.slice(0, 12));
  } else {
    console.log("[init] No default model weight at", defaultAbs, "(skip model seed; upload & register via Admin API later).");
  }

  // 2. Ensure admin user
  const adminUser = args["admin-user"] || "admin";
  const adminPass = args["admin-pass"] || "Admin@123456";
  const existingAdmin = db.prepare("SELECT id, tenant_id FROM users WHERE username = ?").get(adminUser);
  if (!existingAdmin) {
    const created = authService.createUserWithTenant({
      username: adminUser,
      password: adminPass,
      role: "admin",
      tenantName: "平台管理空间",
      planCode: "pro",
      validDays: 3650,
      activeModelId: registeredModel ? registeredModel.id : null
    }, null);
    console.log("[init] Created admin user:", created.user.username, "tenant_id=" + created.user.tenant_id);
  } else {
    console.log("[init] Admin user already exists:", adminUser);
  }

  // 3. Optional starter trial user when requested
  if (args["trial-user"]) {
    const tUser = args["trial-user"];
    const tPass = args["trial-pass"] || "Trial@123456";
    const existsTrial = db.prepare("SELECT id FROM users WHERE username = ?").get(tUser);
    if (!existsTrial) {
      const trialCreated = authService.createUserWithTenant({
        username: tUser,
        password: tPass,
        role: "owner",
        tenantName: tUser + " 试用空间",
        planCode: "trial",
        validDays: Number(args["trial-days"] || 3),
        activeModelId: registeredModel ? registeredModel.id : null
      }, existingAdmin ? existingAdmin.id : null);
      console.log("[init] Created trial user:", trialCreated.user.username, "expires=" + trialCreated.subscription.expires_at);
    }
  }

  db.close();
}

main();
