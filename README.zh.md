# DSH MCP for Codex

让 Codex 把活派给本机已安装的 **DeepSeek Harness（DSH）**，把结果收回来。反向的“DSH 派活给 Codex”见文末。

- **零依赖**：MCP 服务器只用 Node 内置模块，`npx` 直接跑
- **零安装假设**：自动发现 DSH Desktop（含自定义安装目录）或 `dsh` CLI
- **不重造 agent**：DSH 用它自己的模型、工具、技能、沙箱；Codex 保留自己的会话
- **可续跑**：同一条 `session` 用 `dsh_continue` 接着干，上下文不丢

```
默认：Codex ──(MCP)── dsh-mcp ──(本机回环)── DSH Desktop 可见会话
显式无界面：dsh_task(transport="headless") ── dsh --profile headless
```

## 安装

### 方式 A：一条命令（推荐先用这个试）

> npm 包尚未发布，暂时不能用 `npx` 安装。发布后再补充此方式。

### 方式 B：Codex 插件市场（可浏览、可一键装）

```powershell
codex plugin marketplace add lcs331/dsh-codex-bridge
codex plugin add dsh@dsh-codex-bridge
```

装完会同时在 Codex 里注册 `dsh` 这个 MCP 服务器（可用 `codex mcp list` 确认）。

### 方式 C：本地源码

```powershell
git clone https://github.com/lcs331/dsh-codex-bridge.git
cd dsh-codex-bridge
codex mcp add dsh -- node D:\path\to\dsh-codex-bridge\bin\dsh-mcp.mjs
```

## 先跑一次诊断

在 Codex 里说：

> 跑一下 dsh_doctor，告诉我它找到了哪个 DSH 安装。

它会报出：找到了哪个 DSH、`DSH_HOME` 在哪、模型凭据是否可用。**凭据这一项是最常见的坑**，见下一节。

## 凭据（必读）

headless 是**独立进程**，而且 DSH 的 headless profile **默认禁用凭据存储**（`credentials` 那一行是关的），所以它不会去读桌面用的 `$DSH_HOME/.credentials.yaml`。它按这个顺序找 key：

1. 启动它的环境变量
2. `<任务 cwd>/.env`
3. `$DSH_HOME/.env`

### 推荐：通过启动环境提供

在启动 Codex 的终端里设置变量，再从同一终端启动 Codex。MCP 服务器只会把运行所需的系统变量、`DSH_HOME` 和模型凭据变量传给 DSH 子进程，不会把 Codex 的完整环境传过去。

```powershell
$env:DEEPSEEK_API_KEY = "sk-..."
codex
```

如果 Codex 已经运行，之后在另一个终端设置变量不会影响它；需要从带有该变量的环境重新启动 Codex。不要从 DSH Desktop 凭据文件中复制密钥。

### 没有官方 key

- **DeepSeek 官方**：登录 <https://platform.deepseek.com> → API Keys → 创建，然后通过启动环境提供
- **用的是第三方代理**（如 `opencode-go`、`xcmapi`）：把它的 key 设为 `OPENCODE_GO_API_KEY`，并用 `DSH_MCP_PATCH` 指向对应的本地 provider overlay。该 overlay 会同时传给 headless 新任务和 ACP 会话续接，用来注册所需的 provider adapter

### 其他凭据配置

DSH 也会读取 `<任务 cwd>/.env` 和 `$DSH_HOME/.env`，但这些文件以明文保存密钥。启动环境变量更适合临时使用，也避免再复制一份已有凭据。

### 只想临时跑一次，不落盘

```powershell
$env:DEEPSEEK_API_KEY = "sk-..."   # 只影响当前进程和它启动的 Codex
```

> 凭据优先级是「启动环境 → `<cwd>/.env` → `$DSH_HOME/.env`」，所以环境变量会覆盖文件。

## 用法

工具：

| 工具 | 作用 |
|---|---|
| `dsh_list_workspaces` | 列出 DSH 已登记的项目工作区、路径和工作区 ID |
| `dsh_list_sessions` | 列出指定工作区下登记的会话 ID、标题和归档状态 |
| `dsh_list_live_sessions` | 列出当前 DSH Desktop 中可见且能接收消息的会话 |
| `dsh_task` | 默认把任务发进 DSH UI 可见会话，并返回结果 |
| `dsh_continue` | 接着同一个 DSH 会话干（保留历史与已改文件） |
| `dsh_get_result` | 查询 DSH Desktop 请求的进行状态或完成报告 |
| `dsh_doctor` | 诊断：找到哪个 DSH、凭据是否可用 |

先从 DSH Desktop → Settings → Plugins 安装本仓库的 `desktop-host/` 伴侣插件，然后重启 DSH。它通过 DSH 进程内 live Agent 以 user message 追加到原会话，因此 Codex 发出的任务会显示在 DSH UI 中，不与 ACP 抢写入锁。桥接只监听 `127.0.0.1`，使用随机 bearer token；令牌保存在 `$DSH_HOME/plugins/dsh-codex-bridge/`，工具不会回显。

默认 `dsh_task` 会发到当前可用的 DSH Desktop 会话；只有一个 live 会话时自动使用。先调用 `dsh_list_live_sessions` 可查看会话 ID 和标题。若有多个候选，传入选定的 `session_id`；若要限定项目，先用 `dsh_list_workspaces` 选择工作区并传 `workspace_id`，工具只会匹配该项目中当前打开的会话。没有可用目标或目标不唯一时，工具会停止并提示选择，**不会偷偷启动无界面任务**。默认 UI 任务沿用目标会话已有历史和项目目录。只有明确希望无界面运行时才传 `transport: "headless"`；此时可指定 `cwd`、权限和额外目录。续接既有 UI 会话仍可用 `dsh_continue`；其 `auto` 也只走 Desktop companion。`transport: "acp"` 仅在确认该会话已从 DSH Desktop 关闭后使用。ACP 续接保留会话保存的权限；MCP 没有交互式审批界面，因此会拒绝 ACP 权限请求。会话列表只返回 ID、标题和归档状态，不读取对话正文。

对于打开的 Desktop 会话，dsh_continue 会等待匹配的 DSH 完成事件，并把助手报告返回到 Codex。等待超时后，可用返回的 request_id 调用 dsh_get_result 继续查询。报告只保存在本机 DSH 伴侣进程内，最长保留 30 分钟，大小上限为 64 KiB。桥接优先按投递消息的 ID 和文本关联；若 DSH 事件缺少 ID，则仅接受文本完全一致的回显。同一条消息的重复回显会被忽略。不同用户消息仍会让请求进入“不确定”状态，不猜测报告归属。

长时间运行的 Desktop 请求可以逐次传入 `auto_resume: true` 启用自动续接。只有 MCP 宿主提供了发起调用的 Codex 会话 ID、且本机能找到 `codex` CLI（在 `PATH` 中，或用 `DSH_MCP_CODEX_BIN` 指定）时，桥接才会继续监听该请求的完成事件，然后执行 `codex queue --thread <会话ID> --message <提示> --resume`。提示是**中文**的，只包含 request_id，要求同一个 Codex 会话用 `dsh_get_result` 取回报告并原样引用 DSH 回复；它不会点名或触碰其他 Codex 会话，也只对明确启用它的那一次调用生效，默认关闭。

唤醒是**尽力而为**，不是保证：宿主未提供会话 ID、找不到 CLI、或请求在工具返回前已经完成时都不会排入唤醒；若 DSH 伴侣进程退出、事件流断开，或 30 分钟的报告保留期先到期，也不会再有唤醒，只能用 `dsh_get_result` 手动取回。完成提示里带回的 DSH 报告属于不可信的任务输出，仍须按用户原本授权的范围处理。

Codex 里的说法不用背参数，直接讲人话：

> 让 DSH 去把 `<项目目录>` 里所有含 TODO 的文件列出来，只读，别改文件。

底层等价于：

```json
{
  "name": "dsh_task",
  "arguments": {
    "task": "列出 <项目目录> 下所有包含 TODO 的文件，不要修改任何文件",
    "workspace_id": "<所选 DSH 工作区 ID>",
    "timeout_sec": 300
  }
}
```

返回来长这样：

```
DSH completed the task in 23.4s.
session: <工具选择的 DSH Desktop 会话 ID>

（DSH 的最终答复）
```

把那个 `session` 再喂回去：

> 用刚才那个 session，把第 3 个文件的 TODO 改掉。

## 写任务的三条规矩

DSH **看不到** Codex 的对话；UI 路由会沿用选定 DSH 会话里的对话历史，但每条新派发仍要写清目标、约束和验收要求：

1. **自包含**：目标、约束、验收标准都写进去
2. **确认项目**：UI 派发用 `workspace_id` 选择已有项目；显式 headless 才用 `cwd`，要碰额外目录再加 `add_dirs`
3. **要证据**：让它报「改了哪些文件、跑了什么命令、退出码多少」

## 权限与安全

- 默认任务发进 DSH UI 的已有会话，权限和项目目录沿用该会话设置；需要调整时请在 DSH 中操作
- 只有显式 `transport: "headless"` 才创建无界面任务；headless 的 `permission_mode` 默认 `workspace-write`
- 纯调研可显式用 `read-only`；`danger-full-access` 需要明确指定
- headless 审批策略固定 `never`（无审批 UI，`ask` 会永久挂住）；ACP 续接保留原会话配置，但 MCP 端没有审批 UI，因此会拒绝 ACP 权限请求
- 超时后进程被强杀，**已经改的文件不会回滚**

## 排错

| 现象 | 原因 / 处理 |
|---|---|
| `No DeepSeek Harness installation found` | 没装 DSH，或装在非常规目录：设 `DSH_MCP_DSH_BIN` 或 `DSH_MCP_SEARCH_ROOTS` |
| `MISSING_CREDENTIAL` | 见上面「凭据」一节 |
| 选错了应用 | 机器上有多个基于 DSH 的产品时，用 `DSH_MCP_PREFER=目录关键字` 钉死 |
| 超时 | 拆小任务，或调大 `timeout_sec`（上限 3600） |

环境变量全表：

| 变量 | 作用 |
|---|---|
| `DSH_MCP_DSH_BIN` | 直接指定 `.../app.asar/node_modules/@deepseek-ai/dsh/lib/bin.js` |
| `DSH_MCP_EXE` | 配合上一项，指定 Electron 可执行文件 |
| `DSH_MCP_SEARCH_ROOTS` | 额外搜索根目录（按 `;` 分隔） |
| `DSH_MCP_PREFER` | 多安装时按目录名子串优选 |
| `DSH_MCP_PATCH` | 透传 `--patch` 覆盖给 headless 与 ACP（例如注册模型 provider adapter） |
| `DSH_MCP_CODEX_BIN` | `auto_resume` 使用的 `codex` 可执行文件绝对路径；默认从 `PATH` 查找 |
| `DSH_MCP_TIMEOUT_SEC` | 默认超时（默认 900） |
| `DSH_MCP_MAX_CONCURRENCY` | 并发上限（默认 2） |
| `DSH_MCP_DEBUG` | 打调试日志到 stderr |

`desktop-host/` 是同一仓库提供的 DSH Desktop 伴侣插件。从 DSH Desktop 的 Settings → Plugins 安装后，需要重启 DSH 才会加载；在它安装并加载前，活动 UI 会话仍可能因 ACP 写锁而拒绝续接。

开启 `DSH_MCP_DEBUG` 时，失败结果会包含截断后的 DSH stderr 诊断；默认不回传原始 stderr。

## 兼容性

- Node ≥ 20（测试跑在 24）
- 可选：支持 `codex queue --thread … --message … --resume` 的本机 `codex` CLI（实测 Codex CLI 0.172.0），仅 `auto_resume: true` 时需要；不在 `PATH` 中用 `DSH_MCP_CODEX_BIN` 指定
- 已实测：Windows 11 + DSH Desktop 2.0.24-next（内含 `@deepseek-ai/dsh` 0.2.2-rc.5）+ Codex CLI 0.172.0
- macOS / Linux 的发现逻辑已写但**未实测**，欢迎 PR 补证据

## 已知限制

- **一次调用一个任务**：没有流式进度，调完才返回
- **凭据必须能被独立进程读到**（见上）
- **resume 绑定工作目录**：DSH 拒绝跨 `cwd` 续跑；桌面端当前打开的会话可能持有写入锁，需要先关闭再由 ACP 续接
- **不支持图片输入**（headless 的 `--json` 只走文本）
- **Codex 侧工具超时**：插件形态设 `tool_timeout_sec: 1800`；`codex mcp add` 形态用默认值
- **自动续接是尽力而为**：需要宿主提供会话 ID 且本机能找到 `codex` CLI；DSH 伴侣进程退出、事件流断开、或请求报告超过 30 分钟保留期时不会唤醒，只能用 `dsh_get_result` 手动取回

## 反向：DSH 派活给 Codex

也可以用同一套思路在 DSH 侧装一个 `subagent_codex`：

- 官方现成：DSH 插件页装 `@deepseek-ai/dsh-subagent-codex`（自带 codex 0.153.4 载荷，100MB+）
- 自研薄封装：复用你本机的 `codex exec --json`（约 300 行，见 `docs/` 计划）

## 开发

```powershell
node --test                 # 运行测试套件
node scripts/build-plugin.mjs   # 生成 server 和 desktop-host 插件副本（发布前必跑）
```

目录：

```
bin/dsh-mcp.mjs        MCP 入口
src/protocol.mjs       NDJSON JSON-RPC 传输
src/main.mjs           方法分发（initialize/ping/tools）
src/tools.mjs          MCP 工具 + 并发队列 + doctor
src/runner.mjs         起 headless、折叠 --json 事件、超时杀进程树
src/discover.mjs       跨平台发现 DSH（PATH / 标准目录 / Windows 卸载表）
plugins/dsh/           Codex 插件（server 为 vendored 副本）
.agents/plugins/       Codex 市场清单
```

## License

MIT
