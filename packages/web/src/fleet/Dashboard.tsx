import { useMemo } from 'react';
import type { Agent, Job, PendingRequest, Project, ScheduledMessage } from '@conductor/shared';
import { reportHref, useProjectCommands, type ProjectCommand } from '../agent/ReleaseDetails.js';
import { useAgentLabels } from '../agent/label.js';
import { navigate } from '../lib/nav.js';
import { firstLine, tailLines } from '../shell/describe.js';
import { projectIssues, type Issue } from './issues.js';
import { useAlerts, useFeedStatus, useNeedsAlerts, useProjectEvents, useScheduled } from '../lib/store.js';
import { useNow } from '../shell/clock.js';
import { SCREEN, openActions, openAlert, openAgent, openSpawn } from '../shell/nav.js';
import { navTree } from '../shell/navtree.js';
import { Chevron, fmtAge, fmtElapsed, STATUS_WORD } from '../shell/ui.js';
import { dashboardRow, projectWork, type Row, type Work } from './dashboardRows.js';
import { matches, states, useDashboardView } from './dashboardView.js';
import { DashboardLane, WorkLink } from './lane.js';

interface Props {
  project: Project;
  agents: Agent[];
  jobs: Job[];
  pending: PendingRequest[];
  color: string;
  allSwitch: React.ReactNode;
  openTools: () => void;
}

export function Dashboard({ project, agents, jobs, pending, color, allSwitch, openTools }: Props) {
  const scheduled = useScheduled();
  const { view, visit, body, update, toggle, reset } = useDashboardView(project.id);
  const { queues, expanded, details } = view;
  const names = useAgentLabels();
  const events = useProjectEvents(project.id, agents);
  const feed = useFeedStatus();
  const now = useNow(5000);
  const commands = useProjectCommands(project.id, true);
  const work = useMemo(() => projectWork(project), [project]);
  const needs = useNeedsAlerts();
  const ordered = useMemo(() => {
    const byId = new Map(agents.map(a => [a.id, a]));
    const [node] = navTree([project], agents, pending, needs, jobs);
    return node!.jobs.flatMap(job => job.rows.flatMap(r =>
      r.kind === 'agent' ? [byId.get(r.agent.id)!] : r.fold.helpers.map(h => byId.get(h.id)!)));
  }, [project, agents, pending, needs, jobs]);
  const rows = ordered.map(a => dashboardRow(a, jobs.find(j => j.id === a.jobId), events.get(a.id) ?? [],
    work, pending, commands.rows, names, agents, now));
  const issues = projectIssues(project.id, rows, work, pending, useAlerts(), commands.rows, now);
  const shown = rows.filter(r => matches(r, issues, view));
  const byId = new Map(shown.map(r => [r.agent.id, r]));
  // Helpers can sort before their lead in the navigator. Fold them in place, keeping
  // a matching helper visible when its lead is filtered out.
  const visible = (row: Row): boolean => {
    const parent = row.agent.parentId && byId.get(row.agent.parentId);
    return !parent || (expanded.includes(parent.agent.id) && visible(parent));
  };
  const parents = shown.filter(r => shown.some(h => h.agent.parentId === r.agent.id));
  const showAll = parents.every(r => expanded.includes(r.agent.id));
  const filtered = shown.length !== rows.length || view.decisions || view.group || view.query.trim() || view.state !== states[0];
  const visibleIssues = issues.filter(i => (!view.decisions || i.decision) &&
    (!filtered || i.agents.some(a => shown.includes(a))) &&
    (!view.group || !i.work || i.work.group.id === view.group));
  const stateCounts = new Map<string, number>();
  for (const row of rows) {
    const state = row.idle || row.status === 'done' ? 'idle' : STATUS_WORD[row.status];
    stateCounts.set(state, (stateCounts.get(state) ?? 0) + 1);
  }
  const count = (state: string) => work.filter(w => w.state === state).length;
  const renderRow = (row: Row): React.ReactNode => {
    const id = row.agent.id;
    const helpers = shown.filter(r => r.agent.parentId === id);
    const open = expanded.includes(id);
    const parent = row.agent.parentId && byId.get(row.agent.parentId);
    return <section key={id} className={parent ? 'pd-stack is-helper' : 'pd-stack'} data-agent={id}>
      <DashboardLane row={row} now={now} helpers={helpers} open={open} parentName={parent ? parent.name : undefined}
        toggle={() => toggle('expanded', id)} />
      <Queue row={row} work={work} open={queues.includes(id)}
        toggle={() => toggle('queues', id)}
        messages={scheduled.filter(m => m.agentId === id && !m.error)}
        commands={commands.rows.filter(c => c.agentId === id && (c.state === 'queued' || c.state === 'awaiting_approval'))} />
      <div className="pd-details">
        <button className="pd-link" aria-expanded={details.includes(id)}
          onClick={() => toggle('details', id)}>
          <Chevron open={details.includes(id)} /> Details &amp; logs
        </button>
        {details.includes(id) && <Details row={row} helpers={rows.filter(r => r.agent.parentId === id)} now={now}
          commands={commands.rows.filter(c => c.agentId === id)} />}
      </div>
    </section>;
  };

  return <div className="fl-screen">
    <div className="fl-pane pd">
      <div className={`fl-panehead has-proj ${color}`}>
        <span className="ui-crumb is-project"><b>{project.name}</b></span>
        <span role="status" className={feed === 'live' ? 'pd-live' : 'pd-warn'}>
          {feed === 'live' ? '● Live' : feed === 'fixture' ? 'Recording' : `${feed} · data may be stale`}
          {commands.stale && feed !== 'fixture' && ' · command updates unavailable'}
        </span>
        <div className="fl-panehead-r">
          <button className="fl-btn" onClick={openTools}>Project tools &amp; jobs</button>
          {allSwitch}
          <button className="fl-btn" onClick={() => openSpawn(project)}>+ Spawn agent</button>
        </div>
      </div>
      <div className="fl-panebody" ref={body}
        onScroll={e => { visit.top = e.currentTarget.scrollTop; }}
        onFocusCapture={e => { visit.focus = e.target.dataset.focus; }}>
        <div className="pd-summary">
          <div><b>Agents · {rows.length}</b>
            {[...stateCounts].map(([state, n]) => <span key={state}>{n} {state}</span>)}
          </div>
          <div>
            <button className="pd-link" onClick={() => openActions(project.id)}>Actions</button>
            <b>{count('closed')}/{work.length} closed</b>
            {['active','queued','waiting','blocked','held','new'].map(state =>
              <span key={state}>{count(state)} {state}</span>)}
          </div>
        </div>
        <div className="pd-filters">
          <input type="search" placeholder="Agent, #Action or text" aria-label="Search dashboard"
            value={view.query} onChange={e => update({ query: e.target.value })} />
          <select aria-label="Action group" value={view.group} onChange={e => update({ group: e.target.value })}>
            <option value="">All groups</option>
            {project.actions?.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
          </select>
          <select aria-label="Agent state" value={view.state} onChange={e => update({ state: e.target.value })}>
            {states.map(s => <option key={s}>{s}</option>)}
          </select>
          <label><input type="checkbox" checked={view.decisions} onChange={e => update({ decisions: e.target.checked })} /> Only my decisions</label>
          <label><input type="checkbox" checked={view.completed} onChange={e => update({ completed: e.target.checked })} /> Show completed</label>
          {parents.length > 0 && <button className="pd-link" onClick={() => update({ expanded: showAll ? [] : parents.map(r => r.agent.id) })}>
            {showAll ? 'Collapse' : 'Expand'} helpers
          </button>}
          {filtered && <button className="pd-link" onClick={reset}>Clear filters · {shown.length}/{rows.length}</button>}
        </div>
        <Attention issues={visibleIssues} now={now} work={work}
          open={view.attentionOpen} toggle={() => update({ attentionOpen: !view.attentionOpen })}
          all={view.allIssues} setAll={allIssues => update({ allIssues })} />
        <div className="pd-list">
          {shown.filter(visible).map(renderRow)}
          {!!rows.length && !shown.length && <p>No matching agents. <button className="pd-link" onClick={reset}>Clear filters</button></p>}
          {!rows.length && <p className="fl-empty">No agents yet. Spawn an agent to begin.</p>}
        </div>
      </div>
    </div>
  </div>;
}

function Queue({ row, work, open, toggle, messages, commands }: {
  row: Row; work: Work[]; open: boolean; toggle: () => void;
  messages: ScheduledMessage[]; commands: ProjectCommand[];
}) {
  const held = row.owned.filter(w => w.state === 'held' || w.state === 'blocked');
  const waiting = row.owned.filter(w => w.state === 'waiting');
  return <div className="pd-queue">
    <div className="pd-queue-line">
      <button data-focus={row.agent.id + '-queue'} className="pd-link" aria-expanded={open} onClick={toggle}>
        <Chevron open={open} /> Queued · {row.queued.length}
      </button>
      {row.queued.map((w, i) => <span key={w.item.id} className={i === 0 ? 'pd-next' : ''}>
        <WorkLink work={w} short context="queue" />
      </span>)}
      {waiting.length > 0 && <span>Waiting · {waiting.length}</span>}
      {held.length > 0 && <span>On hold · {held.length}</span>}
      {messages.length > 0 && <span>Pending messages · {messages.length}</span>}
      {commands.length > 0 && <span>Pending commands · {commands.length}</span>}
    </div>
    {open && <div className="pd-queue-body">
      {row.queued.length === 0 && <p>No eligible Actions queued.</p>}
      {row.queued.map((w, i) => <div key={w.item.id}>
        <b>{i + 1}. </b><WorkLink work={w} /> · {w.group.name} · {i ? 'Assigned' : 'Assigned · next eligible'}
      </div>)}
      {waiting.map(w => <div key={w.item.id}>
        <WorkLink work={w} /> · Waiting for {w.item.waitingOn?.map(n => {
          const dep = work.find(d => d.item.number === n);
          return <span key={n}> {dep ? <WorkLink work={dep} context={w.item.id} short /> : '#' + n}</span>;
        })}
      </div>)}
      {held.map(w => <div key={w.item.id}>
        <WorkLink work={w} /> · {w.group.name} · {w.item.blockedReason || (w.group.held ? 'Group on hold' : 'Action on hold')}
      </div>)}
      {commands.map(c => <div key={c.id}>Command · <a className="pd-link" href={reportHref(c.agentId, c.id)}>
        {c.stage ?? c.id.slice(0, 8)} · {c.deployment ?? c.state.replace('_', ' ')}
      </a></div>)}
      {messages.map(m => <div key={m.id}>Message · {m.trigger === 'slot' ? 'Waiting for capacity' :
        m.trigger === 'done' ? 'After this turn' : new Date(m.at).toLocaleString()} · {m.text}</div>)}
    </div>}
  </div>;
}

function Attention({ issues, now, work, open, toggle, all, setAll }: {
  open: boolean; toggle: () => void;
  issues: Issue[]; now: number; work: Work[]; all: boolean; setAll: (all: boolean) => void;
}) {
  if (!issues.length) return null;
  return <section className="pd-attention" aria-label="Project attention">
    <div className="pd-queue-line">
      <button className="pd-link" data-focus="attention" aria-expanded={open} onClick={toggle}>
        <Chevron open={open} /><strong>Attention · {issues.length}</strong>
      </button>
      {open && issues.length > 3 && <button className="pd-link" aria-expanded={all} onClick={() => setAll(!all)}>
        {all ? 'Show fewer' : 'Show all'}
      </button>}
    </div>
    {open && (all ? issues : issues.slice(0, 3)).map(i => <div className="pd-issue" key={i.id}>
      {i.kind === 'Blocked' && i.work ?
        <button className="pd-link" data-focus={'blocked-' + i.id} onClick={() => i.alert ? openAlert(i.alert) :
          openActions(i.work!.group.projectId, i.work!.group.id, i.work!.item.id)}>Blocked</button> :
      <b className={i.decision ? 'pd-warn' : ''}>{i.kind}</b>}
      <div>
        {i.agents.map(r => <button key={r.agent.id} data-focus={i.id + r.agent.id} className="pd-link" onClick={() => openAgent(r.agent)}>{r.name}</button>)}
        {i.work && <> <WorkLink work={i.work} short context={i.id} /></>}
      </div>
      <div title={i.reason}>{firstLine(i.reason, 160)}
        {i.kind === 'Dependency' && i.work?.item.waitingOn?.map(n => {
          const dep = work.find(w => w.item.number === n);
          return dep && <span key={n}> <WorkLink work={dep} context={i.id} short /></span>;
        })}
        {i.since && <div className="pd-meta" title={i.since}>{i.timeLabel || 'Waiting'} · {fmtAge(now - Date.parse(i.since))}</div>}
      </div>
      <div>
        {i.request ? <button data-focus={i.id} className="pd-link" onClick={() => navigate(SCREEN.attention, { requestId: i.request! })}>Needs You</button>
          : i.alert ? <button data-focus={i.id} className="pd-link" onClick={() => openAlert(i.alert!)}>{i.decision ? 'Needs You' : 'Update'}</button>
          : i.command ? <a data-focus={i.id} className="pd-link" href={reportHref(i.command.agentId, i.command.id)}>Report</a>
          : i.work ? <button data-focus={i.id} className="pd-link" onClick={() => openActions(i.work!.group.projectId, i.work!.group.id, i.work!.item.id)}>Open Action</button>
          : null}
      </div>
    </div>)}
  </section>;
}

function Details({ row, helpers, commands, now }: {
  row: Row; helpers: Row[]; commands: ProjectCommand[]; now: number;
}) {
  return <div className="pd-log">
    <div><b>Branch</b> · {row.job?.branch || '—'}</div>
    {row.ask && <p><b>Instruction</b> · {row.ask}</p>}
    {helpers.length > 0 && <div><b>Helpers</b> · {helpers.map(h =>
      <button key={h.agent.id} className="pd-link" onClick={() => openAgent(h.agent)}>{h.name} · {STATUS_WORD[h.status]}</button>)}</div>}
    {row.last && <div>Last closed · <WorkLink work={row.last} /> {row.last.item.closeSummary}</div>}
    {commands.map(c => <div key={c.id}>
      <a data-focus={c.id + '-report'} className="pd-link" href={reportHref(c.agentId, c.id)}>Command report</a> · {c.deployment ? c.destination + ' · ' + c.deployment : c.state} · {c.stage || c.steps?.join(' → ')}
      {c.check && <div>{c.check.stage} · {fmtElapsed(c.check.elapsedMs ?? (c.state === 'running' ? now - Date.parse(c.check.startedAt) : NaN))}</div>}
      {c.tested && <div>Checks passed at {c.tested}</div>}
      {c.verified && <div>Verified origin/{c.target} · {c.verified}</div>}
      {c.output && <p>{c.output}</p>}
    </div>)}
    <button data-focus={row.agent.id + '-logs'} className="pd-link" onClick={() => openAgent(row.agent)}>Conversation &amp; logs</button>
    {tailLines(row.events, 6).map(l => <div key={l.key}>{l.kind === 'result' ? l.ok ? '✓ ' : '✗ ' : '› '}{l.text}</div>)}
  </div>;
}
