# pi-devin-acp

面向 [Pi Coding Agent](https://pi.dev)（`@earendil-works/pi-coding-agent >= 1.7.0`）的 Cognition Devin 扩展提供方，支持 **ACP**（`native`，运行本机 `devin acp`）与 **反代**（`proxy`，直连 `GetChatMessage` 由 Pi 执行全部工具）双引擎、账号全量动态模型目录（按模型自动匹配上下文窗口与 7 档推理强度）、多账号池调度与实时计划额度查询。

> **English Overview:** Pi Coding Agent (`>= 1.7.0`) extension provider for Cognition Devin with dual engines — **ACP** (`native`, driving official `devin acp` in the active working directory) and **Proxy** (`proxy`, direct Connect-RPC `GetChatMessage` where Pi executes every tool) — plus full dynamic model discovery, per-model context windows & 7-level reasoning efforts, multi-account failover, real-time plan quota (`SeatManagementService/GetUserStatus`), and `/devin` TUI commands.

## 环境要求

- **Pi Coding Agent** `>= 1.7.0`（`@earendil-works/pi-coding-agent` 与 `@earendil-works/pi-ai` 由宿主 Pi 运行时作为 peer dependencies 提供）
- **Node.js** `>= 22.19`（macOS / Linux / Windows）
- **Devin CLI (`devin`)**：使用 **ACP**（`native`）引擎时需安装官方 CLI（`curl -fsSL https://cli.devin.ai/install.sh | bash`）；使用 **反代**（`proxy`）引擎配合已保存的 API Key 可免 CLI 运行

## 安装

### 方式一：从组合包安装（推荐）

```sh
pi install git:github.com/lili-luo/pi-extension-bundle
```

`lib/` 已预编译提交，安装后开箱即用，无需本地编译。如需从组合包中仅启用 `pi-devin-acp`，可在 `~/.pi/agent/settings.json` 中配置：

```json
{
  "packages": [
    {
      "source": "git:github.com/lili-luo/pi-extension-bundle",
      "extensions": ["pi-devin-acp/lib/index.js"]
    }
  ]
}
```

### 方式二：本地子目录安装或单次试用

```sh
git clone https://github.com/lili-luo/pi-extension-bundle.git
cd pi-extension-bundle

pi install ./pi-devin-acp
# 或仅单次试用：
pi -e ./pi-devin-acp
```

## 双引擎：`ACP` vs `Proxy`

- **`ACP`（`native`，默认）**：在当前 Pi 工作目录（`cwd`）中为每个账号启动独立的 `devin acp --process-model in-process`，Devin 原生 agent 在工作区内直接读写文件与执行命令；同一会话增量续聊，历史变更或换号后通过 `<pi_history>` 重建会话。
- **`Proxy`（`proxy`，反代）**：直接通过 Connect-RPC 调用 `ApiServerService/GetChatMessage`，不拉起 `devin acp` 子进程；同会话按 `(conversationId, accountId)` 复用稳定的 `fingerprint`、`trajectoryId`、`cascadeId` 与确定性消息 UUID（同优先级多账号按活跃会话数均衡分配并保持单会话粘性），历史 `user`/`tool` 图片跨步保留以避免 KV-Cache 前缀失效（超过 20 张或 20 MiB 或触发 `413` 时单调分批卸载最早图片为占位符），支持工具调用与推理强度映射，全部工具交回 Pi 执行；选择自定义 `custom-fusion-*` 或官方 `fusion-*` 组合时启用**双上下文 Proxy Fusion**（Lead 规划/审校 + 独立上下文 Sidekick 执行全部 Pi 工具）；按 `GetCliModelConfigs` 下发的模型缓存保留时长在 Pi 页脚与 `/devin status` 实时显示缓存过期倒计时，并在空闲时按 `TTL - 25s`（自 Prefill 完成计时，上下文 `>= 16K`）轻量保活续期（默认 `30m`，可通过 `/devin keepalive` 切换）。

运行 `/devin mode acp` 或 `/devin mode proxy` 即可即时切换，无需重启 Pi。

## 模型与推理强度

扩展在 `devin` 分组下注册（API 标识 `devin-acp`），首次探测前提供 4 款起步兜底模型（`swe-2-1`、`claude-opus-5-5`、`claude-fable-5-2`、`gpt-6-2-astra`）以便 `pi --list-models` 开箱展示；连接或运行 `/devin refresh` 后自动同步账号下的完整模型目录，并按 CLI 元数据 / ACP / 模型 ID 自动识别每款模型的上下文窗口与支持的推理强度（支持 `off` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max`）。

## `/devin` 交互命令

无参数运行 `/devin` 会弹出 Pi TUI 交互选择菜单；也支持直接执行子命令：

| 命令 | 说明 |
| --- | --- |
| `/devin status` | 查看当前引擎、CLI 版本、已启用/可用模型数、活跃会话、Prompt Cache 剩余倒计时及账号池状态 |
| `/devin quota [--force] [accountId]` | 查询实时计划额度（日/周配额剩余百分比、重置时间、ACU/按量余额） |
| `/devin mode [acp\|proxy]` | 切换引擎模式（`acp` 对应 `native`） |
| `/devin keepalive [off\|30m\|2h\|always]` | 设置反代 Prompt Cache 空闲保活时长预算（默认 `30m`，上下文 `>= 16K` 自动续期） |
| `/devin fusion [list\|add\|enable\|disable\|remove]` | 管理反代双上下文 Fusion 自定义组合（副手默认全自动不限步数，可选指定 `--lead-effort`、`--sidekick-effort`、`--prompt`） |
| `/devin models [list\|allow <id...>\|reset]` | 查看可用模型或设置/重置暴露白名单 |
| `/devin accounts list` | 列出所有已配置账号、登录来源、优先级/权重与冷却状态 |
| `/devin accounts add [id] [remark]` | 新增沙箱账号并提示写入 API Key 或浏览器登录 |
| `/devin accounts system` | 启用本机已有的 Devin CLI 登录（`~/.local/share/devin/credentials.toml`） |
| `/devin accounts apikey <id> <key>` | 校验并保存账号的 Windsurf/Devin API Key（`credentials.toml`，权限 `0600`） |
| `/devin accounts login <id> [code]` | 启动浏览器 OAuth 登录或提交授权码 |
| `/devin accounts enable\|disable\|remove <id>` | 启用、停用或移除账号 |
| `/devin accounts priority <id> <1..999> [weight]` | 调整账号调度优先级与权重 |
| `/devin accounts import-dsh [dshHome]` | 从现有 `~/.dsh/cache/devin-acp` 显式导入非本机账号凭据到 `~/.pi/agent/devin-acp`（不修改 `~/.dsh`） |
| `/devin refresh` | 刷新账号模型目录与计划额度 |

## 配置路径

配置持久化于 `~/.pi/agent/devin-acp.json`（可通过 `PI_DEVIN_ACP_CONFIG` 覆盖），账号沙箱与模型目录缓存位于 `~/.pi/agent/devin-acp`（可通过 `PI_DEVIN_ACP_HOME` 或 `PI_CODING_AGENT_DIR` 覆盖）。

## 使用边界

- BYO-account：仅使用本人拥有或获授权的 Devin 账号，遵循 Cognition 服务条款与订阅规范。凭据仅保存在本地 `credentials.toml` 中，绝不写入日志或上传第三方服务。
- 本扩展为独立社区实现，与 Cognition、Anthropic、OpenAI、Google 无隶属或官方授权关系。
