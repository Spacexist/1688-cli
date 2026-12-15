# StarSpace MCP 本机测试版

店铺浏览器默认无头运行，流量同步不会最小化、恢复或置顶浏览器。遇到登录或验证要求时返回提示。仅在需要人工操作时，才为启动服务的进程显式设置 `ALI1688_HEADLESS=false`。运行中的浏览器不会自动切换模式。

Codex 只加载四个入口。`overview` 并行查总览，`read` 和 `write` 通过 action、args 直接调用。用 `lookup` 传 query 检索关键词或精确的操作名，按需查看单项参数。结果过长时用同一进程的 `lookup` 传 cursor 展开，最多暂存六条、五分钟。原始 HTTP 接口保留完整目录。

适用于 Windows x64、Codex 桌面版和 Node.js 24.22.3 以上的 24.x 环境。安装器优先使用 Codex 自带的 Node。压缩包包含服务端依赖和 1688 辅助程序。

解压后运行 Install.cmd。安装器会在当前 Windows 用户目录下安装，调用 Codex CLI 注册 starspace。已有同名其他服务时会停止。重复执行只检查已有安装，不覆盖程序或数据。

在新会话中说「用 starspace 查询商品库、已绑定店铺和最近的发品任务，不提交任何商品」。首次调用会自动启动本机工作台。退出对话后工作台继续运行。浏览器总览在 http://127.0.0.1:3018/overview 。

- 本机目录为 %LOCALAPPDATA%\StarSpaceMCP，独立测试空间有效期为 365 天。workspace\login.json 保存随机生成的本机总览登录信息，请勿分享。workspace 目录内另有密钥、SQLite 数据和日志，不要外传。
- 将本次测试商品的图片及 商品资料.json 放到 products 目录。模板快照放在安装根目录的 templates.json，下次 MCP 启动后可用。字段见 app\docs\1688-mcp-operator.md。
- 初始无店铺、无商品。只开放账号读取、商品管理、1688 相关权限。付费生成和画布编辑不在本机令牌范围内。接入真实店铺后，草稿和发布都可能产生外部变更。
- 用 codex mcp remove starspace 取消客户端注册。本机数据保留。
