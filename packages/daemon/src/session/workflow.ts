/** Only an explicit user message in Conductor can select a release. Never execute text from settings or a tag. */
import { execFile, execFileSync } from 'node:child_process';
import { isDeepStrictEqual as equal, promisify } from 'node:util';
import { createHash, randomBytes } from 'node:crypto';
import { commandDeployment, deploymentKey, DEFAULT_DEPLOY_MINUTES, MAX_DEPLOY_MINUTES } from '@conductor/shared';
import { readSettings } from '../settings.js';
import { git } from '../workspace/git.js';
import type { CommandRun, DeploymentScope } from '@conductor/shared';
import type { Db } from '../db/index.js';
import { BranchError } from '../workspace/branches.js';
import { permitted } from './agent-commands.js';
import { nextAction } from './actions.js';
import { cancelPendingWorkflow, getAgent, getProject } from './store.js';

const boot = randomBytes(32).toString('hex');
const now = () => Math.floor(Date.now() / 1000);
const denied = () => new BranchError(409, 'Workflow deployment details changed or could not be verified.');
// Distinguish normal session requests from legacy receipts without rewriting their history.
const generation = 'conductor-session-v1';
const destinations = {
  dev: { name: 'workflow-dev', host: 'workflow.dev.rail-pod.com', instance: 'i-0b1c718e18d9b890c', region: 'us-east-1', selector: 'development', workers: 2 },
  us: { name: 'workflow', host: 'workflow.rail-pod.com', instance: 'i-010f09a8206bc009a', region: 'us-east-1', selector: 'production', workers: 4 },
  au: { name: 'workflow-au', host: 'workflow.au.rail-pod.com', instance: 'i-001d01160bdbee845', region: 'ap-southeast-2', selector: 'australia', workers: 2 },
} as const;
type Destination = keyof typeof destinations;
export const workflowMessage = /^deploy release ([0-9]{2}) to workflow\.(dev|us|au)\.?$/i;

function destination(code: Destination = 'dev') {
  if (!Object.hasOwn(destinations, code)) throw denied();
  const { name, host, instance, region, selector, workers } = destinations[code];
  const target = { host, instance, region, identity: 'ubuntu' };
  return { name, target, workers, selector, login: 'ubuntu@' + host, prefix: code.toUpperCase() };
}

function eligible(tag: string, selection: Selection) {
  return /^WF-(DEV|US|AU)-\d{8}-RELEASE-\d{2}$/.test(tag) &&
    tag.startsWith('WF-' + destination(selection.code).prefix + '-') &&
    (selection.code === 'dev' && selection.release === 'intended' || tag.endsWith('-' + selection.release));
}

type Selection = Pick<DeploymentScope, 'projectId' | 'agentId' | 'jobId'> & {
  release: string; code?: Destination;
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
  const current = nextAction(db, agentId, undefined, false);
  if (!agent || !workflowProject(db, agent.projectId)) throw denied();
  const refusal = permitted(db, agent, 'deploy', true, { release: true, environment: true });
  if (refusal) throw new BranchError(409, refusal);
  const action = current.kind === 'item' && current.again ? current.item : null;
  if (db.prepare('SELECT 1 FROM environment_grants WHERE agent_id = ? OR action_id = ?').get(agentId, action?.id ?? null)) {
    throw new BranchError(409, 'A separate environment grant conflicts with Workflow deployment.');
  }
  if (!action) {
    if (code !== 'dev') throw new BranchError(409, 'Workflow US and AU deployments require an active Action.');
    if (db.prepare("SELECT 1 FROM action_items WHERE agent_id = ? AND status = 'active'").get(agentId)) {
      throw new BranchError(409, 'The active Action is on hold or waiting for a dependency.');
    }
    return { agentId, projectId: agent.projectId, jobId: agent.jobId, release, code,
      actionId: null, actionNumber: null, actionUpdatedAt: null };
  }
  // A region named by the assigned deployment must agree with the owner message.
  const named = /\bworkflow[. ](us|au|dev)\b|\bdevelopment\b/i.exec(action.name);
  if (named && (named[1]?.toLowerCase() ?? 'dev') !== (code ?? 'dev')) throw denied();
  return { agentId, projectId: agent.projectId, jobId: agent.jobId, actionId: action.id,
    actionUpdatedAt: action.updatedAt, actionNumber: action.number, release, ...(code ? { code } : {}) };
}

export function intent(db: Db, agentId: string, receipt?: string): Intent {
  const row = db.prepare('SELECT * FROM workflow_requests WHERE agent_id = ? AND ' +
    (receipt ? 'receipt = ?' : 'receipt IS NULL AND boot = ?')).get(agentId, receipt ?? boot);
  if (!row || row.generation !== generation || now() < Number(row.started) ||
      now() >= Number(row.started) + (receipt ? 7200 : 300)) throw denied();
  const selection = JSON.parse(String(row.selection)) as Selection;
  if (!equal(assignment(db, agentId, selection.release, selection.code), selection)) throw denied();
  return { selection, generation: String(row.generation), started: Number(row.started), message: String(row.message),
    scope: row.scope ? JSON.parse(String(row.scope)) as DeploymentScope : null };
}

const shortcutInstructions = '\nUse command_deploy once and follow its receipt with command_status until it ends. Report verified revisions and checks.';

export async function ownerMessage(db: Db, agentId: string, text: string, key: unknown,
  inspect: () => Promise<DeploymentScope>, deliver: (text: string) => string) {
  const match = workflowMessage.exec(text);
  const release = match?.[1];
  const code = match?.[2]?.toLowerCase() as Destination;
  if (!release || typeof key !== 'string' || !/^[0-9]{13}-[a-f0-9]{32}$/.test(key) ||
      Math.abs(Date.now() - Number(key.slice(0, 13))) > 60_000) throw denied();
  const prior = db.prepare('SELECT agent_id, selection, receipt FROM workflow_requests WHERE message = ?').get(key);
  if (prior) {
    const previousSelection = JSON.parse(String(prior.selection)) as Selection;
    if (prior.agent_id !== agentId || previousSelection.release !== release || (previousSelection.code ?? 'dev') !== code) throw denied();
    const previous = prior.receipt ? db.prepare('SELECT state FROM release_requests WHERE id = ? AND agent_id = ?')
      .get(prior.receipt, agentId) : null;
    return { ok: true, delivery: 'sent', receipt: prior.receipt, state: previous ? previous.state : undefined };
  }
  await pinRequest(db, agentId, key, release, code, inspect);
  try {
    const delivery = deliver(text + shortcutInstructions);
    if (delivery === 'deferred') throw new BranchError(409, 'Workflow deployment could not start while the agent was busy.');
    return { ok: true, delivery };
  } catch (error) {
    db.prepare("UPDATE workflow_requests SET boot = '' WHERE message = ?").run(key);
    throw error;
  }
}

async function pinRequest(db: Db, agentId: string, key: string, release: string, code: Destination,
  inspect: () => Promise<DeploymentScope>) {
  const selection = assignment(db, agentId, release, code);
  cancelPendingWorkflow(db, agentId);
  db.prepare('INSERT INTO workflow_requests(message, agent_id, generation, boot, started, selection) VALUES (?,?,?,?,?,?)')
    .run(key, agentId, generation, boot, now(), JSON.stringify(selection));
  try {
    const scope = await inspect();
    if (intent(db, agentId).message !== key) throw denied();
    checkPair(selection, scope);
    db.prepare('UPDATE workflow_requests SET scope = ? WHERE message = ?').run(JSON.stringify(scope), key);
  } catch (error) {
    db.prepare("UPDATE workflow_requests SET boot = '' WHERE message = ?").run(key);
    throw error instanceof BranchError ? error : denied();
  }
}

// Normal chat uses the same authenticated user event as other release tools. The
// agent selects only the DEV release, never the host, script, refs or receipt.
export async function pinDevChat(db: Db, agentId: string, { seq, text }: { seq: number; text: string }, release: string) {
  if (!seq || !text || !/^(?:[0-9]{2}|intended)$/.test(release)) throw denied();
  const numbered = [...text.matchAll(/\brelease[\s-]+(\d+)\b/gi)];
  if (/\bworkflow\.(?:us|au)\b/i.test(text) || numbered.some(m => m[1]!.padStart(2, '0') !== release)) {
    throw new BranchError(409, 'The requested Workflow release differs from the user’s selection.');
  }
  // A legacy numbered message already has a pin. Never turn it into a second request.
  if (text.endsWith(shortcutInstructions)) {
    const { selection } = intent(db, agentId);
    if (selection.code !== 'dev' || selection.release !== release) throw denied();
    return;
  }
  const key = 'dev-chat:' + seq;
  const prior = db.prepare('SELECT agent_id, selection, receipt FROM workflow_requests WHERE message = ?').get(key);
  if (prior) {
    if (prior.agent_id !== agentId || JSON.parse(String(prior.selection)).release !== release) {
      throw new BranchError(409, 'This instruction already selected a different Workflow release.');
    }
    if (prior.receipt) return String(prior.receipt);
    if (intent(db, agentId).message !== key) throw denied();
    return;
  }
  await pinRequest(db, agentId, key, release, 'dev', () => workflowOperation(db, agentId, 'inspect'));
}

function checkPair(s: Selection, scope: DeploymentScope) {
  const { release, code, ...assignment } = s;
  const { target } = destination(code);
  const ref = scope.repositories[0]?.branch;
  if (!ref?.startsWith('refs/tags/') || !eligible(ref.slice('refs/tags/'.length), s) ||
      scope.repositories.length !== 2 || scope.repositories.some(r => r.branch !== ref) ||
      !equal(scope, { ...scope, ...target, ...assignment })) throw denied();
}

export function bindWorkflow(db: Db, agent: string, key: string, receipt: string, scope: DeploymentScope) {
  const pending = intent(db, agent);
  if (pending.message !== key || !equal(scope, pending.scope)) throw denied();
  db.prepare('UPDATE workflow_requests SET receipt = ? WHERE message = ?').run(receipt, key);
}

type Operation = 'inspect' | 'deploy' | 'verify';
const script = '/opt/railpod/ssh-launcher/pull_branch_and_deploy_release.sh';
const sshOptions = ['-oBatchMode=yes', '-oStrictHostKeyChecking=yes', '-oForwardAgent=no',
  '-oClearAllForwardings=yes', '-oConnectTimeout=15'];
const modes = { deploy: '--apply', verify: '--verify' };
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

// A legacy Workflow command in an unrelated project must not run as a generic shell command.
export function reservedWorkflowTarget(projectId: string): boolean {
  const config = commandDeployment(readSettings()[deploymentKey(projectId)]);
  return !!config && Object.values(destinations).some(({ host }) => config.destination === host ||
    [config.command, config.verify].some(command => command.split(/\s+/).includes('ubuntu@' + host)));
}

// Legacy settings can veto a conflicting operation but never supply executable arguments.
function timeoutMinutes(projectId: string, code?: Destination): number {
  const { target, login } = destination(code);
  const raw = readSettings()[deploymentKey(projectId)];
  if (!raw?.trim()) return DEFAULT_DEPLOY_MINUTES;
  const saved = JSON.parse(raw);
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw denied();
  const matches = (value: unknown, fixed: string) => value == null ||
    typeof value === 'string' && (!value.trim() || value.trim().split(/\s+/).join(' ') === fixed);
  const minutes = saved.deployTimeoutMinutes ?? DEFAULT_DEPLOY_MINUTES;
  if (!matches(saved.destination, target.host) || !matches(saved.command, ['ssh', login, script, modes.deploy].join(' ')) ||
      !matches(saved.verify, ['ssh', login, script, modes.verify].join(' ')) ||
      !Number.isInteger(minutes) || minutes < 1 || minutes > MAX_DEPLOY_MINUTES) throw denied();
  return minutes;
}
export const workflowRunner = ['pull_branch_and_deploy_release.sh', 'release.py', 'activation.py', 'health.py', 'probe.py',
  'probe.js', 'temporal_check.py', 'aws_profile.py', 'pilot.py', 'rds_ca.py'];
type Pins = Record<typeof names[number], string>;
type Pair = Pins & { tag: string; objects: Pins };

async function resolve(db: Db, selection: Selection) {
  const { release, code, ...assignment } = selection;
  const { target, name, workers, selector, prefix, login } = destination(code);
  const dirs = workflowProject(db, selection.projectId);
  if (!dirs) throw denied();
  const root = dirs[0]!;
  const read = (cwd: string, ...args: string[]) => git(cwd, args, {
    timeoutMs: 5000, env: { GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' },
  });
  const tooling = (await read(root, 'rev-parse', '--verify', 'refs/remotes/origin/master^{commit}')).trim();
  const blob = (path: string) => read(root, 'cat-file', 'blob', tooling + ':' + path);
  const raw = await blob('docs/WORKFLOW_' + prefix + '_TAGS.json');
  const index = JSON.parse(raw);
  const versions = Object.entries(index.versions as Record<string, {release: Pair}>)
    .filter(([key]) => release !== 'intended' || key === 'intended')
    .map(([, v]) => v.release).filter(p => eligible(p.tag, selection));
  if (index.host !== target.host || index.region !== target.region || index.target !== name ||
      index.selector !== selector || (code && index.workers !== workers)) throw denied();
  if (versions.length !== 1) throw new BranchError(409, 'The Workflow ' + prefix + ' inventory does not identify one matching release for ' + release + '.');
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
  const files = await Promise.all(workflowRunner.map(name => blob('workflow-ec2-ubuntu/' + name)));
  const launcher = sha(files.join(''));
  const inventory = sha(raw);
  const expected = sha(launcher + inventory);
  const timeout = timeoutMinutes(selection.projectId, code) * 60000;
  const verify = ['-nT', ...sshOptions, login, script, '--host', target.host];
  const deploy = ['-T', ...sshOptions, login, '/bin/bash', '-s', '--', '--tooling', tooling, '--host', target.host];
  // Keep the original verification digest for in-flight DEV receipts from before launcher sync.
  const digest = (mode: string) => sha(JSON.stringify([target, code && mode === modes.deploy ? deploy : verify,
    mode, timeout, tooling, launcher, inventory, pair]));
  const scope = { ...assignment, ...target, repositories, deployDigest: digest(modes.deploy), verifyDigest: digest(modes.verify) };
  checkPair(selection, scope);
  return { scope, pair, expected, timeout, verify, deploy, tooling, entry: files[0]!, target, name, workers };
}

export const workflowSSH = {
  async run(args: string[], timeout: number, entry?: string) {
    const child = promisify(execFile)('/usr/bin/ssh', args, { timeout, maxBuffer: 65536 });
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
  const { scope, pair, expected, timeout, verify, deploy, tooling, entry, target, name, workers } =
    await resolve(db, current.selection).catch(error => {
      if (error instanceof BranchError) throw error;
      throw new BranchError(409, 'Cannot verify the Workflow inventory, launcher or local release tags.');
    });
  if (!equal(intent(db, agent, receipt), current) || (current.scope && !equal(scope, current.scope))) throw denied();
  if (op === 'inspect') return scope;
  if (!receipt || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(receipt) ||
      !current.scope || !equal(scope, approved) || !report) throw denied();
  const row = db.prepare(`SELECT c.result FROM agent_commands c JOIN release_requests r USING(id)
    JOIN release_messages m ON m.receipt = r.id AND m.agent_id = r.agent_id
    WHERE c.id = ? AND c.running = 1 AND r.state = 'running' AND r.agent_id = ? AND r.project_id = ?
    AND r.job_id = ? AND r.action_id IS ? AND m.message_id = ? AND r.source = ?`)
    .get(receipt, agent, scope.projectId, scope.jobId, scope.actionId, current.message, 'message:' + current.message);
  const run = row && JSON.parse(String(row.result)) as CommandRun;
  const r = run?.reservation;
  if (!run || run.id !== receipt || run.state !== 'running' || run.plan.command !== 'deploy' || !run.deployStarted ||
      !r || r.phase !== (op === 'deploy' ? 'deploying' : 'verifying') || r.destination !== target.host ||
      r.revision !== pair.Automation || r.config !== 'environment:' + scope.deployDigest + ':' + scope.verifyDigest) throw denied();

  const id = receipt.replaceAll('-', '');
  const reference = '/home/ubuntu/.workflow-release/' + name + '/wf-' + id;
  if (op === 'deploy' && !current.selection.code) throw denied();
  try {
    const stdout = await workflowSSH.run([...(op === 'deploy' ? deploy : verify), '--release-tag', pair.tag, modes[op],
      '--request-id', id, '--expected', expected], timeout, op === 'deploy' ? entry : undefined);
    const e = JSON.parse(stdout);
    if (e.target !== name || e.host !== target.host || e.instance !== target.instance || e.region !== target.region ||
        e.run !== 'wf-' + id || e.expected !== expected || e.tag !== pair.tag || !equal(e.objects, pair.objects) ||
        !equal(e.commits, { Automation: pair.Automation, Dashboard: pair.Dashboard }) ||
        ![e.backup, e.installed].every(v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)) ||
        !(e.status === 'unchanged' && e.restarts === 0 || e.status === 'deployed' && e.restarts === workers + 1) ||
        e.workers !== workers || e.queues !== 6 || !equal(e.database, ['node','python']) || e.https !== true || e.canary !== true) throw denied();
    if (current.selection.code && (e.tooling !== tooling || !['installed', 'current', 'updated'].includes(e.sync) ||
        (e.sync === 'updated' ? typeof e.launcher_backup !== 'string' ||
          !/^\/opt\/railpod\/launcher-backup-[a-zA-Z0-9_-]+\/ssh-launcher$/.test(e.launcher_backup) : e.launcher_backup != null))) throw denied();
    const sync = current.selection.code ? ' · ' + target.host + ' · tooling ' + tooling + ' · launcher ' + e.sync +
      (e.launcher_backup ? ' at ' + e.launcher_backup : '') : '';
    const line = 'refs/tags/' + pair.tag + ' · ' + names.map(n => n + ' ' + pair[n] + ' (tag object ' + pair.objects[n] + ')').join(' · ') +
      ' · ' + e.status + ' · restarts ' + e.restarts + ' · installed ' + e.installed + ' · backup ' + e.backup + ' at ' + reference + '/evidence/inventory.json' + sync;
    if (report.some(s => s.startsWith('refs/tags/')) && !report.includes(line)) throw denied();
    if (!report.includes(line)) report.push(line);
    if (op === 'verify') report.push('Verified backup, ' + workers + ' healthy workers, six queues per worker, Node and Python database clients, HTTPS and canary.');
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
