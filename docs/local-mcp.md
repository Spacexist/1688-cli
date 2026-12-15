# StarSpace MCP 本机测试版

在「多店矩阵」点对应店铺的「浏览器登录」，手动登录后点「验态」。浏览器编号与店铺 ID 一致，每个实例使用单独的 Chrome 用户目录，首次切换需要重新登录。关闭后业务操作会提示登录，不自动打开窗口。旧的扫码模式仍可用于尚未绑定的店铺。

HTTP 请求使用当前工作区的 Bearer 令牌。查询需要 1688 读取权限，配置和登录需要发品权限。

- `GET /api/v1/1688/cdp` 列出当前工作区的实例。先添加店铺才有对应编号。
- `POST /api/v1/1688/cdp/cdp-1/config` 配置示例 `{"ip":"127.0.0.1","port":9222,"language":"zh-CN","width":1366,"height":900}`。改配置前关闭该实例。设置语言和窗口大小时沿用真实 Chrome 的设备信息。
- `POST /api/v1/1688/cdp/cdp-1/login` 打开或复用可见窗口。未配置时自动使用本机地址和默认端口。已打开窗口不代表登录成功。
- `GET /api/v1/1688/shops/1/status` 核对账号。固定调试入口只监听本机 127.x.x.x，不改变公网出口 IP。本机其他程序可通过调试端口控制该实例，请勿向外转发。

MCP 可直接调用 `read(action="cdp")`、`write(action="configure",args={id,ip,port})` 和 `write(action="login",args={id})`。

Codex 只加载四个入口。`overview` 并行查总览，`read` 和 `write` 通过 action、args 直接调用。用 `lookup` 传 query 检索关键词或精确的操作名，按需查看单项参数。结果过长时用同一进程的 `lookup` 传 cursor 展开，最多暂存六条、五分钟。原始 HTTP 接口保留完整目录。

适用于 Windows x64、Codex 桌面版和 Node.js 24.22.3 以上的 24.x 环境。安装器优先使用 Codex 自带的 Node。压缩包包含服务端依赖和 1688 辅助程序。

解压后运行 Install.cmd。安装器会在当前 Windows 用户目录下安装，调用 Codex CLI 注册 starspace。已有同名其他服务时会停止。重复执行只检查已有安装，不覆盖程序或数据。

在新会话中说「用 starspace 查询商品库、已绑定店铺和最近的发品任务，不提交任何商品」。首次调用会自动启动本机工作台。退出对话后工作台继续运行。浏览器总览在 http://127.0.0.1:3018/overview 。

- 本机目录为 %LOCALAPPDATA%\StarSpaceMCP，独立测试空间有效期为 365 天。workspace\login.json 保存随机生成的本机总览登录信息，请勿分享。workspace 目录内另有密钥、SQLite 数据和日志，不要外传。
- 将本次测试商品的图片及 商品资料.json 放到 products 目录。模板快照放在安装根目录的 templates.json，下次 MCP 启动后可用。字段见 app\docs\1688-mcp-operator.md。
- 初始无店铺、无商品。只开放账号读取、商品管理、1688 相关权限。付费生成和画布编辑不在本机令牌范围内。接入真实店铺后，草稿和发布都可能产生外部变更。
- 用 codex mcp remove starspace 取消客户端注册。本机数据保留。
