import { createHash } from 'node:crypto';
import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { checkpoint } from './checkpoint.js';
import { intent, reservedWorkflowTarget, workflowRoute } from './workflow.js';
import { readyAction, assignedScope, attested, revisionProblems, savedEnvironment } from './environment.js';
import type { ScopedRelease, ReleaseStep, DeployEligibility, DeploymentScope, Agent, AgentCommand, BranchInfo, CommandBranch, CommandPlan, CommandRun, Job } from '@conductor/shared';
import { releaseLead, RELEASE_STEPS, jobWhenDone, stepsOn, NO_ENVIRONMENT_GRANT, DEFAULT_DEPLOY_MINUTES, commandDeployment, deploymentKey, deployOutcome, isReadOnlyRole, PERSONAS_KEY, personaFor, personasFrom, PUSH_PERMISSION, RELEASE_PERMISSIONS, renamedPersona, reservationHolds, supportsAgentRelease, WRITE_TOOLS } from '@conductor/shared';
import type { Db } from '../db/index.js';
import { hub } from '../hub.js';
import { readSettings } from '../settings.js';
import { BranchError, branchAction, checkDisposableWorktree, cleanUpMerged, commandIndex, commitCommandIndex, commandRemote, commandRemoteTip, listBranches, previewMerge, previewSafeCleanup, pushCommandRevision, pushJobRevision, type BranchRepo } from '../workspace/branches.js';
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
function publication(request?: ScopedRelease, workflow = false) {
  // A prepared Workflow release uses its selected commits, independent of Git publication.
  const steps = workflow ? request?.steps.filter(step => step !== 'deploy') : request?.steps;
  return {
    localOnly: steps?.length === 1 && steps.includes('commit'),
    publishJobs: steps?.length === 2 && steps.includes('commit') && steps.includes('push'),
    needsOrigin: !steps || steps.includes('push') || steps.includes('deploy'),
  };
}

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
interface CommandOptions { request?: ScopedRelease; steps?: ReleaseStep[]; project?: boolean; environment?: boolean; release?: boolean; proposing?: boolean; cleanupAfter?: boolean; push?: boolean }

const PUSH_RULE = 'Bash(git push:*)';

/** The push grant (Amendment 251): a Codex agent's GitHub switch, a Claude agent's git push guardrail. */
export function agentMayPush(a: Agent): boolean {
  return a.provider === 'codex' ? a.autonomy.allowGithub === true : !a.autonomy.disallowedTools.includes(PUSH_RULE);
}

// A saved grant previously vetoed by the legacy persona flag needs one explicit decision.
export function migrateReleaseGrants(db: Db) {
  const personas = personasFrom(readSettings()[PERSONAS_KEY] ?? null);
  for (const row of db.prepare('SELECT agent_id FROM release_review WHERE operations IS NULL').all()) {
    const id = String(row.agent_id);
    const a = getAgent(db, id);
    if (!a) continue;
    // Preserve local commits already permitted through the Codex GitHub connection.
    if (a.provider === 'codex' && a.autonomy.allowGithub && !capabilityDenial(a, [], false) && getJob(db, a.jobId)?.isolation === 'worktree') {
      db.prepare("UPDATE agents SET autonomy=json_set(autonomy, '$.release.commit', json('true')) WHERE id=?").run(id);
    }
    const name = getAgentPersona(db, id).persona;
    const blocked = name && personaFor(personas, renamedPersona(name))?.tools.push === false;
    const ops = blocked ? [agentMayPush(a) && 'push', a.autonomy.release?.finalize && 'merge',
      a.autonomy.release?.deploy && !savedEnvironment(db, id) && 'deploy'].filter(Boolean) : [];
    if (ops.length) db.prepare('UPDATE release_review SET operations=? WHERE agent_id=?').run(JSON.stringify(ops), id);
    else db.prepare('DELETE FROM release_review WHERE agent_id=?').run(id);
  }
}

export function releaseReview(db: Db, agent: Agent): string[] {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='release_review'").get()) return [];
  const row = db.prepare('SELECT operations FROM release_review WHERE agent_id=? AND job_id=?').get(agent.id, agent.jobId);
  return row ? JSON.parse(String(row.operations ?? '["merge","push","deploy"]')) : [];
}

/** A later change to a switch supersedes a pending legacy persona decision for that switch only. */
export function reconcileGrants(db: Db, before: Agent, after: Agent) {
  const pending = releaseReview(db, before);
  const remaining = pending.filter(op => {
    if (op === 'push') return agentMayPush(before) === agentMayPush(after);
    const key = op === 'merge' ? 'finalize' : 'deploy';
    return !!before.autonomy.release?.[key] === !!after.autonomy.release?.[key];
  });
  if (remaining.length !== pending.length) {
    db.prepare('UPDATE release_review SET operations=? WHERE agent_id=? AND job_id=?')
      .run(JSON.stringify(remaining), before.id, before.jobId);
  }
}

export function requestedSteps(command: AgentCommand, cleanup = false, push = false): ReleaseStep[] {
  const steps: ReleaseStep[] = [];
  if (command.startsWith('finalize')) steps.push('merge');
  if (push) steps.push('push');
  if (deploys(command)) steps.push('deploy');
  if (cleanup || command === 'cleanup') steps.push('cleanup');
  return steps;
}

export function capabilityDenial(a: Agent, steps: ReleaseStep[], project = false, db?: Db): string | null {
  if (!supportsAgentRelease(a.provider)) return 'Agent release commands require Claude or Codex.';
  if (a.parentId) return 'Only the owner of an exclusive job may run release commands. Ask the lead agent.';
  const persona = db && getAgentPersona(db, a.id).persona;
  if (a.editReadOnly || isReadOnlyRole(a.role) || a.autonomy.mode === 'plan' ||
      persona && personaFor(personasFrom(readSettings()[PERSONAS_KEY] ?? null), renamedPersona(persona))?.tools.write === false ||
      WRITE_TOOLS.every(tool => a.autonomy.disallowedTools.includes(tool))) return 'This agent is read-only. Use a writing agent that owns its worktree.';
  const grants = a.autonomy.release;
  const pending = db ? releaseReview(db, a).filter(op => steps.includes(op as ReleaseStep) && !(op === 'deploy' && workflowRoute(db, a.id))) : [];
  if (pending.length) return 'Review previously blocked permissions in Agent instructions: ' + pending.join(', ') + '.';
  const missing: string[] = [];
  if (project && !grants?.project) missing.push(RELEASE_PERMISSIONS.project);
  for (const step of steps) {
    if (step === 'push') {
      if (!agentMayPush(a)) missing.push(PUSH_PERMISSION);
    } else {
      const key = step === 'merge' ? 'finalize' : step;
      if (grants?.[key] !== true) missing.push(RELEASE_PERMISSIONS[key]);
    }
    if (step === 'commit' && a.autonomy.disallowedTools.includes('Bash(git commit:*)')) return 'Git commit explicitly denied by tool policy.';
  }
  return missing.length ? 'Turn on ' + missing.map(m => '"' + m + '"').join(' and ') + ' in this agent’s settings. Nothing was run.' : null;
}

export function releasePermitted(a: Agent, command: AgentCommand, cleanupAfter = false, push = false): string | null {
  return command === 'preview-cleanup' ? null : capabilityDenial(a, requestedSteps(command, cleanupAfter, push), isProjectWide(command));
}

export function permitted(db: Db, a: Agent, command: AgentCommand, shell: boolean, options: CommandOptions = {}): string | null {
  const workflow = deploys(command) && workflowRoute(db, a.id);
  if (deploys(command) && !options.environment && (workflow || reservedWorkflowTarget(a.projectId))) {
    return 'Request the Workflow release in a Conductor message.';
  }
  if (options.release) {
    const denied = options.environment && !workflow ? (!supportsAgentRelease(a.provider) || a.parentId ? 'Only a Claude or Codex job owner may deploy.' : null)
      : command === 'preview-cleanup' ? null : capabilityDenial(a, options.request?.steps ?? options.steps ?? requestedSteps(command, options.cleanupAfter, options.push), options.request ? options.request.scope === 'project' : options.project ?? isProjectWide(command), db);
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
  if (!options.release && command.startsWith('finalize') && a.provider === 'codex' && autonomy.allowGithub !== true) return 'This agent needs permission to push the integration ref.';
  // The push guardrail off is only "no git push" (Amendment 251), not "no shell": it never stops a deploy's checks.
  if (shell && !workflow && (config && config.tools.bash === false || autonomy.disallowedTools.some((rule) => rule !== PUSH_RULE && /^Bash(?:\(|$)/i.test(rule)))) {
    return 'This agent cannot run configured shell checks.';
  }
  return null;
}

function settled(db: Db, job: Job, agents = agentsForJob(db, job.id), requester?: string): boolean {
  // The agent that asked runs this itself (Amendment 251): its own job may be working only because it is.
  const others = agents.filter((a) => a.id !== requester);
  const ids = new Set(others.map((a) => a.id));
  const asking = requester !== undefined && agents.some((a) => a.id === requester) && job.status === 'working';
  return (job.status === 'done' || asking) && !!releaseLead(agents) && agents.every((a) => a.projectId === job.projectId) &&
    others.every((a) => (a.status === 'done' || a.parentId && (a.status === 'failed' || a.status === 'stopped')) && !a.blockMode && !getRerunPending(db, a.id)) &&
    !pendingRequests(db).some((r) => ids.has(r.agentId)) &&
    !listScheduled(db).some((m) => m.error === null && ids.has(m.agentId));
}

async function eligible(db: Db, repo: BranchRepo, job: Job, branch: Pick<BranchInfo, 'name' | 'head' | 'worktree' | 'ahead' | 'upstream'>, cleanup: boolean, base: string, staged: boolean, proposing = false, deployOnly = false, requester?: string): Promise<string | null> {
  const agents = agentsForJob(db, job.id);
  if (!releaseLead(agents) || !proposing && !settled(db, job, agents, requester) || !proposing && hasQueuedFinish(job.id)) return 'Shared, active, or pending work.';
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
  requesterJob?: string;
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
  environment?: DeploymentScope;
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
  // Only the caller waiting on its own tool can be discounted as a live writer.
  const asking = options.release && !options.request?.coordinator ? agentId : undefined;
  const repo = await projectRepo(db, agent.projectId, async () => refuse('Commands keep job records.'), asking);
  if (!project || !repo) throw new BranchError(404, 'No such project.');
  const state = await listBranches(repo);
  const target = state.branches.find((b) => b.isTarget);
  const request = options.request;
  const { localOnly, publishJobs, needsOrigin } = publication(request, !deploys(command) && request?.steps.includes('deploy'));
  const wide = request?.scope === 'project' || isProjectWide(command);
  const test = localOnly ? null : project.testCommand?.trim() || null;
  const deploy = deploys(command) ? commandDeployment(readSettings()[deploymentKey(project.id)]) : null;
  const jobs = jobsForProject(db, project.id);
  // Existing manual plans default to publishing. An agent must explicitly request push.
  const pushes = options.release === true && command.startsWith('finalize') ? options.push === true : undefined;
  const plan: CommandPlan = { command, request,
    requester: { agentId, projectId: project.id, jobId: agent.jobId, name: agent.name ?? agent.role }, target: repo.target, targetHead: target?.head ?? '', destination: deploy?.destination ?? null, eligible: [], skipped: [], reason: null,
    ...(deploy?.deployTimeoutMinutes !== undefined ? { deployTimeoutMinutes: deploy.deployTimeoutMinutes } : {}),
    ...(options.cleanupAfter ? { cleanupAfter: true } : {}), ...(pushes !== undefined ? { push: pushes } : {}) };
  const prepared: PreparedCommand = { requesterJob: agent.jobId, agentId, projectId: project.id, plan, root: repo.root, checkout: state.targetCheckout?.path ?? null, test, deploy, endpoint: null, indexes: Object.create(null) as Record<string, string>,
    ...(options.release ? { direct: true as const } : {}) };
  plan.reason = permitted(db, agent, command, !isCleanup(command) && (test !== null || deploys(command)), { ...options, push: pushes === true });
  if (repo.path !== repo.root) plan.reason ??= 'Register the repository root to run agent commands safely.';
  if (projectCommand(project.id)) {
    if (request) (plan.waiting ??= []).push('project command');
    else plan.reason ??= 'A command is running for this project.';
  }
  if (!target) plan.reason ??= 'The integration target does not exist.';
  if (deploys(command) && !deploy) plan.reason ??= 'Configure deployment and verification for this project in Settings.';
  if (deploys(command)) plan.reason ??= deploymentHeld(db, project.id);
  if (!isCleanup(command) && (state.targetCheckout?.path !== repo.path || !state.targetCheckout?.clean || target?.live || state.rootLive)) plan.reason ??= 'The integration checkout must be clean and idle.';
  if (!isCleanup(command) && jobs.some((j) => j.branch === repo.target && !settled(db, j))) plan.reason ??= 'The integration target has active or pending work.';
  if (needsOrigin && !isCleanup(command) && !state.remote) plan.reason ??= 'Configure the project origin first.';
  if (jobs.some((j) => hasQueuedFinish(j.id))) {
    if (request) (plan.waiting ??= []).push('When Done');
    else plan.reason ??= 'An automatic When done workflow is running.';
  }
  if (!plan.reason) {
    for (const other of listProjects(db)) {
      if (other.id !== project.id && await sameRepository(repo, other.path)) {
        plan.reason = 'Another registered project shares this repository.';
        break;
      }
    }
  }
  if (!target || plan.reason && !options.release) return prepared;
  if (needsOrigin && !isCleanup(command) && !plan.reason) prepared.endpoint = await commandRemote(repo);
  if (command === 'deploy' && !options.release) return prepared;
  if (options.release && deploys(command) && command !== 'deploy' && !pushes) plan.reason ??= 'Deployment of a new revision requires an explicitly requested push.';
  if (request && !publishJobs && !localOnly && !request.steps.includes('merge') && request.steps.length > 1 && (request.steps.includes('commit') || request.steps.includes('cleanup'))) {
    plan.reason ??= 'Include merge to integrate changed branches before publishing or cleaning them.';
  }
  const scope = wide ? [...state.branches].sort((a,b) => a.name.localeCompare(b.name)) : state.branches.filter((b) => b.name === getJob(db, agent.jobId)?.branch);
  for (const branch of scope) {
    const owners = jobs.filter((j) => j.branch === branch.name);
    const job = owners.length === 1 ? owners[0]! : null;
    if (options.release && job?.id === agent.jobId) plan.source = { name: branch.name, head: branch.head, jobId: job.id, path: job.worktreePath };
    const owner = job && agentsForJob(db, job.id);
    const ownerId = owner ? releaseLead(owner)?.id : undefined;
    const dirty = !!branch.worktree?.uncommitted;
    const changes = command !== 'deploy' && !isCleanup(command) && dirty;
    const owned = job && branch.worktree?.path === job.worktreePath;
    let why = branch.isTarget || branch.name === project.defaultBranch ? 'Protected integration or default branch.'
      : !job || !wide && job.id !== agent.jobId ? 'No proven ownership in this scope.'
      : await eligible(db, repo, job, branch, isCleanup(command), target.head, changes && !!owned, options.proposing, command === 'deploy', asking);
    let index: Awaited<ReturnType<typeof commandIndex>> = null;
    // Live helpers may still have dirty files. Rebuild the plan when they finish.
    if (request && job && ownerId && owned && (isCleanup(command) || command === 'deploy') && owner?.some(a => a.id !== asking &&
        ['working', 'queued', 'blocked'].includes(a.status)) && !branch.isTarget && branch.name !== project.defaultBranch) {
      why = null;
    }
    if (request && job && ownerId && (!why || why === 'Already integrated.')) {
      (plan.owners ??= []).push({ jobId: job.id, ownerId, name: branch.name, head: branch.head, path: job.worktreePath });
    }
    if (request && job && ownerId && (!why || why === 'Already integrated.') && (!settled(db, job, owner!, asking) || hasQueuedFinish(job.id))) {
      (plan.waiting ??= []).push(job.id);
      why = 'Waiting for the owner to finish · ' + job.id;
    }
    if (!why && changes && owned && job && ownerId) {
      if (request?.steps.includes('commit')) {
        try {
          index = await checkpoint(db, { agentId: ownerId, jobId: job.id, worktreePath: job.worktreePath }, branch.head, !request.coordinator && job.id === agent.jobId);
          if (!index.paths.length) why = 'No changes to commit.';
        } catch (error) { why = error instanceof Error ? error.message : 'Owner checkpoint unavailable.'; }
      } else {
        index = await commandIndex(job.worktreePath);
        if (!index || options.release) why = 'Unstaged or ambiguous changes need review by their owner. Request commit explicitly for reviewed changes.';
      }
    }
    if (why) {
      plan.skipped.push({ branch: branch.name, why });
      if (request && !job && jobs.some(j => j.branch === branch.name) && (dirty || branch.ahead > 0)) plan.reason ??= 'Ambiguous owners of ' + branch.name;
      if (request && job && !branch.isTarget && branch.name !== project.defaultBranch && (dirty || branch.ahead > 0) &&
          !plan.waiting?.includes(job.id) && !isCleanup(command)) plan.reason ??= branch.name + ': ' + why;
    } else if (localOnly && !index) plan.skipped.push({ branch: branch.name, why: 'No changes to commit.' });
    else if (job) {
      if (index) prepared.indexes[job.id] = index.raw;
      if (command !== 'deploy') plan.eligible.push({ name: branch.name, path: job.worktreePath, head: branch.head, jobId: job.id,
        ownerId, ...(index ? { stagedPaths: index.paths } : {}) });
    }
  }
  if (request) {
    if (wide && !isCleanup(command)) for (const job of jobs) {
      if (job.isolation !== 'worktree' || new WorkspaceStore(db).get(job.id)?.removedAt) continue;
      if (!state.branches.some(b => b.name === job.branch)) {
        plan.skipped.push({ branch: job.branch, why: 'Missing registered branch for ' + job.id });
        plan.reason ??= 'Review missing branch ' + job.branch;
      }
    }
    plan.automatic = (plan.owners ?? []).filter(o => o.jobId === agent.jobId || plan.waiting?.includes(o.jobId) || plan.eligible.some(b => b.jobId === o.jobId))
      .map(o => ({ jobId:o.jobId, sequence:Number(db.prepare("SELECT MAX(seq) AS n FROM events WHERE job_id=? AND kind='user_text' AND COALESCE(json_extract(payload,'$.synthetic'),0)=0").get(o.jobId)?.n ?? 0),
        steps:stepsOn(jobWhenDone(agentsForJob(db,o.jobId))) }));
    plan.checkpoints = Object.fromEntries(Object.entries(prepared.indexes).map(([id,raw]) => [id,createHash('sha256').update(raw).digest('hex')]));
    plan.configuration = createHash('sha256').update(JSON.stringify([prepared.root, prepared.endpoint, prepared.test, prepared.deploy, plan.target])).digest('hex');
    if (!plan.owners?.some(owner => owner.jobId === agent.jobId)) plan.reason ??= 'The requester must own an exclusive job worktree.';
  }
  if (request && !plan.source) plan.reason ??= 'Cannot verify the requesting job and branch.';
  if (request && !request.steps.includes('merge') && !publishJobs && !localOnly && command !== 'cleanup') {
    plan.eligible = [];
    if (plan.source && !plan.waiting?.includes(plan.source.jobId) && plan.skipped.some(b => b.branch === plan.source!.name && b.why !== 'Already integrated.')) plan.reason ??= 'The requesting worktree is not eligible.';
  }
  if (options.release && plan.eligible.some(b => b.stagedPaths)) plan.reason ??= capabilityDenial(agent, ['commit'], false, db);
  if (options.release && command === 'deploy' && (!plan.source || plan.skipped.length && !plan.waiting?.length)) plan.reason ??= 'Deploy requires the requesting job’s exclusive, clean worktree.';
  return prepared;
}

/** The direct deploy tool and the read-only screen ask the same question. No receipt or claim here. */
export async function inspectDeploy(db: Db, agentId: string, except?: string, request?: ScopedRelease): Promise<{ eligibility: DeployEligibility; prepared?: PreparedCommand }> {
  const agent = getAgent(db, agentId);
  if (!agent) throw new BranchError(404, 'No such agent.');
  const project = getProject(db, agent.projectId);
  if (!project) throw new BranchError(404, 'No such project.');
  const current = readyAction(db, agentId);
  const general = agent.autonomy.release?.deploy === true;
  // A read-only inspection of a pre-upgrade database must neither migrate it nor grant access.
  const available = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'environment_grants'").get();
  const workflow = workflowRoute(db, agentId, except);
  if (!workflow && reservedWorkflowTarget(project.id)) throw new BranchError(409, 'Workflow requires its registered project.');
  let approved: DeploymentScope | null = !workflow && available ? savedEnvironment(db, agentId) : null;
  if (workflow) {
    try { approved = intent(db, agentId, except).scope; } catch { approved = null; }
  }
  const reasons: string[] = [];
  const candidate = await attested('inspect', agentId, undefined, except, db).catch(error => {
    if (workflow && approved && error instanceof BranchError) reasons.push(error.message);
    return null;
  });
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
  if (!workflow && !available) reasons.push('Environment grant storage is unavailable on this build.');
  const other = !workflow && available && current && db.prepare('SELECT agent_id FROM environment_grants WHERE action_id = ? AND agent_id != ?').get(current.id, agentId);
  if (other) reasons.push('The Action has an environment grant for a different agent. It cannot transfer.');
  if (!workflow && !except && (projectCommand(project.id) || db.prepare("SELECT 1 FROM release_requests WHERE project_id = ? AND state IN ('running','queued','awaiting_approval')").get(project.id))) {
    reasons.push('Another release or command is running for this project.');
  }
  const held = !workflow && unaccountedDeployment(db, project.id, except);
  if (held) reasons.push(`A previous deployment (receipt ${held.id}) is not accounted for.`);
  if (!workflow && jobsForProject(db, project.id).some((j) => hasQueuedFinish(j.id))) reasons.push('An automatic When done workflow is running.');
  // Workflow needs both the normal deployment grant and a pinned request. Other
  // projects still use either the standard grant or a separate environment grant.
  if (!workflow && !approved && !other && (general || !candidate)) {
    eligibility.source = general ? 'general' : 'none';
    const missing = releasePermitted(agent, 'deploy');
    if (missing) reasons.push(missing);
    if (!commandDeployment(readSettings()[deploymentKey(project.id)])) reasons.push('Configure deployment and verification for this project in Settings.');
    try {
      const prepared = await prepareAgentCommand(db, agentId, 'deploy', { release: true, proposing: true, request });
      eligibility.target = prepared.plan.destination;
      eligibility.revision = prepared.plan.targetHead || null;
      const skipped = prepared.plan.waiting?.includes(agent.jobId) ? [] : prepared.plan.skipped;
      for (const why of [prepared.plan.reason, ...skipped.map(skip => skip.why)]) if (why && !reasons.includes(why)) reasons.push(why);
      return general ? { eligibility, prepared } : { eligibility };
    } catch {
      reasons.push('Cannot verify the project checkout or origin.');
      return { eligibility };
    }
  }
  const config = workflow ? null : commandDeployment(readSettings()[deploymentKey(project.id)]);
  const scope = approved ?? candidate;
  eligibility.target = scope?.host ?? config?.destination ?? null;
  eligibility.revision = scope?.repositories[0]?.revision ?? null;
  if (!workflow && general) reasons.push('General production deployment must be off for an environment grant.');
  if (!approved) reasons.push(workflow ? 'No release selected. Ask this agent to deploy a release or two specific commits to DEV, US or AU.' : NO_ENVIRONMENT_GRANT);
  if (!workflow && !scope && !config) reasons.push('No deployment and verification configuration is saved for this project.');
  if (!candidate && !workflow) reasons.push('No verified restricted service, deployment identity, target or deploy/verify configuration.');
  if (!current && !workflow) reasons.push('An assigned, ready Action is required.');
  if (approved && !isDeepStrictEqual(approved, candidate)) reasons.push('The approved target, identity, operations or revisions cannot be confirmed.');
  if (scope) {
    if (!assignedScope(db, agent, scope, workflow)) reasons.push('The project, agent, job or Action assignment changed.');
    if (!workflow) reasons.push(...await revisionProblems(project, scope));
  }
  const why = permitted(db, agent, 'deploy', false, { release: true, environment: true });
  if (why) reasons.push(why);
  const job = getJob(db, agent.jobId);
  const ws = new WorkspaceStore(db).get(agent.jobId);
  if (workflow) {
    if (!job || job.projectId !== agent.projectId || agent.parentId) reasons.push('Only the owning Workflow lead can deploy.');
  } else if (!job || job.projectId !== agent.projectId || job.isolation !== 'worktree' || !ws || ws.removedAt ||
      ws.isolation !== 'worktree' || ws.repoPath !== project.path || ws.projectId !== project.id ||
      ws.path !== job.worktreePath || ws.branch !== job.branch || releaseLead(agentsForJob(db, agent.jobId))?.id !== agentId ||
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
    plan: { command: 'deploy', workflow, requester: { agentId, projectId: project.id, jobId: agent.jobId, name: agent.name || agent.role },
      target: first.branch, targetHead: first.revision, destination: approved.host, eligible: [], skipped: [], reason: null },
    root: project.path, checkout: null, test: null, deploy: null, endpoint: null, indexes: {},
  } };
}

async function runEnvironment(db: Db, scope: DeploymentScope, run: CommandRun, validate: () => void, save: () => void): Promise<void> {
  for (const operation of ['deploy', 'verify'] as const) {
    const { eligibility } = await inspectDeploy(db, scope.agentId, run.id);
    validate();
    const agent = getAgent(db, scope.agentId);
    const workflow = workflowRoute(db, scope.agentId, run.id);
    if (workflow && eligibility.reasons.length) refuse(eligibility.reasons.join(' '));
    if (eligibility.reasons.length || !isDeepStrictEqual(eligibility.approved, scope) || !agent ||
        !assignedScope(db, agent, scope, workflow) || !isDeepStrictEqual(workflow ? intent(db, agent.id, run.id).scope : savedEnvironment(db, agent.id), scope) ||
        (!workflow && agent.autonomy.release?.deploy) || permitted(db, agent, 'deploy', false, { release: true, environment: true }) ||
        (!workflow && deploymentHeld(db, scope.projectId, run.id))) refuse('Environment grant, assignment, target or revisions changed. Stopped.');
    run.current = (operation === 'deploy' ? 'Deploying to ' : 'Verifying ') + scope.host + ' · ' + scope.instance + ' · ' + scope.region;
    if (operation === 'deploy') {
      run.reservation = { destination: scope.host, revision: scope.repositories[0]!.revision, phase: 'deploying',
        since: new Date().toISOString(), config: workflow ? 'environment:workflow' : 'environment:' + scope.deployDigest + ':' + scope.verifyDigest };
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
  const standalone = prepared.plan.command === 'deploy' && !!prepared.environment && workflowRoute(db, prepared.agentId, id);
  if (!standalone && jobsForProject(db, prepared.projectId).some((job) => hasQueuedFinish(job.id))) refuse('An automatic When done workflow is running.');
  const release = standalone ? () => {} : reserveProjectCommand(prepared.projectId, deploys(prepared.plan.command));
  if (!release) throw new BranchError(409, 'A command is already running for this project.');
  const previous = readCommand(db, prepared.agentId, id);
  const plan = prepared.plan;
  const run: CommandRun = { id, plan, state: 'running', current: 'Checking the confirmed scope', report: previous?.report ?? [] };
  if (plan.request) {
    run.progress = previous?.progress ?? { commits:{}, merges:{}, cleaned:[], target:plan.targetHead, retries:0 };
    if (!previous?.progress) {
      run.report.push('Requested ' + plan.request.steps.join(', ') + '. Not requested: ' + (RELEASE_STEPS.filter(s => !plan.request!.steps.includes(s)).join(', ') || 'none') + '.');
      for (const automatic of plan.automatic ?? []) {
        const independent = automatic.steps.filter(s => !plan.request!.steps.some(step => step === s) && !plan.request!.exclude?.some(step => step === s));
        if (independent.length) run.report.push('When Done owns ' + independent.join(', ') + ' for ' + automatic.jobId + '.');
      }
    }
  }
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
  const { command, request } = plan;
  const { localOnly, publishJobs, needsOrigin } = publication(request, plan.workflow);
  const targetOnly = request && !publishJobs && !request.steps.includes('merge') && request.steps.includes('push');
  let tip = run.progress?.target ?? plan.targetHead;
  const finalized: CommandBranch[] = [];
  const save = () => saveCommand(db, agentId, projectId, run);
  const stage = (current: string) => { run.current = current; save(); };
  const say = (line: string) => { run.report.push(line); save(); };
  try {
    if (p.environment && command === 'deploy') {
      if (!validate || !p.direct || command !== 'deploy') throw new BranchError(409, 'Invalid environment request.');
      return await runEnvironment(db, p.environment, run, validate, save);
    }
    const asking = p.direct && !request?.coordinator ? agentId : undefined;
    const repo = await projectRepo(db, projectId, async () => refuse('Commands keep job records.'), asking);
    if (!repo || repo.root !== p.root || repo.target !== plan.target) throw new BranchError(409, 'The integration target changed.');
    const guard = async (item = command === 'deploy' ? plan.source : undefined, cleaning = isCleanup(command)): Promise<void> => {
      const authorize = () => {
        validate?.();
        const current = getAgent(db, agentId);
        if (!current || current.projectId !== projectId || p.requesterJob && current.jobId !== p.requesterJob || plan.source && current.jobId !== plan.source.jobId) throw new BranchError(409, 'The requesting agent changed.');
        if (p.direct && releaseLead(agentsForJob(db, current.jobId))?.id !== agentId) refuse('Job ownership changed.');
        const denied = permitted(db, current, command, !isCleanup(command) && (p.test !== null || deploys(command)),
          { request, release: validate !== undefined || p.direct === true, cleanupAfter: plan.cleanupAfter, push: plan.push === true });
        if (denied) refuse(denied);
        if (p.direct && plan.eligible.some(b => b.stagedPaths)) {
          const commit = capabilityDenial(current, ['commit'], false, db);
          if (commit) refuse(commit);
        }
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
          !localOnly && (listProjects(db).find((project) => project.id === projectId)?.testCommand?.trim() || null) !== p.test ||
          JSON.stringify(deploys(command) ? commandDeployment(readSettings()[deploymentKey(projectId)]) : null) !== JSON.stringify(p.deploy))) {
        refuse('The integration checkout, configured checks, or deployment changed.');
      }
      if (item) {
        const job = jobs.find((j) => j.id === item.jobId);
        const wt = worktrees.find((w) => w.branch === item.name && w.path === item.path && w.head === item.head);
        if (!job || item.ownerId && releaseLead(agentsForJob(db, job.id))?.id !== item.ownerId || !wt || wt.locked || wt.prunable || !isProjectWide(command) && request?.scope !== 'project' && job.id !== agent.jobId) {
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
        const why = await eligible(db, repo, job, branch, cleaning, plan.targetHead, item.stagedPaths !== undefined, false, command === 'deploy', asking);
        if (why && why !== 'Already integrated.') refuse(`${item.name}: ${why}`);
      }
      if (request && endpoint && await commandRemote(fresh!) !== endpoint) refuse('Origin changed. Review the project remote.');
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
    // Verify the entire cohort before the first change, then recheck each owner again at its operation.
    if (request) for (const item of plan.eligible) {
      await guard(item);
      if (item.stagedPaths) {
        const capture = await checkpoint(db, { agentId: item.ownerId!, jobId: item.jobId, worktreePath: item.path }, item.head, !request.coordinator && item.jobId === p.requesterJob);
        if (capture.raw !== p.indexes[item.jobId]) refuse(item.name + ': owner checkpoint changed.');
      }
    }
    if (!targetOnly && !isCleanup(command) && command !== 'deploy' && plan.eligible.length === 0) refuse('There are no eligible branches to finalize.');
    await guard();
    let origin = tip;
    if (needsOrigin && !publishJobs && !isCleanup(command)) {
      stage('Verifying origin');
      if (!endpoint || await commandRemote(repo) !== endpoint) refuse('The origin endpoint changed.');
      origin = await commandRemoteTip(repo, endpoint!, plan.target);
      if (origin !== tip && (!(targetOnly || run.progress && run.progress.target !== plan.targetHead && origin === plan.originBefore) || !await gitOk(repo.root, ['merge-base','--is-ancestor',origin,tip]))) {
        refuse('Local ' + plan.target + ' and its origin ref differ. Review the divergence first.');
      }
      plan.originBefore ??= origin;
      if (run.progress && plan.push && origin === tip && (targetOnly || tip !== plan.targetHead)) run.progress.verified = origin;
      say('Verified origin/' + plan.target + ' at ' + origin + '.');
    }
    for (const planned of plan.eligible) {
      let item = planned;
      if (isCleanup(command)) {
        const kept = keep(item);
        if (kept) { say(kept); continue; }
        stage(`Cleaning ${item.name}`);
        await cleanUpMerged(repo, item.name, () => guard(item));
        db.prepare('INSERT OR IGNORE INTO command_cleanups (job_id) VALUES (?)').run(item.jobId);
        run.progress?.cleaned.push(item.jobId);
        say(`Removed ${heads(item.name)} at ${item.head} and worktree ${item.path}. Job ${item.jobId} was kept.`);
        continue;
      }
      await guard(item);
      if (run.progress?.merges[item.jobId]) {
        finalized.push(item);
        continue;
      }
      if (item.stagedPaths) {
        stage(`Committing reviewed index on ${item.name}`);
        const review = request && item.ownerId ? () => checkpoint(db,
          { agentId: item.ownerId!, jobId: item.jobId, worktreePath: item.path }, item.head, !request.coordinator && item.jobId === p.requesterJob) : undefined;
        const sha = await commitCommandIndex(repo, item, p.indexes[item.jobId]!, () => guard(item), review);
        if (run.progress) run.progress.commits[item.jobId] = sha;
        say(`Committed the reviewed index at ${sha} on ${heads(item.name)}.`);
        item = { name: item.name, path: item.path, jobId: item.jobId, ownerId: item.ownerId, head: sha };
      }
      if (localOnly) continue;
      if (publishJobs) {
        await guard(item);
        if (p.test) await check('Test ' + item.name, p.test, item.path);
        stage('Publishing ' + item.name);
        await pushJobRevision(repo, endpoint!, item, () => guard(item));
        say(`Verified origin/${item.name} at ${item.head}.`);
        continue;
      }
      if (p.test && !request) await check(`Test ${item.name}`, p.test, item.path);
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
      if (run.progress) {
        run.progress.target = tip;
        run.progress.merges[item.jobId] = tip;
      }
      finalized.push(item);
      say(`Merged ${heads(item.name)} at ${item.head} from ${item.path} into ${heads(plan.target)} at ${tip}.`);
    }
    if (!localOnly && !publishJobs && !isCleanup(command)) {
      await guard();
      if (p.test) {
        await check('Test ' + plan.target, p.test, p.checkout!);
        if (run.progress) run.progress.tested = tip;
      }
      for (const item of finalized) await guard(item);
      // A previously integrated job can acquire new work while combined checks run.
      if (request?.scope === 'project') for (const owner of plan.owners ?? []) {
        if (!finalized.some(item => item.jobId === owner.jobId)) await guard(owner);
      }
      if (request && !targetOnly && request.steps.includes('merge') && finalized.length !== plan.eligible.length) {
        refuse('The planned integration is incomplete. Review the skipped branches before publishing.');
      }
      await guard();
      if (plan.push === false) {
        say(`Merged into ${heads(plan.target)} at ${tip}. Not pushed: no push was asked for.`);
      } else if (tip !== origin) {
        stage('Pushing and verifying origin');
        for (let attempt = 0; ; attempt++) {
          try {
            await pushCommandRevision(repo, endpoint!, tip, origin, () => guard());
            break;
          } catch (error) {
            if (await commandRemote(repo) !== endpoint) refuse('Origin changed during publication.');
            const observed = await commandRemoteTip(repo, endpoint!, plan.target).catch(() => null);
            if (observed === tip) break;
            if (observed !== origin) refuse('Push outcome unknown or origin moved. Verify origin/' + plan.target + ' before retrying.');
            if (attempt >= 1 || !/timeout|timed out|temporar|connection reset/i.test(String(error))) throw error;
            await guard();
          }
        }
        if (run.progress) run.progress.verified = tip;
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
        if (run.progress) run.progress.verified = tip;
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
    if (p.environment) {
      if (!validate || !request?.steps.includes('deploy')) refuse('Missing explicit Workflow deployment.');
      await runEnvironment(db, p.environment, run, validate!, save);
      run.state = 'running';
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
        run.progress?.cleaned.push(item.jobId);
        say(`Removed ${heads(item.name)} at ${item.head} and worktree ${item.path}. Job ${item.jobId} was kept.`);
      }
    }
    if (request && plan.push && !publishJobs && run.progress?.verified !== tip) refuse('Origin verification is incomplete. Check the target before retrying.');
    run.state = 'done';
  } catch (error) {
    const detail = error instanceof BranchError ? error.message : 'A Git or filesystem operation failed. Review the reported steps and the worktrees.';
    run.report.push(`${run.current ?? 'Command'}: ${detail}`);
    run.state = 'failed';
    const outcome = deployOutcome(run);
    if (run.plan.workflow) run.report.push(agentId + ' · ' + plan.destination + ' · ' + run.id + ' · ' +
      (run.deployed ? 'Deployed, verification failed' : run.deployStarted ? 'Deployment failed' : 'Stopped before deployment') + ' · ' + detail);
    else if (outcome) run.report.push(outcome);
    if (run.reservation && reservationHolds(run.reservation)) {
      run.reservation.phase = 'uncertain';
      if (!p.environment || !workflowRoute(db, agentId, run.id)) run.report.push('This project’s next deployment waits until this one is accounted for: verify it, or check it and release it, in Needs You.');
    }
  } finally {
    run.current = null;
    save();
    hub().broadcast({ type: 'branches', projectId });
  }
}
