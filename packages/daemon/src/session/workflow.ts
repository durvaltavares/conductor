/** Only an authenticated owner request can select a release. Never execute text from settings or a tag. */
import { execFile } from 'node:child_process';
import { isDeepStrictEqual as equal, promisify } from 'node:util';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { commandDeployment, deploymentKey, DEFAULT_DEPLOY_MINUTES } from '@conductor/shared';
import { readSettings } from '../settings.js';
import { git } from '../workspace/git.js';
import type { CommandRun, EnvironmentGrant } from '@conductor/shared';
import type { Db } from '../db/index.js';
import { BranchError } from '../workspace/branches.js';
import { nextAction } from './actions.js';
import { getAgent, getProject } from './store.js';

const boot = randomBytes(32).toString('hex');
const now = () => Math.floor(Date.now() / 1000);
const denied = () => new BranchError(409, 'No current authenticated workflow.dev request for this assignment and release.');
const policyPath = '/etc/conductor-workflow-dev';
const target = { host: 'workflow.dev.rail-pod.com', instance: 'i-0b1c718e18d9b890c', region: 'us-east-1', identity: 'ubuntu' };
export const workflowPolicy = {
  read() {
    try {
      const st = lstatSync(policyPath);
      if (!st.isFile() || st.uid !== 0 || st.nlink !== 1 || (st.mode & 0o027)) throw denied();
      const m = /^(prj_[\w-]+) (agt_[\w-]+) ([a-f0-9]{32}) ([a-f0-9]{64})$/.exec(readFileSync(policyPath, 'utf8').trim());
      if (!m) throw denied();
      return { project: m[1]!, agent: m[2]!, generation: m[3]!, owner: m[4]! };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw denied();
    }
  },
};

interface Selection {
  projectId: string; agentId: string; jobId: string; actionId: string;
  actionUpdatedAt: string; actionNumber: number; release: string;
}
interface Intent {
  message: string; generation: string; started: number; selection: Selection; scope: EnvironmentGrant | null;
}
export function managed(agentId: string) {
  return workflowPolicy.read()?.agent === agentId;
}

function assignment(db: Db, agentId: string, release: string): Selection {
  const agent = getAgent(db, agentId);
  const current = nextAction(db, agentId, undefined, false);
  const policy = workflowPolicy.read();
  if (!agent || !policy || policy.agent !== agentId || agent.projectId !== policy.project ||
      agent.autonomy.release?.deploy || agent.blockMode || agent.status === 'stopped' ||
      current.kind !== 'item' || !current.again || db.prepare('SELECT 1 FROM environment_grants WHERE agent_id = ? OR action_id = ?').get(agentId, current.item.id)) throw denied();
  return { agentId, projectId: agent.projectId, jobId: agent.jobId, actionId: current.item.id,
    actionUpdatedAt: current.item.updatedAt, actionNumber: current.item.number, release };
}

export function cancelPending(db: Db, agentId: string) {
  db.prepare("UPDATE workflow_requests SET boot = '' WHERE agent_id = ? AND receipt IS NULL AND boot != ''").run(agentId);
}

export function intent(db: Db, agentId: string, receipt?: string): Intent {
  const row = db.prepare('SELECT * FROM workflow_requests WHERE agent_id = ? AND ' +
    (receipt ? 'receipt = ?' : 'receipt IS NULL AND boot = ?')).get(agentId, receipt ?? boot);
  if (!row || row.generation !== workflowPolicy.read()?.generation || now() < Number(row.started) ||
      now() >= Number(row.started) + (receipt ? 7200 : 300)) throw denied();
  const selection = JSON.parse(String(row.selection)) as Selection;
  if (!equal(assignment(db, agentId, selection.release), selection)) throw denied();
  return { selection, generation: String(row.generation), started: Number(row.started), message: String(row.message),
    scope: row.scope ? JSON.parse(String(row.scope)) as EnvironmentGrant : null };
}

export async function ownerMessage(db: Db, agentId: string, text: string, key: unknown, credential: unknown,
  inspect: () => Promise<EnvironmentGrant>, deliver: (text: string) => string) {
  const release = /^deploy release ([0-9]{2}) to workflow\.dev\.?$/i.exec(text)?.[1];
  const policy = workflowPolicy.read();
  if (!release || !policy || policy.agent !== agentId || typeof credential !== 'string' || !/^[a-f0-9]{64}$/.test(credential) ||
      !timingSafeEqual(Buffer.from(credential), Buffer.from(policy.owner)) ||
      typeof key !== 'string' || !/^[0-9]{13}-[a-f0-9]{32}$/.test(key) ||
      Math.abs(Date.now() - Number(key.slice(0, 13))) > 60_000) throw denied();
  const prior = db.prepare('SELECT agent_id, selection, receipt FROM workflow_requests WHERE message = ?').get(key);
  if (prior) {
    if (prior.agent_id !== agentId || JSON.parse(String(prior.selection)).release !== release) throw denied();
    const previous = prior.receipt ? db.prepare('SELECT state FROM release_requests WHERE id = ? AND agent_id = ?')
      .get(prior.receipt, agentId) : null;
    return { ok: true, delivery: 'sent', receipt: prior.receipt, state: previous ? previous.state : undefined };
  }
  cancelPending(db, agentId);
  const selection = assignment(db, agentId, release);
  db.prepare('INSERT INTO workflow_requests(message, agent_id, generation, boot, started, selection) VALUES (?,?,?,?,?,?)')
    .run(key, agentId, policy.generation, boot, now(), JSON.stringify(selection));
  try {
    const scope = await inspect();
    if (intent(db, agentId).message !== key) throw denied();
    checkPair(selection, scope);
    db.prepare('UPDATE workflow_requests SET scope = ? WHERE message = ?').run(JSON.stringify(scope), key);
    const delivery = deliver(text + '\nUse command_deploy once and follow its receipt with command_status until it ends. Report verified revisions and checks.');
    if (delivery === 'deferred') throw denied();
    return { ok: true, delivery };
  } catch {
    db.prepare("UPDATE workflow_requests SET boot = '' WHERE message = ?").run(key);
    throw denied();
  }
}

function checkPair(s: Selection, scope: EnvironmentGrant) {
  const { release, ...assignment } = s;
  const ref = scope.repositories[0]?.branch;
  if (!ref || !/^refs\/tags\/WF-DEV-\d{8}-RELEASE-\d{2}$/.test(ref) || !ref.endsWith('-' + release) ||
      scope.repositories.length !== 2 || scope.repositories.some(r => r.branch !== ref) ||
      !equal(scope, { ...scope, ...target, ...assignment })) throw denied();
}

export function bindWorkflow(db: Db, agent: string, key: string, receipt: string, scope: EnvironmentGrant) {
  const pending = intent(db, agent);
  if (pending.message !== key || !equal(scope, pending.scope)) throw denied();
  db.prepare('UPDATE workflow_requests SET receipt = ? WHERE message = ?').run(receipt, key);
}

type Operation = 'inspect' | 'deploy' | 'verify';
const script = '/opt/railpod/ssh-launcher/pull_branch_and_deploy_release.sh';
const login = target.identity + '@' + target.host;
const prefix = 'ssh ' + login + ' ' + script;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const configured = (id: string) => commandDeployment(readSettings()[deploymentKey(id)]);
export function workflowDestination(project: string) {
  const config = configured(project);
  return config && (config.destination === target.host || [config.command, config.verify].some(s => s.includes(login)));
}
const runner = ['pull_branch_and_deploy_release.sh', 'release.py', 'activation.py', 'health.py', 'probe.py',
  'probe.js', 'temporal_check.py', 'aws_profile.py', 'pilot.py', 'rds_ca.py'];
const names = ['Automation', 'Dashboard'] as const;
type Pins = Record<typeof names[number], string>;
type Pair = Pins & { tag: string; objects: Pins };

async function resolve(db: Db, selection: Selection) {
  const { release, ...assignment } = selection;
  const project = getProject(db, selection.projectId);
  const config = configured(selection.projectId);
  if (!project || project.extraDirs?.length !== 1 || config?.destination !== target.host ||
      config.command !== prefix + ' --apply' || config.verify !== prefix + ' --verify') throw denied();
  const dirs = [project.path, project.extraDirs[0]!];
  const read = (cwd: string, ...args: string[]) => git(cwd, args, {
    timeoutMs: 5000, env: { GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' },
  });
  const tooling = (await read(project.path, 'rev-parse', '--verify', 'refs/remotes/origin/master^{commit}')).trim();
  const blob = (path: string) => read(project.path, 'cat-file', 'blob', tooling + ':' + path);
  const raw = await blob('docs/WORKFLOW_DEV_TAGS.json');
  const index = JSON.parse(raw);
  const versions = Object.values(index.versions as Record<string, {release: Pair}>).map(v => v.release)
    .filter(p => /^WF-DEV-\d{8}-RELEASE-\d{2}$/.test(p.tag) && p.tag.endsWith('-' + release));
  if (index.host !== target.host || index.region !== target.region || index.target !== 'workflow-dev' ||
      index.selector !== 'development' || versions.length !== 1) throw denied();
  const pair = versions[0]!;
  const branch = 'refs/tags/' + pair.tag;
  const repositories = await Promise.all(names.map(async (name, i) => {
    const directory = dirs[i]!;
    const revision = pair[name];
    if (!/^[0-9a-f]{40}$/.test(revision) || !/^[0-9a-f]{40}$/.test(pair.objects[name]) ||
        (await read(directory, 'cat-file', '-t', branch)).trim() !== 'tag' ||
        (await read(directory, 'rev-parse', '--verify', branch)).trim() !== pair.objects[name] ||
        (await read(directory, 'rev-parse', '--verify', branch + '^{commit}')).trim() !== revision) throw denied();
    return { directory, branch, revision };
  }));
  const files = await Promise.all(runner.map(name => blob('workflow-ec2-ubuntu/' + name)));
  const expected = sha(sha(files.join('')) + sha(raw));
  const digest = (mode: string) => sha(JSON.stringify([config, tooling, pair, expected, mode]));
  const scope = { ...assignment, ...target, repositories, deployDigest: digest('apply'), verifyDigest: digest('verify') };
  checkPair(selection, scope);
  return { scope, pair, expected, config };
}

export const workflowSSH = {
  async run(args: string[], timeout: number) {
    const { stdout } = await promisify(execFile)('/usr/bin/ssh', args, { timeout, maxBuffer: 65536 });
    return stdout;
  },
};

export async function workflowOperation(db: Db, agent: string, op: Operation, approved?: EnvironmentGrant,
  receipt?: string, report?: string[]) {
  const current = intent(db, agent, receipt);
  const { scope, pair, expected, config } = await resolve(db, current.selection).catch(() => { throw denied(); });
  if (!equal(intent(db, agent, receipt), current) || (current.scope && !equal(scope, current.scope))) throw denied();
  if (op === 'inspect') return scope;
  if (!receipt || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(receipt) ||
      !current.scope || !equal(scope, approved) || !report || !equal(config, configured(scope.projectId))) throw denied();
  const row = db.prepare(`SELECT c.result FROM agent_commands c JOIN release_requests r USING(id)
    JOIN release_messages m ON m.receipt = r.id AND m.agent_id = r.agent_id
    WHERE c.id = ? AND c.running = 1 AND r.state = 'running' AND r.agent_id = ? AND r.project_id = ?
    AND r.job_id = ? AND r.action_id = ? AND m.message_id = ? AND r.source = ?`)
    .get(receipt, agent, scope.projectId, scope.jobId, scope.actionId, current.message, 'message:' + current.message);
  const run = row && JSON.parse(String(row.result)) as CommandRun;
  const r = run?.reservation;
  if (!run || run.id !== receipt || run.state !== 'running' || run.plan.command !== 'deploy' || !run.deployStarted ||
      !r || r.phase !== (op === 'deploy' ? 'deploying' : 'verifying') || r.destination !== target.host ||
      r.revision !== pair.Automation || r.config !== 'environment:' + scope.deployDigest + ':' + scope.verifyDigest) throw denied();

  const id = receipt.replaceAll('-', '');
  const reference = '/home/ubuntu/.workflow-release/workflow-dev/wf-' + id;
  const mode = op === 'deploy' ? '--apply' : '--verify';
  try {
    const stdout = await workflowSSH.run(['-nT', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes', '-oForwardAgent=no',
      '-oClearAllForwardings=yes', '-oConnectTimeout=15', login, script, '--host', target.host, '--release-tag', pair.tag,
      mode, '--request-id', id, '--expected', expected], (config.deployTimeoutMinutes ?? DEFAULT_DEPLOY_MINUTES) * 60000);
    const e = JSON.parse(stdout);
    if (e.target !== 'workflow-dev' || e.host !== target.host || e.instance !== target.instance || e.region !== target.region ||
        e.run !== 'wf-' + id || e.expected !== expected || e.tag !== pair.tag || !equal(e.objects, pair.objects) ||
        !equal(e.commits, { Automation: pair.Automation, Dashboard: pair.Dashboard }) ||
        ![e.backup, e.installed].every(v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)) ||
        !(e.status === 'unchanged' && e.restarts === 0 || e.status === 'deployed' && e.restarts === 3) ||
        e.workers !== 2 || e.queues !== 6 || !equal(e.database, ['node','python']) || e.https !== true || e.canary !== true) throw denied();
    const line = 'refs/tags/' + pair.tag + ' · ' + names.map(n => n + ' ' + pair[n] + ' (tag object ' + pair.objects[n] + ')').join(' · ') +
      ' · ' + e.status + ' · restarts ' + e.restarts + ' · installed ' + e.installed + ' · backup ' + e.backup + ' at ' + reference + '/evidence/inventory.json';
    if (report.some(s => s.startsWith('refs/tags/')) && !report.includes(line)) throw denied();
    if (!report.includes(line)) report.push(line);
    if (op === 'verify') report.push('Verified backup, both workers, six queues, Node and Python database clients, HTTPS and canary.');
  } catch (error) {
    // Never return provider stderr, remote output, credentials or unvalidated phase names.
    let step = op === 'deploy' ? 'apply' : 'verification';
    try {
      const failure = JSON.parse((error as { stdout: string }).stdout);
      if (failure.run === 'wf-' + id && failure.tag === pair.tag && failure.status === 'operator action required') {
        const phase = String(failure.phase).split(' ')[0]!;
        if (['prepare', 'preflight', 'verify', 'await', 'publish', 'reload', 'restart', 'ready', 'protect'].includes(phase)) step = phase;
      }
    } catch { /* No structured failure, such as a connection timeout. */ }
    report.push('Workflow SSH ' + step + ' failed. Inspect ' + reference + '/checkpoint before recovery.');
    throw new BranchError(409, 'Workflow SSH failed. Check the recorded run before retrying.');
  }
  return scope;
}
