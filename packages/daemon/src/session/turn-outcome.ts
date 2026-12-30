import type { Alert } from '@conductor/shared';
import { row, rows, type Db } from '../db/index.js';

export const TURN_OUTCOME_INSTRUCTIONS =
  'Use actions_manage for the user’s project Action and group instructions, including assignment to agents and stack leads. ' +
  'Access alone never directs delegation. Respect exclusions, resolve names, check saved state before retrying, and report owners, queued versus started work and skips. ' +
  'Before ending a turn, call conductor turn_outcome. Use complete when you need nothing from the user, with a short detail ' +
  'only for a completed deliverable or milestone. Optional offers belong in your reply. For a required decision, ' +
  'prefer the native question tool, or report waiting_for_answer with the exact question and any choices. For approval, ' +
  'issue the actual tool call through the normal approval flow. For a manual step, report waiting_for_user_action with ' +
  'the exact step and where to do it. Include action_number when working on an Action.';

export interface TurnOutcomeRow {
  id: string;
  agent_id: string;
  action_number: number | null;
  state: 'complete' | 'manual' | 'recovering' | 'unresolved';
  detail: string;
  created_at: string;
  confirmed_at: string | null;
  confirmation_error: string | null;
}

export function turnOutcome(db: Db, id: string): TurnOutcomeRow | undefined {
  return row<TurnOutcomeRow>(db.prepare('SELECT * FROM turn_outcomes WHERE id = ?').get(id));
}

export function saveTurnOutcome(
  db: Db, id: string, agentId: string, actionNumber: number | undefined, state: TurnOutcomeRow['state'], detail: string,
): void {
  db.prepare(`INSERT INTO turn_outcomes (id, agent_id, action_number, state, detail, created_at)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET state = excluded.state,
    detail = excluded.detail, action_number = excluded.action_number`).run(
    id, agentId, actionNumber ?? null, state, detail, new Date().toISOString(),
  );
}

export function clearTurnOutcome(db: Db, id: string): void {
  db.prepare('DELETE FROM turn_outcomes WHERE id = ?').run(id);
}

export function queueManualConfirmation(db: Db, id: string): void {
  db.prepare('UPDATE turn_outcomes SET confirmed_at = ?, confirmation_error = NULL WHERE id = ?')
    .run(new Date().toISOString(), id);
}

export function failManualConfirmation(db: Db, id: string, error: string): void {
  db.prepare('UPDATE turn_outcomes SET confirmed_at = NULL, confirmation_error = ? WHERE id = ?').run(error, id);
}

export function queuedManualConfirmations(db: Db): TurnOutcomeRow[] {
  return rows<TurnOutcomeRow>(db.prepare(`
    SELECT * FROM turn_outcomes WHERE state = 'manual' AND confirmed_at IS NOT NULL
    ORDER BY confirmed_at, id
  `).all());
}

export function turnOutcomeAlerts(db: Db): Alert[] {
  return rows<TurnOutcomeRow & { project_id: string; job_id: string }>(db.prepare(`
    SELECT t.*, a.project_id, a.job_id FROM turn_outcomes t JOIN agents a ON a.id = t.agent_id
    WHERE t.state != 'recovering' AND (t.state != 'complete' OR t.detail != '') AND (t.state != 'manual' OR a.status != 'stopped')
  `).all()).map((t) => ({
    id: t.id,
    turnId: t.id,
    kind: t.state === 'manual' ? 'turn_manual' : t.state === 'complete' ? 'turn_complete' : 'turn_unresolved',
    cause: t.state,
    projectId: t.project_id,
    jobId: t.job_id,
    agentIds: [t.agent_id],
    since: t.created_at,
    detail: t.detail,
    ...(t.confirmed_at ? { confirmationPending: true } : {}),
    ...(t.confirmation_error ? { confirmationError: t.confirmation_error } : {}),
    ...(t.action_number !== null ? { actionNumber: t.action_number } : {}),
  }));
}
