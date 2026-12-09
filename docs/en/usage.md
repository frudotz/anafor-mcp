🇹🇷 Türkçe: [kullanim.md](../kullanim.md)

# Anafor user guide

`anafor permissions [--days N] [--json]` summarizes `.anafor/metrics/permissions.jsonl` by session/day, tool, and reason. Narrow allow suggestions derived from Bash calls are displayed for review only; settings are never changed. `anafor doctor` shows the last seven days' total.

`anafor permissions --workers [--days N] [--json]` (#110, observe) shows per worker the jobs, completed and interrupted counts, and the provider rejection classes of the interruptions: `sandbox`, `approval`, `network`, `mcp`, `permission`, `rate-limit`, `tool-missing`, `task`, `other`. Classes come from the blocker, missing-requirement, test and error texts of the result and may overlap. Summary prose is not used, because it produces false positives. Unfinished and cancelled jobs are not counted. Jobs that end without a result (`failed`, `timed_out`, `invalid_output`, `failed_over`) count as interruptions. **M3** is the share of finished jobs that were not interrupted for an authorization, sandbox or network reason (`sandbox`, `approval`, `network`, `mcp`, `permission`). Task, missing-tool and quota interruptions do not lower M3; they show up in the completion rate. Classes are derived from the worker's own output, so they are for observation only. When a job finishes, one observation line is written to `.anafor/audit/authorizations.jsonl` (`mode: observe`). This is a record only; it changes no decision.

`anafor metrics [--cohort historical|current|all] [--by role|difficulty|model|os|config] [--json]` (#110, #122) shows the same measures for all three providers (Codex, cirak, Antigravity). Each measure is a separate success criterion; none replaces another:

- **Completion:** the share of finished jobs whose worker result is `completed`. This is the overall task completion measure and is independent of M3.
- **Acceptance** (`approved`, `merged`) and **changes requested** (`changes_requested`): quality signals from manager review. They are computed over reviewed jobs only; jobs still waiting for review are not in the denominator.
- **Auto check:** the pass rate of the project's test command.
- **M3 (event):** the share of jobs that finished without an authorization, sandbox or network rejection. The signal is read from the provider's raw stream (`.anafor/jobs/<id>/stdout.log`), not from the worker's own statement. All three providers are measured with the same step model: every command or tool call is a step. For Codex, `command_execution` and MCP calls; for cirak, `tool_use` matched with `tool_result`, plus `permission_denials`; for Antigravity, tool steps (`ERROR`, or a non-zero exit code in the output). Error forms (`Error: EPERM`, `getaddrinfo ENOTFOUND`…) and denial messages in the output of a failed step are classified. Only unrecovered steps count: if the same step later succeeded, it is not counted. For commands, the step key is the command with any shell wrapper removed: the last part of a compound command (`&&`, `||`, `;`), the first command of a pipeline, flags skipped, at most four words (`npm test` and `npm test -- --run` are the same step; `curl -sS <a>` and `curl -sS <b>` are not). For file and web tools, the key is the tool name plus its target (file path, URL), for all three providers. `warning:` lines are ignored. Jobs of workers without a raw stream or with an unknown format are left out of this measure's denominator; the number of measured jobs is shown in parentheses. The signal shows that an unrecovered rejection occurred in an interrupted job; it does not prove that it caused the interruption.
- **M3 (declared):** the same share from the worker's result text, for comparison.
- **Duration and tokens:** medians. **Interventions:** a manager intervention (`intervene_start`) is attributed to the last job on the same task that ended within the 24 hours before it, and reported per 10 jobs. Interventions without a task cannot be attributed to a job. Manager takeover jobs (`director`) are not providers and are left out of the report.

**Cohort:** from this version on, a `runtime` event (`anafor <version> metrics=1`) is written when every job is created. Jobs with this event are in the `current` cohort, jobs without it in `historical`. This keeps historical data apart from jobs run under the new version, including jobs that ended before they could start.

**Dimensions (`--by`):** results are grouped per worker and by the chosen dimension: `role` (task type), `difficulty` (the task review level `lightweight`, `standard`, `deep`; the manager's own assessment when creating the task; it defaults to `standard` when not given, so it is a rough proxy), `model` (the model effective in the job: assigned to the job, from the worker setting or from the Codex user config; for older jobs only the assigned model, or `default`), `os` (the operating system the job was created on) and `config` (the run configuration: sandbox mode, structured output mode, the Codex Windows sandbox setting, user config isolation). The operating system is recorded in the `runtime` event, the configuration in a `runtime_config` event written when the job starts; neither contains credentials or paths.

**Interruption sources:** every interrupted job is assigned to one source. Precedence:

1. `sandbox`: an unrecovered sandbox or file-permission rejection in the raw stream, or Anafor's OS sandbox requirement refusal;
2. `authorization`: an approval or MCP denial, or Anafor's protected permission file refusal;
3. `environment`: a network error, worktree setup, launch failure, a runner that could not start or died, a missing tool;
4. `quota`: a failover because of quota;
5. `timeout`: a timeout;
6. `adapter`: a worker exit without a result, or invalid output from a provider that enforces the schema itself (`native`) (an Anafor adapter or provider CLI problem);
7. `output`: output that does not match the schema from a provider that does not enforce it (`prompted`) (mostly model behaviour);
8. `model`: a failure that ended with a result and without environment, sandbox or adapter signals (the model or the task itself);
9. `unknown`: unclassified.

For jobs that Anafor itself refuses or interrupts, the source comes from a `failure_source` event written at that moment; it does not depend on the message text or language. For older jobs without this event, the message text is used as a fallback. A quota signal (failover, or a declared rate limit) ranks before this event, so a usage limit that ends the worker with a non-zero exit is counted as `quota`, not `adapter`.

For jobs without a raw stream, the classes declared by the worker are used instead of signals. The `model` source does not prove that the model is at fault; it also covers task difficulty. Measurement is collected continuously during real use, so routing decisions can rest over time on jobs outside benchmarks too. Small samples (for example 10 tasks per provider) are a first validation, not a definitive ranking.

Anafor is an orchestration MCP server for frontier AI models: a manager agent plans work, dispatches it to workers, reviews results, and accepts them. You can configure which models take which roles. The manager does not edit code files itself; this rule is enforced by a hook.

## 1. Installation

```bash
git clone https://github.com/frudotz/anafor-mcp
cd anafor-mcp && npm install && npm run build
```

Requirements: Node 24+, git, Claude Code and at least one worker:

For medium-sized jobs where quality matters, a direct single-agent Opus run gave better results (F32); Anafor is for large parallel jobs, Claude-limit bottlenecks, and governed workflows.

- Codex CLI (`codex login`)
- Claude Code itself (no extra setup needed for the `cirak` worker)

## 2. Connecting a project to Anafor

```bash
cd /your-project                   # a git repository with at least one commit
node /path/anafor-mcp/dist/cli/main.js init      # .anafor/, policy.json, .gitignore, .mcp.json
node /path/anafor-mcp/dist/cli/main.js init --exclude-local  # add .anafor/ to the common git info/exclude
node /path/anafor-mcp/dist/cli/main.js doctor    # node, git, sqlite, workers
claude --plugin-dir /path/anafor-mcp/plugin      # manager hooks + /anafor:* commands
```

> If you use `--plugin-dir`, `.mcp.json` is not needed; the plugin brings its own MCP server. If you only want MCP (without hooks), plain `claude` is enough.

## 2b. Terminal CLI mode (talking to the brain agent)

Without opening Claude Code, you can talk to the brain agent from Anafor's own terminal:

```bash
cd /your-project
anafor chat                 # persistent session (.anafor/brain.json); --new to start fresh
anafor run "goal"           # headless, lean brain session
anafor chat --once "Summarize open tasks"     # single message, non-interactive
anafor jobs [--all]         # task and job board
anafor watch                # live job events
anafor roles                # brain and worker roles
anafor roles set review codex,local,cirak
anafor limits               # worker session/usage limits
```

- `anafor chat` launches the official `claude` binary with user settings. `anafor run` and `anafor loop` default to lean mode, loading only the Anafor MCP server and `Read`, `Grep`, `Glob`, and `Bash`; other MCP servers, skills, and slash commands are disabled.
- In chat, brain messages, the tools it calls (`⚙`) and worker events (`↳`) appear **live**. In-chat commands: `/jobs`, `/limits`, `/izinler`, `/cikis`.
- **Permissions:** when a tool that is not pre-approved is needed (e.g. `npm test`), the brain asks you through the `permission_prompt` tool: `[e]vet / [h]ayır / [d]aima` (yes / no / always). If no answer arrives, the request is denied. In `--once` mode requests are denied automatically. The permission mode from your Claude Code settings (e.g. `auto`) applies; to change it use `--permission-mode manual`.
- The session persists: each run of `anafor chat` continues the same brain session.

Headless brain settings live in the `brain` object in `anafor.config.json`. `lean` defaults to `true`; set it to `false` for the previous plugin behavior. `model` and `effort` are optional. `anafor run --model MODEL` and loop's `--model MODEL` override the configured model.

```json
{ "brain": { "lean": true, "model": "claude-sonnet-4-5", "effort": "medium" } }
```

### Headless mode

```bash
anafor run "Add clear() to the Stack class and write a test for it" --accept --merge --worker codex
```

The brain carries out the goal end to end without a user: plan → dispatch → review → (optional) accept → evidence → authorization → merge → audit → cleanup. Anything that requests permission is denied. Without `--accept` nothing is accepted; without `--merge` nothing is merged. No Agent SDK is required; the official `claude` binary is used.

### Development loop (`anafor loop`)

The loop opens one brain session through the official `claude` binary. Each turn
prompts the manager with the goal or next backlog item; an `ANAFOR_LOOP` marker
reports completion, continuation, or a blocker. As limits approach, it asks the
brain to bring current work to a safe point instead of starting large work.

```bash
anafor loop start "goal" [--auto-resume] [--max-cycles N] [--until ISO]
anafor loop start --backlog backlog.md [--profile saver|balanced|quality]
anafor loop status
anafor loop pause | resume | stop
```

Other start flags: `--accept`, `--merge`, `--model M`; `--detach` starts the loop
in a detached process. Acceptance and merging are disabled unless `--accept` and
`--merge` are explicitly set. MCP `loop_start` accepts a goal or backlog with the
same options; `loop_status` reports state and backlog progress; `loop_stop` pauses
or stops. In Claude Code, `/anafor:loop <goal>` also calls `loop_start`.

Optional shutdown can be enabled with `anafor loop start "goal" --shutdown-on-finish`
or `shutdown_on_finish: true` on `loop_start`; it is off by default. You can also
set `"loop": { "on_finish": "shutdown" }` in `anafor.config.json`. Only DONE/BLOCKED
waits for active Anafor jobs (up to 30 minutes), then schedules shutdown in 120
seconds. Unsaved data in other applications may be lost. Cancel with `shutdown /a`
on Windows or `shutdown -c` on macOS/Linux.
During the wait, `anafor loop stop` or `anafor loop pause` cancels shutdown. If
shutdown is already scheduled, either command tries the operating system cancel command.

Limit thresholds come from `limits.brain` in `anafor.config.json`: defaults are
`warn_at: 75`, `pause_at: 90`, and `pause_at_weekly: 95` (percent). At a pause
threshold, the loop stops after its turn, creates a checkpoint, and records
`resume_at`. `--auto-resume` is the user's choice; without it the loop stays paused.
Resume manually with `anafor loop resume`. A `pause` or `stop` request takes effect
after the current turn completes.

#### Crash recovery and watchdog

The running loop refreshes the heartbeat in `.anafor/loop.json` every minute. If
the process dies and the heartbeat is older than three minutes, `anafor loop
recover` resumes the same Claude session. SessionStart and the statusline trigger
recovery in the background no more often than every three minutes.
`loop.recover_on_crash` defaults to `true`; set it to `false` in project config or
`.anafor/config.json` to disable recovery.

Set `ANAFOR_DISABLE_BACKGROUND=1` to disable all background triggers. When Claude
Code is closed, explicitly install the Windows watchdog with
`anafor loop watchdog install`. Its five minute user task runs a VBS wrapper under
`.anafor` without opening a window. `uninstall` removes the task and wrapper;
`status` shows the task state. On other platforms the command prints cron and
launchd examples.

The backlog path is relative to the project root; items use `- [ ] item` lines:

```markdown
- [ ] Review the account registration flow
- [ ] Add tests and verify the result
```

The brain's final response for each turn must include one marker:
`ANAFOR_LOOP: DONE`, `ANAFOR_LOOP: CONTINUE`, or `ANAFOR_LOOP: BLOCKED <reason>`.
The statusline shows a running loop as `↻ loop #N`, an auto-resuming pause as
`⏸ loop: resumes at <time>`, and a manual pause as
`⏸ loop paused: anafor loop resume`. When Claude usage exceeds the warning
threshold, the UserPromptSubmit hook adds a safe-point reminder during a loop;
outside a loop, it asks the assistant to briefly warn the user and seek
confirmation before large or lengthy work. It adds no context below the threshold.

Recommendation: document next steps in advance in a note, checkpoint, or backlog
file. The loop respects provider limits and never bypasses them; it does not run
parallel brains, keeps one brain session, and uses the official `claude` binary.
This is not legal advice; check providers' current terms separately.

## 3. Daily flow

| Step | Command or tool |
|---|---|
| Plan | `/anafor:plan <goal>`: analysis → tasks + acceptance criteria → approval |
| Dispatch | `/anafor:run`: `job_dispatch` → background `anafor job wait <id>` for long jobs → `job_result` / `job_diff` |

For long waits, start `anafor job wait <id>` with Claude Code Bash `run_in_background`; the harness wakes the director when it finishes. MCP `job_wait` is for short checks of at most 50 seconds.
| Fix | `job_request_changes` (same worker session, at most 5 per task) |
| Accept | `/anafor:accept <task> <job>`: `task_accept` gates; standard/deep tasks require a current independent review. Medium or higher findings or missing acceptance criteria block acceptance until a correction after review passes `auto_check`. Low/info findings are returned in `open_low_findings`. If the worker could not run tests (e.g. sandbox): `evidence_generate` → `task_accept` + `verified_by_evidence_reason` |
| Bring into your branch | `task_merge`: task branch → branch of the working tree (clean tree required) |
| Clean up | `workspace_cleanup` |
| Status | `/anafor:status` |

### Trusted MCP servers

In Codex jobs, an MCP server's tools are auto-approved only on the basis of a **trusted record** (#110 A1). The record is user-scoped (`~/.anafor/mcp-trust.json`). Worker guards block file-tool writes to it and the `ext trust|untrust` commands; the Codex worker's sandbox cannot reach the directory. The shell of a worker without an OS sandbox can still write it (see Limits).

```bash
anafor ext trust probe --source-dir ~/mcp/probe --tools ping,search --roles review,analysis --yes -- node server.js
anafor ext trusted        # records and integrity status
anafor ext untrust probe
```

- **User only:** `ext trust` runs only in an interactive terminal and with `--yes`. The command is always given explicitly after `--` (`.mcp.json` is not used). The command must match a structural allowlist: either the executable is inside the scanned source directory (a compiled server or a launcher script), or a known interpreter (`node`, `python`, `ruby`, `perl`, `php`, `pwsh`, `bash`…) runs a script from the source directory as its first argument: `-- node server.js --port 1`. No flag may come before the script (this closes every interpreter-specific path such as `-e`, `-c`, `-M`, `--require`, `--env-file` or `-d auto_prepend_file` with one rule); arguments after the script belong to the script. Wrappers (`env`, `nice`, `timeout`, `cmd /c`), interpreters not on the list (for example `java`) and package runners (`npx`, `uvx`, `pnpm`…) are refused; for these, put a launcher script in the source directory. The source is re-scanned with SkillSpector every time; only a clean (`SAFE`) result becomes trust. The command, executable and digests are printed.
- **Integrity, on every job:** the exact command; the SHA-256 of the executable and of file arguments; the full tree digest of the source directory (including dependencies in `node_modules` and `.venv`, and version files). Symlinks and junctions are followed to their targets and the target content is digested; if a target is inside the project, the record cannot be trusted. Only regular files are read; the digest is capped at 50,000 files and 512 MB and is recomputed on every Codex job (large dependency trees slow down job start). If anything changes, the record is permanently marked invalid, no approval is given (`mcp_trust_rejected` event), and `ext trust` is required again. The record stays invalid even if the content is reverted. A link into the project or a missing file only blocks the record for that job (`missing`); once the problem is fixed, the record is valid again. The provider gets the full path of the verified executable, and `env` is pinned empty.
- **Per tool and role:** approval covers the tools listed with `--tools`, not the whole server; in Codex only these tools are visible in the session (`enabled_tools`) and approved. With `--roles`, only jobs in those roles. The bound tools are written to an `mcp_trust` event.
- **Servers inside the project:** a server whose source is inside the project cannot be trusted (workers can change it). These servers are not unsupported: they keep working under the existing controls (the `anafor ext add-mcp` gate, `.mcp.json` protections and the provider permissions); they only get no auto-approval.
- **Provider security is kept:** the sandbox, the approval policy and the provider's mandatory permissions do not change; no bypass flag is used. Verified with real Codex 0.174: the listed tool ran, a tool not on the list was not visible in the session.
- **The server runs outside the sandbox:** Codex starts stdio MCP servers outside its own sandbox, with the user's rights. Auto-approving a tool with write, command or network side effects (for example `write_file`, `exec`) amounts to a sandbox escape, and such a tool could also change the trust record. Only add side-effect-free (read) tools to a trusted record.
- **Providers:** Codex for now. The trust module is provider-neutral; translations for Claude Code (`--mcp-config` and `mcp__<server>__<tool>` permissions) and Antigravity will be added separately.
- **Limits:** a trust record alone is not a security guarantee. The shell of a worker without an OS sandbox (cirak on Windows, Antigravity) that can write to the user directory can also change the record; `security.require_os_sandbox` closes this risk. Verification happens at job start; the server starts a little later, and an unsandboxed writer to the source could act in between. Record fields are re-validated on read; malformed or forged-looking records are ignored. Only the executable in the command is verified: the interpreter named in a script's shebang line (`#!/usr/bin/env node`) or called by a `.cmd` shim is found through PATH at run time. To have the interpreter verified too, give it as the first element of the command (`-- node server.js`). Arguments that point inside the project (files or directories, including `--flag=value`) are refused: a server that reads the project (for example a filesystem or search server) cannot get a trusted record and is used through the existing controlled path (project `.mcp.json`, the extension gate and provider approval).
- **Rollback:** `workers.codex.mcp_trust: false`.

### Codex approval policy

Anafor passes `-c approval_policy="never"` to every Codex job (#110 A1). Headless `codex exec` cannot ask for approval and this is already its default; passing it explicitly stops a user setting such as `on-request` under `user_config: inherit` from causing silent denials in jobs. It does not loosen the sandbox: commands still run inside it, and an operation the sandbox blocks is still denied. `--dangerously-bypass-approvals-and-sandbox` is never used.

- **Rollback:** `workers.codex.explicit_approval: false`. Then the approval policy from the user config applies under `user_config: inherit`, and Codex's own default under `isolate`.
- **Environment probe:** Anafor's tool probe on Windows runs with the same flag.
- **Record:** `approval=never`, `approval=user` (rolled back, inherit) or `approval=default` (rolled back, isolate) in the `runtime_config` event; `anafor metrics --by config` separates them.

### Per-job network access

For a job that needs network, the manager adds `network: true` to the `job_dispatch` call (#105). The decision is written for every job, while it runs, to its `network` event: `enabled` or `requested-not-applied`. Failover, correction and auto-continue jobs inherit the request; the decision is made again for that job's worker and workspace and recorded. The network rule is added to the job order only when network is actually on.

- **Codex:** network is off by default. In a writable workspace (`shared`, `worktree`) the decision is always passed explicitly (`sandbox_workspace_write.network_access=true` or `false`), so with `user_config: inherit` the user's own `network_access` setting does not apply implicitly. It is kept when the session is resumed. Verified on Windows under the elevated sandbox: `EACCES` when off, `HTTP 200` when on.
- **cirak and Antigravity:** Anafor does not control these workers' network access; it depends on their own sandbox and allowed tools. On Windows cirak has no OS sandbox and its allowed tools (for example `npm`, `npx`, `node`) can reach the network; Antigravity has no OS sandbox. A `network: true` request is not applied for these workers and `job_dispatch` returns a warning.
- **Read-only workspace:** the request is not applied; `job_dispatch` returns a warning.
- **Job order:** when network is on, the worker gets an extra rule: try the network operations the job order requires, write them in `blockers` if they are blocked, do not send repository contents, secrets or credentials to external services, and do not install anything unless the job order asks for it.

In the Windows sandbox a network block appears as `EACCES`, so `anafor metrics` counts it in the `sandbox` class.

### Verification commands in review

`review.verify_commands: true` (#110 A1, K4) gives read-only review and analysis jobs the project verification commands: `test_command`, and the `test`, `lint`, `typecheck` and `format:check` scripts in package.json. `build` and `check` are not given, because they write build output. The switch is off by default and can only be turned on from `.anafor/config.json`; a tracked `anafor.config.json` cannot turn it on.

- **Only under an OS sandbox:** tests run code written by the worker under review. So the commands are given only to workers with an active OS sandbox: Codex, and cirak with `os_sandbox` active. cirak on Windows and Antigravity do not get them, and they are not listed in their job order.
- **cirak:** the commands are added as exact permission rules (`Bash(npm test)`, `PowerShell(npm test)`). Commands with shell metacharacters, quotes or wildcards are left out. Write tools stay forbidden. Verified with real Claude Code: the exact command runs, `npm test -- --extra` is denied.
- **Writes:** test frameworks can write snapshots, coverage reports or caches. The workspace's git status and file digests are compared before and after the job; changed files are written to a `verify_writes` event and to the job's warnings.
- **Record:** a `verify_commands` event per job, and `verify=on` in the `runtime_config` event only for eligible jobs, so `anafor metrics --by config` separates jobs with and without it.

The default will be decided by the A1 benchmark.

### Job states

`queued → starting → running → validating → needs_review → approved → merged`

Error states: `failed`, `timed_out`, `cancelled`, `invalid_output` (the worker produced output that does not match the schema).

If the server restarts, dead jobs become `failed (orphaned)`. **No job is ever re-run automatically.**

## 4. Manager discipline

- Claude editing code files in an Anafor project with `Edit`/`Write`, and file-modifying shell commands, are **blocked**. The reason is passed to Claude and written to `.anafor/audit/interventions.jsonl`.
- Allowed: reading, tests, builds, git/gh management commands, `*.md`, `docs/`, `lat.md/`.
- **Snag exception (intervention):** `intervene` (reason + paths + at most 30 min) → edit → `intervene_end` (summary). Everything is audited.
- Shell commands are allowed outside the project only in the form `cd <outside-directory> && ...`; use `intervene` for `git -C` and `;` chains.
- **Task takeover:** if workers fail repeatedly (default: 3 failed or rejected jobs), the task becomes `blocked`, or a job runs longer than 60 minutes, Claude takes over the task with `task_takeover`. Active jobs are cancelled; Claude works only in that task's worktree, with time-limited permission. When done: `takeover_complete` → `task_accept`. Thresholds: `anafor.config.json` → `"escalation": { "failure_threshold": 3, "stall_minutes": 60, "takeover_minutes": 120 }`.
- Worker worktrees (`.anafor/worktrees/`) cannot be opened by any `allow_paths` rule; they can only be edited with permission.
- Mode: `anafor.config.json` → `"director_mode": "enforce" | "warn" | "off"`.

## 5. Configuration (`anafor.config.json`)

```json
{
  "director_mode": "enforce",
  "allow_paths": ["lat.md/**", "docs/**", "**/*.md"],
  "default_worker": "codex",
  "routing_mode": "static",
  "worktree_setup": "npm ci",
  "worktree_cache": { "paths": ["node_modules"], "key_files": ["package-lock.json"] },
  "routing": {
    "implementation": ["codex", "cirak"],
    "test": ["cirak", "codex"],
    "analysis": ["cirak", "codex"],
    "review": ["codex", "cirak"]
  },
  "workers": {
    "codex": { "max_concurrency": 2, "windows_sandbox": "elevated" },
    "cirak": { "model": "haiku", "max_concurrency": 3 },
    "fake": { "enabled": false }
  }
}
```

In a new worktree, `worktree_cache` replicates the dependency directory from the main working tree via **hardlinks** instead of running `worktree_setup`. Conditions: the `key_files` (e.g. `package-lock.json`) must be byte-identical in both trees, the directory must be gitignored, and the source must contain no symlinks/junctions. If a condition is not met, the reason is written to the event log and the normal `worktree_setup` runs. Junctions are not used, because `git worktree remove` deletes a junction's target (the main project's `node_modules`).

`max_parallel_jobs` (default 4) is the total number of jobs that may run at the same time **machine-wide**: all workers and all projects count. Each running runner leaves a lease with its process ID under `~/.anafor/running/`; leases of dead processes are not counted. When a worker concurrency limit is full, the job is recorded as `queued` and starts when a slot opens, ordered by task priority and FIFO. `job_dispatch` returns its position in `queue_position`. Queued jobs appear in `project_status` and `anafor jobs`. Current usage is shown in the `project_status.parallel` field. A per-worker limit is set separately with `workers.<id>.max_concurrency`.

`.anafor/config.json` is for local overrides (not committed). The project file takes precedence.

`auto_continue` defaults to `{"enabled": true, "max": 1}`. A partial implementation result with missing requirements and no blockers starts up to `max` automatic corrections in the same worker session. Disable it with `{"auto_continue":{"enabled":false,"max":1}}`.

### Worker CLI config isolation

Codex defaults to `workers.codex.user_config: "isolate"`. It starts with `--ignore-user-config`; only `model` (when there is no custom provider), `model_reasoning_effort`, and Windows `sandbox` are copied from `~/.codex/config.toml` (or `CODEX_HOME`). Job model/effort and `workers.codex.windows_sandbox` take precedence. Personal MCP servers, plugins, and project settings are not passed through. Web search, app connectors, and image generation are disabled in isolation. The worker only sees the project's own skills (`.agents/skills`): Codex's bundled skills (`skills.bundled.enabled=false`), plugin skills (`features.plugins=false`) and user skills (`~/.agents/skills`, `$CODEX_HOME/skills`; per path via `skills.config`) are disabled for that session. In a codex-cli 0.174.0 measurement the skill count fell from 18 to 1 and first-turn input tokens from 15.3K to 13.7K. The user's `sandbox_workspace_write.network_access` setting is also not copied; sandbox network access is off by default. Use Codex `inherit` when a worker needs these settings or network access. In a measurement with codex-cli 0.167.2, first-turn input tokens fell by about 22% (16.8K → 13.1K) when app connectors, image generation, and web search were disabled; ignoring user config alone made no measurable difference.

By default (`user_config: "isolate"`) cirak:
- disables slash commands and skills with `--disable-slash-commands` and keeps external MCP configuration out with `--strict-mcp-config`;
- disables, through a per-session `--settings`, the Claude Code plugins enabled in your user and project settings (with their agent definitions and hooks) **for that worker session only**. Your settings files are never written. List plugins that should stay enabled in `workers.cirak.plugins` (for example `["name@marketplace"]`; empty by default);
- disables the built-in `telemetry`, `plugin-authoring` and `verbs` plugins; `privacy` (identity-leak protection) and `agents-md` (AGENTS.md instructions) stay enabled;
- does not load Anafor's own plugin in the worker. Instead only the **worker guard** hook (`dist/cli/hook.js worker-guard`) is added. It applies the extension gate rules (install commands, direct writes to skill and `.mcp.json` files, `--accept-risk`) and blocks the worker from changing authorization and state files under `.anafor/`. Blocked calls are logged to `.anafor/audit/interventions.jsonl` as `worker_guard_violation`.

Hooks defined directly in your `settings.json` (outside plugins) remain active. `workers["cirak"].user_config: "inherit"` removes all of this isolation (slash commands, plugins and the worker guard); strict MCP configuration remains enabled.

To deliberately inherit the personal CLI configuration, set `"user_config": "inherit"` for that worker, for example `"workers": { "codex": { "user_config": "inherit" } }`. This removes Codex user-config isolation or cirak's slash-command, plugin isolation and worker guard, respectively.

`routing_mode` stays `static` by default and uses the `routing` list as is. With `adaptive`, workers that have at least three finished jobs in the same role are moved ahead by acceptance rate; those with less history keep their position in the list. The `worker_stats` MCP tool (with an optional `role` filter) shows acceptance, failure, change requests, duration and token averages.

### Protected state (authorization files)

Authorization and settings files (`.anafor/policy.json`, `.anafor/config.json`, `anafor.config.json`, `.anafor/grants/*.json`) are protected against workers. **The primary boundary is OS-level isolation.** File integrity checking alone is not treated as sufficient.

| Layer | What it does | Scope |
| --- | --- | --- |
| OS sandbox | Codex `workspace-write`: the worker writes only to its own worktree. cirak: `workers.cirak.os_sandbox` turns on the Claude Code sandbox (`auto` default; `required` refuses to open the session if the sandbox cannot start). The sandbox covers Bash/PowerShell commands; the worker guard limits the Edit/Write tools. | Codex: Windows, macOS, Linux. cirak: macOS, Linux, WSL2; not on native Windows. |
| Sandbox requirement | `security.require_os_sandbox: true`: write jobs (implementation, test) go only to workers with a guaranteed OS sandbox (Codex; cirak only with `os_sandbox: "required"`). | All |
| Worker guard | Blocks tool writes to `.anafor/` files and the `anafor` commands that change authorization (`grant`, `protect`, `roles set`, `capacity`, `migrate`, `setup`, `init`). | All |
| Authorization gate and pre-job check | While the files differ from the baseline (`.anafor/protected-baseline.json`), `operation_authorize` makes no decision and no job starts. Grants whose hash is not in the baseline are ignored. A corrupt baseline is not trusted again. | All |
| Post-job check | Restores changes made during the job, fails the job and logs `protected_state_tampered` to `.anafor/audit/security.jsonl`. Anafor's legitimate writers update the baseline only for the path they wrote. | All |

If the baseline is **deleted**, it is recreated as on first use (only a corrupt baseline is refused); this is part of the same limit. `security.require_os_sandbox` covers only write roles (implementation, test); review and analysis jobs can go to any worker. If a task merge changes `anafor.config.json`, later jobs do not start until you accept it: review the difference and do not blindly accept settings a worker wrote.

**Limit:** a worker without an OS sandbox (cirak on native Windows) runs with the user's own rights and can rewrite the baseline file too. Against such a worker the integrity layers only catch accidental or naive changes; they are not a security boundary. If the authorization files must be protected, use `security.require_os_sandbox: true`.

If you edited these files yourself, run `anafor protect status` in your own terminal to see the difference and `anafor protect accept --yes` to accept it. Confirm the difference is your own change first. Agents do not run this command; the worker guard blocks it. `anafor doctor` warns about a difference and about a project inside the system temp directory (the Codex sandbox treats it as writable).

Benchmark and test runs set `ANAFOR_AUDIT_CONTEXT=bench|test` so their audit records go to `.anafor/audit/<context>/` and stay out of the real audit log.

## 6. Governance (commit, push, merge, deploy)

1. `checkpoint`: records the git state. Does not modify the working tree.
2. `operation_authorize`: `.anafor/policy.json` + evidence files + checkpoint freshness. Write evidence under **`.anafor/evidence/`** (inside the project, not in git, allowed by the hook).
   - Default policy: autonomous commit enabled; push, PR, merge and deploy allowlists are **empty** (denied); production disabled.
   - Protected risks (production data loss, irreversible change, security/access policy, unplanned cost) **always** require explicit user approval and evidence.
   - **Admin merge exception** (`admin_merge_exception`, optional; off when absent): for one repository and base branch, accepts an independent agent review in place of the *required human review* only. A merge requested with `admin_override: true` requires:
     - `repository` and `base_branch` within the exception;
     - a non-empty `reviewer` different from `actor` and from the workers that developed code in the task (and their aliases);
     - `independent_review_evidence` as an in-project file separate from the test and scan evidence, containing the reviewed commit and the declared severity;
     - `reviewed_commit` = `commit_hash`, at least 7 hex characters (re-review after any change);
     - `unresolved_max_severity` ≤ the policy limit (high and critical are always refused).
     - `review_job_id` (#119 step 3): the independent review comes from an Anafor review job. The job must belong to the same task, have the `review` role and be finished (`needs_review`, `approved` or `merged`) with a review result. Its worker must differ from the developers and from `actor`; if `reviewer` is given, it must match the job's worker. Independence is also checked by provider, not only by name (#137): each job's provider is derived from the adapter and the model (codex → openai; cirak → anthropic; gemini and antigravity → google; opencode and local only when the model belongs to a known provider). The manager's provider is set in the policy as `admin_merge_exception.manager_provider` (`anthropic`, `openai`, `google`); without it the request is refused. The reviewer's provider must differ from the manager's and from that of every started implementation or test job of the task (`director` jobs taken over by the manager count as the manager's provider); if any of these providers is unknown, the request is refused. The review cannot continue a developer job's session, and a manager that took over the task cannot be the reviewer. Every commit in the PR (`base..HEAD`) must be a job commit or task-branch merge that Anafor created at task acceptance (`task_accept`) and wrote to the audit log; a commit made outside Anafor, a branch update or a rewritten commit is refused (there is no user-approval exception; the change must be made by an Anafor job or a takeover). Refusal messages name the rule that fired (`[sağlayıcı]` provider, `[oturum]` session, `[devralma]` takeover, `[commit]`). When a review job is dispatched without a worker, `job_dispatch` first picks a worker whose provider differs from the task's developers and the manager. If no such worker has capacity, the safe options are: retry with the same dispatch after the usage limit resets (reviews ended by a usage limit do not count toward the limit), a worker of another provider with a known model (for example opencode), or merging with a human review. Another model of the same provider does not count as independent. The job must be dispatched with `review_base` (for example `job_dispatch` `review_base: "origin/main"`): Anafor records the reviewed tree when the job starts (HEAD and the `merge-base(review_base, HEAD)` base) and checks it again when the job ends. HEAD must be the same at start and end and equal `commit_hash`, the workspace must have no uncommitted changes (`.anafor/` excluded), and the base must be the PR's merge base on GitHub or an ancestor of it. Any commit after the review invalidates it; a new review is needed. The review must run in a worktree reserved for it (`workspace: "worktree"`); if another job used the same directory at the same time, the request is refused. The highest unresolved severity is computed from the results of all review jobs on the same HEAD, across all tasks (`info` does not count; a non-zero `critical_count` or an unknown severity counts as critical; an unmet acceptance criterion, except items that only say tests could not run, counts as at least medium). The request is refused while a review job of the task or on the same HEAD is still running, when the declaration is lower than the computed level, or when the result is high or critical. The review history is read from the chained audit log: a review job writes a record to `.anafor/audit/operations.jsonl` when it starts and when it ends (HEAD, base, worker, dispatch fingerprint, findings, retry reason); a job with only a start record counts as a review without a result. The request is refused if the chain is broken, or if the cited job has no record or its record does not match the database. Open findings (above the policy limit, high at the latest) do not disappear through cancellation, timeouts, a new task or a new PR: every open finding related to this PR (same task, an ancestor commit, or a finding whose file this PR changes) blocks the merge until, after a fix, the cited review re-checks it via `prior_job_ids` (the findings are added to the reviewer's job order; a finding it does not report again is closed, and the closure is written to the authorization record). A finding closes only in the same task or when its HEAD is an ancestor of the merged HEAD; a finding of another PR related only by file overlap is unblocked for this merge by a re-check but stays open in its own PR. Findings of unrelated PRs neither block this merge nor close with it. A high finding on the same HEAD cannot be closed by a re-check; it needs a fix commit. A review that ended without a result (cancelled, timed out, invalid output, failed) never counts as successful and does not block permanently: each one is re-run with the same worker and the same dispatch (instructions, model, `review_base`, files, network, timeout), with `prior_job_ids` and `retry_reason` (for example after a usage limit resets); a retry with a different reviewer or a changed dispatch does not count. If more than two reviews related to this PR (in any task) end without a result, excluding those ended by usage limits, the admin merge exception is not available (merging with a human review remains possible). A review handed over by failover does not count as a review without a result. User approval (`explicit_user_approval`) overrides none of these rules.
     - `pr_number` (#119): Anafor reads the PR state itself with `gh`. The PR must be open and not from a fork; its base branch and HEAD commit must match the declaration. Required checks are not hardcoded: they are read from the repository rulesets (or branch protection), and each must be `success` on HEAD. If no required check is defined or GitHub cannot be read, the request is refused (fail-closed).
     - If a required check is pinned to an app (for example GitHub Actions), only that app's runs count. Runs are grouped by workflow run (`check_suite`); the latest run in each group decides and every group must succeed: a second workflow with the same name added on the PR branch cannot hide a failure, while a re-run of the same workflow replaces the earlier failure. An authorization can be used for one merge record only. A queued or running re-run counts as pending; if some runs cannot be read (more than 100), the request is refused.
     - `commit_hash` must be the full 40-character SHA. On authorization, the verified GitHub facts (PR, HEAD, required checks) are written to the chained audit log. Merge with `gh pr merge <n> --admin --match-head-commit <commit_hash>`; `operation_record` refuses any commit other than the HEAD authorized for the same task.

     CI, branch protection, `allowed_merge_branches` and the clean checkpoint still apply. Worker processes (`ANAFOR_WORKER=1`) can neither use nor record it. A malformed exception block is refused.

     **Boundary:** Anafor does not run `gh pr merge --admin` itself. This gate is a decision and audit point that checks the manager's declarations against GitHub data and checks the evidence files; GitHub rules and the provider's permission mechanism still apply separately.
3. Perform the operation with the project's normal tools.
4. `operation_record`: every successful, failed and blocked attempt is written to the append-only `.anafor/audit/operations.jsonl`. Each record carries the SHA-256 digest of the previous line in `prev_sha256` (#119). `anafor doctor` verifies the chain (`AUDIT_CHAIN_OK` / `AUDIT_CHAIN_BROKEN`): deleting, changing or inserting a record in the middle becomes visible. The chain makes tampering visible but does not prevent it: someone who rewrites the whole file can rebuild the chain, and deleting records at the end does not break it. There is no external anchor: someone who removes the field from every record can make the whole log look pre-chain. Only `operations.jsonl` is chained; the intervention and authorization logs are not. **The hash chain makes tampering detectable; on its own it does not provide an immutable audit log.** Immutability needs the log copied to a separate place the writer cannot modify (for example append-only storage or an external anchor). For concurrent writers the lock records its owner's process ID and host: a lock is taken over immediately only if its owner has crashed, and a live owner's lock only after it has hung for 30 seconds, so a slow but live writer never loses its lock. If the lock cannot be taken within 35 seconds, the record is still written and marked `chain_lock: "timeout"`, so it is never lost. `anafor migrate` appends old records to the chain. Records written before this feature count as pre-chain.

No destructive automatic recovery (`reset --hard`, force push, mass deletion) is performed. Rollback is done with `git revert`.

## 7. Project memory (Lat.md, optional)

- **Automatic context:** if the project has `lat.md/`, task-relevant sections are added to each new job's brief ("Project memory"). Selection is done with `lat search` (offline hybrid search, at most 4 sections, ~4000 characters). If `lat` is not installed, a built-in keyword search is used. Not added for fix-up and follow-up jobs, because that session already has the context. To disable: `"memory_context": false`. A `memory` event and a `memory_metrics` record appear in the event log.

- `memory_lock acquire` → update `lat.md/` → `lat check` → `memory_lock release` (with the token). The lease does not expire on its own.
- `memory_metrics`: short masked label. Token counts are written only when the worker or CLI reports real values.

## 7b. Session and usage limits

```bash
node /path/anafor-mcp/dist/cli/main.js limits
# codex        ok       5s %10 (Sal 01:55) · 7g %38 (Cmt 19:49)
# claude       warning  5s %84 · 7g %26
```

MCP tool: `workers_limits`. Sources (only information the official tools provide themselves; credentials are never touched):

| Worker | Source |
|---|---|
| Codex | read-only `account/rateLimits/read` via `codex app-server`, with rollout files as fallback. `anafor limits --refresh` refreshes live; the statusline refreshes its cache in the background at most every five minutes. |
| Claude (brain and cirak) | `rate_limit_event` from `cirak` jobs + Claude Code statusline input |
| Antigravity, OpenCode, local | The tool does not report limits → `unknown` |

To also see the brain session's limits, add this to your Claude Code settings (`~/.claude/settings.json`):

```json
{ "statusLine": { "type": "command", "command": "node /path/anafor-mcp/dist/cli/main.js statusline" } }
```

The statusline reads Codex limits from cache. Observations older than 30 minutes are dimmed and those older than 24 hours are hidden. The default worker list is `codex`; set `"statusline": { "workers": [] }` in `anafor.config.json` to disable worker limits, or add other workers with cached limits.

The router skips a worker whose window is 100% full (and not yet reset).

## 7c. Capacity model and role assignment recommendation

`anafor capacity` shows each account (claude, codex …) with its limit windows.

**CP (capacity points)** is 1% of a window. Free space is computed as `100 − usage − reserve`. The reserve is the share kept for your own interactive use; by default it is 10% of the 5-hour window and 15% of the weekly window.

**Pace** is the usage ratio divided by the ratio of elapsed time in the window. A pace above 1 means the window will fill up before it ends.

**How is per-job cost learned?** When a job finishes while no other job is running on the same account, the runner compares the window's usage before and after the job. The difference is recorded in `~/.anafor/capacity-costs.json` for that account, role and window. Planning uses the p80 of these measurements. From this, a per-role "~N jobs left" estimate is derived.

Note: the brain and `cirak` share the Claude account. Therefore the costs computed for Claude are an upper bound.

**Hints:** `anafor capacity` warns when a window reaches its reserve, is depleting fast, or a role has capacity for 2 or fewer jobs left. If a role's first worker is constrained, it suggests a healthy fallback and gives the `anafor roles set …` command to apply it. The same information is available via the `capacity_status` MCP tool.

**The recommended role assignment** is generated from a periodic meta profile (2026-Q4, the F19 research in the vault). Example:

```bash
anafor capacity recommend claude-max,chatgpt-plus          # show the recommendation
anafor capacity recommend claude-max,chatgpt-plus --apply  # anafor.config.json → subscriptions + routing
anafor capacity recommend                                  # list of subscription IDs
```

Principles behind the recommendation:
- The brain runs on the frontier tier (Opus).
- At equal tier, a worker that does not share the brain's account is preferred.
- Review is given to a different model family than the implementer.
- Local models are used only as a fallback for tests and analysis.
- Subscription-based workers are shown with a provider-terms warning.

Settings (`anafor.config.json`):

```json
{
  "subscriptions": ["claude-max", "chatgpt-plus"],
  "capacity": { "reserve_five_hour": 10, "reserve_weekly": 15, "pace_threshold": 1.2 }
}
```

### Load balancer

The router reorders the role's preference chain (`routing`) **according to subscription capacity**. The order in the chain expresses quality preference. The balancer changes this order only to push constrained accounts back.

| Strategy | Behavior |
|---|---|
| `balanced` (default) | Accounts that have reached their reserve or whose estimated job cost does not fit in free space go to the end; fast-depleting ones go to the middle. Accounts not yet observed are treated as neutral. |
| `protect-brain` | `balanced` + within an equal group, workers using the brain's Claude account are moved back. |
| `cheap-first` | `balanced` + within an equal group, the cheap tier (`cost_tier`) comes first. |
| `off` | The chain is used as is; only 100%-full limits are skipped. |

When the balancer changes the order, the reason appears in the `job_dispatch` warnings and in the job's `route` event. Example (actual output): `yük dengeleyici (balanced): codex yerine cirak — codex: five_hour rezerve ulaştı` ("load balancer (balanced): cirak instead of codex — codex: five_hour reached reserve").

`failover.enabled` defaults to true. For jobs without an explicitly selected worker, a worker is skipped when its cached five-hour or weekly usage reaches `failover.threshold_percent` (default `%95`, inclusive); the dispatch warning includes the reason. Setting `enabled: false` disables the threshold but still skips 100%-full windows. Rate-limit errors use a separate short-lived cache; adapter `resets_at` is used when available, otherwise the entry expires after 15 minutes. If a running job ends with a rate/usage limit error, Anafor opens at most one automatic job for the next eligible worker in the role chain, using the same instructions, and records the original as `failed_over`. Explicitly selected workers are never transferred automatically.

```json
{ "failover": { "enabled": true, "threshold_percent": 95 } }
```

```json
{ "balancer": { "strategy": "protect-brain" } }
```

## 7d. Token optimization

These work without any extra configuration:

- **Cache-friendly job brief:** the part that is identical across every job of the same role (rules, role, output contract, schema) is placed at the start of the brief. The job-specific part (IDs, task, instructions, memory) comes last. This way the provider's prompt cache lowers the input cost of the repeated prefix to about 0.1×.
- **Short brief in fix-up rounds:** when the worker session is resumed, the task and rules are not resent. Only the new IDs, instructions and findings are added.
- **Summary limit:** the worker's `summary` field may be at most 2000 characters; if longer it is truncated with a warning. This keeps the manager's context small.
- **Codex telemetry off:** `analytics.enabled=false` is passed to Codex jobs.

**Token profile.** Sets the reasoning level (effort) per role. Passed to Codex as `model_reasoning_effort` and to cirak as `--effort`.

| Profile | implementation | review | analysis | test |
|---|---|---|---|---|
| `saver` | medium | medium | low | low |
| `balanced` (default) | medium | high | medium | low |
| `quality` | high | high | high | medium |
| `off` | worker's own default | | | |

```json
{
  "token_profile": "saver",
  "workers": { "codex": { "effort": { "review": "high" } } }
}
```

`workers.<id>.effort` can be either a single value or a per-role map, and overrides the profile.

## 7e. Extension gate (SkillSpector)

External skills and MCP servers can be installed and run in Anafor projects only if they pass a [NVIDIA SkillSpector](https://github.com/NVIDIA/skillspector) scan.

The scan always runs with `--no-llm`, so file contents are never sent to any LLM provider. The only external call is a lookup of dependency names on OSV.dev.

| SkillSpector result | Decision |
|---|---|
| Scan error | Blocked (fail-closed) |
| HIGH / CRITICAL (score > 50, `DO_NOT_INSTALL`) | Blocked |
| CAUTION (score 21–50) | Installed only with `--accept-risk`; the approval is recorded |
| SAFE (score 0–20) | Installed |

```bash
anafor ext add ./my-skill                                     # local directory
anafor ext add https://github.com/org/skills --path pdf       # a skill from a git repository
anafor ext add-mcp search --source https://github.com/org/search-mcp -- npx -y search-mcp@1.2.3
anafor ext adopt codex-gpt --user                             # scan an already-installed skill in place
anafor ext check                                              # status of installed ones
anafor ext list
```

**Registry.** Extensions that pass the scan are recorded with a content digest (sha256):
- project scope: `.anafor/extensions.json`
- user scope: `~/.anafor/extensions.json`

If the files change later, the extension will not run until it is rescanned. For MCP servers, if the command in `.mcp.json` differs from the recorded one, the server is still blocked.

**Capability profiles (#108, experimental).** A registered skill, MCP server or bundle can carry a profile with cost, measured benefit and task signatures: `anafor ext profile <name> [--user] [--kind skill|mcp|bundle] --file profile.json` (`--clear` removes it). The profile survives rescans; a measurement goes stale when the content digest it was measured on changes or `valid_days` passes. Example:

```json
{
  "benefit": "measured",
  "default": "on-demand",
  "gate": "none",
  "signatures": [{ "keywords": ["security"], "paths": ["src/auth/"], "strength": "strong" }],
  "roles": ["review"],
  "cost": { "context_tokens": 1200, "cost_factor": 1.4 },
  "measured_sha256": "<sha256 from the registry>",
  "measured_at": "2026-12-01T00:00:00Z",
  "valid_days": 90
}
```

`extensions.capabilities.mode: "advise"` runs a pure, deterministic resolver on every new dispatch (no LLM, no network) and writes the decision (`enabled`, `disabled`, `gated`, name-mention suggestion) to a `capabilities` job event. Behavior does not change. The default `off` never runs the resolver. Keywords match whole words with Turkish-aware case folding. Path signatures match as `.ext` (suffix), `dir/` (prefix) or a path component. Inputs are capped so profiles from a repository cannot slow dispatch: 64 keywords per signature (2–64 characters), 32 signatures per profile, and the first 20,000 characters of text. Invalid profiles are skipped and shown as `invalid` in the event. `--kind bundle` always uses the user registry. In this slice a manager's explicit enable passes a gate only in the report; in the applying mode the `approval` gate will require user approval. The applying mode (`enforce`) will be added once the #108 net-benefit rule is confirmed by a benchmark.

**Plugin bundles (#109).** Claude Code marketplace plugins carry skills, agents, hooks and MCP servers. `anafor ext adopt-bundle <name@marketplace>` scans an installed bundle in place and, if it passes, records it in the user registry as `kind: bundle` (content digest, quick digest, version, component counts). If the content changes during the scan, nothing is recorded.

- **Worker (cirak):** a bundle kept enabled with `workers.cirak.plugins` is only loaded if it is registered and unchanged; an unscanned or changed bundle is disabled for that session and a warning is added to the job events (fail-closed). The Codex worker already disables plugins in isolate mode.
- **User session:** left untouched. `anafor ext check` reports every bundle; session start and `anafor doctor` report only bundles kept enabled for workers.
- **Checking:** every install of a bundle id (user and project scope) must be registered and unchanged, and its install path must be inside the Claude Code plugin directory. The digest covers everything, including `node_modules` and `.venv` (only `.git` is skipped). Each job compares a quick digest (path, size, modification time); if it differs, the full content digest is computed. The quick digest misses a change that keeps the modification time, so while the cirak OS sandbox is not guaranteed, dispatch uses the full digest. `anafor ext check --deep` also compares the full digest. SkillSpector does not scan the content of `node_modules` and `.venv` (it inspects the dependency lists); those folders are only pinned by the digest, and `adopt-bundle` reports this as a warning.
- **Worker guard:** a worker cannot run `anafor ext add|adopt|adopt-bundle|add-mcp|remove` and cannot write to `~/.anafor/` or the Claude Code plugin directory. Against a worker without an OS sandbox, this protection has the same limit as the [protected state](#protected-state-authorization-files).
- **Off switch:** `extensions.bundles: "off"` turns the bundle gate off. Claude Code built-in (`@builtin`) plugins are out of scope.

**Enforcement** is done by the PreToolUse hook and is independent of the manager mode. Setting: `extensions.enforce`; values `block` (default), `warn` and `off`.
- The `Skill` tool invoking an unregistered or modified local skill (`.claude/skills`, `~/.claude/skills`) is blocked.
- Tools of an unregistered server in the project's `.mcp.json` are blocked.
- Direct writes to skill directories or `.mcp.json` are blocked. Commands like `claude mcp add`, `claude plugin install`, `codex mcp add`, `npx skills add` are also blocked and the user is redirected to `anafor ext`.
- The agent cannot give `--accept-risk` approval. Findings are shown to the user; if the user approves, they run the command in their own terminal.
- Blocked extensions are listed at SessionStart. `anafor doctor` shows whether SkillSpector is installed.

**Installation** (Python 3.12 or 3.13):

```bash
py -3.13 -m venv ~/.anafor/tools/skillspector            # Linux/macOS: python3.13 -m venv …
~/.anafor/tools/skillspector/Scripts/python -m pip install git+https://github.com/NVIDIA/skillspector.git
```

To use an installation in a different location, set `extensions.skillspector_bin`.

**Limits:**
- SkillSpector is not a sandbox. A clean result does not prove an extension is safe; it is one layer of defense.
- Extensions installed manually outside Anafor are only detected.
- Skills/MCPs bundled with plugins and claude.ai connectors are out of scope.

## 8. Migrating from the old software-orchestrator

```bash
node /path/anafor-mcp/dist/cli/main.js migrate /your-project
```

`.orchestrator/` is copied **read-only**: policy (bound to the new project ID), task history, audit, checkpoints and metrics. Worker sessions are not migrated. If run again, it refuses.

## 8b. Workers and terms of use

| Worker | How | Status | Terms note |
|---|---|---|---|
| `codex` | `codex exec` (your own ChatGPT login or API key) | ✅ verified | Official CLI; details below |
| `cirak` | `claude -p --model haiku` | ✅ verified | Official `claude` binary; details below. `ANTHROPIC_API_KEY` is removed from the worker environment |
| `local` | OpenAI-compatible API (Ollama, LM Studio) | ✅ tested with a fake server | Only `analysis`/`review` (does not edit files) |
| `opencode` | `opencode run --format json` | ✅ verified (real opencode 1.19.5 + OpenAI-compatible provider) | API key, local model or ChatGPT plan. **A Claude subscription cannot be used with OpenCode**; `anthropic/*` models only with `allow_anthropic_api` |
| `gemini` | `gemini -p --output-format stream-json --approval-mode auto_edit\|plan` | ✅ verified (real gemini-cli 0.68 + Gemini-API-compatible fake server) | Google AI Pro/Ultra login ended on 2026-06-18; API key, Vertex, or Code Assist Standard/Enterprise only |
| `antigravity` | `agy -p --output-format stream-json --json-schema <file> --mode accept-edits\|plan` | ✅ verified (real agy, conformance test), **disabled by default** | Enabled only from the local `.anafor/config.json`; `gemini-*` models only. No OS sandbox verified (`sandbox: none`): it gets no write jobs while `security.require_os_sandbox` is on. |

**Usage boundary:** Anafor is for personal, local use: your own account and machine, official, unmodified CLIs. It does not read, store, or transmit credentials/session tokens, or bypass limits. Do not offer Anafor as a hosted service to others through your subscription. High parallelism may trigger provider restrictions.

- **Claude:** Anthropic's [Legal & Compliance](https://code.claude.com/docs/en/legal-and-compliance) page permits your own subscription login with the official `claude` binary for ordinary, individual usage. Credential brokering and routing on behalf of others are prohibited.
- **Codex:** official CLI and your own ChatGPT login. The [OpenAI Usage Policies](https://openai.com/policies/usage-policies/) (2026-11-20) prohibit using OpenAI outputs to develop data, scores, or rankings for training competing models. Anafor worker statistics and measurements are for evaluation/benchmarking only and must not be exported as training data. Platforms providing model access to others require OpenAI approval.
- **Gemini CLI:** Google AI Pro/Ultra login ended on 2026-06-18; API key, Vertex, or Code Assist Standard/Enterprise only.
- **Antigravity (ADR-0010, 2026-12-08):** Google updated the [Additional Terms §6](https://antigravity.google/terms) and the [FAQ](https://antigravity.google/docs/faq) on 2026-12-01. Running the unmodified `agy` in headless mode (`agy -p`), "calling it as a tool or subagent from another harness", is now explicitly permitted. Prohibited: using Antigravity OAuth tokens outside the official runtime, using agy as a raw model proxy, and sharing entitlements across users. Anafor runs agy as an independent worker with its own agent loop; it never touches agy's credential files or Google's internal APIs. This first phase uses `gemini-*` models only; Claude and GPT models offered through Antigravity are rejected until their additional terms are verified. ACP-based external orchestration and continuous unattended loops are out of scope. This is not legal advice.
- This information is not legal advice.
- This summary is not legal advice; check the providers' current terms yourself.

Example configuration:

```json
{
  "workers": {
    "local": { "model": "qwen3-coder", "base_url": "http://127.0.0.1:11434/v1" },
    "opencode": { "model": "ollama/qwen3-coder" },
    "antigravity": { "enabled": false }
  },
  "routing": { "review": ["codex", "local", "cirak"] }
}
```

**Antigravity and terminal commands:** headless `agy` automatically denies commands because it cannot ask for permission. Anafor does not use a permission-bypass flag; instead it uses a session-specific `--settings` to allow only these commands: the project's `test_command` value and `workers.antigravity.allowed_commands`. `allowed_commands` and `bin` are read only from the uncommitted `.anafor/config.json`; the repository's `anafor.config.json` cannot set them. agy 1.5.9 does not support wildcards; commands must match **exactly**. The allowlist is also written into the job brief. Denied commands appear as `error` in the job events.

```json
{ "workers": { "antigravity": { "enabled": true, "allowed_commands": ["npm run lint"] } } }
```

To enable Antigravity, accept the `anafor setup` prompt or add `{ "workers": { "antigravity": { "enabled": true } } }` only to the uncommitted `.anafor/config.json`. The repository's `anafor.config.json` cannot enable it. If git tracks `.anafor/config.json`, it counts as repository content: Antigravity enablement, the agy binary, command permissions and `user_config: inherit` are not taken from it (`git rm --cached .anafor/config.json`). The old `accept_terms_risk` and `acknowledge_terms` keys no longer have any effect. If no model is given, agy picks its own default and the stream does not report which model ran, so Anafor always passes `--model` explicitly. The default is `gemini-4-neon-medium`; change it with `workers.antigravity.model`. If the model is not in the official `agy models` list, the worker is marked unavailable.

Real conformance tests (Antigravity: after logging in once with `agy`, `ANAFOR_AGY_BIN=<path to agy.exe> ANAFOR_E2E_AGY=1`):
- OpenCode, with a fake provider, no account needed: `ANAFOR_E2E_OPENCODE_BIN=<path to opencode> npx vitest run test/integration/opencode-real.test.ts`
- Gemini, with a fake API, no account needed: `ANAFOR_E2E_GEMINI_BIN=<path to gemini> npx vitest run test/integration/gemini-real.test.ts`
- With real models: `npx vitest run test/integration/conformance.test.ts` with `ANAFOR_E2E_OPENCODE_MODEL=ollama/qwen3-coder`, `ANAFOR_E2E_GEMINI=1`, `ANAFOR_E2E_AGY=1`

## 9. Adding a new worker

1. `src/adapters/<worker>.ts`: `WorkerAdapter` (`detect`, `capabilities`, `start`, optional `resume`). Convert events to `WorkerEvent`; the last message must be `WorkerResult v1` JSON.
2. Add one line to `src/adapters/registry.ts`.
3. `anafor.config.json` → `routing`.
4. Add one line to `test/integration/conformance.test.ts` and run it with the real worker.

## 10. Troubleshooting

| Symptom | Fix |
|---|---|
| `NOT_INITIALIZED` | `anafor init` in the project root |
| `WORKER_UNAVAILABLE` | `anafor doctor`; `codex login`; reasons in `workers_list` |
| `invalid_output` | `job_events` / `.anafor/jobs/<job>/stdout.log`; the worker did not follow the schema, dispatch again |
| `CONFLICT` (shared) | Only one writing job in the shared workspace; use a worktree |
| `task_merge` CONFLICT | Uncommitted changes in tracked files; commit or stash. Untracked files do not block |
| `task_merge` merge conflict | The merge was rolled back; dispatch a fix job for the conflicting files or use `intervene` |
| Codex job `partial`, tests fail with `spawn EPERM` (Windows) | The Codex sandbox prevents the test runner from spawning child processes. `evidence_generate` → review the diff → `task_accept` + `verified_by_evidence_reason` |
| Gemini: `Invalid auth method selected` | `security.auth.selectedType` must be set in `~/.gemini/settings.json` (`anafor doctor` shows it) |
| The hook blocks everything | `anafor.config.json` → `director_mode: "warn"` (temporarily) |
