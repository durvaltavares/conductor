/**
 * Validator checks for Amendment 131: a question you answer after a while is not lost.
 *
 * A question is held until you answer it, however long you take, page open or not, and
 * doesn't count against the slot limit meanwhile (Amendment 132); your answer goes into the
 * waiting call. Put aside anyway (a pause, a restart), the agent's turn ends and Claude Code
 * records "the user doesn't want to proceed … STOP"; when you answer, the agent is resumed
 * with your answers in words, not "make that call again" (Amendment 131).
 *
 * A fake SDK, as in session/verify.ts. Run:
 *   pnpm --filter @conductor/daemon exec tsx --no-warnings=ExperimentalWarning src/session/verify-answer.ts
 * If interrupted: lsof -ti :7814 | xargs kill -9
 */

import { fakeClaudeOutcome } from './verify-turn-fixture.js';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { Alerts } from './alerts.js';
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILT_IN_PERSONAS, COMMAND_SAFETY, DEFAULT_COMMAND_GUIDANCE, PERSONAS_KEY, WRITE_TOOLS, withPersona, type ActionItem, type HelperSetup, type Snapshot } from '@conductor/shared';
import type { Options, Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { build } from '../index.js';
import { eventLog } from '../eventlog.js';
import { callTool } from '../routes/helpers.js';
import { addActionGroup, addActionItem, assignActions, getActionItem } from './actions.js';
import { openDb } from '../db/index.js';
import { codexRuntime, type Json } from './backends/codex-client.js';
import { modelSources } from './models.js';
import { sdk } from './runner.js';
import { DEFER_AFTER_MS, QUESTION_DEFER_AFTER_MS } from '../arbiter/index.js';
import { openRequestsForAgent } from './store.js';
import { DEFAULT_AUTONOMY, getAgent, getJob, helpersOf, insertAgent, insertJob, lastStatusNote } from './store.js';
import { answeredNudge, supervisor } from './supervisor.js';

modelSources.gateway = () => Promise.reject(new Error('verify asked the real model API'));
modelSources.claudeCode = () => Promise.reject(new Error('verify started a real Claude Code'));

const PORT = 7814;
const BASE = `http://127.0.0.1:${PORT}`;
const ROOT = join(realpathSync(tmpdir()), `conductor-answer-verify-${Date.now()}`);

let failures = 0;
let checks = 0;
function check(label: string, cond: boolean, detail = ''): void {
  checks++;
  if (cond) console.log(`  ✓ ${label}`);
  else {
    failures++;
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

async function send<T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (res.status === 204 ? undefined : await res.json()) as T };
}

const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) return false;
    await settle(20);
  }
  return true;
}

// ── a fake SDK: one run per launch, ended by the check ─────────────────────

interface FakeRun {
  options: Options;
  prompts: string[];
  finish(report?: boolean, failed?: boolean): void;
  finished: boolean;
}
const runs: FakeRun[] = [];

function fakeQuery({ prompt, options }: { prompt: string | AsyncIterable<SDKUserMessage>; options?: Options }): Query {
  let wake: (() => void) | null = null;
  let report = true;
  let failed = false;
  const run: FakeRun = {
    options: options ?? {},
    prompts: [],
    finished: false,
    finish(withOutcome = true, withError = false) {
      if (run.finished) return;
      report = withOutcome;
      failed = withError;
      run.finished = true;
      wake?.();
    },
  };
  runs.push(run);
  const sessionId = options?.resume ?? `sess_fake_${runs.length}`;
  void (async () => {
    if (typeof prompt === 'string') return void run.prompts.push(prompt);
    for await (const m of prompt) run.prompts.push(String(m.message.content));
  })();
  async function* messages(): AsyncGenerator<unknown> {
    yield { type: 'system', subtype: 'init', session_id: sessionId };
    if (!run.finished) await new Promise<void>((r) => (wake = r));
    if (report && !failed) fakeClaudeOutcome(options);
    yield {
      type: 'result',
      subtype: failed ? 'error_during_execution' : 'success',
      is_error: failed,
      total_cost_usd: 0,
      usage: { input_tokens: 1, output_tokens: 1 },
      session_id: sessionId,
    };
  }
  return Object.assign(messages(), {
    interrupt: async () => run.finish(),
    setModel: async () => undefined,
  }) as unknown as Query;
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.email=v@example.invalid', '-c', 'user.name=v', ...args], { cwd, stdio: 'ignore' });
}

async function main(): Promise<void> {
  process.env['CONDUCTOR_DB'] = join(ROOT, 'conductor.db');
  process.env['CONDUCTOR_PORT'] = String(PORT);
  process.env['LOG_LEVEL'] = 'silent';
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(ROOT, { recursive: true });
  writeFileSync(join(ROOT, 'README.md'), '# answer verify\n');
  git(ROOT, 'init', '-q', '-b', 'main');
  git(ROOT, 'add', '.');
  git(ROOT, 'commit', '-q', '-m', 'init');

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n1 · how long a question is held, and what the agent is told');
  check('a permission is put aside after 90 s', DEFER_AFTER_MS === 90_000, String(DEFER_AFTER_MS));
  check('a question never, unless CONDUCTOR_QUESTION_DEFER_AFTER_MS is set', QUESTION_DEFER_AFTER_MS === null, String(QUESTION_DEFER_AFTER_MS));
  const qs = [{ question: 'Which database?' }, { question: 'Which features?' }];
  const said = answeredNudge(qs, { 'Which database?': 'postgres', 'Which features?': ['auth', 'search'] }, 'and keep it small');
  check('it says each question and its answer', said.includes('"Which database?" → postgres') && said.includes('"Which features?" → auth, search'), said);
  check('and what you added', said.includes('And they added: and keep it small'));
  check("it explains the \"doesn't want to proceed\" it will see, and says to ignore it", /doesn't want to proceed/.test(said) && /Ignore that/.test(said));
  check('it says carry on, and not to ask again', /Carry on from where you stopped/.test(said) && /Do not ask this question again/.test(said));
  check('it never says "approved"', !/approved/.test(said));
  check('an answer to a question not in the list is still said', answeredNudge([], { 'Other?': 'yes' }).includes('"Other?" → yes'));
  check('no answers at all says so', answeredNudge(qs, {}).includes('no answer was given'));

  sdk.query = fakeQuery as typeof sdk.query;
  const app = await build();
  await app.listen({ host: '127.0.0.1', port: PORT });
  const db = openDb();
  const sup = supervisor();
  // No page is open: a permission would be put aside at once, a question is not.
  await send('PATCH', '/api/settings', { settings: { 'conductor.slots': '1' } });

  const added = await send<{ project: { id: string } }>('POST', '/api/projects', { path: ROOT, name: 'Demo' });
  const projectId = added.body.project.id;
  insertJob(db, { id: 'job_q', projectId, prompt: 'design it', isolation: 'in_place', worktreePath: ROOT, branch: 'main', status: 'done', budgetUsd: null });
  const agent = (id: string, o: Partial<Parameters<typeof insertAgent>[1]> = {}) =>
    insertAgent(db, {
      id, jobId: 'job_q', projectId, role: 'architect', model: 'claude-sonnet-5', sdkSessionId: null, status: 'done',
      blockMode: null, costUsd: 0, inputTokens: 0, outputTokens: 0, dependsOn: [], autonomy: DEFAULT_AUTONOMY, ...o,
    });
  agent('agt_q', { sdkSessionId: 'sess_q' });
  const input = {
    questions: [
      { question: 'Which database?', header: 'DB', multiSelect: false, options: [{ label: 'postgres', description: '' }, { label: 'sqlite', description: '' }] },
    ],
  };
  const signal = new AbortController().signal;

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n2 · held until you answer, taking no slot');
  await send('POST', '/api/agents/agt_q/message', { text: 'design the store' });
  await until(() => runs.length === 1);
  const live = runs[0]!;
  check('one slot of one in use while it works', sup.slots.used === 1 && sup.slots.total === 1 && sup.slots.agentIds.join() === 'agt_q', JSON.stringify(sup.slots));
  const reply = live.options.canUseTool?.('AskUserQuestion', input, { signal, toolUseID: 'tu_live', suggestions: [] } as never) as
    | Promise<{ behavior: string; updatedInput?: { answers?: Record<string, string> } }>
    | undefined;
  await until(() => getAgent(db, 'agt_q')?.blockMode === 'held');
  await settle(400);
  check('with no page open, a question is still held, not put aside', getAgent(db, 'agt_q')?.blockMode === 'held' && !live.finished);
  check('and takes no slot while it waits', sup.slots.used === 0 && sup.slots.agentIds.length === 0, JSON.stringify(sup.slots));
  agent('agt_next', { status: 'queued' });
  sup.pump();
  check('so queued work starts in the slot it gave up', await until(() => getAgent(db, 'agt_next')?.status === 'working'), String(getAgent(db, 'agt_next')?.status));
  const req = openRequestsForAgent(db, 'agt_q')[0];
  const beforeLive = runs.length;
  await send('POST', `/api/requests/${req?.id}/decide`, { decision: { type: 'answer', answers: { 'Which database?': 'sqlite' } } });
  const got = await reply;
  check('answered, your answer goes into the waiting call', got?.behavior === 'allow' && got.updatedInput?.answers?.['Which database?'] === 'sqlite', JSON.stringify(got));
  check('with no new run and no resume', runs.length === beforeLive && !live.finished);
  check('and it counts against the slots again', sup.slots.used === 2, JSON.stringify(sup.slots));
  for (const r of runs) r.finish();
  await until(() => sup.slots.used === 0);
  await send('PATCH', '/api/settings', { settings: { 'conductor.slots': null } });

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n3 · put aside anyway (a pause), then answered');
  const start = runs.length;
  await send('POST', '/api/agents/agt_q/message', { text: 'and the cache' });
  await until(() => runs.length === start + 1);
  const asking = runs.at(-1)!;
  void asking.options.canUseTool?.('AskUserQuestion', input, { signal, toolUseID: 'tu_q', suggestions: [] } as never);
  await until(() => getAgent(db, 'agt_q')?.blockMode === 'held');

  // Put aside, as it would be after the hold: pausing parks it now.
  await send('POST', '/api/agents/agt_q/pause');
  await until(() => asking.finished && getAgent(db, 'agt_q')?.blockMode === 'parked');
  const open = openRequestsForAgent(db, 'agt_q');
  check('put aside, the question stays open', open.length === 1 && open[0]?.kind === 'question', JSON.stringify(open.map((r) => r.kind)));

  const before = runs.length;
  const answered = await send('POST', `/api/requests/${open[0]?.id}/decide`, { decision: { type: 'answer', answers: { 'Which database?': 'postgres' } } });
  check('answering → 200', answered.status === 200, JSON.stringify(answered.body));
  await until(() => runs.length === before + 1);
  const woke = runs.at(-1)!;
  check('it resumes its own session', woke.options.resume === 'sess_q', String(woke.options.resume));
  await until(() => woke.prompts.length > 0);
  const told = woke.prompts[0] ?? '';
  check('and is told your answer, in words', told.includes('"Which database?" → postgres'), told);
  check('not "make that exact call again"', !/Make that exact call again/.test(told) && !/approved/.test(told), told);

  // ───────────────────────────────────────────────────────────────────────────
  for (const r of runs) r.finish();
  await until(() => sup.slots.used === 0);
  console.log('\n4 · an Action decision belongs in Needs You');
  const developer = 'agt_action_developer';
  agent(developer, { sdkSessionId: 'sess_action_developer', role: 'developer' });
  const group = addActionGroup(db, projectId, 'Maps');
  const map = addActionItem(db, group.id, { name: 'Decide map coverage' });
  db.prepare('UPDATE action_items SET number = 15 WHERE id = ?').run(map.id);
  const later = addActionItem(db, group.id, { name: 'Document the map' });
  assignActions(db, developer, { itemId: later.id });

  const acts = `/api/projects/${projectId}/actions`;
  const snapshot = async () => (await send<Snapshot>('GET', '/api/snapshot')).body;
  // A real project's #15 turn (2026-12-03, event 232593), replayed in this scratch project.
  const mapQuestion = 'For #15: shall I close it as "measured, decision: keep the whole world", or still build the cut as a switch that stays off?';
  const say = (text: string) => eventLog().emit({ projectId, jobId: 'job_q', agentId: developer }, { kind: 'text', text });
  const first = runs.length;
  const assigned = await send('POST', `${acts}/assign`, { agentId: developer, itemId: map.id });
  check('the assignment tells the developer to surface the exact question in Needs You',
    assigned.status === 200 && await until(() => runs[first]?.prompts.some((p) => /Action #15/.test(p) && /exact question in Needs You/.test(p)) === true));
  say(mapQuestion);
  runs[first]!.finish(false);
  check('a chat-only decision while #15 is still Assigned gets one scoped follow-up',
    await until(() => (runs[first + 1]?.prompts.length ?? 0) > 0) &&
    runs[first + 1]!.prompts[0]!.startsWith('Review Action #15') &&
    !runs[first + 1]!.prompts[0]!.includes(`#${later.number}`) && getActionItem(db, map.id)?.status === 'assigned');
  const options = [
    { label: 'Worldwide', description: 'Keep existing coverage for every region.' },
    { label: 'Regional switch', description: 'Add a user-facing control to switch regions.' },
  ];
  const answer = runs[first + 1]!.options.canUseTool?.('AskUserQuestion', {
    questions: [{ question: mapQuestion, header: 'Coverage', options, multiSelect: false }],
  }, { signal, toolUseID: 'tu_action_map', suggestions: [] } as never) as
    Promise<{ behavior: string; updatedInput?: { answers?: Record<string, string> } }>;
  const refreshed = await snapshot();
  const pending = refreshed.pending.filter((r) => r.agentId === developer);
  check('refresh shows one Needs You decision with the project, Action #15, and exact choices',
    pending.length === 1 && pending[0]!.projectName === 'Demo' &&
    pending[0]!.questions?.[0]?.header === 'Action #15' && pending[0]!.questions[0].question === mapQuestion &&
    JSON.stringify(pending[0]!.questions[0].options) === JSON.stringify(options) &&
    !refreshed.alerts.some((a) => a.kind === 'action_blocked' && a.actionItemId === map.id));
  check('action_blocked cannot duplicate an open structured decision',
    callTool(developer, 'action_blocked', { number: 15, reason: mapQuestion }).isError === true);
  const decided = await send('POST', `/api/requests/${pending[0]!.requestId}/decide`, {
    decision: { type: 'answer', answers: { [mapQuestion]: 'Worldwide' } },
  });
  check('answering sends the chosen option into the developer’s waiting tool call',
    decided.status === 200 && (await answer).updatedInput?.answers?.[mapQuestion] === 'Worldwide');
  check('the structured decision clears after the answer',
    !(await snapshot()).pending.some((r) => r.agentId === developer));
  check('the developer can close #15', !callTool(developer, 'action_close', { number: 15, summary: 'Kept worldwide coverage.' }).isError);
  runs[first + 1]!.finish();
  check('closing an Action continues the remaining assignment without creating a decision',
    await until(() => runs[first + 2]?.prompts.some((p) => p.startsWith('Continue assigned Actions')) === true) &&
    getActionItem(db, later.id)?.status === 'assigned' && !(await snapshot()).pending.some((r) => r.agentId === developer));
  runs[first + 2]!.finish();
  await until(() => getAgent(db, developer)?.status === 'done');

  await send('POST', `/api/agents/${developer}/message`, { text: 'Write an informal chat reply.' });
  await until(() => runs.length === first + 4);
  say('I can also make a chart if you want one.');
  runs[first + 3]!.finish();
  const ordinary = await snapshot();
  check('an ordinary chat question with other Actions assigned produces no Needs You entry',
    await until(() => getAgent(db, developer)?.status === 'done') && runs.length === first + 4 &&
    !ordinary.pending.some((r) => r.agentId === developer) && !ordinary.alerts.some((a) => a.kind === 'action_blocked' && a.agentIds.includes(developer)));

  const reason = 'Which screenshots should the map guide show? Worldwide shows full coverage. Regional shows a local example.';
  await send('POST', `${acts}/assign`, { agentId: developer, itemId: later.id });
  await until(() => runs.length === first + 5);
  const opened = callTool(developer, 'action_next', {});
  check('action_next reminds the developer how to handle a decision', opened.content[0]!.text.includes('exact question in Needs You'));
  check('the agent can set the Action aside with its exact question',
    !callTool(developer, 'action_blocked', { number: later.number, reason }).isError);
  const blocked = (await snapshot()).alerts.filter((a) => a.kind === 'action_blocked' && a.agentIds.includes(developer));
  check('refresh shows one blocked Action with its exact reason and project',
    blocked.length === 1 && blocked[0]?.actionNumber === later.number && blocked[0].projectId === projectId && blocked[0].detail === reason);
  runs[first + 4]!.finish();
  await until(() => getAgent(db, developer)?.status === 'done');
  const dismissed = await send('POST', `/api/alerts/${encodeURIComponent(blocked[0]!.id)}/dismiss`);
  check('dismissing a blocked alert keeps the Action on hold with its reason and does not wake the agent',
    dismissed.status === 204 && getActionItem(db, later.id)?.status === 'hold' &&
    getActionItem(db, later.id)?.blockedReason === reason && runs.length === first + 5 &&
    !(await snapshot()).alerts.some((a) => a.id === blocked[0]?.id) &&
    !new Alerts(db).list().some((a) => a.id === blocked[0]?.id));
  const resumed = await send<{ item: ActionItem }>('PATCH', `${acts}/items/${later.id}`, { held: false });
  check('taking the Action off hold clears the blocked entry and reminds the agent how to ask',
    resumed.body.item.status === 'assigned' && !(await snapshot()).alerts.some((a) => a.id === blocked[0]?.id) &&
    await until(() => runs[first + 5]?.prompts.some((p) => /exact question in Needs You/.test(p)) === true));
  runs[first + 5]!.finish(false);
  await until(() => runs.length === first + 7);
  runs[first + 6]!.finish(false);
  check('a follow-up that ends without recording an outcome does not repeat or invent a decision',
    await until(() => getAgent(db, developer)?.status === 'blocked') && runs.length === first + 7 &&
    (await snapshot()).alerts.some((a) => a.kind === 'turn_unresolved' && a.agentIds.includes(developer)) &&
    !(await snapshot()).pending.some((r) => r.agentId === developer) &&
    getActionItem(db, later.id)?.status === 'assigned');

  console.log('\n5 · Codex questions from an ordinary coding turn');
  const codex = 'agt_action_codex';
  agent(codex, { sdkSessionId: 'sess_action_codex', role: 'developer', provider: 'codex' });
  const coverage = addActionItem(db, group.id, { name: 'Review map coverage' });
  let config: unknown;
  let onCodexMessage: ((message: Json) => void) | undefined;
  let codexReply: unknown;
  const originalCodexClient = codexRuntime.client;
  codexRuntime.client = async () => ({
    async call(method, params) {
      if (method === 'account/read') return { account: { type: 'chatgpt' } };
      if (method === 'thread/resume') {
        config = params?.config;
        return { thread: { id: 'sess_action_codex' } };
      }
      if (method === 'turn/start') return { turn: { id: 'turn_action_codex' } };
      if (method === 'thread/unsubscribe') return {};
      throw new Error(`Unexpected Codex method ${method}`);
    },
    watch(_threadId, onMessage) {
      onCodexMessage = onMessage;
      return () => { onCodexMessage = undefined; };
    },
    reply(_id, result) { codexReply = result; },
    rejectRequest() { throw new Error('Unexpected rejection from Codex'); },
    close() {},
  });
  try {
    await send('POST', `${acts}/assign`, { agentId: codex, itemId: coverage.id });
    check('Codex starts the assignment with structured questions enabled in Default mode',
      await until(() => !!onCodexMessage) &&
      (config as Json | undefined)?.['features.default_mode_request_user_input'] === true);
    onCodexMessage?.({
      id: 1, method: 'item/tool/requestUserInput',
      params: { questions: [{ id: 'map', question: mapQuestion, header: 'Coverage', options }] },
    });
    check('the Codex question reaches Needs You through the same request path',
      await until(() => openRequestsForAgent(db, codex).length === 1));
    const request = (await snapshot()).pending.find((r) => r.agentId === codex);
    check('the Codex question keeps its wording and identifies the Action',
      request?.questions?.[0]?.header === `Action #${coverage.number}` && request.questions[0].question === mapQuestion);
    await send('POST', `/api/requests/${request!.requestId}/decide`, {
      decision: { type: 'answer', answers: { [mapQuestion]: 'Regional switch' } },
    });
    check('the selected choice reaches the waiting Codex call and clears Needs You',
      await until(() => codexReply !== undefined) &&
      JSON.stringify(codexReply) === '{"answers":{"map":{"answers":["Regional switch"]}}}' &&
      !(await snapshot()).pending.some((r) => r.agentId === codex));
    codexReply = undefined;
    onCodexMessage?.({
      id: 2, method: 'item/commandExecution/requestApproval',
      params: { itemId: 'cmd_map', command: 'pnpm test', reason: 'Validate map coverage.' },
    });
    await until(() => openRequestsForAgent(db, codex).length === 1);
    const approval = (await snapshot()).pending.find((r) => r.agentId === codex);
    check('a real approval keeps its permission controls and originating Action and turn',
      approval?.kind === 'permission' && approval.toolName === 'Bash' &&
      approval.actionNumber === coverage.number && approval.turnId === request?.turnId);
    if (approval) {
      await send('POST', `/api/requests/${approval.requestId}/decide`, { decision: { type: 'deny', message: 'Use the existing result.' } });
      check('the real denial reaches Codex through the existing approval callback',
        await until(() => JSON.stringify(codexReply) === '{"decision":"decline"}'));
    }
    callTool(codex, 'action_close', { number: coverage.number, summary: 'Recorded the regional switch decision.' });
    onCodexMessage?.({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
    await until(() => getAgent(db, codex)?.status === 'done');
  } finally {
    codexRuntime.client = originalCodexClient;
  }

  console.log('\n6 · report a required response after the provider turn ends');
  const manual = 'agt_sign_in';
  agent(manual, { sdkSessionId: 'session_sign_in' });
  const startManual = runs.length;
  await send('POST', `/api/agents/${manual}/message`, { text: 'Deploy the staging site.' });
  await until(() => runs.length === startManual + 1);
  const step = 'Sign in to the staging console in your browser.';
  check('a manual step needs exact instructions',
    !!callTool(manual, 'turn_outcome', { status: 'waiting_for_user_action' }).isError);
  callTool(manual, 'turn_outcome', { status: 'waiting_for_user_action', detail: step });
  runs[startManual]!.finish(false);
  await until(() => getAgent(db, manual)?.status === 'blocked');
  const card = (await snapshot()).alerts.find((a) => a.kind === 'turn_manual' && a.agentIds.includes(manual));
  check('manual step without an Action identifies the originating turn',
    card?.detail === step && card.projectId === projectId && !!card.turnId && card.actionNumber === undefined);
  check('the manual step cannot be dismissed as an update',
    (await send('POST', `/api/alerts/${card!.id}/dismiss`)).status === 404);
  await send('POST', `/api/agents/${manual}/message`, { text: 'Check whether you still need my sign-in.' });
  await until(() => runs.length === startManual + 2);
  callTool(manual, 'turn_outcome', { status: 'waiting_for_user_action', detail: step });
  runs[startManual + 1]!.finish(false);
  await until(() => getAgent(db, manual)?.status === 'blocked');
  const repeated = (await snapshot()).alerts.filter((a) => a.kind === 'turn_manual' && a.agentIds.includes(manual));
  check('repeating the same step keeps one persistent card', repeated.length === 1 && repeated[0]?.id === card!.id);
  const reopened = new DatabaseSync(join(ROOT, 'conductor.db'));
  const reloaded = new Alerts(reopened).list().filter((a) => a.kind === 'turn_manual' && a.agentIds.includes(manual));
  check('a fresh database reader finds the same manual step and origin', reloaded.length === 1 &&
    reloaded[0]?.id === card!.id && reloaded[0].turnId === card!.turnId);
  reopened.close();

  const confirm = `/api/alerts/${card!.id}/complete-step`;
  const occupier = 'agt_confirm_slot';
  agent(occupier, { sdkSessionId: 'session_confirm_slot' });
  await send('PATCH', '/api/settings', { settings: { 'conductor.slots': '1' } });
  await send('POST', `/api/agents/${occupier}/message`, { text: 'Keep the slot occupied.' });
  await until(() => runs.length === startManual + 3);
  const queuedConfirmation = await send<{ delivery: string }>('POST', confirm);
  check('confirming with every slot occupied queues once and returns immediately',
    queuedConfirmation.status === 202 && queuedConfirmation.body.delivery === 'queued' &&
    (await send('POST', confirm)).status === 202 && runs.length === startManual + 3);
  const reopenedQueue = new DatabaseSync(join(ROOT, 'conductor.db'));
  check('the queued confirmation is visible after reopening the database',
    new Alerts(reopenedQueue).list().find((a) => a.id === card!.id)?.confirmationPending === true);
  reopenedQueue.close();
  runs[startManual + 2]!.finish();
  await until(() => runs.length === startManual + 4);
  check('the queued confirmation starts automatically in the originating session',
    runs[startManual + 3]?.options.resume === 'session_sign_in');
  runs[startManual + 3]!.finish(false, true);
  await until(() => new Alerts(db).list().some((a) => a.id === card!.id && !!a.confirmationError));
  const failed = (await snapshot()).alerts.find((a) => a.id === card!.id);
  check('provider refusal returns the same card to Needs You for retry',
    !!failed?.confirmationError && !failed.confirmationPending);
  await send('PATCH', '/api/settings', { settings: { 'conductor.slots': null } });

  const delivered = send('POST', confirm);
  await until(() => runs.length === startManual + 5 && runs.at(-1)!.prompts.length > 0);
  check('confirming sends the exact step into the originating session',
    runs.at(-1)!.options.resume === 'session_sign_in' && runs.at(-1)!.prompts[0]!.includes(step));
  callTool(manual, 'turn_outcome', { status: 'complete', detail: 'Staging deployment succeeded.' });
  runs[startManual + 4]!.finish(false);
  check('accepted delivery clears the step and records the deployment in Updates',
    (await delivered).status === 204 && await until(() => getAgent(db, manual)?.status === 'done') &&
    (await snapshot()).alerts.some((a) => a.kind === 'turn_complete' && a.detail === 'Staging deployment succeeded.') &&
    !(await snapshot()).alerts.some((a) => a.id === card!.id));

  const unavailableAt = runs.length;
  await send('POST', `/api/agents/${manual}/message`, { text: 'Check a second manual step.' });
  await until(() => runs.length === unavailableAt + 1);
  callTool(manual, 'turn_outcome', { status: 'waiting_for_user_action', detail: 'Verify the staging checklist.' });
  runs[unavailableAt]!.finish(false);
  await until(() => getAgent(db, manual)?.status === 'blocked');
  const orphaned = (await snapshot()).alerts.find((a) => a.kind === 'turn_manual' && a.agentIds.includes(manual))!;
  db.prepare('UPDATE agents SET sdk_session_id = NULL WHERE id = ?').run(manual);
  const unavailable = await send('POST', `/api/alerts/${orphaned.id}/complete-step`);
  check('an unavailable originating session leaves the delivery error on the alert',
    unavailable.status === 409 && (await snapshot()).alerts.some((a) =>
      a.id === orphaned.id && a.confirmationError?.includes('unavailable')));
  check('after failed delivery the user can dismiss without sending a confirmation',
    (await send('POST', `/api/alerts/${orphaned.id}/dismiss`)).status === 204 &&
    !(await snapshot()).alerts.some((a) => a.id === orphaned.id) && runs.length === unavailableAt + 1 &&
    getAgent(db, manual)?.status === 'blocked');

  const questioner = 'agt_turn_question';
  agent(questioner, { sdkSessionId: 'session_turn_question' });
  const startQuestion = runs.length;
  await send('POST', `/api/agents/${questioner}/message`, { text: 'Prepare the map.' });
  await until(() => runs.length === startQuestion + 1);
  check('a reported approval cannot create a permission grant',
    !!callTool(questioner, 'turn_outcome', { status: 'waiting_for_approval', detail: 'Run the deploy.' }).isError);
  callTool(questioner, 'turn_outcome', { status: 'waiting_for_answer', questions: [{ question: mapQuestion, options }] });
  runs[startQuestion]!.finish(false);
  await until(() => getAgent(db, questioner)?.status === 'blocked');
  const finalQuestion = (await snapshot()).pending.find((r) => r.agentId === questioner);
  check('a final question uses the normal Answer card and carries turn identity',
    finalQuestion?.kind === 'question' && !!finalQuestion.turnId && finalQuestion.actionNumber === undefined);
  const finalAnswer = send('POST', `/api/requests/${finalQuestion!.requestId}/decide`, {
    decision: { type: 'answer', answers: { [mapQuestion]: 'Worldwide' } },
  });
  await until(() => runs.length === startQuestion + 2 && runs.at(-1)!.prompts.length > 0);
  check('a final answer resumes only the originating agent',
    runs.at(-1)!.options.resume === 'session_turn_question' && runs.at(-1)!.prompts[0]!.includes('Worldwide'));
  runs.at(-1)!.finish();
  check('the final question clears after the provider accepts the response', (await finalAnswer).status === 200 &&
    !(await snapshot()).pending.some((r) => r.requestId === finalQuestion!.requestId));

  console.log('\n7 · dependencies, split owners, and resuming a stalled Action');
  const ownerA = 'agt_queue_a';
  const ownerB = 'agt_queue_b';
  agent(ownerA, { role: 'developer' });
  agent(ownerB, { role: 'developer', name: 'ChatGPT developer' });
  const queue = addActionGroup(db, projectId, 'Build assignments');
  const buildParts = [1, 2, 3].map((n) => addActionItem(db, queue.id, { name: `Build part ${n}` }));
  const deploy = addActionItem(db, queue.id, {
    name: 'When done, merge, commit, push and deploy',
    dependencies: buildParts.map((i) => i.number),
  });
  assignActions(db, ownerA, { groupId: queue.id });
  const assignedB = await send<{ told: string }>('POST', `${acts}/assign`, { agentId: ownerB, itemId: deploy.id });
  const deployStart = `${acts}/items/${deploy.id}/start`;
  const deployItem = () => getActionItem(db, deploy.id)!;
  const readyAlerts = async () => (await snapshot()).alerts.filter((a) => a.kind === 'action_ready' && a.agentIds.includes(ownerB));
  check('a dependent assigned to another owner waits and cannot be started or claimed early',
    assignedB.status === 200 && assignedB.body.told === 'not told' &&
    JSON.stringify(deployItem().waitingOn) === JSON.stringify(buildParts.map((i) => i.number)) &&
    (await send('POST', deployStart)).status === 409 && (await readyAlerts()).length === 0 &&
    /Waiting on/.test(callTool(ownerB, 'action_next', {}).content[0]!.text) &&
    callTool(ownerB, 'action_close', { number: deploy.number, summary: 'Premature.' }).isError === true);
  check('a cycle or an unknown prerequisite is rejected',
    (await send('PATCH', `${acts}/items/${buildParts[0]!.id}`, { dependencies: [deploy.number] })).status === 400 &&
    (await send('PATCH', `${acts}/items/${deploy.id}`, { dependencies: [99999] })).status === 400);
  check('the group dependency mode waits on all the other items',
    (await send('PATCH', `${acts}/items/${deploy.id}`, { dependencies: 'group' })).status === 200 &&
    deployItem().dependencies === 'group' && deployItem().waitingOn?.length === 3);
  for (const part of buildParts) {
    check(`agent A claims and closes its own #${part.number}`,
      callTool(ownerA, 'action_next', {}).content[0]!.text.includes(`#${part.number} ${part.name}`) &&
      !callTool(ownerA, 'action_close', { number: part.number, summary: 'Built.' }).isError);
  }
  check('A cannot take B’s item and B gets one durable Start offer after the last prerequisite closes',
    /Nothing left/.test(callTool(ownerA, 'action_next', {}).content[0]!.text) &&
    deployItem().agentId === ownerB && deployItem().waitingOn?.length === 0 &&
    (await readyAlerts()).length === 1 && (await readyAlerts())[0]?.actionItemId === deploy.id);
  const beforeStart = runs.length;
  check('one click starts the exact ready Action in a new session when the owner has no previous session',
    (await send('POST', deployStart)).status === 200 &&
    await until(() => runs[beforeStart]?.prompts[0]?.startsWith(`Start Action #${deploy.number}\n`) === true) &&
    deployItem().status === 'active' && (await readyAlerts()).length === 0);
  check('a second start while running is refused', (await send('POST', deployStart)).status === 409);
  eventLog().emit({ projectId, jobId: 'job_q', agentId: ownerB }, { kind: 'text', text: 'Prepared a deploy plan.' });
  await sup.terminateAgent(ownerB);
  const stopped = await snapshot();
  check('ending the session mid-task leaves a timestamped Stalled entry and no Blocked entry',
    deployItem().status === 'active' &&
    stopped.alerts.some((a) => a.kind === 'action_stalled' && a.actionItemId === deploy.id && !!a.since) &&
    !stopped.alerts.some((a) => a.kind === 'action_blocked' && a.actionItemId === deploy.id));
  const beforeResume = runs.length;
  const session = getAgent(db, ownerB)?.sdkSessionId;
  check('Resume continues the owner’s session with its last progress',
    (await send('POST', deployStart)).status === 200 &&
    await until(() => runs[beforeResume]?.prompts[0]?.includes('Prepared a deploy plan.') === true) &&
    runs[beforeResume]!.options.resume === session);
  check('action_blocked is distinct from a stalled run and keeps the agent’s reason',
    !callTool(ownerB, 'action_blocked', { number: deploy.number, reason: 'Which deployment window should we use?' }).isError &&
    (await snapshot()).alerts.some((a) => a.kind === 'action_blocked' && a.actionItemId === deploy.id && a.detail === 'Which deployment window should we use?'));
  runs[beforeResume]!.finish();
  await until(() => sup.slots.used === 0);

  const recovery = addActionGroup(db, projectId, 'Recovery');
  const spare = addActionItem(db, recovery.id, { name: 'Keep a slot occupied' });
  const queued = addActionItem(db, recovery.id, { name: 'Check the owner before starting' });
  assignActions(db, ownerA, { itemId: spare.id });
  assignActions(db, ownerB, { itemId: queued.id });
  await send('PATCH', '/api/settings', { settings: { 'conductor.slots': '1' } });
  const occupied = runs.length;
  await send('POST', `${acts}/items/${spare.id}/start`);
  await until(() => runs.length === occupied + 1);
  check('a Start request waits for a slot without claiming the item',
    (await send('POST', `${acts}/items/${queued.id}/start`)).status === 200 &&
    getAgent(db, ownerB)?.status === 'queued' && getActionItem(db, queued.id)?.status === 'assigned');
  const reassigned = await send('POST', `${acts}/assign`, { agentId: ownerA, itemId: queued.id });
  callTool(ownerA, 'action_close', { number: spare.number, summary: 'Done.' });
  runs[occupied]!.finish();
  // The reassignment may prompt A to check its next Action. B's queued Start must not run.
  await until(() => getAgent(db, ownerB)?.status === 'done' || runs.length > occupied + 1);
  runs[occupied + 1]?.finish();
  check('a queued Start is revalidated after reassignment before it can launch the old owner',
    reassigned.status === 200 && await until(() => getAgent(db, ownerB)?.status === 'done') &&
    getActionItem(db, queued.id)?.agentId === ownerA && !runs.slice(occupied + 1).some((r) => r.options.resume === session));
  for (const r of runs) r.finish();
  await until(() => sup.slots.used === 0);
  await send('PATCH', '/api/settings', { settings: { 'conductor.slots': null } });

  callTool(ownerA, 'action_next', {});
  const reassignedStall = await send('POST', `${acts}/assign`, { agentId: ownerB, itemId: queued.id });
  check('a stalled Action can be reassigned directly',
    reassignedStall.status === 200 && getActionItem(db, queued.id)?.agentId === ownerB &&
    !(await snapshot()).alerts.some((a) => a.kind === 'action_stalled' && a.actionItemId === queued.id));
  const heldAction = await send<{ item: ActionItem }>('PATCH', `${acts}/items/${queued.id}`, { held: true });
  check('Put on hold leaves a plain Hold without inventing a block reason',
    heldAction.status === 200 && heldAction.body.item.status === 'hold' && !heldAction.body.item.blockedReason);
  for (const r of runs) r.finish();
  await until(() => sup.slots.used === 0);

  const bulkGroup = addActionGroup(db, projectId, 'Bulk assignment');
  const bulkFirst = addActionItem(db, bulkGroup.id, { name: 'First matching item' });
  const bulkSecond = addActionItem(db, bulkGroup.id, { name: 'Second matching item' });
  const bulkOther = addActionItem(db, bulkGroup.id, { name: 'Other status' });
  await send('PATCH', `${acts}/items/${bulkOther.id}`, { held: true });
  const refusedBulk = await send('POST', `${acts}/assign`, { agentId: ownerA, itemIds: [bulkFirst.id, bulkOther.id] });
  check('bulk assignment rolls back if any selected item cannot be assigned',
    refusedBulk.status === 409 && getActionItem(db, bulkFirst.id)?.status === 'new');
  const bulkStart = runs.length;
  const assignedBulk = await send('POST', `${acts}/assign`, { agentId: ownerA, itemIds: [bulkFirst.id, bulkSecond.id] });
  check('bulk assignment changes only the named items and leaves the default owner alone',
    assignedBulk.status === 200 && [bulkFirst, bulkSecond].every((item) => getActionItem(db, item.id)?.agentId === ownerA) &&
    !getActionItem(db, bulkOther.id)?.agentId &&
    !(await snapshot()).projects.find((p) => p.id === projectId)?.actions?.find((g) => g.id === bulkGroup.id)?.agentId);
  check('the owner gets one message naming the assigned items',
    await until(() => runs[bulkStart]?.prompts.some((p) => p.includes(`#${bulkFirst.number}, #${bulkSecond.number}`)) === true) &&
    runs.length === bulkStart + 1);
  runs[bulkStart]?.finish();
  await until(() => sup.slots.used === 0);

  console.log('\n7b · setting one Action aside lets independent work continue');
  // The earlier Needs You fixture gave its Action #15 directly.
  db.prepare('UPDATE action_numbers SET last = (SELECT MAX(number) FROM action_items WHERE project_id = ?) WHERE project_id = ?')
    .run(projectId, projectId);
  const followUpAgent = 'agt_follow_up';
  insertJob(db, { id: 'job_follow_up', projectId, prompt: 'Finish the glossary', isolation: 'in_place', worktreePath: ROOT, branch: 'main', status: 'done', budgetUsd: null });
  agent(followUpAgent, { jobId: 'job_follow_up', sdkSessionId: 'sess_follow_up', role: 'developer' });
  const followUpGroup = addActionGroup(db, projectId, 'Continue ready Actions');
  const paused = addActionItem(db, followUpGroup.id, { name: 'Decide the rollout window' });
  const dependent = addActionItem(db, followUpGroup.id, { name: 'Start the rollout', dependencies: [paused.number] });
  const independent = addActionItem(db, followUpGroup.id, { name: 'Update the glossary' });
  const activeNext = addActionItem(db, followUpGroup.id, { name: 'Review the glossary' });
  const assignedNext = addActionItem(db, followUpGroup.id, { name: 'Publish the glossary' });
  const followUpStart = runs.length;
  await send('POST', `${acts}/assign`, { agentId: followUpAgent, groupId: followUpGroup.id });
  await until(() => runs.length === followUpStart + 1);
  callTool(followUpAgent, 'action_next', {});
  const setAside = callTool(followUpAgent, 'action_blocked', { number: paused.number, reason: 'Which rollout window should we use?' });
  check('the first Action is put aside with its decision', !setAside.isError && getActionItem(db, paused.id)?.status === 'hold');
  runs[followUpStart]!.finish(false);
  check('the agent resumes its existing session for the next ready Action without a user message',
    await until(() => runs[followUpStart + 1]?.prompts.some((p) => p.includes('Call action_next for the next ready Action')) === true) &&
    runs[followUpStart + 1]?.options.resume === 'sess_follow_up');
  callTool(followUpAgent, 'action_next', {});
  check('the independent Action starts while the dependent Action and user decision still wait',
    getActionItem(db, independent.id)?.status === 'active' && getActionItem(db, dependent.id)?.status === 'assigned' &&
    (await snapshot()).alerts.some((a) => a.kind === 'action_blocked' && a.actionItemId === paused.id));
  callTool(followUpAgent, 'action_close', { number: independent.number, summary: 'Updated the glossary.' });
  callTool(followUpAgent, 'action_next', {});
  runs[followUpStart + 1]!.finish(false);
  check('closing one Action automatically resumes another already active in the same session',
    await until(() => runs[followUpStart + 2]?.prompts.some((p) => p.startsWith('Continue assigned Actions')) === true) &&
    runs[followUpStart + 2]?.options.resume === 'sess_follow_up' && getActionItem(db, activeNext.id)?.status === 'active' &&
    getJob(db, 'job_follow_up')?.status === 'working');
  callTool(followUpAgent, 'action_close', { number: activeNext.number, summary: 'Reviewed the glossary.' });
  runs[followUpStart + 2]!.finish(false);
  check('closing an Action also starts a continuation when only assigned work is ready',
    await until(() => runs[followUpStart + 3]?.prompts.some((p) => p.startsWith('Continue assigned Actions')) === true));
  callTool(followUpAgent, 'action_next', {});
  callTool(followUpAgent, 'action_close', { number: assignedNext.number, summary: 'Published the glossary.' });
  runs[followUpStart + 3]!.finish(false);
  check('there is no further automatic turn when the only remaining work depends on the held Action',
    await until(() => getAgent(db, followUpAgent)?.status === 'done' && !sup.isBusy(followUpAgent)) && runs.length === followUpStart + 4);

  console.log('\n8 · the same adaptive pipeline on Claude and Codex');
  await send('PATCH', '/api/settings', { settings: { 'conductor.slots': '1' } });
  type PipelineTurn = {
    prompt: string;
    model: unknown;
    cwd: unknown;
    readOnly: boolean;
    persona: unknown;
    resumedSession: unknown;
    helperToolsEnabled: boolean;
    say(text: string): void;
    finish(status?: 'failed' | 'interrupted'): void;
    ask(): void;
    answer(): Promise<boolean>;
  };
  const ownerQuestion = 'Should the map keep worldwide coverage?';
  const workerRoles = ['developer', 'validator', 'reviewer'];
  const rolePrompt = (role: string) => `Run the ${role} step for the map legend.`;
  let configuredPersonas: string | null = null;
  for (const role of workerRoles) {
    configuredPersonas = withPersona(configuredPersonas, {
      ...BUILT_IN_PERSONAS.find((p) => p.id === role)!, systemPrompt: rolePrompt(role),
    });
  }
  await send('PATCH', '/api/settings', { settings: { [PERSONAS_KEY]: configuredPersonas } });
  const codexTurns = new Map<string, PipelineTurn>();
  let threadCount = 0;
  let turnCount = 0;
  codexRuntime.client = async () => {
    let id = '';
    let agentId = '';
    let config: Json = {};
    let helperToolsEnabled = false;
    let notify: ((message: Json) => void) | undefined;
    let answer: unknown;
    return {
      async call(method, params = {}) {
        if (method === 'account/read') return { account: { type: 'chatgpt' } };
        if (method === 'model/list') return { data: ['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.3-astra'].map((model) => ({ model })) };
        if (method === 'thread/start' || method === 'thread/resume') {
          config = params;
          const { conductor } = (params.config as { mcp_servers: { conductor: { url: string; enabled: boolean } } }).mcp_servers;
          agentId = conductor.url.split('/').at(-1)!;
          helperToolsEnabled = conductor.enabled;
          id = typeof params.threadId === 'string' ? params.threadId : `pipeline-thread-${++threadCount}`;
          return { thread: { id } };
        }
        if (method === 'turn/start') {
          const turnId = `pipeline-turn-${++turnCount}`;
          codexTurns.set(agentId, {
            prompt: (params.input as { text: string }[])[0]!.text,
            model: params.model,
            cwd: config.cwd,
            readOnly: (params.sandboxPolicy as { type?: string }).type === 'readOnly',
            persona: config.developerInstructions,
            resumedSession: config.threadId,
            helperToolsEnabled,
            say: (text) => notify?.({ method: 'item/completed', params: { turnId, item: { id: `${turnId}-text`, type: 'agentMessage', text } } }),
            finish(status) {
              if (!status) callTool(agentId, 'turn_outcome', { status: 'complete' });
              notify?.({ method: 'turn/completed', params: { turn: { id: turnId, status: status ?? 'completed' } } });
            },
            ask: () => notify?.({
              id: 42, method: 'item/tool/requestUserInput',
              params: { turnId, questions: [{ id: 'coverage', question: ownerQuestion, header: 'Coverage', options }] },
            }),
            answer: () => until(() => JSON.stringify(answer) === '{"answers":{"coverage":{"answers":["Worldwide"]}}}'),
          });
          return { turn: { id: turnId } };
        }
        if (method === 'thread/unsubscribe' || method === 'turn/interrupt') return {};
        throw new Error(`Unexpected Codex method ${method}`);
      },
      watch(_id, receive) {
        notify = receive;
        return () => { notify = undefined; };
      },
      reply(_id, result) { answer = result; },
      rejectRequest() { throw new Error('Unexpected rejection from Codex'); },
      close() {},
    };
  };
  try {
    await send('GET', '/api/models?provider=codex&fresh=1');
    for (const provider of ['claude', 'codex'] as const) {
      const codex = provider === 'codex';
      const leadModel = codex ? 'gpt-6.2-astra' : 'claude-opus-5';
      const workerModel = codex ? 'gpt-6.2-sol' : 'claude-sonnet-5';
      const objective = 'Build a map legend. Acceptance: worldwide coverage and passing legend tests.';
      const launched = await send<{ job: { id: string; worktreePath: string }; agents: { id: string }[]; detail?: string }>('POST', '/api/jobs', {
        projectId, prompt: objective, isolation: 'worktree',
        agents: [{
          role: 'lead', persona: 'architect', provider, model: leadModel, helpers: 9, autonomy: DEFAULT_AUTONOMY,
          helperRoles: workerRoles.map((id) => ({
            id,
            model: id === 'reviewer' ? leadModel : workerModel,
            autonomy: id === 'reviewer' ? {
              ...DEFAULT_AUTONOMY, mode: 'plan', disallowedTools: codex ? [] : WRITE_TOOLS,
            } : DEFAULT_AUTONOMY,
            systemPrompt: rolePrompt(id),
          })),
        }],
      });
      check(`${provider}: the named-role launch is accepted`, launched.status === 201, launched.body.detail);
      const lead = launched.body.agents[0]!.id;
      const job = launched.body.job;
      const claudeTurns = new Map<FakeRun, PipelineTurn>();
      const current = (id: string): PipelineTurn | undefined => {
        if (codex) return codexTurns.get(id);
        const run = runs.findLast((r) => {
          const server = r.options.mcpServers?.['conductor'];
          return server?.type === 'http' && server.url.endsWith(`/${id}`) && !!r.prompts.length;
        });
        if (!run) return undefined;
        const found = claudeTurns.get(run);
        if (found) return found;
        let asked: Promise<{ updatedInput?: { answers?: Record<string, string> } }> | undefined;
        const driver: PipelineTurn = {
          prompt: run.prompts[0]!,
          model: run.options.model,
          cwd: run.options.cwd,
          readOnly: WRITE_TOOLS.every((tool) => run.options.disallowedTools?.includes(tool)),
          persona: (run.options.systemPrompt as { append?: string })?.append,
          resumedSession: run.options.resume,
          helperToolsEnabled: run.options.allowedTools?.includes('mcp__conductor__start_helper') === true,
          say: (text) => eventLog().emit({ projectId, jobId: job.id, agentId: id }, { kind: 'text', text }),
          finish: (status) => run.finish(!status, !!status),
          ask() {
            asked = run.options.canUseTool?.('AskUserQuestion', {
              questions: [{ question: ownerQuestion, header: 'Coverage', options }],
            }, { signal, toolUseID: 'tu_adaptive_question', suggestions: [] } as never) as typeof asked;
          },
          answer: async () => (await asked)?.updatedInput?.answers?.[ownerQuestion] === 'Worldwide',
        };
        claudeTurns.set(run, driver);
        return driver;
      };
      const next = async (id: string, previous?: PipelineTurn): Promise<PipelineTurn> => {
        if (!await until(() => !!current(id) && current(id) !== previous)) throw new Error(`No new ${provider} turn for ${id}`);
        return current(id)!;
      };
      const mcp = (method: string, params: Json = {}) =>
        send<{ result: { tools?: { name: string; inputSchema: { properties: { role: { enum: string[] } } } }[]; content?: { text: string }[]; isError?: boolean } }>(
          'POST', `/mcp/agents/${lead}`, { jsonrpc: '2.0', id: 1, method, params },
        );
      let head = await next(lead);
      const setupPath = `/api/agents/${lead}/helper-setup`;
      const initialSetup = await send<HelperSetup>('GET', setupPath);
      check(`${provider}: the setup editor reads the launched roles`, initialSetup.status === 200 &&
        initialSetup.body.helperRoles.map((role) => role.id).join() === workerRoles.join());
      check(`${provider}: the orchestrator cannot be reconfigured during an active turn`,
        (await send('PUT', setupPath, { ...initialSetup.body, helpers: 10 })).status === 409);
      const tools = (await mcp('tools/list')).body.result.tools;
      const schema = tools?.find((t) => t.name === 'start_helper');
      check(`${provider}: the scoped release operations are discoverable through the provider's Conductor endpoint`,
        tools?.filter((tool) => tool.name.startsWith('command_')).length === 5);
      const dispatch = (role: string, task: string) => mcp('tools/call', { name: 'start_helper', arguments: { role, task, name: 'legend' } });
      const helpersNow = async () => (await mcp('tools/call', { name: 'list_helpers' })).body.result.content?.[0]?.text ?? '';
      check(`${provider}: the lead uses its model and sees the objective and ordered role list`,
        head.model === leadModel && head.prompt.includes(objective) && head.helperToolsEnabled &&
        schema?.inputSchema.properties.role.enum.join() === workerRoles.join());
      const instructions = String(head.persona);
      check(`${provider}: first-turn engine instructions direct the lead to delegate and review through completion`,
        instructions.startsWith('You orchestrate this lead pipeline.') && instructions.includes('Conductor’s `start_helper` with `role: developer`') &&
        instructions.includes('the plan and acceptance criteria') && instructions.includes('(`validator`, `reviewer`) in the listed order') &&
        instructions.includes('Report the job as complete only after the required steps return results') && !instructions.includes('You are a software architect.'));
      check(`${provider}: unlisted roles are refused`, !!(await dispatch('auditor', 'Approve the legend.')).body.result.isError);
      head.ask();
      await until(() => openRequestsForAgent(db, lead).length === 1);
      const decision = (await snapshot()).pending.filter((r) => r.agentId === lead);
      check(`${provider}: exactly one owner decision is pending`, decision.length === 1 && decision[0]?.kind === 'question');
      await send('POST', `/api/requests/${decision[0]!.requestId}/decide`, {
        decision: { type: 'answer', answers: { [ownerQuestion]: 'Worldwide' } },
      });
      check(`${provider}: the answer returns to the same lead and clears the card`,
        await head.answer() && !(await snapshot()).pending.some((r) => r.agentId === lead));

      const steps = [
        { role: 'developer', task: 'Plan: preserve worldwide coverage and add legend.ts. Acceptance: legend test passes.', result: 'Added legend.ts, initial diff 1.' },
        { role: 'validator', task: 'Validate diff 1 in legend.ts. Run pnpm test legend.', result: 'pnpm test legend fails: empty label in the polar region.', status: 'failed' as const },
        { role: 'developer', task: 'Fix legend.ts: pnpm test legend fails with an empty polar label. Keep worldwide coverage.', result: 'Diff 2 adds the missing polar label.' },
        { role: 'validator', task: 'Check diff 2. Re-run pnpm test legend, including the polar label regression.', result: 'pnpm test legend passes on diff 2.' },
        { role: 'reviewer', task: 'Review validated diff 2 in legend.ts. pnpm test legend passed. Check worldwide coverage.', result: 'Reviewed diff 2. No outstanding issues.' },
      ];
      for (const step of steps) {
        const started = await dispatch(step.role, step.task);
        if (started.body.result.isError) throw new Error(`Could not start ${provider} ${step.role}`);
        const helper = helpersOf(db, lead).at(-1)!;
        head.finish();
        const worker = await next(helper.id);
        check(`${provider}: ${helper.role} gets its model, permissions, persona, worktree and self-contained brief`,
          worker.model === (step.role === 'reviewer' ? leadModel : workerModel) && worker.cwd === job.worktreePath &&
          worker.readOnly === (step.role === 'reviewer') && String(worker.persona).includes(rolePrompt(step.role)) &&
          worker.prompt.includes(objective) && worker.prompt.includes(step.task));
        worker.say(step.result);
        worker.finish(codex && step.status ? 'interrupted' : step.status);
        head = await next(lead, head);
        check(`${provider}: the lead receives ${helper.role}'s outcome before choosing another step`,
          head.prompt.includes(step.result) && (!step.status || head.prompt.includes('failed, so it may not have finished')));
      }
      head.finish();
      check(`${provider}: the lead completes after review`, await until(() => getAgent(db, lead)?.status === 'done' && !supervisor().isBusy(lead)));
      const previousSession = getAgent(db, lead)?.sdkSessionId;
      const helperRoles = [
        initialSetup.body.helperRoles.find((role) => role.id === 'reviewer')!,
        { ...initialSetup.body.helperRoles.find((role) => role.id === 'developer')!, model: leadModel, brief: 'Update the legend for the next release.' },
      ];
      const previousHelpers = helpersOf(db, lead);
      const revised = await send<HelperSetup>('PUT', setupPath, { helpers: 8, helperModel: null, helperRoles });
      const saved = await send<HelperSetup>('GET', setupPath);
      check(`${provider}: saving persists the helper limit, role order, model and brief`, revised.status === 200 &&
        saved.body.helpers === 8 && saved.body.helperRoles.map((role) => role.id).join() === 'reviewer,developer' &&
        saved.body.helperRoles[1]?.model === leadModel && saved.body.helperRoles[1]?.brief === helperRoles[1]?.brief);
      check(`${provider}: existing helpers keep their models when the role changes`, previousHelpers.length === steps.length &&
        previousHelpers.every((helper) => getAgent(db, helper.id)?.model === helper.model));

      await send('POST', `/api/agents/${lead}/message`, { text: 'Update the legend for the next release.' });
      head = await next(lead, head);
      const updatedSchema = (await mcp('tools/list')).body.result.tools?.find((t) => t.name === 'start_helper');
      check(`${provider}: the resumed lead sees the new order in its instructions and helper tool`,
        head.helperToolsEnabled && String(head.persona).includes(`reviewer (on ${leadModel}, reads only), developer (on ${leadModel})`) &&
        !String(head.persona).includes('validator') && updatedSchema?.inputSchema.properties.role.enum.join() === 'reviewer,developer');
      check(`${provider}: the reconfigured lead resumes its existing conversation and worktree`,
        !!previousSession && head.resumedSession === previousSession && head.cwd === job.worktreePath);
      check(`${provider}: a removed role cannot be started`, !!(await dispatch('validator', 'Validate the release.')).body.result.isError);
      const starter = await dispatch('developer', 'Update the release.');
      if (starter.body.result.isError) throw new Error(`Could not start reconfigured ${provider} developer`);
      const helper = helpersOf(db, lead).at(-1)!;
      const queued = await helpersNow();
      check(`${provider}: helper inspection reports a full fleet pool separately from the queued helper`,
        queued.includes('Fleet slots now: 1 of 1 in use across all jobs (0 free).') &&
        queued.includes(`${helper.role}: queued`) && queued.includes('Queued status alone does not identify why'));
      head.finish();
      const worker = await next(helper.id);
      check(`${provider}: a new helper uses the model and brief from the edited setup`,
        worker.model === leadModel && worker.prompt.includes(helperRoles[1]!.brief!));
      worker.say('The release legend is updated.');
      worker.finish();
      (await next(lead, head)).finish();
      await until(() => !supervisor().isBusy(lead));

      const standalone = await send<{ agents: { id: string }[] }>('POST', '/api/jobs', {
        projectId, prompt: 'Design a better map legend.', isolation: 'worktree',
        agents: [{ role: 'architect', persona: 'architect', provider, model: leadModel, autonomy: DEFAULT_AUTONOMY }],
      });
      const architect = await next(standalone.body.agents[0]!.id);
      check(`${provider}: a standalone architect still receives its design instructions`,
        String(architect.persona).startsWith(`${COMMAND_SAFETY}\n\nCommand guidance within those rules: ${DEFAULT_COMMAND_GUIDANCE}\n\nYou are a software architect.`) &&
        !String(architect.persona).includes('`start_helper`'));
      check(`${provider}: the slot count includes an agent working in a different job`,
        (await helpersNow()).includes('Fleet slots now: 1 of 1 in use across all jobs (0 free).'));
      architect.finish();
      await until(() => !supervisor().isBusy(standalone.body.agents[0]!.id));
      check(`${provider}: inspecting again reports the freed fleet slot`,
        (await helpersNow()).includes('Fleet slots now: 0 of 1 in use across all jobs (1 free).'));

      const fast = await send<{ agents: { id: string }[] }>('POST', '/api/jobs', {
        projectId, prompt: 'Run a targeted legend test.', isolation: 'worktree',
        agents: [{ role: 'developer', provider, model: workerModel, autonomy: DEFAULT_AUTONOMY }],
      });
      if (fast.status !== 201) throw new Error(`Fast fixture refused for ${provider}: ${JSON.stringify(fast.body)}`);
      const fastId = fast.body.agents[0]!.id;
      const fastTurn = await next(fastId);
      const fastTools = await send<{ result: { tools: { name: string }[] } }>('POST', `/mcp/agents/${fastId}`, {
        jsonrpc: '2.0', id: 1, method: 'tools/list',
      });
      check(`${provider}: Fast uses the worker model without helper tools`, fastTurn.model === workerModel &&
        !fastTools.body.result.tools.some(({ name }) => name === 'start_helper' || name === 'list_helpers'));
      fastTurn.finish();
      await until(() => !supervisor().isBusy(fastId));

      const parallelModel = codex ? 'gpt-6.3-astra' : 'claude-opus-5-5';
      const parallel = await send<{ agents: { id: string }[]; job: { worktreePath: string } }>('POST', '/api/jobs', {
        projectId, prompt: 'Develop the legend and independent API tests.', isolation: 'worktree',
        agents: [{ role: 'developer', provider, model: parallelModel, helpers: 3,
          brief: 'Run shared checks once at the integration level instead of asking each helper to repeat full CI.',
          ...(codex ? { helperModel: workerModel } : {}), autonomy: { ...DEFAULT_AUTONOMY, effort: 'high' } }],
      });
      if (parallel.status !== 201) throw new Error(`Parallel fixture refused for ${provider}: ${JSON.stringify(parallel.body)}`);
      const parallelId = parallel.body.agents[0]!.id;
      const parallelTurn = await next(parallelId);
      const setup = await send<HelperSetup>('GET', `/api/agents/${parallelId}/helper-setup`);
      check(`${provider}: Parallel lead receives three plain helpers, disjoint scopes and one integration pass`,
        parallelTurn.model === parallelModel && parallelTurn.helperToolsEnabled && setup.body.helpers === 3 &&
        setup.body.helperRoles.length === 0 && parallelTurn.prompt.includes('without touching the same files') &&
        parallelTurn.prompt.includes('Run shared checks once at the integration level'));
      const workerStart = await send<{ result: { isError?: boolean } }>('POST', `/mcp/agents/${parallelId}`, {
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'start_helper', arguments: { task: 'Own only api.test.ts and run its targeted tests.', name: 'api' } },
      });
      if (workerStart.body.result.isError) throw new Error(`Parallel fixture could not start a worker for ${provider}`);
      parallelTurn.finish();
      const parallelWorker = await next(helpersOf(db, parallelId).at(-1)!.id);
      check(`${provider}: Parallel runs the worker on its intended model in the lead worktree`,
        parallelWorker.model === (codex ? workerModel : parallelModel) && parallelWorker.cwd === parallel.body.job.worktreePath);
      parallelWorker.finish();
      (await next(parallelId, parallelTurn)).finish();
      await until(() => !supervisor().isBusy(parallelId));
    }
  } finally {
    codexRuntime.client = originalCodexClient;
  }

  console.log('\nMoving Actions between groups');
  const backlog = addActionGroup(db, projectId, 'Move source');
  const destination = addActionGroup(db, projectId, 'Move destination');
  const existing = addActionItem(db, destination.id, { name: 'Already in destination' });
  const movable = addActionItem(db, backlog.id, { name: 'Move me', description: 'Keep my details', priority: 2, dependencies: [existing.number] });
  const move = (item: ActionItem, groupId: string) =>
    send<{ item: ActionItem }>('POST', `${acts}/items/${item.id}/move`, { groupId });
  const moved = await move(movable, destination.id);
  const groupAfter = (await snapshot()).projects.find((p) => p.id === projectId)?.actions;
  check('moving an unassigned Action keeps its details and appends it to the destination',
    moved.status === 200 && moved.body.item.id === movable.id && moved.body.item.number === movable.number &&
    moved.body.item.description === movable.description && moved.body.item.priority === 2 &&
    moved.body.item.waitingOn?.join() === String(existing.number) &&
    groupAfter?.find((g) => g.id === destination.id)?.items.map((i) => i.id).join() === [existing.id, movable.id].join() &&
    groupAfter?.find((g) => g.id === backlog.id)?.items.length === 0);
  const groupWait = addActionItem(db, backlog.id, { name: 'After the whole source group', dependencies: 'group' });
  const follower = addActionItem(db, destination.id, { name: 'After the group waiter', dependencies: [groupWait.number] });
  check('moving a group dependency rejects a cycle without modifying either group',
    (await move(groupWait, destination.id)).status === 400 &&
    getActionItem(db, groupWait.id)?.groupId === backlog.id && getActionItem(db, follower.id)?.groupId === destination.id);
  const claimed = addActionItem(db, backlog.id, { name: 'Claimed' });
  const moveOwner = 'agt_move_owner';
  agent(moveOwner);
  assignActions(db, moveOwner, { itemId: claimed.id });
  check('assigned Actions cannot be moved', (await move(claimed, destination.id)).status === 409);
  callTool(moveOwner, 'action_next', {});
  check('active Actions cannot be moved',
    getActionItem(db, claimed.id)?.status === 'active' && (await move(claimed, destination.id)).status === 409);
  callTool(moveOwner, 'action_close', { number: claimed.number, summary: 'Finished the work.' });
  const archived = await move(claimed, destination.id);
  check('closed Actions can be moved and retain their attribution and summary',
    archived.status === 200 && archived.body.item.status === 'closed' && archived.body.item.agentId === moveOwner &&
    archived.body.item.closeSummary === 'Finished the work.');
  await send('PATCH', `${acts}/groups/${destination.id}`, { held: true });
  assignActions(db, ownerB, { groupId: destination.id });
  const toAssign = addActionItem(db, backlog.id, { name: 'Move to an assigned group' });
  const inherited = await move(toAssign, destination.id);
  check('an eligible Action moved into an assigned group picks up its destination agent',
    inherited.status === 200 && inherited.body.item.status === 'assigned' && inherited.body.item.agentId === ownerB);

  await app.close();
  rmSync(ROOT, { recursive: true, force: true });
  console.log(
    failures === 0
      ? `\nAmendment 131 answer: PASS — ${checks} checks: a question is held until answered, taking no slot, one answered after it was put aside comes back to the agent as your answer, Action decisions reach Needs You, and Actions start and resume in dependency order.\n`
      : `\nAmendment 131 answer: FAIL — ${failures} of ${checks} check(s) failed.\n`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('verify crashed', err);
  rmSync(ROOT, { recursive: true, force: true });
  process.exit(1);
});
