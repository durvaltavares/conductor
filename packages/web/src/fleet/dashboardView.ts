import { useLayoutEffect, useRef, useState } from 'react';
import type { Row } from './dashboardRows.js';
import type { Issue } from './issues.js';

export const states = ['All states', 'Working', 'Needs attention', 'Blocked', 'Idle', 'Queued', 'Paused', 'Failed', 'Stopped'];
const initial = { query: '', group: '', state: states[0]!, decisions: false, completed: true,
  expanded: [] as string[], details: [] as string[], queues: [] as string[], attentionOpen: true, allIssues: false };
type View = typeof initial;
const visits = new Map<string, { view: View; top: number; focus?: string }>();

// The shell unmounts screens on navigation. Remember only tab-local view state, never copies
// of the queue or event data. A missing destination after a live update is harmless.
export function useDashboardView(projectId: string) {
  const [visit] = useState(() => visits.get(projectId) ?? { view: initial, top: 0, focus: undefined });
  const [view, setView] = useState(visit.view);
  const body = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    visits.set(projectId, visit);
    const node = body.current!;
    const target = Array.from(node.querySelectorAll<HTMLElement>('[data-focus]')).find(el => el.dataset.focus === visit.focus);
    target?.focus({ preventScroll: true });
    node.scrollTop = visit.top;
  }, [projectId, visit]);
  useLayoutEffect(() => { visit.view = view; }, [visit, view]);
  const update = (patch: Partial<View>) => setView(old => ({ ...old, ...patch }));
  const toggle = (key: 'expanded' | 'details' | 'queues', id: string) =>
    update({ [key]: view[key].includes(id) ? view[key].filter(k => k !== id) : [...view[key], id] });
  const reset = () => update({ query: '', group: '', state: states[0], decisions: false, completed: true });
  return { view, visit, body, update, toggle, reset };
}

export function matches(row: Row, issues: Issue[], view: View) {
  const mine = issues.filter(i => i.agents.includes(row));
  if (view.decisions && !mine.some(i => i.decision)) return false;
  if (!view.completed && row.ended && !row.command && !row.active && !row.queued.length && !mine.length) return false;
  const state = row.idle || row.status === 'done' ? 'idle' : row.status;
  if (view.state === 'Needs attention' ? !mine.length :
    view.state === 'Blocked' ? state !== 'blocked' && !mine.some(i => i.kind === 'Blocked') :
    view.state !== states[0] && view.state.toLowerCase() !== state) return false;
  const work = row.owned.filter(w => !view.group || w.group.id === view.group);
  if (view.group && !work.length) return false;
  const q = view.query.trim().toLowerCase();
  if (!q) return true;
  if (/^#?\d+$/.test(q)) return work.some(w => w.item.number === Number(q.replace('#','')));
  return [row.name, row.job?.name, row.ask, row.step, ...mine.map(i => i.reason),
    ...work.flatMap(w => [w.item.name, w.item.description, w.group.name])]
    .some(text => text?.toLowerCase().includes(q));
}
