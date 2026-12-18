# 产品批量换场景工作台

零依赖 Node 22 异步并发工作台，自带独立 `/admin` 并发与日志控制后台，支持 Windows 本地直跑与 Docker 一键部署。

- **工作台**：`http://127.0.0.1:3788`
- **管理后台**：`http://127.0.0.1:3788/admin`（实时调并发、限频 RPM、暂停/急停队列、任务日志、测接口、磁盘清理、设后台密码）
- **健康检查**：`GET /healthz`

## 1. Windows 本地一键启动

双击 `start.bat`，或运行：

```powershell
& 'D:\dev-env\node\node.exe' server\index.mjs
```

## 2. 服务器 Docker 一键部署

```bash
cp .env.example .env
# 编辑 .env 填入 IMAGE_API_KEY 和 ADMIN_PASSWORD
docker compose up -d --build
```

- 持久化目录：`./data`（原图/成图/状态）、`./local`（后台配置）、`./exports`（导出包）。
- 若套 Nginx 反代，请关闭 SSE 缓冲（服务端已自带 `X-Accel-Buffering: no`）。
