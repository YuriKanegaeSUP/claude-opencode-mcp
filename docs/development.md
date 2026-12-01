# Development

## Setup

```bash
git clone <repo>
cd claude-opencode-mcp
bun install
```

`@opencode/cli` is an optional dependency, so a local OpenCode 2 binary is
usually available for end-to-end tests without a global install. Its postinstall
runs with Node, so keep Node 24 available when installing the optional CLI; the
bridge and its tests run on Bun.

## Scripts

| Command | What it does |
| --- | --- |
| `bun run build` | Compile TypeScript to `dist/` (emits the executable). |
| `bun run typecheck` | `tsc --noEmit` over `src/` and `tests/`. |
| `bun run lint` | Biome check (lint + format). |
| `bun run lint:fix` | Biome check with safe fixes. |
| `bun run format` | Biome format. |
| `bun run test` | Unit + integration tests with `bun test` (no OpenCode needed). |
| `bun run test:coverage` | Same suite with coverage; enforces the 90% gate (see below). |
| `bun run test:watch` | `bun test` in watch mode. |
| `bun run test:e2e` | Build + real OpenCode/DeepSeek E2E tests (opt-in). |
| `bun run dup:check` | jscpd over `src/`; fails above 2% duplicated lines. |
| `bun run dev` | Run the MCP server from source with Bun. |

## Test layers

```text
tests/unit/          pure logic: workspace, config, policy, git, text, agents
tests/integration/   MCP server + tools against a fake OpenCode HTTP server
tests/e2e/           real OpenCode + DeepSeek (opt-in)
```

The integration suite (`tests/helpers/fake-opencode.ts`) implements the V2
endpoints the bridge uses — `/api/info`, agents, model defaults, sessions,
messages, prompt, active, interrupt, diff, permissions and events — so the
entire pipeline is exercised deterministically in about twenty seconds.

Tests use `bun:test` (`describe`/`it`/`expect`/`jest`). Unit and integration
scripts pass `--timeout 30000` because a missing external agent takes five
seconds to fail; the default Bun timeout is five seconds.

### Running end-to-end tests

Requirements: an OpenCode binary the bridge can find, and a provider
authenticated (`opencode auth login`).

```bash
# checkpoints: workspace isolation, read-only agents, coder edits + diff,
# session context, abort, stdio MCP server
bun run test:e2e

# full researcher → coder → reviewer → tester workflow on a generated demo project
CLAUDE_OPENCODE_E2E_WORKFLOW=1 bun run test:e2e

# override the model used
CLAUDE_OPENCODE_E2E_MODEL=deepseek/deepseek-flash bun run test:e2e
```

These tests make real model calls and take tens of seconds to minutes.

## Quality gates

CI fails when any of these regresses:

| Gate | Where | Limit |
| --- | --- | --- |
| Coverage | `bunfig.toml` → `coverageThreshold` | 90% of the **lines and functions of every file** under `src/` |
| Duplication | `bun run dup:check` (jscpd) | 2% duplicated lines in `src/` |
| Cognitive complexity | `biome.json` → `complexity.noExcessiveCognitiveComplexity` | 20 per function in `src/` (tests excluded) |

Bun's `coverageThreshold` is **per file**, not global: a single file below 90%
fails the run. It also fails silently — the run ends with `exit 1` and no
message, so look at the coverage table for the offending file. Coverage only
covers files the tests import, and `tests/**` is excluded from the report.

## Continuous integration

`.github/workflows/ci.yml` runs on every push and pull request:

- **test** job — a single Ubuntu runner with Node 24 and Bun 1.3.14:
  `bun install --frozen-lockfile`, `bun run lint` (includes the complexity
  gate), `bun run typecheck`, `bun run test:coverage` (includes the coverage
  gate), `bun run dup:check`, `bun run build`, an executable smoke test
  (`--version`, `--help`) and `bun pm pack --dry-run`. Node 24 is present only
  for the optional `@opencode/cli` postinstall.
- **e2e** job — opt-in and **push-only** (fork PRs never see secrets). Set the
  repository variable `CLAUDE_OPENCODE_E2E=1` and the secret
  `OPENCODE_AUTH_JSON` (contents of a valid OpenCode `auth.json`) to run the
  real DeepSeek checkpoints on Ubuntu.

The `init` integration test adapts when no OpenCode binary is present, so
`bun run test` also passes in environments without the optional CLI.

## Manual smoke test

```bash
bun run build
bun dist/index.js init          # in a scratch project
bun dist/index.js --version
```

Or drive the server with an MCP client:

```bash
claude mcp add opencode --scope local -- bun "$PWD/dist/index.js"
claude mcp list
```

## Code layout

See [architecture.md](architecture.md). House rules:

- Relative imports use `.js` extensions (NodeNext module resolution).
- Zod schemas validate every tool input and config layer.
- All errors are `BridgeError` with a code from `src/errors.ts`.
- Never write to stdout in the server process: stdout is the MCP transport.
  Logging goes to stderr and the log file.
- Tests use temporary directories and never touch the developer's repository.

## Adding a tool

1. Create `src/mcp/tools/<name>.ts` exporting `register<Name>(server, ctx)`.
2. Define the zod input schema and annotations (`readOnlyHint`, etc.).
3. Return `jsonResult(...)` on success and `errorResult(error, requestId)` on
   failure.
4. Register it in `src/mcp/server.ts`.
5. Add unit/integration coverage; extend `docs/` and the README table.

## Adding an agent

Add a markdown file under `agents/` and a profile mapping in
`src/security/policy.ts` if none fits. See
[agent-configuration.md](agent-configuration.md).

## Release checklist

```bash
bun run lint && bun run typecheck && bun run test:coverage && bun run dup:check && bun run build
bun run test:e2e                 # requires OpenCode + provider credentials
CLAUDE_OPENCODE_E2E_WORKFLOW=1 bun run test:e2e
bun pm pack --dry-run
```

Versioning follows [Semantic Versioning](https://semver.org). For a release:

1. Update `CHANGELOG.md` (`Unreleased` → the new version) and bump
   `package.json`.
2. Verify the packed contents with `bun pm pack --dry-run` (dist, agents, docs,
   README, LICENSE, CHANGELOG, SECURITY).
3. Install and smoke-test the tarball in a scratch directory:

   ```bash
   bun pm pack
   bun add -g ./claude-opencode-mcp-<version>.tgz
   claude-opencode-mcp --version
   cd /tmp && claude-opencode init
   ```

4. Publish with `bun publish --access public` (or `npm publish` if preferred).
5. Push the tag and create the GitHub release from the changelog entry.
6. Post-release: remove local tarballs and confirm the
   [CI](https://github.com/putuandy/claude-opencode-mcp/actions) badge is
   green.
