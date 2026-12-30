import { createHash, randomUUID } from 'node:crypto';
import { releaseLead, RELEASE_STEPS, type ScopedRelease, type ReleaseStep, COMMAND_LABELS, DEFAULT_DEPLOY_MINUTES, DEPLOY_SOURCES, supportsAgentRelease, type AgentCommand, type Alert, type CommandRun, type ReleaseTool } from '@conductor/shared';
import type { Db } from '../db/index.js';
import { eventLog } from '../eventlog.js';
import { hub } from '../hub.js';
import { BranchError } from '../workspace/branches.js';
import { bindWorkflow, workflowCall, intent, pinChat, workflowMessage, workflowRoute } from './workflow.js';
import { attested, savedEnvironment } from './environment.js';
import { getActionGroup, getActionItem, nextAction } from './actions.js';
import { capabilityDenial, inspectDeploy, prepareAgentCommand, readCommand, releasePermitted, requestedSteps, saveCommand, startAgentCommand, type PreparedCommand } from './agent-commands.js';
import { alertsChanged } from './alerts.js';
import { projectCommand } from './command-lock.js';
import { hasQueuedFinish } from './finish.js';
import { agentsForJob, listProjects, getAgent, getJob, getProject, jobsForProject } from './store.js';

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
  workflow_target?: string | null;
}

export interface ReleaseRequest {
  request?: ScopedRelease;
  instruction?: number;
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
    const operations = run.plan.request?.steps.join(' → ') ?? COMMAND_LABELS[run.plan.command];
    const by = actor ? ` by ${actor.name ?? actor.role}` : '';
    const detail = [...run.report, ...run.plan.skipped.map(({ branch, why }) => `Preserved ${branch}: ${why}`)].join('\n');
    eventLog().emit({ agentId: row.agent_id, projectId: row.project_id, jobId: row.job_id }, {
      kind: 'user_text', synthetic: true,
      text: `Conductor ${operations}${action}${by}: ${run.state === 'done' ? 'succeeded' : run.state}.\n${detail}\nCommand report ${reportLink(row.agent_id, run.id)}`,
    });
  }
  actionChanged(db, row);
  alertsChanged();
}

function ended(db: Db, row: RequestRow, run: CommandRun, state: 'failed' | 'interrupted', detail: string): void {
  update(db, row, { ...run, state, current: null, report: [...run.report, detail] }, true);
}

function existingInstruction(db: Db, agentId: string, id: string, spec: ScopedRelease) {
  const run = readCommand(db, agentId, id);
  if (!run || hash(run.plan.request) !== hash(spec)) return fail('These operations do not match the latest recorded request. Check receipt ' + id + '.');
  const owner = getAgent(db, agentId)!;
  const denial = run.plan.command === 'deploy' && savedEnvironment(db, agentId) ? null :
    capabilityDenial(owner, spec.steps, spec.scope === 'project', db);
  if (denial) fail(denial);
  return run;
}

function ready(prepared: PreparedCommand): void {
  const { plan } = prepared;
  const steps = plan.request?.steps;
  const targetOnly = plan.command === 'deploy' || steps?.includes('push') && !steps.includes('merge') && !steps.includes('commit');
  if (plan.reason || !targetOnly && !plan.eligible.length) {
    const why = [prepared.plan.reason, ...prepared.plan.skipped.map(({ branch, why }) => `${branch}: ${why}`)].filter(Boolean);
    fail(why.join(' ') || 'No exclusively owned worktree is eligible. Review this job in Branches.');
  }
}

/**
 * An agent's release, run now (Amendment 251): its grants are the permission, so nothing waits for an
 * approval, a queue or its job to finish. The receipt keeps the request bound to its user message or
 * Action revision and its exact scope; the same request again returns the same receipt, never a second run.
 */
export async function requestRelease(db: Db, agentId: string, requested: ReleaseRequest, trustedMessage?: string, preview = false): Promise<CommandRun> {
  const agent = getAgent(db, agentId);
  if (!agent) return fail('No such agent.');
  const workflow = requested.command.endsWith('deploy') && workflowRoute(db, agentId);
  if (workflow) {
    if (requested.command !== 'deploy' && !requested.request) return fail('Specify the requested release steps.');
    if (trustedMessage || requested.request?.coordinator) return fail('Select the Workflow region on the owning project.');
    const pinned = intent(db, agentId);
    trustedMessage = pinned.message;
  }
  const replayedMessage = () => trustedMessage
    ? db.prepare('SELECT receipt FROM release_messages WHERE agent_id = ? AND message_id = ?').get(agentId, trustedMessage)
    : undefined;
  const recordMessage = (receipt: string) => {
    if (trustedMessage) db.prepare('INSERT INTO release_messages (agent_id, message_id, receipt) VALUES (?, ?, ?)').run(agentId, trustedMessage, receipt);
  };
  const original = replayedMessage();
  if (!preview && original) return readCommand(db, agentId, String(original.receipt))!;
  const pushes = requested.push === true;
  const spec = requested.request;
  if (spec) {
    if (requested.instruction !== currentInstruction(db, agentId, spec)) return fail('The initiating request changed.');
  }
  if (spec && !preview && !workflow) {
    const same = db.prepare('SELECT id FROM release_requests WHERE agent_id=? AND job_id=? AND project_id=? AND source=?')
      .get(agentId, agent.jobId, agent.projectId, 'instruction:' + requested.instruction);
    if (same) return existingInstruction(db, agentId, String(same.id), spec);
  }
  // A standalone deployment can also be authorized by a pinned environment grant.
  const denial = spec && requested.command !== 'deploy' && capabilityDenial(agent, spec.steps, spec.scope === 'project', db);
  if (denial) return fail(denial);
  const direct = workflow || requested.command === 'deploy' ? await inspectDeploy(db, agentId, undefined, spec) : null;
  if (direct?.eligibility.reasons.length) {
    const e = direct.eligibility;
    return fail(`${e.agentName} (${e.agentId}) · ${e.projectName} (${e.projectId}) · ${e.jobId} · ${e.target ?? 'no target'} · ${e.revision ?? 'no revision'} · permission: ${DEPLOY_SOURCES[e.source]}. ${e.reasons.join(' ')}`);
  }
  if (workflow && !direct?.prepared?.environment) return fail('A verified Workflow request is required.');
  const denied = spec || direct?.prepared?.environment ? null : releasePermitted(agent, requested.command, requested.cleanupAfter, pushes);
  if (denied) return fail(denied);
  const current = nextAction(db, agentId, undefined, false);
  const action = current.kind === 'item' && current.again ? getActionItem(db, current.item.id) : undefined;
  if (!workflow && direct?.prepared?.environment && (action?.id !== direct.prepared.environment.actionId || requested.cleanupAfter || requested.push)) {
    return fail('Only a direct deployment during the approved active Action is permitted.');
  }
  const revision = !workflow && action ? actionRevision(action) : undefined;
  const seq = db.prepare(`SELECT MAX(seq) AS seq FROM events WHERE agent_id = ? AND kind = 'user_text'
    AND COALESCE(json_extract(payload, '$.synthetic'), 0) = 0`).get(agentId)?.seq ?? 0;
  const source = trustedMessage ? `message:${trustedMessage}` : spec ? 'instruction:' + requested.instruction : `proposal:${revision ?? 'chat'}:${seq}`;
  const combined = workflow && requested.command !== 'deploy';
  const prepared = combined ? await prepareAgentCommand(db, agentId, spec?.scope === 'project' ? 'finalize-all' : 'finalize',
    { ...requested, release: true, proposing: true }) :
    direct?.prepared ?? await prepareAgentCommand(db, agentId, requested.command, { ...requested, release: true, proposing: true });
  if (combined) {
    prepared.environment = direct!.prepared!.environment;
    prepared.plan.workflow = true;
    prepared.plan.destination = prepared.environment!.host;
  }
  if (!workflow && spec && requested.instruction !== currentInstruction(db, agentId, spec)) return fail('The initiating request changed.');
  if (preview) {
    if (!prepared.plan.waiting?.length && !prepared.plan.reason) {
      try { ready(prepared); } catch (error) {
        if (!(error instanceof BranchError)) throw error;
        prepared.plan.reason = error.message;
      }
    }
    return { id: '', state: 'done', current: null, plan: prepared.plan, report: [] };
  }
  if (spec && !workflow) {
    const raced = db.prepare('SELECT id FROM release_requests WHERE agent_id=? AND job_id=? AND source=?').get(agentId,agent.jobId,source);
    if (raced) return existingInstruction(db, agentId, String(raced.id), spec);
  }
  const replay = replayedMessage();
  if (replay) return readCommand(db, agentId, String(replay.receipt))!;
  if (spec) {
    prepared.plan.instruction = requested.instruction;
    prepared.plan.request = spec;
  }
  const target = workflow ? prepared.environment!.host : null;
  const conflict = target && db.prepare("SELECT id FROM release_requests WHERE workflow_target = ? AND state IN ('queued','running') LIMIT 1").get(target);
  const queued = !!conflict || !!spec && !!prepared.plan.waiting?.length;
  let blocker: string | undefined;
  if (!queued || prepared.plan.reason) {
    try { ready(prepared); }
    catch (error) {
      if (!spec || !(error instanceof BranchError)) throw error;
      blocker = error.message;
    }
  }
  if (action && revision) validateAction(db, { agent_id: agentId, action_id: action.id, action_revision: revision });
  const fingerprint = hash(prepared);
  const found = workflow ? [] : db.prepare(`SELECT id FROM release_requests WHERE agent_id = ? AND source = ? AND scope_hash = ?
    UNION ALL SELECT id FROM release_requests WHERE project_id = ? AND workflow_target IS NULL AND state IN ${ACTIVE}`)
    .all(agentId, source, fingerprint, agent.projectId);
  if (found.length) {
    const existing = requestRow(db, String(found[0]!.id))!;
    if (existing.agent_id === agentId && existing.scope_hash === fingerprint) {
      recordMessage(existing.id);
      return readCommand(db, agentId, existing.id)!;
    }
    return fail('Another release is running for this project. Follow it with command_status, then ask again when it ends.');
  }
  if (!workflow && !queued && (projectCommand(agent.projectId) || jobsForProject(db, agent.projectId).some(({ id }) => hasQueuedFinish(id)))) {
    return fail('Another command or When done workflow is running for this project. Ask again when it ends.');
  }
  const row: RequestRow = {
    id: randomUUID(), workflow_target: target, agent_id: agentId, job_id: agent.jobId, project_id: agent.projectId, action_id: action?.id ?? null,
    action_number: action?.number ?? null, action_revision: revision ?? null, scope_hash: fingerprint, source, state: queued ? 'queued' : 'running', created_at: Date.now(),
  };
  db.exec('SAVEPOINT release_request');
  try {
    saveCommand(db, agentId, agent.projectId, { id: row.id, plan: prepared.plan, state: row.state, current: conflict ? 'Queued for ' + target + ' behind ' + conflict.id : queued ? 'Waiting for jobs ' + prepared.plan.waiting!.join(', ') : 'Checking the confirmed scope', report: [] });
    db.prepare(`INSERT INTO release_requests
      (id, agent_id, job_id, project_id, action_id, action_number, action_revision, scope_hash, source, state, created_at, workflow_target)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(row.id, row.agent_id, row.job_id, row.project_id, row.action_id, row.action_number, row.action_revision,
        row.scope_hash, row.source, row.state, row.created_at, target);
    recordMessage(row.id);
    if (workflow) bindWorkflow(db, agentId, trustedMessage!, row.id, prepared.environment!);
    db.exec('RELEASE release_request');
  } catch (error) {
    db.exec('ROLLBACK TO release_request; RELEASE release_request');
    throw error;
  }
  if (blocker) {
    const blocked = readCommand(db, agentId, row.id)!;
    ended(db,row,blocked,'failed',blocker);
    return readCommand(db,agentId,row.id)!;
  }
  if (queued) {
    const waiting = readCommand(db, agentId, row.id)!;
    followOwners(db, row, waiting);
    actionChanged(db, row);
    return waiting;
  }
  let run: CommandRun;
  try {
    run = startAgentCommand(db, prepared, row.id, {
      validate: () => {
        if (!workflow) validateAction(db, row);
        if (!workflow && spec && requested.instruction !== currentInstruction(db, agentId, spec)) fail('The initiating request changed.');
      },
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

// Waiting never holds the project command lock. Each retry reads the owner's live boundary.
const following = new Set<string>();
function followOwners(db: Db, row: RequestRow, run: CommandRun) {
  if (following.has(row.id)) return;
  following.add(row.id);
  const poll = async () => {
    try {
      const plan = run.plan;
      const spec = plan.request!;
      const workflow = !!row.workflow_target;
      if (workflow) {
        if (requestRow(db, row.id)?.state !== 'queued') { following.delete(row.id); return; }
        const first = db.prepare(`SELECT id FROM release_requests WHERE workflow_target = ? AND state IN ('queued','running')
          ORDER BY state = 'running' DESC, rowid LIMIT 1`).get(row.workflow_target!);
        if (first?.id !== row.id) return again();
        if (plan.command === 'deploy') {
          const { prepared, eligibility } = await inspectDeploy(db, row.agent_id, row.id);
          if (!prepared?.environment || eligibility.reasons.length) return fail(eligibility.reasons.join(' ') || 'Workflow selection unavailable.');
          prepared.plan = plan;
          following.delete(row.id);
          if (!db.prepare("UPDATE release_requests SET state='running' WHERE id=? AND state='queued'").run(row.id).changes) return;
          startAgentCommand(db, prepared, row.id, { validate: () => { intent(db, row.agent_id, row.id); },
            complete: result => update(db, row, result, true) });
          return;
        }
      }
      if (!workflow && Date.now() - row.created_at > 30 * 60_000) fail('Owner still busy. Check jobs ' + plan.waiting?.join(', ') + ' and retry.');
      const validate = () => {
        if (!workflow) validateAction(db, row);
        const a = getAgent(db, row.agent_id);
        if (!a || a.jobId !== row.job_id || a.projectId !== row.project_id || !workflow && currentInstruction(db, row.agent_id, spec) !== plan.instruction) {
          fail('The initiating agent, job or instruction changed. Review the release.');
        }
      };
      validate();
      if (projectCommand(row.project_id) || jobsForProject(db, row.project_id).some(job => hasQueuedFinish(job.id))) return again();
      const fresh = await prepareAgentCommand(db, row.agent_id, plan.command, {
        release:true, proposing:true, request:spec, push:plan.push, cleanupAfter:plan.cleanupAfter,
      });
      if (workflow) {
        const scope = intent(db, row.agent_id, row.id).scope;
        if (!scope) return fail('Missing Workflow selection.');
        fresh.environment = scope;
        fresh.plan.workflow = true;
        fresh.plan.destination = scope.host;
      }
      if (fresh.plan.reason) fail(fresh.plan.reason);
      if (fresh.plan.targetHead !== plan.targetHead || fresh.plan.configuration !== plan.configuration || hash(fresh.plan.owners) !== hash(plan.owners)) {
        fail('Owner, branch head, target or configuration changed while waiting. Review the new plan.');
      }
      for (const owner of plan.owners ?? []) {
        if (!plan.waiting?.includes(owner.jobId) && (plan.checkpoints?.[owner.jobId] !== fresh.plan.checkpoints?.[owner.jobId] || hash(plan.eligible.find(b => b.jobId === owner.jobId) ?? null) !==
            hash(fresh.plan.eligible.find(b => b.jobId === owner.jobId) ?? null))) fail('Another owner changed while waiting. Review ' + owner.jobId);
      }
      if (fresh.plan.waiting?.length) return again();
      ready(fresh);
      validate();
      if (requestRow(db, row.id)?.state !== 'queued') { following.delete(row.id); return; }
      fresh.plan.instruction = plan.instruction;
      fresh.plan.automatic = plan.automatic;
      following.delete(row.id);
      db.prepare("UPDATE release_requests SET state='running' WHERE id=?").run(row.id);
      startAgentCommand(db, fresh, row.id, { validate, complete: result => update(db, row, result, true) });
    } catch (error) {
      following.delete(row.id);
      if (db.isOpen) ended(db, row, run, 'failed', error instanceof BranchError ? error.message : 'Owner checkpoint failed. Review the worktrees.');
    }
  };
  const again = () => { setTimeout(() => void poll(), 500).unref(); };
  again();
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

// Resume only from persisted, verified boundaries. Unknown effects (including a
// deployment that may have started) need reconciliation, never a repeat command.
export async function retryRelease(db: Db, agentId: string, id: string): Promise<CommandRun> {
  const row = requestRow(db, id);
  const run = readCommand(db, agentId, id);
  if (!row || !run || row.agent_id !== agentId) return fail('No such receipt for this agent.');
  if (run.state !== 'interrupted' && run.state !== 'failed') return run;
  const {plan,progress} = run;
  const spec = plan.request;
  if (!spec || !progress || !plan.instruction || !plan.owners || run.deployStarted || progress.cleaned.length || progress.retries >= 2) {
    return fail('Review the command report and verify any deployment in Needs You. This operation cannot be replayed.');
  }
  const validate = () => {
    validateAction(db,row);
    const a = getAgent(db,agentId);
    if (!a || a.jobId !== row.job_id || a.projectId !== row.project_id || currentInstruction(db,agentId,spec) !== plan.instruction) fail('The request changed. Review the current branch plan.');
  };
  validate();
  const fresh = await prepareAgentCommand(db, agentId, plan.command, { release:true, proposing:true, request:spec, push:plan.push, cleanupAfter:plan.cleanupAfter });
  if (fresh.plan.reason || fresh.plan.waiting?.length || fresh.plan.configuration !== plan.configuration ||
      fresh.plan.targetHead !== progress.target || fresh.plan.owners?.length !== plan.owners.length) {
    return fail(fresh.plan.reason || 'Target, owners or configuration changed. Review the new scope.');
  }
  for (const owner of plan.owners) {
    const now = fresh.plan.owners?.find(o => o.jobId === owner.jobId);
    const expected = progress.commits[owner.jobId] ?? owner.head;
    if (!now || now.ownerId !== owner.ownerId || now.head !== expected || now.name !== owner.name || now.path !== owner.path ||
        fresh.plan.checkpoints?.[owner.jobId] !== (progress.commits[owner.jobId] ? undefined : plan.checkpoints?.[owner.jobId])) {
      return fail('Branch or checkpoint changed for ' + owner.name + '. Inspect the owner worktree.');
    }
  }
  validate();
  if (requestRow(db,id)?.state !== row.state || projectCommand(row.project_id)) return fail('A command is already running.');
  fresh.plan = { ...plan, eligible: plan.eligible.map(b => progress.commits[b.jobId]
    ? { ...b, head:progress.commits[b.jobId]!, stagedPaths:undefined } : b) };
  progress.retries++;
  run.report.push('Retry ' + progress.retries + ' from verified target ' + progress.target + '.');
  update(db,row,{...run,state:'running'});
  try {
    return startAgentCommand(db,fresh,id,{validate, complete: result => update(db,row,result,true)});
  } catch (error) {
    ended(db,row,run,'failed','Could not resume. Review project activity.');
    throw error;
  }
}

export function recoverReleaseRequests(db: Db): void {
  const rows = db.prepare(`SELECT * FROM release_requests WHERE state IN ${ACTIVE}`).all() as unknown as RequestRow[];
  for (const row of rows) {
    const run = readCommand(db, row.agent_id, row.id);
    if (!run) continue;
    if (run.state === 'queued' && (row.workflow_target || run.plan.request && run.plan.instruction)) { followOwners(db, row, run); continue; }
    if (run.state === 'interrupted' && !db.prepare('SELECT 1 FROM workflow_requests WHERE receipt = ?').get(row.id) && run.plan.request && run.progress && !run.deployStarted && !run.progress.cleaned.length) {
      void retryRelease(db, row.agent_id, row.id).catch(error => ended(db,row,run,'interrupted',
        error instanceof BranchError ? error.message : 'Recovery stopped. Check the saved branch heads.'));
      continue;
    }
    // A crash between the executor's final report and the receipt update still has a definitive result.
    if (run.state === 'done' || run.state === 'failed') update(db, row, run, true);
    // Its deployment outlived the restart and is followed (Amendment 252): the receipt ends, the run and its
    // reservation stay as they are, so nothing reads it as over while its process runs.
    else if (run.state === 'running') {
      if (!row.workflow_target) db.prepare("UPDATE release_requests SET state = 'interrupted' WHERE id = ?").run(row.id);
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
  if (!row || !scope || !r || row.agent_id !== agentId ||
      !run.deployStarted || run.plan.command !== 'deploy' && !run.plan.request?.steps.includes('deploy') || !['failed', 'interrupted'].includes(row.state) && !(row.state === 'running' && run.state === 'interrupted')) {
    return fail('Workflow receipt cannot be verified.');
  }
  if (db.prepare("SELECT 1 FROM release_requests WHERE workflow_target = ? AND id != ? AND state = 'running'").get(scope.host, row.id)) {
    return fail('This Workflow target is running another deployment.');
  }
  try {
    const { eligibility } = await inspectDeploy(db, agentId, run.id);
    if (eligibility.reasons.length || eligibility.source !== 'environment' ||
        readCommand(db, agentId, run.id)?.reservation?.phase !== r.phase) return fail('Workflow scope changed.');
    run.current = 'Verifying the interrupted run on ' + scope.host;
    run.state = 'running';
    r.phase = 'verifying';
    update(db, row, run);
    try {
      await attested('verify', agentId, scope, run.id, db, run.report);
      run.deployed = true;
      run.reservation = { ...r, phase: 'settled', settled: 'verified' };
      run.state = 'done';
    } catch (error) {
      if (error instanceof BranchError) run.report.push(error.message);
      r.phase = 'uncertain';
      run.state = 'failed';
      run.report.push('Verification failed. The original deployment was not repeated.');
    }
    run.current = null;
    update(db, row, run, true);
    return run;
  } finally { alertsChanged(); }
}

export function releaseReport(agentId: string, run: CommandRun): object {
  return { ...run,
    ...(run.plan.destination ? { deployTimeoutMinutes: run.plan.deployTimeoutMinutes ?? DEFAULT_DEPLOY_MINUTES } : {}),
    ...(run.check && run.state === 'running' && run.check.elapsedMs === undefined
      ? { check: { ...run.check, elapsedMs: Math.max(0, Date.now() - Date.parse(run.check.startedAt)) } } : {}),
    state: run.state === 'done' ? 'succeeded' : run.state, reportLink: reportLink(agentId, run.id),
    ...(run.state === 'running' || run.state === 'queued' ? { next: 'Still running. Call command_status with wait: true to follow it; it goes on either way.' } : {}) };
}

/** The run once it ends, or as it stands when the tool must answer (`releaseToolWait`). */
async function settledRun(db: Db, agentId: string, id: string): Promise<CommandRun | null> {
  const until = Date.now() + releaseToolWait.ms;
  let run = readCommand(db, agentId, id);
  while ((run?.state === 'running' || run?.state === 'queued') && Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    run = readCommand(db, agentId, id);
  }
  return run;
}

/** Compatibility hint for old clients. Never used to authorize or select operations. */
export function instructionScope(text: string): ScopedRelease | null {
  const positive = text.toLowerCase().replace(/\bclean up\b/g, 'cleanup')
    .replace(/\b(?:do not|never|without|skip|don't)\s+\w+/g, '');
  const steps = RELEASE_STEPS.filter(step => new RegExp('\\b' + step + '\\b').test(positive));
  const all = /\ball (?:eligible )?(?:project )?branches\b/.test(positive);
  if (!steps.length || /\ball\b/.test(positive) && (!all || /\bmy branch\b/.test(positive))) return null;
  return { scope: all ? 'project' : 'job', steps };
}

function latestInstruction(db: Db, agentId: string) {
  const agent = getAgent(db, agentId);
  if (!agent) return fail('The requesting agent no longer exists.');
  const event = db.prepare("SELECT seq,json_extract(payload,'$.text') AS text FROM events WHERE agent_id=? AND job_id=? AND project_id=? AND kind='user_text' AND COALESCE(json_extract(payload,'$.synthetic'),0)=0 ORDER BY seq DESC LIMIT 1")
    .get(agentId, agent.jobId, agent.projectId);
  return { seq: Number(event?.seq ?? 0), text: String(event?.text ?? '').trim() };
}

function namesProject(text: string, name: string) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return !!name && new RegExp('(?<![\\p{L}\\p{N}_-])' + escaped + '(?![\\p{L}\\p{N}_-])', 'iu').test(text);
}

// The authenticated agent interprets the prose. Only stored user events can identify
// the instruction, and only Conductor can select another project's owner.
function currentInstruction(db: Db, agentId: string, request: ScopedRelease): number {
  const c = request.coordinator;
  const { seq, text } = latestInstruction(db, c?.agentId ?? agentId);
  if (!seq || !text) return fail('No user instruction in this conversation.');
  if (c) {
    const lead = getAgent(db, c.agentId);
    const owner = getAgent(db, agentId);
    if (!lead || !owner || !['working', 'done'].includes(owner.status) || seq !== c.sequence || !namesProject(text, c.project) ||
        getProject(db, owner.projectId)?.name !== c.project || latestInstruction(db, agentId).seq !== c.ownerSequence ||
        lead.blockMode || lead.status === 'stopped' || releaseLead(agentsForJob(db, lead.jobId))?.id !== lead.id ||
        getJob(db, lead.jobId)?.isolation !== 'worktree') return fail('Project, owner or initiating instruction changed.');
    const denied = capabilityDenial(lead, request.steps, request.scope === 'project', db);
    if (denied) fail(denied);
  }
  return seq;
}

export function scopedRequest(args: Record<string, unknown>): ReleaseRequest {
  if (Object.keys(args).some(key => !['scope', 'steps', 'preview', 'exclude'].includes(key)) ||
      args.preview !== undefined && typeof args.preview !== 'boolean' ||
      args.scope !== undefined && args.scope !== 'job' && args.scope !== 'project' ||
      !Array.isArray(args.steps) || !args.steps.length) return fail('Specify scope job or project and only explicit release steps.');
  const steps = RELEASE_STEPS.filter(step => (args.steps as unknown[]).includes(step));
  if (steps.length !== args.steps.length) return fail('Unknown or duplicate release steps.');
  const exclude = args.exclude === undefined ? [] : args.exclude;
  if (!Array.isArray(exclude) || exclude.some(step => !RELEASE_STEPS.includes(step) || steps.includes(step)) ||
      new Set(exclude).size !== exclude.length) return fail('Excluded steps must be distinct from requested steps.');
  const scope = args.scope === 'project' ? 'project' : 'job';
  const command = steps.length === 1 && steps[0] === 'cleanup' ? 'cleanup'
    : steps.length === 1 && steps[0] === 'deploy' ? 'deploy'
    : scope === 'project' ? steps.includes('deploy') ? 'finalize-all-deploy' : 'finalize-all'
    : steps.includes('deploy') ? 'finalize-deploy' : 'finalize';
  if (scope === 'project' && !steps.some(s => ['commit','merge','cleanup'].includes(s))) return fail('Target-only operations use job scope.');
  return { command, request: { scope, steps, ...(exclude.length ? { exclude: RELEASE_STEPS.filter(step => exclude.includes(step)) } : {}) }, push: steps.includes('push'), cleanupAfter: command !== 'cleanup' && steps.includes('cleanup') };
}

export async function callReleaseTool(db: Db, agentId: string, tool: ReleaseTool, args: Record<string, unknown>): Promise<unknown> {
  try {
    return await workflowCall.run({}, () => handleReleaseTool(db, agentId, tool, args));
  } catch (error) {
    if (!(error instanceof BranchError) || !workflowRoute(db, agentId) ||
        !(tool === 'command_deploy' || Array.isArray(args.steps) && args.steps.includes('deploy'))) throw error;
    const agent = getAgent(db, agentId);
    const target = args.workflowDevRelease ? 'dev' : args.workflowTarget;
    const region = typeof target === 'string' && ['dev','us','au'].includes(target) ? 'workflow.' + target : 'Workflow';
    return fail((agent?.name || agent?.role) + ' (' + agentId + ') · ' + region + ' · ' + tool + ' · ' + error.message);
  }
}

async function handleReleaseTool(db: Db, agentId: string, tool: ReleaseTool, args: Record<string, unknown>): Promise<unknown> {
  const agent = getAgent(db, agentId);
  if (!agent || !supportsAgentRelease(agent.provider)) return fail('Release tools are available to Claude and Codex agents.');
  if (tool === 'command_finalize' && 'projects' in args) return coordinateProjects(db, agentId, args);
  if (tool === 'command_finalize' && ('steps' in args || 'scope' in args || 'preview' in args)) {
    const { workflowTarget, workflowRelease, automationRevision, dashboardRevision, ...options } = args;
    const request = scopedRequest(options);
    const selected = [workflowTarget, workflowRelease, automationRevision, dashboardRevision].some(v => v !== undefined);
    if (selected && (!request.request!.steps.includes('deploy') || !workflowRoute(db, agentId))) {
      return fail('Workflow selection requires an explicit deployment in the registered Workflow project.');
    }
    if (selected) {
      const result = await pinChat(db, agentId, latestInstruction(db, agentId), workflowTarget, workflowRelease ?? 'intended', args.preview === true, automationRevision, dashboardRevision);
      if (result) {
        const gitSteps = request.request!.steps.filter(s => s !== 'deploy');
        const gitPlan = gitSteps.length ? await callReleaseTool(db, agentId, tool, { ...options, steps: gitSteps }) : {};
        return { ...gitPlan as object, request: request.request, destination: result.host, repositories: result.repositories };
      }
    }
    request.instruction = currentInstruction(db, agentId, request.request!);
    const run = await requestRelease(db, agentId, request, undefined, args.preview === true);
    if (args.preview) return run.plan;
    return releaseReport(agentId, await settledRun(db, agentId, run.id) ?? run);
  }
  const allowed: Record<string, 'string' | 'boolean'> = tool === 'command_status' ? { id: 'string', wait: 'boolean' }
    : tool === 'command_deploy' ? { workflowDevRelease: 'string', workflowTarget: 'string', workflowRelease: 'string', automationRevision: 'string', dashboardRevision: 'string' }
    : tool === 'command_finalize' ? { push: 'boolean', deploy: 'boolean', cleanup: 'boolean' } : {};
  if (Object.entries(args).some(([key, value]) => !Object.hasOwn(allowed, key) || typeof value !== allowed[key])) {
    return fail('Use only the arguments in this command tool’s schema. Conductor supplies the branch, destination and scripts.');
  }
  if (tool === 'command_status') {
    const row = typeof args.id === 'string'
      ? db.prepare(`SELECT r.id,r.agent_id FROM release_requests r JOIN agent_commands c USING(id)
          WHERE r.id=? AND (r.agent_id=? OR json_extract(c.result,'$.plan.request.coordinator.agentId')=?)`).get(args.id, agentId, agentId)
      : db.prepare('SELECT id FROM release_requests WHERE agent_id = ? ORDER BY rowid DESC LIMIT 1').get(agentId);
    const owner = String(row?.agent_id ?? agentId);
    const run = row && (args.wait === true ? await settledRun(db, owner, String(row.id)) : readCommand(db, owner, String(row.id)));
    return run ? releaseReport(owner, run) : fail('No command report exists in this agent’s scope.');
  }
  if (tool === 'command_preview_cleanup') {
    const preview = scopedRequest({ steps: ['cleanup'] });
    preview.instruction = currentInstruction(db, agentId, preview.request!);
    return (await requestRelease(db, agentId, preview, undefined, true)).plan;
  }
  const command = tool === 'command_finalize' ? (args.deploy === true ? 'finalize-deploy' : 'finalize')
    : tool === 'command_deploy' ? 'deploy' : 'cleanup';
  const request: ReleaseRequest = { command, cleanupAfter: args.cleanup === true, push: args.push === true };
  const latest = latestInstruction(db, agentId);
  const workflow = tool === 'command_deploy' && workflowRoute(db, agentId);
  if (Object.keys(args).length && tool === 'command_deploy' && !workflow) return fail('Workflow DEV requires the registered Automation and Dashboard project.');
  if (workflow) {
    const exact = workflowMessage.exec(latest.text);
    const target = args.workflowTarget ?? (args.workflowDevRelease ? 'dev' : exact?.[2]?.toLowerCase());
    if (target !== undefined || Object.keys(args).length) {
      await pinChat(db, agentId, latest, target, args.workflowRelease ?? args.workflowDevRelease ?? exact?.[1] ?? 'intended', false, args.automationRevision, args.dashboardRevision);
    }
  }
  if (latest.seq && !workflow) {
    // Legacy flags cannot express exclusions. Reject a conflicting flag only.
    if (tool === 'command_finalize' && args.push === true && /\b(?:do not|don't|don’t|never|without|skip)\s+push(?:ing)?\b/i.test(latest.text)) {
      return fail('A restricted release instruction excludes push.');
    }
    request.request = {scope:'job', steps:requestedSteps(command, request.cleanupAfter, request.push)};
    request.instruction = currentInstruction(db, agentId, request.request);
  }
  const run = await requestRelease(db, agentId, request);
  return releaseReport(agentId, await settledRun(db, agentId, run.id) ?? run);
}

// Each project keeps its own lock, grants, checkpoint and durable receipt. A failed
// repository does not prevent an independently authorized one from completing.
async function coordinateProjects(db: Db, agentId: string, args: Record<string, unknown>) {
  const { projects, ...options } = args;
  const base = scopedRequest(options);
  const spec = base.request!;
  const sender = getAgent(db, agentId)!;
  const sequence = currentInstruction(db, agentId, spec);
  const { text } = latestInstruction(db, agentId);
  if (!Array.isArray(projects) || !projects.length || projects.some(n => typeof n !== 'string' || !n.trim()) ||
      new Set(projects.map(n => n.trim().toLowerCase())).size !== projects.length) return fail('Supply distinct project names.');
  const registered = listProjects(db);
  const results = await Promise.all(projects.map(async (name: string) => {
    try {
      const matches = registered.filter(p => p.name.toLowerCase() === name.trim().toLowerCase());
      const project = matches[0];
      if (!project || matches.length !== 1 || !namesProject(text, project.name)) return fail('No unique registered project explicitly named in this message.');
      const local = project.id === sender.projectId;
      const prior = db.prepare('SELECT agent_id,id FROM release_requests WHERE project_id=? AND source=?')
        .get(project.id, 'instruction:' + sequence);
      if (prior && !options.preview) {
        const owner = String(prior.agent_id);
        const run = readCommand(db, owner, String(prior.id));
        if (!run || owner !== agentId && run.plan.request?.coordinator?.agentId !== agentId) return fail('Unrelated receipt.');
        existingInstruction(db, owner, run.id, { ...spec, coordinator: run.plan.request?.coordinator });
        return { project: name, ...releaseReport(owner, await settledRun(db, owner, run.id) ?? run) };
      }
      const candidates = local ? [sender] : jobsForProject(db, project.id)
        .filter(j => j.isolation === 'worktree')
        .map(j => releaseLead(agentsForJob(db, j.id)))
        .filter(a => a !== undefined && (a.status === 'done' || a.status === 'working') && !a.blockMode);
      const eligible: { owner: string; request: ReleaseRequest; plan: CommandRun['plan'] }[] = [];
      const blockers = new Set<string>();
      for (const owner of candidates) {
        if (!owner) continue;
        const request: ReleaseRequest = { ...base, instruction: sequence, request: local ? spec : {
          ...spec, coordinator: { agentId, sequence, project: project.name, ownerSequence: latestInstruction(db, owner.id).seq },
        } };
        try {
          if (!local && spec.steps.includes('deploy') && (workflowRoute(db, owner.id) || savedEnvironment(db, owner.id))) fail('This deployment is bound to its original owner and assignment.');
          const { plan } = await requestRelease(db, owner.id, request, undefined, true);
          if (plan.reason) blockers.add(plan.reason);
          else eligible.push({ owner: owner.id, request, plan });
        } catch (e) {
          if (!(e instanceof BranchError)) throw e;
          blockers.add(e.message);
        }
      }
      const selected = eligible[0];
      if (!selected) return fail([...blockers].join(' ') || 'No authorized lead with an owned worktree.');
      if (eligible.length > 1 && spec.scope === 'job') return fail('Multiple eligible job owners: ' + eligible.map(e => e.plan.source?.name).join(', '));
      if (options.preview) return { project: name, state: 'preview', plan: selected.plan };
      const run = await requestRelease(db, selected.owner, selected.request);
      return { project: name, ...releaseReport(selected.owner, await settledRun(db, selected.owner, run.id) ?? run) };
    } catch (e) {
      return { project: name, state: 'blocked', reason: e instanceof BranchError ? e.message : 'Could not verify this repository or its origin.' };
    }
  }));
  return { projects: results };
}
