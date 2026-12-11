# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `isolation` config: a bridge-started OpenCode server no longer hands
  delegated agents the MCP servers and skills from your global OpenCode
  config. Allow them globally (`isolation.mcp.allow`, `isolation.skills.allow`,
  or `enabled: true` for all) or per agent (`agents.<name>.isolation`).
  `list_agents` reports `mcp` and `skills` per agent (#10).
- `commands_run_count` on `delegate_task` and `send_message` results counts the
  shell commands the agent ran in that call; the commands themselves come back
  only with `verbose: true`, as `commands_run` (#15).
- `security.denyBroadKill` (default `true`) denies `pkill`, `killall`,
  `fuser -k`, `kill -1`/`kill 0` and `kill` fed by `xargs` or command
  substitution (best effort; `kill $(cat *.pid)` stays allowed). Independently
  of that setting, agents with shell access are told to stop only the
  processes they started (#9).

- `task_status` on `delegate_task`, `send_message` and `get_session` results:
  `awaiting_input`, `awaiting_permission`, `in_progress`, `completed`,
  `failed`, `aborted`, `timed_out`, `blocked_by_policy` or `unknown`. Agents
  are asked to end each turn with a `STATUS:` line; the bridge sets the
  outcomes it observes (timeouts, failures, aborts, permission denials) (#5).

### Changed

- `summary` no longer repeats the items that come back in `findings`, and coder
  agents are told to stop listing every changed file, so a run response keeps
  the status, changed-file count, verification and open items without the
  duplicate text (#15).
- **Breaking:** a run without `model`, agent model or `defaults.model` no
  longer falls back silently to an OpenCode default model from another
  provider (for example `openrouter/...` for a `deepseek-*` agent). It now
  fails with `MODEL_NOT_AVAILABLE` and names the model it refused. If you
  relied on a non-DeepSeek OpenCode default, set `defaults.provider` (for
  example `"anthropic"`) or `defaults.model` in the bridge config (#12).

### Fixed

- `files_changed` is no longer always `0` outside a git repository. It falls
  back to OpenCode's session diff, then to the files touched by `edit`,
  `write` and `apply_patch` calls. It is now `null` (not `0`) when the count
  cannot be determined (#3).

## [2.0.0] - 2026-12-01

OpenCode 2 migration. The bridge now speaks the V2 HTTP API through
`@opencode/client` and requires an OpenCode 2.x server; V1 servers are rejected
with an explicit error.

### Changed

- **Server API.** Replaced `@opencode-ai/sdk` with `@opencode/client` 2.4.3.
  Health is `GET /api/info`, events are `GET /api/event`, prompts are
  `POST /api/session/:id/prompt`, interruption is
  `POST /api/session/:id/interrupt`, and diffs come from
  `GET /api/session/:id/diff`.
- **Location routing.** Requests are scoped with `location: { directory }`
  instead of the V1 `x-opencode-directory` header, and sessions are created in
  the delegated workspace. The bridge verifies the returned location.
- **Agent/model selection.** V2 selects the agent and model on the session
  (`session.create`, `switchAgent`, `switchModel`), not on the prompt. Follow-up
  messages re-apply them before prompting.
- **Agent config.** Inline config is emitted in the native V2 shape:
  `agents.<name>.system` plus ordered `permissions` rules (`shell`, `subagent`,
  `edit`, ...). Agent `temperature` is accepted but ignored by V2.
- **Server auth.** OpenCode 2 always requires HTTP basic auth with the
  `opencode` user. The bridge generates a per-server password when none is
  configured and sends `OPENCODE_PASSWORD`. `OPENCODE_SERVER_USERNAME` and
  `opencode.username` are ignored.
- **Startup.** The bridge parses `server listening on ...`, applies the log
  level through `OPENCODE_LOG_LEVEL`, and waits for the injected agents to load
  before delegating.
- **Packaging.** The optional CLI dependency is now `@opencode/cli` (bins
  `opencode`/`opencode2`), not `opencode-ai`.
- **Runtime.** The bridge runs on Bun 1.3+ (Linux/macOS): the executable uses a
  Bun shebang, `bunx` replaces `npx` in the MCP setup, `bun.lock` replaces the
  npm lockfile, and the test suite uses `bun:test` instead of Vitest. CI is a
  single Ubuntu job that keeps Node 24 only for the optional `@opencode/cli`
  postinstall.

### Fixed

- Auto-rejecting permission requests now uses the V2 `permission.asked` event
  and `POST /api/session/:id/permission/:requestID/reply`.
- `get_diff` uses the actual V2 file patches and status instead of synthesizing
  diff headers.

## [1.1.0] - 2026-09-30

### Added

- **Orchestrator permission overrides.** `delegate_task`, `create_session` and
  `send_message` accept `allow_edits` and `allow_bash` (true grants, false
  revokes, omitted keeps the agent default), so any agent — including
  `deepseek-researcher` — can be given read/write or shell access per call.
  Grants map to safe profiles: sensitive-file protection still applies to
  granted edits and git history protection still applies to granted shell
  access. Sessions persist their permission level (`can_edit` /
  `can_run_bash`), and the task context states the granted permissions
  explicitly.

### Fixed

- **Long delegations failed after exactly ~5 minutes with `fetch failed`.**
  The bridge held a synchronous `POST /session/:id/message` request open for
  the whole run, and Node's built-in fetch aborts requests that take longer
  than 5 minutes to return response headers. Runs now use `prompt_async` plus
  polling, so delegation time is bounded only by the configured timeout.
- Concurrent delegations to the same workspace could start two OpenCode
  servers because startup was not deduplicated; in-flight startups are now
  shared.
- Multiple Claude sessions (each with its own bridge process) overwrote each
  other's entries in the shared session registry; persistence now performs a
  read-merge-write, and stale `running` records from dead bridges are reported
  as failed instead of running forever.

## [1.0.0] - 2026-09-24

First stable release.

### Added

- MCP stdio server with seven tools: `delegate_task`, `create_session`,
  `send_message`, `get_session`, `get_diff`, `abort_session`, `list_agents`.
- OpenCode runtime management: lazy start of one headless server per workspace,
  health checks, LRU eviction (`opencode.maxServers`), crash detection,
  graceful shutdown, and no orphaned processes.
- Agent system with four profiles enforced through OpenCode permissions:
  `deepseek-researcher`, `deepseek-reviewer` (read-only),
  `deepseek-coder` (edits + shell), `deepseek-tester` (shell, no edits).
- Workspace resolution (`cwd` → `CLAUDE_PROJECT_DIR` → process cwd →
  configured default) with canonical-path validation, allowed roots, git-root
  detection, and a per-workspace routing probe (`WORKSPACE_MISMATCH`).
- Persistent sessions: `create_session` / `send_message` keep agent context;
  registry stored at `~/.local/state/claude-opencode-mcp/sessions.json`
  (mode `0600`) and pruned after 14 days.
- `get_diff` for reviewing agent changes: OpenCode session diff when
  available, otherwise a git diff against a baseline captured at session
  creation (pre-existing dirty state is isolated).
- Reliability: per-run timeouts (`AGENT_TIMEOUT`), MCP cancellation
  (`AGENT_ABORTED`), progress notifications, structured error codes, request
  IDs, and a rotating `0600` log file.
- Security defaults: `.env`/key/credential read and edit protection, `git
  commit`/`git push` denied for shell-enabled agents, `external_directory`
  denied, no `ask` permission rules, and auto-rejection of stray permission
  requests so headless runs cannot hang. Log fields matching
  password/secret/token/api-key patterns are redacted.
- Configuration layering: global (`~/.config/claude-opencode-mcp/config.json`),
  project (`.claude-opencode/config.json`), explicit
  (`CLAUDE_OPENCODE_CONFIG`), with deep merge and Zod validation.
- `claude-opencode init` validator/scaffolder (config + agent files, optional
  `.mcp.json`) and `claude-opencode-mcp` executable for `npx`.
- Documentation set covering installation, configuration, Claude Code, OpenCode,
  DeepSeek, agents, workspace model, security, architecture, development,
  contributing, and troubleshooting.
- Test suite: unit and integration tests with a fake OpenCode server, plus
  opt-in real OpenCode/DeepSeek E2E checkpoints and a full multi-agent
  workflow acceptance test.
- CI across Node 20/22/24 (Ubuntu) and Node 24 (macOS), plus an opt-in,
  push-only real-provider E2E job.

[Unreleased]: https://github.com/putuandy/claude-opencode-mcp/compare/v2.0.0...HEAD
[2.0.0]: https://github.com/putuandy/claude-opencode-mcp/compare/v1.1.0...v2.0.0
[1.1.0]: https://github.com/putuandy/claude-opencode-mcp/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/putuandy/claude-opencode-mcp/releases/tag/v1.0.0
