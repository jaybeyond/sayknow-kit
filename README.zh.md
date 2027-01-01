<div align="center">

<img src="public/sayo-logo.png" alt="SayKnow Kit 章鱼吉祥物 Sayo" width="180" />

# SayKnow Kit

**跨平台 AI 工具包 — macOS 菜单栏与 Windows 系统托盘中的翻译、聊天、剪贴板弹窗。**

`say`(说) + `know`(懂) — 一说就懂。

[한국어](README.ko.md) · [English](README.md) · [日本語](README.ja.md) · **中文** · [Español](README.es.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · [Tiếng Việt](README.vi.md)

[![macOS](https://img.shields.io/badge/macOS-11%2B-black?logo=apple)](https://www.apple.com/macos/) [![Windows](https://img.shields.io/badge/Windows-10%2F11-blue?logo=windows)](https://www.microsoft.com/windows)
[![Tauri](https://img.shields.io/badge/Tauri-2-FFC131?logo=tauri&logoColor=black)](https://tauri.app)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

</div>

---

## 简介

SayKnow Kit 常驻 **macOS 菜单栏或 Windows 系统托盘**。一个快捷键打开弹窗，里面是翻译、聊天和剪贴板历史三件工具。

**OpenRouter**、**NVIDIA**、**Z.AI**、**自定义端点**以及 **Claude、Codex、Gemini、Grok、Cursor 账户登录**可在同一界面切换；仅 OpenRouter 即可一把密钥调用 GPT-4o、Claude、Gemini、Llama 等 360+ 模型。

## 主要功能

- 🌞 **工具标签页（macOS 专属显示功能）** — 外接屏幕使用 DDC/CI，支持的 Mac 内建面板在可用时使用 IOKit 背光控制亮度。外接 DDC 功能因硬件而异。在较新的受支持 Mac 上，如果无法直接访问 IOKit，则通过 macOS 控制中心辅助功能自动化操作；两种内建显示路径均仅适用于 macOS。
- 📊 **系统状态** — 显示系统 CPU、内存和系统磁盘；在 macOS（Apple Silicon）上还会显示无需提权即可读取的 SoC 芯片温度。Windows 或无法读取可信传感器时显示为不可用
- 📈 **最近 1 小时图表与占用最高的应用** — 以小图表显示 CPU、GPU、内存、温度与网络，并列出 CPU 和内存占用最高的前 5 个应用。记录在工具标签页打开期间累积；开启菜单栏读数或警报后，窗口关闭时也会累积
- 🔔 **菜单栏读数与警报** — 在菜单栏图标旁显示 CPU、内存、GPU 或温度之一（macOS），并在 CPU 过载、内存不足、高温、磁盘空间不足、电量不足时发送通知。在 设置 → 系统监控 中开启，仅在开启期间窗口关闭时也每 5 秒测量一次
- 📊 **用量（位于工具标签页）** — 直接读取 Claude Code、Codex、SayKnow CLI 的本地会话日志。显示 5 小时计费区块(剩余时间与消耗速率),以及 CLI 记录的 5 小时 / 每周真实使用率和重置时间。已重置的窗口加删除线标记,不当作当前值展示。无需联网,也不需要额外登录
- 🧮 **Claude 应用限额** — 无需设置即可读取 Claude 桌面应用记录的 5 小时与每周限额。仅使用与 Claude Code 相同账户的记录，重置时间由记录推算并标注“约”
- 📋 **剪贴板历史标签页** — 后台采集复制内容。可直接书写便签并与剪贴项同列显示。正文与备注可一并搜索,支持置顶、发送到翻译、两级清理。空值、OTP 形式字符串与 PEM 密钥块不予保存。密码管理器标记为“不记录”的复制内容（macOS 及 Windows 隐私格式）不会读取或同步
- 🖥️ **局域网屏幕共享与远程控制（工具 › 远程）** — 在同一局域网的 macOS 与 Windows 设备间通过 TLS 1.3 共享屏幕与远程控制（UDP 47830 发现、TCP 47831、仅 IPv4、同时仅限 1 个会话）。首次通过 6 位一次性 PIN（SPAKE2）配对，并可保存至本地 `remote-trusted.json`（`0600`）实现一键重连与可选自动批准（默认关闭）。提供单个持久化的剪贴板同步开关（默认关闭，接收文本不写入历史记录及 Windows Win+V/云剪贴板）、常驻状态条、托盘断开与紧急断开快捷键（`Ctrl+Opt+Shift+Esc` / `Ctrl+Alt+Shift+Esc`）。主机端需要 macOS 12.3+（屏幕录制、辅助功能与本地网络权限）或 Windows 10 1703+（Windows N/KN 需安装 Media Feature Pack，防火墙请仅允许专用网络）
- 💬 **聊天标签（普通 · 编程模式）** — 同窗口轻量 Q&A，多对话侧栏，支持重新生成 / 编辑 / 复制 / 停止；可在设置或顶部标签栏设置下拉菜单（`⚙️`）中一键切换至本地 Sayknow-CLI (`skc`) 编程代理模式（工作区选择、内联 Diff、bash、`/skill:` 与权限审批），并支持一键安装 `skc`。内置带提供商图标栏的模型选择器，可在同一弹窗内搜索模型、调节推理强度并直接登录新提供商（OAuth / API 密钥），还可将文件或图片拖放、粘贴到输入框或用回形针按钮选择后发送
- 🤖 **多提供商** — OpenRouter / NVIDIA / Z.AI / 账户登录（OAuth） / 自定义 OpenAI 兼容端点
- 📐 **紧凑横向模式** — 720×240 左右分屏,适合常驻
- 🪟 **窗口大小切换** — 标题栏一键切换紧凑 ↔ 标准
- ⚡ **自动翻译** — 停止输入 1.5 秒后自动调用
- ⌨️ **手动模式** — 仅在 macOS 按下 `⌘⏎`、Windows 按下 `Ctrl+Enter` 或翻译按钮时调用(节省费用)
- 🪄 **修订翻译** — 礼貌/随意/更短/商务/直译预设 + 自定义提示词
- 🌐 **OpenRouter BYOK** — 可搜索 360+ 种模型
- 🟩 **NVIDIA** — build.nvidia.com 托管模型(DeepSeek、Kimi、Nemotron 等),`nvapi-` 密钥
- 🧠 **Z.AI (GLM)** — 通过按量付费 API 或 GLM Coding Plan 使用 GLM,每个提供方单独保存密钥
- 🔁 **备用模型** — 主模型失败时 OpenRouter 自动切换
- ⏹ **停止** — 立即取消进行中的调用
- 📋 **剪贴板自动获取** — 在 macOS 按 `⌃⌥⌘S`、Windows 按 `Ctrl+Alt+Shift+S` 打开时,其他应用复制的文本自动填入
- 🕘 **翻译历史** — 可搜索,固定项永久保留
- 📌 **窗口固定** — 关闭自动隐藏
- 📚 **术语库**(Glossary)— 公司名、专有名词一致翻译
- ✏️ **自定义系统提示词**
- 💰 **用量追踪** — 每日/每月 token 与费用
- 🌓 **深色/浅色/系统** — 自动跟随系统主题
- 🌍 **8 种界面语言** — 自动检测系统语言
- 🔄 **36 种翻译语言**
- 🔒 **系统凭据存储** — API 密钥保存于 macOS Keychain / Windows Credential Manager，不以明文保存
- 🧹 **应用内清理（macOS）** — 需要已验证非交互/免认证行为的 Mole **1.38.1**。不启动外部 Terminal 或登录 shell，以用户权限一次执行一项，跳过需要管理员权限的任务。未经验证的其他版本会被拒绝。预览不会删除文件（Mole 仍可能写入自己的预览报告）。真正的清理/优化会修改用户文件与设置。超时或退出时，只终止本应用自己的进程组。
- 🗑️ **应用删除（macOS）** — 通过 Mole 列出应用，并显示与其 Bundle ID 完全匹配的相关数据（缓存、偏好设置、已保存状态、WebKit、Application Support）。只将应用本体和你勾选的相关项目移到废纸篓，默认不勾选任何相关项目。拒绝正在运行、系统或受保护的应用，绝不永久删除。
- 📶 **网速测试（macOS 12 及以上）** — 使用 macOS 自带的 `networkQuality`，测量到 Apple 测速服务器的下载、上传速度和延迟。只在点击开始时运行，位于 工具 › 状态，约 20 秒的测试过程中以仪表实时显示下载和上传速度，消耗数百 MB 流量，可随时取消。
- 🆕 **新版本检查** — 每天一次检查 GitHub 最新发行版，在齿轮上显示小圆点并指向带校验和的发行页。不会在后台自动安装：macOS 为临时签名、Windows 未签名，下载始终由你决定。

## 系统要求

- **macOS 11.0 (Big Sur) 或更高版本，Apple Silicon (aarch64)**
- **Windows 10 或 11，x64**
- OpenRouter API 密钥 — 在 [openrouter.ai/keys](https://openrouter.ai/keys) 获取

## 安装

### v0.5.0 官方安装程序（推荐）

仅从[官方 GitHub Release](https://github.com/jaybeyond/sayknow-kit/releases)下载，并使用 `SHA256SUMS.txt` 校验。

**macOS（Apple Silicon）：** 下载 `SayKnow-Kit_0.5.0_aarch64.dmg`，打开后将应用拖入 `/Applications`。v0.5.0 应用仅使用**临时签名（ad-hoc）**，没有 Developer ID 或 notarization，因此出现 Gatekeeper 警告是正常的。macOS 13 及以上版本不再接受右键绕过：先运行一次,然后前往**系统设置 → 隐私与安全性 → 仍要打开**。也可以自行清除隔离属性:

```bash
xattr -dr com.apple.quarantine "/Applications/SayKnow Kit.app"
```

如果已经允许辅助功能却仍反复索取权限,说明已保存的条目与更新后的临时签名不再匹配。重置后重启应用:

```bash
tccutil reset Accessibility com.sayknow.app
```

请务必先移动到 `/Applications`。若直接从 DMG 或下载文件夹启动,macOS 会在随机的只读位置运行应用,内置屏幕亮度所需的辅助功能权限将无法保存。

**Windows（x64）：** 下载 `SayKnow-Kit_0.5.0_x64-setup.exe`（NSIS）或 `SayKnow-Kit_0.5.0_x64_en-US.msi` 并运行。安装程序**未签名**，出现 SmartScreen 警告是正常的。确认官方 Release 与 `SHA256SUMS.txt` 后，再选择“更多信息 → 仍要运行”。

### 卸载

- **macOS：**退出应用，然后删除 `/Applications/SayKnow Kit.app`
- **Windows：**设置 → 应用 → 已安装的应用 → SayKnow Kit → 卸载
### 从源码构建

```bash
git clone https://github.com/jaybeyond/sayknow-kit.git
cd sayknow-kit
pnpm install
pnpm tauri build
```

## 使用方法

1. macOS 中图标出现在菜单栏（时钟旁），Windows 中出现在系统托盘（不会显示在 Dock/任务栏）。
2. 点击图标 → 输入 OpenRouter API 密钥 → **连接并开始**
3. 密钥自动保存到系统凭据存储（macOS Keychain / Windows Credential Manager）
4. 点击图标或按 `⌃⌥⌘S`（macOS）/ `Ctrl+Alt+Shift+S`（Windows）打开 → 输入文本 → 1.5 秒后自动翻译（右键点击图标 → 退出）

### 快捷键

| 快捷键 | 操作 |
|---|---|
| `⌃⌥⌘S` (macOS) | 打开/关闭弹窗（全局） |
| `Ctrl+Alt+Shift+S` (Windows) | 打开/关闭弹窗（全局） |
| `⌃⌥⌘1`–`⌃⌥⌘4` (macOS) / `Ctrl+Alt+Shift+1`–`4` (Windows) | 直接打开到翻译 / 聊天 / 剪贴板 / 工具（全局） |
| `⌃⌥⌘M` (macOS) / `Ctrl+Alt+Shift+M` (Windows) | 随时新建便签（全局） |
| `⌘1`–`⌘4` (macOS) / `Ctrl+1`–`4` (Windows) | 切换标签页 |
| `⌘/` (macOS) / `Ctrl+/` (Windows) | 全部快捷键 — 设置 → 快捷键 |
| `⌘⏎` (macOS) | 立即翻译（手动模式） |
| `Ctrl+Enter` (Windows) | 立即翻译（手动模式） |

### 设置(独立窗口)

点击 ⚙️ → **设置** 打开侧边栏窗口:
- **常规** — 模式、剪贴板、固定、主题、应用语言
- **快捷键** — 按使用位置列出全部快捷键,并标出被其他应用占用的全局键
- **连接** — 主模型/备用模型、登出
- **术语库** — 术语对照("后端团队" → "Backend Team")
- **系统提示词** — 编辑翻译/修订提示词
- **用量** — 每日/每月 token 和费用
- **关于**

## 安全

OpenRouter API 密钥涉及计费，SayKnow Kit 不以明文存储，使用操作系统的凭据存储：

- macOS **Keychain** (`com.sayknow.app`)
- Windows **Credential Manager**

安装程序仅从官方 GitHub Release 获取，并使用 `SHA256SUMS.txt` 校验。v0.5.0 的 macOS 应用仅使用临时签名，没有 Developer ID 或 notarization；Windows 安装程序未使用 Authenticode 签名。Gatekeeper 和 SmartScreen 警告是正常现象。

## 许可

[MIT](LICENSE) — 详情见 [English README](README.md)
