# PolyU 控制台 3.0

**把课程、作业、课件、重点邮件和自己的待办放在一张桌面上。**

PolyU 控制台 is a bilingual, self-hosted study planner for Canvas and Microsoft 365. Start the local demo with Node.js, or run a private workspace that you can open on your phone and computer.

## 重磅更新 3.0

3.0 把 Canvas 作业和课件、Outlook 重点邮件、个人日程与待办放进同一个桌面工作台。在课件中直接阅读、记录笔记和生成 AI 自测，也能通过全局助手把复习建议加入日历。

[![PolyU 控制台 3.0 电脑版宣传片封面](docs/polyu-console-3.0-promo.jpg)](https://github.com/Andre-HUANG/polyu-study-console/releases/download/v3.0.0/PolyU-Console-3.0.0-promo-1080p.mp4)

[下载 Apple Silicon Mac 安装包](https://github.com/Andre-HUANG/polyu-study-console/releases/download/v3.0.0/PolyU-Console-3.0.0-macOS-arm64.dmg) · [观看 30 秒横版宣传片](https://github.com/Andre-HUANG/polyu-study-console/releases/download/v3.0.0/PolyU-Console-3.0.0-promo-1080p.mp4) · [3.0 发布说明](https://github.com/Andre-HUANG/polyu-study-console/releases/tag/v3.0.0)

## 我该用哪个版本？

| 你想怎么用 | 选哪个项目 | 手机和电脑如何共用数据 |
|---|---|---|
| 在 Windows、macOS 或 Android 上安装应用，不用搭服务器 | [PolyFlow Apps 学生版](https://github.com/clpBlog/PolyFlow-Apps) · [新手教程](https://github.com/clpBlog/PolyFlow-Apps/blob/main/docs/start-here.md) | 数据保存在各自的设备上。手机和电脑连同一私人局域网后，扫码配对即可同步个人日程和待办，也可选择同步课件笔记、自测进度等学习记录。 |
| 自己部署和维护工作台，出门也能用浏览器访问 | **PolyU 控制台 3.0 自部署工作台** | 手机和电脑登录自己部署的同一个 HTTPS 网址，共用待办、收藏和助手对话等数据。 |

两个项目的数据彼此独立。学生版无需连接本仓库部署的服务。iPhone 用户目前需要在 Mac 上用 Xcode 签名安装学生版，也可以用 Safari 访问自己部署的工作台。

[下载学生版 1.4.0 预发布包](https://github.com/clpBlog/PolyFlow-Apps/releases/tag/v1.4.0)。学生版目前适配理大 Canvas，iPhone 尚未真机验证。

**懂代码、愿意维护服务器的同学，建议优先使用本仓库的私服版。** 两端可访问同一份工作台，请定期备份服务器并检查能否恢复。

> [!WARNING]
> **卸载学生版、清除应用数据或换机前，请先备份。** 学生版没有云端备份。手机删除应用或清除数据后，只存在这台设备上的笔记、日程、待办和作答可能永久丢失。重新登录学校账号无法找回这些个人记录。电脑卸载后可能仍留有数据，不能依赖它来恢复。**局域网同步不能代替备份。**
>
> [卸载或换机前怎么备份](https://github.com/clpBlog/PolyFlow-Apps/blob/main/docs/start-here.md#卸载或换机前怎么备份)

## 两分钟试用

需要 Node.js 20 或以上。Vue 已随仓库提供，默认启动直接使用本机回环地址。

```sh
git clone --branch v3.0.0 https://github.com/Andre-HUANG/polyu-study-console.git
cd polyu-study-console
node server.mjs
```

打开 <http://127.0.0.1:4173>，先用演示数据体验「今日概览」，再点一条作业看详情。在下一次启动时使用 `DEEPSEEK_MOCK=1 node server.mjs`，还可以用模拟回答体验来源跳转和「加入待办」。macOS 用户也可双击 `启动 PolyU 控制台.command`。

要连接自己的学校，首次运行 `(umask 077 && cp -n .env.example .env.local)`。填写 `CANVAS_BASE_URL`，例如学校 Canvas 的实际 HTTPS 根地址，然后重启 Node 服务。在同一文件中可以修改应用名称 `APP_NAME` 和学校名称 `APP_INSTITUTION`。在「连接与设置 → AI 设置」选择 DeepSeek 或 ChatGPT 并填写 API Key，即可启用翻译和问答。ChatGPT 可选择模型和推理强度。模拟模式使用演示响应。[环境变量模板](.env.example)

### Apple Silicon Mac 桌面版

发行包适用于运行 macOS 13 或更新版本的 Apple Silicon Mac。需要自行构建时，使用 arm64 Python 3 与 `uv`，运行 `python3 desktop/build.py` 生成 `dist/` 中的安装镜像。打开 DMG，将「PolyU 控制台」拖入「应用程序」。应用自带 Electron 和 Python，浏览器登录方式可使用本机 Chrome。

桌面版将数据保存在 `~/Library/Application Support/PolyU 控制台/`。DeepSeek 和 ChatGPT 的 API Key 分别在设置页加密保存。部署专用选项仍可通过同一目录下的 `.env.local` 配置，详细字段见项目的 `.env.example`。安装镜像采用本地 ad-hoc 签名。

## 在工作台可以做什么

| | |
|---|---|
| **全局问问助手**　从任意页面按 `⌘J` 或 `Ctrl+J`，例如问「这门课有哪些讲义，这周要交什么？」或「帮我定制今天几点到几点的学习日程」。可选全部工作台、当前页面优先、学习或生活范围。回答会引用已有记录并避开已有日程冲突，生成的时间段可自由勾选加入日历，待办可一键加入清单。 | **理大邮箱**　通过浏览器登录 Outlook。桌面版可同步最新 50、100、200 封或整个收件箱。邮箱顶部与首页共用今日简报，通过所选 AI 服务分析当天收到的邮件。可手动刷新，也可设置每天的刷新时间。 |
| **中英文切换与沉浸式专注**　顶部「中 / EN」即时切换界面，内置 25/45 分钟顶栏番茄专注胶囊、科目学时统计、关键考试倒数看板、`.ics` 手机锁屏闹钟导出以及 `⌘K` 快捷动作中心。 | **工作台内课件精读、AI 自测与科目算分**　服务端 Python 直连解析并缓存 PDF、Word（`.docx`）、PPT（`.pptx`）与课程页面，支持一键生成考前自测闪卡（Quiz Me）与跨端随手笔记；内置各科真实出分同步、目标倒推与 PolyU 4.3 / 通用 4.0 学期 GPA 计算。 |

| 深色首页 | 问问工作台助手 |
|---|---|
| ![深色主题的今日概览](screenshots/polyflow-desktop-dark.png) | ![助手根据渠道给出来源并建议新增待办](screenshots/polyflow-copilot.png) |
| **理大邮箱** | **手机端 PWA** |
| ![邮箱与邮件摘要](screenshots/polyflow-inbox.png) | <img src="screenshots/polyflow-mobile.png" alt="手机首页与底部导航" width="240"> |

[查看英文界面截图](screenshots/polyflow-inbox.png)

## 选择数据来源

所有学校连接都只读。先选择可用的来源，再到「连接与设置」完成连接。学校要求重新验证时，在学校或微软的官方登录页面完成验证。

| 来源 | 适合的情形 | 可以同步 |
|---|---|---|
| 本机浏览器会话 | 电脑装有 Chrome，可在学校登录页面完成验证 | Canvas 课程、作业、提交状态、模块资料；Outlook 网页收件箱、重点邮件与日历 |
| Canvas API Token 或学校 OAuth | 学校允许个人令牌，或管理员已签发 API Developer Key | 课程、作业、提交状态与模块课件 |
| Canvas Calendar Feed | Canvas 日历提供私人订阅地址 | 截止日期与课程活动；作业要求和文件仍需其他来源 |
| Microsoft Graph | 学校允许委托授权 | 收件箱中旗标或高重要性的邮件 |
| 私人服务器 Chrome | 准备常开的 Ubuntu 主机，在服务器的私人窗口登录学校 | Canvas 作业及可见模块课件、已筛选的 Outlook 重点邮件 |
| Python 学校账号直连 | 在「连接与设置」或课件阅读弹窗填写统一认证账号（AES-256-GCM 本地加密保存） | 会话过期时由服务端 Python 自动完成 SAML / ADFS 重登并直连拉取解析 PDF、Word、PPT 课件 |

本机浏览器桥接另需 Python 3 和 Chrome。运行以下命令，重启工作台后在「连接与设置」选择浏览器登录。

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r bridge/requirements.txt
```

在服务器设置学校授权时，Canvas 应用使用回调路径 `/api/integrations/canvas/oauth/callback`，Microsoft Entra 使用 Web 回调路径 `/api/integrations/outlook/graph/callback`，两者均接在自己的完整 HTTPS 来源之后。Graph 申请委托读取权限 `Mail.Read` 及续期权限 `offline_access`。如果使用私人日历订阅，只将 Calendar Feed 交给自己的工作台。[授权与连接细节](docs/ARCHITECTURE.md)

## 在手机和电脑间共用

私人服务器为一位使用者提供双语登录页。两端登录相同网址即可共用待办、完成标记、收藏、语言偏好和助手对话。网页打开或重新获得焦点时会刷新相关状态，重新打开助手会载入已保存的对话。在「连接与设置」输入当前密码即可修改工作台账号或密码。手机可以将 HTTPS 页面添加到主屏幕。

**Docker Compose** 适合使用 Token、OAuth、订阅或接收本机推送。准备解析到自己的域名和 HTTPS 证书，以下示例使用 `planner.example.com`。

1. 首次在仓库根目录执行 `(umask 077 && cp -n .env.example .env)`。
2. 编辑 `.env`，将 `POLYFLOW_PUBLIC_ORIGIN` 设为 `https://planner.example.com`，填写至少 16 个字符的初始 `POLYFLOW_OWNER_PASSWORD`。默认账号为 `polyflow`。将示例域名替换为自己的地址，按需填写学校域名和集成凭据。
3. 启动服务并检查本机健康状态。

   ```sh
   docker compose up -d --build
   docker compose ps
   curl -fsS http://127.0.0.1:4173/healthz
   ```

4. 把 HTTPS 站点反向代理到 `127.0.0.1:4173`。使用 Nginx 时，复制仓库的站点示例，替换域名和已有证书路径，运行 `nginx -t` 后重载。浏览器打开自己的 HTTPS 地址并登录。持久化数据在 Compose 命名卷 `polyflow-data` 的 `/app/.data`。备份整个卷并妥善保管配置。[Nginx 站点示例](deploy/systemd/polyflow.nginx.example)

**Ubuntu 与 systemd** 提供独立服务账号、版本目录、Nginx 配置，以及可选的服务器 Chrome / noVNC 私人桌面。远程浏览器与工作台使用不同的系统账号，首次登录由使用者在私人桌面上完成。[Ubuntu 安装、浏览器配置与更新指南](deploy/systemd/README.md)

如果主要在 Mac 同步，可在两台机器配置相同的独立 `POLYFLOW_SYNC_KEY`，仅在 Mac 设置 `POLYFLOW_REMOTE_URL` 为工作台 HTTPS 来源。私服收到经过校验的课程或重点邮件快照后，两端即可查看。可按自己的使用方式单独启用一种来源。[数据与凭据的保存方式](SECURITY.md)

## 开发与许可

从仓库根目录运行以下检查。测试使用临时数据和模拟服务，打包工具会在临时目录解包并实际启动私人服务器，核对健康检查、未登录访问和 Vue 静态资源。

```sh
npm run check && npm test
python3 deploy/systemd/package_browser.py
```

项目代码使用 MIT 许可证。第三方组件保留自己的版权说明。[许可证](LICENSE) · [贡献指南](CONTRIBUTING.md) · [架构](docs/ARCHITECTURE.md) · [安全政策](SECURITY.md)

## 上游与许可

3.0 基于 clpBlog 的 [PolyFlow 源码](https://github.com/clpBlog/polyflow/tree/f4dfe9336fc37619ef57e384d0c392ce50694ff2)。Mac 打包流程参考 [PolyFlow Apps](https://github.com/clpBlog/PolyFlow-Apps)。原有版权与第三方许可见 [LICENSE](LICENSE) 和依赖目录。
