import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { intent, managed } from './workflow.js';
import { readyAction, assignedScope, attested, revisionProblems, savedEnvironment } from './environment.js';
import type { DeployEligibility, EnvironmentGrant, Agent, AgentCommand, BranchInfo, CommandBranch, CommandPlan, CommandRun, Job } from '@conductor/shared';
import { NO_ENVIRONMENT_GRANT, DEFAULT_DEPLOY_MINUTES, commandDeployment, deploymentKey, deployOutcome, isReadOnlyRole, PERSONAS_KEY, personaFor, personasFrom, PUSH_PERMISSION, RELEASE_PERMISSIONS, renamedPersona, reservationHolds, supportsAgentRelease, WRITE_TOOLS } from '@conductor/shared';
import type { Db } from '../db/index.js';
import { hub } from '../hub.js';
import { readSettings } from '../settings.js';
import { BranchError, branchAction, checkDisposableWorktree, cleanUpMerged, commandIndex, commitCommandIndex, commandRemote, commandRemoteTip, listBranches, previewMerge, previewSafeCleanup, pushCommandRevision, type BranchRepo } from '../workspace/branches.js';
import { git, gitOk, listWorktrees } from '../workspace/git.js';
import { projectRepo } from '../workspace/project-repo.js';
import { WorkspaceStore } from '../workspace/store.js';
import { commandWaiters, projectCommand, reserveProjectCommand } from './command-lock.js';
import { deployConfigPrint, deploymentHeld, unaccountedDeployment, workerAlive, workerIdentity } from './deploy-reservation.js';
import { hasQueuedFinish, outputTail, runTestCommand, TEST_TIMEOUT_MS } from './finish.js';
import { listScheduled } from './schedule.js';
import { agentsForJob, getAgent, getAgentPersona, getJob, getProject, getRerunPending, jobsForProject, listJobs, listProjects, pendingRequests } from './store.js';

const isCleanup = (command: AgentCommand) => command === 'cleanup' || command === 'preview-cleanup';
const isProjectWide = (command: AgentCommand) => command === 'finalize-all' || command === 'finalize-all-deploy';
const deploys = (command: AgentCommand) => command === 'deploy' || command.endsWith('-deploy');
const heads = (name: string) => `refs/heads/${name}`;
const refuse = (message: string): never => { throw new BranchError(409, message); };

/**
 * For verify-finish.ts only: awaited where a deployment can be held, as its checkout is made and before
 * its verification, so a message or a launch can be sent at that point. Unset, it costs nothing.
 */
export const commandPause: { at?: (point: 'checkout' | 'verify') => Promise<void> } = {};

/** How much of a failed step's output its report keeps: enough to say why it failed, not the whole run. */
export const FAILED_OUTPUT_LINES = 40;

/** A failed test, deploy or verify step in words, with the last of what it printed, so the report says why. */
export function failedStep(title: string, result: { code: number | null; timedOut: boolean; error?: string; tail: string }): string {
  const why = `${title} failed (${result.timedOut ? 'timeout' : `exit ${result.code ?? 'unknown'}`}).`;
  const output = result.error ?? outputTail(result.tail, FAILED_OUTPUT_LINES);
  return output.trim() ? `${why} Its last output:\n${output}` : why;
}

/**
 * `release`: run for the agent that asked, at once and under its grants (Amendment 251), while it waits
 * on the tool. `push`: the plan pushes, so it needs the push grant too.
 */
interface CommandOptions { environment?: boolean; release?: boolean; proposing?: boolean; cleanupAfter?: boolean; push?: boolean }

const PUSH_RULE = 'Bash(git push:*)';

/** The push grant (Amendment 251): a Codex agent's GitHub switch, a Claude agent's git push guardrail. */
export function agentMayPush(a: Agent): boolean {
  return a.provider === 'codex' ? a.autonomy.allowGithub === true : !a.autonomy.disallowedTools.includes(PUSH_RULE);
}

/** Each grant an agent's release needs, on its own (Amendment 251); a missing one is a hard denial, named. */
export function releasePermitted(a: Agent, command: AgentCommand, cleanupAfter = false, push = false): string | null {
  if (!supportsAgentRelease(a.provider)) return 'Agent release commands require Claude or Codex.';
  if (command === 'preview-cleanup') return null;
  if (a.parentId) return 'Only the owner of an exclusive job may run release commands. Ask the lead agent.';
  if (a.editReadOnly || isReadOnlyRole(a.role) || a.autonomy.mode === 'plan' || WRITE_TOOLS.every((tool) => a.autonomy.disallowedTools.includes(tool))) {
    return 'This agent is read-only. Use a writing agent that owns its worktree.';
  }
  const missing: string[] = [];
  if (command.startsWith('finalize') && a.autonomy.release?.finalize !== true) missing.push(RELEASE_PERMISSIONS.finalize);
  if (push && !agentMayPush(a)) missing.push(PUSH_PERMISSION);
  if (deploys(command) && a.autonomy.release?.deploy !== true) missing.push(RELEASE_PERMISSIONS.deploy);
  if ((command === 'cleanup' || cleanupAfter) && a.autonomy.release?.cleanup !== true) missing.push(RELEASE_PERMISSIONS.cleanup);
  return missing.length ? `Turn on ${missing.map((m) => `"${m}"`).join(' and ')} in this agent’s settings. Nothing was run.` : null;
}

export function permitted(db: Db, a: Agent, command: AgentCommand, shell: boolean, options: CommandOptions = {}): string | null {
  if (options.release) {
    const denied = options.environment ? (!supportsAgentRelease(a.provider) || a.parentId ? 'Only a Claude or Codex job owner may deploy.' : null)
      : releasePermitted(a, command, options.cleanupAfter, options.push);
    if (denied) return denied;
    if (!options.environment && deploys(command)) {
      const action = readyAction(db, a.id);
      if (savedEnvironment(db, a.id) || (action && db.prepare('SELECT 1 FROM environment_grants WHERE action_id = ?').get(action.id))) {
        return 'An environment grant cannot run a general or combined deployment.';
      }
    }
  }
  if (command === 'preview-cleanup') return null;
  const persona = getAgentPersona(db, a.id).persona;
  const config = persona && personaFor(personasFrom(readSettings()[PERSONAS_KEY] ?? null), renamedPersona(persona));
  const { autonomy } = a;
  if (a.editReadOnly || isReadOnlyRole(a.role) || config && config.tools.write === false || autonomy.mode === 'plan' ||
      WRITE_TOOLS.every((tool) => autonomy.disallowedTools.includes(tool))) return 'This agent is read-only.';
  const parent = a.parentId ? getAgent(db, a.parentId) : null;
  if (parent && parent.status !== 'done') return 'This helper is still managed by its orchestrator.';
  // The agent that asked may be mid-turn, waiting on this; an explicit stop or pause still ends it (Amendment 251).
  if (options.release) {
    if (a.status === 'stopped' || a.blockMode) return 'This agent was stopped or paused. Nothing more was run.';
  } else if ((!options.proposing && (a.status !== 'done' || a.blockMode || getRerunPending(db, a.id))) || pendingRequests(db).some((r) => r.agentId === a.id) ||
      listScheduled(db).some((m) => m.agentId === a.id && m.error === null)) return 'Wait for this agent to finish its current or scheduled work.';
  if (!options.environment && !isCleanup(command) && (config && config.tools.push === false || !options.release && a.provider === 'codex' && autonomy.allowGithub !== true)) return 'This agent needs permission to push the integration ref.';
  // The push guardrail off is only "no git push" (Amendment 251), not "no shell": it never stops a deploy's checks.
  if (shell && (config && config.tools.bash === false || autonomy.disallowedTools.some((rule) => rule !== PUSH_RULE && /^Bash(?:\(|$)/i.test(rule)))) {
    return 'This agent cannot run configured shell checks.';
  }
  return null;
}

function settled(db: Db, job: Job, agents = agentsForJob(db, job.id), requester?: string): boolean {
  // The agent that asked runs this itself (Amendment 251): its own job may be working only because it is.
  const others = agents.filter((a) => a.id !== requester);
  const ids = new Set(others.map((a) => a.id));
  const asking = requester !== undefined && agents.some((a) => a.id === requester) && job.status === 'working';
  return (job.status === 'done' || asking) && agents.length > 0 && agents.every((a) => a.projectId === job.projectId) &&
    others.every((a) => a.status === 'done' && !a.blockMode && !getRerunPending(db, a.id)) &&
    !pendingRequests(db).some((r) => ids.has(r.agentId)) &&
    !listScheduled(db).some((m) => m.error === null && ids.has(m.agentId));
}

async function eligible(db: Db, repo: BranchRepo, job: Job, branch: Pick<BranchInfo, 'name' | 'head' | 'worktree' | 'ahead' | 'upstream'>, cleanup: boolean, base: string, staged: boolean, proposing = false, deployOnly = false, requester?: string): Promise<string | null> {
  const agents = agentsForJob(db, job.id);
  if (agents.length !== 1 || !proposing && !settled(db, job, agents, requester) || hasQueuedFinish(job.id)) return 'Shared, active, or pending work.';
  const ws = new WorkspaceStore(db).get(job.id);
  if (job.isolation !== 'worktree' || !ws || ws.removedAt || ws.isolation !== 'worktree' || ws.projectId !== job.projectId ||
      ws.repoPath !== repo.root || ws.branch !== branch.name || ws.path !== job.worktreePath ||
      branch.worktree?.path !== ws.path || !ws.baseRef) return 'No exclusive Conductor worktree provenance.';
  if (listJobs(db).some((other) => other.id !== job.id && (other.worktreePath === ws.path ||
      other.projectId === job.projectId && other.branch === job.branch))) return 'Another job has a claim on this branch or path.';
  if (!await gitOk(repo.root, ['merge-base', '--is-ancestor', ws.baseRef, base]) ||
      !await gitOk(repo.root, ['merge-base', '--is-ancestor', ws.baseRef, branch.head])) return 'Branch includes work outside the recorded base.';
  if (cleanup) {
    if (branch.upstream) return 'This branch has an upstream.';
    try { await previewSafeCleanup(repo, branch.name, proposing || requester !== undefined ? job.id : undefined); } catch (error) {
      return error instanceof BranchError ? error.message : 'Could not verify safe cleanup.';
    }
    return null;
  }
  if (branch.worktree.uncommitted !== 0 && !staged) return 'Unstaged or ambiguous changes need review by their owner.';
  if (deployOnly) return null;
  if (branch.ahead === 0 && !staged) return 'Already integrated.';
  if ((await git(repo.root, ['rev-list', '--merges', `${ws.baseRef}..${branch.head}`])).trim()) return 'Imported merge commits have ambiguous ownership.';
  return null;
}

export interface PreparedCommand {
  agentId: string;
  projectId: string;
  plan: CommandPlan;
  root: string;
  checkout: string | null;
  test: string | null;
  deploy: ReturnType<typeof commandDeployment>;
  endpoint: string | null;
  indexes: Record<string, string>;
  /** Run for the agent that asked, at once, under its grants (Amendment 251). Absent for a user's command. */
  direct?: true;
  environment?: EnvironmentGrant;
}

async function sameRepository(repo: BranchRepo, path: string): Promise<boolean> {
  const common = async (cwd: string) => realpath((await git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim());
  const [a, b] = await Promise.all([common(repo.root), common(path).catch(() => null)]);
  return a === b;
}

export async function prepareAgentCommand(db: Db, agentId: string, command: AgentCommand, options: CommandOptions = {}): Promise<PreparedCommand> {
  const agent = getAgent(db, agentId);
  if (!agent) throw new BranchError(404, 'No such agent.');
  const project = listProjects(db).find((p) => p.id === agent.projectId);
  const repo = await projectRepo(db, agent.projectId, async () => refuse('Commands keep job records.'), options.release ? agentId : undefined);
  if (!project || !repo) throw new BranchError(404, 'No such project.');
  const state = await listBranches(repo);
  const target = state.branches.find((b) => b.isTarget);
  const test = project.testCommand?.trim() || null;
  const deploy = deploys(command) ? commandDeployment(readSettings()[deploymentKey(project.id)]) : null;
  const jobs = jobsForProject(db, project.id);
  // An agent's merge pushes only when asked, or when it goes on to deploy the merged revision (Amendment 251).
  const pushes = options.release === true && command.startsWith('finalize') ? options.push === true || deploys(command) : undefined;
  const plan: CommandPlan = { command, target: repo.target, targetHead: target?.head ?? '', destination: deploy?.destination ?? null, eligible: [], skipped: [], reason: null,
    ...(deploy?.deployTimeoutMinutes !== undefined ? { deployTimeoutMinutes: deploy.deployTimeoutMinutes } : {}),
    ...(options.cleanupAfter ? { cleanupAfter: true } : {}), ...(pushes !== undefined ? { push: pushes } : {}) };
  const prepared: PreparedCommand = { agentId, projectId: project.id, plan, root: repo.root, checkout: state.targetCheckout?.path ?? null, test, deploy, endpoint: null, indexes: Object.create(null) as Record<string, string>,
    ...(options.release ? { direct: true as const } : {}) };
  plan.reason = permitted(db, agent, command, !isCleanup(command) && (test !== null || deploys(command)), { ...options, push: pushes === true });
  if (repo.path !== repo.root) plan.reason ??= 'Register the repository root to run agent commands safely.';
  if (projectCommand(project.id)) plan.reason ??= 'A command is running for this project.';
  if (!target) plan.reason ??= 'The integration target does not exist.';
  if (deploys(command) && !deploy) plan.reason ??= 'Configure deployment and verification for this project in Settings.';
  if (deploys(command)) plan.reason ??= deploymentHeld(db, project.id);
  if (!isCleanup(command) && (state.targetCheckout?.path !== repo.path || !state.targetCheckout?.clean || target?.live || state.rootLive)) plan.reason ??= 'The integration checkout must be clean and idle.';
  if (!isCleanup(command) && jobs.some((j) => j.branch === repo.target && !settled(db, j))) plan.reason ??= 'The integration target has active or pending work.';
  if (!isCleanup(command) && !state.remote) plan.reason ??= 'Configure the project origin first.';
  if (jobs.some((j) => hasQueuedFinish(j.id))) plan.reason ??= 'An automatic When done workflow is running.';
  if (!plan.reason) {
    for (const other of listProjects(db)) {
      if (other.id !== project.id && await sameRepository(repo, other.path)) {
        plan.reason = 'Another registered project shares this repository.';
        break;
      }
    }
  }
  if (!target || plan.reason && !options.release) return prepared;
  if (!isCleanup(command) && !plan.reason) prepared.endpoint = await commandRemote(repo);
  if (command === 'deploy' && !options.release) return prepared;
  const scope = isProjectWide(command) ? state.branches : state.branches.filter((b) => b.name === getJob(db, agent.jobId)?.branch);
  for (const branch of scope) {
    const owners = jobs.filter((j) => j.branch === branch.name);
    const job = owners.length === 1 ? owners[0]! : null;
    if (options.release && job?.id === agent.jobId) plan.source = { name: branch.name, head: branch.head, jobId: job.id, path: job.worktreePath };
    const index = command !== 'deploy' && !isCleanup(command) && job && branch.worktree?.path === job.worktreePath && branch.worktree.uncommitted > 0
      ? await commandIndex(job.worktreePath) : null;
    const why = branch.isTarget || branch.name === project.defaultBranch ? 'Protected integration or default branch.'
      : !job || !isProjectWide(command) && job.id !== agent.jobId ? 'No proven ownership in this scope.'
      : await eligible(db, repo, job, branch, isCleanup(command), target.head, index !== null, options.proposing, command === 'deploy', options.release ? agentId : undefined);
    if (why) plan.skipped.push({ branch: branch.name, why });
    else if (job) {
      if (index) prepared.indexes[job.id] = index.raw;
      if (command !== 'deploy') plan.eligible.push({ name: branch.name, path: job.worktreePath, head: branch.head, jobId: job.id,
        ...(index ? { stagedPaths: index.paths } : {}) });
    }
  }
  if (options.release && command === 'deploy' && (!plan.source || plan.skipped.length)) plan.reason ??= 'Deploy requires the requesting job’s exclusive, clean worktree.';
  return prepared;
}

/** The direct deploy tool and the read-only screen ask the same question. No receipt or claim here. */
export async function inspectDeploy(db: Db, agentId: string, except?: string): Promise<{ eligibility: DeployEligibility; prepared?: PreparedCommand }> {
  const agent = getAgent(db, agentId);
  if (!agent) throw new BranchError(404, 'No such agent.');
  const project = getProject(db, agent.projectId);
  if (!project) throw new BranchError(404, 'No such project.');
  const current = readyAction(db, agentId);
  const general = agent.autonomy.release?.deploy === true;
  // A read-only inspection of a pre-upgrade database must neither migrate it nor grant access.
  const available = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'environment_grants'").get();
  const workflow = managed(agentId);
  let approved = available ? savedEnvironment(db, agentId) : null;
  if (workflow) {
    try { approved = intent(db, agentId, except).scope; } catch { approved = null; }
  }
  const candidate = await attested('inspect', agentId, undefined, except, db).catch(() => null);
  const reasons: string[] = [];
  // Match the tool call, never echo its arguments, response or credentials.
  const denied = db.prepare(`SELECT s.seq, s.ts, s.agent_id, s.job_id FROM events s WHERE s.project_id = ? AND s.kind = 'tool_start'
    AND json_extract(s.payload,'$.tool') IN ('command_deploy','mcp__conductor__command_deploy')
    AND EXISTS (SELECT 1 FROM events e WHERE e.agent_id = s.agent_id AND e.job_id = s.job_id AND e.seq > s.seq
      AND e.kind = 'tool_end' AND json_extract(e.payload,'$.ok') = 0
      AND json_extract(e.payload,'$.toolUseId') = json_extract(s.payload,'$.toolUseId'))
    ORDER BY s.seq DESC LIMIT 5`).all(project.id);
  const eligibility: DeployEligibility = {
    agentId, agentName: agent.name || agent.role, projectId: project.id, projectName: project.name, jobId: agent.jobId,
    actionNumber: current?.number, approved, candidate, general, source: 'none', target: null, revision: null, reasons,
    denials: denied.map((row) => ({ seq: Number(row.seq), ts: String(row.ts), agentId: String(row.agent_id), jobId: String(row.job_id) })),
  };
  if (!available) reasons.push('Environment grant storage is unavailable on this build.');
  const other = available && current && db.prepare('SELECT agent_id FROM environment_grants WHERE action_id = ? AND agent_id != ?').get(current.id, agentId);
  if (other) reasons.push('The Action has an environment grant for a different agent. It cannot transfer.');
  if (!except && (projectCommand(project.id) || db.prepare("SELECT 1 FROM release_requests WHERE project_id = ? AND state IN ('running','queued','awaiting_approval')").get(project.id))) {
    reasons.push('Another release or command is running for this project.');
  }
  const held = unaccountedDeployment(db, project.id, except);
  if (held) reasons.push(`A previous deployment (receipt ${held.id}) is not accounted for.`);
  if (jobsForProject(db, project.id).some((j) => hasQueuedFinish(j.id))) reasons.push('An automatic When done workflow is running.');
  // The standard grant is the usual path (Action #38); an environment grant applies only once one is saved
  // or offered, and then only to an agent without the standard grant. Every unmet condition is listed.
  if (!workflow && !approved && !other && (general || !candidate)) {
    eligibility.source = general ? 'general' : 'none';
    const missing = releasePermitted(agent, 'deploy');
    if (missing) reasons.push(missing);
    if (!commandDeployment(readSettings()[deploymentKey(project.id)])) reasons.push('Configure deployment and verification for this project in Settings.');
    try {
      const prepared = await prepareAgentCommand(db, agentId, 'deploy', { release: true, proposing: true });
      eligibility.target = prepared.plan.destination;
      eligibility.revision = prepared.plan.targetHead || null;
      for (const why of [prepared.plan.reason, ...prepared.plan.skipped.map((skip) => skip.why)]) if (why && !reasons.includes(why)) reasons.push(why);
      return general ? { eligibility, prepared } : { eligibility };
    } catch {
      reasons.push('Cannot verify the project checkout or origin.');
      return { eligibility };
    }
  }
  const config = commandDeployment(readSettings()[deploymentKey(project.id)]);
  const scope = approved ?? candidate;
  eligibility.target = scope?.host ?? config?.destination ?? null;
  eligibility.revision = scope?.repositories[0]?.revision ?? null;
  if (general) reasons.push('General production deployment must be off for an environment grant.');
  if (!approved) reasons.push(NO_ENVIRONMENT_GRANT);
  if (!scope && !config) reasons.push('No deployment and verification configuration is saved for this project.');
  if (!candidate) reasons.push('No verified restricted service, deployment identity, target or deploy/verify configuration.');
  if (!current) reasons.push('An assigned, ready Action is required.');
  if (approved && !isDeepStrictEqual(approved, candidate)) reasons.push('The approved target, identity, operations or revisions cannot be confirmed.');
  if (scope) {
    if (!assignedScope(db, agent, scope)) reasons.push('The project, agent, job or Action assignment changed.');
    reasons.push(...await revisionProblems(project, scope, workflow));
  }
  const why = permitted(db, agent, 'deploy', false, { release: true, environment: true });
  if (why) reasons.push(why);
  const job = getJob(db, agent.jobId);
  const ws = new WorkspaceStore(db).get(agent.jobId);
  if (!job || job.projectId !== agent.projectId || job.isolation !== 'worktree' || !ws || ws.removedAt ||
      ws.isolation !== 'worktree' || ws.repoPath !== project.path || ws.projectId !== project.id ||
      ws.path !== job.worktreePath || ws.branch !== job.branch || agentsForJob(db, agent.jobId).length !== 1 ||
      !settled(db, job, undefined, agent.id)) reasons.push('An exclusive, active or finished job worktree is required.');
  else {
    const read = (args: string[]) => git(job.worktreePath, ['-c', 'core.fsmonitor=false', ...args], { timeoutMs: 3000, env: { GIT_NO_LAZY_FETCH: '1' } }).then((s) => s.trim(), () => null);
    if (await read(['symbolic-ref', 'HEAD']) !== heads(job.branch) ||
        await read(['status', '--porcelain', '--untracked-files=all']) !== '') reasons.push('The owning job worktree must be clean and on its recorded branch.');
  }
  if (!approved || reasons.length) return { eligibility };
  eligibility.source = 'environment';
  const first = approved.repositories[0]!;
  return { eligibility, prepared: {
    agentId, projectId: project.id, direct: true, environment: approved,
    plan: { command: 'deploy', target: first.branch, targetHead: first.revision, destination: approved.host, eligible: [], skipped: [], reason: null },
    root: project.path, checkout: null, test: null, deploy: null, endpoint: null, indexes: {},
  } };
}

async function runEnvironment(db: Db, scope: EnvironmentGrant, run: CommandRun, validate: () => void, save: () => void): Promise<void> {
  for (const operation of ['deploy', 'verify'] as const) {
    const { eligibility } = await inspectDeploy(db, scope.agentId, run.id);
    validate();
    const agent = getAgent(db, scope.agentId);
    if (eligibility.reasons.length || !isDeepStrictEqual(eligibility.approved, scope) || !agent ||
        !assignedScope(db, agent, scope) || !isDeepStrictEqual(managed(agent.id) ? intent(db, agent.id, run.id).scope : savedEnvironment(db, agent.id), scope) ||
        agent.autonomy.release?.deploy || permitted(db, agent, 'deploy', false, { release: true, environment: true }) ||
        deploymentHeld(db, scope.projectId, run.id)) refuse('Environment grant, assignment, target or revisions changed. Stopped.');
    run.current = (operation === 'deploy' ? 'Deploying to ' : 'Verifying ') + scope.host + ' · ' + scope.instance + ' · ' + scope.region;
    if (operation === 'deploy') {
      run.reservation = { destination: scope.host, revision: scope.repositories[0]!.revision, phase: 'deploying',
        since: new Date().toISOString(), config: 'environment:' + scope.deployDigest + ':' + scope.verifyDigest };
      run.deployStarted = true;
    } else run.reservation!.phase = 'verifying';
    save();
    await attested(operation, scope.agentId, scope, run.id, db, run.report);
    run.report.push(run.current + ' passed.');
    if (operation === 'deploy') run.deployed = true;
    else run.reservation = { ...run.reservation!, phase: 'settled', settled: 'completed' };
    save();
  }
  run.state = 'done';
}

export function saveCommand(db: Db, agentId: string, projectId: string, run: CommandRun): void {
  db.prepare(`INSERT INTO agent_commands (id, agent_id, project_id, result, running) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET result=excluded.result, running=excluded.running`)
    .run(run.id, agentId, projectId, JSON.stringify(run), run.state === 'running' ? 1 : 0);
}

export function readCommand(db: Db, agentId: string, id: string): CommandRun | null {
  const row = db.prepare('SELECT result FROM agent_commands WHERE agent_id = ? AND id = ?').get(agentId, id);
  return row ? JSON.parse(String(row.result)) as CommandRun : null;
}

export function latestCommand(db: Db, agentId: string): CommandRun | null {
  const row = db.prepare('SELECT result FROM agent_commands WHERE agent_id = ? ORDER BY rowid DESC LIMIT 1').get(agentId);
  return row ? JSON.parse(String(row.result)) as CommandRun : null;
}

export function recoverAgentCommands(db: Db): void {
  for (const row of db.prepare('SELECT agent_id, project_id, result FROM agent_commands WHERE running = 1').all()) {
    const run = JSON.parse(String(row.result)) as CommandRun;
    // Its deployment's process outlived the restart (Amendment 252): followed, never run again.
    if (run.reservation && reservationHolds(run.reservation) && workerAlive(run.reservation.worker)) {
      run.current = `Following the deployment still running after a restart (process ${run.reservation.worker!.pid})`;
      run.report.push(`Conductor restarted while this deployed. Its process ${run.reservation.worker!.pid} still runs: Conductor follows it, never runs it again, and verifies it when it ends.`);
      saveCommand(db, String(row.agent_id), String(row.project_id), run);
      continue;
    }
    if (run.reservation && reservationHolds(run.reservation)) run.reservation.phase = 'uncertain';
    run.report.push(`Interrupted during ${run.current ?? 'startup'}. Review the refs and deployment before running another command.`);
    run.state = 'interrupted';
    run.current = null;
    const outcome = deployOutcome(run);
    if (outcome) run.report.push(outcome);
    saveCommand(db, String(row.agent_id), String(row.project_id), run);
  }
}

/** The runs this daemon is executing now (Amendment 252): followDeployments leaves them to their executor. */
const executing = new Set<string>();
export const isExecuting = (id: string) => executing.has(id);

export function startAgentCommand(db: Db, prepared: PreparedCommand, id: string, options?: { validate: () => void; complete: (run: CommandRun) => void }): CommandRun {
  if (prepared.plan.reason) refuse(prepared.plan.reason);
  if (jobsForProject(db, prepared.projectId).some((job) => hasQueuedFinish(job.id))) refuse('An automatic When done workflow is running.');
  const release = reserveProjectCommand(prepared.projectId, deploys(prepared.plan.command));
  if (!release) throw new BranchError(409, 'A command is already running for this project.');
  const run: CommandRun = { id, plan: prepared.plan, state: 'running', current: 'Checking the confirmed scope', report: [] };
  try { saveCommand(db, prepared.agentId, prepared.projectId, run); }
  catch (error) { release(); throw error; }
  executing.add(id);
  void execute(db, prepared, run, options?.validate).finally(() => {
    executing.delete(id);
    release();
    options?.complete(run);
  }).catch((error) => console.error('[command]', error));
  return run;
}

async function execute(db: Db, p: PreparedCommand, run: CommandRun, validate?: () => void): Promise<void> {
  const { agentId, projectId, plan, endpoint } = p;
  const { command } = plan;
  let tip = plan.targetHead;
  const finalized: CommandBranch[] = [];
  const save = () => saveCommand(db, agentId, projectId, run);
  const stage = (current: string) => { run.current = current; save(); };
  const say = (line: string) => { run.report.push(line); save(); };
  try {
    if (p.environment) {
      if (!validate || !p.direct || command !== 'deploy') throw new BranchError(409, 'Invalid environment request.');
      return await runEnvironment(db, p.environment, run, validate, save);
    }
    const asking = p.direct ? agentId : undefined;
    const repo = await projectRepo(db, projectId, async () => refuse('Commands keep job records.'), asking);
    if (!repo || repo.root !== p.root || repo.target !== plan.target) throw new BranchError(409, 'The integration target changed.');
    const guard = async (item = command === 'deploy' ? plan.source : undefined, cleaning = isCleanup(command)): Promise<void> => {
      const authorize = () => {
        validate?.();
        const current = getAgent(db, agentId);
        if (!current || current.projectId !== projectId || plan.source && current.jobId !== plan.source.jobId) throw new BranchError(409, 'The requesting agent changed.');
        const denied = permitted(db, current, command, !isCleanup(command) && (p.test !== null || deploys(command)),
          { release: validate !== undefined || p.direct === true, cleanupAfter: plan.cleanupAfter, push: plan.push === true });
        if (denied) refuse(denied);
        return current;
      };
      // An agent waiting for this to settle is interest, not a conflict (Amendment 251): its message,
      // launch or resume starts when this ends, so it never stops the run. Stops, revoked grants,
      // changed refs and live writers below still do.
      const agent = authorize();
      const fresh = await projectRepo(db, projectId, async () => refuse('Commands keep job records.'), asking);
      if (!fresh || fresh.root !== p.root || fresh.target !== plan.target) refuse('The integration target changed.');
      const worktrees = await listWorktrees(repo.root);
      const target = worktrees.find((wt) => wt.branch === plan.target);
      if ((await git(repo.root, ['rev-parse', heads(plan.target)])).trim() !== tip) refuse('The integration ref changed.');
      const jobs = jobsForProject(db, projectId);
      if (!isCleanup(command) && (target?.path !== p.checkout || fresh!.rootLive ||
          !await gitOk(p.checkout!, ['diff', '--quiet', 'HEAD', '--']) ||
          jobs.some((j) => j.branch === plan.target && !settled(db, j)) ||
          (listProjects(db).find((project) => project.id === projectId)?.testCommand?.trim() || null) !== p.test ||
          JSON.stringify(deploys(command) ? commandDeployment(readSettings()[deploymentKey(projectId)]) : null) !== JSON.stringify(p.deploy))) {
        refuse('The integration checkout, configured checks, or deployment changed.');
      }
      if (item) {
        const job = jobs.find((j) => j.id === item.jobId);
        const wt = worktrees.find((w) => w.branch === item.name && w.path === item.path && w.head === item.head);
        if (!job || !wt || wt.locked || wt.prunable || !isProjectWide(command) && job.id !== agent.jobId) {
          throw new BranchError(409, `${item.name} changed after confirmation.`);
        }
        const [dirty, upstream, ahead] = await Promise.all([
          git(item.path, ['status', '--porcelain=v1', '-z', '--untracked-files=all']),
          git(repo.root, ['for-each-ref', '--format=%(upstream)', heads(item.name)]),
          git(repo.root, ['rev-list', '--count', `${tip}..${item.head}`]),
        ]);
        const branch = { name: item.name, head: item.head, ahead: Number(ahead.trim()),
          worktree: { path: item.path, uncommitted: dirty ? 1 : 0 },
          upstream: upstream.trim() ? { ref: upstream.trim(), ahead: 0, behind: 0 } : null };
        const why = await eligible(db, repo, job, branch, cleaning, plan.targetHead, item.stagedPaths !== undefined, false, command === 'deploy', p.direct ? agentId : undefined);
        if (why && why !== 'Already integrated.') refuse(`${item.name}: ${why}`);
      }
      authorize(); // Git probes above can yield across a revocation.
    };
    const check = async (title: string, script: string, cwd: string, revision?: string, runner: Parameters<typeof runTestCommand>[4] = {}, timeoutMs = TEST_TIMEOUT_MS) => {
      run.check = { stage: title, startedAt: new Date().toISOString(), limitMinutes: timeoutMs / 60_000 };
      stage(title);
      const result = await runTestCommand(script, cwd, timeoutMs, revision, runner);
      run.check.elapsedMs = result.ms;
      if (result.timedOut) say(`${title} timed out after ${run.check.limitMinutes} minutes.`);
      if (result.code !== 0 || result.timedOut) refuse(failedStep(title, result));
      say(`${title} passed.`);
    };
    // Kept, whatever the plan said (Amendment 251): a worktree an agent waits to work in, and the one the
    // agent that asked is still working in.
    const awaited = (item: CommandBranch) => commandWaiters(projectId).some((id) => getAgent(db, id)?.jobId === item.jobId);
    const inUse = (item: CommandBranch) => {
      const owner = getAgent(db, agentId);
      return p.direct === true && owner?.jobId === item.jobId && owner.status !== 'done' && owner.status !== 'stopped' && owner.status !== 'failed';
    };
    const keep = (item: CommandBranch): string | null => awaited(item) ? `Preserved ${item.name}: an agent is waiting to work in it.`
      : inUse(item) ? `Preserved ${item.name}: its agent is still working in it. Clean it up once it is idle.` : null;
    if (!isCleanup(command) && command !== 'deploy' && plan.eligible.length === 0) refuse('There are no eligible branches to finalize.');
    await guard();
    if (!isCleanup(command)) {
      stage('Verifying origin');
      if (!endpoint || await commandRemote(repo) !== endpoint || await commandRemoteTip(repo, endpoint, plan.target) !== tip) {
        refuse(`Local ${plan.target} and its origin ref differ. Review the divergence first.`);
      }
      say(`Verified origin/${plan.target} at ${tip}.`);
    }
    for (const planned of plan.eligible) {
      let item = planned;
      if (isCleanup(command)) {
        const kept = keep(item);
        if (kept) { say(kept); continue; }
        stage(`Cleaning ${item.name}`);
        await cleanUpMerged(repo, item.name, () => guard(item));
        db.prepare('INSERT OR IGNORE INTO command_cleanups (job_id) VALUES (?)').run(item.jobId);
        say(`Removed ${heads(item.name)} at ${item.head} and worktree ${item.path}. Job ${item.jobId} was kept.`);
        continue;
      }
      await guard(item);
      if (item.stagedPaths) {
        stage(`Committing reviewed index on ${item.name}`);
        const sha = await commitCommandIndex(repo, item, p.indexes[item.jobId]!, () => guard(item));
        say(`Committed the reviewed index at ${sha} on ${heads(item.name)}.`);
        item = { name: item.name, path: item.path, jobId: item.jobId, head: sha };
      }
      if (p.test) await check(`Test ${item.name}`, p.test, item.path);
      await guard(item);
      stage(`Merging ${item.name}`);
      const preview = await previewMerge(repo, item.name, plan.target);
      if (preview.ahead === 0) { say(`Skipped ${heads(item.name)} at ${item.head}: already integrated.`); continue; }
      if (preview.reason || preview.conflicts === null || preview.conflicts.length) {
        refuse(preview.reason ?? (preview.conflicts ? `Merge conflict in ${preview.conflicts.join(', ')}.` : 'Merge conflict preview is unavailable.'));
      }
      const merged = await branchAction(repo, { action: 'merge', branch: item.name, into: plan.target }, () => guard(item), item.head);
      if (!merged.ok || !merged.sha) throw new BranchError(409, `Merge of ${item.name} failed. Review the checkout.`);
      const parents = (await git(repo.root, ['rev-list', '--parents', '-n', '1', merged.sha])).trim().split(' ');
      if (parents[1] !== tip || parents[2] !== item.head) refuse('The merge parents differ from the plan. The new local revision was kept for review.');
      tip = merged.sha;
      finalized.push(item);
      say(`Merged ${heads(item.name)} at ${item.head} from ${item.path} into ${heads(plan.target)} at ${tip}.`);
    }
    if (!isCleanup(command)) {
      await guard();
      if (p.test) await check(`Test ${plan.target}`, p.test, p.checkout!);
      await guard();
      if (tip !== plan.targetHead && plan.push === false) {
        say(`Merged into ${heads(plan.target)} at ${tip}. Not pushed: no push was asked for.`);
      } else if (tip !== plan.targetHead) {
        stage('Pushing and verifying origin');
        await pushCommandRevision(repo, endpoint!, tip, plan.targetHead, () => guard());
        say(`Pushed and verified origin/${plan.target} at ${tip}.`);
      }
      if (p.deploy) {
        await guard();
        if (await commandRemote(repo) !== endpoint || await commandRemoteTip(repo, endpoint!, plan.target) !== tip) refuse('Origin no longer matches the revision to deploy.');
        await guard();
        stage('Preparing a detached deployment checkout');
        await commandPause.at?.('checkout');
        const checkout = await mkdtemp(join(tmpdir(), 'conductor-deploy-'));
        await guard();
        say(`Deployment checkout ${checkout} at ${tip}.`);
        await git(repo.root, ['worktree', 'add', '--detach', '--', checkout, tip]);
        const guardDeployment = async () => {
          await guard();
          if ((await git(checkout, ['rev-parse', 'HEAD'])).trim() !== tip) refuse('The deployment checkout moved.');
          await guard();
        };
        await guardDeployment();
        // The project's deployment reservation (Amendment 252), held until this is accounted for: no other
        // deployment of the project starts meanwhile, by any path, across restarts.
        const held = deploymentHeld(db, projectId, run.id);
        if (held) refuse(held);
        run.reservation = { revision: tip, destination: p.deploy.destination, phase: 'deploying', since: new Date().toISOString(), config: deployConfigPrint(p.deploy) };
        // From here a failure may have changed the live service: the report says which (Amendment 251).
        run.deployStarted = true;
        say(`Deployment started at ${run.reservation.since} · limit ${plan.deployTimeoutMinutes ?? DEFAULT_DEPLOY_MINUTES} minutes.`);
        await check(`Deploy ${tip} to ${p.deploy.destination}`, p.deploy.command, checkout, tip, {
          keep: true,
          onSpawn: (pid) => { const worker = workerIdentity(pid); if (worker && run.reservation) { run.reservation.worker = worker; save(); } },
        }, (plan.deployTimeoutMinutes ?? DEFAULT_DEPLOY_MINUTES) * 60_000);
        run.deployed = true;
        run.reservation.phase = 'verifying';
        save();
        await guardDeployment();
        await commandPause.at?.('verify');
        await guardDeployment();
        await check(`Verify deployment to ${p.deploy.destination} at ${tip}`, p.deploy.verify, checkout, tip);
        run.reservation = { ...run.reservation, phase: 'settled', settled: 'completed' };
        save();
        await guardDeployment();
        if (await commandRemote(repo) !== endpoint || await commandRemoteTip(repo, endpoint!, plan.target) !== tip) {
          refuse('Origin changed during deployment. Review the deployed revision before requesting another command.');
        }
        try {
          await checkDisposableWorktree(checkout);
          await git(repo.root, ['worktree', 'remove', '--', checkout]);
        } catch {
          say(`Preserved deployment checkout ${checkout} because it could not be verified safe to remove.`);
        }
      }
    }
    if (plan.cleanupAfter) {
      for (const item of finalized) {
        const kept = keep(item);
        if (kept) { say(kept); continue; }
        stage(`Previewing cleanup of ${item.name}`);
        await guard(item);
        try {
          await guard(item, true);
        } catch (error) {
          if (!(error instanceof BranchError)) throw error;
          say(`Preserved ${item.name}: ${error.message}`);
          continue;
        }
        stage(`Cleaning ${item.name}`);
        await cleanUpMerged(repo, item.name, () => guard(item, true));
        db.prepare('INSERT OR IGNORE INTO command_cleanups (job_id) VALUES (?)').run(item.jobId);
        say(`Removed ${heads(item.name)} at ${item.head} and worktree ${item.path}. Job ${item.jobId} was kept.`);
      }
    }
    run.state = 'done';
  } catch (error) {
    const detail = error instanceof BranchError ? error.message : 'A Git or filesystem operation failed. Review the reported steps and the worktrees.';
    run.report.push(`${run.current ?? 'Command'}: ${detail}`);
    run.state = 'failed';
    const outcome = deployOutcome(run);
    if (outcome) run.report.push(outcome);
    if (run.reservation && reservationHolds(run.reservation)) {
      run.reservation.phase = 'uncertain';
      run.report.push('This project’s next deployment waits until this one is accounted for: verify it, or check it and release it, in Needs You.');
    }
  } finally {
    run.current = null;
    save();
    hub().broadcast({ type: 'branches', projectId });
  }
}
