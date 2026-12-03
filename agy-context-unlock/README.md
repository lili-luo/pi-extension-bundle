# agy-context-unlock

把本机官方 Antigravity 客户端的上下文窗口从默认 256K 放到约 1M（983,040），并同步解除单条用户消息 64K（192KB）截断上限。支持 macOS（arm64 / x86-64）、Linux（x86-64 / arm64）与 Windows（x86-64 / arm64），要求 `agy >= 1.5.0`（已验证至 `1.5.21`，兼容新版 1-hop `AutoCompactOverride` 原生环境变量读取）。

> **English summary:** Local binary patch scripts for the official Antigravity CLI (`agy` 1.5.0–1.5.21) and desktop `language_server` to unlock ~1M context (983,040 tokens) and lift the 64K/192KB per-step `USER_INPUT` limit. Not installed automatically by Pi; place `agy-patch.py` in `~/.pi/agent/antigravity-acp/tools/agy-patch.py` (or `~/.gemini/antigravity/tools/agy-patch.py`) for `pi-antigravity-acp` `autoPatch`.

这个目录不随 Pi 扩展自动执行。只运行这里的脚本才会改写本机官方 `agy` 二进制。`agy` 或 Antigravity 桌面端升级后，新二进制会回到 256K，需要再运行一次。

插件 [`pi-antigravity-acp`](../pi-antigravity-acp) 的 `autoPatch` 默认按以下顺序寻找解锁脚本（可通过 `patchScript` 配置覆盖）：

- **macOS / Linux：**
  1. `~/.pi/agent/antigravity-acp/tools/agy-patch.py`
  2. `~/.gemini/antigravity/tools/agy-patch.py`
- **Windows：**
  1. `%USERPROFILE%\.pi\agent\antigravity-acp\tools\agy-patch.py`
  2. `%USERPROFILE%\.gemini\antigravity\tools\agy-patch.py`

把本目录的 `agy-patch.py` 放到上述任一路径后，插件下次启动会自动检查并在未解锁时完成补丁写入。找不到脚本时，上下文窗口保持官方的 256K，模型仍可正常使用。

## 解锁终端里的 agy

先确认 `agy --version` 为 `1.5.x`（旧版本先执行 `agy update` 升级），退出正在运行的 `agy` 进程后执行：

**macOS / Linux：**

```sh
python3 agy-patch.py --binary ~/.local/bin/agy --dry-run
python3 agy-patch.py --binary ~/.local/bin/agy --in-place
```

**Windows（PowerShell）：**

```powershell
python agy-patch.py --binary "$env:LOCALAPPDATA\agy\bin\agy.exe" --dry-run
python agy-patch.py --binary "$env:LOCALAPPDATA\agy\bin\agy.exe" --in-place
```

省略 `--binary` 时，脚本在 macOS / Linux 默认读取 `~/.local/bin/agy`，在 Windows 默认读取 `%LOCALAPPDATA%\agy\bin\agy.exe`。`--dry-run` 只报告门禁状态，不写文件；`--in-place` 会先生成 `.bak` 备份再改写（macOS 自动重签名，Windows 自动清理失效的旧签名块）。

## 解锁桌面端

退出 Antigravity 桌面客户端并自行备份原文件后执行：

**macOS：**

```sh
python3 agy-patch.py \
  --binary "/Applications/Antigravity.app/Contents/Resources/bin/language_server" \
  --in-place --no-backup
```

**Windows（PowerShell）：**

```powershell
python agy-patch.py `
  --binary "$env:LOCALAPPDATA\Programs\Antigravity\resources\bin\language_server.exe" `
  --in-place
```

桌面端下次启动后使用新二进制。

## 升级后自动再解锁（macOS）

使用 `pi-antigravity-acp` 时，插件自带的 `autoPatch` 会在每次启动 `agy acp` 前自动检查并补打补丁。

macOS 下若同时使用官方终端与桌面客户端，可用 `agy-autopatch.py` 配合 `launchd` 自动重打补丁：它先做 `--dry-run`，仅在二进制回到官方原版时写入，并向当前桌面端 `language_server` 发送一次 `SIGTERM` 触发热重载。

`agy-autopatch.py` 的路径解析顺序与环境变量覆盖：

- **CLI 二进制**：优先读取环境变量 `AGY_CLI_BIN`，未设置时默认为 `~/.local/bin/agy`
- **解锁脚本（`agy-patch.py`）**：优先读取环境变量 `AGY_PATCHER`，其次自动使用与 `agy-autopatch.py` 同目录下的 `agy-patch.py`，最后回退至 `~/.gemini/antigravity/tools/agy-patch.py`
- **桌面端后端**：`/Applications/Antigravity.app/Contents/Resources/bin/language_server`

直接在本目录运行 `python3 agy-autopatch.py` 时会自动使用同目录下的 `agy-patch.py`；若配合 `launchd` 部署到其他目录，可通过 `AGY_PATCHER` 指向 `~/.pi/agent/antigravity-acp/tools/agy-patch.py`，或将 `agy-patch.py` 放在 `~/.gemini/antigravity/tools/agy-patch.py`（`pi-antigravity-acp` 同样会自动回退发现该路径）。当 CLI 在磁盘完成补丁写入且检测到仍有 `agy` 进程在运行时，日志会提示新补丁将在下次重启 `agy` 时生效。

手动跑一次：

```sh
python3 agy-autopatch.py
```

要在升级后自动运行，可在 `~/Library/LaunchAgents/` 配置 `launchd` plist，通过 `WatchPaths` 监听 `~/.local/bin` 和 `/Applications/Antigravity.app`，`ProgramArguments` 指向本机的 `python3` 与 `agy-autopatch.py`（按本机实际家目录填写绝对路径）。
