/** Only an explicit user message in Conductor can select a release. Never execute text from settings or a tag. */
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile, execFileSync } from 'node:child_process';
import { isDeepStrictEqual as equal, promisify } from 'node:util';
import { commandDeployment, deploymentKey, DEFAULT_DEPLOY_MINUTES, MAX_DEPLOY_MINUTES } from '@conductor/shared';
import { readSettings } from '../settings.js';
import { git } from '../workspace/git.js';
import type { CommandRun, DeploymentScope } from '@conductor/shared';
import type { Db } from '../db/index.js';
import { BranchError } from '../workspace/branches.js';
import { workerIdentity } from './deploy-reservation.js';
import { permitted } from './agent-commands.js';
import { cancelPendingWorkflow, getAgent, getProject } from './store.js';

// The legacy boot column uses an empty value for cancelled requests. Preserve those decisions.
const pending = 'pending';
// Concurrent tool calls from one lead must never claim one another's selections.
export const workflowCall = new AsyncLocalStorage<{ message?: string }>();
const now = () => Math.floor(Date.now() / 1000);
const denied = (reason: string) => new BranchError(409, reason);
// Distinguish normal session requests from legacy receipts without rewriting their history.
const generation = 'conductor-session-v1';
export const destinations = {
  dev: { name: 'workflow-dev', host: 'workflow.dev.rail-pod.com', instance: 'i-0b1c718e18d9b890c', region: 'us-east-1', selector: 'development', workers: 2 },
  us: { name: 'workflow', host: 'workflow.rail-pod.com', instance: 'i-010f09a8206bc009a', region: 'us-east-1', selector: 'production', workers: 4 },
  au: { name: 'workflow-au', host: 'workflow.au.rail-pod.com', instance: 'i-001d01160bdbee845', region: 'ap-southeast-2', selector: 'australia', workers: 2 },
} as const;
type Destination = keyof typeof destinations;
export const workflowMessage = /^deploy release ([0-9]+) to workflow\.(dev|us|au)\.?$/i;

function destination(code: Destination = 'dev') {
  if (!Object.hasOwn(destinations, code)) throw denied('Unknown Workflow destination.');
  const { name, host, instance, region, selector, workers } = destinations[code];
  const target = { host, instance, region, identity: 'ubuntu' };
  return { name, target, workers, selector, login: 'ubuntu@' + host, prefix: code.toUpperCase() };
}

function eligible(tag: string, selection: Selection) {
  return /^WF-(DEV|US|AU)-\d{8}-RELEASE-\d+$/.test(tag) &&
    tag.startsWith('WF-' + destination(selection.code).prefix + '-') &&
    (selection.release === 'intended' || tag.endsWith('-' + selection.release));
}

type Selection = Pick<DeploymentScope, 'projectId' | 'agentId' | 'jobId'> & {
  release: string; code?: Destination; revisions?: Pins;
} & ({ actionId: string; actionUpdatedAt: string; actionNumber: number } |
  { actionId: null; actionUpdatedAt: null; actionNumber: null });
interface Intent {
  message: string; generation: string; started: number; selection: Selection; scope: DeploymentScope | null;
}

const names = ['Automation', 'Dashboard'] as const;

// Use only the registered checkout roots. Read local origin metadata without
// contacting GitHub, resolving SSH aliases or accepting a path from the message.
export function workflowProject(db: Db, projectId: string) {
  const project = getProject(db, projectId);
  if (!project || project.extraDirs?.length !== 1) return null;
  const dirs = [project.path, project.extraDirs[0]!];
  try {
    for (const [i, cwd] of dirs.entries()) {
      const url = execFileSync('/usr/bin/git', ['config', '--local', '--no-includes', '--null', '--get-all', 'remote.origin.url'],
        { cwd, encoding: 'utf8', stdio: 'pipe', timeout: 1000, maxBuffer: 4096 }).replace(/\0$/, '');
      const repo = url.replace(/^(?:git@(?:railpod\.)?github\.com:|ssh:\/\/git@(?:railpod\.)?github\.com\/|https:\/\/github\.com\/)/i, '');
      if (repo === url || repo.replace(/\.git$/i, '').toLowerCase() !== 'railpod/' + names[i]!.toLowerCase()) return null;
    }
    return dirs;
  } catch { return null; }
}

// Routing is broader than authorization. Even an invalidated request or a
// recovered receipt must fail here instead of falling back to a generic command.
export function workflowRoute(db: Db, agentId: string, receipt?: string): boolean {
  const agent = getAgent(db, agentId);
  if (!agent) return false;
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='workflow_requests'").get()) {
    const prior = receipt
      ? db.prepare('SELECT 1 FROM workflow_requests WHERE agent_id = ? AND receipt = ?').get(agentId, receipt)
      : db.prepare('SELECT 1 FROM workflow_requests WHERE agent_id = ? AND receipt IS NULL').get(agentId);
    if (prior) return true;
  }
  return !!workflowProject(db, agent.projectId);
}

function assignment(db: Db, agentId: string, release: string, code?: Destination): Selection {
  const agent = getAgent(db, agentId);
  if (!agent || !workflowProject(db, agent.projectId)) throw denied('Register the Automation and Dashboard repositories with their correct origins.');
  const refusal = permitted(db, agent, 'deploy', false, { release: true, environment: true });
  if (refusal) throw denied('Permission denied for ' + (agent.name || agent.id) + ' · deploy · ' + destination(code).target.host + ' · ' + refusal);
  // The receipt may link to an Action, but the deployment belongs to the agent and job.
  return { agentId, projectId: agent.projectId, jobId: agent.jobId, release, code,
    actionId: null, actionNumber: null, actionUpdatedAt: null };
}

export function intent(db: Db, agentId: string, receipt?: string): Intent {
  const key = workflowCall.getStore()?.message;
  const row = receipt
    ? db.prepare('SELECT * FROM workflow_requests WHERE agent_id = ? AND receipt = ?').get(agentId, receipt)
    : key ? db.prepare("SELECT * FROM workflow_requests WHERE agent_id = ? AND message = ? AND receipt IS NULL AND boot != ''").get(agentId, key)
    : db.prepare("SELECT * FROM workflow_requests WHERE agent_id = ? AND receipt IS NULL AND boot != '' ORDER BY rowid DESC LIMIT 1").get(agentId);
  if (!row || row.generation !== generation) throw new BranchError(409, 'No pending Workflow deployment for this agent. Select a region and release.');
  const selection = JSON.parse(String(row.selection)) as Selection;
  const owner = assignment(db, agentId, selection.release, selection.code);
  if (owner.agentId !== selection.agentId || owner.projectId !== selection.projectId || owner.jobId !== selection.jobId) throw denied('The deployment agent, project or job changed.');
  return { selection, generation: String(row.generation), started: Number(row.started), message: String(row.message),
    scope: row.scope ? JSON.parse(String(row.scope)) as DeploymentScope : null };
}

const shortcutInstructions = '\nUse command_deploy once and follow its receipt with command_status until it ends. Report verified revisions and checks.';

export async function ownerMessage(db: Db, agentId: string, text: string, key: unknown,
  inspect: () => Promise<DeploymentScope>, deliver: (text: string) => string) {
  const match = workflowMessage.exec(text);
  const release = match?.[1]?.padStart(2, '0');
  const code = match?.[2]?.toLowerCase() as Destination;
  if (!release || typeof key !== 'string' || !/^[0-9]{13}-[a-f0-9]{32}$/.test(key)) throw denied('The legacy message ID or release number is invalid.');
  // Client IDs identify messages, never completed executions.
  const requestKey = db.prepare('SELECT 1 FROM workflow_requests WHERE message = ?').get(key) ? randomUUID() : key;
  await pinRequest(db, agentId, requestKey, release, code, inspect);
  try {
    const delivery = deliver(text + shortcutInstructions);
    if (delivery === 'deferred') throw new BranchError(409, 'Workflow deployment could not start while the agent was busy.');
    return { ok: true, delivery };
  } catch (error) {
    db.prepare("UPDATE workflow_requests SET boot = '' WHERE message = ?").run(requestKey);
    throw error;
  }
}

async function pinRequest(db: Db, agentId: string, key: string, release: string, code: Destination,
  inspect: () => Promise<DeploymentScope>, revisions?: Pins) {
  const selection = assignment(db, agentId, release, code);
  if (revisions) selection.revisions = revisions;
  const call = workflowCall.getStore();
  if (call) call.message = key;
  else cancelPendingWorkflow(db, agentId);
  db.prepare('INSERT INTO workflow_requests(message, agent_id, generation, boot, started, selection) VALUES (?,?,?,?,?,?)')
    .run(key, agentId, generation, pending, now(), JSON.stringify(selection));
  try {
    const scope = await inspect();
    if (intent(db, agentId).message !== key) throw denied('The pending deployment was cancelled or replaced.');
    checkPair(selection, scope);
    db.prepare('UPDATE workflow_requests SET scope = ? WHERE message = ?').run(JSON.stringify(scope), key);
  } catch (error) {
    db.prepare("UPDATE workflow_requests SET boot = '' WHERE message = ?").run(key);
    throw error instanceof BranchError ? error : denied('Failed to read the Workflow release selection.');
  }
}

// The authenticated agent interprets user wording. It can select a region and release,
// never a host, command or credential. Legacy clients can still supply a numbered shortcut.
export async function pinChat(db: Db, agentId: string, { seq, text }: { seq: number; text: string },
  target: unknown, number: unknown, preview = false, automation?: unknown, dashboard?: unknown) {
  if (!seq || !text || typeof target !== 'string' || !Object.hasOwn(destinations, target) ||
      typeof number !== 'string' || !/^(?:[0-9]+|intended)$/.test(number)) {
    throw new BranchError(409, 'Select a Workflow target and release from the user instruction.');
  }
  let revisions: Pins | undefined;
  if (automation !== undefined || dashboard !== undefined) {
    if (typeof automation !== 'string' || typeof dashboard !== 'string' ||
        ![automation, dashboard].every(v => /^[a-f0-9]{40}$/.test(v))) {
      throw new BranchError(409, 'Supply both Automation and Dashboard commit IDs for independent revisions.');
    }
    revisions = { Automation: automation, Dashboard: dashboard };
  }
  const code = target as Destination;
  const release = number.padStart(2, '0');
  const prose = text.replace(/`[^`]*`|"[^"]*"|“[^”]*”/g, '').trim();
  if (!prose || /\?$|^(?:what|why|when|where|how|is|was|did|has|status|example)\b|\b(?:do not|don.t|never|without|skip)\s+deploy(?:ing)?\b/i.test(prose)) {
    throw new BranchError(409, 'Questions, examples and excluded deployments are not deployment requests.');
  }
  const exact = workflowMessage.exec(text);
  if (exact && (exact[2]!.toLowerCase() !== code || exact[1]!.padStart(2, '0') !== release)) throw denied('The selected region or release differs from the message.');
  if (preview) return (await resolve(db, { ...assignment(db, agentId, release, code), revisions })).scope;
  const numberInText = /\brelease[\s-]+(\d+)\b/i.exec(prose)?.[1];
  if (numberInText && numberInText.padStart(2, '0') !== release && !revisions) {
    throw new BranchError(409, 'The selected release differs from the requested number.');
  }
  const key = code + '-chat:' + seq + ':' + randomUUID();
  await pinRequest(db, agentId, key, release, code, () => workflowOperation(db, agentId, 'inspect'), revisions);
}

function checkPair(s: Selection, scope: DeploymentScope) {
  if (s.agentId !== scope.agentId || s.projectId !== scope.projectId || s.jobId !== scope.jobId ||
      scope.repositories.length !== 2 || scope.repositories.some(r => !/^[0-9a-f]{40}$/.test(r.revision))) throw denied('The selected repositories are missing a commit or belong to another owner.');
}

export function bindWorkflow(db: Db, agent: string, key: string, receipt: string, scope: DeploymentScope) {
  const pending = intent(db, agent);
  if (pending.message !== key || !equal(scope, pending.scope)) throw denied('The pending selection changed before the receipt was saved.');
  db.prepare('UPDATE workflow_requests SET receipt = ? WHERE message = ?').run(receipt, key);
}

type Operation = 'inspect' | 'deploy' | 'verify';
const script = '/opt/railpod/ssh-launcher/pull_branch_and_deploy_release.sh';
const sshOptions = ['-oBatchMode=yes', '-oStrictHostKeyChecking=yes', '-oForwardAgent=no',
  '-oClearAllForwardings=yes', '-oConnectTimeout=15'];
const modes = { deploy: '--apply', verify: '--verify' };

// A legacy Workflow command in an unrelated project must not run as a generic shell command.
export function reservedWorkflowTarget(projectId: string): boolean {
  const config = commandDeployment(readSettings()[deploymentKey(projectId)]);
  return !!config && Object.values(destinations).some(({ host }) => config.destination === host ||
    [config.command, config.verify].some(command => command.split(/\s+/).includes('ubuntu@' + host)));
}

// Only the optional timeout applies to the built-in SSH launcher.
function timeoutMinutes(projectId: string): number {
  try {
    const minutes = JSON.parse(readSettings()[deploymentKey(projectId)] || '{}').deployTimeoutMinutes;
    if (Number.isInteger(minutes) && minutes > 0 && minutes <= MAX_DEPLOY_MINUTES) return minutes;
  } catch { /* A legacy generic deployment configuration is unrelated. */ }
  return DEFAULT_DEPLOY_MINUTES;
}
export const workflowRunner = ['pull_branch_and_deploy_release.sh', 'release.py', 'activation.py', 'health.py', 'probe.py',
  'probe.js', 'temporal_check.py', 'aws_profile.py', 'pilot.py', 'rds_ca.py'];
type Pins = Record<typeof names[number], string>;
type Pair = Pins & { tag: string; objects?: Pins };

async function resolve(db: Db, selection: Selection, pinned?: DeploymentScope | null) {
  const { release, code, revisions, ...assignment } = selection;
  const { target, name, workers, prefix, login } = destination(code);
  const dirs = workflowProject(db, selection.projectId);
  if (!dirs) throw denied('Cannot identify the registered Automation and Dashboard repositories.');
  const root = dirs[0]!;
  const read = (cwd: string, ...args: string[]) => git(cwd, args, {
    timeoutMs: 5000, env: { GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' },
  });
  const tooling = (await read(root, 'rev-parse', '--verify', 'refs/remotes/origin/master^{commit}')
    .catch(() => { throw denied('Automation origin/master is unavailable locally.'); })).trim();
  const blob = (path: string) => read(root, 'cat-file', 'blob', tooling + ':' + path)
    .catch(() => { throw denied('Cannot read ' + path + ' from Automation origin/master.'); });
  let pair: Pair;
  if (pinned) {
    const [automation, dashboard] = pinned.repositories;
    if (!automation || !dashboard) throw denied('The saved receipt is missing a repository revision.');
    pair = { Automation: automation.revision, Dashboard: dashboard.revision, tag: automation.branch.replace(/^refs\/tags\//, '') };
  } else if (revisions) {
    const processing = code === 'dev' && (await read(dirs[1]!, 'ls-tree', revisions.Dashboard, '--', 'clearances/clearances')).trim();
    pair = { ...revisions, tag: processing ? 'revisions-processing' : 'revisions' };
  } else {
    const raw = await blob('docs/WORKFLOW_' + prefix + '_TAGS.json');
    const index = JSON.parse(raw);
    const versions = Object.entries(index.versions as Record<string, {release: Pair}>)
      .filter(([key]) => release !== 'intended' || key === 'intended')
      .map(([, v]) => v.release).filter(p => eligible(p.tag, selection));
    if (versions.length !== 1) throw new BranchError(409, 'The Workflow ' + prefix + ' inventory does not identify one release for ' + release + '.');
    pair = versions[0]!;
  }
  const repositories = names.map((name, i) => {
    const revision = pair[name];
    if (!/^[0-9a-f]{40}$/.test(revision)) throw new BranchError(409, 'Missing or invalid ' + name + ' revision.');
    return { directory: dirs[i]!, branch: revisions ? pair.tag : 'refs/tags/' + pair.tag, revision };
  });
  const entry = await blob('workflow-ec2-ubuntu/pull_branch_and_deploy_release.sh');
  const timeout = timeoutMinutes(selection.projectId) * 60000;
  const verify = ['-nT', ...sshOptions, login, script, '--host', target.host];
  const deploy = ['-T', ...sshOptions, login, '/bin/bash', '-s', '--', '--tooling', tooling, '--host', target.host];
  const scope = pinned ?? { ...assignment, ...target, repositories, deployDigest: '', verifyDigest: '' };
  checkPair(selection, scope);
  return { scope, pair, timeout, verify, deploy, tooling, entry, target, name, workers };
}

export const workflowSSH = {
  async run(args: string[], timeout: number, entry?: string, started?: (pid: number) => void) {
    const child = promisify(execFile)('/usr/bin/ssh', args, { timeout, maxBuffer: 65536 });
    if (child.child.pid) started?.(child.child.pid);
    if (entry) {
      child.child.stdin?.on('error', () => { /* SSH exit and the verified receipt determine success. */ });
      child.child.stdin?.end(entry);
    }
    const { stdout } = await child;
    return stdout;
  },
};

export async function workflowOperation(db: Db, agent: string, op: Operation, approved?: DeploymentScope,
  receipt?: string, report?: string[]) {
  const current = intent(db, agent, receipt);
  const { scope, pair, timeout, verify, deploy, tooling, entry, target, name, workers } =
    await resolve(db, current.selection, current.scope).catch(error => {
      if (error instanceof BranchError) throw error;
      throw new BranchError(409, 'Cannot read the Workflow release inventory or requested Dashboard commit.');
    });
  if (!equal(intent(db, agent, receipt), current) || (current.scope && !equal(scope, current.scope))) throw denied('The request was cancelled or changed while reading the launcher.');
  if (op === 'inspect') return scope;
  if (!receipt || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(receipt) ||
      !current.scope || !equal(scope, approved) || !report) throw denied('The selected revisions do not match this receipt.');
  const row = db.prepare(`SELECT c.result FROM agent_commands c JOIN release_requests r USING(id)
    JOIN release_messages m ON m.receipt = r.id AND m.agent_id = r.agent_id
    WHERE c.id = ? AND c.running = 1 AND r.state = 'running' AND r.agent_id = ? AND r.project_id = ?
    AND r.job_id = ? AND m.message_id = ? AND r.source = ?`)
    .get(receipt, agent, scope.projectId, scope.jobId, current.message, 'message:' + current.message);
  const run = row && JSON.parse(String(row.result)) as CommandRun;
  const r = run?.reservation;
  if (!run || run.id !== receipt || run.state !== 'running' || run.plan.command !== 'deploy' && !run.plan.request?.steps.includes('deploy') || !run.deployStarted ||
      !r || r.phase !== (op === 'deploy' ? 'deploying' : 'verifying') ||
      r.revision !== pair.Automation) throw denied('The receipt is not running in the requested deployment phase.');

  const id = receipt.replaceAll('-', '');
  const reference = '/home/ubuntu/.workflow-release/' + name + '/wf-' + id;
  if (op === 'deploy' && !current.selection.code) throw denied('Legacy receipt supports verification only.');
  try {
    const stdout = await workflowSSH.run([...(op === 'deploy' ? deploy : verify), '--release-tag', pair.tag, modes[op],
      '--request-id', id, '--automation-revision', pair.Automation, '--dashboard-revision', pair.Dashboard], timeout, op === 'deploy' ? entry : undefined, pid => {
      const worker = workerIdentity(pid);
      if (worker) db.prepare("UPDATE agent_commands SET result=json_set(result,'$.reservation.worker',json(?)) WHERE id=? AND running=1")
        .run(JSON.stringify(worker), receipt);
    });
    const e = JSON.parse(stdout);
    const label = (v: unknown) => typeof v === 'string' && /^[a-zA-Z0-9._-]{1,100}$/.test(v) ? v : 'unknown';
    const observed = e.observed ?? e;
    report.push(op + ' requested ' + target.host + ' · observed ' +
      [observed.target, observed.host, observed.instance, observed.region].map(label).join(' · ') + ' · reported region ' + label(e.region));
    if (e.run !== 'wf-' + id) throw denied('The remote receipt ID differs from this run.');
    if (e.tag !== pair.tag || !equal(e.commits, { Automation: pair.Automation, Dashboard: pair.Dashboard })) {
      throw denied('The remote checkout did not report the selected commits.');
    }
    const failures = [
      !(e.status === 'unchanged' && e.restarts === 0 || e.status === 'deployed' && e.restarts === workers + 1) && 'service restarts',
      e.workers !== workers && 'workers', e.queues !== 6 && 'queue coverage',
      !equal(e.database, ['node','python']) && 'database clients', e.https !== true && 'HTTPS', e.canary !== true && 'canary',
    ].filter(Boolean);
    if (failures.length) throw denied('Failed checks: ' + failures.join(', '));
    const sync = ' · tooling ' + label(e.tooling ?? tooling) + ' · launcher ' + label(e.sync);
    const line = pair.tag + ' · ' + names.map(n => n + ' ' + pair[n]).join(' · ') +
      ' · ' + e.status + ' · restarts ' + e.restarts + (e.installed ? ' · installed ' + label(e.installed) : '') + (e.backup ? ' · backup recorded' : ' · no backup requested') + sync;
    if (!report.includes(line)) report.push(line);
    if (op === 'verify') report.push('Verified ' + workers + ' healthy workers, six queues per worker, Node and Python database clients, HTTPS and canary.');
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
    report.push('Workflow SSH ' + step + ' failed. Run log: ' + reference + '/checkpoint.');
    const exit = error as { code?: number; killed?: boolean };
    const reason = error instanceof BranchError ? error.message : error instanceof SyntaxError ? 'Invalid launcher response.' :
      exit.killed ? 'SSH timed out.' : exit.code === 255 ? 'SSH connection failed.' : 'Launcher failed during ' + step + '.';
    throw denied(agent + ' · ' + target.host + ' · ' + op + ' · ' + receipt + ' · ' + reason);
  }
  return scope;
}
