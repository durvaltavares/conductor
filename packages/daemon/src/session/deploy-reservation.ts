/**
 * A project's deployment reservation (Amendment 252), kept in its run's own `agent_commands` result from
 * just before the external deployment starts until it is accounted for. While one is not, no other
 * deployment of the project starts, by any path, across restarts.
 *
 * On a start, a deployment that was cut off is followed while its process still runs, and never run
 * again; once it ends, or if it is gone, it is verified with the approved verification only, and one that
 * can't be verified waits in Needs You for you to verify it or check it and release it. A missing process
 * never proves nothing runs remotely, so it is never taken as settled. It grants and approves nothing, and
 * it never signals a process: liveness is read from /proc.
 */

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commandDeployment, deploymentKey, reservationHolds, type Alert, type CommandRun, type DeploymentConfig, type DeployReservation, type WorkerIdentity } from '@conductor/shared';
import type { Db } from '../db/index.js';
import { eventLog } from '../eventlog.js';
import { readSettings } from '../settings.js';
import { BranchError, checkDisposableWorktree } from '../workspace/branches.js';
import { git } from '../workspace/git.js';
import { projectRepo } from '../workspace/project-repo.js';
import { alertsChanged } from './alerts.js';
import { reserveProjectCommand } from './command-lock.js';
import { outputTail, runTestCommand, TEST_TIMEOUT_MS } from './finish.js';
import { getAgent } from './store.js';

const short = (sha: string) => sha.slice(0, 12);

/** The approved deployment configuration's fingerprint: recovery verifies with that configuration, or not at all. */
export function deployConfigPrint(config: DeploymentConfig): string {
  const scope: (string | number)[] = [config.destination, config.command, config.verify];
  if (config.deployTimeoutMinutes !== undefined) scope.push(config.deployTimeoutMinutes);
  return createHash('sha256').update(JSON.stringify(scope)).digest('hex');
}

/** Fields after a /proc/<pid>/stat line's command name: [0] is its state, [2] its process group, [19] its start. */
function statFields(pid: number): string[] | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  } catch {
    return null;
  }
}

function bootId(): string | null {
  try {
    return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  } catch {
    return null;
  }
}

/** The process as the kernel knows it now: pid, start time and boot. Null once it is gone, or off Linux. */
export function workerIdentity(pid: number): WorkerIdentity | null {
  const fields = statFields(pid);
  const boot = bootId();
  return fields && fields[19] && boot ? { pid, start: fields[19], boot } : null;
}

/**
 * Whether the deployment's worker may still run: the very process (same pid, start and boot), or, once
 * that has gone, a process left in its group. A pid now held by another process is not it.
 */
export function workerAlive(w: WorkerIdentity | undefined): boolean {
  if (!w || bootId() !== w.boot) return false;
  const now = workerIdentity(w.pid);
  if (now) return now.start === w.start;
  try {
    return readdirSync('/proc').some((entry) => /^\d+$/.test(entry) && statFields(Number(entry))?.[2] === String(w.pid));
  } catch {
    return false;
  }
}

interface Held { id: string; agentId: string; projectId: string; run: CommandRun }

function rowOf(db: Db, id: string): Held | null {
  const row = db.prepare('SELECT agent_id, project_id, result FROM agent_commands WHERE id = ?').get(id);
  return row ? { id, agentId: String(row.agent_id), projectId: String(row.project_id), run: JSON.parse(String(row.result)) as CommandRun } : null;
}

function save(db: Db, held: Held): void {
  db.prepare('UPDATE agent_commands SET result = ?, running = ? WHERE id = ?')
    .run(JSON.stringify(held.run), held.run.state === 'running' ? 1 : 0, held.id);
}

/** The run holding `projectId`'s deployments, if any but `except`: one not yet accounted for. */
export function unaccountedDeployment(db: Db, projectId: string, except?: string): Held | null {
  const rows = db.prepare(`SELECT id FROM agent_commands WHERE project_id = ?
    AND json_extract(result, '$.reservation.phase') IN ('deploying', 'verifying', 'uncertain')`).all(projectId);
  for (const row of rows) if (String(row.id) !== except) {
    if (db.prepare('SELECT 1 FROM workflow_requests WHERE receipt = ?').get(row.id!)) continue;
    return rowOf(db, String(row.id));
  }
  return null;
}

/** Why `projectId` can't deploy now, in words, or null. */
export function deploymentHeld(db: Db, projectId: string, except?: string): string | null {
  const held = unaccountedDeployment(db, projectId, except);
  if (!held?.run.reservation) return null;
  const r = held.run.reservation;
  return `This project's deployment of ${short(r.revision)} to ${r.destination} (receipt ${held.id}) is not accounted for. ` +
    (r.phase === 'uncertain' ? 'Verify it, or check it and release it, in Needs You.' : 'It is still running; wait for it to end.');
}

/** What is known of a reservation, and the safe next step (Amendment 252). */
export function reservationWords(id: string, r: DeployReservation, following = false): string {
  const what = `Deployment of ${short(r.revision)} to ${r.destination} (receipt ${id})`;
  if (r.phase === 'settled') {
    return `${what} is accounted for: ${r.settled === 'reviewed' ? 'you checked it and released it' : r.settled === 'verified' ? 'its verification passed' : 'it deployed and verified'}.`;
  }
  if (following) return `${what} is still running after a restart (process ${r.worker?.pid}). Conductor follows it, never runs it again, and verifies it when it ends.`;
  return `${what} has an unknown outcome: it was cut off or failed after it started. Next: verify it now, or check the live service yourself and release it. Nothing deploys in this project until then.`;
}

function tell(db: Db, held: Held, text: string): void {
  const agent = getAgent(db, held.agentId);
  if (agent) eventLog().emit({ agentId: agent.id, projectId: agent.projectId, jobId: agent.jobId }, { kind: 'user_text', synthetic: true, text });
  alertsChanged();
}

/** Needs You's card for each deployment whose outcome is unknown and that nothing is following. */
export function deploymentAlerts(db: Db): Alert[] {
  const rows = db.prepare(`SELECT id FROM agent_commands WHERE json_extract(result, '$.reservation.phase') = 'uncertain'`).all();
  return rows.flatMap((row) => {
    const held = rowOf(db, String(row.id));
    const r = held?.run.reservation;
    if (!held || !r || db.prepare('SELECT 1 FROM workflow_requests WHERE receipt = ?').get(held.id)) return [];
    const agent = getAgent(db, held.agentId);
    return [{
      id: `deploy:${held.id}`, kind: 'deploy_unaccounted', cause: 'deploy_unaccounted', projectId: held.projectId, jobId: agent?.jobId ?? null,
      agentIds: [held.agentId], since: r.since, release: { id: held.id, plan: held.run.plan }, detail: reservationWords(held.id, r),
    } as Alert];
  });
}

/** You checked the live service and release the project's deployments (Amendment 252). */
export function releaseReservation(db: Db, id: string): CommandRun {
  const held = rowOf(db, id);
  if (!held?.run.reservation || !reservationHolds(held.run.reservation)) throw new BranchError(409, 'This deployment is already accounted for.');
  if (held.run.state === 'running') throw new BranchError(409, 'This deployment is still running. Wait for it to end.');
  held.run.reservation = { ...held.run.reservation, phase: 'settled', settled: 'reviewed' };
  held.run.report.push('Released by you after review. The project can deploy again.');
  save(db, held);
  tell(db, held, reservationWords(id, held.run.reservation));
  return held.run;
}

/**
 * Verify an unaccounted deployment with the approved verification only, in a detached checkout at its
 * revision. Passing settles it; failing keeps the project held. A changed configuration is not used.
 */
export async function verifyReservation(db: Db, id: string): Promise<CommandRun> {
  const held = rowOf(db, id);
  const r = held?.run.reservation;
  if (!held || !r || !reservationHolds(r)) throw new BranchError(409, 'This deployment is already accounted for.');
  if (held.run.state === 'running') throw new BranchError(409, 'This deployment is still running. Wait for it to end.');
  if (r.config.startsWith('environment:') && db.prepare('SELECT 1 FROM workflow_requests WHERE receipt = ?').get(id)) {
    const { verifyWorkflow } = await import('./release-requests.js');
    return verifyWorkflow(db, held.agentId, held.run);
  }
  const config = commandDeployment(readSettings()[deploymentKey(held.projectId)]);
  if (!config || deployConfigPrint(config) !== r.config) {
    throw new BranchError(409, 'The deployment configuration changed since this ran, so it can’t be verified with the approved check. Check the live service yourself and release it.');
  }
  const release = reserveProjectCommand(held.projectId, true);
  if (!release) throw new BranchError(409, 'A command is running for this project. Try again when it ends.');
  let line: string;
  try {
    const repo = await projectRepo(db, held.projectId, async () => { throw new BranchError(409, 'Commands keep job records.'); });
    if (!repo) throw new BranchError(404, 'No such project.');
    const checkout = await mkdtemp(join(tmpdir(), 'conductor-verify-'));
    await git(repo.root, ['worktree', 'add', '--detach', '--', checkout, r.revision]);
    const result = await runTestCommand(config.verify, checkout, TEST_TIMEOUT_MS, r.revision);
    try {
      await checkDisposableWorktree(checkout);
      await git(repo.root, ['worktree', 'remove', '--', checkout]);
    } catch {
      // Kept for review, as a deployment's own checkout is when it can't be shown safe to remove.
    }
    if (result.code === 0 && !result.timedOut) {
      held.run.reservation = { ...r, phase: 'settled', settled: 'verified' };
      line = `Verified ${short(r.revision)} on ${r.destination} with the approved check. The project can deploy again.`;
    } else {
      held.run.reservation = { ...r, phase: 'uncertain' };
      const tail = outputTail(result.tail, 20);
      line = `The approved verification of ${short(r.revision)} on ${r.destination} did not pass (${result.timedOut ? 'timeout' : `exit ${result.code ?? 'unknown'}`}).${tail ? ` Its last output:\n${tail}` : ''} The project stays held.`;
    }
  } finally {
    release();
  }
  held.run.report.push(line);
  save(db, held);
  tell(db, held, `${line}\n${reservationWords(id, held.run.reservation!)}`);
  return held.run;
}

/**
 * After a start (Amendment 252): follow each deployment whose process outlived the restart until it ends,
 * then verify it; verify each one that was cut off. Never runs a deployment again.
 */
export function followDeployments(db: Db, isExecuting: (id: string) => boolean, everyMs = 2000): () => void {
  const timers = new Set<ReturnType<typeof setInterval>>();
  const check = async (id: string) => {
    try {
      await verifyReservation(db, id);
    } catch {
      // Left held, with its card in Needs You: the reason is in the report when it ran at all.
    }
  };
  const rows = db.prepare(`SELECT id FROM agent_commands WHERE json_extract(result, '$.reservation.phase') IN ('deploying', 'verifying', 'uncertain')`).all();
  for (const row of rows) {
    const id = String(row.id);
    if (isExecuting(id)) continue;
    const held = rowOf(db, id);
    if (!held?.run.reservation) continue;
    if (held.run.state === 'failed' && db.prepare('SELECT 1 FROM workflow_requests WHERE receipt = ?').get(id)) continue;
    if (held.run.state !== 'running') {
      void check(id);
      continue;
    }
    const timer = setInterval(() => {
      const now = rowOf(db, id);
      if (!now?.run.reservation || workerAlive(now.run.reservation.worker)) return;
      clearInterval(timer);
      timers.delete(timer);
      now.run.state = 'interrupted';
      now.run.current = null;
      now.run.reservation = { ...now.run.reservation, phase: 'uncertain' };
      now.run.report.push('Its process ended after the restart; its exit is unknown. Verifying it with the approved check.');
      save(db, now);
      void check(id);
    }, everyMs);
    timer.unref();
    timers.add(timer);
  }
  return () => { for (const t of timers) clearInterval(t); timers.clear(); };
}
