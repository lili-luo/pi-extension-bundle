# pi-mistral-pool

Mistral Vibe provider and multi-key pool extension for [Pi Coding Agent](https://pi.dev): registers the `mistral-vibe` provider with an editable 9-model catalog, one-command toggle between **ACP (`vibe-acp`)** and **Direct (`HTTP API`)** modes, priority/weight key scheduling, 20-image budget offload, and `/mistral` interactive management.

> 适用于 Pi Coding Agent（`pi >= 1.7.0`）的 Mistral Vibe 一级供应商与多 Key 池扩展：内置 9 款主流模型目录、**ACP（官方 `vibe-acp`）** 与 **直连（HTTP API）** 双路由切换、优先级/权重路由轮换、20 图请求预算自动卸载及 `/mistral` 交互管理命令。

## Why Dual Mode? / 为什么需要双模式

From **2026-12-01 UTC**, third-party direct API calls to `api.mistral.ai` draw down the monthly **$30** Studio API allowance even on Vibe keys, whereas calls routed through official Mistral products (including `vibe-acp`) continue drawing down the **$300** Vibe allowance.

| Mode | Route | Key Pool | Best For |
| --- | --- | --- | --- |
| **ACP (`vibe-acp`)** | `mistral-vibe` → `VibeAcpRuntime` → `vibe-acp` + loopback MCP (`mcp_pi_*`) | `$300` Vibe keys (`kind === 'vibe'` or `faceUsd >= 100`) | Default primary coding flow on `$300` Vibe quota |
| **Direct (`HTTP API`)** | `mistral-vibe` → `127.0.0.1:28402/v1` proxy → `api.mistral.ai` | `directKeyScope: 'auto'` uses `$30` Studio keys from 2026-12-01 UTC | Native OpenAI Responses SSE without `vibe-acp` |

## Installation / 安装

### Whole Bundle (Recommended via Git)

```bash
pi install git:github.com/lili-luo/pi-extension-bundle
```

Then optionally enable only `pi-mistral-pool` via `pi config` or `~/.pi/agent/settings.json`.

### Standalone Local Package / 本地独立安装

```bash
pi install ./pi-mistral-pool
# Or try for one session without installing:
pi -e ./pi-mistral-pool --list-models
```

### Prerequisite for ACP Mode

- **Direct mode**: zero external dependencies.
- **ACP mode**: install Mistral's official CLI (`vibe-acp`):

```bash
uv tool install mistral-vibe
```

## Built-in Default Catalog / 内置默认模型目录

| Model ID | Display Name | Context | Max Output | Input | Thinking Efforts |
| --- | --- | --- | --- | --- | --- |
| `zai-glm-5-3` | GLM 5.3 (Mistral Hosted) | `1M` | `128K` | `text` | `low` – `max` |
| `zai-glm-5-3-flash` | GLM 5.3 Flash (Z.ai) | `1M` | `128K` | `text`, `image` | `low` – `max` |
| `deepseek-v4-1-flash-1017` | DeepSeek V4.1 Flash 1017 | `1M` | `128K` | `text`, `image` | `off` – `max` |
| `mistral-large-4` | Mistral Large 4 | `1M` | `262K` | `text`, `image` | `low` – `high` |
| `mistral-medium-latest` | Mistral Medium 3.5 | `256K` | `262K` | `text`, `image` | `off`, `high` |
| `mistral-small-latest` | Mistral Small 4 | `256K` | `256K` | `text`, `image` | `off`, `high` |
| `devstral-latest` | Devstral 2 | `262K` | `262K` | `text` | `—` |
| `codestral-latest` | Codestral | `256K` | `8K` | `text` | `—` |
| `magistral-medium-latest` | Magistral Medium | `262K` | `16K` | `text`, `image` | `off`, `high` |

Additional Mistral/Vibe model IDs added manually or via `/mistral models discover` are auto-populated from built-in prefix presets (`MODEL_PRESETS`).

## `/mistral` Commands / 斜杠命令

Running `/mistral` without arguments opens an interactive TUI menu (`select` / `input` / `confirm`). Subcommands also work directly:

- `/mistral status` — Show active mode, proxy port/URL, ACP status, and masked key pool summary.
- `/mistral mode [acp|direct]` — Switch between `acp` and `direct` modes (evicts idle `vibe-acp` runners when switching to `direct`).
- `/mistral keys list` — List all keys (masked), balances, priorities, weights, and status.
- `/mistral keys add <apiKey> [faceUsd] [vibe|studio] [account] [memo] [priority] [weight]` — Add a key.
- `/mistral keys enable <id>` / `/mistral keys disable <id>` / `/mistral keys remove <id>` — Manage key state.
- `/mistral keys schedule <id> <priority> [weight]` — Adjust priority tier and routing weight.
- `/mistral keys probe [faceUsd]` — Probe `/v1/billing/subscription` and `/v1/billing/usage` for official balance.
- `/mistral models list|add|remove|reset|discover` — Edit the model catalog or discover from `GET /v1/models`.
- `/mistral import-dsh [path]` — Explicitly import keys and model overrides from `~/.dsh/mistral-pool.json` (never run automatically; preserves Pi's port `28402`).

## Configuration / 配置文件

- Default store path: `~/.pi/agent/mistral-pool.json`
- Environment overrides:
  - `PI_MISTRAL_POOL_CONFIG`: exact path to the JSON config file
  - `PI_MISTRAL_POOL_HOME`: directory containing `mistral-pool.json` and `mistral-pool/runners/`
  - `PI_MISTRAL_POOL_VIBE_COMMAND`: override path to `vibe-acp`
  - `PI_MISTRAL_POOL_PROVIDER`: override provider ID (default `mistral-vibe`)
- Runner cache: `~/.pi/agent/mistral-pool/runners/`
- Loopback HTTP proxy: defaults to `127.0.0.1:28402` (avoids colliding with DSH's `28401`), automatically falling back to an ephemeral port (`0`) on `EADDRINUSE`.

```json
{
  "version": 1,
  "mode": "acp",
  "directKeyScope": "auto",
  "port": 28402,
  "upstream": "https://api.mistral.ai",
  "currentId": "key-01",
  "keys": [
    {
      "id": "key-01",
      "kind": "vibe",
      "account": "user@example.com",
      "memo": "Pro",
      "key": "your-mistral-api-key",
      "faceUsd": 300,
      "usedUsd": 0,
      "priority": 0,
      "weight": 1,
      "status": "active"
    }
  ]
}
```

## Runtime Highlights

- **Loopback MCP & 45s Relay**: Tools from Pi are exposed over per-session authenticated Streamable HTTP (`mcp_pi_<id>`). Tools running longer than `45s` return `[PI_RELAY]` and resume via `pi_await_result` before Vibe's `60s` `run_typescript` ceiling.
- **Hardened ACP Permission Gate**: `session/request_permission` enforces exact `sessionId` matching, rejects `allow_always`-only prompts, and restricts auto-approval (`allow_once`) to `run_typescript`, `search_tool_functions`, and the session's `<serverName>_*` prefix.
- **Hardened Loopback HTTP Listeners**: Both the `/v1` proxy and `McpBridge` return `400` on malformed request targets (`//[`, `//`, `http://[::1`) without throwing; the `/v1` proxy rejects cross-origin (`Origin` outside loopback or `Sec-Fetch-Site: cross-site`) callers with `403`, normalizes upstream target URLs, and aborts in-flight upstream requests on client disconnect.
- **20-Image Budget & Reactive `400 / 3051` Offload**: Enforces the 20-image (or per-model `maxRequestImages`) budget and catches upstream `3051` image-limit errors before generation, offloading the oldest 4 images and retrying transparently without marking keys exhausted.
- **Clean Shutdown**: `session_shutdown` tears down the HTTP proxy, billing/rate timers, `McpBridge`, and all `vibe-acp` child processes.

## Tests

```bash
npm test
```

When running outside a workspace with `@earendil-works/pi-ai` installed locally, provide `NODE_PATH` pointing to your Pi installation's `node_modules`:

```bash
NODE_PATH=/path/to/node_modules npm test
```
