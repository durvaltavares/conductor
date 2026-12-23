import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Agent, AgentCommand, BranchInfo, CommandBranch, CommandPlan, CommandRun, Job } from '@conductor/shared';
import { commandDeployment, deploymentKey, isReadOnlyRole, PERSONAS_KEY, personaFor, personasFrom, RELEASE_PERMISSIONS, renamedPersona, supportsAgentRelease, WRITE_TOOLS, type ReleasePermission } from '@conductor/shared';
import type { Db } from '../db/index.js';
import { hub } from '../hub.js';
import { readSettings } from '../settings.js';
import { BranchError, branchAction, checkDisposableWorktree, cleanUpMerged, commandIndex, commitCommandIndex, commandRemote, commandRemoteTip, listBranches, previewMerge, previewSafeCleanup, pushCommandRevision, type BranchRepo } from '../workspace/branches.js';
import { git, gitOk, listWorktrees } from '../workspace/git.js';
import { projectRepo } from '../workspace/project-repo.js';
import { WorkspaceStore } from '../workspace/store.js';
import { commandHasWaitingAgent, projectCommand, reserveProjectCommand } from './command-lock.js';
import { hasQueuedFinish, outputTail, runTestCommand, TEST_TIMEOUT_MS } from './finish.js';
import { listScheduled } from './schedule.js';
import { agentsForJob, getAgent, getAgentPersona, getJob, getRerunPending, jobsForProject, listJobs, listProjects, pendingRequests } from './store.js';

const isCleanup = (command: AgentCommand) => command === 'cleanup' || command === 'preview-cleanup';
const isProjectWide = (command: AgentCommand) => command === 'finalize-all' || command === 'finalize-all-deploy';
const deploys = (command: AgentCommand) => command === 'deploy' || command.endsWith('-deploy');
const heads = (name: string) => `refs/heads/${name}`;
const refuse = (message: string): never => { throw new BranchError(409, message); };

/** How much of a failed step's output its report keeps: enough to say why it failed, not the whole run. */
export const FAILED_OUTPUT_LINES = 40;

/** A failed test, deploy or verify step in words, with the last of what it printed, so the report says why. */
export function failedStep(title: string, result: { code: number | null; timedOut: boolean; error?: string; tail: string }): string {
  const why = `${title} failed (${result.timedOut ? 'timeout' : `exit ${result.code ?? 'unknown'}`}).`;
  const output = result.error ?? outputTail(result.tail, FAILED_OUTPUT_LINES);
  return output.trim() ? `${why} Its last output:\n${output}` : why;
}

interface CommandOptions { release?: boolean; proposing?: boolean; cleanupAfter?: boolean }

export function releasePermitted(a: Agent, command: AgentCommand, cleanupAfter = false): string | null {
  if (!supportsAgentRelease(a.provider)) return 'Agent release commands require Claude or Codex.';
  if (command === 'preview-cleanup') return null;
  if (a.parentId) return 'Only the owner of an exclusive job may request release commands. Ask the lead agent or use Commands.';
  if (isReadOnlyRole(a.role) || a.autonomy.mode === 'plan' || WRITE_TOOLS.every((tool) => a.autonomy.disallowedTools.includes(tool))) {
    return 'This agent is read-only. Use a writing agent that owns its worktree.';
  }
  const needed: ReleasePermission[] = [];
  if (command.startsWith('finalize')) needed.push('finalize');
  if (deploys(command)) needed.push('deploy');
  if (command === 'cleanup' || cleanupAfter) needed.push('cleanup');
  const missing = needed.filter((permission) => a.autonomy.release?.[permission] !== true);
  return missing.length ? `Enable ${missing.map((permission) => RELEASE_PERMISSIONS[permission]).join(' and ')} in this agent’s settings.` : null;
}

function permitted(db: Db, a: Agent, command: AgentCommand, shell: boolean, options: CommandOptions = {}): string | null {
  if (options.release) {
    const denied = releasePermitted(a, command, options.cleanupAfter);
    if (denied) return denied;
  }
  if (command === 'preview-cleanup') return null;
  const persona = getAgentPersona(db, a.id).persona;
  const config = persona && personaFor(personasFrom(readSettings()[PERSONAS_KEY] ?? null), renamedPersona(persona));
  const { autonomy } = a;
  if (isReadOnlyRole(a.role) || config && config.tools.write === false || autonomy.mode === 'plan' ||
      WRITE_TOOLS.every((tool) => autonomy.disallowedTools.includes(tool))) return 'This agent is read-only.';
  const parent = a.parentId ? getAgent(db, a.parentId) : null;
  if (parent && parent.status !== 'done') return 'This helper is still managed by its orchestrator.';
  if ((!options.proposing && (a.status !== 'done' || a.blockMode || getRerunPending(db, a.id))) || pendingRequests(db).some((r) => r.agentId === a.id) ||
      listScheduled(db).some((m) => m.agentId === a.id && m.error === null)) return 'Wait for this agent to finish its current or scheduled work.';
  if (!isCleanup(command) && (config && config.tools.push === false || !options.release && a.provider === 'codex' && autonomy.allowGithub !== true)) return 'This agent needs permission to push the integration ref.';
  if (shell && (config && config.tools.bash === false || autonomy.disallowedTools.some((rule) => /^Bash(?:\(|$)/i.test(rule)))) {
    return 'This agent cannot run configured shell checks.';
  }
  return null;
}

function settled(db: Db, job: Job, agents = agentsForJob(db, job.id)): boolean {
  const ids = new Set(agents.map((a) => a.id));
  return job.status === 'done' && agents.length > 0 &&
    agents.every((a) => a.projectId === job.projectId && a.status === 'done' && !a.blockMode && !getRerunPending(db, a.id)) &&
    !pendingRequests(db).some((r) => ids.has(r.agentId)) &&
    !listScheduled(db).some((m) => m.error === null && ids.has(m.agentId));
}

async function eligible(db: Db, repo: BranchRepo, job: Job, branch: Pick<BranchInfo, 'name' | 'head' | 'worktree' | 'ahead' | 'upstream'>, cleanup: boolean, base: string, staged: boolean, proposing = false, deployOnly = false): Promise<string | null> {
  const agents = agentsForJob(db, job.id);
  if (agents.length !== 1 || !proposing && !settled(db, job, agents) || hasQueuedFinish(job.id)) return 'Shared, active, or pending work.';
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
    try { await previewSafeCleanup(repo, branch.name, proposing ? job.id : undefined); } catch (error) {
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
  const repo = await projectRepo(db, agent.projectId, async () => refuse('Commands keep job records.'));
  if (!project || !repo) throw new BranchError(404, 'No such project.');
  const state = await listBranches(repo);
  const target = state.branches.find((b) => b.isTarget);
  const test = project.testCommand?.trim() || null;
  const deploy = deploys(command) ? commandDeployment(readSettings()[deploymentKey(project.id)]) : null;
  const jobs = jobsForProject(db, project.id);
  const plan: CommandPlan = { command, target: repo.target, targetHead: target?.head ?? '', destination: deploy?.destination ?? null, eligible: [], skipped: [], reason: null,
    ...(options.cleanupAfter ? { cleanupAfter: true } : {}) };
  const prepared = { agentId, projectId: project.id, plan, root: repo.root, checkout: state.targetCheckout?.path ?? null, test, deploy, endpoint: null as string | null, indexes: Object.create(null) as Record<string, string> };
  plan.reason = permitted(db, agent, command, !isCleanup(command) && (test !== null || deploys(command)), options);
  if (repo.path !== repo.root) plan.reason ??= 'Register the repository root to run agent commands safely.';
  if (projectCommand(project.id)) plan.reason ??= 'A command is running for this project.';
  if (!target) plan.reason ??= 'The integration target does not exist.';
  if (deploys(command) && !deploy) plan.reason ??= 'Configure deployment and verification for this project in Settings.';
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
      : await eligible(db, repo, job, branch, isCleanup(command), target.head, index !== null, options.proposing, command === 'deploy');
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
    run.report.push(`Interrupted during ${run.current ?? 'startup'}. Review the refs and deployment before running another command.`);
    run.state = 'interrupted';
    run.current = null;
    saveCommand(db, String(row.agent_id), String(row.project_id), run);
  }
}

export function startAgentCommand(db: Db, prepared: PreparedCommand, id: string, options?: { validate: () => void; complete: (run: CommandRun) => void }): CommandRun {
  if (prepared.plan.reason) refuse(prepared.plan.reason);
  if (jobsForProject(db, prepared.projectId).some((job) => hasQueuedFinish(job.id))) refuse('An automatic When done workflow is running.');
  const release = reserveProjectCommand(prepared.projectId);
  if (!release) throw new BranchError(409, 'A command is already running for this project.');
  const run: CommandRun = { id, plan: prepared.plan, state: 'running', current: 'Checking the confirmed scope', report: [] };
  try { saveCommand(db, prepared.agentId, prepared.projectId, run); }
  catch (error) { release(); throw error; }
  void execute(db, prepared, run, options?.validate).finally(() => {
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
    const repo = await projectRepo(db, projectId, async () => refuse('Commands keep job records.'));
    if (!repo || repo.root !== p.root || repo.target !== plan.target) throw new BranchError(409, 'The integration target changed.');
    const guard = async (item = command === 'deploy' ? plan.source : undefined, cleaning = isCleanup(command)): Promise<void> => {
      validate?.();
      if (commandHasWaitingAgent(projectId)) refuse('An agent is waiting to start work in this project.');
      const agent = getAgent(db, agentId);
      if (!agent || agent.projectId !== projectId) throw new BranchError(409, 'The requesting agent changed.');
      const why = permitted(db, agent, command, !isCleanup(command) && (p.test !== null || deploys(command)),
        { release: validate !== undefined, cleanupAfter: plan.cleanupAfter });
      if (why) refuse(why);
      const fresh = await projectRepo(db, projectId, async () => refuse('Commands keep job records.'));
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
        const why = await eligible(db, repo, job, branch, cleaning, plan.targetHead, item.stagedPaths !== undefined, false, command === 'deploy');
        if (why && why !== 'Already integrated.') refuse(`${item.name}: ${why}`);
      }

    };
    const check = async (title: string, script: string, cwd: string, revision?: string) => {
      stage(title);
      const result = await runTestCommand(script, cwd, TEST_TIMEOUT_MS, revision);
      if (result.code !== 0 || result.timedOut) refuse(failedStep(title, result));
      say(`${title} passed.`);
    };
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
      if (tip !== plan.targetHead) {
        stage('Pushing and verifying origin');
        await pushCommandRevision(repo, endpoint!, tip, plan.targetHead, () => guard());
        say(`Pushed and verified origin/${plan.target} at ${tip}.`);
      }
      if (p.deploy) {
        await guard();
        if (await commandRemote(repo) !== endpoint || await commandRemoteTip(repo, endpoint!, plan.target) !== tip) refuse('Origin no longer matches the revision to deploy.');
        await guard();
        stage('Preparing a detached deployment checkout');
        const checkout = await mkdtemp(join(tmpdir(), 'conductor-deploy-'));
        say(`Deployment checkout ${checkout} at ${tip}.`);
        await git(repo.root, ['worktree', 'add', '--detach', '--', checkout, tip]);
        const guardDeployment = async () => {
          await guard();
          if ((await git(checkout, ['rev-parse', 'HEAD'])).trim() !== tip) refuse('The deployment checkout moved.');
        };
        await guardDeployment();
        await check(`Deploy ${tip} to ${p.deploy.destination}`, p.deploy.command, checkout, tip);
        await guardDeployment();
        await check(`Verify deployment to ${p.deploy.destination} at ${tip}`, p.deploy.verify, checkout, tip);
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
  } finally {
    run.current = null;
    save();
    hub().broadcast({ type: 'branches', projectId });
  }
}
