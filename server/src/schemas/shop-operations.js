const z = require("zod");
const { actions } = require("../repositories/shop-operations.repository");
const id = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[\p{L}\p{N}_.:/-]+$/u);
const name = z.string().trim().min(1).max(240);
const n = z.number().int().nonnegative().max(1e9);
const money = z.number().nonnegative().max(1e9).multipleOf(0.01);
const num = z.number().int().positive();
const date = z.iso.date();
const time = z.iso.datetime({ offset: true });
const optional = (x) => x.nullish();
const shop = { shop_id: num };
const request = { ...shop, request_key: id };
const offer_id = z.string().regex(/^[1-9]\d{0,23}$/);
const image = z
  .string()
  .max(512)
  .regex(/^(?:https:\/\/(?:[\w-]+\.)*alicdn\.com\/[\w./-]+|asset:[\w-]+)$/);
const status = z.enum(["live", "offline", "review", "pending", "exception"]);
const sku = z.strictObject({
  code: id,
  stock: optional(n),
  price: optional(money),
  spec: optional(name),
  local_sku: optional(id)
});
const offer = z.strictObject({
  offer_id,
  cargo: optional(id),
  title: optional(name),
  image: optional(image),
  status: optional(status),
  listed: optional(date),
  price: optional(money),
  stock: optional(n),
  skus: z.array(sku).max(500).default([])
});
const metrics = z.strictObject({
  offer_id: optional(offer_id),
  cargo: optional(id),
  exposure: optional(n),
  clicks: optional(n),
  visitors: optional(n),
  orders: optional(n),
  gmv: optional(money),
  refund: optional(money)
});
const parcel = z.strictObject({ tracking: id, carrier: id, qty: num, state: optional(id) });
const order = z.strictObject({
  order_id: id,
  line_id: id,
  updated: time,
  sku: optional(id),
  offer_id: optional(offer_id),
  qty: optional(num),
  status: optional(z.enum(["paid", "partial", "cancelled", "shipped", "unpaid", "complete"])),
  due: optional(time),
  refund_id: optional(id),
  refund_status: optional(z.enum(["pending", "returned", "refunded", "closed"])),
  amount: optional(money),
  refund_due: optional(time),
  evidence: optional(id),
  parcels: optional(z.array(parcel).max(100))
});
const competitor = z.strictObject({
  source: id,
  offer_id,
  title: name,
  price: optional(money),
  published: optional(date),
  category: optional(name),
  spec: optional(name),
  sha256: optional(z.string().regex(/^[a-f0-9]{64}$/)),
  image: optional(image)
});
const datasets = { offers: offer, metrics, orders: order, competitors: competitor };
const page = { date, page: num.max(1000), pages: num.max(1000), captured_at: time };
const range = {
  start: date,
  end: date,
  offer_id: offer_id.optional(),
  cargo: id.optional(),
  period: z.enum(["day", "week", "month"]).default("day")
};
const patch = z.strictObject({
  title: name.optional(),
  image: image.optional(),
  status: z.enum(["live", "offline"]).optional(),
  skus: z
    .array(sku.pick({ code: true }).extend({ stock: n.optional(), price: money.positive().optional() }))
    .max(500)
    .optional()
});
const change = z.strictObject({ kind: z.literal("change"), offer_id, patch });
const line = { order_id: id, line_id: id };
const intent = z.discriminatedUnion("kind", [
  change,
  z.strictObject({ kind: z.literal("ship"), ...line, carrier: id, tracking: id, qty: num }),
  z.strictObject({ kind: z.literal("refund"), ...line, refund_id: id, amount: money.positive(), reason: name })
]);
const limits = z.strictObject({
  interval_seconds: n.max(86400),
  daily: num.max(100000),
  concurrency: num.max(10),
  failures: num.max(100),
  start: n.max(23),
  end: num.max(24),
  enabled: z.boolean()
});
const rules = z.strictObject({
  low: n,
  drop: n.max(100),
  minimum: money,
  maximum: money,
  batch: num.max(500),
  refund: money,
  blocked: z.array(name).max(100),
  notify: id,
  pause_collect: z.boolean(),
  pause_write: z.boolean(),
  sources: z.strictObject({ seller: limits, traffic: limits, competitors: limits })
});
const watch = z.strictObject({
  ...request,
  name,
  company_url: z.string().url().max(500),
  interval_hours: z.union([0, 1, 3, 6, 12, 24].map((v) => z.literal(v))),
  category: name.optional(),
  include: name.optional(),
  exclude: name.optional(),
  min: money.optional(),
  max: money.optional()
});
const schema = {
  shops: z.strictObject({}),
  board: z.strictObject({ ...shop, ...range }),
  import: z.discriminatedUnion(
    "dataset",
    Object.entries(datasets).map(([key, row]) =>
      z.strictObject({
        ...request,
        ...page,
        dataset: z.literal(key),
        rows: z.array(row).max(2000),
        source: key === "competitors" ? id : z.never().optional()
      })
    )
  ),
  sync: z.strictObject({
    ...shop,
    source: z.enum(["seller", "traffic", "competitors", "data", "template"]),
    template_id: num.optional(),
    days: z.enum(["7", "30"]).optional(),
    date: date.optional(),
    dataset: z.enum(["offers", "metrics", "orders"]).optional()
  }),
  schedule: z.strictObject({ ...request, source: z.enum(["seller", "traffic", "data", "template"]), hours: n.max(720) }),
  watch,
  select: z.strictObject({
    ...request,
    keys: z.array(id).min(1).max(100),
    decision: z.enum(["selected", "ignored", "production", "pending"])
  }),
  preview: z.strictObject({ ...shop, intent }),
  submit: z.strictObject({ ...request, intent, version: id, confirm: z.literal(true) }),
  update: z.strictObject({
    ...request,
    task_id: id,
    action: z.enum(["approve", "reject", "receipt", "recheck", "reopen", "complete"]),
    receipt: id.optional(),
    confirm: z.literal(true)
  }),
  todo: z.strictObject({
    ...request,
    offer_id,
    ...range,
    reason: z.enum(["low", "invisible", "unconverted", "image", "details", "stock"]),
    assignee: id,
    due: date,
    review: date
  }),
  export: z.strictObject({ ...shop, ...range, report: z.enum(["sales", "orders", "picking"]) }),
  admin: z.strictObject(shop),
  policy: z.strictObject({ ...request, rules, version: n, trial: id.optional() }),
  account: z.strictObject({
    ...request,
    user_id: num.optional(),
    username: id.optional(),
    password: z.string().min(8).max(128).optional(),
    status: z.enum(["active", "disabled"]),
    shops: z.array(num).max(200),
    actions: z.array(z.enum(actions)).max(20),
    revision: n
  })
};
module.exports = { schema, datasets, rules };
