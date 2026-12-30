import type { ActionGroup, Agent } from '@conductor/shared';
import { rows, tx, type Db } from '../db/index.js';
import {
  ActionError, actionName, addActionGroup, addActionItem, blockItem, deleteActionGroup, deleteActionItems,
  finishItem, moveActionItem, orderActionItems, projectActions, reopenActionItem, setActionOwner,
  setGroupOwner, updateActionGroup, updateActionItem,
} from './actions.js';
import { savedStacks } from './stack-sync.js';
import { getAgent, listAgents, listJobs } from './store.js';

const key = (s: string) => s.trim().toLowerCase();

function resolveOwner(db: Db, projectId: string, agents: Agent[], raw: unknown): Agent {
  const name = key(actionName(raw, 'an agent or stack name'));
  const jobs = listJobs(db).filter(j => j.projectId === projectId);
  const stacks = new Map(savedStacks().map(s => [s.stackId, s.name]));
  const links = new Map(rows<{ agent_id: string; stack_id: string }>(db.prepare(
    'SELECT agent_id, stack_id FROM stack_members WHERE agent_id IN (SELECT id FROM agents WHERE project_id = ?)',
  ).all(projectId)).map(r => [r.agent_id, r.stack_id]));
  const direct = agents.find(a => key(a.id) === name);
  const candidates = agents.map(a => {
    const job = jobs.find(j => j.id === a.jobId);
    const stack = links.get(a.id);
    const lead = !a.parentId && (a.pipelineRoles?.length || !a.dependsOn.length);
    const names = [a.name, ...(lead ? [job?.name, job?.id, stack, stacks.get(stack ?? '')] : [])];
    return { agent: a, names: names.filter((n): n is string => !!n).map(key) };
  });
  const exact = candidates.filter(c => c.names.includes(name));
  const matches = direct ? [{ agent: direct }] : exact.length ? exact : candidates.filter(c => c.names.some(n => n.startsWith(name + ' (')) || key(c.agent.role) === name);
  if (!matches.length) throw new ActionError('No matching agent or stack lead in this project.', 404);
  if (matches.length > 1) throw new ActionError('Which agent? ' + matches.map(({ agent: a }) => (a.name ?? a.role) + ' (' + a.id + ')').join(', '));
  const agent = matches[0]!.agent;
  if (agent.status === 'stopped') throw new ActionError('This agent was stopped and cannot take work.', 409);
  return agent;
}

function array(value: unknown): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ActionError('Expected a list.');
  return value;
}

export function readyItems(groups: ActionGroup[]) {
  return groups.flatMap(g => g.held ? [] : g.items.filter(i => i.agentId && !i.waitingOn?.length &&
    (i.status === 'assigned' || i.status === 'active')));
}

/** Resolve the entire selection before writing. No notifications escape a failed batch. */
export function manageActions(db: Db, caller: string, args: Record<string, unknown>) {
  const projectId = getAgent(db, caller)?.projectId;
  if (!projectId) throw new ActionError('Unknown agent.', 404);
  const agents = listAgents(db).filter(a => a.projectId === projectId);
  const owner = (id?: string) => {
    const a = agents.find(a => a.id === id);
    return a ? { id: a.id, name: a.name ?? a.role } : null;
  };
  const op = args.operation;
  const assigning = op === 'assign' || op === 'reassign';
  const target = assigning ? resolveOwner(db, projectId, agents, args.agent) : null;
  return tx(db, () => {
    const before = projectActions(db, projectId);
    const items = before.flatMap(g => g.items);
    const group = (raw: unknown) => {
      const name = actionName(raw, 'a group name');
      const found = before.find(g => key(g.name) === key(name) || g.id === name);
      if (!found) throw new ActionError('No such group in this project: ' + name, 404);
      return found;
    };
    const number = (n: unknown) => {
      if (typeof n !== 'number' || !items.some(i => i.number === n)) throw new ActionError('No such Action in this project: #' + String(n), 404);
      return n;
    };
    const groups = [...new Set(array(args.groups).map(group))];
    const numbers = array(args.numbers).map(number);
    for (const range of array(args.ranges)) {
      const pair = array(range);
      const first = number(pair[0]), last = number(pair[1]);
      if (pair.length !== 2 || first > last) throw new ActionError('Use inclusive [first, last] ranges.');
      for (let n = first; n <= last; n++) numbers.push(number(n));
    }
    if (groups.length && numbers.length && op !== 'order') {
      throw new ActionError('Use numbers and ranges for items, or groups for whole groups.');
    }
    const exclude = new Set(array(args.exclude).map(number));
    const selected = new Set([...numbers, ...groups.flatMap(g => g.items.map(i => i.number))]);
    const skipped: string[] = [];
    for (const n of exclude) if (selected.delete(n)) skipped.push('#' + n + ' excluded');
    const batch = items.filter(i => selected.has(i.number));
    if (op === 'unhold' && exclude.size && groups.some(g => g.held)) {
      throw new ActionError('A held group must be released as a whole. Individual holds will remain in place.');
    }
    if (['assign', 'reassign', 'unassign', 'close', 'block', 'hold'].includes(String(op))) {
      const running = batch.find(i => i.release && ['running', 'queued', 'awaiting_approval'].includes(i.release.state));
      if (running) throw new ActionError('#' + running.number + ' has an unfinished release. Check command_status first.', 409);
    }
    const groupIds = new Set(groups.map(g => g.id));
    const starts = new Map<string, number>();
    const deleted: string[] = [];
    if (!groups.length && !numbers.length && !['list', 'create_group', 'create'].includes(String(op))) {
      throw new ActionError('Select Action numbers, ranges or groups.');
    }
    if (['create_group', 'create'].includes(String(op)) && (numbers.length || groups.length || exclude.size)) {
      throw new ActionError('Use name and, for an Action, destination.');
    }
    if (op === 'create_group') {
      const name = actionName(args.name);
      const existing = before.find(g => key(g.name) === key(name));
      if (existing) skipped.push('Group already exists');
      groupIds.add((existing ?? addActionGroup(db, projectId, name)).id);
    } else if (op === 'create') {
      const dest = group(args.destination);
      const name = actionName(args.name);
      const existing = dest.items.find(i => key(i.name) === key(name));
      if (existing) skipped.push('#' + existing.number + ' already exists');
      selected.add((existing ?? addActionItem(db, dest.id, { name, description: args.description, priority: args.priority, dependencies: args.dependencies })).number);
    } else if (op === 'rename_group' || op === 'order') {
      if (groups.length !== 1 || exclude.size || (op === 'rename_group' && numbers.length)) throw new ActionError('Choose one whole group.');
      if (op === 'rename_group') updateActionGroup(db, groups[0]!.id, { name: actionName(args.name) });
      else orderActionItems(db, groups[0]!.id, numbers.map(n => items.find(i => i.number === n)!.id));
    } else if (op === 'delete') {
      if (groups.length && exclude.size) throw new ActionError('Specify individual numbers to delete a subset and keep the group.');
      deleteActionItems(db, batch.filter(i => !groupIds.has(i.groupId)).map(i => i.id));
      for (const g of groups) deleteActionGroup(db, g.id);
      deleted.push(...groups.map(g => g.name), ...batch.map(i => '#' + i.number));
    } else if (op === 'list') {
      if (!groups.length && !numbers.length) {
        for (const g of before) groupIds.add(g.id);
        for (const i of items) if (!exclude.has(i.number)) selected.add(i.number);
      }
    } else {
      const transfer = assigning || op === 'unassign';
      const holding = op === 'hold' || op === 'unhold';
      const dest = op === 'move' ? group(args.destination) : undefined;
      if (!transfer && !holding && !['edit', 'move', 'block', 'close', 'reopen', 'start', 'resume'].includes(String(op))) {
        throw new ActionError('Unknown Action operation.');
      }
      for (const g of groups) {
        if (transfer) setGroupOwner(db, g.id, target?.id ?? null);
        if (holding && !exclude.size && g.held !== (op === 'hold')) updateActionGroup(db, g.id, { held: op === 'hold' });
      }
      for (const i of batch) {
        const skip = (why: string) => skipped.push('#' + i.number + ' ' + why);
        if (holding && groupIds.has(i.groupId) && !exclude.size) continue;
        if (op === 'reopen') {
          if (i.status === 'closed') reopenActionItem(db, i.id);
          else skip('already open');
        } else if (dest) {
          moveActionItem(db, { ...i, projectId }, dest);
        } else if (i.status === 'closed') skip('already closed');
        else if (transfer) {
          if (i.agentId === target?.id) skip('owner unchanged');
          else setActionOwner(db, i.id, target?.id ?? null);
        } else if (holding) {
          if ((i.status === 'hold') === (op === 'hold')) skip('hold unchanged');
          else updateActionItem(db, i.id, { held: op === 'hold' });
        } else if (op === 'edit') {
          updateActionItem(db, i.id, { name: args.name, description: args.description, priority: args.priority, dependencies: args.dependencies });
        } else if (op === 'block') {
          if (i.status === 'hold') skip('already held');
          else blockItem(db, i.id, args.reason);
        } else if (op === 'close') {
          if (before.find(g => g.id === i.groupId)!.held) skip('group held');
          else finishItem(db, i.id, args.summary);
        } else if (!i.agentId) skip('unassigned');
        else if (!readyItems(before).includes(i)) skip('held or waiting on dependencies');
        else if (starts.has(i.agentId)) skip('queued behind another Action');
        else starts.set(i.agentId, i.number);
      }
    }
    const after = projectActions(db, projectId);
    const saved = after.flatMap(g => g.items.filter(i => selected.has(i.number)).map(i =>
      ({ ...i, owner: owner(i.agentId), group: g.name, groupHeld: g.held })));
    const defaults = after.filter(g => groupIds.has(g.id)).map(g => ({ id: g.id, name: g.name, held: g.held, owner: owner(g.agentId) }));
    // Keep the notification intent across restarts, without changing the UI's Start workflow.
    if (assigning || op === 'create' || op === 'move' || op === 'reopen' || op === 'unhold') {
      for (const item of saved) {
        if (item.agentId && item.status !== 'closed' && item.waitingOn?.length) {
          db.prepare('INSERT OR IGNORE INTO action_wakeups(action_id, agent_id) VALUES (?, ?)').run(item.id, item.agentId);
        }
      }
    }
    const changed = saved.filter(i => {
      const prior = items.find(item => item.id === i.id);
      return !prior || i.updatedAt !== prior.updatedAt || i.status !== prior.status || i.agentId !== prior.agentId ||
        i.groupId !== prior.groupId || i.groupHeld !== before.find(g => g.id === i.groupId)?.held || op === 'order';
    }).map(i => i.number);
    return { before, after, starts, report: { operation: op, groups: defaults, items: saved, changed, deleted, skipped } };
  });
}
