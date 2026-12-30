/**
 * Track A verification — removing a project, end to end, against a real repo.
 *
 * TRACK A owns this file. It does not touch W0's smoke test.
 *
 *   pnpm --filter @conductor/daemon exec tsx --no-warnings=ExperimentalWarning \
 *     src/session/verify.ts
 *
 * No prerequisites: it builds its own throwaway git repo in $TMPDIR, cuts a real
 * worktree in it, and deletes the lot at the end.
 *
 * WHY THIS SCRIPT EXISTS. `DELETE /api/projects/:id` makes one promise a person
 * has to be able to trust without reading the code: *it forgets, it does not
 * delete*. The cascade runs through three tracks' tables and the neighbouring
 * call in each of them — `WorkspaceService.close`, `WorktreeMgr.remove`,
 * `ServerRegistry.forget` — does touch the filesystem or claim a process died. So
 * the assertions that matter most here are the negative ones: after a removal the
 * worktree directory is still on disk, still registered with git, its branch is
 * still there, and the dev server is still listening.
 *
 * No agent ever reaches the real SDK, so this costs nothing: jobs and agents are
 * inserted through the store, which is what `createJob` would have done before
 * handing them to the SDK, and `sdk.query` is swapped for a fake for the whole run —
 * so a launch nobody meant to cause is a count in `runs`, not a process. Sections 11
 * to 13 launch agents on purpose, through the real supervisor and runner, with the
 * fake reporting whatever cost, retries, replies and ending each check needs.
 *
 * If you interrupt it mid-run the Fastify listener is never closed and the next
 * run dies with EADDRINUSE on 7802:
 *
 *   lsof -ti :7802 | xargs kill -9
 */

import { instructionNotice, resolveInstructions } from './instructions.js';
import { TURN_OUTCOME_INSTRUCTIONS } from './turn-outcome.js';
import { fakeClaudeOutcome } from './verify-turn-fixture.js';
import { CONDUCTOR_LINES, MESSAGE_LINE, SHOWN_LINE, TURN_END_LINE } from './background.js';
import { codexRuntime } from './backends/codex-client.js';
import { codexAutonomyProblem, codexScript, codexSuggestions } from './backends/codex.js';
import { getActionItem } from './actions.js';
import { toolSummary } from './translate.js';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { localInstructions } from './store.js';
import { readingAutonomy, type AgentEdit, type AgentEditSnapshot, type Autonomy } from '@conductor/shared';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelInfo, Options, Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type {
  Agent,
  ModelCatalog,
  PauseAgentResponse,
  Alert,
  DiffResponse,
  FileContentResponse,
  FileTreeResponse,
  Job,
  MonthCorrectionResponse,
  Project,
  ServerFrame,
  Snapshot,
  RuleView,
  ProjectNote,
  ProjectSpend,
  ProviderSpend,
  TerminalRun,
  ProviderInfo,
  ProviderModelList,
  UserTextPayload,
} from '@conductor/shared';
import { allowedUnattended, arbiter, fallbackSuggestions, ruleCovers, toolRuleFor } from '../arbiter/index.js';
import type { PermissionRequest, PermissionRequestResult, SessionConfig, SessionEvent } from '@github/copilot-sdk';
import { build } from '../index.js';
import { MCP_TOOLS, callTool, toolsFor } from '../routes/helpers.js';
import { COMMAND_SAFETY, DEFAULT_COMMAND_GUIDANCE, RELEASE_TOOLS } from '@conductor/shared';
/** Every agent's Actions tools (Amendment 225), after its own. */
const ACTS = ['turn_outcome', 'actions_list', 'action_add', 'action_update', 'action_next', 'action_close', 'action_blocked', 'action_delete', 'action_group_delete', 'actions_manage'];
const CLAUDE_CONDUCTOR = [...ACTS, 'get_current_permissions', ...RELEASE_TOOLS];
const COMMAND_PREAMBLE = `${COMMAND_SAFETY}\n\nCommand guidance within those rules: ${DEFAULT_COMMAND_GUIDANCE}`;
/** A tool list's names with the general Conductor tools removed. */
const own = (names: readonly string[]): string => names.filter((n) => !CLAUDE_CONDUCTOR.includes(n.replace(/^mcp__conductor__/, ''))).join();
import { openDb, row, type Db } from '../db/index.js';
import { eventLog } from '../eventlog.js';
import { preview } from '../preview/index.js';
import { workspace } from '../workspace/service.js';
import type { WorkspaceRecord } from '../workspace/store.js';
import { ALERT_AFTER_MS, Alerts, alerts, classifyRetry, initAlerts, retryNeedsYou } from './alerts.js';
import { agentBudget, budgetState, budgetStop, capState, jobCap, tokens } from './budget.js';
import { backendFor, providerRefusal, registerBackend } from './backends/index.js';
import {
  DEFAULT_AUTONOMY,
  addCostToday,
  addSpendToday,
  agentsThatSpentOn,
  costMonth,
  costMonthRaw,
  monthCorrection,
  costToday,
  costTotal,
  listProjects,
  projectSpend,
  providerSpend,
  getAgent,
  getProject,
  jobCostToday,
  spentToday as agentSpentToday,
  getJob,
  insertAgent,
  insertJob,
  finishRun,
  insertRequest,
  insertRule,
  lastDeferredTool,
  listAgents,
  openRequests,
  openRequestsForAgent,
  setJobStatus,
  setAgentSession,
  setAgentUsage,
  nowIso,
  resolveRequest,
  startRun,
  agentsForJob,
  getAgentBrief,
  getAgentProvider,
  getHelperModel,
  getAgentPersona,
  getHandoff,
  getRerunPending,
  getWentWithout,
  setHandoff,
  setRerunPending,
  setAgentAutonomy,
  setAgentStatus,
  localDay,
  localMonth,
  setDayClock,
  helpersOf,
  pinProjectColors,
  unreportedHelpers,
} from './store.js';
import { AgentRunner, CUT_SHORT, HELPER_TOOLS, sdk } from './runner.js';
import { ClaudeBackend } from './backends/claude.js';
import { copilotModels, copilotSdk, excludedFor, gateCall, openRouterModels, type CopilotClientLike } from './backends/copilot.js';
import { CopilotEvents, apiFailureOf, askFromPermission } from './backends/copilot-events.js';
import {
  MAX_RETRIES,
  RETRY_DELAYS_MS,
  RetryBook,
  decideRetry,
  failureCause,
  fmtDelay,
  onRetryDue,
  resetRetryBook,
  retryBook,
  retryDelaysMs,
  modelWaitNote,
  retryNote,
  type Clock,
} from './retry.js';
import { HEARTBEAT_MS, OUTAGE_CHECKS_MS, OUTAGE_EVERY_MS, OutageBook, STAGGER_MS, onOutageResume, outages, probes, resetOutages, type ResumeAnswer } from './outage.js';
import { BUDGET_ENGINES, GATEWAY_BUDGET_KEY, MONTH_CORRECTION_KEY, type GatewayBalanceResponse, type MonthCorrection, PROJECT_COLORS, PROVIDER_BUDGETS_KEY, RETRY_DELAYS_KEY, claudeRoute, closingHeadingsOf, missingHeadings } from '@conductor/shared';
import { askGateway, catalog, forgetCatalog, forgetProviderModels, known, modelSources, probeGateway, providerModels, refusal } from './models.js';
import { forgetWindows, initWindows, recordRunWindows, recordWindows, reportedWindow, windowsFromResult } from './windows.js';
import {
  HAND_OFF_LINE,
  REPEAT_MARKER,
  STACK_ASK_LINE,
  contextWindow,
  dropRepeats,
  fitTurns,
  handoffCap,
  handoffSection,
  helperReport,
  inStack,
  shareCap,
  stackLine,
  turnsFromEvents,
  type Turn,
  type Upstream,
} from './handoff.js';
import { fileEditFromTool, isWriteTool, normaliseTool, relPath, reversibility, todoFromInput, toolLabel } from './translate.js';
import { describeRule, fileHolds, ruleEntry, settingsFileFor } from './rules.js';
import { patchSettings, readSettings } from '../settings.js';
import { DayWatch, broadcastSpend, costChanged, dayWatch } from '../daily.js';
import { HANDOFF_ASK, OUTAGE_RESUME_NOTE, RESTART_NUDGE, RETRY_NUDGE, SLOTS_KEY, Supervisor, WAKE_NUDGE, slotLimit, strandNote, supervisor, type ProjectRemoval } from './supervisor.js';
import { ancestorsOf, createsCycle, isStuck, rewireOnRemoval, waitersOf, type AddAgentResponse, type RemoveAgentResponse, type StackNode } from '@conductor/shared';
import { heldRefusal, rerunPlan, type RerunNode, type RerunResponse } from '@conductor/shared';
import { rerunNote, rerunStatusNote } from './rerun.js';
import { BUILT_IN_PERSONAS, PERSONAS_KEY, resetPersona, withPersona, withoutPersona, type Persona } from '@conductor/shared';
import { HELPERS_MAX, PIPELINE_HELPERS_MAX, READ_ONLY_BASH, READ_ONLY_BASH_DENIED, SEND_BACKS_MAX, WRITE_TOOLS, helperModel, helperReads, helperSlug, marksOrchestrator, pipelineHelperCap, readOnlyRefusal, roleRefusal, sendBackRefusal, showsOrchestrator, type HelperRole } from '@conductor/shared';
import { getHelperRole, getHelperRoles, startedInLane } from './store.js';
import { lastStatusNote } from './store.js';
import { getRecurring, insertRecurring, listRecurring, runDueRecurring, runRecurringNow, runRequest } from './recurring.js';
import { BEING_RUN, HELPER_NOT_SCHEDULED, NOT_REPEATABLE, PAUSE_UNTIL_KEY, RESULT_SENT_QUEUED, RESULT_STARTED, RESULT_STARTED_HELD, everyProblem, nextRun, runName, type Every, type RecurringJob } from '@conductor/shared';
import { jobRequest, listJobs } from './store.js';
import { RESUME_AT_NOTE, SCHEDULED_TEXT_MAX, Scheduler, deleteScheduled, insertScheduled, listScheduled, nextForSlot, nextWhenDone, scheduler, userPauseNote } from './schedule.js';
import { FolderGoneError, HOLD_NOTE, SLOT_RESUME_NOTE, SLOT_WAIT_NOTE } from './supervisor.js';
import { STACKS_KEY, stacksLimit } from '../slots.js';
import { terminals } from '../terminal/service.js';
import { stubPty } from '../terminal/pty.js';
import { pipelineHelperBrief, pipelineReportClosing, pipelineSection, wakeMessage } from './handoff.js';

/*
 * Nothing here may ask the real model API or start a real Claude Code: §12 answers for
 * both, and until then asking is a failure that names itself.
 */
modelSources.gateway = () => Promise.reject(new Error('verify asked the real model API'));
modelSources.claudeCode = () => Promise.reject(new Error('verify started a real Claude Code'));

const PORT = 7802;
const BASE = `http://127.0.0.1:${PORT}`;
/** A port nothing in this repo's other suites uses, so they can run in any order. */
const DEV_PORT = 3143;

/*
 * `realpathSync` because on macOS `os.tmpdir()` is `/var/folders/…`, a symlink to
 * `/private/var/folders/…`, and the daemon canonicalises every path it stores. A
 * removal reports back the directories it walked away from, so comparing them to
 * a raw tmpdir path would fail on the symlink alone — a verification failing for
 * a reason that has nothing to do with what it verifies.
 */
const ROOT = join(realpathSync(tmpdir()), `conductor-session-verify-${Date.now()}`);
const WT_JOB = 'job_wt';
const IP_JOB = 'job_inplace';
/** Exists only so the removal section has its own fixtures to destroy. */
const SPARE_JOB = 'job_spare';
const WT_PATH = join(ROOT, '.conductor', 'wt', WT_JOB);

let failures = 0;

function check(label: string, cond: boolean, detail = ''): void {
  if (cond) {
    console.log(`  ✓ ${label}`);
  } else {
    failures += 1;
    console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

async function send<T>(
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json()) as T };
}

const get = <T>(path: string): Promise<{ status: number; body: T }> => send<T>('GET', path);

const count = (db: Db, sql: string, ...args: string[]): number =>
  row<{ n: number }>(db.prepare(sql).get(...args))?.n ?? 0;

const git = (args: string[], cwd = ROOT): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

/** One WS connection, collecting frames. Same shape as the smoke test's. */
function connect(): Promise<{ frames: ServerFrame[]; close: () => void }> {
  return new Promise((resolve, reject) => {
    const frames: ServerFrame[] = [];
    const socket = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
    socket.onopen = () => {
      socket.send(JSON.stringify({ type: 'subscribe', since: 0 }));
      resolve({ frames, close: () => socket.close() });
    };
    socket.onmessage = (ev) => frames.push(JSON.parse(String(ev.data)) as ServerFrame);
    socket.onerror = () => reject(new Error('ws error'));
  });
}

const settle = (ms = 250): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Wait for the file-change projection to catch up with a write.
 *
 * `file_changes` is not written by the file route. It is a projection of
 * `file_edit` events, and those come from the watcher after a per-path quiet
 * period — so the bytes are on disk the moment the PUT returns and the row is
 * not. `flush` forces the pending batch out; the polling absorbs fs-event
 * delivery latency, which a fixed sleep would turn into a flaky check.
 */
async function waitForChanges(db: Db, jobId: string, timeoutMs = 6_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await workspace().flush(jobId);
    const n = count(db, 'SELECT COUNT(*) AS n FROM file_changes WHERE job_id = ?', jobId);
    if (n > 0 || Date.now() > deadline) return n;
    await settle(75);
  }
}

/**
 * One run of the fake SDK: the options the runner built, what it was told, a way to
 * hand it messages mid-run, and a handle to end it with the `result` a real query
 * would send.
 */
interface FakeRun {
  options: Options;
  prompts: string[];
  models: string[];
  /** What `setPermissionMode` and `applyFlagSettings` were called with mid-run (Amendment 178). */
  modes: string[];
  flags: Record<string, unknown>[];
  /** Deliver one SDK message, as if the model or the SDK had just sent it. */
  say(m: Record<string, unknown>): void;
  finish(r: {
    cost: number;
    reason?: string;
    subtype?: string;
    isError?: boolean;
    errors?: string[];
    /** The call a `defer` ended the run on, as the SDK names it in `deferred_tool_use`. */
    deferred?: { id: string; name: string; input: Record<string, unknown> };
    /** The HTTP status a failed result names (`api_error_status`), Amendment 123. */
    apiStatus?: number | null;
    /** The result's `modelUsage`, as the SDK keys it (Amendment 163). */
    models?: Record<string, unknown>;
  }): void;
  finished: boolean;
}
const runs: FakeRun[] = [];
const notices = new WeakMap<Options, string>();
// Compare the existing prompt exactly and independently verify the new, per-run policy suffix.
function basePrompt(run?: FakeRun) {
  if (!run) return null;
  const prompt = run.options.systemPrompt;
  const expected = notices.get(run.options);
  if (!expected || !prompt || typeof prompt !== 'object' || !('append' in prompt) ||
      !prompt.append?.endsWith('\n\n' + expected)) throw new Error('Missing or stale Conductor notice');
  return { ...prompt, append: prompt.append.slice(0, -expected.length - 2) };
}

/**
 * Stands in for `query()`. It announces a session (the resumed one, when asked to
 * resume), passes on whatever the check `say`s, and ends when the check calls `finish`.
 * `total_cost_usd` is whatever the check passes — the SDK's own figure, which on a
 * resumed session already includes the earlier spend.
 */
function fakeQuery({
  prompt,
  options,
}: {
  prompt: string | AsyncIterable<SDKUserMessage>;
  options?: Options;
}): Query {
  const inbox: Record<string, unknown>[] = [];
  let result: Parameters<FakeRun['finish']>[0] = { cost: 0 };
  let wake: (() => void) | null = null;
  const poke = (): void => {
    wake?.();
    wake = null;
  };
  const run: FakeRun = {
    options: options ?? {},
    prompts: [],
    models: [],
    modes: [],
    flags: [],
    finished: false,
    say(m) {
      if (run.finished) return;
      inbox.push(m);
      poke();
    },
    finish(r) {
      if (run.finished) return;
      run.finished = true;
      result = r;
      poke();
    },
  };
  runs.push(run);
  const server = options?.mcpServers?.['conductor'];
  if (server?.type === 'http') {
    const id = decodeURIComponent(new URL(server.url).pathname.split('/').at(-1)!);
    notices.set(run.options, instructionNotice(resolveInstructions(openDb(), id).status));
  }
  const sessionId = options?.resume ?? `sess_fake_${runs.length}`;

  void (async () => {
    if (typeof prompt === 'string') return void run.prompts.push(prompt);
    for await (const m of prompt) run.prompts.push(String(m.message.content));
  })();

  async function* messages(): AsyncGenerator<unknown> {
    yield { type: 'system', subtype: 'init', session_id: sessionId };
    for (;;) {
      while (inbox.length > 0) yield { session_id: sessionId, ...inbox.shift() };
      if (run.finished) break;
      await new Promise<void>((r) => (wake = r));
    }
    const r = result;
    if (!r.isError && (!r.subtype || r.subtype === 'success')) fakeClaudeOutcome(options);
    yield {
      type: 'result',
      subtype: r.subtype ?? (r.isError ? 'error_during_execution' : 'success'),
      is_error: r.isError ?? false,
      total_cost_usd: r.cost,
      ...(r.reason ? { terminal_reason: r.reason } : {}),
      ...(r.errors ? { errors: r.errors } : {}),
      ...(r.deferred ? { deferred_tool_use: r.deferred } : {}),
      ...(r.apiStatus !== undefined ? { api_error_status: r.apiStatus } : {}),
      ...(r.models ? { modelUsage: r.models } : {}),
      usage: { input_tokens: 10, output_tokens: 5 },
      session_id: sessionId,
    };
  }
  return Object.assign(messages(), {
    interrupt: async () => run.finish({ cost: 0, reason: 'aborted_streaming', isError: true }),
    setModel: async (model?: string) => void run.models.push(model ?? ''),
    setPermissionMode: async (mode: string) => void run.modes.push(mode),
    applyFlagSettings: async (f: Record<string, unknown>) => void run.flags.push(f),
  }) as unknown as Query;
}

/** Wait until `cond` holds, polling — runs start and settle on their own async chains. */
async function until(cond: () => boolean, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) return false;
    await settle(20);
  }
  return true;
}

const near = (a: number | undefined, b: number): boolean => a !== undefined && Math.abs(a - b) < 1e-9;

/**
 * The `hand_off` tool, called the way an agent's run would call it: through the same
 * `callTool` the MCP endpoint and the in-process tools both serve (Amendment 104). Throws
 * the sentence the agent would have read if it was refused.
 */
function handOffAs(agentId: string, summary = 'Done: it is all in the folder.'): string {
  const r = callTool(agentId, 'hand_off', { summary });
  const said = r.content.map((c) => c.text).join('\n');
  if ('isError' in r && r.isError) throw new Error(`hand_off refused: ${said}`);
  return said;
}

/**
 * One session of the fake Copilot client (Amendment 76): what the backend configured it
 * with, what it was sent, and a way to deliver session events as the runtime would.
 * The permission and question callbacks are on `config`, called as the runtime calls them.
 */
interface FakeCopilotSession {
  id: string;
  resumed: boolean;
  config: SessionConfig;
  prompts: { prompt: string; mode?: string }[];
  models: string[];
  /** The `reasoningEffort` each `setModel` carried (Amendment 178). */
  efforts: (string | undefined)[];
  aborts: number;
  disconnected: boolean;
  emit(type: string, data: Record<string, unknown>, extra?: Record<string, unknown>): void;
  ask(req: Record<string, unknown>): Promise<PermissionRequestResult>;
}
const copilotSessions: FakeCopilotSession[] = [];
const fakeCopilot = {
  auth: { isAuthenticated: false, statusMessage: 'no login in verify' } as { isAuthenticated: boolean; login?: string; statusMessage?: string },
  authFails: false,
  authAsks: 0,
  clients: 0,
  starts: 0,
  stops: 0,
  resumes: [] as string[],
  models: [{ id: 'gpt-5-mini', name: 'GPT-5 mini', supportedReasoningEfforts: ['low', 'high'] }],
};
let eventSeq = 0;

/** Stands in for `new CopilotClient()`. No runtime, no network. */
function fakeCopilotClient(): CopilotClientLike {
  fakeCopilot.clients += 1;
  const open = (id: string, config: SessionConfig, resumed: boolean): FakeCopilotSession => {
    const handlers = new Set<(e: SessionEvent) => void>();
    const s: FakeCopilotSession = {
      id,
      resumed,
      config,
      prompts: [],
      models: [],
      efforts: [],
      aborts: 0,
      disconnected: false,
      emit(type, data, extra = {}) {
        if (type === 'session.idle' && !(data as { aborted?: boolean }).aborted) {
          callTool(id, 'turn_outcome', { status: 'complete' });
        }
        const e = { id: `ev${(eventSeq += 1)}`, parentId: null, timestamp: nowIso(), type, data, ...extra } as unknown as SessionEvent;
        for (const h of [...handlers]) h(e);
      },
      ask: (req) => Promise.resolve(config.onPermissionRequest!(req as unknown as PermissionRequest, { sessionId: id }) as Promise<PermissionRequestResult>),
    };
    const session = {
      sessionId: id,
      on: (h: (e: SessionEvent) => void) => {
        handlers.add(h);
        return () => handlers.delete(h);
      },
      send: async (o: { prompt: string; mode?: string }) => {
        s.prompts.push(o);
        return `msg${s.prompts.length}`;
      },
      abort: async () => {
        s.aborts += 1;
        s.emit('abort', { reason: 'user_initiated' });
        s.emit('session.idle', { aborted: true });
      },
      disconnect: async () => {
        s.disconnected = true;
      },
      setModel: async (m: string, o?: { reasoningEffort?: string }) => {
        s.models.push(m);
        s.efforts.push(o?.reasoningEffort);
      },
    };
    copilotSessions.push(s);
    return session as never;
  };
  return {
    start: async () => void (fakeCopilot.starts += 1),
    stop: async () => {
      fakeCopilot.stops += 1;
      return [];
    },
    getAuthStatus: async () => {
      fakeCopilot.authAsks += 1;
      if (fakeCopilot.authFails) throw new Error('runtime not found');
      return fakeCopilot.auth as never;
    },
    listModels: async () => fakeCopilot.models as never,
    createSession: async (config: SessionConfig) => open(config.sessionId ?? 'no-id', config, false),
    resumeSession: async (id: string, config: SessionConfig) => {
      fakeCopilot.resumes.push(id);
      return open(id, config, true);
    },
  } as unknown as CopilotClientLike;
}

function makeRepo(): void {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(ROOT, { recursive: true });
  writeFileSync(join(ROOT, 'README.md'), '# verify\n\nhand-written, must survive.\n');
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 'verify@conductor.test']);
  git(['config', 'user.name', 'verify']);
  git(['add', '.']);
  git(['commit', '-q', '-m', 'init']);
}

async function main(): Promise<void> {
  process.env['CONDUCTOR_DB'] = join(tmpdir(), `conductor-session-verify-${Date.now()}.db`);
  process.env['CONDUCTOR_PORT'] = String(PORT);
  process.env['LOG_LEVEL'] = 'silent';

  makeRepo();

  const realQuery = sdk.query;
  sdk.query = fakeQuery as typeof sdk.query;
  // Nor a real Copilot runtime, nor OpenRouter (Amendment 76), nor a key from your shell.
  copilotSdk.createClient = fakeCopilotClient;
  copilotSdk.credentialPresent = () => true;
  copilotSdk.fetchOpenRouterModels = () => Promise.reject(new Error('verify asked OpenRouter'));
  delete process.env['OPENROUTER_API_KEY'];

  const app = await build();
  await app.listen({ host: '127.0.0.1', port: PORT });
  const db = openDb();
  const sup = supervisor();

  // Something for the registry to find. Kept running to the end of the script on
  // purpose: the removal must not go anywhere near it.
  const devServer: Server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><body>dev</body></html>');
  });
  await new Promise<void>((r) => devServer.listen(DEV_PORT, '127.0.0.1', r));

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n1 · add a project');
  const added = await send<{ project: { id: string; name: string; path: string } }>(
    'POST',
    '/api/projects',
    { path: ROOT, name: 'verify-repo' },
  );
  check('POST /api/projects → 201', added.status === 201, `got ${added.status}`);
  const projectId = added.body.project.id;

  const listed = await get<{ projects: { id: string }[] }>('/api/projects');
  check('it is listed', listed.body.projects.some((p) => p.id === projectId));

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n2 · give it a history worth losing');

  // Inserted rather than created through /api/jobs: `createJob` starts agents,
  // and a verification suite that spends money is one nobody runs.
  insertJob(db, {
    id: WT_JOB,
    projectId,
    prompt: 'rotate the refresh tokens',
    isolation: 'worktree',
    worktreePath: WT_PATH,
    branch: `conductor/${WT_JOB}`,
    status: 'paused',
    budgetUsd: null,
  });
  insertJob(db, {
    id: IP_JOB,
    projectId,
    prompt: 'a job with no workspace row',
    isolation: 'in_place',
    worktreePath: ROOT,
    branch: 'main',
    status: 'done',
    budgetUsd: null,
  });

  for (const [id, jobId, role] of [
    ['agt_builder', WT_JOB, 'builder'],
    ['agt_reviewer', WT_JOB, 'reviewer'],
    ['agt_scribe', IP_JOB, 'scribe'],
  ]) {
    insertAgent(db, {
      id: id!,
      jobId: jobId!,
      projectId,
      role: role!,
      model: 'claude-sonnet-5',
      sdkSessionId: null,
      status: 'paused',
      blockMode: null,
      costUsd: 0.25,
      inputTokens: 100,
      outputTokens: 50,
      dependsOn: [],
      autonomy: DEFAULT_AUTONOMY,
    });
  }

  /*
   * A third job, purely so the removal section below has something of its own to delete.
   * It used to remove `agt_builder` and `job_inplace`, which the project-removal sections
   * still need — a verify that destroys its own later fixtures fails for a reason that has
   * nothing to do with the code.
   */
  insertJob(db, {
    id: SPARE_JOB,
    projectId,
    prompt: 'a job that exists to be removed',
    isolation: 'in_place',
    worktreePath: ROOT,
    branch: 'main',
    status: 'done',
    budgetUsd: null,
  });
  for (const id of ['agt_spare_a', 'agt_spare_b']) {
    insertAgent(db, {
      id,
      jobId: SPARE_JOB,
      projectId,
      role: id.endsWith('a') ? 'analyst' : 'auditor',
      model: 'sonnet',
      sdkSessionId: null,
      status: 'done',
      blockMode: null,
      costUsd: 0.1,
      inputTokens: 10,
      outputTokens: 5,
      dependsOn: [],
      autonomy: DEFAULT_AUTONOMY,
    });
  }
  startRun(db, 'agt_spare_a', 'sess_spare');

  insertRequest(db, {
    id: 'req_verify',
    agentId: 'agt_builder',
    jobId: WT_JOB,
    projectId,
    kind: 'permission',
    blockMode: 'parked',
    toolName: 'Bash',
    toolUseId: 'tu_1',
    input: { command: 'rm -rf build' },
    label: 'rm -rf build',
    createdAt: nowIso(),
  });
  insertRule(db, { projectId, toolName: 'Bash', ruleContent: 'Bash(git status:*)' });
  startRun(db, 'agt_builder', 'sess_1');
  addCostToday(db, 1.5);
  const spentToday = costToday(db);

  const opened = await send<{ workspace: WorkspaceRecord }>('POST', '/api/workspaces', {
    jobId: WT_JOB,
    projectId,
    repoPath: ROOT,
    isolation: 'worktree',
  });
  check('a real worktree is cut', opened.status === 201, `got ${opened.status}`);
  check('the directory exists', existsSync(WT_PATH));
  check('git registers it', git(['worktree', 'list']).includes(WT_JOB));
  check('the branch exists', git(['branch', '--list', `conductor/${WT_JOB}`]).length > 0);

  const wrote = await send<FileContentResponse>('PUT', `/api/jobs/${WT_JOB}/file`, {
    path: 'src/rotate.js',
    content: 'export const rotate = () => null;\n',
  });
  check('an agent-ish write lands in it', wrote.status === 200, `got ${wrote.status}`);
  const changed = await waitForChanges(db, WT_JOB);
  check('file_changes recorded it', changed > 0, `${changed} rows`);

  const registered = await preview().registry.register({
    jobId: WT_JOB,
    projectId,
    port: DEV_PORT,
    kind: 'vite',
    command: 'pnpm dev',
  });
  check('a dev server is registered', registered !== null);
  preview().console.record(
    { jobId: WT_JOB, projectId, agentId: 'agt_builder' },
    [{ level: 'error', text: 'TypeError: undefined is not a function', at: nowIso() }],
  );
  check('console captured', count(db, 'SELECT COUNT(*) AS n FROM console_entries WHERE job_id = ?', WT_JOB) === 1);

  const seqBefore = eventLog().forJob(WT_JOB).length;
  check('the job has events', seqBefore > 0, `${seqBefore} events`);

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n3 · terminating an agent');

  /*
   * `stopped` exists because none of the other six statuses tells the truth about a
   * killed agent: `done` claims it finished, `failed` claims it errored, `paused` claims
   * you might come back. The assertions here are mostly about that distinction holding
   * all the way through — including that the job it belonged to does NOT go red.
   */
  const terminated = await send<{ agent: { id: string; status: string } }>(
    'POST',
    `/api/agents/agt_reviewer/terminate`,
  );
  check('POST /terminate → 200', terminated.status === 200, `got ${terminated.status}`);
  check(
    'the agent reports itself stopped — not done, not failed',
    terminated.body.agent?.status === 'stopped',
    terminated.body.agent?.status,
  );
  check(
    'and that is what is stored',
    row<{ status: string }>(db.prepare('SELECT status FROM agents WHERE id = ?').get('agt_reviewer'))
      ?.status === 'stopped',
  );
  check(
    'and it has an end time, as a done or failed one does (Amendment 85)',
    row<{ ended_at: string | null }>(db.prepare('SELECT ended_at FROM agents WHERE id = ?').get('agt_reviewer'))
      ?.ended_at != null,
  );
  check(
    'its status change is in the event log',
    eventLog()
      .forJob(WT_JOB)
      .some((e) => e.payload.kind === 'status' && e.payload.status === 'stopped'),
  );
  check(
    'it is no longer live, so a project removal would not refuse for it',
    !sup.isLive('agt_reviewer'),
  );
  check(
    'terminating is idempotent rather than an error',
    (await send('POST', `/api/agents/agt_reviewer/terminate`)).status === 200,
  );
  check(
    'an unknown agent is a 404, not a 500',
    (await send('POST', '/api/agents/agt_nope/terminate')).status === 404,
  );

  // The parked request belonged to agt_builder; terminating it must clear the queue.
  const queueBefore = (await get<{ pending: unknown[] }>('/api/requests')).body.pending.length;
  check('the queue has something in it to begin with', queueBefore > 0, `${queueBefore}`);
  await send('POST', `/api/agents/agt_builder/terminate`);
  const queueAfter = (await get<{ pending: unknown[] }>('/api/requests')).body.pending.length;
  check(
    'a terminated agent stops asking you for things',
    queueAfter === 0,
    `${queueBefore} → ${queueAfter}`,
  );

  const wtJob = row<{ status: string }>(
    db.prepare('SELECT status FROM jobs WHERE id = ?').get(WT_JOB),
  );
  check(
    'the job settles, and NOT as failed — a deliberate stop is not an error',
    wtJob?.status !== 'failed',
    wtJob?.status,
  );

  check('nothing on disk was touched', existsSync(join(WT_PATH, 'src', 'rotate.js')));

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n4 · removing an agent, which terminate deliberately does not do');

  /*
   * Terminate ends the work and leaves the lane on screen reading `stopped`. That is
   * right while you still care what it did, and it is what made "I terminated it and it
   * still hangs on" the obvious conclusion — so removal is a separate verb. These checks
   * are about the boundary between the two: the row goes, the log does not.
   */
  const spareRuns = count(
    db,
    'SELECT COUNT(*) AS n FROM agent_runs WHERE agent_id = ?',
    'agt_spare_a',
  );
  const logBeforeAgentRemoval = eventLog().forJob(WT_JOB).length;

  const removedAgent = await send<{ removed: string }>('DELETE', '/api/agents/agt_spare_a');
  check('DELETE /api/agents/:id → 200', removedAgent.status === 200, `got ${removedAgent.status}`);
  check(
    'the row is gone',
    count(db, 'SELECT COUNT(*) AS n FROM agents WHERE id = ?', 'agt_spare_a') === 0,
  );
  check(
    'its run history cascaded',
    spareRuns > 0 &&
      count(db, 'SELECT COUNT(*) AS n FROM agent_runs WHERE agent_id = ?', 'agt_spare_a') === 0,
    `${spareRuns} runs before`,
  );
  check(
    'and it is out of the snapshot, so it leaves the screen',
    !(await get<Snapshot>('/api/snapshot')).body.agents.some((a) => a.id === 'agt_spare_a'),
  );
  check(
    'the event log keeps its transcript — an orphan is truer than a hole',
    eventLog().forJob(WT_JOB).length === logBeforeAgentRemoval,
    `${eventLog().forJob(WT_JOB).length} vs ${logBeforeAgentRemoval}`,
  );
  check(
    'a second DELETE is a 404, not a 500',
    (await send('DELETE', '/api/agents/agt_spare_a')).status === 404,
  );
  check('and still nothing on disk', existsSync(join(WT_PATH, 'src', 'rotate.js')));

  // Removing a job takes its agents with it, by cascade rather than by loop.
  const spareAgents = count(db, 'SELECT COUNT(*) AS n FROM agents WHERE job_id = ?', SPARE_JOB);
  const removedJob = await send<{ removed: string }>('DELETE', `/api/jobs/${SPARE_JOB}`);
  check('DELETE /api/jobs/:id → 200', removedJob.status === 200, `got ${removedJob.status}`);
  check(
    'the job row is gone',
    count(db, 'SELECT COUNT(*) AS n FROM jobs WHERE id = ?', SPARE_JOB) === 0,
  );
  check(
    'its agents cascaded with it',
    spareAgents > 0 &&
      count(db, 'SELECT COUNT(*) AS n FROM agents WHERE job_id = ?', SPARE_JOB) === 0,
    `${spareAgents} agents before`,
  );
  check(
    'the project itself is untouched',
    count(db, 'SELECT COUNT(*) AS n FROM projects WHERE id = ?', projectId) === 1,
  );

  /*
   * Removing a job's LAST agent leaves the job row behind, which is correct — a job is not
   * its agents — but it must not sit there claiming it might still run. An agentless job
   * reading `queued` is a row promising work that nothing can perform.
   */
  const soloJob = 'job_solo';
  insertJob(db, {
    id: soloJob,
    projectId,
    prompt: 'one agent, about to have none',
    isolation: 'in_place',
    worktreePath: ROOT,
    branch: 'main',
    status: 'queued',
    budgetUsd: null,
  });
  insertAgent(db, {
    id: 'agt_solo',
    jobId: soloJob,
    projectId,
    role: 'builder',
    model: 'sonnet',
    sdkSessionId: null,
    status: 'done',
    blockMode: null,
    costUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    dependsOn: [],
    autonomy: DEFAULT_AUTONOMY,
  });
  await send('DELETE', '/api/agents/agt_solo');
  check(
    'the job survives its last agent — a job is not its agents',
    count(db, 'SELECT COUNT(*) AS n FROM jobs WHERE id = ?', soloJob) === 1,
  );
  check(
    'but stops claiming it is queued, which nothing could act on',
    row<{ status: string }>(db.prepare('SELECT status FROM jobs WHERE id = ?').get(soloJob))
      ?.status === 'done',
    row<{ status: string }>(db.prepare('SELECT status FROM jobs WHERE id = ?').get(soloJob))
      ?.status,
  );
  check(
    'and it is still removable, so it cannot become unreachable',
    (await send('DELETE', `/api/jobs/${soloJob}`)).status === 200,
  );

  /*
   * THE CHECK THAT WAS MISSING, and whose absence let a removed job come back.
   *
   * `workspaces` has no foreign key to `jobs`, and Track C's snapshot contributor
   * republishes any workspace no `jobs` row describes as a synthetic job — plus a
   * synthetic project named after the repo directory. So removing a job without telling
   * Track C resurrected it in every browser as a job nobody launched inside a project that
   * did not exist, and nothing could remove either, because there was no row left to
   * DELETE. Reported as "removing the project failed — no such project".
   */
  check(
    'precondition: a live job still has its workspace row',
    count(db, 'SELECT COUNT(*) AS n FROM workspaces WHERE job_id = ?', WT_JOB) > 0,
    `job_wt has ${count(db, 'SELECT COUNT(*) AS n FROM workspaces WHERE job_id = ?', WT_JOB)}`,
  );
  const ghostJob = 'job_ghost';
  insertJob(db, {
    id: ghostJob,
    projectId,
    prompt: 'about to be removed with a workspace attached',
    isolation: 'worktree',
    worktreePath: join(ROOT, '.conductor', 'wt', ghostJob),
    branch: `conductor/${ghostJob}`,
    status: 'done',
    budgetUsd: null,
  });
  await send('POST', '/api/workspaces', {
    jobId: ghostJob,
    projectId,
    repoPath: ROOT,
    isolation: 'worktree',
  });
  check(
    'a job with a workspace has one to lose',
    count(db, 'SELECT COUNT(*) AS n FROM workspaces WHERE job_id = ?', ghostJob) === 1,
  );
  await send('DELETE', `/api/jobs/${ghostJob}`);
  check(
    'removing the job takes its workspace row with it',
    count(db, 'SELECT COUNT(*) AS n FROM workspaces WHERE job_id = ?', ghostJob) === 0,
  );
  const afterGhost = await get<Snapshot>('/api/snapshot');
  check(
    'so it cannot come back as a synthetic job',
    !afterGhost.body.jobs.some((j) => j.id === ghostJob),
    afterGhost.body.jobs.map((j) => j.id).join(','),
  );
  check(
    'and the worktree it cut is still on disk — removal forgets, it does not delete',
    existsSync(join(ROOT, '.conductor', 'wt', ghostJob)),
  );

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n5 · what survives a restart, and what has to be corrected');

  /*
   * Everything is in SQLite, so a restart remembers projects, jobs, agents, transcripts,
   * open requests, rules and spend. It cannot remember PROCESSES — and a row left saying
   * `working` after a hard kill claims one that does not exist. Nothing resumed it (`pump`
   * only takes `queued`) and nothing noticed (`isLive` is false), so it sat in the single
   * status the product reads as "leave it alone", forever.
   */
  insertJob(db, {
    id: 'job_crash',
    projectId,
    prompt: 'killed mid-run',
    isolation: 'in_place',
    worktreePath: ROOT,
    branch: 'main',
    status: 'working',
    budgetUsd: null,
  });
  for (const [id, status] of [
    ['agt_midrun', 'working'],
    ['agt_queued', 'queued'],
    ['agt_finished', 'done'],
  ] as const) {
    insertAgent(db, {
      id,
      jobId: 'job_crash',
      projectId,
      role: id,
      model: 'sonnet',
      sdkSessionId: 'sess_before_crash',
      status,
      blockMode: null,
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      dependsOn: [],
      autonomy: DEFAULT_AUTONOMY,
    });
  }

  const fixed = sup.reconcile();
  const statusOf = (id: string) =>
    row<{ status: string }>(db.prepare('SELECT status FROM agents WHERE id = ?').get(id))?.status;

  check('reconcile reports what it corrected', fixed === 1, `${fixed}`);
  check(
    'an agent left working by a stop is queued to resume on its own, not silently stuck (Amendment 53)',
    statusOf('agt_midrun') === 'queued',
    statusOf('agt_midrun'),
  );
  check(
    'and it is resumable, because its sdk session id survived',
    row<{ sdk_session_id: string | null }>(
      db.prepare('SELECT sdk_session_id FROM agents WHERE id = ?').get('agt_midrun'),
    )?.sdk_session_id === 'sess_before_crash',
  );
  check(
    'the transcript records why, rather than just changing colour',
    eventLog()
      .forJob('job_crash')
      .some(
        (e) =>
          e.payload.kind === 'status' &&
          e.payload.status === 'queued' &&
          (e.payload.error ?? '').includes('restarted'),
      ),
  );
  check('a queued agent is left for pump', statusOf('agt_queued') === 'queued');
  check('a finished agent is not disturbed', statusOf('agt_finished') === 'done');
  check('running it again changes nothing', sup.reconcile() === 0);

  await send('DELETE', '/api/jobs/job_crash');
  /*
   * Terminating agt_midrun frees a slot and pumps, and agt_queued — same job, next in
   * line — was launched into it, only to be interrupted a moment later. Against the
   * real SDK that was a `claude` process started by removing a job.
   */
  check(
    'removing a job does not launch the agents it is about to stop',
    runs.length === 0,
    `${runs.length} launched: ${runs.map((r) => r.options.resume ?? 'fresh').join(', ')}`,
  );

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n6 · it refuses while an agent is alive');

  // Standing in for a live SDK process. The alternative is launching one, which
  // costs money and makes the suite non-deterministic; what is being verified is
  // the refusal, and `isLive` is exactly the question deleteProject asks.
  const reallyIsLive = sup.isLive.bind(sup);
  sup.isLive = (agentId: string) => agentId === 'agt_builder';

  const refused = await send<{ error: string; detail?: string }>(
    'DELETE',
    `/api/projects/${projectId}`,
  );
  check('DELETE → 409', refused.status === 409, `got ${refused.status}`);
  check('it names the agent in the way', (refused.body.detail ?? '').includes('builder'), refused.body.detail);
  check(
    'and nothing was removed',
    count(db, 'SELECT COUNT(*) AS n FROM jobs WHERE project_id = ?', projectId) === 2,
  );
  check('the worktree is untouched', existsSync(WT_PATH));

  sup.isLive = reallyIsLive;

  /*
   * A workspace closed before its project goes. `close()` soft-deletes — it stamps
   * `removed_at` and keeps the row and its file_changes — and a sweep over live rows
   * only walked straight past it. Seen in a real database: one workspace row and six
   * file_changes for a project that no longer existed.
   */
  const closedJob = 'job_closed_earlier';
  const plantWorkspace = (jobId: string, project: string, removedAt: string | null) => {
    db.prepare(
      `INSERT INTO workspaces (job_id, project_id, repo_path, path, branch, isolation, base_ref, created_at, removed_at)
       VALUES (?, ?, ?, ?, 'main', 'in_place', NULL, ?, ?)`,
    ).run(jobId, project, ROOT, ROOT, new Date().toISOString(), removedAt);
    db.prepare(`INSERT INTO file_changes (job_id, path, at) VALUES (?, 'a.txt', ?)`).run(
      jobId,
      new Date().toISOString(),
    );
  };
  plantWorkspace(closedJob, projectId, new Date().toISOString());

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n7 · remove it');
  /*
   * Captured HERE, not in section 2. The terminate section above legitimately appends to
   * the log, and the claim being tested is narrower than "the log never changes": a
   * PROJECT REMOVAL appends and deletes nothing. Measuring from the wrong moment made
   * this check fail for the one reason that is not a bug.
   */
  const logBeforeRemoval = eventLog().forJob(WT_JOB).length;
  const ws = await connect();
  const removed = await send<{ removed: ProjectRemoval }>('DELETE', `/api/projects/${projectId}`);
  check('DELETE → 200', removed.status === 200, `got ${removed.status}`);
  check('it reports what it forgot', removed.body.removed?.jobs === 2 && removed.body.removed.agents === 3, JSON.stringify(removed.body.removed));
  check(
    'and which directories it walked away from',
    removed.body.removed?.keptOnDisk.includes(WT_PATH) === true,
    JSON.stringify(removed.body.removed?.keptOnDisk),
  );

  const again = await send<{ error: string }>('DELETE', `/api/projects/${projectId}`);
  check('a second DELETE → 404', again.status === 404, `got ${again.status}`);

  await settle();
  check(
    'every browser is told to resync',
    ws.frames.some((f) => f.type === 'resync'),
    ws.frames.map((f) => f.type).join(','),
  );
  ws.close();

  console.log('\n8 · the bookkeeping is gone');
  const gone = await get<{ projects: { id: string }[] }>('/api/projects');
  check('not listed', !gone.body.projects.some((p) => p.id === projectId));
  check('projects row', count(db, 'SELECT COUNT(*) AS n FROM projects WHERE id = ?', projectId) === 0);
  check('jobs cascaded', count(db, 'SELECT COUNT(*) AS n FROM jobs WHERE project_id = ?', projectId) === 0);
  check('agents cascaded', count(db, 'SELECT COUNT(*) AS n FROM agents WHERE project_id = ?', projectId) === 0);
  check('requests cascaded', count(db, 'SELECT COUNT(*) AS n FROM requests WHERE project_id = ?', projectId) === 0);
  check('session rules cascaded', count(db, 'SELECT COUNT(*) AS n FROM session_rules WHERE project_id = ?', projectId) === 0);
  check(
    'run history cascaded',
    count(db, 'SELECT COUNT(*) AS n FROM agent_runs WHERE agent_id = ?', 'agt_builder') === 0,
  );
  check('workspace row', count(db, 'SELECT COUNT(*) AS n FROM workspaces WHERE job_id = ?', WT_JOB) === 0);
  check('file_changes', count(db, 'SELECT COUNT(*) AS n FROM file_changes WHERE job_id = ?', WT_JOB) === 0);
  check('dev_servers', count(db, 'SELECT COUNT(*) AS n FROM dev_servers WHERE job_id = ?', WT_JOB) === 0);
  check('console_entries', count(db, 'SELECT COUNT(*) AS n FROM console_entries WHERE job_id = ?', WT_JOB) === 0);
  check('the watcher is detached', !workspace().list().some((w) => w.jobId === WT_JOB));
  check(
    'a workspace closed before the removal goes too',
    count(db, 'SELECT COUNT(*) AS n FROM workspaces WHERE job_id = ?', closedJob) === 0 &&
      count(db, 'SELECT COUNT(*) AS n FROM file_changes WHERE job_id = ?', closedJob) === 0,
  );

  /*
   * And the ones already stranded by earlier removals, which no project is left to
   * lead to. Swept at startup — but only the REMOVED ones. A live workspace with no
   * job is a bootstrap workspace the snapshot publishes deliberately.
   */
  plantWorkspace('job_stranded', 'prj_long_gone', new Date().toISOString());
  plantWorkspace('job_bootstrap', 'prj_bootstrap', null);
  const swept = workspace().store.sweepOrphans();
  check('the startup sweep drops a stranded removed workspace', swept === 1, `swept ${swept}`);
  check(
    'with its file_changes',
    count(db, 'SELECT COUNT(*) AS n FROM file_changes WHERE job_id = ?', 'job_stranded') === 0,
  );
  check(
    'and leaves a live job-less workspace alone',
    count(db, 'SELECT COUNT(*) AS n FROM workspaces WHERE job_id = ?', 'job_bootstrap') === 1,
  );
  workspace().store.forget('job_bootstrap');

  const snapshot = await get<Snapshot>('/api/snapshot');
  check('out of the snapshot', !snapshot.body.projects.some((p) => p.id === projectId));
  check('its jobs too', !snapshot.body.jobs.some((j) => j.projectId === projectId));
  check(
    'and its dev server',
    !snapshot.body.servers.some((s) => s.jobId === WT_JOB),
    JSON.stringify(snapshot.body.servers),
  );

  console.log('\n9 · what a removal must never touch');
  check(
    'the event log is intact',
    eventLog().forJob(WT_JOB).length === logBeforeRemoval,
    `${eventLog().forJob(WT_JOB).length} vs ${logBeforeRemoval}`,
  );
  check("today's spend is unchanged", costToday(db) === spentToday, `${costToday(db)} vs ${spentToday}`);
  check('the project directory is still there', existsSync(ROOT));
  check(
    'the human-written file is byte-for-byte',
    readFileSync(join(ROOT, 'README.md'), 'utf8') === '# verify\n\nhand-written, must survive.\n',
  );
  check('the worktree directory is still there', existsSync(WT_PATH));
  check('with the agent-written file in it', existsSync(join(WT_PATH, 'src', 'rotate.js')));
  check('git still registers the worktree', git(['worktree', 'list']).includes(WT_JOB));
  check('the branch still exists', git(['branch', '--list', `conductor/${WT_JOB}`]).length > 0);

  const stillServing = await fetch(`http://127.0.0.1:${DEV_PORT}/`).then(
    (r) => r.ok,
    () => false,
  );
  check('the dev server was never signalled', stillServing);

  console.log('\n10 · adding the folder again starts clean');
  const readded = await send<{ project: { id: string } }>('POST', '/api/projects', { path: ROOT });
  check('POST → 201 with a new id', readded.status === 201 && readded.body.project.id !== projectId, `${readded.status} ${readded.body.project?.id}`);
  const afterJobs = await get<{ jobs: { projectId: string }[] }>('/api/jobs');
  check(
    'and no history follows it back',
    !afterJobs.body.jobs.some((j) => j.projectId === readded.body.project.id),
  );

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n11 · a budget is a figure per day (it was a lifetime one), and it stops nothing: past twice it an agent still runs (Amendments 129, 180)');
  /*
   * The cap used to go to the SDK as `maxBudgetUsd`, and then (Amendment 124) twice it, a
   * ceiling the agent was paused and refused at. Amendment 180 took the stop away: a budget
   * only warns, the SDK is given no limit, and nothing is refused for one. These run a real
   * supervisor and runner; only the SDK is fake.
   */
  // A launch an earlier section caused has already failed its own check; counting from
  // here keeps it from failing every `runs[i]` below as well.
  for (const r of runs) r.finish({ cost: 0 });
  runs.length = 0;
  const pid = readded.body.project.id;
  const capped: Agent['autonomy'] = { ...DEFAULT_AUTONOMY, budgetUsd: 25 };
  const fixture = (id: string, jobId: string, a: Partial<Agent>): void => {
    insertAgent(db, {
      id,
      jobId,
      projectId: pid,
      role: 'builder',
      model: 'opus',
      sdkSessionId: null,
      status: 'done',
      blockMode: null,
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      dependsOn: [],
      autonomy: capped,
      ...a,
    });
    /*
     * Amendment 129. A budget counts what was spent TODAY, which the agent row can't say
     * (`costUsd` is its lifetime). A fixture that is created with spend on it is an agent
     * whose whole life happened today, so the same figures are put in `agent_spend_daily`:
     * the dollars as they are, and the tokens as input plus output. Without this a fixture
     * with `costUsd: 51` and a $25 budget would read as having spent nothing.
     */
    if (a.costUsd || a.inputTokens || a.outputTokens) {
      addSpendToday(db, id, { usd: a.costUsd ?? 0, tokens: (a.inputTokens ?? 0) + (a.outputTokens ?? 0) });
    }
  };
  const job = (id: string, budgetUsd: number | null): void => {
    insertJob(db, {
      id,
      projectId: pid,
      prompt: `the ${id} prompt`,
      isolation: 'in_place',
      worktreePath: ROOT,
      branch: 'main',
      status: 'done',
      budgetUsd,
    });
  };
  const lastStatus = (agentId: string) =>
    eventLog()
      .forAgent(agentId)
      .map((e) => e.payload)
      .filter((p) => p.kind === 'status')
      .at(-1);

  job('job_budget', 25);
  fixture('agt_capped', 'job_budget', { sdkSessionId: 'sess_capped', costUsd: 20 });

  const said = await send<{ delivery: string }>('POST', '/api/agents/agt_capped/message', {
    text: 'one more thing',
  });
  check('a message to a finished agent resumes it', said.status === 200 && said.body.delivery === 'resumed', `${said.status} ${JSON.stringify(said.body)}`);
  await until(() => runs.length === 1);
  const first = runs[0];
  check('its own session', first?.options.resume === 'sess_capped', String(first?.options.resume));
  check('and the SDK is given no maxBudgetUsd: a budget only warns (Amendment 180)', first !== undefined && !('maxBudgetUsd' in first.options), `maxBudgetUsd ${first?.options.maxBudgetUsd}`);

  const todayBefore = costToday(db);
  // A resumed session's total carries on from the $20 its transcript saved.
  first?.finish({ cost: 24, reason: 'completed' });
  await until(() => getAgent(db, 'agt_capped')?.status === 'done');
  check('the agent has spent $24 in its lifetime', near(getAgent(db, 'agt_capped')?.costUsd, 24), String(getAgent(db, 'agt_capped')?.costUsd));
  check(
    "today's spend grows by the $4 this run cost, not by the session's whole $24",
    near(costToday(db) - todayBefore, 4),
    `grew by ${costToday(db) - todayBefore}`,
  );

  await send('POST', '/api/agents/agt_capped/message', { text: 'and another' });
  await until(() => runs.length === 2);
  check('the next run gets no maxBudgetUsd either', runs[1] !== undefined && !('maxBudgetUsd' in runs[1].options), `maxBudgetUsd ${runs[1]?.options.maxBudgetUsd}`);
  // Past twice its budget, where the ceiling used to stop it.
  runs[1]?.finish({ cost: 50.2, reason: 'completed' });
  await until(() => getAgent(db, 'agt_capped')?.status !== 'working');
  check('past twice its budget it ends as it would have anyway, not paused', getAgent(db, 'agt_capped')?.status === 'done', getAgent(db, 'agt_capped')?.status);
  check('it reads over its budget: the warning, and only that', budgetState(getAgent(db, 'agt_capped')!) === 'over');
  check("and its job is not failed", getJob(db, 'job_budget')?.status !== 'failed', getJob(db, 'job_budget')?.status);

  const pastCap = await send<{ delivery: string }>('POST', '/api/agents/agt_capped/message', {
    text: 'please carry on',
  });
  check('past twice its budget, a message is still taken', pastCap.status === 200 && pastCap.body.delivery === 'resumed', `${pastCap.status} ${JSON.stringify(pastCap.body)}`);
  await until(() => runs.length === 3);
  check('and runs, the same session, with no limit given the SDK', runs[2]?.options.resume === 'sess_capped' && !('maxBudgetUsd' in runs[2].options), JSON.stringify(runs[2]?.options.resume));
  runs[2]?.finish({ cost: 51, reason: 'completed' });
  await until(() => getAgent(db, 'agt_capped')?.status === 'done');

  const watching = await connect();
  const raised = await send<{ autonomy: Agent['autonomy'] }>('POST', '/api/agents/agt_capped/autonomy', {
    autonomy: { budgetUsd: 60 },
  });
  check('the budget can be raised', raised.status === 200 && raised.body.autonomy.budgetUsd === 60, JSON.stringify(raised.body));
  check('without touching the rest of its autonomy', raised.body.autonomy.mode === capped.mode);
  await settle();
  check(
    'and every tab is told',
    watching.frames.some(
      (f) => f.type === 'entities' && f.agents?.some((a) => a.id === 'agt_capped' && a.autonomy.budgetUsd === 60),
    ),
    watching.frames.map((f) => f.type).join(','),
  );

  /*
   * An agent the old ceiling paused before Amendment 180 stays paused: nothing continues it by
   * itself. Continuing it by hand is never refused, however far past its budget it is.
   */
  const OLD_NOTE = 'budget reached for today — spent $60 of its $25 daily budget, which stops it at $50';
  fixture('agt_old_pause', 'job_budget', { status: 'paused', sdkSessionId: 'sess_old_pause', costUsd: 60 });
  eventLog().emit({ projectId: pid, jobId: 'job_budget', agentId: 'agt_old_pause' }, { kind: 'status', status: 'paused', error: OLD_NOTE });
  sup.pump();
  await settle(100);
  check('an agent the old ceiling paused is not continued by itself', getAgent(db, 'agt_old_pause')?.status === 'paused' && runs.length === 3, `${getAgent(db, 'agt_old_pause')?.status} ${runs.length} runs`);
  const resumed = await send('POST', '/api/agents/agt_old_pause/resume');
  check('resume is accepted, at more than twice its budget', resumed.status === 200, `got ${resumed.status}`);
  await until(() => runs.length === 4);
  check(
    'and continues the SAME session, not a fresh one from the job prompt',
    runs[3]?.options.resume === 'sess_old_pause',
    String(runs[3]?.options.resume),
  );
  await until(() => (runs[3]?.prompts.length ?? 0) > 0);
  check('told to carry on', runs[3]?.prompts[0] === WAKE_NUDGE, JSON.stringify(runs[3]?.prompts));
  check('with no maxBudgetUsd', runs[3] !== undefined && !('maxBudgetUsd' in runs[3].options));
  runs[3]?.finish({ cost: 61, reason: 'completed' });
  await until(() => getAgent(db, 'agt_old_pause')?.status === 'done');
  runs.splice(3, 1);

  /*
   * An agent answered while every slot was taken is queued with its session. pump()
   * used to launch every queued agent fresh, which threw that conversation away.
   */
  job('job_answered', null);
  fixture('agt_answered', 'job_answered', {
    status: 'queued',
    sdkSessionId: 'sess_answered',
    costUsd: 3,
    autonomy: DEFAULT_AUTONOMY,
  });
  sup.pump();
  await until(() => runs.length === 4);
  check('a queued agent with a session resumes it', runs[3]?.options.resume === 'sess_answered', String(runs[3]?.options.resume));
  check('an uncapped agent gets no maxBudgetUsd', runs[3]?.options.maxBudgetUsd === undefined);
  const beforeAnswered = costToday(db);
  // A session whose transcript saved no total starts counting again from zero.
  runs[3]?.finish({ cost: 0.5, reason: 'completed' });
  await until(() => getAgent(db, 'agt_answered')?.status === 'done');
  check(
    'a total that restarted from zero is added to what was spent, not taken as all of it',
    near(getAgent(db, 'agt_answered')?.costUsd, 3.5),
    String(getAgent(db, 'agt_answered')?.costUsd),
  );
  check("and today grows by that run's $0.50", near(costToday(db) - beforeAnswered, 0.5), `grew by ${costToday(db) - beforeAnswered}`);

  /*
   * A job past twice its budget still starts its queued agents (Amendment 180). This pair's
   * job is $25 + $25; the first spent $120 of it, more than twice the $50, and the second
   * starts anyway.
   */
  job('job_pair', 50);
  fixture('agt_first', 'job_pair', { sdkSessionId: 'sess_first', costUsd: 120 });
  fixture('agt_second', 'job_pair', { role: 'reviewer', status: 'queued', dependsOn: ['agt_first'] });
  check('the job reads over its budget', capState(120, jobCap([getAgent(db, 'agt_first')!, getAgent(db, 'agt_second')!])) === 'over');
  sup.pump();
  await until(() => runs.length === 5);
  check(
    'a job past twice its budget still starts its queued agent',
    getAgent(db, 'agt_second')?.status === 'working',
    `${getAgent(db, 'agt_second')?.status} — ${JSON.stringify(lastStatus('agt_second'))}`,
  );
  check('fresh, from the job prompt, with no maxBudgetUsd', runs[4]?.options.resume === undefined && runs[4] !== undefined && !('maxBudgetUsd' in runs[4].options));
  runs[4]?.finish({ cost: 1, reason: 'completed' });
  await until(() => getAgent(db, 'agt_second')?.status === 'done');

  // Past twice its own budget, queued: launched like any other, where it used to be paused at launch.
  fixture('agt_over', 'job_pair', { role: 'validator', status: 'queued', sdkSessionId: 'sess_over', costUsd: 50 });
  sup.pump();
  await until(() => runs.length === 6);
  check('an agent at twice its budget is launched', getAgent(db, 'agt_over')?.status === 'working' && runs[5]?.options.resume === 'sess_over', getAgent(db, 'agt_over')?.status);
  runs[5]?.finish({ cost: 51, reason: 'completed' });
  await until(() => getAgent(db, 'agt_over')?.status === 'done');
  runs.splice(5, 1);

  // §13 reads this one: an agent the old ceiling paused, still paused, is a card in Needs You.
  fixture('agt_spent', 'job_pair', { role: 'validator', status: 'paused', sdkSessionId: 'sess_spent', costUsd: 50 });
  eventLog().emit({ projectId: pid, jobId: 'job_pair', agentId: 'agt_spent' }, { kind: 'status', status: 'paused', error: 'budget reached for today — spent $50 of its $25 daily budget, which stops it at $50' });
  watching.close();

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n12 · switching the model — exact ids from the served list (Amendment 40)');
  const OPUS = 'us.anthropic.claude-opus-5-5';
  const SONNET = 'us.anthropic.claude-sonnet-5';
  /* Claude Code's rows as 2.1.284 gave them on 29 Sep 2026, trimmed. */
  const ccRows = [
    { value: 'default', resolvedModel: `${OPUS}[1m]`, displayName: 'Default (recommended)', supportedEffortLevels: ['low', 'high', 'max'] },
    { value: 'best', resolvedModel: OPUS, displayName: 'Best available' },
    { value: 'opus', resolvedModel: OPUS, displayName: 'Opus 5.5', supportedEffortLevels: ['low', 'high', 'max'] },
    { value: 'sonnet', resolvedModel: SONNET, displayName: 'Sonnet 5' },
    { value: 'haiku', resolvedModel: 'us.anthropic.claude-haiku-4-5-20251001-v1:0', displayName: 'Haiku 4.5' },
  ] as ModelInfo[];
  let gatewayAsks = 0;
  modelSources.gateway = async () => {
    gatewayAsks += 1;
    await new Promise((r) => setTimeout(r, 20));
    return { host: 'gw.test', models: [{ id: 'openai.gpt-5.5' }, { id: SONNET }, { id: OPUS }] };
  };
  modelSources.claudeCode = async () => ccRows;
  forgetCatalog();

  const switches = (): number =>
    eventLog()
      .forAgent('agt_capped')
      .filter((e) => e.payload.kind === 'user_text' && e.payload.text.startsWith('switched to')).length;

  const nickEarly = await send<{ detail?: string }>('POST', '/api/agents/agt_capped/model', { model: 'sonnet' });
  check(
    'a nickname → 400, even before any list is known — an agent keeps an exact id',
    nickEarly.status === 400 && nickEarly.body.detail?.includes('nickname') === true,
    `${nickEarly.status} ${nickEarly.body.detail}`,
  );
  check('checking a model never asks for the list', known() === null && gatewayAsks === 0, `${gatewayAsks} asks`);
  check("with no list, an unlisted id isn't refused — nothing says it isn't served", refusal('us.anthropic.claude-opus-5') === null);

  const [cat, cat2] = (await Promise.all([get<ModelCatalog>('/api/models'), get<ModelCatalog>('/api/models')])).map((r) => r.body) as [ModelCatalog, ModelCatalog];
  check('two pickers opening at once ask the model API once', gatewayAsks === 1, `${gatewayAsks} asks`);
  check(
    'GET /api/models offers what the gateway serves, and says so',
    cat.source === 'gateway' && cat.host === 'gw.test' && cat2.fetchedAt === cat.fetchedAt,
    `${cat.source} ${cat.host}`,
  );
  const ids = cat.models.map((m) => m.id);
  check(
    'Claude first in Claude Code’s order (its recommended default leads), the 1M window as its own choice, others last',
    ids.join() === [`${OPUS}[1m]`, OPUS, SONNET, 'openai.gpt-5.5'].join(),
    ids.join(),
  );
  check(
    'named as Claude Code names them — never after the "default" row',
    cat.models.find((m) => m.id === OPUS)?.label === 'Opus 5.5' &&
      cat.models.find((m) => m.id === `${OPUS}[1m]`)?.label === 'Opus 5.5 · 1M context',
    cat.models.map((m) => `${m.id}=${m.label}`).join(' '),
  );
  check(
    'a model that is not Claude is marked, so the picker can warn',
    cat.models.find((m) => m.id === 'openai.gpt-5.5')?.claude === false &&
      cat.models.filter((m) => m.claude).length === 3,
  );
  check(
    'the tiers resolve to served ids — and haiku, which the settings name but nothing serves, to none',
    cat.tiers.opus === OPUS && cat.tiers.sonnet === SONNET && cat.tiers.haiku === undefined,
    JSON.stringify(cat.tiers),
  );
  check('effort levels come along', cat.models.find((m) => m.id === OPUS)?.effortLevels?.join() === 'low,high,max');

  const unknown = await send<{ detail?: string }>('POST', '/api/agents/agt_capped/model', { model: 'us.anthropic.claude-opus-5' });
  check('a model the gateway does not serve → 400', unknown.status === 400, `got ${unknown.status}`);
  check(
    'naming the host and the ones it does serve',
    unknown.body.detail?.includes('gw.test') === true && unknown.body.detail.includes(SONNET),
    unknown.body.detail,
  );
  const nick = await send<{ detail?: string }>('POST', '/api/agents/agt_capped/model', { model: 'sonnet' });
  check('a nickname now says what it means', nick.status === 400 && nick.body.detail?.includes(SONNET) === true, nick.body.detail);
  const none = await send('POST', '/api/agents/agt_capped/model', {});
  check('no model → 400', none.status === 400, `got ${none.status}`);
  check('and the agent keeps its model', getAgent(db, 'agt_capped')?.model === 'opus');

  const nickJob = await send<{ error?: string; detail?: string }>('POST', '/api/jobs', {
    projectId: 'proj_any',
    prompt: 'go',
    agents: [{ role: 'builder', model: 'opus' }],
  });
  check(
    'a job naming a nickname is refused before anything is made',
    nickJob.status === 400 && nickJob.body.detail?.includes('builder') === true && nickJob.body.detail.includes(OPUS),
    `${nickJob.status} ${nickJob.body.detail}`,
  );

  // Amendment 98: an agent can only wait for one listed before it.
  const jobsBefore = (await get<{ jobs: unknown[] }>('/api/jobs')).body.jobs.length;
  const later = await send<{ detail?: string }>('POST', '/api/jobs', {
    projectId: 'proj_any',
    prompt: 'go',
    agents: [
      { role: 'architect', model: OPUS, dependsOnRoles: ['developer'] },
      { role: 'developer', model: OPUS },
    ],
  });
  check(
    'waiting for an agent listed after it → 400, and says so',
    later.status === 400 && later.body.detail?.includes('comes after it') === true,
    `${later.status} ${later.body.detail}`,
  );
  const loop = await send<{ detail?: string }>('POST', '/api/jobs', {
    projectId: 'proj_any',
    prompt: 'go',
    agents: [
      { role: 'architect', model: OPUS, dependsOnRoles: ['developer'] },
      { role: 'developer', model: OPUS, dependsOnRoles: ['architect'] },
    ],
  });
  check('two agents waiting for each other → 400: neither could ever start', loop.status === 400 && loop.body.detail?.includes('comes after it') === true, `${loop.status} ${loop.body.detail}`);
  check('and nothing was made', (await get<{ jobs: unknown[] }>('/api/jobs')).body.jobs.length === jobsBefore);
  const self = await send<{ detail?: string }>('POST', '/api/jobs', {
    projectId: 'proj_any',
    prompt: 'go',
    agents: [{ role: 'developer', model: OPUS, dependsOnRoles: ['developer'] }],
  });
  check('waiting for itself is still refused as before', self.status === 400 && self.body.detail?.includes('itself') === true, self.body.detail);
  const parsed = await send<{ detail?: string }>('POST', '/api/jobs', {
    projectId: 'proj_none',
    prompt: 'go',
    agents: [
      { role: 'architect', model: OPUS },
      { role: 'developer', model: OPUS, dependsOnRoles: ['architect'] },
    ],
  });
  check(
    'waiting for the one before it passes the check (refused later, for its missing project)',
    parsed.body.detail?.includes('comes after it') !== true && parsed.status !== 201,
    `${parsed.status} ${parsed.body.detail}`,
  );

  const tabs = await connect();
  const toSonnet = await send<{ model: string; appliesTo: string }>('POST', '/api/agents/agt_capped/model', { model: SONNET });
  check(
    'a stopped agent switches from its next run',
    toSonnet.status === 200 && toSonnet.body.model === SONNET && toSonnet.body.appliesTo === 'next run',
    `${toSonnet.status} ${JSON.stringify(toSonnet.body)}`,
  );
  check('the agent row says so', getAgent(db, 'agt_capped')?.model === SONNET);
  await settle();
  check(
    'every tab is told',
    tabs.frames.some((f) => f.type === 'entities' && f.agents?.some((a) => a.id === 'agt_capped' && a.model === SONNET)),
  );
  check('the transcript says it switched', switches() === 1, `${switches()} lines`);
  tabs.close();

  await send('POST', '/api/agents/agt_capped/message', { text: 'now in sonnet' });
  await until(() => runs.length === 6);
  check('the next run is built with the exact id', runs[5]?.options.model === SONNET, String(runs[5]?.options.model));

  const live = await send<{ appliesTo: string }>('POST', '/api/agents/agt_capped/model', { model: OPUS });
  check('a live run switches now', live.status === 200 && live.body.appliesTo === 'now', JSON.stringify(live.body));
  check('through the SDK', runs[5]?.models.join() === OPUS, JSON.stringify(runs[5]?.models));
  check('and the row follows', getAgent(db, 'agt_capped')?.model === OPUS);
  // The session's running total, which now carries on from the $51 §11 left (a smaller one would read as a restart from zero).
  runs[5]?.finish({ cost: 51.5, reason: 'completed' });
  await until(() => getAgent(db, 'agt_capped')?.status === 'done');

  const same = await send<{ appliesTo: string }>('POST', '/api/agents/agt_capped/model', { model: OPUS });
  check('choosing the model it already has changes nothing', same.status === 200 && switches() === 2, `${same.status}, ${switches()} lines`);

  // The gateway can't be asked: Claude Code's list is offered, and it proves nothing.
  modelSources.gateway = () => Promise.reject(new Error('gw.test answered 401 to a request for its models'));
  const fallback = (await get<ModelCatalog>('/api/models?fresh=1')).body;
  check(
    "without the gateway, Claude Code's list, saying why",
    fallback.source === 'claude-code' && fallback.note?.includes('401') === true &&
      fallback.models.some((m) => m.id === 'us.anthropic.claude-haiku-4-5-20251001-v1:0'),
    `${fallback.source} ${fallback.note}`,
  );
  check("and an id missing from it isn't refused — the settings are not the server", refusal('us.anthropic.claude-opus-5') === null);
  modelSources.claudeCode = () => Promise.reject(new Error('Claude Code did not list its models within 20s'));
  const nothing = (await get<ModelCatalog>('/api/models?fresh=1')).body;
  check(
    'with neither, an empty list that says both reasons',
    nothing.source === 'none' && nothing.models.length === 0 && /401/.test(nothing.note ?? '') && /20s/.test(nothing.note ?? ''),
    `${nothing.source} ${nothing.note}`,
  );
  check('and nicknames are still refused', refusal('opus') !== null);
  modelSources.gateway = () => Promise.reject(new Error('verify asked the real model API'));
  modelSources.claudeCode = () => Promise.reject(new Error('verify started a real Claude Code'));
  forgetCatalog();

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n13 · what needs you besides a tool call');
  /*
   * Needs You counted only pending requests. An agent that failed while you were on
   * another screen stayed silent, and one that couldn't reach the model read as working
   * for minutes (F10, F13). The same real supervisor and runner; the fake SDK says the
   * retries and replies a real one would.
   */
  for (const r of runs) r.finish({ cost: 0 });
  runs.length = 0;

  check('no HTTP response is unreachable', classifyRetry(null, 'unknown') === 'unreachable');
  check('a refused login is auth', classifyRetry(401, 'authentication_failed') === 'auth');
  check('…and so is a 403 by its status alone', classifyRetry(403, 'unknown') === 'auth');
  check('…and an account problem, whatever the status', classifyRetry(402, 'billing_error') === 'auth');
  check('a rate limit is throttled', classifyRetry(429, 'rate_limit') === 'throttled');
  check('so is an overloaded API', classifyRetry(529, 'overloaded') === 'throttled');
  check('any other status is the server', classifyRetry(500, 'server_error') === 'server');
  const blip = { cause: 'unreachable', attempt: 1, firstAt: 0, gaveUp: false } as const;
  check('one failed attempt needs nobody', !retryNeedsYou(blip, ALERT_AFTER_MS - 1));
  check('…until it has been failing for 20 s', retryNeedsYou(blip, ALERT_AFTER_MS));
  check(
    'a busy API never needs you while it retries',
    !retryNeedsYou({ ...blip, cause: 'throttled', attempt: 9 }, ALERT_AFTER_MS * 10),
  );
  check('but does once it gives up', retryNeedsYou({ ...blip, cause: 'throttled', gaveUp: true }, 0));
  check(
    'a budget note reads back as the stop it was',
    budgetStop('budget reached — spent $25 of its $25 budget') === 'budget_exhausted' &&
      budgetStop('job budget reached for today') === 'job_budget_reached',
  );
  check('and a pause you asked for is not one', budgetStop('paused by the user') === null && budgetStop(undefined) === null);

  const open = (kind?: Alert['kind']): Alert[] => alerts().list().filter((a) => !kind || a.kind === kind);
  const spent = open('budget').find((a) => a.agentIds[0] === 'agt_spent');
  check('an agent paused on its cap is an alert', spent?.cause === 'budget_exhausted' && spent.jobId === 'job_pair', JSON.stringify(open()));
  const snap = await get<Snapshot>('/api/snapshot');
  check('which a fresh tab gets in the snapshot', snap.body.alerts.some((a) => a.id === spent?.id), JSON.stringify(snap.body.alerts));
  check('a finished agent is not an alert', !open().some((a) => a.agentIds.includes('agt_capped')), JSON.stringify(open().filter((a) => a.agentIds.includes('agt_capped'))));

  job('job_alerts', null);
  for (const id of ['agt_net1', 'agt_net2']) {
    fixture(id, 'job_alerts', { sdkSessionId: `sess_${id}`, autonomy: DEFAULT_AUTONOMY });
  }
  const bell = await connect();
  const alertFrames = () =>
    bell.frames.filter((f): f is Extract<ServerFrame, { type: 'alerts' }> => f.type === 'alerts');
  const retry = (run: FakeRun | undefined, attempt: number, status: number | null, error: string): void =>
    run?.say({ type: 'system', subtype: 'api_retry', attempt, max_retries: 10, retry_delay_ms: 500, error_status: status, error });
  const retries = (agentId: string) =>
    eventLog()
      .forAgent(agentId)
      .flatMap((e) => (e.payload.kind === 'api_retry' ? [e.payload] : []));

  await send('POST', '/api/agents/agt_net1/message', { text: 'go' });
  await until(() => runs.length === 1);
  const net1 = runs[0];
  retry(net1, 1, null, 'unknown');
  await until(() => retries('agt_net1').length === 1);
  const logged = retries('agt_net1')[0];
  check(
    'a retry is in the transcript, with why',
    logged?.cause === 'unreachable' && logged.attempt === 1 && logged.maxRetries === 10 && logged.delayMs === 500 && logged.httpStatus === null,
    JSON.stringify(logged),
  );
  check('one failed attempt is not an alert', open('connection').length === 0, JSON.stringify(open('connection')));
  retry(net1, 2, null, 'unknown');
  await until(() => open('connection').length > 0);
  const outage = open('connection')[0];
  check(
    'the second is',
    outage?.cause === 'unreachable' && outage.attempt === 2 && outage.maxRetries === 10 && outage.gaveUp === false,
    JSON.stringify(outage),
  );
  check('naming the agent and its job', outage?.agentIds.join() === 'agt_net1' && outage.jobId === 'job_alerts');
  const firstTry = eventLog().forAgent('agt_net1').find((e) => e.payload.kind === 'api_retry');
  check('dated from the first attempt that failed', outage?.since === firstTry?.ts, `${outage?.since} vs ${firstTry?.ts}`);
  check('first in the list', alerts().list()[0]?.id === outage?.id);
  await settle(100);
  check('and every tab is told', alertFrames().some((f) => f.alerts.some((a) => a.id === outage?.id)));

  await send('POST', '/api/agents/agt_net2/message', { text: 'go' });
  await until(() => runs.length === 2);
  const net2 = runs[1];
  retry(net2, 3, null, 'unknown');
  await until(() => (open('connection')[0]?.agentIds.length ?? 0) === 2);
  check(
    'a second agent on the same outage joins its alert',
    open('connection').length === 1 && open('connection')[0]?.id === outage?.id,
    JSON.stringify(open('connection')),
  );
  check('which shows the latest attempt', open('connection')[0]?.attempt === 3);

  net1?.say({ type: 'assistant', message: { content: [{ type: 'text', text: 'API Error: Connection error.' }] }, error: 'unknown' });
  await until(() => eventLog().forAgent('agt_net1').some((e) => e.payload.kind === 'text'));
  await settle(50);
  check('an API error written as a reply does not clear it', open('connection').length === 1);
  net1?.say({ type: 'assistant', message: { content: [{ type: 'text', text: 'back again' }] } });
  await until(() => open('connection').length === 0);
  check('a real reply clears it, for both agents', open('connection').length === 0, JSON.stringify(open('connection')));
  await settle(100);
  check('and every tab is told that too', alertFrames().at(-1)?.alerts.every((a) => a.kind !== 'connection') === true);

  retry(net1, 1, 429, 'rate_limit');
  retry(net1, 6, 529, 'overloaded');
  retry(net1, 1, 500, 'server_error');
  await until(() => retries('agt_net1').length === 5);
  check(
    'each cause is told apart',
    retries('agt_net1').slice(2).map((p) => p.cause).join() === 'throttled,throttled,server',
    retries('agt_net1').map((p) => p.cause).join(),
  );
  check('a busy or failing API is not yours to fix while it retries', open('connection').length === 0, JSON.stringify(open('connection')));
  retry(net1, 2, 401, 'authentication_failed');
  await until(() => open('connection').length > 0);
  const login = open('connection')[0];
  check('a refused login is', login?.cause === 'auth' && login.agentIds.join() === 'agt_net1', JSON.stringify(login));

  net1?.finish({ cost: 0.1, isError: true });
  await until(() => open('connection')[0]?.gaveUp === true);
  const gaveUp = open('connection')[0];
  check('a run that ends while retrying gave up', getAgent(db, 'agt_net1')?.status === 'failed' && gaveUp?.cause === 'auth', JSON.stringify(gaveUp));
  check("which is news: its own id, so a dismissed retry can't hide it", gaveUp !== undefined && gaveUp.id !== login?.id);
  check('and its failure is not told twice', !open('failed').some((a) => a.agentIds.includes('agt_net1')), JSON.stringify(open('failed')));

  const dismiss = async (id: string): Promise<number> =>
    (await fetch(`${BASE}/api/alerts/${encodeURIComponent(id)}/dismiss`, { method: 'POST' })).status;
  check('an alert can be put away → 204', (await dismiss(gaveUp?.id ?? '')) === 204);
  check('and is gone from the list', !alerts().list().some((a) => a.id === gaveUp?.id));
  check('a second time there is nothing to put away → 404', (await dismiss(gaveUp?.id ?? '')) === 404);
  check('nor for an id that never was', (await dismiss('failed:nobody:1')) === 404);
  // A fresh Alerts is all a restart leaves it: the outage was only ever in memory.
  initAlerts(db);
  check(
    'after a restart the outage is gone, and the failure it stood for stays put away',
    !alerts().list().some((a) => a.agentIds.includes('agt_net1')),
    JSON.stringify(alerts().list()),
  );

  fixture('agt_broken', 'job_alerts', { role: 'reviewer', sdkSessionId: 'sess_broken', autonomy: DEFAULT_AUTONOMY });
  await send('POST', '/api/agents/agt_broken/message', { text: 'go' });
  await until(() => runs.length === 3);
  runs[2]?.finish({ cost: 0.2, isError: true, reason: 'blocking_limit' });
  await until(() => open('failed').some((a) => a.agentIds[0] === 'agt_broken'));
  const broke = open('failed').find((a) => a.agentIds[0] === 'agt_broken');
  check('an agent that failed is an alert, with why', broke?.cause === 'blocking_limit' && broke.jobId === 'job_alerts', JSON.stringify(open()));
  initAlerts(db);
  check('which a restart does not lose', alerts().list().some((a) => a.id === broke?.id));
  await send('POST', '/api/agents/agt_broken/message', { text: 'try again' });
  await until(() => !open().some((a) => a.agentIds.includes('agt_broken')));
  check('and a message that resumes it clears it', !open().some((a) => a.agentIds.includes('agt_broken')), JSON.stringify(open()));

  // Waiting on an agent that failed (Amendment 85): it stays queued, and Needs You says so.
  fixture('agt_dev_x', 'job_alerts', { role: 'developer', status: 'failed', sdkSessionId: 'sess_dev_x' });
  fixture('agt_rev_x', 'job_alerts', { role: 'reviewer', status: 'queued', dependsOn: ['agt_dev_x'] });
  fixture('agt_stop_x', 'job_alerts', { role: 'validator', status: 'stopped' });
  fixture('agt_scr_x', 'job_alerts', { role: 'scribe', status: 'queued', dependsOn: ['agt_stop_x'] });
  fixture('agt_orch_x', 'job_alerts', { role: 'orchestrator', status: 'queued', dependsOn: ['agt_help_x'] });
  fixture('agt_help_x', 'job_alerts', { role: 'helper', status: 'failed', parentId: 'agt_orch_x' });
  fixture('agt_held_x', 'job_alerts', { role: 'tester', status: 'paused', dependsOn: ['agt_dev_x'] });
  const blocked = (id: string) => open('blocked_dep').find((a) => a.agentIds[0] === id);
  const rev = blocked('agt_rev_x');
  check(
    'an agent waiting on a failed one is an alert, on the one waiting',
    rev?.cause === 'failed' && rev.blockedBy === 'agt_dev_x' && rev.agentIds.length === 1 && rev.jobId === 'job_alerts',
    JSON.stringify(open('blocked_dep')),
  );
  check('and it stays queued', getAgent(db, 'agt_rev_x')?.status === 'queued');
  check('waiting on a stopped one is too', blocked('agt_scr_x')?.cause === 'stopped' && blocked('agt_scr_x')?.blockedBy === 'agt_stop_x');
  check("a helper's orchestrator is not: it goes on without it (Amendment 51)", blocked('agt_orch_x') === undefined);
  check('nor is one that is not queued', blocked('agt_held_x') === undefined);
  setAgentStatus(db, 'agt_dev_x', 'working');
  check('the failed one running again clears it', blocked('agt_rev_x') === undefined, JSON.stringify(open('blocked_dep')));
  for (const id of ['agt_dev_x', 'agt_rev_x', 'agt_scr_x', 'agt_orch_x', 'agt_held_x']) setAgentStatus(db, id, 'done');
  check('and none is left once they have moved on', open('blocked_dep').length === 0, JSON.stringify(open('blocked_dep')));

  // A failure the SDK explains only in `errors`, as a resume of a session that is gone
  // does: no terminal_reason, so the code is a bare "error" (F20).
  const failedStatuses = (agentId: string) =>
    eventLog()
      .forAgent(agentId)
      .flatMap((e) => (e.payload.kind === 'status' && e.payload.status === 'failed' ? [e.payload] : []));
  const GONE = 'No conversation found with session ID: sess_gone';
  fixture('agt_gone', 'job_alerts', { role: 'resumer', sdkSessionId: 'sess_gone', autonomy: DEFAULT_AUTONOMY });
  const beforeGone = runs.length;
  await send('POST', '/api/agents/agt_gone/message', { text: 'carry on' });
  await until(() => runs.length === beforeGone + 1);
  runs[beforeGone]?.finish({ cost: 0, isError: true, errors: [`${GONE}\n    at resume`] });
  await until(() => open('failed').some((a) => a.agentIds[0] === 'agt_gone'));
  const lost = failedStatuses('agt_gone').at(-1);
  check("a failure the SDK explains carries its words, not just 'error'", lost?.error === 'claude_session_missing' && lost.detail?.includes(GONE) === true && lost.detail?.includes('Start a new agent') === true, JSON.stringify(lost));
  const goneAlert = open('failed').find((a) => a.agentIds[0] === 'agt_gone');
  check('and so does its alert', goneAlert?.detail?.includes(GONE) === true && runs.length === beforeGone + 1, JSON.stringify(goneAlert));

  const scopeFor = (agentId: string) => ({ projectId, jobId: 'job_alerts', agentId });
  const recoverFrom = async (id: string, error?: string) => {
    fixture(id, 'job_alerts', { role: 'resumer', sdkSessionId: id, costUsd: 5,
      autonomy: { ...DEFAULT_AUTONOMY, budgetUsd: 9, disallowedTools: ['Write'] } });
    eventLog().emit(scopeFor(id), { kind: 'user_text', text: 'Summarize the inventory.' });
    eventLog().emit(scopeFor(id), { kind: 'text', text: 'Inventory already collected.' });
    const at = runs.length;
    await send('POST', `/api/agents/${id}/message`, { text: 'Write the remaining summary.' });
    await until(() => runs.length === at + 1);
    runs[at]!.finish({ cost: 0, isError: true, errors: [error ?? `No conversation found with session ID: ${id}`] });
    return at;
  };
  const recoveryAt = await recoverFrom('agt_recover_conversation');
  await until(() => !!runs[recoveryAt + 1]?.prompts.length);
  const fresh = runs[recoveryAt + 1]!;
  const recoveryPrompt = fresh.prompts[0] ?? '';
  check('missing Claude conversation recovers once with saved prose and the pending request',
    fresh.options.resume === undefined && recoveryPrompt.includes('Inventory already collected.') &&
    recoveryPrompt.includes('Write the remaining summary.') && recoveryPrompt.includes('Do not replay tool calls') &&
    fresh.options.disallowedTools?.includes('Write') === true && getAgent(db, 'agt_recover_conversation')?.autonomy.budgetUsd === 9 &&
    getAgent(db, 'agt_recover_conversation')?.sdkSessionId === 'agt_recover_conversation');
  fresh.finish({ cost: 1 });
  await until(() => getAgent(db, 'agt_recover_conversation')?.status === 'done');
  const recovered = getAgent(db, 'agt_recover_conversation');
  const newSession = recovered?.sdkSessionId;
  check('the accepted replacement is persisted and keeps previous spend', !!newSession &&
    newSession !== 'agt_recover_conversation' && recovered?.costUsd === 6 &&
    eventLog().conversation('agt_recover_conversation').filter((e) => e.payload.kind === 'user_text' &&
      e.payload.text === 'Write the remaining summary.').length === 1);
  await send('POST', '/api/agents/agt_recover_conversation/message', { text: 'Follow up.' });
  await until(() => runs.length === recoveryAt + 3);
  check('the next turn resumes the replacement conversation', runs[recoveryAt + 2]?.options.resume === newSession);
  runs[recoveryAt + 2]!.finish({ cost: 2 });
  await until(() => getAgent(db, 'agt_recover_conversation')?.status === 'done');
  check('the replacement cumulative spend is added only by its delta', getAgent(db, 'agt_recover_conversation')?.costUsd === 7);

  const failedAt = await recoverFrom('agt_replacement_failed');
  await until(() => runs.length === failedAt + 2);
  runs[failedAt + 1]!.finish({ cost: 0, isError: true, errors: ['Fresh startup failed.'] });
  await until(() => getAgent(db, 'agt_replacement_failed')?.status === 'failed');
  check('a rejected replacement keeps the previous session and gives a next step without retrying',
    runs.length === failedAt + 2 && getAgent(db, 'agt_replacement_failed')?.sdkSessionId === 'agt_replacement_failed' &&
    failedStatuses('agt_replacement_failed').at(-1)?.detail?.includes('Fresh-session recovery failed: Fresh startup failed.') === true);
  const authAt = await recoverFrom('agt_unrelated_resume_error', 'Authentication failed');
  await until(() => getAgent(db, 'agt_unrelated_resume_error')?.status === 'failed');
  check('unrelated errors do not start a replacement conversation', runs.length === authAt + 1 &&
    failedStatuses('agt_unrelated_resume_error').at(-1)?.detail === 'Authentication failed');

  // A run that can't even start: what it threw goes on the one failed status there is.
  fixture('agt_throws', 'job_alerts', { role: 'launcher', sdkSessionId: 'sess_throws', autonomy: DEFAULT_AUTONOMY });
  sdk.query = (() => {
    throw new Error('spawn claude ENOENT\n    at spawn');
  }) as typeof sdk.query;
  await send('POST', '/api/agents/agt_throws/message', { text: 'go' });
  await until(() => getAgent(db, 'agt_throws')?.status === 'failed');
  // And a first launch, which has its own catch.
  const othersQueued = listAgents(db).filter((a) => a.status === 'queued').length;
  fixture('agt_nolaunch', 'job_alerts', { role: 'starter', status: 'queued', autonomy: DEFAULT_AUTONOMY });
  sup.pump();
  await until(() => getAgent(db, 'agt_nolaunch')?.status === 'failed');
  sdk.query = fakeQuery as typeof sdk.query;
  await settle(50);
  const detailOf = (agentId: string) => open('failed').find((a) => a.agentIds[0] === agentId)?.detail;
  const threw = failedStatuses('agt_throws');
  check(
    'one that throws on resume says what, once',
    threw.length === 1 && threw[0]?.detail === 'spawn claude ENOENT' && detailOf('agt_throws') === 'spawn claude ENOENT',
    JSON.stringify(threw),
  );
  const noLaunch = failedStatuses('agt_nolaunch');
  check(
    'and on launch',
    othersQueued === 0 && noLaunch.length === 1 && noLaunch[0]?.error === 'launch_failed' && detailOf('agt_nolaunch') === 'spawn claude ENOENT',
    `${othersQueued} others queued · ${JSON.stringify(noLaunch)}`,
  );

  /*
   * Amendment 149. A throw after the slot is taken but before the run begins — here the
   * engine itself can't be made — used to keep the slot for good, leave the agent `working`
   * and reject a promise nobody awaited. Each agent has its own job, so one failing doesn't
   * settle the job the next one is in. One slot is free, so the next starts only if the
   * failed one gave its slot back.
   */
  const realCopilot = backendFor('copilot')!;
  registerBackend({ ...realCopilot, create: () => { throw new Error('no copilot backend'); } });
  const slotsBefore = sup.slots.used;
  await send('PATCH', '/api/settings', { settings: { [SLOTS_KEY]: String(slotsBefore + 1) } });
  for (const id of ['job_a148', 'job_a148_next', 'job_a148_msg', 'job_a148_after']) job(id, null);
  fixture('agt_a148', 'job_a148', { role: 'starter', status: 'queued', autonomy: DEFAULT_AUTONOMY, provider: 'copilot' } as Partial<Agent>);
  sup.pump();
  await until(() => getAgent(db, 'agt_a148')?.status === 'failed');
  const noEngine = failedStatuses('agt_a148');
  check(
    'a launch that throws before its run begins fails as launch_failed, saying what',
    noEngine.length === 1 && noEngine[0]?.error === 'launch_failed' && detailOf('agt_a148') === 'no copilot backend',
    JSON.stringify(noEngine),
  );
  check('and gives its slot back', sup.slots.used === slotsBefore, `${sup.slots.used} of ${slotsBefore}`);
  const runsBeforeNext = runs.length;
  fixture('agt_a148_next', 'job_a148_next', { role: 'next', status: 'queued', autonomy: DEFAULT_AUTONOMY });
  sup.pump();
  check(
    'so the next queued agent starts in it',
    (await until(() => runs.length === runsBeforeNext + 1)) && getAgent(db, 'agt_a148_next')?.status === 'working',
    `${getAgent(db, 'agt_a148_next')?.status} · ${sup.slots.used} used`,
  );
  runs[runsBeforeNext]?.finish({ cost: 0, reason: 'completed' });
  await until(() => sup.slots.used === slotsBefore);
  // The same through a message to a finished agent (#launchWithPrompt), with one queued
  // that only the slot it gives back can start: kept, there would be one too many in use.
  fixture('agt_a148_msg', 'job_a148_msg', { role: 'resumer', sdkSessionId: 'sess_a148', autonomy: DEFAULT_AUTONOMY, provider: 'copilot' } as Partial<Agent>);
  fixture('agt_a148_after', 'job_a148_after', { role: 'after', status: 'queued', autonomy: DEFAULT_AUTONOMY });
  const runsBeforeAfter = runs.length;
  const messaged = await send('POST', '/api/agents/agt_a148_msg/message', { text: 'carry on' });
  await until(() => getAgent(db, 'agt_a148_msg')?.status === 'failed');
  const noResume = failedStatuses('agt_a148_msg');
  check(
    'a resume that throws before its run begins fails as resume_failed',
    messaged.status === 200 && noResume.length === 1 && noResume[0]?.error === 'resume_failed' && detailOf('agt_a148_msg') === 'no copilot backend',
    `${messaged.status} · ${JSON.stringify(noResume)}`,
  );
  check(
    'and the queued one starts, with no slot kept by the one that failed',
    (await until(() => runs.length === runsBeforeAfter + 1)) && getAgent(db, 'agt_a148_after')?.status === 'working' && sup.slots.used === slotsBefore + 1,
    `${getAgent(db, 'agt_a148_after')?.status} · ${sup.slots.used} used`,
  );
  runs[runsBeforeAfter]?.finish({ cost: 0, reason: 'completed' });
  await until(() => sup.slots.used === slotsBefore);
  registerBackend(realCopilot);
  await send('PATCH', '/api/settings', { settings: { [SLOTS_KEY]: null } });
  for (const id of ['agt_a148', 'agt_a148_msg']) setAgentStatus(db, id, 'done');

  const paused = await send('POST', '/api/agents/agt_net2/pause');
  await until(() => net2?.finished === true);
  await settle(150);
  check(
    'a run you paused stays paused, however its interrupted run ends',
    paused.status === 200 && getAgent(db, 'agt_net2')?.status === 'paused',
    `${paused.status} ${getAgent(db, 'agt_net2')?.status}`,
  );
  check('and is not an alert', !open().some((a) => a.agentIds.includes('agt_net2')), JSON.stringify(open()));

  const FLAKY = DEV_PORT + 1;
  const flaky: Server = createServer((_req, res) => res.end('<html><body>flaky</body></html>'));
  const up = (): Promise<void> => new Promise((r) => flaky.listen(FLAKY, '127.0.0.1', r));
  const down = (): Promise<void> =>
    new Promise((r) => {
      flaky.close(() => r());
      flaky.closeAllConnections();
    });
  const registry = preview().registry;
  await up();
  await registry.register({ jobId: 'job_alerts', projectId: pid, port: FLAKY, startedByAgentId: 'agt_net2' });
  check('a running dev server is no alert', registry.forJob('job_alerts').some((s) => s.alive) && open('server_down').length === 0);
  await down();
  // The liveness sweep is the only thing that notices, every 5 s.
  await until(() => open('server_down').length > 0, 8_000);
  const died = open('server_down')[0];
  check(
    'one that stops answering on its own is',
    died?.port === FLAKY && died.jobId === 'job_alerts' && died.agentIds.join() === 'agt_net2',
    JSON.stringify(open()),
  );
  await settle(100);
  check('and every tab is told', alertFrames().some((f) => f.alerts.some((a) => a.id === died?.id)));
  await up();
  await registry.register({ jobId: 'job_alerts', port: FLAKY });
  check('back up, it clears', open('server_down').length === 0);
  registry.markDown('job_alerts', FLAKY);
  check('one you stopped is no alert', open('server_down').length === 0);
  await registry.register({ jobId: 'job_alerts', port: FLAKY });
  registry.markDown('job_alerts', FLAKY, true);
  const ghost = open('server_down').length;
  await settle(100);
  const toldGhost = alertFrames().at(-1)?.alerts.some((a) => a.kind === 'server_down') === true;
  registry.forget('job_alerts', FLAKY);
  await settle(100);
  check('forgetting a dead one clears it', ghost === 1 && open('server_down').length === 0, `${ghost} then ${open('server_down').length}`);
  check(
    'and every tab is told, though forgetting a dead server says nothing in the log',
    toldGhost && alertFrames().at(-1)?.alerts.every((a) => a.kind !== 'server_down') === true,
  );
  await down();
  bell.close();

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n14 · a resume that cannot make its call');
  /*
   * An MCP call deferred while another call waited for you came back, on resume, to a
   * session whose MCP servers had not reconnected. The SDK ended that run
   * `tool_deferred_unavailable` without running it, and every resume after it the same
   * way, whatever you sent: nothing ever gave the call a result. The runner now forks
   * the session to before the reply that made the call and goes on from there, once
   * (Amendment 30). The session file is faked; the supervisor and runner are real.
   */
  for (const r of runs) r.finish({ cost: 0 });
  runs.length = 0;
  type Chain = Awaited<ReturnType<typeof sdk.getSessionMessages>>;
  const realMessages = sdk.getSessionMessages;
  const realFork = sdk.forkSession;
  const forks: { sessionId: string; upTo: string | undefined }[] = [];
  let chain: Chain = [];
  sdk.getSessionMessages = (async () => chain) as typeof sdk.getSessionMessages;
  sdk.forkSession = (async (sessionId: string, o?: { upToMessageId?: string }) => {
    forks.push({ sessionId, upTo: o?.upToMessageId });
    return { sessionId: `sess_fork_${forks.length}` };
  }) as typeof sdk.forkSession;

  const CALL = { id: 'toolu_get', name: 'mcp__lucid__get_document', input: { doc: '42' } };
  const entry = (type: 'user' | 'assistant', uuid: string, message: unknown) =>
    ({ type, uuid, session_id: 'sess_wedged', message, parent_tool_use_id: null });
  // One reply, as the SDK stores it: its text and its call are two entries sharing an id.
  const WITH_CALL = [
    entry('user', 'u1', { role: 'user', content: 'draw the diagram' }),
    entry('assistant', 'a1', { id: 'msg_1', role: 'assistant', content: [{ type: 'text', text: 'Looking it up.' }] }),
    entry('assistant', 'a2', {
      id: 'msg_1',
      role: 'assistant',
      content: [{ type: 'tool_use', id: CALL.id, name: CALL.name, input: CALL.input }],
    }),
  ] as unknown as Chain;
  const userTexts = (agentId: string) =>
    eventLog()
      .forAgent(agentId)
      .flatMap((e) => (e.payload.kind === 'user_text' ? [e.payload] : []));
  const unavailable = { cost: 0, isError: true, reason: 'tool_deferred_unavailable', deferred: CALL };

  job('job_wedged', null);
  chain = WITH_CALL;
  fixture('agt_wedged', 'job_wedged', { sdkSessionId: 'sess_wedged', autonomy: DEFAULT_AUTONOMY });
  await send('POST', '/api/agents/agt_wedged/message', { text: 'carry on' });
  await until(() => runs.length === 1);
  runs[0]?.finish(unavailable);
  await until(() => runs.length === 2);
  const past = runs[1];
  check('a resume that cannot make its call goes on from a fork', past?.options.resume === 'sess_fork_1', String(past?.options.resume));
  check(
    'cut before the whole reply that made the call',
    forks.length === 1 && forks[0]?.sessionId === 'sess_wedged' && forks[0].upTo === 'u1',
    JSON.stringify(forks),
  );
  await until(() => (past?.prompts.length ?? 0) > 0);
  const told = past?.prompts[0] ?? '';
  check(
    'told what was lost, with your words sent again after it',
    told.includes(CALL.name) && told.includes('"doc":"42"') && told.includes('Make the call again') && told.endsWith('\n\ncarry on'),
    told,
  );
  const wedgedSaid = userTexts('agt_wedged');
  check(
    'your words are logged once, and the note as auto',
    wedgedSaid.filter((p) => p.text === 'carry on').length === 1 &&
      wedgedSaid.at(-1)?.synthetic === true &&
      wedgedSaid.at(-1)?.text.includes(CALL.name) === true &&
      wedgedSaid.at(-1)?.text.endsWith('\n\ncarry on') === false,
    JSON.stringify(wedgedSaid),
  );
  past?.finish({ cost: 0.3, reason: 'completed' });
  await until(() => getAgent(db, 'agt_wedged')?.status === 'done');
  check('then it finishes, not fails', getAgent(db, 'agt_wedged')?.status === 'done' && runs.length === 2, getAgent(db, 'agt_wedged')?.status);
  check('and carries on from the fork', getAgent(db, 'agt_wedged')?.sdkSessionId === 'sess_fork_1', getAgent(db, 'agt_wedged')?.sdkSessionId ?? '');
  check('a call it moved past is not one it is parked on', lastDeferredTool(db, 'agt_wedged') === null);

  // The fork fails the same way: once is all it gets.
  fixture('agt_twice', 'job_wedged', { sdkSessionId: 'sess_twice', autonomy: DEFAULT_AUTONOMY });
  let base = runs.length;
  await send('POST', '/api/agents/agt_twice/message', { text: 'carry on' });
  await until(() => runs.length === base + 1);
  runs[base]?.finish(unavailable);
  await until(() => runs.length === base + 2);
  runs[base + 1]?.finish(unavailable);
  await until(() => getAgent(db, 'agt_twice')?.status === 'failed');
  await settle(100);
  check(
    'a fork that fails the same way is not forked again',
    getAgent(db, 'agt_twice')?.status === 'failed' && runs.length === base + 2 && forks.length === 2,
    `${getAgent(db, 'agt_twice')?.status} · ${runs.length - base} runs · ${forks.length} forks`,
  );

  // Nothing to fork from: the call is not in the session file.
  chain = [];
  fixture('agt_stuck', 'job_wedged', { sdkSessionId: 'sess_stuck', autonomy: DEFAULT_AUTONOMY });
  base = runs.length;
  await send('POST', '/api/agents/agt_stuck/message', { text: 'carry on' });
  await until(() => runs.length === base + 1);
  runs[base]?.finish(unavailable);
  await until(() => getAgent(db, 'agt_stuck')?.status === 'failed');
  await settle(100);
  const stuck = failedStatuses('agt_stuck').at(-1);
  check(
    'one that cannot be forked fails, saying why',
    stuck?.error === 'tool_deferred_unavailable' &&
      stuck.detail?.includes(`stuck on a ${CALL.name} call`) === true &&
      stuck.detail.includes('could not be moved past it') &&
      runs.length === base + 1,
    JSON.stringify(stuck),
  );
  check('and so does its alert', detailOf('agt_stuck') === stuck?.detail, detailOf('agt_stuck') ?? '');

  // What happened to agt_c14406f3: a Lucid call waited for you, a sibling was deferred
  // behind it, and your answer resumed a session that could not make the sibling.
  chain = WITH_CALL;
  fixture('agt_decided', 'job_wedged', {
    sdkSessionId: 'sess_decided',
    status: 'blocked',
    blockMode: 'parked',
    autonomy: DEFAULT_AUTONOMY,
  });
  finishRun(db, startRun(db, 'agt_decided', 'sess_decided'), {
    sdkSessionId: 'sess_decided',
    terminalReason: 'tool_deferred',
    deferredTool: CALL,
  });
  insertRequest(db, {
    id: 'req_lucid',
    agentId: 'agt_decided',
    jobId: 'job_wedged',
    projectId: pid,
    kind: 'permission',
    blockMode: 'parked',
    toolName: 'mcp__lucid__create_document',
    toolUseId: 'toolu_create',
    input: { title: 'diagram' },
    label: 'create a Lucid document',
    createdAt: nowIso(),
  });
  check('a run that deferred is parked on its call', lastDeferredTool(db, 'agt_decided')?.id === CALL.id);
  base = runs.length;
  const decided = await send('POST', '/api/requests/req_lucid/decide', { decision: { type: 'allow_once' } });
  await until(() => runs.length === base + 1);
  check(
    'answering resumes it with nothing sent, for the SDK to re-offer the call',
    decided.status === 200 && runs[base]?.options.resume === 'sess_decided' && runs[base]?.prompts.length === 0,
    `${decided.status} · ${JSON.stringify(runs[base]?.prompts)}`,
  );
  runs[base]?.finish(unavailable);
  await until(() => runs.length === base + 2);
  await until(() => (runs[base + 1]?.prompts.length ?? 0) > 0);
  const toldDecided = runs[base + 1]?.prompts[0] ?? '';
  check(
    'the fork is told what you decided, since the resume that carried it never ran',
    toldDecided.includes('The human approved your mcp__lucid__create_document call') && !toldDecided.includes('Make the call again'),
    toldDecided,
  );
  runs[base + 1]?.finish({ cost: 0.1, reason: 'completed' });
  await until(() => getAgent(db, 'agt_decided')?.status === 'done');
  check('and it finishes', getAgent(db, 'agt_decided')?.status === 'done', getAgent(db, 'agt_decided')?.status);

  // The cause: an MCP call behind one that waits for you is declined, never deferred.
  fixture('agt_sibling', 'job_wedged', { status: 'working', autonomy: DEFAULT_AUTONOMY });
  const waiting = (id: string, toolName: string, toolUseId: string): void =>
    insertRequest(db, {
      id,
      agentId: 'agt_sibling',
      jobId: 'job_wedged',
      projectId: pid,
      kind: 'permission',
      blockMode: 'held',
      toolName,
      toolUseId,
      input: {},
      label: toolName,
      createdAt: nowIso(),
    });
  waiting('req_mcp', 'mcp__lucid__create_document', 'toolu_a');
  const sibling = arbiter().preToolUse({ agentId: 'agt_sibling', toolName: 'mcp__lucid__create_document', toolUseId: 'toolu_b', input: {} });
  check(
    'an MCP call behind a waiting one is declined with a reason, not deferred',
    sibling.kind === 'deny' && (sibling.reason ?? '').includes("waiting for the human's decision"),
    JSON.stringify(sibling),
  );
  resolveRequest(db, 'req_mcp', { type: 'deny', by: 'human' });
  waiting('req_bash', 'Bash', 'toolu_c');
  const bash = arbiter().preToolUse({ agentId: 'agt_sibling', toolName: 'Bash', toolUseId: 'toolu_d', input: {} });
  check('a built-in one is still parked with it', bash.kind === 'park', JSON.stringify(bash));
  resolveRequest(db, 'req_bash', { type: 'deny', by: 'human' });

  // Two Bash calls wait for you: each is its own request, and so is each answer (Amendment 150).
  job('job_two_bash', null);
  fixture('agt_two_bash', 'job_two_bash', { sdkSessionId: 'sess_two_bash', status: 'blocked', blockMode: 'parked', autonomy: DEFAULT_AUTONOMY });
  const R1 = { id: 'req_bash_1', toolUseId: 'toolu_r1', input: { command: 'rm -rf build' } };
  const R2 = { id: 'req_bash_2', toolUseId: 'toolu_r2', input: { command: 'git push' } };
  for (const r of [R1, R2]) {
    insertRequest(db, {
      id: r.id,
      agentId: 'agt_two_bash',
      jobId: 'job_two_bash',
      projectId: pid,
      kind: 'permission',
      blockMode: 'parked',
      toolName: 'Bash',
      toolUseId: r.toolUseId,
      input: r.input,
      label: r.input.command,
      createdAt: nowIso(),
    });
  }
  const callFor = (r: typeof R1, toolUseId = r.toolUseId) =>
    arbiter().preToolUse({ agentId: 'agt_two_bash', toolName: 'Bash', toolUseId, input: r.input });
  const second = callFor(R2);
  check('with two Bash calls waiting, a call for the second parks on the second', second.kind === 'park' && second.reason.includes(R2.id), JSON.stringify(second));
  const freshSecond = callFor(R2, 'call_fresh');
  check('and under a fresh id, on the one with its input', freshSecond.kind === 'park' && freshSecond.reason.includes(R2.id), JSON.stringify(freshSecond));
  const other = arbiter().preToolUse({ agentId: 'agt_two_bash', toolName: 'Bash', toolUseId: 'call_other', input: { command: 'ls' } });
  check('a third Bash call, neither of them, is not parked on either', other.kind === 'observe', JSON.stringify(other));

  base = runs.length;
  arbiter().decide(R2.id, { type: 'allow_once' });
  await until(() => runs.length === base + 1);
  const early = callFor(R1);
  check("the second's allow never runs the first's command", early.kind === 'park' && early.reason.includes(R1.id), JSON.stringify(early));
  arbiter().decide(R1.id, { type: 'deny', message: 'not that one' });
  const forFirst = callFor(R1);
  const forSecond = callFor(R2);
  check(
    'both answers, given before the calls come back, survive: each to its own call',
    forFirst.kind === 'deny' && forFirst.reason === 'not that one' && forSecond.kind === 'allow' && !arbiter().hasStagedDecision('agt_two_bash'),
    JSON.stringify([forFirst, forSecond]),
  );
  for (let i = base; i < runs.length || getAgent(db, 'agt_two_bash')?.status !== 'done'; i++) {
    await until(() => runs.length > i);
    runs[i]?.finish({ cost: 0, reason: 'completed' });
    await settle(50);
  }

  // Copilot asks again under a fresh id (copilot.ts): with one Bash call waiting, it still parks.
  fixture('agt_fresh_id', 'job_wedged', { autonomy: DEFAULT_AUTONOMY });
  insertRequest(db, {
    id: 'req_fresh_id',
    agentId: 'agt_fresh_id',
    jobId: 'job_wedged',
    projectId: pid,
    kind: 'permission',
    blockMode: 'held',
    toolName: 'Bash',
    toolUseId: 'call_asked',
    input: { command: 'npm test' },
    label: 'npm test',
    createdAt: nowIso(),
  });
  const reoffered = arbiter().preToolUse({ agentId: 'agt_fresh_id', toolName: 'Bash', toolUseId: 'call_again', input: { command: 'npm test -- --watch' } });
  check('a call under a fresh id, with one of its tool waiting, still parks', reoffered.kind === 'park' && reoffered.reason.includes('req_fresh_id'), JSON.stringify(reoffered));
  resolveRequest(db, 'req_fresh_id', { type: 'deny', by: 'human' });

  fixture('agt_parked_once', 'job_wedged', { autonomy: DEFAULT_AUTONOMY });
  finishRun(db, startRun(db, 'agt_parked_once', 'sess_once'), { terminalReason: 'tool_deferred', deferredTool: CALL });
  finishRun(db, startRun(db, 'agt_parked_once', 'sess_once'), { terminalReason: 'aborted_tools' });
  check(
    'one defer, ever, no longer makes every later resume look like one',
    lastDeferredTool(db, 'agt_parked_once') === null,
    JSON.stringify(lastDeferredTool(db, 'agt_parked_once')),
  );
  sdk.getSessionMessages = realMessages;
  sdk.forkSession = realFork;

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n15 · an agent put to sleep, and woken (Amendment 35)');
  /*
   * ⏸ pause is sleep: the run stops, the slot is given back, the transcript and the
   * session stay. What it did badly was the edges — it threw away a question the agent
   * was waiting on, woke into a slot that wasn't there, and left the tool call it cut
   * short saying "running…" for good. The supervisor, runner and Arbiter are real.
   */
  for (const r of runs) r.finish({ cost: 0 });
  await settle(100);
  runs.length = 0;
  const sleepHooks = (r: FakeRun | undefined) => r?.options.hooks?.PreToolUse?.[0]?.hooks[0];
  const toolEnds = (agentId: string) =>
    eventLog()
      .forAgent(agentId)
      .flatMap((e) => (e.payload.kind === 'tool_end' ? [e.payload] : []));

  job('job_sleep', null);
  fixture('agt_sleeper', 'job_sleep', { sdkSessionId: 'sess_sleeper', autonomy: DEFAULT_AUTONOMY });
  await send('POST', '/api/agents/agt_sleeper/message', { text: 'run the long job' });
  await until(() => runs.length === 1);
  const signal = new AbortController().signal;
  await sleepHooks(runs[0])?.(
    { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'toolu_long', tool_input: { command: 'make soak' } } as never,
    'toolu_long',
    { signal },
  );
  await sleepHooks(runs[0])?.(
    { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_use_id: 'toolu_quick', tool_input: { file_path: 'a' } } as never,
    'toolu_quick',
    { signal },
  );
  await runs[0]?.options.hooks?.PostToolUse?.[0]?.hooks[0]?.(
    { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_use_id: 'toolu_quick', tool_input: { file_path: 'a' }, tool_response: 'ok' } as never,
    'toolu_quick',
    { signal },
  );
  const usedAwake = sup.slots.used;
  const slept = await send('POST', '/api/agents/agt_sleeper/pause');
  await until(() => sup.slots.used === usedAwake - 1);
  check('asleep: paused', slept.status === 200 && getAgent(db, 'agt_sleeper')?.status === 'paused', getAgent(db, 'agt_sleeper')?.status);
  check('and its slot given back', sup.slots.used === usedAwake - 1, `${sup.slots.used} of ${usedAwake}`);
  check('with its session kept', getAgent(db, 'agt_sleeper')?.sdkSessionId === 'sess_sleeper');
  const cut = toolEnds('agt_sleeper').filter((t) => t.toolUseId === 'toolu_long');
  check(
    'the call it cut short says so, instead of "running…" for good',
    cut.length === 1 && cut[0]?.ok === false && cut[0].summary === CUT_SHORT,
    JSON.stringify(cut),
  );
  check(
    'and one that had finished is left as it was',
    toolEnds('agt_sleeper').filter((t) => t.toolUseId === 'toolu_quick').length === 1,
    JSON.stringify(toolEnds('agt_sleeper')),
  );

  await send('POST', '/api/agents/agt_sleeper/resume');
  await until(() => runs.length === 2);
  check('woken, it continues the same session', runs[1]?.options.resume === 'sess_sleeper', String(runs[1]?.options.resume));
  await until(() => (runs[1]?.prompts.length ?? 0) > 0);
  check('told to look before it trusts a call the pause stopped', runs[1]?.prompts[0] === WAKE_NUDGE, JSON.stringify(runs[1]?.prompts));
  runs[1]?.finish({ cost: 0, reason: 'completed' });
  await until(() => getAgent(db, 'agt_sleeper')?.status === 'done');

  /*
   * Woken while every slot is taken, in a job you had paused. Waking used to launch
   * straight away, one over the limit; queued, pump() left a paused job's agents where
   * they were; and launched from the queue it was told a call had been decided.
   */
  job('job_full', null);
  for (let i = 0; sup.slots.used < slotLimit(); i += 1) {
    const before = sup.slots.used;
    fixture(`agt_busy_${i}`, 'job_full', { sdkSessionId: `sess_busy_${i}`, autonomy: DEFAULT_AUTONOMY });
    await send('POST', `/api/agents/agt_busy_${i}/message`, { text: 'keep busy' });
    if (!(await until(() => sup.slots.used > before))) break;
  }
  await until(() => sup.slots.used === slotLimit());
  const busyRuns = runs.length;
  job('job_napping', null);
  setJobStatus(db, 'job_napping', 'paused');
  fixture('agt_napper', 'job_napping', { status: 'paused', sdkSessionId: 'sess_napper', autonomy: DEFAULT_AUTONOMY });
  await send('POST', '/api/agents/agt_napper/resume');
  await settle(100);
  check('with every slot taken, a woken agent waits for one', getAgent(db, 'agt_napper')?.status === 'queued' && runs.length === busyRuns, `${getAgent(db, 'agt_napper')?.status}, ${runs.length - busyRuns} new run(s)`);
  check('and no more than the limit run', sup.slots.used === slotLimit(), `${sup.slots.used} of ${slotLimit()}`);
  check('its job is live again', getJob(db, 'job_napping')?.status === 'working', getJob(db, 'job_napping')?.status);
  runs.find((r) => !r.finished)?.finish({ cost: 0, reason: 'completed' });
  await until(() => runs.length === busyRuns + 1);
  const napped = runs[busyRuns];
  check('a freed slot goes to it, with its session', napped?.options.resume === 'sess_napper', String(napped?.options.resume));
  await until(() => (napped?.prompts.length ?? 0) > 0);
  check('told it was paused, not that a call was decided', napped?.prompts[0] === WAKE_NUDGE, JSON.stringify(napped?.prompts));
  for (const r of runs) r.finish({ cost: 0, reason: 'completed' });
  await until(() => sup.slots.used === 0);

  /*
   * A message to an idle agent with every slot taken (Amendment 168). It used to start the
   * agent at once, one over the limit. It waits for a slot now, as a 'slot' row the file keeps,
   * and goes when one frees — held or not: the fleet hold never applied to your own message.
   * Held here, so nothing but these messages starts, and nothing is paused: nothing works yet.
   */
  setAgentStatus(db, 'agt_sibling', 'done'); // §14's fixture, 'working' with no run behind it
  const workingBeforeHold = listAgents(db).filter((a) => a.status === 'working').map((a) => a.id);
  check('held, with nothing working: it pauses nobody', (await sup.hold()) === 0 && sup.held, JSON.stringify(workingBeforeHold));
  job('job_reply', null);
  for (let i = 0; sup.slots.used < slotLimit(); i += 1) {
    const before = sup.slots.used;
    fixture(`agt_rbusy_${i}`, 'job_reply', { sdkSessionId: `sess_rbusy_${i}`, autonomy: DEFAULT_AUTONOMY });
    await send('POST', `/api/agents/agt_rbusy_${i}/message`, { text: 'keep busy' });
    if (!(await until(() => sup.slots.used > before))) break;
  }
  check('held, your messages still start agents, up to the limit', sup.slots.used === slotLimit(), `${sup.slots.used} of ${slotLimit()}`);
  fixture('agt_replied', 'job_reply', { sdkSessionId: 'sess_replied', autonomy: DEFAULT_AUTONOMY });
  const fullRuns = runs.length;
  const firstSent = await send<{ delivery?: string }>('POST', '/api/agents/agt_replied/message', { text: 'one more thing: the README' });
  const secondSent = await send<{ delivery?: string }>('POST', '/api/agents/agt_replied/message', { text: 'and then the CHANGELOG' });
  await settle(100);
  check(
    'with every slot taken, a message to an idle agent starts nothing: the live count does not rise (Amendment 168)',
    firstSent.status === 200 && runs.length === fullRuns && sup.slots.used === slotLimit(),
    `${firstSent.status}, ${runs.length - fullRuns} new run(s), ${sup.slots.used} of ${slotLimit()}`,
  );
  check("the answer says it waits: 'queued'", firstSent.body.delivery === 'queued' && secondSent.body.delivery === 'queued', JSON.stringify([firstSent.body, secondSent.body]));
  const replyRows = (d: Db = db) => listScheduled(d).filter((m) => m.agentId === 'agt_replied');
  check(
    "each waits as a 'slot' message, in the order sent",
    JSON.stringify(replyRows().map((m) => [m.trigger, m.text])) === JSON.stringify([['slot', 'one more thing: the README'], ['slot', 'and then the CHANGELOG']]),
    JSON.stringify(replyRows()),
  );
  check('and the agent is queued, saying why', getAgent(db, 'agt_replied')?.status === 'queued' && lastStatusNote(db, 'agt_replied') === SLOT_WAIT_NOTE, `${getAgent(db, 'agt_replied')?.status}: ${lastStatusNote(db, 'agt_replied')}`);
  const reopenedSlot = new DatabaseSync(process.env['CONDUCTOR_DB']!);
  check(
    'a daemon that opens the file afresh finds both, and the agent queued',
    replyRows(reopenedSlot).filter((m) => m.trigger === 'slot').length === 2 && getAgent(reopenedSlot, 'agt_replied')?.status === 'queued',
  );
  reopenedSlot.close();
  sup.pump();
  await settle(50);
  check('pumping with every slot taken still starts nothing', runs.length === fullRuns && sup.slots.used === slotLimit());
  runs.find((r) => !r.finished)?.finish({ cost: 0, reason: 'completed' });
  check('a freed slot goes to it, held as everything is', await until(() => runs.length === fullRuns + 1), `${runs.length - fullRuns} new run(s)`);
  const replyRun = runs[fullRuns];
  check('in its own session', replyRun?.options.resume === 'sess_replied', String(replyRun?.options.resume));
  await until(() => (replyRun?.prompts.length ?? 0) > 0);
  check('with the first message, word for word', replyRun?.prompts[0] === 'one more thing: the README', JSON.stringify(replyRun?.prompts));
  check('and no more than the limit run', sup.slots.used === slotLimit(), `${sup.slots.used} of ${slotLimit()}`);
  check('the first is gone from the list; the second still waits', JSON.stringify(replyRows().map((m) => m.text)) === '["and then the CHANGELOG"]', JSON.stringify(replyRows()));
  replyRun?.finish({ cost: 0, reason: 'completed' });
  check('its turn over, the second goes next, one per turn', await until(() => runs.length === fullRuns + 2) && runs[fullRuns + 1]?.options.resume === 'sess_replied', `${runs.length - fullRuns} new run(s)`);
  await until(() => (runs[fullRuns + 1]?.prompts.length ?? 0) > 0);
  check('with the second message', runs[fullRuns + 1]?.prompts[0] === 'and then the CHANGELOG' && replyRows().length === 0, JSON.stringify(runs[fullRuns + 1]?.prompts));
  runs[fullRuns + 1]?.finish({ cost: 0, reason: 'completed' });
  check('and it ends done', await until(() => getAgent(db, 'agt_replied')?.status === 'done'));

  // Cancelled before it goes: the agent is back where it was, and nothing starts it.
  await until(() => sup.slots.used === slotLimit() - 1);
  fixture('agt_rfill', 'job_reply', { sdkSessionId: 'sess_rfill', autonomy: DEFAULT_AUTONOMY });
  await send('POST', '/api/agents/agt_rfill/message', { text: 'keep busy' });
  await until(() => sup.slots.used === slotLimit());
  const unsentRuns = runs.length;
  await send('POST', '/api/agents/agt_replied/message', { text: 'never mind' });
  const unsent = listScheduled(db).find((m) => m.agentId === 'agt_replied');
  check('done again, it waits the same way', unsent?.trigger === 'slot' && getAgent(db, 'agt_replied')?.status === 'queued');
  const cancelled = await send('DELETE', `/api/scheduled/${unsent?.id}`);
  check('cancelled, it is done again, as it was', cancelled.status === 200 && getAgent(db, 'agt_replied')?.status === 'done', getAgent(db, 'agt_replied')?.status);
  runs.find((r) => !r.finished)?.finish({ cost: 0, reason: 'completed' });
  await settle(150);
  check('and a freed slot does not start it unasked', runs.length === unsentRuns && getAgent(db, 'agt_replied')?.status === 'done', `${runs.length - unsentRuns} new run(s)`);

  // After a restart: a second Supervisor, on a second connection, knowing only the file, sends it.
  await until(() => sup.slots.used === slotLimit() - 1);
  fixture('agt_rfill2', 'job_reply', { sdkSessionId: 'sess_rfill2', autonomy: DEFAULT_AUTONOMY });
  await send('POST', '/api/agents/agt_rfill2/message', { text: 'keep busy' });
  await until(() => sup.slots.used === slotLimit());
  fixture('agt_restarted', 'job_reply', { sdkSessionId: 'sess_restarted', autonomy: DEFAULT_AUTONOMY });
  const restartRuns = runs.length;
  await send('POST', '/api/agents/agt_restarted/message', { text: 'after the restart' });
  await settle(50);
  check('one more waits for a slot', getAgent(db, 'agt_restarted')?.status === 'queued' && runs.length === restartRuns, `${getAgent(db, 'agt_restarted')?.status}, ${runs.length - restartRuns} new run(s)`);
  const reopenedPump = new DatabaseSync(process.env['CONDUCTOR_DB']!);
  const supSlot = new Supervisor(reopenedPump);
  await supSlot.hold();
  supSlot.pump();
  check('a restarted daemon sends it in the first slot it has, held or not', await until(() => runs.length === restartRuns + 1), `${runs.length - restartRuns} new run(s)`);
  await until(() => (runs[restartRuns]?.prompts.length ?? 0) > 0);
  check(
    'in its session, with the message as you sent it',
    runs[restartRuns]?.options.resume === 'sess_restarted' && runs[restartRuns]?.prompts[0] === 'after the restart' && listScheduled(reopenedPump).every((m) => m.agentId !== 'agt_restarted'),
    JSON.stringify(runs[restartRuns]?.prompts),
  );
  supSlot.reportTurnOutcome('agt_restarted', { status: 'complete' });
  runs[restartRuns]?.finish({ cost: 0, reason: 'completed' });
  await until(() => getAgent(db, 'agt_restarted')?.status === 'done');
  reopenedPump.close();
  sup.release();
  for (const r of runs) r.finish({ cost: 0, reason: 'completed' });
  await until(() => sup.slots.used === 0);

  /*
   * The limit is a setting now (Amendment 47), changed while agents run. Lowering it
   * stops nobody; raising it starts what was waiting.
   */
  const slotEyes = await connect();
  const setSlots = (v: unknown) => send('PATCH', '/api/settings', { settings: { [SLOTS_KEY]: v } });
  check('a limit that is not a whole number from 1 to 32 → 400', (await setSlots('0')).status === 400 && (await setSlots('x')).status === 400 && (await setSlots('33')).status === 400 && (await setSlots('2.5')).status === 400);
  check('a good one is taken', (await setSlots('2')).status === 200 && slotLimit() === 2, String(slotLimit()));
  job('job_limit', null);
  const limitRuns = runs.length;
  // Through the queue, the way launches are scheduled. (A reply to an idle agent waits for
  // a slot the same way since Amendment 168; it used to start at once, over the limit.)
  for (let i = 0; i < 3; i += 1) {
    fixture(`agt_lim_${i}`, 'job_limit', { status: 'queued', sdkSessionId: `sess_lim_${i}`, autonomy: DEFAULT_AUTONOMY });
  }
  sup.pump();
  await until(() => sup.slots.used === 2);
  await settle(100);
  check('no more than the new limit start', sup.slots.used === 2 && runs.length === limitRuns + 2 && getAgent(db, 'agt_lim_2')?.status === 'queued', `${sup.slots.used} running, ${getAgent(db, 'agt_lim_2')?.status}`);
  await setSlots('1');
  await settle(100);
  check('lowering it stops nobody: both keep running', sup.slots.used === 2 && ['agt_lim_0', 'agt_lim_1'].every((id) => getAgent(db, id)?.status === 'working'));
  check('and the waiting one keeps waiting', getAgent(db, 'agt_lim_2')?.status === 'queued' && runs.length === limitRuns + 2);
  check('every tab hears the new limit', slotEyes.frames.some((f) => f.type === 'slots' && f.slots.total === 1 && f.slots.used === 2));
  runs[limitRuns]!.finish({ cost: 0, reason: 'completed' });
  await settle(150);
  check('a freed slot under a lowered limit starts nothing, while as many run as it allows', sup.slots.used === 1 && getAgent(db, 'agt_lim_2')?.status === 'queued', `${sup.slots.used} running, ${getAgent(db, 'agt_lim_2')?.status}`);
  await setSlots('3');
  check('raising it starts what was waiting, at once', await until(() => runs.length === limitRuns + 3 && sup.slots.used === 2), `${sup.slots.used} running`);
  check('and the snapshot reports the limit', (await get<{ slots: { total: number } }>('/api/snapshot')).body.slots.total === 3);
  for (const r of runs) r.finish({ cost: 0, reason: 'completed' });
  await until(() => sup.slots.used === 0);

  /*
   * A decision that lands while the agent's run is still unwinding is relaunched when the run
   * lets go (`#resumeWanted`). The run gives its own slot back first, so every slot is taken
   * then only when the limit came down while it ran: it waits, queued, and goes once a slot
   * frees, rather than starting one over (Amendment 168).
   */
  await setSlots('2');
  job('job_unwind', null);
  // Through the queue; a run a message of yours started (`#launchWithPrompt`) is checked below.
  fixture('agt_unwind', 'job_unwind', { status: 'queued', sdkSessionId: 'sess_unwind', autonomy: DEFAULT_AUTONOMY });
  fixture('agt_ubusy', 'job_unwind', { status: 'queued', sdkSessionId: 'sess_ubusy', autonomy: DEFAULT_AUTONOMY });
  const unwindAt = runs.length;
  sup.pump();
  await until(() => sup.slots.used === 2 && runs.length === unwindAt + 2);
  const unwound = runs.slice(unwindAt).find((r) => r.options.resume === 'sess_unwind');
  const ubusy = runs.slice(unwindAt).find((r) => r.options.resume === 'sess_ubusy');
  sup.resumeParked('agt_unwind'); // still running: remembered for when its run lets go
  await setSlots('1');
  unwound?.finish({ cost: 0, reason: 'completed' });
  await settle(150);
  check(
    'a decision that landed while its run unwound, every slot taken by then: no second run, and the live count does not rise (Amendment 168)',
    runs.length === unwindAt + 2 && sup.slots.used === 1,
    `${runs.length - unwindAt - 2} new run(s), ${sup.slots.used} of ${slotLimit()}`,
  );
  check(
    'it is queued, saying why, with no message of yours waiting',
    getAgent(db, 'agt_unwind')?.status === 'queued' && lastStatusNote(db, 'agt_unwind') === SLOT_RESUME_NOTE && listScheduled(db).every((m) => m.agentId !== 'agt_unwind'),
    `${getAgent(db, 'agt_unwind')?.status}: ${lastStatusNote(db, 'agt_unwind')}`,
  );
  ubusy?.finish({ cost: 0, reason: 'completed' });
  check('a freed slot relaunches it, in its own session', (await until(() => runs.length === unwindAt + 3)) && runs[unwindAt + 2]?.options.resume === 'sess_unwind', `${runs.length - unwindAt - 2} new run(s)`);
  await until(() => (runs[unwindAt + 2]?.prompts.length ?? 0) > 0);
  check('told what a free slot would have told it', runs[unwindAt + 2]?.prompts[0] === WAKE_NUDGE, JSON.stringify(runs[unwindAt + 2]?.prompts));
  await settle(150);
  check(
    'once: one relaunch, and no more than the limit run',
    runs.slice(unwindAt).filter((r) => r.options.resume === 'sess_unwind').length === 2 && sup.slots.used === 1 && getAgent(db, 'agt_unwind')?.status === 'working',
    `${runs.slice(unwindAt).filter((r) => r.options.resume === 'sess_unwind').length} run(s), ${sup.slots.used} of ${slotLimit()}`,
  );
  for (const r of runs) r.finish({ cost: 0, reason: 'completed' });
  await until(() => sup.slots.used === 0);

  /*
   * The same, for a run your message started (`#launchWithPrompt`, Amendment 189). It used to
   * end `done` and nothing ran again: the decision was lost. Still at a limit of one, so the
   * 'slot' message below has to wait for one.
   */
  const relaunches = (session: string, from: number) => runs.slice(from).filter((r) => r.options.resume === session);
  job('job_unwind_said', null);
  fixture('agt_usaid', 'job_unwind_said', { sdkSessionId: 'sess_usaid', autonomy: DEFAULT_AUTONOMY });
  const saidAt = runs.length;
  check('a message to an idle agent starts it', (await send<{ delivery?: string }>('POST', '/api/agents/agt_usaid/message', { text: 'one more thing' })).body.delivery === 'resumed' && (await until(() => runs.length === saidAt + 1)));
  sup.resumeParked('agt_usaid'); // still running: remembered for when its run lets go
  runs[saidAt]?.finish({ cost: 0, reason: 'completed' });
  check(
    'a decision that landed while a run your message started unwound: it runs again, in its own session',
    (await until(() => relaunches('sess_usaid', saidAt).length === 2)) && getAgent(db, 'agt_usaid')?.status === 'working',
    `${relaunches('sess_usaid', saidAt).length} run(s), ${getAgent(db, 'agt_usaid')?.status}`,
  );
  await until(() => (runs[saidAt + 1]?.prompts.length ?? 0) > 0);
  check('told what any relaunch is told, not your message again', runs[saidAt + 1]?.prompts[0] === WAKE_NUDGE, JSON.stringify(runs[saidAt + 1]?.prompts));
  runs[saidAt + 1]?.finish({ cost: 0, reason: 'completed' });
  await until(() => getAgent(db, 'agt_usaid')?.status === 'done');
  await settle(150);
  check('once: it ends done, with no third run', relaunches('sess_usaid', saidAt).length === 2 && sup.slots.used === 0, `${relaunches('sess_usaid', saidAt).length} run(s)`);

  // Started by a 'slot' message (Amendment 168), sent when the slot it waited for freed.
  fixture('agt_ufill', 'job_unwind_said', { status: 'queued', sdkSessionId: 'sess_ufill', autonomy: DEFAULT_AUTONOMY });
  fixture('agt_uslot', 'job_unwind_said', { sdkSessionId: 'sess_uslot', autonomy: DEFAULT_AUTONOMY });
  const slotAt = runs.length;
  sup.pump();
  await until(() => sup.slots.used === 1 && runs.length === slotAt + 1);
  check(
    "with the one slot taken, a message waits as a 'slot' row",
    (await send<{ delivery?: string }>('POST', '/api/agents/agt_uslot/message', { text: 'when you can' })).body.delivery === 'queued' && listScheduled(db).some((m) => m.agentId === 'agt_uslot' && m.trigger === 'slot'),
  );
  runs[slotAt]?.finish({ cost: 0, reason: 'completed' });
  check('a freed slot sends it', (await until(() => relaunches('sess_uslot', slotAt).length === 1)) && listScheduled(db).every((m) => m.agentId !== 'agt_uslot'));
  const slotRun = relaunches('sess_uslot', slotAt)[0];
  await until(() => (slotRun?.prompts.length ?? 0) > 0);
  sup.resumeParked('agt_uslot');
  slotRun?.finish({ cost: 0, reason: 'completed' });
  check(
    "a decision that landed while that run unwound: it runs again, once",
    (await until(() => relaunches('sess_uslot', slotAt).length === 2)) && relaunches('sess_uslot', slotAt)[1] !== slotRun,
    `${relaunches('sess_uslot', slotAt).length} run(s)`,
  );
  relaunches('sess_uslot', slotAt)[1]?.finish({ cost: 0, reason: 'completed' });
  await until(() => getAgent(db, 'agt_uslot')?.status === 'done');
  await settle(150);
  check('and no more', relaunches('sess_uslot', slotAt).length === 2 && sup.slots.used === 0, `${relaunches('sess_uslot', slotAt).length} run(s)`);
  for (const r of runs) r.finish({ cost: 0, reason: 'completed' });
  await until(() => sup.slots.used === 0);
  await setSlots(null);
  check('removed, it goes back to the default', slotLimit() === Number(process.env['CONDUCTOR_SLOTS'] ?? 7));
  slotEyes.close();

  /*
   * Asleep on a question. Pausing used to expire it, so the question you had not got to
   * yet was gone. Held, it is parked now; answering it is what wakes the agent.
   */
  const eyes = await connect();
  job('job_asking', null);
  fixture('agt_asker', 'job_asking', { sdkSessionId: 'sess_asker', autonomy: DEFAULT_AUTONOMY });
  const askRuns = runs.length;
  await send('POST', '/api/agents/agt_asker/message', { text: 'tidy up' });
  await until(() => runs.length === askRuns + 1);
  const asking = runs.at(-1);
  await sleepHooks(asking)?.(
    { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'toolu_ask', tool_input: { command: 'rm -rf build' } } as never,
    'toolu_ask',
    { signal },
  );
  void asking?.options.canUseTool?.('Bash', { command: 'rm -rf build' }, { signal, toolUseID: 'toolu_ask', suggestions: [] } as never);
  await until(() => getAgent(db, 'agt_asker')?.blockMode === 'held');
  check('held on its question', getAgent(db, 'agt_asker')?.status === 'blocked' && getAgent(db, 'agt_asker')?.blockMode === 'held');
  await send('POST', '/api/agents/agt_asker/pause');
  await until(() => asking?.finished === true && sup.slots.used === 0);
  const asked = openRequestsForAgent(db, 'agt_asker');
  check('put to sleep, the question is kept', asked.length === 1 && asked[0]?.toolUseId === 'toolu_ask', JSON.stringify(asked.map((r) => r.id)));
  check(
    'parked on it, and running nothing',
    getAgent(db, 'agt_asker')?.status === 'blocked' && getAgent(db, 'agt_asker')?.blockMode === 'parked' && asking?.finished === true,
    `${getAgent(db, 'agt_asker')?.status}/${getAgent(db, 'agt_asker')?.blockMode}`,
  );
  check('its slot given back', sup.slots.used === 0, String(sup.slots.used));
  check(
    'the call waiting on you is not called cut short',
    !toolEnds('agt_asker').some((t) => t.toolUseId === 'toolu_ask'),
    JSON.stringify(toolEnds('agt_asker')),
  );
  await send('POST', '/api/agents/agt_asker/pause');
  check('pausing it again changes nothing', openRequestsForAgent(db, 'agt_asker').length === 1 && getAgent(db, 'agt_asker')?.status === 'blocked');
  const beforeAnswer = runs.length;
  const answered = await send('POST', `/api/requests/${asked[0]?.id}/decide`, { decision: { type: 'allow_once' } });
  await until(() => runs.length === beforeAnswer + 1);
  const woke = runs.at(-1);
  check('answering it wakes it, in the same session', answered.status === 200 && woke?.options.resume === 'sess_asker', `${answered.status} ${String(woke?.options.resume)}`);
  await until(() => (woke?.prompts.length ?? 0) > 0);
  check('told what you decided', (woke?.prompts[0] ?? '').includes('Bash call was approved'), JSON.stringify(woke?.prompts));
  woke?.finish({ cost: 0, reason: 'completed' });
  await until(() => getAgent(db, 'agt_asker')?.status === 'done');
  eyes.close();

  for (const r of runs) r.finish({ cost: 0 });
  sdk.query = realQuery;

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n16 · cleaning up what removal left behind (Amendment 36)');

  type Storage = { events: number; orphaned: number; bytes: number; path: string };
  const kept = getJob(db, 'job_asking')!;
  const scope = (jobId: string, agentId: string | null) => ({ projectId: kept.projectId, jobId, agentId });
  // One of each thing that has to go, and one of each thing that has to stay.
  eventLog().emit(scope('job_removed_16', null), { kind: 'worktree', event: 'created', path: '/x', branch: 'b' });
  eventLog().emit(scope(kept.id, 'agt_removed_16'), { kind: 'text', text: 'from a removed agent' });
  eventLog().emit({ projectId: '', jobId: kept.id, agentId: null }, { kind: 'dev_server', event: 'up', port: 1 });
  const askerEvents = eventLog().forAgent('agt_asker').length;
  const spend = count(db, 'SELECT COUNT(*) AS n FROM cost_daily');
  const before = await get<Storage>('/api/storage');
  check('storage says how big the log is', before.status === 200 && before.body.events > 0 && before.body.bytes > 0, JSON.stringify(before.body));
  check('and how much of it is left over', before.body.orphaned >= 2, String(before.body.orphaned));
  const headBefore = eventLog().head();

  const cleaned = await send<Storage & { removed: number }>('POST', '/api/storage/cleanup', {});
  check('cleanup removes exactly what was left over', cleaned.body.removed === before.body.orphaned, `${cleaned.body.removed} of ${before.body.orphaned}`);
  check('and says nothing is left', cleaned.body.orphaned === 0 && cleaned.body.events === before.body.events - before.body.orphaned);
  check("a removed job's events went", count(db, "SELECT COUNT(*) AS n FROM events WHERE job_id = 'job_removed_16'") === 0);
  check("a removed agent's events went", count(db, "SELECT COUNT(*) AS n FROM events WHERE agent_id = 'agt_removed_16'") === 0);
  check("a live agent's transcript is untouched", eventLog().forAgent('agt_asker').length === askerEvents);
  check(
    'a live job\'s event with no project id stays',
    count(db, "SELECT COUNT(*) AS n FROM events WHERE job_id = ? AND kind = 'dev_server' AND project_id = ''", kept.id) === 1,
  );
  check('spend history stays', count(db, 'SELECT COUNT(*) AS n FROM cost_daily') === spend);
  const next = eventLog().emit(scope(kept.id, null), { kind: 'worktree', event: 'created', path: '/y', branch: 'b' });
  check('a seq is never handed out twice, so every cursor stays valid', next.seq > headBefore, `${next.seq} vs ${headBefore}`);
  const twice = await send<{ removed: number }>('POST', '/api/storage/cleanup', {});
  check('running it again removes nothing', twice.body.removed === 0);

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n17 · what an agent is told about the agents it waited for (Amendment 37)');
  /*
   * dependsOn was timing only: the fixer started after the debugger, with the job prompt
   * and its own brief, and never heard the cause the debugger found. The supervisor is
   * real; the upstream replies are written to the log the way the runner writes them.
   */
  sdk.query = fakeQuery as typeof sdk.query;
  for (const r of runs) r.finish({ cost: 0 });
  await settle(100);
  runs.length = 0;
  job('job_handoff', null);
  fixture('agt_debugger', 'job_handoff', { role: 'debugger', autonomy: DEFAULT_AUTONOMY });
  fixture('agt_quiet', 'job_handoff', { role: 'validator', autonomy: DEFAULT_AUTONOMY });
  const said17 = (agentId: string, text: string) =>
    eventLog().emit({ projectId: pid, jobId: 'job_handoff', agentId }, { kind: 'text', text });
  /*
   * The debugger's whole conversation (Amendment 101), in the order the runner would log it:
   * the launch prompt (the job instruction, then its brief), working notes, tool calls with
   * output we must not pass on, a failed call, a question answered through the question tool,
   * a message from the user, one Conductor wrote, edits and spend, and the final reply.
   */
  const log17 = (agentId: string, payload: Parameters<ReturnType<typeof eventLog>['emit']>[1]) =>
    eventLog().emit({ projectId: pid, jobId: 'job_handoff', agentId }, payload);
  log17('agt_debugger', { kind: 'user_text', text: 'the job_handoff prompt\n\nYour role is debugger. Find why the parser drops tokens.' });
  said17('agt_debugger', 'Reading the parser first.');
  log17('agt_debugger', { kind: 'tool_start', toolUseId: 'tu_read', tool: 'Read', input: {}, label: 'Read src/parse.ts' });
  log17('agt_debugger', { kind: 'tool_end', toolUseId: 'tu_read', ok: true, summary: 'SECRET-FILE-CONTENTS 412 lines' });
  log17('agt_debugger', { kind: 'tool_start', toolUseId: 'tu_test', tool: 'Bash', input: {}, label: 'Bash · npm test' });
  log17('agt_debugger', { kind: 'tool_end', toolUseId: 'tu_test', ok: false, summary: 'error: SECRET-TEST-OUTPUT 3 failed' });
  log17('agt_debugger', { kind: 'user_text', text: 'switched to opus', synthetic: true });
  log17('agt_debugger', { kind: 'tool_start', toolUseId: 'tu_ask', tool: 'AskUserQuestion', input: {}, label: 'Which tokenizer is it?' });
  log17('agt_debugger', { kind: 'tool_end', toolUseId: 'tu_ask', ok: true, summary: '"Which tokenizer is it?"="the new one"' });
  log17('agt_debugger', { kind: 'user_text', text: 'Check the lexer too.' });
  log17('agt_debugger', { kind: 'file_edit', path: 'src/parse.ts', added: 3, removed: 1 });
  log17('agt_debugger', { kind: 'usage', costUsd: 0.1, inputTokens: 10, outputTokens: 5 });
  said17('agt_debugger', 'Root cause: parse.ts:42 drops the last token.');
  insertAgent(db, {
    id: 'agt_fixer',
    jobId: 'job_handoff',
    projectId: pid,
    role: 'builder',
    model: 'opus',
    sdkSessionId: null,
    status: 'queued',
    blockMode: null,
    costUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    dependsOn: ['agt_debugger', 'agt_quiet'],
    autonomy: DEFAULT_AUTONOMY,
    brief: 'Fix the root cause the debugger identified.',
  });
  sup.pump();
  await until(() => (runs[0]?.prompts.length ?? 0) > 0);
  const told17 = runs[0]?.prompts[0] ?? '';
  check('it hears what the agent before it said last', told17.includes('[debugger]\n') && told17.includes('Agent: Root cause: parse.ts:42 drops the last token.'), told17);
  check('and its working notes too: the whole conversation, not only the last reply (Amendment 101)', told17.includes('Agent: Reading the parser first.'), told17);
  check(
    "and what the user said to it, once — the job instruction is not repeated from its launch prompt, but its brief is (Amendment 101)",
    told17.includes('User: Check the lexer too.') &&
      told17.includes('User: (the job instruction, as above)\n\nYour role is debugger. Find why the parser drops tokens.') &&
      told17.split('the job_handoff prompt').length === 2,
    told17,
  );
  check(
    'a line for each tool call, a failed one saying so, and none of what the tools returned (Amendment 101)',
    told17.includes('Tool: Read src/parse.ts\nTool: Bash · npm test (failed)') && !told17.includes('SECRET-FILE-CONTENTS') && !told17.includes('SECRET-TEST-OUTPUT'),
    told17,
  );
  check(
    'a question asked with the question tool keeps its answer (Amendment 101)',
    told17.includes('Tool: asked the user · Which tokenizer is it? → "Which tokenizer is it?"="the new one"'),
    told17,
  );
  check("a message Conductor wrote is not in it, as the user's (Amendment 101)", !told17.includes('switched to opus'), told17);
  check(
    'in the order it happened (Amendment 101)',
    ['Reading the parser first.', 'Tool: Read src/parse.ts', 'Tool: asked the user', 'User: Check the lexer too.', 'Agent: Root cause'].every(
      (needle, i, all) => i === 0 || told17.indexOf(all[i - 1]!) < told17.indexOf(needle),
    ),
    told17,
  );
  check(
    "the log gives only what a conversation is made of (Amendment 101)",
    eventLog().conversation('agt_debugger').every((e) => ['user_text', 'text', 'tool_start', 'tool_end'].includes(e.payload.kind)) &&
      eventLog().conversation('agt_debugger').length === 11,
    String(eventLog().conversation('agt_debugger').length),
  );
  check('an agent that wrote nothing is said to have written nothing', told17.includes('[validator]\n(It finished without a written reply.)'), told17);
  check(
    'in order: the job, then the handoff, then its own brief',
    told17.startsWith('the job_handoff prompt') &&
      told17.indexOf('[debugger]') < told17.indexOf('Your role is builder. Fix the root cause'),
    told17,
  );
  check(
    'and the transcript shows what it was told',
    eventLog()
      .forAgent('agt_fixer')
      .some((e) => e.payload.kind === 'user_text' && e.payload.text === told17),
  );
  check(
    'an agent that waited is told to ask with the question tool, after the handoff and before its brief (Amendment 100)',
    told17.includes(STACK_ASK_LINE) &&
      told17.indexOf('[debugger]') < told17.indexOf(STACK_ASK_LINE) &&
      told17.indexOf(STACK_ASK_LINE) < told17.indexOf('Your role is builder.'),
    told17,
  );
  check(
    'the line names the question tool under both of its names, Claude\'s and Copilot\'s (Amendment 100)',
    /AskUserQuestion/.test(STACK_ASK_LINE) && /ask_user/.test(STACK_ASK_LINE),
    STACK_ASK_LINE,
  );
  runs[0]?.finish({ cost: 0, reason: 'completed' });
  await until(() => getAgent(db, 'agt_fixer')?.status === 'done');

  fixture('agt_alone', 'job_handoff', { role: 'reviewer', status: 'queued', autonomy: DEFAULT_AUTONOMY });
  sup.pump();
  await until(() => (runs[1]?.prompts.length ?? 0) > 0);
  check('an agent that waited for nobody is told nothing extra', runs[1]?.prompts[0] === 'the job_handoff prompt', JSON.stringify(runs[1]?.prompts));
  check('and that includes not being told how to ask: it is not in a stack (Amendment 100)', !(runs[1]?.prompts[0] ?? '').includes(STACK_ASK_LINE));
  runs[1]?.finish({ cost: 0, reason: 'completed' });
  await until(() => getAgent(db, 'agt_alone')?.status === 'done');

  // The first agent of a stack waits for nobody, but the agents after it wait for it (Amendment 100).
  fixture('agt_lead', 'job_handoff', { role: 'architect', status: 'queued', autonomy: DEFAULT_AUTONOMY });
  fixture('agt_follow', 'job_handoff', { role: 'builder', status: 'queued', dependsOn: ['agt_lead'], autonomy: DEFAULT_AUTONOMY });
  const leadRun = runs.length;
  sup.pump();
  await until(() => (runs[leadRun]?.prompts.length ?? 0) > 0);
  check(
    'an agent that others wait for is told how to ask too, though it waited for nobody (Amendment 100), and to hand off (Amendment 104)',
    runs[leadRun]?.prompts[0] === `the job_handoff prompt\n\n${STACK_ASK_LINE}\n\n${HAND_OFF_LINE}`,
    JSON.stringify(runs[leadRun]?.prompts),
  );
  handOffAs('agt_lead');
  runs[leadRun]?.finish({ cost: 0, reason: 'completed' });
  await until(() => (runs[leadRun + 1]?.prompts.length ?? 0) > 0);
  runs[leadRun + 1]?.finish({ cost: 0, reason: 'completed' });
  await until(() => getAgent(db, 'agt_follow')?.status === 'done');

  const jobShape = [
    { id: 'a', dependsOn: [] as string[] },
    { id: 'b', dependsOn: ['a'] },
    { id: 'c', dependsOn: [] as string[] },
  ];
  check(
    'in a stack: the one that waits, and the one waited for; not an agent on its own (Amendment 100)',
    inStack('b', jobShape) && inStack('a', jobShape) && !inStack('c', jobShape),
  );
  check('one started without a stopped agent still counts as having waited (Amendment 100)', inStack('c', jobShape, 1) && !inStack('c', jobShape, 0));
  check('the line is empty for an agent on its own (Amendment 100)', stackLine(false) === '' && stackLine(true) === STACK_ASK_LINE);

  // ── Amendment 101: the whole conversation, capped by the next model's window, oldest first ──
  const T = (kind: Turn['kind'], text: string): Turn => ({ kind, text });
  /** `n` replies of `size` characters each, tagged #001#… so a check can say which are there. Each costs size + 9. */
  const agentTurns = (n: number, size: number): Turn[] =>
    Array.from({ length: n }, (_, i) => T('agent', `#${String(i + 1).padStart(3, '0')}#${'x'.repeat(size - 5)}`));

  const ten = agentTurns(10, 100); // 109 characters each in the text
  const newest3 = fitTurns(ten, 3 * 109);
  check(
    'over the cap the oldest go first and the newest stay, whole (Amendment 101)',
    newest3.kept.length === 3 && newest3.dropped === 7 && newest3.kept[0]!.text.startsWith('#008#') && newest3.kept[2]!.text.startsWith('#010#'),
    JSON.stringify([newest3.kept.length, newest3.dropped]),
  );
  check('and exactly at the cap nothing goes, one over it the oldest does (Amendment 101)', fitTurns(ten, 10 * 109).dropped === 0 && fitTurns(ten, 10 * 109 - 1).dropped === 1);
  const bigReply = 'R'.repeat(5_000);
  const bigFit = fitTurns([T('user', 'q'), T('agent', 'older'), T('agent', bigReply)], 100);
  check('the last reply is kept whole even when it alone is over the cap (Amendment 101)', bigFit.kept.length === 1 && bigFit.kept[0]!.text === bigReply && bigFit.dropped === 2);
  const afterReply = fitTurns([T('user', 'q'), T('agent', 'last reply'), ...Array.from({ length: 50 }, (_, i) => T('tool', `Edit f${i}.ts`))], 200);
  check('and stays when the tool calls after it are over the cap — they do not push it out (Amendment 101)', afterReply.kept[0]?.text === 'last reply' && afterReply.dropped === 1);

  const cappedSec = handoffSection([{ role: 'analyst', reply: null, turns: ten }], 3 * 109);
  check(
    'the section shows the newest and says how much is left out (Amendment 101)',
    cappedSec.includes('the first 7 of 10 entries are left out to fit') && cappedSec.includes('#010#') && cappedSec.includes('#008#') && !cappedSec.includes('#007#'),
    cappedSec,
  );
  const twenty = handoffSection([{ role: 'analyst', reply: 'x'.repeat(20_000) }], handoffCap('opus'));
  check('a long last reply is no longer cut at 8,000 characters (Amendment 101)', twenty.includes('x'.repeat(20_000)) && !twenty.includes('cut at'));
  check('an agent with only its last reply is told it as the one thing it said (Amendment 101)', handoffSection([{ role: 'analyst', reply: 'Done.' }], 1_000).includes('[analyst]\nAgent: Done.'));

  // Several upstreams share the cap: equal shares, and what one does not need goes to the rest.
  check('three needing 10, 500 and 900 of 600 get 10, 295 and 295 (Amendment 101)', shareCap(600, [10, 500, 900]).join() === '10,295,295', shareCap(600, [10, 500, 900]).join());
  check('and when all of them fit, all of them get what they need (Amendment 101)', shareCap(10_000, [10, 500, 900]).join() === '10,500,900' && shareCap(0, [5, 5]).join() === '0,0');
  const shared = handoffSection(
    [
      { role: 'a', reply: null, turns: agentTurns(10, 100) },
      { role: 'b', reply: null, turns: agentTurns(10, 100) },
      { role: 'c', reply: null, turns: [T('agent', 'small')] },
    ],
    1_000,
  );
  check(
    'agents the next one waited for share the cap: the small one whole, the big ones the same cut each (Amendment 101)',
    shared.includes('[c]\nAgent: small') && (shared.match(/the first 6 of 10 entries are left out to fit/g) ?? []).length === 2 && !shared.includes('#006#') && shared.includes('#007#'),
    shared,
  );

  // The job instruction is outside it: #promptFor puts it first and does not count it.
  const BIGJOB = 'J'.repeat(200_000);
  insertJob(db, { id: 'job_big101', projectId: pid, prompt: BIGJOB, isolation: 'in_place', worktreePath: ROOT, branch: 'main', status: 'done', budgetUsd: null });
  fixture('agt_talker', 'job_big101', { role: 'analyst', autonomy: DEFAULT_AUTONOMY });
  for (let i = 1; i <= 400; i++) {
    eventLog().emit({ projectId: pid, jobId: 'job_big101', agentId: 'agt_talker' }, { kind: 'text', text: `#t${String(i).padStart(3, '0')}#${'y'.repeat(993)}` });
  }
  insertAgent(db, {
    id: 'agt_listener',
    jobId: 'job_big101',
    projectId: pid,
    role: 'builder',
    model: 'opus',
    sdkSessionId: null,
    status: 'queued',
    blockMode: null,
    costUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    dependsOn: ['agt_talker'],
    autonomy: DEFAULT_AUTONOMY,
    brief: 'Carry on.',
  });
  const bigRun = runs.length;
  sup.pump();
  await until(() => (runs[bigRun]?.prompts.length ?? 0) > 0);
  const bigPrompt = runs[bigRun]?.prompts[0] ?? '';
  check('a 200,000-character job instruction is first and whole, over any share of the window (Amendment 101)', bigPrompt.startsWith(BIGJOB));
  check(
    'and the 400 replies after it are cut to a quarter of opus\'s window, the oldest first (Amendment 101)',
    bigPrompt.length - BIGJOB.length <= handoffCap('opus') + 2_000 && bigPrompt.includes('#t400#') && !bigPrompt.includes('#t001#') && /the first \d+ of 400 entries are left out to fit/.test(bigPrompt),
    String(bigPrompt.length - BIGJOB.length),
  );
  check('and its brief is still last (Amendment 101)', bigPrompt.endsWith('Your role is builder. Carry on.'), bigPrompt.slice(-120));
  runs[bigRun]?.finish({ cost: 0, reason: 'completed' });
  await until(() => getAgent(db, 'agt_listener')?.status === 'done');

  // Agents that did not finish keep the wording of Amendments 51 and 88.
  const unfinished = handoffSection(
    [
      { role: 'builder', reply: null, status: 'stopped' },
      { role: 'tester', reply: null, status: 'stopped', turns: [T('user', 'run it'), T('tool', 'Bash · make')] },
      { role: 'helper', reply: 'half done', status: 'failed' },
    ],
    1_000,
  );
  check(
    'one it was started without says it was stopped, and the section says it did not wait for everyone (Amendments 88, 101)',
    unfinished.startsWith('You were started without waiting for every agent before you to finish.') &&
      unfinished.includes('[builder — stopped, so it may not have finished its part]\n(It was stopped before it wrote a reply.)') &&
      unfinished.includes('[tester — stopped, so it may not have finished its part]\nUser: run it\n\nTool: Bash · make\n\n(It was stopped before it wrote a reply.)'),
    unfinished,
  );
  check('a failed one says so, over what it said (Amendments 51, 101)', unfinished.includes('[helper — failed, so it may not have finished its part]\nAgent: half done'), unfinished);
  check(
    "an orchestrator's helper report still marks a failed helper and says it wrote nothing (Amendments 51, 120)",
    helperReport(
      [
        { role: 'h1', status: 'failed', reply: null },
        { role: 'h2', status: 'done', reply: 'x'.repeat(9_000) },
      ],
      100_000,
    ).includes('[h1 — failed, so it may not have finished its part]\n(It finished without a written reply.)'),
  );
  check(
    'and a long reply is no longer cut at 8,000 characters: it is whole, as the next agent in a stack is given one (Amendment 120)',
    (() => {
      const long = helperReport([{ role: 'h2', status: 'done', reply: 'x'.repeat(9_000) }], 100_000);
      return long.includes('[h2]\nAgent: ' + 'x'.repeat(9_000)) && !long.includes('cut at');
    })(),
  );

  // The seam for hand_off: a summary goes on top of an upstream's text, whole, and the cap does not touch it.
  const summed = handoffSection([{ role: 'builder', reply: null, summary: 'Fixed parse.ts; tests pass.', turns: ten }], 109);
  check(
    'a summary goes first, whole, outside the cap, above the text (Amendment 101)',
    summed.includes('[builder]\nIts summary of its work:\nFixed parse.ts; tests pass.\n\n') && summed.indexOf('Fixed parse.ts') < summed.indexOf('#010#') && !summed.includes('#009#'),
    summed,
  );
  check('without one, nothing about a summary is said (Amendment 101)', !cappedSec.includes('summary'));

  // How big the window is, and so the cap: a table, because nothing in the repo knew.
  check(
    "windows: Claude's are 200k and, with [1m], 1M; a vendor in front is ignored; gpt, o-series and gemini 128k; anything else 64k (Amendment 101)",
    contextWindow('opus') === 200_000 && contextWindow('claude-sonnet-4-5') === 200_000 && contextWindow('claude-opus-4-1[1m]') === 1_000_000 &&
      contextWindow('anthropic/claude-sonnet-4.5') === 200_000 && contextWindow('openai/gpt-5') === 128_000 && contextWindow('gpt-5-mini') === 128_000 &&
      contextWindow('o3') === 128_000 && contextWindow('google/gemini-2.5-pro') === 128_000 && contextWindow('some-new-model') === 64_000 && contextWindow('') === 64_000,
  );
  check(
    'the cap is a quarter of the window at three characters a token (Amendment 101)',
    handoffCap('opus') === 150_000 && handoffCap('claude-opus-4-1[1m]') === 750_000 && handoffCap('gpt-5') === 96_000 && handoffCap('some-new-model') === 48_000,
  );

  // The turns themselves, from events written by hand.
  type LogEvent = Parameters<typeof turnsFromEvents>[0][number];
  const logEv = (payload: LogEvent['payload']): LogEvent => ({ seq: 1, ts: '', projectId: pid, jobId: 'j', agentId: 'a', payload });
  const turnsText = (events: LogEvent[]) => turnsFromEvents(events, 'JOB').map((t) => `${t.kind}:${t.text}`).join(' | ');
  check('a launch prompt that is only the job instruction says nothing (Amendment 101)', turnsText([logEv({ kind: 'user_text', text: 'JOB' })]) === '');
  check('a first message that does not begin with the job instruction is kept whole (Amendment 101)', turnsText([logEv({ kind: 'user_text', text: 'something else' })]) === 'user:something else');
  check(
    'only the first message is stripped of the job instruction (Amendment 101)',
    turnsText([logEv({ kind: 'user_text', text: 'JOB\n\nbrief' }), logEv({ kind: 'user_text', text: 'JOB again' })]) === 'user:(the job instruction, as above)\n\nbrief | user:JOB again',
  );
  check(
    "the line about asking, in an upstream's launch prompt, is not passed on: the next agent has its own (Amendments 100, 101)",
    turnsText([logEv({ kind: 'user_text', text: `JOB\n\n${STACK_ASK_LINE}\n\nYour role is x. Do y.` })]) === 'user:(the job instruction, as above)\n\nYour role is x. Do y.',
  );
  check(
    'blank prose, and the end of a call it never saw start, are left out (Amendment 101)',
    turnsText([logEv({ kind: 'text', text: '  \n' }), logEv({ kind: 'tool_end', toolUseId: 'nope', ok: false, summary: 'x' })]) === '',
  );

  // ── Amendment 120 ─────────────────────────────────────────────────────────

  // The line about asking: since hand_off an agent that others wait for is held, not finished.
  check(
    'the line about asking no longer says the agents after it start without the answer: they are held (Amendment 120)',
    !/start without the answer/.test(STACK_ASK_LINE) && !/starts? the agents/.test(STACK_ASK_LINE) &&
      /held as not handed off/.test(STACK_ASK_LINE) && /Needs You/.test(STACK_ASK_LINE),
    STACK_ASK_LINE,
  );
  check('and still names both engines’ question tools, and says the reply asks no one (Amendment 120)', /AskUserQuestion/.test(STACK_ASK_LINE) && /ask_user/.test(STACK_ASK_LINE) && /not put to anyone/.test(STACK_ASK_LINE));
  const OLD_ASK =
    'You are one agent in a stack, and some agents wait for others to finish. When you need an answer from the user, ask with the question tool (AskUserQuestion, or ask_user), not in your reply: a question in your reply ends your turn and the agents after you start without the answer, while the question tool holds you, and them, until the user has answered.';
  check(
    "an agent launched under Amendment 100's wording has that taken out of its prompt as well, not passed on as its brief (Amendment 120)",
    turnsText([logEv({ kind: 'user_text', text: `JOB\n\n${OLD_ASK}\n\nYour role is x. Do y.` })]) === 'user:(the job instruction, as above)\n\nYour role is x. Do y.',
  );

  // The window an engine reported is the window, in whole tokens; anything else is the floor.
  check(
    'a window the engine reported is used as it is, in whole tokens, over the table (Amendment 120)',
    contextWindow('anything', 8_192) === 8_192 && contextWindow('opus', 1_000_000) === 1_000_000 && contextWindow('opus', 8_192.9) === 8_192 && contextWindow('some-new-model', 1) === 1,
  );
  check(
    'one that is not a window (zero, negative, not a number, infinite) falls back to the floor (Amendment 120)',
    contextWindow('opus', 0) === 200_000 && contextWindow('opus', -5) === 200_000 && contextWindow('opus', Number.NaN) === 200_000 &&
      contextWindow('gpt-5', undefined) === 128_000 && contextWindow('some-new-model', Number.POSITIVE_INFINITY) === 64_000,
  );
  check(
    'the cap is a quarter of the real window at three characters a token — an estimate, not a count (Amendment 120)',
    handoffCap('x', 8_192) === 6_144 && handoffCap('opus', 1_000_000) === 750_000 && handoffCap('opus') === 150_000 && handoffCap('opus', undefined) === 150_000,
  );
  forgetWindows();
  check(
    'recordWindows keeps a window by provider and exact id, and skips what is not one (Amendment 120)',
    recordWindows('openrouter', [
      { id: 'a/b', tokens: 32_768 },
      { id: 'a/c', tokens: null },
      { id: 'a/d', tokens: 0 },
      { id: '', tokens: 5 },
      { id: 'a/e', tokens: 'big' },
      { id: 'a/f', tokens: 1_000.7 },
      { id: 'a/g' },
    ]) === 2 &&
      reportedWindow('openrouter', 'a/b') === 32_768 && reportedWindow('openrouter', 'a/c') === undefined && reportedWindow('openrouter', 'a/f') === 1_000 &&
      reportedWindow('claude', 'a/b') === undefined && reportedWindow('openrouter', 'a/zzz') === undefined,
  );
  recordWindows('claude', [{ id: 'claude-x', tokens: 200_000 }]);
  check(
    'a [1m] model is not looked up: the list gives the base model’s window, and [1m] is the 1,000,000 one the floor says (Amendment 120)',
    reportedWindow('claude', 'claude-x') === 200_000 && reportedWindow('claude', 'claude-x[1m]') === undefined && contextWindow('claude-x[1m]', reportedWindow('claude', 'claude-x[1m]')) === 1_000_000,
  );
  forgetWindows();
  const winsOf = (usage: unknown, model: string): string =>
    windowsFromResult(usage, model)
      .map((w) => `${w.id}=${w.tokens}`)
      .sort()
      .join(' ');
  const cw = (contextWindow: unknown, canonicalModel?: string): Record<string, unknown> => ({ inputTokens: 1, outputTokens: 1, costUSD: 0, contextWindow, ...(canonicalModel ? { canonicalModel } : {}) });
  check(
    'a result’s windows are kept under the canonical id, the key, and the alias the agent was launched on, as matchModel names it (Amendment 163)',
    winsOf({ 'claude-opus-9-20260101': cw(200_000, 'claude-opus-9'), 'claude-haiku-9': cw(50_000.5) }, 'opus') === 'claude-haiku-9=50000 claude-opus-9-20260101=200000 claude-opus-9=200000 opus=200000',
    winsOf({ 'claude-opus-9-20260101': cw(200_000, 'claude-opus-9'), 'claude-haiku-9': cw(50_000.5) }, 'opus'),
  );
  check(
    'an exact model is not kept twice, and default or an alias that names none of them adds no name (Amendment 163)',
    winsOf({ 'claude-opus-9': cw(200_000) }, 'claude-opus-9') === 'claude-opus-9=200000' &&
      winsOf({ 'claude-opus-9': cw(200_000) }, 'default') === 'claude-opus-9=200000' &&
      winsOf({ 'claude-opus-9': cw(200_000) }, 'sonnet') === 'claude-opus-9=200000',
  );
  check(
    'a [1m] window is not kept: not under a [1m] key, and not for the model a [1m] agent names, whose base id would be given 1,000,000 (Amendment 163)',
    winsOf({ 'claude-opus-9[1m]': cw(1_000_000, 'claude-opus-9') }, 'opus') === '' &&
      winsOf({ 'claude-opus-9': cw(1_000_000), 'claude-haiku-9': cw(50_000) }, 'claude-opus-9[1m]') === 'claude-haiku-9=50000' &&
      winsOf({ 'claude-opus-9': cw(1_000_000) }, 'opus[1m]') === '',
  );
  check(
    'what is not a usable window, or not a modelUsage, is skipped (Amendment 163)',
    winsOf({ a: cw(0), b: cw(null), c: cw('big'), d: cw(Number.POSITIVE_INFINITY), e: null, f: { inputTokens: 1 } }, 'a') === '' &&
      winsOf(null, 'opus') === '' && winsOf([cw(5)], 'opus') === '' && winsOf('x', 'opus') === '',
  );
  recordWindows('claude', [{ id: 'claude-y', tokens: 1_000_000 }]);
  recordRunWindows('claude', { 'claude-y': cw(200_000) }, 'claude-y');
  const runOverList = reportedWindow('claude', 'claude-y');
  recordWindows('claude', [{ id: 'claude-y', tokens: 1_000_000 }]);
  check(
    'a run’s window beats a list’s: it overwrites one, and a list after it does not (Amendment 163)',
    runOverList === 200_000 && reportedWindow('claude', 'claude-y') === 200_000,
    String(reportedWindow('claude', 'claude-y')),
  );
  recordRunWindows('claude', { 'claude-y': cw(180_000) }, 'claude-y');
  check('and a later run overwrites an earlier one (Amendment 163)', reportedWindow('claude', 'claude-y') === 180_000);
  forgetWindows();

  // Text said twice: a part quoted inside another agent's launch prompt, seen by an agent that waits for several.
  const PLAN = 'The plan: rotate the refresh tokens, keep the family id, and revoke the whole family on reuse.';
  const arch: Upstream = {
    role: 'architect',
    reply: PLAN,
    summary: 'Architect summary: sessions live in src/session.ts, nothing else changes.',
    turns: [T('user', '(the job instruction, as above)\n\nYour role is architect. Plan the change before anyone touches the code.'), T('agent', PLAN), T('tool', 'Read src/auth.ts'), T('tool', 'Read src/session.ts')],
  };
  // What each of three agents that waited for the architect was given at launch: its section, then its own brief.
  const launched = (role: string): Upstream => ({
    role,
    reply: `${role} finished its part and all of its checks pass.`,
    turns: [
      T('user', `(the job instruction, as above)\n\n${handoffSection([arch], 100_000)}\n\nYour role is ${role}. Do your part, and only your part, of the plan.`),
      T('agent', `${role} finished its part and all of its checks pass.`),
    ],
  });
  const three = [launched('developer'), launched('validator'), launched('analyst')];
  const occurrences = (hay: string, needle: string): number => hay.split(needle).length - 1;
  const raw = three.flatMap((u) => u.turns ?? []).map((t) => t.text).join('\n');
  check('without dropping anything, the architect’s part is in all three launch prompts — the problem (Amendment 120)', occurrences(raw, PLAN) === 3, String(occurrences(raw, PLAN)));
  const once = handoffSection(three, 1_000_000);
  check('three agents that share a parent: the parent’s text is said once, in the first (Amendment 120)', occurrences(once, PLAN) === 1 && occurrences(once, 'Architect summary: sessions live') === 1 && once.indexOf(PLAN) < once.indexOf('[validator]'), once);
  check('the second and the third say where it went, once each, and keep what is their own (Amendment 120)', occurrences(once, REPEAT_MARKER) === 2 && ['developer', 'validator', 'analyst'].every((r) => once.includes(`Your role is ${r}. Do your part`) && once.includes(`Agent: ${r} finished its part`)), once);
  check('and the opening sentence of the quoted section and the tool lines the parent called are said once too — twice with the section’s own (Amendment 120)', occurrences(once, 'They worked in this same folder') === 2 && occurrences(once, 'Tool: Read src/auth.ts') === 1, `${occurrences(once, 'They worked in this same folder')}`);
  // A cap the three would not fit in with every copy counted, and that they do fit in once the copies are gone.
  const squeezed = handoffSection(three, raw.length - 2 * PLAN.length);
  check('the cap is spent on what is left: a cap too small for the three as they were cuts nothing now (Amendment 120)', !squeezed.includes('left out to fit') && occurrences(squeezed, PLAN) === 1, squeezed.slice(0, 300));
  const withParent = handoffSection([arch, ...three], 1_000_000);
  check(
    'the parent in the list as well, first: its text and its summary are still there once, in its own part (Amendment 120)',
    occurrences(withParent, PLAN) === 1 && occurrences(withParent, 'Architect summary: sessions live') === 1 && withParent.indexOf(PLAN) < withParent.indexOf('[developer]'),
    withParent,
  );
  const parentLast = handoffSection([...three, arch], 1_000_000);
  check('and last: still once, whichever way the agents are listed (Amendment 120)', occurrences(parentLast, PLAN) === 1 && occurrences(parentLast, 'Architect summary: sessions live') === 1, parentLast);
  check(
    'a chain A, B, C where the third waits only for the second has nothing to drop: A’s part is there once, inside B’s (Amendment 120)',
    (() => {
      const chain = handoffSection([launched('developer')], 1_000_000);
      return occurrences(chain, PLAN) === 1 && !chain.includes(REPEAT_MARKER);
    })(),
  );
  const twinA: Upstream = { role: 'a', reply: null, turns: [T('user', 'q'), T('agent', 'x'.repeat(200))] };
  const twinB: Upstream = { role: 'b', reply: null, turns: [T('user', 'q'), T('agent', 'x'.repeat(200))] };
  check('two agents that say the same long thing in their own voice both keep it: only quoting is dropped (Amendment 120)', occurrences(handoffSection([twinA, twinB], 1_000_000), 'x'.repeat(200)) === 2);
  const shortSame = [{ role: 'a', reply: null, turns: [T('user', 'Please continue with the next step.'), T('agent', 'ok')] }, { role: 'b', reply: null, turns: [T('user', 'Please continue with the next step.'), T('agent', 'ok')] }];
  check('and a short paragraph said by both is kept for both (Amendment 120)', occurrences(handoffSection(shortSame, 1_000_000), 'Please continue with the next step.') === 2);
  check('dropRepeats changes nothing for upstreams with no turns or no quoting, and hands back the same objects (Amendment 120)', (() => {
    const plain = [{ role: 'a', reply: 'r' }, twinA];
    const out = dropRepeats(plain);
    return out[0] === plain[0] && out[1] === plain[1];
  })());

  // ── Amendment 161: each stage hears every earlier stage's summary, not only the one before it ──
  {
    const SUM_A = 'Architect summary: the plan is in docs/plan.md, three steps, and nothing else moves.';
    const SUM_B = 'Developer summary: built the three steps; the tests are in tests/plan.test.ts.';
    fixture('agt_ch_a', 'job_handoff', { role: 'architect', status: 'queued', autonomy: DEFAULT_AUTONOMY });
    fixture('agt_ch_b', 'job_handoff', { role: 'developer', status: 'queued', dependsOn: ['agt_ch_a'], autonomy: DEFAULT_AUTONOMY });
    fixture('agt_ch_c', 'job_handoff', { role: 'scribe', status: 'queued', dependsOn: ['agt_ch_b'], autonomy: DEFAULT_AUTONOMY });
    const at = runs.length;
    sup.pump();
    await until(() => (runs[at]?.prompts.length ?? 0) > 0);
    said17('agt_ch_a', 'The plan is written.');
    handOffAs('agt_ch_a', SUM_A);
    runs[at]?.finish({ cost: 0, reason: 'completed' });
    await until(() => (runs[at + 1]?.prompts.length ?? 0) > 0);
    const toldB = runs[at + 1]?.prompts[0] ?? '';
    check('the second stage hears the first as before: its summary and its conversation, and nothing "via"', toldB.includes(`[architect]\nIts summary of its work:\n${SUM_A}`) && !toldB.includes('via'), toldB);
    said17('agt_ch_b', 'Built.');
    handOffAs('agt_ch_b', SUM_B);
    runs[at + 1]?.finish({ cost: 0, reason: 'completed' });
    await until(() => (runs[at + 2]?.prompts.length ?? 0) > 0);
    const toldC = runs[at + 2]?.prompts[0] ?? '';
    check(
      'in A→B→C, C holds A’s summary once, as its own part "via" B, before B’s',
      occurrences(toldC, SUM_A) === 1 && toldC.includes(`[architect, via developer]\nIts summary of its work:\n${SUM_A}`) &&
        toldC.indexOf('[architect, via developer]') < toldC.indexOf('[developer]\n') && toldC.includes(`[developer]\nIts summary of its work:\n${SUM_B}`),
      toldC,
    );
    check('B’s quote of it is the one left out, and C is told what "via" means', toldC.includes(REPEAT_MARKER) && toldC.includes('The agent further up, marked "via" the agent that waited for it, is given only by its summary.') && toldC.includes('You started after the agent before you finished.'), toldC);
    said17('agt_ch_c', 'Written up.');
    runs[at + 2]?.finish({ cost: 0, reason: 'completed' });
    await until(() => getAgent(db, 'agt_ch_c')?.status === 'done');

    // Re-run from B: C resumes with a note built the same way (#takeRerunNote).
    said17('agt_ch_b', 'Built again, with step four.');
    const again = await send<RerunResponse>('POST', '/api/agents/agt_ch_b/rerun', {});
    check('re-running from B puts C back', again.status === 200 && (await until(() => (runs[at + 3]?.prompts.length ?? 0) > 0)), JSON.stringify(again.body));
    const noteC = runs[at + 3]?.prompts[0] ?? '';
    check(
      'and its re-run note holds A’s summary once, "via" B, as its first prompt did',
      noteC.startsWith('Your input changed. developer has said something new') && occurrences(noteC, SUM_A) === 1 && noteC.includes(`[architect, via developer]\nIts summary of its work:\n${SUM_A}`) && noteC.includes('Agent: Built again, with step four.'),
      noteC,
    );
    runs[at + 3]?.finish({ cost: 0, reason: 'completed' });
    await until(() => getAgent(db, 'agt_ch_c')?.status === 'done');

    // A diamond: B and C both quote A, and D waits for both. A is there once, by its summary.
    const quoted = (role: string): Upstream => ({
      role,
      reply: `${role} is done.`,
      summary: `${role} summary: my part of the plan is done and checked.`,
      turns: [T('user', `(the job instruction, as above)\n\n${handoffSection([arch], 100_000)}\n\nYour role is ${role}.`), T('agent', `${role} is done.`)],
    });
    const viaA: Upstream = { role: 'architect', reply: null, summary: arch.summary, via: 'developer' };
    const diamond = handoffSection([viaA, quoted('developer'), quoted('validator')], 1_000_000);
    check('in a diamond, the shared ancestor’s summary appears once, in its own part, and neither quote of it does', occurrences(diamond, arch.summary!) === 1 && diamond.includes(`[architect, via developer]\nIts summary of its work:\n${arch.summary}`) && occurrences(diamond, REPEAT_MARKER) === 2, diamond);
    check('with more than one further up, the sentence says "agents"', handoffSection([viaA, { ...viaA, role: 'analyst' }, quoted('developer')], 1_000_000).includes('The agents further up, marked "via" the agent that waited for them, are given only by their summaries.'));
    check('only its summary: its conversation is not passed on by it', !diamond.slice(0, diamond.indexOf('[developer]')).includes('Agent: '), diamond);
    check('one with no summary to give writes no "finished without a reply"', !handoffSection([{ role: 'a', reply: null, summary: 'x'.repeat(80), via: 'b' }], 1_000).includes('without a written reply'));

    // The cap: summaries further up are counted against it, and cut to fit; the direct one's is not.
    const bigSum = (n: number): Upstream => ({ role: `up${n}`, reply: null, summary: `#s${n}#${'s'.repeat(2_000)}`, via: 'developer' });
    const direct: Upstream = { role: 'developer', reply: null, summary: 'Direct summary, whole.', turns: agentTurns(10, 100) };
    const capped155 = handoffSection([bigSum(1), bigSum(2), bigSum(3), direct], 3_000);
    const opening = capped155.slice(0, capped155.indexOf('\n\n['));
    check(
      'the cap holds: four sharing 3,000 characters take 750 each, ancestors’ summaries cut with a line saying so',
      capped155.length - opening.length <= 3_000 + 'Direct summary, whole.'.length + 4 * 160 &&
        (capped155.match(/characters of its summary are left out to fit\)/g) ?? []).length === 3 && capped155.includes('#s3#') &&
        capped155.includes('Its summary of its work:\nDirect summary, whole.') && /the first \d+ of 10 entries are left out to fit/.test(capped155),
      String(capped155.length - opening.length),
    );
    check('and with room, every ancestor’s summary is whole', (() => {
      const roomy = handoffSection([bigSum(1), bigSum(2), direct], 1_000_000);
      return roomy.includes(bigSum(1).summary!) && roomy.includes(bigSum(2).summary!) && !roomy.includes('of its summary are left out');
    })());
    check('with no room at all, an ancestor says its summary was left out', handoffSection([bigSum(1), direct], 0).includes('(Its summary, 2,004 characters, is left out to fit.)'));
    check(
      'the re-run note carries the same section, ancestors and all',
      rerunNote(['developer'], [viaA, direct], 3_000).includes(handoffSection([viaA, direct], 3_000, 'Here is what the agents before you said, as it stands now.')),
    );
  }

  // The helper report: the same whole-conversation treatment, within the same share of the window.
  const hr = helperReport(
    [
      { role: 'h1', status: 'done', reply: 'Routes are in api.ts.', turns: [T('user', '(the job instruction, as above)\n\nYour role is h1. Build the API.'), T('tool', 'Edit src/api.ts'), T('agent', 'Routes are in api.ts.')] },
      { role: 'h2', status: 'failed', reply: 'Half of it.', turns: [T('user', 'Build the UI.'), T('agent', 'Half of it.')] },
    ],
    100_000,
  );
  check(
    'a helper report is each helper’s whole conversation — its task, a line per tool, its replies — and marks the failed one (Amendment 120)',
    hr.startsWith('Your helpers have finished. What each was told and said, in order') &&
      hr.includes('[h1]\nUser: (the job instruction, as above)\n\nYour role is h1. Build the API.\n\nTool: Edit src/api.ts\n\nAgent: Routes are in api.ts.') &&
      hr.includes('[h2 — failed, so it may not have finished its part]\nUser: Build the UI.\n\nAgent: Half of it.') &&
      hr.endsWith('Start more helpers if something is left.'),
    hr,
  );
  const many = (n: number): Turn[] => [T('user', 'task'), ...Array.from({ length: n }, (_, i) => T('agent', `#${String(i + 1).padStart(3, '0')}# ${'z'.repeat(90)}`))];
  const capped2 = helperReport([{ role: 'h1', status: 'done', reply: null, turns: many(50) }, { role: 'h2', status: 'done', reply: null, turns: [T('agent', 'tiny')] }], 2_000);
  check(
    'over its share the oldest of a helper’s lines go and the last reply stays, and a small helper’s is whole (Amendment 120)',
    capped2.includes('#050#') && !capped2.includes('#001#') && /the first \d+ of 51 entries are left out to fit/.test(capped2) && capped2.includes('[h2]\nAgent: tiny') && capped2.length < 3_500,
    capped2.slice(0, 400),
  );
  check('and an 8,000-character reply is no longer cut: it is whole (Amendment 120)', helperReport([{ role: 'h', status: 'done', reply: 'q'.repeat(12_000) }], 100_000).includes('q'.repeat(12_000)));
  sdk.query = realQuery;

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n17b · "allow always" rules, listed and revoked (Amendment 48)');
  {
    // §17 put the real SDK back; nothing here may start a real Claude Code.
    sdk.query = fakeQuery as typeof sdk.query;
    job('job_rules', null);
    fixture('agt_ruler', 'job_rules', { sdkSessionId: 'sess_ruler', autonomy: DEFAULT_AUTONOMY });
    const before = runs.length;
    await send('POST', '/api/agents/agt_ruler/message', { text: 'run the tests' });
    await until(() => runs.length === before + 1);
    const run = runs.at(-1);
    const suggestion = { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test:*' }], behavior: 'allow', destination: 'localSettings' };
    /*
     * The way the SDK asks: the hook sees every call first. A call nothing allows is
     * deferred, which ends the run; answering it resumes the agent in a new one. What
     * the hook answers is the verdict.
     */
    const hookSays = async (r: FakeRun | undefined, id: string, command: string): Promise<string | undefined> => {
      const out = (await sleepHooks(r)?.(
        { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: id, tool_input: { command } } as never,
        id,
        { signal },
      )) as { hookSpecificOutput?: { permissionDecision?: string } } | undefined;
      void r?.options.canUseTool?.('Bash', { command }, { signal, toolUseID: id, suggestions: [suggestion] } as never);
      return out?.hookSpecificOutput?.permissionDecision;
    };
    const firstSaid = await hookSays(run, 'toolu_r1', 'npm test');
    await until(() => openRequestsForAgent(db, 'agt_ruler').length === 1);
    const req = openRequestsForAgent(db, 'agt_ruler')[0];
    check('with no rule, the call waits for you', firstSaid !== 'allow' && req !== undefined, String(firstSaid));
    // Held, so the answer goes straight back to the waiting call, in the same run.
    await send('POST', `/api/requests/${req?.id}/decide`, { decision: { type: 'allow_always', suggestions: [suggestion] } });
    await until(() => openRequestsForAgent(db, 'agt_ruler').length === 0);
    const resumed = run;

    // Claude Code's copy, where a localSettings destination puts it: the agent's folder.
    mkdirSync(join(ROOT, '.claude'), { recursive: true });
    const local = join(ROOT, '.claude', 'settings.local.json');
    const localText = `${JSON.stringify({ permissions: { allow: ['Bash(npm test:*)', 'Read'] } }, null, 2)}\n`;
    writeFileSync(local, localText);

    type RulesReply = { rules: RuleView[] };
    const listed = (await get<RulesReply>(`/api/projects/${pid}/rules`)).body.rules;
    const rule = listed.find((r) => r.toolName === 'Bash' && r.ruleContent === 'npm test:*');
    check('the rule is listed for its project', rule !== undefined, JSON.stringify(listed));
    check('with who asked', rule?.agent?.id === 'agt_ruler' && rule?.agent?.role === 'builder', JSON.stringify(rule?.agent));
    check('and when', typeof rule?.grantedAt === 'string' && !Number.isNaN(Date.parse(rule?.grantedAt ?? '')));
    check(
      "and where Claude Code keeps its own copy, found in the agent's folder",
      rule?.copy?.destination === 'localSettings' && rule?.copy?.file === local && rule?.copy?.entry === 'Bash(npm test:*)' && rule?.copy?.present === true,
      JSON.stringify(rule?.copy),
    );
    // A later call the rule covers: the hook lets it through to canUseTool, which the rule answers.
    const canUse = (id: string, command: string) =>
      resumed?.options.canUseTool?.('Bash', { command }, { signal, toolUseID: id, suggestions: [] } as never) as Promise<{ behavior: string }> | undefined;
    const again = await Promise.race([canUse('toolu_r2', 'npm test -- --watch'), new Promise<undefined>((r) => setTimeout(() => r(undefined), 2000))]);
    check('while it stands, a matching call is allowed without asking', again?.behavior === 'allow' && openRequestsForAgent(db, 'agt_ruler').length === 0, JSON.stringify(again));

    const revoked = await send<{ removed: RuleView }>('DELETE', `/api/rules/${rule?.id}`);
    check('revoking it → 200, and the reply says where the other copy is', revoked.status === 200 && revoked.body.removed.copy?.present === true && revoked.body.removed.copy?.file === local);
    check("Claude Code's file is not touched — not a byte", readFileSync(local, 'utf8') === localText);
    check('the rule is gone from the list', !(await get<RulesReply>(`/api/projects/${pid}/rules`)).body.rules.some((r) => r.id === rule?.id));
    void canUse('toolu_r3', 'npm test');
    check('and the next matching call asks again', await until(() => openRequestsForAgent(db, 'agt_ruler').length === 1));
    check('revoking it twice → 404', (await send('DELETE', `/api/rules/${rule?.id}`)).status === 404);
    check("an unknown project's rules → 404", (await get('/api/projects/prj_nope/rules')).status === 404);
    for (const r of runs) if (!r.finished) r.finish({ cost: 0, reason: 'completed' });
    rmSync(join(ROOT, '.claude'), { recursive: true, force: true });

    check('a session-only copy names no file', settingsFileFor('session', ROOT, '/c') === null);
    check("a user-settings copy is in Claude Code's own folder", settingsFileFor('userSettings', ROOT, '/c') === '/c/settings.json');
    check('a file that cannot be read is "unknown", not "absent"', fileHolds('/nope', 'Read', () => { throw new Error('x'); }) === null);
    check('`npm test:*` covers npm test and what follows it', ruleCovers('npm test:*', 'npm test') && ruleCovers('npm test:*', 'npm test -- --watch'));
    check('but not a longer word, or something else', !ruleCovers('npm test:*', 'npm tester') && !ruleCovers('npm test:*', 'rm -rf /'));
    check('a bare trailing * is a plain prefix, and no * is exact', ruleCovers('git log*', 'git log --oneline') && ruleCovers('ls', 'ls') && !ruleCovers('ls', 'ls -la'));
    check('a whole-tool rule is written as the bare tool name', ruleEntry('Read', null) === 'Read' && ruleEntry('Bash', 'ls:*') === 'Bash(ls:*)');
    check('a rule from before names no agent', describeRule(db, { id: 'x', projectId: pid, toolName: 'Read', ruleContent: null, behavior: 'allow', suggestion: null, createdAt: 'now', agentId: null }).agent === null);
    sdk.query = realQuery;
  }

  console.log('\n17c · several agents on one role, run by an orchestrator (Amendment 51)');
  {
    sdk.query = fakeQuery as typeof sdk.query;
    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);
    const start = runs.length;
    const mcp = (agentId: string, method: string, params: Record<string, unknown> = {}, id: number | null = 1) =>
      send<{ result?: Record<string, unknown>; error?: { message: string } }>('POST', `/mcp/agents/${agentId}`, {
        jsonrpc: '2.0',
        ...(id !== null ? { id } : {}),
        method,
        params,
      });
    const said = (r: { body: { result?: Record<string, unknown> } }): { text: string; isError: boolean } => {
      const res = r.body.result as { content?: { text: string }[]; isError?: boolean } | undefined;
      return { text: res?.content?.[0]?.text ?? '', isError: res?.isError === true };
    };

    job('job_orch', 25);
    fixture('agt_orch', 'job_orch', { status: 'queued', helperCap: 2, autonomy: { ...DEFAULT_AUTONOMY, budgetUsd: 5 } });
    sup.pump();
    await until(() => runs.length === start + 1);
    const orchRun = runs[start];
    await until(() => (orchRun?.prompts.length ?? 0) > 0);
    const server = (orchRun?.options.mcpServers as Record<string, { type: string; url: string }> | undefined)?.['conductor'];
    check('an orchestrator is given the Conductor tools, at a URL naming it', server?.type === 'http' && /\/mcp\/agents\/agt_orch$/.test(server.url), JSON.stringify(server));
    check('allowed outright, so starting a helper never asks you', HELPER_TOOLS.every((t) => orchRun?.options.allowedTools?.includes(t)));
    check('and told how to use them, and how many it may start', /start_helper/.test(orchRun?.prompts[0] ?? '') && /up to 2 helper agents/.test(orchRun?.prompts[0] ?? ''), orchRun?.prompts[0]);

    const init = await mcp('agt_orch', 'initialize', { protocolVersion: '2025-06-18' });
    check('the endpoint speaks MCP: initialize', (init.body.result?.['serverInfo'] as { name?: string } | undefined)?.name === 'conductor' && init.body.result?.['protocolVersion'] === '2025-06-18');
    const note = await fetch(`${BASE}/mcp/agents/agt_orch`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
    check('a notification gets 202 and no body', note.status === 202 && (await note.text()) === '');
    const listed = await mcp('agt_orch', 'tools/list');
    check('tools/list names both helper tools, then the Actions and release tools', JSON.stringify((listed.body.result?.['tools'] as { name: string }[]).map((t) => t.name)) === JSON.stringify(['start_helper', 'list_helpers', ...CLAUDE_CONDUCTOR]));
    check('an unknown method is an error, by the book', (await mcp('agt_orch', 'resources/list')).body.error?.message.includes('method not found') === true);

    const one = said(await mcp('agt_orch', 'tools/call', { name: 'start_helper', arguments: { task: 'Build the API.', name: 'API' } }));
    const two = said(await mcp('agt_orch', 'tools/call', { name: 'start_helper', arguments: { task: 'Build the UI.' } }));
    const three = said(await mcp('agt_orch', 'tools/call', { name: 'start_helper', arguments: { task: 'One too many.' } }));
    check('start_helper starts one, named after its part', !one.isError && /^Started builder-api\./.test(one.text), one.text);
    check('or numbered when it has no name', !two.isError && /builder-helper-2/.test(two.text), two.text);
    check('and no more than the cap', three.isError && /may start 2 helpers/.test(three.text), three.text);
    check('a task is required', said(await mcp('agt_orch', 'tools/call', { name: 'start_helper', arguments: {} })).isError);
    fixture('agt_plain', 'job_orch', { role: 'reviewer', autonomy: DEFAULT_AUTONOMY });
    check('an agent launched without helpers cannot start any', /not launched to orchestrate/.test(said(await mcp('agt_plain', 'tools/call', { name: 'start_helper', arguments: { task: 'x' } })).text));

    const helpers = helpersOf(db, 'agt_orch');
    check('the helpers are its own: same job, model and autonomy, and they know their part', helpers.length === 2 && helpers.every((h) => h.parentId === 'agt_orch' && h.jobId === 'job_orch' && h.model === 'opus' && h.autonomy.budgetUsd === 5) && getAgentBrief(db, helpers[0]!.id)?.includes('Build the API.') === true, JSON.stringify(helpers.map((h) => h.role)));
    check('queued like any agent, and they take slots', await until(() => runs.length === start + 3 && sup.slots.used === 3), `${sup.slots.used} running`);
    const listNow = said(await mcp('agt_orch', 'tools/call', { name: 'list_helpers', arguments: {} }));
    check('list_helpers says where they are', /builder-api: working/.test(listNow.text) && /builder-helper-2: working/.test(listNow.text), listNow.text);
    check('an agent without helper access cannot call list_helpers',
      said(await mcp('agt_plain', 'tools/call', { name: 'list_helpers', arguments: {} })).isError);

    orchRun?.finish({ cost: 0.1, reason: 'completed' });
    await until(() => getAgent(db, 'agt_orch')?.status === 'queued');
    check('ending its turn with helpers still going, it waits for them — queued, not done', getAgent(db, 'agt_orch')?.status === 'queued' && helpers.every((h) => getAgent(db, 'agt_orch')!.dependsOn.includes(h.id)));
    check('and gives its slot back while it waits', sup.slots.used === 2, String(sup.slots.used));

    const helperRun = (id: string) => runs.slice(start + 1).find((r) => (r.prompts[0] ?? '').includes(getAgentBrief(db, id) ?? '~'));
    const said51 = (agentId: string, text: string) => eventLog().emit({ projectId: pid, jobId: 'job_orch', agentId }, { kind: 'text', text });
    said51(helpers[0]!.id, 'API done: routes in api.ts.');
    helperRun(helpers[0]!.id)?.finish({ cost: 0.2, reason: 'completed' });
    await until(() => getAgent(db, helpers[0]!.id)?.status === 'done');
    await settle(100);
    check('one helper done is not enough: it waits for all of them', getAgent(db, 'agt_orch')?.status === 'queued' && runs.length === start + 3);
    helperRun(helpers[1]!.id)?.finish({ cost: 0, reason: 'error', isError: true });
    check('when the last has ended — even failed — it starts again', await until(() => runs.length === start + 4));
    const woke = runs[start + 3];
    await until(() => (woke?.prompts.length ?? 0) > 0);
    check('in its own session', typeof woke?.options.resume === 'string' && woke.options.resume === getAgent(db, 'agt_orch')?.sdkSessionId, String(woke?.options.resume));
    check('told what each helper said, as the next agent in a stack is (Amendment 120)', (woke?.prompts[0] ?? '').includes('[builder-api]') && (woke?.prompts[0] ?? '').includes('Agent: API done: routes in api.ts.'), woke?.prompts[0]);
    check('and which one did not finish', /\[builder-helper-2 — failed, so it may not have finished its part\]/.test(woke?.prompts[0] ?? ''), woke?.prompts[0]);
    check('it no longer waits on them, and they are marked reported', getAgent(db, 'agt_orch')!.dependsOn.length === 0 && unreportedHelpers(db, 'agt_orch').length === 0);
    woke?.finish({ cost: 0, reason: 'completed' });
    check('its next turn ends done: nothing left to hear from', await until(() => getAgent(db, 'agt_orch')?.status === 'done'));
    check('the job holds all three agents, and its cap counts each', agentsForJob(db, 'job_orch').filter((a) => a.id !== 'agt_plain').length === 3);

    // ── Amendment 167: a new task from you removes the helpers of the last one, once they have all finished ──
    const helperIds = helpers.map((h) => h.id);
    const stillThere = () => helperIds.every((id) => getAgent(db, id) !== undefined);
    const wake167 = async (text: string, synthetic: boolean) => {
      const n = runs.length;
      sup.sendMessage('agt_orch', text, synthetic);
      await until(() => runs.length === n + 1);
      runs.at(-1)?.finish({ cost: 0, reason: 'completed' });
      await until(() => getAgent(db, 'agt_orch')?.status === 'done');
    };
    await wake167('a nudge of ours', true);
    check('a message of ours (synthetic) is not a new task: the helpers stay', stillThere());
    const later = insertScheduled(db, helperIds[0]!, new Date(Date.now() + 3_600_000).toISOString(), 'one more thing');
    await wake167('the next task', false);
    check('nor while one has a message of yours waiting to be sent', stillThere());
    deleteScheduled(db, later.id);
    const eyes167 = await connect();
    await settle(); // subscribed before the message, as an HTTP round-trip would have given it
    await wake167('and the task after', false);
    check('all ended and reported, a message of yours removes them', helperIds.every((id) => getAgent(db, id) === undefined) && helpersOf(db, 'agt_orch').length === 0);
    check('and only them: the orchestrator and the job’s other agent stay', getAgent(db, 'agt_orch') !== undefined && getAgent(db, 'agt_plain') !== undefined);
    await settle();
    check('every browser is told to resync', eyes167.frames.some((f) => f.type === 'resync'), eyes167.frames.map((f) => f.type).join(','));
    const again = said(await mcp('agt_orch', 'tools/call', { name: 'start_helper', arguments: { task: 'Build the next API.', name: 'API' } }));
    check('its cap counts from nothing again, and the lane name is free', !again.isError && /^Started builder-api\./.test(again.text), again.text);
    const fresh = helpersOf(db, 'agt_orch')[0];
    const n167 = runs.length;
    sup.sendMessage('agt_orch', 'while it works', false);
    await until(() => runs.length > n167);
    check('one not yet ended keeps them all', fresh !== undefined && getAgent(db, fresh.id) !== undefined && helpersOf(db, 'agt_orch').length === 1);
    eyes167.close();
    const badHelpers = await send('POST', '/api/jobs', { projectId: pid, prompt: 'x', isolation: 'in_place', agents: [{ role: 'builder', model: OPUS, helpers: 9, autonomy: DEFAULT_AUTONOMY }] });
    check('a job asking for more than 8 helpers → 400', badHelpers.status === 400);
    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });

    // ── Amendment 174: a message queued on an orchestrator goes at its next wake, with its helpers' report ──
    await until(() => sup.slots.used === 0);
    const whenDone174 = (id: string, text: string) => send<{ message?: { trigger: string } }>('POST', `/api/agents/${id}/scheduled`, { trigger: 'done', text });
    const waiting174 = (id: string) => listScheduled(db).filter((m) => m.agentId === id).map((m) => m.text);
    job('job_q1', 25);
    fixture('agt_orch174', 'job_q1', { status: 'queued', helperCap: 2, autonomy: { ...DEFAULT_AUTONOMY, budgetUsd: 5 } });
    const s174 = runs.length;
    sup.pump();
    await until(() => runs.length === s174 + 1);
    const orch174 = runs[s174];
    await until(() => (orch174?.prompts.length ?? 0) > 0);
    const started174 = said(await mcp('agt_orch174', 'tools/call', { name: 'start_helper', arguments: { task: 'Write the parser.', name: 'parser' } }));
    await until(() => runs.length === s174 + 2);
    const helper174 = helpersOf(db, 'agt_orch174')[0];
    const q174 = await whenDone174('agt_orch174', 'Also handle escapes.');
    check('a message queued on a working orchestrator with a helper going → 201, a done row', !started174.isError && helper174 !== undefined && q174.status === 201 && q174.body.message?.trigger === 'done', JSON.stringify(q174.body));
    orch174?.finish({ cost: 0, reason: 'completed' });
    await until(() => getAgent(db, 'agt_orch174')?.status === 'queued');
    check('its turn ends waiting on the helper: queued, and the message still waits', getAgent(db, 'agt_orch174')?.status === 'queued' && nextWhenDone(db, 'agt_orch174')?.text === 'Also handle escapes.' && runs.length === s174 + 2);
    eventLog().emit({ projectId: pid, jobId: 'job_q1', agentId: helper174!.id }, { kind: 'text', text: 'Parser done: escapes left.' });
    runs[s174 + 1]?.finish({ cost: 0, reason: 'completed' });
    check('when the helper ends, the orchestrator is woken', await until(() => runs.length === s174 + 3));
    const wake174 = runs[s174 + 2];
    await until(() => (wake174?.prompts.length ?? 0) > 0);
    const wp = wake174?.prompts[0] ?? '';
    check(
      'its wake prompt carries the report, then your message, marked as yours',
      wp.includes('[builder-parser]') && wp.includes('Parser done: escapes left.') && wp.endsWith(`\n\n${wakeMessage('Also handle escapes.')}`),
      wp,
    );
    check('the row is gone once the prompt is handed to the run', nextWhenDone(db, 'agt_orch174') === null && waiting174('agt_orch174').length === 0);
    check('part of the work in progress, not a new task: its helper is not removed (Amendment 167)', getAgent(db, helper174!.id) !== undefined && helpersOf(db, 'agt_orch174').length === 1);
    check('and it waited for no slot: no slot row, the wake is the run that took it', nextForSlot(db, 'agt_orch174') === null && typeof wake174?.options.resume === 'string');
    // A second one, queued during the wake: no helper outstanding at the done that follows, so it goes there, as before.
    await whenDone174('agt_orch174', 'Then the changelog.');
    wake174?.finish({ cost: 0, reason: 'completed' });
    check('with no helper outstanding, the next goes at done, as Amendment 157 sends it', await until(() => runs.length === s174 + 4));
    const after174 = runs[s174 + 3];
    await until(() => (after174?.prompts.length ?? 0) > 0);
    check('sent once: the first is not sent again at done', after174?.prompts[0] === 'Then the changelog.' && runs.slice(s174).filter((r) => r.prompts.some((p) => p.includes('Also handle escapes.'))).length === 1, JSON.stringify(after174?.prompts));
    check('and, a message of yours through sendMessage, it removes the finished helper (Amendment 167)', getAgent(db, helper174!.id) === undefined && waiting174('agt_orch174').length === 0);
    after174?.finish({ cost: 0, reason: 'completed' });
    await until(() => getAgent(db, 'agt_orch174')?.status === 'done');
    await settle(100);
    check('and nothing more goes', runs.length === s174 + 4);

    fixture('agt_orch174b', 'job_q1', { role: 'planner', status: 'queued', helperCap: 2, autonomy: { ...DEFAULT_AUTONOMY, budgetUsd: 5 } });
    const t174 = runs.length;
    sup.pump();
    await until(() => runs.length === t174 + 1 && Boolean(getAgent(db, 'agt_orch174b')?.sdkSessionId));
    await whenDone174('agt_orch174b', 'One more pass.');
    runs[t174]?.finish({ cost: 0, reason: 'completed' });
    check('an orchestrator that started no helpers still gets it when its turn ends done', await until(() => runs.length === t174 + 2) && (await until(() => runs[t174 + 1]?.prompts[0] === 'One more pass.')), JSON.stringify(runs[t174 + 1]?.prompts));

    // ── Amendment 177: the orchestrator's transcript says its helpers were removed; what removes none ──
    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);
    const dir177 = mkdtempSync(join(tmpdir(), 'conductor-c177-'));
    insertJob(db, { id: 'job_c177', projectId: pid, prompt: 'the job_c177 prompt', isolation: 'in_place', worktreePath: dir177, branch: 'main', status: 'done', budgetUsd: null });
    fixture('agt_up177', 'job_c177', { role: 'planner', sdkSessionId: 'sess_up177' });
    eventLog().emit({ projectId: pid, jobId: 'job_c177', agentId: 'agt_up177' }, { kind: 'text', text: 'The plan: an API and a UI.' });
    fixture('agt_orch177', 'job_c177', { status: 'queued', helperCap: 2, dependsOn: ['agt_up177'], autonomy: { ...DEFAULT_AUTONOMY, budgetUsd: 5 } });
    const s177 = runs.length;
    sup.pump();
    await until(() => runs.length === s177 + 1);
    await until(() => (runs[s177]?.prompts.length ?? 0) > 0);
    for (const name of ['API', 'UI']) await mcp('agt_orch177', 'tools/call', { name: 'start_helper', arguments: { task: `Build the ${name}.`, name } });
    await until(() => runs.length === s177 + 3);
    const helpers177 = helpersOf(db, 'agt_orch177');
    runs[s177]?.finish({ cost: 0, reason: 'completed' });
    await until(() => getAgent(db, 'agt_orch177')?.status === 'queued');
    runs[s177 + 1]?.finish({ cost: 0, reason: 'completed' });
    runs[s177 + 2]?.finish({ cost: 0, reason: 'completed' });
    await until(() => runs.length === s177 + 4);
    await until(() => (runs[s177 + 3]?.prompts.length ?? 0) > 0);
    runs[s177 + 3]?.finish({ cost: 0, reason: 'completed' });
    await until(() => getAgent(db, 'agt_orch177')?.status === 'done');
    const kept177 = () => helpers177.every((h) => getAgent(db, h.id) !== undefined);
    const told177 = () => eventLog().forAgent('agt_orch177').filter((e) => e.payload.kind === 'helpers_removed');
    check('set up: an orchestrator done, with two ended, reported helpers', helpers177.length === 2 && helpers177.every((h) => getAgent(db, h.id)?.status === 'done') && unreportedHelpers(db, 'agt_orch177').length === 0 && told177().length === 0);

    const refused177 = (text: string): unknown => {
      try {
        sup.sendMessage('agt_orch177', text, false);
        return null;
      } catch (err) {
        return err;
      }
    };
    const n177 = runs.length;
    rmSync(dir177, { recursive: true, force: true });
    const gone177 = refused177('the next task');
    check('a message refused because its folder is gone removes no helper, and says nothing of it', gone177 instanceof FolderGoneError && kept177() && told177().length === 0 && runs.length === n177, String(gone177));
    mkdirSync(dir177);

    const rerun177 = await sup.rerunFrom('agt_up177');
    check('re-run from here goes back to the orchestrator', rerun177.agents.some((a) => a.agentId === 'agt_orch177' && a.action === 'resume'), JSON.stringify(rerun177));
    await until(() => runs.length === n177 + 1);
    await until(() => (runs[n177]?.prompts.length ?? 0) > 0);
    check('and is not a new task from you: it removes no helper, and says nothing of it (Amendment 102)', kept177() && told177().length === 0, runs[n177]?.prompts[0]);
    runs[n177]?.finish({ cost: 0, reason: 'completed' });
    await until(() => getAgent(db, 'agt_orch177')?.status === 'done');

    // A stand-in for the PTY library, so the rule holds whether or not this machine can open one.
    let exit177: ((e: { exitCode: number }) => void) | null = null;
    stubPty({
      spawn: () => ({
        pid: 0,
        onData: () => undefined,
        onExit: (cb) => void (exit177 = cb),
        write: () => undefined,
        resize: () => undefined,
        kill: () => exit177?.({ exitCode: 129 }),
        pause: () => undefined,
        resume: () => undefined,
      }),
    });
    const shell177 = terminals().create({ scope: { kind: 'agent', agentId: helpers177[0]!.id }, jobId: 'job_c177', cwd: dir177 });
    const wake177 = async (text: string) => {
      const n = runs.length;
      sup.sendMessage('agt_orch177', text, false);
      await until(() => runs.length === n + 1);
      runs.at(-1)?.finish({ cost: 0, reason: 'completed' });
      await until(() => getAgent(db, 'agt_orch177')?.status === 'done');
    };
    await wake177('the next task');
    check('a helper with a shell still running keeps every helper, and nothing is said', kept177() && told177().length === 0 && terminals().get(shell177.id)?.exited === false);
    exit177!({ exitCode: 0 });
    check('its shell exits, and stays listed as exited', terminals().get(shell177.id)?.exited === true);
    const eyes177 = await connect();
    await settle();
    await wake177('and the task after');
    check('then a message of yours removes them all', helpers177.every((h) => getAgent(db, h.id) === undefined) && getAgent(db, 'agt_orch177') !== undefined);
    const said177 = told177();
    const p177 = said177[0]?.payload;
    check(
      'and the orchestrator is told, once: how many, and which',
      said177.length === 1 && p177?.kind === 'helpers_removed' && p177.count === 2 && p177.names.join(',') === helpers177.map((h) => h.role).join(',') && p177.names.join(',') === 'builder-api,builder-ui',
      JSON.stringify(said177.map((e) => e.payload)),
    );
    await settle();
    check('every browser hears it as an event', eyes177.frames.some((f) => f.type === 'events' && f.events.some((e) => e.agentId === 'agt_orch177' && e.payload.kind === 'helpers_removed')));
    check('and it is not a turn: a handoff built from the orchestrator leaves it out', turnsFromEvents(eventLog().forAgent('agt_orch177'), '').every((t) => !/removed/.test(t.text)));
    eyes177.close();
    stubPty(null);
    rmSync(dir177, { recursive: true, force: true });
    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    sdk.query = realQuery;
  }

  console.log('\n17d · a restart resumes what it interrupted (Amendment 53)');
  {
    sdk.query = fakeQuery as typeof sdk.query;
    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);
    const start = runs.length;
    job('job_restart', null);
    fixture('agt_cut', 'job_restart', { status: 'working', sdkSessionId: 'sess_cut', autonomy: DEFAULT_AUTONOMY });
    fixture('agt_fresh', 'job_restart', { status: 'working', sdkSessionId: null, autonomy: DEFAULT_AUTONOMY });
    fixture('agt_capped53', 'job_restart', { status: 'working', sdkSessionId: 'sess_capped53', costUsd: 50, autonomy: { ...DEFAULT_AUTONOMY, budgetUsd: 25 } });
    check('reconcile queues every agent a restart left working', sup.reconcile() >= 3 && ['agt_cut', 'agt_fresh', 'agt_capped53'].every((id) => getAgent(db, id)?.status === 'queued'));
    sup.pump();
    check('pump resumes them, with no click', await until(() => runs.length === start + 3));
    const cut = runs.slice(start).find((r) => r.options.resume === 'sess_cut');
    await until(() => (cut?.prompts.length ?? 0) > 0);
    check('in its own session, told a restart stopped it', cut?.prompts[0] === RESTART_NUDGE, JSON.stringify(cut?.prompts));
    const fresh = runs.slice(start).find((r) => !r.options.resume);
    await until(() => (fresh?.prompts.length ?? 0) > 0);
    check('one that had no session yet starts from its prompt', (fresh?.prompts[0] ?? '').includes('the job_restart prompt'), fresh?.prompts[0]);
    check('one at twice its budget is resumed too: a budget stops nothing (Amendment 180)', getAgent(db, 'agt_capped53')?.status === 'working' && runs.slice(start).some((r) => r.options.resume === 'sess_capped53'));
    cut?.finish({ cost: 0, reason: 'completed' });
    await until(() => getAgent(db, 'agt_cut')?.status === 'done');
    await send('POST', '/api/agents/agt_cut/message', { text: 'one more thing' });
    check('told once: its next run is ordinary', await until(() => runs.length === start + 4) && runs.at(-1)?.prompts[0] === 'one more thing', JSON.stringify(runs.at(-1)?.prompts));
    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);
    sdk.query = realQuery;
  }

  console.log('\n17e · notes on a project (Amendment 55)');
  {
    type NoteReply = { note?: ProjectNote; project?: Project; error?: string };
    const notes = `/api/projects/${pid}/notes`;
    const eyes = await connect();
    check('a note needs text → 400', (await send<NoteReply>('POST', notes, { text: '   ' })).status === 400);
    check('and no more than the limit', (await send<NoteReply>('POST', notes, { text: 'x'.repeat(4001) })).status === 400);
    check("an unknown project's notes → 404", (await send<NoteReply>('POST', '/api/projects/prj_nope/notes', { text: 'hi' })).status === 404);
    const first = await send<NoteReply>('POST', notes, { text: '  Left off: the parser handles quotes. Next: escapes.  ' });
    check('creating one → 201, trimmed, and the project carries it', first.status === 201 && first.body.note?.text === 'Left off: the parser handles quotes. Next: escapes.' && first.body.project?.notes?.length === 1);
    await new Promise((r) => setTimeout(r, 5));
    const second = await send<NoteReply>('POST', notes, { text: 'Blocked on the API key.' });
    check('newest first: the last one written is where you are', second.body.project?.notes?.map((n) => n.text).join(' | ') === 'Blocked on the API key. | Left off: the parser handles quotes. Next: escapes.');
    await settle();
    check('every browser hears it, notes and all', eyes.frames.some((f) => f.type === 'entities' && (f.projects ?? []).some((p) => p.id === pid && p.notes?.length === 2)));
    check('GET /api/projects carries them too', (await get<{ projects: Project[] }>('/api/projects')).body.projects.find((p) => p.id === pid)?.notes?.length === 2);
    const id = first.body.note!.id;
    const edited = await send<NoteReply>('PATCH', `${notes}/${id}`, { text: 'Escapes done too.' });
    check('changing one keeps when it was written, and says when it changed', edited.status === 200 && edited.body.note?.text === 'Escapes done too.' && edited.body.note?.createdAt === first.body.note?.createdAt && edited.body.note!.updatedAt >= edited.body.note!.createdAt);
    check('an empty change is refused — delete it instead', (await send<NoteReply>('PATCH', `${notes}/${id}`, { text: '' })).status === 400);
    check("a note is changed only through its own project", (await send<NoteReply>('PATCH', `/api/projects/prj_other/notes/${id}`, { text: 'x' })).status === 404);
    const gone = await send<NoteReply>('DELETE', `${notes}/${id}`);
    check('deleting one → 200, and it is gone', gone.status === 200 && gone.body.project?.notes?.length === 1 && gone.body.project.notes[0]?.text === 'Blocked on the API key.');
    check('deleting it twice → 404', (await send<NoteReply>('DELETE', `${notes}/${id}`)).status === 404);
    await send('DELETE', `${notes}/${second.body.note!.id}`);
    check('with none left, the project has no notes field, as before', !('notes' in ((await get<{ projects: Project[] }>('/api/projects')).body.projects.find((p) => p.id === pid) ?? {})));
    eyes.close();
  }

  console.log('\n17f · a terminal in an agent\'s folder (Amendment 58)');
  {
    job('job_term', null);
    fixture('agt_term', 'job_term', { autonomy: DEFAULT_AUTONOMY });
    const term = '/api/agents/agt_term/terminal';
    const eyes = await connect();
    type RunReply = { run?: TerminalRun; error?: string };
    check('no command → 400', (await send<RunReply>('POST', term, { command: '  ' })).status === 400);
    check("an unknown agent's terminal → 404", (await send<RunReply>('POST', '/api/agents/agt_nope/terminal', { command: 'ls' })).status === 404);
    const ran = await send<RunReply>('POST', term, { command: 'echo hello; echo oops >&2; pwd; exit 3' });
    check('a command runs → 201, in the agent\'s folder', ran.status === 201 && ran.body.run?.cwd === ROOT, JSON.stringify(ran.body));
    const ended = () => eyes.frames.some((f) => f.type === 'terminal_run' && f.run.id === ran.body.run?.id && f.run.endedAt !== null);
    check('and ends', await until(ended));
    const end = eyes.frames.find((f): f is Extract<ServerFrame, { type: 'terminal_run' }> => f.type === 'terminal_run' && f.run.id === ran.body.run?.id && f.run.endedAt !== null);
    check('with its exit code', end?.run.exitCode === 3, JSON.stringify(end?.run));
    const out = eyes.frames.flatMap((f) => (f.type === 'terminal_out' && f.runId === ran.body.run?.id ? [f] : []));
    check('its output reaches every tab, stdout and stderr apart', out.some((f) => f.stream === 'out' && f.text.includes('hello')) && out.some((f) => f.stream === 'err' && f.text.includes('oops')));
    check('it ran where the agent works', out.some((f) => f.stream === 'out' && realpathSync(f.text.trim().split('\n').at(-1) ?? '.') === realpathSync(ROOT)), JSON.stringify(out.map((f) => f.text)));
    const hist = (await get<{ runs: (TerminalRun & { output: { stream: string; text: string }[] })[] }>(term)).body.runs;
    check('and is kept, so a reload shows it', hist.length === 1 && hist[0]!.output.map((c) => c.text).join('').includes('hello'));
    check('Conductor\'s token is not in its environment', (await (async () => {
      process.env['CONDUCTOR_TOKEN'] = 'secret-for-verify';
      const r = await send<RunReply>('POST', term, { command: 'echo "[${CONDUCTOR_TOKEN:-none}]"' });
      delete process.env['CONDUCTOR_TOKEN'];
      await until(() => eyes.frames.some((f) => f.type === 'terminal_run' && f.run.id === r.body.run?.id && f.run.endedAt !== null));
      return eyes.frames.some((f) => f.type === 'terminal_out' && f.runId === r.body.run?.id && f.text.includes('[none]'));
    })()));
    const long = await send<RunReply>('POST', term, { command: 'sleep 30' });
    check('one at a time: another while it runs → 409', (await send<RunReply>('POST', term, { command: 'ls' })).status === 409);
    const stopped = await send<RunReply>('POST', `/api/terminal/${long.body.run?.id}/stop`);
    check('stop → it ends, by a signal', stopped.status === 200 && (await until(() => eyes.frames.some((f) => f.type === 'terminal_run' && f.run.id === long.body.run?.id && f.run.signal !== null))));
    const prompt = await send<RunReply>('POST', term, { command: 'read x && echo "got [$x]" || echo "no input"' });
    await until(() => eyes.frames.some((f) => f.type === 'terminal_run' && f.run.id === prompt.body.run?.id && f.run.endedAt !== null));
    check('a prompt reads end-of-file instead of hanging', eyes.frames.some((f) => f.type === 'terminal_out' && f.runId === prompt.body.run?.id && f.text.includes('no input')));
    const big = await send<RunReply>('POST', term, { command: 'head -c 400000 /dev/zero | tr "\\0" x' });
    await until(() => eyes.frames.some((f) => f.type === 'terminal_run' && f.run.id === big.body.run?.id && f.run.endedAt !== null));
    const bigRun = (await get<{ runs: (TerminalRun & { output: { text: string }[] })[] }>(term)).body.runs.find((r) => r.id === big.body.run?.id);
    check('output past the cap is dropped, and it says so', bigRun?.cut === true && bigRun.output.reduce((n, c) => n + c.text.length, 0) === 256 * 1024);
    check('clear forgets them', (await send('DELETE', term)).status === 200 && (await get<{ runs: unknown[] }>(term)).body.runs.length === 0);
    check('stopping one that is gone → 404', (await send('POST', '/api/terminal/term_nope/stop')).status === 404);
    eyes.close();
  }

  console.log('\n17g · a daily budget, warned about in Needs You (Amendment 59)');
  {
    sdk.query = fakeQuery as typeof sdk.query;
    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);
    const eyes = await connect();
    const setBudget = (v: unknown) => send('PATCH', '/api/settings', { settings: { 'conductor.dailyBudget': v } });
    check('a budget that is not dollars → 400', (await setBudget('0')).status === 400 && (await setBudget('lots')).status === 400);
    const spentNow = costToday(db);
    check('a good one is taken', (await setBudget(String(spentNow + 1))).status === 200);
    const dailyAlerts = async () => (await get<Snapshot>('/api/snapshot')).body.alerts.filter((a) => a.kind === 'daily_budget');
    check('under it, no alert', (await dailyAlerts()).length === 0);
    job('job_daily', null);
    fixture('agt_spender', 'job_daily', { status: 'queued', autonomy: DEFAULT_AUTONOMY });
    const start = runs.length;
    sup.pump();
    await until(() => runs.length === start + 1);
    runs[start]!.finish({ cost: 2, reason: 'completed' });
    check('a run that spends tells every tab today\'s spend', await until(() => eyes.frames.some((f) => f.type === 'cost' && near(f.costToday, spentNow + 2))), JSON.stringify(eyes.frames.filter((f) => f.type === 'cost')));
    const over = await dailyAlerts();
    check('reaching it is an alert, with the spend and the budget', over.length === 1 && near(over[0]!.spent, spentNow + 2) && near(over[0]!.budget, spentNow + 1), JSON.stringify(over));
    check('and every tab hears it', eyes.frames.some((f) => f.type === 'alerts' && f.alerts.some((a) => a.kind === 'daily_budget')));
    check('it warns only: nothing is paused', getAgent(db, 'agt_spender')?.status === 'done');
    check("one a day: its id is today's", over[0]!.id === `daily:${localDay()}`);
    await setBudget(String(spentNow + 100));
    check('raising the budget above the spend clears it', (await dailyAlerts()).length === 0);
    const mark = eyes.frames.length;
    addCostToday(db, 150);
    costChanged();
    check('spend that grows with no other event still raises it for every tab', await until(() => eyes.frames.slice(mark).some((f) => f.type === 'alerts' && f.alerts.some((x) => x.kind === 'daily_budget'))));
    await setBudget(null);
    check('and with none set there is nothing to reach', (await dailyAlerts()).length === 0);
    eyes.close();
    sdk.query = realQuery;
  }

  console.log('\n17h · notes can be due, and done (Amendment 63)');
  {
    type NoteReply = { note?: ProjectNote; project?: Project; error?: string };
    const notes = `/api/projects/${pid}/notes`;
    const day = (offset: number): string => localDay(new Date(Date.now() + offset * 86_400_000));
    const today = localDay();
    const dueAlerts = async () => (await get<Snapshot>('/api/snapshot')).body.alerts.filter((a) => a.kind === 'note_due');
    check('a due date that is not one → 400', (await send<NoteReply>('POST', notes, { text: 'x', due: '2026-02-30' })).status === 400 && (await send<NoteReply>('POST', notes, { text: 'x', due: 'tomorrow' })).status === 400);
    const later = await send<NoteReply>('POST', notes, { text: 'Ship it', due: day(3) });
    check('a note is made with its due date', later.status === 201 && later.body.note?.due === day(3));
    check('not due yet, nothing in Needs You', (await dueAlerts()).length === 0);
    const eyes63 = await connect();
    const late = await send<NoteReply>('POST', notes, { text: 'Reply to review', due: day(-2) });
    check('every tab hears a note fall due', await until(() => eyes63.frames.some((f) => f.type === 'alerts' && f.alerts.some((x) => x.noteId === late.body.note?.id))));
    eyes63.close();
    const now = await send<NoteReply>('POST', notes, { text: 'Standup notes', due: today });
    const open = await dueAlerts();
    check('due today and late both reach Needs You, one each', open.length === 2, JSON.stringify(open.map((a) => a.noteText)));
    check('a late one says so, with its date and text', open.some((a) => a.noteId === late.body.note?.id && a.late === true && a.due === day(-2) && a.noteText === 'Reply to review'));
    check('and today\'s is not late', open.some((a) => a.noteId === now.body.note?.id && a.late === false));
    check('their ids carry today, so a dismissal lasts the day', open.every((a) => a.id.endsWith(`:${today}`)));
    const ticked = await send<NoteReply>('PATCH', `${notes}/${late.body.note!.id}`, { done: true });
    check('ticking one done keeps it, with when', ticked.status === 200 && typeof ticked.body.note?.doneAt === 'string' && ticked.body.note.text === 'Reply to review');
    check('and it stops nagging', !(await dueAlerts()).some((a) => a.noteId === late.body.note?.id));
    const unticked = await send<NoteReply>('PATCH', `${notes}/${late.body.note!.id}`, { done: false });
    check('un-ticking brings it back', !('doneAt' in (unticked.body.note ?? {})) && (await dueAlerts()).some((a) => a.noteId === late.body.note?.id));
    await send('PATCH', `${notes}/${now.body.note!.id}`, { due: null });
    check('clearing a date clears its alert, and changes nothing else', !(await dueAlerts()).some((a) => a.noteId === now.body.note?.id) && (await get<{ projects: Project[] }>('/api/projects')).body.projects.find((p) => p.id === pid)?.notes?.find((n) => n.id === now.body.note?.id)?.text === 'Standup notes');
    check('a patch that says nothing → 400', (await send('PATCH', `${notes}/${now.body.note!.id}`, {})).status === 400);
    check('done must be true or false', (await send('PATCH', `${notes}/${now.body.note!.id}`, { done: 'yes' })).status === 400);
    for (const n of [later, late, now]) await send('DELETE', `${notes}/${n.body.note!.id}`);
    check('deleting them clears them from Needs You', (await dueAlerts()).length === 0);
  }

  console.log('\n17i · what the guardrails allow, Claude Code is not asked about (Amendment 67)');
  {
    job('job_guard', null);
    const shellOn = { ...DEFAULT_AUTONOMY, mode: 'auto' as const, allowedTools: ['Read', 'Bash'] };
    fixture('agt_shell', 'job_guard', { status: 'working', autonomy: shellOn });
    fixture('agt_mcp', 'job_guard', { status: 'working', autonomy: { ...DEFAULT_AUTONOMY, allowedTools: ['Read', 'mcp__*'] } });
    fixture('agt_asks', 'job_guard', { status: 'working', autonomy: { ...DEFAULT_AUTONOMY, allowedTools: ['Read'] } });
    const within = <T,>(p: Promise<T>, ms = 1500): Promise<T | 'pending'> =>
      Promise.race([p, new Promise<'pending'>((r) => setTimeout(() => r('pending'), ms))]);
    const ask = (agentId: string, toolName: string, input: Record<string, unknown>, id: string, suggestions?: unknown[]) =>
      arbiter().requestPermission({ agentId, toolName, toolUseId: id, input, ...(suggestions ? { suggestions: suggestions as never } : {}) });

    const flagged = await within(ask('agt_shell', 'Bash', { command: 'cd repo && git log -1' }, 'toolu_g1'));
    check('shell on: a command Claude Code flagged is allowed, not queued', typeof flagged === 'object' && flagged.behavior === 'allow' && openRequestsForAgent(db, 'agt_shell').length === 0, JSON.stringify(flagged));
    check('and the transcript says the guardrail allowed it', eventLog().forAgent('agt_shell').some((e) => e.payload.kind === 'resolved' && e.payload.decision.by === 'rule' && e.payload.decision.note === 'run shell unattended'));
    const other = await within(ask('agt_shell', 'Write', { file_path: 'x' }, 'toolu_g2'));
    check('but only the shell: another tool still asks', other === 'pending' && openRequestsForAgent(db, 'agt_shell').length === 1);
    const mcp = await within(ask('agt_mcp', 'mcp__lucid__search', { query: 'x' }, 'toolu_g3'));
    check('MCP tools on: an MCP tool is allowed', typeof mcp === 'object' && mcp.behavior === 'allow');
    const mcpShell = await within(ask('agt_mcp', 'Bash', { command: 'ls' }, 'toolu_g4'));
    check('and that does not let the shell through', mcpShell === 'pending');

    const asked = await within(ask('agt_asks', 'Bash', { command: 'cd repo && git status' }, 'toolu_g5', []));
    const req = openRequestsForAgent(db, 'agt_asks')[0];
    check('shell off: it asks, as before', asked === 'pending' && req !== undefined);
    check("and when Claude Code sent no rule, Conductor offers the exact command, so allow-all-session isn't greyed out", JSON.stringify(req?.suggestions) === JSON.stringify([{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'cd repo && git status' }], behavior: 'allow', destination: 'session' }]), JSON.stringify(req?.suggestions));
    await send('POST', `/api/requests/${req?.id}/decide`, { decision: { type: 'allow_always', suggestions: req?.suggestions ?? [] } });
    const again = await within(ask('agt_asks', 'Bash', { command: 'cd repo && git status' }, 'toolu_g6'));
    check('allowed always, the same command runs without asking next time', typeof again === 'object' && again.behavior === 'allow');
    const different = await within(ask('agt_asks', 'Bash', { command: 'cd repo && git push' }, 'toolu_g7'));
    check('but only that command', different === 'pending');
    check('a question gets no rule to always allow', fallbackSuggestions('AskUserQuestion', {}).length === 0 && fallbackSuggestions('mcp__x__y', {})[0]?.['rules'] !== undefined);
    check('the guard rule, by itself', allowedUnattended(['Bash'], 'Bash') === 'run shell unattended' && allowedUnattended(['Read'], 'Bash') === null && allowedUnattended(['mcp__*'], 'mcp__a__b') === 'allow MCP tools' && allowedUnattended(['mcp__*'], 'Bash') === null);

    // Codex: a command that leaves the sandbox (a git write, the network) asks; "allow always" sticks.
    check('a Codex command is the script bash -lc runs', codexScript(`/bin/bash -lc 'git commit -m "it'"'"'s done"'`) === `git commit -m "it's done"` && codexScript('git status') === 'git status' && codexScript(`bash -lc 'open`) === `bash -lc 'open`);
    check('Codex offers the prefix it proposed, or else the exact command', JSON.stringify(codexSuggestions('git commit -m x', ['git', 'commit'])) === JSON.stringify([{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'git commit:*' }], behavior: 'allow', destination: 'session' }]) && JSON.stringify(codexSuggestions('echo "a b"', ['echo', 'a b'])[0]?.['rules']) === '[{"toolName":"Bash","ruleContent":"echo \\"a b\\""}]' && codexSuggestions('', null).length === 0);
    fixture('agt_codex', 'job_guard', { status: 'working', provider: 'codex', autonomy: { ...DEFAULT_AUTONOMY, allowedTools: [], disallowedTools: [] } });
    const commit = await within(ask('agt_codex', 'Bash', { command: 'git commit -m first' }, 'cx_1', codexSuggestions('git commit -m first', ['git', 'commit'])));
    const cxReq = openRequestsForAgent(db, 'agt_codex')[0];
    check('Codex: a command asks, offering its prefix to allow always', commit === 'pending' && cxReq?.suggestions?.[0]?.['rules'] !== undefined && JSON.stringify(cxReq.suggestions[0]['rules']) === '[{"toolName":"Bash","ruleContent":"git commit:*"}]', JSON.stringify(cxReq?.suggestions));
    const always = await send('POST', `/api/requests/${cxReq?.id}/decide`, { decision: { type: 'allow_always', suggestions: cxReq?.suggestions ?? [] } });
    check('and allow always is taken', always.status === 200 && openRequestsForAgent(db, 'agt_codex').length === 0, String(always.status));
    const next = await within(ask('agt_codex', 'Bash', { command: 'git commit -m second' }, 'cx_2', []));
    check('the next commit runs without asking', typeof next === 'object' && next.behavior === 'allow', JSON.stringify(next));
    const chained = await within(ask('agt_codex', 'Bash', { command: 'git commit -m third && git push' }, 'cx_3', []));
    check('but not one with another command chained on', chained === 'pending');
    const edit = await within(ask('agt_codex', 'Edit', { file_path: '/etc/x' }, 'cx_4', []));
    check('a Codex file change still asks, with nothing to allow always', edit === 'pending' && openRequestsForAgent(db, 'agt_codex').some((r) => r.toolName === 'Edit' && r.suggestions?.length === 0));
    for (const r of openRequests(db)) if (['agt_shell', 'agt_mcp', 'agt_asks', 'agt_codex'].includes(r.agentId)) await send('POST', `/api/requests/${r.id}/decide`, { decision: { type: 'deny', message: 'verify' } });
  }

  console.log('\n17k · Actions: groups of things to do, given to an agent (Amendment 224)');
  {
    job('job_act', null);
    fixture('agt_act', 'job_act', { status: 'done' });
    fixture('agt_act2', 'job_act', { status: 'done' });
    const acts = `/api/projects/${pid}/actions`;
    type Reply = { project?: Project; detail?: string; error?: string; told?: string };
    const groups = async () => (await get<{ projects: Project[] }>('/api/projects')).body.projects.find((p) => p.id === pid)?.actions ?? [];

    const made = await send<Reply>('POST', `${acts}/groups`, { name: '  Release  2.1 ' });
    const g = made.body.project?.actions?.find((x) => x.name === 'Release 2.1');
    check('a group is made, its name on one line, with no items, New', made.status === 201 && g !== undefined && g.items.length === 0 && g.status === 'new', JSON.stringify(made.body));
    check('a second of the same name, any case, is refused', (await send('POST', `${acts}/groups`, { name: 'release 2.1' })).status === 409);
    check('a group needs a name', (await send('POST', `${acts}/groups`, { name: '  ' })).status === 400);
    await send('POST', `${acts}/groups`, { name: 'Auth rewrite' });
    check('groups are sorted by name', (await groups()).map((x) => x.name).join() === 'Auth rewrite,Release 2.1');

    const add = (name: string, extra: Record<string, unknown> = {}) => send<Reply>('POST', `${acts}/groups/${g!.id}/items`, { name, ...extra });
    const a1 = await add('Write the changelog', { description: 'Every merged PR since 2.0.', priority: 2 });
    await add('Tag the release');
    await add('Announce it', { priority: 5 });
    let items = (await groups()).find((x) => x.id === g!.id)!.items;
    check('items are added in order, numbered, New, priority 3 unless said', a1.status === 201 && items.map((i) => `${i.name}:${i.status}:${i.priority}`).join('|') === 'Write the changelog:new:2|Tag the release:new:3|Announce it:new:5', JSON.stringify(items));
    check('their numbers are the project\'s, one up each', items[1]!.number === items[0]!.number + 1 && items[2]!.number === items[0]!.number + 2);
    check('a priority outside 1 to 5 is refused', (await add('x', { priority: 0 })).status === 400 && (await add('x', { priority: 6 })).status === 400);

    const reordered = await send<Reply>('PUT', `${acts}/groups/${g!.id}/order`, { itemIds: [items[2]!.id, items[0]!.id, items[1]!.id] });
    items = reordered.body.project!.actions!.find((x) => x.id === g!.id)!.items;
    check('reordered: the order you gave', items.map((i) => i.name).join() === 'Announce it,Write the changelog,Tag the release');
    check('an order missing one is refused', (await send('PUT', `${acts}/groups/${g!.id}/order`, { itemIds: [items[0]!.id] })).status === 400);
    await send('PUT', `${acts}/groups/${g!.id}/order`, { itemIds: [items[1]!.id, items[2]!.id, items[0]!.id] });

    const given = await send<Reply>('POST', `${acts}/assign`, { agentId: 'agt_act', groupId: g!.id });
    const after = given.body.project!.actions!.find((x) => x.id === g!.id)!;
    check('given to an agent: the group is its, and its new items Assigned to it', given.status === 200 && after.agentId === 'agt_act' && after.items.every((i) => i.status === 'assigned' && i.agentId === 'agt_act'), JSON.stringify(after));
    const refusedGroup = await send<{ error?: string }>('DELETE', `${acts}/groups/${g!.id}`);
    check('an assigned group cannot be deleted', refusedGroup.status === 409 && /Unassign the group/.test(refusedGroup.body.error ?? '') && (await groups()).find((x) => x.id === g!.id)?.items.length === after.items.length);
    check('an agent that cannot take a message now is told when its turn ends', given.body.told === 'when done' && listScheduled(db).some((m) => m.agentId === 'agt_act' && m.trigger === 'done' && /action_next/.test(m.text)), given.body.told);
    check('one agent per group: another is refused', (await send('POST', `${acts}/assign`, { agentId: 'agt_act2', groupId: g!.id })).status === 409);
    check('an agent that is not the project\'s is refused', (await send('POST', `${acts}/assign`, { agentId: 'agt_nope', groupId: g!.id })).status === 400);
    check('every agent has the Actions tools, given work or not (Amendment 225)', sup.toolAccess('agt_act').actions === true && sup.toolAccess('agt_act2').actions === true && JSON.stringify(toolsFor({ actions: true }).map((t) => t.name)) === JSON.stringify(ACTS) && toolsFor({}).length === 0);
    const toldOf = (agentId: string, what: RegExp) => listScheduled(db).filter((m) => m.agentId === agentId && what.test(m.text)).length;
    const late = await add('Update the docs');
    check('an item added to a given group is Assigned to its agent at once', late.body.project!.actions!.find((x) => x.id === g!.id)!.items.at(-1)?.status === 'assigned');
    check('and its agent is told, so one that had finished picks it up (#6)', toldOf('agt_act', /added #\d+ Update the docs/) === 1 && late.body.told === 'when done', JSON.stringify(late.body.told));

    const first = callTool('agt_act', 'action_next', {});
    let now = (await groups()).find((x) => x.id === g!.id)!;
    check('action_next gives the first in order, made Active, and the group is Active', /Now active: #\d+ Write the changelog/.test(first.content[0]!.text) && /Every merged PR/.test(first.content[0]!.text) && now.items[0]!.status === 'active' && now.status === 'active', first.content[0]!.text);
    // agt_act is `done` (a fixture that never ran): Active under an agent that ended its turn is stalled (Amendment 230).
    const stalledAlert = () => alerts().list().find((a) => a.kind === 'action_stalled' && a.actionItemId === now.items[0]!.id);
    check('an agent that ended its turn with an Action still Active is in Needs You, saying which', stalledAlert()?.actionNumber === now.items[0]!.number && stalledAlert()?.agentIds[0] === 'agt_act' && stalledAlert()?.projectId === pid, JSON.stringify(stalledAlert()));
    check('called again before closing, it gives the same one', /Still active: #\d+ Write the changelog/.test(callTool('agt_act', 'action_next', {}).content[0]!.text));
    const busyAdd = await add('Add a screenshot');
    check('an agent working on one of its Actions is not told of a new one: its next action_next finds it', toldOf('agt_act', /Add a screenshot/) === 0 && busyAdd.body.told === undefined);
    const screenshot = busyAdd.body.project!.actions!.find((x) => x.id === g!.id)!.items.at(-1)!;
    const refusedAssigned = await send<{ error?: string }>('DELETE', `${acts}/items/${screenshot.id}`);
    const refusedActive = await send<{ error?: string }>('DELETE', `${acts}/items/${now.items[0]!.id}`);
    check('assigned and active items cannot be deleted, even when the agent has no live turn', refusedAssigned.status === 409 && /is assigned/.test(refusedAssigned.body.error ?? '') &&
      refusedActive.status === 409 && /is active/.test(refusedActive.body.error ?? '') && getActionItem(db, now.items[0]!.id)?.status === 'active');
    await send('POST', `${acts}/unassign`, { itemId: screenshot.id });
    check('an Action can be deleted after it is unassigned', (await send('DELETE', `${acts}/items/${screenshot.id}`)).status === 200 && !getActionItem(db, screenshot.id));
    check('an Active one can no longer be edited', (await send('PATCH', `${acts}/items/${now.items[0]!.id}`, { name: 'renamed' })).status === 409);
    check('a New or Assigned one can', (await send('PATCH', `${acts}/items/${now.items[1]!.id}`, { description: 'git tag v2.1', priority: 1 })).status === 200);
    check('only its agent closes it', callTool('agt_act2', 'action_close', { number: now.items[0]!.number, summary: 'x' }).isError === true);
    check('and a close needs a summary', callTool('agt_act', 'action_close', { number: now.items[0]!.number, summary: ' ' }).isError === true);
    const closed = callTool('agt_act', 'action_close', { number: now.items[0]!.number, summary: 'Wrote CHANGELOG.md.' });
    now = (await groups()).find((x) => x.id === g!.id)!;
    check('action_close closes it, keeps the summary, and says what is left', !closed.isError && /3 left/.test(closed.content[0]!.text) && now.items[0]!.status === 'closed' && now.items[0]!.closeSummary === 'Wrote CHANGELOG.md.', closed.content[0]!.text);
    check('with none active, the group reads New again', now.status === 'new');
    check('closing it cleared its stopped-mid-Action alert', stalledAlert() === undefined);

    // Hold: the item, then the group.
    await send('PATCH', `${acts}/items/${now.items[1]!.id}`, { held: true });
    check('a held item is passed by: the next is the one after it', /Now active: #\d+ Announce it/.test(callTool('agt_act', 'action_next', {}).content[0]!.text));
    now = (await groups()).find((x) => x.id === g!.id)!;
    await send('PATCH', `${acts}/items/${now.items[2]!.id}`, { held: true });
    check('an active item put on Hold cannot be closed by its agent', callTool('agt_act', 'action_close', { number: now.items[2]!.number, summary: 'done' }).isError === true);
    check('and its agent, which had stopped on it, is sent on to its next rather than left waiting', toldOf('agt_act', /on hold: leave it\. Call action_next for your next one/) >= 1);
    await send('PATCH', `${acts}/items/${now.items[2]!.id}`, { held: false });
    now = (await groups()).find((x) => x.id === g!.id)!;
    check('off Hold, an active one comes back Assigned, and a held one back to what it was', now.items[2]!.status === 'assigned' && now.items[1]!.status === 'hold');
    const offHold = toldOf('agt_act', /off hold/);
    await send('PATCH', `${acts}/items/${now.items[1]!.id}`, { held: false });
    check('an item taken off hold, back with an idle agent, is told to it', toldOf('agt_act', /off hold/) === offHold + 1);
    await send('PATCH', `${acts}/groups/${g!.id}`, { held: true });
    now = (await groups()).find((x) => x.id === g!.id)!;
    check('a held group reads Hold, and action_next gives nothing from it', now.status === 'hold' && /on hold/.test(callTool('agt_act', 'action_next', {}).content[0]!.text));
    await send('PATCH', `${acts}/groups/${g!.id}`, { held: false });

    // Work it through to Done.
    for (let n = 0; n < 5; n++) {
      const next = callTool('agt_act', 'action_next', {}).content[0]!.text;
      const m = /active: #(\d+)/.exec(next);
      if (!m) break;
      callTool('agt_act', 'action_close', { number: Number(m[1]), summary: 'done' });
    }
    now = (await groups()).find((x) => x.id === g!.id)!;
    check('every item closed: the group is Done, and action_next says nothing is left', now.status === 'done' && /Nothing left/.test(callTool('agt_act', 'action_next', {}).content[0]!.text), now.status);

    const reopened = await send<Reply>('POST', `${acts}/items/${now.items[0]!.id}/reopen`, {});
    now = reopened.body.project!.actions!.find((x) => x.id === g!.id)!;
    check('reopened: back to its group\'s agent, Assigned, its summary gone, and the group no longer Done', now.items[0]!.status === 'assigned' && !now.items[0]!.closeSummary && now.status === 'new');
    check('only a closed one is reopened', (await send('POST', `${acts}/items/${now.items[0]!.id}/reopen`, {})).status === 409);

    // One item alone to another agent, then taken back.
    const auth = (await groups()).find((x) => x.name === 'Auth rewrite')!;
    const solo = (await send<Reply>('POST', `${acts}/groups/${auth.id}/items`, { name: 'Rotate the keys' })).body.project!.actions!.find((x) => x.id === auth.id)!.items[0]!;
    const soloGiven = await send<Reply>('POST', `${acts}/assign`, { agentId: 'agt_act2', itemId: solo.id });
    check('one item can be given alone', soloGiven.status === 200 && (await groups()).find((x) => x.id === auth.id)!.items[0]!.agentId === 'agt_act2');
    const refusedChild = await send<{ error?: string }>('DELETE', `${acts}/groups/${auth.id}`);
    check('a group without an assignee cannot be deleted while a child is assigned', refusedChild.status === 409 && refusedChild.body.error?.includes(`#${solo.number} is assigned`) === true && !!getActionItem(db, solo.id));
    check('the agent group deletion tool also protects individually assigned children', callTool('agt_act', 'action_group_delete', { group: auth.name }).isError === true && !!getActionItem(db, solo.id));
    await send('POST', `${acts}/unassign`, { itemId: solo.id });
    check('and taken back, New again', (await groups()).find((x) => x.id === auth.id)!.items[0]!.status === 'new');
    await send('POST', `${acts}/unassign`, { groupId: g!.id });
    now = (await groups()).find((x) => x.id === g!.id)!;
    check('a group taken back: no agent, its open items New', !now.agentId && now.items.filter((i) => i.status !== 'closed').every((i) => i.status === 'new' && !i.agentId));

    // Every agent reads, adds to and changes the project's Actions (Amendment 225).
    const listed = callTool('agt_act2', 'actions_list', {});
    check('actions_list: every group, with its status and items', !listed.isError && /Auth rewrite: new/.test(listed.content[0]!.text) && /Release 2\.1: new/.test(listed.content[0]!.text) && /#\d+ \[new\] P3 Rotate the keys/.test(listed.content[0]!.text), listed.content[0]!.text);
    const one = callTool('agt_act2', 'actions_list', { group: 'release 2.1' });
    check('one group in full, by name in any case, with descriptions and what was done', /Every merged PR since 2\.0/.test(one.content[0]!.text) && /closed: done/.test(one.content[0]!.text), one.content[0]!.text);
    check('a group not there says which are', callTool('agt_act2', 'actions_list', { group: 'nope' }).isError === true);
    const added = callTool('agt_act2', 'action_add', { group: 'Found while testing', name: 'Flaky budget test', description: 'every tab hears it', priority: 2 });
    const found = (await groups()).find((x) => x.name === 'Found while testing');
    check('action_add adds it, making the group when it is not there', !added.isError && /to the new group Found while testing/.test(added.content[0]!.text) && found?.items[0]?.name === 'Flaky budget test' && found.items[0].priority === 2, added.content[0]!.text);
    const into = callTool('agt_act2', 'action_add', { group: 'Auth rewrite', name: 'Second key' });
    check('and to a group that is there', !into.isError && (await groups()).find((x) => x.id === auth.id)!.items.length === 2);
    const upd = callTool('agt_act2', 'action_update', { number: found!.items[0]!.number, priority: 1, name: 'Flaky budget test in 24' });
    check('action_update changes a New one', !upd.isError && (await groups()).find((x) => x.id === found!.id)!.items[0]!.name === 'Flaky budget test in 24');
    const closedOne = now.items.find((i) => i.status === 'closed')!;
    check('but not a Closed one, as on the screen', callTool('agt_act2', 'action_update', { number: closedOne.number, name: 'x' }).isError === true);
    check('and holds one', !callTool('agt_act2', 'action_update', { number: found!.items[0]!.number, hold: true }).isError && (await groups()).find((x) => x.id === found!.id)!.items[0]!.status === 'hold');
    check('a # not in its project is refused', callTool('agt_act2', 'action_update', { number: 99999, hold: true }).isError === true);
    await send('DELETE', `${acts}/groups/${found!.id}`);

    // An agent blocked on one of its Actions says so (Amendment 231): on hold with its reason, and in Needs You.
    const dns = (await send<Reply>('POST', `${acts}/groups/${auth.id}/items`, { name: 'Point inbox at SES' })).body.project!.actions!.find((x) => x.id === auth.id)!.items.at(-1)!;
    await send('POST', `${acts}/assign`, { agentId: 'agt_act2', itemId: dns.id });
    check('blocking needs a reason', callTool('agt_act2', 'action_blocked', { number: dns.number }).isError === true);
    check('and only its own', callTool('agt_act', 'action_blocked', { number: dns.number, reason: 'x' }).isError === true);
    const blockedSaid = callTool('agt_act2', 'action_blocked', { number: dns.number, reason: 'Needs an MX record for inbox.example.com.' });
    const dnsNow = () => getActionItem(db, dns.id);
    check('action_blocked puts it on hold with its reason, and tells the agent to go on', !blockedSaid.isError && /Call action_next for your next one/.test(blockedSaid.content[0]!.text) && dnsNow()?.status === 'hold' && dnsNow()?.blockedReason === 'Needs an MX record for inbox.example.com.', blockedSaid.content[0]!.text);
    const blockedAlert = () => alerts().list().find((a) => a.kind === 'action_blocked' && a.actionItemId === dns.id);
    check('Needs You has it, saying what it needs', blockedAlert()?.detail === 'Needs an MX record for inbox.example.com.' && blockedAlert()?.agentIds[0] === 'agt_act2' && blockedAlert()?.actionNumber === dns.number);
    check('a blocked or held Action keeps its deletion guard while assigned', (await send('DELETE', `${acts}/items/${dns.id}`)).status === 409 && dnsNow()?.status === 'hold');
    check('action_next passes it by', !/Point inbox at SES/.test(callTool('agt_act2', 'action_next', {}).content[0]!.text));
    await send('PATCH', `${acts}/items/${dns.id}`, { held: false });
    check('taken off hold, it is no longer blocked: assigned again, its reason and its alert gone', dnsNow()?.status === 'assigned' && dnsNow()?.blockedReason === undefined && blockedAlert() === undefined, JSON.stringify(dnsNow()));
    check('and its agent is told to pick it up', toldOf('agt_act2', /took #\d+ Point inbox at SES off hold/) === 1);

    // An agent manages the Actions, deleting included (Amendment 233).
    const closedNow = (await groups()).find((x) => x.id === g!.id)!.items.filter((i) => i.status === 'closed');
    const before233 = (await groups()).find((x) => x.id === g!.id)!.items.length;
    check('a wrong # deletes nothing', callTool('agt_act2', 'action_delete', { numbers: [closedNow[0]!.number, 99999] }).isError === true && (await groups()).find((x) => x.id === g!.id)!.items.length === before233);
    const tidied = callTool('agt_act2', 'action_delete', { numbers: closedNow.map((i) => i.number) });
    const left233 = (await groups()).find((x) => x.id === g!.id)!.items;
    check('action_delete deletes the #s given, closed ones in one call, and says which', !tidied.isError && /^Deleted #\d+/.test(tidied.content[0]!.text) && left233.length === before233 - closedNow.length && !left233.some((i) => i.status === 'closed'), tidied.content[0]!.text);
    callTool('agt_act2', 'action_add', { group: 'Scratch', name: 'one' });
    callTool('agt_act2', 'action_add', { group: 'Scratch', name: 'two' });
    const dropped = callTool('agt_act2', 'action_group_delete', { group: 'scratch' });
    check('action_group_delete deletes a group by name, with its items', !dropped.isError && /Deleted the group Scratch, with its 2 items/.test(dropped.content[0]!.text) && !(await groups()).some((x) => x.name === 'Scratch'), dropped.content[0]!.text);
    check('and a group not there is refused', callTool('agt_act2', 'action_group_delete', { group: 'nope' }).isError === true);
    now = (await groups()).find((x) => x.id === g!.id)!;

    // You delete several at once (Action #5): all checked first.
    callTool('agt_act2', 'action_add', { group: 'Bulk', name: 'a' });
    callTool('agt_act2', 'action_add', { group: 'Bulk', name: 'b' });
    callTool('agt_act2', 'action_add', { group: 'Bulk', name: 'c' });
    const bulk = () => groups().then((gs) => gs.find((x) => x.name === 'Bulk')!);
    const bulkIds = (await bulk()).items.map((i) => i.id);
    const refusedBulk = await send('POST', `${acts}/items/delete`, { itemIds: [bulkIds[0], 'act_nope'] });
    check('deleting several: one not there deletes none', refusedBulk.status === 404 && (await bulk()).items.length === 3);
    await send('POST', `${acts}/assign`, { agentId: 'agt_act2', itemId: bulkIds[2] });
    const protectedBulk = await bulk();
    check('deleting several: one assigned Action protects the whole selection', (await send('POST', `${acts}/items/delete`, { itemIds: [bulkIds[0], bulkIds[2]] })).status === 409 && (await bulk()).items.length === 3);
    check('the agent deletion tool also checks the whole selection before deleting', callTool('agt_act2', 'action_delete', { numbers: [protectedBulk.items[0]!.number, protectedBulk.items[2]!.number] }).isError === true && (await bulk()).items.length === 3);
    await send('POST', `${acts}/unassign`, { itemId: bulkIds[2] });
    const goneBulk = await send<Reply & { deleted?: number }>('POST', `${acts}/items/delete`, { itemIds: [bulkIds[0], bulkIds[2]] });
    check('and the ones given go together', goneBulk.status === 200 && goneBulk.body.deleted === 2 && JSON.stringify((await bulk()).items.map((i) => i.name)) === '["b"]');
    check('an empty list is refused', (await send('POST', `${acts}/items/delete`, { itemIds: [] })).status === 400);
    callTool('agt_act2', 'action_group_delete', { group: 'Bulk' });

    // The transcript highlights an Action taken up, closed or blocked by its first line (Amendment 235).
    check('an Actions step sums up as its first line, not "N lines"', toolSummary('mcp__conductor__action_next', 'Now active: #5 Tidy up (group G, priority 3).\n\nThe detail.\n\nWhen it is done…', true) === 'Now active: #5 Tidy up (group G, priority 3).' && toolSummary('action_close', 'Closed #5. G is done.', true) === 'Closed #5. G is done.' && toolSummary('mcp__conductor__actions_list', 'a\nb\nc', true) === '3 lines');

    const numbered = now.items.map((i) => i.number);
    await send('DELETE', `${acts}/items/${now.items[0]!.id}`);
    const fresh = (await add('One more')).body.project!.actions!.find((x) => x.id === g!.id)!.items.at(-1)!;
    check('a deleted item\'s number is never given again', !numbered.includes(fresh.number) && fresh.number > Math.max(...numbered));
    check('another project\'s path cannot reach it', (await send('PATCH', `/api/projects/proj_never/actions/items/${fresh.id}`, { held: true })).status === 404);
    await send('POST', `${acts}/unassign`, { itemId: dns.id });
    await send('DELETE', `${acts}/groups/${g!.id}`);
    await send('DELETE', `${acts}/groups/${auth.id}`);
    check('a project with none left carries no actions field, as before', !('actions' in getProject(db, pid)!));
    check('a deleted group takes its items with it', (await groups()).length === 0 && (db.prepare('SELECT COUNT(*) AS n FROM action_items WHERE project_id = ?').get(pid) as { n: number }).n === 0);
    for (const m of listScheduled(db)) if (m.agentId === 'agt_act' || m.agentId === 'agt_act2') deleteScheduled(db, m.id);
  }

  console.log("\n17j · a persona's system prompt and skills reach the SDK, on every run (Amendment 68)");
  {
    sdk.query = fakeQuery as typeof sdk.query;
    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);
    const start = runs.length;
    const PROMPT68 = 'You review for security first. Name the threat before the fix.';
    // Personas Settings doesn't hold, so each run takes the row's launch copy (Amendment 178).
    type Made = { agents?: Agent[]; error?: string; detail?: string };
    const made = await send<Made>('POST', '/api/jobs', {
      projectId: pid,
      prompt: 'the persona prompt',
      isolation: 'in_place',
      agents: [
        { role: 'reviewer', model: OPUS, brief: 'Review it.', autonomy: DEFAULT_AUTONOMY, persona: 'security-reviewer', systemPrompt: `  ${PROMPT68}  `, skills: ['pdf', ' docx ', 'pdf'] },
        { role: 'builder', model: OPUS, brief: 'Build it.', autonomy: DEFAULT_AUTONOMY },
      ],
    });
    check('a job whose spec carries a persona → 201', made.status === 201, `${made.status} ${made.body.detail ?? ''}`);
    const withId = made.body.agents?.find((a) => a.role === 'reviewer')?.id ?? '~';
    const plainId = made.body.agents?.find((a) => a.role === 'builder')?.id ?? '~';
    const stored = getAgentPersona(db, withId);
    check(
      'the agent keeps them: the persona by id, the prompt trimmed, the skills without repeats',
      stored.persona === 'security-reviewer' && stored.systemPrompt === PROMPT68 && JSON.stringify(stored.skills) === '["pdf","docx"]',
      JSON.stringify(stored),
    );
    check('on the row, not the wire: the Agent the browser gets is the same shape as before', !Object.keys(getAgent(db, withId) ?? {}).some((k) => ['persona', 'systemPrompt', 'skills'].includes(k)));
    check('an agent without one stores nothing', JSON.stringify(getAgentPersona(db, plainId)) === '{"persona":null,"systemPrompt":null,"skills":null}');

    await until(() => runs.length === start + 2);
    await until(() => runs.slice(start).every((r) => r.prompts.length > 0));
    const runFor = (role: string) => runs.slice(start).find((r) => (r.prompts[0] ?? '').includes(`Your role is ${role}.`));
    const first = runFor('reviewer');
    const plain = runFor('builder');
    check(
      "its system prompt is appended to Claude Code's own",
      JSON.stringify(basePrompt(first)) === JSON.stringify({ type: 'preset', preset: 'claude_code', append: `${COMMAND_PREAMBLE}\n\n${PROMPT68}\n\n${CONDUCTOR_LINES}\n\n${TURN_OUTCOME_INSTRUCTIONS}` }),
      JSON.stringify(first?.options.systemPrompt),
    );
    check('and its skills are the ones passed', JSON.stringify(first?.options.skills) === '["pdf","docx"]', JSON.stringify(first?.options.skills));
    check('every agent is told to put a message it drafts in a ```message block, after the turn-end line (Amendment 207)', CONDUCTOR_LINES === `${TURN_END_LINE}\n\n${MESSAGE_LINE}` && /fenced block marked message/.test(MESSAGE_LINE) && /```message/.test(MESSAGE_LINE) && /four backticks/.test(MESSAGE_LINE));
    check('…and where its replies are shown: the web view, a copy button on each reply and block, so no "no copy button" and no pbcopy unasked (Amendment 217)', MESSAGE_LINE.endsWith(SHOWN_LINE) && CONDUCTOR_LINES.endsWith(SHOWN_LINE) && /Conductor's web view, rendered as markdown/.test(SHOWN_LINE) && /copy button on each reply/.test(SHOWN_LINE) && /between tool calls/.test(SHOWN_LINE) && /Don't tell them there is no copy button/.test(SHOWN_LINE) && /pbcopy, xclip\) unless\s+they ask you to/.test(SHOWN_LINE));
    check('an agent without a persona gets command guidance and the turn-end lines, with no skills', plain !== undefined && JSON.stringify(basePrompt(plain)) === JSON.stringify({ type: 'preset', preset: 'claude_code', append: `${COMMAND_PREAMBLE}\n\n${CONDUCTOR_LINES}\n\n${TURN_OUTCOME_INSTRUCTIONS}` }) && !('skills' in plain.options), JSON.stringify(plain?.options.systemPrompt));

    first?.say({ type: 'assistant', message: { content: [{ type: 'text', text: 'An earlier denial said merge is disabled.' }] } });
    first?.finish({ cost: 0, reason: 'completed' });
    plain?.finish({ cost: 0, reason: 'completed' });
    await until(() => getAgent(db, withId)?.status === 'done' && getAgent(db, plainId)?.status === 'done');
    const before = runs.length;
    await send('POST', `/api/agents/${withId}/message`, { text: 'and the auth module' });
    check('a message to it resumes it', await until(() => runs.length === before + 1));
    const resumed = runs.at(-1);
    check('Claude replaces the system configuration on resume without repeating a change notice or altering the request',
      /supersede older/.test(JSON.stringify(first?.options.systemPrompt)) &&
      !JSON.stringify(resumed?.options.systemPrompt).includes('Updated Initial delivery') &&
      resumed?.prompts.join() === 'and the auth module' && resolveInstructions(db, withId).status.state === 'synced');
    check('in its own session', typeof resumed?.options.resume === 'string' && resumed.options.resume === getAgent(db, withId)?.sdkSessionId, String(resumed?.options.resume));
    check(
      'carrying its system prompt and skills again',
      JSON.stringify(basePrompt(resumed)) === JSON.stringify({ type: 'preset', preset: 'claude_code', append: `${COMMAND_PREAMBLE}\n\n${PROMPT68}\n\n${CONDUCTOR_LINES}\n\n${TURN_OUTCOME_INSTRUCTIONS}` }) && JSON.stringify(resumed?.options.skills) === '["pdf","docx"]',
      JSON.stringify({ systemPrompt: resumed?.options.systemPrompt, skills: resumed?.options.skills }),
    );
    resumed?.finish({ cost: 0, reason: 'completed' });
    await until(() => getAgent(db, withId)?.status === 'done');
    await send('POST', `/api/agents/${plainId}/message`, { text: 'one more thing' });
    check('and a resume of one without keeps the command guidance and turn-end lines, with no skills', await until(() => runs.length === before + 2) && JSON.stringify(basePrompt(runs.at(-1))) === JSON.stringify({ type: 'preset', preset: 'claude_code', append: `${COMMAND_PREAMBLE}\n\n${CONDUCTOR_LINES}\n\n${TURN_OUTCOME_INSTRUCTIONS}` }) && !('skills' in (runs.at(-1)?.options ?? {})));
    runs.at(-1)?.finish({ cost: 0, reason: 'completed' });
    await until(() => sup.slots.used === 0);

    const orch = await send<Made>('POST', '/api/jobs', {
      projectId: pid,
      prompt: 'the persona orchestrator prompt',
      isolation: 'in_place',
      agents: [{ role: 'builder', model: OPUS, helpers: 1, autonomy: DEFAULT_AUTONOMY, persona: 'builder', systemPrompt: PROMPT68, skills: ['pdf'] }],
    });
    const orchId = orch.body.agents?.[0]?.id ?? '~';
    await until(() => getAgent(db, orchId)?.status === 'working');
    const helper = sup.startHelper(orchId, 'Check the API.');
    check('a helper runs as its orchestrator\'s persona', JSON.stringify(getAgentPersona(db, helper.id)) === JSON.stringify({ persona: 'builder', systemPrompt: PROMPT68, skills: ['pdf'] }), JSON.stringify(getAgentPersona(db, helper.id)));
    const helperRun = await until(() => runs.some((r) => (r.prompts[0] ?? '').includes('Check the API.')))
      ? runs.find((r) => (r.prompts[0] ?? '').includes('Check the API.'))
      : undefined;
    // The builder was renamed the developer (Amendment 84), so each run takes the developer's
    // prompt and skills from Settings, as it ships here, not the row's launch copy (Amendment 178).
    const successor = BUILT_IN_PERSONAS.find((b) => b.id === 'developer')!;
    check(
      'and launches as the persona the builder is now, the developer',
      JSON.stringify(basePrompt(helperRun)) === JSON.stringify({ type: 'preset', preset: 'claude_code', append: `${COMMAND_PREAMBLE}\n\n${successor.systemPrompt.trim()}\n\n${CONDUCTOR_LINES}\n\n${TURN_OUTCOME_INSTRUCTIONS}` }) &&
        JSON.stringify(helperRun?.options.skills ?? []) === JSON.stringify(successor.skills),
      JSON.stringify(helperRun?.options.systemPrompt).slice(0, 120),
    );
    for (let i = 0; i < 4; i += 1) {
      for (const r of runs) if (!r.finished) r.finish({ cost: 0, reason: 'completed' });
      await settle(100);
    }
    await until(() => sup.slots.used === 0);

    const bad = async (spec: Record<string, unknown>): Promise<{ status: number; detail: string }> => {
      const r = await send<Made>('POST', '/api/jobs', { projectId: pid, prompt: 'x', isolation: 'in_place', agents: [{ role: 'builder', model: OPUS, autonomy: DEFAULT_AUTONOMY, ...spec }] });
      return { status: r.status, detail: r.body.detail ?? '' };
    };
    const badId = await bad({ persona: 'Not An Id' });
    check('a persona that is not an id → 400, saying what one is', badId.status === 400 && /persona is an id/.test(badId.detail), badId.detail);
    check('nor one longer than 60', (await bad({ persona: 'a'.repeat(61) })).status === 400);
    const long = await bad({ systemPrompt: 'x'.repeat(20_001) });
    check('a system prompt over 20,000 characters → 400', long.status === 400 && /at most 20000 characters/.test(long.detail), long.detail);
    check('a system prompt that is not text → 400', (await bad({ systemPrompt: 42 })).status === 400);
    const notList = await bad({ skills: 'pdf' });
    check('skills that are not a list → 400', notList.status === 400 && /skills must be an array/.test(notList.detail), notList.detail);
    check('a skill that is not a name → 400', (await bad({ skills: ['pdf', 7] })).status === 400 && (await bad({ skills: ['x'.repeat(101)] })).status === 400);
    check('more than 50 skills → 400', (await bad({ skills: Array.from({ length: 51 }, (_, i) => `s${i}`) })).status === 400);
    check('exactly 20,000 characters and 50 skills are fine', (await bad({ systemPrompt: 'x'.repeat(20_000), skills: Array.from({ length: 50 }, (_, i) => `s${i}`) })).status === 201);
    for (let i = 0; i < 2; i += 1) {
      for (const r of runs) if (!r.finished) r.finish({ cost: 0, reason: 'completed' });
      await settle(100);
    }
    await until(() => sup.slots.used === 0);
    sdk.query = realQuery;
  }

  console.log('\n17k · each agent has a provider; claude by default (Amendment 74)');
  {
    sdk.query = fakeQuery as typeof sdk.query;
    const start = runs.length;
    const spec = { role: 'builder', model: OPUS, autonomy: DEFAULT_AUTONOMY };
    const made = await send<{ agents?: Agent[]; error?: string; detail?: string }>('POST', '/api/jobs', { projectId: pid, prompt: 'p74', isolation: 'in_place', agents: [spec] });
    const id74 = made.body.agents?.[0]?.id ?? '';
    check('a spawn that names no provider runs on claude', made.status === 201 && getAgentProvider(db, id74) === 'claude', JSON.stringify(made.body).slice(0, 200));
    check("and a claude agent's wire shape is what it was: no provider field", made.body.agents?.[0] !== undefined && !('provider' in made.body.agents[0]!));
    check('it runs on the Claude engine, as before', await until(() => runs.length > start));
    const bad = await send<{ error?: string; detail?: string }>('POST', '/api/jobs', { projectId: pid, prompt: 'p', isolation: 'in_place', agents: [{ ...spec, provider: 'gemini' }] });
    check('an unknown provider → 400, naming the ones there are', bad.status === 400 && /unknown provider "gemini" — one of claude, copilot, openrouter, codex/.test(bad.body.detail ?? ''), JSON.stringify(bad.body));
    const notYet = await send<{ error?: string; detail?: string }>('POST', '/api/jobs', { projectId: pid, prompt: 'p', isolation: 'in_place', agents: [{ ...spec, provider: 'copilot' }] });
    // Copilot has an engine since Amendment 76; with no login it still can't launch, and says so.
    check("a provider that can't launch now → 400, saying why, rather than failing mid-run", notYet.status === 400 && /GitHub Copilot/.test(notYet.body.detail ?? ''), JSON.stringify(notYet.body));
    // A fake App Server that answers with U+2028 and U+2029 raw, as Codex's JSON leaves them,
    // each reply in two writes. readline ended a line at either, so a session died on the halves.
    const fakeCodex = join(ROOT, 'fake-codex.mjs');
    writeFileSync(fakeCodex, `#!${process.execPath}
import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id } = JSON.parse(line);
  if (id === undefined) return;
  const reply = '{"id":' + id + ',"result":{"text":"a\\u2028b\\u2029c"}}\\n';
  process.stdout.write(reply.slice(0, 12));
  setTimeout(() => process.stdout.write(reply.slice(12)), 5);
});
`, { mode: 0o755 });
    const codexBin = process.env.CODEX_BIN;
    process.env.CODEX_BIN = fakeCodex;
    try {
      const client = await codexRuntime.client();
      const echoed = await client.call('echo', {});
      check('a Codex line quoting U+2028 or U+2029 is one message, not two halves of invalid JSON', echoed.text === 'a b c', JSON.stringify(echoed));
      client.close();
    } catch (err) {
      check('a Codex line quoting U+2028 or U+2029 is one message, not two halves of invalid JSON', false, (err as Error).message);
    } finally {
      if (codexBin === undefined) delete process.env.CODEX_BIN;
      else process.env.CODEX_BIN = codexBin;
    }
    const realCodexClient = codexRuntime.client;
    let account = 'apiKey';
    // What each Codex run was started with (Amendment 226): thread/start's config and turn/start's params.
    const codexCalls: { method: string; params: Record<string, unknown> }[] = [];
    let autoCompleteCodex = true;
    let finishCodex: ((status: 'completed' | 'failed' | 'interrupted') => void) | undefined;
    codexRuntime.client = async () => ({
      call: async (method, params) => {
        if (method === 'account/read') return { account: { type: account } };
        if (method === 'model/list') {
          return { data: [
            { model: 'gpt-test', displayName: 'GPT Test', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] },
            { model: 'gpt-mini', displayName: 'GPT Mini', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] },
          ] };
        }
        codexCalls.push({ method, params: (params ?? {}) as Record<string, unknown> });
        if (method === 'thread/start' || method === 'thread/resume') return { thread: { id: params?.threadId ?? `th_${codexCalls.length}` } };
        if (method === 'turn/start') return { turn: { id: `tu_${codexCalls.length}` } };
        if (method === 'thread/unsubscribe' || method === 'turn/interrupt') return {};
        throw new Error(`unexpected Codex method ${method}`);
      },
      watch: (_threadId: string, on: (m: Record<string, unknown>) => void) => {
        const thread = codexCalls.findLast((c) => c.method === 'thread/start' || c.method === 'thread/resume');
        const config = thread?.params.config as { mcp_servers?: { conductor?: { url: string } } } | undefined;
        const id = config?.mcp_servers?.conductor?.url.split('/').at(-1);
        const finish = (status: 'completed' | 'failed' | 'interrupted') => {
          if (status === 'completed' && id) callTool(id, 'turn_outcome', { status: 'complete' });
          on({ method: 'turn/completed', params: { turn: { status } } });
        };
        if (autoCompleteCodex) setTimeout(() => finish('completed'), 20);
        else finishCodex = finish;
        return () => {};
      },
      reply: () => {},
      rejectRequest: () => {},
      close: () => {},
    });
    try {
      const listed = (await get<{ providers: ProviderInfo[] }>('/api/providers')).body.providers;
      check('GET /api/providers lists all four, claude ready with every capability', listed.map((p) => p.id).join() === 'claude,copilot,openrouter,codex' && listed[0]!.unavailable === null && Object.values(listed[0]!.capabilities).every(Boolean));
      check('and the others say why not', listed.slice(1).every((p) => typeof p.unavailable === 'string'));
      const codexJob = { projectId: pid, prompt: 'p', isolation: 'in_place', agents: [{ ...spec, model: 'gpt-test', provider: 'codex' }] };
      const denied = await send<{ detail?: string }>('POST', '/api/jobs', codexJob);
      check('Codex refuses API-key-only auth before creating a job', denied.status === 400 && /Sign in with ChatGPT/.test(denied.body.detail ?? ''));
      account = 'chatgpt';
      const ready = (await get<{ providers: ProviderInfo[] }>('/api/providers')).body.providers.find((p) => p.id === 'codex');
      const models = (await get<ProviderModelList>('/api/models?provider=codex&fresh=1')).body.models;
      check('ChatGPT login enables Codex and lists its model efforts', ready?.unavailable === null && models[0]?.id === 'gpt-test' && models[0].efforts?.[0] === 'low');
      const ruled = await send<{ detail?: string }>('POST', '/api/jobs', {
        ...codexJob, agents: [{ ...codexJob.agents[0], autonomy: { ...DEFAULT_AUTONOMY, disallowedTools: ['Bash'] } }],
      });
      check('Codex rejects rules its sandbox cannot enforce', ruled.status === 400 && /Clear Conductor tool rules/.test(ruled.body.detail ?? ''));

      // Full access, no prompts (Amendment 226): no sandbox, and nothing asks. The workspace modes are as they were.
      const launched = async (mode: string) => {
        const before = codexCalls.length;
        const made = await send<{ detail?: string }>('POST', '/api/jobs', {
          ...codexJob, agents: [{ ...codexJob.agents[0], autonomy: { ...DEFAULT_AUTONOMY, mode } }],
        });
        await until(() => codexCalls.slice(before).some((c) => c.method === 'turn/start'));
        const calls = codexCalls.slice(before);
        return {
          status: made.status,
          detail: made.body.detail,
          thread: calls.find((c) => c.method === 'thread/start')?.params,
          turn: calls.find((c) => c.method === 'turn/start')?.params,
        };
      };
      const full = await launched('bypassPermissions');
      check('Codex takes Full access: launched, not refused', full.status === 201, `${full.status} ${full.detail ?? ''}`);
      check(
        'its thread has no sandbox and asks nothing, and so does its turn',
        full.thread?.['sandbox'] === 'danger-full-access' && full.thread['approvalPolicy'] === 'never' &&
          JSON.stringify(full.turn?.['sandboxPolicy']) === '{"type":"dangerFullAccess"}' && full.turn?.['approvalPolicy'] === 'never',
        JSON.stringify({ thread: full.thread, turn: full.turn }),
      );
      const fullId = (full.thread?.config as {mcp_servers: {conductor: {url: string}}}).mcp_servers.conductor.url.split('/').at(-1)!;
      await until(() => getAgent(db, fullId)?.status === 'done');
      check('Codex accepts a current revision on thread/start', String(full.thread?.developerInstructions).includes('Updated Initial delivery') &&
        resolveInstructions(db, fullId).status.state === 'synced');
      const priorSession = getAgent(db, fullId)?.sdkSessionId;
      const previousCalls = codexCalls.length;
      db.prepare('UPDATE agents SET local_prompt=? WHERE id=?').run('Preserve this local override.', fullId);
      await send('POST', `/api/agents/${fullId}/message`, { text: 'Check the prior denial.' });
      await until(() => codexCalls.length > previousCalls && getAgent(db, fullId)?.status === 'done');
      const resumedConfig = codexCalls.slice(previousCalls).find(c => c.method === 'thread/resume')?.params;
      check('Codex resumes the same thread with a fresh policy and no replay',
        resumedConfig?.threadId === priorSession && String(resumedConfig?.developerInstructions).includes('Updated role and persona') &&
        String(resumedConfig?.developerInstructions).includes('Preserve this local override.') &&
        codexCalls.slice(previousCalls).filter(c => c.method === 'turn/start').length === 1 &&
        resolveInstructions(db, fullId).status.state === 'synced');
      const asks = await launched('default');
      check(
        'workspace with prompts is still the sandbox, asking',
        asks.thread?.['sandbox'] === 'workspace-write' && asks.turn?.['approvalPolicy'] === 'on-request' && (asks.turn?.['sandboxPolicy'] as { type?: string } | undefined)?.type === 'workspaceWrite',
        JSON.stringify(asks.turn),
      );
      // A ChatGPT orchestrator hands work to helpers on a second ChatGPT model (Amendment 228).
      const orchJob = await send<{ agents?: Agent[]; detail?: string }>('POST', '/api/jobs', {
        ...codexJob, agents: [{ ...codexJob.agents[0], role: 'architect', autonomy: { ...DEFAULT_AUTONOMY }, helpers: 2, helperModel: 'gpt-mini' }],
      });
      const orchId = orchJob.body.agents?.[0]?.id ?? '~';
      check('Codex launches an orchestrator with helpers, on a second model for them', orchJob.status === 201 && getHelperModel(db, orchId) === 'gpt-mini', `${orchJob.status} ${orchJob.body.detail ?? ''}`);
      check('its tools include start_helper and list_helpers, beside the Actions ones', ['start_helper', 'list_helpers', ...ACTS].every((t) => toolsFor(sup.toolAccess(orchId)).some((x) => x.name === t)));
      const startedHelper = callTool(orchId, 'start_helper', { task: 'Write the README section.', name: 'docs' });
      const cxHelper = helpersOf(db, orchId)[0];
      check('a helper it starts runs on Codex, on the helpers\' model, not its own', !startedHelper.isError && cxHelper?.provider === 'codex' && cxHelper.model === 'gpt-mini', JSON.stringify([startedHelper.content[0]?.text, cxHelper?.provider, cxHelper?.model]));
      const unlisted = await send<{ detail?: string }>('POST', '/api/jobs', {
        ...codexJob, agents: [{ ...codexJob.agents[0], autonomy: { ...DEFAULT_AUTONOMY }, helpers: 1, helperModel: 'gpt-nope' }],
      });
      check('a helpers\' model Codex does not list is refused before anything starts', unlisted.status === 400 && /helpers' model/.test(unlisted.body.detail ?? ''), unlisted.body.detail);
      const noHelpers = await send<{ detail?: string }>('POST', '/api/jobs', {
        ...codexJob, agents: [{ ...codexJob.agents[0], autonomy: { ...DEFAULT_AUTONOMY }, helperModel: 'gpt-mini' }],
      });
      check('and one without helpers is refused: there is nothing to run on it', noHelpers.status === 400 && /helpers must be above 0/.test(noHelpers.body.detail ?? ''), noHelpers.body.detail);
      // Ends with its helper, on the fake: nothing here may reach a real Codex once it is put back.
      check(
        'the orchestrator waits for its helper and ends after it',
        await until(() => [orchId, cxHelper?.id ?? '~'].every((id) => ['done', 'failed'].includes(getAgent(db, id)?.status ?? ''))),
        JSON.stringify([getAgent(db, orchId)?.status, cxHelper && getAgent(db, cxHelper.id)?.status]),
      );

      autoCompleteCodex = false;
      const pipeline = {
        ...codexJob,
        agents: [
          { ...codexJob.agents[0], role: 'architect', autonomy: { ...DEFAULT_AUTONOMY, mode: 'plan' } },
          { ...codexJob.agents[0], role: 'developer', model: 'gpt-mini', dependsOnRoles: ['architect'] },
          { ...codexJob.agents[0], role: 'validator', autonomy: { ...DEFAULT_AUTONOMY, mode: 'plan' }, dependsOnRoles: ['developer'] },
        ],
      };
      const launchPipeline = async () => {
        const made = await send<{ agents?: Agent[]; detail?: string }>('POST', '/api/jobs', pipeline);
        check('Codex accepts the ordered pipeline', made.status === 201, made.body.detail);
        return made.body.agents ?? [];
      };
      const codexMcp = (id: string, method: string, params: Record<string, unknown> = {}) =>
        send<{ result?: { tools?: { name: string }[]; isError?: boolean } }>('POST', `/mcp/agents/${id}`, {
          jsonrpc: '2.0', id: 1, method, params,
        });
      const codexHandOff = async (id: string, summary: string) => {
        const result = (await codexMcp(id, 'tools/call', { name: 'hand_off', arguments: { summary } })).body.result;
        check('Codex hand_off saves the summary through MCP', !!result && !result.isError && getHandoff(db, id).summary === summary);
      };
      const turnsSince = (start: number) => codexCalls.slice(start).filter((call) => call.method === 'turn/start');
      const start = codexCalls.length;
      const [architect, developer, validator] = await launchPipeline();
      check('the Codex architect starts first, read-only, with its Conductor MCP endpoint enabled',
        await until(() => turnsSince(start).length === 1) &&
        (() => {
          const config = codexCalls[start]?.params.config as { mcp_servers?: { conductor?: { enabled: boolean; url: string } } } | undefined;
          const conductor = config?.mcp_servers?.conductor;
          return conductor?.enabled === true && conductor.url.endsWith(`/mcp/agents/${architect!.id}`);
        })() &&
        codexCalls[start]?.params.sandbox === 'read-only' && getAgent(db, developer!.id)?.status === 'queued');
      check('the Codex architect can list hand_off through its MCP endpoint',
        (await codexMcp(architect!.id, 'tools/list')).body.result?.tools?.some((tool) => tool.name === 'hand_off') === true);

      const plan = 'Plan: add a timeout to the queue.';
      await codexHandOff(architect!.id, plan);
      check('a handoff waits for the Codex turn to end', turnsSince(start).length === 1 && getAgent(db, developer!.id)?.status === 'queued');
      finishCodex?.('completed');
      check('the Codex developer receives the plan on its own model',
        await until(() => turnsSince(start).length === 2) &&
        turnsSince(start)[1]?.params.model === 'gpt-mini' && JSON.stringify(turnsSince(start)[1]?.params.input).includes(plan) &&
        getAgent(db, validator!.id)?.status === 'queued');

      const implementation = 'Changed: added the timeout in src/queue.ts.';
      await codexHandOff(developer!.id, implementation);
      finishCodex?.('completed');
      check('the Codex validator receives the implementation and has no hand_off',
        await until(() => turnsSince(start).length === 3) &&
        JSON.stringify(turnsSince(start)[2]?.params.input).includes(implementation) &&
        !(await codexMcp(validator!.id, 'tools/list')).body.result?.tools?.some((tool) => tool.name === 'hand_off'));
      finishCodex?.('completed');
      await until(() => getAgent(db, validator!.id)?.status === 'done');

      for (const status of ['failed', 'interrupted'] as const) {
        const before = codexCalls.length;
        const [upstream, downstream] = await launchPipeline();
        await until(() => turnsSince(before).length === 1);
        await codexHandOff(upstream!.id, plan);
        finishCodex?.(status);
        check(`a ${status} Codex turn cannot release dependents even after calling hand_off`,
          await until(() => getAgent(db, upstream!.id)?.status === 'failed') &&
          getAgent(db, downstream!.id)?.status === 'queued' && turnsSince(before).length === 1);
      }

      check('and Full access is no tool rule: rules are still refused with it', codexAutonomyProblem({ ...DEFAULT_AUTONOMY, mode: 'bypassPermissions' }) === null && codexAutonomyProblem({ ...DEFAULT_AUTONOMY, mode: 'bypassPermissions', allowedTools: ['Bash'] }) !== null);
    } finally {
      codexRuntime.client = realCodexClient;
    }
    check('the old import path still gives the Claude engine', typeof AgentRunner === 'function' && AgentRunner === ClaudeBackend);
    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);
    sdk.query = realQuery;
  }

  console.log('\n17l · the Copilot backend: copilot and openrouter (Amendment 76)');
  {
    // ── the tool-name map: one set of translate functions for both engines ──
    const claudeIn = { file_path: join(ROOT, 'a.ts'), old_string: 'x', new_string: 'y' };
    const same = normaliseTool('Edit', claudeIn);
    check('a Claude call passes through the map untouched — the same name, the same input object', same.tool === 'Edit' && same.input === claudeIn);
    check(
      "and Claude's labels, writes, edits and todos are what they were",
      toolLabel('Bash', { command: 'ls  -la' }) === 'Bash · ls -la' &&
        toolLabel('Read', { file_path: join(ROOT, 'README.md') }, ROOT) === 'Read README.md' &&
        isWriteTool('Write') && isWriteTool('Edit') && !isWriteTool('Read') &&
        fileEditFromTool('Edit', claudeIn, ROOT)?.added === 1 &&
        todoFromInput({ todos: [{ content: 'a', status: 'completed' }] })?.items[0]?.state === 'done',
    );
    check(
      "Copilot's names become Claude's: bash, view, edit, str_replace_editor, create, update_todo, ask_user, grep, glob, web_fetch, task",
      ['bash', 'view', 'edit', 'str_replace_editor', 'create', 'update_todo', 'ask_user', 'grep', 'glob', 'web_fetch', 'task']
        .map((t) => normaliseTool(t, {}).tool)
        .join() === 'Bash,Read,Edit,Edit,Write,TodoWrite,AskUserQuestion,Grep,Glob,WebFetch,Task',
    );
    check(
      'and so do their inputs: path, old_str/new_str, file_text',
      toolLabel('view', { path: join(ROOT, 'README.md') }, ROOT) === 'Read README.md' &&
        toolLabel('bash', { command: 'npm test' }) === 'Bash · npm test' &&
        isWriteTool('create') && isWriteTool('edit') && !isWriteTool('view') &&
        JSON.stringify(fileEditFromTool('edit', { path: join(ROOT, 'a.ts'), old_str: 'a', new_str: 'b\nc' }, ROOT)) ===
          JSON.stringify({ kind: 'file_edit', path: 'a.ts', added: 2, removed: 1, source: 'tool' }) &&
        fileEditFromTool('create', { path: join(ROOT, 'n.ts'), file_text: 'a\nb\nc\n' }, ROOT)?.added === 3 &&
        normaliseTool('str_replace_editor', { command: 'view', path: 'x' }).tool === 'Read' &&
        reversibility('bash', { command: 'rm -rf dist' }).value === false,
    );
    const todo = todoFromInput(normaliseTool('update_todo', { todos: '# plan\n- [x] read it\n- [~] fix it\n- [ ] test it\nnot an item' }).input);
    check("update_todo's markdown checklist is the todo panel's list", JSON.stringify(todo?.items) === JSON.stringify([
      { text: 'read it', state: 'done' }, { text: 'fix it', state: 'active' }, { text: 'test it', state: 'pending' },
    ]), JSON.stringify(todo));

    // ── rules, and the gate that applies them ──
    check(
      'a deny pattern finds its command anywhere in a shell line; an allow pattern must cover all of it',
      toolRuleFor(['Bash(git push:*)'], 'Bash', { command: 'cd x && FOO=1 git push origin main' }, 'deny') === 'Bash(git push:*)' &&
        toolRuleFor(['Bash(git push:*)'], 'Bash', { command: 'git pushy' }, 'deny') === null &&
        toolRuleFor(['Bash(npm test:*)'], 'Bash', { command: 'npm test 2>&1 | tee log' }, 'allow') === null &&
        toolRuleFor(['Bash(npm test:*)'], 'Bash', { command: 'npm test && rm -rf /' }, 'allow') === null &&
        toolRuleFor(['Bash(npm test:*)'], 'Bash', { command: 'npm test -- --watch' }, 'allow') === 'Bash(npm test:*)' &&
        toolRuleFor(['mcp__gh'], 'mcp__gh__create_pr', {}, 'deny') === 'mcp__gh',
    );
    const where = { worktreePath: ROOT };
    const gate = (mode: Agent['autonomy']['mode'], tool: string, input: Record<string, unknown>, extra: Partial<Agent['autonomy']> = {}) =>
      gateCall({ ...DEFAULT_AUTONOMY, mode, ...extra }, tool, input, where).kind;
    check(
      'a disallowed tool is refused in every mode, bypassPermissions included',
      (['default', 'acceptEdits', 'plan', 'dontAsk', 'bypassPermissions', 'auto'] as const).every(
        (m) => gate(m, 'Bash', { command: 'git push' }, { disallowedTools: ['Bash(git push:*)'] }) === 'deny' &&
          gate(m, 'Write', { file_path: 'x' }, { disallowedTools: ['Write'] }) === 'deny',
      ),
    );
    check(
      "and the modes mean what they mean for Claude: bypass runs, acceptEdits edits in its folders, plan only reads, dontAsk doesn't ask",
      gate('bypassPermissions', 'Bash', { command: 'rm -rf x' }) === 'allow' &&
        gate('default', 'Read', { file_path: join(ROOT, 'README.md') }) === 'allow' &&
        gate('default', 'Read', { file_path: '/etc/hosts' }) === 'ask' &&
        gate('acceptEdits', 'Edit', { file_path: join(ROOT, 'a.ts') }) === 'allow' &&
        gate('acceptEdits', 'Edit', { file_path: '/etc/hosts' }) === 'ask' &&
        gate('plan', 'Edit', { file_path: 'a.ts' }) === 'deny' &&
        gate('dontAsk', 'Bash', { command: 'ls' }) === 'deny' &&
        gate('default', 'Bash', { command: 'npm test' }, { allowedTools: ['Bash(npm test:*)'] }) === 'allow' &&
        gate('default', 'Bash', { command: 'ls' }) === 'ask',
    );
    {
      // A reading role's shell on an engine that applies no rules itself (Amendment 148).
      const reader = { allowedTools: ['Read', 'Glob', 'Grep', ...READ_ONLY_BASH], disallowedTools: ['WebFetch', 'WebSearch', 'Bash(git push:*)', ...WRITE_TOOLS, ...READ_ONLY_BASH_DENIED] };
      const runs = (command: string) => gate('default', 'Bash', { command }, reader);
      check(
        "a reading role's read-only commands run unasked, alone or piped together",
        ['git status --short', 'git diff --stat main...HEAD', 'git log --oneline -5 | head -3', 'git show HEAD:src/a.ts', 'git blame -L 1,20 src/a.ts',
          'grep -rn "x" src | wc -l', 'cat a.ts', 'tail -n 20 log.txt', 'ls -la', 'diff a.ts b.ts', 'stat a.ts', 'pwd', 'grep -rn x . 2>/dev/null', 'git diff 2>&1 | head'].every((c) => runs(c) === 'allow'),
        JSON.stringify(['git status --short', 'cat a.ts', 'pwd', 'grep -rn x . 2>/dev/null'].map((c) => [c, runs(c)])),
      );
      check(
        'anything else asks: a redirect into a file, a command not on the list, one that is part of a line',
        ['cat a.ts > b.ts', 'git diff >> out.patch', 'grep x a &> out', "sed -n '1w out' a.ts", 'find . -delete', 'rg --pre ./x y', 'sort -o out a',
          'git checkout main', 'git stash', 'make test', 'cd src && git diff', 'git status; rm -rf x', 'pwd -P', 'cat a | tee b'].every((c) => runs(c) === 'ask'),
        JSON.stringify(['cat a.ts > b.ts', 'cd src && git diff', 'pwd -P'].map((c) => [c, runs(c)])),
      );
      check(
        "and git's --output, wherever it is on the line, is refused",
        runs('git diff --output=x.patch') === 'deny' && runs('git diff --stat --output=x') === 'deny' && runs('git log -1 --output x') === 'deny' &&
          runs('git show HEAD --output=y') === 'deny' && runs('git log --oneline | head -1; git diff --output=z') === 'deny',
      );
      check(
        "a deny's * matches anywhere, an allow's only at the end: an allow-always saved as `rm *.o` stays exact",
        toolRuleFor(['Bash(git diff *--output*)'], 'Bash', { command: 'git diff --output=x' }, 'deny') !== null &&
          toolRuleFor(['Bash(git diff *--output*)'], 'Bash', { command: 'git diff --stat' }, 'deny') === null &&
          toolRuleFor(['Bash(rm *.o)'], 'Bash', { command: 'rm -rf / x.o' }, 'allow') === null &&
          toolRuleFor(['Bash(rm *.o)'], 'Bash', { command: 'rm *.o' }, 'allow') === 'Bash(rm *.o)',
      );
      check('a writing role without the shell pill still asks for every command', gate('default', 'Bash', { command: 'git status' }) === 'ask');
    }
    check('whole-tool disallows are kept from the model too, where the names map one to one', excludedFor(['Bash', 'Edit', 'Bash(git push:*)']).join() === 'bash,powershell,edit');
    check(
      'a permission request is named for the Claude call it is',
      JSON.stringify(askFromPermission({ kind: 'shell', fullCommandText: 'git status', intention: 'look' } as never)) === JSON.stringify({ tool: 'Bash', input: { command: 'git status', description: 'look' } }) &&
        askFromPermission({ kind: 'write', fileName: 'a.ts', diff: '' } as never, { tool: 'Edit', input: { file_path: 'a.ts', old_string: 'a', new_string: 'b' }, startedAt: 0 }).input['old_string'] === 'a' &&
        askFromPermission({ kind: 'write', fileName: 'n.ts', diff: '', newFileContents: 'x' } as never).tool === 'Write' &&
        askFromPermission({ kind: 'mcp', serverName: 'gh', toolName: 'pr', args: {} } as never).tool === 'mcp__gh__pr',
    );

    // ── the event translator, on recorded events ──
    let clock = 1_000;
    const tr = new CopilotEvents(ROOT, () => clock);
    const ev = (type: string, data: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      ({ id: 'e', parentId: null, timestamp: nowIso(), type, data, ...extra }) as unknown as SessionEvent;
    const said17 = tr.take(ev('assistant.message', { messageId: 'm1', content: 'Looking at it.' }));
    const started17 = tr.take(ev('tool.execution_start', { toolCallId: 'c1', toolName: 'bash', arguments: { command: 'npm test' } }));
    clock += 2_400;
    const ended17 = tr.take(ev('tool.execution_complete', { toolCallId: 'c1', success: true, result: { content: '6 passed' } }));
    tr.take(ev('tool.execution_start', { toolCallId: 'c2', toolName: 'create', arguments: { path: join(ROOT, 'n.ts'), file_text: 'a\nb\n' } }));
    const wrote17 = tr.take(ev('tool.execution_complete', { toolCallId: 'c2', success: true }));
    const planned17 = tr.take(ev('tool.execution_start', { toolCallId: 'c3', toolName: 'update_todo', arguments: { todos: '- [ ] one' } }));
    const used17 = tr.take(ev('assistant.usage', { model: 'gpt-5-mini', inputTokens: 120, outputTokens: 30, cacheReadTokens: 7 }));
    const sub17 = tr.take(ev('assistant.message', { messageId: 'm2', content: 'sub-agent words' }, { agentId: 'sub1' }));
    const subIdle17 = tr.take(ev('session.idle', {}, { agentId: 'sub1' }));
    const idle17 = tr.take(ev('session.idle', {}));
    check('assistant text is a text event', JSON.stringify(said17.payloads) === JSON.stringify([{ kind: 'text', text: 'Looking at it.' }]) && said17.replied === true);
    check(
      'a tool start is a tool_start in Claude words, and its end — which names no tool — is matched to it by toolCallId',
      started17.payloads[0]?.kind === 'tool_start' && started17.payloads[0].tool === 'Bash' && started17.payloads[0].label === 'Bash · npm test' &&
        ended17.payloads[0]?.kind === 'tool_end' && ended17.payloads[0].ok && ended17.payloads[0].summary === '6 passed · 2.4s',
      JSON.stringify([started17.payloads, ended17.payloads]),
    );
    check('a file written is a file_edit', wrote17.payloads.some((p) => p.kind === 'file_edit' && p.path === 'n.ts' && p.added === 2 && p.created === true));
    check('a plan is a todo', planned17.payloads.some((p) => p.kind === 'todo' && p.items[0]?.text === 'one'));
    check('usage is tokens, per call', JSON.stringify(used17.usage) === JSON.stringify({ inputTokens: 120, outputTokens: 30, cacheReadTokens: 7 }) && used17.payloads.length === 0);
    check("a sub-agent's words and idling are not this agent's turn", sub17.payloads.length === 0 && subIdle17.end === undefined && idle17.end?.kind === 'idle');
    check('a call still running is known as open', tr.open().join() === 'c3');

    // ── the backend, through the real supervisor, on the fake client ──
    const cpAgent = (id: string, a: Partial<Agent> = {}) => {
      job(`job_${id}`, null);
      fixture(id, `job_${id}`, { status: 'queued', autonomy: DEFAULT_AUTONOMY, model: 'gpt-5-mini', provider: 'copilot', ...a } as Partial<Agent>);
    };
    const sessionOf = async (id: string, nth = 1): Promise<FakeCopilotSession | undefined> => {
      await until(() => copilotSessions.filter((s) => s.id === id).length >= nth);
      return copilotSessions.filter((s) => s.id === id)[nth - 1];
    };
    const payloads = (id: string) => eventLog().forAgent(id).map((e) => e.payload);
    const shell = (command: string, toolCallId: string) => ({
      kind: 'shell', fullCommandText: command, intention: 'run it', toolCallId,
      commands: [], possiblePaths: [], possibleUrls: [], hasWriteFileRedirection: false, canOfferSessionApproval: true,
    });

    cpAgent('agt_cp1');
    sup.pump();
    const s1 = await sessionOf('agt_cp1');
    check(
      "a Copilot agent's session is made with the agent's own id, in its folder, with Conductor's permission callback",
      s1 !== undefined && !s1.resumed && s1.config.sessionId === 'agt_cp1' && s1.config.workingDirectory === ROOT &&
        typeof s1.config.onPermissionRequest === 'function' && s1.config.provider === undefined && s1.config.model === 'gpt-5-mini',
      JSON.stringify(s1?.config),
    );
    check('and it is sent the job prompt', s1?.prompts[0]?.prompt === 'the job_agt_cp1 prompt', JSON.stringify(s1?.prompts));
    check('and told, appended to the runtime\'s own, to put a message it drafts in a ```message block (Amendment 207)', JSON.stringify(s1?.config.systemMessage) === JSON.stringify({ mode: 'append', content: `${COMMAND_PREAMBLE}\n\n${MESSAGE_LINE}\n\n${TURN_OUTCOME_INSTRUCTIONS}` }), JSON.stringify(s1?.config.systemMessage));
    check('…which tells it, as Claude is told, where its replies are shown and not to pbcopy unasked (Amendment 217)', typeof s1?.config.systemMessage?.content === 'string' && s1.config.systemMessage.content.includes(SHOWN_LINE) && /no copy button/.test(s1.config.systemMessage.content));
    check('the session id stored is the one we chose', getAgent(db, 'agt_cp1')?.sdkSessionId === 'agt_cp1');
    s1?.emit('assistant.message', { messageId: 'm1', content: 'On it.' });
    s1?.emit('tool.execution_start', { toolCallId: 't1', toolName: 'view', arguments: { path: join(ROOT, 'README.md') } });
    s1?.emit('tool.execution_complete', { toolCallId: 't1', success: true, result: { content: '# verify' } });
    s1?.emit('assistant.usage', { model: 'gpt-5-mini', inputTokens: 100, outputTokens: 20 });
    s1?.emit('assistant.usage', { model: 'gpt-5-mini', inputTokens: 50, outputTokens: 5 });
    s1?.emit('session.idle', {});
    await until(() => getAgent(db, 'agt_cp1')?.status === 'done');
    const p1 = payloads('agt_cp1');
    check('a normal turn ends done', getAgent(db, 'agt_cp1')?.status === 'done', getAgent(db, 'agt_cp1')?.status);
    check(
      'and its transcript is the same events a Claude agent writes',
      p1.some((p) => p.kind === 'user_text') && p1.some((p) => p.kind === 'text' && p.text === 'On it.') &&
        p1.some((p) => p.kind === 'tool_start' && p.tool === 'Read' && p.label === 'Read README.md') &&
        p1.some((p) => p.kind === 'tool_end' && p.ok),
      JSON.stringify(p1.map((p) => p.kind)),
    );
    const a1 = getAgent(db, 'agt_cp1');
    check('tokens are counted as they arrive; no dollars are invented', a1?.inputTokens === 150 && a1.outputTokens === 25 && a1.costUsd === 0, JSON.stringify(a1));
    check('the session is let go at the end of the run', s1?.disconnected === true);

    // A resume: a message to a finished agent, with a bogus foreign id on its row.
    db.prepare('UPDATE agents SET sdk_session_id = ? WHERE id = ?').run('sess_claude_from_elsewhere', 'agt_cp1');
    const resumes0 = fakeCopilot.resumes.length;
    const msg = await send<{ delivery: string }>('POST', '/api/agents/agt_cp1/message', { text: 'and the docs' });
    const s1b = await sessionOf('agt_cp1', 2);
    check(
      'a message to a finished agent resumes its own session — by the agent id, never an id another engine stored',
      msg.body.delivery === 'resumed' && s1b?.resumed === true && fakeCopilot.resumes.slice(resumes0).join() === 'agt_cp1',
      JSON.stringify(fakeCopilot.resumes),
    );
    check('and the resume is told the message line too, as the first run was (Amendment 207)', JSON.stringify(s1b?.config.systemMessage) === JSON.stringify({ mode: 'append', content: `${COMMAND_PREAMBLE}\n\n${MESSAGE_LINE}\n\n${TURN_OUTCOME_INSTRUCTIONS}` }), JSON.stringify(s1b?.config.systemMessage));
    check(
      'and the resume is given its callbacks and folder again',
      typeof s1b?.config.onPermissionRequest === 'function' && s1b?.config.workingDirectory === ROOT && (s1b?.config as { continuePendingWork?: boolean }).continuePendingWork === false,
    );
    check('the message is what it is sent', s1b?.prompts[0]?.prompt === 'and the docs');
    s1b?.emit('assistant.usage', { model: 'gpt-5-mini', inputTokens: 10, outputTokens: 1 });
    s1b?.emit('session.idle', {});
    await until(() => getAgent(db, 'agt_cp1')?.status === 'done');
    check('its tokens are a lifetime total across runs', getAgent(db, 'agt_cp1')?.inputTokens === 160);

    // A permission held, then approved; another denied.
    cpAgent('agt_cp2');
    sup.pump();
    const s2 = await sessionOf('agt_cp2');
    const asked = s2!.ask(shell('npm install', 'tc1'));
    await until(() => openRequestsForAgent(db, 'agt_cp2').length === 1);
    const r2 = openRequestsForAgent(db, 'agt_cp2')[0];
    check('a call that needs you becomes a request, in Claude words', r2?.toolName === 'Bash' && r2.label === 'Bash · npm install' && r2.toolUseId === 'tc1' && r2.reversible?.value === true, JSON.stringify(r2));
    await settle(150);
    check(
      'and is held, not parked, though no browser is watching: without defer, parking would only end the run',
      openRequestsForAgent(db, 'agt_cp2')[0]?.blockMode === 'held' && getAgent(db, 'agt_cp2')?.status === 'blocked',
    );
    await send('POST', `/api/requests/${r2!.id}/decide`, { decision: { type: 'allow_once' } });
    check('approving it lets the call run', JSON.stringify(await asked) === JSON.stringify({ kind: 'approve-once' }));
    check('and the agent is working again', getAgent(db, 'agt_cp2')?.status === 'working');
    const asked2 = s2!.ask(shell('curl example.com', 'tc2'));
    await until(() => openRequestsForAgent(db, 'agt_cp2').length === 1);
    await send('POST', `/api/requests/${openRequestsForAgent(db, 'agt_cp2')[0]!.id}/decide`, { decision: { type: 'deny', message: 'no network' } });
    check('denying it refuses the call, with what you said', JSON.stringify(await asked2) === JSON.stringify({ kind: 'reject', feedback: 'no network' }));

    // Interrupted while it waits: parked, and answering resumes the session.
    const asked3 = s2!.ask(shell('npm publish', 'tc3'));
    void asked3;
    await until(() => openRequestsForAgent(db, 'agt_cp2').length === 1);
    s2?.emit('tool.execution_start', { toolCallId: 'tc9', toolName: 'bash', arguments: { command: 'sleep 100' } });
    await send('POST', '/api/agents/agt_cp2/interrupt');
    await until(() => getAgent(db, 'agt_cp2')?.blockMode === 'parked');
    const parked = openRequestsForAgent(db, 'agt_cp2')[0];
    check('an interrupt aborts the turn', (s2?.aborts ?? 0) >= 1);
    check(
      'and a question it was waiting on is parked, as it is for Claude',
      parked?.blockMode === 'parked' && getAgent(db, 'agt_cp2')?.status === 'blocked',
      JSON.stringify([parked?.blockMode, getAgent(db, 'agt_cp2')?.status]),
    );
    check('a call it cut short says so', payloads('agt_cp2').some((p) => p.kind === 'tool_end' && p.toolUseId === 'tc9' && p.summary === CUT_SHORT));
    await send('POST', `/api/requests/${parked!.id}/decide`, { decision: { type: 'allow_once' } });
    const s2b = await sessionOf('agt_cp2', 2);
    check('answering it resumes the same session', s2b?.resumed === true && s2b.id === 'agt_cp2');
    check('told what was decided', /Your Bash call was approved/.test(s2b?.prompts[0]?.prompt ?? ''), s2b?.prompts[0]?.prompt);
    check('and the call made again is let through on that answer, without asking twice', JSON.stringify(await s2b!.ask(shell('npm publish', 'tc4'))) === JSON.stringify({ kind: 'approve-once' }) && openRequestsForAgent(db, 'agt_cp2').length === 0);
    s2b?.emit('session.idle', {});
    await until(() => getAgent(db, 'agt_cp2')?.status === 'done');

    // The safety net: a disallowed tool, under the loosest mode there is.
    cpAgent('agt_cp3', { autonomy: { ...DEFAULT_AUTONOMY, mode: 'bypassPermissions', disallowedTools: ['Bash(git push:*)', 'WebFetch'] } });
    sup.pump();
    const s3 = await sessionOf('agt_cp3');
    const pushed = await s3!.ask(shell('git add . && git push origin main', 'tp1'));
    check(
      'a disallowed call is refused under bypassPermissions — Conductor refuses it, since this SDK would not',
      pushed.kind === 'reject' && /Bash\(git push:\*\)/.test((pushed as { feedback?: string }).feedback ?? '') && openRequestsForAgent(db, 'agt_cp3').length === 0,
      JSON.stringify(pushed),
    );
    check('and says so in its transcript', payloads('agt_cp3').some((p) => p.kind === 'resolved' && p.decision.type === 'deny' && p.decision.by === 'rule'));
    check('anything else runs, as bypass means', (await s3!.ask(shell('git status', 'tp2'))).kind === 'approve-once');
    check('a disallowed whole tool is also kept from the model', (s3?.config.excludedTools as string[] | undefined)?.includes('web_fetch') === true, JSON.stringify(s3?.config.excludedTools));
    s3?.emit('session.idle', {});
    await until(() => getAgent(db, 'agt_cp3')?.status === 'done');

    // A failed run reaches Needs you, as a Claude failure does.
    cpAgent('agt_cp4');
    sup.pump();
    const s4 = await sessionOf('agt_cp4');
    s4?.emit('session.error', { errorType: 'model', message: 'model gpt-9 is not available\nstack…' });
    await until(() => getAgent(db, 'agt_cp4')?.status === 'failed');
    const failed4 = alerts().list().find((a) => a.kind === 'failed' && a.agentIds.includes('agt_cp4'));
    check('a session error fails the run, with why', getAgent(db, 'agt_cp4')?.status === 'failed' && failed4?.detail === 'model gpt-9 is not available', JSON.stringify(failed4));

    // A token cap (Amendment 77) passed mid-run stops nothing (Amendment 180): it only warns.
    cpAgent('agt_cp5', { costUsd: 0.5, autonomy: { ...DEFAULT_AUTONOMY, budgetTokens: 1_000_000 } });
    sup.pump();
    const s5 = await sessionOf('agt_cp5');
    // The budget lowered under what it has spent: the next model call takes it past the old
    // ceiling, ten tokens against a budget of five, and on to a hundred times it.
    setAgentAutonomy(db, 'agt_cp5', { ...DEFAULT_AUTONOMY, budgetTokens: 5 });
    s5?.emit('assistant.usage', { model: 'gpt-5-mini', inputTokens: 5, outputTokens: 5 });
    s5?.emit('assistant.usage', { model: 'gpt-5-mini', inputTokens: 250, outputTokens: 250 });
    await settle(100);
    check(
      'past twice its token cap after a model call: still working, never aborted, over and only over',
      getAgent(db, 'agt_cp5')?.status === 'working' && (s5?.aborts ?? 0) === 0 && getAgent(db, 'agt_cp5')?.costUsd === 0.5 && budgetState(getAgent(db, 'agt_cp5')!) === 'over' &&
        !payloads('agt_cp5').some((p) => p.kind === 'status' && p.status === 'paused'),
      `${getAgent(db, 'agt_cp5')?.status} ${JSON.stringify(payloads('agt_cp5').filter((p) => p.kind === 'status'))}`,
    );
    s5?.emit('session.idle', {});
    await until(() => getAgent(db, 'agt_cp5')?.status === 'done');
    check('and its run ends as any other does: done', getAgent(db, 'agt_cp5')?.status === 'done');

    // An orchestrator's helper tools, in-process.
    cpAgent('agt_cp6', { helperCap: 2 } as Partial<Agent>);
    sup.pump();
    const s6 = await sessionOf('agt_cp6');
    const tools6 = (s6?.config.tools ?? []) as { name: string; skipPermission?: boolean; handler?: (a: unknown, i: unknown) => unknown }[];
    check('an orchestrator is given start_helper and list_helpers, needing no permission', own(tools6.map((t) => t.name)) === 'start_helper,list_helpers' && tools6.every((t) => t.skipPermission === true));
    const firstList = await tools6[1]?.handler?.({}, {});
    check('served by the same code as Claude\'s, with fleet slots even before a helper starts',
      typeof firstList === 'string' && firstList.includes('Fleet slots now:') && firstList.includes('No helpers started yet.'));
    // ask_user comes to its own callback, and is a question in Needs you.
    const question = s6!.config.onUserInputRequest!({ question: 'Which database?', choices: ['sqlite', 'postgres'] }, { sessionId: 'agt_cp6' });
    await until(() => openRequestsForAgent(db, 'agt_cp6').length === 1);
    const q6 = openRequestsForAgent(db, 'agt_cp6')[0];
    check('ask_user is a question, with its choices', q6?.kind === 'question' && q6.questions?.[0]?.options.map((o) => o.label).join() === 'sqlite,postgres', JSON.stringify(q6?.questions));
    await send('POST', `/api/requests/${q6!.id}/decide`, { decision: { type: 'answer', answers: { 'Which database?': 'postgres' } } });
    check('and your answer is its answer', JSON.stringify(await question) === JSON.stringify({ answer: 'postgres', wasFreeform: false }));
    s6?.emit('session.idle', {});
    await until(() => getAgent(db, 'agt_cp6')?.status === 'done');

    // hand_off, in-process, for an agent others wait for (Amendment 104).
    job('job_cp_hand', null);
    fixture('agt_cp_lead', 'job_cp_hand', { status: 'queued', autonomy: DEFAULT_AUTONOMY, model: 'gpt-5-mini', provider: 'copilot', systemPrompt: '  Lead the hand-off.  ' } as Partial<Agent>);
    fixture('agt_cp_next', 'job_cp_hand', { status: 'queued', dependsOn: ['agt_cp_lead'], autonomy: DEFAULT_AUTONOMY, model: 'gpt-5-mini', provider: 'copilot' } as Partial<Agent>);
    sup.pump();
    const sLead = await sessionOf('agt_cp_lead');
    type InProcessTool = { name: string; skipPermission?: boolean; handler?: (a: unknown, i: unknown) => unknown };
    const leadTools = (sLead?.config.tools ?? []) as InProcessTool[];
    check('a Copilot agent with a persona is told its persona, then the message line (Amendment 207)', JSON.stringify(sLead?.config.systemMessage) === JSON.stringify({ mode: 'append', content: `${COMMAND_PREAMBLE}\n\n  Lead the hand-off.\n\n${MESSAGE_LINE}\n\n${TURN_OUTCOME_INSTRUCTIONS}` }), JSON.stringify(sLead?.config.systemMessage));
    check('a Copilot agent others wait for is given hand_off, needing no permission (Amendment 104)', own(leadTools.map((t) => t.name)) === 'hand_off' && leadTools.every((t) => t.skipPermission === true), JSON.stringify(leadTools.map((t) => t.name)));
    const refusedBlank = (await leadTools[0]?.handler?.({ summary: '  ' }, {})) as { resultType?: string; error?: string } | undefined;
    check('a blank summary is a failure the model reads, not a hand-off', refusedBlank?.resultType === 'failure' && /needs a summary/.test(refusedBlank.error ?? '') && getHandoff(db, 'agt_cp_lead').summary === null, JSON.stringify(refusedBlank));
    sLead?.emit('session.idle', {});
    await until(() => getAgent(db, 'agt_cp_lead')?.status === 'done');
    await settle(150);
    check(
      'its turn ends without hand_off: held, and the next agent has not started',
      getHandoff(db, 'agt_cp_lead').held && !copilotSessions.some((x) => x.id === 'agt_cp_next') && getAgent(db, 'agt_cp_next')?.status === 'queued' &&
        alerts().list().some((a) => a.kind === 'handoff_held' && a.agentIds[0] === 'agt_cp_lead'),
    );
    await send('POST', '/api/agents/agt_cp_lead/message', { text: 'say what you did' });
    const sLead2 = await sessionOf('agt_cp_lead', 2);
    const leadTools2 = (sLead2?.config.tools ?? []) as InProcessTool[];
    check('the resume is given the tool again', sLead2?.resumed === true && own(leadTools2.map((t) => t.name)) === 'hand_off');
    const handed = await leadTools2[0]?.handler?.({ summary: 'The lead is done: see notes.md.' }, {});
    check('hand_off through the in-process tool is the same call Claude makes over the endpoint', typeof handed === 'string' && /^Handed off\./.test(handed) && getHandoff(db, 'agt_cp_lead').summary === 'The lead is done: see notes.md.', String(handed));
    sLead2?.emit('session.idle', {});
    await until(() => getAgent(db, 'agt_cp_lead')?.status === 'done');
    const sNext = await sessionOf('agt_cp_next');
    check('then its turn ends, and the next agent starts with the summary', /Its summary of its work:\nThe lead is done: see notes\.md\./.test(sNext?.prompts[0]?.prompt ?? '') && !getHandoff(db, 'agt_cp_lead').held, sNext?.prompts[0]?.prompt);
    check('the last agent in the chain is given only the Actions tools, and cannot hand off', own((sNext?.config.tools ?? []).map((t: { name: string }) => t.name)) === '' && callTool('agt_cp_next', 'hand_off', { summary: 'x' }).isError === true);
    sNext?.emit('session.idle', {});
    await until(() => getAgent(db, 'agt_cp_next')?.status === 'done');
    check('and it finishes done, as it did', getAgent(db, 'agt_cp_next')?.status === 'done' && !getHandoff(db, 'agt_cp_next').held);

    // A restart finds a request held by an engine that can't defer: expired, not left hanging.
    for (const [id, provider] of [['agt_cp_orphan', 'copilot'], ['agt_claude_orphan', 'claude']] as const) {
      job(`job_${id}`, null);
      fixture(id, `job_${id}`, { status: 'blocked', blockMode: 'held', sdkSessionId: id, provider } as Partial<Agent>);
      insertRequest(db, {
        id: `req_${id}`, agentId: id, jobId: `job_${id}`, projectId: pid, kind: 'permission', blockMode: 'held',
        toolName: 'Bash', toolUseId: `tu_${id}`, input: { command: 'make' }, label: 'Bash · make', createdAt: nowIso(),
      });
    }
    arbiter().recoverOrphans();
    const orphan = row<{ decision: string | null; resolved_at: string | null }>(db.prepare('SELECT decision, resolved_at FROM requests WHERE id = ?').get('req_agt_cp_orphan'));
    const said = JSON.parse(orphan?.decision ?? '{}') as { type?: string; note?: string };
    check(
      "after a restart, a Copilot agent's held request is expired, saying why",
      orphan?.resolved_at !== null && said.type === 'expired' && /restarted/.test(said.note ?? '') &&
        payloads('agt_cp_orphan').some((p) => p.kind === 'resolved' && p.decision.type === 'expired'),
      JSON.stringify(orphan),
    );
    check("and the agent is put back to working, so the restart's reconcile resumes it to ask again", getAgent(db, 'agt_cp_orphan')?.status === 'working');
    check(
      "a Claude agent's is parked, as it always was",
      openRequestsForAgent(db, 'agt_claude_orphan')[0]?.blockMode === 'parked' && getAgent(db, 'agt_claude_orphan')?.blockMode === 'parked',
    );
    for (const id of ['agt_cp_orphan', 'agt_claude_orphan']) {
      arbiter().cancelForAgent(id, 'verify');
      setAgentStatus(db, id, 'done');
    }

    // ── the OpenRouter key, and the refusals spawn checks ──
    const spec = { role: 'builder', model: 'anthropic/claude-sonnet-4.5', autonomy: DEFAULT_AUTONOMY, provider: 'openrouter' };
    const noKey = await send<{ detail?: string }>('POST', '/api/jobs', { projectId: pid, prompt: 'p76', isolation: 'in_place', agents: [spec] });
    check('openrouter with no key → 400 at spawn, saying where the key goes', noKey.status === 400 && /OPENROUTER_API_KEY or add the key in Settings/.test(noKey.body.detail ?? ''), JSON.stringify(noKey.body));
    check('the key is unset to begin with', JSON.stringify((await get('/api/providers/openrouter/key')).body) === JSON.stringify({ set: false, source: null }));
    const KEY = 'sk-or-v1-verify-0123456789abcdef';
    const put = await send<{ set: boolean; source: string }>('PUT', '/api/providers/openrouter/key', { key: KEY });
    check('PUT keeps it, and answers only whether it is set', put.status === 200 && JSON.stringify(put.body) === JSON.stringify({ set: true, source: 'settings' }));
    const bad = await fetch(`${BASE}/api/providers/openrouter/key`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: `${KEY} two` }) });
    const badText = await bad.text();
    check('a key that cannot be one → 400, without repeating it', bad.status === 400 && !badText.includes(KEY), badText);
    check('openrouter can launch now', providerRefusal('openrouter') === null);
    const made = await send<{ agents?: Agent[] }>('POST', '/api/jobs', { projectId: pid, prompt: 'p76', isolation: 'in_place', agents: [spec] });
    const orId = made.body.agents?.[0]?.id ?? '';
    const sOr = await sessionOf(orId);
    check(
      "an OpenRouter agent's session is BYOK, at OpenRouter, with the key and the model it was given",
      made.status === 201 && sOr?.config.provider?.baseUrl === 'https://openrouter.ai/api/v1' && sOr.config.provider.apiKey === KEY &&
        sOr.config.provider.type === 'openai' && sOr.config.model === 'anthropic/claude-sonnet-4.5',
      JSON.stringify({ status: made.status, provider: sOr?.config.provider?.baseUrl }),
    );
    // The question tool, too: OpenRouter runs on the Copilot backend, whose one config
    // gives it `onUserInputRequest`, so ask_user reaches Needs you as for Copilot (Amendment 100).
    const orAsk = sOr!.config.onUserInputRequest!({ question: 'Which database?', choices: ['sqlite', 'postgres'] }, { sessionId: orId });
    await until(() => openRequestsForAgent(db, orId).length === 1);
    const qOr = openRequestsForAgent(db, orId)[0];
    check('an OpenRouter agent is given the question tool: ask_user is a question in Needs you (Amendment 100)', qOr?.kind === 'question' && qOr.questions?.[0]?.options.map((o) => o.label).join() === 'sqlite,postgres', JSON.stringify(qOr?.questions));
    await send('POST', `/api/requests/${qOr!.id}/decide`, { decision: { type: 'answer', answers: { 'Which database?': 'sqlite' } } });
    check('and your answer is its answer (Amendment 100)', JSON.stringify(await orAsk) === JSON.stringify({ answer: 'sqlite', wasFreeform: false }));
    sOr?.emit('session.idle', {});
    await until(() => getAgent(db, orId)?.status === 'done');
    // hand_off reaches OpenRouter agents the same way (Amendment 104): one backend, two ways in.
    const orStack = await send<{ agents?: Agent[] }>('POST', '/api/jobs', {
      projectId: pid, prompt: 'p104', isolation: 'in_place',
      agents: [{ ...spec, role: 'planner' }, { ...spec, role: 'worker', dependsOnRoles: ['planner'] }],
    });
    const [orPlan, orWork] = orStack.body.agents ?? [];
    const sPlan = await sessionOf(orPlan?.id ?? '');
    const planTools = (sPlan?.config.tools ?? []) as { name: string; skipPermission?: boolean; handler?: (a: unknown, i: unknown) => unknown }[];
    check('an OpenRouter agent others wait for is given hand_off', orStack.status === 201 && sPlan?.config.provider?.baseUrl === 'https://openrouter.ai/api/v1' && own(planTools.map((t) => t.name)) === 'hand_off' && planTools[0]?.skipPermission === true, JSON.stringify({ status: orStack.status, tools: planTools.map((t) => t.name) }));
    const orHanded = await planTools[0]?.handler?.({ summary: 'Plan: three steps, in plan.md.' }, {});
    check('and the call is taken', typeof orHanded === 'string' && /^Handed off\. worker will start/.test(orHanded), String(orHanded));
    sPlan?.emit('session.idle', {});
    await until(() => getAgent(db, orPlan?.id ?? '')?.status === 'done');
    const sWork = await sessionOf(orWork?.id ?? '');
    check('the worker starts with the planner’s summary', /Its summary of its work:\nPlan: three steps, in plan\.md\./.test(sWork?.prompts[0]?.prompt ?? '') && own((sWork?.config.tools ?? []).map((t: { name: string }) => t.name)) === '', sWork?.prompts[0]?.prompt);
    sWork?.emit('session.idle', {});
    await until(() => getAgent(db, orWork?.id ?? '')?.status === 'done');
    const everywhere = [
      JSON.stringify((await get('/api/settings')).body),
      JSON.stringify((await get('/api/snapshot')).body),
      JSON.stringify((await get('/api/providers')).body),
      JSON.stringify((await get('/api/providers/openrouter/key')).body),
      JSON.stringify(eventLog().forAgent(orId)),
      JSON.stringify(db.prepare('SELECT * FROM agents').all()),
      JSON.stringify(db.prepare('SELECT * FROM agent_runs').all()),
    ];
    check('the key is in no response, setting, event or row', everywhere.every((t) => !t.includes(KEY)));
    process.env['OPENROUTER_API_KEY'] = 'sk-or-v1-from-the-environment';
    check('OPENROUTER_API_KEY wins, and says so', JSON.stringify((await get('/api/providers/openrouter/key')).body) === JSON.stringify({ set: true, source: 'env' }));
    delete process.env['OPENROUTER_API_KEY'];
    const cleared = await send('PUT', '/api/providers/openrouter/key', { key: null });
    check('{ key: null } forgets it', JSON.stringify(cleared.body) === JSON.stringify({ set: false, source: null }) && providerRefusal('openrouter') !== null);

    // ── the Copilot login, and the model lists ──
    copilotSdk.credentialPresent = () => false;
    const asksBefore = fakeCopilot.authAsks;
    const none = await get<{ authenticated: boolean; note?: string }>('/api/providers/copilot/login');
    check(
      'with no GitHub credential anywhere, the runtime is not asked — opening Spawn or Settings starts nothing',
      none.body.authenticated === false && none.body.note === 'no GitHub credential found' && fakeCopilot.authAsks === asksBefore,
      JSON.stringify(none.body),
    );
    copilotSdk.credentialPresent = () => true;
    const out = await get<{ authenticated: boolean; login: string | null; note?: string }>('/api/providers/copilot/login');
    check('no Copilot login is said plainly', out.body.authenticated === false && out.body.login === null && out.body.note === 'no login in verify', JSON.stringify(out.body));
    check('and spawning on copilot is refused, saying how to sign in', /not logged in to GitHub Copilot/.test(providerRefusal('copilot') ?? ''), providerRefusal('copilot') ?? 'null');
    fakeCopilot.authFails = true;
    const broke = await get<{ authenticated: boolean; note?: string }>('/api/providers/copilot/login');
    check('a runtime that cannot say fails soft, with a note', broke.status === 200 && broke.body.authenticated === false && /could not ask the Copilot runtime: runtime not found/.test(broke.body.note ?? ''), JSON.stringify(broke.body));
    fakeCopilot.authFails = false;
    fakeCopilot.auth = { isAuthenticated: true, login: 'octocat' };
    const inn = await get<{ authenticated: boolean; login: string | null }>('/api/providers/copilot/login');
    check('signed in, it says who', inn.body.authenticated === true && inn.body.login === 'octocat');
    check('and copilot can launch', providerRefusal('copilot') === null);
    check(
      "copilot's models are the SDK's list",
      JSON.stringify(await backendFor('copilot')!.listModels()) === JSON.stringify([{ id: 'gpt-5-mini', displayName: 'GPT-5 mini', efforts: ['low', 'high'] }]),
    );
    let asks = 0;
    copilotSdk.fetchOpenRouterModels = async () => {
      asks += 1;
      return { data: [{ id: 'anthropic/claude-sonnet-4.5', name: 'Claude Sonnet 4.5' }, { name: 'no id' }] };
    };
    const orModels = await backendFor('openrouter')!.listModels();
    await backendFor('openrouter')!.listModels();
    check("openrouter's are its public list, asked once and cached", JSON.stringify(orModels) === JSON.stringify([{ id: 'anthropic/claude-sonnet-4.5', displayName: 'Claude Sonnet 4.5' }]) && asks === 1);
    copilotSdk.fetchOpenRouterModels = () => Promise.reject(new Error('verify asked OpenRouter'));
    const caps = (await get<{ providers: ProviderInfo[] }>('/api/providers')).body.providers.find((p) => p.id === 'copilot')?.capabilities;
    check('its capabilities are the findings: no defer, no dollars, no plan mode yet', JSON.stringify(caps) === JSON.stringify({ defer: false, resume: true, costUsd: false, effort: true, planMode: false, helperTools: true }));
    check('one client per provider, started once each', fakeCopilot.clients === 2 && fakeCopilot.starts === 2, JSON.stringify(fakeCopilot));
    await until(() => sup.slots.used === 0);

    // ── an effort the model doesn't list is not sent (Amendment 190) ──
    const keptList = fakeCopilot.models;
    fakeCopilot.models = [...keptList, { id: 'gpt-5-nano', name: 'GPT-5 nano', supportedReasoningEfforts: ['medium'] }];
    const effortNotes = (id: string) =>
      payloads(id).filter((p): p is UserTextPayload => p.kind === 'user_text' && p.synthetic === true && /^effort /.test(p.text));
    cpAgent('agt_cp_max', { autonomy: { ...DEFAULT_AUTONOMY, effort: 'max' } });
    sup.pump();
    const sMax = await sessionOf('agt_cp_max');
    check("an effort the model's list doesn't name is not sent: the session is made without one", sMax !== undefined && sMax.config.reasoningEffort === undefined && sMax.config.model === 'gpt-5-mini', JSON.stringify(sMax?.config.reasoningEffort));
    check(
      'and the transcript says so, in one line',
      effortNotes('agt_cp_max').length === 1 && effortNotes('agt_cp_max')[0]!.text === 'effort max not sent: gpt-5-mini takes low, high, so it runs at its default',
      JSON.stringify(effortNotes('agt_cp_max')),
    );
    check('and the agent keeps the effort it was given, for a model that takes it', getAgent(db, 'agt_cp_max')?.autonomy.effort === 'max');
    sMax?.emit('session.idle', {});
    await until(() => getAgent(db, 'agt_cp_max')?.status === 'done');
    cpAgent('agt_cp_low', { autonomy: { ...DEFAULT_AUTONOMY, effort: 'low' } });
    cpAgent('agt_cp_any', { model: 'gpt-unlisted', autonomy: { ...DEFAULT_AUTONOMY, effort: 'xhigh' } });
    sup.pump();
    const sLow = await sessionOf('agt_cp_low');
    const sAny = await sessionOf('agt_cp_any');
    check('one it names is sent, with nothing said', sLow?.config.reasoningEffort === 'low' && effortNotes('agt_cp_low').length === 0, JSON.stringify(sLow?.config.reasoningEffort));
    check("and a model whose list names none is sent the effort as it is", sAny?.config.reasoningEffort === 'xhigh' && effortNotes('agt_cp_any').length === 0, JSON.stringify(sAny?.config.reasoningEffort));
    await until(() => getAgent(db, 'agt_cp_low')?.status === 'working');
    const toNano = await send<{ appliesTo?: string }>('POST', '/api/agents/agt_cp_low/model', { model: 'gpt-5-nano' });
    check(
      'a live switch to a model that does not take the effort goes without it, and says so',
      toNano.body.appliesTo === 'now' && sLow?.models.at(-1) === 'gpt-5-nano' && sLow.efforts.at(-1) === undefined &&
        effortNotes('agt_cp_low').map((p) => p.text).join() === 'effort low not sent: gpt-5-nano takes medium, so it runs at its default',
      JSON.stringify([toNano.body, sLow?.models, sLow?.efforts, effortNotes('agt_cp_low')]),
    );
    sLow?.emit('session.idle', {});
    sAny?.emit('session.idle', {});
    await until(() => sup.slots.used === 0);
    fakeCopilot.models = keptList;
    // The switch read Copilot's list, gpt-5-nano and all, into the served cache; 17m's launches on gpt-5 need it gone.
    forgetProviderModels();
  }

  console.log('\n17m · an engine that reports no dollars is capped in tokens (Amendment 77)');
  /*
   * A fake engine on `copilot` with `costUsd: false`, the way step 4's will be: each run
   * reports tokens and $0. Nothing ends it for its budget (Amendment 180): the real one used
   * to stop a run at twice its token cap, and doesn't.
   */
  const tokenRuns: { agentId: string; resume: string | null; end: (o: { input: number; output: number }) => void }[] = [];
  const fakeEngine = (provider: 'copilot' | 'openrouter', listModels: () => Promise<{ id: string; displayName: string; efforts?: string[] }[]>) => ({
    provider,
    capabilities: { defer: false, resume: true, costUsd: false, effort: true, planMode: false, helperTools: true },
    listModels,
    unavailable: () => null,
    create: (d: Db, scope: { agentId: string }) => {
      let live = false;
      return {
        agentId: scope.agentId,
        get isLive() { return live; },
        get sessionId() { return getAgent(d, scope.agentId)?.sdkSessionId ?? null; },
        run: (opts: { resume?: string | null }) =>
          new Promise<{ sessionId: string; terminalReason: string; deferredTool: null; isError: boolean; errorDetail: null; costUsd: number }>((resolve) => {
            live = true;
            tokenRuns.push({
              agentId: scope.agentId,
              resume: opts.resume ?? null,
              end: ({ input, output }) => {
                live = false;
                callTool(scope.agentId, 'turn_outcome', { status: 'complete' });
                const sid = `${provider}_sess_${scope.agentId}`;
                setAgentSession(d, scope.agentId, sid);
                // The real backend adds each call's tokens to the agent's day as they arrive (Amendment 129);
                // this one reports lifetime totals at the end, so the day grows by the difference.
                const had = getAgent(d, scope.agentId);
                setAgentUsage(d, scope.agentId, { costUsd: 0, inputTokens: input, outputTokens: output });
                addSpendToday(d, scope.agentId, { tokens: input + output - ((had?.inputTokens ?? 0) + (had?.outputTokens ?? 0)) });
                resolve({ sessionId: sid, terminalReason: 'completed', deferredTool: null, isError: false, errorDetail: null, costUsd: 0 });
              },
            });
          }),
        send: () => false,
        setModel: async () => false,
        interrupt: async () => { live = false; },
        stop: async () => { live = false; },
      };
    },
  });
  const enginesBefore = { copilot: backendFor('copilot'), openrouter: backendFor('openrouter') };
  {
    registerBackend(fakeEngine('copilot', async () => []));

    const shown = [tokens(950), tokens(12_550), tokens(412_999), tokens(500_000), tokens(1_250_000)].join();
    check('tokens read as people say them, rounded down', shown === '950,12.5k,412k,500k,1.2M', shown);
    // Amendment 129: what a budget reads is what the agent spent TODAY (`spentToday`), in dollars or in tokens.
    const todays = (usd: number, tokens: number) => ({ day: localDay(), usd, tokens });
    const tokenAgent = { role: 'builder', spentToday: todays(0, 412_000), autonomy: { ...DEFAULT_AUTONOMY, budgetTokens: 500_000 } };
    check('under its token cap, a $0 agent is ok', budgetState(tokenAgent) === 'ok');
    // Amendment 180: at the token budget (500k) and at twice it (1M) alike it is only over, the warning.
    check('at the budget itself it is over: the warning', budgetState({ ...tokenAgent, spentToday: todays(0, 500_000) }) === 'over');
    check('and at twice it, still only over: no ceiling', budgetState({ ...tokenAgent, spentToday: todays(0, 1_000_000) }) === 'over' && budgetState({ ...tokenAgent, spentToday: todays(0, 50_000_000) }) === 'over');
    check('an old token pause still reads as a budget stop', budgetStop('budget reached for today — spent 1M of its 500k-token daily budget, which stops it at 1M') === 'budget_exhausted');
    const dollars = { role: 'builder', spentToday: todays(50, 9_000_000), autonomy: { ...DEFAULT_AUTONOMY, budgetUsd: 25 } };
    check('a dollar budget reads in dollars, whatever the tokens', budgetState(dollars) === 'over' && agentBudget(dollars)?.unit === 'usd' && agentBudget(dollars)?.spent === 50);
    check('and tokens never put an agent capped in dollars over', budgetState({ ...dollars, spentToday: todays(1, 9_000_000) }) === 'ok');
    check('a job with a token-capped agent has no dollar cap: its dollars are unknown, not zero', jobCap([{ autonomy: { ...DEFAULT_AUTONOMY, budgetUsd: 5 } }, { autonomy: tokenAgent.autonomy }]) === null);

    const agentsBefore = new Set(listAgents(db).map((a) => a.id));
    const spawn = (agents: unknown[]) => send<{ agents?: Agent[]; error?: string; detail?: string }>('POST', '/api/jobs', { projectId: pid, prompt: 'p77', isolation: 'in_place', agents });
    const onCopilot = (autonomy: unknown) => ({ role: 'builder', model: 'gpt-5', provider: 'copilot', autonomy });
    const usd = await spawn([onCopilot({ ...DEFAULT_AUTONOMY, budgetUsd: 5 })]);
    check('a dollar cap on an engine that reports no dollars → 400, saying to cap tokens', usd.status === 400 && /copilot doesn't report what a run costs in dollars.*budgetTokens/.test(usd.body.detail ?? ''), JSON.stringify(usd.body));
    for (const bad of [0, -5, 1.5, '500000', 2 ** 60]) {
      const r = await spawn([onCopilot({ ...DEFAULT_AUTONOMY, budgetTokens: bad })]);
      check(`budgetTokens ${JSON.stringify(bad)} → 400, not a silent "no cap"`, r.status === 400 && /budgetTokens is a whole number/.test(r.body.detail ?? ''), JSON.stringify(r.body));
    }
    const onClaude = await spawn([{ role: 'builder', model: OPUS, autonomy: { ...DEFAULT_AUTONOMY, budgetTokens: 1000 } }]);
    check('a token cap on Claude → 400: its budget is in dollars', onClaude.status === 400 && /claude reports what a run costs in dollars/.test(onClaude.body.detail ?? ''), JSON.stringify(onClaude.body));
    check('nothing was made by any of those', !listAgents(db).some((a) => !agentsBefore.has(a.id) && (a.autonomy.budgetTokens !== undefined || (a.provider === 'copilot' && a.autonomy.budgetUsd !== null))));

    const todayBefore = costToday(db);
    const made = await spawn([onCopilot({ ...DEFAULT_AUTONOMY, budgetTokens: 500_000 })]);
    const tid = made.body.agents?.[0]?.id ?? '';
    check('a token cap on an engine that reports no dollars is kept', made.status === 201 && getAgent(db, tid)?.autonomy.budgetTokens === 500_000 && getAgent(db, tid)?.autonomy.budgetUsd === null, JSON.stringify(made.body).slice(0, 300));
    check('under it, the agent runs', await until(() => tokenRuns.length === 1 && getAgent(db, tid)?.status === 'working'));
    tokenRuns[0]?.end({ input: 300_000, output: 100_000 });
    await until(() => getAgent(db, tid)?.status === 'done');
    check('400k used, $0 reported: done, with its tokens counted', getAgent(db, tid)?.status === 'done' && getAgent(db, tid)?.inputTokens === 300_000 && getAgent(db, tid)?.costUsd === 0);
    const said = await send<{ delivery?: string }>('POST', `/api/agents/${tid}/message`, { text: 'more' });
    check('below the cap, a message resumes it', said.status === 200 && said.body.delivery === 'resumed' && (await until(() => tokenRuns.length === 2)), JSON.stringify(said.body));
    check('on its own session', tokenRuns[1]?.resume === `copilot_sess_${tid}`, String(tokenRuns[1]?.resume));
    tokenRuns[1]?.end({ input: 700_000, output: 550_000 });
    await until(() => getAgent(db, tid)?.status !== 'working');
    check('past the old ceiling (1.25M of 500k) it ends as any run does, done, not paused (Amendment 180)', getAgent(db, tid)?.status === 'done' && budgetState(getAgent(db, tid)!) === 'over', getAgent(db, tid)?.status);
    const pastMsg = await send<{ delivery?: string }>('POST', `/api/agents/${tid}/message`, { text: 'go on' });
    check('and a message still resumes it, and it runs', pastMsg.status === 200 && pastMsg.body.delivery === 'resumed' && (await until(() => tokenRuns.length === 3)), JSON.stringify(pastMsg.body));
    tokenRuns[2]?.end({ input: 900_000, output: 700_000 });
    await until(() => getAgent(db, tid)?.status === 'done');
    tokenRuns.splice(2, 1);
    check("today's spend is dollars only — 1.2M tokens added nothing to it", costToday(db) === todayBefore, `${costToday(db)} vs ${todayBefore}`);

    const toUsd = await send<{ detail?: string }>('POST', `/api/agents/${tid}/autonomy`, { autonomy: { budgetUsd: 10 } });
    check('a dollar cap is refused on it later, too', toUsd.status === 400 && /budgetTokens instead/.test(toUsd.body.detail ?? ''), JSON.stringify(toUsd.body));
    const badRaise = await send<{ detail?: string }>('POST', `/api/agents/${tid}/autonomy`, { autonomy: { budgetTokens: -1 } });
    check('and a token cap that is not one', badRaise.status === 400 && getAgent(db, tid)?.autonomy.budgetTokens === 500_000);
    const raised = await send<{ autonomy: Agent['autonomy'] }>('POST', `/api/agents/${tid}/autonomy`, { autonomy: { budgetTokens: 1_000_000 } });
    check('the token cap can be raised', raised.status === 200 && raised.body.autonomy.budgetTokens === 1_000_000 && getAgent(db, tid)?.autonomy.budgetTokens === 1_000_000, JSON.stringify(raised.body));
    const again = await send<{ delivery?: string }>('POST', `/api/agents/${tid}/message`, { text: 'and more' });
    check('raised, it runs again', again.status === 200 && (await until(() => tokenRuns.length === 3)));
    tokenRuns[2]?.end({ input: 1_000_000, output: 800_000 });
    await until(() => getAgent(db, tid)?.status === 'done');
    const uncap = await send<{ autonomy: Agent['autonomy'] }>('POST', `/api/agents/${tid}/autonomy`, { autonomy: { budgetTokens: null } });
    check('null takes the cap off', uncap.status === 200 && uncap.body.autonomy.budgetTokens === undefined && budgetState(getAgent(db, tid)!) === 'ok', JSON.stringify(uncap.body));

    sdk.query = fakeQuery as typeof sdk.query;
    const claudeOk = await spawn([{ role: 'builder', model: OPUS, autonomy: { ...DEFAULT_AUTONOMY, budgetUsd: 5, budgetTokens: null } }]);
    const cid = claudeOk.body.agents?.[0]?.id ?? '';
    check("a Claude agent's autonomy is the shape it was: no budgetTokens key", claudeOk.status === 201 && !('budgetTokens' in (claudeOk.body.agents?.[0]?.autonomy ?? {})) && claudeOk.body.agents?.[0]?.autonomy.budgetUsd === 5, JSON.stringify(claudeOk.body).slice(0, 300));
    const claudeTokens = await send<{ detail?: string }>('POST', `/api/agents/${cid}/autonomy`, { autonomy: { budgetTokens: 100 } });
    check('nor can one be given a token cap later', claudeTokens.status === 400 && /budgetUsd, not budgetTokens/.test(claudeTokens.body.detail ?? ''));
    await sup.terminateAgent(cid);
    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);
    sdk.query = realQuery;
  }

  console.log('\n17n · each provider lists its own models (Amendment 78)');
  {
    forgetProviderModels();
    let orAsks = 0;
    const SONNET45 = 'anthropic/claude-sonnet-4.5';
    registerBackend(fakeEngine('openrouter', async () => {
      orAsks += 1;
      await new Promise((r) => setTimeout(r, 20));
      return [
        { id: SONNET45, displayName: 'Claude Sonnet 4.5' },
        { id: 'openai/gpt-5', displayName: '', efforts: ['low', 'high'] },
        { id: SONNET45, displayName: 'again' },
      ];
    }));
    // What a listing failure could carry: a credential and a stack. Neither may reach a note.
    registerBackend(fakeEngine('copilot', async () => {
      throw new Error('Not authenticated: Bearer sk-or-v1-0123456789abcdef\n    at listModels (client.js:308)');
    }));

    const plainCat = await get<ModelCatalog & { provider?: string }>('/api/models');
    const claudeCat = await get<ModelCatalog & { provider?: string }>('/api/models?provider=claude');
    check('no provider is the Claude catalog, shaped as it was', plainCat.status === 200 && 'tiers' in plainCat.body && 'source' in plainCat.body && !('provider' in plainCat.body), JSON.stringify(plainCat.body).slice(0, 200));
    check('and ?provider=claude is the same catalog', claudeCat.status === 200 && 'tiers' in claudeCat.body && claudeCat.body.source === plainCat.body.source && !('provider' in claudeCat.body));
    const gem = await get<{ error?: string; detail?: string }>('/api/models?provider=gemini');
    check('an unknown provider → 400, naming the ones there are', gem.status === 400 && /"gemini" — one of claude, copilot, openrouter/.test(gem.body.detail ?? ''), JSON.stringify(gem.body));

    const [or1, or2] = await Promise.all([get<ProviderModelList>('/api/models?provider=openrouter'), get<ProviderModelList>('/api/models?provider=openrouter')]);
    check('two pickers opening at once ask the provider once', orAsks === 1 && or1!.body.fetchedAt === or2!.body.fetchedAt, `${orAsks} asks`);
    const ol = or1!.body;
    check('another provider answers its own list', or1!.status === 200 && ol.provider === 'openrouter' && ol.models.map((m) => m.id).join() === `${SONNET45},openai/gpt-5` && ol.note === undefined && typeof ol.fetchedAt === 'string', JSON.stringify(ol));
    check('free-form ids kept exactly, named, a nameless one by its id, with efforts', ol.models[0]?.displayName === 'Claude Sonnet 4.5' && ol.models[1]?.displayName === 'openai/gpt-5' && ol.models[1]?.efforts?.join() === 'low,high' && !('tiers' in ol));
    await get('/api/models?provider=openrouter');
    check('and it is cached', orAsks === 1, `${orAsks} asks`);
    await get('/api/models?provider=openrouter&fresh=1');
    check('?fresh=1 asks again', orAsks === 2, `${orAsks} asks`);

    const cp = await get<ProviderModelList>('/api/models?provider=copilot');
    const cpText = JSON.stringify(cp.body);
    check('a listing that fails → 200, an empty list and a note saying why', cp.status === 200 && cp.body.provider === 'copilot' && cp.body.models.length === 0 && /couldn't be asked for its models: Not authenticated/.test(cp.body.note ?? ''), cpText);
    check('the note carries no credential and no stack', !/sk-or|0123456789abcdef|client\.js|\bat listModels/.test(cpText), cpText);
    const unbuilt = await providerModels('openrouter', undefined);
    check('a provider not registered → an empty list, saying so', unbuilt.models.length === 0 && /isn't available in this build/.test(unbuilt.note ?? ''), JSON.stringify(unbuilt));

    const spawn = (agent: Record<string, unknown>) => send<{ agents?: Agent[]; error?: string; detail?: string }>('POST', '/api/jobs', { projectId: pid, prompt: 'p78', isolation: 'in_place', agents: [{ role: 'builder', autonomy: DEFAULT_AUTONOMY, ...agent }] });
    const start = tokenRuns.length;
    const notListed = await spawn({ provider: 'openrouter', model: 'openai/gpt-6' });
    check('spawn with a model its provider does not offer → 400, naming what it does', notListed.status === 400 && notListed.body.detail === `Error: agent builder: openrouter does not offer "openai/gpt-6" — pick one of ${SONNET45}, openai/gpt-5.`, JSON.stringify(notListed.body));
    const tier = await spawn({ provider: 'openrouter', model: 'sonnet' });
    check("Claude's tiers are not ids anywhere else", tier.status === 400 && /does not offer "sonnet"/.test(tier.body.detail ?? ''), JSON.stringify(tier.body));
    const noModel = await spawn({ provider: 'openrouter', model: '' });
    check('a non-Claude spec needs a model too', noModel.status === 400 && /needs a model/.test(noModel.body.detail ?? ''));
    check('nothing ran for any of those', tokenRuns.length === start);
    const listed = await spawn({ provider: 'openrouter', model: SONNET45 });
    const oid = listed.body.agents?.[0]?.id ?? '';
    check('a listed id spawns, kept exactly', listed.status === 201 && getAgent(db, oid)?.model === SONNET45 && getAgentProvider(db, oid) === 'openrouter', JSON.stringify(listed.body).slice(0, 200));
    const anyId = await spawn({ provider: 'copilot', model: 'whatever-copilot-serves' });
    const kid = anyId.body.agents?.[0]?.id ?? '';
    check("a provider that couldn't be asked refuses nothing", anyId.status === 201 && getAgent(db, kid)?.model === 'whatever-copilot-serves', JSON.stringify(anyId.body).slice(0, 200));
    await until(() => tokenRuns.length === start + 2);
    for (const r of tokenRuns.slice(start)) r.end({ input: 10, output: 10 });
    await until(() => getAgent(db, oid)?.status === 'done' && getAgent(db, kid)?.status === 'done');

    const setModel = (id: string, model: string) => send<{ model?: string; appliesTo?: string; detail?: string }>('POST', `/api/agents/${id}/model`, { model });
    const toGpt = await setModel(oid, 'openai/gpt-5');
    check('the model route takes an id from the agent’s own provider', toGpt.status === 200 && toGpt.body.model === 'openai/gpt-5' && getAgent(db, oid)?.model === 'openai/gpt-5', JSON.stringify(toGpt.body));
    const toClaudeId = await setModel(oid, OPUS);
    check("and refuses one from Claude's, which Claude's check would let through", toClaudeId.status === 400 && /openrouter does not offer/.test(toClaudeId.body.detail ?? '') && refusal(OPUS) === null, JSON.stringify(toClaudeId.body));
    const nick = await setModel(oid, 'opus');
    check('a nickname on it is just an id it does not offer', nick.status === 400 && /openrouter does not offer "opus"/.test(nick.body.detail ?? ''), JSON.stringify(nick.body));
    const empty = await send<{ detail?: string }>('POST', `/api/agents/${oid}/model`, {});
    check('no model → 400, pointing at its provider’s list', empty.status === 400 && empty.body.detail === 'no model was given — pick one from GET /api/models?provider=openrouter.', JSON.stringify(empty.body));
    check('on copilot, which could not be asked, any id is taken', (await setModel(kid, 'gpt-5.5')).status === 200 && getAgent(db, kid)?.model === 'gpt-5.5');
    const claudeNick = await setModel('agt_capped', 'sonnet');
    check("a Claude agent's model is checked as it always was", claudeNick.status === 400 && /is a nickname/.test(claudeNick.body.detail ?? ''), JSON.stringify(claudeNick.body));
    const claudeEmpty = await send<{ detail?: string }>('POST', '/api/agents/agt_capped/model', {});
    check('with the same words when none is given', claudeEmpty.body.detail === 'no model was given — pick one from GET /api/models.', JSON.stringify(claudeEmpty.body));
    forgetProviderModels();
  }
  // The engines registered before the fakes are put back, so later sections see the real ones.
  if (enginesBefore.copilot) registerBackend(enginesBefore.copilot);
  if (enginesBefore.openrouter) registerBackend(enginesBefore.openrouter);

  console.log('\n17o · nobody waits for good on an agent that was stopped or removed (Amendment 88)');
  {
    sdk.query = fakeQuery as typeof sdk.query;
    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);
    const said88 = (jobId: string, agentId: string, text: string) =>
      eventLog().emit({ projectId: pid, jobId, agentId }, { kind: 'text', text });
    const note88 = (id: string) => {
      const p = lastStatus(id);
      return p?.kind === 'status' ? (p.error ?? null) : null;
    };
    const pipeline = (jobId: string, prefix: string) => {
      job(jobId, null);
      setJobStatus(db, jobId, 'working');
      const id = (r: string) => `${prefix}_${r}`;
      fixture(id('arch'), jobId, { role: 'architect', status: 'queued', autonomy: DEFAULT_AUTONOMY });
      fixture(id('dev'), jobId, { role: 'developer', status: 'queued', dependsOn: [id('arch')], autonomy: DEFAULT_AUTONOMY });
      fixture(id('val'), jobId, { role: 'validator', status: 'queued', dependsOn: [id('dev')], autonomy: DEFAULT_AUTONOMY });
      fixture(id('rev'), jobId, { role: 'reviewer', status: 'queued', dependsOn: [id('dev'), id('val')], autonomy: DEFAULT_AUTONOMY });
      fixture(id('scr'), jobId, { role: 'scribe', status: 'queued', dependsOn: [id('rev')], autonomy: DEFAULT_AUTONOMY });
      return id;
    };

    // The pure rules first.
    const n = (id: string, dependsOn: string[], o: Partial<StackNode> = {}): StackNode => ({ id, dependsOn, status: 'queued', sdkSessionId: null, ...o });
    const chain = [n('a', [], { status: 'done', sdkSessionId: 's' }), n('b', ['a']), n('c', ['b'])];
    check('A→B→C, remove B: C waits on A', JSON.stringify(rewireOnRemoval(chain, 'b')) === '[{"agentId":"c","dependsOn":["a"]}]', JSON.stringify(rewireOnRemoval(chain, 'b')));
    check(
      'nothing twice, and not the removed one’s helpers',
      JSON.stringify(rewireOnRemoval([n('a', []), n('h', [], { parentId: 'b' }), n('b', ['a', 'h']), n('c', ['a', 'b'])], 'b')) === '[{"agentId":"c","dependsOn":["a"]}]',
    );
    check('one that has started is left alone', rewireOnRemoval([n('a', []), n('b', ['a']), n('c', ['b'], { status: 'working', sdkSessionId: 's' })], 'b').length === 0);
    check('a paused one that never ran is rewired', rewireOnRemoval([n('b', []), n('c', ['b'], { status: 'paused' })], 'b')[0]?.dependsOn.length === 0);
    const graph = [n('a', [], { status: 'paused' }), n('b', ['a']), n('c', ['b']), n('d', ['x']), n('e', [], { status: 'working' }), n('f', ['e'])];
    check('queued behind a paused one, directly or further up, is stuck', isStuck(graph[1]!, graph) && isStuck(graph[2]!, graph));
    check('so is one behind an agent that is gone', isStuck(graph[3]!, graph));
    check('one behind a working one is not', !isStuck(graph[5]!, graph));
    check("an orchestrator behind its own stopped helper is not (Amendment 51)", !isStuck(n('o', ['h']), [n('o', ['h']), n('h', [], { status: 'stopped', parentId: 'o' })]));

    // The repro: a full pipeline, the architect stopped mid-run.
    const start = runs.length;
    const p = pipeline('job_strand', 's88');
    sup.pump();
    check('the architect starts, and only it', await until(() => runs.length === start + 1) && getAgent(db, p('dev'))?.status === 'queued');
    await until(() => (runs[start]?.prompts.length ?? 0) > 0);
    said88('job_strand', p('arch'), 'Plan: half of it, in PLAN.md.');
    const stop = await send('POST', `/api/agents/${p('arch')}/terminate`, {});
    await settle(100);
    check('stopping it → 200', stop.status === 200 && getAgent(db, p('arch'))?.status === 'stopped');
    check('the developer waiting on it is paused, not left waiting for good', getAgent(db, p('dev'))?.status === 'paused');
    check('and says why, and what to do', note88(p('dev')) === strandNote('architect') && note88(p('dev')) === 'waits for architect, which was stopped — resume to run without it, or remove it', String(note88(p('dev'))));
    check('the ones further down wait on the developer, as they should', ['val', 'rev', 'scr'].every((r) => getAgent(db, p(r))?.status === 'queued'));
    check('nothing new started: no money spent unasked', runs.length === start + 1 && sup.slots.used === 0);
    check('and the job settles, since nothing in it can move by itself', getJob(db, 'job_strand')?.status === 'done', getJob(db, 'job_strand')?.status);
    const waiting88 = alerts().list().filter((a) => a.kind === 'blocked_dep' && a.agentIds[0] === p('dev'));
    check('Needs You has it: the developer, waiting on a stopped architect', waiting88.length === 1 && waiting88[0]?.cause === 'stopped' && waiting88[0].blockedBy === p('arch'), JSON.stringify(waiting88));

    const resumed = await send('POST', `/api/agents/${p('dev')}/resume`, {});
    check('resuming it → 200, and it runs', resumed.status === 200 && (await until(() => runs.length === start + 2)));
    const devRun = runs[start + 1];
    await until(() => (devRun?.prompts.length ?? 0) > 0);
    check('without the architect: it no longer waits on it', getAgent(db, p('dev'))?.dependsOn.length === 0);
    check(
      'and hears what the architect wrote, marked stopped, as a helper report would say it',
      (devRun?.prompts[0] ?? '').includes('[architect — stopped, so it may not have finished its part]\nAgent: Plan: half of it, in PLAN.md.') &&
        (devRun?.prompts[0] ?? '').includes('without waiting for every agent before you'),
      devRun?.prompts[0],
    );
    check('the job is open again', getJob(db, 'job_strand')?.status === 'working');
    check('and the alert has cleared', !alerts().list().some((a) => a.kind === 'blocked_dep' && a.agentIds[0] === p('dev')));
    handOffAs(p('dev'));
    devRun?.finish({ cost: 0, reason: 'completed' });
    check('once it is done, the rest of the pipeline goes on', await until(() => runs.length === start + 3) && getAgent(db, p('val'))?.status === 'working');
    await send('POST', '/api/jobs/job_strand/terminate', {});
    check('stopping the whole job pauses nobody: it stops them all', ['dev', 'val', 'rev', 'scr'].every((r) => ['stopped', 'done'].includes(getAgent(db, p(r))?.status ?? '')), JSON.stringify(['dev', 'val', 'rev', 'scr'].map((r) => getAgent(db, p(r))?.status)));

    // Rows from before the fix: queued behind a stopped or a deleted agent. A restart pauses them.
    job('job_legacy', null);
    setJobStatus(db, 'job_legacy', 'working');
    fixture('agt_old_stop', 'job_legacy', { role: 'analyst', status: 'stopped' });
    fixture('agt_old_wait', 'job_legacy', { role: 'scribe', status: 'queued', dependsOn: ['agt_old_stop'], autonomy: DEFAULT_AUTONOMY });
    fixture('agt_old_gone', 'job_legacy', { role: 'reviewer', status: 'queued', dependsOn: ['agt_never_was'], autonomy: DEFAULT_AUTONOMY });
    const before = runs.length;
    sup.reconcile();
    check('a restart pauses one queued behind a stopped agent', getAgent(db, 'agt_old_wait')?.status === 'paused' && note88('agt_old_wait') === strandNote('analyst'));
    check('and one behind an agent that is gone', getAgent(db, 'agt_old_gone')?.status === 'paused' && note88('agt_old_gone') === strandNote(null));
    sup.pump();
    await settle(100);
    check('and starts neither', runs.length === before);

    // Removing the stopped one is the say-so: who waited on it, and was paused for it, goes on.
    const rm = await send<RemoveAgentResponse>('DELETE', '/api/agents/agt_old_stop');
    check('removing it says who now waits on what', rm.status === 200 && JSON.stringify(rm.body.rewired) === '[{"agentId":"agt_old_wait","dependsOn":[]}]', JSON.stringify(rm.body));
    check('and the one paused for it starts', await until(() => runs.length === before + 1) && getAgent(db, 'agt_old_wait')?.status === 'working');
    runs[before]?.finish({ cost: 0, reason: 'completed' });
    await until(() => getAgent(db, 'agt_old_wait')?.status === 'done');
    await send('POST', '/api/agents/agt_old_gone/resume', {});
    check('resuming one behind a gone agent runs it without', await until(() => runs.length === before + 2) && getAgent(db, 'agt_old_gone')?.dependsOn.length === 0);
    runs[before + 1]?.finish({ cost: 0, reason: 'completed' });
    await until(() => getAgent(db, 'agt_old_gone')?.status === 'done');

    // Delete a queued middle agent: the one after it waits on the one before, and hears it.
    job('job_rw', null);
    setJobStatus(db, 'job_rw', 'working');
    fixture('agt_rw_a', 'job_rw', { role: 'architect', status: 'working', sdkSessionId: 'sess_rw_a', autonomy: DEFAULT_AUTONOMY });
    fixture('agt_rw_b', 'job_rw', { role: 'developer', status: 'queued', dependsOn: ['agt_rw_a'], autonomy: DEFAULT_AUTONOMY });
    fixture('agt_rw_c', 'job_rw', { role: 'scribe', status: 'queued', dependsOn: ['agt_rw_b'], autonomy: DEFAULT_AUTONOMY });
    const rw = await send<RemoveAgentResponse>('DELETE', '/api/agents/agt_rw_b');
    check('deleting a middle agent rewires the one after it to the one before', rw.status === 200 && JSON.stringify(getAgent(db, 'agt_rw_c')?.dependsOn) === '["agt_rw_a"]' && getAgent(db, 'agt_rw_b') === undefined, JSON.stringify(rw.body));
    check('and it still waits, since the architect is still working', getAgent(db, 'agt_rw_c')?.status === 'queued' && getJob(db, 'job_rw')?.status === 'working');
    said88('job_rw', 'agt_rw_a', 'The plan is in PLAN.md.');
    setAgentStatus(db, 'agt_rw_a', 'done');
    const atRw = runs.length;
    sup.pump();
    await until(() => (runs[atRw]?.prompts.length ?? 0) > 0);
    check('its handoff comes from the architect', (runs[atRw]?.prompts[0] ?? '').includes('[architect]\nAgent: The plan is in PLAN.md.'), runs[atRw]?.prompts[0]);
    runs[atRw]?.finish({ cost: 0, reason: 'completed' });
    await until(() => getAgent(db, 'agt_rw_c')?.status === 'done');

    // Delete a running agent: its slot is freed and the one after it, rewired to nobody, starts.
    job('job_rw2', null);
    setJobStatus(db, 'job_rw2', 'working');
    fixture('agt_rw2_a', 'job_rw2', { role: 'developer', status: 'queued', autonomy: DEFAULT_AUTONOMY });
    fixture('agt_rw2_b', 'job_rw2', { role: 'reviewer', status: 'queued', dependsOn: ['agt_rw2_a'], autonomy: DEFAULT_AUTONOMY });
    const atRw2 = runs.length;
    sup.pump();
    await until(() => sup.isLive('agt_rw2_a'));
    const used = sup.slots.used;
    const rw2 = await send<RemoveAgentResponse>('DELETE', '/api/agents/agt_rw2_a');
    check('deleting a running agent stops it and removes it', rw2.status === 200 && !sup.isLive('agt_rw2_a') && getAgent(db, 'agt_rw2_a') === undefined);
    check('the one after it starts, in the slot it freed', (await until(() => getAgent(db, 'agt_rw2_b')?.status === 'working')) && sup.slots.used === used && runs.length === atRw2 + 2, `${sup.slots.used} vs ${used}`);
    runs.at(-1)?.finish({ cost: 0, reason: 'completed' });
    check('and the job settles', await until(() => getJob(db, 'job_rw2')?.status === 'done'));

    // Behind a FAILED one it stays queued (Amendment 85), and the job still settles.
    job('job_fail88', null);
    setJobStatus(db, 'job_fail88', 'working');
    fixture('agt_f_dev', 'job_fail88', { role: 'developer', status: 'queued', autonomy: DEFAULT_AUTONOMY });
    fixture('agt_f_rev', 'job_fail88', { role: 'reviewer', status: 'queued', dependsOn: ['agt_f_dev'], autonomy: DEFAULT_AUTONOMY });
    const atF = runs.length;
    sup.pump();
    await until(() => runs.length === atF + 1);
    runs[atF]?.finish({ cost: 0, isError: true, reason: 'error' });
    await until(() => getAgent(db, 'agt_f_dev')?.status === 'failed');
    check('behind a failed one it stays queued', getAgent(db, 'agt_f_rev')?.status === 'queued');
    check('and the job settles failed, rather than saying working for good', getJob(db, 'job_fail88')?.status === 'failed', getJob(db, 'job_fail88')?.status);
    await send('POST', '/api/agents/agt_f_dev/message', { text: 'try again' });
    check('continuing the failed one opens the job again', await until(() => runs.length === atF + 2) && getJob(db, 'job_fail88')?.status === 'working');
    handOffAs('agt_f_dev');
    runs[atF + 1]?.finish({ cost: 0, reason: 'completed' });
    check('and once it is done the one waiting starts', await until(() => getAgent(db, 'agt_f_rev')?.status === 'working'));
    runs.at(-1)?.finish({ cost: 0, reason: 'completed' });
    check('every job here settled', await until(() => ['job_strand', 'job_legacy', 'job_rw', 'job_rw2', 'job_fail88'].every((j) => ['done', 'failed'].includes(getJob(db, j)?.status ?? ''))), JSON.stringify(['job_strand', 'job_legacy', 'job_rw', 'job_rw2', 'job_fail88'].map((j) => getJob(db, j)?.status)));

    // Further up and gone without (Amendment 161): X went without S, which T, already run, still
    // waits on. S is reached through T, but neither X's first prompt nor its re-run note gives it "via".
    {
      const SUM_A155 = 'Analyst summary: the requirements are in REQS.md.';
      const SUM_S155 = 'Architect summary: the plan, half done, is in PLAN.md.';
      job('job_ww155', null);
      setJobStatus(db, 'job_ww155', 'working');
      fixture('agt_ww_a', 'job_ww155', { role: 'analyst', status: 'done', autonomy: DEFAULT_AUTONOMY });
      fixture('agt_ww_s', 'job_ww155', { role: 'architect', status: 'stopped', dependsOn: ['agt_ww_a'], autonomy: DEFAULT_AUTONOMY });
      fixture('agt_ww_t', 'job_ww155', { role: 'developer', status: 'done', sdkSessionId: 'sess_ww_t', dependsOn: ['agt_ww_s'], autonomy: DEFAULT_AUTONOMY });
      fixture('agt_ww_x', 'job_ww155', { role: 'scribe', status: 'paused', dependsOn: ['agt_ww_t', 'agt_ww_s'], autonomy: DEFAULT_AUTONOMY });
      setHandoff(db, 'agt_ww_a', { summary: SUM_A155, held: false });
      setHandoff(db, 'agt_ww_s', { summary: SUM_S155, held: false });
      setHandoff(db, 'agt_ww_t', { summary: 'Developer summary: built.', held: false });
      said88('job_ww155', 'agt_ww_s', 'Plan: half of it.');
      said88('job_ww155', 'agt_ww_t', 'Built.');
      const atWw = runs.length;
      await send('POST', '/api/agents/agt_ww_x/resume', {});
      await until(() => (runs[atWw]?.prompts.length ?? 0) > 0);
      check(
        'resumed, X went without the architect but still reaches it through the developer',
        JSON.stringify(getAgent(db, 'agt_ww_x')?.dependsOn) === '["agt_ww_t"]' && getWentWithout(db, 'agt_ww_x')[0]?.id === 'agt_ww_s' &&
          ancestorsOf(agentsForJob(db, 'job_ww155'), 'agt_ww_x').some((u) => u.id === 'agt_ww_s'),
      );
      const viaOf = (text: string) => JSON.stringify(text.match(/\[[^\]\n]+, via [^\]\n]+\]/g) ?? []);
      const toldX = runs[atWw]?.prompts[0] ?? '';
      check(
        'its first prompt gives the architect once, as stopped, not "via" the developer; the analyst is "via" it',
        viaOf(toldX) === '["[analyst, via developer]"]' && occurrences(toldX, SUM_S155) === 1 && toldX.includes('[architect — stopped') &&
          toldX.includes(`[analyst, via developer]\nIts summary of its work:\n${SUM_A155}`) && toldX.includes('The agent further up, marked "via" the agent that waited for it, is given only by its summary.'),
        toldX,
      );
      runs[atWw]?.finish({ cost: 0, reason: 'completed' });
      await until(() => getAgent(db, 'agt_ww_x')?.status === 'done');
      said88('job_ww155', 'agt_ww_t', 'Built again.');
      const againWw = await send<RerunResponse>('POST', '/api/agents/agt_ww_t/rerun', {});
      check('re-running from the developer puts X back', againWw.status === 200 && (await until(() => (runs[atWw + 1]?.prompts.length ?? 0) > 0)), JSON.stringify(againWw.body));
      const noteX = runs[atWw + 1]?.prompts[0] ?? '';
      check(
        'and its re-run note leaves the architect out too: the same "via" parts as its first prompt',
        noteX.startsWith('Your input changed.') && viaOf(noteX) === viaOf(toldX) && !noteX.includes(SUM_S155) && noteX.includes(SUM_A155),
        noteX,
      );
      runs[atWw + 1]?.finish({ cost: 0, reason: 'completed' });
      await until(() => getAgent(db, 'agt_ww_x')?.status === 'done');
    }
    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);
    sdk.query = realQuery;
  }

  console.log('\n17p · one more agent in a running job (Amendment 89)');
  {
    sdk.query = fakeQuery as typeof sdk.query;
    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);
    type Added = AddAgentResponse & { detail?: string };
    const add = (jobId: string, body: Record<string, unknown>) => send<Added>('POST', `/api/jobs/${jobId}/agents`, body);
    const five = { ...DEFAULT_AUTONOMY, budgetUsd: 5 };
    const spec = (role: string, o: Record<string, unknown> = {}) => ({ role, model: OPUS, brief: `Do the ${role} part.`, autonomy: five, ...o });
    const runOf = (role: string) => runs.find((r) => (r.prompts[0] ?? '').includes(`Your role is ${role}.`));

    // Everything an agent waits on, however far up, each once, in the order they ran (`ancestorsOf`).
    const ups = (agents: { id: string; dependsOn: string[]; parentId?: string | null }[], id: string) =>
      ancestorsOf(agents, id).map((a) => `${a.id}<${a.via}`).join(' ');
    check('ancestors of a chain: the furthest first, each via the one it waits on', ups([{ id: 'c', dependsOn: ['b'] }, { id: 'b', dependsOn: ['a'] }, { id: 'a', dependsOn: [] }], 'c') === 'a<b b<b', ups([{ id: 'c', dependsOn: ['b'] }, { id: 'b', dependsOn: ['a'] }, { id: 'a', dependsOn: [] }], 'c'));
    const diamondUps = ups([{ id: 'a', dependsOn: [] }, { id: 'b', dependsOn: ['a'] }, { id: 'c', dependsOn: ['a'] }, { id: 'd', dependsOn: ['b', 'c'] }], 'd');
    check('in a diamond the shared one is there once, via the first that leads to it, and before both', diamondUps === 'a<b b<b c<c', diamondUps);
    const nested = ups([{ id: 'a', dependsOn: [] }, { id: 'b', dependsOn: ['a'] }, { id: 'c', dependsOn: ['b'] }, { id: 'd', dependsOn: ['c', 'b'] }], 'd');
    check('a direct one that is also further up another comes before it, and is via itself', nested === 'a<c b<b c<c', nested);
    const skipped = ups([{ id: 'o', dependsOn: ['h'] }, { id: 'h', dependsOn: [], parentId: 'o' }, { id: 'n', dependsOn: ['o', 'gone'] }, { id: 'x', dependsOn: ['y'] }, { id: 'y', dependsOn: ['x'] }], 'n');
    check("an agent's own helpers are not walked, an id no agent has is left out", skipped === 'o<o', skipped);
    check('a loop does not run for ever, and an agent is never its own ancestor', ups([{ id: 'x', dependsOn: ['y'] }, { id: 'y', dependsOn: ['x'] }], 'x') === 'y<y' && ups([], 'x') === '');

    check('a loop is one only through a fed agent upstream', createsCycle([{ id: 'a', dependsOn: [] }, { id: 'b', dependsOn: ['a'] }], ['b'], ['a']) && !createsCycle([{ id: 'a', dependsOn: [] }, { id: 'b', dependsOn: ['a'] }], ['a'], ['b']));

    job('job_add', null);
    setJobStatus(db, 'job_add', 'working');
    fixture('agt_add_dev', 'job_add', { role: 'developer', status: 'working', sdkSessionId: 'sess_add_dev', autonomy: five });
    fixture('agt_add_scr', 'job_add', { role: 'scribe', status: 'queued', dependsOn: ['agt_add_dev'], autonomy: five });
    check('two agents at $5: the job is capped at $10', jobCap(agentsForJob(db, 'job_add')) === 10);
    const start = runs.length;

    const mid = await add('job_add', spec('validator', { dependsOnRoles: ['developer'], feeds: ['scribe'] }));
    const vid = mid.body.agent?.id ?? '';
    check('adding one mid-job → 201, queued, waiting on the developer', mid.status === 201 && getAgent(db, vid)?.status === 'queued' && JSON.stringify(getAgent(db, vid)?.dependsOn) === '["agt_add_dev"]', JSON.stringify(mid.body));
    check('the scribe it feeds now waits for it too', mid.body.fed?.[0]?.id === 'agt_add_scr' && JSON.stringify(getAgent(db, 'agt_add_scr')?.dependsOn) === JSON.stringify(['agt_add_dev', vid]));
    check('built as a launch builds it: model, brief, budget', getAgent(db, vid)?.model === OPUS && getAgentBrief(db, vid) === 'Do the validator part.' && getAgent(db, vid)?.autonomy.budgetUsd === 5);
    check("the job's cap grows by its cap", jobCap(agentsForJob(db, 'job_add')) === 15);
    check('it is said to be queued, like any agent', lastStatus(vid)?.kind === 'status' && (lastStatus(vid) as { status?: string }).status === 'queued');

    const refuse = async (label: string, body: Record<string, unknown>, why: RegExp, jobId = 'job_add') => {
      const r = await add(jobId, body);
      check(label, r.status === 400 && why.test(r.body.detail ?? ''), `${r.status} ${JSON.stringify(r.body)}`);
    };
    await refuse('a loop is refused', spec('tester', { dependsOnRoles: ['scribe'], feeds: ['validator'] }), /a loop/);
    await refuse('so is feeding one it waits for', spec('tester', { dependsOnRoles: ['validator'], feeds: ['validator'] }), /a loop/);
    await refuse('a role already in the job is refused', spec('scribe'), /already in this job/);
    await refuse('waiting for a role not in the job is refused', spec('tester', { dependsOnRoles: ['nobody'] }), /nobody, which is not in this job/);
    await refuse('feeding one that has started is refused', spec('tester', { feeds: ['developer'] }), /already started/);
    await refuse('a feed that is not a list is refused', spec('tester', { feeds: 'scribe' }), /feeds is a list/);
    await refuse('an agent with no cap of its own is refused', spec('tester', { autonomy: DEFAULT_AUTONOMY }), /budget of its own/);
    await refuse('a reading role that could write is refused', spec('reviewer'), /reading role, so Edit, Write, MultiEdit, NotebookEdit must be in disallowedTools/);
    await refuse(
      'and one that writes nothing but accepts edits',
      spec('reviewer', { autonomy: { ...five, mode: 'acceptEdits', disallowedTools: ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'] } }),
      /mode is plan or default/,
    );
    await refuse('the model is checked as a launch checks it', spec('tester', { model: 'opus' }), /nickname/);
    let engine = '';
    try {
      sup.addAgent('job_add', { role: 'tester', model: 'gpt-5-mini', provider: 'copilot', autonomy: { ...DEFAULT_AUTONOMY, budgetTokens: 1000 } });
    } catch (err) {
      engine = (err as Error).message;
    }
    check('another engine than the job’s is refused', /this job runs on claude, so tester must too, not copilot/.test(engine), engine);
    check('an unknown job → 404', (await add('job_nope', spec('tester'))).status === 404);
    const reader = await add('job_add', spec('reviewer', { dependsOnRoles: ['validator'], autonomy: { ...five, mode: 'plan', disallowedTools: ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'] } }));
    check('a reading role that is read-only is taken', reader.status === 201, JSON.stringify(reader.body));
    check('none of the refusals left a row or started anything', agentsForJob(db, 'job_add').length === 4 && runs.length === start, String(agentsForJob(db, 'job_add').length));

    eventLog().emit({ projectId: pid, jobId: 'job_add', agentId: 'agt_add_dev' }, { kind: 'text', text: 'Built it in src/thing.ts.' });
    setAgentStatus(db, 'agt_add_dev', 'done');
    sup.pump();
    check('once the developer is done, the added validator starts', await until(() => runOf('validator') !== undefined && (runOf('validator')?.prompts.length ?? 0) > 0));
    check('and hears the developer', (runOf('validator')?.prompts[0] ?? '').includes('[developer]\nAgent: Built it in src/thing.ts.'), runOf('validator')?.prompts[0]);
    check('the scribe it feeds still waits for it', getAgent(db, 'agt_add_scr')?.status === 'queued');
    handOffAs(vid);
    runOf('validator')?.finish({ cost: 0, reason: 'completed' });
    check('then the scribe and the reviewer start', await until(() => getAgent(db, 'agt_add_scr')?.status === 'working' && getAgent(db, reader.body.agent?.id ?? '')?.status === 'working'));
    for (const r of runs) if (!r.finished) r.finish({ cost: 0, reason: 'completed' });
    check('and the job finishes', await until(() => getJob(db, 'job_add')?.status === 'done'));

    const late = await add('job_add', spec('tester', { dependsOnRoles: ['scribe'] }));
    check('adding one to a finished job → 201, and the job reopens', late.status === 201 && getJob(db, 'job_add')?.status === 'working');
    check('it starts at once: what it waits for is done', await until(() => runOf('tester') !== undefined));
    runOf('tester')?.finish({ cost: 0, reason: 'completed' });
    check('and the job finishes again', await until(() => getJob(db, 'job_add')?.status === 'done'));

    // Behind something that can't move without you, adding one leaves the job settled.
    job('job_add_stuck', null);
    fixture('agt_stuck_dev', 'job_add_stuck', { role: 'developer', status: 'failed', autonomy: five });
    setJobStatus(db, 'job_add_stuck', 'failed');
    const stuck = await add('job_add_stuck', spec('reviewer', { dependsOnRoles: ['developer'], autonomy: { ...five, mode: 'default', disallowedTools: ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'] } }));
    check('behind a failed agent it is added, queued, and the job stays settled', stuck.status === 201 && getAgent(db, stuck.body.agent?.id ?? '')?.status === 'queued' && getJob(db, 'job_add_stuck')?.status === 'failed', `${stuck.status} ${getJob(db, 'job_add_stuck')?.status}`);
    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);
    sdk.query = realQuery;
  }

  console.log("\n17q · today's spend reads zero when the day changes (Amendment 103)");
  {
    sdk.query = fakeQuery as typeof sdk.query;
    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);
    const eyes = await connect();
    const costFrames = (from: number): number[] => eyes.frames.slice(from).flatMap((f) => (f.type === 'cost' ? [f.costToday] : []));
    const dailyAlerts = async () => (await get<Snapshot>('/api/snapshot')).body.alerts.filter((a) => a.kind === 'daily_budget');
    const spend = async (id: string, dollars: number): Promise<void> => {
      job(`job_${id}`, null);
      fixture(`agt_${id}`, `job_${id}`, { status: 'queued', autonomy: DEFAULT_AUTONOMY });
      const first = runs.length;
      sup.pump();
      await until(() => runs.length === first + 1);
      runs[first]!.finish({ cost: dollars, reason: 'completed' });
    };

    // The watch is the one Alerts started. Its timer is ours to drive while the clock is fake.
    const watch = dayWatch();
    check('the daemon is watching the day', watch !== null);
    watch?.stop();
    let now = new Date(2031, 2, 14, 23, 50, 0); // 14 Mar 2031, ten minutes before midnight
    setDayClock(() => now);
    watch?.check(); // it has seen day 1
    check('the fake clock sets today: it is day 1', localDay() === '2031-03-14', localDay());
    await send('PATCH', '/api/settings', { settings: { 'conductor.dailyBudget': '5' } });

    await spend('midnight_1', 6);
    check('spend on day 1 is told to every tab', await until(() => costFrames(0).some((c) => near(c, 6))), JSON.stringify(costFrames(0)));
    const standing = await dailyAlerts();
    check('it passes the daily budget: the alert stands, with day 1 in its id', standing.length === 1 && standing[0]!.id === 'daily:2031-03-14', JSON.stringify(standing));

    const mark = eyes.frames.length;
    now = new Date(2031, 2, 15, 0, 0, 20); // twenty seconds past midnight
    watch?.start(25);
    check('past midnight, a cost frame carrying 0 goes to every tab', await until(() => costFrames(mark).includes(0)), JSON.stringify(costFrames(mark)));
    await settle(250); // ten more looks
    check('and only once, not on every look', costFrames(mark).length === 1, JSON.stringify(costFrames(mark)));
    check('the standing daily-budget alert clears', (await dailyAlerts()).length === 0);
    check('and every tab hears that', eyes.frames.slice(mark).some((f) => f.type === 'alerts' && !f.alerts.some((a) => a.kind === 'daily_budget')));
    check('a look on the same day sends nothing', watch?.check() === false && costFrames(mark).length === 1);
    check('and a tab that connects now reads 0', (await get<Snapshot>('/api/snapshot')).body.costToday === 0);

    const mark2 = eyes.frames.length;
    await spend('midnight_2', 2);
    check("spend on day 2 shows day 2's total", await until(() => costFrames(mark2).some((c) => near(c, 2))), JSON.stringify(costFrames(mark2)));
    check("and not yesterday's with it", !costFrames(mark2).some((c) => near(c, 8)) && near(costToday(db), 2), `${costToday(db)}`);
    check('under the budget again, so no alert', (await dailyAlerts()).length === 0);
    check("yesterday's total is kept", near(row<{ cost_usd: number }>(db.prepare('SELECT cost_usd FROM cost_daily WHERE day = ?').get('2031-03-14'))?.cost_usd, 6));

    const mark3 = eyes.frames.length;
    now = new Date(2031, 2, 18, 9, 0, 0); // the machine slept through three midnights
    check('a clock that jumps whole days sends a frame', await until(() => costFrames(mark3).length > 0), JSON.stringify(costFrames(mark3)));
    await settle(250);
    check('one frame, carrying that day\'s 0', costFrames(mark3).length === 1 && costFrames(mark3)[0] === 0, JSON.stringify(costFrames(mark3)));

    // The watch itself, with a clock of its own.
    const turns: string[] = [];
    let when = '2031-01-31';
    const unit = new DayWatch((day, was) => turns.push(`${was}>${day}`), () => when);
    check('a first look finds the day it started on', unit.check() === false && turns.length === 0);
    when = '2031-02-01';
    check('the next day is a turn, once', unit.check() === true && unit.check() === false && turns.join() === '2031-01-31>2031-02-01', turns.join());
    when = '2031-02-05';
    check('and a jump of days is one turn', unit.check() === true && turns.join() === '2031-01-31>2031-02-01,2031-02-01>2031-02-05', turns.join());
    unit.start(10);
    when = '2031-02-06';
    check('started, it looks by itself', await until(() => turns.length === 3));
    unit.stop();
    when = '2031-02-07';
    await settle(60);
    check('and stopped, it does not', turns.length === 3);

    await send('PATCH', '/api/settings', { settings: { 'conductor.dailyBudget': null } });
    setDayClock();
    watch?.check();
    watch?.start();
    db.prepare("DELETE FROM cost_daily WHERE day >= '2031-01-01'").run();
    eyes.close();
    sdk.query = realQuery;
  }

  console.log("\n18 · a project's other directories (Amendment 39)");
  /*
   * A project is a list of directories: the first, where its jobs start, and others its
   * agents can reach and the Files screen shows. PKG is a folder INSIDE another repo, so
   * git's paths (repo-root-relative by default) have to be read relative to it.
   */
  const OTHER = `${ROOT}-other`;
  const PKG = join(OTHER, 'pkg');
  const HOME = `${ROOT}-home`;
  rmSync(OTHER, { recursive: true, force: true });
  mkdirSync(PKG, { recursive: true });
  mkdirSync(join(HOME, 'notes'), { recursive: true });
  writeFileSync(join(PKG, 'a.txt'), 'one\n');
  writeFileSync(join(OTHER, 'top.txt'), 'top\n');
  git(['init', '-q', '-b', 'main'], OTHER);
  git(['config', 'user.email', 'verify@conductor.test'], OTHER);
  git(['config', 'user.name', 'verify'], OTHER);
  git(['add', '.'], OTHER);
  git(['commit', '-q', '-m', 'init'], OTHER);
  writeFileSync(join(PKG, 'a.txt'), 'one\ntwo\n');
  writeFileSync(join(OTHER, 'top.txt'), 'top\nchanged\n');

  type DirsReply = { project: Project; existing?: boolean; error?: string };
  const dirs = `/api/projects/${pid}/dirs`;
  check('no path → 400', (await send<DirsReply>('POST', dirs, { path: '  ' })).status === 400);
  check('a path that is not there → 400', (await send<DirsReply>('POST', dirs, { path: join(ROOT, 'nope') })).status === 400);
  check('a file, not a directory → 400', (await send<DirsReply>('POST', dirs, { path: join(ROOT, 'README.md') })).status === 400);
  check('an unknown project → 404', (await send<DirsReply>('POST', '/api/projects/prj_nope/dirs', { path: PKG })).status === 404);

  const ws18 = await connect();
  const addedDir = await send<DirsReply>('POST', dirs, { path: `${PKG}/` });
  check('adding a directory → 201, and the project lists it', addedDir.status === 201 && JSON.stringify(addedDir.body.project.extraDirs) === JSON.stringify([PKG]), JSON.stringify(addedDir.body));
  await settle();
  check(
    'every browser hears the project changed',
    ws18.frames.some((f) => f.type === 'entities' && (f.projects ?? []).some((p) => p.id === pid && (p.extraDirs ?? []).includes(PKG))),
  );
  const twice18 = await send<DirsReply>('POST', dirs, { path: PKG });
  check('adding it again is not an error: 200, existing', twice18.status === 200 && twice18.body.existing === true && twice18.body.project.extraDirs?.length === 1);
  const first18 = await send<DirsReply>('POST', dirs, { path: ROOT });
  check('nor is adding the first directory', first18.status === 200 && first18.body.existing === true && first18.body.project.extraDirs?.length === 1);

  const realHome = process.env['HOME'];
  process.env['HOME'] = HOME;
  const tilde = await send<DirsReply>('POST', dirs, { path: '~/notes' });
  process.env['HOME'] = realHome;
  check('`~` is home, the way the completion list offered it', tilde.status === 201 && tilde.body.project.extraDirs?.includes(join(HOME, 'notes')) === true, JSON.stringify(tilde.body));
  const listed18 = await get<{ projects: Project[] }>('/api/projects');
  check('GET /api/projects carries them', listed18.body.projects.find((p) => p.id === pid)?.extraDirs?.length === 2);

  /*
   * A new project with its referenced folders in one request (Amendment 45) — what the
   * Fleet "add a project" form sends. A fresh main folder, so it cannot collide.
   */
  const NEWMAIN = `${ROOT}-newmain`;
  rmSync(NEWMAIN, { recursive: true, force: true });
  mkdirSync(NEWMAIN, { recursive: true });
  const before45 = (await get<{ projects: Project[] }>('/api/projects')).body.projects.length;
  const bad45 = await send<DirsReply>('POST', '/api/projects', { path: NEWMAIN, dirs: [PKG, join(ROOT, 'nope')] });
  const after45 = (await get<{ projects: Project[] }>('/api/projects')).body.projects.length;
  check('one missing referenced folder refuses the whole project — 400, and nothing is created', bad45.status === 400 && after45 === before45, `${bad45.status} ${before45}→${after45}`);
  const file45 = await send<DirsReply>('POST', '/api/projects', { path: NEWMAIN, dirs: [join(ROOT, 'README.md')] });
  check('so does a file where a folder was meant', file45.status === 400);
  check('dirs that are not a list of paths → 400', (await send<DirsReply>('POST', '/api/projects', { path: NEWMAIN, dirs: 'x' })).status === 400);
  process.env['HOME'] = HOME;
  const made45 = await send<DirsReply>('POST', '/api/projects', {
    path: NEWMAIN,
    name: 'with refs',
    dirs: [PKG, `${PKG}/`, NEWMAIN, '~/notes', ''],
  });
  process.env['HOME'] = realHome;
  check(
    'a project is created with its main folder and its referenced ones, deduplicated, in order',
    made45.status === 201 &&
      made45.body.project.path === NEWMAIN &&
      JSON.stringify(made45.body.project.extraDirs) === JSON.stringify([PKG, join(HOME, 'notes')]),
    JSON.stringify(made45.body.project),
  );
  check('its name is the one given', made45.body.project.name === 'with refs');
  const again45 = await send<DirsReply>('POST', '/api/projects', { path: NEWMAIN, dirs: [OTHER] });
  check(
    'creating it again reports the existing project and changes nothing about it',
    again45.status === 200 && again45.body.existing === true && again45.body.project.extraDirs?.length === 2,
    JSON.stringify(again45.body),
  );
  const del45 = await send('DELETE', `/api/projects/${made45.body.project.id}`);
  check('and it can be removed again, leaving the folders alone', del45.status === 200 && existsSync(NEWMAIN) && existsSync(PKG), String(del45.status));

  const read = `/api/projects/${pid}/dir`;
  const q = (dir: string, path?: string) =>
    `?dir=${encodeURIComponent(dir)}${path !== undefined ? `&path=${encodeURIComponent(path)}` : ''}`;
  check('a read with no dir → 400', (await get(`${read}/tree`)).status === 400);
  check('a directory the project does not have → 404', (await get(`${read}/tree${q(OTHER)}`)).status === 404);
  check('the first directory is readable too', (await get<FileTreeResponse>(`${read}/tree${q(ROOT)}`)).status === 200);
  const tree18 = await get<FileTreeResponse>(`${read}/tree${q(PKG)}`);
  const a18 = tree18.body.root?.children?.find((n) => n.path === 'a.txt');
  check(
    "a folder inside a repo shows its own changes, by its own paths, and not the repo's others",
    tree18.status === 200 && a18?.change?.added === 1 && tree18.body.changedFiles === 1,
    JSON.stringify({ status: tree18.status, changed: tree18.body.changedFiles, a: a18 }),
  );
  const diff18 = await get<DiffResponse>(`${read}/diff${q(PKG)}`);
  check(
    'and its diff is the same folder, relative to it',
    diff18.status === 200 && diff18.body.diff.includes('a/a.txt') && !diff18.body.diff.includes('top.txt') && diff18.body.files === 1,
    diff18.body.diff,
  );
  const file18 = await get<FileContentResponse>(`${read}/file${q(PKG, 'a.txt')}`);
  check('a file reads with its diff', file18.status === 200 && file18.body.raw === 'one\ntwo\n' && (file18.body.diff ?? '').includes('+two'));
  check('a read cannot climb out of the directory', (await get(`${read}/file${q(PKG, '../top.txt')}`)).status === 400);
  check('a file read needs a path', (await get(`${read}/file${q(PKG)}`)).status === 400);
  const put18 = await send('PUT', `${read}/file${q(PKG)}`, { path: 'a.txt', content: 'edited\n' });
  check('and a file can be saved there', put18.status === 200 && readFileSync(join(PKG, 'a.txt'), 'utf8') === 'edited\n', String(put18.status));

  // What the agents are given: the other directories that are still there.
  sdk.query = fakeQuery as typeof sdk.query;
  runs.length = 0;
  rmSync(join(HOME, 'notes'), { recursive: true, force: true });
  job('job_dirs', null);
  fixture('agt_dirs', 'job_dirs', { role: 'builder', status: 'queued', autonomy: DEFAULT_AUTONOMY });
  sup.pump();
  await until(() => runs.length > 0);
  check('it starts in the first directory', runs[0]?.options.cwd === ROOT, String(runs[0]?.options.cwd));
  check(
    'and can reach the others that are still there — a missing one is left out, not a failed run',
    JSON.stringify(runs[0]?.options.additionalDirectories) === JSON.stringify([PKG]),
    JSON.stringify(runs[0]?.options.additionalDirectories),
  );
  runs[0]?.finish({ cost: 0, reason: 'completed' });
  await until(() => getAgent(db, 'agt_dirs')?.status === 'done');
  sdk.query = realQuery;
  check('a gone directory is said to be gone, not empty', (await get(`${read}/tree${q(join(HOME, 'notes'))}`)).status === 410);

  check(
    "an edit outside the worktree is not reported as the worktree's",
    fileEditFromTool('Write', { file_path: join(PKG, 'b.txt'), content: 'x\n' }, ROOT) === null &&
      relPath(ROOT, join(PKG, 'b.txt')) === join(PKG, 'b.txt') &&
      relPath(ROOT, join(ROOT, 'src', 'x.ts')) === 'src/x.ts',
  );

  const unDir = (path: string) => send<DirsReply>('DELETE', `${dirs}?path=${encodeURIComponent(path)}`);
  const firstDir = (await send<{ detail?: string }>('DELETE', `${dirs}?path=${encodeURIComponent(ROOT)}`)).body;
  check(
    'the first directory cannot be removed this way, and it says what to do instead',
    (firstDir.detail ?? '').includes("change the project's path"),
    firstDir.detail,
  );
  check('removing needs a path', (await send('DELETE', dirs)).status === 400);
  const forgot = await unDir(PKG);
  check('removing one → 200, and the project no longer lists it', forgot.status === 200 && !(forgot.body.project.extraDirs ?? []).includes(PKG));
  check('and touches nothing on disk', readFileSync(join(PKG, 'a.txt'), 'utf8') === 'edited\n' && existsSync(join(OTHER, '.git')));
  check('removing it twice → 400', (await unDir(PKG)).status === 400);
  check('its reads are refused once it is gone from the project', (await get(`${read}/tree${q(PKG)}`)).status === 404);

  await send('POST', dirs, { path: PKG });
  const moved = await send<{ project: Project }>('PATCH', `/api/projects/${pid}`, { path: PKG });
  check(
    'making a directory the first one takes it off the others',
    moved.status === 200 && moved.body.project.path === PKG && !(moved.body.project.extraDirs ?? []).includes(PKG),
    JSON.stringify(moved.body),
  );
  const dirRows = (): number => count(db, 'SELECT COUNT(*) AS n FROM project_dirs WHERE project_id = ?', pid);
  check('the other directories are rows of their own', dirRows() === 1);
  await send('DELETE', `/api/projects/${pid}`);
  check('removing the project forgets them with it', dirRows() === 0 && existsSync(PKG) && existsSync(HOME));
  rmSync(OTHER, { recursive: true, force: true });
  rmSync(HOME, { recursive: true, force: true });

  console.log('\n19 · re-run the agents after one, from here (Amendment 102)');
  {
    sdk.query = fakeQuery as typeof sdk.query;
    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);
    // Section 18 removed the project the earlier sections used, so this one has its own.
    const rpid = (await send<{ project: { id: string } }>('POST', '/api/projects', { path: ROOT, name: 'rerun' })).body.project.id;
    const rjob = (id: string): void => {
      insertJob(db, { id, projectId: rpid, prompt: `the ${id} prompt`, isolation: 'in_place', worktreePath: ROOT, branch: 'main', status: 'working', budgetUsd: null });
    };
    const rfix = (id: string, jobId: string, a: Partial<Agent>): void => fixture(id, jobId, { projectId: rpid, ...a });
    const say = (jobId: string, agentId: string, text: string): void => {
      eventLog().emit({ projectId: rpid, jobId, agentId }, { kind: 'text', text });
    };
    type Rerun = RerunResponse & { error?: string; detail?: string };
    const rerun = (id: string) => send<Rerun>('POST', `/api/agents/${id}/rerun`, {});
    const statusOf = (id: string) => getAgent(db, id)?.status;
    const noteOf = (id: string) => {
      const p = lastStatus(id);
      return p?.kind === 'status' ? (p.error ?? null) : null;
    };

    // The pure rules first: what is after an agent, and in what order.
    const nd = (id: string, role: string, dependsOn: string[], o: Partial<RerunNode> = {}): RerunNode => ({ id, role, dependsOn, status: 'done', sdkSessionId: `s_${id}`, ...o });
    const listed = rerunPlan([nd('c', 'scribe', ['b']), nd('b', 'validator', ['a']), nd('a', 'architect', []), nd('x', 'analyst', [])], 'a', { hasReply: true });
    check('everything after it is listed in dependency order, however the job lists it, and nothing else', JSON.stringify(listed.steps.map((s) => s.role)) === '["validator","scribe"]' && listed.refusal === null, JSON.stringify(listed));
    const diamond = rerunPlan([nd('a', 'architect', []), nd('b', 'developer', ['a']), nd('c', 'reviewer', ['a']), nd('d', 'scribe', ['b', 'c'])], 'a', { hasReply: true });
    check('an agent comes after every agent it waits for', JSON.stringify(diamond.steps.map((s) => s.role)) === '["developer","reviewer","scribe"]' && JSON.stringify(diamond.steps[2]?.after) === '["developer","reviewer"]', JSON.stringify(diamond.steps));
    check('an agent with nothing after it is refused with a reason', /No agent comes after scribe/.test(rerunPlan([nd('a', 'scribe', [])], 'a', { hasReply: true }).refusal ?? ''));
    check('a running one is marked to be stopped; one that has not started is left alone', JSON.stringify(rerunPlan([nd('a', 'architect', []), nd('b', 'developer', ['a'], { status: 'working' }), nd('c', 'scribe', ['b'], { status: 'queued', sdkSessionId: null })], 'a', { hasReply: true }).steps.map((s) => [s.action, s.stops])) === '[["resume",true],["wait",false]]');
    const noteText = rerunNote(['architect'], [{ role: 'architect', reply: 'Plan v2.' }], 100_000);
    check('the note says the input changed, that nothing was reset, and carries the reply as a first prompt would', noteText.startsWith('Your input changed. architect has said something new') && noteText.includes('Nothing was reset') && noteText.includes('[architect]\nAgent: Plan v2.') && !noteText.includes('You started after'), noteText);
    check('and says it of several', rerunNote(['a', 'b'], [], 100_000).includes('a, b have said something new') && !rerunNote([], [], 100_000).includes('What each said last'));
    check('it asks for the same section a first prompt does, in one place', noteText.includes(handoffSection([{ role: 'architect', reply: 'Plan v2.' }], 100_000, 'Here is what the agents before you said, as it stands now.')));

    // One job: architect → developer → validator, and a scribe that waits for both. The
    // developer is running, as it is when you have been talking to it.
    rjob('job_rerun');
    rfix('rr_arch', 'job_rerun', { role: 'architect', status: 'done', sdkSessionId: 'sess_rr_arch', autonomy: DEFAULT_AUTONOMY });
    rfix('rr_dev', 'job_rerun', { role: 'developer', status: 'done', sdkSessionId: 'sess_rr_dev', dependsOn: ['rr_arch'], autonomy: DEFAULT_AUTONOMY });
    rfix('rr_val', 'job_rerun', { role: 'validator', status: 'done', sdkSessionId: 'sess_rr_val', dependsOn: ['rr_dev'], autonomy: DEFAULT_AUTONOMY });
    rfix('rr_doc', 'job_rerun', { role: 'analyst', status: 'done', sdkSessionId: 'sess_rr_doc', autonomy: DEFAULT_AUTONOMY });
    const base = runs.length;

    const silent = await rerun('rr_arch');
    check('an agent that has written nothing yet → 409, and says so', silent.status === 409 && /has not written a reply/.test(silent.body.detail ?? ''), JSON.stringify(silent.body));
    check('an agent that is not there → 404', (await rerun('rr_nobody')).status === 404);

    say('job_rerun', 'rr_arch', 'Plan v1.');
    say('job_rerun', 'rr_arch', 'Plan v2: the tokens expire after an hour.');
    const talk = await send('POST', '/api/agents/rr_dev/message', { text: 'start on the plan' });
    check('the developer is working', talk.status === 200 && (await until(() => runs.length === base + 1)) && statusOf('rr_dev') === 'working');
    const devOld = runs[base]!;
    // Not before the developer is running: with it done, the scribe would start at once.
    rfix('rr_scr', 'job_rerun', { role: 'scribe', status: 'queued', dependsOn: ['rr_dev', 'rr_val'], autonomy: DEFAULT_AUTONOMY });
    const nothing = await rerun('rr_scr');
    check('the last agent has nothing after it → 409, and the reason', nothing.status === 409 && /No agent comes after scribe/.test(nothing.body.detail ?? ''), JSON.stringify(nothing.body));
    check('and so has one on its own branch', (await rerun('rr_doc')).status === 409);


    const sentinel = join(ROOT, 'rerun-sentinel.txt');
    writeFileSync(sentinel, 'built by the developer\n');
    const gitBefore = `${git(['status', '--porcelain'])}\n${git(['rev-parse', 'HEAD'])}`;

    const pressed = await rerun('rr_arch');
    check('re-running from the architect → 200', pressed.status === 200 && pressed.body.from === 'architect', JSON.stringify(pressed.body));
    check(
      'it lists who: the developer (stopped first), the validator, and the scribe, which is left alone, in that order',
      JSON.stringify(pressed.body.agents?.map((a) => [a.role, a.action, a.stopped])) === '[["developer","resume",true],["validator","resume",false],["scribe","wait",false]]',
      JSON.stringify(pressed.body.agents),
    );
    check('the running developer was stopped', devOld.finished);
    check('and a second run took its place, in its own session', (await until(() => runs.length === base + 2)) && runs[base + 1]?.options.resume === 'sess_rr_dev', String(runs[base + 1]?.options.resume));
    await until(() => (runs[base + 1]?.prompts.length ?? 0) > 0);
    const devPrompt = runs[base + 1]?.prompts[0] ?? '';
    check('told its input changed', devPrompt.startsWith('Your input changed. architect has said something new'), devPrompt);
    check('with the architect’s LATEST reply, after the one before it (the whole conversation, Amendment 101)', devPrompt.includes('Agent: Plan v2: the tokens expire after an hour.') && devPrompt.lastIndexOf('Agent: Plan v2') > devPrompt.lastIndexOf('Agent: Plan v1.'), devPrompt);
    check('and that nothing was reset', devPrompt.includes('Nothing was reset'));
    check('it holds one slot: the stopped run gave its own back', sup.slots.used === 1, String(sup.slots.used));
    check('the validator waits until the developer is done again: queued, not started', statusOf('rr_val') === 'queued' && runs.length === base + 2);
    check('and says why it is queued', noteOf('rr_val') === rerunStatusNote('architect') && noteOf('rr_val') === 're-running after architect, whose reply changed', String(noteOf('rr_val')));
    check('the scribe, which had not started, is untouched', statusOf('rr_scr') === 'queued' && getAgent(db, 'rr_scr')?.sdkSessionId === null);
    check('the agent on its own branch is untouched', statusOf('rr_doc') === 'done');
    check(
      'nothing in the worktree was touched: the files, the index and the commit are as they were',
      readFileSync(sentinel, 'utf8') === 'built by the developer\n' && `${git(['status', '--porcelain'])}\n${git(['rev-parse', 'HEAD'])}` === gitBefore,
    );
    check('the session ids are the ones they had', getAgent(db, 'rr_dev')?.sdkSessionId === 'sess_rr_dev' && getAgent(db, 'rr_val')?.sdkSessionId === 'sess_rr_val');

    say('job_rerun', 'rr_dev', 'Fixed it against plan v2.');
    // The note told it to hand off again (Amendment 104); the validator and the scribe wait for that.
    handOffAs('rr_dev', 'Fixed against plan v2; the tests are in tests/auth.test.ts.');
    runs[base + 1]?.finish({ cost: 0, reason: 'completed' });
    check('once the developer is done, the validator resumes in its own session', (await until(() => runs.length === base + 3)) && runs[base + 2]?.options.resume === 'sess_rr_val', String(runs[base + 2]?.options.resume));
    await until(() => (runs[base + 2]?.prompts.length ?? 0) > 0);
    const valPrompt = runs[base + 2]?.prompts[0] ?? '';
    check('told the developer’s NEW reply, which it did not have when you pressed the button', valPrompt.includes('developer has said something new') && valPrompt.includes('Agent: Fixed it against plan v2.'), valPrompt);
    check('and the scribe still waits', statusOf('rr_scr') === 'queued' && runs.length === base + 3);
    say('job_rerun', 'rr_val', 'Checked again: green.');
    handOffAs('rr_val');
    runs[base + 2]?.finish({ cost: 0, reason: 'completed' });
    check('then the scribe, which never ran, starts as it would have: from its prompt', (await until(() => runs.length === base + 4)) && !runs[base + 3]?.options.resume);
    await until(() => (runs[base + 3]?.prompts.length ?? 0) > 0);
    const scrPrompt = runs[base + 3]?.prompts[0] ?? '';
    check('with what the developer and the validator said last', scrPrompt.includes('[developer]') && scrPrompt.includes('Agent: Fixed it against plan v2.') && scrPrompt.includes('[validator]') && scrPrompt.includes('Agent: Checked again: green.') && !scrPrompt.includes('Your input changed'), scrPrompt);
    runs[base + 3]?.finish({ cost: 0, reason: 'completed' });
    check('and the job finishes', await until(() => getJob(db, 'job_rerun')?.status === 'done'), String(getJob(db, 'job_rerun')?.status));
    rmSync(sentinel, { force: true });

    // Refused: nothing is stopped, queued or started.
    const refusedAt = runs.length;
    rjob('job_rerun_no');
    rfix('rn_arch', 'job_rerun_no', { role: 'architect', status: 'working', sdkSessionId: 'sess_rn_arch', autonomy: DEFAULT_AUTONOMY });
    rfix('rn_dev', 'job_rerun_no', { role: 'developer', status: 'done', sdkSessionId: 'sess_rn_dev', dependsOn: ['rn_arch'], autonomy: DEFAULT_AUTONOMY });
    say('job_rerun_no', 'rn_arch', 'A draft.');
    const early = await rerun('rn_arch');
    check('while the agent is still working → 409, to wait for its reply', early.status === 409 && /architect is still working\. Re-run once it has finished/.test(early.body.detail ?? ''), JSON.stringify(early.body));

    rjob('job_rerun_stop');
    rfix('rs_arch', 'job_rerun_stop', { role: 'architect', status: 'done', sdkSessionId: 'sess_rs_arch', autonomy: DEFAULT_AUTONOMY });
    rfix('rs_dev', 'job_rerun_stop', { role: 'developer', status: 'stopped', sdkSessionId: 'sess_rs_dev', dependsOn: ['rs_arch'], autonomy: DEFAULT_AUTONOMY });
    rfix('rs_val', 'job_rerun_stop', { role: 'validator', status: 'done', sdkSessionId: 'sess_rs_val', dependsOn: ['rs_dev'], autonomy: DEFAULT_AUTONOMY });
    say('job_rerun_stop', 'rs_arch', 'The plan.');
    const stoppedOne = await rerun('rs_arch');
    check('an agent after it that was stopped → 409, to remove it first', stoppedOne.status === 409 && /developer was stopped.*Remove it from the stack first/.test(stoppedOne.body.detail ?? ''), JSON.stringify(stoppedOne.body));
    check('and the validator behind it was not queued', statusOf('rs_val') === 'done');

    // Two after it, one of them at twice its budget: both go again, since no budget refuses (Amendment 180).
    rjob('job_rerun_cap');
    rfix('rc_arch', 'job_rerun_cap', { role: 'architect', status: 'done', sdkSessionId: 'sess_rc_arch', autonomy: DEFAULT_AUTONOMY });
    rfix('rc_dev', 'job_rerun_cap', { role: 'developer', status: 'blocked', blockMode: 'parked', sdkSessionId: 'sess_rc_dev', dependsOn: ['rc_arch'], autonomy: DEFAULT_AUTONOMY });
    rfix('rc_val', 'job_rerun_cap', { role: 'validator', status: 'done', sdkSessionId: 'sess_rc_val', dependsOn: ['rc_dev'], costUsd: 50 });
    const ASKED = { id: 'toolu_rc', name: 'Bash', input: { command: 'make soak' } };
    finishRun(db, startRun(db, 'rc_dev', 'sess_rc_dev'), { terminalReason: 'tool_deferred', deferredTool: ASKED });
    insertRequest(db, {
      id: 'req_rc',
      agentId: 'rc_dev',
      jobId: 'job_rerun_cap',
      projectId: rpid,
      kind: 'permission',
      blockMode: 'parked',
      toolName: 'Bash',
      toolUseId: 'toolu_rc',
      input: { command: 'make soak' },
      label: 'run make soak',
      createdAt: nowIso(),
    });
    say('job_rerun_cap', 'rc_arch', 'The plan, revised.');
    check('the validator is at twice its $25 budget', budgetState(getAgent(db, 'rc_val')!) === 'over');
    const raised = await rerun('rc_arch');
    check('one of them at twice its budget → 200 all the same, with no raise first', raised.status === 200 && raised.body.agents?.length === 2, JSON.stringify(raised.body));
    check('the question the parked developer was asked about the old input is cancelled', openRequestsForAgent(db, 'rc_dev').length === 0);
    check('and it resumes with the note, where a parked call would have been re-offered with nothing', (await until(() => runs.length === refusedAt + 1)) && runs[refusedAt]?.options.resume === 'sess_rc_dev');
    await until(() => (runs[refusedAt]?.prompts.length ?? 0) > 0);
    check('told its input changed', (runs[refusedAt]?.prompts[0] ?? '').includes('Agent: The plan, revised.'), runs[refusedAt]?.prompts[0]);
    handOffAs('rc_dev');
    runs[refusedAt]?.finish({ cost: 0, reason: 'completed' });
    check('and the validator follows it', (await until(() => runs.length === refusedAt + 2)) && runs[refusedAt + 1]?.options.resume === 'sess_rc_val');
    runs[refusedAt + 1]?.finish({ cost: 0, reason: 'completed' });
    check('and the job finishes', await until(() => getJob(db, 'job_rerun_cap')?.status === 'done'), String(getJob(db, 'job_rerun_cap')?.status));

    // An orchestrator after it, with a helper still working on the old input.
    const atOrch = runs.length;
    rjob('job_rerun_orch');
    rfix('ro_arch', 'job_rerun_orch', { role: 'architect', status: 'done', sdkSessionId: 'sess_ro_arch', autonomy: DEFAULT_AUTONOMY });
    rfix('ro_orch', 'job_rerun_orch', { role: 'developer', status: 'queued', sdkSessionId: 'sess_ro_orch', helperCap: 1, dependsOn: ['ro_arch', 'ro_helper'], autonomy: DEFAULT_AUTONOMY });
    rfix('ro_helper', 'job_rerun_orch', { role: 'developer-helper-1', status: 'working', sdkSessionId: 'sess_ro_helper', parentId: 'ro_orch', autonomy: DEFAULT_AUTONOMY });
    say('job_rerun_orch', 'ro_arch', 'The plan, again.');
    say('job_rerun_orch', 'ro_helper', 'Half of the tokens work.');
    const orch = await rerun('ro_arch');
    check('an orchestrator is re-run, and its working helper is stopped with it', orch.status === 200 && statusOf('ro_helper') === 'stopped', JSON.stringify(orch.body));
    check('the orchestrator resumes in its own session', (await until(() => runs.length === atOrch + 1)) && runs[atOrch]?.options.resume === 'sess_ro_orch');
    await until(() => (runs[atOrch]?.prompts.length ?? 0) > 0);
    const orchPrompt = runs[atOrch]?.prompts[0] ?? '';
    check('told its input changed, and that the helper was stopped, with what it had said', orchPrompt.includes('Your input changed') && orchPrompt.includes('[developer-helper-1 — stopped, so it may not have finished its part]\nAgent: Half of the tokens work.'), orchPrompt);
    runs[atOrch]?.finish({ cost: 0, reason: 'completed' });
    await until(() => getJob(db, 'job_rerun_orch')?.status === 'done');

    // One that failed before it had a session starts from its prompt, which carries the new reply.
    const atFail = runs.length;
    rjob('job_rerun_fail');
    rfix('rf_arch', 'job_rerun_fail', { role: 'architect', status: 'done', sdkSessionId: 'sess_rf_arch', autonomy: DEFAULT_AUTONOMY });
    rfix('rf_dev', 'job_rerun_fail', { role: 'developer', status: 'failed', sdkSessionId: null, dependsOn: ['rf_arch'], autonomy: DEFAULT_AUTONOMY });
    say('job_rerun_fail', 'rf_arch', 'The plan, third time.');
    const failed = await rerun('rf_arch');
    check('one that failed before it had a session is started again', failed.status === 200 && failed.body.agents?.[0]?.action === 'start', JSON.stringify(failed.body));
    check('from its prompt, not a resume, and with the new reply', (await until(() => runs.length === atFail + 1)) && !runs[atFail]?.options.resume && (await until(() => (runs[atFail]?.prompts.length ?? 0) > 0)) && (runs[atFail]?.prompts[0] ?? '').includes('Agent: The plan, third time.'), runs[atFail]?.prompts[0]);
    runs[atFail]?.finish({ cost: 0, reason: 'completed' });
    await until(() => getJob(db, 'job_rerun_fail')?.status === 'done');

    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);
    sdk.query = realQuery;
  }

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n20 · an agent hands off only by saying so: the hand_off tool (Amendment 104)');
  {
    sdk.query = fakeQuery as typeof sdk.query;
    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);
    // The project the earlier sections used is gone (section 18), and 19's is the same folder.
    const hpid = (await send<{ project: { id: string } }>('POST', '/api/projects', { path: ROOT, name: 'handoff' })).body.project.id;
    const hjobRow = (id: string): void => {
      insertJob(db, { id, projectId: hpid, prompt: `the ${id} prompt`, isolation: 'in_place', worktreePath: ROOT, branch: 'main', status: 'working', budgetUsd: null });
    };
    const hfix = (id: string, jobId: string, a: Partial<Agent>): void => fixture(id, jobId, { projectId: hpid, ...a });

    // The pure rules: who has agents waiting for it, and so who is given the tool.
    const shape = [
      { id: 'o', dependsOn: ['h'], parentId: null },
      { id: 'h', dependsOn: [] as string[], parentId: 'o' },
      { id: 'n', dependsOn: ['o'], parentId: null },
    ];
    check('the agents that wait for one are the ones its hand_off is for', waitersOf('o', shape).map((a) => a.id).join() === 'n');
    check('an orchestrator is not one: it waits for its helpers by another road (Amendment 51)', waitersOf('h', shape).length === 0);
    check('and an agent nobody waits for has none', waitersOf('n', shape).length === 0);
    const names = (a: Parameters<typeof toolsFor>[0]): string => toolsFor(a).map((t) => t.name).join();
    check(
      'start_helper and list_helpers go to an orchestrator, hand_off to an agent others wait for, both to one that is both, and none to the last agent',
      names({ helperCap: 2 }) === 'start_helper,list_helpers' && names({ handOff: true }) === 'hand_off' &&
        names({ helperCap: 2, handOff: true }) === 'start_helper,list_helpers,hand_off' && names({}) === '' && names({ helperCap: 0, handOff: false }) === '',
    );
    const schema = MCP_TOOLS.find((t) => t.name === 'hand_off')?.inputSchema as { required?: string[]; properties?: Record<string, unknown> } | undefined;
    check('hand_off takes a summary, and requires it', JSON.stringify(schema?.required) === '["summary"]' && 'summary' in (schema?.properties ?? {}));
    check('the columns are there, and an agent starts with neither', (() => {
      const cols = (db.prepare('PRAGMA table_info(agents)').all() as { name: string }[]).map((c) => c.name);
      return cols.includes('handoff_summary') && cols.includes('handoff_held');
    })());

    // A stack: architect → developer → validator, run by the real supervisor on the fake SDK.
    const hjob = 'job_handoff104';
    hjobRow(hjob);
    hfix('h_arch', hjob, { role: 'architect', status: 'queued', autonomy: DEFAULT_AUTONOMY });
    hfix('h_dev', hjob, { role: 'developer', status: 'queued', dependsOn: ['h_arch'], autonomy: DEFAULT_AUTONOMY });
    hfix('h_val', hjob, { role: 'validator', status: 'queued', dependsOn: ['h_dev'], autonomy: DEFAULT_AUTONOMY });
    const start = runs.length;
    const sayH = (agentId: string, text: string) => eventLog().emit({ projectId: hpid, jobId: hjob, agentId }, { kind: 'text', text });
    const held = () => alerts().list().filter((a) => a.kind === 'handoff_held');
    const mcp = (agentId: string, method: string, params: Record<string, unknown> = {}) =>
      send<{ result?: { content?: { text: string }[]; isError?: boolean; tools?: { name: string }[] } }>('POST', `/mcp/agents/${agentId}`, { jsonrpc: '2.0', id: 1, method, params });
    const handOffOver = async (agentId: string, summary: string) => {
      const r = (await mcp(agentId, 'tools/call', { name: 'hand_off', arguments: { summary } })).body.result;
      return { text: r?.content?.[0]?.text ?? '', isError: r?.isError === true };
    };
    const handOffRoute = (agentId: string, body: unknown) => send<{ agent?: Agent; error?: string; detail?: string }>('POST', `/api/agents/${agentId}/hand-off`, body);

    sup.pump();
    check('the architect starts, and only it', (await until(() => runs.length === start + 1)) && getAgent(db, 'h_dev')?.status === 'queued');
    const archRun = runs[start]!;
    await until(() => archRun.prompts.length > 0);
    const server = (archRun.options.mcpServers as Record<string, { type: string; url: string }> | undefined)?.['conductor'];
    check('an agent others wait for is given the Conductor tools at a URL naming it', server?.type === 'http' && /\/mcp\/agents\/h_arch$/.test(server.url), JSON.stringify(server));
    check(
      'hand_off is allowed outright, and start_helper is not: it is no orchestrator',
      own((archRun.options.allowedTools ?? []).filter((t) => t.startsWith('mcp__conductor__'))) === 'mcp__conductor__hand_off',
      JSON.stringify(archRun.options.allowedTools),
    );
    check('it is told to hand off, after how to ask and before its brief', archRun.prompts[0] === `the ${hjob} prompt\n\n${STACK_ASK_LINE}\n\n${HAND_OFF_LINE}`, archRun.prompts[0]);
    check('tools/list over the endpoint is that agent’s own: hand_off for the architect, and the general tools', JSON.stringify((await mcp('h_arch', 'tools/list')).body.result?.tools?.map((t) => t.name)) === JSON.stringify(['hand_off', ...CLAUDE_CONDUCTOR]));
    check('and only the general tools for the validator, which nobody waits for', JSON.stringify((await mcp('h_val', 'tools/list')).body.result?.tools?.map((t) => t.name)) === JSON.stringify(CLAUDE_CONDUCTOR));
    const nobody = await handOffOver('h_val', 'x');
    check('the last agent cannot hand off: there is no one to', nobody.isError && /No agent waits for you/.test(nobody.text), nobody.text);
    const blank = await handOffOver('h_arch', '   ');
    check('a hand-off needs a summary', blank.isError && /needs a summary/.test(blank.text), blank.text);
    const huge = await handOffOver('h_arch', 'x'.repeat(20_001));
    check('and not a huge one, which the next prompt would pay for', huge.isError && /20,000/.test(huge.text) && getHandoff(db, 'h_arch').summary === null, huge.text);

    // A turn that ends without hand_off holds. The agent is `done`; the others stay queued.
    sayH('h_arch', 'Plan: use JWT.');
    archRun.finish({ cost: 0, reason: 'completed' });
    check('ending its turn without hand_off: it is done, not a new status', await until(() => getAgent(db, 'h_arch')?.status === 'done'));
    await settle(150);
    check('and the developer stays queued: nothing started', getAgent(db, 'h_dev')?.status === 'queued' && runs.length === start + 1 && sup.slots.used === 0);
    check('with the hold on the agent', getHandoff(db, 'h_arch').held && getHandoff(db, 'h_arch').summary === null);
    const note1 = lastStatus('h_arch');
    check('its status event says why, for the transcript', note1?.kind === 'status' && note1.status === 'done' && note1.error === 'stopped without handing off', JSON.stringify(note1));
    const alert1 = held();
    check(
      'Needs You has it: "stopped without handing off", on the architect',
      alert1.length === 1 && alert1[0]?.agentIds.join() === 'h_arch' && alert1[0].cause === 'stopped without handing off' && alert1[0].jobId === hjob,
      JSON.stringify(alert1),
    );
    check('a page that loads now is given it', (await get<Snapshot>('/api/snapshot')).body.alerts.some((a) => a.kind === 'handoff_held' && a.agentIds[0] === 'h_arch'));
    check('it is the only alert: the developer is not "blocked", the architect did not fail', alerts().list().filter((a) => a.agentIds.some((i) => i.startsWith('h_'))).length === 1);
    check('the job is still working: it is not done while someone is waiting to be handed to', getJob(db, hjob)?.status === 'working', getJob(db, hjob)?.status);

    // It survives a restart: the alert is built from what is stored, and nothing starts by itself.
    initAlerts(db);
    sup.pump();
    await settle(150);
    check('a restart keeps the hold: the alert is still there', held().length === 1 && held()[0]?.id === alert1[0]?.id, JSON.stringify(held()));
    check('and the developer still waits', getAgent(db, 'h_dev')?.status === 'queued' && runs.length === start + 1);
    // A second connection to the same file is what a daemon that has restarted opens.
    const reopened = new DatabaseSync(process.env['CONDUCTOR_DB']!);
    const reborn = new Alerts(reopened).list().filter((a) => a.kind === 'handoff_held');
    check(
      'a daemon that opens the file afresh finds the same hold, built from nothing but what is stored',
      reborn.length === 1 && reborn[0]?.id === alert1[0]?.id && getHandoff(reopened, 'h_arch').held,
      JSON.stringify(reborn),
    );
    reopened.close();

    // Replying to it is the other way out: it works again, and is held again if it still doesn't say.
    const reply = await send<{ delivery: string }>('POST', '/api/agents/h_arch/message', { text: 'also cover the refresh tokens' });
    check('a reply resumes it', reply.body.delivery === 'resumed' && (await until(() => runs.length === start + 2)) && runs[start + 1]?.options.resume === getAgent(db, 'h_arch')?.sdkSessionId);
    check('while it works there is no hold and no alert', !getHandoff(db, 'h_arch').held && held().length === 0 && getAgent(db, 'h_arch')?.status === 'working');
    sayH('h_arch', 'Refresh tokens covered.');
    runs[start + 1]?.finish({ cost: 0, reason: 'completed' });
    check('still no hand_off: held again, and the developer still waits', (await until(() => held().length === 1)) && getAgent(db, 'h_dev')?.status === 'queued' && runs.length === start + 2);
    const alert2 = held()[0]!;
    check('a new hold is a new alert, so putting the first away would not hide it', alert2.id !== alert1[0]?.id);

    // The person hands off, with their own words.
    check('a summary that is not text → 400', (await handOffRoute('h_arch', {})).status === 400);
    check('an agent that is not there → 404', (await handOffRoute('h_nobody', { summary: 'x' })).status === 404);
    const empty = await handOffRoute('h_arch', { summary: '   ' });
    check('an empty one → 409, and it is still held', empty.status === 409 && /needs a summary/.test(empty.body.detail ?? '') && getHandoff(db, 'h_arch').held, JSON.stringify(empty.body));
    check('a huge one → 409', (await handOffRoute('h_arch', { summary: 'x'.repeat(20_001) })).status === 409);
    check('an agent that is not held cannot be handed off → 409', (await handOffRoute('h_dev', { summary: 'x' })).status === 409);
    const sent = await handOffRoute('h_arch', { summary: '  Use JWT, and refresh tokens too (edited).  ' });
    check('handing off with an edited summary → 200', sent.status === 200 && sent.body.agent?.status === 'done', JSON.stringify(sent.body));
    check('the hold and the alert are gone', !getHandoff(db, 'h_arch').held && held().length === 0);
    const note2 = lastStatus('h_arch');
    check('the transcript says a person did it', note2?.kind === 'status' && note2.error === 'handed off by you', JSON.stringify(note2));
    check('the developer starts', await until(() => runs.length === start + 3) && getAgent(db, 'h_dev')?.status === 'working');
    const devRun = runs[start + 2]!;
    await until(() => devRun.prompts.length > 0);
    const devPrompt = devRun.prompts[0] ?? '';
    check('with the summary the person edited, trimmed — not the architect’s last reply as it was', devPrompt.includes('Its summary of its work:\nUse JWT, and refresh tokens too (edited).'), devPrompt);
    check(
      'printed first, above the conversation, which is still there',
      devPrompt.indexOf('Its summary of its work:') < devPrompt.indexOf('Agent: Plan: use JWT.') && devPrompt.includes('Agent: Refresh tokens covered.'),
      devPrompt,
    );
    check('and the developer is told to hand off too, since the validator waits for it', devPrompt.includes(HAND_OFF_LINE));
    check('handing off twice is refused: it already has', (await handOffRoute('h_arch', { summary: 'again' })).status === 409);

    // The developer hands off itself, by the tool, and its turn ends: the validator starts with the summary.
    const said = await handOffOver('h_dev', 'Auth is in src/auth.ts; the tests are not written.');
    check('hand_off over the endpoint is taken, and says who starts', !said.isError && /validator will start once your turn ends/.test(said.text), said.text);
    check('the summary is kept on the agent', getHandoff(db, 'h_dev').summary === 'Auth is in src/auth.ts; the tests are not written.');
    check('and the validator does not start before the turn ends', getAgent(db, 'h_val')?.status === 'queued' && runs.length === start + 3);
    sayH('h_dev', 'Built it.');
    devRun.finish({ cost: 0, reason: 'completed' });
    check('the turn ends: the validator starts', await until(() => runs.length === start + 4) && getAgent(db, 'h_val')?.status === 'working');
    const valRun = runs[start + 3]!;
    await until(() => valRun.prompts.length > 0);
    const valPrompt = valRun.prompts[0] ?? '';
    check('with the developer’s summary first', valPrompt.includes('[developer]\nIts summary of its work:\nAuth is in src/auth.ts; the tests are not written.') && valPrompt.indexOf('Its summary of its work:') < valPrompt.indexOf('Agent: Built it.'), valPrompt);
    check('and no hold on the developer', !getHandoff(db, 'h_dev').held && held().length === 0);
    check('the last agent has only the general tools and is not told to hand off', JSON.stringify((valRun.options.allowedTools ?? []).filter((t) => t.startsWith('mcp__conductor__'))) === JSON.stringify(CLAUDE_CONDUCTOR.map((t) => `mcp__conductor__${t}`)) && !valPrompt.includes(HAND_OFF_LINE) && !(valRun.options.allowedTools ?? []).some((t) => t.includes('hand_off')), JSON.stringify(valRun.options.allowedTools));
    sayH('h_val', 'All green.');
    valRun.finish({ cost: 0, reason: 'completed' });
    check('the last agent finishes done, as it did, and nothing holds it', (await until(() => getAgent(db, 'h_val')?.status === 'done')) && !getHandoff(db, 'h_val').held && held().length === 0);
    check('and the job finishes', await until(() => getJob(db, hjob)?.status === 'done'), String(getJob(db, hjob)?.status));

    // Re-run from here (Amendment 102). You talk to the architect after it has handed off: that is a new run,
    // and nothing holds it, since the agents after it have all run.
    const chat = await send('POST', '/api/agents/h_arch/message', { text: 'actually, sessions instead of JWT' });
    check('talking to the architect after it handed off is a new run', chat.status === 200 && (await until(() => runs.length === start + 5)));
    check('its last summary was about its last run: it starts without one', getHandoff(db, 'h_arch').summary === null);
    sayH('h_arch', 'Plan v3: sessions, not JWT.');
    runs[start + 4]?.finish({ cost: 0, reason: 'completed' });
    check('and ends done, not held: the developer and the validator have run', (await until(() => getAgent(db, 'h_arch')?.status === 'done')) && !getHandoff(db, 'h_arch').held && held().length === 0);
    await until(() => getJob(db, hjob)?.status === 'done');
    const again = await send<RerunResponse & { detail?: string }>('POST', '/api/agents/h_arch/rerun', {});
    check('so the architect counts as handed off: re-run from it works', again.status === 200 && again.body.agents.map((a) => a.role).join() === 'developer,validator', JSON.stringify(again.body));
    check('the developer resumes in its own session', (await until(() => runs.length === start + 6)) && runs[start + 5]?.options.resume === getAgent(db, 'h_dev')?.sdkSessionId);
    const devAgain = runs[start + 5]!;
    await until(() => devAgain.prompts.length > 0);
    const note = devAgain.prompts[0] ?? '';
    check('told its input changed, with the new reply', note.startsWith('Your input changed.') && note.includes('Agent: Plan v3: sessions, not JWT.'), note);
    check('not the summary from before, which was about the old plan', !note.includes('edited') && getHandoff(db, 'h_dev').summary === null, note);
    check('and told to hand off again, since the validator waits for it', note.includes(HAND_OFF_LINE) && note.includes('Call it again'), note);
    sayH('h_dev', 'Switched to sessions.');
    devAgain.finish({ cost: 0, reason: 'completed' });
    check('the developer ends without hand_off: held, and the validator waits', (await until(() => held().length === 1)) && held()[0]?.agentIds[0] === 'h_dev' && getAgent(db, 'h_val')?.status === 'queued' && runs.length === start + 6);
    const refusedRerun = await send<{ detail?: string }>('POST', '/api/agents/h_dev/rerun', {});
    check('a re-run from the held one is refused, saying to hand off first', refusedRerun.status === 409 && /stopped without handing off.*Hand it off in Needs You/.test(refusedRerun.body.detail ?? ''), JSON.stringify(refusedRerun.body));
    check('the person hands off for it', (await handOffRoute('h_dev', { summary: 'Sessions are in src/session.ts.' })).status === 200);
    check('the validator resumes in its own session', (await until(() => runs.length === start + 7)) && runs[start + 6]?.options.resume === getAgent(db, 'h_val')?.sdkSessionId);
    const valAgain = runs[start + 6]!;
    await until(() => valAgain.prompts.length > 0);
    check(
      'and its re-run note carries that summary, first',
      valAgain.prompts[0]?.startsWith('Your input changed.') === true && (valAgain.prompts[0] ?? '').includes('[developer]\nIts summary of its work:\nSessions are in src/session.ts.'),
      valAgain.prompts[0],
    );
    valAgain.finish({ cost: 0, reason: 'completed' });
    check('and the job finishes', await until(() => getJob(db, hjob)?.status === 'done'), String(getJob(db, hjob)?.status));

    // A failed agent is not held: it failed, and Needs You already says so.
    hjobRow('job_handoff104_fail');
    hfix('hf_a', 'job_handoff104_fail', { role: 'architect', status: 'queued', autonomy: DEFAULT_AUTONOMY });
    hfix('hf_b', 'job_handoff104_fail', { role: 'developer', status: 'queued', dependsOn: ['hf_a'], autonomy: DEFAULT_AUTONOMY });
    const atFail = runs.length;
    sup.pump();
    await until(() => runs.length === atFail + 1);
    runs[atFail]?.finish({ cost: 0, isError: true, reason: 'error' });
    await until(() => getAgent(db, 'hf_a')?.status === 'failed');
    check('an agent that failed is failed, not held', !getHandoff(db, 'hf_a').held && held().length === 0 && alerts().list().some((a) => a.kind === 'failed' && a.agentIds[0] === 'hf_a'));

    // A restart is the likeliest reason an agent forgot: asked once, itself, before you are (Amendment 119).
    check('the restart nudge says background work was stopped with it', /background/.test(RESTART_NUDGE) && /do not end your turn/.test(RESTART_NUDGE), RESTART_NUDGE);
    hjobRow('job_handoff119');
    hfix('hr_a', 'job_handoff119', { role: 'analyst', status: 'working', sdkSessionId: 'sess_hr_a', autonomy: DEFAULT_AUTONOMY });
    hfix('hr_b', 'job_handoff119', { role: 'developer', status: 'queued', dependsOn: ['hr_a'], autonomy: DEFAULT_AUTONOMY });
    const at119 = runs.length;
    sup.reconcile();
    sup.pump();
    check('a restart resumes the analyst in its own session', await until(() => runs.slice(at119).some((r) => r.options.resume === 'sess_hr_a')));
    const hr1 = runs.slice(at119).find((r) => r.options.resume === 'sess_hr_a')!;
    await until(() => hr1.prompts.length > 0);
    check('told a restart stopped it', hr1.prompts[0] === RESTART_NUDGE, JSON.stringify(hr1.prompts));
    const before119 = runs.length;
    hr1.finish({ cost: 0, reason: 'completed' });
    check('it ends its turn without hand_off: it is asked, in the same session, not held', await until(() => runs.length === before119 + 1) && runs.at(-1)?.options.resume === 'sess_hr_a');
    const hr2 = runs.at(-1)!;
    await until(() => hr2.prompts.length > 0);
    check('and what it is told is to hand off', hr2.prompts[0] === HANDOFF_ASK, JSON.stringify(hr2.prompts));
    check(
      'meanwhile it is working, nothing is held, no alert, and the developer waits',
      getAgent(db, 'hr_a')?.status === 'working' && !getHandoff(db, 'hr_a').held && held().length === 0 && getAgent(db, 'hr_b')?.status === 'queued',
      String(getAgent(db, 'hr_a')?.status),
    );
    hr2.finish({ cost: 0, reason: 'completed' });
    check('ending that turn without it as well: it is held, as before', await until(() => getAgent(db, 'hr_a')?.status === 'done' && getHandoff(db, 'hr_a').held));
    await settle(150);
    check(
      'asked once: no third run, the developer waits, and Needs You has it',
      runs.length === before119 + 1 && getAgent(db, 'hr_b')?.status === 'queued' && held().some((a) => a.agentIds[0] === 'hr_a'),
      `${runs.length - before119} runs`,
    );

    /*
     * A decision that lands while the ask to hand off runs (`#launchWithPrompt`, Amendment 189)
     * is run once that run lets go, as after any other. One that lands in the run before the
     * ask waits for the ask's end too, rather than start a second run beside it.
     */
    const restartAsk = async (id: string, decideIn: 'restart' | 'ask'): Promise<{ at: number; mine: () => typeof runs }> => {
      hjobRow(`job_${id}`);
      hfix(`${id}_a`, `job_${id}`, { role: 'analyst', status: 'working', sdkSessionId: `sess_${id}_a`, autonomy: DEFAULT_AUTONOMY });
      hfix(`${id}_b`, `job_${id}`, { role: 'developer', status: 'queued', dependsOn: [`${id}_a`], autonomy: DEFAULT_AUTONOMY });
      const at = runs.length;
      const mine = () => runs.slice(at).filter((r) => r.options.resume === `sess_${id}_a`);
      sup.reconcile();
      sup.pump();
      await until(() => mine().length === 1 && mine()[0]!.prompts.length > 0);
      if (decideIn === 'restart') sup.resumeParked(`${id}_a`);
      mine()[0]?.finish({ cost: 0, reason: 'completed' });
      await until(() => mine().length === 2 && mine()[1]!.prompts.length > 0);
      if (decideIn === 'ask') sup.resumeParked(`${id}_a`);
      return { at, mine };
    };
    const ask189 = await restartAsk('hd189', 'ask');
    check('asked to hand off after a restart, as above', ask189.mine()[1]?.prompts[0] === HANDOFF_ASK, JSON.stringify(ask189.mine()[1]?.prompts));
    await settle(100);
    check('a decision that lands while it is asked starts nothing beside it', ask189.mine().length === 2, `${ask189.mine().length} runs`);
    ask189.mine()[1]?.finish({ cost: 0, reason: 'completed' });
    check(
      'when the ask ends, the decision runs it again, in its session (Amendment 189)',
      (await until(() => ask189.mine().length === 3)) && getAgent(db, 'hd189_a')?.status === 'working',
      `${ask189.mine().length} runs, ${getAgent(db, 'hd189_a')?.status}`,
    );
    await until(() => (ask189.mine()[2]?.prompts.length ?? 0) > 0);
    check('told what any relaunch is told, not to hand off again', ask189.mine()[2]?.prompts[0] === WAKE_NUDGE, JSON.stringify(ask189.mine()[2]?.prompts));
    ask189.mine()[2]?.finish({ cost: 0, reason: 'completed' });
    await until(() => getAgent(db, 'hd189_a')?.status === 'done');
    await settle(150);
    check(
      'once: it ends held, with no fourth run, and the developer waits',
      ask189.mine().length === 3 && getHandoff(db, 'hd189_a').held && getAgent(db, 'hd189_b')?.status === 'queued',
      `${ask189.mine().length} runs`,
    );

    const early189 = await restartAsk('he189', 'restart');
    check('a decision in the restart run: the ask still goes, alone', early189.mine()[1]?.prompts[0] === HANDOFF_ASK && sup.isBusy('he189_a'), JSON.stringify(early189.mine()[1]?.prompts));
    await settle(100);
    check('and nothing runs beside it', early189.mine().length === 2, `${early189.mine().length} runs`);
    early189.mine()[1]?.finish({ cost: 0, reason: 'completed' });
    check('the ask over, the decision runs it again', await until(() => early189.mine().length === 3), `${early189.mine().length} runs`);
    early189.mine()[2]?.finish({ cost: 0, reason: 'completed' });
    await until(() => getAgent(db, 'he189_a')?.status === 'done');
    await settle(150);
    check('once', early189.mine().length === 3, `${early189.mine().length} runs`);

    // One that does hand off after the restart is not asked, and what waits for it starts.
    hjobRow('job_handoff119_ok');
    hfix('hq_a', 'job_handoff119_ok', { role: 'analyst', status: 'working', sdkSessionId: 'sess_hq_a', autonomy: DEFAULT_AUTONOMY });
    hfix('hq_b', 'job_handoff119_ok', { role: 'developer', status: 'queued', dependsOn: ['hq_a'], autonomy: DEFAULT_AUTONOMY });
    const atOk = runs.length;
    sup.reconcile();
    sup.pump();
    await until(() => runs.slice(atOk).some((r) => r.options.resume === 'sess_hq_a'));
    const hq1 = runs.slice(atOk).find((r) => r.options.resume === 'sess_hq_a')!;
    check('it hands off', !(await handOffOver('hq_a', 'Findings are in notes.md.')).isError);
    hq1.finish({ cost: 0, reason: 'completed' });
    check('and the developer starts, with no second request to the analyst', (await until(() => getAgent(db, 'hq_b')?.status === 'working')) && !runs.slice(atOk).some((r) => r !== hq1 && r.options.resume === 'sess_hq_a'));
    check('the analyst is done and not held', getAgent(db, 'hq_a')?.status === 'done' && !getHandoff(db, 'hq_a').held);

    // Nothing that is not a restart resume is asked: an ordinary turn that ends without it is held at once
    // (the first check in this section), and a person's reply to a held agent works it again as before.

    // ── Amendment 166: a hand_off short of its closing headings is kept, and the agent is told at once ──
    check(
      'the headings are the bold names on the prompt’s "End with:" line, in order, once, without a colon',
      JSON.stringify(closingHeadingsOf('You plan.\n- **Not this**\nEnd with: **Context**, **Options** (a table), **Plan:**, **context**. If you have the `hand_off` tool, that is its `summary`.')) === '["Context","Options","Plan"]',
    );
    check(
      'none without a prompt, without the line, or with nothing bold on it',
      closingHeadingsOf(null).length === 0 && closingHeadingsOf('Be brief. **Context** first.').length === 0 && closingHeadingsOf('End with: a summary.').length === 0,
    );
    check('the last such line is the one read', closingHeadingsOf('End with: **A**\nEnd with: **B**').join() === 'B');
    const H = ['Context', 'How I checked', 'Plan'];
    check(
      'every form of heading counts: Markdown, bold, bold with a colon, a list item, plain with a colon, alone on a line, any case',
      missingHeadings('## context\nx', H).join() === 'How I checked,Plan' &&
        missingHeadings('**Context**\n- **How I checked:** make test\nPlan:\n1. do it', H).length === 0 &&
        missingHeadings('> ### CONTEXT and goals\n__How I checked__ (commands)\nplan', H).length === 0,
      JSON.stringify(missingHeadings('**Context**\n- **How I checked:** make test\nPlan:\n1. do it', H)),
    );
    check(
      'the word opening a sentence, inside one, or going on is not a heading',
      missingHeadings('Context is thin.\nWe checked how I checked it.\n## Planning\n**Plans**', H).join() === 'Context,How I checked,Plan',
      missingHeadings('Context is thin.\nWe checked how I checked it.\n## Planning\n**Plans**', H).join(),
    );
    check('no headings, nothing missing', missingHeadings('anything', []).length === 0 && missingHeadings('', []).length === 0);

    const hdJob = 'job_headings';
    hjobRow(hdJob);
    const ARCH_HD = 'You design.\n\nEnd with: **Context**, **Plan** (numbered steps). If you have the `hand_off` tool, that is its `summary`.';
    const DEV_HD = 'You build.\n\nEnd with: **Changed**, **Left undone**.';
    const hfixP = (id: string, a: Partial<Agent>, systemPrompt?: string): void => {
      insertAgent(db, {
        id, jobId: hdJob, projectId: hpid, role: 'builder', model: 'opus', sdkSessionId: null, status: 'queued', blockMode: null,
        costUsd: 0, inputTokens: 0, outputTokens: 0, dependsOn: [], autonomy: DEFAULT_AUTONOMY, ...a,
        ...(systemPrompt ? { systemPrompt } : {}),
      });
    };
    hfixP('hd_arch', { role: 'architect' }, ARCH_HD);
    hfixP('hd_dev', { role: 'developer', dependsOn: ['hd_arch'] }, DEV_HD);
    hfixP('hd_val', { role: 'validator', dependsOn: ['hd_dev'] });
    hfixP('hd_scr', { role: 'scribe', dependsOn: ['hd_val'] });
    check(
      'the wire carries the headings its prompt closes with, and nothing for an agent with none',
      JSON.stringify(getAgent(db, 'hd_arch')?.closingHeadings) === '["Context","Plan"]' && !('closingHeadings' in (getAgent(db, 'hd_val') ?? {})),
      JSON.stringify(getAgent(db, 'hd_arch')),
    );
    const atHd = runs.length;
    sup.pump();
    check('the architect starts', await until(() => runs.length === atHd + 1) && getAgent(db, 'hd_arch')?.status === 'working');
    const shortHd = await handOffOver('hd_arch', '**Context**\nThe tokens expire.');
    check(
      'one heading missing: taken, not refused, and the reply names it and asks for hand_off again',
      !shortHd.isError && /^Handed off, but your summary has no heading for Plan\. It is saved/.test(shortHd.text) && /Call hand_off again/.test(shortHd.text),
      shortHd.text,
    );
    check('the summary is saved as it was sent', getHandoff(db, 'hd_arch').summary === '**Context**\nThe tokens expire.');
    const fullHd = await handOffOver('hd_arch', '## Context\nThe tokens expire.\n\n## Plan\n1. Refresh them.');
    check(
      'every heading there: a plain OK, as before',
      !fullHd.isError && /^Handed off\. developer will start once your turn ends/.test(fullHd.text) && !/no heading/.test(fullHd.text),
      fullHd.text,
    );
    check('and the new summary replaces the first', getHandoff(db, 'hd_arch').summary === '## Context\nThe tokens expire.\n\n## Plan\n1. Refresh them.');
    runs[atHd]?.finish({ cost: 0, reason: 'completed' });
    check('the developer starts', await until(() => runs.length === atHd + 2) && getAgent(db, 'hd_dev')?.status === 'working');
    runs[atHd + 1]?.finish({ cost: 0, reason: 'completed' });
    check('it ends without hand_off: held', await until(() => getHandoff(db, 'hd_dev').held));
    const byYouHd = await handOffRoute('hd_dev', { summary: 'Changed: src/auth.ts' });
    check(
      'a person’s summary short of a heading is only warned of, on the card: the daemon takes it',
      byYouHd.status === 200 && getHandoff(db, 'hd_dev').summary === 'Changed: src/auth.ts' && !getHandoff(db, 'hd_dev').held,
      JSON.stringify(byYouHd.body),
    );
    check('the validator starts', await until(() => runs.length === atHd + 3) && getAgent(db, 'hd_val')?.status === 'working');
    const noneHd = await handOffOver('hd_val', 'All green.');
    check('no headings configured: no check, a plain OK', !noneHd.isError && /^Handed off\. scribe will start/.test(noneHd.text), noneHd.text);

    // Finishing the validator starts the scribe, so finish until nothing is left running: a run left
    // going here is a stranger in the next section's slot count.
    for (let i = 0; i < 10 && (sup.slots.used > 0 || runs.some((r) => !r.finished)); i++) {
      for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
      await settle(100);
    }
    await until(() => sup.slots.used === 0);

    /*
     * Asked with every slot taken (Amendment 168). Its own run gives its slot back first, so that is
     * when the limit came down while it ran: the ask waits for a slot, as your message would, and
     * goes in its session, as auto, once. A pause of everything holds it, being ours.
     */
    await send('PATCH', '/api/settings', { settings: { [SLOTS_KEY]: '2' } });
    hjobRow('job_handoff167');
    hjobRow('job_handoff167_busy');
    hfix('hs_a', 'job_handoff167', { role: 'analyst', status: 'working', sdkSessionId: 'sess_hs_a', autonomy: DEFAULT_AUTONOMY });
    hfix('hs_b', 'job_handoff167', { role: 'developer', status: 'queued', dependsOn: ['hs_a'], autonomy: DEFAULT_AUTONOMY });
    hfix('hs_busy', 'job_handoff167_busy', { role: 'builder', sdkSessionId: 'sess_hs_busy', autonomy: DEFAULT_AUTONOMY });
    const at167 = runs.length;
    sup.reconcile();
    sup.pump();
    await until(() => runs.slice(at167).some((r) => r.options.resume === 'sess_hs_a'));
    const hs1 = runs.slice(at167).find((r) => r.options.resume === 'sess_hs_a')!;
    await send('POST', '/api/agents/hs_busy/message', { text: 'keep busy' });
    await until(() => sup.slots.used === 2);
    await send('PATCH', '/api/settings', { settings: { [SLOTS_KEY]: '1' } });
    const before167 = runs.length;
    hs1.finish({ cost: 0, reason: 'completed' });
    await settle(150);
    check(
      'the restarted agent ends its turn without hand_off with every slot taken: the ask starts nothing, and the live count does not rise (Amendment 168)',
      runs.length === before167 && sup.slots.used === 1,
      `${runs.length - before167} new run(s), ${sup.slots.used} of ${slotLimit()}`,
    );
    const askRows = () => listScheduled(db).filter((m) => m.agentId === 'hs_a');
    const askRow = nextForSlot(db, 'hs_a');
    check(
      "it waits as a 'slot' message of Conductor's, the ask word for word",
      askRows().length === 1 && askRow?.trigger === 'slot' && askRow.synthetic && askRow.text === HANDOFF_ASK,
      JSON.stringify(askRow),
    );
    check(
      'the agent is queued, saying why; it is not held, and the developer waits',
      getAgent(db, 'hs_a')?.status === 'queued' && lastStatusNote(db, 'hs_a') === SLOT_WAIT_NOTE && !getHandoff(db, 'hs_a').held && getAgent(db, 'hs_b')?.status === 'queued',
      `${getAgent(db, 'hs_a')?.status}: ${lastStatusNote(db, 'hs_a')}`,
    );
    // The pause of everything pauses the busy one, which frees its slot: the ask, being ours, waits on.
    await sup.hold();
    await settle(150);
    check(
      'with everything paused, a freed slot does not send it',
      sup.slots.used === 0 && !runs.slice(before167).some((r) => r.options.resume === 'sess_hs_a') && askRows().length === 1 && getAgent(db, 'hs_a')?.status === 'queued',
      `${sup.slots.used} running, ${getAgent(db, 'hs_a')?.status}`,
    );
    setAgentStatus(db, 'hs_busy', 'done'); // so the release wakes only the ask, not the busy one too
    sup.release();
    check('the pause over, it goes, in its own session', await until(() => runs.slice(before167).some((r) => r.options.resume === 'sess_hs_a')));
    const hs2 = runs.slice(before167).find((r) => r.options.resume === 'sess_hs_a')!;
    await until(() => hs2.prompts.length > 0);
    const hsSaid = userTexts('hs_a').filter((p) => p.text === HANDOFF_ASK);
    check('told to hand off, shown as auto, once', hs2.prompts[0] === HANDOFF_ASK && hsSaid.length === 1 && hsSaid[0]?.synthetic === true && askRows().length === 0, JSON.stringify(hsSaid));
    check('and no more than the limit run', sup.slots.used === 1, `${sup.slots.used} of ${slotLimit()}`);
    hs2.finish({ cost: 0, reason: 'completed' });
    check('ending that turn without it as well: it is held, as before', await until(() => getAgent(db, 'hs_a')?.status === 'done' && getHandoff(db, 'hs_a').held));
    await settle(150);
    check('asked once: no third run of it', runs.slice(at167).filter((r) => r.options.resume === 'sess_hs_a').length === 2, `${runs.slice(at167).filter((r) => r.options.resume === 'sess_hs_a').length} run(s)`);
    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);
    await send('PATCH', '/api/settings', { settings: { [SLOTS_KEY]: null } });
    sdk.query = realQuery;
  }

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n21 · the hold on the wire, a re-run note that outlives a restart, real windows, and text said once (Amendment 120)');
  {
    sdk.query = fakeQuery as typeof sdk.query;
    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);
    const lpid = (await send<{ project: { id: string } }>('POST', '/api/projects', { path: ROOT, name: 'l120' })).body.project.id;
    const ljob = (id: string): void => {
      insertJob(db, { id, projectId: lpid, prompt: `the ${id} prompt`, isolation: 'in_place', worktreePath: ROOT, branch: 'main', status: 'working', budgetUsd: null });
    };
    const lfix = (id: string, jobId: string, a: Partial<Agent>): void => fixture(id, jobId, { projectId: lpid, autonomy: DEFAULT_AUTONOMY, ...a });
    const sayL = (jobId: string, agentId: string, text: string): void => {
      eventLog().emit({ projectId: lpid, jobId, agentId }, { kind: 'text', text });
    };
    const occurrences = (hay: string, needle: string): number => hay.split(needle).length - 1;

    // A second Supervisor on this database pumps every queued agent in it: nothing else may be queued.
    // (Queued behind a failed or a held agent, as 20's are, it is not started by anyone.)
    const strangers = listAgents(db)
      .filter((a) => a.status === 'queued' && a.dependsOn.every((d) => getAgent(db, d)?.status === 'done' && !getHandoff(db, d).held))
      .map((a) => a.id);
    check('nothing from the sections before is waiting to start, so a second Supervisor starts only what this one puts there (Amendment 120)', strangers.length === 0, strangers.join());

    // ── the hold, on the wire; a restart that is a second Supervisor ──────────
    const ws = await connect();
    await settle(100); // the subscription is taken on the daemon's next turn, not when the socket opens
    const jobH = 'job_l120_hold';
    ljob(jobH);
    lfix('l_arch', jobH, { role: 'architect', status: 'queued' });
    lfix('l_dev', jobH, { role: 'developer', status: 'queued', dependsOn: ['l_arch'] });
    const atH = runs.length;
    sup.pump();
    check('the architect starts, and only it', (await until(() => runs.length === atH + 1)) && getAgent(db, 'l_dev')?.status === 'queued');
    check('an agent that is not held has no such field on it (Amendment 120)', !('handoffHeld' in getAgent(db, 'l_arch')!));
    sayL(jobH, 'l_arch', 'Plan: sessions, not JWT.');
    runs[atH]!.finish({ cost: 0, reason: 'completed' });
    check('its turn ends without hand_off: done and held', await until(() => getAgent(db, 'l_arch')?.status === 'done' && getHandoff(db, 'l_arch').held));
    check('the hold is on the agent the wire carries: handoffHeld, and only while it is true (Amendment 120)', getAgent(db, 'l_arch')?.handoffHeld === true && !('handoffHeld' in getAgent(db, 'l_dev')!));
    check(
      'a page that loads now is sent it',
      (await get<Snapshot>('/api/snapshot')).body.agents.some((a) => a.id === 'l_arch' && a.handoffHeld === true),
    );
    await settle(100);
    const pushedHeld = ws.frames.filter((f): f is Extract<ServerFrame, { type: 'entities' }> => f.type === 'entities').flatMap((f) => f.agents ?? []).filter((a) => a.id === 'l_arch');
    check('and one that is open is pushed it, in the entities frame that carries the agent as it ends (Amendment 120)', pushedHeld.at(-1)?.status === 'done' && pushedHeld.at(-1)?.handoffHeld === true, JSON.stringify(pushedHeld.at(-1)));

    // The one rule, in shared: what the button is disabled with is what the daemon says.
    const heldPlan = rerunPlan(agentsForJob(db, jobH), 'l_arch', { hasReply: true });
    check(
      'rerunPlan refuses a held agent and still lists who is after it, so the button is there, disabled (Amendment 120)',
      heldPlan.steps.map((s) => s.role).join() === 'developer' && /stopped without handing off, so the agents after it haven't started\. Hand it off in Needs You first\./.test(heldPlan.refusal ?? ''),
      JSON.stringify(heldPlan),
    );
    const heldHttp = await send<{ detail?: string }>('POST', '/api/agents/l_arch/rerun', {});
    check('the daemon answers 409 with that very sentence', heldHttp.status === 409 && heldHttp.body.detail === heldPlan.refusal, JSON.stringify(heldHttp.body));
    check('nothing was stopped, queued or started', getAgent(db, 'l_dev')?.status === 'queued' && runs.length === atH + 1);
    check(
      'it is only for an agent that is done and held (Amendment 120)',
      heldRefusal({ role: 'x', status: 'done' }) === null && heldRefusal({ role: 'x', status: 'working', handoffHeld: true }) === null && heldRefusal({ role: 'x', status: 'done', handoffHeld: true }) !== null,
    );

    // A restart: a second Supervisor, on a second connection to the file, knowing only what is stored.
    const reopened = new DatabaseSync(process.env['CONDUCTOR_DB']!);
    const sup2 = new Supervisor(reopened);
    check('a daemon that opens the file afresh finds the hold on the agent it sends (Amendment 120)', getAgent(reopened, 'l_arch')?.handoffHeld === true && getHandoff(reopened, 'l_arch').held);
    sup2.pump();
    await settle(150);
    check('a second Supervisor pumping starts nothing: a held agent does not count as done there either (Amendment 120)', runs.length === atH + 1 && getAgent(reopened, 'l_dev')?.status === 'queued');
    const refusedBy2 = await sup2.rerunFrom('l_arch').then(() => null, (e: unknown) => (e instanceof Error ? e.message : String(e)));
    check('and it refuses a re-run with the same sentence', refusedBy2 === heldPlan.refusal, String(refusedBy2));
    const handed = sup2.handOffByUser('l_arch', '  Sessions, in src/session.ts.  ');
    check('a hand-off through it clears the hold and starts the developer — in the second Supervisor (Amendment 120)', handed.status === 'done' && handed.handoffHeld === undefined && (await until(() => runs.length === atH + 2)));
    const devRunL = runs[atH + 1]!;
    await until(() => devRunL.prompts.length > 0);
    check('with the summary the person sent, trimmed and first', (devRunL.prompts[0] ?? '').includes('[architect]\nIts summary of its work:\nSessions, in src/session.ts.'), devRunL.prompts[0]);
    check('the first connection to the file sees it: the field is gone and the developer works', getAgent(db, 'l_arch')?.handoffHeld === undefined && getAgent(db, 'l_dev')?.status === 'working');
    await settle(100);
    const pushedFree = ws.frames.filter((f): f is Extract<ServerFrame, { type: 'entities' }> => f.type === 'entities').flatMap((f) => f.agents ?? []).filter((a) => a.id === 'l_arch');
    check('and an open page is pushed the agent without it', pushedFree.at(-1)?.handoffHeld === undefined && pushedFree.at(-1)?.status === 'done', JSON.stringify(pushedFree.at(-1)));
    sup2.reportTurnOutcome('l_dev', { status: 'complete' });
    devRunL.finish({ cost: 0, reason: 'completed' });
    check('the developer, which nobody waits for, ends done', await until(() => getAgent(db, 'l_dev')?.status === 'done'));
    reopened.close();
    ws.close();

    // ── the re-run note, in the row, so a restart between the press and the start keeps it ──
    const jobN = 'job_l120_note';
    ljob(jobN);
    lfix('n_arch', jobN, { role: 'architect', status: 'done', sdkSessionId: 'sess_n_arch' });
    lfix('n_dev', jobN, { role: 'developer', status: 'done', sdkSessionId: 'sess_n_dev', dependsOn: ['n_arch'] });
    sayL(jobN, 'n_arch', 'Plan v1.');
    sayL(jobN, 'n_arch', 'Plan v2: the tokens expire after an hour.');
    check('no note waits for an agent that was never re-run', getRerunPending(db, 'n_dev') === null && getRerunPending(db, 'n_arch') === null);
    // One Supervisor presses the button with everything held, so nothing starts before the "restart".
    const supA = new Supervisor(db);
    await supA.hold();
    const atN = runs.length;
    const pressed = await supA.rerunFrom('n_arch');
    check('the button is pressed: the developer is queued, to go again', pressed.agents.length === 1 && pressed.agents[0]?.action === 'resume' && getAgent(db, 'n_dev')?.status === 'queued');
    check('and nothing started, as this Supervisor is held', runs.length === atN);
    check('the note is in the row, not in memory: the roles whose reply changed (Amendment 120)', JSON.stringify(getRerunPending(db, 'n_dev')) === '["architect"]', JSON.stringify(getRerunPending(db, 'n_dev')));
    check('and the agent that was pressed from has none', getRerunPending(db, 'n_arch') === null);
    const reopened2 = new DatabaseSync(process.env['CONDUCTOR_DB']!);
    check('a daemon that opens the file afresh still finds it', JSON.stringify(getRerunPending(reopened2, 'n_dev')) === '["architect"]');
    const supB = new Supervisor(reopened2);
    supB.pump();
    check('the new Supervisor resumes the developer in its own session', (await until(() => runs.length === atN + 1)) && runs[atN]?.options.resume === 'sess_n_dev', String(runs[atN]?.options.resume));
    await until(() => (runs[atN]?.prompts.length ?? 0) > 0);
    const noteL = runs[atN]?.prompts[0] ?? '';
    check(
      'with the note the press made, not the usual wake nudge: input changed, and the architect’s latest reply (Amendment 120)',
      noteL.startsWith('Your input changed. architect has said something new') && noteL.includes('Agent: Plan v2: the tokens expire after an hour.') && noteL !== WAKE_NUDGE,
      noteL,
    );
    check('it is taken: the column is empty again, so a second resume gets no stale note', getRerunPending(db, 'n_dev') === null);
    supB.reportTurnOutcome('n_dev', { status: 'complete' });
    runs[atN]?.finish({ cost: 0, reason: 'completed' });
    check('and the developer ends done', await until(() => getAgent(db, 'n_dev')?.status === 'done'));
    reopened2.close();
    // Terminating an agent takes a waiting note away with it.
    lfix('n_dev2', jobN, { role: 'validator', status: 'queued', sdkSessionId: 'sess_n_dev2', dependsOn: ['n_dev'] });
    setRerunPending(db, 'n_dev2', ['developer']);
    await sup.terminateAgent('n_dev2');
    check('terminating an agent clears a note waiting for it', getRerunPending(db, 'n_dev2') === null && getAgent(db, 'n_dev2')?.status === 'stopped');

    // ── real windows: where they come from, and a cap that follows them ──────
    forgetWindows();
    copilotSdk.fetchOpenRouterModels = async () => ({
      data: [
        { id: 'vendor/big', name: 'Big', context_length: 1_000_000 },
        { id: 'vendor/small', name: 'Small', context_length: 8_192 },
        { id: 'vendor/none', name: 'None' },
        { id: 'vendor/zero', name: 'Zero', context_length: 0 },
      ],
    });
    const orList = await openRouterModels(true);
    copilotSdk.fetchOpenRouterModels = () => Promise.reject(new Error('verify asked OpenRouter'));
    check('OpenRouter’s list is as it was (Amendment 120)', JSON.stringify(orList.map((m) => m.id)) === '["vendor/big","vendor/small","vendor/none","vendor/zero"]');
    check(
      'and its context_length is kept for each model that has one, by provider (Amendment 120)',
      reportedWindow('openrouter', 'vendor/big') === 1_000_000 && reportedWindow('openrouter', 'vendor/small') === 8_192 && reportedWindow('openrouter', 'vendor/none') === undefined &&
        reportedWindow('openrouter', 'vendor/zero') === undefined && reportedWindow('copilot', 'vendor/big') === undefined && reportedWindow('claude', 'vendor/big') === undefined,
    );
    const keptModels = fakeCopilot.models;
    fakeCopilot.models = [
      { id: 'gpt-win', name: 'GPT win', capabilities: { supports: { vision: false, reasoningEffort: false }, limits: { max_context_window_tokens: 64_000 } } },
      { id: 'gpt-nowin', name: 'No window' },
    ] as never;
    const cpList = await copilotModels();
    fakeCopilot.models = keptModels;
    check('Copilot’s list is as it was, and its max_context_window_tokens is kept (Amendment 120)', cpList.map((m) => m.id).join() === 'gpt-win,gpt-nowin' && reportedWindow('copilot', 'gpt-win') === 64_000 && reportedWindow('copilot', 'gpt-nowin') === undefined);
    const gwBefore = { gateway: modelSources.gateway, claudeCode: modelSources.claudeCode };
    modelSources.gateway = async () => ({ host: 'gw.test', models: [{ id: 'claude-win-l120', contextTokens: 50_000 }, { id: 'claude-nowin-l120' }] });
    modelSources.claudeCode = async () => [];
    forgetCatalog();
    await catalog(true);
    modelSources.gateway = gwBefore.gateway;
    modelSources.claudeCode = gwBefore.claudeCode;
    forgetCatalog();
    check('the gateway’s max_input_tokens is kept for Claude, and a model it does not say for has none (Amendment 120)', reportedWindow('claude', 'claude-win-l120') === 50_000 && reportedWindow('claude', 'claude-nowin-l120') === undefined);
    // The gateway's answer as the Models API words it, read by the real asker from a local server.
    const gw = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        data: [
          { id: 'claude-opus-l120', display_name: 'Opus', type: 'model', max_input_tokens: 1_000_000, max_tokens: 64_000 },
          { id: 'claude-null-l120', display_name: 'Null', type: 'model', max_input_tokens: null, max_tokens: null },
          { id: 'claude-missing-l120', type: 'model' },
        ],
        has_more: false,
        first_id: 'claude-opus-l120',
        last_id: 'claude-missing-l120',
      }));
    });
    await new Promise<void>((r) => gw.listen(0, '127.0.0.1', r));
    const envWas = { base: process.env['ANTHROPIC_BASE_URL'], key: process.env['ANTHROPIC_API_KEY'] };
    process.env['ANTHROPIC_BASE_URL'] = `http://127.0.0.1:${(gw.address() as { port: number }).port}`;
    process.env['ANTHROPIC_API_KEY'] = 'verify-key-l120';
    const served = await askGateway();
    if (envWas.base === undefined) delete process.env['ANTHROPIC_BASE_URL']; else process.env['ANTHROPIC_BASE_URL'] = envWas.base;
    if (envWas.key === undefined) delete process.env['ANTHROPIC_API_KEY']; else process.env['ANTHROPIC_API_KEY'] = envWas.key;
    await new Promise<void>((r) => gw.close(() => r()));
    check(
      'read from the response as the Models API words it: max_input_tokens, and null or missing is no window (Amendment 120)',
      served.models.find((m) => m.id === 'claude-opus-l120')?.contextTokens === 1_000_000 && served.models.find((m) => m.id === 'claude-null-l120')?.contextTokens === undefined &&
        served.models.find((m) => m.id === 'claude-missing-l120')?.contextTokens === undefined && served.models.length === 3,
      JSON.stringify(served),
    );

    // A downstream agent on a model with a small window is given a quarter of THAT, not of the floor.
    const jobW = 'job_l120_win';
    ljob(jobW);
    lfix('w_up', jobW, { role: 'analyst', status: 'done', sdkSessionId: 'sess_w_up' });
    for (let i = 1; i <= 40; i++) sayL(jobW, 'w_up', `#w${String(i).padStart(2, '0')}# ${'v'.repeat(100)}`);
    recordWindows('claude', [{ id: 'claude-tiny-l120', tokens: 2_000 }]);
    lfix('w_tiny', jobW, { role: 'builder', status: 'queued', dependsOn: ['w_up'], model: 'claude-tiny-l120' });
    lfix('w_floor', jobW, { role: 'reviewer', status: 'queued', dependsOn: ['w_up'], model: 'claude-other-l120' });
    const atW = runs.length;
    sup.pump();
    check('both start', await until(() => runs.length === atW + 2));
    const tinyRun = runs.slice(atW).find((r) => r.options.model === 'claude-tiny-l120')!;
    const floorRun = runs.slice(atW).find((r) => r.options.model === 'claude-other-l120')!;
    await until(() => tinyRun.prompts.length > 0 && floorRun.prompts.length > 0);
    const tiny = tinyRun.prompts[0] ?? '';
    const floor = floorRun.prompts[0] ?? '';
    check(
      'a model whose engine reported 2,000 tokens is given about 1,500 characters: the newest, the rest said to be left out (Amendment 120)',
      tiny.includes('#w40#') && !tiny.includes('#w01#') && /the first \d+ of 40 entries are left out to fit/.test(tiny) && tiny.length < 3_500,
      `${tiny.length} characters`,
    );
    check('one with no reported window is given what the floor says — all 40 replies (Amendment 120)', floor.includes('#w01#') && floor.includes('#w40#') && !/left out to fit/.test(floor) && floor.length > 4_800, `${floor.length} characters`);
    for (const r of [tinyRun, floorRun]) r.finish({ cost: 0, reason: 'completed' });
    await until(() => getAgent(db, 'w_tiny')?.status === 'done' && getAgent(db, 'w_floor')?.status === 'done');
    forgetWindows();

    // ── a Claude result's own window, kept under the alias and the full id, across a restart (Amendment 163) ──
    const jobR = 'job_h1_run';
    ljob(jobR);
    lfix('r_run', jobR, { role: 'developer', status: 'queued', model: 'tinyrun-h1' });
    const atR = runs.length;
    sup.pump();
    check('an agent on the alias tinyrun-h1 starts (Amendment 163)', await until(() => runs.length === atR + 1));
    runs[atR]?.finish({
      cost: 0,
      reason: 'completed',
      models: {
        'claude-tinyrun-h1-20261015': { inputTokens: 10, outputTokens: 5, costUSD: 0, contextWindow: 2_000, canonicalModel: 'claude-tinyrun-h1' },
        'claude-helper-h1': { inputTokens: 1, outputTokens: 1, costUSD: 0, contextWindow: 50_000 },
        'claude-wide-h1[1m]': { inputTokens: 1, outputTokens: 1, costUSD: 0, contextWindow: 1_000_000, canonicalModel: 'claude-wide-h1' },
      },
    });
    check('and ends done', await until(() => getAgent(db, 'r_run')?.status === 'done'));
    check(
      'its result’s contextWindow is kept under the alias it was launched on and the full id, and a model it used besides under its own (Amendment 163)',
      reportedWindow('claude', 'tinyrun-h1') === 2_000 && reportedWindow('claude', 'claude-tinyrun-h1') === 2_000 && reportedWindow('claude', 'claude-tinyrun-h1-20261015') === 2_000 &&
        reportedWindow('claude', 'claude-helper-h1') === 50_000,
      `${reportedWindow('claude', 'tinyrun-h1')} ${reportedWindow('claude', 'claude-tinyrun-h1')} ${reportedWindow('claude', 'claude-helper-h1')}`,
    );
    check(
      'a [1m] entry is still not kept, under its key or its base id (Amendment 163)',
      reportedWindow('claude', 'claude-wide-h1') === undefined && reportedWindow('claude', 'claude-wide-h1[1m]') === undefined,
    );
    // A list after the run says the largest window the model can take; the run's stands.
    recordWindows('claude', [
      { id: 'claude-tinyrun-h1', tokens: 1_000_000 },
      { id: 'claude-listed-h1', tokens: 64_000 },
    ]);
    check('a model list after it does not overwrite the run’s window, and a model only the list names is kept (Amendment 163)', reportedWindow('claude', 'claude-tinyrun-h1') === 2_000 && reportedWindow('claude', 'claude-listed-h1') === 64_000);
    const keptRows = (d: DatabaseSync): string =>
      (d.prepare("SELECT model, tokens, source FROM model_windows WHERE provider = 'claude' AND model LIKE '%h1%' ORDER BY model").all() as Array<{ model: string; tokens: number; source: string }>)
        .map((r) => `${r.model}=${r.tokens}/${r.source}`)
        .join(' ');
    const reopenedW = new DatabaseSync(process.env['CONDUCTOR_DB']!);
    check(
      'each is in model_windows, read from the file afresh, with where it came from (Amendment 163, migration 270)',
      keptRows(reopenedW) === 'claude-helper-h1=50000/run claude-listed-h1=64000/list claude-tinyrun-h1=2000/run claude-tinyrun-h1-20261015=2000/run tinyrun-h1=2000/run',
      keptRows(reopenedW),
    );
    const stampOf = (): string => String(row<{ at: string }>(db.prepare("SELECT updated_at AS at FROM model_windows WHERE provider = 'claude' AND model = 'tinyrun-h1'").get())?.at);
    const stamped = stampOf();
    await settle(5);
    recordRunWindows('claude', { 'claude-tinyrun-h1': { contextWindow: 2_000 } }, 'tinyrun-h1');
    check('the same window again is not written again (Amendment 163)', stampOf() === stamped, `${stamped} → ${stampOf()}`);

    // The restart: a daemon that starts again loads what is in the file, and nothing else.
    recordWindows('openrouter', [{ id: 'vendor/memory-only-h1', tokens: 9_000 }]);
    reopenedW.prepare("DELETE FROM model_windows WHERE model = 'vendor/memory-only-h1'").run();
    const loaded = initWindows(reopenedW);
    check(
      'after a restart the windows are there before any model list is asked for: the run’s under its alias and full id, and the list’s (Amendment 163)',
      loaded >= 5 && reportedWindow('claude', 'tinyrun-h1') === 2_000 && reportedWindow('claude', 'claude-tinyrun-h1') === 2_000 && reportedWindow('claude', 'claude-listed-h1') === 64_000 &&
        reportedWindow('openrouter', 'vendor/memory-only-h1') === undefined && reportedWindow('claude', 'claude-wide-h1') === undefined,
      `${loaded} loaded`,
    );
    // And the hand-off cap uses it: a downstream agent on the alias is given a quarter of 2,000 tokens, not the floor.
    lfix('r_up', jobR, { role: 'analyst', status: 'done', sdkSessionId: 'sess_r_up' });
    for (let i = 1; i <= 40; i++) sayL(jobR, 'r_up', `#r${String(i).padStart(2, '0')}# ${'v'.repeat(100)}`);
    lfix('r_down', jobR, { role: 'builder', status: 'queued', dependsOn: ['r_up'], model: 'tinyrun-h1' });
    const atD = runs.length;
    sup.pump();
    check('the downstream agent starts', await until(() => runs.length === atD + 1));
    await until(() => (runs[atD]?.prompts.length ?? 0) > 0);
    const down = runs[atD]?.prompts[0] ?? '';
    check(
      'and its hand-off is cut to the window its alias’s run reported, after the restart (Amendment 163)',
      down.includes('#r40#') && !down.includes('#r01#') && /the first \d+ of 40 entries are left out to fit/.test(down) && down.length < 3_500,
      `${down.length} characters`,
    );
    runs[atD]?.finish({ cost: 0, reason: 'completed' });
    await until(() => getAgent(db, 'r_down')?.status === 'done');
    initWindows(db);
    reopenedW.close();
    forgetWindows();

    // ── text said once, through the real prompts ─────────────────────────────
    const jobG = 'job_l120_diamond';
    ljob(jobG);
    const PLAN_L = 'The plan: rotate the refresh tokens, keep the family id, and revoke the whole family on reuse.';
    const SUMMARY_L = 'Architect summary: sessions live in src/session.ts, nothing else changes.';
    lfix('g_p', jobG, { role: 'architect', status: 'queued' });
    lfix('g_x', jobG, { role: 'developer', status: 'queued', dependsOn: ['g_p'] });
    lfix('g_y', jobG, { role: 'validator', status: 'queued', dependsOn: ['g_p'] });
    lfix('g_z', jobG, { role: 'analyst', status: 'queued', dependsOn: ['g_p'] });
    lfix('g_r', jobG, { role: 'scribe', status: 'queued', dependsOn: ['g_x', 'g_y', 'g_z'] });
    const atG = runs.length;
    sup.pump();
    check('the architect starts', await until(() => runs.length === atG + 1));
    sayL(jobG, 'g_p', PLAN_L);
    handOffAs('g_p', SUMMARY_L);
    runs[atG]!.finish({ cost: 0, reason: 'completed' });
    check('and the three that wait for it start together', await until(() => runs.length === atG + 4));
    await until(() => runs.slice(atG + 1).every((r) => r.prompts.length > 0));
    check('each is given the architect’s part (this is what the scribe will see three times)', runs.slice(atG + 1).every((r) => (r.prompts[0] ?? '').includes(PLAN_L) && (r.prompts[0] ?? '').includes(SUMMARY_L)));
    for (const [id, role] of [['g_x', 'developer'], ['g_y', 'validator'], ['g_z', 'analyst']] as const) {
      sayL(jobG, id, `${role} finished its part and all of its checks pass.`);
      handOffAs(id, `${role} summary: done, nothing left.`);
    }
    for (const r of runs.slice(atG + 1)) r.finish({ cost: 0, reason: 'completed' });
    check('then the scribe, which waits for the three', await until(() => runs.length === atG + 5));
    await until(() => (runs[atG + 4]?.prompts.length ?? 0) > 0);
    const scribe = runs[atG + 4]?.prompts[0] ?? '';
    check('the architect’s plan is in the scribe’s prompt once, not three times (Amendment 120)', occurrences(scribe, PLAN_L) === 1, `${occurrences(scribe, PLAN_L)} times`);
    check('and so is the architect’s summary, which each of the three had been given', occurrences(scribe, SUMMARY_L) === 1, `${occurrences(scribe, SUMMARY_L)} times`);
    check('the second and third of them say where it went (Amendment 120)', occurrences(scribe, REPEAT_MARKER) >= 2, `${occurrences(scribe, REPEAT_MARKER)} markers`);
    check(
      'and everything that is their own is there: each one’s reply and each one’s summary (Amendment 120)',
      ['developer', 'validator', 'analyst'].every((r) => scribe.includes(`Agent: ${r} finished its part and all of its checks pass.`) && scribe.includes(`Its summary of its work:\n${r} summary: done, nothing left.`) && scribe.includes(`[${r}]`)),
      scribe,
    );
    runs[atG + 4]?.finish({ cost: 0, reason: 'completed' });
    check('and the job finishes', await until(() => getJob(db, jobG)?.status === 'done'), String(getJob(db, jobG)?.status));

    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);
    sdk.query = realQuery;
  }

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n22 · the Metrics tab: model usage, calls, time and errors (Amendment 122)');
  {
    type MR = import('@conductor/shared').MetricsResponse;
    const mx = await import('./metrics.js');

    // ── the arithmetic, on plain values ──
    const tk = (input: number, output: number, cacheRead = 0, costUsd = 0) => ({ input, output, cacheRead, costUsd });
    const folded = mx.foldModelUsage({
      'claude-opus-4-7[1m]': { inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 5, costUSD: 0.5, canonicalModel: 'claude-opus-4-7' },
      'claude-opus-4-7': { inputTokens: 40, outputTokens: 4, cacheReadInputTokens: 0, costUSD: 0.1 },
      'claude-haiku-4-5': { inputTokens: 7, outputTokens: 1, cacheReadInputTokens: 0, costUSD: 0.01 },
      junk: 'not an object',
    });
    check(
      "a model's raw keys that name one canonical model are one model; junk is skipped",
      folded.size === 2 && folded.get('claude-opus-4-7')?.input === 140 && folded.get('claude-haiku-4-5')?.output === 1 && mx.foldModelUsage(undefined).size === 0 && mx.foldModelUsage([1]).size === 0,
      JSON.stringify([...folded]),
    );
    const base = new Map([['m', tk(100, 20, 5, 0.5)]]);
    const grown = new Map([['m', tk(160, 35, 9, 0.8)]]);
    const asFacts = (over: Partial<Parameters<typeof mx.resultDelta>[0]> = {}): Parameters<typeof mx.resultDelta>[0] => ({
      stored: 0.5, reportedCost: 0.8, reported: grown, baseline: base, baselined: true, reportedApiMs: 9000, storedApiMs: 6000, ...over,
    });
    const cont = mx.resultDelta(asFacts());
    check(
      'a result that continues the session adds the difference, not its running total',
      cont.continued && cont.perModel.get('m')?.input === 60 && cont.perModel.get('m')?.output === 15 && cont.perModel.get('m')?.cacheRead === 4 && near(cont.perModel.get('m')?.costUsd, 0.3) && cont.apiMs === 3000 && cont.nextApiMs === 9000 && cont.nextBaseline.get('m')?.input === 160,
      JSON.stringify([...cont.perModel]),
    );
    const fresh = mx.resultDelta(asFacts({ reportedCost: 0.2, reported: new Map([['m', tk(30, 5, 0, 0.2)]]) }));
    check(
      'one that started again from zero (a lower total than was spent) is wholly new, and the baseline carries on from the sum',
      !fresh.continued && fresh.perModel.get('m')?.input === 30 && fresh.nextBaseline.get('m')?.input === 130 && fresh.apiMs === 9000 && fresh.nextApiMs === 15000,
      JSON.stringify([fresh.perModel.get('m'), fresh.nextBaseline.get('m'), fresh.apiMs, fresh.nextApiMs]),
    );
    const first = mx.resultDelta(asFacts({ baselined: false, baseline: new Map() }));
    check(
      'the first result for an agent from before metrics only sets the baseline: its totals include runs never seen',
      first.perModel.size === 0 && first.apiMs === null && first.nextBaseline.get('m')?.input === 160 && first.nextApiMs === 9000,
    );
    check(
      'but if that result started again from zero, it is all new',
      mx.resultDelta(asFacts({ baselined: false, baseline: new Map(), reportedCost: 0.1, reported: new Map([['m', tk(30, 5)]]) })).perModel.get('m')?.input === 30,
    );
    check('a total that went down on a continued session adds nothing, never a negative', mx.resultDelta(asFacts({ reported: new Map([['m', tk(90, 10, 1, 0.4)]]) })).perModel.get('m')?.input === 0);
    check('a result with no API time adds none and leaves the running total', mx.resultDelta(asFacts({ reportedApiMs: null })).apiMs === null && mx.resultDelta(asFacts({ reportedApiMs: null })).nextApiMs === 6000);
    const two = new Map([['claude-sonnet-4-6', tk(500, 100)], ['claude-haiku-4-5', tk(900, 20)]]);
    check('the run is credited to the model that did most in it; a tie goes to the agent\'s own', mx.primaryModel(two, 'sonnet') === 'claude-haiku-4-5' && mx.primaryModel(new Map([['a', tk(5, 5)], ['b', tk(5, 5)]]), 'b') === 'b' && mx.primaryModel(new Map(), 'opus') === 'opus');
    check(
      'an alias finds its model by name: opus is claude-opus-4-7[1m]; one with no match stays as it is',
      mx.matchModel('opus', ['claude-sonnet-4-6', 'claude-opus-4-7']) === 'claude-opus-4-7' && mx.matchModel('opus[1m]', ['claude-opus-4-7']) === 'claude-opus-4-7' && mx.matchModel('gpt-5', ['claude-opus-4-7']) === 'gpt-5' && mx.matchModel('default', ['x']) === 'default',
    );
    check('days are the daemon\'s local ones, across a month and a year', mx.addDays('2033-03-01', -1) === '2033-02-28' && mx.addDays('2033-01-02', -6) === '2032-12-27' && mx.rangeStart('7d', '2033-03-15', '2033-01-01') === '2033-03-09' && mx.rangeStart('today', '2033-03-15', '2033-01-01') === '2033-03-15' && mx.rangeStart('all', '2033-03-15', '2033-01-01') === '2033-01-01');

    // ── a fake query whose result carries what a real one does ──
    interface ModelFig { inputTokens: number; outputTokens: number; cacheReadInputTokens?: number; costUSD: number; canonicalModel?: string }
    interface MResult {
      cost: number;
      models?: Record<string, ModelFig>;
      turns?: number;
      apiMs?: number;
      durationMs?: number;
      usage?: { input_tokens: number; output_tokens: number };
      reason?: string;
      subtype?: string;
      isError?: boolean;
    }
    interface MRun { options: Options; finished: boolean; say(m: Record<string, unknown>): void; finish(r: MResult): void }
    const mruns: MRun[] = [];
    const metricsQuery = ({ prompt, options }: { prompt: string | AsyncIterable<SDKUserMessage>; options?: Options }): Query => {
      const inbox: Record<string, unknown>[] = [];
      let result: MResult = { cost: 0 };
      let wake: (() => void) | null = null;
      const poke = (): void => {
        wake?.();
        wake = null;
      };
      const run: MRun = {
        options: options ?? {},
        finished: false,
        say(m) {
          if (!run.finished) {
            inbox.push(m);
            poke();
          }
        },
        finish(r) {
          if (run.finished) return;
          run.finished = true;
          result = r;
          poke();
        },
      };
      mruns.push(run);
      const sessionId = options?.resume ?? `sess_metrics_${mruns.length}`;
      void (async () => {
        if (typeof prompt !== 'string') for await (const _ of prompt) void _;
      })();
      async function* messages(): AsyncGenerator<unknown> {
        yield { type: 'system', subtype: 'init', session_id: sessionId };
        for (;;) {
          while (inbox.length > 0) yield { session_id: sessionId, ...inbox.shift() };
          if (run.finished) break;
          await new Promise<void>((r) => (wake = r));
        }
        const r = result;
        if (!r.isError && (!r.subtype || r.subtype === 'success')) fakeClaudeOutcome(options);
        yield {
          type: 'result',
          subtype: r.subtype ?? (r.isError ? 'error_during_execution' : 'success'),
          is_error: r.isError ?? false,
          total_cost_usd: r.cost,
          ...(r.reason ? { terminal_reason: r.reason } : {}),
          ...(r.models ? { modelUsage: r.models } : {}),
          ...(r.turns !== undefined ? { num_turns: r.turns } : {}),
          ...(r.apiMs !== undefined ? { duration_api_ms: r.apiMs } : {}),
          ...(r.durationMs !== undefined ? { duration_ms: r.durationMs } : {}),
          usage: r.usage ?? { input_tokens: 10, output_tokens: 5 },
          session_id: sessionId,
        };
      }
      return Object.assign(messages(), {
        interrupt: async () => run.finish({ cost: 0, reason: 'aborted_streaming', isError: true, models: { 'claude-metrics-b': { inputTokens: 0, outputTokens: 0, costUSD: 0 } } }),
        setModel: async () => undefined,
      }) as unknown as Query;
    };
    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);
    sdk.query = metricsQuery as typeof sdk.query;

    const A = 'claude-metrics-a';
    const B = 'claude-metrics-b';
    const fig = (inputTokens: number, outputTokens: number, costUSD: number, cacheReadInputTokens = 0): ModelFig => ({ inputTokens, outputTokens, cacheReadInputTokens, costUSD });
    const report = async (range = 'all'): Promise<MR> => (await get<MR>(`/api/metrics?range=${range}`)).body;
    const rowOf = (r: MR, model: string, provider = 'claude') => r.models.find((m) => m.model === model && m.provider === provider);
    const usages = (id: string) => eventLog().forAgent(id).map((e) => e.payload).filter((p) => p.kind === 'usage');
    // Section 18 removed the project the earlier sections used, so this one has its own.
    const mpid = (await send<{ project: { id: string } }>('POST', '/api/projects', { path: ROOT, name: 'metrics' })).body.project.id;
    const mjob = (id: string): void => {
      insertJob(db, { id, projectId: mpid, prompt: `the ${id} prompt`, isolation: 'in_place', worktreePath: ROOT, branch: 'main', status: 'done', budgetUsd: null });
    };
    const mfix = (id: string, jobId: string, a: Partial<Agent>): void => fixture(id, jobId, { projectId: mpid, ...a });

    // ── a run adds one set of rows ──
    mjob('job_mt');
    mfix('mt_a', 'job_mt', { status: 'queued', autonomy: DEFAULT_AUTONOMY, model: 'opus' });
    sup.pump();
    await until(() => mruns.length === 1);
    const r1 = mruns[0]!;
    r1.say({ type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 5, retry_delay_ms: 1000, error_status: 529, error: 'overloaded' });
    r1.finish({
      cost: 0.5, models: { [A]: fig(1000, 200, 0.5, 50) }, turns: 4, apiMs: 8000, durationMs: 12000,
      usage: { input_tokens: 300, output_tokens: 60 }, reason: 'completed',
    });
    await until(() => getAgent(db, 'mt_a')?.status === 'done');
    await settle(50);
    let rep = await report();
    let a = rowOf(rep, A);
    check(
      'one run adds its tokens, calls, time and the dollars the engine reported, to its model',
      a?.inputTokens === 1000 && a.outputTokens === 200 && a.cacheReadTokens === 50 && near(a.costUsd ?? undefined, 0.5) && a.calls === 4 && a.apiMs === 8000 && a.timedCalls === 4 && a.timedOutputTokens === 200,
      JSON.stringify(a),
    );
    check('and counts as a run that did not fail, with its wall time and the retry it went through', a?.runs === 1 && a.failedRuns === 0 && a.runMs >= 0 && a.retries === 1, JSON.stringify(a));
    const u1 = usages('mt_a').at(-1);
    check(
      'the usage event names the model and carries calls and time (Amendment 122)',
      u1?.kind === 'usage' && u1.model === A && u1.calls === 4 && u1.durationMs === 12000 && u1.apiMs === 8000 && u1.inputTokens === 300 && u1.outputTokens === 60,
      JSON.stringify(u1),
    );
    check(
      "and the agent row holds that run's main-loop tokens, not the model's: this is why the tab does not read the rows",
      getAgent(db, 'mt_a')?.inputTokens === 300 && getAgent(db, 'mt_a')?.outputTokens === 60 && near(getAgent(db, 'mt_a')?.costUsd, 0.5),
    );
    check('the total has the dollars of an engine that reports them', near(rep.total.costUsd ?? undefined, rep.models.filter((m) => m.provider === 'claude').reduce((s, m) => s + (m.costUsd ?? 0), 0)) && rep.range === 'all');

    // ── a resumed run adds only what is new ──
    const sessionA = getAgent(db, 'mt_a')?.sdkSessionId;
    await send('POST', '/api/agents/mt_a/message', { text: 'again' });
    await until(() => mruns.length === 2);
    const r2 = mruns[1]!;
    check('the second run resumes the first one\'s session', r2.options.resume === sessionA, `${r2.options.resume} vs ${sessionA}`);
    // A resumed session's first result already carries the earlier run: running totals.
    const spent0 = costToday(db);
    r2.finish({
      cost: 0.9, models: { [A]: fig(1600, 350, 0.9, 80) }, turns: 3, apiMs: 14000, durationMs: 9000,
      usage: { input_tokens: 150, output_tokens: 40 }, reason: 'completed',
    });
    await until(() => getAgent(db, 'mt_a')?.status === 'done' && (usages('mt_a').length === 2));
    await settle(50);
    a = rowOf(await report(), A);
    check(
      'a RESUMED run adds only the difference: not 2600 in and 550 out, as summing the results would',
      a?.inputTokens === 1600 && a.outputTokens === 350 && a.cacheReadTokens === 80 && near(a.costUsd ?? undefined, 0.9),
      JSON.stringify(a),
    );
    check('with its calls and API time added once each, and a second run', a?.calls === 7 && a.apiMs === 14000 && a.timedCalls === 7 && a.runs === 2, JSON.stringify(a));
    check('today\'s spend still grew by the run\'s own $0.40, as before', near(getAgent(db, 'mt_a')?.costUsd, 0.9) && near(costToday(db) - spent0, 0.4), `${costToday(db) - spent0}`);

    // A session whose transcript kept no totals starts again from zero: that is new.
    await send('POST', '/api/agents/mt_a/message', { text: 'a third time' });
    await until(() => mruns.length === 3);
    mruns[2]!.finish({ cost: 0.2, models: { [A]: fig(100, 40, 0.2) }, turns: 2, apiMs: 3000, durationMs: 4000, reason: 'completed' });
    await until(() => getAgent(db, 'mt_a')?.status === 'done' && usages('mt_a').length === 3);
    await settle(50);
    a = rowOf(await report(), A);
    check(
      'a resumed session that started again from zero (less than was spent) is wholly new',
      a?.inputTokens === 1700 && a.outputTokens === 390 && near(a.costUsd ?? undefined, 1.1) && a.calls === 9 && a.apiMs === 17000 && a.runs === 3,
      JSON.stringify(a),
    );

    // ── a model switch splits the totals ──
    check('switching the model is for the next run', (await sup.setModel('mt_a', B)) === 'next run' && getAgent(db, 'mt_a')?.model === B);
    await send('POST', '/api/agents/mt_a/message', { text: 'on the other model' });
    await until(() => mruns.length === 4);
    // Cumulative for the session: model A as it stood, model B new.
    mruns[3]!.finish({
      cost: 1.4, models: { [A]: fig(1700, 390, 1.1, 80), [B]: fig(500, 120, 0.3) }, turns: 2, apiMs: 18500, durationMs: 5000,
      usage: { input_tokens: 500, output_tokens: 120 }, reason: 'completed',
    });
    await until(() => getAgent(db, 'mt_a')?.status === 'done' && usages('mt_a').length === 4);
    await settle(50);
    rep = await report();
    a = rowOf(rep, A);
    let b = rowOf(rep, B);
    check('model A, which did nothing this run, is as it was', a?.inputTokens === 1700 && a.outputTokens === 390 && a.calls === 9 && a.runs === 3, JSON.stringify(a));
    check(
      'model B has its own row: its tokens, dollars, and the run\'s calls, time and run',
      b?.inputTokens === 500 && b.outputTokens === 120 && near(b.costUsd ?? undefined, 0.3) && b.calls === 2 && b.apiMs === 1500 && b.runs === 1,
      JSON.stringify(b),
    );
    check('the agent row, meanwhile, says only B: the history is not in it', getAgent(db, 'mt_a')?.model === B);
    check('the usage event of that run names B', (usages('mt_a').at(-1) as { model?: string } | undefined)?.model === B);

    // ── errors: a failed run counts, your stop and a run past its budget do not ──
    const total0 = (await report()).total;
    mjob('job_mt_f');
    mfix('mt_f', 'job_mt_f', { status: 'queued', autonomy: DEFAULT_AUTONOMY, model: 'opus' });
    sup.pump();
    await until(() => mruns.length === 5);
    mruns[4]!.finish({ cost: 0.01, models: { [B]: fig(10, 2, 0.01) }, turns: 1, reason: 'error', isError: true });
    await until(() => getAgent(db, 'mt_f')?.status === 'failed');
    await settle(50);
    rep = await report();
    check('a run that ends failed is a run and a failed run, on its model', rowOf(rep, B)?.runs === 2 && rowOf(rep, B)?.failedRuns === 1 && rep.total.failedRuns === total0.failedRuns + 1, JSON.stringify(rowOf(rep, B)));

    mjob('job_mt_cap');
    mfix('mt_cap', 'job_mt_cap', { status: 'queued', autonomy: { ...DEFAULT_AUTONOMY, budgetUsd: 1 }, model: 'opus' });
    sup.pump();
    await until(() => mruns.length === 6);
    // Past its $1 budget nothing stops it (Amendment 180): it ends as it would have.
    mruns[5]!.finish({ cost: 1.2, models: { [B]: fig(20, 4, 1.2) }, turns: 1, reason: 'completed' });
    await until(() => getAgent(db, 'mt_cap')?.status === 'done');
    await settle(50);
    const afterCap = await report();
    check('a run past its budget is a run, and not a failure', rowOf(afterCap, B)?.runs === 3 && rowOf(afterCap, B)?.failedRuns === 1 && afterCap.total.failedRuns === total0.failedRuns + 1, JSON.stringify(rowOf(afterCap, B)));

    mjob('job_mt_stop');
    mfix('mt_stop', 'job_mt_stop', { status: 'queued', autonomy: DEFAULT_AUTONOMY, model: 'opus' });
    sup.pump();
    await until(() => mruns.length === 7 && getAgent(db, 'mt_stop')?.status === 'working');
    await send('POST', '/api/agents/mt_stop/terminate');
    await until(() => getAgent(db, 'mt_stop')?.status === 'stopped');
    await settle(80);
    const afterStop = await report();
    check('stopping an agent yourself is a run, and not a failure', afterStop.total.runs === afterCap.total.runs + 1 && afterStop.total.failedRuns === afterCap.total.failedRuns && getAgent(db, 'mt_stop')?.status === 'stopped', JSON.stringify([afterStop.total.runs, afterCap.total.runs]));

    // A result with no model breakdown: the main loop's own figures, on the agent's model.
    const opus0 = rowOf(await report(), 'opus');
    mjob('job_mt_n');
    mfix('mt_n', 'job_mt_n', { status: 'queued', autonomy: DEFAULT_AUTONOMY, model: 'opus' });
    sup.pump();
    await until(() => mruns.length === 8);
    mruns[7]!.finish({ cost: 0.1, turns: 1, usage: { input_tokens: 70, output_tokens: 9 }, reason: 'completed' });
    await until(() => getAgent(db, 'mt_n')?.status === 'done');
    await settle(50);
    const opus1 = rowOf(await report(), 'opus');
    check(
      'a result with no modelUsage still counts: its own tokens and dollars, on the agent\'s model',
      (opus1?.inputTokens ?? 0) - (opus0?.inputTokens ?? 0) === 70 && (opus1?.outputTokens ?? 0) - (opus0?.outputTokens ?? 0) === 9 && near((opus1?.costUsd ?? 0) - (opus0?.costUsd ?? 0), 0.1),
      JSON.stringify([opus0, opus1]),
    );

    // ── before metrics were recorded ──
    const before0 = (await report()).before;
    mjob('job_mt_old');
    mfix('mt_old', 'job_mt_old', { status: 'done', autonomy: DEFAULT_AUTONOMY, model: 'opus', sdkSessionId: 'sess_old', costUsd: 2, inputTokens: 800, outputTokens: 90 });
    const before1 = (await report()).before;
    check(
      'an agent that spent before metrics, and never ran since, is in the "before" line from its row',
      before1 !== null && before1.agents === (before0?.agents ?? 0) + 1 && near((before1.costUsd ?? 0) - (before0?.costUsd ?? 0), 2) && before1.inputTokens - (before0?.inputTokens ?? 0) === 800 && before1.outputTokens - (before0?.outputTokens ?? 0) === 90,
      JSON.stringify([before0, before1]),
    );
    check('and the other ranges do not show it', (await report('today')).before === null && (await report('7d')).before === null);
    const bBefore = rowOf(await report(), B)!;
    await send('POST', '/api/agents/mt_old/message', { text: 'continue' });
    await until(() => mruns.length === 9);
    mruns[8]!.finish({ cost: 2.6, models: { [B]: fig(5000, 700, 2.6) }, turns: 3, apiMs: 9000, durationMs: 7000, reason: 'completed' });
    await until(() => getAgent(db, 'mt_old')?.status === 'done' && usages('mt_old').length === 1);
    await settle(50);
    let repOld = await report();
    let bOld = rowOf(repOld, B)!;
    check(
      'its first result since metrics began only sets the baseline: running totals that include runs never seen are not added',
      bOld.inputTokens === bBefore.inputTokens && bOld.outputTokens === bBefore.outputTokens && near(bOld.costUsd ?? 0, bBefore.costUsd ?? 0) && bOld.apiMs === bBefore.apiMs,
      JSON.stringify([bBefore, bOld]),
    );
    check('though its calls and its run are counted', bOld.calls === bBefore.calls + 3 && bOld.runs === bBefore.runs + 1);
    check(
      'and the "before" line keeps what the row held then, not what it holds now',
      repOld.before?.agents === before1?.agents && near(repOld.before?.costUsd ?? 0, before1?.costUsd ?? 0) && repOld.before?.inputTokens === before1?.inputTokens && getAgent(db, 'mt_old')?.costUsd === 2.6,
      JSON.stringify([repOld.before, before1]),
    );
    await send('POST', '/api/agents/mt_old/message', { text: 'and again' });
    await until(() => mruns.length === 10);
    mruns[9]!.finish({ cost: 2.9, models: { [B]: fig(5600, 780, 2.9) }, turns: 2, apiMs: 10000, durationMs: 3000, reason: 'completed' });
    await until(() => getAgent(db, 'mt_old')?.status === 'done' && usages('mt_old').length === 2);
    await settle(50);
    repOld = await report();
    const bNext = rowOf(repOld, B)!;
    check(
      'from its second run on, it adds the difference like any other',
      bNext.inputTokens === bOld.inputTokens + 600 && bNext.outputTokens === bOld.outputTokens + 80 && near((bNext.costUsd ?? 0) - (bOld.costUsd ?? 0), 0.3) && bNext.apiMs === bOld.apiMs + 1000,
      JSON.stringify([bOld, bNext]),
    );
    b = bNext;

    // ── Copilot and OpenRouter: one event per call, no dollars ──
    const copilotBefore = rowOf(await report(), 'gpt-5-mini', 'copilot');
    mjob('job_mt_c');
    mfix('mt_c', 'job_mt_c', { status: 'queued', autonomy: DEFAULT_AUTONOMY, model: 'gpt-5-mini', provider: 'copilot' } as Partial<Agent>);
    sup.pump();
    await until(() => copilotSessions.some((s) => s.id === 'mt_c'));
    const cs = copilotSessions.filter((s) => s.id === 'mt_c').at(-1)!;
    cs.emit('assistant.usage', { model: 'gpt-5-mini', inputTokens: 100, outputTokens: 20, cacheReadTokens: 10, duration: 2000 });
    cs.emit('assistant.usage', { model: 'gpt-5-mini', inputTokens: 50, outputTokens: 5 });
    cs.emit('assistant.usage', { model: 'gpt-4.1', inputTokens: 30, outputTokens: 3, duration: 500 }, { agentId: 'sub1' });
    cs.emit('session.idle', {});
    await until(() => getAgent(db, 'mt_c')?.status === 'done');
    await settle(50);
    rep = await report();
    const g5 = rowOf(rep, 'gpt-5-mini', 'copilot');
    const g41 = rowOf(rep, 'gpt-4.1', 'copilot');
    check(
      'each call is a call, on the model it was made on, with its own time where the runtime gave one',
      g5 !== undefined && g5.calls === (copilotBefore?.calls ?? 0) + 2 && g5.inputTokens === (copilotBefore?.inputTokens ?? 0) + 150 && g5.outputTokens === (copilotBefore?.outputTokens ?? 0) + 25 && g5.cacheReadTokens === (copilotBefore?.cacheReadTokens ?? 0) + 10 && g5.apiMs === (copilotBefore?.apiMs ?? 0) + 2000 && g5.timedCalls === (copilotBefore?.timedCalls ?? 0) + 1 && g5.timedOutputTokens === (copilotBefore?.timedOutputTokens ?? 0) + 20,
      JSON.stringify([copilotBefore, g5]),
    );
    check('a sub-agent\'s call on another model is that model\'s', g41?.calls === 1 && g41.inputTokens === 30 && g41.apiMs === 500);
    check('the run is credited to the first model called, the agent\'s own', g5?.runs === (copilotBefore?.runs ?? 0) + 1 && (g41?.runs ?? 0) === 0);
    check('an engine that reports no dollars shows none, not $0.00', g5?.costUsd === null && g41?.costUsd === null);
    const cu = usages('mt_c');
    check(
      'its usage events carry the model, one call, and the call\'s time when it has one',
      cu[0]?.kind === 'usage' && cu[0].model === 'gpt-5-mini' && cu[0].calls === 1 && cu[0].apiMs === 2000 && cu[1]?.kind === 'usage' && cu[1].apiMs === undefined && cu[2]?.kind === 'usage' && cu[2].model === 'gpt-4.1',
      JSON.stringify(cu),
    );
    check('and the agent row is still its lifetime tokens', getAgent(db, 'mt_c')?.inputTokens === 180 && getAgent(db, 'mt_c')?.costUsd === 0);

    // ── Amendment 136: the retry rate's whole is Claude's calls, and the counts per project ──
    rep = await report();
    const claudeRows = rep.models.filter((m) => m.provider === 'claude');
    const claudeCallsSum = claudeRows.reduce((n, m) => n + m.calls, 0);
    check(
      "with Copilot in the range, the total says how many of its calls were Claude's: the retry rate's whole",
      rep.total.claudeCalls === claudeCallsSum && rep.total.claudeCalls < rep.total.calls && rep.total.calls - rep.total.claudeCalls === rep.models.filter((m) => m.provider !== 'claude').reduce((n, m) => n + m.calls, 0),
      JSON.stringify([rep.total.calls, rep.total.claudeCalls, claudeCallsSum]),
    );
    check(
      "a Claude row's Claude calls are its calls, a Copilot row's none, and every retry is on a Claude row",
      claudeRows.every((m) => m.claudeCalls === m.calls) && rep.models.filter((m) => m.provider !== 'claude').every((m) => m.claudeCalls === 0 && m.retries === 0) && (rowOf(rep, A)?.retries ?? 0) >= 1,
      JSON.stringify(rep.models.map((m) => [m.provider, m.model, m.calls, m.claudeCalls, m.retries])),
    );
    check('the all-projects report says it is for no one project', rep.project === null);

    const projRep = (await get<MR>(`/api/metrics?range=all&projectId=${mpid}`)).body;
    check("?projectId= reads that project's counts, and the answer names the project", projRep.project?.id === mpid && projRep.project.name === (await get<{ projects: Project[] }>('/api/projects')).body.projects.find((p) => p.id === mpid)?.name && projRep.range === 'all', JSON.stringify(projRep.project));
    check(
      "every run this section made was this project's agents', so its models' rows are the same in both views",
      [A, B].every((m) => JSON.stringify(rowOf(projRep, m)) === JSON.stringify(rowOf(rep, m))) && JSON.stringify(rowOf(projRep, 'gpt-4.1', 'copilot')) === JSON.stringify(rowOf(rep, 'gpt-4.1', 'copilot')),
      JSON.stringify([rowOf(projRep, A), rowOf(rep, A)]),
    );
    check('a project has no "before" line: the rows from before recording cannot say whose runs were whose', projRep.before === null && rep.before !== null);
    check('and it starts when per-project counting did, a local day', /^\d{4}-\d{2}-\d{2}$/.test(projRep.since) && projRep.since >= rep.since && projRep.from === projRep.since, JSON.stringify([projRep.since, projRep.from, rep.since]));
    check(
      'the project table has rows for the project, keyed by it, written with the daily ones',
      count(db, 'SELECT COUNT(*) AS n FROM metrics_project_daily WHERE project_id = ?', mpid) > 0 && count(db, 'SELECT COUNT(*) AS n FROM metrics_project_daily WHERE model = ?', A) === 1,
    );

    // Another project's agent, on another engine: in its project's view and the all-projects one, not in this one's.
    const { insertProject } = await import('./store.js');
    const other = insertProject(db, { path: join(ROOT, 'metrics-other'), name: 'metrics other', defaultBranch: 'main' });
    insertJob(db, { id: 'job_mt_o', projectId: other.id, prompt: 'the other prompt', isolation: 'in_place', worktreePath: ROOT, branch: 'main', status: 'done', budgetUsd: null });
    fixture('mt_o', 'job_mt_o', { projectId: other.id, status: 'done', autonomy: DEFAULT_AUTONOMY, model: 'or-metrics', provider: 'openrouter' } as Partial<Agent>);
    const otherEmpty = (await get<MR>(`/api/metrics?range=today&projectId=${other.id}`)).body;
    check('a project nothing has run in yet is an empty report, not a 404', otherEmpty.project?.id === other.id && otherEmpty.models.length === 0 && otherEmpty.total.calls === 0);
    mx.recordCall(db, { agentId: 'mt_o', model: 'or-metrics', inputTokens: 40, outputTokens: 8, cacheReadTokens: 0, durationMs: 400 });
    mx.recordCall(db, { agentId: 'mt_o', model: 'or-metrics', inputTokens: 60, outputTokens: 12, cacheReadTokens: 0 });
    mx.recordRunEnd(db, 'mt_o', 1500);
    const otherRep = (await get<MR>(`/api/metrics?range=today&projectId=${other.id}`)).body;
    const mine = (await get<MR>(`/api/metrics?range=all&projectId=${mpid}`)).body;
    const everyone = await report();
    const orRow = rowOf(otherRep, 'or-metrics', 'openrouter');
    check(
      "the other project's view has its agent's calls, tokens and run, and nothing of this project's",
      orRow?.calls === 2 && orRow.inputTokens === 100 && orRow.runs === 1 && otherRep.models.length === 1 && otherRep.total.claudeCalls === 0 && rowOf(otherRep, A) === undefined,
      JSON.stringify(otherRep.models),
    );
    check("this project's view does not have them", rowOf(mine, 'or-metrics', 'openrouter') === undefined && JSON.stringify(mine.total) === JSON.stringify(projRep.total));
    check(
      'and the all-projects view has both',
      rowOf(everyone, 'or-metrics', 'openrouter')?.calls === 2 && JSON.stringify(rowOf(everyone, A)) === JSON.stringify(rowOf(rep, A)) && everyone.total.calls === rep.total.calls + 2 && everyone.total.claudeCalls === rep.total.claudeCalls,
    );
    check('a project that is not there is a 404', (await get('/api/metrics?projectId=prj_nothere000')).status === 404);
    check(
      'a project id that is not the shape of one is a 400, and so is an empty one, or two of them',
      (await get('/api/metrics?projectId=%2E%2E%2Fx')).status === 400 && (await get('/api/metrics?projectId=')).status === 400 && (await get(`/api/metrics?projectId=${mpid}&projectId=${other.id}`)).status === 400,
    );
    check('and a bad range is still a 400 with a project', (await get(`/api/metrics?range=fortnight&projectId=${mpid}`)).status === 400);

    // ── removing the job keeps the history ──
    const keep = await report();
    const baselinesOf = (id: string): number => count(db, 'SELECT COUNT(*) AS n FROM metrics_baseline WHERE agent_id = ?', id);
    check('before the removal the agent has its running baselines', baselinesOf('mt_a') === 2);
    const gone = await send('DELETE', '/api/jobs/job_mt');
    check('the job and its agent are removed', gone.status === 200 && getAgent(db, 'mt_a') === undefined);
    const kept = await report();
    check(
      'the history is untouched: every row, every figure',
      JSON.stringify(rowOf(kept, A)) === JSON.stringify(rowOf(keep, A)) && JSON.stringify(rowOf(kept, B)) === JSON.stringify(rowOf(keep, B)) && JSON.stringify(kept.total) === JSON.stringify(keep.total) && kept.days.length === keep.days.length,
    );
    check('only the agent\'s own bookkeeping went with it', baselinesOf('mt_a') === 0 && count(db, 'SELECT COUNT(*) AS n FROM metrics_agent WHERE agent_id = ?', 'mt_a') === 0);

    // ── the route's three ranges, on days of our own ──
    const day = (iso: string) => ({ y: Number(iso.slice(0, 4)), m: Number(iso.slice(5, 7)), d: Number(iso.slice(8, 10)) });
    const put = (iso: string, input: number, extra: { calls?: number; cost?: number } = {}): void => {
      db.prepare(
        `INSERT INTO metrics_daily (day, provider, model, input_tokens, calls, runs, cost_usd) VALUES (?, 'claude', 'claude-range', ?, ?, 1, ?)`,
      ).run(iso, input, extra.calls ?? 1, extra.cost ?? 0.1);
    };
    const t = day('2033-03-15');
    setDayClock(() => new Date(t.y, t.m - 1, t.d, 12, 0, 0));
    put('2033-03-15', 10);
    put('2033-03-12', 20);
    put('2033-03-09', 30);
    put('2033-03-08', 40);
    put('2033-03-01', 50);
    const today = await report('today');
    const week = await report('7d');
    const all = await report('all');
    const only = (r: MR) => rowOf(r, 'claude-range');
    check('today is today only', only(today)?.inputTokens === 10 && today.from === '2033-03-15' && today.to === '2033-03-15' && today.days.map((d) => d.day).join() === '2033-03-15', JSON.stringify(today.days.map((d) => d.day)));
    check('7 days is today and the six before it', only(week)?.inputTokens === 60 && week.from === '2033-03-09' && week.to === '2033-03-15' && week.days.map((d) => d.day).join() === '2033-03-15,2033-03-12,2033-03-09', JSON.stringify(week.days.map((d) => d.day)));
    check('all is everything since recording began, newest day first', only(all)?.inputTokens === 150 && all.days.slice(0, 5).map((d) => d.day).join() === '2033-03-15,2033-03-12,2033-03-09,2033-03-08,2033-03-01' && all.from <= '2033-03-01', all.from);
    check('the per-day rows add up to the total', all.days.reduce((s, d) => s + d.inputTokens, 0) === all.total.inputTokens && week.days.reduce((s, d) => s + d.runs, 0) === week.total.runs);
    check('the day recording began is told, as a local day', /^\d{4}-\d{2}-\d{2}$/.test(all.since) && all.since === week.since);
    check('a range that is not one of the three is a 400', (await get('/api/metrics?range=fortnight')).status === 400);
    check('no range is today', (await get<MR>('/api/metrics')).body.range === 'today');
    db.prepare("DELETE FROM metrics_daily WHERE model = 'claude-range'").run();
    setDayClock();

    // Everything these runs left is dated today, and the run before the last has finished.
    for (const r of mruns) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);
    sdk.query = realQuery;
  }

  // ───────────────────────────────────────────────────────────────────────────
  console.log("\n23 · trying again when the model can't be reached (Amendment 123)");
  {
    // Section 21 built extra Supervisors on second connections and closed them; the retry timer
    // calls the handler the last-built Supervisor set, so point it back at the live one.
    onRetryDue(() => sup.pump());
    sdk.query = fakeQuery as typeof sdk.query;
    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);

    // ── the rules, with nothing running ──
    const failed = (httpStatus: number | null, error: string) => ({ httpStatus, error });
    const ended = (over: Partial<Parameters<typeof decideRetry>[0]> = {}) =>
      decideRetry({ isError: true, terminalReason: 'api_error', failure: failed(null, 'unknown'), userStopped: false, used: 0, ...over });
    const delays = [0, 1, 2, 3, 4].map((used) => ended({ used }));
    check(
      'five waits, in turn: 5 s, 15 s, 30 s, 60 s, 5 min',
      delays.every((v, i) => v.retry === true && v.delayMs === RETRY_DELAYS_MS[i] && v.attempt === i + 1 && v.of === 5) &&
        RETRY_DELAYS_MS.join() === '5000,15000,30000,60000,300000' && MAX_RETRIES === 5,
      JSON.stringify(delays),
    );
    check('and they read as 5 s, 15 s, 30 s, 60 s, 5 min', RETRY_DELAYS_MS.map(fmtDelay).join() === '5 s,15 s,30 s,60 s,5 min');
    // Amendment 192: it was `{"retry":false,"why":"out_of_tries"}`, and the agent failed.
    check('the sixth failure is not retried: it waits for the model to come back (Amendment 192)', JSON.stringify(ended({ used: 5 })) === '{"retry":"outage","cause":"unreachable"}', JSON.stringify(ended({ used: 5 })));
    check(
      'a login problem is not retried: a person has to fix it',
      ['authentication_failed', 'billing_error', 'account_on_hold'].every((e) => JSON.stringify(ended({ failure: failed(null, e) })) === '{"retry":false,"why":"needs_a_person"}') &&
        JSON.stringify(ended({ failure: failed(403, 'unknown') })) === '{"retry":false,"why":"needs_a_person"}',
    );
    check('a budget is no reason of its own: nothing ends a run for one (Amendment 180)', !/budget/.test(readFileSync(new URL('./retry.ts', import.meta.url), 'utf8')));
    check('your own stop or pause is not', JSON.stringify(ended({ userStopped: true })) === '{"retry":false,"why":"stopped"}');
    check('an interrupted run is not a failure', JSON.stringify(ended({ terminalReason: 'aborted_streaming' })) === '{"retry":false,"why":"interrupted"}');
    check('a run that did not end in error is not', JSON.stringify(ended({ isError: false })) === '{"retry":false,"why":"not_an_error"}');
    check(
      "nor is the agent's own limit, whatever the API last said",
      JSON.stringify(ended({ terminalReason: 'blocking_limit' })) === '{"retry":false,"why":"not_the_model"}' &&
        JSON.stringify(ended({ terminalReason: 'max_turns' })) === '{"retry":false,"why":"not_the_model"}',
    );
    check(
      'nor an error with nothing from the API behind it',
      JSON.stringify(ended({ failure: null })) === '{"retry":false,"why":"not_api"}' && JSON.stringify(ended({ failure: undefined })) === '{"retry":false,"why":"not_api"}',
    );
    check(
      'what the API says decides: no response, throttled, overloaded and a 5xx wait; a bad request or a missing model does not',
      failureCause(failed(null, 'unknown')) === 'unreachable' && failureCause(failed(429, 'rate_limit')) === 'throttled' &&
        failureCause(failed(529, 'overloaded')) === 'throttled' && failureCause(failed(503, 'unknown')) === 'server' &&
        failureCause(failed(null, 'server_error')) === 'server' && failureCause(failed(408, 'unknown')) === 'server' &&
        failureCause(failed(400, 'unknown')) === null && failureCause(failed(null, 'invalid_request')) === null &&
        failureCause(failed(404, 'model_not_found')) === null && failureCause(failed(null, 'max_output_tokens')) === null,
    );
    check('the transcript line says why and how long', retryNote('throttled', 3, 5, 30_000) === 'the model is busy — trying again in 30 s (3 of 5)');

    // ── the book, on a clock a check turns ──
    interface Timer {
      id: number;
      at: number;
      fn: () => void;
    }
    const makeClock = () => {
      let t = 1_700_000_000_000;
      let next = 1;
      let timers: Timer[] = [];
      return {
        now: () => t,
        setTimer: (fn: () => void, ms: number): unknown => {
          const id = next++;
          timers.push({ id, at: t + ms, fn });
          return id;
        },
        clearTimer: (h: unknown): void => void (timers = timers.filter((x) => x.id !== h)),
        advance(ms: number): void {
          t += ms;
          for (;;) {
            const due = timers.filter((x) => x.at <= t).sort((a, b) => a.at - b.at)[0];
            if (!due) return;
            timers = timers.filter((x) => x !== due);
            due.fn();
          }
        },
        pending: () => timers.length,
      } satisfies Clock & { advance(ms: number): void; pending(): number };
    };
    {
      const c = makeClock();
      const fired: string[] = [];
      let changes = 0;
      const book = new RetryBook(c, (id) => fired.push(id), () => (changes += 1));
      const who = { agentId: 'x', projectId: 'p', jobId: 'j', terminalReason: 'api_error', errorDetail: null };
      const verdict = (used: number) => ended({ used }) as Extract<ReturnType<typeof decideRetry>, { retry: true }>;
      const w1 = book.wait(verdict(book.used('x')), who);
      check('a wait is counted when it starts, and knows when it ends', book.used('x') === 1 && w1.attempt === 1 && w1.at === c.now() + 5_000 && book.waiting('x') === w1 && book.list().length === 1);
      c.advance(4_999);
      check('nothing fires early', fired.length === 0 && book.waiting('x') !== undefined);
      c.advance(1);
      check('at its time it fires once, and is no longer waiting', fired.join() === 'x' && book.waiting('x') === undefined && c.pending() === 0 && book.used('x') === 1);
      book.wait(verdict(book.used('x')), who);
      check('the next wait is the next delay', book.waiting('x')?.delayMs === 15_000 && book.waiting('x')?.attempt === 2);
      check('and the trouble began at the first', book.waiting('x')?.since === w1.since);
      check('retry now fires it at once and clears the timer', book.now('x') && fired.length === 2 && c.pending() === 0 && !book.now('x'));
      book.wait(verdict(book.used('x')), who);
      book.answered('x');
      check('a reply starts the count again, with the wait left alone', book.used('x') === 0 && book.waiting('x') !== undefined);
      book.cancel('x');
      check('cancelling drops the wait and its timer and keeps the count', book.waiting('x') === undefined && c.pending() === 0 && fired.length === 2);
      book.wait(verdict(0), who);
      book.wait(verdict(1), who);
      check('waiting again replaces the wait: one timer', c.pending() === 1 && book.list().length === 1);
      book.forget('x');
      check('forgetting takes the wait and the count', book.used('x') === 0 && book.list().length === 0 && c.pending() === 0 && changes > 0);
      book.wait(verdict(0), who);
      book.clear();
      c.advance(10 * 60_000);
      check('clearing (the daemon stopping) leaves no timer to fire', fired.length === 2 && c.pending() === 0);
    }

    // ── through the real supervisor and runner, on the fake SDK and a fake clock ──
    const rpid = (await send<{ project: { id: string } }>('POST', '/api/projects', { path: ROOT, name: 'retry' })).body.project.id;
    const rjob = (id: string): void => {
      insertJob(db, { id, projectId: rpid, prompt: `the ${id} prompt`, isolation: 'in_place', worktreePath: ROOT, branch: 'main', status: 'working', budgetUsd: null });
    };
    const rfix = (id: string, jobId: string, a: Partial<Agent> = {}): void => fixture(id, jobId, { projectId: rpid, status: 'queued', autonomy: DEFAULT_AUTONOMY, ...a });
    const clock = makeClock();
    resetRetryBook(clock);
    // The outage an agent whose tries are spent waits in (Amendment 192), on a clock of its own
    // that this section never turns, and a provider that doesn't answer: §35 is its check.
    resetOutages(makeClock());
    const realClaudeProbe = probes['claude'];
    probes['claude'] = async () => ({ up: false });
    const statusOf = (id: string) => eventLog().forAgent(id).map((e) => e.payload).filter((p) => p.kind === 'status').at(-1);
    const retryOf = (id: string) => {
      const p = statusOf(id);
      return p?.kind === 'status' ? p.retry : undefined;
    };
    /** The SDK says it is retrying a call, then gives up: the run ends in error. */
    const failWith = (run: FakeRun | undefined, status: number | null, error: string, reason = 'api_error'): void => {
      run?.say({ type: 'system', subtype: 'api_retry', attempt: 10, max_retries: 10, retry_delay_ms: 500, error_status: status, error });
      run?.finish({ cost: 0, isError: true, reason });
    };
    const isWaiting = (id: string): boolean => retryBook().waiting(id) !== undefined && getAgent(db, id)?.status === 'queued';
    const reconnecting = (id: string) => alerts().list().find((a) => a.kind === 'reconnecting' && a.agentIds.includes(id));

    // Each delay in turn, the sixth failure `failed`, the job live and the slot free while it waits.
    rjob('job_retry_a');
    rfix('rt_a', 'job_retry_a');
    const bell = await connect();
    // Subscribed before anything happens: a frame broadcast before the hello is not this tab's.
    await until(() => bell.frames.some((f) => f.type === 'hello'));
    const atA = runs.length;
    sup.pump();
    check('the agent starts', await until(() => runs.length === atA + 1 && getAgent(db, 'rt_a')?.status === 'working'));
    let run = runs[atA]!;
    let firstCardId: string | undefined;
    for (let i = 0; i < MAX_RETRIES; i += 1) {
      const delay = RETRY_DELAYS_MS[i]!;
      failWith(run, null, 'unknown');
      await until(() => isWaiting('rt_a'));
      const r = retryOf('rt_a');
      check(
        `failure ${i + 1}: queued, not failed, to try again in ${fmtDelay(delay)} (${i + 1} of 5)`,
        isWaiting('rt_a') && r?.attempt === i + 1 && r.of === 5 && r.delayMs === delay && r.cause === 'unreachable',
        `${getAgent(db, 'rt_a')?.status} ${JSON.stringify(r)}`,
      );
      check('…its slot is free and its job is still live', sup.slots.used === 0 && getJob(db, 'job_retry_a')?.status === 'working', `${sup.slots.used} used, job ${getJob(db, 'job_retry_a')?.status}`);
      const card = reconnecting('rt_a');
      // From the first retry (Amendment 140, Q3): it was from the second (Amendment 123).
      check(
        `…Needs You has the card: ${i + 1} of 5, at the time it will try${i === 0 ? ' (from the first retry, Amendment 140)' : ''}`,
        card?.attempt === i + 1 && card.maxRetries === 5 && card.cause === 'unreachable' && card.jobId === 'job_retry_a' && Date.parse(card.retryAt ?? '') === clock.now() + delay,
        JSON.stringify(card),
      );
      if (i === 0) {
        // A new connection is sent the log so far before what is live, so this waits for the frame rather than a fixed time.
        check('…and every tab is told at the first, so a page chimes as for any alert', await until(() => bell.frames.some((f) => f.type === 'alerts' && f.alerts.some((a) => a.kind === 'reconnecting' && a.agentIds[0] === 'rt_a' && a.attempt === 1))));
        const snap = await get<Snapshot>('/api/snapshot');
        check('…a fresh tab gets it in the snapshot', snap.body.alerts.some((a) => a.kind === 'reconnecting'), JSON.stringify(snap.body.alerts.map((a) => a.kind)));
      }
      if (i === 1) {
        check('…one card for the bout: the second retry updates it, with the same id', alerts().list().filter((a) => a.kind === 'reconnecting' && a.agentIds.includes('rt_a')).length === 1 && card?.id === firstCardId, `${card?.id} / ${firstCardId}`);
      }
      if (i === 0) firstCardId = card?.id;
      const before = runs.length;
      clock.advance(delay - 1);
      await settle(60);
      check('…nothing starts a moment early', runs.length === before && isWaiting('rt_a'));
      clock.advance(1);
      check('…at its time it resumes', await until(() => runs.length === before + 1 && getAgent(db, 'rt_a')?.status === 'working'));
      run = runs[before]!;
      await until(() => run.prompts.length > 0);
      check(
        '…in its own session, told what happened',
        run.options.resume === getAgent(db, 'rt_a')?.sdkSessionId && run.prompts[0] === RETRY_NUDGE,
        `${run.options.resume} / ${JSON.stringify(run.prompts)}`,
      );
      check('…and the card is gone', reconnecting('rt_a') === undefined);
    }
    failWith(run, null, 'unknown');
    // Amendment 192: the sixth failure was `failed`, with the job failed and a gave-up card.
    check('the sixth failure is paused, waiting for the model to come back (Amendment 192)', await until(() => getAgent(db, 'rt_a')?.status === 'paused'), String(getAgent(db, 'rt_a')?.status));
    check('…with no short wait left, in its provider\'s outage, and the job still live', retryBook().waiting('rt_a') === undefined && clock.pending() === 0 && outages().of('rt_a') === 'claude' && getJob(db, 'job_retry_a')?.status === 'working', String(getJob(db, 'job_retry_a')?.status));
    const gave = alerts().list().filter((a) => a.agentIds.includes('rt_a'));
    check('…and Needs You has the outage\'s card, with one waiting, not a gave-up one', gave.length === 1 && gave[0]?.kind === 'connection' && gave[0].waiting === 1 && gave[0].gaveUp !== true && gave[0].cause === 'unreachable', JSON.stringify(gave));
    check(
      '…and the transcript is told five times, then that it waits',
      eventLog().forAgent('rt_a').filter((e) => e.payload.kind === 'status' && e.payload.retry).length === 5 && statusOf('rt_a')?.kind === 'status' && statusOf('rt_a')?.status === 'paused' &&
        statusOf('rt_a')?.error === modelWaitNote('unreachable'),
      JSON.stringify(statusOf('rt_a')),
    );
    bell.close();

    // Continuing one that waits starts five tries again, as continuing a failed one did.
    const atA2 = runs.length;
    await send('POST', '/api/agents/rt_a/message', { text: 'try once more' });
    await until(() => runs.length === atA2 + 1);
    failWith(runs[atA2], null, 'unknown');
    await until(() => isWaiting('rt_a'));
    check('a person continuing an agent that waits for the model gets five tries again: the first wait, 5 s', retryOf('rt_a')?.attempt === 1 && retryOf('rt_a')?.delayMs === 5_000 && outages().of('rt_a') === undefined, JSON.stringify(retryOf('rt_a')));
    await send('POST', '/api/agents/rt_a/pause');
    await until(() => getAgent(db, 'rt_a')?.status === 'paused');

    // A real reply from the model starts the count again; an API error written as a reply does not.
    rjob('job_retry_c');
    rfix('rt_c', 'job_retry_c');
    const atC = runs.length;
    sup.pump();
    await until(() => runs.length === atC + 1);
    failWith(runs[atC], 429, 'rate_limit');
    await until(() => isWaiting('rt_c'));
    check('throttled waits like the rest: 5 s', retryOf('rt_c')?.cause === 'throttled' && retryOf('rt_c')?.delayMs === 5_000);
    clock.advance(5_000);
    await until(() => runs.length === atC + 2);
    failWith(runs[atC + 1], 529, 'overloaded');
    await until(() => isWaiting('rt_c') && retryOf('rt_c')?.attempt === 2);
    check('the second is 15 s', retryOf('rt_c')?.delayMs === 15_000);
    clock.advance(15_000);
    await until(() => runs.length === atC + 3);
    runs[atC + 2]?.say({ type: 'assistant', message: { content: [{ type: 'text', text: 'API Error: overloaded' }] }, error: 'overloaded' });
    runs[atC + 2]?.finish({ cost: 0, isError: true, reason: 'api_error' });
    await until(() => isWaiting('rt_c') && retryOf('rt_c')?.attempt === 3);
    check(
      "an API error written as the assistant's turn is not a reply: the third is 30 s, and it is still the API's trouble",
      retryOf('rt_c')?.attempt === 3 && retryOf('rt_c')?.delayMs === 30_000 && retryOf('rt_c')?.cause === 'throttled',
      JSON.stringify(retryOf('rt_c')),
    );
    clock.advance(30_000);
    await until(() => runs.length === atC + 4);
    runs[atC + 3]?.say({ type: 'assistant', message: { content: [{ type: 'text', text: 'back again' }] } });
    await until(() => retryBook().used('rt_c') === 0);
    check('a real reply starts the count from nothing', retryBook().used('rt_c') === 0);
    failWith(runs[atC + 3], null, 'unknown');
    await until(() => isWaiting('rt_c'));
    check('so the next failure waits 5 s again, as the first', retryOf('rt_c')?.attempt === 1 && retryOf('rt_c')?.delayMs === 5_000, JSON.stringify(retryOf('rt_c')));
    check('…and a different cause is told as it is', retryOf('rt_c')?.cause === 'unreachable');
    await send('POST', '/api/agents/rt_c/terminate');
    await until(() => getAgent(db, 'rt_c')?.status === 'stopped');
    check('stopped while it waits, nothing is left to fire', clock.pending() === 0 && retryBook().waiting('rt_c') === undefined);

    // A failed result that names a status, with no retry announced, is the API's too.
    rjob('job_retry_st');
    rfix('rt_st', 'job_retry_st');
    const atSt = runs.length;
    sup.pump();
    await until(() => runs.length === atSt + 1);
    runs[atSt]?.finish({ cost: 0, isError: true, reason: 'api_error', apiStatus: 503 });
    await until(() => isWaiting('rt_st'));
    check('a 503 on the result alone is a server error, waited out', retryOf('rt_st')?.cause === 'server', JSON.stringify(retryOf('rt_st')));
    clock.advance(5_000);
    await until(() => runs.length === atSt + 2);
    runs[atSt + 1]?.finish({ cost: 0, isError: true, reason: 'api_error', apiStatus: 400 });
    await until(() => getAgent(db, 'rt_st')?.status === 'failed');
    check('a 400 is not: the same request fails the same way', getAgent(db, 'rt_st')?.status === 'failed' && clock.pending() === 0 && getJob(db, 'job_retry_st')?.status === 'failed');

    // What is not retried.
    rjob('job_retry_n');
    const notRetried = ['rt_auth', 'rt_bill', 'rt_pause', 'rt_stop', 'rt_plain'];
    for (const id of notRetried) rfix(id, 'job_retry_n');
    const atN = runs.length;
    sup.pump();
    await until(() => runs.length === atN + notRetried.length);
    // Runs start in agent order, so the n-th new run is the n-th agent's.
    const mine = (id: string): FakeRun => runs[atN + notRetried.indexOf(id)]!;

    failWith(mine('rt_auth'), 401, 'authentication_failed');
    await until(() => getAgent(db, 'rt_auth')?.status === 'failed');
    check('a refused login is failed at once: no wait, no timer', getAgent(db, 'rt_auth')?.status === 'failed' && retryBook().waiting('rt_auth') === undefined && retryOf('rt_auth') === undefined && clock.pending() === 0);
    check('and Needs You has it as an outage that needs a person, as before', alerts().list().some((a) => a.kind === 'connection' && a.agentIds.includes('rt_auth') && a.cause === 'auth' && a.gaveUp === true));
    failWith(mine('rt_bill'), 402, 'billing_error');
    await until(() => getAgent(db, 'rt_bill')?.status === 'failed');
    check('so is a billing problem', getAgent(db, 'rt_bill')?.status === 'failed' && retryBook().waiting('rt_bill') === undefined);

    mine('rt_pause').say({ type: 'system', subtype: 'api_retry', attempt: 3, max_retries: 10, retry_delay_ms: 500, error_status: null, error: 'unknown' });
    await send('POST', '/api/agents/rt_pause/pause');
    await until(() => getAgent(db, 'rt_pause')?.status === 'paused');
    await settle(60);
    check('your own pause, with the SDK mid-retry, is a pause: no wait', getAgent(db, 'rt_pause')?.status === 'paused' && retryBook().waiting('rt_pause') === undefined);
    mine('rt_stop').say({ type: 'system', subtype: 'api_retry', attempt: 3, max_retries: 10, retry_delay_ms: 500, error_status: null, error: 'unknown' });
    await send('POST', '/api/agents/rt_stop/terminate');
    await until(() => getAgent(db, 'rt_stop')?.status === 'stopped');
    await settle(60);
    check('and your own stop is a stop', getAgent(db, 'rt_stop')?.status === 'stopped' && retryBook().waiting('rt_stop') === undefined);

    mine('rt_plain').finish({ cost: 0, isError: true, reason: 'max_turns' });
    await until(() => getAgent(db, 'rt_plain')?.status === 'failed');
    check("a failure that is not the API's is failed as before", getAgent(db, 'rt_plain')?.status === 'failed' && retryOf('rt_plain') === undefined);
    check('nothing is waiting anywhere', clock.pending() === 0 && retryBook().list().length === 0, `${clock.pending()} timers`);

    // The job stays live while one of its agents waits, and the others finishing does not settle it.
    rjob('job_retry_j');
    rfix('rt_j1', 'job_retry_j');
    rfix('rt_j2', 'job_retry_j');
    const atJ = runs.length;
    sup.pump();
    await until(() => runs.length === atJ + 2);
    failWith(runs[atJ], 500, 'server_error');
    await until(() => isWaiting('rt_j1'));
    runs[atJ + 1]?.finish({ cost: 0, reason: 'completed' });
    await until(() => getAgent(db, 'rt_j2')?.status === 'done');
    await settle(60);
    check('the other agent finishing does not settle the job while one waits', getJob(db, 'job_retry_j')?.status === 'working', String(getJob(db, 'job_retry_j')?.status));

    // retry now, and stop retrying.
    const retryNowRoute = (id: string) => send<{ error?: string; detail?: string }>('POST', `/api/agents/${id}/retry-now`);
    const stopRoute = (id: string) => send<{ agent?: Agent; error?: string; detail?: string }>('POST', `/api/agents/${id}/stop-retrying`);
    check('an agent nobody has heard of → 404', (await retryNowRoute('nobody')).status === 404 && (await stopRoute('nobody')).status === 404);
    const notWaiting = await retryNowRoute('rt_j2');
    check('retry now for one that is not waiting → 409, with why', notWaiting.status === 409 && /not waiting to retry/.test(notWaiting.body.detail ?? ''), JSON.stringify(notWaiting.body));
    check('so is stop retrying', (await stopRoute('rt_j2')).status === 409);
    check('rt_j1 has a timer', clock.pending() === 1);
    const pressed = await retryNowRoute('rt_j1');
    check('retry now → 200', pressed.status === 200);
    check('it starts at once, without the clock', await until(() => runs.length === atJ + 3 && getAgent(db, 'rt_j1')?.status === 'working'));
    await until(() => runs[atJ + 2]!.prompts.length > 0);
    check('…in its own session, told what happened', runs[atJ + 2]?.prompts[0] === RETRY_NUDGE && runs[atJ + 2]?.options.resume === getAgent(db, 'rt_j1')?.sdkSessionId);
    check('…and its timer is gone: nothing starts a second time', clock.pending() === 0 && retryBook().waiting('rt_j1') === undefined);
    clock.advance(10 * 60_000);
    await settle(60);
    check('…even when the time it had comes', runs.length === atJ + 3);
    failWith(runs[atJ + 2], 500, 'server_error');
    await until(() => isWaiting('rt_j1'));
    check('the retry now counted: the next wait is 15 s', retryOf('rt_j1')?.attempt === 2 && retryOf('rt_j1')?.delayMs === 15_000, JSON.stringify(retryOf('rt_j1')));
    const stopped2 = await stopRoute('rt_j1');
    check('stop retrying → 200, with the agent, failed', stopped2.status === 200 && stopped2.body.agent?.status === 'failed' && getAgent(db, 'rt_j1')?.status === 'failed');
    const f = statusOf('rt_j1');
    check('failed with the reason the run ended with, as it would have been', f?.kind === 'status' && f.status === 'failed' && f.error === 'api_error' && f.retry === undefined, JSON.stringify(f));
    check('…the timer is gone, the card is gone, and the job is failed now', clock.pending() === 0 && reconnecting('rt_j1') === undefined && getJob(db, 'job_retry_j')?.status === 'failed');
    check(
      '…and Needs You has the failure',
      alerts().list().some((a) => a.kind === 'failed' && a.agentIds.includes('rt_j1') && a.cause === 'api_error'),
      JSON.stringify(alerts().list().filter((a) => a.agentIds.includes('rt_j1'))),
    );
    check('another stop retrying → 409', (await stopRoute('rt_j1')).status === 409);

    // The slot is free while it waits, and taken again when it resumes.
    await send('PATCH', '/api/settings', { settings: { [SLOTS_KEY]: '1' } });
    rjob('job_retry_s');
    rfix('rt_s1', 'job_retry_s');
    rfix('rt_s2', 'job_retry_s');
    const atS = runs.length;
    sup.pump();
    await until(() => runs.length === atS + 1 && sup.slots.used === 1);
    const first = getAgent(db, 'rt_s1')?.status === 'working' ? 'rt_s1' : 'rt_s2';
    const other = first === 'rt_s1' ? 'rt_s2' : 'rt_s1';
    check('one slot: one agent runs, the other waits for it', getAgent(db, other)?.status === 'queued' && runs.length === atS + 1);
    failWith(runs[atS], null, 'unknown');
    await until(() => isWaiting(first));
    check('the one waiting for the model gives up its slot…', await until(() => getAgent(db, other)?.status === 'working' && runs.length === atS + 2));
    check('…and the queued one takes it', sup.slots.used === 1 && getAgent(db, first)?.status === 'queued');
    clock.advance(5_000);
    await settle(100);
    check('its time comes with no slot free: it keeps waiting, and no more than one runs', getAgent(db, first)?.status === 'queued' && sup.slots.used === 1 && runs.length === atS + 2);
    runs[atS + 1]?.finish({ cost: 0, reason: 'completed' });
    check(
      'a slot frees and it takes one again, resuming its session',
      (await until(() => runs.length === atS + 3 && getAgent(db, first)?.status === 'working')) && runs[atS + 2]?.options.resume === getAgent(db, first)?.sdkSessionId,
    );
    await until(() => runs[atS + 2]!.prompts.length > 0);
    check('…with the nudge', runs[atS + 2]?.prompts[0] === RETRY_NUDGE);
    runs[atS + 2]?.finish({ cost: 0, reason: 'completed' });
    await until(() => sup.slots.used === 0);
    await send('PATCH', '/api/settings', { settings: { [SLOTS_KEY]: null } });

    // Stopped or paused while it waits: the wait goes, and so does the count.
    rjob('job_retry_w');
    rfix('rt_w1', 'job_retry_w');
    rfix('rt_w2', 'job_retry_w');
    const atW = runs.length;
    sup.pump();
    await until(() => runs.length === atW + 2);
    failWith(runs[atW], null, 'unknown');
    failWith(runs[atW + 1], null, 'unknown');
    await until(() => isWaiting('rt_w1') && isWaiting('rt_w2'));
    check('two waiting, two timers', clock.pending() === 2);
    await send('POST', '/api/agents/rt_w1/pause');
    check(
      'pausing one takes its wait and timer away',
      (await until(() => getAgent(db, 'rt_w1')?.status === 'paused')) && retryBook().waiting('rt_w1') === undefined && clock.pending() === 1 && retryBook().used('rt_w1') === 0,
    );
    await send('POST', '/api/agents/rt_w2/terminate');
    check('and so does stopping one', (await until(() => getAgent(db, 'rt_w2')?.status === 'stopped')) && clock.pending() === 0 && retryBook().used('rt_w2') === 0);
    clock.advance(10 * 60_000);
    await settle(60);
    check('nothing starts when their time comes', runs.length === atW + 2 && getAgent(db, 'rt_w1')?.status === 'paused');
    const atW2 = runs.length;
    await send('POST', '/api/agents/rt_w1/resume');
    await until(() => runs.length === atW2 + 1);
    await until(() => runs[atW2]!.prompts.length > 0);
    check('resumed, it is woken as a paused agent is, not told the model failed', runs[atW2]?.prompts[0] === WAKE_NUDGE, JSON.stringify(runs[atW2]?.prompts));
    runs[atW2]?.finish({ cost: 0, reason: 'completed' });

    // Everything paused until a time: the wait ends, and nothing starts until it is released.
    rjob('job_retry_h');
    rfix('rt_h', 'job_retry_h');
    const atH = runs.length;
    sup.pump();
    await until(() => runs.length === atH + 1);
    failWith(runs[atH], null, 'unknown');
    await until(() => isWaiting('rt_h'));
    await sup.hold();
    const heldNow = await retryNowRoute('rt_h');
    check('while everything is paused, retry now is refused with why', heldNow.status === 409 && /paused until/.test(heldNow.body.detail ?? ''), JSON.stringify(heldNow.body));
    clock.advance(5_000);
    await settle(80);
    check('and when its time comes nothing starts', runs.length === atH + 1 && getAgent(db, 'rt_h')?.status === 'queued' && retryBook().waiting('rt_h') === undefined);
    sup.release();
    check('released, it starts as any queued agent does', await until(() => runs.length === atH + 2 && getAgent(db, 'rt_h')?.status === 'working'));
    runs[atH + 1]?.finish({ cost: 0, reason: 'completed' });
    await until(() => getAgent(db, 'rt_h')?.status === 'done');

    // A restart while waiting: the agent carries on as one a restart interrupted, with five tries again.
    rjob('job_retry_r');
    rfix('rt_r', 'job_retry_r');
    const atR = runs.length;
    sup.pump();
    await until(() => runs.length === atR + 1);
    failWith(runs[atR], null, 'unknown');
    await until(() => isWaiting('rt_r'));
    check('waiting, with the wait only in memory', retryOf('rt_r')?.attempt === 1 && getAgent(db, 'rt_r')?.sdkSessionId !== null);
    resetRetryBook(clock); // the process is gone, and with it every wait
    check('a restart forgets the wait', retryBook().waiting('rt_r') === undefined && retryBook().used('rt_r') === 0);
    sup.reconcile();
    sup.pump();
    check(
      'the agent is resumed on its own, in its own session',
      (await until(() => runs.length === atR + 2 && getAgent(db, 'rt_r')?.status === 'working')) && runs[atR + 1]?.options.resume === getAgent(db, 'rt_r')?.sdkSessionId,
    );
    await until(() => runs[atR + 1]!.prompts.length > 0);
    check('told a restart stopped it, as any agent is', runs[atR + 1]?.prompts[0] === RESTART_NUDGE, JSON.stringify(runs[atR + 1]?.prompts));
    failWith(runs[atR + 1], null, 'unknown');
    await until(() => isWaiting('rt_r'));
    check('and the count starts again: the first wait, 5 s', retryOf('rt_r')?.attempt === 1 && retryOf('rt_r')?.delayMs === 5_000);
    await send('POST', '/api/agents/rt_r/terminate');
    await until(() => getAgent(db, 'rt_r')?.status === 'stopped');

    // The Copilot engine, and OpenRouter on the same one (Amendment 76): session.error carries the type and status.
    check(
      "the runtime's errors are told apart: a throttle, a 5xx and a lost connection wait; a login, a quota, a full context and a bad query do not",
      apiFailureOf({ message: 'x', errorType: 'rate_limit', statusCode: 429 })?.error === 'rate_limit' &&
        apiFailureOf({ message: 'x', statusCode: 502 })?.error === 'server_error' &&
        apiFailureOf({ message: 'request to https://api failed: ECONNRESET' })?.httpStatus === null &&
        apiFailureOf({ message: 'x', errorType: 'authentication' })?.error === 'authentication_failed' &&
        apiFailureOf({ message: 'x', errorType: 'quota' })?.error === 'billing_error' &&
        failureCause(apiFailureOf({ message: 'x', errorType: 'authentication' })) === 'auth' &&
        failureCause(apiFailureOf({ message: 'x', errorType: 'context_limit' })) === null &&
        failureCause(apiFailureOf({ message: 'x', errorType: 'query' })) === null &&
        failureCause(apiFailureOf({ message: 'x', statusCode: 404 })) === null &&
        apiFailureOf({ message: 'model gpt-9 is not available' }) === null,
    );
    const cpRetry = (id: string, provider: 'copilot' | 'openrouter', model: string): void => {
      rjob(`job_${id}`);
      rfix(id, `job_${id}`, { model, provider } as Partial<Agent>);
    };
    const sessionNth = async (id: string, nth = 1): Promise<FakeCopilotSession | undefined> => {
      await until(() => copilotSessions.filter((x) => x.id === id).length >= nth);
      return copilotSessions.filter((x) => x.id === id)[nth - 1];
    };
    process.env['OPENROUTER_API_KEY'] = 'sk-or-verify';
    for (const [provider, model] of [['copilot', 'gpt-5-mini'], ['openrouter', 'anthropic/claude-sonnet-4.5']] as const) {
      const id = `rt_cp_${provider}`;
      cpRetry(id, provider, model);
      sup.pump();
      const c1 = await sessionNth(id);
      c1?.emit('session.error', { errorType: 'rate_limit', statusCode: 429, message: 'Too many requests' });
      await until(() => isWaiting(id));
      check(`${provider}: a throttle waits 5 s, queued`, retryOf(id)?.cause === 'throttled' && retryOf(id)?.delayMs === 5_000 && retryOf(id)?.attempt === 1, JSON.stringify(retryOf(id)));
      check(`${provider}: its slot is free and its job live`, sup.slots.used === 0 && getJob(db, `job_${id}`)?.status === 'working');
      clock.advance(5_000);
      const c2 = await sessionNth(id, 2);
      await until(() => (c2?.prompts.length ?? 0) > 0);
      check(`${provider}: it resumes its own session, told what happened`, c2?.resumed === true && c2.id === id && c2.prompts[0]?.prompt === RETRY_NUDGE, JSON.stringify(c2?.prompts));
      c2?.emit('assistant.message', { messageId: 'mr', content: 'Back.' });
      c2?.emit('session.error', { errorType: 'unknown', message: 'read ECONNRESET' });
      await until(() => isWaiting(id));
      check(`${provider}: a reply starts the count again, so a lost connection waits 5 s`, retryOf(id)?.cause === 'unreachable' && retryOf(id)?.attempt === 1 && retryOf(id)?.delayMs === 5_000, JSON.stringify(retryOf(id)));
      clock.advance(5_000);
      const c3 = await sessionNth(id, 3);
      c3?.emit('session.error', { errorType: 'authentication', statusCode: 401, message: 'bad credentials' });
      await until(() => getAgent(db, id)?.status === 'failed');
      check(`${provider}: a refused login is failed at once`, getAgent(db, id)?.status === 'failed' && retryBook().waiting(id) === undefined && getJob(db, `job_${id}`)?.status === 'failed');
    }
    delete process.env['OPENROUTER_API_KEY'];
    cpRetry('rt_cp_query', 'copilot', 'gpt-5-mini');
    sup.pump();
    const cb = await sessionNth('rt_cp_query');
    cb?.emit('session.error', { errorType: 'query', message: 'the query was refused' });
    await until(() => getAgent(db, 'rt_cp_query')?.status === 'failed');
    check("copilot: an error that is not the API's is failed as before", getAgent(db, 'rt_cp_query')?.status === 'failed' && retryOf('rt_cp_query') === undefined);

    // ── the delays are a setting (Amendment 140) ──
    const setDelays = (v: unknown) => send<{ detail?: string }>('PATCH', '/api/settings', { settings: { [RETRY_DELAYS_KEY]: v } });
    const refusedDelays: number[] = [];
    for (const bad of ['', '0', '5, 15, 30, 60, 300, 600', '1801', '2.5', 'soon', '5,,15', '-5']) refusedDelays.push((await setDelays(bad)).status);
    check(
      'a delay list that is not 1-5 whole seconds, each 1 to 1800, is refused → 400, and the default stays',
      refusedDelays.every((s) => s === 400) && retryDelaysMs().join() === RETRY_DELAYS_MS.join(),
      refusedDelays.join(),
    );
    check('the sentence says what will do', /one to 5 whole numbers of seconds, separated by commas, each from 1 to 1800/.test((await setDelays('0')).body.detail ?? ''));
    check('the longest it takes is 30 min, and five of them', (await setDelays('1800, 1800, 1800, 1800, 1800')).status === 200 && retryDelaysMs().join() === '1800000,1800000,1800000,1800000,1800000');
    check('a good one is taken, spaces or none', (await setDelays('2,7')).status === 200 && (await setDelays('2, 7')).status === 200 && retryDelaysMs().join() === '2000,7000', retryDelaysMs().join());
    check(
      'the rule reads it: two tries, 2 s then 7 s, and the third failure waits for the model (Amendment 192)',
      JSON.stringify(ended({ used: 0 })) === '{"retry":true,"cause":"unreachable","attempt":1,"of":2,"delayMs":2000}' &&
        JSON.stringify(ended({ used: 1 })) === '{"retry":true,"cause":"unreachable","attempt":2,"of":2,"delayMs":7000}' &&
        JSON.stringify(ended({ used: 2 })) === '{"retry":"outage","cause":"unreachable"}',
      JSON.stringify([ended({ used: 0 }), ended({ used: 1 }), ended({ used: 2 })]),
    );
    rjob('job_retry_set');
    rfix('rt_set', 'job_retry_set');
    const atSet = runs.length;
    sup.pump();
    await until(() => runs.length === atSet + 1);
    failWith(runs[atSet], null, 'unknown');
    await until(() => isWaiting('rt_set'));
    const setCard = reconnecting('rt_set');
    check(
      'through the supervisor: it waits the set 2 s (1 of 2), and the card is up at the first',
      retryOf('rt_set')?.delayMs === 2_000 && retryOf('rt_set')?.of === 2 && setCard?.attempt === 1 && setCard.maxRetries === 2,
      `${JSON.stringify(retryOf('rt_set'))} ${JSON.stringify(setCard)}`,
    );
    check(
      '…and the transcript says the set time',
      eventLog().forAgent('rt_set').some((e) => e.payload.kind === 'status' && e.payload.error === "can't reach the model — trying again in 2 s (1 of 2)"),
    );
    clock.advance(1_999);
    await settle(60);
    check('…nothing starts a moment early', runs.length === atSet + 1 && isWaiting('rt_set'));
    clock.advance(1);
    check('…at 2 s it resumes', await until(() => runs.length === atSet + 2 && getAgent(db, 'rt_set')?.status === 'working'));
    failWith(runs[atSet + 1], null, 'unknown');
    await until(() => isWaiting('rt_set'));
    check('…the second wait is the set 7 s (2 of 2)', retryOf('rt_set')?.delayMs === 7_000 && retryOf('rt_set')?.attempt === 2 && retryOf('rt_set')?.of === 2, JSON.stringify(retryOf('rt_set')));
    clock.advance(7_000);
    await until(() => runs.length === atSet + 3);
    failWith(runs[atSet + 2], null, 'unknown');
    // Amendment 192: the third failure was `failed`.
    check(
      '…and after the third failure it waits for the model: two short tries were all it had',
      (await until(() => getAgent(db, 'rt_set')?.status === 'paused')) && retryBook().waiting('rt_set') === undefined && reconnecting('rt_set') === undefined && outages().of('rt_set') === 'claude',
    );
    const stopSet = await send<{ agent?: Agent }>('POST', '/api/agents/rt_set/stop-retrying');
    check('…and stop retrying on it stops the wait: failed, out of the outage', stopSet.status === 200 && stopSet.body.agent?.status === 'failed' && outages().list().length === 0, JSON.stringify(stopSet.body));
    check('removing the setting puts the default back', (await setDelays(null)).status === 200 && retryDelaysMs().join() === RETRY_DELAYS_MS.join() && JSON.stringify(ended({ used: 0 })).includes('"of":5'));

    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);
    resetRetryBook();
    resetOutages();
    if (realClaudeProbe) probes['claude'] = realClaudeProbe;
    sdk.query = realQuery;
  }

  // ───────────────────────────────────────────────────────────────────────────
  console.log("\n24 · an agent's budget warns, and stops nothing, at twice it or anywhere (Amendments 124, 180)");
  {
    sdk.query = fakeQuery as typeof sdk.query;
    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);

    // The thresholds, pure: the one copy the screens read too.
    // What the budget reads is the agent's spend today (Amendment 129); the lifetime figures aren't in it.
    const spend = (usd: number, budgetUsd: number | null, inputTokens = 0, outputTokens = 0, budgetTokens?: number) => ({
      spentToday: { day: localDay(), usd, tokens: inputTokens + outputTokens },
      autonomy: { ...DEFAULT_AUTONOMY, budgetUsd, ...(budgetTokens !== undefined ? { budgetTokens } : {}) },
    });
    check('under the budget: ok', budgetState(spend(24.99, 25)) === 'ok');
    check('at it: over, which is only a warning', budgetState(spend(25, 25)) === 'over' && budgetState(spend(49.99, 25)) === 'over');
    check('at twice it and far past, still over: there is no ceiling', budgetState(spend(50, 25)) === 'over' && budgetState(spend(900, 25)) === 'over');
    check('no budget is never anything', budgetState(spend(1e6, null)) === 'ok' && capState(1e6, null) === 'ok');
    check('a token budget goes through the same one line', budgetState(spend(0, null, 300_000, 199_999, 500_000)) === 'ok' && budgetState(spend(0, null, 300_000, 200_000, 500_000)) === 'over' && budgetState(spend(0, null, 600_000, 400_000, 500_000)) === 'over' && budgetState(spend(0, null, 9_000_000, 0, 500_000)) === 'over');
    check('tokens never stand in for dollars: a dollar budget is read in dollars whatever the tokens', budgetState(spend(1, 25, 9_000_000, 0)) === 'ok');
    const pair = [{ autonomy: { ...DEFAULT_AUTONOMY, budgetUsd: 25 } }, { autonomy: { ...DEFAULT_AUTONOMY, budgetUsd: 25 } }];
    check('a job goes through it too: the sum of its budgets, over at it and past twice it', capState(49, jobCap(pair)) === 'ok' && capState(50, jobCap(pair)) === 'over' && capState(100, jobCap(pair)) === 'over' && capState(1e6, jobCap(pair)) === 'over');
    check('one agent without a budget leaves the job without one', capState(1e6, jobCap([...pair, { autonomy: DEFAULT_AUTONOMY }])) === 'ok');

    const bpid = (await send<{ project: { id: string } }>('POST', '/api/projects', { path: ROOT, name: 'budget124' })).body.project.id;
    const bjob = (id: string): void => {
      insertJob(db, { id, projectId: bpid, prompt: `the ${id} prompt`, isolation: 'in_place', worktreePath: ROOT, branch: 'main', status: 'working', budgetUsd: null });
    };
    const bfix = (id: string, jobId: string, a: Partial<Agent>): void => fixture(id, jobId, { projectId: bpid, ...a });
    const warns = (agentId?: string): Alert[] => alerts().list().filter((a) => a.kind === 'budget_over' && (agentId === undefined || a.agentIds.includes(agentId)));
    const stops = (agentId: string): Alert[] => alerts().list().filter((a) => a.kind === 'budget' && a.agentIds.includes(agentId));
    const statusNote = (agentId: string): string | null => {
      const p = lastStatus(agentId);
      return p?.kind === 'status' ? (p.error ?? null) : null;
    };
    const eyes = await connect();
    const said = (agentId: string, text = 'carry on') => send<{ delivery?: string; detail?: string }>('POST', `/api/agents/${agentId}/message`, { text });
    const noLimit = (r: FakeRun | undefined): boolean => r !== undefined && r.options.maxBudgetUsd === undefined;

    // ── a Claude agent, in dollars: a $25 budget, and nothing that stops it ─────
    bjob('job_b124');
    bfix('b_over', 'job_b124', { sdkSessionId: 'sess_b_over', costUsd: 20 });
    check('under its budget there is nothing to warn about', warns('b_over').length === 0);
    let at = runs.length;
    check('a message resumes it', (await said('b_over')).body.delivery === 'resumed' && (await until(() => runs.length === at + 1)));
    check('the SDK is given no budget limit at all', noLimit(runs[at]), String(runs[at]?.options.maxBudgetUsd));
    runs[at]?.finish({ cost: 27, reason: 'completed' });
    await until(() => getAgent(db, 'b_over')?.status === 'done' && warns('b_over').length === 1);
    const first = warns('b_over')[0];
    check(
      'past its budget it is warned about, with the spend, the budget and the unit',
      first !== undefined && first.cause === 'budget_over' && near(first.spent, 27) && first.budget === 25 && first.unit === 'usd' && first.jobId === 'job_b124' && first.projectId === bpid,
      JSON.stringify(first),
    );
    check('and it was not stopped: done, not paused or failed, with no budget-reached alert', getAgent(db, 'b_over')?.status === 'done' && stops('b_over').length === 0, getAgent(db, 'b_over')?.status);
    check('every tab hears it', await until(() => eyes.frames.some((f) => f.type === 'alerts' && f.alerts.some((a) => a.kind === 'budget_over' && a.agentIds.includes('b_over')))));
    check('and a fresh tab gets it in the snapshot', (await get<Snapshot>('/api/snapshot')).body.alerts.some((a) => a.id === first?.id));

    at = runs.length;
    const kept = await said('b_over', 'keep going');
    check('a message to it is not refused: it carries on past its budget', kept.status === 200 && kept.body.delivery === 'resumed' && (await until(() => runs.length === at + 1)), JSON.stringify(kept.body));
    check('still with no limit for the SDK', noLimit(runs[at]), String(runs[at]?.options.maxBudgetUsd));
    check('and the warning stands while it works', getAgent(db, 'b_over')?.status === 'working' && warns('b_over').length === 1);
    runs[at]?.finish({ cost: 28, reason: 'completed' });
    await until(() => getAgent(db, 'b_over')?.status === 'done' && near(warns('b_over')[0]?.spent, 28));
    check('it is one warning, not one a turn: the same id, the same time, the new spend', warns('b_over').length === 1 && warns('b_over')[0]!.id === first!.id && warns('b_over')[0]!.since === first!.since && near(warns('b_over')[0]!.spent, 28));

    // Raising the budget is what the card's +$10 / +$25 do: it clears the warning, with no status change to say so.
    const mark = eyes.frames.length;
    const raised = await send<{ autonomy: Agent['autonomy'] }>('POST', '/api/agents/b_over/autonomy', { autonomy: { budgetUsd: 30 } });
    check('the budget can be raised', raised.status === 200 && raised.body.autonomy.budgetUsd === 30);
    check('which clears the warning', warns('b_over').length === 0 && getAgent(db, 'b_over')?.status === 'done');
    check('and every tab is told', eyes.frames.slice(mark).some((f) => f.type === 'alerts' && !f.alerts.some((a) => a.kind === 'budget_over' && a.agentIds.includes('b_over'))));

    // Over the new budget it is a new warning, and putting that away lasts.
    at = runs.length;
    await said('b_over', 'more');
    await until(() => runs.length === at + 1);
    runs[at]?.finish({ cost: 31, reason: 'completed' });
    await until(() => getAgent(db, 'b_over')?.status === 'done' && warns('b_over').length === 1);
    const second = warns('b_over')[0];
    check('over the raised budget it warns again, as a new alert', second !== undefined && second.id !== first!.id && second.budget === 30, JSON.stringify(second));
    const dismissed = await fetch(`${BASE}/api/alerts/${encodeURIComponent(second!.id)}/dismiss`, { method: 'POST' });
    check('and it can be put away → 204', dismissed.status === 204 && warns('b_over').length === 0);
    at = runs.length;
    await said('b_over', 'and more');
    await until(() => runs.length === at + 1);
    runs[at]?.finish({ cost: 33, reason: 'completed' });
    await until(() => getAgent(db, 'b_over')?.status === 'done' && near(getAgent(db, 'b_over')?.costUsd, 33));
    await settle(60);
    check('which lasts: more spending past the same budget does not ask again', warns('b_over').length === 0);

    // Twice the budget, which was the ceiling that paused it, is nothing now (Amendment 180).
    at = runs.length;
    await said('b_over', 'last one');
    await until(() => runs.length === at + 1);
    runs[at]?.finish({ cost: 60.5, reason: 'completed' });
    await until(() => getAgent(db, 'b_over')?.status === 'done' && near(getAgent(db, 'b_over')?.costUsd, 60.5));
    check('past twice its budget ($60.50 of $30) the run just ends: done, not paused', getAgent(db, 'b_over')?.status === 'done' && stops('b_over').length === 0, `${getAgent(db, 'b_over')?.status} ${statusNote('b_over')}`);
    at = runs.length;
    const past = await said('b_over', 'please');
    check('and a message still resumes it, with no limit for the SDK', past.status === 200 && past.body.delivery === 'resumed' && (await until(() => runs.length === at + 1)) && noLimit(runs[at]), JSON.stringify(past.body));
    runs[at]?.finish({ cost: 61, reason: 'completed' });
    await until(() => getAgent(db, 'b_over')?.status === 'done' && near(getAgent(db, 'b_over')?.costUsd, 61));
    check('the warning stays put away for the same budget, and nothing is a stop', warns('b_over').length === 0 && stops('b_over').length === 0);

    // ── an agent that is paused or stopped is not warned about ─────────────────
    bfix('b_paused', 'job_b124', { role: 'reviewer', status: 'paused', sdkSessionId: 'sess_b_paused', costUsd: 30 });
    bfix('b_stopped', 'job_b124', { role: 'validator', status: 'stopped', costUsd: 30 });
    bfix('b_failed', 'job_b124', { role: 'tester', status: 'failed', costUsd: 30 });
    check('over its budget but paused, stopped or failed, there is no warning: nothing is spending', warns('b_paused').length === 0 && warns('b_stopped').length === 0 && warns('b_failed').length === 0);

    // ── an engine in tokens: a 500k budget, run on past the old 1M ceiling ───────
    registerBackend(fakeEngine('copilot', async () => []));
    const t0 = tokenRuns.length;
    const made = await send<{ agents?: Agent[] }>('POST', '/api/jobs', {
      projectId: bpid,
      prompt: 'p124',
      isolation: 'in_place',
      agents: [{ role: 'builder', model: 'gpt-5', provider: 'copilot', autonomy: { ...DEFAULT_AUTONOMY, budgetTokens: 500_000 } }],
    });
    const tid = made.body.agents?.[0]?.id ?? '';
    check('a token-budget agent runs', await until(() => tokenRuns.length === t0 + 1 && getAgent(db, tid)?.status === 'working'), JSON.stringify(made.body).slice(0, 200));
    // What the real backend does on each model call: the totals, then the usage event.
    const usage = (inputTokens: number, outputTokens: number): void => {
      // And the day's figure grows by the call's tokens, which is what the budget reads (Amendment 129).
      const had = getAgent(db, tid)!;
      setAgentUsage(db, tid, { costUsd: 0, inputTokens, outputTokens });
      addSpendToday(db, tid, { tokens: inputTokens + outputTokens - (had.inputTokens + had.outputTokens) });
      eventLog().emit({ projectId: bpid, jobId: getAgent(db, tid)!.jobId, agentId: tid }, { kind: 'usage', costUsd: 0, inputTokens, outputTokens });
    };
    usage(300_000, 150_000);
    check('under 500k: nothing', warns(tid).length === 0);
    usage(350_000, 200_000);
    check('over it mid-run, the warning is raised, in tokens', await until(() => warns(tid).length === 1), JSON.stringify(alerts().list()));
    check('with the tokens spent and the budget', warns(tid)[0]?.unit === 'tokens' && warns(tid)[0]?.spent === 550_000 && warns(tid)[0]?.budget === 500_000, JSON.stringify(warns(tid)));
    usage(450_000, 300_000);
    check('spending on updates the same warning', await until(() => warns(tid).length === 1 && warns(tid)[0]?.spent === 750_000));
    usage(700_000, 600_000);
    await settle(60);
    check('at 1.3M, past the old 1M ceiling, it is still working and only warned about', getAgent(db, tid)?.status === 'working' && budgetState(getAgent(db, tid)!) === 'over' && stops(tid).length === 0 && warns(tid)[0]?.spent === 1_300_000, JSON.stringify(warns(tid)));
    tokenRuns[t0]?.end({ input: 700_000, output: 600_000 });
    await until(() => getAgent(db, tid)?.status === 'done');
    check('the run ends done, not paused', getAgent(db, tid)?.status === 'done' && stops(tid).length === 0, String(statusNote(tid)));
    const tokSaid = await said(tid, 'go on');
    check('and a message still resumes it', tokSaid.status === 200 && (await until(() => tokenRuns.length === t0 + 2)), JSON.stringify(tokSaid.body));
    tokenRuns[t0 + 1]?.end({ input: 900_000, output: 900_000 });
    await until(() => getAgent(db, tid)?.status === 'done');

    // ── a job: the sum of its agents' budgets, warned at 1x, held nowhere ────────
    bjob('job_b124_job');
    bfix('bj_a', 'job_b124_job', { sdkSessionId: 'sess_bj_a', costUsd: 30 });
    bfix('bj_b', 'job_b124_job', { role: 'reviewer', status: 'queued', dependsOn: ['bj_a'], costUsd: 22 });
    at = runs.length;
    sup.pump();
    await until(() => runs.length === at + 1);
    check('52 spent of the job\'s $50 (25 + 25): a queued agent still starts — the job only warns', getAgent(db, 'bj_b')?.status === 'working');
    const jobWarn = alerts().list().filter((a) => a.kind === 'budget_over' && a.cause === 'job_budget_over' && a.jobId === 'job_b124_job');
    check('and the job is warned about, with the sum, and no one agent named', jobWarn.length === 1 && near(jobWarn[0]?.spent, 52) && jobWarn[0]?.budget === 50 && jobWarn[0]?.agentIds.length === 0 && jobWarn[0]?.unit === 'usd', JSON.stringify(jobWarn));
    runs[at]?.finish({ cost: 22, reason: 'completed' });
    await until(() => getAgent(db, 'bj_b')?.status === 'done');
    check('with nothing left that could spend, the job warning goes (the agent one stays)', !alerts().list().some((a) => a.cause === 'job_budget_over' && a.jobId === 'job_b124_job') && warns('bj_a').length === 1);

    bjob('job_b124_ceil');
    bfix('bc_a', 'job_b124_ceil', { sdkSessionId: 'sess_bc_a', costUsd: 55 });
    bfix('bc_b', 'job_b124_ceil', { role: 'reviewer', status: 'queued', dependsOn: ['bc_a'], costUsd: 45 });
    at = runs.length;
    sup.pump();
    check('at twice the job budget (100 of 50), the queued agent still starts, where it used to be held', (await until(() => runs.length === at + 1)) && getAgent(db, 'bc_b')?.status === 'working' && noLimit(runs[at]), `${getAgent(db, 'bc_b')?.status} ${statusNote('bc_b')}`);
    check('with no job-budget card, only the job warning', stops('bc_b').length === 0 && alerts().list().some((a) => a.cause === 'job_budget_over' && a.jobId === 'job_b124_ceil'));
    runs[at]?.finish({ cost: 45, reason: 'completed' });
    await until(() => getAgent(db, 'bc_b')?.status === 'done');

    // ── the ceiling setting (Amendment 140) is gone: a stored one moves nothing ─
    const setCeiling = (v: unknown) => send<{ detail?: string }>('PATCH', '/api/settings', { settings: { 'conductor.budgetCeiling': v } });
    bfix('b_ceil', 'job_b124', { sdkSessionId: 'sess_b_ceil', costUsd: 40 });
    alerts().refresh();
    check('$40 of $25 is over its budget and only warned about', budgetState(getAgent(db, 'b_ceil')!) === 'over' && warns('b_ceil').length === 1);
    await setCeiling('1');
    check('a conductor.budgetCeiling left in the settings changes no line', budgetState(spend(25, 25)) === 'over' && budgetState(spend(900, 25)) === 'over' && warns('b_ceil').length === 1);
    at = runs.length;
    const ceilGo = await said('b_ceil', 'go on');
    check('and a message to the agent past it still resumes it, with no limit for the SDK', ceilGo.status === 200 && (await until(() => runs.length === at + 1)) && noLimit(runs[at]), `${JSON.stringify(ceilGo.body)} ${runs[at]?.options.maxBudgetUsd}`);
    runs[at]?.finish({ cost: 41, reason: 'completed' });
    await until(() => getAgent(db, 'b_ceil')?.status === 'done');
    await setCeiling(null);

    eyes.close();
    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);
    if (enginesBefore.copilot) registerBackend(enginesBefore.copilot);
    if (enginesBefore.openrouter) registerBackend(enginesBefore.openrouter);
    sdk.query = realQuery;
  }

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n25 · orchestrated stacks: one agent starts the others, as the roles it was launched with (Amendment 128)');
  {
    sdk.query = fakeQuery as typeof sdk.query;
    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);
    // Nothing is known of what the gateway serves, so a model id is checked only against the nicknames.
    forgetCatalog();

    const O_OPUS = 'claude-opus-o128';
    const O_SONNET = 'claude-sonnet-o128';
    const O_HAIKU = 'claude-haiku-o128';
    const tierIds = { opus: O_OPUS, sonnet: O_SONNET, haiku: O_HAIKU };
    const rope = (a: Partial<Agent['autonomy']> = {}): Agent['autonomy'] => ({ ...DEFAULT_AUTONOMY, budgetUsd: 5, ...a });
    const ROLES: HelperRole[] = [
      { id: 'developer', tier: 'sonnet', model: O_SONNET, brief: 'Implement the work.', systemPrompt: 'DEVELOPER PROMPT o128', skills: ['tdd'], autonomy: rope({ mode: 'acceptEdits' }), tiers: tierIds },
      { id: 'reviewer', tier: 'opus', model: O_OPUS, brief: 'Review the change.', systemPrompt: 'REVIEWER PROMPT o128', autonomy: rope({ mode: 'default', disallowedTools: [...WRITE_TOOLS] }), tiers: tierIds },
      { id: 'scribe', tier: 'haiku', model: O_HAIKU, brief: 'Write it down.', systemPrompt: 'SCRIBE PROMPT o128', autonomy: rope({ mode: 'acceptEdits' }), tiers: tierIds },
    ];
    // These are the built-ins as the user edited them in Settings, which each run reads its
    // persona from (Amendment 178): with the spec's copy alone, a run would get the shipped prompt.
    let edited128: string | null = null;
    for (const r of [{ id: 'architect', systemPrompt: 'ARCHITECT PROMPT o128', skills: [] as string[] }, ...ROLES]) {
      edited128 = withPersona(edited128, { ...BUILT_IN_PERSONAS.find((b) => b.id === r.id)!, systemPrompt: r.systemPrompt ?? '', skills: r.skills ?? [] });
    }
    await send('PATCH', '/api/settings', { settings: { [PERSONAS_KEY]: edited128 } });

    // ── the pure rules, shared with the screens ─────────────────────────────────
    check('the helpers a stack may start in all: each role once, and sent back twice', SEND_BACKS_MAX === 2 && pipelineHelperCap(4) === 12 && pipelineHelperCap(3) === 9 && pipelineHelperCap(1) === 3);
    check('one agent needs no orchestrator; two or more do', !showsOrchestrator(0) && !showsOrchestrator(1) && showsOrchestrator(2) && showsOrchestrator(5));
    const lone = { id: 'o', pipelineRoles: undefined, parentId: undefined };
    check('an orchestrator is marked only with roles to start, and never a helper', marksOrchestrator({ id: 'o', pipelineRoles: ['developer'] }, []) && !marksOrchestrator(lone, []) && !marksOrchestrator({ id: 'o', pipelineRoles: [] }, []) && !marksOrchestrator({ id: 'h', pipelineRoles: ['developer'], parentId: 'o' }, []));
    check('an ordinary orchestrator, whose helpers have no role, is not marked', !marksOrchestrator({ id: 'o' }, [{ parentId: 'o' }, { parentId: 'o' }]));
    check('a role not listed is refused, with the roles that are and the question tool', (() => {
      const why = roleRefusal('designer', ['developer', 'reviewer'], 'orchestrator');
      return !!why && /"designer" is not one of the roles this stack lists/.test(why) && /developer and reviewer/.test(why) && /question tool/.test(why);
    })());
    check('a stack with roles needs one named', /lists the roles you may start: developer and reviewer/.test(roleRefusal(undefined, ['developer', 'reviewer']) ?? '') && roleRefusal(' Developer ', ['developer']) === null);
    check('and an orchestrator with none takes no role, but starts helpers as before', /takes no role here/.test(roleRefusal('developer', [], 'builder') ?? '') && roleRefusal(undefined, []) === null);
    check('a role is started three times at most: once, and sent back twice; the fourth asks the user', sendBackRefusal('developer', 0) === null && sendBackRefusal('developer', 2) === null && /4 times|3 times/.test(sendBackRefusal('developer', 3) ?? '') && /Ask the user with the question tool/.test(sendBackRefusal('developer', 3) ?? ''));
    check('a tier is the listed one or a cheaper one, never a dearer one', (() => {
      const dev = ROLES[0]!;
      const same = helperModel(dev, undefined);
      const cheaper = helperModel(dev, 'haiku');
      const dearer = helperModel(dev, 'opus');
      return 'model' in same && same.model === O_SONNET && 'model' in cheaper && cheaper.model === O_HAIKU && 'why' in dearer && /sonnet and haiku, not on opus/.test(dearer.why);
    })());
    check('a tier on an engine without tiers, or one that is not a tier, is refused', 'why' in helperModel({ id: 'developer', model: 'gpt-5' }, 'haiku') && 'why' in helperModel(ROLES[0]!, 'gigantic'));
    check('a reading role is one by its name or by its rope', helperReads(ROLES[1]!) && !helperReads(ROLES[0]!) && helperReads({ id: 'custom', autonomy: rope({ disallowedTools: [...WRITE_TOOLS] }) }));

    // ── the migration ────────────────────────────────────────────────────────────
    const cols = (db.prepare('PRAGMA table_info(agents)').all() as { name: string }[]).map((c) => c.name);
    check('the columns are there: the roles on the orchestrator, the role on a helper', cols.includes('helper_roles') && cols.includes('helper_role'));

    // ── a launch is checked, as every other field of a spec is ───────────────────
    const opid = (await send<{ project: { id: string } }>('POST', '/api/projects', { path: ROOT, name: 'orch128' })).body.project.id;
    type Made = { agents?: Agent[]; error?: string; detail?: string };
    const launch = (agents: Record<string, unknown>[]) =>
      send<Made>('POST', '/api/jobs', { projectId: opid, prompt: 'the orchestrated prompt', isolation: 'in_place', agents });
    const orchSpec = { role: 'orchestrator', model: O_OPUS, autonomy: rope(), persona: 'architect', systemPrompt: 'ARCHITECT PROMPT o128', helpers: pipelineHelperCap(ROLES.length), helperRoles: ROLES };
    const bad = async (over: Record<string, unknown>): Promise<{ status: number; detail: string }> => {
      const r = await launch([{ ...orchSpec, ...over }]);
      return { status: r.status, detail: r.body.detail ?? r.body.error ?? '' };
    };
    const looseReviewer = await bad({ helperRoles: [{ ...ROLES[1]!, autonomy: rope({ mode: 'acceptEdits' }) }] });
    check('a reading role whose rope would let it write → 400, by readOnlyRefusal', looseReviewer.status === 400 && /reviewer is a reading role/.test(looseReviewer.detail), looseReviewer.detail);
    const noWrite = await bad({ helperRoles: [{ ...ROLES[1]!, autonomy: rope({ mode: 'plan', disallowedTools: ['Edit'] }) }] });
    check('or one missing some of the write tools', noWrite.status === 400 && /Write, MultiEdit, NotebookEdit must be in disallowedTools/.test(noWrite.detail), noWrite.detail);
    check('a tier that is not a tier → 400', (await bad({ helperRoles: [{ ...ROLES[0]!, tier: 'gigantic' }] })).status === 400);
    check('a role id that is not an id, or listed twice → 400', (await bad({ helperRoles: [{ ...ROLES[0]!, id: 'Not An Id' }] })).status === 400 && (await bad({ helperRoles: [ROLES[0]!, ROLES[0]!] })).status === 400);
    check('a role with no model, or a nickname for one → 400', (await bad({ helperRoles: [{ ...ROLES[0]!, model: '' }] })).status === 400 && (await bad({ helperRoles: [{ ...ROLES[0]!, model: 'sonnet' }] })).status === 400);
    check('roles that are not a list → 400', (await bad({ helperRoles: 'developer' })).status === 400);
    check('more than 8 roles → 400', (await bad({ helperRoles: Array.from({ length: 9 }, (_, i) => ({ ...ROLES[0]!, id: `role-${i}` })), helpers: 8 })).status === 400);
    const none = await bad({ helpers: 0 });
    check('roles with no helpers to start them as → 400', none.status === 400 && /helpers must be above 0/.test(none.detail), none.detail);
    // Since Amendment 151 the total is a launch choice, up to PIPELINE_HELPERS_MAX; section 25b launches above the default.
    const tooMany = await bad({ helpers: PIPELINE_HELPERS_MAX + 1 });
    check('and no more helpers than PIPELINE_HELPERS_MAX → 400', tooMany.status === 400 && /0 to 48/.test(tooMany.detail), tooMany.detail);
    check('an ordinary orchestrator is still held to 8', (await bad({ helperRoles: undefined, helpers: 9 })).status === 400);

    // ── an orchestrated stack, launched ──────────────────────────────────────────
    const made = await launch([orchSpec]);
    check('the launch → 201', made.status === 201, `${made.status} ${made.body.detail ?? ''}`);
    const orchId = made.body.agents?.[0]?.id ?? '~';
    const orchJob = made.body.agents?.[0]?.jobId ?? '~';
    const orchAgent = getAgent(db, orchId);
    check('the orchestrator carries its role ids on the wire, and the cap that covers them', JSON.stringify(orchAgent?.pipelineRoles) === '["developer","reviewer","scribe"]' && orchAgent?.helperCap === 9, JSON.stringify(orchAgent));
    check('but not their prompts: those stay on the row, like a persona', !JSON.stringify(orchAgent).includes('DEVELOPER PROMPT') && getHelperRoles(db, orchId).length === 3 && getHelperRoles(db, orchId)[0]?.systemPrompt === 'DEVELOPER PROMPT o128');
    check('and listAgents (what a restart reads back) says the same', listAgents(db).find((a) => a.id === orchId)?.pipelineRoles?.join() === 'developer,reviewer,scribe');
    await until(() => runs.some((r) => (r.prompts[0] ?? '').includes('the orchestrated prompt')));
    const orchRun = runs.find((r) => (r.prompts[0] ?? '').includes('the orchestrated prompt'))!;
    const p0 = (orchRun.options.systemPrompt as { append?: string })?.append ?? '';
    check('it is given the pipeline prompt, not the parallel-work one', /one at a time and in order/.test(p0) && !/parts that can run in parallel/.test(p0), p0);
    check('which names the roles it may start, with their tiers and which only read', /developer \(on sonnet\), reviewer \(on opus, reads only\), scribe \(on haiku\)/.test(p0), p0);
    check('says to read each result before the next, and to write the brief in full', /Read it before you decide anything/.test(p0) && /write the `task` in full/.test(p0));
    check('says to ask the user with the question tool when unsure', /ask the user with the question tool \(AskUserQuestion, or ask_user\)/.test(p0));
    check('says to send work back, at most twice a role', /send the work back/.test(p0) && /at most 2 times/.test(p0) && /started at most 3 times in all/.test(p0));
    check('and that its helpers have no hand_off', /no hand_off tool/.test(p0) && /up to 9 helpers in all/.test(p0));
    check('the lead gets its custom architect guidance under the pipeline instructions',
      p0.startsWith('You orchestrate this orchestrator pipeline.') &&
      p0.includes('Apply the following persona guidance where it supports the orchestration instructions above.\n\nARCHITECT PROMPT o128'));

    const mcp = (agentId: string, method: string, params: Record<string, unknown> = {}) =>
      send<{ result?: { content?: { text: string }[]; isError?: boolean; tools?: { name: string; inputSchema: { properties?: Record<string, { enum?: string[] }>; required?: string[] } }[] } }>('POST', `/mcp/agents/${agentId}`, { jsonrpc: '2.0', id: 1, method, params });
    const startOver = async (agentId: string, args: Record<string, unknown>) => {
      const r = (await mcp(agentId, 'tools/call', { name: 'start_helper', arguments: args })).body.result;
      return { text: r?.content?.[0]?.text ?? '', isError: r?.isError === true };
    };
    const listed = (await mcp(orchId, 'tools/list')).body.result?.tools ?? [];
    const sh = listed.find((t) => t.name === 'start_helper');
    check('tools/list gives its start_helper the roles to choose from, and requires one', JSON.stringify(sh?.inputSchema.properties?.['role']?.enum) === '["developer","reviewer","scribe"]' && JSON.stringify(sh?.inputSchema.required) === '["role","task"]' && JSON.stringify(sh?.inputSchema.properties?.['tier']?.enum) === '["opus","sonnet","haiku"]');
    check('Copilot and OpenRouter are given the same schema, in-process', JSON.stringify(toolsFor({ helperCap: 9, roles: [{ id: 'developer', tier: 'sonnet' }, { id: 'reviewer', reads: true }] }).find((t) => t.name === 'start_helper')?.inputSchema['properties']).includes('"enum":["developer","reviewer"]'));

    // ── start_helper with a role ─────────────────────────────────────────────────
    const asDev = await startOver(orchId, { role: 'developer', task: 'Build the parser in src/parse.ts.' });
    check('a listed role starts, named for the role', !asDev.isError && /^Started developer\./.test(asDev.text) && /woken with its whole conversation/.test(asDev.text), asDev.text);
    const dev1 = helpersOf(db, orchId)[0]!;
    check('the helper is the role: its model, its rope, its persona', dev1.role === 'developer' && dev1.model === O_SONNET && dev1.autonomy.mode === 'acceptEdits' && dev1.autonomy.budgetUsd === 5 && dev1.parentId === orchId && dev1.jobId === orchJob, JSON.stringify(dev1));
    check("with the persona's prompt and skills, stored for every run", JSON.stringify(getAgentPersona(db, dev1.id)) === JSON.stringify({ persona: 'developer', systemPrompt: 'DEVELOPER PROMPT o128', skills: ['tdd'] }), JSON.stringify(getAgentPersona(db, dev1.id)));
    check("and the brief is the role's, then the orchestrator's, then what to reply with", (() => {
      const b = getAgentBrief(db, dev1.id) ?? '';
      return b.includes('You are the developer in a pipeline the orchestrator runs') && b.includes('Implement the work.') && b.includes('Build the parser in src/parse.ts.') && b.includes('commands run and results') && b.includes('any reproducible failure');
    })(), getAgentBrief(db, dev1.id) ?? '');
    await until(() => runs.some((r) => (r.prompts[0] ?? '').includes('Build the parser in src/parse.ts.')));
    const devRun = runs.find((r) => (r.prompts[0] ?? '').includes('Build the parser in src/parse.ts.'))!;
    check('it launches on that model, with that persona and skills', devRun.options.model === O_SONNET && JSON.stringify(basePrompt(devRun)) === JSON.stringify({ type: 'preset', preset: 'claude_code', append: `${COMMAND_PREAMBLE}\n\nDEVELOPER PROMPT o128\n\n${CONDUCTOR_LINES}\n\n${TURN_OUTCOME_INSTRUCTIONS}` }) && JSON.stringify(devRun.options.skills) === '["tdd"]', JSON.stringify([devRun.options.model, devRun.options.systemPrompt]));
    check('and is told the job, and its role — not that it works beside others', (devRun.prompts[0] ?? '').startsWith('the orchestrated prompt') && /Your role is developer\./.test(devRun.prompts[0] ?? '') && !/Other helpers are working/.test(devRun.prompts[0] ?? ''));

    const asRev = await startOver(orchId, { role: 'reviewer', task: 'Review src/parse.ts against the brief.', tier: 'haiku' });
    const rev = helpersOf(db, orchId).find((h) => h.role === 'reviewer')!;
    check('a cheaper tier than the listed one is honoured', !asRev.isError && rev.model === O_HAIKU, `${asRev.text} ${rev?.model}`);
    check('a reading role stays read-only: the write tools denied, and it is not auto-approved', readOnlyRefusal('reviewer', rev.autonomy) === null && WRITE_TOOLS.every((t) => rev.autonomy.disallowedTools.includes(t)) && rev.autonomy.mode === 'default', JSON.stringify(rev.autonomy));
    await until(() => runs.some((r) => (r.prompts[0] ?? '').includes('Review src/parse.ts')));
    const revRun = runs.find((r) => (r.prompts[0] ?? '').includes('Review src/parse.ts'))!;
    check('and its run is denied them too, in every permission mode', WRITE_TOOLS.every((t) => revRun.options.disallowedTools?.includes(t)) && revRun.options.permissionMode !== 'acceptEdits', JSON.stringify([revRun.options.disallowedTools, revRun.options.permissionMode]));
    const dearer = await startOver(orchId, { role: 'scribe', task: 'Write it down.', tier: 'opus' });
    check('a dearer tier than the user listed is refused with a sentence', dearer.isError && /The user put scribe on haiku/.test(dearer.text) && helpersOf(db, orchId).every((h) => h.role !== 'scribe'), dearer.text);

    const unlisted = await startOver(orchId, { role: 'designer', task: 'Design it.' });
    check('a role not in the list is refused, with the ones that are', unlisted.isError && /not one of the roles this stack lists/.test(unlisted.text) && /developer, reviewer and scribe/.test(unlisted.text), unlisted.text);
    const roleless = await startOver(orchId, { task: 'Do it yourself.' });
    check('so is no role at all: it can start only the listed ones', roleless.isError && /Say which one with role/.test(roleless.text), roleless.text);
    check('a role that is not text is refused, not dropped', (await startOver(orchId, { role: 7, task: 'x' })).isError);
    check('and a task is still required', (await startOver(orchId, { role: 'developer' })).isError);
    check('none of those started anything', helpersOf(db, orchId).length === 2);

    // ── sending work back, at most twice a role ──────────────────────────────────
    const again1 = await startOver(orchId, { role: 'developer', task: 'The review found a fault in line 3; fix it.' });
    const again2 = await startOver(orchId, { role: 'developer', task: 'The test still fails; fix it.' });
    check('the developer can be started again, twice: named apart', !again1.isError && /^Started developer-2\./.test(again1.text) && !again2.isError && /^Started developer-3\./.test(again2.text), `${again1.text} | ${again2.text}`);
    check('and it is counted from the database, by the role it was started as and its unnamed lane', startedInLane(db, orchId, 'developer') === 3 && startedInLane(db, orchId, 'reviewer') === 1 && helpersOf(db, orchId).filter((h) => getHelperRole(db, h.id) === 'developer').length === 3);
    const third = await startOver(orchId, { role: 'developer', task: 'One more go.' });
    check('a fourth start of the same role, with no name, is refused', third.isError && helpersOf(db, orchId).length === 4, third.text);
    check('with a sentence that tells it to ask the user, with the question tool', /Ask the user with the question tool \(AskUserQuestion, or ask_user\)/.test(third.text) && /^You have started the developer 3 times: once/.test(third.text) && /sent its work back 2 times/.test(third.text) && /Do not start it again/.test(third.text), third.text);
    check('other roles are not affected', !(await startOver(orchId, { role: 'scribe', task: 'Write it down.', tier: 'haiku' })).isError);

    // ── a helper never hands off, and is never held ──────────────────────────────
    const helperAccess = sup.toolAccess(dev1.id);
    check('a helper is given no hand_off, and no start_helper: it starts nothing', helperAccess.handOff === false && !helperAccess.helperCap && JSON.stringify((await mcp(dev1.id, 'tools/list')).body.result?.tools?.map((t) => t.name)) === JSON.stringify(CLAUDE_CONDUCTOR));
    check('its run is given no Conductor tools but the Actions ones', !(devRun.options.allowedTools ?? []).some((t) => /hand_off|start_helper|list_helpers/.test(t)) && (devRun.options.allowedTools ?? []).includes('mcp__conductor__actions_list') && !(devRun.prompts[0] ?? '').includes(HAND_OFF_LINE));
    const handed = await mcp(dev1.id, 'tools/call', { name: 'hand_off', arguments: { summary: 'Done.' } });
    check('and calling hand_off anyway is refused: there is no one to hand off to', handed.body.result?.isError === true && /No agent waits for you/.test(handed.body.result.content?.[0]?.text ?? ''));
    // Even with an agent wired to wait for it, which the stack's own screens never do.
    fixture('o128_after', orchJob, { projectId: opid, role: 'after', status: 'queued', dependsOn: [dev1.id], autonomy: DEFAULT_AUTONOMY });
    check('wired so another agent waits for the helper, it still has no hand_off', sup.toolAccess(dev1.id).handOff === false && JSON.stringify((await mcp(dev1.id, 'tools/list')).body.result?.tools?.map((t) => t.name)) === JSON.stringify(CLAUDE_CONDUCTOR));
    check("and the orchestrator's own wait is not a hand-off either", sup.toolAccess(orchId).handOff === false);
    const said128 = (agentId: string, text: string) => eventLog().emit({ projectId: opid, jobId: orchJob, agentId }, { kind: 'text', text });

    // The orchestrator ends its turn, having started helpers: it waits for them, queued.
    orchRun.finish({ cost: 0.1, reason: 'completed' });
    check('it ends its turn and waits for the helpers, giving its slot back', await until(() => getAgent(db, orchId)?.status === 'queued'));

    said128(dev1.id, 'Parser done in src/parse.ts; the tests pass.');
    devRun.finish({ cost: 0.2, reason: 'completed' });
    check('the helper ends done, not held, though another agent waits for it', await until(() => getAgent(db, dev1.id)?.status === 'done'));
    await settle(100);
    check('no hold on it, and no card in Needs You for one', !getHandoff(db, dev1.id).held && getAgent(db, dev1.id)?.handoffHeld === undefined && !alerts().list().some((a) => a.kind === 'handoff_held' && a.agentIds.includes(dev1.id)));
    check('and the agent waiting for it starts, as for any agent that ended', await until(() => getAgent(db, 'o128_after')?.status !== 'queued'));

    // ── the orchestrator hears each helper, and is told to judge it ──────────────
    said128(rev.id, 'Found a fault: parse.ts line 3 drops the last token.');
    revRun.finish({ cost: 0.1, reason: 'completed' });
    await until(() => getAgent(db, rev.id)?.status === 'done');
    // The two send-backs and the scribe are still running; end every helper's run so the orchestrator is woken.
    for (let i = 0; i < 8; i += 1) {
      for (const r of runs) if (!r.finished && (r.prompts[0] ?? '').includes('in a pipeline the orchestrator runs')) r.finish({ cost: 0, reason: 'completed' });
      await settle(80);
    }
    const woke = await until(() => runs.some((r) => r.options.resume === getAgent(db, orchId)?.sdkSessionId && (r.prompts[0] ?? '').includes('Your helpers have finished')));
    check('when they have all ended it is woken in its own session', woke);
    const wokeRun = runs.find((r) => r.options.resume === getAgent(db, orchId)?.sdkSessionId && (r.prompts[0] ?? '').includes('Your helpers have finished'))!;
    const wp = wokeRun?.prompts[0] ?? '';
    check("told what each said, as the next agent in a stack is: the helper's whole conversation", wp.includes('[developer]') && wp.includes('Agent: Parser done in src/parse.ts; the tests pass.') && wp.includes('[reviewer]') && wp.includes('Agent: Found a fault: parse.ts line 3 drops the last token.'), wp);
    check('and told to judge the step, write the next brief, send work back or ask — not "combine it"', /Read what each did before you decide anything/.test(wp) && /send the work back/.test(wp) && /at most 2 times/.test(wp) && /question tool/.test(wp) && !/combine it/.test(wp), wp);
    check('and it ends with the pipeline closing line', wp.includes(pipelineReportClosing(SEND_BACKS_MAX).trim().slice(0, 40)));
    wokeRun.finish({ cost: 0, reason: 'completed' });
    await until(() => getAgent(db, orchId)?.status === 'done');

    // ── an ordinary orchestrator is as it was ────────────────────────────────────
    const plainMade = await launch([{ role: 'builder', model: O_OPUS, helpers: 2, autonomy: rope({ mode: 'acceptEdits' }) }]);
    const plainId = plainMade.body.agents?.[0]?.id ?? '~';
    await until(() => runs.some((r) => (r.prompts[0] ?? '').includes('You orchestrate this builder work')));
    const plainPrompt = runs.find((r) => (r.prompts[0] ?? '').includes('You orchestrate this builder work'))?.prompts[0] ?? '';
    check('its prompt is the old parallel-work one, not the pipeline', /parts that can run in parallel/.test(plainPrompt) && !/one at a time and in order/.test(plainPrompt) && !/pipeline/.test(plainPrompt), plainPrompt);
    check('it is not marked, whatever it starts, and carries no roles', !marksOrchestrator(getAgent(db, plainId)!, [{ parentId: plainId }, { parentId: plainId }]) && getAgent(db, plainId)?.pipelineRoles === undefined && getHelperRoles(db, plainId).length === 0);
    check('with no roles of its own it takes no role, and says so', (await startOver(plainId, { role: 'developer', task: 'x' })).isError && helpersOf(db, plainId).length === 0);
    const plainRole = await startOver(plainId, { role: 'developer', task: 'x' });
    check('in a sentence', /takes no role here/.test(plainRole.text), plainRole.text);
    check('nor a tier', (await startOver(plainId, { tier: 'haiku', task: 'x' })).isError);
    const plainStart = await startOver(plainId, { task: 'Build the API.', name: 'API' });
    const plainHelper = helpersOf(db, plainId)[0];
    check('without a role it starts as it always did: its model, its permissions, the old brief', !plainStart.isError && /^Started builder-api\./.test(plainStart.text) && plainHelper?.model === O_OPUS && plainHelper.autonomy.mode === 'acceptEdits' && (getAgentBrief(db, plainHelper.id) ?? '').includes('Other helpers are working in this folder at the same time') && getHelperRole(db, plainHelper.id) === null, plainStart.text);
    check('its tool schema has no role, and is the old one', (() => {
      const t = toolsFor({ helperCap: 2 }).find((x) => x.name === 'start_helper');
      return !!t && !('role' in (t.inputSchema['properties'] as object)) && JSON.stringify(t.inputSchema['required']) === '["task"]' && t === MCP_TOOLS[0];
    })());
    check('the pipeline prompt is its own text, for the pipeline', (() => {
      const o = pipelineSection('builder', 2, [{ id: 'developer' }]);
      return /one at a time and in order/.test(o) && !/parts that can run in parallel/.test(o);
    })());
    check('the pipeline helper brief names the role, the orchestrator and the step', pipelineHelperBrief('orchestrator', 'validator', 'Write tests.', 'Cover the parser.').includes('You are the validator in a pipeline the orchestrator runs') && pipelineHelperBrief('orchestrator', 'validator', undefined, 'Cover the parser.').includes('Cover the parser.'));

    // ── the defence at start: a row whose rope no longer keeps a reader reading ──
    fixture('o128_loose', orchJob, { projectId: opid, role: 'orchestrator', status: 'working', sdkSessionId: 'sess_o128_loose', helperCap: 3, autonomy: rope() });
    db.prepare('UPDATE agents SET helper_roles = ? WHERE id = ?').run(JSON.stringify([{ ...ROLES[1]!, autonomy: rope({ mode: 'acceptEdits' }) }]), 'o128_loose');
    const loose = await startOver('o128_loose', { role: 'reviewer', task: 'Review it.' });
    check('a reading role whose stored rope would let it write is not started', loose.isError && /reviewer is a reading role/.test(loose.text) && helpersOf(db, 'o128_loose').length === 0, loose.text);


    // ── the other engines: the same roles reach their in-process tools ───────────
    const scopes: { agentId: string; helperCap?: number; handOff?: boolean; roles?: { id: string; tier?: string; model?: string; reads?: boolean }[]; model: string }[] = [];
    const seen = { copilot: backendFor('copilot') };
    registerBackend({
      provider: 'copilot',
      capabilities: { defer: false, resume: true, costUsd: false, effort: true, planMode: false, helperTools: true },
      listModels: async () => [],
      unavailable: () => null,
      create: (d: Db, scope: (typeof scopes)[number]) => {
        scopes.push(scope);
        return {
          agentId: scope.agentId,
          isLive: false,
          sessionId: null,
          run: () => new Promise(() => {}),
          send: () => false,
          setModel: async () => false,
          interrupt: async () => {},
          stop: async () => {},
        } as never;
      },
    });
    const onCopilot = await launch([
      {
        role: 'orchestrator',
        model: 'gpt-5',
        provider: 'copilot',
        autonomy: { ...DEFAULT_AUTONOMY, budgetTokens: 500_000 },
        helpers: pipelineHelperCap(2),
        helperRoles: [
          { id: 'developer', model: 'gpt-5', autonomy: { ...DEFAULT_AUTONOMY, budgetTokens: 500_000 } },
          { id: 'reviewer', model: 'gpt-5', autonomy: { ...DEFAULT_AUTONOMY, budgetTokens: 500_000, mode: 'default', disallowedTools: [...WRITE_TOOLS] } },
        ],
      },
    ]);
    check('a stack on Copilot or OpenRouter launches with its roles, with no tiers to choose between', onCopilot.status === 201 && getAgent(db, onCopilot.body.agents?.[0]?.id ?? '~')?.pipelineRoles?.join() === 'developer,reviewer', `${onCopilot.status} ${onCopilot.body.detail ?? ''}`);
    await until(() => scopes.length > 0);
    check("its backend is given the roles, to build start_helper from in-process", scopes[0]?.helperCap === 6 && scopes[0]?.roles?.map((r) => r.id).join() === 'developer,reviewer' && scopes[0]?.roles?.find((r) => r.id === 'reviewer')?.reads === true && scopes[0]?.roles?.find((r) => r.id === 'developer')?.reads === undefined, JSON.stringify(scopes[0]));
    const copilotTool = toolsFor({ helperCap: scopes[0]?.helperCap, roles: scopes[0]?.roles }).find((t) => t.name === 'start_helper');
    check('which is the schema Claude\'s endpoint serves: a role is required, and a tier is not offered where no tier was listed', JSON.stringify(copilotTool?.inputSchema['required']) === '["role","task"]' && /developer \(on gpt-5\), reviewer \(on gpt-5, reads only\)/.test(copilotTool?.description ?? ''));
    const cpHelper = await startOver(onCopilot.body.agents?.[0]?.id ?? '~', { role: 'reviewer', task: 'Review it.' });
    const cpH = helpersOf(db, onCopilot.body.agents?.[0]?.id ?? '~')[0];
    check('a role starts there too, on the same provider, read-only and capped in tokens', !cpHelper.isError && cpH?.provider === 'copilot' && cpH.model === 'gpt-5' && cpH.autonomy.budgetTokens === 500_000 && readOnlyRefusal('reviewer', cpH.autonomy) === null, cpHelper.text);
    check('and a tier is refused there: this engine has none', (await startOver(onCopilot.body.agents?.[0]?.id ?? '~', { role: 'developer', task: 'x', tier: 'haiku' })).isError);
    if (seen.copilot) registerBackend(seen.copilot);

    // ───────────────────────────────────────────────────────────────────────────
    console.log('\n25b · each piece of work is its own lane: send-backs counted per role and name, and the total a launch choice (Amendment 151)');
    const FOUR: HelperRole[] = [...ROLES, { id: 'validator', tier: 'sonnet', model: O_SONNET, brief: 'Test it.', autonomy: rope({ mode: 'acceptEdits' }), tiers: tierIds }];
    const laneJobs: string[] = [];
    check('the pure rules: a lane is the role and the name, as it is stored; the most in all is 48', PIPELINE_HELPERS_MAX === 48 && helperSlug(' W11 A1! ') === 'w11-a1' && helperSlug(undefined) === '' && sendBackRefusal('developer', 2, 'w11-a1') === null);
    check('a lane at its fourth start is refused by name, and the rest of the sentence is as it was', (() => {
      const why = sendBackRefusal('developer', 3, 'w11-a1') ?? '';
      return why.startsWith('You have started the developer for “w11-a1” 3 times: once, and then you sent its work back 2 times') && /Do not start it again/.test(why) && /say what keeps failing/.test(why) && sendBackRefusal('developer', 3) === sendBackRefusal('developer', 3, '');
    })());

    // A launch may choose the total: above the default, up to PIPELINE_HELPERS_MAX, for a 4-role stack.
    const fourSpec = { ...orchSpec, helperRoles: FOUR };
    check('a 4-role stack defaults to 12 helpers, as before', pipelineHelperCap(FOUR.length) === 12);
    const at48 = await launch([{ ...fourSpec, helpers: 48 }]);
    check('a 4-role stack launched with 48 helpers in all → 201, and keeps 48', at48.status === 201 && getAgent(db, at48.body.agents?.[0]?.id ?? '~')?.helperCap === 48, `${at48.status} ${at48.body.detail ?? ''}`);
    laneJobs.push(at48.body.agents?.[0]?.jobId ?? '~');
    const at49 = await bad({ helperRoles: FOUR, helpers: 49 });
    check('and with 49 → 400, saying the most', at49.status === 400 && /helpers is a whole number from 0 to 48/.test(at49.detail), at49.detail);
    const plain9 = await bad({ helperRoles: undefined, helpers: HELPERS_MAX + 1 });
    check('an ordinary orchestrator is still held to HELPERS_MAX (8), not 48', HELPERS_MAX === 8 && plain9.status === 400 && /from 0 to 8/.test(plain9.detail), plain9.detail);

    const laneMade = await launch([{ ...fourSpec, helpers: 13 }]);
    const laneOrch = laneMade.body.agents?.[0]?.id ?? '~';
    laneJobs.push(laneMade.body.agents?.[0]?.jobId ?? '~');
    check('a 4-role stack launched with 13 helpers in all → 201, and keeps 13', laneMade.status === 201 && getAgent(db, laneOrch)?.helperCap === 13, `${laneMade.status} ${laneMade.body.detail ?? ''}`);
    const lanePrompt = () => runs.map((r) => (r.options.systemPrompt as { append?: string })?.append ?? '')
      .find((prompt) => prompt.includes('up to 13 helpers in all'));
    await until(() => !!lanePrompt());
    const laneP0 = lanePrompt() ?? '';
    check('its prompt says to give new work its own name, and that the same name again is a send-back', /Give each new piece of work its own `name`/.test(laneP0) && /with the same `name` and a new `task`/.test(laneP0) && /send a lane's work back at most 2 times/.test(laneP0), laneP0);
    const laneTool = ((await mcp(laneOrch, 'tools/list')).body.result?.tools ?? []).find((t) => t.name === 'start_helper') as { description?: string; inputSchema: { properties?: Record<string, { description?: string }> } } | undefined;
    check('its start_helper says a new name is new work, and the same name a send-back', /Give new work a new name; the same role with the same name again sends that work back, at most 2 times/.test(laneTool?.description ?? '') && /its lane\. A new name is new work; the same name again is a send-back/.test(laneTool?.inputSchema.properties?.['name']?.description ?? ''), JSON.stringify(laneTool));
    check('and the closing line it is woken with says the same', /with a new `name` for new work/.test(pipelineReportClosing(2)) && /with the same `name`/.test(pipelineReportClosing(2)) && /A lane's work may be sent back at most 2 times/.test(pipelineReportClosing(2)));

    const go = (name: string | undefined, role = 'developer') => startOver(laneOrch, { role, task: `Lane ${name ?? '(none)'}: build it.`, ...(name === undefined ? {} : { name }) });
    const newLanes = [await go('w11-a1'), await go('w11-a2'), await go('w11-a3')];
    check('three starts of the developer under three names all start: three lanes, each its first start', newLanes.every((r) => !r.isError) && /^Started developer-w11-a1\./.test(newLanes[0]!.text) && /^Started developer-w11-a3\./.test(newLanes[2]!.text), newLanes.map((r) => r.text).join(' | '));
    const fourthLane = await go('w11-a4');
    check('and a fourth new name still starts, since the total allows it', !fourthLane.isError && /^Started developer-w11-a4\./.test(fourthLane.text), fourthLane.text);
    const back1 = await go('w11-a1');
    const back2 = await go('W11 A1');
    check('the same name again is a send-back of that lane, twice; the name is normalised as it is stored', !back1.isError && /^Started developer-w11-a1-2\./.test(back1.text) && !back2.isError && /^Started developer-w11-a1-3\./.test(back2.text), `${back1.text} | ${back2.text}`);
    check('counted per lane from the database', startedInLane(db, laneOrch, 'developer', 'w11-a1') === 3 && startedInLane(db, laneOrch, 'developer', 'w11-a2') === 1 && startedInLane(db, laneOrch, 'developer') === 0 && startedInLane(db, laneOrch, 'reviewer', 'w11-a1') === 0);
    const back3 = await go('w11-a1');
    check('the same name at its fourth start is refused, and the refusal names the lane', back3.isError && /^You have started the developer for “w11-a1” 3 times: once, and then you sent its work back 2 times/.test(back3.text) && /Ask the user with the question tool/.test(back3.text) && helpersOf(db, laneOrch).length === 6, back3.text);
    const other = await go('w11-a2');
    check('while another lane of the same role can still be sent back', !other.isError && /^Started developer-w11-a2-2\./.test(other.text), other.text);
    const unnamed = [await go(undefined), await go(undefined), await go(undefined)];
    const unnamed4 = await go(undefined);
    check('starts with no name keep the limit they had: three, as one lane', unnamed.every((r) => !r.isError) && /^Started developer\./.test(unnamed[0]!.text) && /^Started developer-3\./.test(unnamed[2]!.text) && unnamed4.isError && /^You have started the developer 3 times: once/.test(unnamed4.text), [...unnamed, unnamed4].map((r) => r.text).join(' | '));
    const fill = [await go('b1', 'reviewer'), await go('b2', 'reviewer'), await go('b3', 'reviewer')];
    check('other roles have their own lanes', fill.every((r) => !r.isError) && helpersOf(db, laneOrch).length === 13, fill.map((r) => r.text).join(' | '));
    const over = await go('w11-a5');
    check('and the total still refuses past the cap the launch chose, whatever the lane', over.isError && /orchestrator may start 13 helpers, and has started 13/.test(over.text) && helpersOf(db, laneOrch).length === 13, over.text);
    for (const j of laneJobs) await sup.stopJob(j);

    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);
    await send('PATCH', '/api/settings', { settings: { [PERSONAS_KEY]: null } });
    sdk.query = realQuery;
  }

  // ───────────────────────────────────────────────────────────────────────────
  console.log("\n26 · an agent's and a job's budget count what was spent today (Amendment 129), and midnight continues nothing (Amendment 180)");
  {
    sdk.query = fakeQuery as typeof sdk.query;
    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);
    const eyes = await connect();
    // Midnight reads every budget from zero and continues nothing (Amendments 129, 180).
    const D1 = '2032-06-10';
    const D2 = '2032-06-11';
    const D3 = '2032-06-12';
    const D4 = '2032-06-13';

    // The watch is the one Alerts started; its timer is ours to drive while the clock is fake (Amendment 103).
    const watch = dayWatch();
    watch?.stop();
    let now = new Date(2032, 5, 10, 23, 50, 0);
    setDayClock(() => now);
    watch?.check();
    check('the fake clock sets today: day 1', localDay() === D1, localDay());
    const goTo = (to: Date): boolean => {
      now = to;
      return watch?.check() === true;
    };

    const warns = (id: string): Alert[] => alerts().list().filter((a) => a.kind === 'budget_over' && a.agentIds.includes(id));
    const stops = (id: string): Alert[] => alerts().list().filter((a) => a.kind === 'budget' && a.agentIds.includes(id));
    const note = (id: string): string | null => {
      const p = lastStatus(id);
      return p?.kind === 'status' ? (p.error ?? null) : null;
    };
    const rowsOf = (id: string): Array<{ day: string; cost_usd: number; tokens: number }> =>
      db.prepare('SELECT day, cost_usd, tokens FROM agent_spend_daily WHERE agent_id = ? ORDER BY day').all(id) as never;
    /** An agent from before this amendment: it has a lifetime spend and no rows for any day. */
    const before = (id: string, jobId: string, a: Partial<Agent>): void => {
      dfix(id, jobId, a);
      db.prepare('DELETE FROM agent_spend_daily WHERE agent_id = ?').run(id);
    };
    const usageOf = (id: string) => eventLog().forAgent(id).map((e) => e.payload).filter((p) => p.kind === 'usage').at(-1);

    const dpid = (await send<{ project: { id: string } }>('POST', '/api/projects', { path: ROOT, name: 'daily129' })).body.project.id;
    const djob = (id: string): void => {
      insertJob(db, { id, projectId: dpid, prompt: `the ${id} prompt`, isolation: 'in_place', worktreePath: ROOT, branch: 'main', status: 'working', budgetUsd: null });
    };
    const dfix = (id: string, jobId: string, a: Partial<Agent>): void => fixture(id, jobId, { projectId: dpid, ...a });
    djob('job_d129');

    // ── spend accrues per day, by the growth of the lifetime figure ─────────────
    const runCost = async (id: string, cost: number, text = 'carry on'): Promise<void> => {
      const at = runs.length;
      await send('POST', `/api/agents/${id}/message`, { text });
      await until(() => runs.length === at + 1);
      runs[at]!.finish({ cost, reason: 'completed' });
      await until(() => getAgent(db, id)?.status === 'done');
    };
    dfix('d_a', 'job_d129', { status: 'queued' });
    let at = runs.length;
    sup.pump();
    await until(() => runs.length === at + 1);
    check('a fresh agent has spent nothing today, stamped with today', JSON.stringify(getAgent(db, 'd_a')?.spentToday) === JSON.stringify({ day: D1, usd: 0, tokens: 0 }), JSON.stringify(getAgent(db, 'd_a')?.spentToday));
    runs[at]!.finish({ cost: 4, reason: 'completed' });
    await until(() => getAgent(db, 'd_a')?.status === 'done');
    check("a run's cost is the agent's spend on that day", JSON.stringify(rowsOf('d_a')) === JSON.stringify([{ day: D1, cost_usd: 4, tokens: 0 }]), JSON.stringify(rowsOf('d_a')));
    check('and it is on the wire, beside the lifetime figure', near(getAgent(db, 'd_a')?.spentToday?.usd, 4) && getAgent(db, 'd_a')?.spentToday?.day === D1 && near(getAgent(db, 'd_a')?.costUsd, 4));
    const u1 = usageOf('d_a');
    check('the usage event carries the day too, for a page that is watching', u1?.kind === 'usage' && u1.today?.day === D1 && near(u1.today.usd, 4), JSON.stringify(u1));
    await runCost('d_a', 9);
    check('a resumed run adds only the growth: 9 less the 4 it had, not 13', near(agentSpentToday(db, 'd_a').usd, 9) && near(getAgent(db, 'd_a')?.costUsd, 9), JSON.stringify(rowsOf('d_a')));
    await runCost('d_a', 2, 'and again');
    check('a session that saved no total starts again from zero: the 2 it reports are added', near(getAgent(db, 'd_a')?.costUsd, 11) && near(agentSpentToday(db, 'd_a').usd, 11), JSON.stringify(rowsOf('d_a')));
    const day1Total = costToday(db);
    goTo(new Date(2032, 5, 11, 0, 0, 20));
    check('on the next day it has spent nothing, and yesterday\'s row is kept', agentSpentToday(db, 'd_a').day === D2 && agentSpentToday(db, 'd_a').usd === 0 && near(rowsOf('d_a')[0]?.cost_usd, 11), JSON.stringify(rowsOf('d_a')));
    check('its lifetime figure did not move', near(getAgent(db, 'd_a')?.costUsd, 11));
    await runCost('d_a', 14);
    check('and the day it spends on is the day it arrives: 3 on day 2, 11 still on day 1', JSON.stringify(rowsOf('d_a').map((r) => [r.day, r.cost_usd])) === JSON.stringify([[D1, 11], [D2, 3]]), JSON.stringify(rowsOf('d_a')));
    check("the machine's day total counts day 2's $3 and not the agent's whole $14", near(costToday(db), 3) && day1Total > 0, `${costToday(db)}`);
    goTo(new Date(2032, 5, 10, 23, 55, 0));
    check('a clock moved back reads the earlier day again, as the watch does', agentSpentToday(db, 'd_a').day === D1 && near(agentSpentToday(db, 'd_a').usd, 11));

    // ── the cap reads today, not the lifetime ───────────────────────────────────
    before('d_life', 'job_d129', { sdkSessionId: 'sess_life', costUsd: 80 });
    check("an agent from before: $80 in its life, no rows, so nothing today", near(getAgent(db, 'd_life')?.costUsd, 80) && getAgent(db, 'd_life')?.spentToday?.usd === 0);
    check('its $25 budget is not reached: state ok', budgetState(getAgent(db, 'd_life')!) === 'ok');
    at = runs.length;
    const lifeMsg = await send<{ delivery?: string }>('POST', '/api/agents/d_life/message', { text: 'go' });
    check('so a message is accepted', lifeMsg.status === 200 && lifeMsg.body.delivery === 'resumed' && (await until(() => runs.length === at + 1)), JSON.stringify(lifeMsg.body));
    check('and the SDK is given no budget limit', runs[at]?.options.maxBudgetUsd === undefined, String(runs[at]?.options.maxBudgetUsd));
    runs[at]?.finish({ cost: 83, reason: 'completed' });
    await until(() => getAgent(db, 'd_life')?.status === 'done');
    check('its $3 of growth is today\'s spend; the lifetime is $83', near(agentSpentToday(db, 'd_life').usd, 3) && near(getAgent(db, 'd_life')?.costUsd, 83));
    check('the shared rule gives the same figure with the stamp it was given', JSON.stringify(agentBudget(getAgent(db, 'd_life')!)) === JSON.stringify({ unit: 'usd', spent: 3, budget: 25 }), JSON.stringify(agentBudget(getAgent(db, 'd_life')!)));

    // ── what a budget does at the day change ────────────────────────────────────
    // On day 1: one over its budget and working on, one and a job's agent the old ceiling paused
    // (before Amendment 180, so their notes are the old ones), one past twice its budget, one a person paused.
    dfix('d_over', 'job_d129', { sdkSessionId: 'sess_over', costUsd: 27 });
    dfix('d_pause', 'job_d129', { status: 'paused', sdkSessionId: 'sess_pause', costUsd: 55 });
    eventLog().emit({ projectId: dpid, jobId: 'job_d129', agentId: 'd_pause' }, { kind: 'status', status: 'paused', error: 'budget reached for today — spent $55 of its $25 daily budget, which stops it at $50' });
    dfix('d_flow', 'job_d129', { status: 'queued', costUsd: 55 });
    djob('job_d129_job');
    dfix('e_a', 'job_d129_job', { sdkSessionId: 'sess_e_a', costUsd: 55 });
    dfix('e_b', 'job_d129_job', { role: 'reviewer', status: 'paused', dependsOn: ['e_a'], sdkSessionId: 'sess_e_b', costUsd: 45 });
    eventLog().emit({ projectId: dpid, jobId: 'job_d129_job', agentId: 'e_b' }, { kind: 'status', status: 'paused', error: 'job budget reached for today' });
    dfix('d_user', 'job_d129', { status: 'paused', sdkSessionId: 'sess_user', costUsd: 60 });
    eventLog().emit({ projectId: dpid, jobId: 'job_d129', agentId: 'd_user' }, { kind: 'status', status: 'paused', error: 'paused by the user' });
    alerts().refresh();
    at = runs.length;
    sup.pump();
    await until(() => runs.length === at + 1);
    const flow = runs[at]!;
    check('on day 1: d_over is over its budget and warned about, not stopped', warns('d_over').length === 1 && getAgent(db, 'd_over')?.status === 'done' && budgetState(getAgent(db, 'd_over')!) === 'over', JSON.stringify(warns('d_over')));
    check("d_flow, $55 into a $25 budget today, was launched all the same, and with no SDK limit", getAgent(db, 'd_flow')?.status === 'working' && flow.options.maxBudgetUsd === undefined, String(flow.options.maxBudgetUsd));
    check('d_pause, paused by the old ceiling, is a budget card that says continue carries on', getAgent(db, 'd_pause')?.status === 'paused' && stops('d_pause').length === 1 && stops('d_pause')[0]!.cause === 'budget_exhausted', String(note('d_pause')));
    check("and e_b, held by the old job ceiling, is the job's card; the job is only over now", capState(jobCostToday(db, 'job_d129_job'), jobCap(agentsForJob(db, 'job_d129_job'))) === 'over' && stops('e_b')[0]?.cause === 'job_budget_reached');

    const dismissed = warns('d_over')[0]!;
    check('the warning is put away for the day', (await fetch(`${BASE}/api/alerts/${encodeURIComponent(dismissed.id)}/dismiss`, { method: 'POST' })).status === 204 && warns('d_over').length === 0);

    // ── midnight, with a run in flight ──────────────────────────────────────────
    const mark = eyes.frames.length;
    const runsAtTurn = runs.length;
    const eventsOf = (id: string) => eventLog().forAgent(id).length;
    const pauseEvents = eventsOf('d_pause');
    check('the day turns once', goTo(new Date(2032, 5, 11, 0, 0, 20)) && localDay() === D2);
    await settle(80);
    check('d_over is under its budget again: its own spent is back at zero, and the lifetime $27 stays', getAgent(db, 'd_over')?.spentToday?.day === D2 && getAgent(db, 'd_over')?.spentToday?.usd === 0 && budgetState(getAgent(db, 'd_over')!) === 'ok' && near(getAgent(db, 'd_over')?.costUsd, 27));
    check('the agents that spent yesterday are pushed afresh, so an open page redraws', eyes.frames.slice(mark).some((f) => f.type === 'entities' && (f.agents ?? []).some((a) => a.id === 'd_over' && a.spentToday?.day === D2 && a.spentToday.usd === 0)), `${eyes.frames.length - mark} frames`);
    check('and a stale day stamp reads as nothing spent, for a page that has not heard yet', JSON.stringify(agentBudget({ spentToday: { day: D1, usd: 99, tokens: 0 }, autonomy: { ...DEFAULT_AUTONOMY, budgetUsd: 25 } })) === JSON.stringify({ unit: 'usd', spent: 0, budget: 25 }));
    check('nothing started by itself: not one new run at midnight', runs.length === runsAtTurn && getAgent(db, 'd_pause')?.status === 'paused' && getAgent(db, 'e_b')?.status === 'paused' && getAgent(db, 'd_user')?.status === 'paused');
    check('and no pause is rewritten: the old notes and the same single cards stand', eventsOf('d_pause') === pauseEvents && budgetStop(note('d_pause') ?? '') === 'budget_exhausted' && stops('d_pause').length === 1 && budgetStop(note('e_b') ?? '') === 'job_budget_reached' && stops('e_b').length === 1, `${eventsOf('d_pause') - pauseEvents} events`);
    check("a pause that was not about a budget is left as it was", note('d_user') === 'paused by the user' && stops('d_user').length === 0);
    check("the job's figure is back to zero", jobCostToday(db, 'job_d129_job') === 0 && capState(jobCostToday(db, 'job_d129_job'), jobCap(agentsForJob(db, 'job_d129_job'))) === 'ok' && near(agentsForJob(db, 'job_d129_job').reduce((n, a) => n + a.costUsd, 0), 100));
    check('and a look on the same day does not turn it', watch?.check() === false);

    // the run in flight when the day turned: its cost is today's
    flow.finish({ cost: 67, reason: 'completed' });
    await until(() => getAgent(db, 'd_flow')?.status === 'done');
    check("the run that crossed midnight is credited to the day its result arrived", JSON.stringify(rowsOf('d_flow').map((r) => [r.day, r.cost_usd])) === JSON.stringify([[D1, 55], [D2, 12]]), JSON.stringify(rowsOf('d_flow')));

    // a new day's warning is a new warning, not hidden by yesterday's dismissal
    addSpendToday(db, 'd_over', { usd: 26 });
    alerts().refresh();
    check("spending past the budget again on day 2 warns again, with day 2 in its id", warns('d_over').length === 1 && warns('d_over')[0]!.id !== dismissed.id && warns('d_over')[0]!.id.endsWith(`:${D2}`) && near(warns('d_over')[0]!.spent, 26), JSON.stringify(warns('d_over')));

    // ── continue needs no raise ─────────────────────────────────────────────────
    at = runs.length;
    const cont = await send<unknown>('POST', '/api/agents/d_pause/resume');
    check('a plain continue is accepted for the agent the old ceiling paused', cont.status === 200 && (await until(() => runs.length === at + 1)), JSON.stringify(cont));
    check('the SDK is given no budget limit', runs[at]?.options.maxBudgetUsd === undefined, String(runs[at]?.options.maxBudgetUsd));
    check('and the card clears with the pause', stops('d_pause').length === 0);
    runs[at]?.finish({ cost: 56, reason: 'completed' });
    await until(() => getAgent(db, 'd_pause')?.status === 'done');
    check("its growth since is day 2's, the rest of its $56 is the past", near(agentSpentToday(db, 'd_pause').usd, 1) && near(getAgent(db, 'd_pause')?.costUsd, 56));
    at = runs.length;
    const contJob = await send<unknown>('POST', '/api/agents/e_b/resume');
    check("the agent held for its job's budget starts on a plain continue too", contJob.status === 200 && (await until(() => runs.length === at + 1)), JSON.stringify(contJob));
    runs[at]?.finish({ cost: 46, reason: 'completed' });
    await until(() => getAgent(db, 'e_b')?.status === 'done');
    const msgUser = await send<{ delivery?: string }>('POST', '/api/agents/d_user/message', { text: 'go' });
    check('and a message to an agent over its lifetime figure is not refused', msgUser.status === 200, JSON.stringify(msgUser.body));
    at = runs.length;
    await until(() => runs.length >= at + 1 || getAgent(db, 'd_user')?.status === 'working');
    for (const r of runs) if (!r.finished) r.finish({ cost: 60, reason: 'completed' });
    await until(() => sup.slots.used === 0);

    // ── a token budget, on an engine that reports no dollars ───────────────────
    dfix('d_tok', 'job_d129', { status: 'queued', provider: 'copilot', model: 'gpt-5-mini', autonomy: { ...DEFAULT_AUTONOMY, budgetTokens: 100 } } as Partial<Agent>);
    sup.pump();
    await until(() => copilotSessions.some((x) => x.id === 'd_tok'));
    const tokSession = copilotSessions.filter((x) => x.id === 'd_tok').at(-1)!;
    tokSession.emit('assistant.usage', { model: 'gpt-5-mini', inputTokens: 60, outputTokens: 60 });
    check('on day 2, 120 tokens of a 100-token budget: over it, warned, still working', await until(() => warns('d_tok').length === 1) && getAgent(db, 'd_tok')?.status === 'working' && warns('d_tok')[0]?.unit === 'tokens' && warns('d_tok')[0]?.spent === 120, JSON.stringify(warns('d_tok')));
    check("it is the call's tokens that went to the day: input plus output", JSON.stringify(rowsOf('d_tok').map((r) => [r.day, r.cost_usd, r.tokens])) === JSON.stringify([[D2, 0, 120]]), JSON.stringify(rowsOf('d_tok')));
    goTo(new Date(2032, 5, 12, 0, 0, 20));
    check('on day 3 the token budget is renewed: the warning clears and the day reads zero', warns('d_tok').length === 0 && getAgent(db, 'd_tok')?.spentToday?.tokens === 0 && getAgent(db, 'd_tok')?.inputTokens === 60);
    tokSession.emit('assistant.usage', { model: 'gpt-5-mini', inputTokens: 100, outputTokens: 10 });
    check('110 tokens today is over the budget, and its 230 over its life is not what it reads', await until(() => warns('d_tok').length === 1) && getAgent(db, 'd_tok')?.status === 'working' && getAgent(db, 'd_tok')?.inputTokens === 160 && getAgent(db, 'd_tok')?.outputTokens === 70 && warns('d_tok')[0]?.spent === 110, JSON.stringify(warns('d_tok')));
    tokSession.emit('assistant.usage', { model: 'gpt-5-mini', inputTokens: 100, outputTokens: 0 });
    await until(() => warns('d_tok')[0]?.spent === 210);
    await settle(60);
    check('210 today, past twice the budget: still working, not aborted, only warned', getAgent(db, 'd_tok')?.status === 'working' && tokSession.aborts === 0 && stops('d_tok').length === 0, `${getAgent(db, 'd_tok')?.status} ${tokSession.aborts} ${note('d_tok')}`);
    goTo(new Date(2032, 5, 13, 0, 0, 20));
    check('on day 4 it is still working, with nothing spent yet and the warning gone', getAgent(db, 'd_tok')?.status === 'working' && getAgent(db, 'd_tok')?.spentToday?.day === D4 && getAgent(db, 'd_tok')?.spentToday?.tokens === 0 && warns('d_tok').length === 0);
    tokSession.emit('session.idle', {});
    await until(() => getAgent(db, 'd_tok')?.status === 'done');

    // ── removing an agent removes its days ──────────────────────────────────────
    check('d_a has rows for two days before it is removed', rowsOf('d_a').length === 2);
    const removed = await fetch(`${BASE}/api/agents/d_a`, { method: 'DELETE' });
    check('removing it → 200', removed.status === 200, String(removed.status));
    check('removes its rows with it', rowsOf('d_a').length === 0 && getAgent(db, 'd_a') === undefined);
    check("but the machine's day totals keep the money that was spent", row<{ n: number }>(db.prepare("SELECT COUNT(*) AS n FROM cost_daily WHERE day >= '2032-01-01' AND cost_usd > 0").get())!.n >= 2);
    check("and which agents spent on a day is read from the rows that are left", agentsThatSpentOn(db, D1).includes('d_over') && !agentsThatSpentOn(db, D1).includes('d_a'));

    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);
    setDayClock();
    watch?.check();
    watch?.start();
    db.prepare("DELETE FROM cost_daily WHERE day >= '2032-01-01'").run();
    eyes.close();
    sdk.query = realQuery;
  }

  console.log('\n27 · a new day continues nothing by itself; an agent an old budget paused is continued by hand (Amendment 180, superseding 140)');
  {
    sdk.query = fakeQuery as typeof sdk.query;
    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);
    const eyes = await connect();
    const Q1 = '2033-02-10';
    const Q2 = '2033-02-11';
    const Q4 = '2033-02-13';

    const watch = dayWatch();
    watch?.stop();
    let now = new Date(2033, 1, 10, 23, 50, 0);
    setDayClock(() => now);
    watch?.check();
    check('the fake clock sets today: day 1', localDay() === Q1, localDay());
    const goTo = (to: Date): boolean => {
      now = to;
      return watch?.check() === true;
    };
    const stops = (id: string): Alert[] => alerts().list().filter((a) => a.kind === 'budget' && a.agentIds.includes(id));
    const note = (id: string): string | null => {
      const p = lastStatus(id);
      return p?.kind === 'status' ? (p.error ?? null) : null;
    };
    const runFor = (session: string, from: number): FakeRun | undefined => runs.slice(from).find((r) => r.options.resume === session);
    const statusAt = (id: string, iso: string): void => {
      db.prepare("UPDATE events SET ts = ? WHERE agent_id = ? AND kind = 'status'").run(iso, id);
    };
    // The midnight continue was a setting (Amendment 140); a value left stored from then must do nothing.
    const setResume = (v: unknown) => send<{ detail?: string }>('PATCH', '/api/settings', { settings: { 'conductor.budgetResumeAtMidnight': v } });
    check('a conductor.budgetResumeAtMidnight left stored is only a name now: it is kept, and read by nothing', (await setResume('on')).status === 200);

    const qpid = (await send<{ project: { id: string } }>('POST', '/api/projects', { path: ROOT, name: 'midnight177' })).body.project.id;
    const qjob = (id: string): void => {
      insertJob(db, { id, projectId: qpid, prompt: `the ${id} prompt`, isolation: 'in_place', worktreePath: ROOT, branch: 'main', status: 'working', budgetUsd: null });
    };
    const qfix = (id: string, jobId: string, a: Partial<Agent>): void => fixture(id, jobId, { projectId: qpid, ...a });
    const paused = (id: string, jobId: string, error: string, a: Partial<Agent> = {}): void => {
      qfix(id, jobId, { status: 'paused', sdkSessionId: `sess_${id}`, ...a });
      eventLog().emit({ projectId: qpid, jobId, agentId: id }, { kind: 'status', status: 'paused', error });
    };
    qjob('job_q4');
    qjob('job_q4_job');

    // On day 1, what the old ceiling left paused (its notes, a midnight's renewed rewrite of one, and a job
    // hold), beside a pause a person made and one for something else.
    paused('q_ceil', 'job_q4', 'budget reached for today — spent $55 of its $25 daily budget, which stops it at $50', { costUsd: 55 });
    paused('q_renewed', 'job_q4', 'budget reached — its $25 daily budget is renewed for 2033-02-10, no raise needed', { costUsd: 55 });
    qfix('qj_a', 'job_q4_job', { sdkSessionId: 'sess_qj_a', costUsd: 55 });
    paused('qj_b', 'job_q4_job', 'job budget reached for today', { role: 'reviewer', dependsOn: ['qj_a'], costUsd: 45 });
    paused('q_user', 'job_q4', 'paused by the user', { costUsd: 60 });
    paused('q_other', 'job_q4', strandNote('architect'));
    alerts().refresh();
    check(
      'each old budget pause is one budget card, by which budget its note names',
      stops('q_ceil')[0]?.cause === 'budget_exhausted' && stops('q_renewed')[0]?.cause === 'budget_exhausted' && stops('qj_b')[0]?.cause === 'job_budget_reached' && stops('q_user').length === 0 && stops('q_other').length === 0,
      JSON.stringify(alerts().list().filter((a) => a.kind === 'budget')),
    );

    // ── midnight, with a slot free ──────────────────────────────────────────────
    const eventsOf = (id: string) => eventLog().forAgent(id).length;
    const before = ['q_ceil', 'q_renewed', 'qj_b', 'q_user', 'q_other'].map(eventsOf).join();
    let at = runs.length;
    check('the day turns', goTo(new Date(2033, 1, 11, 0, 0, 20)) && localDay() === Q2);
    await settle(80);
    sup.pump();
    await settle(60);
    check('nothing is continued: not one run, and every pause is still a pause', runs.length === at && ['q_ceil', 'q_renewed', 'qj_b', 'q_user', 'q_other'].every((id) => getAgent(db, id)?.status === 'paused'), `${runs.length - at} runs`);
    check('and no pause is written to: the notes are as they were', ['q_ceil', 'q_renewed', 'qj_b', 'q_user', 'q_other'].map(eventsOf).join() === before && note('q_user') === 'paused by the user' && note('q_other') === strandNote('architect'));
    check('the budget cards stand, the same single ones', stops('q_ceil').length === 1 && stops('q_renewed').length === 1 && stops('qj_b').length === 1);

    // ── the daemon was down at midnight ────────────────────────────────────────
    statusAt('q_ceil', new Date(2033, 1, 11, 22, 0, 0).toISOString());
    now = new Date(2033, 1, 13, 1, 0, 0);
    check('day 4 has come with no turn seen', localDay() === Q4 && getAgent(db, 'q_ceil')?.status === 'paused');
    check('and there is no catching up at start: the supervisor has no catchUpDay', !('catchUpDay' in sup));
    check('routes/session.ts runs none at start', !/catchUpDay/.test(readFileSync(new URL('../routes/session.ts', import.meta.url), 'utf8')));
    check('and the supervisor has no new-day nudge or midnight setting to read', !/NEW_DAY_NUDGE|budgetResumeAtMidnight|resumeAtMidnight/.test(readFileSync(new URL('./supervisor.ts', import.meta.url), 'utf8')));
    at = runs.length;
    sup.pump();
    await settle(60);
    check('a pump starts none of them either', runs.length === at && getAgent(db, 'q_ceil')?.status === 'paused');

    // ── continued by hand, never refused ───────────────────────────────────────
    at = runs.length;
    const cont = await send<unknown>('POST', '/api/agents/q_ceil/resume');
    check('a plain continue is accepted for the agent the old ceiling paused, with no raise', cont.status === 200 && (await until(() => runFor('sess_q_ceil', at) !== undefined)), JSON.stringify(cont));
    check('it resumes its own session with no budget limit for the SDK', runFor('sess_q_ceil', at)!.options.maxBudgetUsd === undefined);
    check('and its card clears with the pause', stops('q_ceil').length === 0);
    runFor('sess_q_ceil', at)!.finish({ cost: 56, reason: 'completed' });
    await until(() => getAgent(db, 'q_ceil')?.status === 'done');
    at = runs.length;
    const contJob = await send<unknown>('POST', '/api/agents/qj_b/resume');
    check("the agent the old job ceiling held starts on a plain continue, the job past twice its budget", contJob.status === 200 && (await until(() => runFor('sess_qj_b', at) !== undefined)) && stops('qj_b').length === 0, JSON.stringify(contJob));
    runFor('sess_qj_b', at)!.finish({ cost: 46, reason: 'completed' });
    await until(() => getAgent(db, 'qj_b')?.status === 'done');
    at = runs.length;
    const msg = await send<{ delivery?: string }>('POST', '/api/agents/q_renewed/message', { text: 'one more thing' });
    check('and a message carries on the one a midnight once marked renewed', msg.status === 200 && msg.body.delivery === 'resumed' && (await until(() => runFor('sess_q_renewed', at) !== undefined)), JSON.stringify(msg.body));
    const msgRun = runFor('sess_q_renewed', at);
    await until(() => (msgRun?.prompts.length ?? 0) > 0);
    check('with the message as it was sent: there is no new-day nudge', msgRun?.prompts[0] === 'one more thing', JSON.stringify(msgRun?.prompts));
    msgRun?.finish({ cost: 57, reason: 'completed' });
    await until(() => getAgent(db, 'q_renewed')?.status === 'done');
    check("a person's pause and the other one are left as they were", getAgent(db, 'q_user')?.status === 'paused' && getAgent(db, 'q_other')?.status === 'paused');

    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);
    setDayClock();
    watch?.check();
    watch?.start();
    await setResume(null);
    db.prepare("DELETE FROM cost_daily WHERE day >= '2033-01-01'").run();
    eyes.close();
    sdk.query = realQuery;
  }

  console.log("\n28 · each agent, project and the fleet keep a total beside today's, and removing an agent keeps it (Amendment 146)");
  {
    sdk.query = fakeQuery as typeof sdk.query;
    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);
    const eyes = await connect();
    await until(() => eyes.frames.some((f) => f.type === 'hello'));
    const hello = eyes.frames.find((f) => f.type === 'hello');
    check(
      "the snapshot carries the fleet's all-time total and each project's pair",
      hello?.type === 'hello' && typeof hello.snapshot.costTotal === 'number' && Array.isArray(hello.snapshot.projectSpend) && hello.snapshot.projectSpend.length === listProjects(db).length,
      JSON.stringify(hello?.type === 'hello' ? hello.snapshot.projectSpend : null),
    );
    const T1 = '2034-03-10';
    const T2 = '2034-03-11';
    const watch = dayWatch();
    watch?.stop();
    let now = new Date(2034, 2, 10, 12, 0, 0);
    setDayClock(() => now);
    watch?.check();
    check('the fake clock sets today', localDay() === T1, localDay());

    const tpid = (await send<{ project: { id: string } }>('POST', '/api/projects', { path: ROOT, name: 'totals146' })).body.project.id;
    insertJob(db, { id: 'job_t146', projectId: tpid, prompt: 'the totals prompt', isolation: 'in_place', worktreePath: ROOT, branch: 'main', status: 'working', budgetUsd: null });
    const tfix = (id: string, a: Partial<Agent>): void => fixture(id, 'job_t146', { projectId: tpid, ...a });
    const mine = (): ProjectSpend => projectSpend(db).find((p) => p.projectId === tpid) ?? { projectId: tpid, today: 0, total: 0, tokensToday: 0, tokensTotal: 0 };
    const base = { project: mine(), fleet: costTotal(db) };

    // ── a credited run raises the agent's, the project's and the fleet's totals ──
    tfix('t_a', { status: 'queued' });
    const mark = eyes.frames.length;
    let at = runs.length;
    sup.pump();
    await until(() => runs.length === at + 1);
    runs[at]!.finish({ cost: 6, reason: 'completed' });
    await until(() => getAgent(db, 't_a')?.status === 'done');
    check("the agent: $6 today and $6 over its life", near(getAgent(db, 't_a')?.spentToday?.usd, 6) && near(getAgent(db, 't_a')?.costUsd, 6));
    check("its project: $6 more today and in total", near(mine().today - base.project.today, 6) && near(mine().total - base.project.total, 6), JSON.stringify(mine()));
    check("the fleet's all-time total: $6 more", near(costTotal(db) - base.fleet, 6), `${costTotal(db)} vs ${base.fleet}`);
    check(
      'and every page is told all three in the cost frame',
      await until(() =>
        eyes.frames.slice(mark).some((f) => f.type === 'cost' && near(f.costTotal, costTotal(db)) && f.projectSpend?.some((p) => p.projectId === tpid && near(p.total, mine().total)) === true),
      ),
    );
    check('a project that spent nothing is listed with zeros', projectSpend(db).length === listProjects(db).length);

    // tokens, for an engine that reports no dollars
    tfix('t_tok', { provider: 'copilot', model: 'gpt-5-mini' } as Partial<Agent>);
    addSpendToday(db, 't_tok', { tokens: 1200 });
    check("a token engine's day grows its project's tokens today and in total", mine().tokensToday - base.project.tokensToday === 1200 && mine().tokensTotal - base.project.tokensTotal === 1200, JSON.stringify(mine()));
    check('a credit to an agent that is gone records nothing anywhere', (() => {
      const before = JSON.stringify(projectSpend(db));
      addSpendToday(db, 't_nobody', { usd: 5, tokens: 5 });
      return JSON.stringify(projectSpend(db)) === before;
    })());

    // ── removing the agent keeps the project's and the fleet's ──
    const kept = { project: mine(), fleet: costTotal(db) };
    const gone = await fetch(`${BASE}/api/agents/t_a`, { method: 'DELETE' });
    check('removing the agent → 200, and its own days go with it', gone.status === 200 && getAgent(db, 't_a') === undefined && agentsThatSpentOn(db, T1).every((id) => id !== 't_a'));
    check("its project's today and total are what they were", near(mine().today, kept.project.today) && near(mine().total, kept.project.total), JSON.stringify(mine()));
    check("and the fleet's total", near(costTotal(db), kept.fleet));
    const jobGone = await fetch(`${BASE}/api/jobs/job_t146`, { method: 'DELETE' });
    check('removing the whole job keeps them too', [200, 204].includes(jobGone.status) && near(mine().total, kept.project.total) && mine().tokensTotal === kept.project.tokensTotal, `${jobGone.status} ${JSON.stringify(mine())}`);

    // ── the day change resets today, not the totals ──
    const turn = eyes.frames.length;
    now = new Date(2034, 2, 11, 0, 0, 20);
    check('the day turns', watch?.check() === true && localDay() === T2);
    check("today reads zero for the project and the fleet", mine().today === 0 && mine().tokensToday === 0 && costToday(db) === 0);
    check('the totals do not move', near(mine().total, kept.project.total) && mine().tokensTotal === kept.project.tokensTotal && near(costTotal(db), kept.fleet));
    check(
      "and the day change's cost frame says so",
      await until(() => eyes.frames.slice(turn).some((f) => f.type === 'cost' && f.costToday === 0 && near(f.costTotal, kept.fleet) && f.projectSpend?.some((p) => p.projectId === tpid && p.today === 0 && near(p.total, kept.project.total)) === true)),
    );

    // ── the backfill, on a database from before 240 ──
    {
      const old = new DatabaseSync(':memory:');
      old.exec('PRAGMA foreign_keys = ON');
      const dir = new URL('../db/migrations/', import.meta.url);
      const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
      for (const f of files.filter((f) => f < '240')) old.exec(readFileSync(new URL(f, dir), 'utf8'));
      old.exec(`INSERT INTO projects (id, name, path, created_at) VALUES ('bp1', 'one', '/tmp/bp1', 'x'), ('bp2', 'two', '/tmp/bp2', 'x'), ('bp3', 'three', '/tmp/bp3', 'x')`);
      old.exec(`INSERT INTO jobs (id, project_id, prompt, isolation, worktree_path, branch, status, created_at) VALUES
        ('bj1', 'bp1', 'p', 'in_place', '/tmp/bp1', 'main', 'done', 'x'), ('bj2', 'bp2', 'p', 'in_place', '/tmp/bp2', 'main', 'done', 'x'), ('bj3', 'bp3', 'p', 'in_place', '/tmp/bp3', 'main', 'done', 'x')`);
      const ag = old.prepare(`INSERT INTO agents (id, job_id, project_id, role, model, status, cost_usd, input_tokens, output_tokens, provider) VALUES (?, ?, ?, 'builder', 'm', 'done', ?, ?, ?, ?)`);
      ag.run('ba1', 'bj1', 'bp1', 10, 500, 300, 'claude');   // $10 in its life, of which $3 today and $2 the day before
      ag.run('ba2', 'bj1', 'bp1', 4, 0, 0, 'claude');        // $4, from before 129: no days at all
      ag.run('ba3', 'bj1', 'bp1', 0, 600, 400, 'copilot');   // 1000 tokens in its life, 250 of them today
      ag.run('ba4', 'bj2', 'bp2', 7, 0, 0, 'claude');        // a second project
      const sd = old.prepare('INSERT INTO agent_spend_daily (agent_id, day, cost_usd, tokens) VALUES (?, ?, ?, ?)');
      sd.run('ba1', '2034-03-10', 3, 0);
      sd.run('ba1', '2034-03-09', 2, 0);
      sd.run('ba3', '2034-03-10', 0, 250);
      old.exec(readFileSync(new URL('240_spend_totals.sql', dir), 'utf8'));
      const got = old.prepare('SELECT project_id, day, cost_usd, tokens FROM project_spend_daily ORDER BY project_id, day').all() as Array<{ project_id: string; day: string; cost_usd: number; tokens: number }>;
      const at1 = (p: string, d: string) => got.find((r) => r.project_id === p && r.day === d);
      check('the backfill copies every dated day of the agents, per project', near(at1('bp1', '2034-03-10')?.cost_usd, 3) && at1('bp1', '2034-03-10')?.tokens === 250 && near(at1('bp1', '2034-03-09')?.cost_usd, 2), JSON.stringify(got));
      check(
        "and a 'before' row with the rest of the lifetime: $14 less the $5 dated, 1000 tokens less the 250",
        at1('bp1', '0000-00-00')?.cost_usd === 9 && at1('bp1', '0000-00-00')?.tokens === 750,
        JSON.stringify(at1('bp1', '0000-00-00')),
      );
      check("so the project's total starts at its agents' lifetime, and today at today's", near(got.filter((r) => r.project_id === 'bp1').reduce((n, r) => n + r.cost_usd, 0), 14) && got.filter((r) => r.project_id === 'bp1').reduce((n, r) => n + r.tokens, 0) === 1000);
      check('a project whose agents had no days gets its lifetime as before', at1('bp2', '0000-00-00')?.cost_usd === 7 && got.filter((r) => r.project_id === 'bp2').length === 1);
      check('a project that spent nothing gets no row', got.every((r) => r.project_id !== 'bp3'));
      // Read the way the daemon reads it, with today at 2034-03-10.
      const readNow = now;
      now = new Date(2034, 2, 10, 9, 0, 0);
      const bp1 = projectSpend(old).find((p) => p.projectId === 'bp1');
      now = readNow;
      check("and projectSpend reads it: today $3 and 250 tokens, in all $14 and 1000", near(bp1?.today, 3) && bp1?.tokensToday === 250 && near(bp1?.total, 14) && bp1?.tokensTotal === 1000, JSON.stringify(bp1));
      old.close();
    }

    setDayClock();
    watch?.check();
    watch?.start();
    db.prepare("DELETE FROM cost_daily WHERE day >= '2034-01-01'").run();
    db.prepare("DELETE FROM project_spend_daily WHERE day >= '2034-01-01'").run();
    eyes.close();
    sdk.query = realQuery;
  }

  console.log('\n29 · every agent launched before runs shell unattended, except a reading one, with git push still denied (Amendment 175)');
  {
    const old = new DatabaseSync(':memory:');
    old.exec('PRAGMA foreign_keys = ON');
    const dir = new URL('../db/migrations/', import.meta.url);
    const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
    for (const f of files.filter((f) => f < '285')) old.exec(readFileSync(new URL(f, dir), 'utf8'));
    old.exec(`INSERT INTO projects (id, name, path, created_at) VALUES ('sp', 'shell', '/tmp/sp', 'x')`);
    old.exec(`INSERT INTO jobs (id, project_id, prompt, isolation, worktree_path, branch, status, created_at) VALUES ('sj', 'sp', 'p', 'in_place', '/tmp/sp', 'main', 'working', 'x')`);
    const push = 'Bash(git push:*)';
    const writer = { mode: 'acceptEdits', allowedTools: ['Edit', 'Write'], disallowedTools: [push], budgetUsd: 5 };
    const reader = { mode: 'default', allowedTools: [...READ_ONLY_BASH], disallowedTools: [...WRITE_TOOLS, push], budgetUsd: 5 };
    const ag = old.prepare(`INSERT INTO agents (id, job_id, project_id, role, model, status, autonomy, helper_roles, helper_role) VALUES (?, 'sj', 'sp', ?, 'm', 'queued', ?, ?, ?)`);
    const put = (id: string, role: string, a: unknown, roles: unknown = null, helperRole: string | null = null): void => {
      ag.run(id, role, typeof a === 'string' ? a : JSON.stringify(a), roles === null ? null : JSON.stringify(roles), helperRole);
    };
    put('s_dev', 'developer', writer);
    put('s_rev', 'reviewer', reader);
    put('s_rev_q1', 'reviewer-q1', reader, null, 'reviewer');
    put('s_persona', 'scribe', reader);
    put('s_had', 'tester', { ...writer, allowedTools: ['Bash', 'Edit'] });
    put('s_denied', 'builder', { ...writer, disallowedTools: ['Bash', push] });
    put('s_broken', 'architect', 'not json');
    put('s_orch', 'orchestrator', writer, [
      { id: 'developer', model: 'm', autonomy: writer },
      { id: 'reviewer', model: 'm', autonomy: reader },
      { id: 'tester', model: 'm', autonomy: { ...writer, allowedTools: ['Bash'] } },
    ]);
    const rows = (): Map<string, { autonomy: string; helper_roles: string | null }> =>
      new Map((old.prepare('SELECT id, autonomy, helper_roles FROM agents').all() as Array<{ id: string; autonomy: string; helper_roles: string | null }>).map((r) => [r.id, r]));
    const before = rows();
    old.exec(readFileSync(new URL('285_bash_by_default.sql', dir), 'utf8'));
    const after = rows();
    const rope = (id: string): { allowedTools: string[]; disallowedTools: string[] } => JSON.parse(after.get(id)!.autonomy);
    const same = (id: string): boolean => after.get(id)!.autonomy === before.get(id)!.autonomy;
    check('a developer gains Bash, after what it had', JSON.stringify(rope('s_dev').allowedTools) === JSON.stringify(['Edit', 'Write', 'Bash']), after.get('s_dev')!.autonomy);
    check('and keeps git push denied', JSON.stringify(rope('s_dev').disallowedTools) === JSON.stringify([push]));
    check('a reviewer is left as it was: its read-only commands, no bare Bash', same('s_rev') && !rope('s_rev').allowedTools.includes('Bash'), after.get('s_rev')!.autonomy);
    check("a reviewer's helper (reviewer-q1) is left as it was", same('s_rev_q1'), after.get('s_rev_q1')!.autonomy);
    check('a reading persona, its write tools denied, is left as it was', same('s_persona'), after.get('s_persona')!.autonomy);
    check('one that already had Bash is not given it twice', same('s_had') && rope('s_had').allowedTools.filter((t) => t === 'Bash').length === 1, after.get('s_had')!.autonomy);
    check('one with Bash denied outright stays denied', same('s_denied'), after.get('s_denied')!.autonomy);
    check('a row of broken JSON is left to read as the default', after.get('s_broken')!.autonomy === 'not json');
    const listed = JSON.parse(after.get('s_orch')!.helper_roles!) as Array<{ id: string; autonomy: { allowedTools: string[] } }>;
    check(
      "an orchestrator's listed roles: the developer gains Bash, the reviewer doesn't, the tester isn't doubled, in their order",
      listed.map((r) => r.id).join() === 'developer,reviewer,tester' &&
        listed[0]!.autonomy.allowedTools.at(-1) === 'Bash' &&
        JSON.stringify(listed[1]!.autonomy) === JSON.stringify(reader) &&
        JSON.stringify(listed[2]!.autonomy.allowedTools) === JSON.stringify(['Bash']),
      after.get('s_orch')!.helper_roles!,
    );
    check('a row with no listed roles keeps none', after.get('s_dev')!.helper_roles === null);
    old.close();
  }

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n30 · a changed setting takes effect on the next run, and a live run takes the mode and effort (Amendment 178)');
  {
    sdk.query = fakeQuery as typeof sdk.query;
    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);
    const append = (prompt: string | null): unknown => ({ type: 'preset', preset: 'claude_code', append: [COMMAND_PREAMBLE, prompt, CONDUCTOR_LINES, TURN_OUTCOME_INSTRUCTIONS].filter(Boolean).join('\n\n') });
    const setPersonas = (raw: string | null) => send('PATCH', '/api/settings', { settings: { [PERSONAS_KEY]: raw } });
    const autonomyOf = (id: string, a: Record<string, unknown>) => send<{ appliesTo?: string; detail?: string }>('POST', `/api/agents/${id}/autonomy`, { autonomy: a });
    const runOf = async (text: string, nth = 1): Promise<FakeRun | undefined> => {
      const of = () => runs.filter((r) => r.prompts.some((p) => p.includes(text)));
      await until(() => of().length >= nth);
      return of()[nth - 1];
    };
    const again = async (id: string, text: string): Promise<FakeRun | undefined> => {
      await until(() => getAgent(db, id)?.status === 'done');
      await send('POST', `/api/agents/${id}/message`, { text });
      return runOf(text);
    };
    const DEV = BUILT_IN_PERSONAS.find((b) => b.id === 'developer')!;
    const spid = (await send<{ project: { id: string } }>('POST', '/api/projects', { path: ROOT, name: 'settings176' })).body.project.id;
    const job30 = (id: string): void => {
      insertJob(db, { id, projectId: spid, prompt: `the ${id} prompt`, isolation: 'in_place', worktreePath: ROOT, branch: 'main', status: 'done', budgetUsd: null });
    };
    const fix30 = (id: string, jobId: string, a: Partial<Agent>): void => fixture(id, jobId, { projectId: spid, ...a });
    await setPersonas(null);

    // Edit Agent uses the same storage and runner as Reply and Setup.
    {
      job30('edit_peer');
      fix30('edit_peer', 'edit_peer', { role: 'developer', persona: 'developer', skills: ['original'] } as Partial<Agent>);
      const peer = await get<AgentEditSnapshot>('/api/agents/edit_peer/edit');
      for (const provider of ['claude', 'codex'] as const) {
        const id = 'edit_' + provider;
        const path = '/api/agents/' + id + '/edit';
        job30(id);
        fix30(id, id, { role: 'developer', model: provider === 'claude' ? OPUS : 'codex-fixture', provider,
          sdkSessionId: 'sess_' + id, persona: 'developer', autonomy: { ...DEFAULT_AUTONOMY, mode: 'default', allowedTools: [], disallowedTools: [] } } as Partial<Agent>);
        const read = async () => (await get<AgentEditSnapshot>(path)).body;
        const save = (base: AgentEditSnapshot, patch: Partial<AgentEdit>) =>
          send<AgentEditSnapshot>('POST', path, { ...base, values: { ...base.values, ...patch } });
        const before = await read();
        check(provider + ' closing a draft without saving leaves the agent alone', before.values.persona === 'developer' &&
          before.inherited.instructions === DEV.systemPrompt.trim() && (await read()).revision === before.revision);
        check(provider + ' job and agent identity are mandatory', (await save({ ...before, jobId: 'wrong' }, {})).status === 409 &&
          (await save({ ...before, agentId: 'wrong' }, {})).status === 409);
        check(provider + ' no partial rename on validation failure', (await save(before, { name: 'wrong', instructions: 'x'.repeat(20001) })).status === 400 &&
          (await read()).revision === before.revision);
        check(provider + ' malformed grant or automatic step cannot change anything',
          (await save(before, { autonomy: { ...before.values.autonomy, release: { deploy: 'yes' } } as unknown as Autonomy })).status === 400 &&
          (await save(before, { autonomy: { ...before.values.autonomy, mergeWhenDone: true } as Autonomy })).status === 400 &&
          (await read()).revision === before.revision);
        const result = await save(before, { name: 'Mine', role: 'implementer', instructions: 'Local instruction',
          ...(provider === 'claude' ? { skills: ['pdf'] } : {}) });
        check(provider + ' effective edit is for the original agent and job', result.status === 200 && result.body.agentId === id &&
          result.body.jobId === id && result.body.values.role === 'implementer' && getAgent(db, id)?.sdkSessionId === 'sess_' + id, JSON.stringify(result.body).slice(0, 160));
        check(provider + ' a stale draft does not undo a save', (await save(before, { name: 'later' })).status === 409 && (await read()).values.name === 'Mine');
        const reopened = new DatabaseSync(process.env['CONDUCTOR_DB']!);
        check(provider + ' local instructions and identity survive reopening the database', localInstructions(reopened, id).instructions === 'Local instruction' &&
          getAgent(reopened, id)?.role === 'implementer' && getAgent(reopened, id)?.jobId === id);
        reopened.close();
        if (provider === 'claude') {
          const live = await again(id, 'edit agent private instructions');
          check('the next Claude turn gets just its own instructions and skills', JSON.stringify(basePrompt(live)) === JSON.stringify(append('Your role is implementer.\n\nLocal instruction')) &&
            JSON.stringify(live?.options.skills) === '["pdf"]');
          check('a working agent cannot be edited mid-turn', (await save(await read(), { role: 'writer' })).status === 409 && getAgent(db, id)?.role === 'implementer');
          live?.finish({ cost: 0, reason: 'completed' });
          await until(() => !sup.isBusy(id));
        } else {
          check('another agent with the same persona keeps its overrides', (await get<AgentEditSnapshot>('/api/agents/edit_peer/edit')).body.revision === peer.body.revision &&
            getAgentPersona(db, 'edit_peer').skills?.[0] === 'original' &&
            (await read()).inherited.instructions === DEV.systemPrompt.trim() && (await read()).values.skills === null);
          check('Codex refuses Claude skills and tool rules', (await save(await read(), { skills: ['pdf'] })).status === 400 &&
            (await save(await read(), { autonomy: { ...before.values.autonomy, allowedTools: ['Bash'] } })).status === 400);
        }
        const latest = await read();
        check(provider + ' a reading role refuses retained permissions', (await save(latest, { role: 'reviewer', persona: 'reviewer' })).status === 400);
        const reading = await save(latest, { role: 'reviewer', persona: 'reviewer', instructions: null, skills: null,
          autonomy: readingAutonomy(latest.values.autonomy, provider) });
        check(provider + ' switching to a reading persona keeps the conversation and removes incompatible grants', reading.status === 200 &&
          reading.body.readOnly && reading.body.values.persona === 'reviewer' && !reading.body.values.autonomy.release && getAgent(db, id)?.editReadOnly === true,
          JSON.stringify(reading.body).slice(0, 140));
        check(provider + ' switching back or using Reply cannot bypass reading restrictions',
          (await save(await read(), { role: 'developer', persona: 'developer', autonomy: before.values.autonomy })).status === 400 &&
          (await autonomyOf(id, { mode: 'bypassPermissions' })).status === 400);
      }
    }

    // ── one agent, its settings changed between two runs ─────────────────────────
    job30('job_s30_dev');
    fix30('s30_dev', 'job_s30_dev', {
      status: 'queued',
      persona: 'developer',
      systemPrompt: 'LAUNCH COPY 176',
      skills: ['launch-skill'],
      autonomy: { mode: 'default', allowedTools: ['Read'], disallowedTools: [], budgetUsd: 5, effort: 'low' },
    } as Partial<Agent>);
    sup.pump();
    const first = await runOf('the job_s30_dev prompt');
    check('a built-in persona nobody edited runs as it ships, not as the launch copy', JSON.stringify(basePrompt(first)) === JSON.stringify(append(DEV.systemPrompt.trim())) && JSON.stringify(first?.options.skills ?? []) === JSON.stringify(DEV.skills), JSON.stringify(first?.options.systemPrompt).slice(0, 120));
    check('the first run has what was set', first?.options.permissionMode === 'default' && first.options.effort === 'low' && own(first.options.allowedTools ?? []) === 'Read' && JSON.stringify(first.options.disallowedTools) === '[]');
    await until(() => getAgent(db, 's30_dev')?.status === 'working');

    const live = await autonomyOf('s30_dev', { mode: 'acceptEdits', effort: 'high' });
    check('a working agent given a mode and an effort takes them now', live.status === 200 && live.body.appliesTo === 'now', JSON.stringify(live.body));
    check('through Query.setPermissionMode and applyFlagSettings, once each', JSON.stringify(first?.modes) === '["acceptEdits"]' && JSON.stringify(first?.flags) === '[{"effortLevel":"high"}]', JSON.stringify([first?.modes, first?.flags]));
    const tools = await autonomyOf('s30_dev', { allowedTools: ['Read', 'Bash'], disallowedTools: ['WebFetch'], budgetUsd: 7 });
    check('its tools and budget changed mid-run call no live setter: they are the next run\'s', tools.status === 200 && first?.modes.length === 1 && first.flags.length === 1, JSON.stringify([first?.modes, first?.flags]));
    check("and the route says so: a change of tools on a working agent answers 'next run'", tools.body.appliesTo === 'next run', JSON.stringify(tools.body));
    const bypass = await autonomyOf('s30_dev', { mode: 'bypassPermissions' });
    check("bypass on a run that didn't start able to is the next run's: the SDK takes it only at the start", bypass.body.appliesTo === 'next run' && first?.modes.length === 1, JSON.stringify([bypass.body, first?.modes]));
    await autonomyOf('s30_dev', { mode: 'acceptEdits' });
    check('and going back to the mode the run has calls nothing', first?.modes.length === 1);
    const unset = await autonomyOf('s30_dev', { effort: null });
    check("an effort taken off goes to the model's default, live", unset.body.appliesTo === 'now' && JSON.stringify(first?.flags.at(-1)) === '{"effortLevel":null}', JSON.stringify(first?.flags));
    await autonomyOf('s30_dev', { effort: 'high' });
    const modeOnly = await autonomyOf('s30_dev', { mode: 'plan' });
    check("a mode alone, after the tools changed, answers 'now': only what this change made counts", modeOnly.body.appliesTo === 'now' && first?.modes.at(-1) === 'plan', JSON.stringify([modeOnly.body, first?.modes]));
    const both = await autonomyOf('s30_dev', { mode: 'acceptEdits', budgetUsd: 8 });
    check("a mode and a budget together answer 'next run', though the mode went live", both.body.appliesTo === 'next run' && first?.modes.at(-1) === 'acceptEdits', JSON.stringify([both.body, first?.modes]));

    // The persona edited in Settings while it works, its model and tools too.
    const editedDev = withPersona(null, { ...DEV, systemPrompt: '  EDITED DEV 176  ', skills: ['tdd', ' tdd ', 'pdf'], model: 'claude-haiku-s30', tools: { bash: false, write: false } });
    await setPersonas(editedDev);
    first?.finish({ cost: 0, reason: 'completed' });
    const second = await again('s30_dev', 'the second run 176');
    check('the next run carries the mode and effort', second?.options.permissionMode === 'acceptEdits' && second.options.effort === 'high', JSON.stringify([second?.options.permissionMode, second?.options.effort]));
    check('and the tools changed mid-run', own(second?.options.allowedTools ?? []) === 'Read,Bash' && JSON.stringify(second?.options.disallowedTools) === '["WebFetch"]', JSON.stringify([second?.options.allowedTools, second?.options.disallowedTools]));
    check('and the persona as Settings has it now: its prompt trimmed, its skills without repeats', JSON.stringify(basePrompt(second)) === JSON.stringify(append('EDITED DEV 176')) && JSON.stringify(second?.options.skills) === '["tdd","pdf"]', JSON.stringify([second?.options.systemPrompt, second?.options.skills]));
    check("but not the persona's model or tools: those stay the agent's own", second?.options.model === 'opus' && getAgent(db, 's30_dev')?.model === 'opus' && second.options.allowedTools?.includes('Bash') === true, String(second?.options.model));
    check('the row keeps its launch copy, to fall back to', JSON.stringify(getAgentPersona(db, 's30_dev')) === JSON.stringify({ persona: 'developer', systemPrompt: 'LAUNCH COPY 176', skills: ['launch-skill'] }), JSON.stringify(getAgentPersona(db, 's30_dev')));
    await setPersonas(resetPersona(editedDev, 'developer'));
    second?.finish({ cost: 0, reason: 'completed' });
    const third = await again('s30_dev', 'the third run 176');
    check('a built-in reset in Settings runs as it ships again', JSON.stringify(basePrompt(third)) === JSON.stringify(append(DEV.systemPrompt.trim())), JSON.stringify(third?.options.systemPrompt).slice(0, 120));
    third?.finish({ cost: 0, reason: 'completed' });

    // ── a persona of yours, then deleted ─────────────────────────────────────────
    const mine: Persona = { id: 'mine-176', name: 'Mine', description: '', brief: '', model: '', tools: {}, systemPrompt: 'MINE NOW 176', skills: ['xlsx'], builtIn: false };
    await setPersonas(withPersona(null, mine));
    job30('job_s30_own');
    fix30('s30_own', 'job_s30_own', { status: 'queued', persona: 'mine-176', systemPrompt: 'MINE AT LAUNCH 176', skills: ['docx'], autonomy: DEFAULT_AUTONOMY } as Partial<Agent>);
    sup.pump();
    const ownRun = await runOf('the job_s30_own prompt');
    check('a persona of yours runs as Settings has it, not as it was at launch', JSON.stringify(basePrompt(ownRun)) === JSON.stringify(append('MINE NOW 176')) && JSON.stringify(ownRun?.options.skills) === '["xlsx"]', JSON.stringify([ownRun?.options.systemPrompt, ownRun?.options.skills]));
    await setPersonas(withoutPersona(withPersona(null, mine), 'mine-176'));
    ownRun?.finish({ cost: 0, reason: 'completed' });
    const gone = await again('s30_own', 'after it was deleted 176');
    check('deleted, the next run falls back to the launch copy', JSON.stringify(basePrompt(gone)) === JSON.stringify(append('MINE AT LAUNCH 176')) && JSON.stringify(gone?.options.skills) === '["docx"]', JSON.stringify([gone?.options.systemPrompt, gone?.options.skills]));
    gone?.finish({ cost: 0, reason: 'completed' });

    // ── a row from before a built-in was renamed ────────────────────────────────
    await setPersonas(withPersona(null, { ...DEV, systemPrompt: 'DEVELOPER EDITED 176', skills: ['tdd'] }));
    job30('job_s30_old');
    fix30('s30_old', 'job_s30_old', { status: 'queued', persona: 'builder', systemPrompt: 'BUILDER AT LAUNCH 176', skills: ['docx'], autonomy: DEFAULT_AUTONOMY } as Partial<Agent>);
    sup.pump();
    const oldRun = await runOf('the job_s30_old prompt');
    check("an agent stored as the builder runs as its successor, the developer, is in Settings", JSON.stringify(basePrompt(oldRun)) === JSON.stringify(append('DEVELOPER EDITED 176')) && JSON.stringify(oldRun?.options.skills) === '["tdd"]', JSON.stringify([oldRun?.options.systemPrompt, oldRun?.options.skills]));
    check('and its row still says builder', getAgentPersona(db, 's30_old').persona === 'builder');
    oldRun?.finish({ cost: 0, reason: 'completed' });

    // ── personas in Settings past a launch spec's limits ────────────────────────
    const tooLong = withPersona(null, { ...DEV, systemPrompt: 'x'.repeat(20_001) });
    const refusedLong = await setPersonas(tooLong);
    check('a save of the personas with a system prompt over 20,000 characters → 400', refusedLong.status === 400 && /developer persona's system prompt is at most 20000 characters/.test(JSON.stringify(refusedLong.body)), JSON.stringify(refusedLong.body).slice(0, 200));
    const ownLong = await setPersonas(withPersona(null, { ...mine, systemPrompt: 'x'.repeat(20_001) }));
    check('one of yours too', ownLong.status === 400, String(ownLong.status));
    const atLimit = await setPersonas(withPersona(null, { ...DEV, systemPrompt: 'x'.repeat(20_000), skills: Array.from({ length: 51 }, (_, i) => `s${i}`) }));
    check("exactly 20,000 is saved, and skills past a spec's limit too: the editor takes any number", atLimit.status === 200, String(atLimit.status));
    job30('job_s30_big');
    fix30('s30_big', 'job_s30_big', { status: 'queued', persona: 'developer', systemPrompt: 'DEV AT LAUNCH 176', skills: ['docx'], autonomy: DEFAULT_AUTONOMY } as Partial<Agent>);
    sup.pump();
    const many = await runOf('the job_s30_big prompt');
    const launchCopy = (r: FakeRun | undefined): boolean => JSON.stringify(basePrompt(r)) === JSON.stringify(append('DEV AT LAUNCH 176')) && JSON.stringify(r?.options.skills) === '["docx"]';
    check('a persona with more than 50 skills runs as its launch copy, and the run goes ahead', launchCopy(many) && (await until(() => getAgent(db, 's30_big')?.status === 'working')), JSON.stringify([many?.options.skills?.length, getAgent(db, 's30_big')?.status]));
    await setPersonas(withPersona(null, { ...DEV, skills: ['x'.repeat(101)] }));
    many?.finish({ cost: 0, reason: 'completed' });
    const longSkill = await again('s30_big', 'a skill too long 176');
    check('so does one with a skill name over 100 characters', launchCopy(longSkill), JSON.stringify(longSkill?.options.skills));
    // As a settings.json edited by hand, or saved before the rule, would hold it.
    readSettings()[PERSONAS_KEY] = tooLong;
    longSkill?.finish({ cost: 0, reason: 'completed' });
    const bigPrompt = await again('s30_big', 'a prompt too long 176');
    check('and one with a system prompt over 20,000 characters that got into Settings', launchCopy(bigPrompt) && (await until(() => getAgent(db, 's30_big')?.status === 'working')), JSON.stringify(bigPrompt?.options.systemPrompt).slice(0, 80));
    bigPrompt?.finish({ cost: 0, reason: 'completed' });
    await setPersonas(null);

    // ── a helper started after its role's persona was edited ─────────────────────
    const SCRIBE = BUILT_IN_PERSONAS.find((b) => b.id === 'scribe')!;
    job30('job_s30_orch');
    fix30('s30_orch', 'job_s30_orch', {
      role: 'orchestrator',
      status: 'done',
      helperCap: 3,
      autonomy: DEFAULT_AUTONOMY,
      helperRoles: [{ id: 'scribe', model: 'claude-scribe-s30', brief: 'Write it down.', systemPrompt: 'SCRIBE AT LAUNCH 176', skills: ['md'], autonomy: { ...DEFAULT_AUTONOMY, mode: 'acceptEdits' } }],
    } as Partial<Agent>);
    await setPersonas(withPersona(null, { ...SCRIBE, systemPrompt: 'SCRIBE EDITED 176', skills: ['md', 'diagrams'], model: 'claude-haiku-s30' }));
    const scribe = sup.startHelper('s30_orch', 'Write the notes 176.', undefined, 'scribe');
    sup.pump();
    const scribeRun = await runOf('Write the notes 176.');
    check("a helper started as a role after its persona was edited runs as it is now", JSON.stringify(basePrompt(scribeRun)) === JSON.stringify(append('SCRIBE EDITED 176')) && JSON.stringify(scribeRun?.options.skills) === '["md","diagrams"]', JSON.stringify([scribeRun?.options.systemPrompt, scribeRun?.options.skills]));
    check("on the role's model and rope, not the persona's", scribeRun?.options.model === 'claude-scribe-s30' && scribeRun.options.permissionMode === 'acceptEdits' && scribe.model === 'claude-scribe-s30', String(scribeRun?.options.model));
    await setPersonas(null);
    for (const r of runs) if (!r.finished) r.finish({ cost: 0, reason: 'completed' });
    await until(() => sup.slots.used === 0);
    sdk.query = realQuery;

    // ── on Copilot: the mode through its gate, the effort with the model ─────────
    const cpRope = { mode: 'default', allowedTools: [], disallowedTools: [], budgetUsd: null, effort: 'low' };
    job30('job_s30_cp');
    fix30('s30_cp', 'job_s30_cp', { status: 'queued', model: 'gpt-5-mini', provider: 'copilot', autonomy: cpRope } as Partial<Agent>);
    sup.pump();
    await until(() => copilotSessions.some((x) => x.id === 's30_cp'));
    const cp = copilotSessions.find((x) => x.id === 's30_cp');
    await until(() => getAgent(db, 's30_cp')?.status === 'working');
    const cpLive = await autonomyOf('s30_cp', { mode: 'plan', effort: 'high' });
    check('a working Copilot agent takes the mode and effort now', cpLive.status === 200 && cpLive.body.appliesTo === 'now', JSON.stringify(cpLive.body));
    check('the effort goes with its model, for the next message', JSON.stringify(cp?.models) === '["gpt-5-mini"]' && JSON.stringify(cp?.efforts) === '["high"]', JSON.stringify([cp?.models, cp?.efforts]));
    const asked = await cp?.ask({ kind: 'shell', fullCommandText: 'rm -rf build', intention: 'clean', toolCallId: 'c_s30', commands: [], possiblePaths: [], possibleUrls: [], hasWriteFileRedirection: false, canOfferSessionApproval: true });
    check('and the mode is the one its gate reads on the next call: plan refuses a command', asked?.kind === 'reject', JSON.stringify(asked));
    const cpTools = await autonomyOf('s30_cp', { allowedTools: ['Read'] });
    check("a change of tools on a working Copilot agent answers 'next run'", cpTools.status === 200 && cpTools.body.appliesTo === 'next run', JSON.stringify(cpTools.body));
    const cpModel = await send<{ appliesTo?: string }>('POST', '/api/agents/s30_cp/model', { model: 'gpt-5' });
    check('a model switched live goes at the effort it has now, not the one it launched with', cpModel.body.appliesTo === 'now' && cp?.models.at(-1) === 'gpt-5' && cp.efforts.at(-1) === 'high', JSON.stringify([cpModel.body, cp?.models, cp?.efforts]));
    cp?.emit('session.idle', {});
    await until(() => getAgent(db, 's30_cp')?.status === 'done');
    await until(() => sup.slots.used === 0);
  }

  console.log('\n31 · several stacks from one launch, one batch: checked first, then made in turn (Amendment 181)');
  {
    sdk.query = fakeQuery as typeof sdk.query;
    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);
    // Nothing is known of what the gateway serves, so a model id is checked only against the nicknames.
    forgetCatalog();

    const spid = (await send<{ project: { id: string } }>('POST', '/api/projects', { path: ROOT, name: 'stacks178' })).body.project.id;
    const M = 'claude-opus-s178';
    const stackBody = (n: number, over: Record<string, unknown> = {}) => ({
      projectId: spid,
      prompt: `Run track ${n} of the plan.`,
      isolation: 'worktree',
      branch: `s178/t${n}`,
      preset: 'orchestrated',
      agents: [{ role: 'orchestrator', model: M, autonomy: DEFAULT_AUTONOMY }],
      budgetUsd: 500,
      ...over,
    });
    type Batch = {
      jobs?: Array<{ job: { id: string; branch: string; worktreePath: string; prompt: string; budgetUsd: number | null }; agents: Agent[] }>;
      stacks?: Array<{ stack: number; jobId?: string; error?: string }>;
      error?: string;
      detail?: string;
    };
    const batch = (jobs: unknown[]) => send<Batch>('POST', '/api/jobs/batch', { jobs });
    const jobsNow = (): number => count(db, 'SELECT COUNT(*) AS n FROM jobs');
    const branches = (): string => git(['branch', '--list', 's178/*']);
    const setStacks = (v: unknown) => send<{ detail?: string }>('PATCH', '/api/settings', { settings: { [STACKS_KEY]: v } });

    // ── the setting ─────────────────────────────────────────────────────────────
    check('the setting is a whole number from 1 to 6, nothing else → 400', (await setStacks('0')).status === 400 && (await setStacks('7')).status === 400 && (await setStacks('2.5')).status === 400 && /from 1 to 6/.test((await setStacks('x')).body.detail ?? ''));
    check('with nothing set it is 3', stacksLimit() === 3 && STACKS_KEY === 'conductor.launch.stacks');

    // ── three, made ─────────────────────────────────────────────────────────────
    let before = jobsNow();
    const three = await batch([1, 2, 3].map((n) => stackBody(n)));
    const made = three.body.jobs ?? [];
    check('a batch of three is 201, three jobs', three.status === 201 && made.length === 3 && jobsNow() === before + 3, `${three.status} ${JSON.stringify(three.body).slice(0, 300)}`);
    check('each on its own branch, as named, in order', made.map((m) => m.job.branch).join() === 's178/t1,s178/t2,s178/t3' && branches().split('\n').length === 3, branches());
    check('each in its own worktree, there on disk', new Set(made.map((m) => m.job.worktreePath)).size === 3 && made.every((m) => existsSync(m.job.worktreePath) && m.job.worktreePath.includes(join('.conductor', 'wt', m.job.id))));
    check('each with its own prompt and the same budget', made.map((m) => m.job.prompt).join('|') === 'Run track 1 of the plan.|Run track 2 of the plan.|Run track 3 of the plan.' && made.every((m) => m.job.budgetUsd === 500));
    check('and every stack is listed as started, with its job', JSON.stringify(three.body.stacks) === JSON.stringify(made.map((m, i) => ({ stack: i + 1, jobId: m.job.id }))));
    const perLaunch = await batch([stackBody(1, { branch: undefined }), stackBody(2, { branch: undefined })]);
    check('with no branch named, each gets conductor/<jobId> as one launch does', perLaunch.status === 201 && (perLaunch.body.jobs ?? []).every((m) => m.job.branch === `conductor/${m.job.id}`));

    // ── refused before anything is made ─────────────────────────────────────────
    before = jobsNow();
    let branchesBefore = branches();
    const four = await batch([4, 5, 6, 7].map((n) => stackBody(n)));
    check('four, over the default 3 → 400, nothing made', four.status === 400 && jobsNow() === before && branches() === branchesBefore && /conductor\.launch\.stacks/.test(four.body.detail ?? ''), `${four.status} ${four.body.error} ${four.body.detail}`);
    check('none, or not a list → 400', (await batch([])).status === 400 && (await send('POST', '/api/jobs/batch', { jobs: 'x' })).status === 400 && jobsNow() === before);
    check('the setting at 2 refuses three', (await setStacks('2')).status === 200 && stacksLimit() === 2 && (await batch([4, 5, 6].map((n) => stackBody(n)))).status === 400 && jobsNow() === before);
    check('the setting at 4 makes four', (await setStacks('4')).status === 200 && (await batch([4, 5, 6, 7].map((n) => stackBody(n)))).status === 201 && jobsNow() === before + 4);
    check('the setting back to the default', (await setStacks(null)).status === 200 && stacksLimit() === 3);

    before = jobsNow();
    branchesBefore = branches();
    const nick = await batch([stackBody(8), stackBody(9, { agents: [{ role: 'orchestrator', model: 'opus', autonomy: DEFAULT_AUTONOMY }] }), stackBody(10)]);
    check('one stack with a bad model → 400 naming it, nothing made, the first stack included', nick.status === 400 && /^stack 2: invalid agents/.test(nick.body.error ?? '') && jobsNow() === before && branches() === branchesBefore, `${nick.status} ${nick.body.error}`);
    const noPrompt = await batch([stackBody(8), stackBody(9, { prompt: ' ' })]);
    check('one with no prompt, or a branch not on a worktree → 400, nothing made', noPrompt.status === 400 && /^stack 2: prompt is required/.test(noPrompt.body.error ?? '') && (await batch([stackBody(8), stackBody(9, { isolation: 'in_place' })])).status === 400 && jobsNow() === before);
    check('one for a project not there → 400, nothing made', (await batch([stackBody(8), stackBody(9, { projectId: 'proj_none' })])).status === 400 && jobsNow() === before && branches() === branchesBefore);
    const inPlace = await batch([stackBody(8, { isolation: 'in_place', branch: undefined }), stackBody(9, { isolation: 'in_place', branch: undefined })]);
    check('two stacks in the project folder → 400, nothing made', inPlace.status === 400 && /each in its own checkout/.test(inPlace.body.detail ?? '') && jobsNow() === before && branches() === branchesBefore, `${inPlace.status} ${inPlace.body.error} ${inPlace.body.detail}`);
    check('so is the old in-place branch', (await batch([stackBody(8, { isolation: 'branch', branch: undefined }), stackBody(9)])).status === 400 && jobsNow() === before);
    const twice = await batch([stackBody(8), stackBody(9, { branch: 's178/t8' })]);
    check('two stacks naming one branch → 409, nothing made', twice.status === 409 && /s178\/t8 is named twice/.test(twice.body.detail ?? '') && jobsNow() === before && branches() === branchesBefore, `${twice.status} ${twice.body.detail}`);

    // ── git refuses one part-way: the others are kept ───────────────────────────
    // `a..b` passes the route's shape check and is refused by git's check-ref-format in createJob.
    const part = await batch([stackBody(11), stackBody(12, { branch: 's178/a..b' }), stackBody(13)]);
    const kept = part.body.jobs ?? [];
    check('git refusing stack 2 → 207', part.status === 207, `${part.status} ${JSON.stringify(part.body).slice(0, 300)}`);
    check('stack 1 is kept, and stack 3 is still made', kept.map((m) => m.job.branch).join() === 's178/t11,s178/t13' && jobsNow() === before + 2 && kept.every((m) => existsSync(m.job.worktreePath)));
    check("and stack 2's reason is said", part.body.stacks?.length === 3 && part.body.stacks[0]!.jobId === kept[0]?.job.id && /s178\/a\.\.b/.test(part.body.stacks[1]!.error ?? '') && part.body.stacks[1]!.jobId === undefined && part.body.stacks[2]!.jobId === kept[1]?.job.id, JSON.stringify(part.body.stacks));

    // ── one launch is as it was ─────────────────────────────────────────────────
    const one = await send<{ job?: { branch: string }; error?: string; detail?: string }>('POST', '/api/jobs', stackBody(14));
    check('POST /api/jobs still makes one, 201', one.status === 201 && one.body.job?.branch === 's178/t14');
    const oneBad = await send<{ error?: string; detail?: string }>('POST', '/api/jobs', stackBody(15, { prompt: '' }));
    check('and refuses as it did, word for word', oneBad.status === 400 && JSON.stringify(oneBad.body) === JSON.stringify({ error: 'prompt is required' }));
    const oneTaken = await send<{ error?: string; detail?: string }>('POST', '/api/jobs', stackBody(14));
    check('a branch taken is still its 409', oneTaken.status === 409 && oneTaken.body.error === 'could not use that branch' && /already checked out/.test(oneTaken.body.detail ?? ''), `${oneTaken.status} ${oneTaken.body.detail}`);

    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);
    sdk.query = realQuery;
  }

  console.log('\n32 · this month beside today, and a monthly budget for the fleet and each project, which only warns (Amendment 182)');
  {
    sdk.query = fakeQuery as typeof sdk.query;
    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);
    const eyes = await connect();
    const monthly = async () => (await get<Snapshot>('/api/snapshot')).body.alerts.filter((a) => a.kind === 'monthly_budget');
    const watch = dayWatch();
    watch?.stop();
    let now = new Date(2035, 1, 28, 12, 0, 0); // the last day of February
    setDayClock(() => now);
    watch?.check();

    const mpid = (await send<{ project: { id: string } }>('POST', '/api/projects', { path: ROOT, name: 'month181' })).body.project.id;
    insertJob(db, { id: 'job_m181', projectId: mpid, prompt: 'the month prompt', isolation: 'in_place', worktreePath: ROOT, branch: 'main', status: 'working', budgetUsd: null });
    fixture('m_a', 'job_m181', { projectId: mpid });
    const mine = (): ProjectSpend | undefined => projectSpend(db).find((p) => p.projectId === mpid);
    // The project at ROOT is the one earlier sections spent in too, so its total is read from here.
    const base = { total: mine()?.total ?? 0, tokens: mine()?.tokensTotal ?? 0, name: getProject(db, mpid)?.name };
    // Spent on the last day of the month before, on two days of March, and since today is read
    // as part of a month, a third figure then lands in the month as the days pass.
    const credit = (usd: number): void => {
      addCostToday(db, usd);
      addSpendToday(db, 'm_a', { usd, tokens: 100 });
    };
    credit(9);
    check('the fake clock sets the month', localMonth() === '2035-02' && near(costMonth(db), 9) && near(mine()?.month, 9), `${localMonth()} ${costMonth(db)}`);
    now = new Date(2035, 2, 1, 9, 0, 0);
    watch?.check();
    credit(3);
    now = new Date(2035, 2, 2, 9, 0, 0);
    watch?.check();
    credit(4);
    check("the fleet's month sums its days, without the month before's last", near(costMonth(db), 7) && near(costToday(db), 4), `${costMonth(db)} ${costToday(db)}`);
    check("and a project's, in dollars and tokens, beside today and its total", near(mine()?.month, 7) && mine()?.tokensMonth === 200 && near(mine()?.today, 4) && near((mine()?.total ?? 0) - base.total, 16) && (mine()?.tokensTotal ?? 0) - base.tokens === 300, JSON.stringify(mine()));
    const hello = (await get<Snapshot>('/api/snapshot')).body;
    check("the snapshot carries the fleet's month and each project's", near(hello.costMonth, 7) && near(hello.projectSpend?.find((p) => p.projectId === mpid)?.month, 7), JSON.stringify({ m: hello.costMonth }));

    // ── a fleet budget: no alert below it, exactly one at or over, and work goes on ──
    const bad = await send('PATCH', '/api/settings', { settings: { 'conductor.monthlyBudget': '-5' } });
    const bad2 = await send('PATCH', '/api/settings', { settings: { 'conductor.monthlyBudget': 'lots' } });
    check('the setting refuses what is not dollars over 0', bad.status === 400 && bad2.status === 400 && readSettings()['conductor.monthlyBudget'] === undefined, `${bad.status} ${bad2.status}`);
    await send('PATCH', '/api/settings', { settings: { 'conductor.monthlyBudget': '10' } });
    check('below the monthly budget, no alert', (await monthly()).length === 0);
    const mark = eyes.frames.length;
    fixture('m_run', 'job_m181', { projectId: mpid, status: 'queued', autonomy: DEFAULT_AUTONOMY });
    let at = runs.length;
    sup.pump();
    await until(() => runs.length === at + 1);
    runs[at]!.finish({ cost: 3, reason: 'completed' });
    await until(() => getAgent(db, 'm_run')?.status === 'done');
    const fleetAlert = await monthly();
    check('at the budget, exactly one monthly alert, for the fleet', fleetAlert.length === 1 && fleetAlert[0]!.id === 'monthly:2035-03' && fleetAlert[0]!.projectId === null && near(fleetAlert[0]!.spent, 10) && fleetAlert[0]!.budget === 10, JSON.stringify(fleetAlert));
    check('every tab hears it, and the cost frame carries the month', await until(() => eyes.frames.slice(mark).some((f) => f.type === 'alerts' && f.alerts.some((a) => a.kind === 'monthly_budget')) && eyes.frames.slice(mark).some((f) => f.type === 'cost' && near(f.costMonth, 10))));
    fixture('m_more', 'job_m181', { projectId: mpid, status: 'queued', autonomy: DEFAULT_AUTONOMY });
    at = runs.length;
    sup.pump();
    check('over it, an agent is still sent', await until(() => runs.length === at + 1));
    runs[at]!.finish({ cost: 2, reason: 'completed' });
    check('and runs to the end', await until(() => getAgent(db, 'm_more')?.status === 'done'));
    check('over it, still the one alert', (await monthly()).length === 1 && near((await monthly())[0]!.spent, 12));

    // ── a project's budget, beside the fleet's ──
    const badCol = await send('PATCH', `/api/projects/${mpid}`, { monthlyBudgetUsd: 0 });
    const badCol2 = await send('PATCH', `/api/projects/${mpid}`, { monthlyBudgetUsd: '20' });
    const badCol3 = await send('PATCH', `/api/projects/${mpid}`, { monthlyBudgetUsd: 2_000_000 });
    check("a project's budget refuses 0, a string and more than a million", badCol.status === 400 && badCol2.status === 400 && badCol3.status === 400 && getProject(db, mpid)?.monthlyBudgetUsd === undefined, `${badCol.status} ${badCol2.status} ${badCol3.status}`);
    const high = await send<{ project: Project }>('PATCH', `/api/projects/${mpid}`, { monthlyBudgetUsd: 50 });
    check('a project takes a monthly budget and says it back', high.status === 200 && high.body.project.monthlyBudgetUsd === 50, JSON.stringify(high.body));
    check("under its budget, the project has no alert of its own", (await monthly()).filter((a) => a.projectId === mpid).length === 0);
    const ent = eyes.frames.length;
    const low = await send<{ project: Project }>('PATCH', `/api/projects/${mpid}`, { monthlyBudgetUsd: 12 });
    const both = await monthly();
    const theirs = both.filter((a) => a.projectId === mpid);
    check('at its budget, exactly one alert for the project, beside the fleet\'s', low.status === 200 && both.length === 2 && theirs.length === 1 && theirs[0]!.id === `monthly:2035-03:${mpid}` && near(theirs[0]!.spent, 12) && theirs[0]!.budget === 12, JSON.stringify(both));
    check('and every tab hears the project change', await until(() => eyes.frames.slice(ent).some((f) => f.type === 'entities' && f.projects?.some((p) => p.id === mpid && p.monthlyBudgetUsd === 12) === true)));
    check('the name and path are left as they were', getProject(db, mpid)?.name === base.name && getProject(db, mpid)?.path === ROOT);

    // ── dismissed lasts the month; the next month starts clean ──
    for (const a of both) check(`dismissing ${a.id} → 204`, (await fetch(`${BASE}/api/alerts/${encodeURIComponent(a.id)}/dismiss`, { method: 'POST' })).status === 204);
    check('both put away', (await monthly()).length === 0);
    credit(1);
    costChanged();
    check('more spend in the same month does not bring them back', (await monthly()).length === 0 && near(costMonth(db), 13));
    const turn = eyes.frames.length;
    now = new Date(2035, 3, 1, 0, 0, 20);
    check('the month turns with the day', watch?.check() === true && localMonth() === '2035-04');
    check("this month reads zero for the fleet and the project", costMonth(db) === 0 && mine()?.month === 0 && mine()?.tokensMonth === 0, JSON.stringify(mine()));
    check("and the turn's cost frame carries 0 for the month", await until(() => eyes.frames.slice(turn).some((f) => f.type === 'cost' && f.costMonth === 0 && f.projectSpend?.some((p) => p.projectId === mpid && p.month === 0) === true)));
    check('the totals do not move', near((mine()?.total ?? 0) - base.total, 22));
    credit(13);
    costChanged();
    const april = await monthly();
    check("a new month's spend over the budgets raises new alerts, not March's dismissed ones", april.length === 2 && april.some((a) => a.id === 'monthly:2035-04') && april.some((a) => a.id === `monthly:2035-04:${mpid}`), JSON.stringify(april.map((a) => a.id)));

    // ── null clears, and a cleared budget takes its alert with it ──
    const cleared = await send<{ project: Project }>('PATCH', `/api/projects/${mpid}`, { monthlyBudgetUsd: null });
    check("null clears a project's budget, and its alert", cleared.status === 200 && cleared.body.project.monthlyBudgetUsd === undefined && (await monthly()).every((a) => a.projectId !== mpid), JSON.stringify(cleared.body));
    await send('PATCH', '/api/settings', { settings: { 'conductor.monthlyBudget': null } });
    check("and null clears the fleet's", readSettings()['conductor.monthlyBudget'] === undefined && (await monthly()).length === 0);

    // ── migration 290, on a database from before it ──
    {
      const old = new DatabaseSync(':memory:');
      old.exec('PRAGMA foreign_keys = ON');
      const dir = new URL('../db/migrations/', import.meta.url);
      const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
      for (const f of files.filter((f) => f < '290')) old.exec(readFileSync(new URL(f, dir), 'utf8'));
      old.exec(`INSERT INTO projects (id, name, path, created_at) VALUES ('mp_old', 'old', '/tmp/mp_old', 'x')`);
      old.exec(readFileSync(new URL('290_project_monthly_budget.sql', dir), 'utf8'));
      const got = old.prepare("SELECT monthly_budget_usd FROM projects WHERE id = 'mp_old'").get() as { monthly_budget_usd: number | null } | undefined;
      check('migration 290 applies to an existing database, and an old project has no monthly budget', got !== undefined && got.monthly_budget_usd === null, JSON.stringify(got));
      check('and reads as none', getProject(old as unknown as Db, 'mp_old')?.monthlyBudgetUsd === undefined);
      old.close();
    }

    setDayClock();
    watch?.check();
    watch?.start();
    db.prepare("DELETE FROM cost_daily WHERE day >= '2035-01-01'").run();
    db.prepare("DELETE FROM project_spend_daily WHERE day >= '2035-01-01'").run();
    db.prepare("DELETE FROM agent_spend_daily WHERE day >= '2035-01-01'").run();
    db.prepare("DELETE FROM provider_spend_daily WHERE day >= '2035-01-01'").run();
    eyes.close();
    sdk.query = realQuery;
  }

  console.log('\n33 · agents, launched stacks and projects can be renamed (Amendments 184 and 186)');
  {
    type Named = { agent?: Agent; error?: string };
    type NamedJob = { job?: Job; error?: string };
    const npid = (await send<{ project: { id: string } }>('POST', '/api/projects', { path: ROOT, name: 'name184' })).body.project.id;
    insertJob(db, { id: 'job_n184', projectId: npid, prompt: 'the name prompt', isolation: 'in_place', worktreePath: ROOT, branch: 'main', status: 'done', budgetUsd: null });
    fixture('agt_n184', 'job_n184', { projectId: npid });
    const namedLaunch = (name: string, agents: { role: string; name?: string; dependsOnRoles?: string[] }[]) =>
      send<{ agents: Agent[] }>('POST', '/api/jobs', { projectId: npid, isolation: 'in_place', waitForInstructions: true, name,
        agents: agents.map((a) => ({ ...a, model: OPUS, autonomy: DEFAULT_AUTONOMY })) });
    const solo = await namedLaunch('Developer (Sol)', [{ role: 'developer' }]);
    check('a single agent keeps the stack name across reload', solo.status === 201 &&
      getAgent(db, solo.body.agents[0]!.id)?.name === 'Developer (Sol)', JSON.stringify(solo.body).slice(0, 200));
    const multi = await namedLaunch('Website launch', [{ role: 'developer' }, { role: 'reviewer', dependsOnRoles: ['developer'] },
      { role: 'scribe', name: 'Copy editor' }]);
    const [lead, reviewer, editor] = multi.body.agents;
    check('stack names never change roles, explicit names or dependency ids', lead?.name === 'Website launch' &&
      reviewer?.name === 'Website launch · Reviewer' && reviewer.role === 'reviewer' && reviewer.dependsOn[0] === lead.id &&
      editor?.name === 'Copy editor' && getAgent(db, reviewer.id)?.name === reviewer.name);
    const eyes = await connect();
    check('an agent from before has no name on the wire', getAgent(db, 'agt_n184')?.name === undefined);
    const set = await send<Named>('PATCH', '/api/agents/agt_n184', { name: '  parser fix  ' });
    check('PATCH sets it, trimmed', set.status === 200 && set.body.agent?.name === 'parser fix' && getAgent(db, 'agt_n184')?.name === 'parser fix', JSON.stringify(set.body));
    check('and its role is untouched', getAgent(db, 'agt_n184')?.role === 'builder');
    await settle();
    check('every browser hears it', eyes.frames.some((f) => f.type === 'entities' && (f.agents ?? []).some((a) => a.id === 'agt_n184' && a.name === 'parser fix')));
    check('too long → 400, and nothing changes', (await send<Named>('PATCH', '/api/agents/agt_n184', { name: 'x'.repeat(61) })).status === 400 && getAgent(db, 'agt_n184')?.name === 'parser fix');
    check('not a string → 400', (await send<Named>('PATCH', '/api/agents/agt_n184', { name: 7 })).status === 400);
    check('an unknown agent → 404', (await send<Named>('PATCH', '/api/agents/agt_nope', { name: 'x' })).status === 404);
    const cleared = await send<Named>('PATCH', '/api/agents/agt_n184', { name: '' });
    check('empty takes it away, so it reads as its role again', cleared.status === 200 && cleared.body.agent?.name === undefined && getAgent(db, 'agt_n184')?.name === undefined);
    check('so does null', (await send<Named>('PATCH', '/api/agents/agt_n184', { name: null })).status === 200);

    check('a launched stack from before has no name on the wire', getJob(db, 'job_n184')?.name === undefined);
    const stack = await send<NamedJob>('PATCH', '/api/jobs/job_n184', { name: '  parser stack  ' });
    check('PATCH names a launched stack, trimmed, without changing its prompt', stack.status === 200 && stack.body.job?.name === 'parser stack' && stack.body.job.prompt === 'the name prompt' && getJob(db, 'job_n184')?.name === 'parser stack', JSON.stringify(stack.body));
    await settle();
    check('every browser hears the stack name', eyes.frames.some((f) => f.type === 'entities' && (f.jobs ?? []).some((j) => j.id === 'job_n184' && j.name === 'parser stack')));
    check('a stack name over 60 characters is refused without changing it', (await send<NamedJob>('PATCH', '/api/jobs/job_n184', { name: 'x'.repeat(61) })).status === 400 && getJob(db, 'job_n184')?.name === 'parser stack');
    check('a stack name that is not a string is refused', (await send<NamedJob>('PATCH', '/api/jobs/job_n184', { name: 7 })).status === 400);
    check('an unknown stack is 404', (await send<NamedJob>('PATCH', '/api/jobs/job_nope', { name: 'x' })).status === 404);
    const stackCleared = await send<NamedJob>('PATCH', '/api/jobs/job_n184', { name: '' });
    check('empty takes the stack name away, so its prompt shows again', stackCleared.status === 200 && stackCleared.body.job?.name === undefined && getJob(db, 'job_n184')?.name === undefined);
    check('null clears a stack name too', (await send<NamedJob>('PATCH', '/api/jobs/job_n184', { name: null })).status === 200);

    const before = getProject(db, npid)!;
    const renamed = await send<{ project?: Project }>('PATCH', `/api/projects/${npid}`, { name: 'renamed184' });
    check('a project is renamed after it is set up, its folder kept', renamed.status === 200 && renamed.body.project?.name === 'renamed184' && renamed.body.project.path === before.path);
    await send('PATCH', `/api/projects/${npid}`, { name: before.name });
    eyes.close();

    const old = new DatabaseSync(':memory:');
    old.exec('PRAGMA foreign_keys = ON');
    const dir = new URL('../db/migrations/', import.meta.url);
    const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
    for (const f of files.filter((f) => f < '310')) old.exec(readFileSync(new URL(f, dir), 'utf8'));
    old.exec(`INSERT INTO projects (id, name, path, created_at) VALUES ('p310', 'old', '/tmp/p310', 'x')`);
    old.exec(`INSERT INTO jobs (id, project_id, prompt, isolation, worktree_path, branch, status, created_at) VALUES ('j310', 'p310', 'old prompt', 'in_place', '/tmp/p310', 'main', 'done', 'x')`);
    old.exec(readFileSync(new URL('310_job_name.sql', dir), 'utf8'));
    const migrated = old.prepare("SELECT name FROM jobs WHERE id = 'j310'").get() as { name: string | null } | undefined;
    check('migration 310 gives an existing launched stack no name, so it still shows its prompt', migrated?.name === null && getJob(old as unknown as Db, 'j310')?.name === undefined, JSON.stringify(migrated));
    old.close();
  }

  console.log('\n34 · a monthly budget for each engine and each Claude route, which only warns (Amendment 188)');
  {
    sdk.query = fakeQuery as typeof sdk.query;
    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);
    const eyes = await connect();
    const theirs = async () => (await get<Snapshot>('/api/snapshot')).body.alerts.filter((a) => a.kind === 'monthly_budget' && a.provider !== undefined);
    const spend = (key: string): ProviderSpend | undefined => providerSpend(db, Object.keys(JSON.parse(readSettings()[PROVIDER_BUDGETS_KEY] ?? '{}') as object)).find((p) => p.key === key);
    const kept = (provider: string, model: string) =>
      db.prepare("SELECT COALESCE(SUM(cost_usd), 0) AS usd, COALESCE(SUM(tokens), 0) AS tokens FROM provider_spend_daily WHERE day >= '2036-01-01' AND provider = ? AND model = ?").get(provider, model) as { usd: number; tokens: number };
    const watch = dayWatch();
    watch?.stop();
    let now = new Date(2036, 4, 20, 12, 0, 0); // May 2036: a month no section before has spent in
    setDayClock(() => now);
    watch?.check();

    // ── the route is the model's prefix before `.anthropic.`, `direct` without one ──
    const routes: Array<[string, string]> = [
      ['opus', 'direct'],
      ['claude-sonnet-4-5', 'direct'],
      ['us.anthropic.claude-sonnet-4-5-20250929-v1:0', 'us'],
      ['uk.anthropic.claude-opus-4-1[1m]', 'uk'],
      ['US.anthropic.claude-haiku-4-5', 'us'],
      ['claude-opus-4-1[1m]', 'direct'],
      ['arn:aws:bedrock:us-east-1:123:inference-profile/eu.anthropic.claude-sonnet-4', 'eu'],
      ['', 'direct'],
    ];
    const wrong = routes.filter(([m, r]) => claudeRoute(m) !== r);
    check('a route is the prefix before .anthropic., a [1m] suffix ignored, and none is direct', wrong.length === 0, JSON.stringify(wrong.map(([m]) => [m, claudeRoute(m)])));
    check('the engines a budget can name are the ones there are, in the unit each reports', Object.keys(BUDGET_ENGINES).every((p) => backendFor(p as Parameters<typeof backendFor>[0]) !== undefined) && BUDGET_ENGINES.claude === 'usd' && BUDGET_ENGINES.copilot === 'tokens' && BUDGET_ENGINES.openrouter === 'tokens' && BUDGET_ENGINES.codex === 'tokens');

    const ppid = (await send<{ project: { id: string } }>('POST', '/api/projects', { path: ROOT, name: 'prov188' })).body.project.id;
    insertJob(db, { id: 'job_p188', projectId: ppid, prompt: 'the provider prompt', isolation: 'in_place', worktreePath: ROOT, branch: 'main', status: 'working', budgetUsd: null });

    // ── a Claude run credits its dollars to Claude, under the model it ran on ──
    fixture('p_run', 'job_p188', { projectId: ppid, status: 'queued', autonomy: DEFAULT_AUTONOMY, model: 'opus' });
    let at = runs.length;
    sup.pump();
    await until(() => runs.length === at + 1);
    // The row's model changes mid-run; the run is credited under the one it was started on.
    db.prepare("UPDATE agents SET model = 'us.anthropic.claude-sonnet-4-5' WHERE id = 'p_run'").run();
    runs[at]!.finish({ cost: 3, reason: 'completed' });
    await until(() => getAgent(db, 'p_run')?.status === 'done');
    check("a Claude run's dollars are kept under Claude and the model it ran on", near(kept('claude', 'opus').usd, 3) && kept('claude', 'us.anthropic.claude-sonnet-4-5').usd === 0, JSON.stringify(kept('claude', 'opus')));
    check('beside the agent, its project and the fleet', near(agentSpentToday(db, 'p_run').usd, 3) && near(projectSpend(db).find((p) => p.projectId === ppid)?.month, 3) && near(costMonth(db), 3));

    // ── a Copilot run credits its tokens to Copilot ──
    fixture('p_cp', 'job_p188', { projectId: ppid, status: 'queued', autonomy: DEFAULT_AUTONOMY, model: 'gpt-5-mini', provider: 'copilot' } as Partial<Agent>);
    sup.pump();
    await until(() => copilotSessions.some((x) => x.id === 'p_cp'));
    const cps = copilotSessions.filter((x) => x.id === 'p_cp').at(-1)!;
    cps.emit('assistant.usage', { model: 'gpt-5-mini', inputTokens: 100, outputTokens: 20 });
    cps.emit('session.idle', {});
    await until(() => getAgent(db, 'p_cp')?.status === 'done');
    check("a Copilot run's tokens, input plus output, are kept under Copilot and its model, with no dollars", kept('copilot', 'gpt-5-mini').tokens === 120 && kept('copilot', 'gpt-5-mini').usd === 0, JSON.stringify(kept('copilot', 'gpt-5-mini')));
    check('and read as Copilot this month, in tokens', spend('copilot')?.unit === 'tokens' && spend('copilot')?.month === 120 && spend('copilot')?.today === 120, JSON.stringify(spend('copilot')));

    // ── in the same write as the agent's and project's: when the engine's cannot be kept, neither is ──
    const before = { agent: agentSpentToday(db, 'p_run').usd, project: projectSpend(db).find((p) => p.projectId === ppid)?.month ?? 0 };
    db.exec("CREATE TEMP TRIGGER no_provider_188 BEFORE INSERT ON provider_spend_daily BEGIN SELECT RAISE(ABORT, 'verify refuses it'); END");
    let threw = false;
    try {
      addSpendToday(db, 'p_run', { usd: 5 }, { provider: 'claude', model: 'opus' });
    } catch {
      threw = true;
    }
    db.exec('DROP TRIGGER no_provider_188');
    check("an engine's figure that fails takes the agent's and the project's with it", threw && near(agentSpentToday(db, 'p_run').usd, before.agent) && near(projectSpend(db).find((p) => p.projectId === ppid)?.month, before.project) && near(kept('claude', 'opus').usd, 3));

    // ── routes, grouped by prefix; Claude's month is the fleet's ──
    const claudeOn = (model: string, usd: number): void => {
      addCostToday(db, usd);
      addSpendToday(db, 'p_run', { usd }, { provider: 'claude', model });
      broadcastSpend(db); // as the Claude backend does after crediting
    };
    claudeOn('us.anthropic.claude-sonnet-4-5-20250929-v1:0', 2);
    claudeOn('us.anthropic.claude-opus-4-1[1m]', 1);
    claudeOn('uk.anthropic.claude-sonnet-4-5', 4);
    claudeOn('claude-opus-4-1[1m]', 0.5);
    check('models with the same prefix read as one route', near(spend('claude/us')?.month, 3) && near(spend('claude/uk')?.month, 4) && near(spend('claude/direct')?.month, 3.5), JSON.stringify(providerSpend(db)));
    const all = providerSpend(db);
    const routeSum = all.filter((p) => p.route !== undefined).reduce((s, p) => s + p.month, 0);
    check("Claude's routes add up to Claude, and Claude's month is the fleet's", near(routeSum, spend('claude')?.month ?? -1) && near(spend('claude')?.month, costMonth(db)) && near(costMonth(db), 10.5), `${routeSum} ${spend('claude')?.month} ${costMonth(db)}`);
    check('engines first, each Claude route under Claude, no prefix last', JSON.stringify(all.map((p) => p.key)) === '["claude","claude/uk","claude/us","claude/direct","copilot","openrouter","codex"]', JSON.stringify(all.map((p) => p.key)));
    check('an engine with nothing spent reads 0, not missing', spend('openrouter')?.month === 0 && spend('openrouter')?.unit === 'tokens' && spend('codex')?.unit === 'tokens');
    const hello = (await get<Snapshot>('/api/snapshot')).body;
    check("the snapshot carries each engine's figures", near(hello.providerSpend?.find((p) => p.key === 'claude/us')?.month, 3) && hello.providerSpend?.find((p) => p.key === 'copilot')?.month === 120, JSON.stringify(hello.providerSpend));

    // ── the setting: known engines, routes only under Claude, more than 0 and within the most ──
    const refused: Array<[string, string]> = [
      ['not json', 'lots'],
      ['a list', '[100]'],
      ['an unknown engine', '{"gemini": 10}'],
      ['a route under Copilot', '{"copilot/us": 10}'],
      ['a route that is not a word', '{"claude/u s": 10}'],
      ['0', '{"claude": 0}'],
      ['a negative', '{"copilot": -5}'],
      ['a string', '{"claude": "10"}'],
      ['over a million dollars', '{"claude/us": 1000001}'],
      ['over a trillion tokens', '{"openrouter": 2e12}'],
    ];
    for (const [why, value] of refused) {
      const r = await send<{ error?: string }>('PATCH', '/api/settings', { settings: { [PROVIDER_BUDGETS_KEY]: value } });
      check(`the setting refuses ${why}`, r.status === 400 && readSettings()[PROVIDER_BUDGETS_KEY] === undefined, `${r.status} ${JSON.stringify(r.body)}`);
    }
    const ok = await send('PATCH', '/api/settings', { settings: { [PROVIDER_BUDGETS_KEY]: '{"claude": 50, "claude/uk": 10, "claude/eu": 5, "copilot": 1000, "openrouter": 1e12}' } });
    check('and takes known engines, a Claude route, and a token budget up to a trillion', ok.status === 200 && readSettings()[PROVIDER_BUDGETS_KEY] !== undefined, String(ok.status));
    check('a route with a budget and no spend reads 0', spend('claude/eu')?.month === 0 && spend('claude/eu')?.route === 'eu');
    check('under every budget, no provider alert', (await theirs()).length === 0, JSON.stringify(await theirs()));

    // ── a route at its budget; a token budget, against tokens ──
    const mark = eyes.frames.length;
    claudeOn('uk.anthropic.claude-sonnet-4-5', 6);
    costChanged();
    const ukAlert = (await theirs()).filter((a) => a.provider === 'claude/uk');
    check('a route at its budget raises one alert, in dollars, naming the route', ukAlert.length === 1 && ukAlert[0]!.id === 'monthly:2036-05:provider:claude/uk' && ukAlert[0]!.cause === 'provider monthly budget reached' && near(ukAlert[0]!.spent, 10) && ukAlert[0]!.budget === 10 && ukAlert[0]!.unit === 'usd' && ukAlert[0]!.projectId === null, JSON.stringify(ukAlert));
    check("and not Claude's, which is under its own", (await theirs()).every((a) => a.provider !== 'claude'));
    check('every tab hears it, and the cost frame carries the route', await until(() => eyes.frames.slice(mark).some((f) => f.type === 'alerts' && f.alerts.some((a) => a.provider === 'claude/uk')) && eyes.frames.slice(mark).some((f) => f.type === 'cost' && near(f.providerSpend?.find((p) => p.key === 'claude/uk')?.month, 10))));
    check("Copilot's budget is read against its tokens, 120, so it has no alert", (await theirs()).every((a) => a.provider !== 'copilot'));
    fixture('p_cp2', 'job_p188', { projectId: ppid, status: 'queued', autonomy: DEFAULT_AUTONOMY, model: 'gpt-5-mini', provider: 'copilot' } as Partial<Agent>);
    sup.pump();
    await until(() => copilotSessions.some((x) => x.id === 'p_cp2'));
    const cps2 = copilotSessions.filter((x) => x.id === 'p_cp2').at(-1)!;
    cps2.emit('assistant.usage', { model: 'gpt-5-mini', inputTokens: 800, outputTokens: 79 });
    check('999 tokens is under 1000: still no Copilot alert', await settle().then(async () => (await theirs()).every((a) => a.provider !== 'copilot')));
    cps2.emit('assistant.usage', { model: 'gpt-5-mini', inputTokens: 1, outputTokens: 0 });
    const cpAlert = async () => (await theirs()).filter((a) => a.provider === 'copilot');
    let heard = false;
    for (let i = 0; i < 30 && !heard; i++) heard = (await cpAlert()).length === 1 || (await settle(100), false);
    check('at 1000 tokens, as the usage arrives, Copilot has one alert, in tokens', heard, JSON.stringify(spend('copilot')));
    const one = (await cpAlert())[0];
    check('its id, figures and unit are Copilot\'s', one?.id === 'monthly:2036-05:provider:copilot' && one.spent === 1000 && one.budget === 1000 && one.unit === 'tokens', JSON.stringify(one));
    check('and the run goes on: a warning only', getAgent(db, 'p_cp2')?.status === 'working', getAgent(db, 'p_cp2')?.status);
    cps2.emit('session.idle', {});
    await until(() => getAgent(db, 'p_cp2')?.status === 'done');

    // ── dismissed lasts the month; the month turns to 0 ──
    for (const a of await theirs()) check(`dismissing ${a.id} → 204`, (await fetch(`${BASE}/api/alerts/${encodeURIComponent(a.id)}/dismiss`, { method: 'POST' })).status === 204);
    claudeOn('uk.anthropic.claude-sonnet-4-5', 1);
    costChanged();
    check('more spend in the month does not bring them back', (await theirs()).length === 0);
    const turn = eyes.frames.length;
    now = new Date(2036, 5, 1, 0, 0, 20);
    check('the month turns with the day', watch?.check() === true && localMonth() === '2036-06');
    check('every engine and route reads 0 this month', providerSpend(db).every((p) => p.month === 0 && p.today === 0), JSON.stringify(providerSpend(db)));
    check("and the turn's cost frame carries it", await until(() => eyes.frames.slice(turn).some((f) => f.type === 'cost' && f.providerSpend?.find((p) => p.key === 'copilot')?.month === 0)));
    claudeOn('uk.anthropic.claude-sonnet-4-5', 10);
    costChanged();
    const june = await theirs();
    check("June's spend raises June's alert, not May's dismissed one", june.length === 1 && june[0]!.id === 'monthly:2036-06:provider:claude/uk', JSON.stringify(june.map((a) => a.id)));
    await send('PATCH', '/api/settings', { settings: { [PROVIDER_BUDGETS_KEY]: '{}' } });
    check('an empty object is no budgets, and takes the alerts with it', (await theirs()).length === 0);
    await send('PATCH', '/api/settings', { settings: { [PROVIDER_BUDGETS_KEY]: null } });
    check('and null clears the setting', readSettings()[PROVIDER_BUDGETS_KEY] === undefined);

    // ── migration 320, on a database from before it ──
    {
      const old = new DatabaseSync(':memory:');
      old.exec('PRAGMA foreign_keys = ON');
      const dir = new URL('../db/migrations/', import.meta.url);
      const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
      for (const f of files.filter((f) => f < '320')) old.exec(readFileSync(new URL(f, dir), 'utf8'));
      old.exec(`INSERT INTO projects (id, name, path, created_at) VALUES ('p320', 'old', '/tmp/p320', 'x')`);
      old.exec(`INSERT INTO jobs (id, project_id, prompt, isolation, worktree_path, branch, status, created_at) VALUES ('j320', 'p320', 'old', 'in_place', '/tmp/p320', 'main', 'done', 'x')`);
      const agent = (id: string, provider: string, model: string): void => {
        old.prepare(`INSERT INTO agents (id, job_id, project_id, role, model, status, provider) VALUES (?, 'j320', 'p320', 'builder', ?, 'done', ?)`).run(id, model, provider);
      };
      agent('a1', 'claude', 'opus');
      agent('a2', 'claude', 'opus');
      agent('a3', 'claude', 'us.anthropic.claude-sonnet-4-5');
      agent('a4', 'copilot', 'gpt-5-mini');
      const day = (id: string, d: string, usd: number, tokens: number): void => {
        old.prepare('INSERT INTO agent_spend_daily (agent_id, day, cost_usd, tokens) VALUES (?, ?, ?, ?)').run(id, d, usd, tokens);
      };
      day('a1', '2036-06-01', 1, 0);
      day('a2', '2036-06-01', 2, 0);
      day('a1', '2036-05-31', 4, 0);
      day('a3', '2036-06-01', 8, 0);
      day('a4', '2036-06-01', 0, 300);
      old.exec(readFileSync(new URL('320_provider_spend.sql', dir), 'utf8'));
      const got = old.prepare('SELECT day, provider, model, cost_usd AS usd, tokens FROM provider_spend_daily ORDER BY day, provider, model').all();
      check(
        'migration 320 fills each day, engine and model from what the agents there are spent',
        JSON.stringify(got) === JSON.stringify([
          { day: '2036-05-31', provider: 'claude', model: 'opus', usd: 4, tokens: 0 },
          { day: '2036-06-01', provider: 'claude', model: 'opus', usd: 3, tokens: 0 },
          { day: '2036-06-01', provider: 'claude', model: 'us.anthropic.claude-sonnet-4-5', usd: 8, tokens: 0 },
          { day: '2036-06-01', provider: 'copilot', model: 'gpt-5-mini', usd: 0, tokens: 300 },
        ]),
        JSON.stringify(got),
      );
      const read = providerSpend(old as unknown as Db);
      check("and reads as this month's, by engine and route", near(read.find((p) => p.key === 'claude')?.month, 11) && near(read.find((p) => p.key === 'claude/us')?.month, 8) && read.find((p) => p.key === 'copilot')?.month === 300, JSON.stringify(read));
      old.exec("DELETE FROM agents WHERE id = 'a3'");
      check('the table has no foreign key: removing an agent afterwards refunds nothing', near(providerSpend(old as unknown as Db).find((p) => p.key === 'claude/us')?.month, 8));
      old.close();
    }

    setDayClock();
    watch?.check();
    watch?.start();
    for (const t of ['cost_daily', 'project_spend_daily', 'agent_spend_daily', 'provider_spend_daily']) db.prepare(`DELETE FROM ${t} WHERE day >= '2036-01-01'`).run();
    eyes.close();
    sdk.query = realQuery;
  }

  console.log('\n35 · an agent whose tries are spent waits for the model, checked on a schedule, and resumes when it answers (Amendment 192)');
  {
    // Section 21 built extra Supervisors, each pointing the handlers at itself: point them back at the live one.
    onRetryDue(() => sup.pump());
    onOutageResume((id) => sup.fromOutage(id));
    sdk.query = fakeQuery as typeof sdk.query;
    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    // Earlier sections leave agents queued or marked working with no run: the pump below would start them, and Pause all pause them.
    db.prepare("UPDATE agents SET status = 'done' WHERE status IN ('working', 'queued')").run();

    /**
     * A clock a check turns, starting now: a restart below dates a wait from its event, on the
     * real clock. `advance` fires what falls due in order, each at its own time, and lets the
     * check it starts answer before the next. `sleep` is a laptop asleep: time passes, and no
     * timer counts it.
     */
    const stepClock = () => {
      let t = Date.now();
      let next = 1;
      let timers: { id: number; at: number; fn: () => void }[] = [];
      const flush = () => new Promise<void>((r) => setImmediate(r));
      return {
        now: () => t,
        setTimer: (fn: () => void, ms: number): unknown => {
          const id = next++;
          timers.push({ id, at: t + ms, fn });
          return id;
        },
        clearTimer: (h: unknown): void => void (timers = timers.filter((x) => x.id !== h)),
        async advance(ms: number): Promise<void> {
          const end = t + ms;
          await flush();
          for (;;) {
            const due = timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
            if (!due) break;
            timers = timers.filter((x) => x !== due);
            t = Math.max(t, due.at);
            due.fn();
            await flush();
          }
          t = end;
        },
        sleep(ms: number): void {
          t += ms;
          for (const x of timers) x.at += ms;
        },
        pending: () => timers.length,
      };
    };

    // ── the book alone, for a provider the check answers for ──
    {
      const c = stepClock();
      const t0 = c.now();
      let up = false;
      let saysRetryAt: number | undefined;
      const probedAt: number[] = [];
      probes['tp'] = async () => {
        probedAt.push(c.now());
        return { up, ...(saysRetryAt !== undefined ? { retryAt: saysRetryAt } : {}) };
      };
      const answers: Record<string, ResumeAnswer> = {};
      const resumed: string[] = [];
      let changes = 0;
      const book: OutageBook = new OutageBook(
        c,
        (id) => {
          const a = answers[id] ?? 'resumed';
          if (a === 'resumed') {
            resumed.push(id);
            // As the supervisor's launch does.
            book.started(id);
          }
          return a;
        },
        () => (changes += 1),
      );
      const join = (id: string, more: { retryAt?: number } = {}): void =>
        book.join({ provider: 'tp', agentId: id, projectId: 'p', jobId: 'j', cause: 'unreachable', ...more });
      const o = () => book.get('tp');
      const who = () => o()?.agents.map((a) => a.agentId).join();

      join('a1');
      await c.advance(1_000);
      join('a2');
      await c.advance(1_000);
      join('a3');
      check(
        'one outage for the provider, oldest first, its first check 30 s after it began',
        who() === 'a1,a2,a3' && o()?.since === t0 && o()?.nextCheckAt === t0 + 30_000 && o()?.state === 'probing' && book.of('a2') === 'tp' && book.list().length === 1 && changes > 0,
        JSON.stringify(o()),
      );
      await c.advance(t0 + 3_210_000 - c.now());
      const gaps = probedAt.map((at, i) => at - (i === 0 ? t0 : probedAt[i - 1]!));
      check(
        'checked at 30 s, then 1, 2, 5 and 15 min on, then every 15 min, with no limit',
        gaps.join() === [...OUTAGE_CHECKS_MS, OUTAGE_EVERY_MS, OUTAGE_EVERY_MS].join() && o()?.checks === 7 && o()?.nextCheckAt === probedAt.at(-1)! + OUTAGE_EVERY_MS,
        gaps.join(),
      );
      check('…and while it does not answer nobody is resumed', resumed.length === 0 && who() === 'a1,a2,a3');
      up = true;
      const askedNow = book.checkNow('tp');
      await c.advance(0);
      check(
        'check now asks at once; it answers, and the agent that waited longest is resumed alone: the canary',
        askedNow && probedAt.length === 8 && resumed.join() === 'a1' && o()?.state === 'canary' && o()?.canary === 'a1' && o()?.nextCheckAt === null && book.of('a1') === 'tp' && who() === 'a2,a3',
        JSON.stringify(o()),
      );
      await c.advance(30 * 60_000);
      check('…and nothing else goes, nor is asked, until the model answers it', resumed.join() === 'a1' && probedAt.length === 8 && who() === 'a2,a3');
      book.answered('a1');
      check('the model answers the canary: the next goes at once', resumed.join() === 'a1,a2' && o()?.state === 'releasing' && book.of('a1') === undefined);
      await c.advance(STAGGER_MS - 1);
      check('…the one after it not a moment early', resumed.join() === 'a1,a2');
      await c.advance(1);
      check(
        `…but ${STAGGER_MS / 1000} s after; with nobody left the outage is over, and every timer with it`,
        resumed.join() === 'a1,a2,a3' && book.get('tp') === undefined && book.list().length === 0 && c.pending() === 0 && !book.checkNow('tp'),
      );

      resumed.length = 0;
      join('b1');
      await c.advance(1_000);
      join('b2');
      await c.advance(30_000);
      check('a new outage whose first check answers resumes its canary', resumed.join() === 'b1' && o()?.canary === 'b1' && o()?.checks === 1);
      join('b1');
      check(
        'the canary fails again: it waits again, behind the rest, and the next check is a step on, in 1 min, not 30 s',
        o()?.state === 'probing' && o()?.canary === null && who() === 'b2,b1' && o()?.nextCheckAt === c.now() + OUTAGE_CHECKS_MS[1]!,
        JSON.stringify(o()),
      );
      await c.advance(OUTAGE_CHECKS_MS[1]!);
      check('…and when that answers, the canary is the one that has waited longest now', resumed.join() === 'b1,b2' && o()?.canary === 'b2');
      book.leave('b2');
      check('the canary stopped before the model answered it: back to checking, with the rest still waiting', o()?.state === 'probing' && o()?.canary === null && who() === 'b1' && o()?.nextCheckAt !== null);
      book.leave('b1');
      check('the last to leave ends it', book.get('tp') === undefined && c.pending() === 0);

      resumed.length = 0;
      answers['g0'] = 'gone';
      answers['h1'] = 'held';
      const n1 = probedAt.length;
      join('g0');
      await c.advance(1);
      join('h1');
      await c.advance(30_000);
      check(
        'a check answers while everything is paused until a time: one no longer waiting is passed over, the held one stays, checked again a step on',
        probedAt.length === n1 + 1 && resumed.length === 0 && book.of('g0') === undefined && who() === 'h1' && o()?.state === 'probing' && o()?.nextCheckAt === probedAt.at(-1)! + OUTAGE_CHECKS_MS[1]!,
        JSON.stringify(o()),
      );
      answers['h1'] = 'resumed';
      book.checkNow('tp');
      await c.advance(0);
      check('…and released, a check now resumes it', probedAt.length === n1 + 2 && resumed.join() === 'h1' && o()?.canary === 'h1');
      book.clear();

      up = false;
      const later = c.now() + 3_600_000;
      join('r1', { retryAt: later });
      check('the API said when to come back: no check before then', o()?.notBefore === later && o()?.nextCheckAt === later, JSON.stringify(o()));
      const n2 = probedAt.length;
      await c.advance(3_600_000 - 1_000);
      check('…none in the hour, the clock looked at each minute all the while', probedAt.length === n2);
      book.checkNow('tp');
      await c.advance(0);
      check('…but check now still asks', probedAt.length === n2 + 1 && o()?.notBefore === later);
      saysRetryAt = c.now() + 2 * 3_600_000;
      book.checkNow('tp');
      await c.advance(0);
      check("a check's own Retry-After holds the next one off as long", o()?.notBefore === saysRetryAt && o()?.nextCheckAt === saysRetryAt, JSON.stringify(o()));
      saysRetryAt = undefined;
      book.clear();

      join('s1');
      const n3 = probedAt.length;
      await c.advance(510_000);
      const due = o()?.nextCheckAt ?? 0;
      check('(four checks, and the next in 15 min)', probedAt.length === n3 + 4 && due === c.now() + OUTAGE_EVERY_MS);
      c.sleep(20 * 60_000);
      const woke = c.now();
      await c.advance(HEARTBEAT_MS);
      check(
        'a laptop that slept through the schedule: the clock jumped, so it checks within a minute of waking, not when the timer it slept through says',
        probedAt.length === n3 + 5 && probedAt.at(-1)! - woke <= HEARTBEAT_MS && probedAt.at(-1)! < due + 20 * 60_000,
        `${probedAt.at(-1)! - woke} ms after waking`,
      );
      book.clear();
      check('cleared (the daemon stopping), no timer is left', c.pending() === 0 && book.list().length === 0);

      delete probes['tp'];
      book.join({ provider: 'unchecked', agentId: 'n1', projectId: 'p', jobId: 'j', cause: 'server' });
      await c.advance(30_000);
      check('a provider with no check of its own is taken as up: its first agent is the check', resumed.at(-1) === 'n1' && book.get('unchecked')?.canary === 'n1');
      book.clear();
    }

    // ── through the real supervisor and runner, on the fake SDK and a clock the check turns ──
    const oc = stepClock();
    resetRetryBook(oc);
    resetOutages(oc);
    const realClaudeProbe = probes['claude'];
    let claudeUp = false;
    let claudeProbes = 0;
    probes['claude'] = async () => {
      claudeProbes += 1;
      return { up: claudeUp };
    };
    // One short try, of a second, so each agent gets to the wait quickly: section 23 checks all five.
    await send('PATCH', '/api/settings', { settings: { [RETRY_DELAYS_KEY]: '1' } });
    const opid = (await send<{ project: { id: string } }>('POST', '/api/projects', { path: ROOT, name: 'outage' })).body.project.id;
    const ojob = (id: string): void => {
      insertJob(db, { id, projectId: opid, prompt: `the ${id} prompt`, isolation: 'in_place', worktreePath: ROOT, branch: 'main', status: 'working', budgetUsd: null });
    };
    const ofix = (id: string, jobId: string): void => fixture(id, jobId, { projectId: opid, status: 'queued', autonomy: DEFAULT_AUTONOMY });
    const failRun = (run: FakeRun | undefined, status: number | null, error: string): void => {
      run?.say({ type: 'system', subtype: 'api_retry', attempt: 10, max_retries: 10, retry_delay_ms: 500, error_status: status, error });
      run?.finish({ cost: 0, isError: true, reason: 'api_error' });
    };
    const replied = { type: 'assistant', message: { content: [{ type: 'text', text: 'back again' }] } };
    const lastStatus = (id: string) => eventLog().forAgent(id).map((e) => e.payload).filter((p) => p.kind === 'status').at(-1);
    const waitsForClaude = (id: string): boolean => getAgent(db, id)?.status === 'paused' && outages().of(id) === 'claude';
    const outageCards = () => alerts().list().filter((a) => a.kind === 'connection' && a.waiting !== undefined);
    /** Start the agent, fail its run, let its one short try go and fail that too: it waits. True when the first failure was a short try. */
    const toTheWait = async (id: string): Promise<boolean> => {
      const at = runs.length;
      sup.pump();
      await until(() => runs.length === at + 1);
      failRun(runs[at], null, 'unknown');
      await until(() => retryBook().waiting(id) !== undefined);
      const shortFirst = retryBook().waiting(id) !== undefined && outages().of(id) === undefined && getAgent(db, id)?.status === 'queued';
      await oc.advance(1_000);
      await until(() => runs.length === at + 2);
      failRun(runs[at + 1], null, 'unknown');
      await until(() => waitsForClaude(id));
      return shortFirst;
    };

    // Earlier sections' runs that never end hold slots of their own.
    const slotsBefore = sup.slots.used;
    ojob('job_o35');
    ofix('o_1', 'job_o35');
    await toTheWait('o_1');
    const w1 = lastStatus('o_1');
    check(
      'its tries spent, the agent is paused with the note, the provider and how its run ended: not failed',
      getAgent(db, 'o_1')?.status === 'paused' && w1?.kind === 'status' && w1.error === modelWaitNote('unreachable') && JSON.stringify(w1.outage) === '{"provider":"claude","cause":"unreachable","reason":"api_error"}',
      JSON.stringify(w1),
    );
    check('…its slot is free, nothing is checked yet, and its job is running', (await until(() => sup.slots.used === slotsBefore)) && claudeProbes === 0 && getJob(db, 'job_o35')?.status === 'working', `${sup.slots.used} ${claudeProbes} ${getJob(db, 'job_o35')?.status}`);
    const since = outages().get('claude')?.since ?? 0;
    let cards = outageCards();
    check(
      "Needs You has the provider's card, and only that: who waits, since when, and the next check",
      cards.length === 1 && cards[0]!.id === `connection:outage:claude:${new Date(since).toISOString()}` && cards[0]!.provider === 'claude' && cards[0]!.waiting === 1 &&
        cards[0]!.agentIds.join() === 'o_1' && cards[0]!.jobId === 'job_o35' && cards[0]!.cause === 'unreachable' && cards[0]!.nextCheckAt === new Date(since + 30_000).toISOString() &&
        alerts().list().filter((a) => a.agentIds.includes('o_1')).length === 1,
      JSON.stringify(alerts().list().filter((a) => a.agentIds.includes('o_1'))),
    );
    ofix('o_2', 'job_o35');
    check('a new launch while the outage lasts makes its short tries first, then joins it', (await toTheWait('o_2')) && waitsForClaude('o_2'));
    ofix('o_3', 'job_o35');
    await toTheWait('o_3');
    cards = outageCards();
    check('…one card still, three waiting, the oldest first', cards.length === 1 && cards[0]!.waiting === 3 && cards[0]!.agentIds.join() === 'o_1,o_2,o_3', JSON.stringify(cards));

    await oc.advance(since + 30_000 - oc.now());
    await settle(60);
    check(
      'at 30 s it checks; the model does not answer, so nobody goes, and the next check is in 1 min',
      claudeProbes === 1 && ['o_1', 'o_2', 'o_3'].every(waitsForClaude) && outageCards()[0]?.nextCheckAt === new Date(since + 90_000).toISOString(),
      `${claudeProbes} ${JSON.stringify(outageCards()[0])}`,
    );
    const agentRetry = await send<{ detail?: string }>('POST', '/api/agents/o_2/retry-now');
    await oc.advance(0);
    check('retry now on a waiting agent checks its provider now', agentRetry.status === 200 && claudeProbes === 2 && waitsForClaude('o_2'), JSON.stringify(agentRetry.body));

    claudeUp = true;
    const atC = runs.length;
    const cardRetry = await send('POST', '/api/outages/claude/retry-now');
    await oc.advance(0);
    check(
      "retry now on the card: the model answers, and the agent that waited longest goes first, alone",
      cardRetry.status === 200 && claudeProbes === 3 && (await until(() => runs.length === atC + 1 && getAgent(db, 'o_1')?.status === 'working')) && waitsForClaude('o_2') && waitsForClaude('o_3'),
      `${cardRetry.status} ${claudeProbes} ${getAgent(db, 'o_1')?.status}`,
    );
    await until(() => runs[atC]!.prompts.length > 0);
    check(
      '…in its own session, told what happened, as after any wait',
      runs[atC]?.options.resume === getAgent(db, 'o_1')?.sdkSessionId && runs[atC]?.prompts[0] === RETRY_NUDGE &&
        eventLog().forAgent('o_1').some((e) => e.payload.kind === 'status' && e.payload.status === 'queued' && e.payload.error === OUTAGE_RESUME_NOTE),
      JSON.stringify(runs[atC]?.prompts),
    );
    check('…and the job is running', getJob(db, 'job_o35')?.status === 'working');
    await oc.advance(30 * 60_000);
    await settle(60);
    check('nothing else goes, nor is checked, until the model answers it', runs.length === atC + 1 && claudeProbes === 3 && outageCards()[0]?.waiting === 2, `${runs.length - atC} ${claudeProbes}`);
    failRun(runs[atC], null, 'unknown');
    check('the canary fails again: back in the wait at once, with no short tries this time', (await until(() => waitsForClaude('o_1'))) && retryBook().waiting('o_1') === undefined && runs.length === atC + 1);
    const again = outages().get('claude');
    check(
      '…and the next check is a step on, in 5 min, not from 30 s again',
      again?.state === 'probing' && again.nextCheckAt === oc.now() + OUTAGE_CHECKS_MS[3]! && again.agents.map((a) => a.agentId).join() === 'o_2,o_3,o_1',
      JSON.stringify(again),
    );

    const atR = runs.length;
    await oc.advance(OUTAGE_CHECKS_MS[3]!);
    check('it answers at 5 min: the canary now is the one that has waited longest', (await until(() => runs.length === atR + 1 && getAgent(db, 'o_2')?.status === 'working')) && waitsForClaude('o_3') && waitsForClaude('o_1'));
    runs[atR]?.say(replied);
    check('the model answers it: the next goes at once…', (await until(() => runs.length === atR + 2 && getAgent(db, 'o_3')?.status === 'working')) && waitsForClaude('o_1'));
    await oc.advance(STAGGER_MS - 1);
    await settle(60);
    check('…the last not a moment early…', runs.length === atR + 2 && waitsForClaude('o_1'));
    await oc.advance(1);
    check(
      `…but ${STAGGER_MS / 1000} s after; the outage is over, and its card with it`,
      (await until(() => runs.length === atR + 3 && getAgent(db, 'o_1')?.status === 'working')) && outages().get('claude') === undefined && outageCards().length === 0,
    );
    for (const r of runs.slice(atR)) r.finish({ cost: 0, reason: 'completed' });
    check('they finish, and so does the job, which was running all along', await until(() => getJob(db, 'job_o35')?.status === 'done'), String(getJob(db, 'job_o35')?.status));

    // Everything paused until a time.
    claudeUp = false;
    ojob('job_o35h');
    ofix('o_h', 'job_o35h');
    await toTheWait('o_h');
    const pausedNone = await sup.hold();
    claudeUp = true;
    const atH = runs.length;
    const pH = claudeProbes;
    await oc.advance((outages().get('claude')?.since ?? 0) + 30_000 - oc.now());
    await settle(60);
    check(
      'everything paused until a time leaves a waiting agent as it is; a check answers and nobody goes',
      pausedNone === 0 && claudeProbes === pH + 1 && runs.length === atH && waitsForClaude('o_h') && lastStatus('o_h')?.kind === 'status' && (lastStatus('o_h') as { error?: string }).error === modelWaitNote('unreachable'),
    );
    const heldRetry = await send<{ detail?: string }>('POST', '/api/outages/claude/retry-now');
    check('…retry now is refused, with why', heldRetry.status === 409 && /paused until/.test(heldRetry.body.detail ?? ''), JSON.stringify(heldRetry.body));
    sup.release();
    await oc.advance(0);
    check('released, it checks at once, and the agent goes', (await until(() => runs.length === atH + 1 && getAgent(db, 'o_h')?.status === 'working')) && claudeProbes === pH + 2);
    runs[atH]?.say(replied);
    runs[atH]?.finish({ cost: 0, reason: 'completed' });
    await until(() => getAgent(db, 'o_h')?.status === 'done' && outages().get('claude') === undefined);

    // A restart while it waits.
    claudeUp = false;
    ojob('job_o35r');
    ofix('o_r', 'job_o35r');
    await toTheWait('o_r');
    const waitedAt = Date.parse(eventLog().forAgent('o_r').filter((e) => e.payload.kind === 'status').at(-1)!.ts);
    resetOutages(oc); // the process is gone, and with it every outage
    check('a restart forgets the outage', outages().of('o_r') === undefined && outageCards().length === 0);
    const atRs = runs.length;
    sup.reconcile();
    const back = outages().get('claude');
    check(
      'reconcile puts it back in the wait, from when it began, so the first check is at once',
      waitsForClaude('o_r') && back?.since === waitedAt && back.agents.map((a) => a.agentId).join() === 'o_r' && back.nextCheckAt === oc.now() && outageCards()[0]?.waiting === 1,
      JSON.stringify(back),
    );
    claudeUp = true;
    await oc.advance(0);
    check('…it answers and the agent goes', (await until(() => runs.length === atRs + 1 && getAgent(db, 'o_r')?.status === 'working')) && (await until(() => runs[atRs]!.prompts.length > 0)));
    check('…told the model is back, not that a restart stopped it', runs[atRs]?.prompts[0] === RETRY_NUDGE, JSON.stringify(runs[atRs]?.prompts));
    runs[atRs]?.finish({ cost: 0, reason: 'completed' });
    await until(() => getAgent(db, 'o_r')?.status === 'done' && outages().get('claude') === undefined);

    // A usage limit that says when it resets.
    claudeUp = false;
    ojob('job_o35l');
    ofix('o_l', 'job_o35l');
    const resets = Math.floor(oc.now() / 1000) + 3_600;
    const atL = runs.length;
    sup.pump();
    await until(() => runs.length === atL + 1);
    runs[atL]?.say({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: resets } });
    failRun(runs[atL], 429, 'rate_limit');
    check(
      'a usage limit that says when it resets: straight to the wait, with no short tries',
      (await until(() => waitsForClaude('o_l'))) && runs.length === atL + 1 && !eventLog().forAgent('o_l').some((e) => e.payload.kind === 'status' && e.payload.retry),
      String(getAgent(db, 'o_l')?.status),
    );
    const lc = outageCards()[0];
    check('…the card says when it resets, and the next check is no sooner', lc?.limitResetsAt === new Date(resets * 1000).toISOString() && lc.nextCheckAt === lc.limitResetsAt && lc.cause === 'throttled', JSON.stringify(lc));
    const pL = claudeProbes;
    await oc.advance(resets * 1000 - oc.now() - 1_000);
    check('…none in the hour before', claudeProbes === pL);
    const limitRetry = await send('POST', '/api/outages/claude/retry-now');
    await oc.advance(0);
    check('…but retry now still asks', limitRetry.status === 200 && claudeProbes === pL + 1 && waitsForClaude('o_l'));
    const stopped = await send<{ agents: Agent[] }>('POST', '/api/outages/claude/stop-waiting');
    const lf = lastStatus('o_l');
    check(
      'stop waiting: every agent in it ends failed, as its run would have',
      stopped.status === 200 && stopped.body.agents.map((a) => a.id).join() === 'o_l' && stopped.body.agents[0]?.status === 'failed' && getAgent(db, 'o_l')?.status === 'failed' &&
        lf?.kind === 'status' && lf.status === 'failed' && lf.error === 'api_error',
      JSON.stringify(stopped.body),
    );
    check('…the outage and its card are gone, and the job is failed', outages().get('claude') === undefined && outageCards().length === 0 && getJob(db, 'job_o35l')?.status === 'failed', String(getJob(db, 'job_o35l')?.status));
    const noneRetry = await send<{ detail?: string }>('POST', '/api/outages/claude/retry-now');
    const noneStop = await send<{ detail?: string }>('POST', '/api/outages/claude/stop-waiting');
    check('with nobody waiting, retry now and stop waiting on the card are refused, with why', noneRetry.status === 409 && noneStop.status === 409 && /No agent is waiting/.test(noneStop.body.detail ?? ''), JSON.stringify(noneStop.body));

    // A login the model refuses.
    ojob('job_o35x');
    ofix('o_x', 'job_o35x');
    const atX = runs.length;
    sup.pump();
    await until(() => runs.length === atX + 1);
    failRun(runs[atX], 401, 'authentication_failed');
    check(
      'a login the model refuses still fails at once, for a person to fix',
      (await until(() => getAgent(db, 'o_x')?.status === 'failed')) && outages().of('o_x') === undefined && outageCards().length === 0 && retryBook().waiting('o_x') === undefined,
      String(getAgent(db, 'o_x')?.status),
    );

    // ── the Claude check, against a server here ──
    let answer = 401;
    let retryAfter: string | null = null;
    const asked: { url: string; key: string | undefined }[] = [];
    const gw = createServer((req, res) => {
      asked.push({ url: `${req.method} ${req.url}`, key: req.headers['x-api-key'] as string | undefined });
      res.writeHead(answer, retryAfter === null ? {} : { 'retry-after': retryAfter });
      res.end('{}');
    });
    await new Promise<void>((r) => gw.listen(0, '127.0.0.1', r));
    // An empty Claude config, and no token from the environment: only the key set here is sent.
    const envWas = { base: process.env['ANTHROPIC_BASE_URL'], key: process.env['ANTHROPIC_API_KEY'], token: process.env['ANTHROPIC_AUTH_TOKEN'], dir: process.env['CLAUDE_CONFIG_DIR'] };
    const emptyConfig = mkdtempSync(join(tmpdir(), 'conductor-verify-192-'));
    process.env['CLAUDE_CONFIG_DIR'] = emptyConfig;
    delete process.env['ANTHROPIC_AUTH_TOKEN'];
    process.env['ANTHROPIC_BASE_URL'] = `http://127.0.0.1:${(gw.address() as { port: number }).port}`;
    process.env['ANTHROPIC_API_KEY'] = 'verify-key-192';
    const p401 = await probeGateway();
    answer = 200;
    const p200 = await probeGateway();
    answer = 503;
    const p503 = await probeGateway();
    answer = 529;
    const p529 = await probeGateway();
    answer = 429;
    retryAfter = '120';
    const before429 = Date.now();
    const p429 = await probeGateway();
    await new Promise<void>((r) => gw.close(() => r()));
    const pGone = await probeGateway();
    if (envWas.base === undefined) delete process.env['ANTHROPIC_BASE_URL']; else process.env['ANTHROPIC_BASE_URL'] = envWas.base;
    if (envWas.key === undefined) delete process.env['ANTHROPIC_API_KEY']; else process.env['ANTHROPIC_API_KEY'] = envWas.key;
    if (envWas.token !== undefined) process.env['ANTHROPIC_AUTH_TOKEN'] = envWas.token;
    if (envWas.dir === undefined) delete process.env['CLAUDE_CONFIG_DIR']; else process.env['CLAUDE_CONFIG_DIR'] = envWas.dir;
    rmSync(emptyConfig, { recursive: true, force: true });
    check('the Claude check asks for one model, with the credential', asked[0]?.url === 'GET /v1/models?limit=1' && asked[0].key === 'verify-key-192', JSON.stringify(asked[0]));
    check('any answer but a throttle or a server error is up: 200, and 401, a login it refuses', p200.up && p401.up, JSON.stringify([p200, p401]));
    check('503, 529 and 429 are down', !p503.up && !p529.up && !p429.up);
    check("a 429's Retry-After is passed on", (p429.retryAt ?? 0) >= before429 + 120_000 && (p429.retryAt ?? Infinity) <= Date.now() + 120_000, JSON.stringify(p429));
    check('no server at all is down', !pGone.up);

    await send('PATCH', '/api/settings', { settings: { [RETRY_DELAYS_KEY]: null } });
    if (realClaudeProbe) probes['claude'] = realClaudeProbe;
    resetOutages();
    resetRetryBook();
    sdk.query = realQuery;
  }

  console.log('\n36 · an agent\'s latest reply is kept by its seq when its run ends, for "to read" (Amendment 193)');
  {
    sdk.query = fakeQuery as typeof sdk.query;
    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);
    db.prepare("UPDATE agents SET status = 'done' WHERE status IN ('working', 'queued')").run();
    const rpid = (await send<{ project: { id: string } }>('POST', '/api/projects', { path: ROOT, name: 'reply193' })).body.project.id;
    insertJob(db, { id: 'job_r193', projectId: rpid, prompt: 'the job_r193 prompt', isolation: 'in_place', worktreePath: ROOT, branch: 'main', status: 'done', budgetUsd: null });
    fixture('agt_r193', 'job_r193', { projectId: rpid, status: 'queued' });
    const log = (payload: Parameters<ReturnType<typeof eventLog>['emit']>[1]) => eventLog().emit({ projectId: rpid, jobId: 'job_r193', agentId: 'agt_r193' }, payload);
    const said = (text: string): void => void runOf()?.say({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
    const texts = (): number => (db.prepare("SELECT COUNT(*) AS n FROM events WHERE agent_id = 'agt_r193' AND kind = 'text'").get() as { n: number }).n;
    const lastText = (): number | undefined => (db.prepare("SELECT MAX(seq) AS s FROM events WHERE agent_id = 'agt_r193' AND kind = 'text'").get() as { s: number | null }).s ?? undefined;
    let nth = 0;
    const runOf = (): FakeRun | undefined => runs.filter((r) => r.prompts.some((p) => p.includes('job_r193') || p.includes('r193 again')))[nth - 1];
    const next = async (start: () => Promise<unknown> | void): Promise<FakeRun | undefined> => {
      nth += 1;
      await start();
      await until(() => runOf() !== undefined && getAgent(db, 'agt_r193')?.status === 'working');
      return runOf();
    };
    const end = async (run: FakeRun | undefined): Promise<void> => {
      run?.finish({ cost: 0, reason: 'completed' });
      await until(() => getAgent(db, 'agt_r193')?.status !== 'working');
      await settle(50);
    };
    const again = (text: string) => next(() => send('POST', '/api/agents/agt_r193/message', { text: `r193 again: ${text}` }));
    const eyes = await connect();

    check('an agent from before has no reply on the wire', getAgent(db, 'agt_r193')?.replySeq === undefined);
    const r1 = await next(() => sup.pump());
    said('Looking at it.');
    await until(() => texts() === 1);
    log({ kind: 'tool_start', toolUseId: 'tu_r193a', tool: 'Read', input: {}, label: 'Read a.ts' });
    said('REPLY ONE: it is fixed.');
    await until(() => texts() === 2);
    check('while it works, what it said is not a reply yet', getAgent(db, 'agt_r193')?.replySeq === undefined);
    const one = lastText();
    await end(r1);
    check('a run that ends on prose keeps the seq of its last text, the transcript\'s p-key', one !== undefined && getAgent(db, 'agt_r193')?.replySeq === one, `${getAgent(db, 'agt_r193')?.replySeq} vs ${one}`);
    check('and every browser hears it at once', eyes.frames.some((f) => f.type === 'entities' && (f.agents ?? []).some((a) => a.id === 'agt_r193' && a.replySeq === one)));

    const r2 = await again('read b');
    said('Reading b.');
    await until(() => texts() === 3);
    log({ kind: 'tool_start', toolUseId: 'tu_r193b', tool: 'Read', input: {}, label: 'Read b.ts' });
    await end(r2);
    check('a run that ends on a tool call leaves it where it was', getAgent(db, 'agt_r193')?.replySeq === one);

    const r3 = await again('ask me');
    said('I need to know one thing.');
    await until(() => texts() === 4);
    log({ kind: 'request', requestId: 'rq_r193', requestKind: 'question', blockMode: 'parked', label: 'Which branch?' });
    await end(r3);
    check('so does one that ends on an ask', getAgent(db, 'agt_r193')?.replySeq === one);

    const r4 = await again('say it');
    said('REPLY TWO: done, and here is why.');
    await until(() => texts() === 5);
    const two = lastText();
    await end(r4);
    check('each new reply moves it on', two !== undefined && two > one! && getAgent(db, 'agt_r193')?.replySeq === two, `${getAgent(db, 'agt_r193')?.replySeq} vs ${two}`);
    eyes.close();

    const reopened = new DatabaseSync(process.env['CONDUCTOR_DB']!);
    check('a daemon that opens the file afresh has the same reply', getAgent(reopened as unknown as Db, 'agt_r193')?.replySeq === two);
    reopened.close();

    const old = new DatabaseSync(':memory:');
    old.exec('PRAGMA foreign_keys = ON');
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql') && f < '330').sort()) old.exec(readFileSync(new URL(f, dir), 'utf8'));
    old.exec(`INSERT INTO projects (id, name, path, created_at) VALUES ('p330', 'old', '/tmp/p330', 'x')`);
    old.exec(`INSERT INTO jobs (id, project_id, prompt, isolation, worktree_path, branch, status, created_at) VALUES ('j330', 'p330', 'old prompt', 'in_place', '/tmp/p330', 'main', 'done', 'x')`);
    insertAgent(old as unknown as Db, { id: 'a330', jobId: 'j330', projectId: 'p330', role: 'builder', model: 'opus', sdkSessionId: null, status: 'done', blockMode: null, costUsd: 0, inputTokens: 0, outputTokens: 0, dependsOn: [], autonomy: capped });
    old.exec(readFileSync(new URL('330_reply_seq.sql', dir), 'utf8'));
    check('migration 330 gives an existing agent no reply, so nothing from before is to read', getAgent(old as unknown as Db, 'a330') !== null && getAgent(old as unknown as Db, 'a330')?.replySeq === undefined);
    old.close();
    sdk.query = realQuery;
  }

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n37 · ⏸ pause until a time, and woken at it by the clock (Amendment 205)');
  {
    /*
     * "When I put an agent on pause, allow me to specify when to unpause." ⏸ takes a time, kept
     * as the agent's resume_at; the scheduler's tick resumes it then, as ▶ resume would. The
     * supervisor and the scheduler are the daemon's own; the clock is moved by passing `now`.
     */
    sdk.query = fakeQuery as typeof sdk.query;
    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);
    db.prepare("UPDATE agents SET status = 'done' WHERE status IN ('working', 'queued')").run();
    check('nothing holds the fleet as this starts', !sup.held);
    const ppid = (await send<{ project: { id: string } }>('POST', '/api/projects', { path: ROOT, name: 'pause205' })).body.project.id;
    insertJob(db, { id: 'job_p205', projectId: ppid, prompt: 'the job_p205 prompt', isolation: 'in_place', worktreePath: ROOT, branch: 'main', status: 'working', budgetUsd: null });
    const sleeper = (id: string, a: Partial<Agent> = {}): void =>
      void insertAgent(db, { id, jobId: 'job_p205', projectId: ppid, role: 'builder', model: 'opus', sdkSessionId: `sess_${id}`, status: 'done', blockMode: null, costUsd: 0, inputTokens: 0, outputTokens: 0, dependsOn: [], autonomy: DEFAULT_AUTONOMY, ...a });
    const st = (id: string) => getAgent(db, id)?.status;
    const resumeAt = (id: string) => getAgent(db, id)?.resumeAt;
    const column = (id: string) => (db.prepare('SELECT resume_at AS r FROM agents WHERE id = ?').get(id) as { r: string | null }).r;
    const wokenAtTime = (id: string) => eventLog().forAgent(id).filter((e) => e.payload.kind === 'status' && e.payload.status === 'queued' && e.payload.error === RESUME_AT_NOTE).length;
    // Drain a tick the interval may have in flight, so the next one reads this `now`.
    const tickAt = async (now: number, sched: Scheduler = scheduler()): Promise<void> => {
      await sched.tick();
      await sched.tick(now);
    };
    const inAnHour = new Date(Date.now() + 3_600_000).toISOString();
    const at = Date.parse(inAnHour);

    sleeper('agt_p205');
    const eyes = await connect();
    const paused = await send<PauseAgentResponse>('POST', '/api/agents/agt_p205/pause', { until: inAnHour });
    check('paused until a time: it is paused, and the time kept', paused.status === 200 && st('agt_p205') === 'paused' && column('agt_p205') === inAnHour, `${paused.status} ${st('agt_p205')} ${column('agt_p205')}`);
    check('and answered, and on the wire', paused.body.resumeAt === inAnHour && resumeAt('agt_p205') === inAnHour, JSON.stringify(paused.body));
    check('every browser hears it at once', await until(() => eyes.frames.some((f) => f.type === 'entities' && (f.agents ?? []).some((a) => a.id === 'agt_p205' && a.resumeAt === inAnHour))));
    check('its transcript says until when', lastStatusNote(db, 'agt_p205') === userPauseNote(inAnHour) && userPauseNote(inAnHour) === `paused by the user until ${inAnHour}`, String(lastStatusNote(db, 'agt_p205')));
    const inThree = Math.floor(Date.now() / 1000) * 1000 + 3 * 3_600_000;
    const withOffset = new Date(inThree + 3_600_000).toISOString().replace('Z', '+01:00');
    const offset = await send<PauseAgentResponse>('POST', '/api/agents/agt_p205/resume-at', { until: withOffset });
    check('a time with an offset is kept as the instant it is', offset.status === 200 && column('agt_p205') === new Date(inThree).toISOString(), `${offset.status} ${withOffset} → ${column('agt_p205')}`);
    await send('POST', '/api/agents/agt_p205/resume-at', { until: inAnHour });
    await tickAt(at - 1_000);
    check('a second before its time it still sleeps', st('agt_p205') === 'paused' && wokenAtTime('agt_p205') === 0);
    await tickAt(at + 1_000);
    check('at its time it is resumed', await until(() => st('agt_p205') === 'working'), String(st('agt_p205')));
    check('as ▶ resume would: its own session, told it was paused', (await until(() => runs.some((r) => r.options.resume === 'sess_agt_p205' && r.prompts[0] === WAKE_NUDGE))));
    const heardCleared = await until(() => eyes.frames.some((f) => f.type === 'entities' && (f.agents ?? []).some((a) => a.id === 'agt_p205' && a.status !== 'paused' && a.resumeAt === undefined)));
    check('its time cleared, there and on the wire', column('agt_p205') === null && resumeAt('agt_p205') === undefined && heardCleared, `${column('agt_p205')} ${resumeAt('agt_p205')} ${heardCleared}`);
    check('its transcript says it was the time you chose', wokenAtTime('agt_p205') === 1);
    await tickAt(at + 10_000);
    check('and it is resumed once', wokenAtTime('agt_p205') === 1 && runs.filter((r) => r.options.resume === 'sess_agt_p205').length === 1);
    for (const r of runs) if (!r.finished) r.finish({ cost: 0, reason: 'completed' });
    await until(() => sup.slots.used === 0);

    sleeper('agt_p205_bad');
    const refusals = await Promise.all([
      send<{ error: string }>('POST', '/api/agents/agt_p205_bad/pause', { until: 'tomorrow' }),
      send<{ error: string }>('POST', '/api/agents/agt_p205_bad/pause', { until: new Date(Date.now() - 3_600_000).toISOString() }),
      send<{ error: string }>('POST', '/api/agents/agt_p205_bad/pause', { until: new Date(Date.now() + 400 * 86_400_000).toISOString() }),
      send<{ error: string }>('POST', '/api/agents/agt_p205_bad/pause', { until: 1234 }),
    ]);
    check(
      'a time that is not one is refused, saying why',
      refusals.map((r) => `${r.status} ${r.body.error}`).join(' | ') === '400 not a time: use an ISO date and time, such as 2026-10-09T18:00:00Z | 400 that time has passed | 400 more than a year ahead | 400 a time is required',
      refusals.map((r) => `${r.status} ${r.body.error}`).join(' | '),
    );
    check('and nothing is paused for it', st('agt_p205_bad') === 'done' && column('agt_p205_bad') === null);
    check('a pause with no time is until you resume it, as before', (await send<PauseAgentResponse>('POST', '/api/agents/agt_p205_bad/pause')).body.resumeAt === null && st('agt_p205_bad') === 'paused' && lastStatusNote(db, 'agt_p205_bad') === 'paused by the user');

    const later = new Date(Date.now() + 2 * 3_600_000).toISOString();
    const set = await send<PauseAgentResponse>('POST', '/api/agents/agt_p205_bad/resume-at', { until: inAnHour });
    check('resume-at sets a time on one you paused', set.status === 200 && set.body.resumeAt === inAnHour && resumeAt('agt_p205_bad') === inAnHour && lastStatusNote(db, 'agt_p205_bad') === userPauseNote(inAnHour));
    await send('POST', '/api/agents/agt_p205_bad/resume-at', { until: later });
    check('changes it', resumeAt('agt_p205_bad') === later && lastStatusNote(db, 'agt_p205_bad') === userPauseNote(later));
    const notes = eventLog().forAgent('agt_p205_bad').filter((e) => e.payload.kind === 'status').length;
    await send('POST', '/api/agents/agt_p205_bad/resume-at', { until: later });
    check('the same time again changes nothing, not even the transcript', eventLog().forAgent('agt_p205_bad').filter((e) => e.payload.kind === 'status').length === notes);
    const cleared = await send<PauseAgentResponse>('POST', '/api/agents/agt_p205_bad/resume-at', { until: null });
    check('and with null clears it: until you resume it', cleared.status === 200 && column('agt_p205_bad') === null && resumeAt('agt_p205_bad') === undefined && st('agt_p205_bad') === 'paused' && lastStatusNote(db, 'agt_p205_bad') === 'paused by the user');
    await tickAt(Date.parse(later) + 1_000);
    check('so the clock leaves it asleep', st('agt_p205_bad') === 'paused');
    const noUntil = await send<{ error: string }>('POST', '/api/agents/agt_p205_bad/resume-at', {});
    const badUntil = await send<{ error: string }>('POST', '/api/agents/agt_p205_bad/resume-at', { until: 'soon' });
    check('resume-at wants until, a time or null', noUntil.status === 400 && badUntil.status === 400 && badUntil.body.error.startsWith('not a time'), `${noUntil.status} ${badUntil.status} ${badUntil.body.error}`);
    sleeper('agt_p205_done');
    const notPaused = await send<{ error: string }>('POST', '/api/agents/agt_p205_done/resume-at', { until: inAnHour });
    const noAgent = await send<{ error: string }>('POST', '/api/agents/agt_nobody/resume-at', { until: inAnHour });
    check('one that is not paused is a 409 that says so', notPaused.status === 409 && notPaused.body.error.startsWith('it is not paused') && column('agt_p205_done') === null, `${notPaused.status} ${notPaused.body.error}`);
    check('one that is not there a 404', noAgent.status === 404);

    await send('POST', '/api/agents/agt_p205_bad/resume-at', { until: later });
    await send('POST', '/api/agents/agt_p205_bad/resume');
    check('▶ resume clears the time', column('agt_p205_bad') === null && st('agt_p205_bad') !== 'paused', `${st('agt_p205_bad')} ${column('agt_p205_bad')}`);
    check('and is not told it was the time you chose', wokenAtTime('agt_p205_bad') === 0);
    await until(() => runs.some((r) => r.options.resume === 'sess_agt_p205_bad'));
    for (const r of runs) if (!r.finished) r.finish({ cost: 0, reason: 'completed' });
    await until(() => sup.slots.used === 0);
    sleeper('agt_p205_stop');
    await send('POST', '/api/agents/agt_p205_stop/pause', { until: later });
    await send('POST', '/api/agents/agt_p205_stop/terminate');
    check('so does ⏹ stop', column('agt_p205_stop') === null && st('agt_p205_stop') === 'stopped', `${st('agt_p205_stop')} ${column('agt_p205_stop')}`);

    // While everything is paused, a time that comes waits for the pause to end.
    sleeper('agt_p205_held');
    await send('POST', '/api/agents/agt_p205_held/pause', { until: inAnHour });
    await sup.hold();
    await tickAt(at + 1_000);
    check('a time that comes while everything is paused waits', st('agt_p205_held') === 'paused' && column('agt_p205_held') === inAnHour && wokenAtTime('agt_p205_held') === 0);
    sup.release();
    check('the end of the pause does not wake it: it was not the pause\'s', st('agt_p205_held') === 'paused');
    await tickAt(at + 2_000);
    check('the next look after it does, at the time you chose', await until(() => st('agt_p205_held') === 'working') && wokenAtTime('agt_p205_held') === 1, String(st('agt_p205_held')));
    for (const r of runs) if (!r.finished) r.finish({ cost: 0, reason: 'completed' });
    await until(() => sup.slots.used === 0);

    // Paused by what isn't you, with a time somehow on the row: never woken by it, and the time dropped.
    const past = new Date(Date.now() - 60_000).toISOString();
    for (const [id, note] of [['agt_p205_hold', HOLD_NOTE], ['agt_p205_model', modelWaitNote('unreachable')]] as const) {
      sleeper(id, { status: 'paused' });
      eventLog().emit({ projectId: ppid, jobId: 'job_p205', agentId: id }, { kind: 'status', status: 'paused', error: note });
      db.prepare('UPDATE agents SET resume_at = ? WHERE id = ?').run(past, id);
    }
    const holdRefused = await send<{ error: string }>('POST', '/api/agents/agt_p205_hold/resume-at', { until: inAnHour });
    const modelRefused = await send<{ error: string }>('POST', '/api/agents/agt_p205_model/resume-at', { until: inAnHour });
    check('the fleet hold\'s pause and a model wait take no time of yours: 409', holdRefused.status === 409 && modelRefused.status === 409 && modelRefused.body.error.startsWith('it was not paused by you'), `${holdRefused.status} ${modelRefused.status} ${modelRefused.body.error}`);
    await tickAt(Date.now());
    check(
      'and the clock wakes neither, and drops the time',
      st('agt_p205_hold') === 'paused' && st('agt_p205_model') === 'paused' && column('agt_p205_hold') === null && column('agt_p205_model') === null && lastStatusNote(db, 'agt_p205_model') === modelWaitNote('unreachable'),
      `${st('agt_p205_hold')} ${st('agt_p205_model')} ${column('agt_p205_hold')} ${column('agt_p205_model')}`,
    );

    // Its time passed while the daemon was down: the first look of a fresh scheduler wakes it.
    sleeper('agt_p205_restart', { status: 'paused' });
    eventLog().emit({ projectId: ppid, jobId: 'job_p205', agentId: 'agt_p205_restart' }, { kind: 'status', status: 'paused', error: userPauseNote(past) });
    db.prepare('UPDATE agents SET resume_at = ? WHERE id = ?').run(past, 'agt_p205_restart');
    const reopened = new DatabaseSync(process.env['CONDUCTOR_DB']!);
    check('a daemon that opens the file afresh has the time', getAgent(reopened as unknown as Db, 'agt_p205_restart')?.resumeAt === past);
    reopened.close();
    const fresh = new Scheduler(db, sup);
    await fresh.tick();
    fresh.stop();
    check('a restart after its time resumes it on the first look', await until(() => st('agt_p205_restart') === 'working') && wokenAtTime('agt_p205_restart') === 1, String(st('agt_p205_restart')));
    for (const r of runs) if (!r.finished) r.finish({ cost: 0, reason: 'completed' });
    await until(() => sup.slots.used === 0);
    eyes.close();

    const old = new DatabaseSync(':memory:');
    old.exec('PRAGMA foreign_keys = ON');
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql') && f < '340').sort()) old.exec(readFileSync(new URL(f, dir), 'utf8'));
    old.exec(`INSERT INTO projects (id, name, path, created_at) VALUES ('p340', 'old', '/tmp/p340', 'x')`);
    old.exec(`INSERT INTO jobs (id, project_id, prompt, isolation, worktree_path, branch, status, created_at) VALUES ('j340', 'p340', 'old prompt', 'in_place', '/tmp/p340', 'main', 'done', 'x')`);
    insertAgent(old as unknown as Db, { id: 'a340', jobId: 'j340', projectId: 'p340', role: 'builder', model: 'opus', sdkSessionId: null, status: 'paused', blockMode: null, costUsd: 0, inputTokens: 0, outputTokens: 0, dependsOn: [], autonomy: DEFAULT_AUTONOMY });
    old.exec(readFileSync(new URL('340_agent_resume_at.sql', dir), 'utf8'));
    check('migration 340 gives an existing paused agent no time, so it waits for you as it did', getAgent(old as unknown as Db, 'a340')?.status === 'paused' && getAgent(old as unknown as Db, 'a340')?.resumeAt === undefined);
    old.close();
    sdk.query = realQuery;
  }

  console.log('\n38 · the fleet\'s month set to the AI gateway\'s figure, kept as a correction Conductor counts on top of (Amendment 206)');
  {
    /*
     * "Sometimes there is a gap on spend to month and the actual calculated by the AI gateway, allow
     * me to update the spend to month to align with the AI gateway." The fleet's month only; the
     * difference is kept as a setting, `cost_daily` is not rewritten, and a new month starts with none.
     */
    sdk.query = fakeQuery as typeof sdk.query;
    for (const r of runs) if (!r.finished) r.finish({ cost: 0 });
    await until(() => sup.slots.used === 0);
    const eyes = await connect();
    const watch = dayWatch();
    watch?.stop();
    let now = new Date(2036, 9, 15, 12, 0, 0); // October 2036: a month no section before has spent in
    setDayClock(() => now);
    watch?.check();
    const cpid = (await send<{ project: { id: string } }>('POST', '/api/projects', { path: ROOT, name: 'gateway206' })).body.project.id;
    insertJob(db, { id: 'job_g206', projectId: cpid, prompt: 'the gateway prompt', isolation: 'in_place', worktreePath: ROOT, branch: 'main', status: 'working', budgetUsd: null });
    fixture('g_a', 'job_g206', { projectId: cpid });
    const credit = (usd: number): void => {
      addCostToday(db, usd);
      addSpendToday(db, 'g_a', { usd, tokens: 100 });
      broadcastSpend(db);
    };
    const correct = (gatewayUsd: unknown) => send<MonthCorrectionResponse & { error?: string }>('POST', '/api/spend/month-correction', { gatewayUsd });
    const mine = (): ProjectSpend | undefined => projectSpend(db).find((p) => p.projectId === cpid);
    const claudeMonth = (): number | undefined => providerSpend(db).find((p) => p.key === 'claude')?.month;
    const stored = (): string | undefined => readSettings()[MONTH_CORRECTION_KEY];
    const fleetAlert = async () => (await get<Snapshot>('/api/snapshot')).body.alerts.filter((a) => a.kind === 'monthly_budget' && a.projectId === null && a.provider === undefined);
    credit(40);
    check('as counted, with none set: the month is the sum of its days', near(costMonth(db), 40) && near(costMonthRaw(db), 40) && monthCorrection() === null && stored() === undefined);

    // ── set to the gateway's figure: the difference is kept, for this month ──
    const mark = eyes.frames.length;
    const set = await correct(52.4);
    check(
      'set to the gateway\'s $52.40: the answer has the month corrected and as counted',
      set.status === 200 && near(set.body.costMonth, 52.4) && near(set.body.counted, 40) && set.body.monthCorrection?.month === '2036-10' && near(set.body.monthCorrection?.usd, 12.4) && set.body.monthCorrection?.gatewayUsd === 52.4,
      JSON.stringify(set.body),
    );
    const kept = JSON.parse(stored() ?? '{}') as Record<string, unknown>;
    check('kept as the setting: the month, the difference, your figure and when', kept['month'] === '2036-10' && near(kept['usd'] as number, 12.4) && kept['gatewayUsd'] === 52.4 && Number.isFinite(Date.parse(String(kept['at']))), JSON.stringify(kept));
    check('costMonth reads it, and the count beneath is left as it was', near(costMonth(db), 52.4) && near(costMonthRaw(db), 40) && near((db.prepare("SELECT SUM(cost_usd) AS t FROM cost_daily WHERE day LIKE '2036-10-%'").get() as { t: number }).t, 40));
    check('every tab hears the corrected month, with the correction beside it', await until(() => eyes.frames.slice(mark).some((f) => f.type === 'cost' && near(f.costMonth, 52.4) && near(f.monthCorrection?.usd, 12.4) && f.monthCorrection?.gatewayUsd === 52.4)));
    check('and the setting, so Settings follows', eyes.frames.slice(mark).some((f) => f.type === 'settings' && f.settings[MONTH_CORRECTION_KEY] === stored()));
    const hello = (await get<Snapshot>('/api/snapshot')).body;
    check('a fresh tab has both from the snapshot', near(hello.costMonth, 52.4) && near(hello.monthCorrection?.usd, 12.4), JSON.stringify({ m: hello.costMonth, c: hello.monthCorrection }));

    // ── spend after it adds on top ──
    credit(5);
    check('spend after it adds on top of the gateway\'s figure', near(costMonth(db), 57.4) && near(costMonthRaw(db), 45));
    check("the engine's month and the project's are as counted", near(claudeMonth(), 45) && near(mine()?.month, 45), `${claudeMonth()} ${mine()?.month}`);

    // ── the gateway lower than the count ──
    const lower = await correct(30);
    check('a gateway figure under the count is a negative correction', lower.status === 200 && near(lower.body.monthCorrection?.usd, -15) && near(costMonth(db), 30) && near(lower.body.counted, 45), JSON.stringify(lower.body));
    credit(2);
    check('and spend after it still adds on top', near(costMonth(db), 32) && near(claudeMonth(), 47) && near(mine()?.month, 47));

    // ── the fleet's monthly budget reads the corrected month ──
    await send('PATCH', '/api/settings', { settings: { 'conductor.monthlyBudget': '50' } });
    check('$32 corrected against a $50 budget: no alert, though $47 was counted', (await fleetAlert()).length === 0);
    await correct(60);
    let alerted = await fleetAlert();
    check('set to $60, the fleet\'s monthly budget is reached, and says $60', alerted.length === 1 && alerted[0]!.id === 'monthly:2036-10' && near(alerted[0]!.spent, 60) && alerted[0]!.budget === 50, JSON.stringify(alerted));

    // ── clear ──
    const cleared = await correct(null);
    check('null clears it: the setting is gone and the month is as counted', cleared.status === 200 && cleared.body.monthCorrection === null && near(cleared.body.costMonth, 47) && near(cleared.body.counted, 47) && stored() === undefined && near(costMonth(db), 47), JSON.stringify(cleared.body));
    alerted = await fleetAlert();
    check('and the alert goes with it, $47 being under $50', alerted.length === 0, JSON.stringify(alerted));
    check('every tab hears the month without a correction', await until(() => eyes.frames.some((f) => f.type === 'cost' && near(f.costMonth, 47) && f.monthCorrection === null)));
    check('clearing none is not an error', (await correct(null)).status === 200);

    // ── refused ──
    const refused = await Promise.all([correct(-1), correct('52'), correct(2_000_000), send<{ error?: string }>('POST', '/api/spend/month-correction', { other: 1 }), correct(true)]);
    check('a figure below 0, a string, over a million, none or not a number is a 400 that says why', refused.every((r) => r.status === 400 && /gatewayUsd/.test(r.body.error ?? '')) && stored() === undefined, refused.map((r) => r.status).join(' '));
    const badSettings = await Promise.all(
      ['lots', '{"month":"2036-13","usd":1,"gatewayUsd":1,"at":"2036-10-15T12:00:00Z"}', '{"month":"2036-10","usd":"1","gatewayUsd":1,"at":"2036-10-15T12:00:00Z"}', '{"month":"2036-10","usd":1,"gatewayUsd":-1,"at":"2036-10-15T12:00:00Z"}', '{"month":"2036-10","usd":1,"gatewayUsd":1,"at":"soon"}'].map((v) =>
        send('PATCH', '/api/settings', { settings: { [MONTH_CORRECTION_KEY]: v } }),
      ),
    );
    check('the setting has a rule: a PATCH of one that is not a correction is a 400', badSettings.every((r) => r.status === 400) && stored() === undefined, badSettings.map((r) => r.status).join(' '));
    const sandboxed = await fetch(`${BASE}/api/spend/month-correction`, { method: 'POST', headers: { origin: 'null', 'content-type': 'application/json' }, body: JSON.stringify({ gatewayUsd: 10 }) });
    check('Origin: null (a sandboxed page) → 403, and nothing kept', sandboxed.status === 403 && stored() === undefined, String(sandboxed.status));

    // ── a new month starts with none ──
    await correct(100);
    check('set again for October', near(costMonth(db), 100));
    const turn = eyes.frames.length;
    now = new Date(2036, 10, 1, 0, 0, 20);
    check('the month turns with the day', watch?.check() === true && localMonth() === '2036-11');
    check("October's correction is not November's: the month reads as counted, 0", monthCorrection() === null && costMonth(db) === 0 && costMonthRaw(db) === 0);
    check('and it is left, not written at the turn', (JSON.parse(stored() ?? '{}') as { month?: string }).month === '2036-10');
    check("the turn's cost frame carries 0 and no correction", await until(() => eyes.frames.slice(turn).some((f) => f.type === 'cost' && f.costMonth === 0 && f.monthCorrection === null)));
    credit(3);
    const nov = await correct(4.5);
    check("November's own is kept over October's", nov.status === 200 && nov.body.monthCorrection?.month === '2036-11' && near(nov.body.monthCorrection?.usd, 1.5) && near(costMonth(db), 4.5));

    // A correction can't take the month below 0, should the count it was made against lose days.
    await correct(1);
    db.prepare("DELETE FROM cost_daily WHERE day LIKE '2036-11-%'").run();
    check('a month with its days gone and a negative correction reads 0, not less', near(monthCorrection()?.usd, -2) && costMonth(db) === 0, `${monthCorrection()?.usd} ${costMonth(db)}`);

    await correct(null);
    await send('PATCH', '/api/settings', { settings: { 'conductor.monthlyBudget': null } });
    setDayClock();
    watch?.check();
    watch?.start();
    db.prepare("DELETE FROM cost_daily WHERE day >= '2036-10-01'").run();
    db.prepare("DELETE FROM project_spend_daily WHERE day >= '2036-10-01'").run();
    db.prepare("DELETE FROM agent_spend_daily WHERE day >= '2036-10-01'").run();
    db.prepare("DELETE FROM provider_spend_daily WHERE day >= '2036-10-01'").run();
    eyes.close();
    sdk.query = realQuery;
  }

  console.log('\n38b · the fleet\'s month read from the AI gateway\'s balance: its budget less what it has left (Amendment 247)');
  {
    /*
     * "Why is my cost this month so different than AI Gateway": the gateway bills about 18% over
     * Claude Code's rates, so a typed correction drifts. It says what is left of its budget on every
     * answer; with that budget set, the month is the budget less it, read here from a gateway on this
     * machine. Nothing in cost_daily is rewritten.
     */
    let now = new Date(2036, 11, 15, 12, 0, 0); // December 2036: a month nothing has spent in
    setDayClock(() => now);
    let mode: 'free' | 'paid' | 'none' | 'rich' = 'free';
    const asked: { maxTokens: unknown; model: unknown; key: string | undefined }[] = [];
    const gw = createServer((req, res) => {
      let raw = '';
      req.on('data', (c: Buffer) => (raw += c.toString()));
      req.on('end', () => {
        const body = JSON.parse(raw || '{}') as { max_tokens?: unknown; model?: unknown };
        asked.push({ maxTokens: body.max_tokens, model: body.model, key: req.headers['x-api-key'] as string | undefined });
        const refused = body.max_tokens === 0;
        const headers: Record<string, string> = {};
        if (mode === 'free' && refused) headers['aigw-spend-remaining-before-cents'] = '77875';
        if (mode === 'paid' && !refused) headers['aigw-spend-remaining-cents'] = '50000';
        if (mode === 'rich') headers['aigw-spend-remaining-before-cents'] = '300000';
        res.writeHead(refused ? 400 : 200, { 'content-type': 'application/json', ...headers });
        res.end(refused ? '{"message":"max_tokens field is required"}' : '{"type":"message","content":[]}');
      });
    });
    await new Promise<void>((r) => gw.listen(0, '127.0.0.1', r));
    const envWas = { base: process.env['ANTHROPIC_BASE_URL'], key: process.env['ANTHROPIC_API_KEY'], token: process.env['ANTHROPIC_AUTH_TOKEN'], dir: process.env['CLAUDE_CONFIG_DIR'] };
    const emptyConfig = mkdtempSync(join(tmpdir(), 'conductor-verify-247-'));
    process.env['CLAUDE_CONFIG_DIR'] = emptyConfig;
    delete process.env['ANTHROPIC_AUTH_TOKEN'];
    process.env['ANTHROPIC_BASE_URL'] = `http://127.0.0.1:${(gw.address() as { port: number }).port}`;
    process.env['ANTHROPIC_API_KEY'] = 'verify-key-247';
    const listWas = modelSources.gateway;
    modelSources.gateway = async () => ({ host: 'gw.test', models: [{ id: 'us.anthropic.claude-opus-5-5[1m]' }, { id: 'us.anthropic.claude-opus-5-5' }] });

    const readNow = () => send<GatewayBalanceResponse>('POST', '/api/spend/gateway-balance', {});
    const budget = (v: string | null) => send('PATCH', '/api/settings', { settings: { [GATEWAY_BUDGET_KEY]: v } });
    const stored = (): MonthCorrection | null => monthCorrection();
    addCostToday(db, 100);
    check('as counted, with no budget set: the month is the sum of its days', near(costMonth(db), 100) && stored() === null);

    const off = await readNow();
    check('with no gateway budget, nothing is read and it says so', off.status === 200 && off.body.outcome === 'off' && asked.length === 0 && stored() === null, JSON.stringify(off.body));

    // ── set the budget: it reads at once, for free ──
    await budget('2000');
    check('setting the budget reads the balance at once', await until(() => stored()?.read !== undefined));
    const first = stored();
    check(
      'the month is the budget less what is left: $2,000 − $778.75 = $1,221.25, as counted $100',
      near(first?.gatewayUsd, 1221.25) && near(first?.usd, 1121.25) && near(first?.read?.leftUsd, 778.75) && first?.read?.budgetUsd === 2000 && first?.month === '2036-12' &&
        near(costMonth(db), 1221.25) && near(costMonthRaw(db), 100),
      JSON.stringify(first),
    );
    check(
      'it asked for 0 tokens, which the gateway refuses before any model runs, on a served model without [1m], with the credential',
      asked.length === 1 && asked[0]!.maxTokens === 0 && asked[0]!.model === 'us.anthropic.claude-opus-5-5' && asked[0]!.key === 'verify-key-247',
      JSON.stringify(asked),
    );
    check('a fresh tab has it from the snapshot', near((await get<Snapshot>('/api/snapshot')).body.monthCorrection?.read?.leftUsd, 778.75));
    addCostToday(db, 10);
    check('spend after a read adds on top, until the next one', near(costMonth(db), 1231.25));

    // ── a gateway that only says on an answer that ran ──
    mode = 'paid';
    asked.length = 0;
    const paid = await readNow();
    check(
      'no balance on the refused one: it asks once more for 1 token, and reads that',
      paid.body.outcome === 'read' && asked.map((a) => a.maxTokens).join(',') === '0,1' && near(paid.body.costMonth, 1500) && near(paid.body.counted, 110) &&
        /\$500\.00 left of \$2,000\.00, so this month is \$1,500\.00/.test(paid.body.said),
      JSON.stringify(paid.body),
    );

    // ── reads that fail change nothing ──
    mode = 'none';
    const none = await readNow();
    check('a gateway that never says: failed, and the month stays as last read', none.body.outcome === 'failed' && /says nothing of its balance/.test(none.body.said) && near(costMonth(db), 1500), JSON.stringify(none.body));
    mode = 'rich';
    const rich = await readNow();
    check('more left than the budget is a budget set wrong: failed, and nothing changes', rich.body.outcome === 'failed' && /\$3,000\.00 left, more than the \$2,000\.00 budget/.test(rich.body.said) && near(costMonth(db), 1500), rich.body.said);
    await new Promise<void>((r) => gw.close(() => r()));
    const gone = await readNow();
    check('a gateway that can\'t be reached: failed, and nothing changes', gone.body.outcome === 'failed' && near(costMonth(db), 1500), gone.body.said);
    process.env['ANTHROPIC_BASE_URL'] = 'https://api.anthropic.com';
    const direct = await readNow();
    check('Claude straight to api.anthropic.com has no balance to read, and none is asked for', direct.body.outcome === 'failed' && /no gateway balance/.test(direct.body.said), direct.body.said);

    // ── the budget's rule, and clearing it ──
    const bad = await Promise.all(['lots', '0', '-5', '2000000'].map((v) => budget(v)));
    check('a budget that is not dollars above 0 is a 400', bad.every((r) => r.status === 400) && readSettings()[GATEWAY_BUDGET_KEY] === '2000', bad.map((r) => r.status).join(' '));
    await budget(null);
    const cleared = await readNow();
    check('cleared, it reads no more, and the month keeps its last read', cleared.body.outcome === 'off' && near(costMonth(db), 1500) && stored()?.read?.leftUsd === 500);

    // ── a new month starts as counted ──
    now = new Date(2037, 0, 1, 0, 0, 20);
    check("December's read is not January's", monthCorrection() === null);

    patchSettings({ [MONTH_CORRECTION_KEY]: null });
    modelSources.gateway = listWas;
    if (envWas.base === undefined) delete process.env['ANTHROPIC_BASE_URL']; else process.env['ANTHROPIC_BASE_URL'] = envWas.base;
    if (envWas.key === undefined) delete process.env['ANTHROPIC_API_KEY']; else process.env['ANTHROPIC_API_KEY'] = envWas.key;
    if (envWas.token !== undefined) process.env['ANTHROPIC_AUTH_TOKEN'] = envWas.token;
    if (envWas.dir === undefined) delete process.env['CLAUDE_CONFIG_DIR']; else process.env['CLAUDE_CONFIG_DIR'] = envWas.dir;
    rmSync(emptyConfig, { recursive: true, force: true });
    setDayClock();
    db.prepare("DELETE FROM cost_daily WHERE day >= '2036-12-01'").run();
  }

  console.log('\n39 · a project\'s colour bar, a key of the palette or auto (Amendment 210)');
  {
    /*
     * "Allow me to a color bar for each project." The daemon keeps the key the Fleet card's edit
     * form picks, or null for auto, and refuses anything that is not a key: the colours themselves
     * are the web's, one value for each theme.
     */
    const eyes = await connect();
    const kpid = (await send<{ project: Project }>('POST', '/api/projects', { path: ROOT, name: 'colour210' })).body.project.id;
    // ROOT is a project already, so this is that one, under the name it had.
    const was = getProject(db, kpid)!.name;
    check('a project gets its auto colour pinned when it is made, so another coming or going can\'t move it', (PROJECT_COLORS as readonly string[]).includes(getProject(db, kpid)?.color ?? ''), JSON.stringify(getProject(db, kpid)));
    const mark = eyes.frames.length;
    const set = await send<{ project: Project }>('PATCH', `/api/projects/${kpid}`, { color: 'mint' });
    check('a key of the palette is kept and said back', set.status === 200 && set.body.project.color === 'mint' && getProject(db, kpid)?.color === 'mint', JSON.stringify(set.body));
    check('and every tab hears it', await until(() => eyes.frames.slice(mark).some((f) => f.type === 'entities' && f.projects?.some((p) => p.id === kpid && p.color === 'mint') === true)));
    check('every key of the palette is taken', (await Promise.all(PROJECT_COLORS.map((c) => send<{ project: Project }>('PATCH', `/api/projects/${kpid}`, { color: c })))).every((r, i) => r.status === 200 && r.body.project.color === PROJECT_COLORS[i]));
    await send('PATCH', `/api/projects/${kpid}`, { color: 'plum' });
    const refused = await Promise.all(['#ff0000', 'red', 'Mint', '', 3, true, ['sky']].map((c) => send<{ error?: string; detail?: string }>('PATCH', `/api/projects/${kpid}`, { color: c })));
    check('a hex, a name it doesn\'t know, the wrong case, empty, a number, a boolean and a list are each a 400', refused.every((r) => r.status === 400), refused.map((r) => r.status).join(' '));
    check('which says what it takes, and keeps what was there', /not a project colour/.test(refused[0]!.body.error ?? '') && /sky/.test(refused[0]!.body.detail ?? '') && getProject(db, kpid)?.color === 'plum', JSON.stringify(refused[0]!.body));
    const both = await send<{ project: Project }>('PATCH', `/api/projects/${kpid}`, { color: '#00ff00', name: 'renamed210' });
    check('a bad colour beside a name changes neither', both.status === 400 && getProject(db, kpid)?.name === was && getProject(db, kpid)?.color === 'plum');
    const named = await send<{ project: Project }>('PATCH', `/api/projects/${kpid}`, { name: 'renamed210' });
    check('a rename keeps the colour', named.status === 200 && named.body.project.color === 'plum' && named.body.project.name === 'renamed210', JSON.stringify(named.body));
    const auto = await send<{ project: Project }>('PATCH', `/api/projects/${kpid}`, { color: null });
    check('null is auto again, pinned at once to the key auto gives it', auto.status === 200 && (PROJECT_COLORS as readonly string[]).includes(auto.body.project.color ?? '') && getProject(db, kpid)?.color === auto.body.project.color, JSON.stringify(auto.body));
    check('a colour alone is something to change', (await send('PATCH', `/api/projects/${kpid}`, {})).status === 400 && (await send('PATCH', `/api/projects/${kpid}`, { color: null })).status === 200);
    await send('PATCH', `/api/projects/${kpid}`, { name: was });
    check('a colour for a project that is not there is a 404', (await send('PATCH', '/api/projects/no_such_210', { color: 'sky' })).status === 404);
    eyes.close();

    const old = new DatabaseSync(':memory:');
    old.exec('PRAGMA foreign_keys = ON');
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql') && f < '350').sort()) old.exec(readFileSync(new URL(f, dir), 'utf8'));
    old.exec(`INSERT INTO projects (id, name, path, created_at) VALUES ('p350', 'old', '/tmp/p350', 'x')`);
    old.exec(readFileSync(new URL('350_project_color.sql', dir), 'utf8'));
    const got = old.prepare("SELECT color FROM projects WHERE id = 'p350'").get() as { color: string | null } | undefined;
    check('migration 350 applies to an existing database, and an old project is on auto', got !== undefined && got.color === null && getProject(old as unknown as Db, 'p350')?.color === undefined, JSON.stringify(got));
    old.exec(`INSERT INTO projects (id, name, path, created_at) VALUES ('p350b', 'old b', '/tmp/p350b', 'y'), ('p350c', 'old c', '/tmp/p350c', 'z')`);
    pinProjectColors(old as unknown as Db);
    const pinned = ['p350', 'p350b', 'p350c'].map((id) => getProject(old as unknown as Db, id)?.color);
    check('at start every project without one is pinned, in creation order, each its own', pinned.join() === PROJECT_COLORS.slice(0, 3).join(), pinned.join());
    old.exec(`DELETE FROM projects WHERE id = 'p350b'`);
    old.exec(`INSERT INTO projects (id, name, path, created_at) VALUES ('p350d', 'old d', '/tmp/p350d', 'zz')`);
    pinProjectColors(old as unknown as Db);
    check('removing one moves no other project\'s colour, and the next takes the free one', getProject(old as unknown as Db, 'p350c')?.color === PROJECT_COLORS[2] && getProject(old as unknown as Db, 'p350')?.color === PROJECT_COLORS[0] && getProject(old as unknown as Db, 'p350d')?.color === PROJECT_COLORS[1], [getProject(old as unknown as Db, 'p350c')?.color, getProject(old as unknown as Db, 'p350d')?.color].join());
    old.close();
  }

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n40 · a job that repeats: launched as a new job when due, skipped while the last run goes on, once after downtime (Amendment 211)');
  {
    /*
     * "Add the ability to schedule a command to run on a periodic basis, say every day, every
     * week, etc. It will stay until I cancel it." A saved Spawn request and a rule; the
     * scheduler's tick launches it through the daemon's own `createJob`. The clock is moved by
     * passing `now`, as §37 does.
     */
    // The rule, on a clock with a change of hours: London, which goes forward on 29 March 2026
    // and back on 25 October.
    const tzWas = process.env['TZ'];
    process.env['TZ'] = 'Europe/London';
    const local = (y: number, mo: number, d: number, h: number, mi = 0) => new Date(y, mo - 1, d, h, mi);
    const iso = (e: Every, after: Date) => nextRun(e, after).toISOString();
    check('every day at 09:00, before 09:00, is today', iso({ kind: 'daily', at: '09:00' }, local(2026, 11, 12, 8, 59)) === local(2026, 11, 12, 9).toISOString());
    check('at 09:00 itself, never at it: tomorrow', iso({ kind: 'daily', at: '09:00' }, local(2026, 11, 12, 9)) === local(2026, 11, 13, 9).toISOString());
    check('across midnight: 00:15 after 23:50 is the next day', iso({ kind: 'daily', at: '00:15' }, local(2026, 12, 31, 23, 50)) === local(2027, 1, 1, 0, 15).toISOString(), iso({ kind: 'daily', at: '00:15' }, local(2026, 12, 31, 23, 50)));
    check('across the clocks going forward: 09:00 is 09:00, 23 hours after the last', iso({ kind: 'daily', at: '09:00' }, local(2026, 3, 28, 9)) === '2026-03-29T08:00:00.000Z' && Date.parse(iso({ kind: 'daily', at: '09:00' }, local(2026, 3, 28, 9))) - local(2026, 3, 28, 9).getTime() === 23 * 3_600_000, iso({ kind: 'daily', at: '09:00' }, local(2026, 3, 28, 9)));
    check('and back: 25 hours after the last', iso({ kind: 'daily', at: '09:00' }, local(2026, 10, 24, 9)) === '2026-10-25T09:00:00.000Z' && Date.parse(iso({ kind: 'daily', at: '09:00' }, local(2026, 10, 24, 9))) - local(2026, 10, 24, 9).getTime() === 25 * 3_600_000);
    check('a time the clocks skip runs when they reach it, an hour on', iso({ kind: 'daily', at: '01:30' }, local(2026, 3, 29, 0)) === '2026-03-29T01:30:00.000Z', iso({ kind: 'daily', at: '01:30' }, local(2026, 3, 29, 0)));
    const twice = nextRun({ kind: 'daily', at: '01:30' }, local(2026, 10, 25, 0));
    check('a time that happens twice runs once: the next after it is the next day', nextRun({ kind: 'daily', at: '01:30' }, twice).getDate() === 26, `${twice.toISOString()} → ${nextRun({ kind: 'daily', at: '01:30' }, twice).toISOString()}`);
    // 14 Nov 2026 is a Saturday.
    check('weekdays from a Saturday: Monday', iso({ kind: 'weekly', days: [1, 2, 3, 4, 5], at: '09:00' }, local(2026, 11, 14, 10)) === local(2026, 11, 16, 9).toISOString());
    check('a week\'s end: Sunday follows Saturday', iso({ kind: 'weekly', days: [0], at: '09:00' }, local(2026, 11, 14, 10)) === local(2026, 11, 15, 9).toISOString());
    check('one day, its time passed today: a week on', iso({ kind: 'weekly', days: [6], at: '09:00' }, local(2026, 11, 14, 10)) === local(2026, 11, 21, 9).toISOString());
    check('across the year\'s end', iso({ kind: 'weekly', days: [5], at: '18:00' }, local(2026, 12, 30, 12)) === local(2027, 1, 1, 18).toISOString());
    check('a week across the clocks going forward keeps the wall-clock time', iso({ kind: 'weekly', days: [0], at: '09:00' }, local(2026, 3, 22, 9)) === '2026-03-29T08:00:00.000Z');
    check('every 6 hours is 6 hours on, across midnight', iso({ kind: 'hours', n: 6 }, local(2026, 11, 12, 22)) === local(2026, 11, 13, 4).toISOString());
    check('every hour across the clocks going back is an hour of time, not of the clock', Date.parse(iso({ kind: 'hours', n: 1 }, new Date('2026-10-25T00:30:00Z'))) === Date.parse('2026-10-25T01:30:00Z'));
    if (tzWas === undefined) delete process.env['TZ'];
    else process.env['TZ'] = tzWas;
    check(
      'a rule that is not one is refused, saying why',
      [
        { kind: 'daily', at: '9:00' }, { kind: 'daily', at: '24:00' }, { kind: 'daily' }, { kind: 'weekly', days: [], at: '09:00' },
        { kind: 'weekly', days: [7], at: '09:00' }, { kind: 'weekly', days: [1.5], at: '09:00' }, { kind: 'hours', n: 0 },
        { kind: 'hours', n: 169 }, { kind: 'hours', n: 2.5 }, { kind: 'monthly' }, null, 'daily',
      ].every((e) => everyProblem(e) !== null) && everyProblem({ kind: 'weekly', days: [0, 6], at: '23:59' }) === null && everyProblem({ kind: 'hours', n: 168 }) === null,
    );

    sdk.query = fakeQuery as typeof sdk.query;
    for (const r of runs) if (!r.finished) r.finish({ cost: 0, reason: 'completed' });
    await until(() => sup.slots.used === 0);
    check('nothing holds the fleet as this starts', !sup.held);
    const rpid = (await send<{ project: { id: string } }>('POST', '/api/projects', { path: ROOT, name: 'repeat211' })).body.project.id;
    const tickAt = async (now: number, sched: Scheduler = scheduler()): Promise<void> => {
      await sched.tick();
      await sched.tick(now);
    };
    const request = {
      projectId: rpid,
      prompt: 'Run the nightly checks and say what failed.',
      isolation: 'in_place',
      preset: 'solo',
      agents: [{ role: 'builder', model: OPUS, autonomy: DEFAULT_AUTONOMY }],
      budgetUsd: 5,
    };
    type One = { recurring: RecurringJob; error?: string; detail?: string };
    const eyes = await connect();
    const made = await send<One>('POST', '/api/recurring', { name: '  Nightly checks ', every: { kind: 'hours', n: 2 }, request });
    const rec = made.body.recurring;
    check('saved: 201, its name trimmed, next due by its rule', made.status === 201 && rec.name === 'Nightly checks' && Math.abs(Date.parse(rec.nextAt) - Date.now() - 2 * 3_600_000) < 60_000 && !rec.paused && rec.lastResult === null && rec.lastJobId === null, JSON.stringify(made.body));
    check('the request kept is the launch\'s, as POST /api/jobs checks it', rec.request!.projectId === rpid && rec.request!.prompt === request.prompt && rec.request!.agents[0]?.model === OPUS && rec.request!.preset === 'solo' && rec.request!.budgetUsd === 5 && rec.projectId === rpid, JSON.stringify(rec.request));
    check('every tab hears the list', await until(() => eyes.frames.some((f) => f.type === 'recurring' && f.recurring.some((r) => r.id === rec.id))));
    const listed = await get<{ recurring: RecurringJob[] }>('/api/recurring');
    check('and it is listed, with its next time', listed.status === 200 && listed.body.recurring.some((r) => r.id === rec.id && r.nextAt === rec.nextAt));
    const later = await connect();
    check('a page that opens later has it in the snapshot', await until(() => later.frames.some((f) => f.type === 'hello' && (f.snapshot.recurring ?? []).some((r) => r.id === rec.id))));
    later.close();
    const weekly = await send<One>('POST', '/api/recurring', { name: 'weekly', every: { kind: 'weekly', days: [5, 1, 1], at: '09:00' }, request });
    check('a week\'s days are kept sorted, once each', weekly.status === 201 && weekly.body.recurring.every.kind === 'weekly' && weekly.body.recurring.every.days.join() === '1,5', JSON.stringify(weekly.body.recurring?.every));

    const bad = await Promise.all([
      send<One>('POST', '/api/recurring', { name: '', every: { kind: 'hours', n: 2 }, request }),
      send<One>('POST', '/api/recurring', { name: 'x'.repeat(61), every: { kind: 'hours', n: 2 }, request }),
      send<One>('POST', '/api/recurring', { name: 'n', every: { kind: 'daily', at: '25:00' }, request }),
      send<One>('POST', '/api/recurring', { name: 'n', every: { kind: 'weekly', days: [], at: '09:00' }, request }),
      send<One>('POST', '/api/recurring', { name: 'n', request }),
      send<One>('POST', '/api/recurring', { name: 'n', every: { kind: 'hours', n: 2 }, request: { ...request, agents: [] } }),
      send<One>('POST', '/api/recurring', { name: 'n', every: { kind: 'hours', n: 2 }, request: { ...request, prompt: '' } }),
      send<One>('POST', '/api/recurring', { name: 'n', every: { kind: 'hours', n: 2 } }),
      send<One>('POST', '/api/recurring', { name: 'n', every: { kind: 'hours', n: 2 }, request: { ...request, waitForInstructions: true } }),
      send<One>('POST', '/api/recurring', { name: 'n', every: { kind: 'hours', n: 2 }, request: { ...request, prompt: '   ' } }),
    ]);
    check('the daemon itself refuses a repeating launch that waits for instructions, or has no prompt, as repeat… does', /cannot wait for instructions/.test(bad.at(-2)?.body.error ?? '') && bad.at(-1)?.status === 400, bad.slice(-2).map((r) => `${r.status} ${r.body.error}`).join(' | '));
    check('a bad name, rule or request is a 400 that says why', bad.every((r) => r.status === 400 && typeof r.body.error === 'string'), bad.map((r) => `${r.status} ${r.body.error}`).join(' | '));
    const nowhere = await send<One>('POST', '/api/recurring', { name: 'n', every: { kind: 'hours', n: 2 }, request: { ...request, projectId: 'prj_nowhere_211' } });
    check('a project that is not there is refused: 404', nowhere.status === 404 && nowhere.body.error === 'no such project', `${nowhere.status} ${nowhere.body.error}`);
    const countRec = () => (db.prepare('SELECT COUNT(*) AS n FROM recurring_jobs').get() as { n: number }).n;
    check('and none of them is kept', countRec() === 2);
    const sandboxed = await fetch(`${BASE}/api/recurring`, { method: 'POST', headers: { origin: 'null', 'content-type': 'application/json' }, body: JSON.stringify({ name: 'n', every: { kind: 'hours', n: 2 }, request }) });
    check('a sandboxed page (Origin: null) cannot save one: 403', sandboxed.status === 403 && countRec() === 2, String(sandboxed.status));

    const renamed = await send<One>('PATCH', `/api/recurring/${rec.id}`, { name: 'Nightly' });
    check('PATCH renames, keeping its time', renamed.status === 200 && renamed.body.recurring.name === 'Nightly' && renamed.body.recurring.nextAt === rec.nextAt);
    const retimed = await send<One>('PATCH', `/api/recurring/${rec.id}`, { every: { kind: 'hours', n: 3 } });
    check('a new rule is next due by it from now', retimed.status === 200 && retimed.body.recurring.every.kind === 'hours' && Math.abs(Date.parse(retimed.body.recurring.nextAt) - Date.now() - 3 * 3_600_000) < 60_000);
    const patchBad = await Promise.all([
      send<One>('PATCH', `/api/recurring/${rec.id}`, { every: { kind: 'hours', n: 0 } }),
      send<One>('PATCH', `/api/recurring/${rec.id}`, { name: ' ' }),
      send<One>('PATCH', `/api/recurring/${rec.id}`, { paused: 'yes' }),
      send<One>('PATCH', '/api/recurring/rec_nobody', { paused: true }),
      send<One>('DELETE', '/api/recurring/rec_nobody'),
    ]);
    check('PATCH refuses a bad rule, name or pause, and one that is not there is a 404', patchBad.map((r) => r.status).join() === '400,400,400,404,404', patchBad.map((r) => r.status).join());
    check('and the refusals changed nothing', getRecurring(db, rec.id)?.name === 'Nightly' && getRecurring(db, rec.id)?.every.kind === 'hours' && getRecurring(db, rec.id)?.paused === false);
    await send('DELETE', `/api/recurring/${weekly.body.recurring.id}`);

    // Due: one job, the saved request, named for the schedule and the time.
    const jobsOf = (id: string) => listJobs(db).filter((j) => j.recurringId === id);
    const due1 = Date.parse(getRecurring(db, rec.id)!.nextAt) + 1_000;
    await tickAt(due1 - 2_000);
    check('a second before its time nothing launches', jobsOf(rec.id).length === 0);
    const mark = eyes.frames.length;
    await tickAt(due1);
    const first = jobsOf(rec.id);
    const r1 = getRecurring(db, rec.id)!;
    check('at its time it launches exactly one job', first.length === 1, String(first.length));
    check('named for the schedule and the time', first[0]?.name === runName('Nightly', new Date(due1)) && /^Nightly · \d{1,2} [A-Z][a-z]{2} \d\d:\d\d$/.test(first[0]?.name ?? ''), first[0]?.name);
    check('from the saved request: its prompt, isolation, budget and agent', first[0]?.prompt === request.prompt && first[0]?.isolation === 'in_place' && first[0]?.budgetUsd === 5 && listAgents(db).filter((a) => a.jobId === first[0]?.id).map((a) => a.model).join() === OPUS);
    check('recorded: started, its job, when, and next due by the rule from then', r1.lastResult === 'started' && r1.lastJobId === first[0]?.id && r1.lastAt === new Date(due1).toISOString() && r1.nextAt === new Date(due1 + 3 * 3_600_000).toISOString(), JSON.stringify(r1));
    check('the job says it came from it, on the wire too', getJob(db, first[0]!.id)?.recurringId === rec.id && (await until(() => eyes.frames.slice(mark).some((f) => f.type === 'entities' && (f.jobs ?? []).some((j) => j.id === first[0]!.id && j.recurringId === rec.id)))));
    check('and every tab hears the schedule\'s new state', await until(() => eyes.frames.slice(mark).some((f) => f.type === 'recurring' && f.recurring.some((r) => r.id === rec.id && r.lastResult === 'started'))));
    await tickAt(due1 + 1_000);
    check('the next look launches nothing more', jobsOf(rec.id).length === 1);

    // Due again while that run goes on: skipped, never a second copy.
    await until(() => runs.some((r) => !r.finished));
    const due2 = Date.parse(r1.nextAt) + 1_000;
    await tickAt(due2);
    const r2 = getRecurring(db, rec.id)!;
    check('due while the last run is still going: skipped, no second copy', jobsOf(rec.id).length === 1 && r2.lastResult === 'skipped' && r2.lastAt === new Date(due2).toISOString() && r2.lastJobId === first[0]?.id, JSON.stringify(r2));
    check('and next due by its rule all the same', r2.nextAt === new Date(due2 + 3 * 3_600_000).toISOString());
    for (const r of runs) if (!r.finished) r.finish({ cost: 0, reason: 'completed' });
    await until(() => sup.slots.used === 0);
    check('its job ends', await until(() => getJob(db, first[0]!.id)?.status === 'done'), String(getJob(db, first[0]!.id)?.status));
    const due3 = Date.parse(r2.nextAt) + 1_000;
    await tickAt(due3);
    check('once it has ended the next time launches again', jobsOf(rec.id).length === 2 && getRecurring(db, rec.id)?.lastResult === 'started');
    for (const r of runs) if (!r.finished) r.finish({ cost: 0, reason: 'completed' });
    await until(() => sup.slots.used === 0);
    await until(() => jobsOf(rec.id).every((j) => j.status === 'done'));

    // Paused: never due. Resumed: due by its rule from then, not for what it missed.
    const paused = await send<One>('PATCH', `/api/recurring/${rec.id}`, { paused: true });
    check('paused, and said back', paused.status === 200 && paused.body.recurring.paused === true);
    const due4 = Date.parse(getRecurring(db, rec.id)!.nextAt) + 1_000;
    await tickAt(due4);
    await tickAt(due4 + 10 * 3_600_000);
    check('a paused one does not launch, however long it is due', jobsOf(rec.id).length === 2 && getRecurring(db, rec.id)?.lastAt === new Date(due3).toISOString());
    const resumed = await send<One>('PATCH', `/api/recurring/${rec.id}`, { paused: false });
    check('resumed, it is next due by its rule from now', resumed.status === 200 && !resumed.body.recurring.paused && Math.abs(Date.parse(resumed.body.recurring.nextAt) - Date.now() - 3 * 3_600_000) < 60_000, resumed.body.recurring?.nextAt);

    // Pause all: it stays due, and launches once when the pause ends.
    const due5 = Date.parse(getRecurring(db, rec.id)!.nextAt) + 1_000;
    const pauseEnds = new Date(due5 + 3_600_000).toISOString();
    await send('PATCH', '/api/settings', { settings: { [PAUSE_UNTIL_KEY]: pauseEnds } });
    await tickAt(due5);
    check('while everything is paused it does not launch, and stays due', sup.held && jobsOf(rec.id).length === 2 && Date.parse(getRecurring(db, rec.id)!.nextAt) < due5, `${sup.held} ${jobsOf(rec.id).length}`);
    await tickAt(due5 + 1_800_000);
    check('still not, half an hour in', jobsOf(rec.id).length === 2);
    await tickAt(Date.parse(pauseEnds) + 1_000);
    check('when the pause ends it launches, once', !sup.held && jobsOf(rec.id).length === 3 && getRecurring(db, rec.id)?.lastResult === 'started', `${sup.held} ${jobsOf(rec.id).length}`);
    await tickAt(Date.parse(pauseEnds) + 2_000);
    check('and only once', jobsOf(rec.id).length === 3);
    await send('PATCH', '/api/settings', { settings: { [PAUSE_UNTIL_KEY]: null } });
    await scheduler().tick();
    check('the pause put away, nothing holds the fleet', !sup.held);
    for (const r of runs) if (!r.finished) r.finish({ cost: 0, reason: 'completed' });
    await until(() => sup.slots.used === 0);
    await until(() => jobsOf(rec.id).every((j) => j.status === 'done'));

    // Down for three days over a daily one: the first look launches it once.
    const daily = (await send<One>('POST', '/api/recurring', { name: 'Daily', every: { kind: 'daily', at: '09:00' }, request })).body.recurring;
    db.prepare('UPDATE recurring_jobs SET next_at = ? WHERE id = ?').run(new Date(Date.now() - 3 * 86_400_000).toISOString(), daily.id);
    const reopened = new DatabaseSync(process.env['CONDUCTOR_DB']!);
    check('a daemon that opens the file afresh has it', getRecurring(reopened as unknown as Db, daily.id)?.name === 'Daily');
    reopened.close();
    const fresh = new Scheduler(db, sup);
    await fresh.tick();
    fresh.stop();
    const afterDown = getRecurring(db, daily.id)!;
    check('a restart after several missed times launches once', jobsOf(daily.id).length === 1 && afterDown.lastResult === 'started', `${jobsOf(daily.id).length} ${afterDown.lastResult}`);
    check('and is next due at its time, ahead', Date.parse(afterDown.nextAt) > Date.now() && new Date(afterDown.nextAt).getHours() === 9 && new Date(afterDown.nextAt).getMinutes() === 0, afterDown.nextAt);
    for (const r of runs) if (!r.finished) r.finish({ cost: 0, reason: 'completed' });
    await until(() => sup.slots.used === 0);

    // A refusal is recorded, and it goes on being due.
    const gone = mkdtempSync(join(tmpdir(), 'conductor-211-'));
    const gpid = (await send<{ project: { id: string } }>('POST', '/api/projects', { path: gone, name: 'gone211' })).body.project.id;
    const branchy = (await send<One>('POST', '/api/recurring', { name: 'Gone', every: { kind: 'hours', n: 1 }, request: { ...request, projectId: gpid, isolation: 'worktree' } })).body.recurring;
    check('a worktree setup can be saved on a folder that is not a git repo', branchy !== undefined);
    const dueG = Date.parse(branchy.nextAt) + 1_000;
    await tickAt(dueG);
    const failed = getRecurring(db, branchy.id)!;
    check('a launch refused (no git repo for its worktree) is recorded as failed, with why, and stays', failed.lastResult?.startsWith('failed: ') === true && failed.lastJobId === null && Date.parse(failed.nextAt) > dueG && jobsOf(branchy.id).length === 0, failed.lastResult ?? undefined);
    // A saved setup that no longer passes the launch's own checks is refused at its time, not started.
    const stale = (await send<One>('POST', '/api/recurring', { name: 'Stale', every: { kind: 'hours', n: 1 }, request })).body.recurring;
    db.prepare('UPDATE recurring_jobs SET request = ? WHERE id = ?').run(JSON.stringify({ ...stale.request, agents: [] }), stale.id);
    const dueS = Date.parse(stale.nextAt) + 1_000;
    await tickAt(dueS);
    const staleNow = getRecurring(db, stale.id)!;
    check('a saved setup checked again at its time: one that no longer passes is failed, with why, never launched, and its time moves on', staleNow.lastResult?.startsWith('failed: invalid agents') === true && jobsOf(stale.id).length === 0 && Date.parse(staleNow.nextAt) > dueS, JSON.stringify(staleNow.lastResult));
    await send('DELETE', `/api/recurring/${stale.id}`);
    check('a branch the setup names is that name and the time, so each run has its own', runRequest({ name: 'n', request: { ...rec.request!, isolation: 'worktree', branch: 'nightly' } }, local(2026, 11, 12, 9)).branch === 'nightly-20261112-0900');

    // Removing the project takes its schedules; cancelling one keeps its jobs.
    const removal = await send('DELETE', `/api/projects/${gpid}`);
    check('a project removed takes its schedules', removal.status === 200 && getRecurring(db, branchy.id) === null, String(removal.status));
    rmSync(gone, { recursive: true, force: true });
    const cancel = await send<{ removed: boolean }>('DELETE', `/api/recurring/${rec.id}`);
    check('cancelled: gone from the list, its jobs kept, and still saying where they came from', cancel.status === 200 && cancel.body.removed && getRecurring(db, rec.id) === null && jobsOf(rec.id).length === 3);
    check('every tab hears the cancel', await until(() => eyes.frames.some((f) => f.type === 'recurring' && !f.recurring.some((r) => r.id === rec.id))));
    await send('DELETE', `/api/recurring/${daily.id}`);
    eyes.close();

    const old = new DatabaseSync(':memory:');
    old.exec('PRAGMA foreign_keys = ON');
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql') && f < '360').sort()) old.exec(readFileSync(new URL(f, dir), 'utf8'));
    old.exec(`INSERT INTO projects (id, name, path, created_at) VALUES ('p360', 'old', '/tmp/p360', 'x')`);
    old.exec(`INSERT INTO jobs (id, project_id, prompt, isolation, worktree_path, branch, status, created_at) VALUES ('j360', 'p360', 'old prompt', 'in_place', '/tmp/p360', 'main', 'done', 'x')`);
    old.exec(readFileSync(new URL('360_recurring_jobs.sql', dir), 'utf8'));
    const oldJob = listJobs(old as unknown as Db).find((j) => j.id === 'j360');
    check('migration 360 applies to an existing database, and an old job came from no schedule', oldJob !== undefined && oldJob.recurringId === undefined && listRecurring(old as unknown as Db).length === 0, JSON.stringify(oldJob));
    // As 360 wrote a row: today's insertRecurring writes 380's columns too (Amendment 216).
    old.prepare(`INSERT INTO recurring_jobs (id, project_id, name, request, every, next_at, created_at) VALUES ('r360', 'p360', 'old', ?, '{"kind":"daily","at":"09:00"}', 'x', 'x')`).run(JSON.stringify({ ...rec.request!, projectId: 'p360' }));
    old.exec(`DELETE FROM projects WHERE id = 'p360'`);
    check('and its schedules go with their project', (old.prepare(`SELECT COUNT(*) AS n FROM recurring_jobs WHERE id = 'r360'`).get() as { n: number }).n === 0);
    old.close();
    sdk.query = realQuery;
  }

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n41 · a note says which agent\'s screen it was typed on, and still says so once the agent is gone (Amendment 214)');
  {
    /*
     * "Provide a way to view all the notes that were typed on various agents." A note is still the
     * project's; POST takes the agent it was typed beside, one of that project's, and keeps its
     * role as it read then. Inserted, as section 2's are: nothing here needs a run.
     */
    type NoteReply = { note?: ProjectNote; project?: Project; error?: string; detail?: string };
    const { insertProject } = await import('./store.js');
    const npid = (await send<{ project: Project }>('POST', '/api/projects', { path: ROOT, name: 'notes214' })).body.project.id;
    const elsewhere = insertProject(db, { path: join(ROOT, 'notes-other-214'), name: 'notes other 214', defaultBranch: 'main' });
    const agentOf = (id: string, projectId: string, role: string): void => {
      insertJob(db, { id: `job_${id}`, projectId, prompt: 'notes 214', isolation: 'in_place', worktreePath: ROOT, branch: 'main', status: 'done', budgetUsd: null });
      insertAgent(db, { id, jobId: `job_${id}`, projectId, role, model: 'opus', sdkSessionId: null, status: 'done', blockMode: null, costUsd: 0, inputTokens: 0, outputTokens: 0, dependsOn: [], autonomy: DEFAULT_AUTONOMY });
    };
    agentOf('agt_note214', npid, 'developer');
    agentOf('agt_note214_other', elsewhere.id, 'reviewer');
    const notesUrl = (pid: string) => `/api/projects/${pid}/notes`;
    const projectNotesCount = (pid: string): number => getProject(db, pid)?.notes?.length ?? 0;

    const tagged = await send<NoteReply>('POST', notesUrl(npid), { text: 'typed beside the developer', agentId: 'agt_note214' });
    check('a note typed on an agent\'s screen keeps that agent and its role', tagged.status === 201 && tagged.body.note?.agentId === 'agt_note214' && tagged.body.note?.agentLabel === 'developer', JSON.stringify(tagged.body.note));
    check('and the project sent back has it so', tagged.body.project?.notes?.some((n) => n.id === tagged.body.note?.id && n.agentLabel === 'developer') === true);
    const plain = await send<NoteReply>('POST', notesUrl(npid), { text: 'typed on the Fleet card' });
    check('a note from a card or the Project screen has no agent, and no field for one', plain.status === 201 && plain.body.note !== undefined && !('agentId' in plain.body.note) && !('agentLabel' in plain.body.note), JSON.stringify(plain.body.note));
    const before = projectNotesCount(npid);
    const refused = await Promise.all([
      send<NoteReply>('POST', notesUrl(npid), { text: 'x', agentId: 'agt_note214_other' }),
      send<NoteReply>('POST', notesUrl(npid), { text: 'x', agentId: 'agt_nobody_214' }),
      send<NoteReply>('POST', notesUrl(npid), { text: 'x', agentId: 7 }),
      send<NoteReply>('POST', notesUrl(npid), { text: 'x', agentId: '' }),
    ]);
    check('an agent of another project, one that is not there, a number or empty is a 400 that says why', refused.every((r) => r.status === 400) && refused[0]!.body.error === 'that agent is not on this project' && refused.slice(1).every((r) => r.body.error === 'no such agent'), refused.map((r) => `${r.status} ${r.body.error}`).join(' | '));
    check('and none of them is kept', projectNotesCount(npid) === before);
    const edited = await send<NoteReply>('PATCH', `${notesUrl(npid)}/${tagged.body.note!.id}`, { text: 'changed', agentId: 'agt_note214_other', agentLabel: 'someone' });
    check('PATCH changes the text and never the agent', edited.status === 200 && edited.body.note?.text === 'changed' && edited.body.note?.agentId === 'agt_note214' && edited.body.note?.agentLabel === 'developer', JSON.stringify(edited.body.note));
    const removed = await send('DELETE', '/api/agents/agt_note214');
    const after = getProject(db, npid)?.notes?.find((n) => n.id === tagged.body.note!.id);
    check('removing the agent keeps the note, its id and its role', removed.status === 200 && getAgent(db, 'agt_note214') === undefined && after?.agentId === 'agt_note214' && after?.agentLabel === 'developer', `${removed.status} ${JSON.stringify(after)}`);
    for (const n of getProject(db, npid)?.notes ?? []) await send('DELETE', `${notesUrl(npid)}/${n.id}`);
    db.prepare('DELETE FROM projects WHERE id = ?').run(elsewhere.id);

    const old = new DatabaseSync(':memory:');
    old.exec('PRAGMA foreign_keys = ON');
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql') && f < '370').sort()) old.exec(readFileSync(new URL(f, dir), 'utf8'));
    old.exec(`INSERT INTO projects (id, name, path, created_at) VALUES ('p370', 'old', '/tmp/p370', 'x')`);
    old.exec(`INSERT INTO project_notes (id, project_id, text, created_at, updated_at, due) VALUES ('n370', 'p370', 'an old note', 'x', 'x', '2026-11-12')`);
    old.exec(readFileSync(new URL('370_note_agent.sql', dir), 'utf8'));
    const oldNote = getProject(old as unknown as Db, 'p370')?.notes?.[0];
    check('migration 370 applies to an existing database, and an old note has no agent', oldNote?.id === 'n370' && oldNote.text === 'an old note' && oldNote.due === '2026-11-12' && oldNote.agentId === undefined && oldNote.agentLabel === undefined, JSON.stringify(oldNote));
    old.close();
  }

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n42 · a message to an agent repeats on its rule; any schedule runs now; a job you ran repeats from the setup it kept (Amendment 216)');
  {
    /*
     * "Make it easier to schedule recurring tasks", and "for an existing agent, like the SCHEDULE
     * button, but REPEATING, and that text gets repeated to that agent as requested". A message
     * schedule goes through `sendMessage` as ⏲ later's do; the clock is moved by passing `now`,
     * as §40 does. The agents are inserted, as §41's are, with sessions to resume.
     */
    sdk.query = fakeQuery as typeof sdk.query;
    for (const r of runs) if (!r.finished) r.finish({ cost: 0, reason: 'completed' });
    await until(() => sup.slots.used === 0);
    check('nothing holds the fleet as this starts', !sup.held);
    type One = { recurring: RecurringJob; error?: string; detail?: string };
    const mpid = (await send<{ project: { id: string } }>('POST', '/api/projects', { path: ROOT, name: 'repeat216' })).body.project.id;
    const tickAt = async (now: number, sched: Scheduler = scheduler()): Promise<void> => {
      await sched.tick();
      await sched.tick(now);
    };
    const settle = async (): Promise<void> => {
      for (const r of runs) if (!r.finished) r.finish({ cost: 0, reason: 'completed' });
      await until(() => sup.slots.used === 0);
    };
    const agentOf = (id: string, role: string, session: string | null, path = ROOT): void => {
      insertJob(db, { id: `job_${id}`, projectId: mpid, prompt: 'repeat 216', isolation: 'in_place', worktreePath: path, branch: 'main', status: 'done', budgetUsd: null });
      insertAgent(db, { id, jobId: `job_${id}`, projectId: mpid, role, model: 'opus', sdkSessionId: session, status: 'done', blockMode: null, costUsd: 0, inputTokens: 0, outputTokens: 0, dependsOn: [], autonomy: DEFAULT_AUTONOMY });
    };
    agentOf('agt_rep216', 'developer', 'sess_rep216');
    agentOf('agt_rep216_new', 'reviewer', null);
    agentOf('agt_rep216_gone', 'tester', 'sess_rep216_gone', join(ROOT, 'no-such-folder-216'));
    const eyes = await connect();
    const weekdays: Every = { kind: 'weekly', days: [1, 2, 3, 4, 5], at: '09:00' };
    const said = (text: string, from: number): boolean => runs.slice(from).some((r) => r.prompts.some((p) => p.includes(text)));

    // Saved: a message, to its agent, on the agent's project.
    const made = await send<One>('POST', '/api/recurring', { name: 'Standup', every: weekdays, agentId: 'agt_rep216', text: '  Say what you did yesterday.  ' });
    const msg = made.body.recurring;
    check('a message schedule is saved: 201, a message to its agent, on its project, its text trimmed', made.status === 201 && msg.kind === 'message' && msg.agentId === 'agt_rep216' && msg.projectId === mpid && msg.text === 'Say what you did yesterday.' && msg.request === undefined && msg.lastResult === null && msg.lastJobId === null, JSON.stringify(made.body));
    const kept = db.prepare('SELECT request, agent_id, text, project_id FROM recurring_jobs WHERE id = ?').get(msg.id) as { request: string; agent_id: string; text: string; project_id: string };
    check('kept in the one table: no request, the agent and its text', kept.request === '' && kept.agent_id === 'agt_rep216' && kept.text === msg.text && kept.project_id === mpid, JSON.stringify(kept));
    check('every tab hears it', await until(() => eyes.frames.some((f) => f.type === 'recurring' && f.recurring.some((r) => r.id === msg.id && r.kind === 'message'))));
    const countRec = () => (db.prepare('SELECT COUNT(*) AS n FROM recurring_jobs').get() as { n: number }).n;
    const before = countRec();
    const badMsg = await Promise.all([
      send<One>('POST', '/api/recurring', { name: 'n', every: weekdays, agentId: 'agt_nobody_216', text: 'x' }),
      send<One>('POST', '/api/recurring', { name: 'n', every: weekdays, agentId: 7, text: 'x' }),
      send<One>('POST', '/api/recurring', { name: 'n', every: weekdays, agentId: 'agt_rep216', text: '   ' }),
      send<One>('POST', '/api/recurring', { name: 'n', every: weekdays, agentId: 'agt_rep216' }),
      send<One>('POST', '/api/recurring', { name: 'n', every: weekdays, agentId: 'agt_rep216', text: 'x'.repeat(SCHEDULED_TEXT_MAX + 1) }),
      send<One>('POST', '/api/recurring', { name: '', every: weekdays, agentId: 'agt_rep216', text: 'x' }),
      send<One>('POST', '/api/recurring', { name: 'n', every: { kind: 'hours', n: 0 }, agentId: 'agt_rep216', text: 'x' }),
    ]);
    check(
      'an agent that is not there is a 404; no text, too much, a bad name or rule a 400 that says why',
      badMsg.map((r) => r.status).join() === '404,404,400,400,400,400,400' && badMsg[0]!.body.error === 'no such agent' && badMsg[2]!.body.error === 'text is required' && /longer than/.test(badMsg[4]!.body.error ?? ''),
      badMsg.map((r) => `${r.status} ${r.body.error}`).join(' | '),
    );
    check('and none of them is kept', countRec() === before);

    // Due: the text goes to the agent, as if you had pressed send then.
    const due1 = Date.parse(msg.nextAt) + 1_000;
    await tickAt(due1 - 2_000);
    let mark = runs.length;
    check('a second before its time nothing is sent', runs.length === mark && getRecurring(db, msg.id)?.lastResult === null);
    let frameMark = eyes.frames.length;
    await tickAt(due1);
    check('at its time the text goes to the agent, resuming its session', await until(() => said(msg.text!, mark)) && runs.slice(mark).some((r) => r.options.resume === 'sess_rep216'), JSON.stringify(runs.slice(mark).map((r) => r.prompts)));
    const r1 = getRecurring(db, msg.id)!;
    check('recorded: sent, when, no job, and next due by the rule from then', r1.lastResult === 'sent' && r1.lastAt === new Date(due1).toISOString() && r1.lastJobId === null && r1.nextAt === nextRun(weekdays, new Date(due1)).toISOString(), JSON.stringify(r1));
    check('and every tab hears it was sent', await until(() => eyes.frames.slice(frameMark).some((f) => f.type === 'recurring' && f.recurring.some((r) => r.id === msg.id && r.lastResult === 'sent'))));
    await settle();
    mark = runs.length;
    await tickAt(due1 + 1_000);
    check('the next look sends nothing more: no skip rule, and no second copy', runs.length === mark);

    // Missed while the daemon was down: sent once.
    db.prepare('UPDATE recurring_jobs SET next_at = ? WHERE id = ?').run(new Date(Date.now() - 3 * 86_400_000).toISOString(), msg.id);
    mark = runs.length;
    const fresh = new Scheduler(db, sup);
    await fresh.tick();
    fresh.stop();
    await until(() => said(msg.text!, mark));
    check('a restart after several missed times sends it once', runs.length - mark === 1 && getRecurring(db, msg.id)?.lastResult === 'sent' && Date.parse(getRecurring(db, msg.id)!.nextAt) > Date.now(), String(runs.length - mark));
    await settle();

    // Pause all: it stays due, and is sent once when the pause ends.
    const due2 = Date.parse(getRecurring(db, msg.id)!.nextAt) + 1_000;
    const pauseEnds = new Date(due2 + 3_600_000).toISOString();
    await send('PATCH', '/api/settings', { settings: { [PAUSE_UNTIL_KEY]: pauseEnds } });
    mark = runs.length;
    await tickAt(due2);
    check('while everything is paused it is not sent, and stays due', sup.held && runs.length === mark && Date.parse(getRecurring(db, msg.id)!.nextAt) < due2, `${sup.held} ${runs.length - mark}`);
    await tickAt(Date.parse(pauseEnds) + 1_000);
    check('when the pause ends it is sent, once', !sup.held && (await until(() => said(msg.text!, mark))) && runs.length - mark === 1 && getRecurring(db, msg.id)?.lastAt === new Date(Date.parse(pauseEnds) + 1_000).toISOString(), `${sup.held} ${runs.length - mark}`);
    await send('PATCH', '/api/settings', { settings: { [PAUSE_UNTIL_KEY]: null } });
    await scheduler().tick();
    await settle();

    // Not started yet: tried again at each look, its time kept, and why it waits said once.
    const newbie = (await send<One>('POST', '/api/recurring', { name: 'Nudge', every: { kind: 'hours', n: 2 }, agentId: 'agt_rep216_new', text: 'Start on the review.' })).body.recurring;
    const wasDue = new Date(Date.now() - 60_000).toISOString();
    db.prepare('UPDATE recurring_jobs SET next_at = ? WHERE id = ?').run(wasDue, newbie.id);
    mark = runs.length;
    frameMark = eyes.frames.length;
    await scheduler().tick();
    const n1 = getRecurring(db, newbie.id)!;
    check('an agent that cannot take a message yet: still due, at the same time, and its last result says why it waits', n1.nextAt === wasDue && n1.lastResult === 'waiting: reviewer has not started yet' && n1.lastAt !== null && n1.lastJobId === null && runs.length === mark, JSON.stringify(n1));
    const heardWaiting = (): number => eyes.frames.slice(frameMark).filter((f) => f.type === 'recurring' && f.recurring.some((r) => r.id === newbie.id && r.lastResult === n1.lastResult)).length;
    check('…and every tab hears it', await until(() => heardWaiting() > 0));
    const heard1 = heardWaiting();
    await scheduler().tick();
    await scheduler().tick();
    await new Promise((r) => setTimeout(r, 200));
    check('…once: the looks after it try again and say nothing more, its time still kept', heardWaiting() === heard1 && getRecurring(db, newbie.id)?.lastAt === n1.lastAt && getRecurring(db, newbie.id)?.nextAt === wasDue && runs.length === mark, `${heardWaiting()} ${heard1}`);
    const nowRun = await send<One>('POST', `/api/recurring/${newbie.id}/run`);
    check('▶ run now on it says why it could not be sent, and keeps its time', nowRun.status === 200 && nowRun.body.recurring.lastResult === 'failed: agent agt_rep216_new cannot receive messages yet' && nowRun.body.recurring.nextAt === wasDue, JSON.stringify(nowRun.body));
    db.prepare('UPDATE agents SET sdk_session_id = ? WHERE id = ?').run('sess_rep216_new', 'agt_rep216_new');
    await scheduler().tick();
    check('once it can, the next look sends it', (await until(() => said('Start on the review.', mark))) && getRecurring(db, newbie.id)?.lastResult === 'sent' && Date.parse(getRecurring(db, newbie.id)!.nextAt) > Date.now());
    await settle();

    // Refused: recorded as failed, with why, and it goes on being due.
    const lost = (await send<One>('POST', '/api/recurring', { name: 'Lost', every: { kind: 'hours', n: 1 }, agentId: 'agt_rep216_gone', text: 'Run the tests.' })).body.recurring;
    db.prepare('UPDATE recurring_jobs SET next_at = ? WHERE id = ?').run(new Date(Date.now() - 60_000).toISOString(), lost.id);
    mark = runs.length;
    await scheduler().tick();
    const l1 = getRecurring(db, lost.id)!;
    check('a message refused (its agent\'s folder gone) is recorded as failed, with why, and stays due by its rule', l1.lastResult?.startsWith('failed: tester: ') === true && l1.lastJobId === null && Date.parse(l1.nextAt) > Date.now() && runs.length === mark, l1.lastResult ?? undefined);

    // Run now: once, paused or not, its next time left where it is.
    await send<One>('PATCH', `/api/recurring/${msg.id}`, { paused: true });
    const pausedAt = getRecurring(db, msg.id)!.nextAt;
    mark = runs.length;
    frameMark = eyes.frames.length;
    const ranNow = await send<One>('POST', `/api/recurring/${msg.id}/run`);
    check('▶ run now sends a message at once, even paused, its next time kept', ranNow.status === 200 && ranNow.body.recurring.lastResult === 'sent' && ranNow.body.recurring.nextAt === pausedAt && ranNow.body.recurring.paused && Math.abs(Date.parse(ranNow.body.recurring.lastAt!) - Date.now()) < 60_000 && (await until(() => said(msg.text!, mark))), JSON.stringify(ranNow.body));
    check('and every tab hears it', await until(() => eyes.frames.slice(frameMark).some((f) => f.type === 'recurring' && f.recurring.some((r) => r.id === msg.id && r.lastAt === ranNow.body.recurring.lastAt))));
    await settle();
    const nobody = await send<One>('POST', '/api/recurring/rec_nobody_216/run');
    check('run now on one that is not there: 404', nobody.status === 404 && nobody.body.error === 'no such schedule', `${nobody.status} ${nobody.body.error}`);
    await send<One>('PATCH', `/api/recurring/${msg.id}`, { paused: false });

    // PATCH: its text, name and rule, each checked; a prompt is a job's.
    const atWas = getRecurring(db, msg.id)!.nextAt;
    frameMark = eyes.frames.length;
    const retexted = await send<One>('PATCH', `/api/recurring/${msg.id}`, { text: '  Say what you will do today.  ' });
    check('PATCH changes a message\'s text, trimmed, keeping its time', retexted.status === 200 && retexted.body.recurring.text === 'Say what you will do today.' && retexted.body.recurring.nextAt === atWas && retexted.body.recurring.kind === 'message', JSON.stringify(retexted.body));
    check('and every tab hears the new text', await until(() => eyes.frames.slice(frameMark).some((f) => f.type === 'recurring' && f.recurring.some((r) => r.id === msg.id && r.text === 'Say what you will do today.'))));
    const renamed = await send<One>('PATCH', `/api/recurring/${msg.id}`, { name: ' Morning ', every: { kind: 'hours', n: 4 } });
    check('its name and rule, the rule next due by it from now, still a message to its agent', renamed.status === 200 && renamed.body.recurring.name === 'Morning' && renamed.body.recurring.every.kind === 'hours' && Math.abs(Date.parse(renamed.body.recurring.nextAt) - Date.now() - 4 * 3_600_000) < 60_000 && renamed.body.recurring.agentId === 'agt_rep216', JSON.stringify(renamed.body));
    const msgBad = await Promise.all([
      send<One>('PATCH', `/api/recurring/${msg.id}`, { text: '  ' }),
      send<One>('PATCH', `/api/recurring/${msg.id}`, { text: 'x'.repeat(SCHEDULED_TEXT_MAX + 1) }),
      send<One>('PATCH', `/api/recurring/${msg.id}`, { prompt: 'do a job' }),
      send<One>('PATCH', `/api/recurring/${msg.id}`, { name: '' }),
      send<One>('PATCH', `/api/recurring/${msg.id}`, { every: { kind: 'daily', at: '9am' } }),
    ]);
    check('no text, too much, a prompt, a bad name or rule: 400, saying why', msgBad.every((r) => r.status === 400) && msgBad[0]!.body.error === 'text is required' && msgBad[2]!.body.error === 'only a repeating job has a prompt', msgBad.map((r) => `${r.status} ${r.body.error}`).join(' | '));
    const m2 = getRecurring(db, msg.id)!;
    check('and the refusals changed nothing', m2.text === 'Say what you will do today.' && m2.name === 'Morning' && m2.every.kind === 'hours' && m2.request === undefined);

    // Removed with its agent; every tab is told to read the fleet again.
    frameMark = eyes.frames.length;
    const removed = await send('DELETE', '/api/agents/agt_rep216');
    check('removing the agent removes its repeating messages', removed.status === 200 && getAgent(db, 'agt_rep216') === undefined && getRecurring(db, msg.id) === null && getRecurring(db, newbie.id) !== null, String(removed.status));
    check('and every tab hears it', await until(() => eyes.frames.slice(frameMark).some((f) => f.type === 'resync' || (f.type === 'recurring' && !f.recurring.some((r) => r.id === msg.id)))));

    // A job you ran: Spawn's launch keeps its setup, and repeat… copies it.
    const launch = { projectId: mpid, prompt: 'Tidy the changelog.', isolation: 'in_place', preset: 'solo', agents: [{ role: 'builder', model: OPUS, autonomy: DEFAULT_AUTONOMY }], budgetUsd: 4 };
    frameMark = eyes.frames.length;
    const launched = await send<{ job: Job }>('POST', '/api/jobs', launch);
    const lj = launched.body.job;
    const kept1 = jobRequest(db, lj.id);
    check('a new job keeps the setup it was launched from, and says it can repeat', launched.status === 201 && lj.repeatable === true && kept1?.prompt === launch.prompt && kept1.budgetUsd === 4 && kept1.isolation === 'in_place' && kept1.agents[0]?.model === OPUS && kept1.projectId === mpid, JSON.stringify(kept1));
    check('on the wire too', getJob(db, lj.id)?.repeatable === true && (await until(() => eyes.frames.slice(frameMark).some((f) => f.type === 'entities' && (f.jobs ?? []).some((j) => j.id === lj.id && j.repeatable === true)))));
    await settle();
    insertJob(db, { id: 'job_old216', projectId: mpid, prompt: 'from before', isolation: 'in_place', worktreePath: ROOT, branch: 'main', status: 'done', budgetUsd: null });
    check('a job from before setups were kept keeps none, and cannot repeat', jobRequest(db, 'job_old216') === null && getJob(db, 'job_old216')?.repeatable === undefined);

    const copied = await send<One>('POST', '/api/recurring', { name: 'Changelog', every: { kind: 'hours', n: 6 }, fromJobId: lj.id, prompt: 'Tidy the changelog and the README.' });
    const fj = copied.body.recurring;
    check('repeat… on it saves a job schedule from its setup, the prompt replaced', copied.status === 201 && fj.kind === 'job' && fj.request?.prompt === 'Tidy the changelog and the README.' && fj.request.budgetUsd === 4 && fj.request.agents[0]?.model === OPUS && fj.request.isolation === 'in_place' && fj.projectId === mpid && fj.agentId === undefined, JSON.stringify(copied.body));
    const asIs = await send<One>('POST', '/api/recurring', { name: 'Changelog as it was', every: { kind: 'hours', n: 6 }, fromJobId: lj.id });
    check('with no prompt given it keeps the job\'s own', asIs.status === 201 && asIs.body.recurring.request?.prompt === launch.prompt);
    const waits = (await send<{ job: Job }>('POST', '/api/jobs', { ...launch, prompt: '', waitForInstructions: true })).body.job;
    await settle();
    const fromBad = await Promise.all([
      send<One>('POST', '/api/recurring', { name: 'n', every: { kind: 'hours', n: 6 }, fromJobId: 'job_old216' }),
      send<One>('POST', '/api/recurring', { name: 'n', every: { kind: 'hours', n: 6 }, fromJobId: 'job_old216', prompt: 'something' }),
      send<One>('POST', '/api/recurring', { name: 'n', every: { kind: 'hours', n: 6 }, fromJobId: 'job_nobody_216' }),
      send<One>('POST', '/api/recurring', { name: 'n', every: { kind: 'hours', n: 6 }, fromJobId: waits.id }),
      send<One>('POST', '/api/recurring', { name: 'n', every: { kind: 'hours', n: 6 }, fromJobId: lj.id, prompt: '  ' }),
    ]);
    check('an old job is refused, in exactly the words the button\'s title gives', fromBad[0]!.status === 400 && fromBad[0]!.body.error === NOT_REPEATABLE && fromBad[1]!.body.error === NOT_REPEATABLE && NOT_REPEATABLE === 'this job was launched before Conductor kept its setup; set it up in Spawn and use repeat…', `${fromBad[0]!.status} ${fromBad[0]!.body.error}`);
    check('a job that is not there is a 404; one that waits for instructions, or an empty prompt, a 400', fromBad[2]!.status === 404 && fromBad[2]!.body.error === 'no such job' && fromBad[3]!.status === 400 && /cannot wait for instructions/.test(fromBad[3]!.body.error ?? '') && fromBad[4]!.status === 400, fromBad.slice(2).map((r) => `${r.status} ${r.body.error}`).join(' | '));
    const given = await send<One>('POST', '/api/recurring', { name: 'Waited', every: { kind: 'hours', n: 6 }, fromJobId: waits.id, prompt: 'Now do the thing.' });
    check('given a prompt, one that waited for instructions repeats with it, waiting no more', given.status === 201 && given.body.recurring.request?.prompt === 'Now do the thing.' && given.body.recurring.request.waitForInstructions === undefined, JSON.stringify(given.body));

    // Run now, a job: started, the next time kept; while that run goes, skipped.
    const fjAt = getRecurring(db, fj.id)!.nextAt;
    const started = await send<One>('POST', `/api/recurring/${fj.id}/run`);
    const sj = started.body.recurring.lastJobId;
    const sjKept = sj === null ? null : jobRequest(db, sj);
    check('▶ run now starts a job at once, its next time kept', started.status === 200 && started.body.recurring.lastResult === 'started' && sj !== null && started.body.recurring.nextAt === fjAt, JSON.stringify(started.body));
    check('the job it starts came from it, and keeps the schedule\'s setup, not the run\'s name', sj !== null && getJob(db, sj)?.recurringId === fj.id && getJob(db, sj)?.name?.startsWith('Changelog · ') === true && getJob(db, sj)?.repeatable === true && sjKept?.prompt === fj.request?.prompt && sjKept?.name === undefined, JSON.stringify(sjKept));
    await until(() => runs.some((r) => !r.finished));
    const skipped = await send<One>('POST', `/api/recurring/${fj.id}/run`);
    check('run now again while that run goes: skipped, saying so, never a second copy', skipped.status === 200 && skipped.body.recurring.lastResult === 'skipped' && skipped.body.recurring.lastJobId === sj && listJobs(db).filter((j) => j.recurringId === fj.id).length === 1 && skipped.body.recurring.nextAt === fjAt, JSON.stringify(skipped.body));
    await settle();

    // PATCH a job's prompt: the whole setup checked again.
    const reprompted = await send<One>('PATCH', `/api/recurring/${fj.id}`, { prompt: 'Tidy the changelog, the README and the manual.' });
    check('PATCH changes a job\'s prompt, the rest of its setup kept, its time too', reprompted.status === 200 && reprompted.body.recurring.request?.prompt === 'Tidy the changelog, the README and the manual.' && reprompted.body.recurring.request.budgetUsd === 4 && reprompted.body.recurring.nextAt === fjAt, JSON.stringify(reprompted.body));
    const jobBad = await Promise.all([
      send<One>('PATCH', `/api/recurring/${fj.id}`, { prompt: '' }),
      send<One>('PATCH', `/api/recurring/${fj.id}`, { prompt: 7 }),
      send<One>('PATCH', `/api/recurring/${fj.id}`, { text: 'a message' }),
    ]);
    check('an empty or wrong prompt, or text: 400, saying why', jobBad.every((r) => r.status === 400) && jobBad[2]!.body.error === 'only a repeating message has text', jobBad.map((r) => `${r.status} ${r.body.error}`).join(' | '));
    check('and they changed nothing', getRecurring(db, fj.id)?.request?.prompt === 'Tidy the changelog, the README and the manual.' && getRecurring(db, fj.id)?.text === undefined);

    // One at a time (review of 216): a schedule being run, by the clock or run now, is not run beside itself.
    type Stand = Parameters<typeof runRecurringNow>[1];
    const gated = (): { sup: Stand; open: () => void; made: () => number } => {
      let open = (): void => {};
      const gate = new Promise<void>((r) => (open = r));
      let n = 0;
      const stand = {
        held: false,
        sendMessage: () => 'sent' as const,
        createJob: async () => {
          n += 1;
          const id = `job_gated216_${n}`;
          await gate;
          return { job: { id } as Job, agents: [] };
        },
      } as unknown as Stand;
      return { sup: stand, open: () => open(), made: () => n };
    };
    const one = insertRecurring(db, { name: 'Gated', every: { kind: 'hours', n: 6 }, request: kept1! });
    let g = gated();
    const first = runRecurringNow(db, g.sup, one.id);
    const second = runRecurringNow(db, g.sup, one.id);
    const r2 = await second;
    check('▶ run now twice at once: the second runs nothing, and says it is being run now', r2?.skipped === BEING_RUN && BEING_RUN === 'it is being run now' && r2.recurring.lastResult === null, JSON.stringify(r2));
    await until(() => g.made() > 0);
    g.open();
    const ranFirst = await first;
    check('…and the first makes exactly one job, and records it', g.made() === 1 && ranFirst?.skipped === undefined && ranFirst?.recurring.lastResult === RESULT_STARTED && ranFirst.recurring.lastJobId === 'job_gated216_1', `${g.made()} ${JSON.stringify(ranFirst)}`);
    const viaRoute = await send<One & { skipped?: string }>('POST', `/api/recurring/${one.id}/run`);
    check('the route answers { recurring }, with no skipped, when it ran', viaRoute.status === 200 && viaRoute.body.skipped === undefined && 'recurring' in viaRoute.body, JSON.stringify(viaRoute.body));
    await settle();

    const dueAt = new Date(Date.now() - 60_000).toISOString();
    db.prepare('UPDATE recurring_jobs SET next_at = ?, last_job_id = NULL WHERE id = ?').run(dueAt, one.id);
    g = gated();
    const clock = runDueRecurring(db, g.sup, Date.now());
    const during = await runRecurringNow(db, g.sup, one.id);
    check('the clock running it, then ▶ run now: run now runs nothing, and says why', during?.skipped === BEING_RUN, JSON.stringify(during));
    await until(() => g.made() > 0);
    g.open();
    await clock;
    check('…and the clock\'s run is the one job', g.made() === 1 && getRecurring(db, one.id)?.lastJobId === 'job_gated216_1' && getRecurring(db, one.id)?.lastResult === RESULT_STARTED && Date.parse(getRecurring(db, one.id)!.nextAt) > Date.now(), `${g.made()} ${JSON.stringify(getRecurring(db, one.id))}`);

    db.prepare('UPDATE recurring_jobs SET next_at = ?, last_job_id = NULL WHERE id = ?').run(dueAt, one.id);
    g = gated();
    const byHand = runRecurringNow(db, g.sup, one.id);
    const looked = await runDueRecurring(db, g.sup, Date.now());
    check('▶ run now running it, then the clock: the clock leaves it as it is, still due, for its next look', looked === false && getRecurring(db, one.id)?.nextAt === dueAt, JSON.stringify(getRecurring(db, one.id)));
    await until(() => g.made() > 0);
    g.open();
    await byHand;
    check('…and run now\'s is the one job', g.made() === 1 && getRecurring(db, one.id)?.lastJobId === 'job_gated216_1', String(g.made()));

    const refusing = { held: false, sendMessage: () => 'sent' as const, createJob: async () => { throw new Error('the folder is gone'); } } as unknown as Stand;
    const failedNow = await runRecurringNow(db, refusing, one.id);
    check('a run that made no job keeps the job the last run started', failedNow?.recurring.lastResult === 'failed: the folder is gone' && failedNow.recurring.lastJobId === 'job_gated216_1', JSON.stringify(failedNow));
    await send('DELETE', `/api/recurring/${one.id}`);

    // Run now while everything is paused: it starts, and says it waits.
    await send('PATCH', '/api/settings', { settings: { [PAUSE_UNTIL_KEY]: new Date(Date.now() + 3_600_000).toISOString() } });
    const heldRun = await send<One>('POST', `/api/recurring/${fj.id}/run`);
    const hj = heldRun.body.recurring.lastJobId;
    check('▶ run now while everything is paused: started, saying it waits for Pause all to end, its job queued', sup.held && heldRun.status === 200 && heldRun.body.recurring.lastResult === RESULT_STARTED_HELD && RESULT_STARTED_HELD === 'started (waits for Pause all to end)' && hj !== null && hj !== sj && getJob(db, hj)?.status === 'queued', `${getJob(db, hj ?? '')?.status} ${JSON.stringify(heldRun.body)}`);
    await send('PATCH', '/api/settings', { settings: { [PAUSE_UNTIL_KEY]: null } });
    await scheduler().tick();
    await settle();

    // Sent while every slot was taken: it says it waits for one.
    const slotless = { held: false, sendMessage: () => 'queued' as const, createJob: async () => { throw new Error('not a job'); } } as unknown as Stand;
    const queuedNow = await runRecurringNow(db, slotless, newbie.id);
    check('a message that waits for a slot says so', queuedNow?.recurring.lastResult === RESULT_SENT_QUEUED && RESULT_SENT_QUEUED === 'sent (waiting for a slot)', JSON.stringify(queuedNow));

    // A helper is its orchestrator's to direct.
    insertAgent(db, { id: 'agt_rep216_help', jobId: 'job_agt_rep216_new', projectId: mpid, role: 'helper', model: 'opus', sdkSessionId: 'sess_rep216_help', status: 'done', blockMode: null, costUsd: 0, inputTokens: 0, outputTokens: 0, dependsOn: [], autonomy: DEFAULT_AUTONOMY, parentId: 'agt_rep216_new' });
    const recsBefore = countRec();
    const toHelper = await send<One>('POST', '/api/recurring', { name: 'Poke', every: weekdays, agentId: 'agt_rep216_help', text: 'Hurry up.' });
    check('a message to a helper is refused: 400, saying to schedule it to the orchestrator, nothing kept', toHelper.status === 400 && toHelper.body.error === HELPER_NOT_SCHEDULED && /schedule a message to the orchestrator instead/.test(HELPER_NOT_SCHEDULED) && countRec() === recsBefore, `${toHelper.status} ${toHelper.body.error}`);

    // A batch launch: each job keeps its own stack's setup, {track} already filled in by Spawn.
    const stack216 = (n: number) => ({ projectId: mpid, prompt: `Run track ${n} of the plan.`, isolation: 'worktree', branch: `r216/t${n}`, preset: 'solo', agents: [{ role: 'builder', model: OPUS, autonomy: DEFAULT_AUTONOMY }], budgetUsd: 3 });
    const two = await send<{ jobs?: Array<{ job: Job }> }>('POST', '/api/jobs/batch', { jobs: [stack216(1), stack216(2)] });
    const twoKept = (two.body.jobs ?? []).map((m) => jobRequest(db, m.job.id));
    check(
      'a batch of two stacks keeps each job\'s own one-stack setup, its track filled in',
      two.status === 201 && twoKept.length === 2 && twoKept.every((k, i) => k !== null && k.prompt === `Run track ${i + 1} of the plan.` && k.branch === `r216/t${i + 1}` && !k.prompt.includes('{track}') && k.agents.length === 1 && !('jobs' in k)) && (two.body.jobs ?? []).every((m) => getJob(db, m.job.id)?.repeatable === true),
      `${two.status} ${JSON.stringify(twoKept)}`,
    );
    await settle();
    for (const id of [fj.id, asIs.body.recurring.id, given.body.recurring.id, newbie.id, lost.id]) await send('DELETE', `/api/recurring/${id}`);
    eyes.close();

    // Migration 380 on a database from before it.
    const old = new DatabaseSync(':memory:');
    old.exec('PRAGMA foreign_keys = ON');
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql') && f < '380').sort()) old.exec(readFileSync(new URL(f, dir), 'utf8'));
    old.exec(`INSERT INTO projects (id, name, path, created_at) VALUES ('p380', 'old', '/tmp/p380', 'x')`);
    old.exec(`INSERT INTO jobs (id, project_id, prompt, isolation, worktree_path, branch, status, created_at) VALUES ('j380', 'p380', 'old prompt', 'in_place', '/tmp/p380', 'main', 'done', 'x')`);
    old.prepare(`INSERT INTO recurring_jobs (id, project_id, name, request, every, next_at, created_at) VALUES ('r380', 'p380', 'old one', ?, '{"kind":"hours","n":2}', '2026-11-12T09:00:00.000Z', 'x')`).run(JSON.stringify({ ...kept1, projectId: 'p380' }));
    old.exec(readFileSync(new URL('380_recurring_more.sql', dir), 'utf8'));
    const oldDb = old as unknown as Db;
    const oldJob = listJobs(oldDb).find((j) => j.id === 'j380');
    check('migration 380 applies to an existing database: an old job kept no setup, and cannot repeat', oldJob !== undefined && oldJob.repeatable === undefined && jobRequest(oldDb, 'j380') === null, JSON.stringify(oldJob));
    const oldRec = getRecurring(oldDb, 'r380');
    check('and an old schedule is a job, its setup as it was', oldRec?.kind === 'job' && oldRec.request?.prompt === launch.prompt && oldRec.agentId === undefined && oldRec.text === undefined, JSON.stringify(oldRec));
    insertAgent(oldDb, { id: 'a380', jobId: 'j380', projectId: 'p380', role: 'developer', model: 'opus', sdkSessionId: null, status: 'done', blockMode: null, costUsd: 0, inputTokens: 0, outputTokens: 0, dependsOn: [], autonomy: DEFAULT_AUTONOMY });
    const oldMsg = insertRecurring(oldDb, { name: 'hello', every: { kind: 'hours', n: 2 }, agentId: 'a380', projectId: 'p380', text: 'hello' });
    old.exec(`DELETE FROM agents WHERE id = 'a380'`);
    check('a message saved on it goes with its agent, and the job schedule stays', oldMsg.kind === 'message' && getRecurring(oldDb, oldMsg.id) === null && getRecurring(oldDb, 'r380') !== null);
    old.close();
    sdk.query = realQuery;
  }

  // ───────────────────────────────────────────────────────────────────────────
  await new Promise<void>((r) => devServer.close(() => r()));
  await app.close();
  rmSync(ROOT, { recursive: true, force: true });

  console.log(
    failures === 0
      ? '\nTrack A session: PASS — project removal forgets bookkeeping and touches no files; budgets are per day and only warn, so nothing is stopped, held or given the SDK as a limit, and midnight continues nothing; models switch; failures and outages reach Needs You; a resume that cannot make its call is moved past it; an agent put to sleep keeps its question and wakes into a free slot; cleanup clears only what removal left behind; an agent that waited hears what the ones before it said; the other directories of a project are reachable, readable, and forgotten without touching them; an agent whose model cannot be reached waits and tries again five times, then waits for the model to come back, checked on a schedule, and resumes when it answers, one first and the rest after it; each agent, project and the fleet keep an all-time total beside the figure for today, which removing an agent does not lower; and every agent launched before runs shell unattended, except a reading one; and a changed setting takes effect on the next run — a persona\'s prompt and skills as Settings has them, the launch copy when it\'s gone, for helpers too — while a live run takes the mode and effort; and one launch starts several stacks, all checked before any is made; and this month reads beside today, for the fleet and each project, against a monthly budget that only warns, put away for the month and clean on the 1st; and each engine and Claude route keeps its month too, in dollars or tokens as it reports them, against a budget of its own that only warns; and an agent\'s latest reply is kept by its seq when its run ends on prose, for every browser and across a restart; and an agent paused until a time is resumed once at it, after a restart too, though not while everything is paused, and never one the hold or a model paused; and the fleet\'s month can be set to the AI gateway\'s figure, kept as a correction for that month alone that spend adds on top of and the fleet\'s monthly budget reads, while each engine\'s, route\'s and project\'s month stays as counted; and a project keeps the key of its colour bar, or null for auto, and refuses anything else; and a saved Spawn setup repeats on its rule as a new job each time, skipped while its last run goes on, held while everything is paused, launched once after downtime, and gone with its project; and a note keeps the agent whose screen it was typed on, one of its own project\'s, with its role, which removing the agent does not take; and a message to an agent repeats on its rule as if typed then, sent, waiting for a slot or failed, tried again while the agent cannot take one and saying once why it waits, held while everything is paused, sent once after downtime and gone with its agent; any schedule runs now, keeping its next time, saying it waits while everything is paused, and never beside a run of itself, by the clock or run now, while a run that made no job keeps the last one\'s; a helper takes no schedule, its orchestrator does; and a job you ran repeats from the setup it kept, its prompt changed if you like, while one from before setups were kept is refused, and every new job keeps its setup, each stack of a batch its own; and every agent, Copilot too, is told its replies are shown in the web view with a copy button on each, so it says no "no copy button" and puts nothing on the clipboard unasked.\n'
      : `\nTrack A session: FAIL — ${failures} check(s) failed.\n`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('verify crashed', err);
  process.exit(1);
});
