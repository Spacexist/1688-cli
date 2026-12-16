"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { randomBytes, createHmac } = require("node:crypto");
const { spawn } = require("node:child_process");
const { setTimeout: wait } = require("node:timers/promises");
const home = path.resolve(__dirname, "..", "..");
const state = path.join(home, "workspace");
const settings = path.join(state, "private.json");
const login = path.join(state, "login.json");
const token = path.join(state, "bridge.key");
const assets = path.join(home, "products");
const templates = path.join(home, "templates.json");
const secret = () => randomBytes(32).toString("hex");
const load = file => JSON.parse(fs.readFileSync(file, "utf8"));
const save = (file, data) => fs.writeFileSync(file, JSON.stringify(data, null, 2), {flag:"wx",mode:0o600});
const url = "http://127.0.0.1:3018";
const proof = (config, nonce) => createHmac("sha256", config.probe).update(nonce).digest("hex");

async function serve(config) {
  // This child is started with an allowlist of Windows environment variables.
  Object.assign(process.env, {
    HOST:"127.0.0.1", PORT:"3018", APP_RUNTIME_MODE:"desktop", STORAGE_ROOT:path.join(state,"data"),
    JWT_ACCESS_SECRET:config.jwt, IMAGE_URL_SIGN_SECRET:config.images, ENCRYPTION_MASTER_KEY:config.master,
    INTERNAL_SCORING_SECRET:config.scoring, CORS_ORIGINS:url, FASHIONCLIP_ENV_FILE:path.join(state,"local.env")
  });
  const server = await require("../server/src/server").startServer();
  if (!server.listening) await require("node:events").once(server, "listening");
  const {authService, db} = server.listeners("request")[0].locals;
  if (!fs.existsSync(token)) {
    const credentials = load(login);
    let user = db.prepare("SELECT id,tenant_id FROM users WHERE username=?").get(credentials.username);
    if (!user) {
      ({user} = await authService.createUserWithTenantAsync({...credentials, tenantName:"本机测试",planCode:"pro",validDays:365}));
    }
    const key = authService.createApiToken(user.tenant_id, user.id, {
      name:"StarSpace CLI", scopes:["cli:invoke","account:read","products:read","products:write","canvas:read","canvas:run",
        "ali1688:read","ali1688:scrape","ali1688:publish","ali1688:traffic"]
    });
    save(token, key.plaintext_key);
  }
  server.prependListener("request", (req,res) => {
    const nonce = req.headers["x-starspace-challenge"];
    if (req.url === "/api/v1/health" && /^[a-f0-9]{64}$/.test(nonce || "")) {
      res.setHeader("X-StarSpace-Proof", proof(config,nonce));
    }
  });
}

async function probe(config) {
  const nonce = secret();
  const res = await fetch(url+"/api/v1/health", {headers:{"X-StarSpace-Challenge":nonce},
    redirect:"error", signal:AbortSignal.timeout(1000)}).catch(() => null);
  if (!res) return false;
  await res.body?.cancel();
  return res.headers.get("X-StarSpace-Proof") === proof(config,nonce);
}

async function launch(config) {
  if (await probe(config)) return;
  const env = {};
  for (const key of ["SystemRoot","SystemDrive","WINDIR","USERPROFILE","TEMP","TMP","PATH","PATHEXT",
    "LOCALAPPDATA","APPDATA","ProgramFiles","ProgramFiles(x86)","ProgramData","COMSPEC","USERNAME","ALI1688_HEADLESS","STARSPACE_CHROME_BIN"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const errors = fs.openSync(path.join(state,"startup.log"),"a",0o600);
  const child = spawn(process.execPath,[__filename,"serve"],{
    env, cwd:home, detached:true, windowsHide:true, stdio:["ignore","ignore",errors]
  });
  fs.closeSync(errors);
  child.unref();
  for (let i=0;i<70;i++) {
    await wait(100);
    if (await probe(config)) return;
  }
  throw Error("本机服务未就绪，请检查 3018 端口和 workspace/startup.log。");
}

async function run() {
  const mode = process.argv[2];
  if (mode === "setup") {
    fs.mkdirSync(assets,{recursive:true});
    fs.mkdirSync(state,{recursive:true});
    if (!fs.existsSync(settings)) {
      if (fs.existsSync(path.join(state,"data"))) throw Error("检测到已有数据，不能覆盖密钥。");
      save(settings,{jwt:secret(),images:secret(),master:secret(),scoring:secret(),probe:secret()});
    }
    if (!fs.existsSync(login) && !fs.existsSync(token)) {
      save(login,{username:"starspace_local",password:"Ss9!"+randomBytes(18).toString("hex")});
    }
  }
  const config = load(settings);
  if (mode === "serve") return serve(config);
  await launch(config);
  const env = { STARSPACE_URL:url, STARSPACE_TOKEN:load(token), STARSPACE_ASSET_DIR:assets,
    STARSPACE_TEMPLATE_FILE:fs.existsSync(templates) ? templates : undefined };
  const commands = require("../cli/local-commands.cjs").makeLocalCommands(env);
  if (mode === "setup" || mode === "check") {
    const list=await commands("list");
    if (!list.some(t=>t.name==="canvas_save_product_draft")) throw Error("商品命令未启用。");
    if (!list.some(t=>t.name==="production_images_assemble"))
      throw Error("制图与组装未启用，请核对套餐及本机令牌的 canvas:read、canvas:run 权限。");
    console.log("StarSpace CLI | "+list.length+" commands | "+url+"/overview");
    return;
  }
  Object.assign(process.env,{STARSPACE_URL:url,STARSPACE_TOKEN:env.STARSPACE_TOKEN,STARSPACE_ASSET_DIR:assets});
  if (env.STARSPACE_TEMPLATE_FILE) process.env.STARSPACE_TEMPLATE_FILE=env.STARSPACE_TEMPLATE_FILE;
  require("../cli/main.cjs").run(process.argv.slice(2));

}
run().catch(err => { console.error(err.message); process.exit(1); });
