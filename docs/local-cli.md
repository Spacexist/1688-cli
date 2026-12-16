# StarSpace 本机 CLI

Windows 本地包使用 Node.js 24.22.3 或更高的 24.x 版本。运行 Install.cmd 会在当前用户的 LocalAppData 下新建 StarSpaceCLI 目录，初始化独立工作区，启动本机 3018 服务。安装不注册任何编辑器插件。

在安装目录运行 `starspace.cmd tool list --json`。商品原图放在 products 子目录，模板快照使用 templates.json。workspace 目录包含登录信息、令牌和 SQLite 数据，切勿对外分享。服务源码和操作说明见 app 目录。

安装包包含离线制图工作台。新工作区的 CLI 令牌包含制图与组装所需的 `canvas:read` 和 `canvas:run`。已有令牌不会自动扩权。运行 `starspace.cmd check` 可检查是否能使用 `production_images_assemble`。旧令牌缺少权限时，由工作区管理员在令牌管理中核对并更新权限。付费生成仍需明确授权和积分上限。

## CLI 与店铺登录

日常命令使用 HTTP。通用命令清单为 `GET /api/v1/cli/commands`，单次调用为 `POST /api/v1/cli/commands/:name`。请求体直接传业务字段，响应使用 `ok`、`data`、`error` 和 `meta`。通用命令需要 `cli:invoke` 和各自业务权限。已签发的旧命令权限会按原范围识别。正式提交仍需版本核对、审批和明确确认。

```powershell
.\starspace.cmd tool list --json
.\starspace.cmd shop --action list --json
.\starspace.cmd shop --action login --file shop.json --apply
.\starspace.cmd shop --action status --file shop.json
```

`shop.json` 只需包含数字 `shop_id`。浏览器运行在后端所在主机。首次登录由工作区管理员或独立主账号绑定本机 Chrome。每家店的资料目录和 WebSocket 连接相互隔离。手动完成平台验证后再检查账号。

也可以在「多店管理 → Cookie」中导入，或用 `shop --action cookies --file <私有请求文件> --apply`。文件包含 `shop_id` 和 `cookies`，支持 1688 的 Cookie 请求头或 JSON 数组。请限制文件权限，切勿提交至 Git。首次导入会打开专用 Chrome 窗口。默认先在独立环境核验，核验失败时保留原会话。通过后替换该店 1688 域及子域的 Cookie，再次核对账号。`verify: false` 会直接替换并保持待登录。清除时使用 `shop --action clear-cookies --file shop.json --apply`，会清除该店独立浏览器内的所有 Cookie，保留账号绑定，不会清除其他店的资料。

旧画布作为 Legacy 保留，公开页面入口跳转到经营总览。商品保存、套版及制图仍使用共享服务。旧 3D 数据不参与新流程，不清理历史数据库。
