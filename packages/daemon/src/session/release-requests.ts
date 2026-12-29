import { createHash, randomUUID } from 'node:crypto';
import { COMMAND_LABELS, DEFAULT_DEPLOY_MINUTES, DEPLOY_SOURCES, supportsAgentRelease, type AgentCommand, type Alert, type CommandRun, type ReleaseTool } from '@conductor/shared';
import type { Db } from '../db/index.js';
import { eventLog } from '../eventlog.js';
import { hub } from '../hub.js';
import { BranchError } from '../workspace/branches.js';
import { bindWorkflow, intent, managed } from './workflow.js';
import { attested } from './environment.js';
import { reserveProjectCommand } from './command-lock.js';
import { getActionGroup, getActionItem, nextAction } from './actions.js';
import { inspectDeploy, prepareAgentCommand, readCommand, releasePermitted, saveCommand, startAgentCommand, type PreparedCommand } from './agent-commands.js';
import { alertsChanged } from './alerts.js';
import { projectCommand } from './command-lock.js';
import { hasQueuedFinish } from './finish.js';
import { getAgent, getJob, getProject, jobsForProject } from './store.js';

/** Why a release request from before Amendment 251 did not run. */
const LEGACY_NOT_RUN = 'Not run: release approvals were replaced by agent permissions. Ask the agent again; it runs under its permissions.';
/**
 * How long a release tool waits for its run before answering "running" (Amendment 251): under every
 * engine's tool-call timeout. The run goes on either way; command_status with wait follows it.
 */
export const releaseToolWait = { ms: 45_000 };
const ACTIVE = "('awaiting_approval', 'queued', 'running')";

interface RequestRow {
  id: string;
  agent_id: string;
  project_id: string;
  job_id: string;
  action_id: string | null;
  action_number: number | null;
  action_revision: string | null;
  scope_hash: string;
  source: string;
  state: CommandRun['state'];
  created_at: number;
}

export interface ReleaseRequest {
  command: AgentCommand;
  cleanupAfter?: boolean;
  /** Push the merged target too (Amendment 251): only when asked, and under the push grant. */
  push?: boolean;
}

export function directRelease(text: string): ReleaseRequest | null {
  const verb = /^\/release (finalize|finalize-deploy|finalize-cleanup|finalize-deploy-cleanup|deploy|cleanup)$/.exec(text)?.[1];
  if (!verb) return null;
  if (verb.startsWith('finalize') && verb.endsWith('-cleanup')) {
    return { command: verb.includes('-deploy') ? 'finalize-deploy' : 'finalize', cleanupAfter: true };
  }
  return { command: verb as AgentCommand };
}

const fail = (message: string): never => { throw new BranchError(409, message); };
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const actionRevision = (item: NonNullable<ReturnType<typeof getActionItem>>) =>
  hash([item.id, item.groupId, item.number, item.name, item.description, item.agentId, item.updatedAt]);
const reportLink = (agentId: string, id: string) =>
  `#agent?agentId=${encodeURIComponent(agentId)}&commandId=${encodeURIComponent(id)}`;

function requestRow(db: Db, id: string): RequestRow | undefined {
  return db.prepare('SELECT * FROM release_requests WHERE id = ?').get(id) as unknown as RequestRow | undefined;
}

function validateAction(db: Db, row: Pick<RequestRow, 'action_id' | 'action_revision' | 'agent_id'>): void {
  if (!row.action_id) return;
  const item = getActionItem(db, row.action_id);
  if (!item || item.status !== 'active' || item.agentId !== row.agent_id || getActionGroup(db, item.groupId)?.held ||
    actionRevision(item) !== row.action_revision) {
    fail('The Action assignment or revision changed. Review the current Action and request a new plan.');
  }
}

function actionChanged(db: Db, row: Pick<RequestRow, 'action_id' | 'project_id'>): void {
  if (!row.action_id) return;
  const project = getProject(db, row.project_id);
  if (project) hub().broadcast({ type: 'entities', projects: [project] });
}

function update(db: Db, row: RequestRow, run: CommandRun, publish = false): void {
  saveCommand(db, row.agent_id, row.project_id, run);
  db.prepare('UPDATE release_requests SET state = ? WHERE id = ?').run(run.state, run.id);
  if (publish) {
    const action = row.action_number === null ? '' : ` for Action #${row.action_number}`;
    const actor = getAgent(db, row.agent_id);
    const by = actor ? ` by ${actor.name ?? actor.role}` : '';
    const detail = [...run.report, ...run.plan.skipped.map(({ branch, why }) => `Preserved ${branch}: ${why}`)].join('\n');
    eventLog().emit({ agentId: row.agent_id, projectId: row.project_id, jobId: row.job_id }, {
      kind: 'user_text', synthetic: true,
      text: `Conductor ${COMMAND_LABELS[run.plan.command]}${action}${by}: ${run.state === 'done' ? 'succeeded' : run.state}.\n${detail}\nCommand report ${reportLink(row.agent_id, run.id)}`,
    });
  }
  actionChanged(db, row);
  alertsChanged();
}

function ended(db: Db, row: RequestRow, run: CommandRun, state: 'failed' | 'interrupted', detail: string): void {
  update(db, row, { ...run, state, current: null, report: [...run.report, detail] }, true);
}

function ready(prepared: PreparedCommand): void {
  if (prepared.plan.reason || prepared.plan.command !== 'deploy' && !prepared.plan.eligible.length) {
    const why = [prepared.plan.reason, ...prepared.plan.skipped.map(({ branch, why }) => `${branch}: ${why}`)].filter(Boolean);
    fail(why.join(' ') || 'No exclusively owned worktree is eligible. Review this job in Branches.');
  }
}

/**
 * An agent's release, run now (Amendment 251): its grants are the permission, so nothing waits for an
 * approval, a queue or its job to finish. The receipt keeps the request bound to its user message or
 * Action revision and its exact scope; the same request again returns the same receipt, never a second run.
 */
export async function requestRelease(db: Db, agentId: string, requested: ReleaseRequest, trustedMessage?: string): Promise<CommandRun> {
  const agent = getAgent(db, agentId);
  if (!agent) return fail('No such agent.');
  const workflow = managed(agentId) && requested.command.endsWith('deploy');
  if (workflow) {
    if (trustedMessage || requested.command !== 'deploy') return fail('Use command_deploy for an explicit owner request.');
    trustedMessage = intent(db, agentId).message;
  }
  const replayedMessage = () => trustedMessage
    ? db.prepare('SELECT receipt FROM release_messages WHERE agent_id = ? AND message_id = ?').get(agentId, trustedMessage)
    : undefined;
  const recordMessage = (receipt: string) => {
    if (trustedMessage) db.prepare('INSERT INTO release_messages (agent_id, message_id, receipt) VALUES (?, ?, ?)').run(agentId, trustedMessage, receipt);
  };
  const original = replayedMessage();
  if (original) return readCommand(db, agentId, String(original.receipt))!;
  const pushes = requested.command.startsWith('finalize') && (requested.push === true || requested.command.endsWith('-deploy'));
  const direct = requested.command === 'deploy' ? await inspectDeploy(db, agentId) : null;
  if (direct?.eligibility.reasons.length) {
    const e = direct.eligibility;
    return fail(`${e.agentName} (${e.agentId}) · ${e.projectName} (${e.projectId}) · ${e.jobId} · ${e.target ?? 'no target'} · ${e.revision ?? 'no revision'} · permission: ${DEPLOY_SOURCES[e.source]}. ${e.reasons.join(' ')}`);
  }
  if (workflow && !direct?.prepared?.environment) return fail('Restricted workflow.dev service required.');
  const denied = direct?.prepared?.environment ? null : releasePermitted(agent, requested.command, requested.cleanupAfter, pushes);
  if (denied) return fail(denied);
  const current = nextAction(db, agentId, undefined, false);
  const action = current.kind === 'item' && current.again ? getActionItem(db, current.item.id) : undefined;
  if (direct?.prepared?.environment && (!action || action.id !== direct.prepared.environment.actionId || requested.cleanupAfter || requested.push)) {
    return fail('Only a direct deployment during the approved active Action is permitted.');
  }
  const revision = action && actionRevision(action);
  const seq = db.prepare(`SELECT MAX(seq) AS seq FROM events WHERE agent_id = ? AND kind = 'user_text'
    AND COALESCE(json_extract(payload, '$.synthetic'), 0) = 0`).get(agentId)?.seq ?? 0;
  const source = trustedMessage ? `message:${trustedMessage}` : `proposal:${revision ?? 'chat'}:${seq}`;
  const prepared = direct?.prepared ?? await prepareAgentCommand(db, agentId, requested.command, { ...requested, release: true, proposing: true });
  const replay = replayedMessage();
  if (replay) return readCommand(db, agentId, String(replay.receipt))!;
  ready(prepared);
  if (action && revision) validateAction(db, { agent_id: agentId, action_id: action.id, action_revision: revision });
  const fingerprint = hash(prepared);
  const found = db.prepare(`SELECT id FROM release_requests WHERE agent_id = ? AND source = ? AND scope_hash = ?
    UNION ALL SELECT id FROM release_requests WHERE project_id = ? AND state IN ${ACTIVE}`)
    .all(agentId, source, fingerprint, agent.projectId);
  if (found.length) {
    const existing = requestRow(db, String(found[0]!.id))!;
    if (existing.agent_id === agentId && existing.scope_hash === fingerprint) {
      recordMessage(existing.id);
      return readCommand(db, agentId, existing.id)!;
    }
    return fail('Another release is running for this project. Follow it with command_status, then ask again when it ends.');
  }
  if (projectCommand(agent.projectId) || jobsForProject(db, agent.projectId).some(({ id }) => hasQueuedFinish(id))) {
    return fail('Another command or When done workflow is running for this project. Ask again when it ends.');
  }
  const row: RequestRow = {
    id: randomUUID(), agent_id: agentId, job_id: agent.jobId, project_id: agent.projectId, action_id: action?.id ?? null,
    action_number: action?.number ?? null, action_revision: revision ?? null, scope_hash: fingerprint, source, state: 'running', created_at: Date.now(),
  };
  db.exec('SAVEPOINT release_request');
  try {
    saveCommand(db, agentId, agent.projectId, { id: row.id, plan: prepared.plan, state: 'running', current: 'Checking the confirmed scope', report: [] });
    db.prepare(`INSERT INTO release_requests
      (id, agent_id, job_id, project_id, action_id, action_number, action_revision, scope_hash, source, state, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(row.id, row.agent_id, row.job_id, row.project_id, row.action_id, row.action_number, row.action_revision,
        row.scope_hash, row.source, row.state, row.created_at);
    recordMessage(row.id);
    if (workflow) bindWorkflow(db, agentId, trustedMessage!, row.id, prepared.environment!);
    db.exec('RELEASE release_request');
  } catch (error) {
    db.exec('ROLLBACK TO release_request; RELEASE release_request');
    throw error;
  }
  let run: CommandRun;
  try {
    run = startAgentCommand(db, prepared, row.id, {
      validate: () => validateAction(db, row),
      complete: (result) => update(db, row, result, true),
    });
  } catch (error) {
    ended(db, row, readCommand(db, agentId, row.id)!, 'failed', error instanceof BranchError ? error.message : 'The command could not be started. Nothing was run.');
    throw error;
  }
  actionChanged(db, row);
  alertsChanged();
  return run;
}

/** A release request from before Amendment 251 can only be declined: approvals no longer run anything. */
export function decideRelease(db: Db, id: string, approve: boolean): CommandRun {
  const row = requestRow(db, id);
  if (!row || row.state !== 'awaiting_approval' && row.state !== 'queued') return fail('This request is no longer awaiting your decision.');
  const run = readCommand(db, row.agent_id, id)!;
  if (approve) return fail(LEGACY_NOT_RUN);
  ended(db, row, run, 'failed', 'The user declined or canceled this request.');
  return readCommand(db, row.agent_id, id)!;
}

export function releaseAlerts(db: Db): Alert[] {
  const rows = db.prepare("SELECT * FROM release_requests WHERE state = 'awaiting_approval'").all() as unknown as RequestRow[];
  return rows.flatMap((row) => {
    const run = readCommand(db, row.agent_id, row.id);
    return run ? [{
      id: `release:${row.id}`, kind: 'release_approval', cause: 'release_approval',
      projectId: row.project_id, jobId: row.job_id, agentIds: [row.agent_id], since: new Date(row.created_at).toISOString(),
      release: { id: row.id, plan: run.plan },
      ...(row.action_number !== null ? { actionNumber: row.action_number } : {}),
    }] : [];
  });
}

export function openRelease(db: Db, agentId: string, actionOnly = false): string | undefined {
  const row = db.prepare(`SELECT id FROM release_requests WHERE agent_id = ? AND state IN ${ACTIVE}
    ${actionOnly ? 'AND action_id IS NOT NULL' : ''}`).get(agentId);
  return typeof row?.id === 'string' ? row.id : undefined;
}

export function actionReleaseReport(db: Db, agentId: string, ref: unknown): string {
  const row = db.prepare(`SELECT * FROM release_requests WHERE agent_id = ? AND
    (action_id = ? OR CAST(action_number AS TEXT) = ?) ORDER BY created_at DESC LIMIT 1`)
    .get(agentId, String(ref), String(ref).trim().replace(/^#/, '')) as unknown as RequestRow | undefined;
  const run = row && readCommand(db, agentId, row.id);
  if (!run) return '';
  return `\n\nConductor release ${run.state === 'done' ? 'succeeded' : run.state}. ${run.report.join(' ')} Report ${reportLink(agentId, run.id)}`;
}

export function projectReleasePending(db: Db, projectId: string): boolean {
  return !!db.prepare(`SELECT 1 FROM release_requests WHERE project_id = ? AND state IN ${ACTIVE}`).get(projectId);
}

export function recoverReleaseRequests(db: Db): void {
  const rows = db.prepare(`SELECT * FROM release_requests WHERE state IN ${ACTIVE}`).all() as unknown as RequestRow[];
  for (const row of rows) {
    const run = readCommand(db, row.agent_id, row.id);
    if (!run) continue;
    // A crash between the executor's final report and the receipt update still has a definitive result.
    if (run.state === 'done' || run.state === 'failed') update(db, row, run, true);
    // Its deployment outlived the restart and is followed (Amendment 252): the receipt ends, the run and its
    // reservation stay as they are, so nothing reads it as over while its process runs.
    else if (run.state === 'running') {
      db.prepare("UPDATE release_requests SET state = 'interrupted' WHERE id = ?").run(row.id);
      actionChanged(db, row);
    }
    // An approval from before Amendment 251 never runs, migrated or not.
    else if (row.state !== 'running') ended(db, row, run, 'interrupted', LEGACY_NOT_RUN);
    else ended(db, row, run, 'interrupted', 'Conductor restarted. Review the command report and request a new plan if needed.');
  }
}

/** The normal reservation follower may only verify a previously claimed run. */
export async function verifyWorkflow(db: Db, agentId: string, run: CommandRun): Promise<CommandRun> {
  const row = requestRow(db, run.id);
  const scope = intent(db, agentId, run.id).scope;
  const r = run.reservation;
  if (!row || !scope || !r || row.agent_id !== agentId || row.action_id !== scope.actionId ||
      r.config !== 'environment:' + scope.deployDigest + ':' + scope.verifyDigest ||
      !run.deployStarted || run.plan.command !== 'deploy' || !['failed', 'interrupted'].includes(row.state)) {
    return fail('Workflow receipt cannot be verified.');
  }
  const release = reserveProjectCommand(row.project_id, true);
  if (!release) return fail('Another command is running.');
  try {
    const { eligibility } = await inspectDeploy(db, agentId, run.id);
    validateAction(db, row);
    if (eligibility.reasons.length || eligibility.source !== 'environment' ||
        readCommand(db, agentId, run.id)?.reservation?.phase !== r.phase) return fail('Workflow scope changed.');
    run.current = 'Verifying the interrupted workflow.dev run';
    run.state = 'running';
    r.phase = 'verifying';
    update(db, row, run);
    try {
      await attested('verify', agentId, scope, run.id, db, run.report);
      validateAction(db, row);
      run.deployed = true;
      run.reservation = { ...r, phase: 'settled', settled: 'verified' };
      run.state = 'done';
    } catch {
      r.phase = 'uncertain';
      run.state = 'failed';
      run.report.push('Verification failed. Deployment remains held.');
    }
    run.current = null;
    update(db, row, run, true);
    return run;
  } finally { release(); }
}

export function releaseReport(agentId: string, run: CommandRun): object {
  return { ...run,
    ...(run.plan.destination ? { deployTimeoutMinutes: run.plan.deployTimeoutMinutes ?? DEFAULT_DEPLOY_MINUTES } : {}),
    ...(run.check && run.state === 'running' && run.check.elapsedMs === undefined
      ? { check: { ...run.check, elapsedMs: Math.max(0, Date.now() - Date.parse(run.check.startedAt)) } } : {}),
    state: run.state === 'done' ? 'succeeded' : run.state, reportLink: reportLink(agentId, run.id),
    ...(run.state === 'running' ? { next: 'Still running. Call command_status with wait: true to follow it; it goes on either way.' } : {}) };
}

/** The run once it ends, or as it stands when the tool must answer (`releaseToolWait`). */
async function settledRun(db: Db, agentId: string, id: string): Promise<CommandRun | null> {
  const until = Date.now() + releaseToolWait.ms;
  let run = readCommand(db, agentId, id);
  while (run?.state === 'running' && Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    run = readCommand(db, agentId, id);
  }
  return run;
}

export async function callReleaseTool(db: Db, agentId: string, tool: ReleaseTool, args: Record<string, unknown>): Promise<unknown> {
  const agent = getAgent(db, agentId);
  if (!agent || !supportsAgentRelease(agent.provider)) return fail('Release tools are available to Claude and Codex agents.');
  const allowed: Record<string, 'string' | 'boolean'> = tool === 'command_status' ? { id: 'string', wait: 'boolean' }
    : tool === 'command_finalize' ? { push: 'boolean', deploy: 'boolean', cleanup: 'boolean' } : {};
  if (Object.entries(args).some(([key, value]) => !Object.hasOwn(allowed, key) || typeof value !== allowed[key])) {
    return fail('Use only the arguments in this command tool’s schema. Conductor supplies the branch, destination and scripts.');
  }
  if (tool === 'command_status') {
    const row = typeof args.id === 'string'
      ? db.prepare('SELECT id FROM release_requests WHERE agent_id = ? AND id = ?').get(agentId, args.id)
      : db.prepare('SELECT id FROM release_requests WHERE agent_id = ? ORDER BY rowid DESC LIMIT 1').get(agentId);
    const run = row && (args.wait === true ? await settledRun(db, agentId, String(row.id)) : readCommand(db, agentId, String(row.id)));
    return run ? releaseReport(agentId, run) : fail('No command report exists in this agent’s scope.');
  }
  if (tool === 'command_preview_cleanup') {
    return (await prepareAgentCommand(db, agentId, 'preview-cleanup', { release: true, proposing: true })).plan;
  }
  const command = tool === 'command_finalize' ? (args.deploy === true ? 'finalize-deploy' : 'finalize')
    : tool === 'command_deploy' ? 'deploy' : 'cleanup';
  const run = await requestRelease(db, agentId, { command, cleanupAfter: args.cleanup === true, push: args.push === true });
  return releaseReport(agentId, await settledRun(db, agentId, run.id) ?? run);
}
