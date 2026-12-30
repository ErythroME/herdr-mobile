# Herdr Mobile 精简版

[English](README.md) | [版本下载](https://github.com/ErythroME/herdr-mobile/releases)

在手机上查看和操作电脑里已有的 Herdr TUI 会话。这个 fork 基于 [ASLONGAS/herdr-mobile](https://github.com/ASLONGAS/herdr-mobile) v0.4.10，主要改进了手机上的阅读、输入和会话管理。

## 在电脑上安装

准备好 Node.js 20 或更高版本、[Herdr TUI](https://herdr.dev/tui/) 和你常用的 agent CLI。先在运行 agent 的电脑上启动 Herdr，再打开一个终端：

```sh
npm install --global --registry=https://registry.npmjs.org https://github.com/ErythroME/herdr-mobile/releases/download/mobile-0.4.10-10/herdr-mobile.tgz
herdr-mobile --tunnel
```

这条命令从 GitHub Release 安装精简版。直接按包名安装会得到上游版本。两个版本使用同一条命令，如果要保留已全局安装的原版，请使用下方的源码方式。

1. 按提示登录 Microsoft Dev Tunnels，保持电脑唤醒并让服务持续运行。
2. 用手机扫码，登录同一个账号。iPhone 用 Safari 打开，选择「分享 → 添加到主屏幕」。Android 可在 Chrome 菜单中选择安装。
3. 更新时，停止服务，按新版 Release 的说明重新安装，再启动服务。私有隧道地址会保存在电脑上。

每个人在自己的电脑上部署。请分享仓库链接，别分享个人隧道地址，因为获准访问的人可以操作真实终端。只在电脑上使用时，运行 `herdr-mobile`，打开 `http://127.0.0.1:7681` 即可。要连接指定的 Herdr 会话，可加上 `--session NAME`。

## 主要改动

- 手机使用浅色单栏布局。列表只显示 Herdr 识别到的 agent，保留空闲会话，隐藏 agent 退出后留下的 Shell。标题颜色表示状态和最近活跃程度。
- 点会话直接进入对话。Chat 保留提问和错误提示，省略普通工具调用。回复下方可复制单条 Markdown 原文。在本机会话中，点标题栏右侧的「Terminal」可操作当前终端，点「Chat」返回对话。
- 在手机上点开本机 Codex 回复中的长文阅读器链接，可在 App 内阅读 Markdown，侧滑返回对话。电脑上的阅读器需要保持运行。
- 每日清单沿用 Herdr Mobile 的访问权限。`/apps/daily/` 默认转发到 `127.0.0.1:8793`。如需更换本机端口，在启动 Herdr Mobile 前设置 `HERDR_WEB_DAILY_PORT`。
- 浏览器保存草稿和已上传附件的引用。服务确认接收后才清空输入框。电脑关闭当前会话时，手机返回列表。
- 新建会话默认选择 Codex CLI。发行版不额外指定权限参数，可展开「More options」修改本次启动参数。
- 桌面保留侧栏、workspace 筛选、终端视图和隧道管理。

## 从源码运行

```sh
git clone https://github.com/ErythroME/herdr-mobile.git
cd herdr-mobile
npm ci --registry=https://registry.npmjs.org
npm run build
npm run start:tunnel
```

如需个人默认参数，在构建前创建 Git 忽略的 `web/.env.local`，设置 `VITE_CODEX_ARGS` 或 `VITE_CLAUDE_ARGS`。参数按空白字符拆分，构建后会出现在浏览器代码中，请勿填入密钥。

构建后可运行 `npm test` 和 `npm run test:e2e`。浏览器测试需要 Playwright 和 Chromium 或 Edge。完整命令行选项见 `herdr-mobile --help`。

## 致谢

原始服务和客户端由 [ASLONGAS](https://github.com/ASLONGAS) 开发。[上游 v0.4.10 中文说明](https://github.com/ASLONGAS/herdr-mobile/blob/v0.4.10/README.zh-CN.md)中保留了原版使用说明和截图。本项目沿用 [MIT 许可证](LICENSE)。
