import { environmentService } from './environment.js';
import { addProjectDir, removeProjectDir, setAgentName } from './store.js';
import type { DeployEligibility, EnvironmentGrant } from '@conductor/shared';
import { mock } from 'node:test';
import { intent, workflowRoute, workflowSSH } from './workflow.js';
import { createHash, randomBytes } from 'node:crypto';
import { DEFAULT_DEPLOY_MINUTES, commandDeployment, deploymentKey, type AgentCommand, type CommandPlan, type CommandRun, type WorkerIdentity } from '@conductor/shared';
import { WorkspaceStore } from '../workspace/store.js';
import { commandPause, failedStep, recoverAgentCommands, readCommand, saveCommand } from './agent-commands.js';
import { recoverReleaseRequests, releaseToolWait } from './release-requests.js';
import { deployConfigPrint, followDeployments, unaccountedDeployment, workerIdentity } from './deploy-reservation.js';
import { onSettingsChanged, readSettings } from '../settings.js';
import { resolveInstructions } from './instructions.js';
import { releaseScopeHeaders } from './release-scope.js';
import { addActionGroup, addActionItem, assignActions, getActionItem, nextAction } from './actions.js';
/**
 * Validator checks for Amendment 219 (and what it kept of 144): when a job settles done, the steps
 * its agents asked for run in order, commit → test → merge → push → clean up, each only if the one
 * before it worked or was off; the transcript and Needs You say what each came to.
 *
 * A real git repo with real worktrees in tmpdir, and a local bare repo as its origin; a fake SDK,
 * as in verify-folder.ts, whose runs end at once, so each job settles `done` through the
 * supervisor's own `#rollUpJob`. Run:
 *   pnpm --filter @conductor/daemon exec tsx --no-warnings=ExperimentalWarning src/session/verify-finish.ts
 * Append --without-token to exercise the same checks without a token on port 7818.
 * If interrupted: lsof -ti :7817 | xargs kill -9
 */

import { fakeClaudeOutcome } from './verify-turn-fixture.js';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import type { Options, Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { Alert, Autonomy, BranchActionResult, BranchMergePreview, WhenDone } from '@conductor/shared';
import { migrate, openDb } from '../db/index.js';
import { eventLog } from '../eventlog.js';
import { modelSources } from './models.js';
import { sdk } from './runner.js';
import { alerts } from './alerts.js';
import { cleanedByFinish, finishAlerts, finishJob, NO_TEST_COMMAND, recoverFinishes, runTestCommand, STARTED_AGAIN, stopRunningTests, TEST_TIMEOUT_MS, testEnv } from './finish.js';
import { DEFAULT_AUTONOMY, getAgent, getJob, insertAgent, insertJob, setAgentAutonomy, setAgentStatus, setJobStatus } from './store.js';
import { FINISH_WAIT_NOTE, supervisor } from './supervisor.js';
import { serveCodexGithub } from './backends/codex-github.js';
import { codexRuntime } from './backends/codex-client.js';

modelSources.gateway = () => Promise.reject(new Error('verify asked the real model API'));
modelSources.claudeCode = () => Promise.reject(new Error('verify started a real Claude Code'));

const withToken = !process.argv.includes('--without-token');
const apiToken = randomBytes(32).toString('hex');
const PORT = withToken ? 7817 : 7818;
const BASE = `http://127.0.0.1:${PORT}`;
const ROOT = join(realpathSync(tmpdir()), `conductor-finish-verify-${Date.now()}`);
const BARE = `${ROOT}-origin.git`;
const OTHER = `${ROOT}-other`;
const OLD_DB = `${ROOT}-old.db`;
const SCRATCH = `${ROOT}-scratch`;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');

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

async function send<T>(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<{ status: number; body: T }> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { ...(withToken ? { authorization: 'Bearer ' + apiToken } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as T };
}

const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) return false;
    await settle(20);
  }
  return true;
}

// ── a fake SDK: every run ends as soon as it starts ─────────────────────────

let launched = 0;
/** What each run was told, as it reached the SDK. */
const told: string[] = [];
const systemPrompts: string[] = [];
function fakeQuery({ prompt, options }: { prompt: string | AsyncIterable<SDKUserMessage>; options?: Options }): Query {
  launched++;
  const system = options?.systemPrompt;
  systemPrompts.push(system && typeof system !== 'string' && 'append' in system ? system.append ?? '' : '');
  const sessionId = options?.resume ?? `sess_fake_${launched}`;
  void (async () => {
    if (typeof prompt === 'string') told.push(prompt);
    else for await (const m of prompt) told.push(JSON.stringify(m));
  })();
  async function* messages(): AsyncGenerator<unknown> {
    yield { type: 'system', subtype: 'init', session_id: sessionId };
    fakeClaudeOutcome(options);
    yield { type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 }, session_id: sessionId };
  }
  return Object.assign(messages(), { interrupt: async () => undefined, setModel: async () => undefined }) as unknown as Query;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=v@example.invalid', '-c', 'user.name=v', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}
const gitOk = (cwd: string, ...args: string[]): boolean => {
  try {
    git(cwd, ...args);
    return true;
  } catch {
    return false;
  }
};
const hasBranch = (name: string): boolean => gitOk(ROOT, 'rev-parse', '--verify', '--quiet', `refs/heads/${name}`);

async function main(): Promise<void> {
  process.env['CONDUCTOR_DB'] = join(ROOT, 'conductor.db');
  process.env['CONDUCTOR_PORT'] = String(PORT);
  process.env['LOG_LEVEL'] = 'silent';
  for (const p of [ROOT, BARE, OTHER, OLD_DB, SCRATCH]) rmSync(p, { recursive: true, force: true });
  mkdirSync(ROOT, { recursive: true });
  mkdirSync(SCRATCH, { recursive: true });
  writeFileSync(join(ROOT, 'README.md'), '# finish verify\n');
  writeFileSync(join(ROOT, 'c.txt'), 'base\n');
  writeFileSync(join(ROOT, '.gitignore'), '.conductor/\n');
  git(ROOT, 'init', '-q', '-b', 'main');
  git(ROOT, 'add', '.');
  git(ROOT, 'commit', '-q', '-m', 'init');

  sdk.query = fakeQuery as typeof sdk.query;
  // No real Codex either (Amendment 251): a fake App Server that records each turn's input, as fakeQuery does Claude's.
  let codexThreads = 0;
  codexRuntime.client = async () => ({
    call: async (method: string, params: Record<string, unknown>) => {
      if (method === 'account/read') return { account: { type: 'chatgpt' } };
      if (method === 'model/list') return { data: [{ model: 'fixture', displayName: 'Fixture', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] }] };
      if (method === 'thread/start' || method === 'thread/resume') return { thread: { id: typeof params?.threadId === 'string' ? params.threadId : `th_fake_${++codexThreads}` } };
      if (method === 'turn/start') {
        told.push(JSON.stringify(params?.input ?? params));
        return { turn: { id: `tu_fake_${++codexThreads}` } };
      }
      if (method === 'thread/unsubscribe' || method === 'turn/interrupt') return {};
      throw new Error(`unexpected Codex method ${method}`);
    },
    watch: (_threadId: string, on: (m: Record<string, unknown>) => void) => {
      setTimeout(() => on({ method: 'turn/completed', params: { turn: { status: 'completed' } } }), 20);
      return () => {};
    },
    reply: () => {},
    rejectRequest: () => {},
    close: () => {},
  });
  if (withToken) process.env.CONDUCTOR_TOKEN = apiToken;
  else delete process.env.CONDUCTOR_TOKEN;
  const { build } = await import('../index.js');
  const app = await build();
  await app.listen({ host: '127.0.0.1', port: PORT });
  const db = openDb();
  const sup = supervisor();

  const added = await send<{ project: { id: string } }>('POST', '/api/projects', { path: ROOT, name: 'finish-verify' });
  const projectId = added.body.project.id;
  const URL = `/api/projects/${projectId}/branches`;
  const wt = (id: string) => join(ROOT, '.conductor', 'wt', id);
  const steps = (whenDone: WhenDone): Autonomy => ({ ...DEFAULT_AUTONOMY, whenDone });
  const setTest = (testCommand: string | null) => send<{ project?: { testCommand?: string | null } }>('PATCH', `/api/projects/${projectId}`, { testCommand });

  /** A job on its own worktree and branch, with `commits` files committed there. */
  const prepare = (id: string, commits: Record<string, string>): void => {
    git(ROOT, 'worktree', 'add', '-q', '-b', `conductor/${id}`, wt(id), 'main');
    new WorkspaceStore(db).upsert({ jobId: id, projectId, repoPath: ROOT, path: wt(id), branch: `conductor/${id}`, isolation: 'worktree',
      baseRef: git(ROOT, 'rev-parse', 'main'), createdAt: new Date().toISOString(), removedAt: null });
    for (const [file, text] of Object.entries(commits)) {
      writeFileSync(join(wt(id), file), text);
      git(wt(id), 'add', '--', file);
      git(wt(id), 'commit', '-q', '-m', `${id}: ${file}`);
    }
  };
  /** Start its one agent and wait until the job has settled and its finish has run. */
  const run = async (id: string, autonomy: Autonomy, opts: { isolation?: 'worktree' | 'in_place'; name?: string; said?: string } = {}): Promise<void> => {
    const isolation = opts.isolation ?? 'worktree';
    const path = isolation === 'worktree' ? wt(id) : ROOT;
    const branch = isolation === 'worktree' ? `conductor/${id}` : 'main';
    insertJob(db, { id, projectId, prompt: `work ${id}\nsecond line`, isolation, worktreePath: path, branch, status: 'queued', budgetUsd: null, ...(opts.name ? { name: opts.name } : {}) });
    insertAgent(db, {
      id: `agt_${id}`, jobId: id, projectId, role: 'builder', model: 'claude-sonnet-5', sdkSessionId: null, status: 'queued',
      blockMode: null, costUsd: 0, inputTokens: 0, outputTokens: 0, dependsOn: [], autonomy,
    });
    if (opts.said) eventLog().emit({ projectId, jobId: id, agentId: `agt_${id}` }, { kind: 'text', text: opts.said });
    sup.pump();
    await until(() => getJob(db, id)?.status === 'done' || getJob(db, id) === undefined);
    await sup.finishing(id);
    await settle(50);
  };
  const cardFor = (id: string, kind: Alert['kind']): Alert | undefined => alerts().list().find((a) => a.kind === kind && a.jobId === id);
  const eventsOf = (agentId: string): { kind: string; text?: string }[] =>
    (db.prepare('SELECT payload FROM events WHERE agent_id = ? ORDER BY seq').all(agentId) as { payload: string }[]).map((r) => JSON.parse(r.payload));
  const noteOf = (agentId: string): string | undefined =>
    eventsOf(agentId).filter((e) => e.kind === 'user_text' && e.text?.startsWith('When done:')).at(-1)?.text;
  const finishRows = (id: string): number => (db.prepare('SELECT COUNT(*) AS n FROM job_finishes WHERE job_id = ?').get(id) as { n: number }).n;
  const kept = (id: string): boolean => getJob(db, id)?.status === 'done' && getAgent(db, `agt_${id}`) !== undefined;
  const short = (ref: string, cwd = ROOT): string => git(cwd, 'rev-parse', '--short=7', ref);

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n1 · the setting: whenDone, read from the old mergeWhenDone too');
  insertJob(db, { id: 'job_set', projectId, prompt: 'x', isolation: 'in_place', worktreePath: ROOT, branch: 'main', status: 'done', budgetUsd: null });
  insertAgent(db, {
    id: 'agt_set', jobId: 'job_set', projectId, role: 'builder', model: 'claude-sonnet-5', sdkSessionId: null, status: 'done',
    blockMode: null, costUsd: 0, inputTokens: 0, outputTokens: 0, dependsOn: [], autonomy: DEFAULT_AUTONOMY,
  });
  const whenDoneOf = () => JSON.stringify(getAgent(db, 'agt_set')?.autonomy.whenDone);
  const on1 = await send<{ autonomy: Autonomy }>('POST', '/api/agents/agt_set/autonomy', { autonomy: { whenDone: { commit: true, push: true, bogus: true, merge: 'yes' } } });
  check('POST autonomy { whenDone } keeps the steps that are true, the rest of autonomy kept', on1.status === 200 && whenDoneOf() === '{"commit":true,"push":true}' && getAgent(db, 'agt_set')?.autonomy.mode === DEFAULT_AUTONOMY.mode, JSON.stringify(on1.body));
  await send('POST', '/api/agents/agt_set/autonomy', { autonomy: { whenDone: {} } });
  check('{ whenDone: {} } turns them all off (absent)', getAgent(db, 'agt_set')?.autonomy.whenDone === undefined, whenDoneOf());
  await send('POST', '/api/agents/agt_set/autonomy', { autonomy: { mergeWhenDone: true } });
  check('POST { mergeWhenDone: true } still means merge + clean up', whenDoneOf() === '{"merge":true,"cleanup":true}', whenDoneOf());
  const stored = (db.prepare('SELECT autonomy FROM agents WHERE id = ?').get('agt_set') as { autonomy: string }).autonomy;
  check('and what is written is whenDone, never mergeWhenDone', !stored.includes('mergeWhenDone') && stored.includes('"whenDone"'), stored);
  db.prepare('UPDATE agents SET autonomy = ? WHERE id = ?').run(JSON.stringify({ ...DEFAULT_AUTONOMY, mergeWhenDone: true }), 'agt_set');
  check('a row stored before this, { mergeWhenDone: true }, reads as merge + clean up', whenDoneOf() === '{"merge":true,"cleanup":true}' && !('mergeWhenDone' in (getAgent(db, 'agt_set')?.autonomy ?? {})), whenDoneOf());
  const tc = await setTest('  echo ok  ');
  check('PATCH /api/projects/:id { testCommand } sets it, trimmed', tc.status === 200 && tc.body.project?.testCommand === 'echo ok', JSON.stringify(tc.body));
  const tcBad = await setTest(42 as unknown as string);
  check('and a test command that is not a string is refused', tcBad.status === 400, `${tcBad.status}`);
  await setTest(null);
  check('null clears it', (db.prepare('SELECT test_command AS t FROM projects WHERE id = ?').get(projectId) as { t: string | null }).t === null);

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n2 · commit alone');
  prepare('job_cm', {});
  writeFileSync(join(wt('job_cm'), 'new.txt'), 'uncommitted\n');
  await run('job_cm', steps({ commit: true }), { name: 'Tidy the readme', said: 'Added new.txt for the check.\nAnd more.' });
  check('with push off, the agent gets no end-of-job push instruction',
    !systemPrompts.at(-1)?.includes('When done → push is enabled for this job.'));
  const cmSubject = git(ROOT, 'log', '-1', '--format=%s', 'conductor/job_cm');
  check('what was left uncommitted is committed on the job branch', git(ROOT, 'show', 'conductor/job_cm:new.txt') === 'uncommitted' && git(wt('job_cm'), 'status', '--porcelain') === '');
  check('with "<job name> — <first line of the last reply>"', cmSubject === 'Tidy the readme — Added new.txt for the check.', cmSubject);
  check('the note says so, with the sha', noteOf('agt_job_cm') === `When done: committed ${short('conductor/job_cm')}.`, noteOf('agt_job_cm'));
  check('main did not move, and the job, folder and branch stay', !gitOk(ROOT, 'merge-base', '--is-ancestor', 'conductor/job_cm', 'main') && kept('job_cm') && existsSync(wt('job_cm')));
  const cmCard = cardFor('job_cm', 'finished');
  check('Needs You still asks "merge into main?", the commit listed', cmCard?.steps?.join() === `committed ${short('conductor/job_cm')}` && cmCard.stoppedAt === undefined, JSON.stringify(cmCard));
  prepare('job_cm2', {});
  await run('job_cm2', steps({ commit: true }), { said: 'x'.repeat(200) });
  check('nothing uncommitted: skipped, not failed', noteOf('agt_job_cm2') === 'When done: nothing to commit.' && cardFor('job_cm2', 'merged')?.stoppedAt === undefined, noteOf('agt_job_cm2'));
  prepare('job_cm3', {});
  writeFileSync(join(wt('job_cm3'), 'long.txt'), 'x\n');
  await run('job_cm3', steps({ commit: true }), { said: 'y'.repeat(200) });
  const long = git(ROOT, 'log', '-1', '--format=%s', 'conductor/job_cm3');
  check('the message is cut to 72 characters, from the prompt’s first line when there is no name', long.length === 72 && long.startsWith('work job_cm3 — yyy') && long.endsWith('…'), `${long.length} ${long}`);

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n3 · test alone');
  await setTest(`test "$(pwd -P)" = "${realpathSync(ROOT)}/.conductor/wt/job_t1" && echo tests ran here`);
  prepare('job_t1', { 't1.txt': 't1\n' });
  await run('job_t1', steps({ test: true }));
  check('a command exiting 0 in the job’s worktree passes', /^When done: tests passed \(test .*, \d+s\)\.$/.test(noteOf('agt_job_t1') ?? ''), noteOf('agt_job_t1'));
  await setTest(null);
  prepare('job_t0', { 't0.txt': 't0\n' });
  await run('job_t0', steps({ test: true, merge: true }));
  check('no test command: Test fails with the sentence, and merge doesn’t run', noteOf('agt_job_t0') === `When done: didn't test: ${NO_TEST_COMMAND}. Merge didn't run.`, noteOf('agt_job_t0'));
  check('and the card says it stopped at test', cardFor('job_t0', 'finished')?.cause === 'stopped at test', JSON.stringify(cardFor('job_t0', 'finished')));

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n4 · a failing test stops merge, push and clean up, and keeps the tail');
  await setTest('for i in $(seq 1 300); do echo "line $i"; done; exit 3');
  prepare('job_tf', { 'tf.txt': 'tf\n' });
  const mainTf = git(ROOT, 'rev-parse', 'main');
  await run('job_tf', steps({ test: true, merge: true, push: true, cleanup: true }));
  check('the note: failed with its exit code, and what didn’t run', /^When done: tests failed \(for i in .*, exit 3, \d+s\)\. Merge, push and clean up didn't run\.$/.test(noteOf('agt_job_tf') ?? ''), noteOf('agt_job_tf'));
  check('main did not move; the job, its folder and its branch stay', git(ROOT, 'rev-parse', 'main') === mainTf && kept('job_tf') && existsSync(wt('job_tf')) && hasBranch('conductor/job_tf'));
  const tfCard = cardFor('job_tf', 'finished');
  const tail = tfCard?.testOutput?.split('\n') ?? [];
  check('the card: stopped at test, offering the merge, with the last 200 lines', tfCard?.stoppedAt === 'test' && tfCard.into === 'main' && tail.length === 200 && tail[0] === 'line 101' && tail[199] === 'line 300', `${tfCard?.stoppedAt} ${tail.length} ${tail[0]} ${tail.at(-1)}`);
  await setTest(null);

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n5 · merge alone: clean, conflicting, and main’s checkout dirty');
  prepare('job_m', { 'm.txt': 'm\n' });
  await run('job_m', steps({ merge: true }));
  check('merged into main', git(ROOT, 'show', 'main:m.txt') === 'm' && git(ROOT, 'log', '-1', '--format=%s', 'main') === "Merge branch 'conductor/job_m' into main");
  check('the note names the sha', noteOf('agt_job_m') === `When done: merged into main as ${short('main')}.`, noteOf('agt_job_m'));
  const mCard = cardFor('job_m', 'merged');
  check('Needs You has the information card, listing the steps; no "merge?" card', mCard?.cause === 'when done' && mCard.steps?.join() === `merged into main as ${short('main')}` && mCard.cleaned === false && !cardFor('job_m', 'finished'), JSON.stringify(mCard));
  check('the job, its agent, its folder and its branch stay', kept('job_m') && existsSync(wt('job_m')) && hasBranch('conductor/job_m'));

  prepare('job_b', { 'c.txt': 'from b\n' });
  writeFileSync(join(ROOT, 'c.txt'), 'main moved on\n');
  git(ROOT, 'commit', '-q', '-am', 'main edits c');
  const mainB = git(ROOT, 'rev-parse', 'main');
  await run('job_b', steps({ merge: true, cleanup: true }));
  const conflictCard = cardFor('job_b', 'finished');
  check('a conflict: the offer card, saying why and naming the file', conflictCard?.stoppedAt === 'merge' && /would conflict with main in c\.txt/.test(conflictCard.detail ?? ''), JSON.stringify(conflictCard));
  check('main did not move, and nothing was cleaned up', git(ROOT, 'rev-parse', 'main') === mainB && existsSync(wt('job_b')) && hasBranch('conductor/job_b'));
  check('the note says clean up didn’t run', /^When done: didn't merge: .*c\.txt\. Clean up didn't run\.$/.test(noteOf('agt_job_b') ?? ''), noteOf('agt_job_b'));

  prepare('job_g', { 'g.txt': 'g\n' });
  writeFileSync(join(ROOT, 'README.md'), '# finish verify, edited\n');
  await run('job_g', steps({ merge: true }));
  check('main’s checkout has changes: the card, with the reason the merge would give', /main's checkout has changes/.test(cardFor('job_g', 'finished')?.detail ?? ''), JSON.stringify(cardFor('job_g', 'finished')));
  git(ROOT, 'checkout', '-q', '--', 'README.md');

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n6 · push: no remote, then to a local bare repo');
  prepare('job_p0', { 'p0.txt': 'p0\n' });
  await run('job_p0', steps({ push: true }));
  check('no remote: Push fails with a clear sentence', noteOf('agt_job_p0') === "When done: didn't push conductor/job_p0: the project has no remote called origin to push to.", noteOf('agt_job_p0'));
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', BARE]);
  git(ROOT, 'remote', 'add', 'origin', BARE);
  git(ROOT, 'push', '-q', 'origin', 'main');
  const bare = (ref: string): string => (gitOk(BARE, 'rev-parse', '--verify', '--quiet', ref) ? git(BARE, 'rev-parse', ref) : '');

  prepare('job_p1', { 'p1.txt': 'p1\n' });
  await run('job_p1', steps({ merge: true, push: true }));
  check('after a merge, the target is pushed', bare('main') === git(ROOT, 'rev-parse', 'main') && git(ROOT, 'show', 'main:p1.txt') === 'p1');
  check('the note says merged, then pushed main', noteOf('agt_job_p1') === `When done: merged into main as ${short('main')} · pushed main to origin.`, noteOf('agt_job_p1'));
  check('the job branch was not pushed', bare('refs/heads/conductor/job_p1') === '');

  prepare('job_p2', { 'p2.txt': 'p2\n' });
  const mainP2 = git(ROOT, 'rev-parse', 'main');
  await run('job_p2', steps({ push: true }));
  check('with merge off, the job branch is pushed, and main is not', bare('refs/heads/conductor/job_p2') === git(ROOT, 'rev-parse', 'conductor/job_p2') && bare('main') === mainP2, noteOf('agt_job_p2'));
  check('and the card still offers the merge', cardFor('job_p2', 'finished') !== undefined);

  const pushAgentId = 'agt_job_p2';
  const configurePush = (push: boolean) => setAgentAutonomy(db, pushAgentId, {
    ...getAgent(db, pushAgentId)!.autonomy, mode: 'bypassPermissions', allowGithub: true, release: { commit: true }, whenDone: push ? { push: true } : {},
  });
  configurePush(true);
  git(ROOT, 'remote', 'set-url', 'origin', 'https://github.com/example/finish-verify.git');
  const githubScope = {
    agentId: pushAgentId, jobId: 'job_p2', projectId, worktreePath: wt('job_p2'), model: 'gpt-5',
    autonomy: getAgent(db, pushAgentId)!.autonomy, spentUsd: 0,
  };
  const github = await serveCodexGithub(db, githubScope);
  const githubCall = async (name: string, args = {}, url = github.url) => {
    const response = await fetch(url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    return (await response.json() as { result: { isError?: boolean; content: { text: string }[] } }).result;
  };
  try {
    const deferred = await githubCall('github_push');
    check('GitHub push defers to When done with no extra approval or immediate push', !deferred.isError &&
      deferred.content[0]!.text.includes('No push has run from this call'));
    configurePush(false);
    writeFileSync(join(wt('job_p2'), 'github-permission.txt'), 'Allowed\n');
    const committed = await githubCall('github_commit', { message: 'GitHub permission check', paths: ['github-permission.txt'] });
    check('GitHub tools with Allow Commit authorize a commit directly', !committed.isError &&
      git(wt('job_p2'), 'log', '-1', '--format=%s') === 'GitHub permission check');
    const tagDenied = await githubCall('github_publish_tag', { mode: 'publish', tag: 'v1.2.3', commit: mainP2 });
    check('single tag publisher checks grants before contacting GitHub',
      tagDenied.isError === true && tagDenied.content[0]!.text.includes('Allow Project-Wide Releases'));
    const publish = 'github_publish_workflow_tags';
    check('ordinary repositories have no Workflow publisher', !github.workflowTags && (await githubCall(publish)).isError === true);
    const second = join(SCRATCH, 'paired-dashboard');
    mkdirSync(second, { recursive: true });
    git(second, 'init', '-q');
    git(second, 'remote', 'add', 'origin', 'https://github.com/RailPod/Dashboard.git');
    git(ROOT, 'remote', 'set-url', 'origin', 'https://github.com/RailPod/Automation.git');
    addProjectDir(db, projectId, second);
    const pair = await serveCodexGithub(db, githubScope);
    try {
      const denied = await githubCall(publish, { mode: 'publish', tag: 'WF-DEV-20261230-RELEASE-08', manifestSha256: '0'.repeat(64) }, pair.url);
      check('paired publisher checks live project and push grants before reading artifacts or contacting GitHub',
        pair.workflowTags && denied.isError === true && denied.content[0]!.text.includes('Allow Project-Wide Releases'), denied.content[0]!.text);
    } finally {
      pair.close();
      removeProjectDir(db, projectId, second);
      git(ROOT, 'remote', 'set-url', 'origin', 'https://github.com/example/finish-verify.git');
    }
    setAgentAutonomy(db, pushAgentId, { ...getAgent(db, pushAgentId)!.autonomy, allowGithub: false });
    for (const name of ['github_commit', 'github_open_pull_request', 'github_push', 'github_publish_tag']) {
      const denied = await githubCall(name);
      check(`revoking Allow GitHub blocks ${name} immediately`,
        denied.isError === true && denied.content[0]!.text.includes('GitHub access is disabled'));
    }
  } finally {
    github.close();
    git(ROOT, 'remote', 'set-url', 'origin', BARE);
  }

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n7 · all five, in order');
  await setTest('echo all good');
  prepare('job_all', {});
  writeFileSync(join(wt('job_all'), 'all.txt'), 'all\n');
  await run('job_all', steps({ commit: true, test: true, merge: true, push: true, cleanup: true }), { name: 'Everything', said: 'All done.' });
  const allMerge = short('main');
  check('with push enabled, the agent leaves the end-of-job push to Conductor',
    systemPrompts.at(-1)?.includes('When done → push is enabled for this job.') === true &&
    systemPrompts.at(-1)?.includes('The GitHub push tool defers to the configured finish workflow.') === true);
  const allNote = noteOf('agt_job_all') ?? '';
  check(
    'one note, each step in order',
    new RegExp(`^When done: committed [0-9a-f]{7} · tests passed \\(echo all good, \\d+s\\) · merged into main as ${allMerge} · pushed main to origin · cleaned up the folder and branch\\.$`).test(allNote),
    allNote,
  );
  check('main has the commit, origin has main', git(ROOT, 'show', 'main:all.txt') === 'all' && bare('main') === git(ROOT, 'rev-parse', 'main'));
  check('the folder and branch are gone; the job stays done, with its agent', !existsSync(wt('job_all')) && !hasBranch('conductor/job_all') && kept('job_all'));
  const allCard = cardFor('job_all', 'merged');
  check('the information card lists all five, cleaned', allCard?.steps?.length === 5 && allCard.cleaned === true && allCard.stoppedAt === undefined && allCard.agentIds.join() === 'agt_job_all', JSON.stringify(allCard));
  await setTest(null);

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n8 · a rejected push');
  execFileSync('git', ['clone', '-q', BARE, OTHER]);
  writeFileSync(join(OTHER, 'elsewhere.txt'), 'pushed from elsewhere\n');
  git(OTHER, 'add', '.');
  git(OTHER, 'commit', '-q', '-m', 'elsewhere');
  git(OTHER, 'push', '-q', 'origin', 'main');
  const remoteMain = bare('main');
  prepare('job_pr', { 'pr.txt': 'pr\n' });
  await run('job_pr', steps({ merge: true, push: true, cleanup: true }));
  const prNote = noteOf('agt_job_pr') ?? '';
  check('the push fails with git’s sentence, and clean up doesn’t run', /didn't push: the push was rejected — .*rejected.*\. Clean up didn't run\.$/.test(prNote) && !prNote.includes('hint:'), prNote);
  check('origin was not forced', bare('main') === remoteMain);
  const prCard = cardFor('job_pr', 'merged');
  check('the card: merged, stopped at push; nothing cleaned up', prCard?.stoppedAt === 'push' && prCard.cause === 'stopped at push' && prCard.cleaned === false && existsSync(wt('job_pr')), JSON.stringify(prCard));

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n9 · clean up: keeps the job and its agents; refuses an unmerged branch');
  prepare('job_cu', { 'cu.txt': 'cu\n' });
  await run('job_cu', steps({ cleanup: true }));
  check('an unmerged branch is refused, with the reason', noteOf('agt_job_cu') === "When done: didn't clean up: conductor/job_cu isn't merged into main (1 commit main doesn't have), so its folder and branch were kept.", noteOf('agt_job_cu'));
  check('its folder and branch stay', existsSync(wt('job_cu')) && hasBranch('conductor/job_cu'));
  prepare('job_h', { 'h.txt': 'h\n' });
  writeFileSync(join(wt('job_h'), 'scratch.txt'), 'left behind, untracked\n');
  await run('job_h', steps({ merge: true, cleanup: true }));
  check('merged, then an untracked file stops the clean up, saying so', git(ROOT, 'show', 'main:h.txt') === 'h' && /didn't clean up: .*1 uncommitted file/.test(noteOf('agt_job_h') ?? '') && existsSync(join(wt('job_h'), 'scratch.txt')), noteOf('agt_job_h'));
  prepare('job_cl', { 'cl.txt': 'cl\n' });
  await run('job_cl', steps({ merge: true, cleanup: true }));
  check('merge + clean up: folder and branch gone, `git branch -d`', !existsSync(wt('job_cl')) && !hasBranch('conductor/job_cl') && git(ROOT, 'show', 'main:cl.txt') === 'cl');
  check('the job and its agent are kept, still done; the transcript too', kept('job_cl') && eventsOf('agt_job_cl').length > 0);
  check('the note no longer says "this transcript stays"', !(noteOf('agt_job_cl') ?? '').includes('transcript'), noteOf('agt_job_cl'));
  const del = await send<BranchActionResult>('DELETE', `/api/jobs/job_cl`);
  check('Remove still deletes it', del.status < 300 && getJob(db, 'job_cl') === undefined, `${del.status}`);

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n10 · a message after the clean up puts the folder back, and is sent');
  prepare('job_rs', { 'rs.txt': 'rs\n' });
  await run('job_rs', steps({ merge: true, cleanup: true }));
  check('(cleaned up)', !existsSync(wt('job_rs')) && kept('job_rs'));
  const before = launched;
  let answer: string;
  try {
    answer = sup.sendMessage('agt_job_rs', 'carry on, please');
  } catch (err) {
    answer = `threw: ${err instanceof Error ? err.message : String(err)}`;
  }
  check('sendMessage takes it, not refused', answer === 'resumed', answer);
  check('the folder is back, on a new branch of the same name from main', (await until(() => existsSync(wt('job_rs')))) && hasBranch('conductor/job_rs') && git(ROOT, 'rev-parse', 'conductor/job_rs') === git(ROOT, 'rev-parse', 'main'));
  check('and the agent ran with the message', await until(() => launched > before));
  check(
    'its transcript says the folder was put back',
    eventsOf('agt_job_rs').some((e) => e.kind === 'user_text' && /was cleaned up when the job was done, and has been put back from main, on a new conductor\/job_rs/.test(e.text ?? '')),
  );
  await until(() => getJob(db, 'job_rs')?.status === 'done');
  await sup.finishing('job_rs');
  await settle(80);

  prepare('job_gone', { 'gone.txt': 'g\n' });
  await run('job_gone', DEFAULT_AUTONOMY);
  rmSync(wt('job_gone'), { recursive: true, force: true });
  let refused = '';
  try {
    sup.sendMessage('agt_job_gone', 'hello?');
  } catch (err) {
    refused = err instanceof Error ? err.message : String(err);
  }
  check('a folder that went missing by itself is still refused, not put back', refused.length > 0 && !existsSync(wt('job_gone')), refused);

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n11 · what gets no steps');
  await run('job_ip', steps({ commit: true, merge: true, push: true, cleanup: true }), { isolation: 'in_place' });
  check('an in-place agent gets no end-of-job push instruction even if an old setting says push',
    !systemPrompts.at(-1)?.includes('When done → push is enabled for this job.'));
  check('a job in the project folder: no row, no note, no card', finishRows('job_ip') === 0 && noteOf('agt_job_ip') === undefined && !cardFor('job_ip', 'finished') && !cardFor('job_ip', 'merged'));
  prepare('job_off', { 'off.txt': 'off\n' });
  await run('job_off', DEFAULT_AUTONOMY);
  const offCard = cardFor('job_off', 'finished');
  check('none on, ahead: the plain "merge into main?" card, as before', offCard !== undefined && offCard.detail === undefined && offCard.steps === undefined && noteOf('agt_job_off') === undefined, JSON.stringify(offCard));
  const pre = await send<BranchMergePreview>('GET', `${URL}/preview?branch=${encodeURIComponent('conductor/job_off')}&into=main`);
  const cardMerge = await send<BranchActionResult>('POST', URL, { action: 'merge', branch: 'conductor/job_off' });
  check('the card’s preview and merge are the Branches ones', pre.body.reason === null && cardMerge.status === 200 && cardMerge.body.ok, JSON.stringify(cardMerge.body).slice(0, 160));

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n12 · the same finish twice runs once');
  prepare('job_tw', { 'tw.txt': 'tw\n' });
  insertJob(db, { id: 'job_tw', projectId, prompt: 'twice', isolation: 'worktree', worktreePath: wt('job_tw'), branch: 'conductor/job_tw', status: 'working', budgetUsd: null });
  insertAgent(db, {
    id: 'agt_job_tw', jobId: 'job_tw', projectId, role: 'builder', model: 'claude-sonnet-5', sdkSessionId: null, status: 'done',
    blockMode: null, costUsd: 0, inputTokens: 0, outputTokens: 0, dependsOn: [], autonomy: steps({ merge: true }),
  });
  setJobStatus(db, 'job_tw', 'done');
  const forget = async (): Promise<void> => undefined;
  const [one, two] = await Promise.all([finishJob(db, 'job_tw', forget), finishJob(db, 'job_tw', forget)]);
  check('two at once: one merges, the other says it already ran', one.outcome === 'merged' && two.outcome === 'none' && two.why === 'this finish already ran', `${JSON.stringify(one)} ${JSON.stringify(two)}`);
  const again = await finishJob(db, 'job_tw', forget);
  check('and later (as after a restart, from the row): still once', again.outcome === 'none' && finishRows('job_tw') === 1, JSON.stringify(again));
  check('main has one merge of it', git(ROOT, 'log', '--format=%s', 'main').split('\n').filter((s) => s.includes('conductor/job_tw')).length === 1);

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n13 · a finish the daemon stopped in the middle of');
  prepare('job_int', { 'int.txt': 'int\n' });
  insertJob(db, { id: 'job_int', projectId, prompt: 'interrupted', isolation: 'worktree', worktreePath: wt('job_int'), branch: 'conductor/job_int', status: 'done', budgetUsd: null });
  insertAgent(db, {
    id: 'agt_job_int', jobId: 'job_int', projectId, role: 'builder', model: 'claude-sonnet-5', sdkSessionId: null, status: 'done',
    blockMode: null, costUsd: 0, inputTokens: 0, outputTokens: 0, dependsOn: [], autonomy: steps({ commit: true, test: true, merge: true }),
  });
  db.prepare(
    `INSERT INTO job_finishes (job_id, project_id, kind, branch, target, ahead, agent_ids, at, steps, state, current_step)
     VALUES ('job_int', ?, 'offer', 'conductor/job_int', 'main', 1, '["agt_job_int"]', ?, ?, 'running', 'test')`,
  ).run(projectId, new Date().toISOString(), JSON.stringify([{ step: 'commit', outcome: 'skipped', said: 'nothing to commit' }]));
  check('while it runs, it has no card', !cardFor('job_int', 'finished'));
  const mainInt = git(ROOT, 'rev-parse', 'main');
  const recovered = recoverFinishes(db);
  await settle(50);
  const intCard = cardFor('job_int', 'finished');
  check('on boot it is recorded "interrupted at test"', recovered === 1 && intCard?.stoppedAt === 'test' && intCard.steps?.at(-1) === 'interrupted at test', `${recovered} ${JSON.stringify(intCard)}`);
  check('with the offer card, saying nothing was run again', /nothing was run again/.test(intCard?.detail ?? '') && intCard?.cause === 'stopped at test');
  check('the transcript says so', /^When done: nothing to commit · interrupted at test: the daemon stopped while test ran; nothing was run again\.$/.test(noteOf('agt_job_int') ?? ''), noteOf('agt_job_int'));
  check('nothing was re-run: main did not move', git(ROOT, 'rev-parse', 'main') === mainInt);
  check('a second boot finds nothing', recoverFinishes(db) === 0);
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'routes', 'session.ts'), 'utf8');
  check('boot calls it, after reconcile', /sup\.reconcile\(\);[\s\S]{0,400}recoverFinishes\(db\)/.test(src));

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n14 · migration 390 on an older database');
  const old = new DatabaseSync(OLD_DB);
  old.exec('PRAGMA foreign_keys = ON');
  old.exec('CREATE TABLE _migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();
  for (const f of files.filter((x) => x < '390')) {
    old.exec(readFileSync(join(MIGRATIONS, f), 'utf8'));
    old.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)').run(f, new Date().toISOString());
  }
  const colsOf = (t: string): string[] => (old.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
  check('(before: no test_command, no steps)', !colsOf('projects').includes('test_command') && !colsOf('job_finishes').includes('steps'));
  old.prepare(
    `INSERT INTO job_finishes (job_id, project_id, kind, branch, target, ahead, agent_ids, sha, cleaned, at)
     VALUES ('job_old', 'prj_old', 'merged', 'conductor/job_old', 'main', 1, '["agt_old"]', 'abcdef1234567', 1, '2026-01-01T00:00:00.000Z')`,
  ).run();
  migrate(old);
  check('390 adds projects.test_command', colsOf('projects').includes('test_command'));
  check('and job_finishes’ steps, stopped_at, test_output, state, current_step, restored_at', ['steps', 'stopped_at', 'test_output', 'state', 'current_step', 'restored_at'].every((c) => colsOf('job_finishes').includes(c)), colsOf('job_finishes').join());
  const oldCard = finishAlerts(old).find((a) => a.jobId === 'job_old');
  check('an Amendment 144 row still reads as its card, with no steps', oldCard?.kind === 'merged' && oldCard.cause === 'merged and cleaned up' && oldCard.steps === undefined, JSON.stringify(oldCard));
  // One card per job (Amendment 239): an agent whose steps run after every turn merged dozens of times.
  const merge = (job: string, at: string, cause: string | null): void => {
    old.prepare(
      `INSERT INTO job_finishes (job_id, project_id, kind, branch, target, ahead, agent_ids, at, stopped_at)
       VALUES (?, 'prj_old', 'merged', 'b', 'main', 1, '[]', ?, ?)`,
    ).run(job, at, cause);
  };
  merge('job_many', '2026-01-02T00:00:00.000Z', 'push');
  merge('job_many', '2026-01-03T00:00:00.000Z', 'push');
  merge('job_many', '2026-01-04T00:00:00.000Z', null);
  const many = finishAlerts(old).filter((a) => a.jobId === 'job_many');
  check('a job that merged after every turn has one card, its newest', many.length === 1 && many[0]!.since === '2026-01-04T00:00:00.000Z', JSON.stringify(many.map((a) => a.since)));
  check('and every other job keeps its own', finishAlerts(old).some((a) => a.jobId === 'job_old'));
  check('recorded once: migrate again does nothing', (() => { migrate(old); return (old.prepare(`SELECT COUNT(*) AS n FROM _migrations WHERE name = '390_finish_steps.sql'`).get() as { n: number }).n === 1; })());
  old.close();

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n15 · a message while the steps run waits for them, and stops the rest');
  const job = (id: string, autonomy: Autonomy): void => {
    insertJob(db, { id, projectId, prompt: `work ${id}`, isolation: 'worktree', worktreePath: wt(id), branch: `conductor/${id}`, status: 'queued', budgetUsd: null });
    insertAgent(db, {
      id: `agt_${id}`, jobId: id, projectId, role: 'builder', model: 'claude-sonnet-5', sdkSessionId: null, status: 'queued',
      blockMode: null, costUsd: 0, inputTokens: 0, outputTokens: 0, dependsOn: [], autonomy,
    });
  };
  const started = join(SCRATCH, 'started');
  await setTest(`touch ${started}; sleep 1.5; echo ok`);
  prepare('job_msg', { 'msg.txt': 'msg\n' });
  const mainMsg = git(ROOT, 'rev-parse', 'main');
  job('job_msg', steps({ test: true, merge: true }));
  sup.pump();
  await until(() => existsSync(started));
  const midFinish = sup.finishing('job_msg');
  const launchedMid = launched;
  const firstAnswer = sup.sendMessage('agt_job_msg', 'one more thing, please');
  const secondAnswer = sup.sendMessage('agt_job_msg', 'and another');
  check('sent while Test runs: taken, not refused, and said to wait (Amendment 251)', midFinish !== undefined && firstAnswer === 'deferred' && secondAnswer === 'deferred', `${firstAnswer} ${secondAnswer}`);
  const waitNotes = () => eventsOf('agt_job_msg').filter((e) => e.kind === 'user_text' && e.text === FINISH_WAIT_NOTE).length;
  check('the transcript says it waits for the when-done steps, once', waitNotes() === 1, `${waitNotes()}`);
  await settle(200);
  check('and nothing starts while they run', launched === launchedMid && getAgent(db, 'agt_job_msg')?.status === 'done');
  await midFinish;
  check(`the run stops before the merge: "${STARTED_AGAIN}"`, noteOf('agt_job_msg')?.includes(`didn't merge: ${STARTED_AGAIN}`) === true, noteOf('agt_job_msg'));
  check('main did not move', git(ROOT, 'rev-parse', 'main') === mainMsg);
  check('then the messages go, after the finish', (await until(() => told.some((t) => t.includes('one more thing, please')) && told.some((t) => t.includes('and another')))) && launched > launchedMid);
  await setTest('echo ok');
  await until(() => getJob(db, 'job_msg')?.status === 'done' && sup.finishing('job_msg') === undefined && finishRows('job_msg') === 2);
  check('and when it is done again, its steps run again, and merge', git(ROOT, 'show', 'main:msg.txt') === 'msg' && /merged into main/.test(noteOf('agt_job_msg') ?? ''), noteOf('agt_job_msg'));
  rmSync(started, { force: true });

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n16 · one finish at a time; an agent that started again stops the one running');
  const log = join(SCRATCH, 'serial.log');
  await setTest(`echo start >> ${log}; sleep 1; echo end >> ${log}`);
  prepare('job_two', { 'two.txt': 'two\n' });
  const mainTwo = git(ROOT, 'rev-parse', 'main');
  job('job_two', steps({ test: true, merge: true }));
  sup.pump();
  await until(() => existsSync(log));
  const firstRun = sup.finishing('job_two');
  // The agent goes on, as a resume would, and settles again: a second finish, while the first runs.
  setAgentStatus(db, 'agt_job_two', 'working');
  setJobStatus(db, 'job_two', 'working');
  await settle(20);
  setAgentStatus(db, 'agt_job_two', 'done');
  setJobStatus(db, 'job_two', 'done');
  const secondRun = finishJob(db, 'job_two', async () => undefined);
  const [first, second] = await Promise.all([firstRun, secondRun]);
  check('the first stops before its merge: the job settled again', first !== undefined && first.outcome !== 'none' && first.stoppedAt === 'merge' && first.why === STARTED_AGAIN, JSON.stringify(first));
  const lines = readFileSync(log, 'utf8').trim().split('\n').join(' ');
  check('the second ran after it, not alongside: two tests, one after the other', lines === 'start end start end', lines);
  check('and the second merged', second.outcome === 'merged' && git(ROOT, 'show', 'main:two.txt') === 'two' && git(ROOT, 'rev-parse', 'main^1') === mainTwo, JSON.stringify(second));

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n17 · a branch that moved after its tests ran is not merged');
  await setTest('git -c user.email=v@example.invalid -c user.name=v commit -q --allow-empty -m "moved by the tests"');
  prepare('job_mv', { 'mv.txt': 'mv\n' });
  const mainMv = git(ROOT, 'rev-parse', 'main');
  await run('job_mv', steps({ test: true, merge: true }));
  check('the merge is refused, saying why', /tests passed .* · didn't merge: the branch moved after its tests ran\.$/.test(noteOf('agt_job_mv') ?? ''), noteOf('agt_job_mv'));
  check('main did not move; the card offers the merge', git(ROOT, 'rev-parse', 'main') === mainMv && cardFor('job_mv', 'finished')?.stoppedAt === 'merge');
  await setTest(null);

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n18 · a test command: its exit is its result, its group goes, its env is its own');
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const bgPid = join(SCRATCH, 'bg.pid');
  const t0 = Date.now();
  const bg = await runTestCommand(`sleep 30 & echo $! > ${bgPid}; echo hi; exit 0`, SCRATCH);
  const bgMs = Date.now() - t0;
  const child = Number(readFileSync(bgPid, 'utf8').trim());
  check('a test that leaves a child holding its output and exits 0 passes, promptly', bg.code === 0 && !bg.timedOut && bg.tail === 'hi' && bgMs < 3000, `${JSON.stringify(bg)} ${bgMs}ms`);
  check('and the child is gone', await until(() => !alive(child), 3000), `${child}`);
  const runPid = join(SCRATCH, 'run.pid');
  const running = runTestCommand(`sleep 30 & echo $! > ${runPid}; echo $$ >> ${runPid}; wait`, SCRATCH);
  await until(() => existsSync(runPid) && readFileSync(runPid, 'utf8').trim().split('\n').length === 2);
  const [sleeper, shell] = readFileSync(runPid, 'utf8').trim().split('\n').map(Number) as [number, number];
  await stopRunningTests();
  const stoppedRun = await running;
  check('shutdown kills a running test’s whole group', !alive(sleeper!) && !alive(shell!) && stoppedRun.code !== 0, `${JSON.stringify(stoppedRun)}`);
  const supSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'supervisor.ts'), 'utf8');
  check('…which the supervisor’s shutdown calls', /async shutdown\(\)[\s\S]{0,1500}stopRunningTests\(\)/.test(supSrc));
  const env = await runTestCommand(`env | grep '^CONDUCTOR_' || echo none; command -v git >/dev/null && echo git`, SCRATCH);
  check('no CONDUCTOR_* reaches the test, though the daemon has them; PATH is kept', process.env['CONDUCTOR_DB'] !== undefined && env.tail === 'none\ngit', env.tail);
  const envOf = testEnv({ CONDUCTOR_TOKEN: 't', CONDUCTOR_ANYTHING: 'x', PATH: '/bin', HOME: '/h' });
  check('…every one of them, not a list', !Object.keys(envOf).some((k) => k.startsWith('CONDUCTOR_')) && envOf['PATH'] === '/bin', JSON.stringify(envOf));
  const utf = await runTestCommand(`printf a; for i in $(seq 1 400); do printf 'é%.0s' $(seq 1 100); done; echo`, SCRATCH);
  check('output is decoded across chunks: a character split between two stays one', !utf.tail.includes('�') && utf.tail.length === 40001, `${utf.tail.length}`);

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n19 · recovery records the step it was at, and what it cleaned');
  const stuck = (id: string, autonomy: Autonomy, recorded: object[]): void => {
    insertJob(db, { id, projectId, prompt: id, isolation: 'worktree', worktreePath: wt(id), branch: `conductor/${id}`, status: 'done', budgetUsd: null });
    insertAgent(db, {
      id: `agt_${id}`, jobId: id, projectId, role: 'builder', model: 'claude-sonnet-5', sdkSessionId: null, status: 'done',
      blockMode: null, costUsd: 0, inputTokens: 0, outputTokens: 0, dependsOn: [], autonomy,
    });
    db.prepare(
      `INSERT INTO job_finishes (job_id, project_id, kind, branch, target, ahead, agent_ids, at, steps, state, current_step)
       VALUES (?, ?, 'offer', ?, 'main', 1, ?, ?, ?, 'running', NULL)`,
    ).run(id, projectId, `conductor/${id}`, JSON.stringify([`agt_${id}`]), new Date().toISOString(), JSON.stringify(recorded));
  };
  stuck('job_rc1', steps({ commit: true, test: true, merge: true }), [{ step: 'commit', outcome: 'skipped', said: 'nothing to commit' }]);
  stuck('job_rc2', steps({ merge: true, cleanup: true }), [
    { step: 'merge', outcome: 'done', said: 'merged into main as abcdef1' },
    { step: 'cleanup', outcome: 'done', said: 'cleaned up the folder and branch' },
  ]);
  check('a running finish whose clean-up is recorded counts as cleaned up, for a message', cleanedByFinish(db, 'job_rc2'));
  check('(two to recover)', recoverFinishes(db) === 2);
  await settle(50);
  check('no step was running: it is the one after the last recorded, test', /^When done: nothing to commit · interrupted at test: the daemon stopped while test ran; nothing was run again\.$/.test(noteOf('agt_job_rc1') ?? '') && cardFor('job_rc1', 'finished')?.stoppedAt === 'test', noteOf('agt_job_rc1'));
  const rc2 = db.prepare(`SELECT stopped_at AS s, cleaned AS c, kind AS k FROM job_finishes WHERE job_id = 'job_rc2'`).get() as { s: string | null; c: number; k: string };
  check('every step recorded: it stopped after the last, before the finish was written', /· cleaned up the folder and branch: the daemon stopped after clean up ran, before the finish was recorded; nothing was run again\.$/.test(noteOf('agt_job_rc2') ?? '') && rc2.s === null, `${noteOf('agt_job_rc2')} ${JSON.stringify(rc2)}`);
  const rc2Card = cardFor('job_rc2', 'merged');
  check('and it is recorded cleaned, from its steps', rc2.c === 1 && rc2.k === 'merged' && rc2Card?.cleaned === true && rc2Card.stoppedAt === undefined && cleanedByFinish(db, 'job_rc2'), JSON.stringify(rc2Card));

  // ───────────────────────────────────────────────────────────────────────────
  console.log('\n20 · push never takes commits of yours with it');
  git(ROOT, 'push', '-q', '-f', 'origin', 'main');
  writeFileSync(join(ROOT, 'mine.txt'), 'mine, not pushed\n');
  git(ROOT, 'add', 'mine.txt');
  git(ROOT, 'commit', '-q', '-m', 'mine');
  const originBefore = bare('main');
  prepare('job_own', { 'own.txt': 'own\n' });
  await run('job_own', steps({ merge: true, push: true, cleanup: true }));
  check('main has a commit not on origin besides the merge: the push stops, saying so', /· didn't push: main has 1 commit of yours that isn't on origin; push it yourself from Branches\. Clean up didn't run\.$/.test(noteOf('agt_job_own') ?? ''), noteOf('agt_job_own'));
  check('origin did not move; the merge stays', bare('main') === originBefore && git(ROOT, 'show', 'main:own.txt') === 'own');
  git(ROOT, 'push', '-q', 'origin', 'main');
  prepare('job_own2', { 'own2.txt': 'own2\n' });
  await run('job_own2', steps({ merge: true, push: true }));
  check('once you pushed them, the next one pushes what it merged', bare('main') === git(ROOT, 'rev-parse', 'main') && /pushed main to origin\.$/.test(noteOf('agt_job_own2') ?? ''), noteOf('agt_job_own2'));

  console.log('\n21 · scoped agent commands using disposable repositories and a fake deployment');
  const commandRoot = join(SCRATCH, 'commands');
  const commandBare = join(SCRATCH, 'commands-origin.git');
  mkdirSync(commandRoot);
  mkdirSync(commandBare);
  writeFileSync(join(commandRoot, '.gitignore'), '.conductor/\n');
  git(commandRoot, 'init', '-q', '-b', 'main');
  git(commandRoot, 'add', '.gitignore');
  git(commandRoot, 'commit', '-m', 'command fixture');
  git(commandBare, 'init', '--bare', '-q');
  git(commandRoot, 'remote', 'add', 'origin', commandBare);
  git(commandRoot, 'push', '-u', 'origin', 'main');
  const commandProject = (await send<{ project: { id: string } }>('POST', '/api/projects', { path: commandRoot, name: 'commands fixture' })).body.project.id;
  const commandWorktree = (id: string) => join(commandRoot, '.conductor', 'wt', id);
  const setCommandTest = (testCommand: string | null) => send('PATCH', `/api/projects/${commandProject}`, { testCommand });
  const hasCommandBranch = (branch: string) => gitOk(commandRoot, 'rev-parse', '--verify', `refs/heads/${branch}`);
  const commandOrigin = () => git(commandBare, 'rev-parse', 'refs/heads/main');
  const keptCommand = (id: string) => getJob(db, id)?.status === 'done' && getAgent(db, `agt_${id}`) !== undefined;
  const prepareCommandFixture = (id: string, commits: Record<string, string>) => {
    git(commandRoot, 'worktree', 'add', '-q', '-b', `conductor/${id}`, commandWorktree(id), 'main');
    for (const [file, data] of Object.entries(commits)) {
      writeFileSync(join(commandWorktree(id), file), data);
      git(commandWorktree(id), 'add', '--', file);
      git(commandWorktree(id), 'commit', '-q', '-m', file);
    }
  };
  await setCommandTest(null);
  const commandPath = (id: string) => `/api/agents/agt_${id}/commands`;
  const proposal = (id: string, command: AgentCommand) =>
    send<{ plan: CommandPlan; confirmation: string | null }>('POST', `${commandPath(id)}/plan`, { command });
  const launch = (id: string, confirmation: string | null) => send<CommandRun>('POST', commandPath(id), { confirmation });
  const finishCommand = async (id: string, run: CommandRun) => {
    if (!run.id || !await until(() => readCommand(db, `agt_${id}`, run.id)?.state !== 'running', 60_000)) {
      throw new Error(`fixture command did not finish: ${JSON.stringify(run)}`);
    }
    return readCommand(db, `agt_${id}`, run.id)!;
  };
  const owned = (id: string, role = 'builder', provider: 'claude' | 'codex' = 'claude') => {
    const baseRef = git(commandRoot, 'rev-parse', 'main');
    prepareCommandFixture(id, { [`${id}.txt`]: `${id}\n` });
    insertJob(db, { id, projectId: commandProject, prompt: id, isolation: 'worktree', worktreePath: commandWorktree(id), branch: `conductor/${id}`, status: 'done', budgetUsd: null });
    insertAgent(db, { id: `agt_${id}`, jobId: id, projectId: commandProject, role, provider, model: 'fixture', sdkSessionId: null, status: 'done',
      blockMode: null, costUsd: 0, inputTokens: 0, outputTokens: 0, dependsOn: [], autonomy: DEFAULT_AUTONOMY });
    new WorkspaceStore(db).upsert({ jobId: id, projectId: commandProject, repoPath: commandRoot, path: commandWorktree(id), branch: `conductor/${id}`, isolation: 'worktree',
      baseRef, createdAt: new Date().toISOString(), removedAt: null });
  };
  owned('cmd_one');
  const noDeploy = await proposal('cmd_one', 'deploy');
  check('deploy is unavailable without an explicit project configuration', /Configure deployment/.test(noDeploy.body.plan.reason ?? '') && !noDeploy.body.confirmation);
  const unmerged = await proposal('cmd_one', 'preview-cleanup');
  check('unmerged work is preserved in cleanup preview', unmerged.body.plan.skipped.length === 1 && !unmerged.body.confirmation && existsSync(commandWorktree('cmd_one')));
  owned('cmd_two');
  const mine = await proposal('cmd_one', 'finalize');
  check('scoped finalization previews exactly the requesting owner’s branch', mine.body.plan.eligible.map((b) => b.jobId).join() === 'cmd_one');
  const startedCommand = await launch('cmd_one', mine.body.confirmation);
  check('a confirmation cannot be used twice', (await launch('cmd_one', mine.body.confirmation)).status === 409);
  const done = await finishCommand('cmd_one', startedCommand.body);
  check('scoped merge pushes the intended revision only and preserves the other worktree', done.state === 'done' &&
    commandOrigin() === git(commandRoot, 'rev-parse', 'main') && !gitOk(commandRoot, 'show', 'main:cmd_two.txt') && existsSync(commandWorktree('cmd_two')), JSON.stringify(done));

  owned('cmd_shared');
  insertAgent(db, { id: 'agt_cmd_shared_other', jobId: 'cmd_shared', projectId: commandProject, role: 'builder', provider: 'claude', model: 'fixture',
    sdkSessionId: null, status: 'done', blockMode: null, costUsd: 0, inputTokens: 0, outputTokens: 0, dependsOn: [], autonomy: DEFAULT_AUTONOMY });
  const all = await proposal('cmd_one', 'finalize-all');
  check('project-wide preview names exact eligible refs and preserves shared branches', all.body.plan.eligible.some((b) => b.jobId === 'cmd_two') &&
    all.body.plan.skipped.some((b) => b.branch === 'conductor/cmd_shared'));
  const merged = await finishCommand('cmd_one', (await launch('cmd_one', all.body.confirmation)).body);
  check('project-wide finalization verifies the pushed target and keeps ambiguous work', merged.state === 'done' &&
    gitOk(commandRoot, 'show', 'main:cmd_two.txt') && !gitOk(commandRoot, 'show', 'main:cmd_shared.txt') && existsSync(commandWorktree('cmd_shared')), JSON.stringify(merged));

  owned('cmd_read', 'reviewer');
  owned('cmd_denied', 'builder', 'codex');
  check('read-only and provider-denied requests are refused by the daemon',
    !(await proposal('cmd_read', 'finalize')).body.confirmation && !(await proposal('cmd_denied', 'finalize')).body.confirmation);

  const key = deploymentKey(commandProject);
  await send('PATCH', '/api/settings', { settings: { [key]: JSON.stringify({
    destination: 'fixture', command: 'test "$(git rev-parse HEAD)" = "$CONDUCTOR_DEPLOY_REVISION"', verify: 'test -n "$CONDUCTOR_DEPLOY_REVISION"',
  }) } });
  const legacyConfig = commandDeployment(readSettings()[key])!;
  const legacyHash = createHash('sha256').update(JSON.stringify([legacyConfig.destination, legacyConfig.command, legacyConfig.verify])).digest('hex');
  check('legacy deployment settings and recovery fingerprints are unchanged at the 30-minute default',
    DEFAULT_DEPLOY_MINUTES === 30 && JSON.stringify(legacyConfig) === readSettings()[key] && deployConfigPrint(legacyConfig) === legacyHash);
  const timeoutSetting = (minutes: unknown) => send('PATCH', '/api/settings', {
    settings: { [key]: JSON.stringify({ ...legacyConfig, deployTimeoutMinutes: minutes }) },
  });
  for (const value of [null, '120', 0, -1, 1.5, 181, true]) {
    check(`invalid timeout ${JSON.stringify(value)} refused without changing settings`,
      (await timeoutSetting(value)).status === 400 && readSettings()[key] === JSON.stringify(legacyConfig));
  }
  const otherKey = deploymentKey(String(db.prepare('SELECT id FROM projects WHERE id != ? LIMIT 1').get(commandProject)?.id));
  await send('PATCH', '/api/settings', { settings: { [otherKey]: JSON.stringify(legacyConfig) } });
  await timeoutSetting(120);
  const scoped = await proposal('cmd_one', 'deploy');
  check('the limit is scoped to the project, preview and recovery fingerprint', scoped.body.plan.deployTimeoutMinutes === 120 &&
    deployConfigPrint(commandDeployment(readSettings()[key])!) !== legacyHash && readSettings()[otherKey] === JSON.stringify(legacyConfig));
  await timeoutSetting(180);
  check('changing only the deadline invalidates a confirmation', !!scoped.body.confirmation &&
    (await launch('cmd_one', scoped.body.confirmation)).status === 409);
  await timeoutSetting(undefined);
  const deploy = await proposal('cmd_one', 'deploy');
  const deployed = await finishCommand('cmd_one', (await launch('cmd_one', deploy.body.confirmation)).body);
  check('standalone deploy uses the verified revision and checks the deployment', deployed.state === 'done' && deployed.report.some((line) => line.startsWith('Verify deployment')), JSON.stringify(deployed));

  const cleanup = await proposal('cmd_one', 'cleanup');
  mkdirSync(join(commandWorktree('cmd_one'), '.conductor'));
  writeFileSync(join(commandWorktree('cmd_one'), '.conductor', 'unique'), 'ignored unique artifact');
  check('an ignored file added after preview invalidates the cleanup confirmation', (await launch('cmd_one', cleanup.body.confirmation)).status === 409 &&
    readFileSync(join(commandWorktree('cmd_one'), '.conductor', 'unique'), 'utf8') === 'ignored unique artifact');
  const ignored = await proposal('cmd_one', 'preview-cleanup');
  check('preview is read-only and explains ignored artifacts', !ignored.body.confirmation && /ignored/.test(ignored.body.plan.skipped[0]?.why ?? '') && hasCommandBranch('conductor/cmd_one'));
  rmSync(join(commandWorktree('cmd_one'), '.conductor', 'unique'));
  rmdirSync(join(commandWorktree('cmd_one'), '.conductor'));
  const safe = await proposal('cmd_one', 'cleanup');
  const cleaned = await finishCommand('cmd_one', (await launch('cmd_one', safe.body.confirmation)).body);
  check('safe cleanup deletes the verified merged ref and worktree while keeping records', cleaned.state === 'done' && keptCommand('cmd_one') &&
    !hasCommandBranch('conductor/cmd_one') && !existsSync(commandWorktree('cmd_one')) && existsSync(commandWorktree('cmd_two')), JSON.stringify(cleaned));

  owned('cmd_failure');
  await setCommandTest('exit 9');
  const failTest = await proposal('cmd_failure', 'finalize');
  const beforeFailed = commandOrigin();
  const failed = await finishCommand('cmd_failure', (await launch('cmd_failure', failTest.body.confirmation)).body);
  check('a failed test prevents merge, push, deploy and cleanup', failed.state === 'failed' && commandOrigin() === beforeFailed &&
    !gitOk(commandRoot, 'show', 'main:cmd_failure.txt') && existsSync(commandWorktree('cmd_failure')));
  await setCommandTest(null);
  await send('PATCH', '/api/settings', { settings: { [key]: JSON.stringify({ destination: 'fixture', command: `echo "release: on '(detached)', not 'main'" >&2; exit 8`, verify: 'exit 0' }) } });
  const badDeploy = await proposal('cmd_failure', 'finalize-deploy');
  const failedDeploy = await finishCommand('cmd_failure', (await launch('cmd_failure', badDeploy.body.confirmation)).body);
  check('failed deployment preserves worktrees and never runs verification or cleanup', failedDeploy.state === 'failed' &&
    failedDeploy.report.some((line) => line.includes('Pushed and verified')) && !failedDeploy.report.some((line) => line.startsWith('Verify deployment')) && existsSync(commandWorktree('cmd_failure')), JSON.stringify(failedDeploy));
  // Amendment 252: a deployment that failed after it started holds the project until you account for it.
  const heldPlan = await proposal('cmd_failure', 'deploy');
  check('a failed deployment holds the project: the next deployment is refused, naming it', failedDeploy.reservation?.phase === 'uncertain' &&
    !heldPlan.body.confirmation && (heldPlan.body.plan.reason ?? '').includes(`receipt ${failedDeploy.id}`), JSON.stringify(heldPlan.body.plan.reason));
  check('and Needs You says so, with the safe next step', alerts().list().some((a) => a.kind === 'deploy_unaccounted' && a.release?.id === failedDeploy.id && /verify it now, or check the live service yourself and release it/.test(a.detail ?? '')));
  check('an agent cannot account for it itself', (await send('POST', `/api/deployments/${failedDeploy.id}/reconcile`, { action: 'release' }, releaseScopeHeaders('agt_cmd_failure'))).status === 403);
  const released = await send<CommandRun>('POST', `/api/deployments/${failedDeploy.id}/reconcile`, { action: 'release' });
  check('you checking it and releasing it frees the project, and says so', released.status === 200 && released.body.reservation?.phase === 'settled' &&
    released.body.reservation.settled === 'reviewed' && !alerts().list().some((a) => a.kind === 'deploy_unaccounted') && (await proposal('cmd_failure', 'deploy')).body.plan.reason === null, JSON.stringify(released.body).slice(0, 200));
  check('a failed step\'s report keeps the last of what it printed, so it says why', failedDeploy.report.some((line) => /failed \(exit 8\)\. Its last output:\nrelease: on '\(detached\)', not 'main'$/.test(line)), JSON.stringify(failedDeploy.report));
  check('a failed step that printed nothing reads as before', failed.report.some((line) => /failed \(exit 9\)\.$/.test(line)), JSON.stringify(failed.report));
  const noisy = Array.from({ length: 60 }, (_, n) => `\x1b[31mline ${n + 1}\x1b[0m`).join('\n');
  const lastLines = failedStep('Deploy x', { code: 2, timedOut: false, tail: noisy });
  check('only the last 40 lines are kept, colours taken out', lastLines.includes('line 60') && lastLines.includes('line 21') && !lastLines.includes('line 20\n') && !lastLines.includes('\x1b'), lastLines.slice(0, 120));
  check('a timeout and a shell that never started say so', failedStep('Verify x', { code: null, timedOut: true, tail: '' }) === 'Verify x failed (timeout).' &&
    failedStep('Deploy x', { code: null, timedOut: false, error: 'spawn /bin/zsh ENOENT', tail: '' }).endsWith('Its last output:\nspawn /bin/zsh ENOENT'));
  owned('cmd_moved');
  await setCommandTest('echo concurrent >> cmd_moved.txt');
  const moves = await proposal('cmd_moved', 'finalize');
  const moved = await finishCommand('cmd_moved', (await launch('cmd_moved', moves.body.confirmation)).body);
  check('worktree edits during testing stop the merge and are preserved', moved.state === 'failed' &&
    readFileSync(join(commandWorktree('cmd_moved'), 'cmd_moved.txt'), 'utf8').includes('concurrent') && !gitOk(commandRoot, 'show', 'main:cmd_moved.txt'), JSON.stringify(moved));
  const fixtureCheckout = failedDeploy.report.find((line) => line.startsWith('Deployment checkout '))?.split(' ')[2];
  if (fixtureCheckout) git(commandRoot, 'worktree', 'remove', '--', fixtureCheckout);
  await setCommandTest(null);
  owned('cmd_conflict');
  writeFileSync(join(commandRoot, 'cmd_conflict.txt'), 'other change\n');
  git(commandRoot, 'add', 'cmd_conflict.txt');
  git(commandRoot, 'commit', '-m', 'another deliverable');
  git(commandRoot, 'push', 'origin', 'main');
  const conflictPlan = await proposal('cmd_conflict', 'finalize');
  const conflictRun = await finishCommand('cmd_conflict', (await launch('cmd_conflict', conflictPlan.body.confirmation)).body);
  check('conflicts leave both copies and the remote unchanged', conflictRun.state === 'failed' &&
    git(commandRoot, 'show', 'main:cmd_conflict.txt') === 'other change' && existsSync(commandWorktree('cmd_conflict')) && commandOrigin() === git(commandRoot, 'rev-parse', 'main'));
  owned('cmd_stage');
  const stagedPath = join(commandWorktree('cmd_stage'), 'staged.txt');
  writeFileSync(stagedPath, 'reviewed\n');
  git(commandWorktree('cmd_stage'), 'add', '--', 'staged.txt');
  const stagedPlan = await proposal('cmd_stage', 'finalize');
  check('a solely staged index is previewed for explicit provenance confirmation', stagedPlan.body.plan.eligible[0]?.stagedPaths?.join() === 'staged.txt');
  writeFileSync(stagedPath, 'changed after preview\n');
  git(commandWorktree('cmd_stage'), 'add', '--', 'staged.txt');
  check('a different staged blob invalidates the original confirmation', (await launch('cmd_stage', stagedPlan.body.confirmation)).status === 409);
  const reviewedPlan = await proposal('cmd_stage', 'finalize');
  const reviewed = await finishCommand('cmd_stage', (await launch('cmd_stage', reviewedPlan.body.confirmation)).body);
  check('finalize commits only the confirmed index before merging and verifies its push', reviewed.state === 'done' &&
    git(commandRoot, 'show', 'main:staged.txt') === 'changed after preview' && reviewed.report.some((line) => line.startsWith('Committed the reviewed index')), JSON.stringify(reviewed));

  console.log('\nAgent release receipts');
  const requestTool = async (id: string, name: string, args: Record<string, unknown> = {}, caller = id) => {
    const result = await send<{ result: { isError?: boolean; content: { text: string }[] } }>('POST', `/mcp/agents/agt_${id}`, {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
    }, releaseScopeHeaders(`agt_${caller}`));
    return result.body.result;
  };
  const submitRelease = async (id: string, name: string, args = {}) => {
    const result = await requestTool(id, name, args);
    if (result.isError) throw new Error(result.content[0]?.text);
    return JSON.parse(result.content[0]!.text) as CommandRun;
  };
  const terminal = async (id: string, run: CommandRun) => {
    const done = await until(() => {
      const state = readCommand(db, `agt_${id}`, run.id)?.state;
      return state === 'done' || state === 'failed' || state === 'interrupted';
    }, 30_000);
    if (!done) throw new Error(`Release did not settle: ${JSON.stringify(readCommand(db, `agt_${id}`, run.id))}`);
    return readCommand(db, `agt_${id}`, run.id)!;
  };
  await send('PATCH', '/api/settings', { settings: { [key]: JSON.stringify({
    destination: 'local fixture', command: 'test "$(git rev-parse HEAD)" = "$CONDUCTOR_DEPLOY_REVISION"',
    verify: 'test "$(git rev-parse HEAD)" = "$CONDUCTOR_DEPLOY_REVISION"',
  }) } });
  // ── Amendment 251: an agent runs its release itself, under four standing grants ─────────────
  const deployLog = join(SCRATCH, 'deploys.log');
  const verifyLog = join(SCRATCH, 'verifies.log');
  const gate = join(SCRATCH, 'deploy.gate');
  const countLines = (file: string) => existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).length : 0;
  const deployment = (o: { hold?: boolean; verify?: string; minutes?: number } = {}) => send('PATCH', '/api/settings', { settings: { [key]: JSON.stringify({
    destination: 'local fixture', deployTimeoutMinutes: o.minutes,
    command: `${o.hold ? `while [ ! -f ${gate} ]; do sleep 0.05; done; ` : ''}echo "$CONDUCTOR_DEPLOY_REVISION" >> ${deployLog} && test "$(git rev-parse HEAD)" = "$CONDUCTOR_DEPLOY_REVISION"`,
    verify: o.verify ?? `echo "$CONDUCTOR_DEPLOY_REVISION" >> ${verifyLog} && test "$(git rev-parse HEAD)" = "$CONDUCTOR_DEPLOY_REVISION"`,
  }) } });
  const resetLogs = () => { for (const f of [deployLog, verifyLog, gate]) rmSync(f, { force: true }); };
  const PUSH_RULE = 'Bash(git push:*)';
  /** What a release tool answers: the run, with `succeeded` for done and, while running, how to follow it. */
  type ToolRun = { id: string; state: string; next?: string; report: string[] };
  const grant = (id: string, provider: 'claude' | 'codex', on: { commit?: boolean; merge?: boolean; push?: boolean; deploy?: boolean; cleanup?: boolean }) =>
    setAgentAutonomy(db, `agt_${id}`, {
      ...DEFAULT_AUTONOMY,
      ...(provider === 'codex' ? { ...(on.push ? { allowGithub: true } : {}), allowNetwork: true } : { disallowedTools: on.push ? [] : [PUSH_RULE] }),
      release: { ...(on.commit ? { commit: true } : {}), ...(on.merge ? { finalize: true } : {}), ...(on.deploy ? { deploy: true } : {}), ...(on.cleanup ? { cleanup: true } : {}) },
    } as Autonomy);
  const ALL = { merge: true, push: true, deploy: true, cleanup: true };
  const working = (id: string) => { setAgentStatus(db, `agt_${id}`, 'working'); setJobStatus(db, id, 'working'); };
  const account = (id: string, action: 'verify' | 'release') => send<CommandRun>('POST', `/api/deployments/${id}/reconcile`, { action });
  const noApproval = () => alerts().list().every((alert) => !alert.release && alert.kind !== 'release_approval');
  const toldOf = (text: string) => told.filter((t) => t.includes(text)).length;
  const runOf = (agentId: string) => {
    const row = db.prepare('SELECT id FROM release_requests WHERE agent_id = ? ORDER BY rowid DESC LIMIT 1').get(agentId);
    return row ? readCommand(db, agentId, String(row.id)) : null;
  };
  const reportsOf = (agentId: string, runId: string) => eventLog().forAgent(agentId)
    .filter((e) => e.payload.kind === 'user_text' && e.payload.synthetic === true && e.payload.text.includes(runId)).length;
  await deployment();

  for (const provider of ['claude', 'codex'] as const) {
    const id = `release_${provider}`;
    const agentId = `agt_${id}`;
    owned(id, 'developer', provider);
    const listed = await send<{ result: { tools: { name: string }[] } }>('POST', `/mcp/agents/${agentId}`, {
      jsonrpc: '2.0', id: 1, method: 'tools/list',
    });
    check(`${provider} discovers all five scoped tools`, listed.body.result.tools.filter((tool) => tool.name.startsWith('command_')).length === 5);
    grant(id, provider, {});
    const before = commandOrigin();
    const allOff = await requestTool(id, 'command_finalize', { push: true, deploy: true, cleanup: true });
    check(`${provider}: with every grant off nothing runs, and each missing switch is named`, allOff.isError === true &&
      ['Allow Branch Merges by Agents', 'Allow GitHub Push by Agents', 'Allow Production Deployments by Agents', 'Allow Safe Cleanup by Agents'].every((n) => allOff.content[0]!.text.includes(n)) &&
      commandOrigin() === before && existsSync(commandWorktree(id)), allOff.content[0]?.text);
    check(`${provider} refuses model-supplied consent or script`, !!(await requestTool(id, 'command_finalize', { approved: true, script: 'exit 0' })).isError);
    grant(id, provider, ALL);
    const group = addActionGroup(db, commandProject, `Release ${provider}`);
    const item = addActionItem(db, group.id, { name: 'Release the fixture' });
    assignActions(db, agentId, { itemId: item.id });
    nextAction(db, agentId);
    working(id);
    resetLogs();
    const ran = await submitRelease(id, 'command_finalize', { push: true, deploy: true, cleanup: true }) as unknown as ToolRun;
    const run = readCommand(db, agentId, ran.id)!;
    check(`${provider}: asked mid-turn, it merges, pushes, deploys and verifies at once, and answers with the result`, ran.state === 'succeeded' && run.state === 'done' &&
      run.report.some((line) => line.startsWith('Pushed and verified')) && run.report.some((line) => line.startsWith('Verify deployment') && line.endsWith('passed.')) &&
      commandOrigin() === git(commandRoot, 'rev-parse', 'main') && getJob(db, id) !== undefined && getAgent(db, agentId) !== undefined, JSON.stringify(run));
    check(`${provider}: and its cleanup keeps the worktree it is still working in, saying so`, existsSync(commandWorktree(id)) &&
      run.report.includes(`Preserved conductor/${id}: its agent is still working in it. Clean it up once it is idle.`), JSON.stringify(run.report));
    check(`${provider}: with every finish toggle off, no approval anywhere, one deployment and one verification`, noApproval() && countLines(deployLog) === 1 && countLines(verifyLog) === 1 &&
      !getAgent(db, agentId)?.autonomy.whenDone);
    check(`${provider}: one report, in its transcript and its Action, naming who ran it`, reportsOf(agentId, run.id) === 1 &&
      eventLog().forAgent(agentId).some((e) => e.payload.kind === 'user_text' && e.payload.text.includes(`by developer: succeeded`)) &&
      getActionItem(db, item.id)?.release?.state === 'done' && (await requestTool('cmd_one', 'command_status', { id: run.id })).isError === true);
    setAgentStatus(db, agentId, 'done');
    setJobStatus(db, id, 'done');
  }

  console.log('\nEach grant on its own (Amendment 251)');
  owned('grant_merge');
  grant('grant_merge', 'claude', { merge: true });
  const mergeOnly = readCommand(db, 'agt_grant_merge', (await submitRelease('grant_merge', 'command_finalize')).id)!;
  check('merge alone: merged into the target, not pushed, nothing deployed or deleted', mergeOnly.state === 'done' && gitOk(commandRoot, 'show', 'main:grant_merge.txt') &&
    !gitOk(commandBare, 'show', 'refs/heads/main:grant_merge.txt') && mergeOnly.report.some((l) => /Not pushed: no push was asked for\./.test(l)) && existsSync(commandWorktree('grant_merge')), JSON.stringify(mergeOnly.report));
  owned('grant_nopush');
  const unpushed = commandOrigin();
  grant('grant_nopush', 'claude', { merge: true });
  const noPush = await requestTool('grant_nopush', 'command_finalize', { push: true });
  check('a push asked for without the push grant is refused, naming it, and nothing is merged', noPush.isError === true && noPush.content[0]!.text.includes('"Allow GitHub Push by Agents"') &&
    !noPush.content[0]!.text.includes('Branch Merges') && !gitOk(commandRoot, 'show', 'main:grant_nopush.txt') && commandOrigin() === unpushed);
  check('and the push grant is what lets a Claude agent push at all: its git push guardrail', getAgent(db, 'agt_grant_nopush')!.autonomy.disallowedTools.includes(PUSH_RULE));
  // grant_merge's merge is local only: push it under its own grant, so the target and origin agree again.
  grant('grant_merge', 'claude', { merge: true, push: true });
  git(commandRoot, 'push', '-q', 'origin', 'main');
  owned('grant_deploy');
  grant('grant_deploy', 'codex', { deploy: true });
  resetLogs();
  const deployOnly = readCommand(db, 'agt_grant_deploy', (await submitRelease('grant_deploy', 'command_deploy')).id)!;
  check('deploy alone: the published revision, with no merge or push grant', deployOnly.state === 'done' && countLines(deployLog) === 1 && countLines(verifyLog) === 1 &&
    !deployOnly.report.some((l) => /Merged|Pushed/.test(l)), JSON.stringify(deployOnly.report));
  const noMerge = await requestTool('grant_deploy', 'command_finalize', { deploy: true });
  check('deploying with a merge first needs the merge grant: refused, naming it, nothing deployed', noMerge.isError === true && noMerge.content[0]!.text.includes('"Allow Branch Merges by Agents"') && countLines(deployLog) === 1);
  owned('grant_clean');
  grant('grant_clean', 'claude', { merge: true, push: true });
  await submitRelease('grant_clean', 'command_finalize', { push: true });
  const noClean = await requestTool('grant_clean', 'command_safe_cleanup');
  check('cleanup without its grant is refused, naming it, and the worktree stays', noClean.isError === true && noClean.content[0]!.text.includes('"Allow Safe Cleanup by Agents"') && existsSync(commandWorktree('grant_clean')));
  grant('grant_clean', 'claude', { cleanup: true });
  const cleaned2 = readCommand(db, 'agt_grant_clean', (await submitRelease('grant_clean', 'command_safe_cleanup')).id)!;
  check('cleanup alone, with only its grant, removes the merged branch and its clean worktree', cleaned2.state === 'done' && !existsSync(commandWorktree('grant_clean')) && keptCommand('grant_clean'), JSON.stringify(cleaned2.report));
  owned('grant_legacy');
  setAgentAutonomy(db, 'agt_grant_legacy', { ...DEFAULT_AUTONOMY, disallowedTools: [PUSH_RULE], releaseAutonomous: true } as unknown as Autonomy);
  const legacy = await requestTool('grant_legacy', 'command_finalize');
  check('the old "Run releases autonomously" flag alone grants nothing', legacy.isError === true && legacy.content[0]!.text.includes('Allow Branch Merges by Agents'));
  const parsed = await send<{ autonomy: Autonomy }>('POST', '/api/agents/agt_grant_legacy/autonomy', { autonomy: { releaseAutonomous: true } });
  check('and it is not even kept', parsed.status === 200 && !('releaseAutonomous' in parsed.body.autonomy), JSON.stringify(parsed.body));

  owned('grant_staged');
  grant('grant_staged', 'claude', { commit: true, merge: true, push: true });
  writeFileSync(join(commandWorktree('grant_staged'), 'review.txt'), 'my own staged change\n');
  git(commandWorktree('grant_staged'), 'add', '--', 'review.txt');
  eventLog().emit({agentId: 'agt_grant_staged', jobId:'grant_staged', projectId:commandProject},
    { kind:'user_text', text:'commit, merge and push' });
  const staged = readCommand(db, 'agt_grant_staged', (await submitRelease('grant_staged', 'command_finalize', { steps: ['commit','merge','push'] })).id)!;
  check('the agent\'s own staged change is committed and merged with no approval', staged.state === 'done' && gitOk(commandRoot, 'show', 'main:review.txt') && noApproval(), JSON.stringify(staged.report));

  owned('grant_build');
  grant('grant_build', 'codex', ALL);
  await setCommandTest('exit 9');
  const failedBuild = readCommand(db, 'agt_grant_build', (await submitRelease('grant_build', 'command_finalize', { push: true })).id)!;
  await setCommandTest(null);
  check('a failed build stops it: nothing merged or pushed, the worktree kept', failedBuild.state === 'failed' && !gitOk(commandRoot, 'show', 'main:grant_build.txt') && existsSync(commandWorktree('grant_build')), JSON.stringify(failedBuild.report));

  owned('release_readonly', 'reviewer');
  grant('release_readonly', 'claude', ALL);
  check('a release permission cannot grant write access to a reader',
    (await requestTool('release_readonly', 'command_finalize')).content[0]!.text.includes('read-only'));
  owned('release_helper');
  grant('release_helper', 'claude', ALL);
  db.prepare('UPDATE agents SET parent_id = ? WHERE id = ?').run('agt_release_claude', 'agt_release_helper');
  check('a helper cannot borrow release authority',
    (await requestTool('release_helper', 'command_finalize')).content[0]!.text.includes('owner of an exclusive job'));

  console.log('\nMessages and agents while a deployment runs (Amendment 251, was #31)');
  const otherProjectAgent = 'agt_job_msg';
  for (const provider of ['claude', 'codex'] as const) {
    const id = `defer_${provider}`;
    const second = `defer_${provider}_2`;
    owned(id, 'developer', provider);
    owned(second, 'developer', provider);
    // Each has a session, as any agent that has worked does, so a message to it resumes it.
    for (const a of [id, second]) db.prepare('UPDATE agents SET sdk_session_id = ? WHERE id = ?').run(`sess_${a}`, `agt_${a}`);
    grant(id, provider, ALL);
    working(id);
    resetLogs();
    await deployment({ hold: true });
    const holds: Partial<Record<'checkout' | 'verify', { reached: boolean; go: () => void }>> = {};
    const holdAt = (point: 'checkout' | 'verify') => { let go!: () => void; const gone = new Promise<void>((r) => { go = r; }); holds[point] = { reached: false, go }; return gone; };
    const gones = { checkout: holdAt('checkout'), verify: holdAt('verify') };
    commandPause.at = async (point) => { const h = holds[point]; if (!h) return; h.reached = true; await gones[point]; };
    const pending = submitRelease(id, 'command_finalize', { push: true, deploy: true, cleanup: true });
    const say = async (agent: string, text: string) => (await send<{ delivery: string; waitingFor?: string }>('POST', `/api/agents/${agent}/message`, { text })).body;
    await until(() => holds.checkout?.reached === true);
    const atCheckout = await say(`agt_${id}`, `${id} first: how is it going?`);
    const launch2 = await say(`agt_${second}`, `${second} please start`);
    const elsewhere = await say(otherProjectAgent, `${id} for another project`);
    holds.checkout!.go();
    await until(() => runOf(`agt_${id}`)?.deployStarted === true);
    await settle(150);
    const duringDeploy = await say(`agt_${id}`, `${id} second: still deploying?`);
    writeFileSync(gate, '');
    await until(() => holds.verify?.reached === true);
    const beforeVerify = await say(`agt_${id}`, `${id} third: verifying?`);
    check(`${provider}: no message during it is delivered yet, and none stopped it`, toldOf(`${id} first`) === 0 && toldOf(`${id} second`) === 0 && toldOf(`${id} third`) === 0 && toldOf(`${second} please start`) === 0);
    holds.verify!.go();
    const ended = await pending as unknown as ToolRun;
    commandPause.at = undefined;
    check(`${provider}: messages at checkout, during the deploy and before verification say they wait for the deployment`,
      [atCheckout, duringDeploy, beforeVerify, launch2].every((r) => r.delivery === 'deferred' && r.waitingFor === 'deployment'), JSON.stringify([atCheckout, duringDeploy, beforeVerify, launch2]));
    check(`${provider}: another project's agent is not held at all`, elsewhere.delivery !== 'deferred', JSON.stringify(elsewhere));
    check(`${provider}: the release ran through once: one deployment, one verification, no approval, one report`, ended.state === 'succeeded' && countLines(deployLog) === 1 && countLines(verifyLog) === 1 &&
      noApproval() && reportsOf(`agt_${id}`, ended.id) === 1, JSON.stringify(ended));
    await until(() => toldOf(`${id} third`) === 1 && toldOf(`${second} please start`) === 1, 10_000);
    await settle(200);
    const order = [`${id} first`, `${id} second`, `${id} third`].map((t) => told.findIndex((x) => x.includes(t)));
    check(`${provider}: after it, each message arrives once, in order, and the second agent starts once`,
      [`${id} first`, `${id} second`, `${id} third`, `${second} please start`].every((t) => toldOf(t) === 1) && order[0]! < order[1]! && order[1]! < order[2]!, JSON.stringify(order));
    const kept = readCommand(db, `agt_${id}`, ended.id)!;
    check(`${provider}: the worktree an agent was waiting to work in is kept, and says why`, existsSync(commandWorktree(id)) &&
      kept.report.some((l) => l === `Preserved conductor/${id}: an agent is waiting to work in it.`), JSON.stringify(kept.report));
    await deployment();
    setAgentStatus(db, `agt_${id}`, 'done');
    setJobStatus(db, id, 'done');
  }

  console.log('\nRevocation, failed verification, restart and old approvals (Amendment 251)');
  owned('revoke');
  grant('revoke', 'claude', ALL);
  working('revoke');
  resetLogs();
  await deployment({ hold: true });
  const revoking = submitRelease('revoke', 'command_finalize', { push: true, deploy: true });
  await until(() => runOf('agt_revoke')?.deployStarted === true);
  grant('revoke', 'claude', { merge: true, push: true });
  writeFileSync(gate, '');
  const revoked = readCommand(db, 'agt_revoke', (await revoking).id)!;
  check('a grant turned off mid-run stops it at the next step: deployed once, not verified, and it says so', revoked.state === 'failed' && countLines(deployLog) === 1 && countLines(verifyLog) === 0 &&
    revoked.report.some((l) => l.includes('"Allow Production Deployments by Agents"')) &&
    revoked.report.some((l) => l === 'Deployed, but verification did not complete. Check the live revision before you retry.'), JSON.stringify(revoked.report));
  check('and it holds the project until accounted for (Amendment 252)', revoked.reservation?.phase === 'uncertain' && unaccountedDeployment(db, commandProject)?.id === revoked.id);
  await account(revoked.id, 'release');
  await deployment();

  owned('release_badverify');
  grant('release_badverify', 'codex', ALL);
  await deployment({ verify: 'exit 5' });
  const missingPush = await requestTool('release_badverify', 'command_finalize', { deploy: true, cleanup: true });
  check('a deployment never infers push', !!missingPush.isError && /explicitly requested push/.test(missingPush.content[0]!.text));
  const badResult = readCommand(db, 'agt_release_badverify', (await submitRelease('release_badverify', 'command_finalize', { push: true, deploy: true, cleanup: true })).id)!;
  check('failed deployment verification stops the sequence before cleanup, and says it deployed', badResult.state === 'failed' &&
    badResult.report.some((line) => line.includes('Verify deployment') && line.includes('exit 5')) && existsSync(commandWorktree('release_badverify')) &&
    badResult.report.some((l) => l.startsWith('Deployed, but verification did not complete.')), JSON.stringify(badResult.report));
  await account(badResult.id, 'release');
  await deployment();

  owned('release_restart');
  grant('release_restart', 'claude', ALL);
  const receipt = (rid: string, state: string, run: CommandRun) => {
    saveCommand(db, 'agt_release_restart', commandProject, run);
    db.prepare(`INSERT INTO release_requests (id, agent_id, job_id, project_id, scope_hash, source, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(rid, 'agt_release_restart', 'release_restart', commandProject, rid, rid, state, Date.now());
  };
  const plan = (command: AgentCommand): CommandPlan => ({ command, target: 'main', targetHead: commandOrigin(), destination: command === 'deploy' ? 'local fixture' : null, eligible: [], skipped: [], reason: null });
  resetLogs();
  receipt('legacy-awaiting', 'awaiting_approval', { id: 'legacy-awaiting', plan: plan('finalize-deploy'), state: 'awaiting_approval', current: null, report: [] });
  recoverAgentCommands(db);
  recoverReleaseRequests(db);
  const oldApproval = readCommand(db, 'agt_release_restart', 'legacy-awaiting')!;
  check('an approval from before is never run: ended at restart, and approving it now is refused', oldApproval.state === 'interrupted' &&
    oldApproval.report.some((l) => l.startsWith('Not run: release approvals were replaced by agent permissions')) &&
    (await send('POST', '/api/release-requests/legacy-awaiting/decide', { approve: true })).status === 409 && countLines(deployLog) === 0, JSON.stringify(oldApproval.report));
  receipt('restart-mid-deploy', 'running', { id: 'restart-mid-deploy', plan: plan('deploy'), state: 'running', current: 'Deploy to local fixture', report: [], deployStarted: true });
  recoverAgentCommands(db);
  recoverReleaseRequests(db);
  const afterRestart = readCommand(db, 'agt_release_restart', 'restart-mid-deploy')!;
  check('a restart mid-deployment marks it interrupted, says it may have deployed, and runs nothing again', afterRestart.state === 'interrupted' &&
    afterRestart.report.some((l) => l.includes('may have changed the live service')) && countLines(deployLog) === 0, JSON.stringify(afterRestart.report));

  console.log('\nOne deployment per project across restarts (Amendment 252)');
  {
    const currentPrint = () => deployConfigPrint(commandDeployment(readSettings()[key])!);
    const reserve = (id: string, agentId: string, o: { phase?: 'deploying' | 'verifying' | 'uncertain'; worker?: WorkerIdentity; state?: CommandRun['state']; config?: string } = {}) =>
      saveCommand(db, agentId, commandProject, {
        id, plan: { command: 'deploy', target: 'main', targetHead: commandOrigin(), destination: 'local fixture', eligible: [], skipped: [], reason: null },
        state: o.state ?? 'running', current: 'Deploy to local fixture', report: [], deployStarted: true,
        reservation: { revision: commandOrigin(), destination: 'local fixture', phase: o.phase ?? 'deploying', since: new Date().toISOString(),
          config: o.config ?? currentPrint(), ...(o.worker ? { worker: o.worker } : {}) },
      });
    const otherProject = String(db.prepare('SELECT id FROM projects WHERE id != ? LIMIT 1').get(commandProject)?.id);
    owned('reserve_a');
    grant('reserve_a', 'claude', ALL);
    owned('reserve_b', 'developer', 'codex');
    grant('reserve_b', 'codex', ALL);
    await deployment();
    resetLogs();

    const orphan = spawn('sleep', ['1.5'], { detached: true, stdio: 'ignore' });
    let orphanEnd: { code: number | null; signal: NodeJS.Signals | null } | null = null;
    orphan.on('exit', (code, signal) => { orphanEnd = { code, signal }; });
    const orphanWorker = workerIdentity(orphan.pid!)!;
    reserve('orphan-run', 'agt_reserve_a', { worker: orphanWorker });
    recoverAgentCommands(db);
    const followed = readCommand(db, 'agt_reserve_a', 'orphan-run')!;
    check('a hard restart with the deployment\'s process still running follows it: still running, never run again', followed.state === 'running' &&
      /Following the deployment still running after a restart \(process \d+\)/.test(followed.current ?? '') && countLines(deployLog) === 0, JSON.stringify(followed));
    const second = await requestTool('reserve_b', 'command_deploy');
    check('meanwhile a second deployment, by another agent in another checkout on the other provider, is refused, naming the first', second.isError === true &&
      second.content[0]!.text.includes('receipt orphan-run') && countLines(deployLog) === 0, second.content[0]?.text);
    check('another project is not held', unaccountedDeployment(db, otherProject) === null);
    const stopFollowing = followDeployments(db, () => false, 100);
    await until(() => readCommand(db, 'agt_reserve_a', 'orphan-run')?.reservation?.phase === 'settled', 15_000);
    stopFollowing();
    const after = readCommand(db, 'agt_reserve_a', 'orphan-run')!;
    check('when its process ends it is verified with the approved check, once, and the project is free again', after.reservation?.settled === 'verified' &&
      after.state === 'interrupted' && countLines(verifyLog) === 1 && countLines(deployLog) === 0 && unaccountedDeployment(db, commandProject) === null, JSON.stringify(after.report));
    await until(() => orphanEnd !== null, 5_000);
    check('its process was never signalled: it ended by itself', (orphanEnd as { code: number | null; signal: NodeJS.Signals | null } | null)?.signal === null && (orphanEnd as { code: number | null } | null)?.code === 0, JSON.stringify(orphanEnd));
    const freed = readCommand(db, 'agt_reserve_b', (await submitRelease('reserve_b', 'command_deploy')).id)!;
    check('then the other agent\'s deployment goes, once', freed.state === 'done' && countLines(deployLog) === 1 && freed.reservation?.settled === 'completed', JSON.stringify(freed.report));

    const me = workerIdentity(process.pid)!;
    reserve('reused-run', 'agt_reserve_a', { worker: { ...me, start: 'not-the-same-start' } });
    recoverAgentCommands(db);
    const reused = readCommand(db, 'agt_reserve_a', 'reused-run')!;
    check('a pid now held by another process is not the deployment: not followed, its outcome unknown, nothing signalled', reused.state === 'interrupted' &&
      reused.reservation?.phase === 'uncertain' && workerIdentity(process.pid) !== null, JSON.stringify(reused.reservation));
    check('and it holds the project, with a card in Needs You', unaccountedDeployment(db, commandProject)?.id === 'reused-run' && alerts().list().some((a) => a.kind === 'deploy_unaccounted' && a.release?.id === 'reused-run'));
    const reusedOk = await account('reused-run', 'verify');
    check('verify now runs the approved check and, passing, frees it', reusedOk.status === 200 && reusedOk.body.reservation?.settled === 'verified' && unaccountedDeployment(db, commandProject) === null);

    reserve('unrecorded-run', 'agt_reserve_a');
    recoverAgentCommands(db);
    check('a worker that ended before it was recorded is not taken as finished: its outcome is unknown', readCommand(db, 'agt_reserve_a', 'unrecorded-run')?.reservation?.phase === 'uncertain');
    const stopAgain = followDeployments(db, () => false, 100);
    await until(() => readCommand(db, 'agt_reserve_a', 'unrecorded-run')?.reservation?.phase === 'settled', 10_000);
    stopAgain();
    check('a start verifies it with the approved check, and frees the project when it passes', readCommand(db, 'agt_reserve_a', 'unrecorded-run')?.reservation?.settled === 'verified');

    const marker = join(SCRATCH, 'remote-done');
    rmSync(marker, { force: true });
    await deployment({ verify: `test -f ${marker}` });
    const leader = spawn('sh', ['-c', `setsid sh -c 'sleep 1.2; touch ${marker}' >/dev/null 2>&1 & sleep 0.3`], { detached: true, stdio: 'ignore' });
    const leaderWorker = workerIdentity(leader.pid!)!;
    await until(() => workerIdentity(leader.pid!)?.start !== leaderWorker.start, 5_000);
    reserve('detached-run', 'agt_reserve_a', { worker: leaderWorker });
    recoverAgentCommands(db);
    const stopDetached = followDeployments(db, () => false, 100);
    await until(() => readCommand(db, 'agt_reserve_a', 'detached-run')?.report.some((l) => /did not pass|Verified/.test(l)) === true, 10_000);
    stopDetached();
    const early = readCommand(db, 'agt_reserve_a', 'detached-run')!;
    check('a detached deployment that outlives its process is not taken as done: verification fails while it still works, and the project stays held', early.reservation?.phase === 'uncertain' &&
      early.report.some((l) => /did not pass/.test(l)) && unaccountedDeployment(db, commandProject)?.id === 'detached-run', JSON.stringify(early.report));
    await until(() => existsSync(marker), 5_000);
    const late = await account('detached-run', 'verify');
    check('once it has finished, verify now passes and frees the project', late.status === 200 && late.body.reservation?.settled === 'verified');

    reserve('changed-run', 'agt_reserve_a', { state: 'interrupted', phase: 'uncertain', config: 'an-older-configuration' });
    const changed = await account('changed-run', 'verify');
    check('a changed deployment configuration is never used to verify: you are asked to check it yourself', changed.status === 409 && /configuration changed/.test(JSON.stringify(changed.body)));
    check('and releasing it after your review frees the project', (await account('changed-run', 'release')).body.reservation?.settled === 'reviewed' && unaccountedDeployment(db, commandProject) === null);

    saveCommand(db, 'agt_reserve_a', commandProject, { id: 'old-record', plan: { command: 'deploy', target: 'main', targetHead: commandOrigin(), destination: 'local fixture', eligible: [], skipped: [], reason: null }, state: 'running', current: 'Deploying', report: [] });
    recoverAgentCommands(db);
    check('an older record, with no reservation, is interrupted as before and holds nothing', readCommand(db, 'agt_reserve_a', 'old-record')?.state === 'interrupted' && unaccountedDeployment(db, commandProject) === null);
    await deployment();
  }

  console.log('\nWhen done stays Conductor\'s, and never repeats what an agent did (Amendment 251)');
  owned('dedupe');
  grant('dedupe', 'claude', { merge: true, push: true });
  const pushed = readCommand(db, 'agt_dedupe', (await submitRelease('dedupe', 'command_finalize', { push: true })).id)!;
  const atOrigin = commandOrigin();
  setAgentAutonomy(db, 'agt_dedupe', { ...getAgent(db, 'agt_dedupe')!.autonomy, whenDone: { merge: true, push: true } });
  const finished = await finishJob(db, 'dedupe', async () => {});
  check('a finish after the agent merged and pushed merges and pushes nothing again', pushed.state === 'done' && commandOrigin() === atOrigin &&
    !JSON.stringify(finished).includes('"failed"'), JSON.stringify(finished).slice(0, 300));
  owned('finish_only');
  setAgentAutonomy(db, 'agt_finish_only', { ...DEFAULT_AUTONOMY, disallowedTools: [PUSH_RULE], whenDone: { merge: true, push: true } });
  const finishOnly = await requestTool('finish_only', 'command_finalize', { push: true });
  check('finish toggles grant the agent nothing: with every grant off it may not release, even with merge and push to do when done', finishOnly.isError === true && finishOnly.content[0]!.text.includes('Allow Branch Merges by Agents'));

  console.log('\nLong deployments: the tool answers in time, the run goes on (Amendment 251; the check for #33)');
  owned('long_deploy');
  grant('long_deploy', 'codex', { deploy: true });
  resetLogs();
  await deployment({ hold: true });
  const waitWas = releaseToolWait.ms;
  releaseToolWait.ms = 300;
  const early = await submitRelease('long_deploy', 'command_deploy') as unknown as ToolRun;
  check('a deployment longer than the tool may wait for answers "running", saying how to follow it', early.state === 'running' && /command_status with wait: true/.test(early.next ?? ''), JSON.stringify(early).slice(0, 300));
  writeFileSync(gate, '');
  releaseToolWait.ms = 10_000;
  const followed = JSON.parse((await requestTool('long_deploy', 'command_status', { id: early.id, wait: true })).content[0]!.text) as { state: string };
  releaseToolWait.ms = waitWas;
  check('and command_status with wait follows it to its end, deployed once', followed.state === 'succeeded' && countLines(deployLog) === 1, JSON.stringify(followed));
  await deployment();
  const longRun = await runTestCommand('sleep 5', commandRoot, 200);
  check('a short local deadline still stops the command', longRun.timedOut && TEST_TIMEOUT_MS === 30 * 60_000);
  check('a release tool cannot supply its own deadline', !!(await requestTool('long_deploy', 'command_deploy', { deployTimeoutMinutes: 120 })).isError);

  // Scale only the command deadlines. Leave tool waits, Git and the process-group grace period alone.
  const deadlines: number[] = [];
  const realTimer = globalThis.setTimeout;
  const minute = 20;
  const clock = mock.method(globalThis, 'setTimeout', (fn: (...values: unknown[]) => void, delay: number, ...args: unknown[]) => {
    if ([60_000, TEST_TIMEOUT_MS, 120 * 60_000].includes(delay)) {
      deadlines.push(delay / 60_000);
      return realTimer(fn, delay / 60_000 * minute, ...args);
    }
    return realTimer(fn, delay, ...args);
  });
  try {
    owned('slow_ok', 'developer', 'codex');
    grant('slow_ok', 'codex', { deploy: true });
    resetLogs();
    await deployment({ hold: true, minutes: 120 });
    const pending = submitRelease('slow_ok', 'command_deploy');
    if (!await until(() => !!runOf('agt_slow_ok')?.reservation?.worker)) throw new Error('deployment did not start');
    const live = await submitRelease('slow_ok', 'command_status');
    check('status reports the configured limit, stage, start and elapsed time', live.state === 'running' &&
      live.plan.deployTimeoutMinutes === 120 && live.check?.limitMinutes === 120 && live.check.stage.startsWith('Deploy ') &&
      !!live.check.startedAt && typeof live.check.elapsedMs === 'number');
    await settle(31 * minute);
    writeFileSync(gate, '');
    const ok = await terminal('slow_ok', await pending);
    check('31 simulated minutes passes at 120, then verification has its own 30 minutes', ok.state === 'done' &&
      deadlines.includes(120) && ok.check?.limitMinutes === 30 && ok.check.stage.startsWith('Verify') &&
      countLines(deployLog) === 1 && countLines(verifyLog) === 1, JSON.stringify(ok));

    owned('slow_timeout');
    grant('slow_timeout', 'claude', ALL);
    resetLogs();
    deadlines.length = 0;
    await deployment({ hold: true, minutes: 1 });
    await setCommandTest('exit 0');
    const expired = await terminal('slow_timeout', await submitRelease('slow_timeout', 'command_finalize', { push: true, deploy: true, cleanup: true }));
    await setCommandTest(null);
    check('combined command runs tests at 30, stops deploy at 1, holds the unknown outcome and preserves the worktree',
      expired.state === 'failed' && deadlines.includes(30) && deadlines.includes(1) && expired.check?.limitMinutes === 1 &&
      expired.report.some((l) => /Deploy .*timed out after 1 minute/.test(l)) &&
      expired.report.some((l) => l.includes('may have changed the live service')) && expired.reservation?.phase === 'uncertain' &&
      countLines(verifyLog) === 0 && existsSync(commandWorktree('slow_timeout')) && reportsOf('agt_slow_timeout', expired.id) === 1,
      JSON.stringify(expired));
    await account(expired.id, 'release');
  } finally {
    clock.mock.restore();
  }

  console.log('\nStandard production permission · read-only preflight (Action #38)');
  await deployment();
  for (const provider of ['claude', 'codex'] as const) {
    const id = 'standard_' + provider;
    const twin = id + '_twin';
    const agentId = 'agt_' + id;
    for (const who of [id, twin]) { owned(who, 'developer', provider); setAgentName(db, 'agt_' + who, 'Same Developer'); working(who); }
    grant(id, provider, { deploy: true });
    grant(twin, provider, {});
    resetLogs();
    const read = async (who: string) => (await send<DeployEligibility>('GET', '/api/agents/agt_' + who + '/commands/eligibility')).body;
    const ready = await read(id);
    check(provider + ': the standard grant alone is eligible, naming this agent, job, target and revision, and the check runs nothing',
      ready.source === 'general' && ready.general && ready.reasons.length === 0 && ready.agentId === agentId && ready.jobId === id &&
      ready.agentName === 'Same Developer' && ready.target === 'local fixture' && ready.revision === git(commandRoot, 'rev-parse', 'main') &&
      !ready.approved && !runOf(agentId) && countLines(deployLog) === 0, JSON.stringify(ready));
    const other = await read(twin);
    check(provider + ': a same-name agent in another job is read as itself, without the grant', other.agentId === 'agt_' + twin && other.jobId === twin &&
      other.source === 'none' && !other.general && other.reasons.some((r) => r.includes('"Allow Production Deployments by Agents"')), JSON.stringify(other));
    const refused = await requestTool(twin, 'command_deploy');
    check(provider + ': its deploy is refused naming the agent and the permission, and nothing runs', refused.isError === true &&
      refused.content[0]!.text.includes('agt_' + twin) && refused.content[0]!.text.includes('Allow Production Deployments by Agents') &&
      !runOf('agt_' + twin) && countLines(deployLog) === 0, refused.content[0]?.text);
    if (provider === 'claude') {
      check('claude: the push guardrail off does not stop a deploy, but the shell off entirely still does', ready.reasons.length === 0 &&
        getAgent(db, agentId)!.autonomy.disallowedTools.includes(PUSH_RULE) &&
        (setAgentAutonomy(db, 'agt_' + twin, { ...DEFAULT_AUTONOMY, disallowedTools: ['Bash'], release: { deploy: true } } as Autonomy),
        (await read(twin)).reasons.includes('This agent cannot run configured shell checks.')));
      grant(twin, provider, {});
    }
    await send('PATCH', '/api/settings', { settings: { [key]: null } });
    const unset = await read(twin);
    check(provider + ': with no deployment configuration every unmet condition is listed, not only the first', unset.reasons.some((r) => r.includes('Allow Production Deployments by Agents')) &&
      unset.reasons.some((r) => /Configure deployment/.test(r)) && (await read(id)).reasons.some((r) => /Configure deployment/.test(r)) && !runOf(agentId), JSON.stringify(unset.reasons));
    await deployment();
    const ran = await terminal(id, await submitRelease(id, 'command_deploy'));
    check(provider + ': a simulated deployment runs under the standard grant: one deploy, one verification', ran.state === 'done' && ran.deployed === true &&
      countLines(deployLog) === 1 && countLines(verifyLog) === 1, JSON.stringify(ran.report));
    // Changed between the check and the deployment: a different destination, then a different revision. Neither deploys.
    const tip = git(commandRoot, 'rev-parse', 'main');
    for (const change of ['target', 'revision'] as const) {
      let go!: () => void;
      const gone = new Promise<void>((r) => { go = r; });
      let reached = false;
      commandPause.at = async (point) => { if (point !== 'checkout') return; reached = true; await gone; };
      // A new ask, so it is a new request and not the last one's receipt again.
      eventLog().append({ projectId: commandProject, jobId: id, agentId, payload: { kind: 'user_text', text: 'Deploy again: ' + change } });
      const pending = submitRelease(id, 'command_deploy');
      await until(() => reached);
      if (change === 'target') await send('PATCH', '/api/settings', { settings: { [key]: JSON.stringify({ ...JSON.parse(readSettings()[key]!), destination: 'production.example.org' }) } });
      else git(commandRoot, 'commit', '-q', '--allow-empty', '-m', 'moved after the check');
      go();
      const stopped = await terminal(id, await pending);
      commandPause.at = undefined;
      check(provider + ': a ' + change + ' changed after the check is refused before deploying, with no hold', stopped.state === 'failed' && !stopped.deployStarted &&
        countLines(deployLog) === 1 && !unaccountedDeployment(db, commandProject), JSON.stringify(stopped.report));
      if (change === 'revision') git(commandRoot, 'reset', '-q', '--hard', tip);
      await deployment();
    }
    grant(id, provider, {});
    const revoked = await read(id);
    const after = await requestTool(id, 'command_deploy');
    check(provider + ': revoked, the check and the tool both deny, and nothing more runs', revoked.source === 'none' && !revoked.general &&
      after.isError === true && countLines(deployLog) === 1 && countLines(verifyLog) === 1);
    for (const who of [id, twin]) { setAgentStatus(db, 'agt_' + who, 'done'); setJobStatus(db, who, 'done'); }
  }
  await send('PATCH', '/api/settings', { settings: { [key]: null } });

  console.log('\nEnvironment-only deployment · independent fixture service');
  const dashboard = join(SCRATCH, 'dashboard-fixture');
  mkdirSync(dashboard);
  git(dashboard, 'init', '-q', '-b', 'main');
  git(dashboard, 'commit', '--allow-empty', '-m', 'dashboard');
  addProjectDir(db, commandProject, dashboard);
  const operations: string[] = [];
  let offered: EnvironmentGrant | undefined;
  const service = mock.method(environmentService, 'call', async (op: string, agentId: string, scope?: EnvironmentGrant, receipt?: string) => {
    if (!offered || offered.agentId !== agentId) throw new Error('private fixture detail');
    if (op !== 'inspect') {
      if (!scope || scope.host !== 'workflow.dev.example.com' || scope.instance !== offered.instance || !receipt) throw new Error('out of scope');
      operations.push(op);
    }
    return { restricted: true, targetVerified: true, scope: offered, completed: true, receipt };
  });
  try {
    for (const provider of ['claude', 'codex'] as const) {
      const id = 'restricted_' + provider;
      const agentId = 'agt_' + id;
      owned(id, 'developer', provider);
      grant(id, provider, {});
      setAgentName(db, agentId, 'Same Developer');
      const group = addActionGroup(db, commandProject, 'Environment ' + provider);
      const item = addActionItem(db, group.id, { name: 'Deploy fixture' });
      assignActions(db, agentId, { itemId: item.id });
      if (provider === 'claude') nextAction(db, agentId);
      working(id);
      const url = '/api/agents/' + agentId + '/commands/';
      const read = async () => (await send<DeployEligibility>('GET', url + 'eligibility')).body;
      const write = (scope: EnvironmentGrant | null, jobId = id) => send<DeployEligibility>('POST', url + 'environment', { jobId, scope });
      const n = operations.length;
      const savedOff = await send<{ agentId: string; jobId: string; autonomy: Autonomy }>('POST', '/api/agents/' + agentId + '/autonomy', { autonomy: { release: {} } });
      check(provider + ' the permission save reads back this job and agent', savedOff.status === 200 &&
        savedOff.body.agentId === agentId && savedOff.body.jobId === id && !savedOff.body.autonomy.release?.deploy);
      const noAccess = await read();
      check(provider + ' no service, configuration or grant gives no authority or receipt', !noAccess.candidate && !noAccess.general &&
        noAccess.reasons.length >= 2 && !JSON.stringify(noAccess).includes('private fixture') && !runOf(agentId));
      const scope: EnvironmentGrant = {
        agentId, projectId: commandProject, jobId: id, actionId: item.id, actionNumber: item.number, actionUpdatedAt: getActionItem(db, item.id)!.updatedAt,
        host: 'workflow.dev.example.com', instance: 'i-0123456789abcdef0', region: 'us-east-1', identity: 'fixture-dev-only',
        deployDigest: 'a'.repeat(64), verifyDigest: 'b'.repeat(64),
        repositories: [commandRoot, dashboard].map((directory) => ({ directory, branch: 'main', revision: git(directory, 'rev-parse', 'main') })),
      };
      offered = scope;
      const before = await read();
      check(provider + ' same name, different job cannot save, and absence of a grant denies without side effects',
        before.agentName === 'Same Developer' && before.agentId === agentId && (await write(scope, 'another-job')).status === 409 &&
        !!(await requestTool(id, 'command_deploy')).isError && !runOf(agentId) && n === operations.length, JSON.stringify(before));
      const saved = await write(scope);
      check(provider + ' approval is read back for this exact job and survives recovery with general deployment off',
        saved.status === 200 && !saved.body.general && saved.body.source === 'environment' && saved.body.approved?.jobId === id, JSON.stringify(saved));
      recoverAgentCommands(db);
      check(provider + ' recovered scope is unchanged', (await read()).approved?.actionId === item.id);
      for (const patch of [{ host: 'production.example.org' }, { instance: 'i-11111111111111111' }, { deployDigest: 'c'.repeat(64) },
        { verifyDigest: 'd'.repeat(64) }, { jobId: 'switched' }, { agentId: 'agt_another' }]) {
        offered = { ...scope, ...patch };
        check(provider + ' rejects changed ' + Object.keys(patch)[0], !!(await requestTool(id, 'command_deploy')).isError &&
          operations.length === n && !runOf(agentId));
      }
      offered = scope;
      for (const { directory, revision } of scope.repositories) {
        git(directory, 'commit', '--allow-empty', '-m', 'fixture drift');
        check(provider + ' rejects a moved ref in ' + directory, !!(await requestTool(id, 'command_deploy')).isError &&
          n === operations.length && !runOf(agentId));
        git(directory, 'update-ref', 'refs/heads/main', revision);
      }
      grant(id, provider, { deploy: true });
      check(provider + ' cannot fall back to general production', !!(await requestTool(id, 'command_deploy')).isError && !runOf(agentId) && n === operations.length);
      grant(id, provider, {});
      await write(null);
      check(provider + ' revoked is denied without touching the service', !!(await requestTool(id, 'command_deploy')).isError && n === operations.length && !runOf(agentId));
      await write(scope);
      if (provider === 'codex') {
        check('checking and approving do not claim an assigned Action or let it deploy early', getActionItem(db, item.id)?.status === 'assigned' &&
          !!(await requestTool(id, 'command_deploy')).isError && n === operations.length && !runOf(agentId));
        nextAction(db, agentId);
        check('claiming that exact assignment preserves its grant', (await read()).source === 'environment');
      }
      const result = await terminal(id, await submitRelease(id, 'command_deploy'));
      check(provider + ' uses only the restricted service for both operations', result.state === 'done' &&
        result.reservation?.phase === 'settled' && operations.slice(n).join() === 'deploy,verify' && !getAgent(db, agentId)!.autonomy.release?.deploy, JSON.stringify(result));
      await write(null);
      offered = undefined;
    }
  } finally {
    service.mock.restore();
    removeProjectDir(db, commandProject, dashboard);
  }

  // Optional cross-repository suite. The fixture runs the existing SSH launcher against a disposable host.
  const fixture = process.env.WORKFLOW_SSH_FIXTURE;
  if (fixture) {
    const dir = join(SCRATCH, 'wf');
    mkdirSync(dir);
    addProjectDir(db, commandProject, dashboard);
    const id = 'workflow_owner';
    const agent = 'agt_' + id;
    owned(id, 'developer', 'codex');
    grant(id, 'codex', {});
    working(id);
    const group = addActionGroup(db, commandProject, 'Workflow restricted');
    const item = addActionItem(db, group.id, { name: 'Deploy development' });
    db.prepare('UPDATE action_items SET number = 51 WHERE id = ?').run(item.id);
    assignActions(db, agent, { itemId: item.id });
    nextAction(db, agent);
    const tag = 'WF-DEV-20261228-RELEASE-07';
    const older = 'WF-DEV-20261228-RELEASE-06';
    for (const folder of [commandRoot, dashboard]) {
      git(folder, 'tag', '-a', tag, '-m', 'approved 07', 'main');
      const revision = git(folder, 'commit-tree', 'main^{tree}', '-p', 'main', '-m', 'fixture 06');
      git(folder, 'tag', '-a', older, '-m', 'approved 06', revision);
      for (const code of ['US', 'AU']) {
        git(folder, 'tag', '-a', tag.replace('DEV', code), '-m', code + ' 07', 'main');
        git(folder, 'tag', '-a', older.replace('DEV', code), '-m', code + ' 06', revision);
      }
    }
    const fixtureCall = (...args: string[]) => execFileSync('/usr/bin/python3', ['-I', '-B', fixture, ...args],
      { encoding: 'utf8', stdio: 'pipe', timeout: 20_000 });
    fixtureCall('init', dir, commandRoot, dashboard);
    const setting = deploymentKey(commandProject);
    const absent = () => !Object.hasOwn(readSettings(), setting);
    const ssh = mock.method(workflowSSH, 'run', async (args: string[], timeout: number, entry?: string) => {
      if (!absent() || timeout !== DEFAULT_DEPLOY_MINUTES * 60000) throw Error('Unexpected Workflow settings or timeout');
      return execFileSync('/usr/bin/python3', ['-I', '-B', fixture, dir, ...args],
        { input: entry ?? '', encoding: 'utf8', stdio: 'pipe', timeout: 20_000 });
    });
    const generic = mock.method(environmentService, 'call', async () => { throw Error('Unexpected generic service'); });
    const destination = 'workflow.dev.rail-pod.com';
    const script = 'ssh ubuntu@' + destination + ' /opt/railpod/ssh-launcher/pull_branch_and_deploy_release.sh';
    const marker = join(dir, 'generic-command');
    const legacy = { destination, command: script + ' --apply', verify: script + ' --verify' };
    const settings = async (values: Partial<typeof legacy> | null) => {
      const result = await send('PATCH', '/api/settings', { settings: {
        [setting]: values ? JSON.stringify({ ...legacy, ...values }) : null,
      } });
      if (result.status !== 200) throw Error('Fixture settings update failed');
    };
    const automationOrigin = 'git@railpod.github.com:RailPod/Automation.git';
    const dashboardOrigin = 'git@github.com:RailPod/Dashboard.git';
    // Only the disposable repos use these local metadata fixtures. Never contact a remote.
    for (const folder of [commandRoot, dashboard]) git(folder, 'config', 'protocol.allow', 'never');
    git(dashboard, 'remote', 'add', 'origin', dashboardOrigin);
    const delivered: string[] = [];
    const transport = mock.method(sup, 'sendMessage', (_id: string, text: string) => { delivered.push(text); return 'sent'; });
    const ops = () => readFileSync(join(dir, 'operations'), 'utf8').trim().split('\n').filter(Boolean).join(',');
    const keyOf = (time = Date.now()) => time + '-' + randomBytes(16).toString('hex');
    const ask = (text: string, key = keyOf(), synthetic = false, headers = {}) =>
      send('POST', '/api/agents/' + agent + '/message', { text, releaseRequestId: key, synthetic }, headers);
    const deploy = 'Deploy release 07 to workflow.dev';
    const blocked = async () => (await requestTool(id, 'command_deploy')).isError === true && ops() === '';
    try {
      check('Workflow fixture starts without Destination, Deployment or Verification', absent());
      grant(id, 'codex', { deploy: true });
      git(commandRoot, 'remote', 'set-url', 'origin', 'git@github.com:Other/Automation.git');
      check('Another Automation project cannot authorize Workflow', !workflowRoute(db, agent) &&
        (await ask(deploy)).status === 409 && ops() === '');
      await settings({ command: 'touch ' + marker, verify: 'touch ' + marker });
      check('The reserved host cannot run as a generic command in another project', await blocked() && !existsSync(marker));
      await settings(null);
      git(commandRoot, 'remote', 'set-url', 'origin', automationOrigin);
      git(dashboard, 'remote', 'set-url', 'origin', 'git@github.com:Other/Dashboard.git');
      check('An unrelated Dashboard cannot authorize Workflow', (await ask(deploy)).status === 409 && ops() === '');
      git(dashboard, 'remote', 'set-url', 'origin', dashboardOrigin);
      grant(id, 'codex', {});
      check('Workflow is scoped before the first request without deployment settings', workflowRoute(db, agent) &&
        !db.prepare('SELECT 1 FROM workflow_requests WHERE agent_id = ?').get(agent) && absent());
      const denied = resolveInstructions(db, agent).status;
      check('Before a request, normal deployment permission is required and no manual setup is advertised',
        denied.capabilities.deploy?.permission === 'denied' && denied.deployment.includes('workflow.dev'));
      check('Owner text without deployment permission is denied', (await ask(deploy)).status === 409 && await blocked());
      grant(id, 'codex', { deploy: true });
      check('Permission alone cannot deploy', resolveInstructions(db, agent).status.capabilities.deploy?.permission === 'allowed' && await blocked());
      check('Generic release shortcut cannot run the Workflow launcher', (await ask('/release deploy', 'a'.repeat(32))).status === 409 && await blocked());
      const grantResponse = await send('POST', '/api/agents/' + agent + '/commands/environment', { jobId: id, scope: {} });
      check('A separate environment grant cannot replace the owner request', grantResponse.status === 409 && await blocked());
      db.prepare("INSERT INTO release_review(agent_id,job_id,operations) VALUES (?,?,?)").run(agent, id, JSON.stringify(['deploy']));
      check('Effective Workflow permission supersedes stale review', (await ask(deploy)).status === 200 && !!intent(db, agent).scope);
      await ask('Cancel the deployment');
      db.prepare('DELETE FROM release_review WHERE agent_id = ?').run(agent);
      for (const text of ['Is workflow.dev ready?', 'Deploy release 07 to workflow.dev?', 'Deploy to workflow.dev',
        'Deploy release 07 or 08 to workflow.dev', 'Is release 07 on workflow.au?', 'Deploy release 09 to workflow.dev']) {
        await ask(text);
        check('No apply for ' + text, await blocked());
      }
      const forged = await ask(deploy, keyOf(), false, withToken ? { authorization: 'Bearer invalid' } : { origin: 'https://example.invalid' });
      check('Forged request refused by the normal message policy', forged.status === (withToken ? 401 : 403) && await blocked());
      for (const response of [await ask(deploy, keyOf(), true), await ask(deploy, keyOf(), false, releaseScopeHeaders(agent))]) {
        check('Synthetic or agent request refused', response.status >= 400 && await blocked());
      }
      db.prepare('UPDATE action_groups SET held = 1 WHERE id = ?').run(group.id);
      check('Held Action is independent of an explicit deployment', (await ask(deploy)).status === 200 && ops() === '');
      db.prepare('UPDATE action_groups SET held = 0 WHERE id = ?').run(group.id);
      await settings({ destination: 'workflow.rail-pod.com' });
      check('Legacy destination cannot redirect Workflow', (await ask(deploy)).status === 200 && intent(db, agent).scope?.host === destination);
      for (const field of ['command', 'verify']) {
        await settings({ [field]: 'touch ' + marker });
        check('Legacy ' + field + ' ignored without a generic command', (await ask(deploy)).status === 200 && ops() === '' && !existsSync(marker));
      }
      await settings(null);
      await ask('Cancel the deployment');
      const original = git(dashboard, 'rev-parse', 'refs/tags/' + tag);
      git(dashboard, 'update-ref', '-d', 'refs/tags/' + tag);
      check('Missing local tag does not invalidate selected revisions', (await ask(deploy)).status === 200 && !!intent(db,agent).scope && ops() === '');
      git(dashboard, 'update-ref', 'refs/tags/' + tag, original);
      const authorized = async () => {
        const key = keyOf();
        const sent = await ask(deploy, key);
        if (sent.status !== 200) throw Error('workflow message failed ' + JSON.stringify(sent));
        return key;
      };
      await authorized();
      grant(id, 'codex', {});
      check('Revocation before command stops execution', await blocked());
      grant(id, 'codex', { deploy: true });
      check('Restoring permission cannot revive a stale request', await blocked());
      const abandoned = await authorized();
      db.prepare("UPDATE workflow_requests SET boot = 'previous' WHERE message = ?").run(abandoned);
      check('Unclaimed instruction survives a restart without automatic execution', intent(db, agent).message === abandoned && ops() === '');
      const expired = await authorized();
      db.prepare('UPDATE workflow_requests SET started = started - 301 WHERE message = ?').run(expired);
      check('Delayed instruction remains pending', intent(db, agent).message === expired && ops() === '');
      await authorized();
      await settings({ destination: 'elsewhere.example', command: 'touch ' + marker, verify: 'touch ' + marker });
      check('Changed settings cannot fall through to a general deployment', !!intent(db, agent).scope && !existsSync(marker));
      await settings({});
      await authorized();
      await settings({ verify: 'touch ' + marker });
      check('Legacy verification change does not affect Workflow', !!intent(db, agent).scope && !existsSync(marker));
      await settings(null);
      await authorized();
      git(dashboard, 'remote', 'set-url', 'origin', 'git@github.com:Other/Dashboard.git');
      check('Project drift keeps the pending request out of generic deployment', workflowRoute(db, agent) && await blocked());
      git(dashboard, 'remote', 'set-url', 'origin', dashboardOrigin);
      await authorized();
      await ask('What is the status?');
      check('Status does not execute or cancel a pending request', !!intent(db, agent).scope && ops() === '');
      await ask('Cancel the deployment');
      check('Explicit cancellation stops a pending deployment', await blocked());
      await authorized();
      const oid = git(dashboard, 'rev-parse', 'refs/tags/' + tag);
      git(dashboard, 'tag', '-f', '-a', tag, '-m', 'fixture replacement', tag + '^{commit}');
      check('Re-annotating a tag does not change selected commits', !!intent(db,agent).scope && ops() === '');
      git(dashboard, 'update-ref', 'refs/tags/' + tag, oid);
      await authorized();
      db.prepare('UPDATE action_groups SET held = 1 WHERE id = ?').run(group.id);
      check('Action hold leaves a pending request intact without unholding the group',
        !!intent(db, agent).scope && db.prepare('SELECT held FROM action_groups WHERE id = ?').get(group.id)?.held === 1 && ops() === '');
      db.prepare('UPDATE action_groups SET held = 0 WHERE id = ?').run(group.id);
      await authorized();
      const modified = git(commandRoot, 'rev-parse', 'refs/remotes/origin/master');
      git(commandRoot, 'update-ref', 'refs/remotes/origin/master', 'main');
      check('Lost launcher refuses SSH', await blocked());
      git(commandRoot, 'update-ref', 'refs/remotes/origin/master', modified);
      let writes = 0;
      onSettingsChanged(keys => { if (keys.includes(setting)) writes++; });
      check('First successful request starts with no deployment settings', absent());
      const key = await authorized();
      check('The agent cannot override the owner tag, host or command', !!(await requestTool(id, 'command_deploy',
        { tag: older, destination: 'elsewhere.example', command: 'touch ' + marker })).isError && ops() === '');
      const count = delivered.length;
      await ask(deploy, key);
      check('Repeated owner message is delivered without implicit execution', count + 1 === delivered.length && ops() === '');
      const first = await terminal(id, await submitRelease(id, 'command_deploy'));
      const receipt = await submitRelease(id, 'command_status', { id: first.id, wait: true });
      check('One 07 apply and verification with exact paired revisions and sanitized receipt', first.state === 'done' &&
        [commandRoot, dashboard].every(p => receipt.report.join().includes(git(p, 'rev-parse', tag + '^{commit}'))) &&
        !JSON.stringify(receipt).includes(apiToken) && receipt.report.join().includes('canary') && ops() === 'apply-07,verify-07', JSON.stringify(first));
      const duplicate = await ask(deploy, key);
      check('Repeating a completed request creates a new pending selection', duplicate.status === 200 && intent(db, agent).message !== key);
      check('Status polling never triggers apply', (await submitRelease(id,'command_status',{id:first.id})).id === first.id && ops() === 'apply-07,verify-07');
      db.prepare("UPDATE workflow_requests SET generation = ? WHERE receipt = ?").run('b'.repeat(32), first.id);
      grant(id, 'codex', {});
      const historical = await submitRelease(id, 'command_status', { id: first.id });
      check('Historical receipts remain readable after revocation without SSH', historical.id === first.id &&
        historical.report.join() === receipt.report.join() && ops() === 'apply-07,verify-07');
      grant(id, 'codex', { deploy: true });
      const installed = (run: CommandRun) => /installed ([a-f0-9]{64})/.exec(run.report.join())?.[1];
      const request = async (n: string) => {
        const response = await ask('Deploy release ' + n + ' to workflow.dev');
        if (response.status !== 200) throw Error('Request refused ' + JSON.stringify(response));
        const run = await terminal(id, await submitRelease(id, 'command_deploy'));
        await submitRelease(id, 'command_status', { id: run.id, wait: true });
        return run;
      };
      const repeat = await request('07');
      check('Fresh request deploys 07 again', repeat.state === 'done' &&
        repeat.report.join().includes('deployed · restarts 3') && installed(repeat) === installed(first), JSON.stringify(repeat));
      const old = await request('06');
      const back = await request('07');
      const sequence = 'apply-07,verify-07,apply-07,verify-07,apply-06,verify-06,apply-07,verify-07';
      check('Explicit older version and return verify exact installed content', old.state === 'done' && back.state === 'done' &&
        !!installed(old) && installed(old) !== installed(first) && installed(back) === installed(first) && ops() === sequence, ops());
      db.prepare("UPDATE action_items SET status = 'closed' WHERE id = ?").run(item.id);
      const second = addActionItem(db, group.id, { name: 'Later eligible release' });
      db.prepare('UPDATE action_items SET number = 74 WHERE id = ?').run(second.id);
      assignActions(db, agent, { itemId: second.id });
      nextAction(db, agent);
      writeFileSync(join(dir, 'fail-verify'), '');
      const laterRun = await request('06');
      check('Later eligible release without reconfiguration, failed verification stays held', laterRun.state === 'failed' &&
        laterRun.reservation?.phase === 'uncertain' && !JSON.stringify(laterRun).includes('PRIVATE_MARKER') && ops() === sequence + ',apply-06,verify-06', JSON.stringify(laterRun));
      rmSync(join(dir, 'fail-verify'));
      const pinned = git(dashboard, 'rev-parse', 'refs/tags/' + older);
      git(dashboard, 'update-ref', 'refs/tags/' + older, original);
      check('A changed local tag cannot retarget verification', intent(db, agent, laterRun.id).scope?.repositories[1]?.revision === git(dashboard, 'rev-parse', pinned + '^{commit}') && ops() === sequence + ',apply-06,verify-06');
      git(dashboard, 'update-ref', 'refs/tags/' + older, pinned);
      // Simulate a daemon loss with a persisted reservation and exercise the startup follower.
      laterRun.state = 'running';
      laterRun.reservation!.phase = 'verifying';
      saveCommand(db, agent, commandProject, laterRun);
      db.prepare("UPDATE release_requests SET state = 'running' WHERE id = ?").run(laterRun.id);
      recoverAgentCommands(db);
      recoverReleaseRequests(db);
      const stopFollow = followDeployments(db, () => false);
      const settled = await until(() => readCommand(db, agent, laterRun.id)?.state === 'done');
      stopFollow();
      check('Interrupted deployment followed by verification only', settled && ops() === sequence + ',apply-06,verify-06,verify-06', ops());
      check('No saved or transient deployment settings across apply, repeat, reinstall, return and recovery',
        absent() && writes === 0 && ssh.mock.callCount() === 11);
      let activeId = second.id;
      for (const [region, host, workers] of [['au', 'workflow.au.rail-pod.com', 2], ['us', 'workflow.rail-pod.com', 4]] as const) {
        db.prepare("UPDATE action_items SET status = 'closed' WHERE id = ?").run(activeId);
        const action = addActionItem(db, group.id, { name: 'Deploy Workflow ' + region.toUpperCase() });
        activeId = action.id;
        assignActions(db, agent, { itemId: action.id });
        nextAction(db, agent);
        const message = 'Deploy release 07 to workflow.' + region;
        const requestKey = keyOf();
        const before = ops();
        check(region + ' Action title and old ID do not dictate target', (await ask(deploy)).status === 200 &&
          (await ask(message, key)).status === 200 && ops() === before);
        check(region + ' owner request accepted', (await ask(message, requestKey)).status === 200);
        const received = delivered.length;
        await ask(message, requestKey);
        check(region + ' repeat delivered without automatic execution', delivered.length === received + 1 && ops() === before);
        writeFileSync(join(dir, 'wrong-region'), '');
        const applied = await terminal(id, await submitRelease(id, 'command_deploy'));
        rmSync(join(dir, 'wrong-region'));
        const prefix = before + ',' + region + '-apply-07,' + region + '-verify-07';
        check(region + ' reports differing region metadata without redirecting the deployment',
          applied.state === 'done' && applied.reservation?.phase === 'settled' && ops() === prefix &&
          applied.report.join().includes('reported region ' + (region === 'au' ? 'us-east-1' : 'ap-southeast-2')), JSON.stringify(applied));
        const result = await submitRelease(id, 'command_status', { id: applied.id, wait: true });
        const evidence = result.report.join();
        check(region + ' verifies the requested host and receipt only', String(result.state) === 'succeeded' &&
          ops() === prefix && result.reservation?.destination === host &&
          [host, 'tooling ' + modified, 'launcher current', 'no backup requested', 'restarts ' + (workers + 1),
            workers + ' healthy workers', 'Node and Python', 'HTTPS and canary', tag.replace('DEV', region.toUpperCase())]
            .every(value => evidence.includes(value)), JSON.stringify(result));
        const duplicate = await ask(message, requestKey);
        check(region + ' repeated message leaves the original receipt intact', duplicate.status === 200 &&
          (await submitRelease(id,'command_status',{id:result.id})).id === result.id && ops() === prefix);
      }
      db.prepare("UPDATE action_items SET status = 'closed' WHERE id = ?").run(activeId);
      const beforeChat = ops();
      check('Production accepts a request without an Action', (await ask('Deploy release 07 to workflow.us')).status === 200 &&
        intent(db, agent).scope?.actionId === null && ops() === beforeChat);
      const direct = await request('07');
      check('DEV numbered shortcut works without an Action', direct.state === 'done' &&
        ops() === beforeChat + ',apply-07,verify-07' &&
        db.prepare('SELECT action_id FROM release_requests WHERE id = ?').get(direct.id)?.action_id === null);
      const chat = (text: string) => eventLog().append({ projectId: commandProject, jobId: id, agentId: agent,
        payload: { kind: 'user_text', text } });
      chat('Please deploy release 06 to workflow.dev and check the workers.');
      const selected = { workflowDevRelease: '06' };
      const timeout = releaseToolWait.ms;
      releaseToolWait.ms = 0;
      const submitted = await submitRelease(id, 'command_deploy', selected);
      const queued = await submitRelease(id, 'command_deploy', selected);
      releaseToolWait.ms = timeout;
      check('Concurrent repeats queue by destination', queued.state === 'queued' && queued.current?.includes(destination) === true);
      const chatRun = await terminal(id, submitted);
      const replay = await terminal(id, queued);
      check('Repeated DEV chat runs have separate receipts without an Action',
        chatRun.state === 'done' && replay.state === 'done' && replay.id !== chatRun.id && ops() === beforeChat + ',apply-07,verify-07,apply-06,verify-06,apply-06,verify-06');
      check('The same request cannot be retargeted', !!(await requestTool(id, 'command_deploy', { workflowDevRelease: '07' })).isError);
      chat('Please deploy release 07 to workflow.dev');
      grant(id, 'codex', {});
      check('Direct DEV chat still requires deployment permission', !!(await requestTool(id, 'command_deploy',
        { workflowDevRelease: '07' })).isError && ops() === beforeChat + ',apply-07,verify-07,apply-06,verify-06,apply-06,verify-06');
      grant(id, 'codex', { commit: true, deploy: true });
      const baselineOps = ops();
      for (const question of ['Did release 07 deploy?', '"Deploy release 07 to workflow.dev"', 'Do not deploy release 07']) {
        chat(question);
        check('No Workflow operation for ' + question, !!(await requestTool(id, 'command_deploy',
          { workflowTarget: 'dev', workflowRelease: '7' })).isError && ops() === baselineOps);
      }
      chat('Commit my changes and deploy release 7 to workflow.dev without merging or pushing.');
      const combined = { steps: ['commit','deploy'], exclude: ['merge','push','cleanup'], workflowTarget: 'dev', workflowRelease: '7' };
      const before = git(commandRoot, 'rev-parse', 'main');
      writeFileSync(join(commandWorktree(id), 'combined.txt'), 'commit this file only');
      git(commandWorktree(id), 'add', '--', 'combined.txt');
      const combinedRun = await terminal(id, await submitRelease(id, 'command_finalize', combined));
      check('Combined commit and deployment omit merge, push and cleanup',
        combinedRun.state === 'done' && !!combinedRun.progress?.commits[id] && !combinedRun.progress?.verified &&
        git(commandRoot, 'rev-parse', 'main') === before && existsSync(commandWorktree(id)) &&
        ops() === baselineOps + ',apply-07,verify-07', JSON.stringify(combinedRun));
      check('Workflow never ran a generic deployment or verification', !existsSync(marker) && generic.mock.callCount() === 0);
    } finally {
      git(commandRoot, 'remote', 'set-url', 'origin', commandBare);
      for (const folder of [commandRoot, dashboard]) git(folder, 'config', '--unset', 'protocol.allow');
      generic.mock.restore();
      ssh.mock.restore();
      transport.mock.restore();
      removeProjectDir(db, commandProject, dashboard);
    }
  }

  owned('release_stale');
  grant('release_stale', 'claude', ALL);
  await send('PATCH', '/api/settings', { settings: { [key]: null } });
  writeFileSync(join(commandWorktree('release_stale'), 'unreviewed.txt'), 'local work\n');
  const blocker = await requestTool('release_stale', 'command_finalize', { deploy: true });
  check('a release with missing configuration and unreviewed changes identifies both before mutating',
    blocker.isError === true && /Configure deployment/.test(blocker.content[0]!.text) && /changes need review/.test(blocker.content[0]!.text));

  owned('cmd_reject');
  const hook = join(commandBare, 'hooks', 'pre-receive');
  writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const rejectPlan = await proposal('cmd_reject', 'finalize');
  const beforeReject = commandOrigin();
  const rejected = await finishCommand('cmd_reject', (await launch('cmd_reject', rejectPlan.body.confirmation)).body);
  rmSync(hook);
  check('a rejected push keeps the local merge and source worktree', rejected.state === 'failed' &&
    commandOrigin() === beforeReject && gitOk(commandRoot, 'show', 'main:cmd_reject.txt') && existsSync(commandWorktree('cmd_reject')));
  saveCommand(db, 'agt_cmd_failure', commandProject, { ...failedDeploy, id: 'interrupted-fixture', state: 'running', current: 'Deploying' });
  recoverAgentCommands(db);
  check('interrupted commands are reported after restart and never replayed', readCommand(db, 'agt_cmd_failure', 'interrupted-fixture')?.state === 'interrupted');

  // ───────────────────────────────────────────────────────────────────────────
  await until(() => sup.slots.used === 0);
  await app.close();
  for (const p of [ROOT, BARE, OTHER, OLD_DB, SCRATCH]) rmSync(p, { recursive: true, force: true });
  console.log(
    failures === 0
      ? `\nAmendment 219 finish: PASS — ${checks} checks: when a job is done its agents' steps run in order, commit, test, merge, push, clean up, each only after the one before worked or was off; a failing or missing test stops the rest with the output's tail on the card; the push goes to origin and is never forced; the clean-up keeps the job and its agents and refuses an unmerged branch, and a message afterwards puts the folder back; the old mergeWhenDone reads as merge + clean up; a finish runs once, one at a time per job, stops when an agent starts again and refuses a branch that moved after its tests; a message sent meanwhile waits and goes after it; a test is its shell's exit, its group killed then and on shutdown, with no CONDUCTOR_* in its env; a push never takes commits of yours; one a stop cut short is recorded interrupted on boot, at the step it was at.\n`
      : `\nAmendment 219 finish: FAIL — ${failures} of ${checks} check(s) failed.\n`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('verify crashed', err);
  for (const p of [ROOT, BARE, OTHER, OLD_DB, SCRATCH]) rmSync(p, { recursive: true, force: true });
  process.exit(1);
});
