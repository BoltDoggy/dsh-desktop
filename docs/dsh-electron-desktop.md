# 用 Electron 为 DeepSeek Harness（dsh）做桌面 App — 设计方案

> 状态：提案（未实施）
> 调研基于 deepseek-harness 仓库 `master` 分支（2026-08 快照，版本 `0.1.1-rc.2`，developer preview 阶段）
> 上游仓库：<https://github.com/deepseek-ai/deepseek-harness>

## 1. 背景

DeepSeek Harness（`dsh`）目前唯一的 GUI 形态是本地 Web 服务：

```sh
npx @deepseek-ai/dsh web        # 等价于 dsh --profile web
```

- 默认监听 `http://127.0.0.1:3080`，并在本机启动时自动用默认浏览器打开（SSH 环境只打印 URL）。
- Web 前端（`apps/web`，Vite 构建的 SPA）由 `dsh web` 进程内置的 HTTP 服务器（`dsh-host-webserver`）直接托管，前后端同进程。

目标：做一个 Electron 桌面 App，让用户双击图标即可使用 dsh 的 Web UI，无需手动执行 CLI。

### 上游调研得到的关键事实

这些事实决定了方案的边界（引用均为上游仓库路径）：

| 事实 | 出处 |
|---|---|
| Web 应用支持 `--host`、`--port`、可重复 `--trusted-host`、`--no-open`；`--no-open` 仅对本次调用关闭浏览器交接 | `apps/cli/reference/README.zh.md` |
| CLI **有意不支持** `--host 0.0.0.0`（用法错误退出），只能绑定回环地址 | 同上 |
| 收到 SIGINT/SIGTERM 后插件树最多 5 秒完成优雅 dispose；SIGTERM 退出码 0，SIGINT 退出码 130；第二次信号立即强杀 | 同上 |
| `web`/`headless` profile 首次使用时从随附模板自动初始化到 `$DSH_HOME/profiles/<name>` | `apps/cli/README.zh.md` |
| 运行命令时所在目录（cwd）即默认 workspace 根目录；启动时从 cwd 加载 `AGENTS.md`/`CLAUDE.md` | `apps/cli/reference/README.zh.md` |
| 凭据依次从继承环境、`$DSH_HOME/.credentials.yaml`、cwd 的 `.env`、`$DSH_HOME/.env` 解析 | 同上 |
| Web 服务器配置 `port: 0` 可请求 OS 分配端口，`ctx.webServer.port` 可读到实际端口；URL 行归 shell 所有（即打印到 stdout） | `docs/subsystems/web-server.zh.md`、`packages/host/webserver` |
| **上游架构文档明确预留了 Electron 路径**：「该服务器只服务浏览器：Electron 通过 `file://` 加载已构建文件，并经 IPC 桥接发送 fetch 请求，不使用本服务器」 | `docs/subsystems/web-server.zh.md` |
| dsh 处于 developer preview，官方声明「THERE WILL BE COMPATIBILITY-BREAKING CHANGES」 | 仓库 README |

## 2. 方案对比

### 方案 A：Sidecar 进程 + 加载本地 URL（推荐先做）

Electron 主进程作为**监督进程**，spawn 一个 `dsh web --no-open` 子进程，`BrowserWindow` 直接 `loadURL('http://127.0.0.1:<port>')`。

```
┌────────────────────────── Electron App ──────────────────────────┐
│  主进程 (Node)                       渲染进程 (Chromium)          │
│  ┌──────────────────┐               ┌──────────────────────┐    │
│  │ 选空闲端口         │   loadURL    │  dsh Web UI (SPA)    │    │
│  │ spawn dsh web ────┼────────────► │  http://127.0.0.1:p  │    │
│  │ --no-open --port p│               └──────────┬───────────┘    │
│  │ stdout 解析/健康轮询│                          │ HTTP + WS      │
│  │ SIGTERM/SIGKILL   │                          ▼                │
│  └─────────┬─────────┘               ┌──────────────────────┐    │
└────────────┼─────────────────────────│ dsh 子进程 (Node)     │────┘
             └────────────────────────►│ web profile, agent   │
                     stdin/stdout       │ loop, SQLite, 工具    │
```

- 优点：改动最小、完全复用 dsh 现有发布物（`npx @deepseek-ai/dsh`）、前端零改动、dsh 升级只需换依赖版本。
- 缺点：每次启动多一个监听端口的本地服务；需要随 app 分发 Node 运行时或依赖系统 Node（见 §4.4）。

### 方案 B：深度集成 — `file://` + IPC 桥接（上游预留路径，远期）

按 `docs/subsystems/web-server.zh.md` 描述的目标形态：Electron 不用 dsh 的 HTTP 服务器，而是：

1. 把 `@deepseek-ai/dsh-web-frontend` 的 `dist/` 作为静态资源打进 app，`BrowserWindow` 从 `file://` 加载；
2. dsh 宿主逻辑（agent loop、会话、工具）仍在 Node 侧运行，但以 in-process 插件或自定义进程形态嵌入 Electron 主进程；
3. 前端的 `/api` fetch 与 WebSocket 通过 preload 暴露的 IPC 桥接转发到主进程，替换掉 `packages/client/connection` 的 HTTP/WebSocket transport。

- 优点：零监听端口、无「本地服务被其他页面访问」的面、进程模型最干净，也是上游架构演进方向。
- 缺点：需要改造/替换 `dsh-client-web` 的 connection 层以支持 IPC transport，并跟随上游 `@deepseek-ai/dsh-client-*` 系列包的 breaking changes。developer preview 阶段维护成本高。
- 结论：**不作为首期目标**。首期用方案 A，等 dsh 的 client/server seam（`gui-web-client-architecture`）稳定后再评估迁移。

### 方案 C：纯浏览器壳（不考虑）

只开一个 `BrowserWindow` 加载某个已运行的 URL、不管理 dsh 进程 —— 等于把 CLI 步骤留给用户，不满足「双击即用」的目标。

## 3. 推荐架构（方案 A 详设）

### 3.1 进程与生命周期

| 阶段 | 行为 |
|---|---|
| 启动 | `app.requestSingleInstanceLock()` 防多开（同一 profile 重复 boot 会有配置监视器/端口竞争，桌面端应避免） |
| 主进程 ready 后 | 选定端口（见 §3.2）→ spawn `dsh web --no-open --port <p>` → 等 ready（见 §3.3）→ `mainWindow.loadURL(...)` |
| dsh 崩溃/退出 | 主进程捕获 `exit` 事件，渲染进程显示错误页（含 dsh stderr 尾部日志）+「重启」按钮 |
| 用户关窗/退出 app | `app.on('before-quit'/'will-quit')` 中向子进程发 `SIGTERM`，等待最多 6 秒（上游优雅 dispose 上限 5 秒），超时 `SIGKILL`。注意上游语义：第二次信号即强杀，所以我们自己控制节奏，只发一次 SIGTERM 再兜底 SIGKILL，不重复发信号 |
| macOS 关窗不退出 | 保持 dsh 运行（M3 已加托盘），真正 quit 时才回收子进程 |

关键点：**dsh 子进程的 stdin 保持打开**（部分 CLI 依赖 stdin 的 TTY 判断，且避免 EOF 触发意外退出）；`--no-open` 必传，否则每次启动都会抢用户的默认浏览器。

**M1 实施补充（验收中发现，已实测 macOS）：**

- **进程组信号是必须的**：npm 生态的 `.bin/dsh`、`npx` 等 launcher shim 都用 `spawn+wait` 而非 `exec`，SIGTERM 发给 shim 只打死 shim、真正 CLI 成孤儿。POSIX 上以 `detached: true` 建独立进程组，`teardown` 用 `process.kill(-pid, signal)` 杀整组；Windows 上用 `taskkill /pid <p> /T /F`。
- **冷启动 npx 下载极慢**：慢网络下 `npx -y @deepseek-ai/dsh` 首次下载（455 个包）实测 11 分钟，就绪探测超时须按 5 分钟起步（M1 代码用 300 秒），dev 时建议先全局装好 dsh 再用 `DSH_COMMAND` 指向真实 bin。
- **stdout URL 行格式**（实测）：`dsh web: http://127.0.0.1:<port>`，可用来交叉校验端口。

### 3.2 端口选择

两种方式，推荐 1 为主、2 为兜底校验：

1. **主进程自己选**：用 `net.createServer().listen(0)` 拿一个 OS 分配的空闲端口，关闭后把该端口传给 `--port`。本地单用户场景竞态窗口可忽略，实现最简单。
2. **解析 stdout**：dsh 在完整配置树结算后会把规范宿主机 URL 打印到 stdout（`packages/host/webserver` 的约定：「URL 行归 shell 所有」）。主进程逐行解析该 URL 并校验端口一致，顺带能捕获启动错误。

### 3.3 就绪探测

`loadURL` 前轮询 `http://127.0.0.1:<p>/`（HEAD/GET，间隔 100–200ms，总超时 30–60 秒）。首启时 dsh 会自动初始化 `web` profile（复制模板 + 可能安装依赖），耗时明显长于后续启动，加载页需要区分「初始化中 / 启动中 / 失败」。

### 3.4 安全

- dsh 只绑定回环地址（CLI 层面强制，`--host 0.0.0.0` 会被拒绝），不引入额外的网络暴露。
- `BrowserWindow` 沿用当前模板的安全默认值：`contextIsolation: true`、不开 `nodeIntegration`、preload 走 `contextBridge`。
- 屏蔽窗口内导航：`webContents.setWindowOpenHandler` 已用 `shell.openExternal` 处理外链（当前模板已实现）；再拦截 `will-navigate`，仅允许 `http://127.0.0.1:<port>` 前缀。
- 不需要 `--trusted-host`（那是给 `/api` 信任围栏添加部署反向代理 authority 用的；回环默认可达）。
- 不修改 dsh 的 CSP（index.html 由上游提供）。

### 3.5 Workspace（工作目录）与 DSH_HOME

- dsh 以 **cwd 为默认 workspace 根**，并读取其中的 `AGENTS.md`/`CLAUDE.md`。
- 通过设置 `DSH_HOME` 环境变量可以把 profile/凭据/配置定向到 App 自管理的目录（如 `app.getPath('userData')`）。首期建议**不隔离**、沿用用户已有的 `~/.dsh`（dsh CLI 用户可无缝共享配置与凭据），仅 dev 调试时用独立 `DSH_HOME`。

**M3 实施记录（workspace 选择/切换，2026-08；已移除，保留决策记录）：**

- 曾实现壳层的 workspace 选择：应用菜单「选择工作区…」+ 启动/错误页工作区条 + `<userData>/workspace.json` 持久化 + `setWorkspace()` 以新 cwd 重启 sidecar。
- **后经实证移除**（2026-08）：dsh Web UI 自带完整的 workspace 管理——侧边栏 WorkspacePicker（`dsh-client-ui-workspace`）、空态「选择工作区」/「添加工作区」入口、OS 原生目录选择器（`dsh-host-directory-picker-native`，macOS 走 osascript）与应用内浏览选择器（`-browse`），workspace 记录持久化在 `workspaces` 域表（`dsh-workspace`）。壳层选择器完全冗余，已删。
- 保留的部分：sidecar cwd = `DSH_WORKSPACE ?? ~`（dsh 的初始 workspace 仍以 cwd 为根）；`DshManager` 的 restart 串行化 + 世代计数竞态防护（错误页「重新启动」仍依赖）；菜单「重启 dsh 服务」（`Cmd/Ctrl+Alt+R`）。
- **并发防护**：`restart` 经 promise 链串行化（并发调用排队）；`doStart` 引入世代计数，被取代的启动在端口分配后与就绪竞态结算后各检查一次世代，不再向新启动覆盖状态；旧子进程的 `exit` 事件以 `this.child !== child` 过滤，不会误报 crashed。（防护与 workspace 切换一起引入，切换移除后仍服务于错误页「重新启动」/菜单重启。）

### 3.6 凭据与首启引导

- 桌面 App 不代理 API Key 的存储，直接复用 dsh 的解析链（环境变量 → `$DSH_HOME/.credentials.yaml` → cwd `.env` → `$DSH_HOME/.env`）。
- 首启检测：spawn 前探测 `DEEPSEEK_API_KEY` 是否存在/`.credentials.yaml` 是否非空，缺失时在 App 内展示引导（让用户在终端跑一次 `dsh` 登录，或提供写入 `.credentials.yaml` 的表单——**仅存文件，不缓存明文**）。

**M3 实施记录（凭据引导 + 崩溃日志落盘，2026-08）：**

- **凭据引导（已移除）**：曾按本节实现启动页探测 + 提示，后确认 dsh Web UI 自带首启引导，壳层再提示属冗余，已删（2026-08）。本节保留为「不做」的决策记录：App 始终不代理、不存储 Key，缺凭据时由 dsh UI 自行引导。
- **崩溃日志落盘**：状态转 `crashed` 时把内存 log tail 写到 `<userData>/logs/dsh-<时间戳>.log`（保留最近 20 份，`dsh-*.log` 按名排序轮转）；错误页显示保存路径并附「打开位置」（`shell.showItemInFolder`）。

### 3.7 与当前模板（本项目）的落地改动清单

当前仓库是标准 electron-vite + React 模板，需要的改动集中在主进程：

| 文件 | 改动 |
|---|---|
| `src/main/dsh.ts`（新增） | dsh 子进程管理器：解析 dsh 可执行入口、选端口、spawn、stdout 日志环形缓冲、ready 探测、SIGTERM→SIGKILL 回收 |
| `src/main/index.ts` | `whenReady` 里接入管理器后再 `createWindow`；`before-quit` 回收；`second-instance` 聚焦已有窗口 |
| `src/renderer/` | 新增启动/错误页（复用现有 React 栈）；正常态直接 `loadURL` dsh 地址（此场景下 renderer 可视为主进程控制的「远程页」） |
| `src/preload/` | 仅为启动/错误页暴露最小 IPC（读日志、重试），正常态页面不需要 preload |
| `electron-builder.yml` | `extraResources` 打包 dsh 运行时（见 §4.4）；`productName`/`appId`/图标按品牌调整 |
| `package.json` | 新增 `@deepseek-ai/dsh` 依赖（若采用随包分发） |

### 3.8 开发模式

- `pnpm dev`（electron-vite）时，主进程直接 spawn 用户全局/本地安装的 `npx @deepseek-ai/dsh web --no-open --port <p>`，便于同时调试两侧。
- 需要调试 dsh 本身时，clone 上游仓库 `pnpm install && pnpm run build`，把子进程命令换成 `node --import tsx/esm apps/cli/src/bin.ts web --no-open`（上游 README 的源码执行方式），并设独立 `DSH_HOME`。

## 4. 分发：Node 运行时从哪来

dsh 是 Node CLI，Electron App 必须解决「用户机器没有 Node」的问题。三个选项：

### 4.1 依赖系统 Node（仅适合内测）

要求用户自装 Node.js，App 内 `node -v` 探测并引导。零打包成本，但违背「双击即用」。

### 4.2 用 Electron 自带 Node 跑 sidecar（推荐）

`process.execPath` 即 Electron 二进制，设 `ELECTRON_RUN_AS_NODE=1` 后它就是一台普通 Node：

```ts
const child = spawn(process.execPath, [dshBinJs, 'web', '--no-open', '--port', String(port)], {
  cwd: workspaceDir,
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  stdio: ['ignore', 'pipe', 'pipe'] // stdin 实际建议 'pipe' 并保持不写
})
```

`@deepseek-ai/dsh` 作为 App 依赖安装，`electron-builder` 用 `extraResources` + `asarUnpack` 把其 `lib/`（CLI 构建产物 `apps/cli/lib/bin.js` 的发布形态）带进安装包，主进程按 `process.resourcesPath` 解析入口。

版本已验证（2026-08）：本项目 Electron 39.8.10 内置 Node 22.22.1，满足 dsh 的 `engines` 要求（`^22.19.0 || >=24.0.0`）；最终用户机器无需安装任何 Node，开发/构建机仍需 Node 跑 pnpm/electron-builder 工具链。注意 Electron 大版本升级会连带内置 Node 大版本跳变，需重新对照 dsh 的 engines。

**M2 实施记录（已实测，2026-08）：**

- **原生模块 ABI 验证通过**：dsh 依赖闭包含 `node-pty`、`sharp`、`node-addon-require-builtin`（平台 prebuilt，均为 N-API），`node-pty` 在 Electron 内置 Node 下实际 spawn pty 成功；dsh 整体以 `ELECTRON_RUN_AS_NODE=1` 跑通并正常服务（HTTP 200）。§4.3 保底方案不需要。
- **必须传 `--expose-internals`**：web profile 的 HMR 接收器需要 Node 内部模块；官方 bin 在系统 Node 下经 `node-addon-require-builtin` 回退路径解析，但 Electron-as-Node 下该回退失效（实测报 `--expose-internals is required for HMR service`）。生产 spawn 恒传该 flag（cordis-plugin-loader 对 `process.execArgv.includes("--expose-internals")` 恒为快捷路径）。
- **extraResources 无法直接带 node_modules**：electron-builder 的 copier 对 `extraResources` **硬编码排除嵌套 `node_modules`**（实测：项目外目录同样被排除，`filter` 也无法重新包含）。落地方案：`scripts/prepare-dsh-runtime.mjs` 把完整 runtime（锁定版本来自 `package.json` 的 `config.dshVersion`，如 `0.1.1-rc.2`）打成单文件 `build/dsh-runtime-<version>.tgz`（~53MB）随 extraResources 分发，App 首启解压到 `<userData>/dsh-runtime/<version>/`（staging 目录 + rename 原子切换，版本号即陈旧检测），二次启动直接复用。
- **构建链路**：`pnpm prepare:dsh`（npm install + tar）→ `electron-vite build` → `electron-builder`。注意 unpacked 包的 `app.isPackaged` 为 false，运行时判断以「resources 下是否存在 tarball / 已解压 runtime」为准。

- 注意点 1：Electron 内嵌 Node 与官方 Node 存在 ABI 差异。若 dsh 依赖原生模块（其会话索引用到 SQLite —— 上游文档表述为「内存 SQLite」，若是 Node 22+ 内置 `node:sqlite` 则无此问题，若是 `better-sqlite3` 等需编译依赖，则要么走 electron-rebuild 要么放弃本方案）。**已验证：依赖闭包内原生模块均为 N-API，无 ABI 问题（见上文实施记录）。**
- 注意点 2（pnpm 依赖，已核实源码）：**只有 `dsh plugin`（树外插件管理）需要 pnpm，`dsh web` 普通启动完全不碰 pnpm**。`apps/cli/src/plugin.ts` 用 `spawnSync('pnpm', args, { cwd: profileDir })` 从 PATH 查找 pnpm，找不到时打印 `pnpm not found on PATH` 并以 127 优雅退出。首启的 profile 模板初始化（`initProfile`）只复制模板、写 manifest 和 `pnpm-workspace.yaml`，不执行 pnpm；内置组合包（`dsh-base`/`dsh-web-app`/`dsh-headless`）从 dsh 安装目录解析，由 dsh 自己维护 `$DSH_HOME/profiles/node_modules` 符号链接回退（`healProfilesModuleFallback`）。**结论：M1/M2 不需要内置 pnpm**，App 内不提供插件管理入口即可（或检测 PATH 无 pnpm 时置灰并引导用户去终端操作）。
- 注意点 3（若 M3+ 要在 App 内管理插件）：需把 pnpm 放进 sidecar 的 PATH（dsh 是按名 spawn 的）。两个途径：① pnpm 官方 standalone 二进制（内嵌自己的 Node）放 `extraResources`，注入 PATH —— 最稳；② 把 pnpm 作为 App 依赖、写一个名为 `pnpm` 的 shim 脚本（`process.execPath` + `ELECTRON_RUN_AS_NODE=1` 跑 pnpm 的 JS 入口）。注意 Electron 内置 Node **不含 corepack**（已验证 `require('corepack')` MODULE_NOT_FOUND），不能走 corepack 路线；且插件的 install/prepare 脚本（尤其 git-hosted，dsh 源码对此有专门提示）可能还需要 PATH 上有 `node`，届时同样需要 shim 并实测验证。

### 4.3 附带官方 Node 二进制（保底）

`extraResources` 里塞一个对应平台的官方 `node` 可执行文件 + dsh 的 npm 包，完全绕开 Electron ABI 问题。代价是安装包体积（压缩后约 +30–40 MB/平台）。作为 4.2 验证不通过时的回退。

## 5. 里程碑

| 阶段 | 内容 | 验收 |
|---|---|---|
| M1 最小壳 ✅ | §3.1–§3.4：spawn + `--no-open` + 端口/就绪管理 + 生命周期回收；dev 模式用系统 Node | `pnpm dev` 打开窗口即用 dsh Web UI；退出 App 后 `ps` 无残留 dsh 进程；杀掉子进程窗口显示错误页 |
| M2 可分发 ✅（核心） | §4.2 运行时打包（tarball + 首启解压）；三平台 `build:win/mac/linux`；auto-update 已接 GitHub Releases（`BoltDoggy/dsh-desktop`，见 README「自动更新」；macOS 应用更新需签名，待签名后端到端验证）；GitHub Actions 构建已接（`.github/workflows/build.yml`：push/PR 出 artifacts，`v*` tag 三平台发布 Releases；linux 去 snap——electron-updater 不支持 snap 更新且 CI 需破坏性 snapcraft）。**未完**：无 Node 干净虚拟机验证待做 | 打包 App 冷启动：解压 runtime → sidecar 在 App 自身二进制下 ready → HTTP 200 → 退出无残留；二次启动复用 runtime（均实测通过）；更新检查错误路径实测优雅降级（无 release 时仅记日志） |
| M3 桌面化 | workspace 选择/切换（不做——dsh Web UI 自带 workspace 管理，见 §3.5 决策记录）、首启凭据引导（不做——dsh Web UI 自带引导，见 §3.6 决策记录）、崩溃日志落盘（✅ userData/logs，留 20 份）、托盘/关窗驻留（✅ 三平台托盘：关窗驻留 + 菜单「打开主窗口/重启 dsh 服务/检查更新/退出」；Windows 左键点托盘唤起窗口，macOS 点按即菜单（设 context menu 后 click 事件不触发，平台惯例）；托盘创建失败或环境无系统托盘时回退为关窗即退出）、深色标题栏跟随（✅ macOS `hiddenInset` + 深色背景，traffic lights 内嵌） | 手工验收清单 |
| M4（可选） | 方案 B：`file://` + IPC transport，去端口 | 跟随上游 seam 稳定度另行立项 |

## 6. 风险与开放问题

1. **上游 breaking changes**：dsh 处于 developer preview，CLI flag、配置结构、前端包都可能变。对策：M1/M2 不碰内部 API，只用 documented CLI 面（`web`/`--port`/`--no-open`/SIGTERM）；锁死 dsh 版本，升级走 CI 冒烟。
2. **原生模块 ABI**（§4.2 注意点 1）：实施 M2 前必须验证。
3. **workspace 切换语义**（§3.5）：待读 dsh Web UI 的会话/workspace 文档验证。
4. **同 profile 并发 boot**：profile 目录有配置热重载监视器，多实例行为未验证 —— 单实例锁规避。
5. **stdout 协议依赖**：URL 打印行为不是稳定 API，解析失败要能降级到纯轮询（§3.2）。
6. **许可与署名**：上游 MIT，需在 About/ THIRD_PARTY_NOTICES 中携带 dsh 及其依赖声明。

## 7. 参考资料

- 上游 README（运行方式）：<https://github.com/deepseek-ai/deepseek-harness>
- CLI 行为参考（flags、信号、profile、凭据）：仓库 `apps/cli/reference/README.zh.md`
- Web 服务器子系统（含 Electron 预留路径、端口 0 语义）：仓库 `docs/subsystems/web-server.zh.md`
- Web 前端入口（`@deepseek-ai/dsh-web-frontend`，dist 由 `dsh web` 托管）：仓库 `apps/web/package.json`
