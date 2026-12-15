# Studio 生产发布与恢复

生产环境用独立 8443 HTTPS 入口，Nginx 反向代理到本机 3018。已有 443 应用、存储和模型服务沿用原配置。两个站点账号、图片和数据各自独立。

## 发布

1. 提交到 main，或打开 GitHub Actions 的 CI 页面，选择 main 和 Run workflow，rollback 留空。PR 只测试。GitHub production 环境限定 main，开启仓库变量 STARSPACE_CD_ENABLED=true 才发布。
2. 三类检查覆盖共享契约与架构、Node.js 和 CLI、Go 适配器及隔离 Chrome。测试使用临时数据库与模拟店铺，依赖安装完成后只给测试进程回环网络。
3. 构建机按锁文件安装 Linux x64 依赖，从指定提交打包。发布使用专用 SSH 密钥和固定主机公钥，每次核验包摘要、目录边界、提交号和原生模块。切换前后分别用模拟渠道验证 100 个在途任务和版本冲突。
4. 主机停止新站服务，备份独立 SQLite 库，原子切换版本并启动。数据库就绪与 CLI 下载清单通过后才算切换完成。切换期间会短暂断线，尽量选无长任务的时段发布。外部 HTTPS 探测失败会标红，需核对服务器状态，不能据此断定已回退。

## 凭据与权限

- 生产环境变量 STARSPACE_HOST 是域名或 IP，不带协议和端口。STARSPACE_SSH_KEY、STARSPACE_KNOWN_HOSTS 放在 GitHub production secrets 内。只给 starspace-deploy 配置密钥，授权命令固定为 /usr/local/libexec/starspace-receive。任意 shell 和转发均禁用。
- 应用账号 starspace-studio 只写自己的数据卷。/etc/starspace-studio/server.env 由 root 管理，保存签名和加密所需的独立密钥，迁移时须与业务数据一起保管。不要复制旧站的用户、凭据或生图密钥。接入商业渠道需单独配置并验证。
- deploy/install.sh、receive.py 和 switch.sh 属于主机安装层。审核后由管理员显式安装更新，普通发布不能覆盖这些文件。首次安装前准备相应 TLS 证书、Linux x64 Node 24、Nginx、sudo 和发行版软件源。install.sh 接收主机名、证书目录、Node 可执行文件及专用公钥文件。重复安装会更新此部署账户的公钥。
- 新装时 .initializing 标记阻止外部写入。用应用身份、同一 EnvironmentFile 在已校验的版本目录执行 deploy/admin.cjs，密码只从标准输入读取。核对 admin 角色与密码后由管理员移走 /srv/starspace/.initializing。已有账户不会被覆盖。

## 核查和回退

- 用 `node scripts/check-studio-live.cjs https://主机:8443` 核对 TLS、首页、管理端、工作台、总览、CLI 清单和扩展栏的脚本与样式。回滚旧版本时仅检查共有页面与健康状态。加 `--load` 后按 1、10、25、50、100 并发只读探测 readiness，出现异常停止升压。读接口耗时包含网络连接，只反映该入口的表现。
- 在 /srv/starspace/current 下以非 root 身份运行 `/usr/local/bin/starspace-node scripts/stress-studio.cjs`。仅启动临时本机实例，模拟供应商、额度及限流，结束后清理。线上点数和真实商家都不参与压测。
- 用 `readlink /srv/starspace/current`、`systemctl status starspace-studio.service` 检查版本和进程。切换日志查 `journalctl -g starspace-switch`。反向代理配置在 /etc/nginx/conf.d/starspace-studio.conf。对外只开放 TCP 8443，内部 3018 保持回环监听。
- 启动或内部就绪检查失败时，切换脚本回到旧版及其切换前数据库。失败库隔离保存。手动回退时在 Actions 的 rollback 输入已存在发布目录的 40 位提交号，保留当前业务库。若目标版本不兼容当前库，先停写、备份、核对迁移方案。
- /var/lib/starspace-studio/snapshots 保留最近三份成功发布的冷备数据库和失败现场。请独立备份 /var/lib/starspace-studio 下的图片、业务文件和配置密钥。关注磁盘剩余空间，旧版目录和失败现场需要定期审查。清理前保留当前和回退所需版本。
