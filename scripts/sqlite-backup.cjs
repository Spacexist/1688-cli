const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync, backup } = require("node:sqlite");

const CORE_DATABASES = ["fashionclip.db"];
const OPTIONAL_DATABASES = ["weights.db", "permanent_products.db"];
const PERMANENT_DB = "permanent_products.db";
const DATABASES = [...CORE_DATABASES, ...OPTIONAL_DATABASES];
const REQUIRED_SECRET_NAMES = {
  jwtSecret: "JWT_ACCESS_SECRET",
  imageUrlSignSecret: "IMAGE_URL_SIGN_SECRET",
  encryptionMasterKey: "ENCRYPTION_MASTER_KEY"
};
const OPTIONAL_SECRET_NAMES = {
  internalScoringSecret: "INTERNAL_SCORING_SECRET"
};

function digest(file) {
  const hash = crypto.createHash("sha256"), chunk = Buffer.allocUnsafe(1024 * 1024);
  const descriptor = fs.openSync(file, "r");
  try {
    let bytes;
    while ((bytes = fs.readSync(descriptor, chunk, 0, chunk.length, null)) > 0) hash.update(chunk.subarray(0, bytes));
    return hash.digest("hex");
  } finally { fs.closeSync(descriptor); }
}

function requireRegularFile(file) {
  const info = fs.lstatSync(file);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error("Expected a regular file: " + file);
}

/** Never replace an existing backup/restore destination; publish complete sets by one rename. */
function prepareDestination(destination) {
  const target = path.resolve(String(destination || ""));
  if (!destination || fs.existsSync(target)) throw new Error("Destination must name a new directory: " + target);
  const parent = path.dirname(target);
  fs.mkdirSync(parent, { recursive: true });
  const staging = fs.mkdtempSync(path.join(parent, ".fc-sqlite-transfer-"));
  return { target, parent, staging };
}

function removeStaging(location) {
  // Check the resolved recursive-delete target stays in the exact directory we created.
  const resolved = path.resolve(location.staging);
  if (path.dirname(resolved) !== location.parent || !path.basename(resolved).startsWith(".fc-sqlite-transfer-")) throw new Error("Unsafe staging cleanup target");
  fs.rmSync(resolved, { recursive: true, force: true });
}

function checkDatabase(file) {
  requireRegularFile(file);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const result = db.prepare("PRAGMA quick_check").all();
    if (result.length !== 1 || Object.values(result[0])[0] !== "ok") throw new Error("SQLite integrity check failed: " + file);
  } finally { db.close(); }
}

/** Freeze writes across all configured WAL databases (business, weights, and permanent archive) during online backup. */
async function createBackup(options) {
  const businessFile = path.resolve(options.dbFilePath);
  const explicitWeights = options.weightsDbFilePath ? path.resolve(options.weightsDbFilePath) : "";
  const siblingWeights = path.join(path.dirname(businessFile), "weights.db");
  const weightsFile = explicitWeights && fs.existsSync(explicitWeights) ? explicitWeights : (fs.existsSync(siblingWeights) ? siblingWeights : "");
  const explicitPerm = options.permanentProductsDbFilePath ? path.resolve(options.permanentProductsDbFilePath) : "";
  const siblingPerm = path.join(path.dirname(businessFile), PERMANENT_DB);
  const permanentFile = explicitPerm && fs.existsSync(explicitPerm) ? explicitPerm : (fs.existsSync(siblingPerm) ? siblingPerm : "");
  const dbPairs = [{ name: "fashionclip.db", file: businessFile }];
  if (weightsFile) dbPairs.push({ name: "weights.db", file: weightsFile });
  if (permanentFile) dbPairs.push({ name: PERMANENT_DB, file: permanentFile });
  const distinctFiles = new Set(dbPairs.map(pair => pair.file));
  if (distinctFiles.size !== dbPairs.length) {
    throw new Error("Configured SQLite databases must be distinct files");
  }
  dbPairs.forEach(pair => requireRegularFile(pair.file));
  const security = options.security || {};
  const lines = ["# Sensitive recovery credentials. Store this backup with restricted access."];
  for (const [field, name] of Object.entries(REQUIRED_SECRET_NAMES)) {
    const value = String(security[field] || "");
    if (!value.trim() || /[\r\n]/.test(value)) throw new Error("Missing or invalid backup credential: " + name);
    // The shared .env readers preserve quoted values literally; disallow quote delimiters here.
    if (value.includes('"')) throw new Error("Backup credential contains unsupported quote: " + name);
    lines.push(name + '="' + value + '"');
  }
  for (const [field, name] of Object.entries(OPTIONAL_SECRET_NAMES)) {
    const value = String(security[field] || "");
    if (!value.trim()) continue;
    if (/[\r\n]/.test(value) || value.includes('"')) throw new Error("Invalid optional backup credential: " + name);
    lines.push(name + '="' + value + '"');
  }
  if (options.environmentFile) requireRegularFile(path.resolve(options.environmentFile));
  const location = prepareDestination(options.destination);
  const locks = [], readers = [];
  try {
    for (const pair of dbPairs) {
      const lock = new DatabaseSync(pair.file);
      locks.push(lock);
      lock.exec("PRAGMA busy_timeout=1000; BEGIN IMMEDIATE");
    }
    for (const pair of dbPairs) {
      const reader = new DatabaseSync(pair.file, { readOnly: true });
      readers.push(reader);
      await backup(reader, path.join(location.staging, pair.name));
    }
    fs.writeFileSync(path.join(location.staging, "security.env"), lines.join("\n") + "\n", { mode: 0o600, flag: "wx" });
    const dbNames = dbPairs.map(pair => pair.name);
    const files = dbNames.concat("security.env");
    if (options.environmentFile) {
      fs.copyFileSync(path.resolve(options.environmentFile), path.join(location.staging, "environment.env"), fs.constants.COPYFILE_EXCL);
      fs.chmodSync(path.join(location.staging, "environment.env"), 0o600);
      files.push("environment.env");
    }
    for (const name of dbNames) checkDatabase(path.join(location.staging, name));
    const manifest = {
      version: 1,
      created_at: new Date().toISOString(),
      databases: dbNames,
      consistency: "all configured SQLite writer locks (" + dbNames.join(", ") + ") held simultaneously during online backup",
      files: {}
    };
    for (const name of files) {
      const file = path.join(location.staging, name);
      manifest.files[name] = { bytes: fs.statSync(file).size, sha256: digest(file) };
    }
    fs.writeFileSync(path.join(location.staging, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    fs.renameSync(location.staging, location.target);
    return { directory: location.target, manifest };
  } catch (error) {
    removeStaging(location);
    throw error;
  } finally {
    for (const reader of readers.reverse()) reader.close();
    for (const lock of locks.reverse()) {
      try { if (lock.isTransaction) lock.exec("ROLLBACK"); } finally { lock.close(); }
    }
  }
}

/** Verify the entire set before restoring to a new directory; never overwrite a live database. */
function restoreBackup(options) {
  const source = path.resolve(options.backupDirectory);
  requireRegularFile(path.join(source, "manifest.json"));
  const manifest = JSON.parse(fs.readFileSync(path.join(source, "manifest.json"), "utf8"));
  const allowed = [...DATABASES, "security.env", "environment.env"];
  const declaredDbs = Array.isArray(manifest.databases) && manifest.databases.length
    ? manifest.databases
    : DATABASES.filter(name => CORE_DATABASES.includes(name) || Boolean(manifest.files && manifest.files[name]));
  const requiredFiles = Array.from(new Set([...CORE_DATABASES, ...declaredDbs, "security.env"]));
  if (manifest.version !== 1 || !manifest.files || !requiredFiles.every(name => manifest.files[name])) {
    throw new Error("Incomplete or unsupported backup manifest");
  }
  for (const [name, entry] of Object.entries(manifest.files)) {
    if (!allowed.includes(name)) throw new Error("Unexpected backup entry: " + name);
    const file = path.join(source, name);
    requireRegularFile(file);
    if (fs.statSync(file).size !== entry.bytes || digest(file) !== entry.sha256) throw new Error("Backup checksum mismatch: " + name);
  }
  const presentDbs = DATABASES.filter(name => Boolean(manifest.files[name]));
  for (const name of presentDbs) checkDatabase(path.join(source, name));
  const location = prepareDestination(options.destination);
  try {
    for (const name of Object.keys(manifest.files)) fs.copyFileSync(path.join(source, name), path.join(location.staging, name), fs.constants.COPYFILE_EXCL);
    for (const name of ["security.env", "environment.env"].filter(name => manifest.files[name])) fs.chmodSync(path.join(location.staging, name), 0o600);
    fs.copyFileSync(path.join(source, "manifest.json"), path.join(location.staging, "manifest.json"));
    fs.renameSync(location.staging, location.target);
    return { directory: location.target, manifest };
  } catch (error) { removeStaging(location); throw error; }
}

async function main(argv) {
  const command = argv[0];
  const args = {};
  for (let index = 1; index < argv.length; index += 2) {
    if (!argv[index].startsWith("--") || !argv[index + 1]) throw new Error("Arguments must be --name value pairs");
    args[argv[index].slice(2)] = argv[index + 1];
  }
  let result;
  if (command === "backup") {
    const config = require("../server/src/config/config-loader").readServerConfig();
    const root = path.resolve(__dirname, "..");
    const candidates = process.env.FASHIONCLIP_ENV_FILE ? [path.resolve(root, process.env.FASHIONCLIP_ENV_FILE)] : [path.join(root, "server", ".env"), path.join(root, ".env")];
    result = await createBackup({
      dbFilePath: args.database || config.storage.dbFilePath,
      weightsDbFilePath: args["weights-database"] || config.storage.weightsDbFilePath,
      permanentProductsDbFilePath: args["permanent-database"] || config.storage.permanentProductsDbFilePath,
      destination: args.destination,
      environmentFile: args["env-file"] || candidates.find(file => fs.existsSync(file)),
      security: config.security
    });
  } else if (command === "restore") {
    result = restoreBackup({ backupDirectory: args.source, destination: args.destination });
  } else {
    throw new Error("Usage: node scripts/sqlite-backup.cjs backup --destination NEW_DIRECTORY | restore --source BACKUP_DIRECTORY --destination NEW_DIRECTORY");
  }
  console.log(JSON.stringify({ directory: result.directory, files: Object.keys(result.manifest.files), created_at: result.manifest.created_at }));
}

if (require.main === module) main(process.argv.slice(2)).catch(error => { console.error(String(error && error.message || error)); process.exitCode = 1; });
module.exports = { createBackup, restoreBackup };
