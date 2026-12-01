## What and why

<!-- Describe the problem and the change. Link related issues. -->

## How it was verified

<!-- Commands you ran, tests you added, and any manual checks. -->

## Checklist

- [ ] `bun run lint`, `bun run typecheck`, `bun run test`, `bun run build` all pass
- [ ] Behavior changes are covered by tests (unit/integration, and real E2E if the OpenCode integration changed)
- [ ] Documentation updated (README, `docs/`, CHANGELOG under `Unreleased`)
- [ ] No credentials, tokens, or private paths committed
- [ ] No `ask` permission rules introduced; no writes outside `.claude-opencode/`
