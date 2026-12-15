"use strict";
const path = require("node:path");
const fs = require("node:fs");
const { randomBytes, createHmac } = require("node:crypto");
const root = path.resolve(__dirname, "../..");
const profile=process.env.STARSPACE_LAB_PROFILE || "image-lab";
if (!/^[a-zA-Z0-9_-]{1,56}$/.test(profile)) throw Error("工作区名请用英文、数字、短横线或下划线");
const storage = path.join(root, "local", profile);
const host = "127.0.0.1";
const port = Number(process.env.STARSPACE_LAB_PORT || 3028);
if (!Number.isInteger(port) || port<1024 || port>65535) throw Error("本地端口无效");
const origin = "http://" + host + ":" + port;
const secret = () => randomBytes(32).toString("hex");

function config() {
  fs.mkdirSync(storage, { recursive: true, mode: 0o700 });
  const filename = path.join(storage, "workspace.key");
  if (!fs.existsSync(filename)) {
    if (fs.existsSync(path.join(storage, "db"))) throw Error("本机工作区缺少密钥");
    fs.writeFileSync(filename, JSON.stringify([secret(), secret(), secret(), secret()]), { flag: "wx", mode: 0o600 });
  }
  const [jwt, sign, enc, scoring] = JSON.parse(fs.readFileSync(filename, "utf8"));
  Object.assign(process.env, {
    HOST: host, PORT: String(port), APP_RUNTIME_MODE: "desktop", STORAGE_ROOT: storage,
    SQLITE_DB_PATH: path.join(storage, "db/fashionclip.db"),
    PERMANENT_PRODUCTS_DB_PATH: path.join(storage, "db/permanent_products.db"),
    STARSPACE_IMAGE_DIR: path.join(storage, "private-images"),
    FASHIONCLIP_ENV_FILE: path.join(storage, "isolated.env"),
    JWT_ACCESS_SECRET: jwt, IMAGE_URL_SIGN_SECRET: sign, ENCRYPTION_MASTER_KEY: enc,
    INTERNAL_SCORING_SECRET: scoring, CORS_ORIGINS: origin
  });
  const c = require("../../server/src/config/config-loader").readServerConfig();
  c.image = { model: "gpt-image-2", quality: "high", image_timeout_ms: 600000 };
  c.server.corsOrigins = [origin];
  return c;
}
const proof=(key,nonce)=>createHmac("sha256",key).update("starspace-lab/"+nonce).digest("hex");
module.exports = {config, storage, host, port, origin, secret, proof};
