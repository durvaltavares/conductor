/**
 * A project's Actions (Amendment 224): named groups of things to do, each worked in order by the
 * one agent it is given to. Row shapes in, wire types out, as store.ts.
 *
 *   You     add, rename, reorder, hold, delete and assign; edit an item's name, description and
 *           priority while it is new or assigned; reopen a closed one.
 *   Agent   `action_next` makes its next item active; `action_close` closes it (routes/helpers.ts).
 *
 * A group's status is never stored: `actionGroupStatus` reads it from `held` and its items. One agent
 * per group; a single item may be given to another agent, and the group's agent then passes it by.
 *
 * Refusals are `ActionError`s carrying the HTTP status the route answers with, so the rules live here
 * once, for the routes and the agent's tools alike.
 */

import { randomUUID } from 'node:crypto';
import {
  ACTION_DESCRIPTION_MAX,
  ACTION_NAME_MAX,
  actionAgentIdle,
  actionDeleteRefusal,
  actionEditable,
  actionGroupDeleteRefusal,
  actionGroupStatus,
  actionMoveRefusal,
  type ActionDependencies,
  type ActionGroup,
  type ActionItem,
  type ActionStatus,
  type AgentStatus,
} from '@conductor/shared';
import { row, rows, type Db } from '../db/index.js';

export const ACTION_DECISION_INSTRUCTIONS =
  'If you need a user decision to finish an Action, put the exact question in Needs You before ending your turn. ' +
  'Include the choices and their consequences when known. Use your engine’s structured question tool to wait for an answer and continue. ' +
  'If you are setting the Action aside, or the structured tool is unavailable, use action_blocked(number, reason) with the question as the reason. ' +
  'Use one of these paths for each decision. A question in chat alone will not reach Needs You.';

export class ActionError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 = 400) {
    super(message);
  }
}

const nowIso = (): string => new Date().toISOString();
const newId = (prefix: string): string => `${prefix}_${randomUUID().slice(0, 12)}`;

interface GroupRow {
  id: string;
  project_id: string;
  name: string;
  held: number;
  agent_id: string | null;
  created_at: string;
  updated_at: string;
}

interface ItemRow {
  id: string;
  group_id: string;
  project_id: string;
  number: number;
  name: string;
  description: string;
  priority: number;
  status: ActionStatus;
  held_from: ActionStatus | null;
  position: number;
  agent_id: string | null;
  close_summary: string | null;
  /** 420_action_blocked.sql: undefined on a database from before it. */
  blocked_reason?: string | null;
  dependencies?: string | null;
  created_at: string;
  updated_at: string;
}

/** An agent that is still there. A removed one's assignment reads as none. */
function agentThere(db: Db, id: string | null): id is string {
  return id !== null && row<{ id: string }>(db.prepare('SELECT id FROM agents WHERE id = ?').get(id)) !== undefined;
}

function dependencyNumbers(item: ItemRow, project: ItemRow[]): number[] {
  if (!item.dependencies) return [];
  const waits = JSON.parse(item.dependencies) as ActionDependencies;
  return waits === 'group' ? project.filter((i) => i.group_id === item.group_id && i.id !== item.id).map((i) => i.number) : waits;
}

function waitingOn(item: ItemRow, project: ItemRow[]): number[] {
  if (!item.dependencies) return [];
  const closed = new Set(project.filter((i) => i.status === 'closed').map((i) => i.number));
  return dependencyNumbers(item, project).filter((n) => !closed.has(n));
}

function projectItems(db: Db, projectId: string): ItemRow[] {
  return rows<ItemRow>(db.prepare('SELECT * FROM action_items WHERE project_id = ? ORDER BY number').all(projectId));
}

function dependenciesOf(item: ItemRow, project: ItemRow[], raw: unknown): string | null {
  if (raw !== 'group' && (!Array.isArray(raw) || raw.some((n) => !Number.isSafeInteger(n)))) {
    throw new ActionError('Dependencies must be Action numbers or every other item in the group.');
  }
  const dependencies = raw === 'group' ? raw : [...new Set(raw as number[])];
  if (dependencies !== 'group' && dependencies.some((n) => !project.some((i) => i.number === n))) {
    throw new ActionError('Each dependency must be an Action in this project.');
  }
  if (dependencies.length === 0) return null;
  const saved = JSON.stringify(dependencies);
  assertAcyclic(project.map((i) => i.id === item.id ? { ...i, dependencies: saved } : i));
  return saved;
}

function assertAcyclic(graph: ItemRow[]): void {
  const edges = new Map(graph.map((i) => [i.number, dependencyNumbers(i, graph)]));
  const visiting = new Set<number>();
  const visited = new Set<number>();
  const visit = (number: number): void => {
    if (visiting.has(number)) throw new ActionError('Action dependencies form a cycle.');
    if (visited.has(number)) return;
    visiting.add(number);
    for (const dep of edges.get(number) ?? []) visit(dep);
    visiting.delete(number);
    visited.add(number);
  };
  for (const number of edges.keys()) visit(number);
}

const releaseTable = new WeakSet<Db>();
function releaseReceipt(db: Db, id: string): ActionItem['release'] {
  if (!releaseTable.has(db)) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'release_requests'").get()) return;
    releaseTable.add(db);
  }
  const release = db.prepare('SELECT id, agent_id AS agentId, state FROM release_requests WHERE action_id = ? ORDER BY rowid DESC LIMIT 1').get(id);
  return release as ActionItem['release'];
}

const toItem = (db: Db, r: ItemRow, project?: ItemRow[]): ActionItem => ({
  id: r.id,
  groupId: r.group_id,
  number: r.number,
  name: r.name,
  description: r.description,
  priority: r.priority,
  status: r.status,
  ...(agentThere(db, r.agent_id) ? { agentId: r.agent_id } : {}),
  ...(r.close_summary ? { closeSummary: r.close_summary } : {}),
  release: releaseReceipt(db, r.id),
  ...(r.blocked_reason ? { blockedReason: r.blocked_reason } : {}),
  ...(r.dependencies ? {
    dependencies: JSON.parse(r.dependencies) as ActionDependencies,
    waitingOn: waitingOn(r, project ?? projectItems(db, r.project_id)),
  } : {}),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

function itemRows(db: Db, groupId: string): ItemRow[] {
  return rows<ItemRow>(db.prepare('SELECT * FROM action_items WHERE group_id = ? ORDER BY position, rowid').all(groupId));
}

function toGroup(db: Db, r: GroupRow): ActionGroup {
  const group = itemRows(db, r.id);
  const project = group.some((i) => i.dependencies) ? projectItems(db, r.project_id) : undefined;
  const items = group.map((i) => toItem(db, i, project));
  return {
    id: r.id,
    projectId: r.project_id,
    name: r.name,
    status: actionGroupStatus(r.held === 1, items),
    held: r.held === 1,
    ...(agentThere(db, r.agent_id) ? { agentId: r.agent_id } : {}),
    items,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

const byName = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

/** Databases known to have the tables: once there, they stay. */
const migrated = new WeakSet<Db>();

/** Whether 400_actions has run on this database. One from before it (a migration's own check reads one) has no Actions. */
function hasActions(db: Db): boolean {
  if (migrated.has(db)) return true;
  const there = row(db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'action_groups'").get()) !== undefined;
  if (there) migrated.add(db);
  return there;
}

/** A project's groups, sorted by name, each with its items in order. */
export function projectActions(db: Db, projectId: string): ActionGroup[] {
  if (!hasActions(db)) return [];
  return rows<GroupRow>(db.prepare('SELECT * FROM action_groups WHERE project_id = ?').all(projectId))
    .map((r) => toGroup(db, r))
    .sort((a, b) => byName.compare(a.name, b.name));
}

function groupRow(db: Db, id: string): GroupRow | undefined {
  return row<GroupRow>(db.prepare('SELECT * FROM action_groups WHERE id = ?').get(id));
}

function itemRow(db: Db, id: string): ItemRow | undefined {
  return row<ItemRow>(db.prepare('SELECT * FROM action_items WHERE id = ?').get(id));
}

export function getActionGroup(db: Db, id: string): ActionGroup | undefined {
  const r = groupRow(db, id);
  return r ? toGroup(db, r) : undefined;
}

/** An item with the project it is in, which the routes check against the path. */
export function getActionItem(db: Db, id: string): (ActionItem & { projectId: string }) | undefined {
  const r = itemRow(db, id);
  return r ? { ...toItem(db, r), projectId: r.project_id } : undefined;
}

// ── what you send ───────────────────────────────────────────────────────────

/** A name: trimmed, on one line, 1 to ACTION_NAME_MAX characters. */
export function actionName(raw: unknown, what = 'a name'): string {
  const name = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
  if (!name) throw new ActionError(`${what} is needed`);
  if (name.length > ACTION_NAME_MAX) throw new ActionError(`${what} is at most ${ACTION_NAME_MAX} characters`);
  return name;
}

export function actionDescription(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') throw new ActionError('a description is text');
  const text = raw.trim();
  if (text.length > ACTION_DESCRIPTION_MAX) throw new ActionError(`a description is at most ${ACTION_DESCRIPTION_MAX} characters`);
  return text;
}

export function actionPriority(raw: unknown): number {
  if (raw === undefined || raw === null) return 3;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 5) throw new ActionError('a priority is 1 (highest) to 5 (lowest)');
  return raw;
}

// ── groups ──────────────────────────────────────────────────────────────────

function nameTaken(db: Db, projectId: string, name: string, except?: string): boolean {
  return rows<{ id: string; name: string }>(db.prepare('SELECT id, name FROM action_groups WHERE project_id = ?').all(projectId))
    .some((g) => g.id !== except && byName.compare(g.name, name) === 0);
}

export function addActionGroup(db: Db, projectId: string, rawName: unknown): ActionGroup {
  const name = actionName(rawName, 'a group name');
  if (nameTaken(db, projectId, name)) throw new ActionError(`there is already a group called ${name}`, 409);
  const at = nowIso();
  const id = newId('agrp');
  db.prepare('INSERT INTO action_groups (id, project_id, name, held, agent_id, created_at, updated_at) VALUES (?, ?, ?, 0, NULL, ?, ?)')
    .run(id, projectId, name, at, at);
  return getActionGroup(db, id)!;
}

/** Rename it, or hold it and take it off Hold. */
export function updateActionGroup(db: Db, id: string, patch: { name?: unknown; held?: unknown }): ActionGroup {
  const g = groupRow(db, id);
  if (!g) throw new ActionError('no such group', 404);
  if (patch.name === undefined && patch.held === undefined) throw new ActionError('nothing to change: send name or held');
  if (patch.held !== undefined && typeof patch.held !== 'boolean') throw new ActionError('held is true or false');
  const at = nowIso();
  if (patch.name !== undefined) {
    const name = actionName(patch.name, 'a group name');
    if (nameTaken(db, g.project_id, name, id)) throw new ActionError(`there is already a group called ${name}`, 409);
    db.prepare('UPDATE action_groups SET name = ?, updated_at = ? WHERE id = ?').run(name, at, id);
  }
  if (patch.held !== undefined) db.prepare('UPDATE action_groups SET held = ?, updated_at = ? WHERE id = ?').run(patch.held ? 1 : 0, at, id);
  return getActionGroup(db, id)!;
}

/** Delete a group and its items together, once none of them is assigned or active. */
export function deleteActionGroup(db: Db, id: string): { name: string; items: number } {
  const g = getActionGroup(db, id);
  if (!g) throw new ActionError('no such group', 404);
  const refusal = actionGroupDeleteRefusal(g);
  if (refusal) throw new ActionError(refusal, 409);
  db.prepare('DELETE FROM action_groups WHERE id = ?').run(id);
  return { name: g.name, items: g.items.length };
}

// ── items ───────────────────────────────────────────────────────────────────

function nextNumber(db: Db, projectId: string): number {
  const was = row<{ last: number }>(db.prepare('SELECT last FROM action_numbers WHERE project_id = ?').get(projectId))?.last ?? 0;
  const next = was + 1;
  db.prepare('INSERT INTO action_numbers (project_id, last) VALUES (?, ?) ON CONFLICT(project_id) DO UPDATE SET last = excluded.last')
    .run(projectId, next);
  return next;
}

function nextPosition(db: Db, groupId: string): number {
  return (row<{ p: number | null }>(db.prepare('SELECT MAX(position) AS p FROM action_items WHERE group_id = ?').get(groupId))?.p ?? 0) + 1;
}

/** At the end of its group. Given to the group's agent at once, when the group has one. */
export function addActionItem(db: Db, groupId: string, body: { name?: unknown; description?: unknown; priority?: unknown; dependencies?: unknown }): ActionItem {
  const g = groupRow(db, groupId);
  if (!g) throw new ActionError('no such group', 404);
  const name = actionName(body.name);
  const description = actionDescription(body.description);
  const priority = actionPriority(body.priority);
  const at = nowIso();
  const id = newId('act');
  const position = nextPosition(db, groupId);
  const agent = agentThere(db, g.agent_id) ? g.agent_id : null;
  db.exec('SAVEPOINT add_action');
  try {
    db.prepare(
      `INSERT INTO action_items (id, group_id, project_id, number, name, description, priority, status, held_from, position, agent_id, close_summary, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, ?, ?)`,
    ).run(id, groupId, g.project_id, nextNumber(db, g.project_id), name, description, priority, agent ? 'assigned' : 'new', position, agent, at, at);
    const created = itemRow(db, id)!;
    const project = projectItems(db, g.project_id);
    const dependencies = dependenciesOf(created, project, body.dependencies ?? []);
    if (dependencies) db.prepare('UPDATE action_items SET dependencies = ? WHERE id = ?').run(dependencies, id);
    db.exec('RELEASE add_action');
  } catch (err) {
    db.exec('ROLLBACK TO add_action; RELEASE add_action');
    throw err;
  }
  return getActionItem(db, id)!;
}

/**
 * Change what's given. The name, description and priority only while it is new or assigned (409
 * after); `held` puts it on Hold, or takes it off, back to what it was (an active one comes back
 * assigned, for its agent to pick up again). A closed item is reopened, not held.
 */
export function updateActionItem(
  db: Db,
  id: string,
  patch: { name?: unknown; description?: unknown; priority?: unknown; held?: unknown; dependencies?: unknown },
): { item: ActionItem; stopped: string | null } {
  const r = itemRow(db, id);
  if (!r) throw new ActionError('no such action', 404);
  const editing = patch.name !== undefined || patch.description !== undefined || patch.priority !== undefined || patch.dependencies !== undefined;
  if (!editing && patch.held === undefined) throw new ActionError('nothing to change: send name, description, priority, dependencies or held');
  if (patch.held !== undefined && typeof patch.held !== 'boolean') throw new ActionError('held is true or false');
  if (editing && !actionEditable(r.status)) {
    throw new ActionError(`#${r.number} is ${r.status}: it can be changed only while it is new or assigned`, 409);
  }
  const name = patch.name !== undefined ? actionName(patch.name) : r.name;
  const description = patch.description !== undefined ? actionDescription(patch.description) : r.description;
  const priority = patch.priority !== undefined ? actionPriority(patch.priority) : r.priority;
  const dependencies = patch.dependencies === undefined ? r.dependencies ?? null : dependenciesOf(r, projectItems(db, r.project_id), patch.dependencies);
  let status = r.status;
  let heldFrom = r.held_from;
  let stopped: string | null = null;
  if (patch.held === true && r.status !== 'hold') {
    if (r.status === 'closed') throw new ActionError(`#${r.number} is closed: reopen it instead`, 409);
    if (r.status === 'active' && agentThere(db, r.agent_id)) stopped = r.agent_id;
    heldFrom = r.status;
    status = 'hold';
  } else if (patch.held === false && r.status === 'hold') {
    status = r.held_from === 'active' ? 'assigned' : (r.held_from ?? 'new');
    if (status === 'assigned' && !agentThere(db, r.agent_id)) status = 'new';
    heldFrom = null;
  }
  db.prepare('UPDATE action_items SET name = ?, description = ?, priority = ?, status = ?, held_from = ?, updated_at = ?, dependencies = ? WHERE id = ?')
    .run(name, description, priority, status, heldFrom, nowIso(), dependencies, id);
  // Off hold, it is no longer blocked (Amendment 231): whatever it needed, you are saying it has it.
  if (r.status === 'hold' && status !== 'hold' && r.blocked_reason) db.prepare('UPDATE action_items SET blocked_reason = NULL WHERE id = ?').run(id);
  return { item: getActionItem(db, id)!, stopped };
}

/** Keep the Action's identity and append it to another group in its project. */
export function moveActionItem(db: Db, item: ActionItem & { projectId: string }, destination: ActionGroup): ActionItem {
  if (destination.projectId !== item.projectId) throw new ActionError('no such group', 404);
  if (item.groupId === destination.id) return item;
  const refusal = actionMoveRefusal(item);
  if (refusal) throw new ActionError(refusal, 409);
  // Group dependencies follow membership. Check both groups' new edges before saving the move.
  assertAcyclic(projectItems(db, item.projectId).map((i) => i.id === item.id ? { ...i, group_id: destination.id } : i));
  const agentId = destination.agentId ?? null;
  const status = item.status === 'new' && agentId ? 'assigned' : item.status;
  const heldFrom = status === 'hold' ? (agentId ? 'assigned' : 'new') : null;
  db.prepare("UPDATE action_items SET group_id = ?, position = ?, status = ?, agent_id = CASE WHEN status = 'closed' THEN agent_id ELSE ? END, held_from = ?, updated_at = ? WHERE id = ?")
    .run(destination.id, nextPosition(db, destination.id), status, agentId, heldFrom, nowIso(), item.id);
  return getActionItem(db, item.id)!;
}

/** Validate the full selection before deleting it in one statement. */
export function deleteActionItems(db: Db, ids: readonly string[]): void {
  for (const id of ids) {
    const r = itemRow(db, id);
    if (!r) throw new ActionError('no such action', 404);
    const refusal = actionDeleteRefusal({
      number: r.number,
      status: r.status,
      ...(agentThere(db, r.agent_id) ? { agentId: r.agent_id } : {}),
    });
    if (refusal) throw new ActionError(refusal, 409);
  }
  db.prepare('DELETE FROM action_items WHERE id IN (SELECT value FROM json_each(?))').run(JSON.stringify(ids));
}

/** The group's items in this order: every one of its items, each once. */
export function orderActionItems(db: Db, groupId: string, itemIds: unknown): ActionGroup {
  if (!groupRow(db, groupId)) throw new ActionError('no such group', 404);
  const have = itemRows(db, groupId).map((i) => i.id);
  if (!Array.isArray(itemIds) || itemIds.length !== have.length || new Set(itemIds).size !== have.length || !itemIds.every((i) => have.includes(i))) {
    throw new ActionError("itemIds is the group's items, every one of them once, in their new order");
  }
  const set = db.prepare('UPDATE action_items SET position = ? WHERE id = ?');
  itemIds.forEach((itemId, i) => set.run(i + 1, itemId));
  return getActionGroup(db, groupId)!;
}

/** Closed back to new: or assigned, when its group has an agent, which then picks it up again. */
export function reopenActionItem(db: Db, id: string): ActionItem {
  const r = itemRow(db, id);
  if (!r) throw new ActionError('no such action', 404);
  if (r.status !== 'closed') throw new ActionError(`#${r.number} is ${r.status}: only a closed one is reopened`, 409);
  const g = groupRow(db, r.group_id)!;
  const agent = agentThere(db, g.agent_id) ? g.agent_id : null;
  if (r.blocked_reason) db.prepare('UPDATE action_items SET blocked_reason = NULL WHERE id = ?').run(id);
  db.prepare("UPDATE action_items SET status = ?, agent_id = ?, close_summary = NULL, held_from = NULL, updated_at = ? WHERE id = ?")
    .run(agent ? 'assigned' : 'new', agent, nowIso(), id);
  return getActionItem(db, id)!;
}

// ── who works on it ─────────────────────────────────────────────────────────

/**
 * Give a group, or one item, to an agent of its project. A group has one agent: giving it to
 * another is refused until it is unassigned. Its new items become assigned; one on Hold keeps
 * its hold and comes off it assigned. An item given alone must be new or assigned.
 */
export function assignActions(db: Db, agentId: string, target: { groupId?: string; itemId?: string }): void {
  const at = nowIso();
  if (target.groupId) {
    const g = groupRow(db, target.groupId);
    if (!g) throw new ActionError('no such group', 404);
    if (agentThere(db, g.agent_id) && g.agent_id !== agentId) {
      throw new ActionError(`${g.name} is already given to another agent: unassign it first`, 409);
    }
    setGroupOwner(db, g.id, agentId);
    db.prepare("UPDATE action_items SET status = 'assigned', agent_id = ?, updated_at = ? WHERE group_id = ? AND status = 'new'").run(agentId, at, g.id);
    db.prepare(
      "UPDATE action_items SET agent_id = ?, held_from = 'assigned', updated_at = ? WHERE group_id = ? AND status = 'hold' AND (held_from IS NULL OR held_from = 'new')",
    ).run(agentId, at, g.id);
    return;
  }
  const r = target.itemId ? itemRow(db, target.itemId) : undefined;
  if (!r) throw new ActionError('no such action', 404);
  const owner = r.agent_id ? row<{ status: AgentStatus }>(db.prepare('SELECT status FROM agents WHERE id = ?').get(r.agent_id)) : undefined;
  const stalled = r.status === 'active' && (!owner || actionAgentIdle(owner.status));
  if (!actionEditable(r.status) && !stalled) throw new ActionError(`#${r.number} is ${r.status}: only a new or assigned one is given to an agent`, 409);
  setActionOwner(db, r.id, agentId);
}

/**
 * Take a group, or one item, back. Its assigned and active items are new again; returns the agents
 * that were working on one, so they can be told to stop.
 */
export function unassignActions(db: Db, target: { groupId?: string; itemId?: string }): string[] {
  const at = nowIso();
  if (target.groupId) {
    const g = groupRow(db, target.groupId);
    if (!g) throw new ActionError('no such group', 404);
    const told = agentThere(db, g.agent_id) ? [g.agent_id] : [];
    setGroupOwner(db, g.id, null);
    if (g.agent_id) {
      db.prepare("UPDATE action_items SET status = 'new', agent_id = NULL, updated_at = ? WHERE group_id = ? AND agent_id = ? AND status IN ('assigned', 'active')")
        .run(at, g.id, g.agent_id);
      db.prepare("UPDATE action_items SET agent_id = NULL, held_from = 'new', updated_at = ? WHERE group_id = ? AND agent_id = ? AND status = 'hold'")
        .run(at, g.id, g.agent_id);
    }
    return told;
  }
  const r = target.itemId ? itemRow(db, target.itemId) : undefined;
  if (!r) throw new ActionError('no such action', 404);
  if (r.status === 'closed') throw new ActionError(`#${r.number} is closed`, 409);
  const told = r.status === 'active' && agentThere(db, r.agent_id) ? [r.agent_id] : [];
  setActionOwner(db, r.id, null);
  return told;
}

/** Transfer work without discarding a hold, its reason, dependencies or completed history. */
export function setActionOwner(db: Db, id: string, owner: string | null): void {
  const status = owner ? 'assigned' : 'new';
  db.prepare(`UPDATE action_items SET agent_id = ?, held_from = CASE WHEN status = 'hold' THEN ? END,
    status = CASE WHEN status = 'hold' THEN 'hold' ELSE ? END, updated_at = ?
    WHERE id = ? AND status != 'closed' AND agent_id IS NOT ?`).run(owner, status, status, nowIso(), id, owner);
}

export function setGroupOwner(db: Db, id: string, owner: string | null): void {
  db.prepare('UPDATE action_groups SET agent_id = ?, updated_at = ? WHERE id = ? AND agent_id IS NOT ?')
    .run(owner, nowIso(), id, owner);
}

// ── what the agent's tools do ───────────────────────────────────────────────

export type NextAction =
  | { kind: 'item'; item: ActionItem; group: string; again: boolean }
  | { kind: 'none'; held: string[]; waiting?: number[] };

/**
 * The agent's next item, made active: the one it already has active, else the first assigned to it,
 * its groups by name and each in its order. A held group is passed by, as is a held item.
 */
export function nextAction(db: Db, agentId: string, number?: number, claim = true): NextAction {
  const mine = rows<ItemRow & { group_name: string; group_held: number }>(
    db.prepare(
      `SELECT i.*, g.name AS group_name, g.held AS group_held FROM action_items i JOIN action_groups g ON g.id = i.group_id
        WHERE i.agent_id = ? AND i.status IN ('active', 'assigned')`,
    ).all(agentId),
  ).sort((a, b) => byName.compare(a.group_name, b.group_name) || a.position - b.position);
  const open = mine.filter((i) => i.group_held === 0);
  const project = open.some((i) => i.dependencies) ? projectItems(db, open[0]!.project_id) : [];
  const available = open.filter((i) => waitingOn(i, project).length === 0);
  const active = available.find((i) => i.status === 'active');
  const ready = available.filter((i) => i.status === 'assigned');
  const pick = number === undefined ? active ?? ready[0] : active ?? ready.find((i) => i.number === number);
  if (number !== undefined && pick?.number !== number) throw new ActionError('That Action is not ready for this agent.', 409);
  if (!pick) return { kind: 'none', held: [...new Set(mine.filter((i) => i.group_held === 1).map((i) => i.group_name))], waiting: [...new Set(open.flatMap((i) => waitingOn(i, project)))] };
  const again = pick.status === 'active';
  if (claim && !again) db.prepare("UPDATE action_items SET status = 'active', updated_at = ? WHERE id = ?").run(nowIso(), pick.id);
  return { kind: 'item', item: toItem(db, claim && !again ? itemRow(db, pick.id)! : pick, project), group: pick.group_name, again };
}

/**
 * Close one of the agent's own items, by its # or id, with what it did. Refused when it is not the
 * agent's, or on Hold, or already closed. Returns what is left of its group.
 */
export function closeAction(db: Db, agentId: string, ref: unknown, summary: unknown): { item: ActionItem; group: string; left: number } {
  const r =
    typeof ref === 'number' || (typeof ref === 'string' && /^#?\d+$/.test(ref.trim()))
      ? row<ItemRow>(
          db.prepare('SELECT i.* FROM action_items i WHERE i.number = ? AND i.project_id = (SELECT project_id FROM agents WHERE id = ?)').get(
            Number(String(ref).replace('#', '')),
            agentId,
          ),
        )
      : typeof ref === 'string'
        ? itemRow(db, ref.trim())
        : undefined;
  if (!r) throw new ActionError(`there is no action ${String(ref)} in your project`, 404);
  if (r.agent_id !== agentId) throw new ActionError(`#${r.number} is not given to you: leave it`, 409);
  return finishItem(db, r.id, summary);
}

export function finishItem(db: Db, id: string, summary: unknown) {
  const r = itemRow(db, id)!;
  if (r.status === 'hold') throw new ActionError(`#${r.number} was put on hold: stop working on it`, 409);
  if (r.status === 'closed') throw new ActionError(`#${r.number} is already closed`, 409);
  if (r.dependencies && waitingOn(r, projectItems(db, r.project_id)).length) throw new ActionError(`#${r.number} is still waiting for its dependencies`, 409);
  const text = typeof summary === 'string' ? summary.trim().slice(0, ACTION_DESCRIPTION_MAX) : '';
  if (!text) throw new ActionError('a summary is needed: what you did, and anything left for the user');
  db.prepare("UPDATE action_items SET status = 'closed', close_summary = ?, held_from = NULL, updated_at = ? WHERE id = ?").run(text, nowIso(), r.id);
  if (r.blocked_reason) db.prepare('UPDATE action_items SET blocked_reason = NULL WHERE id = ?').run(r.id);
  const g = groupRow(db, r.group_id)!;
  const left = itemRows(db, g.id).filter((i) => i.status !== 'closed').length;
  return { item: getActionItem(db, r.id)!, group: g.name, left };
}

// ── what every agent can do (Amendment 225) ─────────────────────────────────
/*
 * Every agent can read its project's Actions, add to them and change them, as you can on the screen,
 * with the same rules: a name, description or priority only while New or Assigned, and deletion
 * only when work is neither active nor assigned. Agents may also manage ownership on the user's instruction.
 */

function projectOf(db: Db, agentId: string): string {
  const r = row<{ project_id: string }>(db.prepare('SELECT project_id FROM agents WHERE id = ?').get(agentId));
  if (!r) throw new ActionError('no such agent', 404);
  return r.project_id;
}

/** One of the agent's project's items, by its #. */
function itemByNumber(db: Db, agentId: string, ref: unknown): ItemRow {
  const n = typeof ref === 'number' ? ref : typeof ref === 'string' && /^#?\d+$/.test(ref.trim()) ? Number(ref.trim().replace('#', '')) : NaN;
  if (!Number.isInteger(n)) throw new ActionError('number is the Action\'s #, like 12');
  const r = row<ItemRow>(db.prepare('SELECT * FROM action_items WHERE project_id = ? AND number = ?').get(projectOf(db, agentId), n));
  if (!r) throw new ActionError(`there is no Action #${n} in your project`, 404);
  return r;
}

/** The agent's project's Actions in words: every group, or one group in full with descriptions and close summaries. */
export function actionsText(db: Db, agentId: string, group: unknown, agentName: (id: string) => string): string {
  const projectId = projectOf(db, agentId);
  const groups = projectActions(db, projectId);
  if (groups.length === 0) return "This project has no Actions yet. Add one with action_add.";
  const who = (id: string | undefined) => (id ? (id === agentId ? 'you' : agentName(id)) : null);
  const line = (i: ActionItem) =>
    `  #${i.number} [${i.waitingOn?.length && i.status !== 'closed' ? `waiting on ${i.waitingOn.map((n) => `#${n}`).join(', ')}` : i.status}] P${i.priority} ${i.name}${who(i.agentId) ? ` (${who(i.agentId)})` : ''}`;
  const head = (g: ActionGroup) => {
    const closed = g.items.filter((i) => i.status === 'closed').length;
    return `${g.name}: ${g.status}, ${closed}/${g.items.length} closed${who(g.agentId) ? `, given to ${who(g.agentId)}` : ''}`;
  };
  if (typeof group === 'string' && group.trim()) {
    const g = groups.find((x) => byName.compare(x.name, group.trim()) === 0);
    if (!g) throw new ActionError(`there is no group called ${group.trim()}: the groups are ${groups.map((x) => x.name).join(', ')}`, 404);
    const items = g.items.map((i) =>
      [line(i), i.description ? `     ${i.description.replace(/\n/g, '\n     ')}` : null, i.closeSummary ? `     closed: ${i.closeSummary}` : null]
        .filter(Boolean)
        .join('\n'),
    );
    return [head(g), ...(items.length > 0 ? items : ['  (no items)'])].join('\n');
  }
  return groups.map((g) => [head(g), ...g.items.map(line)].join('\n')).join('\n\n');
}

/** Add an item to a group of the agent's project, by the group's name; a group not there yet is made. */
export function agentAddAction(db: Db, agentId: string, args: Record<string, unknown>): { item: ActionItem; group: string; made: boolean } {
  const projectId = projectOf(db, agentId);
  const name = actionName(args['group'], 'a group name');
  let g = rows<GroupRow>(db.prepare('SELECT * FROM action_groups WHERE project_id = ?').all(projectId)).find((x) => byName.compare(x.name, name) === 0);
  const made = !g;
  if (!g) g = groupRow(db, addActionGroup(db, projectId, name).id)!;
  const item = addActionItem(db, g.id, { name: args['name'], description: args['description'], priority: args['priority'] });
  return { item, group: g.name, made };
}

/** Change one of the agent's project's items, by its #: its name, description, priority, or Hold. */
export function agentUpdateAction(db: Db, agentId: string, args: Record<string, unknown>): { item: ActionItem; stopped: string | null } {
  const r = itemByNumber(db, agentId, args['number']);
  return updateActionItem(db, r.id, { name: args['name'], description: args['description'], priority: args['priority'], held: args['hold'] });
}

/**
 * `action_blocked` (Amendment 231): one of the agent's own items it cannot finish without the user. It
 * goes on hold, so the agent goes on to its next, keeping what the agent needs as its reason, which the
 * Actions screen and Needs You show as Blocked. Only its own, and only one new, assigned or active.
 */
export function blockAction(db: Db, agentId: string, ref: unknown, reason: unknown): { item: ActionItem; group: string } {
  const r = itemByNumber(db, agentId, ref);
  if (r.agent_id !== agentId) throw new ActionError(`#${r.number} is not given to you: leave it`, 409);
  return blockItem(db, r.id, reason);
}

export function blockItem(db: Db, id: string, reason: unknown) {
  const r = itemRow(db, id)!;
  if (r.status === 'closed') throw new ActionError(`#${r.number} is closed`, 409);
  if (r.status === 'hold') throw new ActionError(`#${r.number} is already on hold: call action_next for your next one`, 409);
  const why = typeof reason === 'string' ? reason.trim().slice(0, ACTION_DESCRIPTION_MAX) : '';
  if (!why) throw new ActionError('a reason is needed: exactly what you need from the user to finish it');
  db.prepare("UPDATE action_items SET status = 'hold', held_from = CASE WHEN agent_id IS NULL THEN 'new' ELSE 'assigned' END, blocked_reason = ?, updated_at = ? WHERE id = ?").run(why, nowIso(), r.id);
  return { item: getActionItem(db, r.id)!, group: groupRow(db, r.group_id)!.name };
}

/**
 * `action_delete` (Amendment 233): items of the agent's project, by their #s, deleted as you would on the
 * screen. Every # is checked before any is deleted, so a missing or protected item deletes nothing.
 */
export function agentDeleteActions(db: Db, agentId: string, refs: unknown): { deleted: { number: number; name: string }[] } {
  const list = Array.isArray(refs) ? refs : refs === undefined || refs === null ? [] : [refs];
  if (list.length === 0) throw new ActionError('numbers is the #s of the Actions to delete, like [3, 7]');
  const rows = list.map((ref) => itemByNumber(db, agentId, ref));
  const unique = [...new Map(rows.map((r) => [r.id, r])).values()];
  deleteActionItems(db, unique.map((r) => r.id));
  return { deleted: unique.map((r) => ({ number: r.number, name: r.name })).sort((a, b) => a.number - b.number) };
}

/** `action_group_delete` (Amendment 233): a group of the agent's project, by name, with its items. */
export function agentDeleteGroup(db: Db, agentId: string, rawName: unknown): ReturnType<typeof deleteActionGroup> {
  const projectId = projectOf(db, agentId);
  const name = actionName(rawName, 'a group name');
  const g = rows<GroupRow>(db.prepare('SELECT * FROM action_groups WHERE project_id = ?').all(projectId)).find((x) => byName.compare(x.name, name) === 0);
  if (!g) throw new ActionError(`there is no group called ${name} in your project`, 404);
  return deleteActionGroup(db, g.id);
}
