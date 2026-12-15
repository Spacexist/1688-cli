"use strict";

// Run once under the Studio service account. Read the password only through stdin.
const fs = require("node:fs");
const { readServerConfig } = require("../server/src/config/config-loader");
const { validateStartupSecurity } = require("../server/src/config/startup-security");
const { openSqliteDatabase } = require("../server/src/db/sqlite");
const { AuthService } = require("../server/src/services/auth.service");
const { verifyPassword } = require("../server/src/services/crypto.service");

function initialize() {
  if (process.argv.length !== 2 || process.getuid?.() === 0) throw Error("run as the application user");
  const config = readServerConfig();
  validateStartupSecurity(config);
  if (config.runtimeMode !== "cloud" || config.storage.dbFilePath !== "/var/lib/starspace-studio/data/db/fashionclip.db") {
    throw Error("unexpected database");
  }
  const password = fs.readFileSync(0, "utf8").replace(/\r?\n$/, "");
  if (password.length < 10 || /[\r\n]/.test(password)) throw Error("invalid input");
  const db = openSqliteDatabase(config.storage.dbFilePath);
  try {
    const lookup = db.prepare("SELECT role,password_hash FROM users WHERE username = ?");
    const existing = lookup.get("admin");
    if (!existing) {
      const auth = new AuthService({ db, jwtSecret: config.security.jwtSecret,
        encryptionMasterKey: config.security.encryptionMasterKey });
      auth.createUserWithTenant({ username: "admin", password, role: "admin", planCode: "pro",
        validDays: 3650, tenantName: "平台管理空间" }, null);
    }
    const account = lookup.get("admin");
    if (account?.role !== "admin" || !verifyPassword(password, account.password_hash)) {
      throw Error("admin exists with a different role or password");
    }
    console.log(existing ? "admin verified" : "admin created and verified");
  } finally { db.close(); }
}

try { initialize(); }
catch { console.error("Admin bootstrap failed. Check the service account, database, credentials and existing role."); process.exitCode = 1; }
