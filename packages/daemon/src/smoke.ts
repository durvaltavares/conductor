/**
 * W0 smoke test — the I1 gate, automated.
 *
 * W0 OWNS THIS FILE.
 *   pnpm --filter @conductor/daemon smoke
 *
 * Proves the chain every track depends on:
 *   1. daemon boots, migrations apply, routes auto-register
 *   2. a WS client subscribing at since=0 gets `hello` + a snapshot
 *   3. appended events reach that client, coalesced, in seq order
 *   4. a client reconnecting with a cursor gets ONLY the gap (lossless replay),
 *      then the whole-list frames, which the log does not carry
 *   5. snapshot contributors compose without a shared function
 *
 * If this fails, no track's work can be trusted. Run it before every merge.
 */

import { request as httpRequest } from 'node:http';
import Fastify from 'fastify';
import { checkOrigin, UpdateChecks } from './updates.js';
import { build } from './index.js';
import { refuseNonLocal } from './guard.js';
import { dbPath, migrate, openDb, openMemoryDb } from './db/index.js';
import { allowHome, conductorHome, declineHome, decideAtBoot, resetStorageForTest, saveMemoryHome } from './storage.js';
import { forgetSettings, patchSettings, readSettings } from './settings.js';
import { askFirst } from './setup.js';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventLog, eventLog } from './eventlog.js';
import { registerSnapshotContributor } from './hub.js';
import { trafficHistory } from './routes/traffic.js';
import healthRoutes from './routes/health.js';
import { balanceCorrection, balanceSources, readBalance } from './session/balance.js';
import { allowanceAccount, pruneAllowanceHistory, readAllowanceHistory, recordAllowance, subscriptionAllowance, syncGatewayAllowanceBudget, type AllowanceCycle } from './session/allowance-history.js';
import { codexRuntime } from './session/backends/codex-client.js';
import { modelSources } from './session/models.js';
import { setDayClock } from './session/store.js';
import { UsageCache } from './session/usage-cache.js';
import { DEFAULT_PORT, GATEWAY_BUDGET_KEY, MONTH_CORRECTION_KEY, parseMonthCorrection, type Alert, type ClaudeUsageResponse, type CodexUsageResponse, type CodexUsageWindow, type EventPayload, type GatewayAllowanceHistory, type Job, type ServerFrame, type TrafficHistory } from '@conductor/shared';

const PORT = 7799;
const SETUP_PORT = 7798;
let failures = 0;

function check(label: string, cond: boolean, detail = ''): void {
  if (cond) {
    console.log(`  ✓ ${label}`);
  } else {
    failures += 1;
    console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

/**
 * Collects frames from one WS connection.
 *
 * `waitIdle()` must hand back a FRESH promise each call — a single shared
 * promise resolves once and every later await returns instantly, which silently
 * makes the assertions pass against zero data.
 */
function connect(since: number): Promise<{
  frames: ServerFrame[];
  close: () => void;
  waitIdle: () => Promise<void>;
}> {
  return new Promise((resolve, reject) => {
    const frames: ServerFrame[] = [];
    const socket = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);

    let idleTimer: NodeJS.Timeout | null = null;
    let resolveIdle: (() => void) | null = null;

    const armIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        resolveIdle?.();
        resolveIdle = null;
      }, 400);
    };

    const waitIdle = () =>
      new Promise<void>((r) => {
        resolveIdle = r;
        armIdle();
      });

    socket.onopen = () => {
      socket.send(JSON.stringify({ type: 'subscribe', since }));
      resolve({ frames, close: () => socket.close(), waitIdle });
    };
    socket.onmessage = (ev) => {
      frames.push(JSON.parse(String(ev.data)) as ServerFrame);
      armIdle();
    };
    socket.onerror = () => reject(new Error('ws error'));
  });
}

const scope = { projectId: 'prj_smoke', jobId: 'job_smoke', agentId: 'agt_smoke' };

function checkTraffic(): void {
  const db = openMemoryDb();
  const log = new EventLog(db);
  const now = Date.parse('2026-12-04T12:32:45.000Z');
  const add = (offset: number, payload: EventPayload) =>
    log.append({ ...scope, ts: new Date(now + offset).toISOString(), payload });
  add(-15_000, { kind: 'usage', costUsd: 0, inputTokens: 900, outputTokens: 400,
    traffic: { provider: 'codex', input: 10, output: 5 } });
  add(-10_000, { kind: 'usage', costUsd: 0, inputTokens: 920, outputTokens: 410,
    traffic: { provider: 'codex', input: 20, output: 10 } });
  add(-5_000, { kind: 'usage', costUsd: 0, inputTokens: 200, outputTokens: 100,
    traffic: { provider: 'claude', input: 40, output: 20 } });
  add(-2_000, { kind: 'usage', costUsd: 0, inputTokens: 500, outputTokens: 100 });
  add(-1_500, { kind: 'api_retry', attempt: 1, maxRetries: 3, delayMs: 1000,
    cause: 'server', httpStatus: 503, error: 'unavailable' });
  add(-1_000, { kind: 'user_text', text: 'Do the work.' });
  add(0, { kind: 'text', text: 'Working on it.' });
  add(1, { kind: 'text', text: 'Future.' });
  add(-60 * 60_000, { kind: 'text', text: 'Earlier.' });
  const report = trafficHistory(db, now);
  const codex = report.points.find((p) => p.provider === 'codex');
  const claude = report.points.find((p) => p.provider === 'claude');
  const legacy = report.points.find((p) => p.provider === 'unknown');
  const activity = report.points.find((p) => p.provider === null);
  check('traffic buckets sum reported token deltas per provider', codex?.input === 30 && codex.output === 15 &&
    codex.reports === 2 && claude?.input === 40 && claude.output === 20);
  check('legacy usage counts as a report without inferring tokens from running totals',
    legacy?.reports === 1 && legacy.input === 0 && legacy.output === 0 && legacy.retries === 1);
  check('Conductor activity is separate and limited to the rolling window',
    report.end - report.start === 60 * 60_000 && activity?.messages === 1 && activity.replies === 1 && report.points.length === 4);
  const fixed = trafficHistory(db, now, { start: now - 15_000, end: now });
  check('the custom interval includes its start and excludes its end',
    fixed.start === now - 15_000 && fixed.bucketMs === 60_000 && fixed.points.every((point) => point.minute === fixed.start) &&
    fixed.points.find((point) => point.provider === null)?.replies === 0);
  const day = trafficHistory(db, now, { start: now - 24 * 60 * 60_000, end: now });
  check('longer traffic ranges use wider buckets', day.bucketMs === 15 * 60_000);
  db.close();
}

async function verifyUpdates(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'conductor-update-'));
  const run = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.org', ...args], { encoding: 'utf8', input: '' }).trim();
  try {
    run('init', '-q', '-b', 'main');
    const tree = run('mktree');
    const base = run('commit-tree', tree, '-m', 'base');
    const main = run('commit-tree', tree, '-p', base, '-m', 'main');
    const next = run('commit-tree', tree, '-p', main, '-m', 'next');
    const other = run('commit-tree', tree, '-p', base, '-m', 'other');
    run('update-ref', 'refs/heads/main', main);
    run('remote', 'add', 'origin', 'https://user:private@github.com/example/conductor.git');
    const before = run('show-ref');
    const sample = (id: string, status?: string) => checkOrigin(root, main, new AbortController().signal, async (path) =>
      path === 'example/conductor/git/ref/heads/main' ? { object: { sha: id } } : { status });
    const current = await sample(main);
    check('same, behind, ahead and diverged require actual history', current.local === 'same' && (await sample(next)).local === 'behind' &&
      (await sample(base)).local === 'ahead' && (await sample(other)).local === 'diverged');
    check('a missing object needs independent ancestry evidence', (await sample('a'.repeat(40))).local === 'unknown' &&
      (await sample('a'.repeat(40), 'ahead')).local === 'behind');
    check('the origin is sanitized and no ref, index or worktree was written', current.repo === 'example/conductor' &&
      run('show-ref') === before && !existsSync(join(root, '.git/index')) && !existsSync(join(root, '.git/FETCH_HEAD')));
    let now = 0;
    let calls = 0;
    const cache = new UpdateChecks(async () => {
      if (++calls === 2) throw new Error('private');
      return current;
    }, () => now);
    cache.start();
    await Promise.all([cache.check(), cache.check()]);
    check('startup and simultaneous tabs share one check', calls === 1 && !cache.snapshot(main).stale);
    now += 17 * 60_000;
    check('a stale sample and a local main that moved cannot claim to be current', cache.snapshot(main).stale && cache.snapshot(next).local === 'unknown');
    await cache.check();
    check('failure retains the last good check without exposing errors', !!cache.snapshot(main).error &&
      !JSON.stringify(cache.snapshot(main)).includes('private') && cache.snapshot(main).checkedAt === new Date(0).toISOString());
    await cache.check();
    check('manual refresh recovers', calls === 3 && !cache.snapshot(main).stale);
    cache.stop();
    let stopped = false;
    const pending = new UpdateChecks((signal) => new Promise((resolve) => {
      signal.addEventListener('abort', () => { stopped = true; resolve(current); });
    }));
    pending.start();
    const attempt = pending.check();
    pending.stop();
    await attempt;
    check('shutdown aborts the active check and leaves no pending work', stopped && !pending.snapshot(main).checking);
    run('remote', 'remove', 'origin');
    const missing = new UpdateChecks((signal) => checkOrigin(root, main, signal, async () => { throw new Error(); }));
    await missing.check();
    check('a missing origin is explained without requesting credentials', missing.snapshot(main).error?.includes('origin') === true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  process.env['CONDUCTOR_DB'] = `/tmp/conductor-smoke-${Date.now()}.db`;
  process.env['CONDUCTOR_PORT'] = String(PORT);
  process.env['LOG_LEVEL'] = 'silent';

  const app = await build();
  await app.listen({ host: '127.0.0.1', port: PORT });

  // 5. contributors compose — Track A/C/D register theirs the same way.
  registerSnapshotContributor(() => ({ slots: { used: 3, total: 7 } }));
  registerSnapshotContributor(() => ({ costToday: 1.25 }));

  // Amendment 2 regression: two contributors supplying the SAME array slice must
  // accumulate, not clobber. The original shallow spread silently dropped one,
  // last-registration-wins, with no error — Track C found it.
  const job = (id: string): Job => ({
    id,
    projectId: 'prj_smoke',
    prompt: 'x',
    isolation: 'worktree',
    worktreePath: `/tmp/${id}`,
    branch: 'main',
    status: 'working',
    createdAt: new Date().toISOString(),
    endedAt: null,
    budgetUsd: null,
  });
  registerSnapshotContributor(() => ({ jobs: [job('job_from_a')] }));
  registerSnapshotContributor(() => ({ jobs: [job('job_from_c')] }));

  console.log('\n1 · boot');
  const health = (await (await fetch(`http://127.0.0.1:${PORT}/api/health`)).json()) as {
    ok: boolean;
    seq: number;
  };
  check('health responds', health.ok === true);
  check('log starts empty', health.seq === 0, `seq=${health.seq}`);
  const traffic = await app.inject({ method: 'GET', url: '/api/diagnostics/traffic' });
  check('Diagnostics traffic endpoint exposes an empty history on a fresh daemon',
    traffic.statusCode === 200 && traffic.json<TrafficHistory>().points.length === 0);
  checkTraffic();

  console.log('\n2 · subscribe from zero');
  const a = await connect(0);
  await a.waitIdle();
  const hello = a.frames.find((f) => f.type === 'hello');
  check('hello received', hello !== undefined);
  check(
    'scalar contributions applied',
    hello?.type === 'hello' && hello.snapshot.slots.used === 3 && hello.snapshot.costToday === 1.25,
    hello?.type === 'hello' ? JSON.stringify(hello.snapshot.slots) : 'no hello',
  );
  const jobIds =
    hello?.type === 'hello' ? hello.snapshot.jobs.map((j) => j.id).sort() : [];
  check(
    'array contributions COMPOSE, not clobber',
    jobIds.length === 2 && jobIds[0] === 'job_from_a' && jobIds[1] === 'job_from_c',
    `jobs=[${jobIds.join(', ')}] — amendment 2 regression`,
  );

  console.log('\n3 · live delivery');
  const log = eventLog();
  log.emit(scope, { kind: 'status', status: 'working' });
  for (let i = 0; i < 25; i += 1) {
    log.emit(scope, {
      kind: 'tool_start',
      toolUseId: `tu_${i}`,
      tool: 'Read',
      input: { file_path: `f${i}.ts` },
      label: `Read f${i}.ts`,
    });
  }
  const afterBurst = log.head();
  await a.waitIdle();

  const delivered = a.frames
    .filter((f): f is Extract<ServerFrame, { type: 'events' }> => f.type === 'events')
    .flatMap((f) => f.events);
  check('all 26 events delivered', delivered.length === 26, `got ${delivered.length}`);
  check(
    'seq strictly ascending',
    delivered.every((e, i) => i === 0 || e.seq > delivered[i - 1]!.seq),
  );
  check(
    'coalesced into fewer frames than events',
    a.frames.filter((f) => f.type === 'events').length < 26,
    `${a.frames.filter((f) => f.type === 'events').length} frames for 26 events`,
  );
  a.close();

  console.log('\n4 · lossless reconnect');
  const cursor = delivered.at(-1)!.seq;
  // A list that changed while the client was away, as an alert does when the daemon
  // restarts and forgets an outage. It isn't in the log, so the gap can't carry it.
  let away: Alert[] = [
    {
      id: 'failed:agt_smoke:1',
      kind: 'failed',
      cause: 'api_error',
      projectId: scope.projectId,
      jobId: scope.jobId,
      agentIds: [scope.agentId],
      since: new Date().toISOString(),
    },
  ];
  registerSnapshotContributor(() => ({ alerts: away }));
  log.emit(scope, { kind: 'text', text: 'emitted while the client was away' });
  log.emit(scope, { kind: 'usage', costUsd: 0.4, inputTokens: 100, outputTokens: 20 });

  const b = await connect(cursor);
  await b.waitIdle();
  const replayed = b.frames
    .filter((f): f is Extract<ServerFrame, { type: 'events' }> => f.type === 'events')
    .flatMap((f) => f.events);
  check('replayed only the gap', replayed.length === 2, `got ${replayed.length}`);
  check('no snapshot resent on reconnect', !b.frames.some((f) => f.type === 'hello'));
  check(
    'gap contents correct',
    replayed[0]?.payload.kind === 'text' && replayed[1]?.payload.kind === 'usage',
  );
  check('head advanced past burst', log.head() === afterBurst + 2);
  const lists = b.frames.filter((f) => f.type === 'alerts' || f.type === 'pending' || f.type === 'servers');
  const last = lists.at(-1);
  check(
    'reconnect resends the lists the log does not carry',
    lists.map((f) => f.type).join(' ') === 'pending servers alerts' &&
      last?.type === 'alerts' &&
      last.alerts[0]?.id === 'failed:agt_smoke:1',
    lists.map((f) => f.type).join(' ') || 'none',
  );
  b.close();
  away = [];

  console.log('\n5 · derived helpers');
  const events = log.forAgent(scope.agentId);
  check('forAgent returns chronological', events.length === 28 && events[0]!.seq < events[1]!.seq);

  console.log('\n6 · the database is where the user allowed, and nowhere until then (Amendment 46)');
  {
    const was = process.env['CONDUCTOR_DB'];
    const wasHome = process.env['CONDUCTOR_DATA'];
    const base = mkdtempSync(join(tmpdir(), 'conductor-home-'));
    // A setup server that never closes would hang the suite; three seconds, then a ✗.
    const settles = (p: Promise<void>): Promise<boolean> =>
      Promise.race([p.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 3000))]);
    const q = (url: string, init?: RequestInit) => fetch(`http://127.0.0.1:${SETUP_PORT}${url}`, init);
    const answer = (allow: unknown) =>
      q('/api/storage/choice', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ allow }) });

    delete process.env['CONDUCTOR_DB'];
    const home = join(base, 'yes', '.conductor');
    process.env['CONDUCTOR_DATA'] = home;
    resetStorageForTest();
    check('a first start is undecided', decideAtBoot() === 'undecided');
    check('and runs on nothing while it is', dbPath() === ':memory:', dbPath());
    check('and has written nothing under home', !existsSync(home));

    const asking = askFirst('127.0.0.1', SETUP_PORT);
    await new Promise((r) => setTimeout(r, 150));
    const health = (await (await q('/api/health')).json()) as { setup?: boolean };
    check('the setup server answers health, so make start sees it up', health.setup === true);
    check('and refuses the rest with 503', (await q('/api/snapshot')).status === 503);
    check('an answer that is not yes or no → 400', (await answer('yes')).status === 400);
    check('still nothing under home', !existsSync(home));
    const yes = (await (await answer(true)).json()) as { mode: string; db: string };
    check('the setup server closes once it has its answer', await settles(asking));
    check('yes creates the folder, and only then', yes.mode === 'home' && existsSync(home), JSON.stringify(yes));
    check('only the user can read it', (statSync(home).mode & 0o777) === 0o700, (statSync(home).mode & 0o777).toString(8));
    check('the database goes in it', dbPath() === join(home, 'conductor.db'), dbPath());
    resetStorageForTest();
    check('the next start finds the folder and does not ask again', decideAtBoot() === 'home');
    const cwd = process.cwd();
    process.chdir(tmpdir());
    check('and the working directory does not move it', dbPath() === join(home, 'conductor.db'), dbPath());
    process.chdir(cwd);

    // Settings (Amendment 46): kept in the folder once it is allowed.
    forgetSettings();
    const set1 = patchSettings({ 'conductor.theme': 'light', 'conductor.composerH': '300' });
    const sfile = join(home, 'settings.json');
    check('settings are written to settings.json in the folder', existsSync(sfile) && JSON.parse(readFileSync(sfile, 'utf8'))['conductor.theme'] === 'light' && set1['conductor.composerH'] === '300');
    check('readable only by the user', (statSync(sfile).mode & 0o777) === 0o600, (statSync(sfile).mode & 0o777).toString(8));
    let badKey = false;
    try {
      patchSettings({ 'bad key!': 'x', 'conductor.theme': 'dark' });
    } catch {
      badKey = true;
    }
    check('a bad name is refused before anything changes', badKey && readSettings()['conductor.theme'] === 'light');
    let badValue = false;
    try {
      patchSettings({ 'conductor.theme': 3 });
    } catch {
      badValue = true;
    }
    check('so is a value that is not a string', badValue);
    patchSettings({ 'conductor.composerH': null });
    forgetSettings();
    check('null removes one, and a fresh read comes from the file', !('conductor.composerH' in readSettings()) && readSettings()['conductor.theme'] === 'light');
    writeFileSync(sfile, '{ not json');
    forgetSettings();
    check('a broken file is ignored, not fatal', JSON.stringify(readSettings()) === '{}');

    const nohome = join(base, 'no', '.conductor');
    process.env['CONDUCTOR_DATA'] = nohome;
    resetStorageForTest();
    decideAtBoot();
    const asking2 = askFirst('127.0.0.1', SETUP_PORT);
    await new Promise((r) => setTimeout(r, 150));
    const no = (await (await answer(false)).json()) as { mode: string; saved: boolean; db: string };
    check('and closes on a no, too', await settles(asking2));
    check('no runs in memory, says nothing is saved, and writes nothing', no.mode === 'memory' && no.saved === false && no.db === ':memory:' && !existsSync(nohome), JSON.stringify(no));
    resetStorageForTest();
    check('and is not remembered: the next start asks again', decideAtBoot() === 'undecided');
    declineHome();
    forgetSettings();
    patchSettings({ 'conductor.theme': 'dark' });
    check('in memory, settings still work, and nothing is written', readSettings()['conductor.theme'] === 'dark' && !existsSync(nohome));

    const mem = new DatabaseSync(':memory:');
    mem.exec("CREATE TABLE t (x TEXT); INSERT INTO t VALUES ('kept')");
    const saved = saveMemoryHome(mem);
    const copy = new DatabaseSync(join(nohome, 'conductor.db'));
    const got = copy.prepare('SELECT x FROM t').get() as { x?: string } | undefined;
    copy.close();
    check('a memory session can be saved home later, for the next start', got?.x === 'kept' && typeof saved.savedAt === 'string');
    let refused = '';
    try {
      saveMemoryHome(mem);
    } catch (err) {
      refused = String(err);
    }
    check("and never over a database that's already there — Conductor refuses, and says why", /won't overwrite/.test(refused), refused);

    // Bringing the old database over (Amendment 53), from a stand-in: never the real one.
    const legacy = join(base, 'old', 'conductor.db');
    mkdirSync(join(base, 'old'), { recursive: true });
    const oldDb = new DatabaseSync(legacy);
    oldDb.exec("PRAGMA journal_mode = WAL; CREATE TABLE projects (id TEXT); CREATE TABLE agents (id TEXT); INSERT INTO projects VALUES ('p1'), ('p2'); INSERT INTO agents VALUES ('a1')");
    // Left open, so the last writes are still in the write-ahead log, as on a real stop.
    const before = { main: readFileSync(legacy), wal: readFileSync(`${legacy}-wal`) };
    process.env['CONDUCTOR_LEGACY_DB'] = legacy;
    const bringHome = join(base, 'bring', '.conductor');
    process.env['CONDUCTOR_DATA'] = bringHome;
    resetStorageForTest();
    decideAtBoot();
    const asked53 = (await (async () => {
      const asking3 = askFirst('127.0.0.1', SETUP_PORT);
      await new Promise((r) => setTimeout(r, 150));
      const got = (await (await q('/api/storage/choice')).json()) as { legacyHolds?: { projects: number; agents: number } };
      const yes3 = (await (await q('/api/storage/choice', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ allow: true, bring: true }) })).json()) as { broughtFrom?: string; db: string };
      await settles(asking3);
      return { got, yes3 };
    })());
    check('the question says what the old database holds', asked53.got.legacyHolds?.projects === 2 && asked53.got.legacyHolds?.agents === 1, JSON.stringify(asked53.got.legacyHolds));
    const copy53 = new DatabaseSync(join(bringHome, 'conductor.db'), { readOnly: true });
    const count = (t: string) => Number((copy53.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n);
    check('allowed with bring, everything comes over — what was still in the log too', count('projects') === 2 && count('agents') === 1 && asked53.yes3.broughtFrom === legacy);
    copy53.close();
    check('and the old file is left exactly as it was', readFileSync(legacy).equals(before.main) && readFileSync(`${legacy}-wal`).equals(before.wal));
    const plainHome = join(base, 'plain', '.conductor');
    process.env['CONDUCTOR_DATA'] = plainHome;
    resetStorageForTest();
    decideAtBoot();
    allowHome(false);
    check('allowed without bring, it starts empty', !existsSync(join(plainHome, 'conductor.db')));
    oldDb.close();
    delete process.env['CONDUCTOR_LEGACY_DB'];

    // The dock launcher sets CONDUCTOR_HOME to the checkout (Amendment 61): not the data.
    const wasData = process.env['CONDUCTOR_DATA'];
    delete process.env['CONDUCTOR_DATA'];
    process.env['CONDUCTOR_HOME'] = base;
    check("the dock's CONDUCTOR_HOME (the checkout) is not where data goes", conductorHome() === join(homedir(), '.conductor'), conductorHome());
    delete process.env['CONDUCTOR_HOME'];
    if (wasData !== undefined) process.env['CONDUCTOR_DATA'] = wasData;

    process.env['CONDUCTOR_DB'] = 'rel.db';
    resetStorageForTest();
    process.chdir(tmpdir());
    check('CONDUCTOR_DB skips the question', decideAtBoot() === 'override');
    check('and a relative one is made absolute', dbPath() === join(realpathSync(tmpdir()), 'rel.db'), dbPath());
    process.chdir(cwd);

    if (wasHome === undefined) delete process.env['CONDUCTOR_DATA'];
    else process.env['CONDUCTOR_DATA'] = wasHome;
    process.env['CONDUCTOR_DB'] = was;
    resetStorageForTest();
    decideAtBoot();
    forgetSettings();
    rmSync(base, { recursive: true, force: true });

    // Over HTTP, on the running daemon (CONDUCTOR_DB, so settings are in memory).
    const ws = await connect(log.head());
    const patched = await fetch(`http://127.0.0.1:${PORT}/api/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ settings: { 'conductor.theme': 'light' } }),
    });
    check('PATCH /api/settings changes one', patched.status === 200 && ((await patched.json()) as { settings: Record<string, string> }).settings['conductor.theme'] === 'light');
    check('a body without settings → 400', (await fetch(`http://127.0.0.1:${PORT}/api/settings`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: '{}' })).status === 400);
    const snapS = (await (await fetch(`http://127.0.0.1:${PORT}/api/snapshot`)).json()) as { settings?: Record<string, string> };
    check('the snapshot carries them, so a fresh tab starts with them', snapS.settings?.['conductor.theme'] === 'light');
    await new Promise((r) => setTimeout(r, 100));
    check('and every other tab hears the change', ws.frames.some((f) => f.type === 'settings' && f.settings['conductor.theme'] === 'light'));
    ws.close();
  }

  console.log('\n7 · only local pages may talk to the daemon');
  check('rule: localhost with port', refuseNonLocal('localhost:7777', undefined) === null);
  check('rule: ipv6 loopback', refuseNonLocal('[::1]:5173', 'http://[::1]:5173') === null);
  check('rule: rebinding host refused', refuseNonLocal('attacker.example:7777', undefined) === 'host');
  check('rule: missing host refused', refuseNonLocal(undefined, undefined) === 'host');
  check('rule: lookalike host refused', refuseNonLocal('localhost.attacker.example', undefined) === 'host');
  check('rule: foreign origin refused', refuseNonLocal('localhost:7777', 'https://evil.example') === 'origin');
  check('rule: null origin refused', refuseNonLocal('localhost:7777', 'null') === 'origin');
  check('rule: local page allowed', refuseNonLocal('127.0.0.1:7777', 'http://localhost:5173') === null);

  // Over the wire, with a Host that fetch() will not let us forge.
  const status = (headers: Record<string, string>) =>
    new Promise<number>((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port: PORT, path: '/api/health', headers });
      req.on('response', (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });
  check('http: plain local request allowed', (await status({ host: `127.0.0.1:${PORT}` })) === 200);
  check('http: rebinding host → 403', (await status({ host: `attacker.example:${PORT}` })) === 403);
  check(
    'http: foreign origin → 403',
    (await status({ host: `127.0.0.1:${PORT}`, origin: 'https://evil.example' })) === 403,
  );

  // Node's WebSocket takes headers, so Origin can be set as a browser page would.
  const opens = (origin: string) =>
    new Promise<boolean>((resolve) => {
      const init = { headers: { origin } } as unknown as string[];
      const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?since=0`, init);
      ws.onopen = () => {
        ws.close();
        resolve(true);
      };
      ws.onerror = () => resolve(false);
    });
  check('ws: local page may subscribe', (await opens('http://localhost:5173')) === true);
  check('ws: foreign origin cannot subscribe', (await opens('https://evil.example')) === false);

  console.log('\n8 · the daemon says which commit it is running (Amendment 38)');
  const built = (await (await fetch(`http://127.0.0.1:${PORT}/api/build`)).json()) as {
    commit: string | null;
    committedAt: string | null;
    startedAt: string;
    head: string | null;
    behind: boolean;
    version: string;
    port?: number;
  };
  const here = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
  check('the commit is the checkout', built.commit === here, `${built.commit} vs ${here}`);
  check('with the date it was made', built.committedAt !== null && !Number.isNaN(Date.parse(built.committedAt)), String(built.committedAt));
  check('and when the daemon started', Date.parse(built.startedAt) <= Date.now(), built.startedAt);
  check('nothing has moved since boot', built.head === here && built.behind === false, JSON.stringify(built));
  check('the version is the repo root package', built.version === '0.0.0', built.version);
  check('the daemon reports its actual nondefault port', built.port === PORT);
  await verifyUpdates();
  const healthApp = Fastify();
  await healthApp.register(healthRoutes);
  check('without a bound address the port field is absent', (await healthApp.inject('/api/build')).json().port === undefined);
  // Exercise the default TCP address without colliding with a running Conductor.
  healthApp.server.address = () => ({ address: '127.0.0.1', family: 'IPv4', port: DEFAULT_PORT });
  check('a daemon bound to the default port reports it', (await healthApp.inject('/api/build')).json().port === DEFAULT_PORT);
  await healthApp.close();

  console.log('\n9 · provider allowance readings');
  let now = Date.now();
  let reads = 0;
  const cache = new UsageCache(() => now);
  const window = { remainingPercent: 40, durationMinutes: 300, resetsAt: new Date(now + 1_000).toISOString() };
  const load = async () => { reads++; return [window]; };
  const first = await Promise.all([cache.read('one', load), cache.read('one', load)]);
  await cache.read('one', load);
  check('concurrent reads share a refresh and the fresh sample is cached', reads === 1 && first[0] === first[1]);
  now += 1_000;
  await cache.read('one', load);
  await cache.read('one', load);
  check('a crossed reset refreshes immediately and a past reset does not trigger a retry loop', reads === 2);
  now += 60_000;
  const fail = async () => { reads++; throw new Error('unavailable'); };
  const stale = await cache.read('one', fail);
  await cache.read('one', load);
  const other = await cache.read('two', async () => [{ ...window, remainingPercent: 85 }]);
  check('a failed account gets its own stale sample and backs off while another can refresh',
    reads === 3 && stale.stale === true && stale.windows[0]?.remainingPercent === 40 && other.windows[0]?.remainingPercent === 85 && !other.stale);
  now += 60_000;
  const recovered = await cache.read('one', load);
  check('a successful retry clears the stale flag', !recovered.stale && reads === 4);

  const original = modelSources.claudeUsage;
  const fiveReset = new Date(Date.now() + 150 * 60_000).toISOString();
  const weekReset = new Date(Date.now() + 5_040 * 60_000).toISOString();
  let closed = 0;
  let skippedBehaviors = false;
  const readClaude = () => app.inject('/api/providers/claude/usage');
  try {
    modelSources.claudeUsage = () => ({ accountInfo: async () => ({}), close: () => { closed++; } });
    const unavailable = (await readClaude()).json<ClaudeUsageResponse>();
    check('an SDK without the usage method gives nullable windows and closes',
      closed === 1 && unavailable.fiveHour === null && unavailable.weekly === null);
    modelSources.claudeUsage = () => ({
      accountInfo: async () => ({ apiProvider: 'gateway' }),
      close: () => { closed++; },
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => { throw new Error('gateway usage was queried'); },
    });
    const gateway = await readClaude();
    check('gateway authentication skips subscription usage and closes the query',
      gateway.statusCode === 200 && gateway.json<ClaudeUsageResponse>().checkedAt === null && closed === 2);
    modelSources.claudeUsage = () => ({
      accountInfo: async () => ({ apiProvider: 'firstParty', email: 'allowance-test@example.invalid' }),
      close: () => { closed++; },
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async (options) => {
        skippedBehaviors = options?.skipBehaviors === true;
        return {
          subscription_type: 'pro', rate_limits_available: true, behaviors: null,
          session: { total_cost_usd: 0, total_api_duration_ms: 0, total_duration_ms: 0, total_lines_added: 0, total_lines_removed: 0, model_usage: {} },
          rate_limits: { five_hour: { utilization: 60, resets_at: fiveReset }, seven_day: { utilization: 4, resets_at: weekReset } },
        };
      },
    });
    const subscription = (await readClaude()).json<ClaudeUsageResponse>();
    check('Claude reports independent remaining values, skips transcript scanning, and closes',
      subscription.fiveHour?.remainingPercent === 40 && subscription.fiveHour.resetsAt === fiveReset &&
      subscription.weekly?.remainingPercent === 96 && subscription.weekly.resetsAt === weekReset && skippedBehaviors && closed === 3);
    const chart = (await app.inject('/api/providers/claude/usage?history=1')).json<ClaudeUsageResponse>();
    check('Claude history is requested separately and keeps the two windows distinct', subscription.fiveHour?.history === undefined &&
      chart.fiveHour?.history?.length === 1 && chart.fiveHour.history[0]?.remaining === 40 &&
      chart.weekly?.history?.length === 1 && chart.weekly.history[0]?.remaining === 96 && closed === 4);
  } finally {
    modelSources.claudeUsage = original;
  }

  const originalCodex = codexRuntime.client;
  let email = 'first@example.invalid';
  let codexReads = 0;
  try {
    codexRuntime.client = async () => ({
      call: async (method) => {
        if (method === 'account/read') return { account: { email, type: 'chatgpt' } };
        codexReads++;
        return { rateLimits: { secondary: { windowDurationMins: 10_080, resetsAt: Date.parse(weekReset) / 1000,
          usedPercent: email.startsWith('first') ? 40 : 75 } } };
      },
      close() {}, watch() { return () => {}; }, reply() {}, rejectRequest() {},
    });
    const chart = async () => (await app.inject('/api/providers/codex/usage?history=1')).json<CodexUsageResponse>();
    const original = await chart();
    const cached = await chart();
    email = 'second@example.invalid';
    const switched = await chart();
    check('ChatGPT history deduplicates cached samples and isolates accounts', codexReads === 2 &&
      original.windows[0]?.history?.[0]?.remaining === 60 && cached.windows[0]?.history?.length === 1 &&
      switched.windows[0]?.history?.length === 1 && switched.windows[0].history[0]?.remaining === 25);
  } finally {
    codexRuntime.client = originalCodex;
  }

  const tz = process.env.TZ;
  const gatewayBefore = balanceSources.left;
  const gatewaySettings = readSettings();
  try {
    process.env.TZ = 'America/New_York';
    const march = balanceCorrection(2_000, 100, 0, '2026-03', new Date('2026-03-15T00:00:00Z'));
    const april = balanceCorrection(2_000, 2_000, 0, '2026-04', new Date('2026-04-01T04:00:00Z'));
    check('gateway month boundaries follow accounting time across DST and meet at rollover',
      typeof march !== 'string' && typeof april !== 'string' && march.read?.startsAt === '2026-03-01T05:00:00.000Z' &&
      march.read?.resetsAt === '2026-04-01T04:00:00.000Z' && april.read?.startsAt === march.read.resetsAt && april.read?.leftUsd === 2_000);
    let day = new Date('2026-04-01T03:59:59Z');
    setDayClock(() => day);
    let readCount = 0;
    balanceSources.left = async () => {
      readCount++;
      day = new Date('2026-04-01T04:00:00Z');
      return readCount === 1 ? 100 : 2_000;
    };
    patchSettings({ [GATEWAY_BUDGET_KEY]: '2000' });
    const db = openDb();
    const gatewayLoads = await Promise.all([readBalance(db), readBalance(db)]);
    const correction = parseMonthCorrection(readSettings()[MONTH_CORRECTION_KEY], '2026-04');
    check('concurrent balance reads share work and a read spanning midnight is retried for the new month',
      readCount === 2 && gatewayLoads.every((r) => r.outcome === 'read') && correction?.read?.leftUsd === 2_000);
  } finally {
    setDayClock();
    patchSettings({ [GATEWAY_BUDGET_KEY]: gatewaySettings[GATEWAY_BUDGET_KEY] ?? null,
      [MONTH_CORRECTION_KEY]: gatewaySettings[MONTH_CORRECTION_KEY] ?? null });
    balanceSources.left = gatewayBefore;
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
  }

  const gatewayEnv = [process.env.ANTHROPIC_BASE_URL, process.env.ANTHROPIC_AUTH_TOKEN] as const;
  try {
    process.env.ANTHROPIC_BASE_URL = 'https://gateway.example.invalid';
    process.env.ANTHROPIC_AUTH_TOKEN = 'allowance-test-first';
    let gatewayReads = 0;
    balanceSources.left = async () => { gatewayReads++; return 1_200; };
    patchSettings({ [GATEWAY_BUDGET_KEY]: '2000' });
    const db = openDb();
    await readBalance(db);
    const gateway = async () => (await app.inject('/api/spend/gateway-history')).json<GatewayAllowanceHistory | null>();
    const initial = await gateway();
    check('Gateway history reports the measured dollar balance without another provider read',
      initial?.history.length === 1 && initial.history[0]?.remaining === 1_200 && gatewayReads === 1);
    process.env.ANTHROPIC_AUTH_TOKEN = 'allowance-test-second';
    check('Gateway credential changes hide the former account history immediately', await gateway() === null);
    await readBalance(db);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await readBalance(db);
    check('Gateway records more than one reading within a budget cycle', (await gateway())?.history.length === 2);
    patchSettings({ [GATEWAY_BUDGET_KEY]: '2500' });
    await readBalance(db);
    patchSettings({ [GATEWAY_BUDGET_KEY]: '2000' });
    await readBalance(db);
    check('switching back to a former Gateway budget starts a separate series', (await gateway())?.history.length === 1);
  } finally {
    patchSettings({ [GATEWAY_BUDGET_KEY]: gatewaySettings[GATEWAY_BUDGET_KEY] ?? null,
      [MONTH_CORRECTION_KEY]: gatewaySettings[MONTH_CORRECTION_KEY] ?? null });
    balanceSources.left = gatewayBefore;
    (['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN'] as const).forEach((key, i) => {
      const value = gatewayEnv[i];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
  }

  const historyDir = mkdtempSync(join(tmpdir(), 'conductor-allowance-history-'));
  const historyFile = join(historyDir, 'history.db');
  let historyDb = new DatabaseSync(historyFile);
  try {
    migrate(historyDb);
    const at = Date.now();
    const cycle: AllowanceCycle = { window: 'chatgpt-week', account: allowanceAccount(historyDb, 'private-account'), start: at - 60_000, reset: at + 60_000, budget: 100 };
    const reading = { at, remaining: 30 };
    recordAllowance(historyDb, cycle, reading, at);
    recordAllowance(historyDb, cycle, { ...reading, remaining: 50 }, at);
    recordAllowance(historyDb, cycle, { ...reading, at: cycle.reset }, cycle.reset);
    const stale: CodexUsageWindow = { remainingPercent: 90, durationMinutes: 1, resetsAt: new Date(at + 30_000).toISOString() };
    const result = subscriptionAllowance(historyDb, cycle.window, 'private-account', stale, new Date(at).toISOString(), true, true);
    check('stale and expired readings are not written', result.history?.length === 0 && historyDb.prepare('SELECT count(*) AS n FROM allowance_samples').get()?.n === 1);
    syncGatewayAllowanceBudget(historyDb, 2_000);
    const gatewayAccount = allowanceAccount(historyDb, 'private-gateway', true);
    historyDb.close();
    historyDb = new DatabaseSync(historyFile);
    const persisted = readAllowanceHistory(historyDb, cycle, at);
    check('history survives reopening the database, deduplicates, and retains a stable opaque identity',
      persisted.length === 1 && persisted[0]?.remaining === 30 && cycle.account === allowanceAccount(historyDb, 'private-account') &&
      !readFileSync(historyFile).includes('private-account'));
    check('the Gateway budget revision survives reopening the database and changes when a budget is restored',
      !syncGatewayAllowanceBudget(historyDb, 2_000) && gatewayAccount === allowanceAccount(historyDb, 'private-gateway', true) &&
      syncGatewayAllowanceBudget(historyDb, 2_500) && syncGatewayAllowanceBudget(historyDb, 2_000) &&
      gatewayAccount !== allowanceAccount(historyDb, 'private-gateway', true));
    check('history reads exclude other cycles and other window types', readAllowanceHistory(historyDb, { ...cycle, reset: cycle.reset + 1 }, at).length === 0 &&
      readAllowanceHistory(historyDb, { ...cycle, window: 'claude-week' }, at).length === 0);
    historyDb.exec(`WITH RECURSIVE samples(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM samples WHERE n < 40001)
      INSERT INTO allowance_samples SELECT 'chatgpt-week', 'fixture', 0, 1, 100, ${at} - n, 50 FROM samples`);
    pruneAllowanceHistory(historyDb, at);
    check('history has an upper row bound', historyDb.prepare('SELECT count(*) AS n FROM allowance_samples').get()?.n === 40_000);
    pruneAllowanceHistory(historyDb, at + 36 * 24 * 60 * 60_000);
    check('history expires old rows', historyDb.prepare('SELECT count(*) AS n FROM allowance_samples').get()?.n === 0);
  } finally {
    historyDb.close();
    rmSync(historyDir, { recursive: true, force: true });
  }

  await app.close();

  console.log(
    failures === 0
      ? '\nW0 smoke: PASS — the contract chain works end to end.\n'
      : `\nW0 smoke: FAIL — ${failures} check(s) failed.\n`,
  );
  finished = true;
  process.exit(failures === 0 ? 0 : 1);
}

/*
 * An awaited promise that never settles empties the event loop, and Node then exits
 * 0 without printing the verdict — a green run that proved nothing. That happened
 * once (a WS socket app.close() waited on); this makes it a failure instead.
 */
let finished = false;
process.on('beforeExit', () => {
  if (!finished) {
    console.error('\nW0 smoke: FAIL — the run never reached its verdict.\n');
    process.exitCode = 1;
  }
});

main().catch((err) => {
  console.error('smoke crashed', err);
  process.exit(1);
});
