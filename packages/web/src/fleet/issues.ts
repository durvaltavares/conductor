import { alertIsStatus, type Alert, type PendingRequest } from '@conductor/shared';
import { alertTitle, describeRequest, retryingNow, waitingForModel } from '../shell/describe.js';
import { stalledItem } from '../actions/actions.js';
import type { ProjectCommand } from '../agent/ReleaseDetails.js';
import type { Row, Work } from './dashboardRows.js';

export interface Issue {
  id: string;
  kind: 'Needs You' | 'Blocked' | 'Stalled' | 'Failed' | 'Dependency' | 'Capacity' | 'Automatic' | 'Hold' | 'Quiet';
  agents: Row[];
  reason: string;
  since?: string;
  timeLabel?: string;
  work?: Work;
  request?: string;
  alert?: string;
  command?: ProjectCommand;
  decision?: boolean;
}

export function projectIssues(projectId: string, rows: Row[], work: Work[], requests: PendingRequest[],
  alerts: Alert[], commands: ProjectCommand[], now: number) {
  const issues: Issue[] = [];
  const agents = rows.map(r => r.agent);
  const names = new Map(rows.map(r => [r.agent.id, r.name]));
  const owner = (id?: string) => rows.filter(r => r.agent.id === id);
  const action = (n?: number | null) => work.find(w => w.item.number === n);
  const related = (row: Row) => issues.filter(i => i.agents.includes(row));

  for (const r of requests) {
    const { head, subject } = describeRequest(r);
    const mine = owner(r.agentId);
    issues.push({ id: r.requestId, request: r.requestId, decision: true, kind: 'Needs You', agents: mine,
      work: action(r.actionNumber) ?? mine[0]?.active, reason: head + ' ' + subject, since: r.createdAt });
  }
  for (const a of alerts) {
    const affected = rows.filter(r => a.agentIds.includes(r.agent.id));
    if (a.projectId !== projectId && !(a.projectId === null && affected.length)) continue;
    const decision = !alertIsStatus(a);
    if (!decision && !['action_stalled','reconnecting','connection','turn_manual'].includes(a.kind)) continue;
    const w = action(a.actionNumber);
    if (a.kind === 'action_blocked' && w?.state !== 'blocked') continue;
    if (a.kind === 'action_stalled' && (!w || w.state !== 'active' || !stalledItem(w.item, agents))) continue;
    if (a.kind === 'failed' && affected.every(r => r.status !== 'failed')) continue;
    if (requests.some(r => a.agentIds.includes(r.agentId) &&
      ((a.turnId && a.turnId === r.turnId) || (w && r.actionNumber === w.item.number)))) continue;
    const title = alertTitle(a, agents, names);
    const kind = a.kind === 'action_blocked' ? 'Blocked' : a.kind === 'action_stalled' ? 'Stalled'
      : a.kind === 'failed' ? 'Failed' : decision ? 'Needs You' : 'Automatic';
    const reason = a.detail || (a.kind === 'connection' ? title.head : title.subject || title.head || a.cause);
    const linked = w ?? (affected.length === 1 ? affected[0]?.active : undefined);
    if (issues.some(i => i.alert && i.kind === kind && i.work === linked && i.reason === reason && i.agents[0] === affected[0])) continue;
    issues.push({ id: a.id, alert: a.id, agents: affected, kind, reason, since: a.since, decision,
      work: linked,
      command: commands.find(c => c.id === a.release?.id) });
  }
  for (const c of commands) {
    if (issues.some(i => i.command === c)) continue;
    const kind = c.state === 'queued' ? 'Automatic' : ['failed','interrupted'].includes(c.state) ? 'Failed' : null;
    if (kind) issues.push({ id: c.id, agents: owner(c.agentId), kind, command: c,
      work: action(c.actionNumber), reason: c.stage || c.output || 'Command ' + c.state,
      since: c.createdAt ? new Date(c.createdAt).toISOString() : undefined, timeLabel: 'requested' });
  }
  for (const w of work) {
    if (issues.some(i => i.work === w && (i.request || i.kind === 'Blocked' || i.kind === 'Stalled'))) continue;
    const kind = w.state === 'blocked' ? 'Blocked' : w.state === 'held' ? 'Hold'
      : w.state === 'waiting' ? 'Dependency' : stalledItem(w.item, agents) ? 'Stalled' : null;
    if (!kind) continue;
    const reason = w.item.blockedReason || (kind === 'Stalled' ? 'Turn ended with this Action still active'
      : kind === 'Dependency' ? 'Waiting for' : w.group.held ? w.group.name + ' is on hold' : 'Action on hold');
    issues.push({ id: w.item.id, kind, agents: owner(w.item.agentId), work: w, reason,
      since: w.item.updatedAt, timeLabel: 'updated' });
  }
  for (const r of rows) {
    const existing = related(r);
    const { agent, events, lastAt } = r;
    const waiting = waitingForModel(events) || retryingNow(events);
    if (r.failure && !r.tool && !r.command && r.status === 'working' && !existing.some(i => i.kind === 'Failed')) {
      issues.push({ id: 'failure-' + agent.id, kind: 'Failed', agents: [r], work: r.active, ...r.failure, timeLabel: 'failed' });
      continue;
    }
    const kind = r.idle || r.command || existing.some(i => i.request || i.alert) ? null
      : r.status === 'failed' ? 'Failed'
      : r.status === 'queued' ? (r.step.startsWith('reconnecting') ? 'Automatic' : r.step.startsWith('waiting on') ? 'Dependency' : 'Capacity')
      : r.status === 'paused' ? (agent.resumeAt || waiting ? 'Automatic' : 'Hold')
      : r.status !== 'working' ? null : waiting ? 'Automatic'
      : !r.tool && lastAt && now - Date.parse(lastAt) >= 300000 ? 'Quiet' : null;
    if (kind) issues.push({ id: agent.id, kind, agents: [r], work: r.active,
      reason: kind === 'Quiet' ? 'No recent activity' : r.step, since: lastAt ?? undefined, timeLabel: 'last event' });
  }
  const priority = (i: Issue) => i.decision ? 0 : ['Failed','Stalled','Blocked'].includes(i.kind) ? 1 : 2;
  return issues.sort((a, b) => priority(a) - priority(b));
}
