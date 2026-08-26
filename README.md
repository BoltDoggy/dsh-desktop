# DeepSeek Harness Desktop

[![build](https://github.com/BoltDoggy/dsh-desktop/actions/workflows/build.yml/badge.svg)](https://github.com/BoltDoggy/dsh-desktop/actions/workflows/build.yml)

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（dsh）的 Electron 桌面壳：把 `dsh web` 作为 sidecar 子进程托管，双击即用 dsh 的 Web UI，无需终端或本地 Node。

架构与设计决策详见 [docs/dsh-electron-desktop.md](docs/dsh-electron-desktop.md)（含上游调研、方案对比、M1/M2 实施记录）。

## 下载

从 [Releases](https://github.com/BoltDoggy/dsh-desktop/releases/latest) 下载安装包：

| 平台 | 文件 | 说明 |
|---|---|---|
| macOS (arm64) | [`dsh-desktop-1.0.0.dmg`](https://github.com/BoltDoggy/dsh-desktop/releases/latest/download/dsh-desktop-1.0.0.dmg) / [zip](https://github.com/BoltDoggy/dsh-desktop/releases/latest/download/DeepSeek-Harness-1.0.0-arm64-mac.zip) | 未签名/notarize，首次打开需放行（见下方「macOS 打不开/闪退」） |
| Windows (x64) | [`dsh-desktop-1.0.0-setup.exe`](https://github.com/BoltDoggy/dsh-desktop/releases/latest/download/dsh-desktop-1.0.0-setup.exe) | NSIS 安装器 |
| Linux (x64) | [AppImage](https://github.com/BoltDoggy/dsh-desktop/releases/latest/download/dsh-desktop-1.0.0.AppImage) / [deb](https://github.com/BoltDoggy/dsh-desktop/releases/latest/download/dsh-desktop_1.0.0_amd64.deb) | AppImage 免安装直跑 |

每次 push 的 CI 产物另见 workflow [Artifacts](https://github.com/BoltDoggy/dsh-desktop/actions/workflows/build.yml)（需登录 GitHub）。新版本发布流程见下「自动更新」。

### macOS 打不开/闪退

App 未签名。从浏览器下载的安装包带 `com.apple.quarantine` 隔离属性，macOS 26 上 Gatekeeper 对这类 App 直接 SIGKILL：双击无反应、无弹窗、无崩溃报告（直接执行二进制可见退出码 137）。放行方式任选其一：

```bash
# 方式一：移除隔离属性（推荐）
xattr -dr com.apple.quarantine "/Applications/DeepSeek Harness.app"

# 方式二：若移除后 Helper/框架仍报封签错误（sealed resources），本地 ad-hoc 重签
codesign --force --deep -s - "/Applications/DeepSeek Harness.app"
```

或在「系统设置 → 隐私与安全性」点「仍要打开」（若出现该条目）。根治需签名构建（Developer ID + notarize），见「自动更新」节的说明。

## 工作方式

- 主进程预分配一个回环空闲端口，spawn `dsh web --no-open --port <p>`，轮询就绪后把窗口切到 `http://127.0.0.1:<p>`。
- 打包后的 App 用**自身二进制**（`ELECTRON_RUN_AS_NODE=1` + `--expose-internals`）运行内置的 dsh，用户机器不需要 Node。
- dsh runtime 以 tarball 随安装包分发，首启解压到 `<userData>/dsh-runtime/<version>/`，后续启动复用；版本由 `package.json` 的 `config.dshVersion` 锁定。
- 退出走进程组信号（SIGTERM → 6s → SIGKILL），不残留 dsh 进程。
- sidecar 崩溃时日志落盘到 `<userData>/logs/dsh-<时间戳>.log`（保留最近 20 份），错误页可一键定位。
- dsh 以启动 cwd 为初始 workspace 根（默认 `~`，可用 `DSH_WORKSPACE` 覆盖）；workspace 的选择与切换由 dsh Web UI 自带的管理界面完成，App 不重复提供。
- 关窗不退出：App 驻留系统托盘（菜单栏图标），dsh 后台继续运行；托盘菜单提供「打开主窗口 / 重启 dsh 服务 / 检查更新… / 退出」（Windows 左键点托盘直接唤起窗口，macOS 点按即弹菜单）。真正退出（托盘「退出」/`Cmd+Q`）才回收 sidecar。

## 环境要求

- Node.js ≥ 22.12（开发/构建机；最终用户无需）
- pnpm ≥ 11

## 常用命令

```bash
pnpm install        # 安装依赖
pnpm dev            # 开发模式（HMR）
pnpm typecheck      # TS7 (tsc) 类型检查
pnpm lint           # ESLint
pnpm prepare:dsh    # 生成 build/dsh-runtime-<version>.tgz（pnpm hoisted 安装锁定版本的 dsh）
pnpm build:unpack   # 打包未分发的目录版（mac: dist/mac-arm64/）
pnpm build:mac      # macOS 安装包
pnpm build:win      # Windows 安装包
pnpm build:linux    # Linux 安装包
```

## 自动更新

- 发布源为 GitHub Releases（`electron-builder.yml` 的 `publish` 段，仓库 `BoltDoggy/dsh-desktop`；dev 调试用 `dev-app-update.yml`）。
- 打包 App 启动 10 秒后静默检查，此后每 6 小时复查；下载完成后弹窗「重启并安装」（安装前先回收 sidecar）。文件菜单「检查更新…」可手动触发，结果有弹窗反馈。dev 模式自动禁用。
- CI（`.github/workflows/build.yml`）：push 到 main / PR / 手动触发 → lint + typecheck + 三平台打包，产物上传为 workflow artifacts；push `v*` tag → 自动发布到 GitHub Releases。
- 发布新版：改 `package.json` 版本 → 提交并打 tag（`v1.0.1`，须与版本号一致，CI 会校验）→ push tag，GitHub Actions 三平台构建并发布；无需本地 `GH_TOKEN` 手动 publish。macOS **应用更新需签名构建**（Developer ID + notarize），未签名构建只会把更新错误写进日志。
- 当前 App 未签名：更新通道已接线并验证错误路径（无 release 时静默记录，不影响使用）。

## 开发

dev 模式下 sidecar 启动顺序：`DSH_COMMAND`（显式覆盖）→ 打包 runtime（若存在）→ `npx -y @deepseek-ai/dsh`（冷启动会先下载，慢网络下可能数分钟）。

常用环境变量：

| 变量 | 作用 |
|---|---|
| `DSH_COMMAND` | 覆盖 dsh 启动命令（空格分词），如指向本地安装或源码 checkout：`DSH_COMMAND="node --import tsx/esm /path/to/deepseek-harness/apps/cli/src/bin.ts"` |
| `DSH_WORKSPACE` | sidecar 的 cwd，即 dsh 初始 workspace 根 |
| `DSH_HOME` | dsh 的 home 目录（profile、凭据、配置）；缺省 `~/.dsh`，调试时建议隔离 |

凭据沿用 dsh 自身的解析链（环境变量 → `$DSH_HOME/.credentials.yaml` → cwd `.env` → `$DSH_HOME/.env`），App 不代理 API Key。

### 升级 dsh

改 `package.json` 的 `config.dshVersion`，重跑 `pnpm prepare:dsh` 重新打包。dsh 处于 developer preview，升级前建议先在上游 changelog 里确认 CLI 面（`web`/`--port`/`--no-open`/信号语义）没有破坏性变化。

### 工具链说明

- TypeScript 7（Go 编译器）负责 `tsc`；`typescript-eslint` 依赖 TS6 API（`typescript` 别名到 `@typescript/typescript6`，另以 `typescript-7` 别名提供真 TS7）。typescript-eslint 支持 7.1 后可去掉别名。
- vite 8（Rolldown）+ electron-vite 6 beta + @vitejs/plugin-react 6。

## 项目结构

```
src/
├── main/          # Electron 主进程
│   ├── index.ts   # 窗口/生命周期/IPC 接线
│   ├── dsh.ts     # sidecar 管理器（端口、spawn、就绪探测、进程组回收、runtime 解压）
│   ├── updater.ts # 自动更新（GitHub Releases）
│   └── tray.ts    # 托盘（关窗驻留 + 托盘菜单）
├── preload/       # contextBridge：window.api.dsh（状态/重启/订阅）
├── renderer/      # 启动页/错误页（React）；正常态由主进程 loadURL 切到 dsh UI
└── shared/        # 跨进程共享类型
scripts/
└── prepare-dsh-runtime.mjs  # 生成随包分发的 dsh runtime tarball
```

## 已验收（macOS arm64）

- dev 与打包 App：sidecar ready → UI 可用（HTTP 200）
- 打包 App 冷启动：自动解压 runtime → sidecar 跑在 App 二进制下 → 正常服务
- 退出（含 macOS quit 路径）：无残留 dsh 进程
- sidecar 崩溃：窗口切回错误页，展示日志尾部并可重启

Windows/Linux 打包路径已接线但未在本机验证。
