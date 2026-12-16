import { actionAgentIdle } from '@conductor/shared';
/**
 * Actions (Amendment 224): what the screen and the navigator read. Pure, so
 * actions/verify.ts checks it; the calls are in actions/endpoints.ts.
 *
 * A group's status is the daemon's (`actionGroupStatus`, shared): Hold when you held it, Done when all
 * its items are closed, Active while its agent works on one, New otherwise. Groups come sorted by
 * name; items in their order, which is the order an agent works them in, and which you drag to change.
 */

import type { ActionGroup, ActionGroupStatus, ActionItem, ActionStatus, Agent, Job, Project } from '@conductor/shared';
import { agentLabelsOf } from '../agent/tabs.js';
import { actionEditable } from '@conductor/shared';
import { moveBefore } from '../fleet/order.js';

export const FILTER_STATUS_LABELS: Record<ActionItem['status'], string> = {
  new: 'Unassigned',
  assigned: 'Assigned',
  active: 'Active',
  hold: 'On hold',
  closed: 'Completed',
};

export function filterItems(items: ActionItem[], status: ActionStatus | null): ActionItem[] {
  return status === null ? items : items.filter((item) => item.status === status);
}

export const ITEM_STATUS: Record<ActionStatus, string> = {
  new: 'New',
  assigned: 'Assigned',
  active: 'Active',
  hold: 'Hold',
  closed: 'Closed',
};

export const GROUP_STATUS: Record<ActionGroupStatus, string> = {
  new: 'New',
  active: 'Active',
  hold: 'Hold',
  done: 'Done',
};

export const PRIORITIES = [1, 2, 3, 4, 5] as const;

const byName = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

/** A project's groups, sorted by name, as the daemon sends them; sorted again so a stale list reads the same. */
export function groupsOf(project: Pick<Project, 'actions'> | undefined): ActionGroup[] {
  return [...(project?.actions ?? [])].sort((a, b) => byName.compare(a.name, b.name));
}

/** "3/7 closed", or "empty". */
export function progress(group: Pick<ActionGroup, 'items'>): string {
  const total = group.items.length;
  if (total === 0) return 'empty';
  return `${group.items.filter((i) => i.status === 'closed').length}/${total} closed`;
}

/** Whether the name, description and priority can still change. */
export function canEdit(item: Pick<ActionItem, 'status'>): boolean {
  return actionEditable(item.status);
}

/** What Hold does to an item now: put it on, take it off, or nothing (a closed one is reopened instead). */
export function holdMove(item: Pick<ActionItem, 'status'>): 'hold' | 'unhold' | null {
  if (item.status === 'closed') return null;
  return item.status === 'hold' ? 'unhold' : 'hold';
}

/** The agents a group or item can be given to: the project's, not stopped, and never a helper, which its orchestrator directs. */
export function assignable(agents: readonly Agent[], projectId: string): Agent[] {
  return agents.filter((a) => a.projectId === projectId && a.status !== 'stopped' && !a.parentId);
}

/**
 * A project's agents as the Actions screen names them: exactly as the navigator and the Agent tabs do
 * (`agentTabs`, with the navigator's job order, newest first), so the name you gave one, else its role,
 * numbered when the project has more than one, `developer 2`.
 */
export function agentLabelMap(
  agents: readonly (Pick<Agent, 'id' | 'projectId' | 'jobId' | 'role' | 'status'> & Partial<Pick<Agent, 'name'>>)[],
  projectId: string,
  jobs: readonly Pick<Job, 'id' | 'createdAt'>[],
): Map<string, string> {
  return agentLabelsOf(agents, projectId, jobs);
}

/** An Active item whose agent ended its turn (Amendment 230): it stopped mid-way, and nothing will wake it. */
export function stalledItem(item: Pick<ActionItem, 'status' | 'agentId'>, agents: readonly Pick<Agent, 'id' | 'status'>[]): boolean {
  const owner = agents.find((a) => a.id === item.agentId);
  return item.status === 'active' && !!owner && actionAgentIdle(owner.status);
}

/** An explicit block keeps the reason the agent recorded. */
export function blockedWhy(item: Pick<ActionItem, 'status' | 'agentId' | 'blockedReason'>, _agents: readonly Pick<Agent, 'id' | 'status'>[]): string | null {
  return item.status === 'hold' ? item.blockedReason ?? null : null;
}

export function groupBlocked(group: Pick<ActionGroup, 'items'>, agents: readonly Pick<Agent, 'id' | 'status'>[]): boolean {
  return group.items.some((i) => blockedWhy(i, agents) !== null);
}

/** An agent as the rows show it: its label, or that it was removed. Null for none. */
export function agentName(labels: ReadonlyMap<string, string>, id: string | undefined): string | null {
  if (!id) return null;
  return labels.get(id) ?? 'a removed agent';
}

/** The group's item ids with `dragged` moved before `target` (null: to the end). Null when nothing moves. */
export function dropOrder(items: readonly Pick<ActionItem, 'id'>[], dragged: string, target: string | null): string[] | null {
  if (dragged === target || !items.some((i) => i.id === dragged)) return null;
  const order = moveBefore(items, dragged, target);
  return order.join() === items.map((i) => i.id).join() ? null : order;
}

/** What the screen says of where an assignment went. */
export function toldWords(told: 'sent' | 'when done' | 'not told', detail?: string): string {
  if (told === 'sent') return 'Given, and the agent was told.';
  if (told === 'when done') return 'Given. The agent has not started yet: it is told after its first turn.';
  return `Given, but the agent could not be told${detail ? `: ${detail}` : ''}.`;
}

// ── which projects the screen shows (Action #4) ─────────────────────────────
/*
 * The screen shows the Actions of every project you tick, or All. `'all'` follows the projects as
 * they come and go; a list is the ids you ticked, in any order, shown in the page's project order.
 */

export type ProjectPick = 'all' | readonly string[];

/** The projects to show, in the order the page has them. One that has gone is dropped. */
export function pickedProjects<P extends Pick<Project, 'id'>>(projects: readonly P[], pick: ProjectPick): P[] {
  return pick === 'all' ? [...projects] : projects.filter((p) => pick.includes(p.id));
}

/** Tick or untick one project. Unticking one from All leaves the rest; ticking the last one back is All. */
export function togglePick(pick: ProjectPick, id: string, allIds: readonly string[]): ProjectPick {
  const now = pick === 'all' ? [...allIds] : pick.filter((x) => allIds.includes(x));
  const next = now.includes(id) ? now.filter((x) => x !== id) : [...now, id];
  return allIds.length > 0 && allIds.every((x) => next.includes(x)) ? 'all' : next;
}

/** Arriving on a project (the navigator's link): shown already, nothing changes; else it alone is shown. */
export function pickWith(pick: ProjectPick, id: string | undefined): ProjectPick {
  if (!id || pick === 'all' || pick.includes(id)) return pick;
  return [id];
}

/** What the picker's button says: "All projects", the one project's name, or "3 projects". */
export function pickLabel(projects: readonly Pick<Project, 'id' | 'name'>[], pick: ProjectPick): string {
  if (pick === 'all') return 'All projects';
  const shown = pickedProjects(projects, pick);
  if (shown.length === 0) return 'No projects';
  return shown.length === 1 ? shown[0]!.name : `${shown.length} projects`;
}

/**
 * The project a new group goes to: the one you chose from every project, else the only one shown,
 * else none, and the add waits for you to choose.
 */
export function addTarget(projects: readonly Pick<Project, 'id'>[], shown: readonly Pick<Project, 'id'>[], chosen: string | null): string | null {
  if (chosen && projects.some((p) => p.id === chosen)) return chosen;
  return shown.length === 1 ? shown[0]!.id : null;
}

// ── sorting the items (Amendment 243) ───────────────────────────────────────
/*
 * How the screen lists a group's items: in your order (the default, and the order an agent works them in,
 * which drag changes), or by #, name, status or priority. Only how they are shown: an agent still takes them
 * in your order.
 */

export type ItemSort = 'order' | 'number' | 'name' | 'status' | 'priority';
export const ITEM_SORTS: readonly { id: ItemSort; label: string }[] = [
  { id: 'order', label: 'order' },
  { id: 'number', label: '#' },
  { id: 'name', label: 'name' },
  { id: 'status', label: 'status' },
  { id: 'priority', label: 'priority' },
];
export const ACTIONS_SORT_KEY = 'conductor.actionsSort';

/** A stored sort, or your order for anything else. */
export function itemSort(raw: string | null): ItemSort {
  return ITEM_SORTS.some((s) => s.id === raw) ? (raw as ItemSort) : 'order';
}

/** What is being worked on first, then what is waiting, then what is put aside, then what is done. */
const STATUS_RANK: Record<ActionStatus, number> = { active: 0, assigned: 1, new: 2, hold: 3, closed: 4 };

/** The items in that sort. Ties go by #, so a sort is the same every time. */
export function sortItems<I extends Pick<ActionItem, 'number' | 'name' | 'status' | 'priority'>>(items: readonly I[], sort: ItemSort): I[] {
  if (sort === 'order') return [...items];
  const by: Record<Exclude<ItemSort, 'order'>, (a: I, b: I) => number> = {
    number: (a, b) => a.number - b.number,
    name: (a, b) => byName.compare(a.name, b.name) || a.number - b.number,
    status: (a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || a.number - b.number,
    priority: (a, b) => a.priority - b.priority || a.number - b.number,
  };
  return [...items].sort(by[sort]);
}
