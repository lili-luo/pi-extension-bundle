# pi-antigravity-acp

Pi Coding Agent (`>= 1.7.0`) extension provider driving Google Antigravity CLI (`agy acp`) over ACP v1 JSON-RPC, featuring loopback MCP tool bridging, native workspace engine mode, multi-account weighted failover, Cloud Code quota/verification diagnostics, and in-stream anti-degrade automatic rerolling.

> **Disclaimer & Risk Notice**
> Using third-party wrappers or automated multi-account rotation against upstream Antigravity / Google Cloud Code endpoints may conflict with provider Terms of Service or trigger automated account verification (`VALIDATION_REQUIRED`). Use dedicated test or non-critical accounts, inspect `/agy quota` if prompted to verify, and comply with applicable terms.

## Requirements

- **Pi Coding Agent** `>= 1.7.0` (`@earendil-works/pi-coding-agent` and `@earendil-works/pi-ai` provided as peer dependencies by the host Pi runtime)
- **Node.js** `>= 22.19` (macOS, Linux, Windows)
- **Antigravity CLI (`agy`)** `>= 1.5.2` installed on `PATH` (or configured via `command`) and authenticated via `agy` or `/agy accounts login`

## Installation

### Local / Direct Extension Path

```sh
pi install ./pi-antigravity-acp
# or test once without installing:
pi -e ./pi-antigravity-acp
```

### From Git Bundle (`pi-extension-bundle`)

```sh
pi install git:github.com/lili-luo/pi-extension-bundle
```

`lib/` is prebuilt and committed, so `pi install` requires zero build step. To load only `pi-antigravity-acp` from the bundle repository, narrow `packages[].extensions` in `~/.pi/agent/settings.json`.

## Models

Registered under provider id `antigravity` (API `antigravity-acp`, placeholder key pre-configured so `/login` is not required):

| Model ID | Reasoning Efforts | Context Window |
| --- | --- | --- |
| `gemini-4-carbon` | `low`, `medium`, `high` | 256K (1M unlocked) |
| `gemini-4-argon` | `low`, `medium`, `high` | 256K (1M unlocked) |
| `gemini-4-hydrogen` | `low`, `medium`, `high` | 256K (1M unlocked) |
| `gemini-4-hydrogen-xhigh` | Fixed (`xhigh`) | 256K (1M unlocked) |
| `gemini-3.8-flash` | `low`, `medium`, `high` | 256K (1M unlocked) |
| `claude-opus-5-5` | `low`, `medium`, `high` | 256K (1M unlocked) |
| `claude-sonnet-5-5` | `low`, `medium`, `high` | 256K (1M unlocked) |
| `gpt-oss-120b-medium` | Fixed (`medium`) | 128K (131,072) |

Model aliases can be customized via `modelDisplayNames` in config without changing canonical route IDs.

## Engine Modes: `bridge` vs `native`

- **`bridge` (default)**: Spawns `agy acp --agent pi-bridge` inside an isolated workspace with built-in CLI tools disabled. Every Pi tool (`read`, `bash`, `edit`, MCP/extension tools) executes on the Pi side over a loopback HTTP MCP bridge (`mcp_pi_<name>`, `pi_call_tool`, `pi_await_result`) with 9.6 KB page-bounded output formatting and long-running relay support (`85s` default).
- **`native`**: Spawns `agy acp` directly inside the Pi session working directory (`cwd`), allowing Antigravity's native file/command built-ins while filtering overlapping Pi built-in tools (`read`, `write`, `edit`, `bash`, `find`, `grep`, `ls`) and preserving all custom/extension/MCP tools under `workspace-write` / sandbox controls.

Switch live without restarting Pi via `/agy mode bridge` or `/agy mode native`.

## `/agy` Slash Commands

Running `/agy` with no arguments opens an interactive selection menu in the Pi TUI. Subcommands also work directly:

| Command | Purpose |
| --- | --- |
| `/agy status` | Show runtime state, binary/unlock status, models, session route health, and account pool |
| `/agy quota [--force] [account]` | Inspect Cloud Code / `agy /usage` quota buckets, reset times, and Google verification links |
| `/agy mode [bridge \| native]` | Switch ACP engine mode live |
| `/agy effort [low \| medium \| high]` | Set default reasoning effort |
| `/agy context [0 \| 256k \| 512k \| 1m]` | Override declared model context window (`0` = auto) |
| `/agy degrade [off \| truncation \| strict]` | Set anti-degrade intervention level (`truncation` default; `strict` rerolls on any degraded fingerprint) |
| `/agy accounts list` | List configured accounts, cooldowns, priorities, and usage totals |
| `/agy accounts add [id] [label]` | Add an isolated sandboxed account directory and optional login prompt |
| `/agy accounts login <id> [code]` | Start or complete `agy acp --login` OAuth flow for an account |
| `/agy accounts enable\|disable <id>` | Toggle traffic eligibility for an account |
| `/agy accounts remove <id>` | Remove an account from configuration (never deletes files on disk) |
| `/agy accounts priority <id> <prio> [weight]` | Set priority tier (`1..999`, lower preferred) and weight (`1..100`) |
| `/agy accounts proxy <id> <url \| clear>` | Set or clear per-account `HTTP(S)_PROXY` / `ALL_PROXY` env |
| `/agy accounts import-dsh` | Import non-system accounts from an existing `~/.dsh` installation |
| `/agy refresh` | Re-read account emails, Cloud Code quotas, and available model catalog |
| `/agy patch` | Verify and apply the optional 1M context unlock script (`agy-patch.py`) |

Footer status (`agy:<mode> | <account> | <effort> | degraded:<n>` when active) automatically renders while an `antigravity` model is selected.

## Configuration & File Locations

- **Config file**: `~/.pi/agent/antigravity-acp.json` (override with `PI_ANTIGRAVITY_ACP_CONFIG`)
- **Plugin home / cache / sandboxes**: `~/.pi/agent/antigravity-acp` (override with `PI_ANTIGRAVITY_ACP_HOME`; defaults relative to `PI_CODING_AGENT_DIR` when set)
- **Context unlock script**: looks for `patchScript`, then `~/.pi/agent/antigravity-acp/tools/agy-patch.py`, then `~/.gemini/antigravity/tools/agy-patch.py`

Example `~/.pi/agent/antigravity-acp.json`:

```json
{
  "configVersion": 2,
  "provider": "antigravity",
  "engineMode": "bridge",
  "defaultEffort": "high",
  "degradeAction": "truncation",
  "autoPatch": true,
  "accounts": [
    {
      "id": "default",
      "system": true,
      "enabled": true,
      "priority": 1,
      "weight": 1
    }
  ]
}
```

## Anti-Degrade In-Stream Reroll

For Gemini 4 Argon / Carbon turns running at `high` effort, the runtime reads real-time `gen_metadata` SQLite telemetry emitted by `agy`. When upstream silently routes to a degraded fallback node matching the active `degradeAction` policy (`truncation` by default, or `strict`), the runtime suppresses leaked fallback text/tool calls and `createPiStreamSimple` performs an automatic in-stream retry (up to 4 retries with jittered 2s–15s backoff, abort-aware, only before visible output is emitted to Pi).

## Development

```sh
npm run build      # Compiles src/*.ts -> lib/*.js (tsc if present, else Node stripTypeScriptTypes)
npm run typecheck  # Syntax/build check without relying on host peer installation
NODE_PATH=/path/to/pi-node_modules npm test
```

## License

[MIT](./LICENSE)
