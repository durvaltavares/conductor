import type { ActionGroup, ActionItem, Agent, Event, Job, PendingRequest, Project } from '@conductor/shared';
import type { ProjectCommand } from '../agent/ReleaseDetails.js';
import { actionSequence } from '@conductor/shared';
import { blockedWhy, stalledItem } from '../actions/actions.js';
import { currentAction, firstLine, retryingNow, shownStatus } from '../shell/describe.js';

export function workState(item: ActionItem, group: ActionGroup) {
  if (item.status === 'closed') return 'closed';
  if (blockedWhy(item, [])) return 'blocked';
  if (group.held || item.status === 'hold') return 'held';
  if (item.waitingOn?.length) return 'waiting';
  if (item.status === 'assigned') return 'queued';
  return item.status;
}

export function projectWork(project: Project) {
  // Keep the daemon's group order, even when browser and server locales differ.
  // projectActions supplies position order and unmet cross-group prerequisites.
  return (project.actions ?? []).flatMap(group =>
    group.items.map(item => ({ item, group, status: item.status, state: workState(item, group) })));
}
export type Work = ReturnType<typeof projectWork>[number];

export function activity(events: readonly Event[]) {
  let instruction = '';
  let activeStep = '';
  let latestTool = '';
  let failure: { reason: string; since: string } | undefined;
  const running = new Map<string, string>();
  for (const { payload: p, ts } of events) {
    if (p.kind === 'user_text' && !p.synthetic) {
      instruction = p.text;
      failure = undefined;
      latestTool = '';
    }
    if (p.kind === 'status' && p.status !== 'working' && p.status !== 'blocked') {
      failure = undefined;
      activeStep = '';
      running.clear();
      latestTool = '';
    }
    if (p.kind === 'todo') activeStep = p.items.find(i => i.state === 'active')?.text ?? '';
    if (p.kind === 'tool_start') {
      running.set(p.toolUseId, p.label);
      latestTool = p.label;
    }
    if (p.kind === 'tool_end') {
      const label = running.get(p.toolUseId);
      failure = p.ok ? undefined : { reason: [label, p.summary].filter(Boolean).join(' · ') || 'Tool failed', since: ts };
      running.delete(p.toolUseId);
      latestTool = (p.ok ? 'Finished · ' : 'Failed · ') + p.summary;
    }
    if (p.kind === 'text') latestTool = '';
  }
  return { instruction, activeStep, failure, tool: [...running.values()].at(-1), latestTool };
}

export function dashboardRow(agent: Agent, job: Job | undefined, events: readonly Event[], work: Work[],
  pending: PendingRequest[], commands: ProjectCommand[], names: ReadonlyMap<string, string>, agents: Agent[], now: number) {
  const owned = work.filter(w => w.item.agentId === agent.id);
  const { active, ready } = actionSequence(owned, w => w.group.held, w => !!w.item.waitingOn?.length);
  const last = owned.filter(w => w.state === 'closed').sort((a,b) => b.item.updatedAt.localeCompare(a.item.updatedAt))[0];
  const status = shownStatus(agent, pending);
  const { instruction, activeStep, failure, tool, latestTool } = activity(events);
  const ask = instruction || job?.prompt || '';
  const idle = status === 'queued' && job?.prompt === '' && !agent.sdkSessionId && !active;
  const ended = status === 'done' || status === 'failed' || status === 'stopped';
  const command = commands.find(c => c.agentId === agent.id && c.state === 'running');
  const dependencies = agent.dependsOn
    .filter(id => !agents.some(a => a.id === id && a.status === 'done' && !a.handoffHeld))
    .map(id => names.get(id) ?? id);
  const described = currentAction(agent, events, pending, dependencies, now);
  const request = pending.find(r => r.agentId === agent.id);
  const stalled = active && stalledItem(active.item, agents);
  const line = [described.head, described.subject].filter(Boolean).join(' ');
  const step = command ? command.stage || 'Command running'
    : idle ? 'Waiting for instructions'
    : status === 'stopped' ? 'Stopped'
    : status === 'done' && !agent.handoffHeld ? 'No running step'
    : status === 'working' && !retryingNow(events) ? tool || activeStep || latestTool || firstLine(line)
    : line;
  const lastAt = events.at(-1)?.ts ?? agent.endedAt ?? agent.startedAt;
  return { agent, job, name: names.get(agent.id) ?? agent.name ?? agent.role, status, idle, ended,
    request, stalled, active, queued: ready, last, owned, events, ask, command, step, lastAt, tool, failure };
}
export type Row = ReturnType<typeof dashboardRow>;
