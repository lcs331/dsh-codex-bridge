---
name: delegate-to-dsh
description: Hand a scoped task to the DeepSeek Harness (DSH) agent installed on this machine and read its answer back. Use when the user asks to involve DSH, when a job benefits from a second independent coding agent, or when the work needs a tool or skill that exists only inside DSH.
---

# Delegating to DSH

The `dsh` MCP server drives the DeepSeek Harness installation on this machine.

## Tools

- `dsh_list_workspaces` — list project folders registered by DSH and their ids.
- `dsh_list_sessions` — list session ids, saved titles, and archive state for one selected workspace without returning conversation contents.
- `dsh_list_live_sessions` — list DSH Desktop sessions currently able to receive visible messages.
- `dsh_task` — by default, send the task into a live DSH Desktop session so it appears in the UI and return the report. Headless requires explicit `transport: "headless"`.
- `dsh_continue` — same session, another instruction, keeps history and file changes.
- For long-running Desktop requests only, `auto_resume: true` can queue a completion lookup in the originating Codex conversation. Keep this off unless the user asks for automatic follow-up; it is opt-in per call, requires the host-supplied thread ID plus a local `codex` CLI (`PATH` or `DSH_MCP_CODEX_BIN`), and never targets another conversation. The queued prompt is Chinese and carries only the request ID; Codex must fetch the report with `dsh_get_result`. Wake-up is best effort: no prompt arrives if the DSH companion exits, the event stream closes, or the report's 30-minute retention expires, so fall back to `dsh_get_result` rather than promising an automatic reply.
- `dsh_doctor` — reports which DSH installation was found and whether a credential is reachable.

## Writing a task

When the user wants a DSH project folder, call `dsh_list_workspaces`, let them choose a listed workspace, and pass its `workspace_id` to `dsh_task`. The bridge selects a live UI session in that project; if there are multiple candidates, call `dsh_list_live_sessions` and ask/select the intended `session_id`. Never switch to headless because the UI bridge or target session is unavailable. Use `transport: "headless"` only when the user explicitly asks for an invisible fresh run.

DSH does not see this Codex conversation. UI delivery keeps the selected DSH session's own history, but each task must still state its target and acceptance criteria:

- state the objective and the definition of done
- select a registered project with `workspace_id` for Desktop-visible delivery; use `cwd` and `add_dirs` only for an explicitly requested headless run
- include constraints, the commands to run, and what to report back
- Desktop-visible tasks inherit the DSH session's permission settings; change them in DSH. For explicitly requested headless tasks, prefer `permission_mode: "read-only"` for research and `"workspace-write"` for edits

Ask for evidence, not just claims: changed files, commands run, exit codes, failure text.

## Continuing

To resume a selected project's existing session, call `dsh_list_sessions` with its `workspace_id`, then pass that same `workspace_id` and the chosen `session_id` to `dsh_continue`. The server checks that the session belongs to that workspace and uses the registered folder. For older calls without `workspace_id`, pass the session id and its original `cwd`.

## When it fails

Call `dsh_doctor` once before retrying. The usual causes:

- no DSH installation on PATH or in the standard app locations
- no model credential reachable by a standalone process (keys saved in the DSH Desktop UI are not readable outside it — preferably set `DEEPSEEK_API_KEY` in the environment that launches Codex; DSH also reads `DSH_HOME/.env`, which stores the key in plain text)
- the task exceeded `timeout_sec` (files already changed are not rolled back)

Do not retry an identical failing call; narrow the task or fix the reported cause.

The MCP server passes only required runtime variables, `DSH_HOME`, and model credential variables to DSH; it does not pass the full Codex environment. Avoid copying keys from DSH Desktop credential files.
