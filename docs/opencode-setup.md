# OpenCode setup

The bridge treats OpenCode as the agent runtime: tools, sessions, permissions
and provider execution all come from OpenCode. It does not reimplement any of
that.

This bridge targets **OpenCode 2.x** (tested against 2.4.3). The V1 HTTP API and
`@opencode-ai/sdk` are no longer supported. The bridge runs on **Bun 1.3+** on
Linux and macOS.

## Install

```bash
curl -fsSL https://opencode.ai/install | bash
opencode --version   # 2.x
```

Or from npm:

```bash
npm install -g @opencode/cli
```

The npm package installs both `opencode` and `opencode2`; the bridge accepts
either name. It also finds a locally installed binary in `node_modules/.bin`, so
adding `@opencode/cli` to a project's dependencies works:

```bash
npm install -D @opencode/cli
```

## How the bridge starts OpenCode

For each workspace, on first use:

1. It resolves the executable (see
   [configuration.md](configuration.md#environment-variables)).
2. It generates a per-server password and starts:

   ```bash
   opencode serve --hostname=127.0.0.1 --port=0
   ```

   with the **workspace as the working directory**, `OPENCODE_PASSWORD` set,
   and the agent definitions passed through `OPENCODE_CONFIG_CONTENT` under the
   V2 `agents` key.

3. It waits for `server listening on <url>`, then polls `GET /api/info` until
   healthy and checks that it is a 2.x server.
4. It waits for the injected agents to appear in `GET /api/agent` before
   delegating.
5. The server stays alive for the rest of the session and is reused by every
   call in that workspace.

OpenCode 2 initializes a location lazily, so a freshly spawned server may list
only built-in agents for a moment. The bridge polls until the generated agents
exist (bounded by `opencode.startupTimeout`), then proceeds.

Servers are stopped on shutdown (SIGTERM, then SIGKILL after 5 seconds), and a
crashed server is detected and restarted on the next call. `opencode.maxServers`
(default 4) bounds how many idle servers are kept alive for multi-project use.

## Workspace routing

V2 scopes every request with an explicit `location: { directory }`; the bridge
no longer relies on the V1 `x-opencode-directory` header. Every session is
created in the delegated workspace and the returned
`session.location.directory` is checked against the workspace before use.

## Permissions from this bridge

The bridge injects four agents (`deepseek-researcher`, `deepseek-reviewer`,
`deepseek-coder`, `deepseek-tester`) with V2 ordered `permissions` rules. The
rules only restrict behaviour; anything not matched is allowed by OpenCode's
base policy, and the user's own global denies are preserved (last matching rule
wins, agent rules last).

| Capability | Rules emitted |
| --- | --- |
| all agents | `.env`/credential `read` denies, `subagent` deny, `question` deny, `external_directory` per `security.*` |
| editors (`coder`, override) | the same protects for `edit`, plus `git push`/`git commit` shell denies |
| shell (`tester`, override) | `git push`/`git commit` shell denies |
| read-only (`researcher`, `reviewer`) | `edit *` deny and `shell *` deny |

Nothing is set to `ask`: the bridge is headless, and an `ask` rule would block a
run until a human answers. The bridge additionally watches OpenCode's
`/api/event` stream and rejects any `permission.asked` event for an active
session, so a run can never hang on approval.

Agent rules are appended after your global rules. Because the bridge emits only
narrow denies (never a broad `allow`), a global deny such as `secrets/*` keeps
working.

## Connecting to an existing server

```json
{
  "opencode": { "url": "http://127.0.0.1:4096", "autoStart": false, "password": "..." }
}
```

The server must expose the V2 API (`GET /api/info`), and the four agents must
exist in that server's configuration. `claude-opencode init` writes agent files
under `.claude-opencode/agents/`; copy them to `.opencode/agents/` in the
project, or add them to the server's global config, to make them available.

If the server is the shared background service, run `opencode api get /api/info`
or `opencode service status` to find its URL. OpenCode 2 always requires auth;
the service prints its password at startup unless you set `OPENCODE_PASSWORD`
yourself.

## Authentication for the server itself

OpenCode 2 uses HTTP basic auth with a fixed username, `opencode`. Set
`OPENCODE_PASSWORD` (or `OPENCODE_SERVER_PASSWORD`, still accepted) or the
`opencode.password` config key. The bridge sends the credentials on every
request and generates a password for servers it starts itself.

`OPENCODE_SERVER_USERNAME` and `opencode.username` are ignored.

## Multiple workspaces

One server per workspace directory is intentional: project OpenCode
configuration (`.opencode/`, `opencode.json`, project agents) is loaded
naturally, and each server's working directory is exactly the delegated
workspace. Idle servers are evicted LRU when `opencode.maxServers` is exceeded.

## Headless caveats

- The bridge disables `OPENCODE_CLIENT` when spawning the server, so it runs as
  a plain headless server rather than inheriting desktop/TUI flags.
- Interactive TUI features (share prompts, dialogs) are not used.
- Streaming is not consumed from the model; the bridge polls session messages
  and emits MCP progress notifications to Claude Code while waiting.
