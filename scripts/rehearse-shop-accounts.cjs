// Offline rehearsal only. The source is opened read-only and no restore or production switch is performed.
const { DatabaseSync, backup } = require("node:sqlite");
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const assert = require("node:assert/strict");

function inventory(db) {
  const tenants = db
    .prepare(
      `SELECT id, COALESCE(parent_tenant_id,id) AS payer, credits_balance
    FROM tenants ORDER BY id`
    )
    .all();
  const accounts = db
    .prepare(
      `SELECT id,tenant_id,parent_user_id,account_class,role,status
    FROM users ORDER BY id`
    )
    .all();
  const references = {};
  for (const table of [
    "ali1688_shops",
    "products",
    "image_assets",
    "ai_tasks",
    "ali1688_publish_tasks",
    "review_items",
    "studio_revisions",
    "credit_ledger",
    "shop_operations",
    "shop_access"
  ]) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) continue;
    const hash = createHash("sha256");
    const counts = {};
    for (const row of db.prepare("SELECT * FROM " + table + " ORDER BY tenant_id,rowid").iterate()) {
      hash.update(JSON.stringify(row));
      counts[row.tenant_id] = (counts[row.tenant_id] || 0) + 1;
    }
    references[table] = { counts, sha256: hash.digest("hex") };
  }
  return { accounts, tenants, references, credits: tenants.reduce((n, t) => n + t.credits_balance, 0) };
}

async function rehearse(source, destination) {
  const input = new DatabaseSync(source, { readOnly: true });
  try {
    fs.mkdirSync(destination, { mode: 0o700 });
    const original = path.join(destination, "original.sqlite");
    const trial = path.join(destination, "trial.sqlite");
    await backup(input, original);
    fs.copyFileSync(original, trial, fs.constants.COPYFILE_EXCL);
    const db = new DatabaseSync(trial);
    try {
      const before = inventory(db);
      fs.writeFileSync(path.join(destination, "mapping.json"), JSON.stringify(before, null, 2), {
        mode: 0o600,
        flag: "wx"
      });
      // Keep tenant billing links intact. A shared balance remains at its original payer.
      db.exec(`BEGIN IMMEDIATE;
        UPDATE users SET parent_user_id=NULL,max_sub_accounts=NULL,
          account_class=CASE WHEN role='admin' THEN 'admin' ELSE 'main' END;
        COMMIT;`);
      const after = inventory(db);
      const identity = (rows) => rows.map(({ id, tenant_id, role, status }) => ({ id, tenant_id, role, status }));
      assert.deepEqual(identity(before.accounts), identity(after.accounts));
      assert.deepEqual(after.references, before.references);
      assert.deepEqual(after.tenants, before.tenants);
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
      return {
        accounts: after.accounts.length,
        workspaces: after.tenants.length,
        credits: after.credits,
        reconciled: Object.keys(after.references),
        rehearsal_only: true
      };
    } finally {
      db.close();
    }
  } finally {
    input.close();
  }
}

if (require.main === module) {
  const [source, destination] = process.argv.slice(2);
  if (!source || !destination) throw Error("请指定只读数据库路径和新的私有演练目录。");
  rehearse(source, destination)
    .then(console.log)
    .catch((e) => {
      console.error(e.message);
      process.exitCode = 1;
    });
}
module.exports = { rehearse };
