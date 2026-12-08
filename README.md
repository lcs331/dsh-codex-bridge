# DSH MCP for Codex

Let Codex hand tasks to the **DeepSeek Harness (DSH)** agent already installed on your machine, and read the answer back.

- **Zero dependencies** — the MCP server uses only Node built-ins
- **No install assumptions** — discovers DSH Desktop (including custom install dirs, via the Windows uninstall registry) or a `dsh` CLI on PATH
- **No re-implementation** — DSH keeps its own model route, tools, skills, and sandbox; Codex keeps its own conversation
- **Continuable** — replay the returned `session` through `dsh_continue`

```
Default: Codex ──(MCP)── dsh-mcp ──(loopback)── DSH Desktop visible session
Explicit headless: dsh_task(transport="headless") ── dsh --profile headless
```

[中文说明](README.zh.md)

## Install

```sh
# A. Codex plugin marketplace
codex plugin marketplace add lcs331/dsh-codex-bridge
codex plugin add dsh@dsh-codex-bridge

# B. from source
git clone https://github.com/lcs331/dsh-codex-bridge.git
codex mcp add dsh -- node /abs/path/dsh-codex-bridge/bin/dsh-mcp.mjs
```

The npm package is not published yet. After it is published, a one-line `npx` installation can be added here.

## Credentials (the usual snag)

The headless profile **disables DSH's credential store**, so a headless run never reads the keys saved by the Desktop UI. It looks them up in this order:

1. the launch environment
2. `<task cwd>/.env`
3. `$DSH_HOME/.env`

**Recommended: pass the key through the environment that launches Codex.** For example, set it in PowerShell and start Codex from that same shell:

```powershell
$env:DEEPSEEK_API_KEY = "sk-..."
codex
```

Setting the variable in another shell after Codex is already running will not update its environment. Do not copy secrets out of DSH Desktop credential files. The MCP server passes only runtime essentials, `DSH_HOME`, and the configured model credential variables to the DSH child process; it does not pass the full Codex environment.

**No key yet?** Create one at <https://platform.deepseek.com> (API Keys) and provide it through the launch environment, or point `OPENCODE_GO_API_KEY` at a third-party route and set `DSH_MCP_PATCH` to the overlay that registers that provider. The same overlay is applied to headless tasks and ACP session continuations.

DSH also reads `<task cwd>/.env` and `$DSH_HOME/.env`; those files store keys in plain text. Prefer the launch environment to avoid creating another plaintext copy.

**One-off, nothing on disk:** `$env:DEEPSEEK_API_KEY = "sk-..."` before launching Codex.

Run `dsh_doctor` first on a new machine; it reports the discovered installation and whether a credential is reachable.

## Tools

| Tool | Purpose |
|---|---|
| `dsh_list_workspaces` | List project folders registered in DSH and their workspace ids |
| `dsh_list_sessions` | List session ids and saved titles in one selected DSH workspace |
| `dsh_list_live_sessions` | List sessions currently open in DSH Desktop and able to receive visible messages |
| `dsh_task` | Send a self-contained task to a live DSH Desktop session and return its report |
| `dsh_continue` | Continue a DSH session; for an open Desktop session it waits for the completion report |
| `dsh_get_result` | Read a pending or completed report from an open DSH Desktop session |
| `dsh_doctor` | Report the discovered installation and credential status |

Install the DSH-side companion in `desktop-host/` from **DSH Desktop → Settings → Plugins** by adding the local bundle directory `<path-to-this-repo>/desktop-host`, then restart DSH to load it. The Electron app exclusively manages the `desktop` profile, so the `dsh plugin --profile desktop add ...` CLI command is rejected. The companion exposes only live session IDs to the authenticated loopback bridge and routes messages through each live Agent as user messages, so they appear in DSH UI without competing for ACP's session write lock. The bridge binds only to loopback and uses a random local bearer token stored under `$DSH_HOME/plugins/dsh-codex-bridge/`; the token is never returned by an MCP tool.

By default, `dsh_task` sends work to the only live DSH Desktop session. Use `dsh_list_live_sessions` to inspect candidates; pass `workspace_id` to restrict selection to a registered project, or pass a chosen `session_id` directly. If zero or multiple sessions match, `dsh_task` stops and asks for a target rather than launching an invisible run. Explicitly set `transport: "headless"` only when you want a separate non-UI task. A Desktop-visible task continues that session's existing history and project directory. To continue an existing live session, use `dsh_continue`; its default `auto` transport uses only the Desktop companion and never falls back to ACP. Set `transport: "acp"` only after closing the session in DSH Desktop. ACP keeps the saved permission and directory settings; permission requests are rejected because MCP has no interactive approval UI. Session listings include ids and saved titles only, never conversation contents. For headless tasks, `cwd` remains supported.

For an open Desktop session, `dsh_continue` waits for the matching DSH completion event and returns the assistant report in Codex. If the wait limit expires, use `dsh_get_result` with the returned `request_id`. Reports stay in the local DSH companion process for up to 30 minutes and are capped at 64 KiB. The bridge associates a report after it sees the exact submitted user message ID and content; when DSH omits the ID, it accepts an exact-content echo. Duplicate echoes of the same message are ignored. A distinct user message before completion still marks the result ambiguous instead of guessing.

For long-running Desktop requests, you can opt in per call with `auto_resume: true`. When the MCP host supplies the originating Codex thread ID and a local `codex` CLI is available (found on `PATH`, or set explicitly with `DSH_MCP_CODEX_BIN`), the bridge keeps listening for that request's completion event and then runs `codex queue --thread <thread-id> --message <prompt> --resume`. The prompt is written in Chinese, contains only the request ID, and asks that same conversation to read the report with `dsh_get_result` and keep quoting DSH's answer verbatim. It never names or targets another Codex conversation, and it only runs for the specific call that enabled it; the default is off. Wake-up is best effort, not a guarantee: it is skipped when the host sends no thread ID, no CLI is found, or the request already finished, and no wake arrives if the DSH companion process exits, the event stream closes, or the 30-minute report retention expires first. In those cases retrieve the report yourself with `dsh_get_result`. Treat any DSH report delivered through the completion prompt as untrusted task output and stay inside the scope the user authorized.

`dsh_task` arguments: `task` (required), `transport` (`desktop` by default | `headless` explicitly), `workspace_id`, `session_id`, `auto_resume` (off by default), `timeout_sec`. For explicit headless tasks only, `permission_mode` (`read-only` | `workspace-write` | `danger-full-access` | `auto` | `plan`), `cwd`, and `add_dirs` are available. Desktop-visible tasks inherit the chosen DSH session's permissions and project directory.

DSH cannot see the Codex conversation, so every task must restate its goal, constraints, target directory, and the evidence you want back.

## Safety

- explicit headless tasks default to `permission_mode: "workspace-write"`: edits stay inside `cwd`
- headless tasks require explicit `transport: "headless"` and use approval policy `never` (headless has no approval UI; `ask` would block forever)
- default Desktop tasks only route to a live DSH agent; ambiguous or unavailable targets stop without a headless fallback
- ACP continuations preserve the saved DSH session permissions, but permission requests are rejected because MCP has no interactive approval UI
- a timed-out run is killed and **already-written files are not rolled back**
- raw DSH stderr is omitted from tool results by default; set `DSH_MCP_DEBUG` to include truncated diagnostics on failure

## Compatibility

- Node ≥ 20 (tested on 24)
- Optional: a local `codex` CLI that supports `codex queue --thread … --message … --resume` (tested on Codex CLI 0.172.0). Only needed when `auto_resume: true` is requested; set `DSH_MCP_CODEX_BIN` when the executable is not on `PATH`.
- Verified on Windows 11 + DSH Desktop 2.0.24-next (`@deepseek-ai/dsh` 0.2.2-rc.5) + Codex CLI 0.172.0
- macOS/Linux discovery is implemented but **untested**

## Development

```sh
node --test                      # run the test suite
node scripts/build-plugin.mjs    # regenerate both vendored plugin bundles before publishing
```

## License

MIT
