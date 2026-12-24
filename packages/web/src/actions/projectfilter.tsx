/** Shared searchable picker for projects and for one project's Action groups. */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import type { Project } from '@conductor/shared';
import { writeSetting } from '../lib/settings.js';
import { Chevron } from '../shell/chevron.js';
import { ACTIONS_PROJECTS_KEY, matchProjects, pickLabel, pickSetting, toggleGroup, togglePick, type ProjectPick } from './actions.js';

type Choice = Pick<Project, 'id' | 'name'>;
type FilterProps = {
  projects: readonly Choice[];
  pick: ProjectPick;
  onPick: (pick: ProjectPick) => void;
  groups?: boolean;
};

/** Keep the current selection even when a search hides some of the choices. */
export function FilterList({
  projects,
  pick,
  query,
  onPick,
  groups = false,
}: FilterProps & { query: string }) {
  const toggle = groups ? toggleGroup : togglePick;
  const ids = projects.map((p) => p.id);
  const matches = matchProjects(projects, query);
  if (matches.length === 0) return <p className="ac-quiet ac-pfilter-none">No {groups ? 'group' : 'project'} matches “{query.trim()}”.</p>;
  return (
    <ul className="ac-pfilter-list">
      {matches.map((p) => (
        <li key={p.id} className="ac-pfilter-row">
          <label className="ac-pfilter-opt">
            <input
              type="checkbox"
              className="ac-pickbox"
              checked={pick === 'all' ? !groups : pick.includes(p.id)}
              onChange={() => onPick(toggle(pick, p.id, ids))}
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
  const setPick = (pick: ProjectPick): void => writeSetting(ACTIONS_PROJECTS_KEY, pickSetting(pick));
  return <SelectionFilter projects={projects} pick={pick} onPick={setPick} />;
}

export function GroupFilter({ groups, pick, onPick }: { groups: readonly Choice[]; pick: ProjectPick; onPick: FilterProps['onPick'] }) {
  return <SelectionFilter projects={groups} pick={pick} onPick={onPick} groups />;
}

function SelectionFilter({ projects, pick, onPick: setPick, groups = false }: FilterProps) {
  const noun = groups ? 'groups' : 'projects';
  const toggle = groups ? toggleGroup : togglePick;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [place, setPlace] = useState<CSSProperties>({});
  const button = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const filtered = pick !== 'all';
  const selected = groups && filtered ? projects.filter((g) => pick.includes(g.id)).map((g) => g.name).join(', ') : '';
  // On a touch screen the search waits to be tapped, so the keyboard does not cover the list.
  const coarse = typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches === true;

  // Fixed under the button: the head scrolls sideways, which would clip a popover inside it.
  useLayoutEffect(() => {
    if (!open || !button.current) return;
    const r = button.current.getBoundingClientRect();
    setPlace({ top: r.bottom + 4, left: Math.max(8, Math.min(r.left, window.innerWidth - 296)) });
  }, [open, selected]);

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
        title={groups ? selected || 'Filter groups' : 'Show only the Actions of the projects you choose'}
        aria-label={groups && selected ? `Filter groups, selected ${selected}` : undefined}
        onClick={() => {
          setQuery('');
          setOpen((o) => !o);
        }}
      >
        <Chevron open={open} /> {filtered ? pickLabel(projects, pick, noun) : groups ? 'Filter groups' : 'filter projects'}
      </button>
      {filtered && (
        <button type="button" className="ac-btn ac-pfilter-reset" title={groups ? 'Show all action groups' : "Show every project's Actions again"} onClick={() => setPick('all')}>
          ✕ all
        </button>
      )}
      {open && (
        <div ref={pop} className="ac-pfilter-pop" role="dialog" aria-label={`Filter the ${noun} shown`} style={place}>
          <input
            className="ac-input"
            type="search"
            autoFocus={!coarse}
            placeholder={`search ${noun}`}
            aria-label={`search ${noun}`}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              // Enter ticks or unticks the first entry the search matches.
              const first = e.key === 'Enter' ? matchProjects(projects, query)[0] : undefined;
              if (first) setPick(toggle(pick, first.id, projects.map((p) => p.id)));
            }}
          />
          <FilterList projects={projects} pick={pick} query={query} onPick={setPick} groups={groups} />
          <button type="button" className="ac-btn" disabled={!filtered} onClick={() => setPick('all')}>
            show all {noun}
          </button>
        </div>
      )}
    </>
  );
}
