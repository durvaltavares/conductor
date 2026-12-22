/**
 * The All projects view's project filter (Action #27): a button beside the All projects switch saying which
 * projects the page shows, a one-click ✕ all that shows every one again, and a popover to search the projects
 * and tick one or several, or show one alone. It writes only its own setting (ACTIONS_PROJECTS_KEY): the
 * navigator's choice, the one-project view and the project a new group goes to never read it.
 *
 * No CSS import here, so the validator can render it: its styles are in actions.css, which route.tsx imports.
 */

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import type { Project } from '@conductor/shared';
import { writeSetting } from '../lib/settings.js';
import { Chevron } from '../shell/chevron.js';
import { ACTIONS_PROJECTS_KEY, matchProjects, pickLabel, pickSetting, togglePick, type ProjectPick } from './actions.js';

const setPick = (pick: ProjectPick): void => writeSetting(ACTIONS_PROJECTS_KEY, pickSetting(pick));

/** The popover's list: the projects the search matches, in the page's order, ticked when shown. */
export function FilterList({
  projects,
  pick,
  query,
  onPick,
}: {
  projects: readonly Pick<Project, 'id' | 'name'>[];
  pick: ProjectPick;
  query: string;
  onPick: (pick: ProjectPick) => void;
}) {
  const ids = projects.map((p) => p.id);
  const matches = matchProjects(projects, query);
  if (matches.length === 0) return <p className="ac-quiet ac-pfilter-none">No project matches “{query.trim()}”.</p>;
  return (
    <ul className="ac-pfilter-list">
      {matches.map((p) => (
        <li key={p.id} className="ac-pfilter-row">
          <label className="ac-pfilter-opt">
            <input
              type="checkbox"
              className="ac-pickbox"
              checked={pick === 'all' || pick.includes(p.id)}
              onChange={() => onPick(togglePick(pick, p.id, ids))}
            />
            <span>{p.name}</span>
          </label>
          <button type="button" className="ac-btn ac-pfilter-only" aria-label={`only ${p.name}`} title={`Show ${p.name} alone`} onClick={() => onPick([p.id])}>
            only
          </button>
        </li>
      ))}
    </ul>
  );
}

export function ProjectFilter({ projects, pick }: { projects: readonly Project[]; pick: ProjectPick }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [place, setPlace] = useState<CSSProperties>({});
  const button = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const filtered = pick !== 'all';
  // On a touch screen the search waits to be tapped, so the keyboard does not cover the list.
  const coarse = typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches === true;

  // Fixed under the button: the head scrolls sideways, which would clip a popover inside it.
  useLayoutEffect(() => {
    if (!open || !button.current) return;
    const r = button.current.getBoundingClientRect();
    setPlace({ top: r.bottom + 4, left: Math.max(8, Math.min(r.left, window.innerWidth - 296)) });
  }, [open]);

  // A tap or click outside closes it; so does Escape, giving the focus back to the button.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent): void => {
      const t = e.target as Node;
      if (!pop.current?.contains(t) && !button.current?.contains(t)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <>
      <button
        ref={button}
        type="button"
        className={`ac-btn ac-pfilter-btn${filtered ? ' is-on' : ''}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        title="Show only the Actions of the projects you choose"
        onClick={() => {
          setQuery('');
          setOpen((o) => !o);
        }}
      >
        <Chevron open={open} /> {filtered ? pickLabel(projects, pick) : 'filter projects'}
      </button>
      {filtered && (
        <button type="button" className="ac-btn ac-pfilter-reset" title="Show every project's Actions again" onClick={() => setPick('all')}>
          ✕ all
        </button>
      )}
      {open && (
        <div ref={pop} className="ac-pfilter-pop" role="dialog" aria-label="Filter the projects shown" style={place}>
          <input
            className="ac-input"
            type="search"
            autoFocus={!coarse}
            placeholder="search projects"
            aria-label="search projects"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              // Enter ticks or unticks the first project the search matches.
              const first = e.key === 'Enter' ? matchProjects(projects, query)[0] : undefined;
              if (first) setPick(togglePick(pick, first.id, projects.map((p) => p.id)));
            }}
          />
          <FilterList projects={projects} pick={pick} query={query} onPick={setPick} />
          <button type="button" className="ac-btn" disabled={!filtered} onClick={() => setPick('all')}>
            show all projects
          </button>
        </div>
      )}
    </>
  );
}
