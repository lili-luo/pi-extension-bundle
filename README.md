# pi-extension-bundle

面向 [Pi Coding Agent](https://pi.dev)（`@earendil-works/pi-coding-agent >= 1.7.0`）的扩展组合包，各扩展位于独立子目录，支持一键整包安装、按扩展启用或本地子目录独立安装。

> **English Overview:** Extension and provider bundle for [Pi Coding Agent](https://pi.dev) (`pi-coding-agent >= 1.7.0`), with each extension organized in its own standalone package directory. Includes [`pi-antigravity-acp`](./pi-antigravity-acp) (`0.6.0`; 5 fallback models with 5-level `low`–`max` reasoning over local `agy acp`, default `native` engine and `cli` `/usage` quota, `bridge` `promptCloak`, multi-account isolation, and in-stream anti-degrade retry), [`pi-devin-acp`](./pi-devin-acp) (`0.3.0`; Cognition Devin dual-engine `ACP` / `proxy` provider, full dynamic catalog with per-model context windows and 7-level reasoning efforts, dual-context Proxy Fusion, historical image prefix retention with batch eviction, lightweight prompt-cache keepalive, multi-account failover, and live plan quota), [`pi-qoder-acp`](./pi-qoder-acp) (`0.1.2`; Qoder Intl `qoder --acp` provider with 9 startup fallback models and live catalog sync, credit multiplier labels, HTTP/stdio MCP bridging, PTY `/usage` credit quota, headless browser-link login, multi-account `QODER_CONFIG_DIR` isolation, and strict 10605 anti-rotation protection), [`pi-dumate`](./pi-dumate) (`0.2.0`; Baidu DuMate provider with clean 8-model reliable real-ID live-synced catalog, per-family thinking levels, transparent dual-bucket 429 failover, tool-result image support, zero-Playwright Chrome login, daily check-in, Growth Plan automation, and `/dumate` TUI commands), [`pi-mistral-pool`](./pi-mistral-pool) (`0.6.1`; 9 default models with `vibe-acp` `$300` / Direct HTTP `$30` dual-route switching, priority/weight key pool, and 20-image offload), and [`agy-context-unlock`](./agy-context-unlock) (optional ~1M context unlock scripts for local `agy 1.5.0–1.5.21` with `AutoCompactOverride` and `AGY_PATCHER`/`AGY_CLI_BIN` overrides).

## 使用前风险提示（Antigravity）

Google 会使用提示词特征进行检测，[`pi-antigravity-acp`](./pi-antigravity-acp) 在 `bridge` 模式下默认开启 `promptCloak` 做针对性缓解（`native` 模式直传原生工具与字面系统提示），但**上游封号与账号验证（`VALIDATION_REQUIRED`）已经出现**。

请谨慎使用：目前付费套餐封号情况相对较少，活动、赠送类账号封号较为集中。接入账号前请确认该账号可以承受封禁风险；更多细节见 [`pi-antigravity-acp`](./pi-antigravity-acp)。

## 包含目录

| 目录 | 版本 | 核心能力 |
|---|---|---|
| [`pi-antigravity-acp`](./pi-antigravity-acp) | `0.6.0` | 通过本机官方 `agy acp` 接入 Antigravity（内置 5 款兜底模型：`gemini-4-hydrogen`、`gemini-4-neon`、`gemini-4-carbon`、`claude-opus-5-5`、`claude-sonnet-5-5`，支持 `low`/`medium`/`high`/`xhigh`/`max` 五档推理与 `cli`/`cloudcode` 双额度源）。凭据保留在官方进程与系统钥匙串中；默认 `native`（原生工作区内置工具）与可选 `bridge`（回环 MCP 工具桥 + `promptCloak` + 85s 长工具中继）双引擎、多账号 `$HOME`/钥匙串隔离、每周+5小时双窗口额度感知主动轮询切号与 `Individual quota reached` 流式零泄漏拦截续跑、逐步精确用量、128K 截断与退化自动重答保护、孤儿进程清理及 `/agy` 交互面板。 |
| [`pi-devin-acp`](./pi-devin-acp) | `0.3.0` | Cognition Devin 一级提供方：支持 `ACP`（`native`，运行本机 `devin acp` 原生工作区执行）与 `反代`（`proxy`，直连 Connect-RPC `GetChatMessage` 由 Pi 执行工具，含双上下文 Proxy Fusion、历史图片前缀保活与 20 图分批卸载、Prompt Cache 轻量保活）双引擎、账号全量动态模型目录、按模型自动上下文窗口与 7 档推理强度（`off`–`max`）、多账号池（API Key / 浏览器 OAuth / 本机登录）故障切换、实时周配额查询及 `/devin` 交互面板。 |
| [`pi-qoder-acp`](./pi-qoder-acp) | `0.1.2` | Qoder 国际版（Qoder Intl，`qoder --acp`）一级提供方：内置 9 款启动兜底模型并在 warmup 后同步账号实时目录，支持模型积分倍率展示（`· 8x` / `· Free`）、HTTP MCP 优先与 stdio MCP 自动回退、fail-closed 权限矩阵、`/usage` 套餐与积分额度查询、无头浏览器授权链接登录、多账号 `QODER_CONFIG_DIR` 沙箱隔离、`socks5h://` 代理前置拦截，以及 10605 队列风控长冷却绝不换号与严格 `TIMEOUT`/`TRANSPORT`/`SERVER` 重试边界。需安装官方 Qoder CLI（`npm i -g @qoder-ai/qodercli`）。 |
| [`pi-dumate`](./pi-dumate) | `0.2.0` | 百度搭子（Baidu DuMate）提供方：精简 8 款实测稳定主力模型的实时同步目录（自动过滤高频限流与冗余马甲）、按模型族配置思考档、底层透明路由与 429 双通道自动切换、工具结果图片支持、零 Playwright 的 Chrome 登录、每日签到、成长计划自动化，以及 `/dumate` 交互命令。 |
| [`pi-mistral-pool`](./pi-mistral-pool) | `0.6.1` | Mistral Vibe 一级供应商与多 Key 池扩展（内置 9 款主流模型及前缀自动补全与 `/v1/models` 发现）。支持官方 `vibe-acp`（`$300` Vibe 池）与直连 OpenAI Responses HTTP 代理（`127.0.0.1:28402/v1`，`$30` Studio 池）一键切换、Priority/Weight 优先级与权重调度、会话粘滞、20 图请求预算与 `400 / 3051` 自动卸载，以及 `/mistral` 交互面板。 |
| [`agy-context-unlock`](./agy-context-unlock) | — | 可选的本机上下文解锁脚本，支持官方 `agy 1.5.0–1.5.21`（含桌面端），将默认 256K 上下文解锁至约 1M（983,040）、支持 1-hop `AutoCompactOverride` 并解除单步 64K（192KB）截断上限，同时支持 `AGY_PATCHER` / `AGY_CLI_BIN` 环境变量覆盖。需手动运行或配合 `autoPatch`（`~/.pi/agent/antigravity-acp/tools/agy-patch.py` 或 `~/.gemini/antigravity/tools/agy-patch.py`）使用，不随 Pi 自动执行。 |

## 安装

前置要求：Node.js `>= 22.19` 与 Pi CLI（`@earendil-works/pi-coding-agent >= 1.7.0`）。启用 `pi-qoder-acp` 还需本机安装官方 Qoder International CLI（`qoder` 命令）。各扩展的构建产物 `lib/` 均已提交，安装后开箱即用，无需本地编译。

### 方式一：一键安装整个扩展包（推荐）

```sh
pi install git:github.com/lili-luo/pi-extension-bundle
```

安装完成后可通过 `pi --list-models` 验证 `antigravity/*`（默认 5 款，连接后同步账号可见目录）、`devin/*`（默认 4 款起步模型，连接后同步账号完整目录）、`dumate/*`（8 款稳定模型）`qoder-intl/*`（默认 9 款兜底模型，warmup 后同步账号实时目录）与 `mistral-vibe/*`（9 款）模型已就绪。

### 方式二：从组合包中仅启用单个扩展

安装整个组合包后，可运行 `pi config` 在交互界面中单独开关扩展，或在 `~/.pi/agent/settings.json`（项目级为 `.pi/settings.json`）的 `packages` 中通过 `extensions` 过滤（路径相对仓库根目录，**不带**前导 `./`）：

**仅启用 `pi-antigravity-acp`：**

```json
{
  "packages": [
    {
      "source": "git:github.com/lili-luo/pi-extension-bundle",
      "extensions": ["pi-antigravity-acp/lib/index.js"]
    }
  ]
}
```

**仅启用 `pi-devin-acp`：**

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

**仅启用 `pi-qoder-acp`：**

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

**仅启用 `pi-dumate`：**

```json
{
  "packages": [
    {
      "source": "git:github.com/lili-luo/pi-extension-bundle",
      "extensions": ["pi-dumate/lib/index.js"]
    }
  ]
}
```

**仅启用 `pi-mistral-pool`：**

```json
{
  "packages": [
    {
      "source": "git:github.com/lili-luo/pi-extension-bundle",
      "extensions": ["pi-mistral-pool/lib/index.js"]
    }
  ]
}
```

### 方式三：克隆后按子目录安装或单次试用

```sh
git clone https://github.com/lili-luo/pi-extension-bundle.git
cd pi-extension-bundle

# 仅安装单个子目录
pi install ./pi-antigravity-acp
pi install ./pi-devin-acp
pi install ./pi-qoder-acp
pi install ./pi-dumate
pi install ./pi-mistral-pool

# 不写入配置文件，单次试用整包或单个子目录
pi -e ./pi-extension-bundle --list-models
pi -e ./pi-antigravity-acp
pi -e ./pi-devin-acp
pi -e ./pi-qoder-acp
pi -e ./pi-dumate
pi -e ./pi-mistral-pool
```

## 常用交互命令

- **Antigravity（`/agy`）**：运行 `/agy` 打开交互菜单，或直接使用子命令：`/agy status`、`/agy quota`、`/agy quota-source [cli|cloudcode]`、`/agy quota-rotate [0..50|off]`、`/agy mode [native|bridge]`、`/agy cloak [on|off]`、`/agy effort [low|medium|high|xhigh|max]`、`/agy context [0|256k|512k|1m]`、`/agy degrade [off|truncation|strict]`、`/agy accounts [list|add|login|enable|disable|remove|priority|proxy|import-dsh]`、`/agy refresh`、`/agy patch`。
- **Qoder Intl（`/qoder`）**：运行 `/qoder` 打开交互菜单，或直接使用子命令：`/qoder status`、`/qoder quota [--force] [accountId]`、`/qoder login [accountId]`、`/qoder models [list|allow <ids...>|reset]`、`/qoder effort [low|medium|high|max]`、`/qoder context [auto|0|128k|200k|256k|1m]`、`/qoder mcp [auto|http|stdio]`、`/qoder concurrency [1..16]`、`/qoder rotate [on|off]`、`/qoder accounts [list|add|login|enable|disable|remove|priority|proxy|import-dsh]`、`/qoder refresh`。
- **Devin（`/devin`）**：运行 `/devin` 打开交互菜单，或直接使用子命令：`/devin status`、`/devin quota [--force] [accountId]`、`/devin mode [acp|proxy]`、`/devin keepalive [off|30m|2h|always]`、`/devin fusion [list|add|enable|disable|remove]`、`/devin models [list|allow|reset]`、`/devin accounts [list|add|system|apikey|login|enable|disable|remove|priority|import-dsh]`、`/devin refresh`。
- **百度搭子（`/dumate`）**：运行 `/dumate` 打开交互菜单，或直接使用子命令：`/dumate status`、`/dumate login`、`/dumate cookie`、`/dumate logout`、`/dumate checkin`、`/dumate growth [status|tasks|draw|auto]`、`/dumate models [list|enable|disable|only|reset|sync|rate|gated]`、`/dumate fallback [on|off]`、`/dumate gateway [url|reset]`、`/dumate import-dsh [dshHome]`。
- **Mistral Vibe（`/mistral`）**：运行 `/mistral` 打开交互菜单，或直接使用子命令：`/mistral status`、`/mistral mode [acp|direct]`、`/mistral keys [list|add|enable|disable|remove|schedule|probe]`、`/mistral models [list|add|remove|reset|discover]`、`/mistral import-dsh`。

> 迁移提示：从 DSH 插件迁移的用户可通过 `/agy accounts import-dsh`、`/devin accounts import-dsh`、`/qoder accounts import-dsh`、`/mistral import-dsh` 或 `/dumate import-dsh` 显式导入原 `~/.dsh` 配置；扩展不会自动读取 `~/.dsh` 目录。

## 参考协议

- [Pi Packages 文档](https://github.com/earendil-works/pi/blob/main/docs/packages.md)
- [Agent Client Protocol (ACP)](https://agentclientprotocol.com/get-started/introduction)
- [Antigravity CLI ACP](https://antigravity.google/docs/cli/acp/)

## 社区

本项目在 [LINUX DO](https://linux.do) 社区进行开源推广，感谢社区佬友的交流、反馈与建议。
