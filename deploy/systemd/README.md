# Ubuntu 上的单用户工作台

工作台监听宿主机的 `127.0.0.1:4173`，Nginx 在独立 HTTPS 域名提供入口。以下命令在 **Ubuntu 服务器的仓库根目录**执行，示例地址 `https://planner.example.com` 须替换为自己的地址。需要 sudo、systemd、Nginx、curl、Python 3.9+ 和位于 `/usr/bin/node` 的 Node.js 20+。如需远程 Chrome，准备 amd64 主机、Node.js 22.12+、npm、GnuPG 和支持 Unix 套接字的 websockify。

## 1．准备域名、证书和发布包

域名应解析到本机，示例 Nginx 站点监听 443。提前签发可信 TLS 证书，确认反向代理可读证书及私钥。以下命令构建白名单归档，随后从临时目录验证私服启动、健康检查、认证和前端资源。

```sh
python3 deploy/systemd/package_browser.py
origin=https://planner.example.com
deploy_stage=$(mktemp -d)
install -m 0644 .runtime/build/polyflow-server.tar.gz "$deploy_stage/app.tar.gz"
install -m 0644 deploy/systemd/polyflow.service "$deploy_stage/polyflow.service"
install -m 0644 deploy/systemd/polyflow.nginx.example "$deploy_stage/polyflow.nginx"
install -m 0600 .env.example "$deploy_stage/owner.env"
sha=$(sha256sum "$deploy_stage/app.tar.gz" | cut -d ' ' -f 1)
```

如在另一台机器构建，可将已验证的归档及同一版本的部署文件传到服务器，确认传输后的 SHA-256 与打包输出一致。以下步骤中的 `deploy_stage`、`sha` 和 `origin` 沿用同一终端中的值。

## 2．配置并首次安装

编辑 `$deploy_stage/owner.env`，填写下表各项。此文件将安装到 `/etc/polyflow/owner.env`，权限为 `0600`。凭据可从密码管理器粘贴或由它生成。示例 `.env.example` 中所有敏感值均为空。

| 变量 | 示例或要求 |
|---|---|
| `POLYFLOW_PRIVATE_SERVER` | `1` |
| `POLYFLOW_PUBLIC_ORIGIN` | 与 `origin` 完全一致的 `https://planner.example.com`，若对外端口为 8443，则两处均含 `:8443` |
| `POLYFLOW_OWNER_USERNAME` | 初始账号，默认 `polyflow` |
| `POLYFLOW_OWNER_PASSWORD` | 初始工作台密码，至少 16 个字符 |
| `CANVAS_BASE_URL` | 学校 Canvas 的实际 HTTPS 来源 |
| `DEEPSEEK_API_KEY`、`OPENAI_API_KEY` | 可选的服务端密钥，也可通过工作台的 AI 设置加密保存 |

编辑 `$deploy_stage/polyflow.nginx`，设置 `server_name`、`ssl_certificate`、`ssl_certificate_key`。选择非默认端口时也修改 `listen`，并开放相应 HTTPS 端口。保留 `location /`、代理头和 `proxy_read_timeout`。这个完整站点文件由安装器管理，请使用独立站点。

```sh
sudo sh deploy/systemd/install.sh "$deploy_stage" "$sha" "$origin"
systemctl is-active polyflow nginx
curl -fsS "$origin/healthz"
curl -s -o /dev/null -w '%{http_code}\n' "$origin/api/personal-tasks"
```

最后一条应返回 `401`。用手机或电脑在 HTTPS 工作台登录，进入「连接与设置」添加数据源或修改账号密码。安装完成后删除暂存的凭据副本 `rm -- "$deploy_stage/owner.env"`，保留服务器上的 `/etc/polyflow/owner.env`。

## 3．可选的服务器 Chrome 和 noVNC

Canvas、Outlook 的服务器浏览器模式使用单独的 Linux 账号。浏览器专用环境文件只包含它需要的学校来源；工作台登录密码、API 密钥和令牌应保存在工作台自己的 `owner.env`。

```sh
sudo install -d -m 0700 /etc/polyflow
sudo touch /etc/polyflow/browser.env
sudo chmod 0600 /etc/polyflow/browser.env
sudoedit /etc/polyflow/browser.env
```

在其中填入与工作台一致的 `CANVAS_BASE_URL=https://canvas.example.edu`，将地址换为学校的实际来源。如果学校使用单独的身份认证域名，可另填 `CANVAS_AUTH_ORIGIN=https://sso.example.edu`，填写完整 HTTPS 来源。随后安装系统组件并为当前发布包启用私人桌面。

```sh
sudo sh deploy/systemd/browser_packages.sh
sudo sh deploy/systemd/upgrade_browser.sh "$deploy_stage" "$sha" "$origin"
systemctl is-active polyflow polyflow-browser nginx
```

第一次打开工作台的「连接与设置 → 打开服务器 Chrome」。在学校或微软的网页中登录，完成所需验证。Canvas 连接后可刷新课程、作业和模块课件，Outlook 使用已标记视图读取理大邮箱。学校会话失效后，可在同一个私人窗口重新验证。桌面显示、WebSocket 转发和控制通道依赖受权限保护的 Unix 套接字，无需对外开放 VNC 端口。[浏览器服务与代理文件](../private-browser/)

## 更新与备份

- **启用远程浏览器的安装**　从新版本源代码重新打包，在新暂存目录准备 `app.tar.gz`，计算新 SHA-256，再执行第 3 节的 `upgrade_browser.sh`。脚本按摘要选择版本、检查新服务并切换 `/opt/polyflow/current`；失败时尝试回退原版本和服务配置。浏览器相关文件一致且服务已运行时保留浏览器进程，工作台 Node 进程会重新启动。
- **仅有工作台的安装**　准备新归档和本节第 1 步的服务与 Nginx 文件，将现有 `/etc/polyflow/owner.env` 原样复制到仅属主可访问的暂存目录。确认暂存 Nginx 配置与当前部署一致，再运行 `install.sh`，随后执行 `sudo systemctl restart polyflow` 和 `curl -fsS "$origin/healthz"`。这次重启需要短暂维护窗口。若需回退，将 `/opt/polyflow/current` 指回之前保留的版本目录并重启。
- **备份**　保存 `/var/lib/polyflow/` 的完整一致性备份，安全保管 `/etc/polyflow/`。如需迁移浏览器会话，停用写入后另行备份 `/var/lib/polyflow-browser/`，按凭据管理该目录。旧版本保存在 `/opt/polyflow/releases/`。配置文件和数据目录共同决定能否恢复加密连接。[安全政策](../../SECURITY.md)
