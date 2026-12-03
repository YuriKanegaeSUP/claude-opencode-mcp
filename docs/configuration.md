# Configuration

The bridge reads JSON configuration from three layers, later layers overriding
earlier ones:

1. **Global**: `~/.config/claude-opencode-mcp/config.json`
   (`XDG_CONFIG_HOME` is honoured)
2. **Project**: `<workspace>/.claude-opencode/config.json`
3. **Explicit**: the file named by `CLAUDE_OPENCODE_CONFIG`

Layers are deep-merged, then defaults are applied once. Unknown keys are
ignored; wrong types produce a `CONFIG_INVALID` error that names the file and
the offending fields.

## Full reference

```json
{
  "opencode": {
    "url": null,
    "autoStart": true,
    "hostname": "127.0.0.1",
    "port": 0,
    "startupTimeout": 30000,
    "binary": null,
    "username": null,
    "password": null,
    "logLevel": null,
    "maxServers": 4
  },
  "workspace": {
    "allowedRoots": [],
    "defaultCwd": null
  },
  "defaults": {
    "agent": "deepseek-researcher",
    "provider": "deepseek",
    "model": null
  },
  "timeouts": {
    "execution": 600000
  },
  "security": {
    "protectEnvFiles": true,
    "denyGitPush": true,
    "denyGitCommit": true,
    "denyBroadKill": true,
    "externalDirectory": "deny",
    "extraProtectedPatterns": []
  },
  "isolation": {
    "mcp": { "enabled": false, "allow": [] },
    "skills": { "enabled": false, "allow": [] }
  },
  "limits": {
    "summaryChars": 6000,
    "sessionChars": 20000,
    "diffChars": 60000
  },
  "agents": {
    "deepseek-coder": {
      "model": "deepseek/deepseek-v4-pro"
    }
  }
}
```

### `opencode`

| Key | Default | Meaning |
| --- | --- | --- |
| `url` | `null` | Connect to an existing OpenCode server instead of starting one. |
| `autoStart` | `true` | Start a headless OpenCode server lazily on first use. |
| `hostname` | `127.0.0.1` | Bind address for the started server. |
| `port` | `0` | Port for the started server; `0` picks a free port. |
| `startupTimeout` | `30000` | Milliseconds to wait for the server to listen and its injected agents to load. |
| `binary` | `null` | Explicit path to the OpenCode executable. |
| `username` | `null` | Ignored. OpenCode 2 always uses the `opencode` user. |
| `password` | `null` | HTTP basic auth password. Falls back to `OPENCODE_PASSWORD` / `OPENCODE_SERVER_PASSWORD`. A random password is generated for started servers when unset. |
| `logLevel` | `null` | `DEBUG`, `INFO`, `WARN` or `ERROR`; passed to the server as the lowercase `OPENCODE_LOG_LEVEL`. |
| `maxServers` | `4` | Maximum number of lazily started servers kept alive (LRU eviction of idle servers). |

> **Network exposure:** leave `hostname` at `127.0.0.1`. Binding the OpenCode
> server to a routable address exposes its HTTP API to your network; if you
> must, set `OPENCODE_SERVER_PASSWORD` and firewall the port. See
> [security.md](security.md#network-exposure).

### `workspace`

| Key | Default | Meaning |
| --- | --- | --- |
| `allowedRoots` | `[]` | When non-empty, every workspace must canonicalize inside one of these roots. |
| `defaultCwd` | `null` | Last-resort workspace when no explicit `cwd`, `CLAUDE_PROJECT_DIR` or process directory is usable. |

### `defaults`

| Key | Default | Meaning |
| --- | --- | --- |
| `agent` | `deepseek-researcher` | Agent used when a tool call omits `agent`. |
| `provider` | `deepseek` | Provider used to interpret bare model ids. |
| `model` | `null` | `provider/model` or bare model id; `null` uses OpenCode's default model, and fails with `MODEL_NOT_AVAILABLE` when that model is not from `defaults.provider`. |

### `timeouts`

| Key | Default | Meaning |
| --- | --- | --- |
| `execution` | `600000` | Default per-run timeout in milliseconds. Tools may override with `timeout`. |

### `security`

| Key | Default | Meaning |
| --- | --- | --- |
| `protectEnvFiles` | `true` | Deny `read`/`edit` on `.env*`, keys, credentials and `.ssh/*` (examples stay readable). |
| `denyGitPush` | `true` | Deny shell commands matching `git push*`. |
| `denyGitCommit` | `true` | Deny shell commands matching `git commit*`. |
| `denyBroadKill` | `true` | Deny killing processes by name or port: `pkill`, `killall`, `fuser -k`, and `kill` fed by `xargs`, `$(...)` or backticks. `kill <pid>` and `kill $(cat *.pid)` stay allowed, so agents can stop what they started. Best effort: `bash -c '…'` or `kill $VAR` are not caught. |
| `externalDirectory` | `deny` | Policy for paths outside the workspace: `allow`, `ask` or `deny`. `ask` is discouraged in headless mode. |
| `extraProtectedPatterns` | `[]` | Extra wildcard patterns to deny for read/edit, e.g. `secrets/*`. |

### `isolation`

A bridge-started OpenCode server reads your global OpenCode config, so by
default it would hand every delegated agent your MCP servers and skills. The
bridge denies them instead, through OpenCode `policies` (`mcp.use`,
`skill.use`) in its own inline config. Your OpenCode config files are never
changed, and OpenCode started outside the bridge keeps everything.

| Key | Default | Meaning |
| --- | --- | --- |
| `mcp.enabled` | `false` | `true` gives every agent all your MCP servers (no isolation). |
| `mcp.allow` | `[]` | MCP server names every agent may use, e.g. `["playwright"]`. |
| `skills.enabled` | `false` | `true` gives every agent all your skills. |
| `skills.allow` | `[]` | Skill names every agent may use. |

Per agent, `agents.<name>.isolation.mcp.allow` / `.skills.allow` replace the
global list for that agent only:

```json
{ "agents": { "deepseek-tester": { "isolation": { "mcp": { "allow": ["playwright"] } } } } }
```

- `enabled: true` turns isolation off for every agent; per-agent `allow`
  lists are then ignored.
- Names are exact (no wildcards). An agent denied server `github` also loses a
  server named `github_<anything>`, because OpenCode names MCP tool
  permissions `<server>_<tool>`.
- Like other lists, an `allow` in the project config replaces the global one.
- `list_agents` shows what each agent gets (`mcp`, `skills`: a list, or
  `"all"`). Isolation does not apply to an external server (`opencode.url`),
  shown as `"unmanaged"`.

### `limits`

| Key | Default | Meaning |
| --- | --- | --- |
| `summaryChars` | `6000` | Maximum characters of agent output returned from a run. |
| `sessionChars` | `20000` | Maximum characters of the last summary returned by `get_session`. |
| `diffChars` | `60000` | Maximum characters returned by `get_diff`. |

### `agents`

Per-agent overrides keyed by agent name:

```json
{
  "agents": {
    "deepseek-coder": {
      "description": "Custom description",
      "model": "deepseek/deepseek-v4-pro",
      "prompt": "Custom prompt text",
      "profile": "code",
      "enabled": true
    }
  }
}
```

- `profile` selects the permission profile (`read`, `review`, `code`, `test`) —
  use it when adding a custom agent that is not one of the four built-ins.
- `enabled: false` removes an agent from `list_agents` and delegation.
- `temperature` is accepted for compatibility but ignored: OpenCode 2 does not
  send agent sampling options to the model.
- Project-local markdown files in `.claude-opencode/agents/` take precedence
  over built-in prompts; config `agents` overrides take precedence over both.

## Connecting to an existing OpenCode server

```json
{
  "opencode": {
    "url": "http://127.0.0.1:4096",
    "autoStart": false
  }
}
```

Start the server yourself:

```bash
opencode serve --port 4096
```

In external-server mode the bridge cannot inject agent definitions or
permissions. It calls `GET /api/agent` and refuses to delegate when the four
required agents are missing (`AGENT_NOT_FOUND`). Install them by copying the
files from `agents/` into `.opencode/agents/` in the project, or run
`claude-opencode init` and copy from `.claude-opencode/agents/`.

Credentials in the URL (`http://opencode:pass@host:port`) or in `password`
are sent as HTTP basic auth. OpenCode 2 always requires auth; if the external
server generated a password, pass it here or in `OPENCODE_PASSWORD`.

## Environment variables

| Variable | Purpose |
| --- | --- |
| `OPENCODE_BIN` | Path to the OpenCode executable. |
| `OPENCODE_PASSWORD` / `OPENCODE_SERVER_PASSWORD` | Basic auth password for started or external servers. |
| `OPENCODE_SERVER_USERNAME` | Ignored; OpenCode 2 uses `opencode`. |
| `OPENCODE_CONFIG_CONTENT` | Inherited inline OpenCode config; merged with the bridge's agent definitions. |
| `CLAUDE_OPENCODE_CONFIG` | Extra config file with highest precedence. |
| `CLAUDE_OPENCODE_STATE_DIR` | Where sessions and logs are stored. |
| `CLAUDE_OPENCODE_LOG` | `debug`, `info`, `warn`, `error` or `silent`. |
| `CLAUDE_PROJECT_DIR` | Set by Claude Code; used as the default workspace. |
