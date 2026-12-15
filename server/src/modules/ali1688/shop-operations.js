const { schema } = require("../../schemas/shop-operations");
const { permissions } = require("../../services/shop-operations");
const { createExecutionContext } = require("../../kernel/execution-context");
const { validate } = require("../../middleware/validate");

const descriptions = {
  shops: "列出允许访问的店铺和动作，不显示连接参数。",
  board: "查看单店经营、SKU、缺页、竞对、履约及最近上传。仅查询已保存数据。",
  import: "导入一页授权卖家数据或竞对公开资料。未知值留空，不构成在线核验。",
  sync: "只读刷新卖家、流量、竞对或指定日期缺页。受来源限频和暂停规则控制。",
  schedule: "保存当前店的只读采集周期，hours 为零时关闭。",
  watch: "设置单店竞对关注及选款条件，只读采集，不自动入库或发品。",
  select: "批量选款、忽略或建立本地制作待办。不触发制图或扣费。",
  todo: "按商品、异常和日期范围合并优化待办。",
  preview: "预览变更，核对版本、逐项差异、复核原因和人工处理入口。",
  submit: "按预览版本确认创建一次人工变更或履约待办，不直接写入平台。",
  update: "复核或退回待办、补录人工回执、只读回查。人工回执不代表已生效。",
  export: "按权限导出当前店铺的经营、订单或拣货记录并留痕。",
  admin: "管理员查看当前店规则、版本、复核记录和工作区账号。",
  policy: "管理员试算历史命中，携带试算结果和版本启用规则。回退也产生新版本。"
};
function registerShopTools(registry, ali) {
  for (const [op, description] of Object.entries(descriptions)) {
    const admin = permissions[op] === "admin";
    const inputSchema = schema[op];
    registry.register({
      name: "ali1688.ops_" + op,
      module: "ali1688",
      title: description.split("。")[0],
      description,
      feature: "allow_1688",
      scope: "operations:" + permissions[op],
      inputSchema,
      discoverySchema: (ctx) => {
        if (!ctx.hasScope("operations:read") || (admin && ctx.role !== "admin")) return null;
        if (
          ["preview", "submit", "update"].includes(op) &&
          !["edit", "ship", "refund", "approve"].some((a) => ctx.hasScope("operations:" + a))
        )
          return null;
        return inputSchema;
      },
      risk: ["shops", "board", "admin"].includes(op) ? "read" : "write",
      idempotent: !["sync", "export", "preview"].includes(op),
      handler: (input, ctx) => ali.operations.run(op, input, ctx)
    });
  }
}
function mountShopRoutes(app, auth, ali) {
  for (const [op, input] of Object.entries(schema)) {
    app.post(
      "/api/v1/1688/operations/" + op,
      auth.requireAuth,
      auth.requireActiveSubscription,
      auth.requireFeature("allow_1688"),
      ...(op === "account" ? [auth.requireSession] : []),
      validate(input),
      async (req, res) => {
        const ctx = createExecutionContext(req.auth, { requestId: req.requestId });
        const data = await ali.operations.run(op, req.validatedBody, ctx);
        res.setHeader("Cache-Control", "no-store");
        res.json({ ok: true, data });
      }
    );
  }
}
module.exports = { registerShopTools, mountShopRoutes };
