# Agent instruction synchronization acceptance

Tested 2026-12-28 on worktree HEAD `d7980b250499752a073b7158d5fcf3aed0bcb01f`
with the uncommitted changes for Actions #42–#47. Its base tree matches the project’s
`aafe3a9` merge. Node 24.18.1, pnpm, temporary SQLite databases, mocked provider
transports and local test repositories were used. No paid provider, production
service or live project deployment was used.

## Results

| Command | Result |
|---|---|
| `pnpm -r typecheck` | Passed for shared, web and daemon |
| `pnpm --filter @conductor/daemon exec tsx src/session/verify-instruction-upgrade.ts` | Passed for Claude and Codex |
| `pnpm --filter @conductor/daemon exec tsx src/session/verify-instructions.ts` | Passed, including zero database writes on permission queries |
| `pnpm --filter @conductor/daemon exec tsx src/session/verify-stack-sync.ts` | Passed, including two role changes in one job and explicit access selection |
| `pnpm --filter @conductor/daemon exec tsx src/session/verify.ts` | Passed 2,139 checks |
| `pnpm --filter @conductor/daemon exec tsx src/session/verify-answer.ts` | Passed 156 checks |
| `pnpm --filter @conductor/daemon exec tsx src/session/verify-finish.ts` | Passed 270 checks |
| `pnpm --filter @conductor/web exec tsx src/agent/verify.ts` | Passed 495 checks |
| `pnpm --filter @conductor/web exec tsx src/spawn/verify.ts` | Passed 683 checks |
| `git diff --check` | Passed |
| `make test` | Stopped at the existing Project label assertion in `src/lib/verify-crumb.ts`. The component contains two breadcrumbs and the test expects one. Neither file differs from the base. The affected suites were run directly. |

## What was exercised

The upgrade fixture reopens a pre-sync database with the original session IDs,
same-name agents and historical denial text. It checks the actual Claude system
prompt and Codex thread configuration on resume, compares the project status
endpoint with authenticated MCP output, then revokes merge permission. Successful
runs, a missing confirmation and a deliberate retry each receive one request.
The old transcript survives. No approval request or release receipt is created.

The other fixtures cover stable revisions, persona inheritance, local overrides,
changed policy during a turn, stale acknowledgements, session replacement,
missing tools, scoped grants without Action claims, parked decisions, helpers,
automatic finish steps, paused refresh and partial bulk failures. The stack
fixture checks all three save scopes, cancellation, role and stack identity,
legacy records, removed stacks, stale settings and incompatible edits.

Isolated Chromium component checks with mocked HTTP responses exercised dark
and light colors, Enter and Escape, switching agents, a partial bulk failure and
its retry control. The save dialog was checked for cancellation, default scope,
both broader scopes and explicit selection of additional access. These browser
checks used a temporary harness. The checks in the repository use server-rendered
components and fixture requests. The mock transports verify the instructions and
requests sent to the provider. They do not predict how a live model will respond.
A full application restart with live accounts and a production deployment were
outside the acceptance scope.

## Changed files

- `Makefile` runs all three new isolated suites.
- `docs/MANUAL.md` explains synchronization, permissions, propagation, retry and rollback.
- `docs/checks/agent-instruction-sync.md` records the acceptance results and limits.
- `packages/shared/src/wire.ts` defines status, results, launch links and stack previews.
- `packages/daemon/src/db/migrations/530_instruction_sync.sql` stores delivery metadata.
- `packages/daemon/src/db/migrations/540_stack_members.sql` stores stable links and override baselines.
- `packages/daemon/src/routes/helpers.ts` serves scoped permission queries and Action corrections.
- `packages/daemon/src/routes/session.ts` exposes status, refresh and validated stack edits.
- `packages/daemon/src/session/instructions.ts` resolves policy and manages delivery attempts.
- `packages/daemon/src/session/stack-sync.ts` identifies templates, links launch rows and plans changes.
- `packages/daemon/src/session/agent-commands.ts` rechecks authorization across asynchronous work.
- `packages/daemon/src/session/backend.ts` defines provider confirmation and tool reporting callbacks.
- `packages/daemon/src/session/backends/claude.ts` sends instructions, reports tools and checks revocations.
- `packages/daemon/src/session/backends/codex.ts` refreshes thread instructions and confirms accepted turns.
- `packages/daemon/src/session/backends/codex-github.ts` checks current authority before writes.
- `packages/daemon/src/session/supervisor.ts` shares configuration between launches and resumes.
- `packages/daemon/src/session/verify.ts` checks provider payloads and session continuity.
- `packages/daemon/src/session/verify-instructions.ts` covers policy isolation and read-only queries.
- `packages/daemon/src/session/verify-instruction-upgrade.ts` exercises upgrades, revocation and retry.
- `packages/daemon/src/session/verify-stack-sync.ts` exercises saved stacks and batch updates.
- `packages/web/src/agent/InstructionSync.tsx` renders the indicator, detail dialog and refresh controls.
- `packages/web/src/agent/agent.tsx` displays status beside agent names.
- `packages/web/src/agent/agent.css` styles the status and dialog in both themes.
- `packages/web/src/agent/endpoints.ts` calls the project status and refresh endpoints.
- `packages/web/src/agent/verify.ts` checks stale status and separate permission and finish sections.
- `packages/web/src/spawn/custom.ts` retains template and row IDs through edits and renames.
- `packages/web/src/spawn/presets.ts` carries custom row identity through launch planning.
- `packages/web/src/spawn/route.tsx` binds launches to saved rows and opens edit previews.
- `packages/web/src/spawn/SaveStack.tsx` presents the three scopes, access choices and results.
- `packages/web/src/spawn/spawn.css` styles the save dialog.
- `packages/web/src/spawn/verify.ts` checks stable identity and selection rules.
