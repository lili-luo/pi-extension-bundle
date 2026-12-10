# pi-dumate

面向 [Pi Coding Agent](https://pi.dev)（`@earendil-works/pi-coding-agent >= 1.7.0`）的**百度搭子（DuMate）**一级模型扩展。直连官方网关 `https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions`，使用个人百度账号积分，零 Playwright / 外部运行时依赖。

> **English Overview:** First-class Baidu DuMate provider extension for Pi Coding Agent (`pi-coding-agent >= 1.7.0`). Features a pruned 15-model live-synced catalog (12 unique direct models + 3 official auto tiers `text.L0/L1/L2`), exact per-family `thinkingLevelMap`, smart HTTP 429 failover (`deepseek-v41-flash` → `dm-auto-model/text.L0`), per-index parallel tool-call streaming, tool-result image support with safe fallback, zero-Playwright Chrome CDP login, daily check-in, Growth Plan automation, isolated `~/.pi/agent/dumate` storage, explicit `/dumate import-dsh` migration, and `/dumate` interactive TUI commands.

## 核心特性

- **精简 15 款有效模型（按实测输出积分排序）**：自动拉取网关 `/v1/models`，过滤内部任务槽、已下线兜底马甲（`glm-5`、`deepseek-v4-flash-0731`、`qwen2.5-vl-32b-instruct`、`ernie-4.5-turbo-vl-32k`、`qwen3.5-397b-a17b`）与重复多模态路由（`model-text`、`model-mm`、`dm-auto-model/mm.L*`），只保留 **12 款独立直连模型 + 3 档官方自动文本路由**。
- **智能 429 限流无感切换**：百度搭子按请求 ID 独立计限流桶；当直连 `deepseek-v41-flash` 触发长冷却 HTTP 429 时，自动无感回退到同后端的 `dm-auto-model/text.L0`（同样实跑 `deepseek-v4.1-flash-low-latency-1017`、同为 `2 pt/k`，且额外支持工具回图），并记录冷却期避免重复撞 429；可通过 `/dumate fallback off` 关闭。
- **精确思考档位映射（`thinkingLevelMap`）**：按后端模型族精准映射 Pi 思考档位：
  - `deepseek-v4-pro` / `deepseek-v41-flash` / `dm-auto-model/text.L0`：`off` / `high` / `max`
  - `glm-53` / `glm-53-flash`：常开深度思考 `low` / `medium` / `high`
  - `kimi-k31` / `dm-auto-model/text.L1`：可关闭 `off` / `low` / `medium` / `high`
  - `qwen38-flash` / `qwen3.8-max` / `qwen4-max` / `dm-auto-model/text.L2` / `qwen3.5-35b-a3b` / `qwen3.5-27b` / `doubao-seed-2-0-pro` / `kimi-k3`：开关 `off` / `on`（关闭思考时显式下发 `reasoning_effort: "none"` + `thinking: { type: "disabled" }`）
- **Pi 原生流式优化**：支持并行多工具调用独立流式 JSON 解析（`parseStreamingJson` 累计缓冲）、思考块切正文时提前收起、`tool_result` 图片仅向声明支持的模型发送（其余自动安全降级文本占位，避免编码看图 400）、缓存/推理 token 精确统计、`onPayload` / `onResponse` / `onProviderStreamEvent` 钩子与瞬态错误指数退避重试。
- **多种登录方式与隔离存储**：支持临时 Chrome 窗口一键登录（纯 CDP 零 Playwright 依赖）、粘贴 Cookie 校验保存（`0600`）、`DUMATE_COOKIE` 环境变量及只读百度搭子桌面端会话。默认存储在 `~/.pi/agent/dumate`（支持 `PI_DUMATE_HOME` / `PI_CODING_AGENT_DIR`），**绝不自动读取 `~/.dsh`**，可按需通过 `/dumate import-dsh` 单向导入。
- **每日签到与成长计划**：支持启动静默签到（可关）以及手动 `/dumate growth` 查看「搭子充能计划」任务、以 `qwen3.5-35b-a3b`（约 `0.01` 积分）自动完成网页任务并抽奖。

## 模型目录（15 款）

| 模型 ID | 展示名 | 输出费率 | 上下文 / 输出 | 视觉 / 工具图 | 思考档位 | 说明 |
|---|---|---|---|---|---|---|
| `qwen3.5-35b-a3b` | Qwen3.5-35B-A3B | `0.037 pt/k` | 200K / 32K | 视觉 | `off / on` | 超低耗首选（工具图已安全降级） |
| `qwen3.5-27b` | Qwen3.5-27B | `0.062 pt/k` | 200K / 32K | 视觉 + 工具图 | `off / on` | 低耗多模态 |
| `deepseek-v4-pro` | DeepSeek-V4 Pro | `0.102 pt/k` | 1M / 384K | 纯文本 | `off / high / max` | 高性价比推理 |
| `qwen38-flash` | Qwen3.8-Flash | `0.104 pt/k` | 983K / 128K | 视觉 + 工具图 | `off / on` | 轻量视觉+思考 |
| `glm-53` | GLM-5.3 | `0.111 pt/k` | 1M / 128K | 纯文本 | 常开 `low/med/high` | 深度思考 |
| `glm-53-flash` | GLM-5.3 Flash | `0.111 pt/k` | 1M / 128K | 视觉 | 常开 `low/med/high` | 视觉深度思考 |
| `doubao-seed-2-0-pro` | 豆包 Seed 2.0 Pro | `0.198 pt/k` | 200K / 32K | 视觉 + 工具图 | `off / on` | 豆包主力 |
| `qwen3.8-max` | Qwen3.8-Max | `1.91 pt/k` | 983K / 128K | 视觉 + 工具图 | `off / on` | 高质量通用 |
| `deepseek-v41-flash` | DeepSeek-V4.1 Flash | `2 pt/k` | 1M / 384K | 视觉 | `off / high / max` | 429 自动切 `text.L0` |
| `dm-auto-model/text.L0` | DeepSeek-V4.1 Flash · 自动 L0 | `2 pt/k` | 1M / 384K | 视觉 + 工具图 | `off / high / max` | 官方 L0，实跑 V4.1 Flash，独立限流桶 |
| `kimi-k3` | Kimi K3 | `6.23 pt/k` | 1M / 1M | 视觉 | `off / on` | 长输出 |
| `dm-auto-model/text.L2` | Qwen4-Max · 自动 L2 | `15 pt/k` | 983K / 128K | 视觉 + 工具图 | `off / on` | 官方 L2，实跑 Qwen4-Max |
| `qwen4-max` | Qwen4-Max | `15 pt/k` | 983K / 128K | 视觉 + 工具图 | `off / on` | 旗舰千问 |
| `dm-auto-model/text.L1` | Kimi-K3.1 Pro · 自动 L1 | `31.26 pt/k` | 1M / 128K | 视觉 + 工具图 | `off / low/med/high` | 官方 L1，实跑 Kimi-K3.1 Pro |
| `kimi-k31` | Kimi K3.1 Pro | `31.26 pt/k` | 1M / 128K | 视觉 + 工具图 | `off / low/med/high` | 旗舰 Kimi |

## 安装

```sh
# 方式一：安装整个扩展包
pi install git:github.com/lili-luo/pi-extension-bundle

# 方式二：在 ~/.pi/agent/settings.json 中从组合包仅启用 pi-dumate
# {
#   "packages": [
#     { "source": "git:github.com/lili-luo/pi-extension-bundle", "extensions": ["pi-dumate/lib/index.js"] }
#   ]
# }

# 方式三：克隆后单独安装或试用
pi install ./pi-dumate
pi -e ./pi-dumate --list-models
```

## `/dumate` 命令

在 Pi 会话中输入 `/dumate` 打开交互菜单，或直接使用子命令：

- `/dumate status` — 查看登录态、账号、积分余额、到期时间、每日签到、活跃限流冷却与实测后端
- `/dumate login` / `/dumate login cancel` — 打开独立临时 Chrome 窗口登录百度账号（或取消）
- `/dumate cookie [cookie]` — 校验并保存百度 Cookie 至 `0600` 本地会话文件
- `/dumate logout` — 删除本地会话并清空令牌缓存
- `/dumate checkin` — 立即领取今日登录签到积分
- `/dumate growth [status|tasks|draw|auto]` — 查看/执行「搭子充能计划」网页任务与抽奖
- `/dumate models [list|enable <id>|disable <id>|only <ids...>|reset|sync|rate [on|off]|gated [on|off]]` — 管理模型可见性、实时同步目录或开关费率后缀
- `/dumate fallback [on|off]` — 开关 `deepseek-v41-flash` → `dm-auto-model/text.L0` 限流自动回退
- `/dumate gateway [url|reset]` — 查看、覆盖或重置网关地址
- `/dumate import-dsh [dshHome]` — 显式从 `~/.dsh/storages/dsh-llm-dumate` 导入会话与目录缓存（只读源目录）

## 开发与测试

```sh
npm run build      # 编译 src/*.ts -> lib/*.js（支持 tsc 或 Node 内置类型剥离）
npm run typecheck  # 类型/语法检查
npm test           # 运行完整单测套件
```
