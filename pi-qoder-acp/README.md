# pi-qoder-acp

面向 [Pi Coding Agent](https://pi.dev)（`@earendil-works/pi-coding-agent >= 1.7.0`）的 **Qoder 国际版（Qoder Intl）** 一级模型提供方扩展，亦可通过 `site: "cn"` 切换国内版 `qodercn --acp`。通过本机官方 CLI 进程直连 ACP v1 协议，把 Pi 的工具调用桥接进 Qoder 会话，并提供积分倍率目录、实时额度查询、每日签到、无头浏览器授权链接登录、多账号隔离池和严格的 10605 风控防护。

- Provider ID：`qoder-intl`（可在配置中修改 `provider`）
- Pi API 标识：`qoder-acp`
- 许可证：MIT

## 前置要求

1. **Node.js `>= 22.19`** 与 **Pi CLI `>= 1.7.0`**（`@earendil-works/pi-coding-agent`，使用 `@earendil-works/pi-ai`）。
2. **官方 Qoder International CLI**（提供 `qoder` 可执行文件）：

   ```sh
   npm i -g @qoder-ai/qodercli
   # 或从 https://qoder.com 官方安装器安装，入口位于 ~/.qoder/entry/qoder
   qoder --version
   ```

3. （可选）macOS / Linux 自动查询积分额度使用 Python 3 标准库 `pty` 驱动官方交互式 `/usage` 命令，需本机具备 `python3`；不查询额度或仅进行 ACP 推理时不受影响。Windows 支持 ACP 推理，暂不支持自动 PTY `/usage` 读取。

扩展本身**零 runtime `dependencies`**，仅声明 `@earendil-works/pi-ai` 与 `@earendil-works/pi-coding-agent` 两个 `peerDependencies`。构建产物 `lib/` 随包分发（含 `lib/mcp-stdio.js` stdio 桥接脚本）。

## 安装

### 方式一：一键安装整个组合包（推荐）

```sh
pi install git:github.com/lili-luo/pi-extension-bundle
```

安装后模型选择器中提供 `qoder-intl/*` 模型（默认内置 9 款兜底模型，首次 ACP warmup 完成后自动替换为当前账号实时下发的全量目录）。

### 方式二：只启用 `pi-qoder-acp`

在 `~/.pi/agent/settings.json`（或项目级 `.pi/settings.json`）的 `packages` 中使用 `extensions` 过滤（相对仓库根目录，**不带**前导 `./`）：

```json
{
  "packages": [
    {
      "source": "git:github.com/lili-luo/pi-extension-bundle",
      "extensions": ["pi-qoder-acp/lib/index.js"]
    }
  ]
}
```

### 方式三：克隆仓库后安装单个子目录或单次试用

```sh
git clone https://github.com/lili-luo/pi-extension-bundle.git
cd pi-extension-bundle

pi install ./pi-qoder-acp
# 或者不写入配置，单次试用：
pi -e ./pi-qoder-acp --list-models
```

安装后可用 `pi --list-models` 检查 `qoder-intl/*` 模型，并在 Pi 内运行 `/qoder status` 查看 CLI 路径、版本与连接状态。

## 登录与首次使用

1. 若本机已在 `qoder` CLI 登录过，默认的 `system` 账号（`default`）会直接复用 `~/.qoder` 登录态。
2. 如需登录或增加独立账号（推荐在本机与无头 VPS 均使用内置授权链接流程）：

   ```text
   /qoder login default
   /qoder accounts add acc-work
   /qoder login acc-work
   ```

   命令会启动官方 `qoder login` 无头子进程（自动设置 `BROWSER=false` 避免弹浏览器），输出形如 `https://qoder.com/device/selectAccounts?...` 的授权链接。在手机或任意浏览器打开链接完成授权后，扩展轮询检测到凭据文件写入并自动触发模型目录刷新。
3. 运行 `/qoder refresh` 手动拉取实时模型目录并刷新所有已启用账号的积分额度。

## `/qoder` 命令速查表

| 命令 | 说明 |
|---|---|
| `/qoder` | 无参数且处于交互界面时打开 TUI 菜单；非交互模式下输出状态报告 |
| `/qoder status` | 查看 CLI 版本与路径、站点、MCP 传输模式、每账号并发上限、限流换号开关、活跃会话、账号列表与缓存剩余额度 |
| `/qoder quota [--force] [accountId]` | 调用 `runtime.creditsFor(...)` 读取 `/usage` 额度：套餐名称、剩余/已用/总积分、剩余百分比、下次重置/到期时间与套餐/附加包/团队资源包分项明细；`--force` 绕过 120s 缓存 |
| `/qoder login [accountId]` | 生成官方浏览器授权链接（默认 `default`），打印链接并轮询 `runtime.pollLogin(id)` 直至完成、过期或超时取消 |
| `/qoder models [list\|allow <ids...>\|reset]` | `list` 查看模型 ID、上下文窗口、支持思考档与积分倍率；`allow` 设置模型白名单；`reset` 清空白名单与隐藏规则 |
| `/qoder effort [low\|medium\|high\|max]` | 查看或设置默认思考强度（持久化并即时生效） |
| `/qoder context [auto\|900k\|512k\|256k\|200k\|1m]` | 选择上下文档位（交互模式直接弹出 `Auto (1M)` / `900K` / `512K` / `256K` / `200K` 选择器；底层 `qoder --acp` 始终静默保持 `--context-window 1000000`，仅调整 Pi 声明窗口与压缩阈值） |
| `/qoder mcp [auto\|http\|stdio]` | 设置工具桥 MCP 传输方式：`auto` 优先 HTTP、不可用时回退 stdio |
| `/qoder concurrency [1..16\|off\|0]` | 设置单账号最大并发请求数（默认 `2`）；`off`/`0` 仅关闭单账号限制，全局请求/进程上限仍生效 |
| `/qoder checkin [accountId]` | 对全部启用账号或指定账号执行一次每日签到，不更改自动签到开关 |
| `/qoder checkin-status` | 只读显示自动签到配置、当前窗口与每账号凭据/设备配置及最近结果，不访问网络 |
| `/qoder checkin-auto [on\|off] [HH:MM]` | 保存自动签到开关和 UTC+8 时间（默认关闭、`10:05`） |
| `/qoder checkin-credential <accountId> [clear]` | 交互式配置或清除该账号的签到 PAT/Bearer 与真实设备 headers；密钥不作为命令参数接收 |
| `/qoder rotate [on\|off]` | 控制非 10605 的普通 429 限流是否允许跨账号轮换（默认 `off`；**10605 永不换号**） |
| `/qoder accounts list` | 列出全部账号（系统账号与沙箱账号、邮箱、优先级/权重、代理、缓存积分） |
| `/qoder accounts add [id] [label]` | 新增独立沙箱账号（留空 `id` 自动分配 `acc-N`） |
| `/qoder accounts login <id>` | 为指定账号发起浏览器链接登录 |
| `/qoder accounts enable\|disable <id>` | 启用或停用沙箱账号 |
| `/qoder accounts remove <id> [--yes]` | 移除沙箱账号配置（保留原目录文件） |
| `/qoder accounts priority <id> <1..999> [weight 1..100]` | 调整账号调度优先级（数值越小越优先）与同优先级权重 |
| `/qoder accounts proxy <id> <url\|clear>` | 设置或清除账号代理（支持系统账号 `default`）；**立即拒绝 `socks5h://`** |
| `/qoder accounts import-dsh [dshHome]` | **仅在显式执行时**从 `~/.dsh/storages/qoder-intl-acp/accounts` 导入非系统沙箱账号 |
| `/qoder refresh` | 执行 `runtime.warmup()` 拉取最新模型目录并强制刷新各启用账号额度，随后刷新 Provider 模型列表 |

命令支持 Tab 参数补全（子命令、思考档、MCP 模式、模型开关、账号操作等）。

## 架构与核心特性

### 1. 零反代官方 ACP 直连

- 直接通过 stdio JSON-RPC（ACP v1）驱动官方 `qoder --acp`，不经过任何第三方 HTTP 反代服务，客户端标识为 `pi.qoder`。
- 每个会话/辅助任务拥有独立 ACP 进程与故障域，支持会话历史重放与压缩预算保护。
- **六层隔离启动参数**（`--strict-mcp-config`、`--allowed-mcp-server-names`、`--setting-sources local`、`--disable-builtin-skills`、关闭记忆/懒加载 `--settings`、`--allowed-tools` 与 `--system-prompt`），`--tools ""` **始终置于 argv 末尾**，确保 Qoder 内置文件/shell 工具全部剥离，仅保留本会话注入的 `mcp__pi_qoder_*` 工具。
- **fail-closed 权限分类器**：只放行 `_meta` 工具身份精确属于本会话 MCP 服务前缀、且参数为普通对象的已声明工具；拒绝内置 Bash/文件工具、跨命名空间伪造、身份冲突、`rawInput` 非对象、未上报幽灵调用等一切不匹配项。
- `model` 与 `reasoning_effort` 双轴配置下发并做读回校验，防止 CLI 静默忽略导致模型/档位错配。

### 2. HTTP MCP 优先 + stdio MCP 回退

- 优先使用 Qoder 广播支持的 Streamable HTTP MCP 连接扩展内嵌的回环（`127.0.0.1`）MCP 桥，带一次性 Bearer Secret 鉴权、SSE 保活与工具执行进度事件。
- 当 CLI 未声明 HTTP MCP 能力（`auto` 模式）或用户指定 `mcpTransport=stdio` 时，自动改用随包分发的 `lib/mcp-stdio.js` 子进程桥接 stdio JSON-RPC 到同一 HTTP 桥，工具依旧在 Pi 侧按 Pi 权限策略执行。
- 账号代理环境下强制把 `127.0.0.1,localhost,::1` 写入 `NO_PROXY`/`no_proxy`，保证本地工具桥永不绕行代理。

### 3. 额度查询与 Footer 状态栏

- 通过官方 CLI 的 `/usage` 表格读取套餐积分、附加包与团队资源包，解析逻辑支持逗号千分位、ANSI 清洗和明确错误分类（未登录、企业版、服务暂不可用）。
- 缓存策略：120 秒内存 TTL + `credits-cache.json` 磁盘持久化（按凭据签名匹配）+ 单飞合并，消费后限频标记过期；`peekCredits` 支持无进程开销的即时缓存读取。
- 当选中当前 Qoder provider 模型时，Pi 底部状态栏显示思考档、主会话累计消耗积分、缓存剩余积分与剩余百分比、多账号启用数，疑似排队时显示 `queued` 标志；切到其他提供方自动清除。主会话累计在切模型或历史重建后继续保留，不重复累加同一 ACP 会话的累计样本。

### 4. 无头浏览器授权链接登录

- `beginLogin` / `pollLogin` / `cancelLogin` 完整生命周期，不依赖本机 GUI 浏览器或回调端口监听，适用于本地桌面、SSH 会话与无头 Linux VPS。
- 自动兼容读取 `qoder_oauth_creds.json` 与 Qoder 新版 `.auth/user` 凭据存储（后者通过 `qoder status` 解析邮箱），并在登录成功后失效对应积分缓存。

### 5. 模型倍率与启动兜底目录

- 首次启动尚未完成 `session/new` 时，`FALLBACK_MODELS` 立即提供 9 款 Qoder Intl 模型（`cmodel` Cantus、`smodel` Sonus、`auto` Auto、`ultimate` Ultimate、`efficient` Efficient、`fast` Fast、`qmodel_latest` Qwen4-Max、`kmodel` Kimi-K3.2-Flash、`gmodel` GLM-5.4），启动默认静默透传 `--context-window 1000000` 与 `QODER_EXPOSE_TOKEN_USAGE=1`（19 款 1M 模型启用百万上下文并上报精确 token 与缓存命中率，`Efficient` 保持 200K）并附带 `low`/`medium`/`high`/`max` 思考档。
- warmup 完成后自动合并实时 `models.availableModels` 与 `configOptions` 下发全量目录，并持久化缓存供下次冷启动快速展示。
- `showCreditMultiplier: true` 时模型名展示积分倍率徽标（如 `Cantus · 8x`、`Qwen4-Max · Free`）；Pi 的 `xhigh`/`max` 均映射至 Qoder `max` 档。

### 6. 10605 防风控与安全重试边界

- **10605 / `queue_failed` 队列风控与设备/IP 强关联**：命中后账号进入长冷却（默认约 10 分钟，按上游 `retry-after`），会话打上 `queueSuspected` 标记，**绝不跨账号重放或轮换**（即便 `rotateOnRateLimit=true` 也只针对普通非 10605 限流，且默认关闭）。
- 默认单账号并发上限 `2`、请求排队 45s（`queueNoticeMs`）后给出排队提醒；提供方默认并发请求上限 `8`、常驻会话上限 `8`。`/qoder concurrency off` 仅关闭单账号准入，后两项资源限制与 10605 冷却仍生效。
- Pi `streamSimple` 外层自动重试上限 `MAX_STREAM_RETRIES = 2`，`RETRYABLE_STREAM_CODES` **严格只有 `TIMEOUT`、`TRANSPORT`、`SERVER`**，且仅在尚未输出可见内容前退避重试；`RATE_LIMIT`、`QUOTA`、`AUTH` 与任何 `10605` 错误一律立即抛出，绝不撞击上游风控。

### 7. 多账号隔离与 `socks5h://` 代理限制

- 非系统沙箱账号拥有独立的 `$HOME`、账号工作区与 `QODER_CONFIG_DIR`（凭据相互隔离），统一强制 `QODER_FORCE_FILE_STORAGE=true`、清除 `QODER_MCP_LAZY`，避免钥匙串弹窗阻塞无头进程。
- 调度器按 `priority`（1..999，小者先）、`weight`（1..100）、当前负载与冷却状态选择账号。
- **为什么禁止 `socks5h://`**：Qoder CLI 网络栈不支持 `socks5h://` 代理协议，会直接抛出 `Invalid URL protocol` 崩溃。扩展在配置校验（`validateAccountEnv`）与 `/qoder accounts proxy` 中**立即拒绝** `socks5h://`（同时也仅接受 `http://` / `https://`），请改用 `http://127.0.0.1:<port>` 或 `https://...` 代理地址。若下游代理本身是 SOCKS5 服务，请通过本机 HTTP 代理网关转换后再填入。

## 配置文件

默认配置文件：`~/.pi/agent/qoder-acp.json`（可通过环境变量 `PI_QODER_ACP_CONFIG` 指定其他路径；`PI_CODING_AGENT_DIR` 修改 Pi agent 根目录）。

写入采用临时文件 + `rename` 原子替换，权限固定为 `0600`。运行时缓存、会话工作区与账号池默认位于 `~/.pi/agent/qoder-acp/`（可用 `PI_QODER_ACP_HOME` 或配置项 `configDir` 覆盖）。

### 主要字段与默认值

```json
{
  "site": "intl",
  "provider": "qoder-intl",
  "displayName": "Qoder Intl",
  "command": "",
  "configDir": "",
  "extraEnv": {},
  "contextWindow": 0,
  "defaultEffort": "high",
  "mcpTransport": "auto",
  "maxLiveSessions": 8,
  "maxConcurrentRequests": 8,
  "maxConcurrentPerAccount": 2,
  "maxIdleMs": 900000,
  "queueNoticeMs": 45000,
  "idleSessionTtlMs": 480000,
  "subagentSessionTtlMs": 45000,
  "parkSettleMs": 250,
  "warmup": true,
  "hiddenModels": [],
  "visibleModels": [],
  "accounts": [],
  "useSystemAccount": true,
  "systemProfile": {
    "env": {},
    "contextWindow": 0,
    "visibleModels": [],
    "priority": 1,
    "weight": 1
  },
  "rotateOnRateLimit": false,
  "showCreditMultiplier": true,
  "checkin": { "enabled": false, "time": "10:05" }
}
```

| 字段 | 说明 |
|---|---|
| `command` | Qoder CLI 绝对路径；留空按 `~/.qoder/entry/qoder` 与 `PATH` 自动查找 `qoder` / `qodercli` |
| `configDir` | 运行时工作区、目录缓存、积分缓存与账号池根目录（必须是绝对路径或留空） |
| `defaultEffort` | 默认思考强度：`low` / `medium` / `high` / `max` |
| `mcpTransport` | 工具桥传输：`auto` / `http` / `stdio` |
| `maxConcurrentPerAccount` | 单账号并发槽位上限（1..16，默认 2；`0` 关闭该限制，全局限制仍生效） |
| `accounts[]` | 沙箱账号列表：`id`、`displayName`、`home`、`enabled`、`env`、`contextWindow`、`visibleModels`、`priority`、`weight` |
| `useSystemAccount` / `systemProfile` | 是否启用本机默认账号及其代理/窗口/模型白名单覆盖 |
| `visibleModels` / `hiddenModels` | 提供方级模型白名单与黑名单（支持 `*` 后缀前缀通配） |
| `showCreditMultiplier` | 是否在模型选择器名称后显示积分倍率标签 |
| `checkin` | 每日签到自动调度：`enabled` 默认 `false`，`time` 为 UTC+8 `HH:MM`，默认 `10:05` |

扩展启动时**不会自动读取 `~/.dsh`**；只有用户显式运行 `/qoder accounts import-dsh` 才会从 `~/.dsh/storages/qoder-intl-acp/accounts` 导入非系统沙箱账号目录。

## 每日签到（社区接口）

`/qoder checkin` 支持一键全部或单账号签到，`/qoder checkin-auto` 保存自动签到开关与时间。定时任务仅在 Pi 宿主运行期间执行，成功记录按窗口落盘去重，失败有退避与次数上限；北京时间 10:00 前不会自动领取上一窗口。

- 这是参考 [Qoder-Daily](https://github.com/L0NE-6/Qoder-Daily)、[auto-checkin](https://github.com/iicookies/auto-checkin) 与 [credit-checkin](https://github.com/tuxinlab/credit-checkin) 独立实现的**未公开社区接口**，并非官方公开承诺的 API；接口变化、账号资格与设备风控均可能导致失败，不保证奖励到账。
- 签到需单独配置 PAT/Bearer 与本人对应站点的真实 `Cosy-*` 设备信息；不会读取或解密加密 CLI 登录态，也不会生成或轮换机器指纹绕过限制。可复用账号已经显式配置的 `QODER_PERSONAL_ACCESS_TOKEN` / `QODERCN_PERSONAL_ACCESS_TOKEN`。
- `/qoder checkin-credential <accountId>` 通过交互输入收集凭据，不接受 raw token 作为命令参数。Pi 当前输入框不支持密码掩码，因此执行前会明确提示输入内容可见；保存后不回显，凭据仅以 `0600` 私有文件保存。
- 仅识别当前有效的每日通用 100 Credits 活动，不领取升级券或模型专属活动；设备限制不会冒充签到成功。官方窗口与资格以[国际站规则](https://docs.qoder.com/events/100credits.md)和[国内站规则](https://docs.qoder.cn/zh/events/100credits)为准。

## 开发

```sh
cd pi-qoder-acp
npm run typecheck   # tsc --noEmit（未安装 typescript 时回退 Node stripTypeScriptTypes 语法检查）
npm run build       # 输出纯 ESM lib/，复制 lib/mcp-stdio.js 并对所有 lib/*.js 执行 node --check
npm test            # 离线单元 + fake-qoder ACP/PTY 集成测试
```

## 社区致谢

本项目在 [LINUX DO](https://linux.do) 社区进行开源推广，感谢社区佬友在 Qoder CLI ACP 行为、积分查询与风控规避方面的交流、反馈与建议。
