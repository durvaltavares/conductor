# One-request project releases

Tested the working changes for Actions #48–53 on
`7d4e7b7f8640456f2e919da1b62132aa9f3f1799`. The starting file tree matched main
at `663b744`. These results concern the development build. Closing an Action does
not attest to a published or deployed build.

## Acceptance

- `pnpm -r typecheck` passed in shared, daemon and web. Daemon smoke, web core,
  Spawn, Agent, instructions, stack sync, instruction upgrade, branch verification
  (254 checks), finish (271 checks) and backup (46 checks) passed.
- `pnpm --filter @conductor/daemon exec tsx --no-warnings=ExperimentalWarning src/session/verify-project-release.ts`
  passed with Claude and Codex identities, the authenticated tool route, disposable
  worktrees, separate databases from the running app and local bare origins.
  The fixture supplied provider edit events through the checkpoint API. It did
  not connect to a live model or use project credentials.
- A clean lead, five integrated jobs and one busy zero-ahead owner produced
  exactly 31 changed files at the verified remote tip. Concurrent calls shared
  one receipt. When Done did not repeat the commit, merge or push. Ignored
  state stayed out of the commit. A same-name agent could not use the lead’s
  endpoint. Preview and disabled project access caused no publication.
- Simulated loss of the push result was reconciled from the remote. Two further
  branches passed the combined check on retry after an initial failure. Revoking
  access prevented retry. A push-only request verified the target. A deploy-only
  request without push access wrote the same SHA once to a local mock destination
  and verified it. Cleanup was previewed only in the new fixture.
- A branch tip change or same-name owner swap during a wait, a different remote
  tip, conflict, partial staging and unrecorded user edit each stopped the operation. The tests
  checked the remote and preserved user content independently of the receipt.
  An idle project release also passed. Existing finish tests cover simulated
  deployment interruptions, verification failures and disposable cleanup.
- Upgrade tests exercised both answers to the one-time review, a mismatched
  job, a repeated decision and later revocation. A Chromium component check at
  340 px light and 1200 px dark exercised keyboard toggles, effective permission
  details, mocked retry and horizontal overflow.
- Scoped instructions accept simple explicit release requests. Arbitrary prose
  and unrecorded shell edits cannot prove project scope or file authorship.
  Resolve uncertain edits with their owner. A conflict may leave earlier local
  merges for review. The coordinator will not publish that partial integration.

## Full suite and baseline

`make test` stopped at the breadcrumb assertion. Running the remaining Makefile
commands individually gave 30 passing commands and five failures across the
35-command list, including fixture setup. All five suites also failed in a
separate archive of the starting revision using the installed dependencies.

| Suite | Observed result |
|---|---|
| Web breadcrumb | Project label class assertion failed on both trees. |
| Web schedule | The paused style uses the Needs You token on both trees. |
| Preview | The Vite probe lost the listener on port 3141. The baseline timed out starting Vite. |
| Terminal | Both trees failed the screen restoration assertion. A working-directory assertion also failed once and passed on repeat. |
| Background | The expected Claude prompt suffix did not match on either tree. |

## Rollback

Before upgrading, save a consistent daemon database backup and the matching
application build. To roll back, stop new requests and check active receipts,
origin and any deployment reservations. Wait for running commands and reconcile
uncertain outcomes. Preserve a copy of current data, then restore the previous
build and its matching backup together with the daemon stopped. Migration 560
is additive but changes how old grants are interpreted. Removing its tables
alone loses review decisions and file attribution. A database restore cannot
undo published commits or deployment effects. Check them independently before
resuming automatic steps.

## Changed files

- `CONTRACT.md` describes scope, authorization, checkpoints and recovery.
- `Makefile` includes the two-provider release regression.
- `docs/MANUAL.md` explains grants, requests, progress and recovery.
- `docs/checks/one-request-project-releases.md` records evidence and rollback.
- `packages/daemon/src/db/migrations/560_release_review.sql` stores review and file ownership records.
- `packages/daemon/src/index.ts` initializes the one-time grant review.
- `packages/daemon/src/routes/agent-commands.ts` lists project reports and accepts scoped retries.
- `packages/daemon/src/routes/helpers.ts` describes explicit steps, scope and preview on the tool surface.
- `packages/daemon/src/routes/session.ts` saves per-job grant review decisions.
- `packages/daemon/src/session/agent-commands.ts` authorizes, plans, executes and verifies releases.
- `packages/daemon/src/session/backends/claude.ts` tracks successful writes and rechecks agent identity.
- `packages/daemon/src/session/backends/codex-github.ts` rechecks local commit and push permissions.
- `packages/daemon/src/session/backends/codex.ts` records file-change events for attribution.
- `packages/daemon/src/session/checkpoint.ts` checks file contents, the index and ownership.
- `packages/daemon/src/session/finish.ts` reconciles automatic steps against release receipts.
- `packages/daemon/src/session/instructions.ts` reports effective operations and current scope.
- `packages/daemon/src/session/release-requests.ts` binds requests, queues owners and recovers receipts.
- `packages/daemon/src/session/verify-finish.ts` checks explicit commit and push dependencies.
- `packages/daemon/src/session/verify-instruction-upgrade.ts` tests migration, review and revocation.
- `packages/daemon/src/session/verify-instructions.ts` checks operation independence and request validation.
- `packages/daemon/src/session/verify-project-release.ts` exercises coordinated releases against bare origins.
- `packages/daemon/src/workspace/branches.ts` stages explicit verified paths and excludes internal state.
- `packages/daemon/src/workspace/verify-branches.ts` checks ignored internal files.
- `packages/shared/src/agent-commands.ts` defines grants, plans and receipt progress.
- `packages/shared/src/wire.ts` exposes pending grant decisions.
- `packages/web/src/actions/route.tsx` links Actions to their release reports.
- `packages/web/src/agent/AgentCommands.tsx` displays the scoped plan and branch reasons.
- `packages/web/src/agent/EditAgent.tsx` shows effective settings when editing a job.
- `packages/web/src/agent/GrantControls.tsx` shares permission labels and restriction details.
- `packages/web/src/agent/InstructionSync.tsx` presents one-time grant choices.
- `packages/web/src/agent/ReleaseDetails.tsx` displays project history, progress, outcomes and retry.
- `packages/web/src/agent/agent.css` styles report and grant details.
- `packages/web/src/agent/agent.tsx` follows queued runs and selects permissions by job and agent.
- `packages/web/src/agent/composer.tsx` exposes effective settings in Reply.
- `packages/web/src/agent/guardrails.ts` keeps project and production grants out of Enable all.
- `packages/web/src/agent/verify.ts` checks report links, grants and automatic steps.
- `packages/web/src/attention/AlertCard.tsx` links Needs You to the same receipt.
- `packages/web/src/fleet/project.tsx` displays recent project releases.
- `packages/web/src/lib/verify.ts` checks job-specific status wiring.
- `packages/web/src/spawn/route.tsx` aligns launch permissions with existing agents.
- `packages/web/src/spawn/verify.ts` checks launch defaults and explicit scope.
