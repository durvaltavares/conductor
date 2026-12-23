import { deploymentKey, type AgentCommand, type CommandPlan, type CommandRun } from '@conductor/shared';
import { WorkspaceStore } from '../workspace/store.js';
import { failedStep, recoverAgentCommands, readCommand, saveCommand } from './agent-commands.js';
import { recoverReleaseRequests } from './release-requests.js';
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
 * If interrupted: lsof -ti :7817 | xargs kill -9
 */

import { fakeClaudeOutcome } from './verify-turn-fixture.js';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import type { Options, Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { Alert, Autonomy, BranchActionResult, BranchMergePreview, WhenDone } from '@conductor/shared';
import { build } from '../index.js';
import { migrate, openDb } from '../db/index.js';
import { eventLog } from '../eventlog.js';
import { modelSources } from './models.js';
import { sdk } from './runner.js';
import { alerts } from './alerts.js';
import { cleanedByFinish, finishAlerts, finishJob, NO_TEST_COMMAND, recoverFinishes, runTestCommand, STARTED_AGAIN, stopRunningTests, testEnv } from './finish.js';
import { DEFAULT_AUTONOMY, getAgent, getJob, insertAgent, insertJob, setAgentAutonomy, setAgentStatus, setJobStatus } from './store.js';
import { FINISH_WAIT_NOTE, supervisor } from './supervisor.js';
import { serveCodexGithub } from './backends/codex-github.js';

modelSources.gateway = () => Promise.reject(new Error('verify asked the real model API'));
modelSources.claudeCode = () => Promise.reject(new Error('verify started a real Claude Code'));

const PORT = 7817;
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
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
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
    ...getAgent(db, pushAgentId)!.autonomy, mode: 'bypassPermissions', allowGithub: true, whenDone: push ? { push: true } : {},
  });
  configurePush(true);
  git(ROOT, 'remote', 'set-url', 'origin', 'https://github.com/example/finish-verify.git');
  const github = await serveCodexGithub(db, {
    agentId: pushAgentId, jobId: 'job_p2', projectId, worktreePath: wt('job_p2'), model: 'gpt-5',
    autonomy: getAgent(db, pushAgentId)!.autonomy, spentUsd: 0,
  });
  const githubCall = async (name: string, args = {}) => {
    const response = await fetch(github.url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    return (await response.json() as { result: { isError?: boolean; content: { text: string }[] } }).result;
  };
  try {
    const deferred = await githubCall('github_push');
    check('GitHub push defers to When done with no extra approval or immediate push', !deferred.isError &&
      deferred.content[0]!.text.includes('No push has run from this call'));
    configurePush(false);
    writeFileSync(join(wt('job_p2'), 'github-permission.txt'), 'Allowed\n');
    const committed = await githubCall('github_commit', { message: 'GitHub permission check', paths: ['github-permission.txt'] });
    check('Allow GitHub authorizes a commit directly', !committed.isError &&
      git(wt('job_p2'), 'log', '-1', '--format=%s') === 'GitHub permission check');
    setAgentAutonomy(db, pushAgentId, { ...getAgent(db, pushAgentId)!.autonomy, allowGithub: false });
    for (const name of ['github_commit', 'github_open_pull_request', 'github_push']) {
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
  check('sent while Test runs: taken, not refused', midFinish !== undefined && firstAnswer === 'resumed' && secondAnswer === 'resumed', `${firstAnswer} ${secondAnswer}`);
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
  const allowRelease = (id: string) => setAgentAutonomy(db, `agt_${id}`, {
    ...DEFAULT_AUTONOMY, release: { finalize: true, deploy: true, cleanup: true },
  });
  const decision = (id: string, approve: boolean) => send<CommandRun>('POST', `/api/release-requests/${id}/decide`, { approve });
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
  for (const provider of ['claude', 'codex'] as const) {
    const id = `release_${provider}`;
    const agentId = `agt_${id}`;
    owned(id, 'developer', provider);
    const listed = await send<{ result: { tools: { name: string }[] } }>('POST', `/mcp/agents/${agentId}`, {
      jsonrpc: '2.0', id: 1, method: 'tools/list',
    });
    check(`${provider} discovers all five scoped tools`, listed.body.result.tools.filter((tool) => tool.name.startsWith('command_')).length === 5);
    setAgentAutonomy(db, agentId, { ...DEFAULT_AUTONOMY, ...(provider === 'codex' ? { allowGithub: true, allowNetwork: true } : {}) });
    check(`${provider} needs explicit release permission`, (await requestTool(id, 'command_finalize')).content[0]!.text.includes('Allow Finalize'));
    allowRelease(id);
    check(`${provider} refuses model-supplied consent or script`, !!(await requestTool(id, 'command_finalize', { approved: true, script: 'exit 0' })).isError);
    const group = addActionGroup(db, commandProject, `Release ${provider}`);
    const item = addActionItem(db, group.id, { name: 'Release the fixture' });
    assignActions(db, agentId, { itemId: item.id });
    nextAction(db, agentId);
    setAgentStatus(db, agentId, 'working');
    setJobStatus(db, id, 'working');
    const before = commandOrigin();
    const previewOnly = await submitRelease(id, 'command_preview_cleanup') as unknown as CommandPlan;
    check(`${provider} preview creates no release receipt and preserves unmerged work`, previewOnly.skipped.length === 1 &&
      (await requestTool(id, 'command_status')).isError === true && commandOrigin() === before);
    const pending = await submitRelease(id, 'command_finalize', { deploy: true, cleanup: true });
    const duplicate = await submitRelease(id, 'command_finalize', { deploy: true, cleanup: true });
    check(`${provider} duplicate calls return one plan in Needs You`, pending.state === 'awaiting_approval' && duplicate.id === pending.id &&
      alerts().list().some((alert) => alert.release?.id === pending.id) && getActionItem(db, item.id)?.release?.id === pending.id);
    check(`${provider} waits to advance or close its Action`, !!(await requestTool(id, 'action_next')).isError &&
      !!(await requestTool(id, 'action_close', { number: item.number, summary: 'premature' })).isError);
    const approved = await decision(pending.id, true);
    await settle(650);
    check(`${provider} approval queues without touching live work; cannot be replayed`, approved.body.state === 'queued' &&
      (await decision(pending.id, true)).status === 409 && commandOrigin() === before && existsSync(commandWorktree(id)));
    setAgentStatus(db, agentId, 'done');
    setJobStatus(db, id, 'done');
    const ran = await terminal(id, pending);
    check(`${provider} finalizes, verifies origin, deploys, verifies and cleans the exact worktree`, ran.state === 'done' &&
      ran.report.some((line) => line.startsWith('Pushed and verified')) && ran.report.some((line) => line.startsWith('Verify deployment') && line.endsWith('passed.')) &&
      ran.report.some((line) => line.startsWith('Removed refs/heads/')) && commandOrigin() === git(commandRoot, 'rev-parse', 'main') &&
      !existsSync(commandWorktree(id)) && keptCommand(id), JSON.stringify(ran));
    check(`${provider} report is in the originating transcript and Action only`,
      eventLog().forAgent(agentId).some((event) => event.payload.kind === 'user_text' && event.payload.text.includes(ran.id)) &&
      getActionItem(db, item.id)?.release?.state === 'done' && (await requestTool('cmd_one', 'command_status', { id: ran.id })).isError === true &&
      (await requestTool(id, 'command_status', { id: ran.id }, 'cmd_one')).isError === true);
  }

  // Amendment 249: an agent you let run releases autonomously asks no one, as a typed /release does.
  owned('release_auto');
  const setAuto = (on: boolean) => send<{ autonomy: { releaseAutonomous?: boolean } }>('POST', '/api/agents/agt_release_auto/autonomy', { autonomy: { releaseAutonomous: on } });
  allowRelease('release_auto');
  const autoOn = await setAuto(true);
  check('Run releases autonomously is kept as the agent\'s, beside its release permissions', autoOn.status === 200 && autoOn.body.autonomy.releaseAutonomous === true &&
    getAgent(db, 'agt_release_auto')?.autonomy.release?.deploy === true, JSON.stringify(autoOn.body));
  const auto = await submitRelease('release_auto', 'command_finalize');
  check('with it on, an agent\'s own release request is queued, with nothing in Needs You', auto.state === 'queued' &&
    !alerts().list().some((alert) => alert.release?.id === auto.id), JSON.stringify(auto));
  const autoDone = await terminal('release_auto', auto);
  check('and runs by itself once its turn has ended', autoDone.state === 'done' && autoDone.report.some((line) => line.startsWith('Pushed and verified')), JSON.stringify(autoDone));
  const autoOff = await setAuto(false);
  check('turned off, it is not stored at all, and the release permissions stay', autoOff.status === 200 && !('releaseAutonomous' in autoOff.body.autonomy) &&
    getAgent(db, 'agt_release_auto')?.autonomy.release?.deploy === true);

  owned('release_intent');
  allowRelease('release_intent');
  const releaseMessage = { text: '/release finalize', releaseRequestId: '01'.repeat(16) };
  const direct = await send<{ command: CommandRun }>('POST', '/api/agents/agt_release_intent/message', releaseMessage);
  check('the exact direct chat intent queues a clean scoped plan without asking again', direct.body.command.state === 'queued');
  const directDone = await terminal('release_intent', direct.body.command);
  const replay = await send<{ command: CommandRun }>('POST', '/api/agents/agt_release_intent/message', releaseMessage);
  check('an exact user-message replay returns the original receipt', directDone.state === 'done' &&
    replay.body.command.id === directDone.id && replay.body.command.state === 'done');
  setAgentStatus(db, 'agt_release_intent', 'working');
  setJobStatus(db, 'release_intent', 'working');
  const liveCleanup = await submitRelease('release_intent', 'command_safe_cleanup');
  await decision(liveCleanup.id, true);
  await settle(600);
  check('standalone cleanup can be requested while working but cannot remove a live worktree',
    readCommand(db, 'agt_release_intent', liveCleanup.id)?.state === 'queued' && existsSync(commandWorktree('release_intent')));
  setAgentStatus(db, 'agt_release_intent', 'done');
  setJobStatus(db, 'release_intent', 'done');
  check('settling a scoped cleanup deletes only the confirmed disposable checkout',
    (await terminal('release_intent', liveCleanup)).state === 'done' && !existsSync(commandWorktree('release_intent')) &&
    keptCommand('release_intent'));

  owned('release_readonly', 'reviewer');
  allowRelease('release_readonly');
  check('a release permission cannot grant write access to a reader',
    (await requestTool('release_readonly', 'command_finalize')).content[0]!.text.includes('read-only'));
  owned('release_helper');
  allowRelease('release_helper');
  db.prepare('UPDATE agents SET parent_id = ? WHERE id = ?').run('agt_release_intent', 'agt_release_helper');
  check('a helper cannot borrow release authority',
    (await requestTool('release_helper', 'command_finalize')).content[0]!.text.includes('owner of an exclusive job'));

  owned('release_badverify');
  allowRelease('release_badverify');
  await send('PATCH', '/api/settings', { settings: { [key]: JSON.stringify({
    destination: 'local fixture', command: 'test -n "$CONDUCTOR_DEPLOY_REVISION"', verify: 'exit 5',
  }) } });
  const badVerify = await submitRelease('release_badverify', 'command_finalize', { deploy: true, cleanup: true });
  owned('release_competing');
  const competing = await proposal('release_competing', 'finalize');
  check('a user-operated command cannot start a second workflow while the project has a release plan',
    Boolean(competing.body.confirmation) && (await launch('release_competing', competing.body.confirmation)).status === 409);
  await decision(badVerify.id, true);
  const badResult = await terminal('release_badverify', badVerify);
  check('failed deployment verification stops the sequence before cleanup', badResult.state === 'failed' &&
    badResult.report.some((line) => line.includes('Verify deployment') && line.includes('exit 5')) &&
    existsSync(commandWorktree('release_badverify')));

  owned('release_stale');
  allowRelease('release_stale');
  writeFileSync(join(commandWorktree('release_stale'), 'review.txt'), 'approved scope\n');
  git(commandWorktree('release_stale'), 'add', '--', 'review.txt');
  const stale = await send<{ command: CommandRun }>('POST', '/api/agents/agt_release_stale/message',
    { text: '/release finalize', releaseRequestId: '02'.repeat(16) });
  check('even a direct request needs confirmation of exact staged paths', stale.body.command.state === 'awaiting_approval' &&
    stale.body.command.plan.eligible[0]?.stagedPaths?.join() === 'review.txt');
  writeFileSync(join(commandWorktree('release_stale'), 'review.txt'), 'scope changed\n');
  git(commandWorktree('release_stale'), 'add', '--', 'review.txt');
  await decision(stale.body.command.id, true);
  const staleDone = await terminal('release_stale', stale.body.command);
  check('the reviewed index cannot be replaced after proposal', staleDone.state === 'failed' &&
    staleDone.report.join().includes('changed') && !gitOk(commandRoot, 'show', 'main:review.txt'));
  setAgentStatus(db, 'agt_release_stale', 'working');
  setJobStatus(db, 'release_stale', 'working');
  const queuedRestart = await submitRelease('release_stale', 'command_finalize');
  await decision(queuedRestart.id, true);
  recoverReleaseRequests(db);
  check('restart interrupts an approved queue with no side effects and no approval replay',
    readCommand(db, 'agt_release_stale', queuedRestart.id)?.state === 'interrupted' && (await decision(queuedRestart.id, true)).status === 409);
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
