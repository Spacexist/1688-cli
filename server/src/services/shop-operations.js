const { randomUUID } = require("node:crypto");
const { runWithTenantContext } = require("../db/tenant-context");
const { ShopRecords, access, actions, digest } = require("../repositories/shop-operations.repository");
const { appError } = require("../kernel/errors");
const { datasets } = require("../schemas/shop-operations");
const { CollectionGuard, policy, changePolicy } = require("./shop-policy");
const { today, ensure, report, recordPage, candidates, picking, orderKey } = require("./shop-reports");
const { offersFor, preview, submit, update, task } = require("./shop-tasks");
const { publicationDate } = require("../repositories/competitor-watch.repository");
const { shopBinding } = require("./ali1688-draft.service");

const permissions = {
  shops: "read",
  board: "read",
  import: "collect",
  sync: "collect",
  watch: "collect",
  schedule: "collect",
  select: "edit",
  todo: "edit",
  preview: "read",
  submit: "read",
  update: "read",
  export: "export",
  admin: "admin",
  policy: "admin",
  account: "admin"
};
const forbidden = () => {
  throw appError("无此店铺或操作权限，请联系管理员。", 403, "SHOP_FORBIDDEN");
};
function required(op, i, prior) {
  const list = new Set(["read", permissions[op]]);
  const intent = i.intent || prior?.intent;
  if (i.dataset === "orders" || ["orders", "picking"].includes(i.report) || ["ship", "refund"].includes(intent?.kind))
    list.add("orders");
  if (["approve", "reject"].includes(i.action)) list.add("approve");
  else if (intent) {
    list.add(intent.kind === "change" ? "edit" : intent.kind);
    if (intent.patch?.status === "live") list.add("publish");
  } else if (op === "update") list.add("edit");
  return [...list];
}
function allowed(ctx, acl, a) {
  return (
    ctx.hasScope("operations:" + a) && (!acl || acl.actions.includes(a)) && (a !== "admin" || ctx.role === "admin")
  );
}
function cleanShop({ id, name, login_status, login_username, last_checked_at, publish_config: c }) {
  return {
    id,
    name,
    login_status,
    login_username,
    last_checked_at,
    template: c.template_shop,
    freight: c.freight_template,
    category: c.default_cat_id
  };
}
class ShopOperations {
  constructor(ali, auth, reader) {
    this.ali = ali;
    this.auth = auth;
    this.db = ali.repository.db;
    this.guard = new CollectionGuard(this.db);
    this.reader = reader;
  }
  authorize(ctx, shop, needed) {
    const user = this.db
      .prepare("SELECT role,status FROM users WHERE tenant_id=? AND id=?")
      .get(ctx.tenantId, ctx.userId);
    if (!user || user.status !== "active" || user.role !== ctx.role) forbidden();
    const acl = access(this.db, ctx.tenantId, ctx.userId);
    if (
      (acl && shop && !acl.shops.includes(shop)) ||
      (ctx.role === "operator" && !acl) ||
      needed.some((a) => !allowed(ctx, acl, a))
    )
      forbidden();
    return acl;
  }
  async run(op, i, ctx) {
    const tenant = ctx.tenantId,
      user = ctx.userId;
    const acl = this.authorize(ctx, i.shop_id, ["read"]);
    const can = (a) => allowed(ctx, acl, a);
    if (op === "shops")
      return {
        shops: this.ali
          .listShops(tenant)
          .filter((s) => !acl || acl.shops.includes(s.id))
          .map(cleanShop),
        actions: [...actions, "admin"].filter(
          (a) => can(a) && (a !== "export" || ctx.role === "admin" || ctx.features.export_enabled)
        )
      };
    const shop = this.ali.repository.findShopById(i.shop_id, tenant);
    if (!shop) forbidden();
    const store = new ShopRecords(this.db, tenant, shop.id);
    const prior = i.task_id && store.get("task", i.task_id);
    const need = required(op, i, prior);
    const target = i.task_id || i.intent?.offer_id || i.offer_id || i.source || i.dataset || op;
    const binding = shopBinding(shop) || "unbound";
    try {
      this.authorize(ctx, shop.id, need);
      // This store belongs to one seller. A new login needs its own shop record.
      const bound = store.get("identity", "seller");
      ensure(!bound || bound.binding === binding, "店铺账号已变化，请恢复原账号或新增独立店铺。", "SESSION_CHANGED");
      if (!bound && binding !== "unbound" && !["board", "admin", "export"].includes(op))
        store.put("identity", "seller", { binding });
      if (op === "admin")
        return {
          policy: policy(store),
          versions: store.list("history"),
          audit: store.list("audit", 500),
          members: store.members(),
          tasks: store.list("task").filter((t) => t.state === "review"),
          actions
        };
      if (op === "export") ctx.assertFeature("export_enabled");
      if (op === "board" || op === "export") {
        const view = this.board(store, shop, i, can, user);
        if (op === "board") return view;
        store.audit(user, "export", i.report, "已导出", { start: i.start, end: i.end });
        const selected = view.orders.filter(
          (o) =>
            o.date >= i.start &&
            o.date <= i.end &&
            (!i.offer_id || i.offer_id === o.offer_id) &&
            (!i.cargo || view.offers.some((p) => p.offer_id === o.offer_id && p.cargo === i.cargo))
        );
        const rows =
          i.report === "orders"
            ? selected.map(({ order_id, line_id, sku, qty, status, due, refund_status }) => ({
                order_id,
                line_id,
                sku,
                qty,
                status,
                due,
                refund_status
              }))
            : i.report === "picking"
              ? picking(selected, view.offers, view.tasks).items
              : view.report.periods;
        return { rows };
      }
      if (op === "sync") return await this.sync(store, i, ctx);
      const signature =
        op === "account"
          ? require("node:crypto")
              .createHmac("sha256", this.auth.jwtSecret)
              .update(JSON.stringify([op, user, i]))
              .digest("hex")
          : digest([op, user, i]);
      if (i.request_key) {
        const saved = store.replay(i.request_key, signature);
        if (saved) return saved;
      }
      let online, passwordHash;
      if (op === "account") {
        if (ctx.apiTokenId) forbidden();
        if (i.password) passwordHash = await require("./crypto.service").hashPasswordAsync(i.password);
      }
      if (i.intent || i.action === "recheck" || i.action === "approve") {
        const intent = i.intent || prior?.intent;
        if (intent) online = await this.refresh(store, shop, intent, ctx);
      }
      this.authorize(ctx, shop.id, need);
      ensure((shopBinding(this.ali.sellerShop(shop.id, tenant)) || "unbound") === binding, "店铺账号已变化。");
      return store.atomic(() => {
        if (op === "preview") return preview(store, i.intent, binding);
        const saved = store.replay(i.request_key, signature);
        if (saved) return saved;
        if (op === "submit" || i.action === "approve") {
          ensure(!policy(store).rules.pause_write, "管理员已暂停店铺写入。");
          ensure(!["login_required", "verification_required"].includes(this.ali.sellerShop(shop.id, tenant).login_status), "请先核对平台登录。");
          ensure(
            !this.ali.repository.sellerSummaries(tenant).some((s) => s.shop_id === shop.id && s.source === "archive"),
            "归档只可查看。"
          );
        }
        let result;
        switch (op) {
          case "account":
            result = this.auth.accounts.saveShopAccount(i, tenant, passwordHash);
            break;
          case "import":
            result = recordPage(store, i);
            break;
          case "policy":
            result = changePolicy(store, i, user);
            break;
          case "submit":
            result = submit(store, i, user, binding);
            break;
          case "update":
            result = update(store, i, user, binding, online);
            break;
          case "watch": {
            ensure(i.min == null || i.max == null || i.min <= i.max, "价格区间无效。");
            const { request_key, include, exclude, min, max, ...data } = i;
            const tpl = this.ali.createScrapeTemplate(
              { ...data, ingest_to_pool: false, auto_publish_shop_ids: [] },
              tenant
            );
            result = { id: tpl.id, include, exclude, min, max, category: i.category };
            store.put("watch", tpl.id, { ...result, binding: shopBinding(shop) });
            break;
          }
          case "schedule": {
            const job = { source: i.source, hours: i.hours, next: i.hours ? Date.now() + i.hours * 3600000 : null };
            store.put("schedule", i.source, {
              ...job,
              binding,
              actor: JSON.parse(this.ali.repository.production.actor(ctx))
            });
            result = job;
            break;
          }
          case "todo": {
            const before = offersFor(store, store.uploads()).find((o) => o.offer_id === i.offer_id);
            ensure(before, "请先同步商品。");
            const analysis = report(store, i, [before]).analysis[0]?.current;
            if (["invisible", "unconverted"].includes(i.reason))
              ensure(analysis?.reason === i.reason, "请先补采并核对异常。");
            const key = digest([i.offer_id, i.start, i.end, i.reason]);
            result =
              store.list("task").find((t) => t.key === key) ||
              task(
                store,
                {
                  kind: "todo",
                  target: i.offer_id,
                  key,
                  before,
                  analysis,
                  reason: i.reason,
                  assignee: i.assignee,
                  due: i.due,
                  review: i.review
                },
                user
              );
            break;
          }
          case "select": {
            for (const key of new Set(i.keys)) {
              const row = store.get("competitors", key);
              ensure(row && !row.baseline, "候选不存在。");
              store.put("competitors", key, { ...row, decision: i.decision });
              if (
                i.decision === "production" &&
                !store.list("task").some((t) => t.kind === "production" && t.target === key)
              )
                task(
                  store,
                  { kind: "production", target: key, before: row, reason: "待确认资料、图片授权和制作预算" },
                  user
                );
            }
            result = { decision: i.decision, count: new Set(i.keys).size };
            break;
          }
          default:
            forbidden();
        }
        const isTask = ["submit", "update", "todo"].includes(op);
        store.put("request", i.request_key, isTask ? { signature, task: result.id } : { signature, result });
        store.audit(user, op, target, result.state || "完成", {
          request: i.request_key,
          task: result.id,
          reasons: result.reasons,
          values: result.diff?.filter((x) => ["price", "stock", "refund"].includes(x.field))
        });
        return result;
      });
    } catch (error) {
      store.audit(user, op, target, error.code || "拒绝", { task: i.task_id, request: i.request_key });
      throw error;
    }
  }
  board(store, shop, i, can, user) {
    const uploads = store.uploads();
    const offers = offersFor(store, uploads);
    const low = policy(store).rules.low;
    for (const offer of offers)
      offer.low =
        offer.skus.some((s) => s.stock != null && s.stock <= low) || (offer.stock != null && offer.stock <= low);
    const orders = can("orders") ? store.list("orders") : [];
    const all = store.list("task");
    const tasks = all.filter(
      (t) =>
        (can("orders") || !["ship", "refund"].includes(t.kind)) &&
        (t.state !== "review" || t.actor === user || can("approve") || can("admin"))
    );
    const sales = report(store, i, offers);
    if (!can("orders")) sales.coverage = sales.coverage.filter((s) => s.dataset !== "orders");
    const templates = this.ali
      .listScrapeTemplates(store.tenant)
      .filter((t) => t.shop_id === shop.id && store.get("watch", t.id))
      .map((t) => ({
        id: t.id,
        name: t.name,
        interval_hours: t.interval_hours,
        last_status: t.last_status,
        error: t.schedule_error,
        at: t.last_run_at,
        ...store.get("watch", t.id),
        binding: undefined
      }));
    return {
      shop: cleanShop(shop),
      low,
      offers,
      uploads,
      tasks,
      orders,
      picking: picking(orders, offers, all),
      has_baseline: store.list("baseline", 1).length > 0,
      competitors: candidates(store),
      templates,
      report: sales,
      sources: store
        .list("source")
        .map(({ source, last_success, result, resume, rows, pages }) => ({
          source,
          last_success,
          result,
          resume,
          rows,
          pages
        })),
      schedules: store.list("schedule").map(({ source, next, hours }) => ({ source, next, hours })),
      published: new Set(
        uploads.filter((u) => u.status === "live" && u.stage === "seller_verified").map((u) => u.offer_id)
      ).size,
      live: offers.filter((o) => o.status === "live").length
    };
  }
  async refresh(store, shop, intent, ctx) {
    const isOffer = intent.kind === "change";
    if (this.reader?.read) {
      const end = this.guard.start(store.tenant, shop.id, isOffer ? "seller" : "traffic");
      try {
        const res = await this.reader.read({
          shop: cleanShop(shop),
          offer_id: intent.offer_id,
          order_id: intent.order_id,
          line_id: intent.line_id
        });
        ensure(
          shop.login_username &&
            res.account === shop.login_username &&
            res.account === this.ali.sellerShop(shop.id, store.tenant).login_username &&
            res.shop_id === shop.id,
          "平台账号不匹配。",
          "SESSION_CHANGED"
        );
        const kind = isOffer ? "offers" : "orders";
        const row = datasets[kind].parse(res.row);
        const key = isOffer ? row.offer_id : orderKey(row);
        ensure(isOffer ? key === intent.offer_id : key === orderKey(intent), "回执对象不匹配。");
        const at = new Date().toISOString();
        const prior = store.get(kind, key);
        ensure(
          isOffer || !prior || Date.parse(row.updated) >= Date.parse(prior.updated),
          "平台订单版本较旧，保留上次记录。"
        );
        const saved = store.put(kind, key, { ...row, origin: "online", at, verified_at: at, date: today() });
        end();
        return saved;
      } catch (e) {
        end(e);
        throw e;
      }
    }
    // Seller list can verify title/status only. Never use product totals as SKU evidence.
    if (
      isOffer &&
      !intent.patch.skus?.length &&
      !intent.patch.image &&
      shop.login_username &&
      shop.login_status === "online"
    ) {
      const start = Date.now();
      await this.ali.syncSeller(shop.id, store.tenant, ctx.requestId);
      const o = offersFor(store, []).find((o) => o.offer_id === intent.offer_id);
      const fresh = o?.seller || o;
      ensure(fresh && Date.parse(fresh.verified_at) >= start, "卖家列表未覆盖该商品，请补采。");
      return fresh;
    }
    return null;
  }
  async sync(store, i, ctx) {
    const t = store.tenant,
      s = store.shop;
    if (i.dataset || i.date) {
      ensure(i.dataset && i.date, "指定补采日期和数据集。");
      ensure(this.reader?.page, "当前来源未接通分页接口，请导入缺页。");
      const source = i.dataset === "offers" ? "seller" : "traffic";
      const series = JSON.stringify([i.dataset, i.date, "", "online"]);
      const old = store.get("coverage", series);
      const pages = old?.missing.length ? [...old.missing] : [1];
      for (const page of pages) {
        const close = this.guard.start(t, s, source);
        try {
          const shop = this.ali.sellerShop(s, t);
          this.authorize(ctx, s, required("sync", i));
          const res = await this.reader.page({ shop: cleanShop(shop), dataset: i.dataset, date: i.date, page });
          ensure(
            res.account &&
              res.account === shop.login_username &&
              res.account === this.ali.sellerShop(s, t).login_username &&
              res.shop_id === s,
            "采集账号不匹配。",
            "SESSION_CHANGED"
          );
          const data = require("../schemas/shop-operations").schema.import.parse({
            dataset: i.dataset,
            date: i.date,
            page,
            pages: res.pages,
            rows: res.rows,
            captured_at: new Date().toISOString(),
            request_key: randomUUID(),
            shop_id: s
          });
          store.atomic(() => recordPage(store, data, "online"));
          if (page === 1 && !old?.missing.length) for (let n = 2; n <= res.pages; n++) pages.push(n);
          close();
        } catch (e) {
          close(e);
          if ((page === 1 && !old) || /LOGIN|SESSION|AUTH|VERIFICATION/.test(e.code)) throw e;
        }
      }
      return store.get("coverage", series);
    }
    if (i.source === "seller") return this.ali.syncSeller(s, t, ctx.requestId);
    if (i.source === "traffic") {
      const data = await this.ali.syncShopTraffic(s, Number(i.days) || 7, t, ctx.requestId);
      return { count: data.count };
    }
    if (i.source === "data") {
      const out = { seller: null, traffic: null };
      let firstErr = null;
      try {
        out.seller = await this.ali.syncSeller(s, t, ctx.requestId);
      } catch (e) {
        if (/LOGIN|SESSION|AUTH|VERIFICATION/.test(String(e.code || "")) || e.statusCode === 403) throw e;
        firstErr = e;
      }
      try {
        const traffic = await this.ali.syncShopTraffic(s, Number(i.days) || 7, t, ctx.requestId);
        out.traffic = { count: traffic.count };
      } catch (e) {
        if (/LOGIN|SESSION|AUTH|VERIFICATION/.test(String(e.code || "")) || e.statusCode === 403) throw e;
        if (firstErr) throw firstErr;
        firstErr = e;
      }
      if (!out.seller && !out.traffic && firstErr) throw firstErr;
      return out;
    }
    if (i.source === "template") {
      let shop = this.ali.sellerShop(s, t);
      if (shop.login_status !== "online" && typeof this.ali.checkShopStatus === "function") {
        await this.ali.checkShopStatus(s, t, ctx.requestId).catch(() => null);
        shop = this.ali.sellerShop(s, t);
      }
      const status = await this.ali.listing.modules.afterLogin(shop);
      return { logistics_status: status };
    }
    ensure(store.get("watch", i.template_id), "请先关注该竞对。");
    const tpl = this.ali.repository.findScrapeTemplateById(i.template_id, t);
    ensure(tpl?.shop_id === s && !tpl.ingest_to_pool, "采集模板已变化，请重新核对。");
    const { job } = await this.ali.runScrapeTemplate(tpl.id, {}, t, ctx.requestId);
    return { job_id: job.id, status: job.status };
  }
  isWatch(tenant, shop, template) {
    return template && new ShopRecords(this.db, tenant, shop).get("watch", template);
  }
  watchContext(due, actor) {
    const watch = this.isWatch(due.tenant_id, due.shop_id, due.template_id);
    if (!watch) return null;
    const auth = this.auth.background1688Context(
      due.tenant_id,
      actor,
      ["operations:read", "operations:collect"],
      "shop_watch"
    );
    const ctx = require("../kernel/execution-context").createExecutionContext(auth);
    this.authorize(ctx, due.shop_id, ["read", "collect"]);
    const shop = this.ali.sellerShop(due.shop_id, due.tenant_id);
    ensure(watch.binding && watch.binding === shopBinding(shop), "账号绑定变更。");
    return auth;
  }
  competitor(tenant, shop, template, company, rows) {
    const store = new ShopRecords(this.db, tenant, shop);
    const filter = store.get("watch", template);
    if (!filter) return;
    const source = String(company);
    const items = [];
    for (const r of rows) {
      const title = String(r.title || "");
      const price = String(r.price ?? "").trim() ? Number(r.price) : null;
      const valid = Number.isFinite(price);
      if (
        (filter.category && !(r.category || title).includes(filter.category)) ||
        (filter.include && !title.includes(filter.include)) ||
        (filter.exclude && title.includes(filter.exclude)) ||
        (filter.min != null && (!valid || price < filter.min)) ||
        (filter.max != null && (!valid || price > filter.max))
      )
        continue;
      const image = String(r.image_url || "").split("?")[0];
      const item = datasets.competitors.safeParse({
        title,
        offer_id: r.offer_id,
        source,
        price: valid ? price : null,
        spec: r.spec || undefined,
        published: publicationDate(r.gmt_create),
        image: /^https:\/\/[\w.-]+\.alicdn\.com\//.test(image) ? image : null
      });
      if (item.success) items.push(item.data);
    }
    store.atomic(() =>
      recordPage(
        store,
        {
          dataset: "competitors",
          date: today(),
          captured_at: new Date().toISOString(),
          source,
          rows: items,
          page: 1,
          pages: 1
        },
        "sample"
      )
    );
  }
  traffic(tenant, shop, rows) {
    const store = new ShopRecords(this.db, tenant, shop);
    for (const r of rows) {
      const data = datasets.metrics.safeParse(r.observed);
      if (data.success && /^\d{4}-\d\d-\d\d$/.test(r.stat_date) && r.stat_date <= today())
        recordPage(
          store,
          {
            dataset: "metrics",
            date: r.stat_date,
            page: 1,
            pages: 1,
            rows: [data.data],
            captured_at: new Date().toISOString()
          },
          "online"
        );
    }
  }
  async tick(now = Date.now()) {
    const due = ShopRecords.claim(this.db, now);
    if (!due) return;
    const { store, job } = due;
    try {
      const ctx = this.auth.background1688Context(
        store.tenant,
        job.actor,
        ["operations:collect", "operations:read"],
        "shop_sync"
      );
      const shop = this.ali.sellerShop(store.shop, store.tenant);
      ensure(job.binding !== "unbound" && shopBinding(shop) === job.binding, "账号绑定变化。");
      if (this.ali.shopBusy?.(shop)) {
        const latest = store.get("schedule", job.source) || job;
        store.put("schedule", job.source, {
          ...latest,
          next: now + 60000,
          last_error: "该店浏览器正忙，一分钟后再试"
        });
        return;
      }
      await runWithTenantContext(ctx, () =>
        this.run(
          "sync",
          { shop_id: store.shop, source: job.source },
          require("../kernel/execution-context").createExecutionContext(ctx)
        )
      );
      const latest = store.get("schedule", job.source);
      if (latest && latest.hours > 0) {
        store.put("schedule", job.source, {
          ...latest,
          last_at: new Date().toISOString(),
          last_error: ""
        });
      }
    } catch (e) {
      store.audit(job.actor.user, "schedule", job.source, e.code || "暂停");
      const latest = store.get("schedule", job.source) || job;
      const code = String(e.code || "");
      const browserDown = code === "CDP_NOT_READY" || code === "CDP_PORT_BUSY" || code === "CDP_CHROME_MISSING";
      const pause = !browserDown && (e.statusCode === 403 || e.statusCode === 409 || /LOGIN|SESSION|AUTH|VERIFICATION/.test(code));
      store.put("schedule", job.source, {
        ...latest,
        next: pause ? null : (browserDown ? Date.now() + 60000 : latest.next),
        last_error: String(e.message || e.code || "同步失败").slice(0, 160)
      });
    }
  }
}
module.exports = { ShopOperations, permissions };
