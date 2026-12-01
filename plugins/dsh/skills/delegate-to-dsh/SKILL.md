---
name: delegate-to-dsh
description: Hand a scoped task to the DeepSeek Harness (DSH) agent installed on this machine and read its answer back. Use when the user asks to involve DSH, when a job benefits from a second independent coding agent, or when the work needs a tool or skill that exists only inside DSH.
---

# Delegating to DSH

The `dsh` MCP server drives the DeepSeek Harness installation on this machine.

## Tools

- `dsh_list_workspaces` — list project folders registered by DSH and their ids.
- `dsh_list_sessions` — list session ids, saved titles, and archive state for one selected workspace without returning conversation contents.
- `dsh_task` — one self-contained task, one fresh DSH session, returns the final answer.
- `dsh_continue` — same session, another instruction, keeps history and file changes.
- `dsh_doctor` — reports which DSH installation was found and whether a credential is reachable.

## Writing a task

When the user wants a DSH project folder, call `dsh_list_workspaces`, let them choose a listed workspace, and pass its `workspace_id` to `dsh_task`. The registered path is used as the task working directory.

DSH does not see this conversation. Every delegation must stand on its own:

- state the objective and the definition of done
- name the directory to work in (`cwd`) and any extra directories it may touch (`add_dirs`)
- include constraints, the commands to run, and what to report back
- prefer `permission_mode: "read-only"` for research, `"workspace-write"` for edits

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
