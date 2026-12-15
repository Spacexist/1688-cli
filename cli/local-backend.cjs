"use strict";
const http = require("node:http");
const fs = require("node:fs/promises");
const path = require("node:path");
const { once } = require("node:events");
const { randomBytes } = require("node:crypto");
const { createApp } = require("../server/src/app");
const { attachGracefulShutdown } = require("../server/src/server-lifecycle");

function secret() { return randomBytes(32).toString("hex"); }

// Offline workspaces own their data. Do not load provider configuration,
// user credentials, shop sessions, or the database of a running installation.
async function config(root) {
  await fs.mkdir(root, {recursive:true, mode:0o700});
  const file = path.join(root,"identity.key");
  try {
    await fs.writeFile(file, JSON.stringify([secret(),secret(),secret(),secret()]), {mode:0o600, flag:"wx"});
  } catch (error) { if (error.code !== "EEXIST") throw error; }
  const [jwtSecret,imageUrlSignSecret,encryptionMasterKey,internalScoringSecret] = JSON.parse(await fs.readFile(file,"utf8"));
  return {
    runtimeMode:"desktop", server:{host:"127.0.0.1", port:0, corsOrigins:[]},
    storage:{storageRoot:root, dbFilePath:path.join(root,"business.db"),
      permanentProductsDbFilePath:path.join(root,"archive.db"), tenantsDirectory:path.join(root,"tenants"),
      privateImagesDirectory:path.join(root,"private-images"), runtimeDirectory:path.join(root,"runtime"),
      weightsDirectory:path.join(root,"weights"), historyLimit:50},
    security:{jwtSecret,imageUrlSignSecret,encryptionMasterKey,internalScoringSecret},
    image:{}, image_cpu_pool:{workers:0}
  };
}

const routes = new Set(["POST /api/v1/cache/assets", "POST /api/v1/production/images/assemble"]);
function allowed(method, route) {
  return routes.has(method + " " + route) || (method === "GET" &&
    /^\/api\/v1\/(?:products\/1688\/[a-zA-Z0-9_-]+|cache\/image\/\d+\/ephemeral\/result-[a-f0-9]{64})$/.test(route));
}

async function withBackend(workspace, run) {
  const app = createApp({config: await config(workspace), ali1688ProcessManager:null, autoBanLoopback:false});
  const {authService, db} = app.locals;
  // Request logs would otherwise be mixed into the CLI's JSON on stdout.
  app.locals.diagnostics = null;
  app.locals.events.writeLog = null;
  let authorization, issued, user;
  const server = http.createServer((req,res) => {
    if (!authorization || req.headers.authorization !== authorization || !allowed(req.method, req.url)) {
      res.writeHead(403).end();
      return;
    }
    app(req,res);
  });
  const lifecycle = attachGracefulShutdown(server, app);
  await once(server.listen(0,"127.0.0.1"),"listening");
  try {
    const username = "offline_assembly";
    user = db.prepare("SELECT id,tenant_id FROM users WHERE username=?").get(username);
    if (!user) ({user} = await authService.createUserWithTenantAsync({
      username, password:secret()+"Aa1!", tenantName:"离线套版", planCode:"pro", initialCredits:0, validDays:365
    }));
    issued = authService.createApiToken(user.tenant_id, user.id, {name:"离线套版", expires_days:1,
      scopes:["canvas:read","canvas:run","products:read","products:write"]});
    authorization = "Bearer " + issued.plaintext_key;
    const origin = "http://127.0.0.1:" + server.address().port;
    async function request(route, {json, image, binary} = {}) {
      const method = image || json ? "POST" : "GET";
      if (!allowed(method,route)) throw Error("离线工作流仅允许上传、套版和商品回读。");
      const headers = { Authorization:authorization };
      if (json) headers["Content-Type"] = "application/json";
      if (image) Object.assign(headers, {"Content-Type":image.mime, "X-Image-Sha256":image.sha256,
        "X-Image-Bytes":String(image.bytes)});
      const res = await fetch(origin+route, {method, headers, redirect:"error", body:image?.buffer || (json && JSON.stringify(json))});
      if (binary && res.ok) return Buffer.from(await res.arrayBuffer());
      const result = await res.json();
      if (!res.ok || !result.ok) throw Object.assign(Error(result.error?.message || "本机请求失败"), {code:result.error?.code});
      return result.data;
    }
    return await run(request);
  } finally {
    try { if (issued) authService.revokeApiToken(user.tenant_id, issued.token.id); }
    finally { await lifecycle.shutdown(); }
  }
}
module.exports = { withBackend };
