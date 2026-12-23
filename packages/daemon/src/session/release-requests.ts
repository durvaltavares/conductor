import { createHash, randomUUID } from 'node:crypto';
import { COMMAND_LABELS, supportsAgentRelease, type AgentCommand, type Alert, type CommandRun, type ReleaseTool } from '@conductor/shared';
import type { Db } from '../db/index.js';
import { eventLog } from '../eventlog.js';
import { hub } from '../hub.js';
import { BranchError } from '../workspace/branches.js';
import { getActionGroup, getActionItem, nextAction } from './actions.js';
import { prepareAgentCommand, readCommand, releasePermitted, saveCommand, startAgentCommand, type PreparedCommand } from './agent-commands.js';
import { alertsChanged } from './alerts.js';
import { projectCommand } from './command-lock.js';
import { hasQueuedFinish } from './finish.js';
import { getAgent, getJob, getProject, jobsForProject } from './store.js';

const TTL = 15 * 60_000;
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
    const detail = [...run.report, ...run.plan.skipped.map(({ branch, why }) => `Preserved ${branch}: ${why}`)].join('\n');
    eventLog().emit({ agentId: row.agent_id, projectId: row.project_id, jobId: row.job_id }, {
      kind: 'user_text', synthetic: true,
      text: `Conductor ${COMMAND_LABELS[run.plan.command]}${action}: ${run.state === 'done' ? 'succeeded' : run.state}.\n${detail}\nCommand report ${reportLink(row.agent_id, run.id)}`,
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

export async function requestRelease(db: Db, agentId: string, requested: ReleaseRequest, trustedMessage?: string): Promise<CommandRun> {
  const agent = getAgent(db, agentId);
  if (!agent) return fail('No such agent.');
  const replayedMessage = () => trustedMessage
    ? db.prepare('SELECT receipt FROM release_messages WHERE agent_id = ? AND message_id = ?').get(agentId, trustedMessage)
    : undefined;
  const recordMessage = (receipt: string) => {
    if (trustedMessage) db.prepare('INSERT INTO release_messages (agent_id, message_id, receipt) VALUES (?, ?, ?)').run(agentId, trustedMessage, receipt);
  };
  const original = replayedMessage();
  if (original) return readCommand(db, agentId, String(original.receipt))!;
  const denied = releasePermitted(agent, requested.command, requested.cleanupAfter);
  if (denied) return fail(denied);
  // Runs without an approval in Needs You: one you typed as `/release …`, or any of an agent you let
  // run releases autonomously (Amendment 249). Staged changes still ask either way.
  const unasked = trustedMessage !== undefined || agent.autonomy.releaseAutonomous === true;
  const current = nextAction(db, agentId, undefined, false);
  const action = current.kind === 'item' && current.again ? getActionItem(db, current.item.id) : undefined;
  const revision = action && actionRevision(action);
  const seq = db.prepare(`SELECT MAX(seq) AS seq FROM events WHERE agent_id = ? AND kind = 'user_text'
    AND COALESCE(json_extract(payload, '$.synthetic'), 0) = 0`).get(agentId)?.seq ?? 0;
  const source = trustedMessage ? `message:${trustedMessage}` : `proposal:${revision ?? 'chat'}:${seq}`;
  const prepared = await prepareAgentCommand(db, agentId, requested.command, { ...requested, release: true, proposing: true });
  const replay = replayedMessage();
  if (replay) return readCommand(db, agentId, String(replay.receipt))!;
  ready(prepared);
  if (projectCommand(agent.projectId) || jobsForProject(db, agent.projectId).some(({ id }) => hasQueuedFinish(id))) {
    return fail('Another command or When done workflow started for this project. Review its report before requesting a fresh plan.');
  }
  if (action && revision) validateAction(db, { agent_id: agentId, action_id: action.id, action_revision: revision });
  const fingerprint = hash(prepared);
  const found = db.prepare(`SELECT id FROM release_requests WHERE agent_id = ? AND source = ? AND scope_hash = ?
    UNION ALL SELECT id FROM release_requests WHERE project_id = ? AND state IN ${ACTIVE}`)
    .all(agentId, source, fingerprint, agent.projectId);
  if (found.length) {
    const existing = requestRow(db, String(found[0]!.id))!;
    if (existing.agent_id === agentId && existing.scope_hash === fingerprint) {
      const run = readCommand(db, agentId, existing.id)!;
      recordMessage(existing.id);
      if (unasked && run.state === 'awaiting_approval' &&
          Date.now() - existing.created_at <= TTL && !run.plan.eligible.some((item) => item.stagedPaths)) {
        validateAction(db, existing);
        run.state = 'queued';
        update(db, existing, run);
      }
      return run;
    }
    return fail('This project already has a different release request. Review or cancel its receipt before requesting another scope.');
  }
  const state = unasked && !prepared.plan.eligible.some((item) => item.stagedPaths) ? 'queued' : 'awaiting_approval';
  const run: CommandRun = { id: randomUUID(), plan: prepared.plan, state, current: null, report: [] };
  db.exec('SAVEPOINT release_request');
  try {
    saveCommand(db, agentId, agent.projectId, run);
    db.prepare(`INSERT INTO release_requests
      (id, agent_id, job_id, project_id, action_id, action_number, action_revision, scope_hash, source, state, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(run.id, agentId, agent.jobId, agent.projectId, action?.id ?? null, action?.number ?? null, revision ?? null,
        fingerprint, source, state, Date.now());
    recordMessage(run.id);
    db.exec('RELEASE release_request');
  } catch (error) {
    db.exec('ROLLBACK TO release_request; RELEASE release_request');
    throw error;
  }
  actionChanged(db, { action_id: action?.id ?? null, project_id: agent.projectId });
  alertsChanged();
  return run;
}

export function decideRelease(db: Db, id: string, approve: boolean): CommandRun {
  const row = requestRow(db, id);
  if (!row || row.state !== 'awaiting_approval' && !(row.state === 'queued' && !approve)) {
    return fail('This request is no longer awaiting your decision.');
  }
  const run = readCommand(db, row.agent_id, id)!;
  if (!approve) {
    ended(db, row, run, 'failed', 'The user declined or canceled this request.');
    return readCommand(db, row.agent_id, id)!;
  }
  if (Date.now() - row.created_at > TTL) return fail('This plan expired. Ask the agent to request a fresh plan.');
  validateAction(db, row);
  run.state = 'queued';
  update(db, row, run);
  return run;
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
    else ended(db, row, run, 'interrupted', 'Conductor restarted. Review the command report and request a new plan if needed.');
  }
}

export async function pumpReleaseRequests(db: Db, busy: (agentId: string) => boolean): Promise<void> {
  const rows = db.prepare("SELECT * FROM release_requests WHERE state IN ('awaiting_approval', 'queued') ORDER BY created_at").all() as unknown as RequestRow[];
  for (const row of rows) {
    const run = readCommand(db, row.agent_id, row.id)!;
    try {
      validateAction(db, row);
      if (Date.now() - row.created_at > TTL) fail('The plan expired. Request a new release plan.');
      if (row.state !== 'queued') continue;
      const job = getJob(db, row.job_id);
      const agent = getAgent(db, row.agent_id);
      if (!agent || !job || agent.jobId !== job.id || job.projectId !== row.project_id) fail('The originating job changed.');
      if (job?.status === 'failed' || agent?.status === 'stopped') fail('The originating job did not finish successfully. Review its transcript.');
      if (busy(row.agent_id) || job?.status !== 'done' || projectCommand(row.project_id) ||
          jobsForProject(db, row.project_id).some(({ id }) => hasQueuedFinish(id))) continue;
      const prepared = await prepareAgentCommand(db, row.agent_id, run.plan.command,
        { release: true, cleanupAfter: run.plan.cleanupAfter });
      if (requestRow(db, row.id)?.state !== 'queued') continue;
      if (busy(row.agent_id) || projectCommand(row.project_id) ||
          jobsForProject(db, row.project_id).some(({ id }) => hasQueuedFinish(id))) continue;
      ready(prepared);
      if (hash(prepared) !== row.scope_hash) fail('The branch, reviewed files, integration target, remote or configuration changed. Review a new release plan.');
      validateAction(db, row);
      startAgentCommand(db, prepared, row.id, {
        validate: () => validateAction(db, row),
        complete: (result) => update(db, row, result, true),
      });
      db.prepare("UPDATE release_requests SET state = 'running' WHERE id = ?").run(row.id);
      actionChanged(db, row);
    } catch (error) {
      if (requestRow(db, row.id)?.state === row.state) {
        ended(db, row, run, 'failed', error instanceof BranchError ? error.message : 'The repository or configured origin could not be verified. Review the job’s Branches screen.');
      }
    }
  }
}

export function releaseReport(agentId: string, run: CommandRun): object {
  return { ...run, state: run.state === 'done' ? 'succeeded' : run.state, reportLink: reportLink(agentId, run.id) };
}

export async function callReleaseTool(db: Db, agentId: string, tool: ReleaseTool, args: Record<string, unknown>): Promise<unknown> {
  const agent = getAgent(db, agentId);
  if (!agent || !supportsAgentRelease(agent.provider)) return fail('Release tools are available to Claude and Codex agents.');
  const allowed = tool === 'command_status' ? ['id'] : tool === 'command_finalize' ? ['deploy', 'cleanup'] : [];
  if (Object.entries(args).some(([key, value]) => !allowed.includes(key) || typeof value !== (key === 'id' ? 'string' : 'boolean'))) {
    return fail('Use only the arguments in this command tool’s schema. Conductor supplies the branch, destination and scripts.');
  }
  if (tool === 'command_status') {
    const row = typeof args.id === 'string'
      ? db.prepare('SELECT id FROM release_requests WHERE agent_id = ? AND id = ?').get(agentId, args.id)
      : db.prepare('SELECT id FROM release_requests WHERE agent_id = ? ORDER BY rowid DESC LIMIT 1').get(agentId);
    const run = row && readCommand(db, agentId, String(row.id));
    return run ? releaseReport(agentId, run) : fail('No command report exists in this agent’s scope.');
  }
  if (tool === 'command_preview_cleanup') {
    return (await prepareAgentCommand(db, agentId, 'preview-cleanup', { release: true, proposing: true })).plan;
  }
  const command = tool === 'command_finalize' ? (args.deploy === true ? 'finalize-deploy' : 'finalize')
    : tool === 'command_deploy' ? 'deploy' : 'cleanup';
  return releaseReport(agentId, await requestRelease(db, agentId, { command, cleanupAfter: args.cleanup === true }));
}
