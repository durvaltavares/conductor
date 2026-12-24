/**
 * Screen 1's project card.  TRACK B.
 *
 * One card per project. It has to answer, at a glance and from across the room:
 * is this project healthy, what are its agents doing, is anything actually
 * happening, and how much has changed.
 *
 *  - LEFT STRIPE    the project's worst agent status (useProjectStatus). The
 *                   amber one glows, because a blocked project is the only kind
 *                   you have to walk over to.
 *  - AGENT ROWS     what each agent is literally doing, now — not its status
 *                   word. "Edit src/auth/token.ts" beats "working". Folded
 *                   under one toggle until you open it, per card, except the
 *                   rows that need you (agentlist.ts, Amendment 173).
 *  - SPARKLINE      real tool calls per 15s bucket for the whole job. Flat and
 *                   grey means stuck or thinking; that distinction is the point.
 *  - DIFFSTAT       useJobDiffstat, so the card shows work done, not work begun.
 *  - SHORTCUTS      files and preview, the two things you always want next.
 *  - `…`            edit and remove. This card is the only place either lives
 *                   (CONTRACT Amendment 25) — Fleet is where you survey projects,
 *                   so it is where you curate the list. Everything inside the menu
 *                   stops propagation, because the whole card is a button.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Agent, PendingRequest, Project, ProjectColor } from '@conductor/shared';
import { PROJECT_COLORS, marksOrchestrator } from '@conductor/shared';
import {
  useAgentEvents,
  useAgents,
  useAlerts,
  useJobDiffstat,
  useJobs,
  usePending,
  useProjectSpend,
  useProjectStatus,
  useProjects,
  rollupStatuses,
  useRecurring,
  useServers,
} from '../lib/store.js';
import { monthlyDraft, projectPairWords, projectSpendOf } from '../shell/spend.js';
import { useNavParams } from '../lib/nav.js';
import { useUnseenJobs } from '../lib/seen.js';
import { headlineTags, restOf } from './rest.js';
import { RepeatJobButton, RepeatJobForm, fromMark, repeatingCount } from './repeating.js';
import { FLEET_AGENTS_KEY, agentsOpen, agentsToggleWords, needsYou, shownAgents, toggleAgents } from './agentlist.js';
import { readSetting, useSetting, writeSetting } from '../lib/settings.js';
import {
  SCREEN,
  openAgent,
  openFiles,
  openPreview,
  openProject,
  recall,
} from '../shell/nav.js';
import { useElapsedMs, useJobActivity } from '../shell/clock.js';
import {
  currentAction,
  dependencyNames,
  primaryJob,
  shownStatus,
  startedMs,
} from '../shell/describe.js';
import { useCommand } from '../agent/endpoints.js';
import { useAgentLabel, useAgentLabels } from '../agent/label.js';
import { budgetOf } from '../shell/autonomy.js';
import {
  addProjectDir,
  editProject,
  removeProject,
  removeProjectDir,
  type ProjectRemoval,
} from './endpoints.js';
import { usePathComplete } from '../spawn/browse.js';
import { LatestNote, NotesButton, NotesPanel } from './Notes.js';
import { HandOffChip } from './HandOffChip.js';
import {
  Chevron,
  OrchestratorMark,
  ProviderBadge,
  Dot,
  DiffNums,
  Spark,
  STATUS_KEY,
  STATUS_WORD,
  Tag,
  fmtElapsed,
  tildePath,
} from '../shell/ui.js';
import { SourceMark } from '../shell/SourceMark.js';
import { projClass, projectColors, useProjectColor } from '../lib/projectColor.js';

function AgentRow({
  agent,
  siblings,
  pending,
}: {
  agent: Agent;
  siblings: readonly Agent[];
  pending: readonly PendingRequest[];
}) {
  const events = useAgentEvents(agent.id);
  const deps = dependencyNames(agent, siblings, useAgentLabels());
  const action = currentAction(agent, events, pending, deps);
  const shown = shownStatus(agent, pending);
  const elapsedMs = useElapsedMs(startedMs(agent, events), agent.endedAt, events);
  const elapsed = agent.status === 'queued' || elapsedMs === null ? null : fmtElapsed(elapsedMs);
  // How full its budget is, in the colours of the status bar's daily meter (Amendment 125).
  const budget = budgetOf(agent);
  // The orchestrator of an orchestrated stack of two or more agents (Amendment 128), in the card's list of agents.
  const orchestrator = marksOrchestrator(agent, siblings);
  // Its name, as the navigator and its tab show it (Amendment 232).
  const label = useAgentLabel(agent);

  return (
    <>
      <button
        type="button"
        className={`fl-arow${action.tone === 'need' ? ' is-need' : ''}${orchestrator ? ' is-orch' : ''}`}
        onClick={(e) => {
          e.stopPropagation();
          openAgent(agent);
        }}
        title={`${label}${label !== agent.role ? ` (${agent.role})` : ''} — ${STATUS_WORD[shown]}${budget ? ` · ${budget.pct}% of its daily budget${budget.over ? ' — over' : ''}` : ''}`}
      >
        <Dot status={shown} />
        {/* Who made its model (Amendment 208). */}
        <SourceMark agent={agent} />
        <span className="fl-arow-nm">{label}</span>
        {orchestrator && <OrchestratorMark short />}
        <ProviderBadge provider={agent.provider} />
        <span className="fl-arow-act">
          {action.head && <>{action.head} </>}
          {action.subject && <b>{action.subject}</b>}
        </span>
        {budget && (
          <span className="fl-arow-bud" data-tone={budget.tone} aria-hidden="true">
            <i style={{ width: `${Math.round(budget.fraction * 100)}%` }} />
          </span>
        )}
        <span className="fl-arow-el">
          {agent.status === 'queued' ? 'queued' : agent.status === 'done' ? 'finished' : (elapsed ?? '—')}
        </span>
      </button>
      {/* Held for not handing off (Amendment 120): the way to its card in Needs You. A button can't nest in the row. */}
      <HandOffChip agent={agent} siblings={siblings} />
    </>
  );
}

/**
 * The card's `…` menu: edit the project, or remove it.
 *
 * WHY EVERYTHING HERE STOPS PROPAGATION. The whole card is `role="button"` with
 * an `onClick` that navigates and an `onKeyDown` that treats Enter and Space as
 * activation. A menu nested inside it therefore has to stop both — and the text
 * inputs especially, because Enter in a rename field would otherwise bubble up
 * and navigate away mid-edit, discarding what was typed.
 *
 * Three states rather than a dialog: closed, menu, and one of the panels.
 * A panel replaces the menu in the same corner so nothing overlays the card it
 * refers to.
 *
 * WHY IT IS `position: fixed` AND NOT `absolute`. Absolute was clipped: the grid
 * lives in `.fl-panebody` (`overflow-y: auto`) inside `.fl-pane`
 * (`overflow: hidden`), so a menu opening upward from a card in the top row was cut
 * off by the scroll container and read as sliding under the header. No z-index fixes
 * that — overflow clips a descendant regardless of stacking. Fixed positioning is
 * the escape, and the cost is that the coordinates have to be measured and then
 * re-measured while the pane scrolls under it.
 */
type MenuState = 'closed' | 'menu' | 'edit' | 'dirs' | 'remove';

/** Roughly how tall each state renders, for deciding which way to open. */
const NEEDED: Record<Exclude<MenuState, 'closed'>, number> = {
  menu: 112,
  edit: 500,
  dirs: 300,
  remove: 290,
};

function CardMenu({
  project,
  jobs,
  agents,
  onRemoved,
  onMove,
  first = false,
  last = false,
}: {
  project: Project;
  jobs: number;
  agents: number;
  onRemoved: (removal: ProjectRemoval) => void;
  onMove?: (step: -1 | 1) => void;
  first?: boolean;
  last?: boolean;
}) {
  const [state, setState] = useState<MenuState>('closed');
  const [name, setName] = useState(project.name);
  const [path, setPath] = useState(project.path);
  // Its monthly budget in dollars, empty for none (Amendment 182).
  const budgetText = (): string => (project.monthlyBudgetUsd == null ? '' : String(project.monthlyBudgetUsd));
  const [monthly, setMonthly] = useState(budgetText);
  const monthlyNow = monthlyDraft(monthly, project.monthlyBudgetUsd);
  // What a job's when-done Test runs in its folder (Amendment 219), empty for none.
  const [testCommand, setTestCommand] = useState(project.testCommand ?? '');
  // Its colour bar's key, null for auto (Amendment 210), and the key auto would give it now, so
  // the auto swatch shows what you'd get.
  const [colour, setColour] = useState<ProjectColor | null>(project.color ?? null);
  const projects = useProjects();
  const autoKey = useMemo(
    () => projectColors(projects.map((p) => (p.id === project.id ? { ...p, color: null } : p))).get(project.id),
    [projects, project.id],
  );
  const cmd = useCommand();
  const wrap = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{
    right: number;
    top?: number;
    bottom?: number;
  }>({
    right: 0,
  });

  /*
   * Anchor to the trigger's viewport rect, opening whichever way has room. `right`
   * is measured from the viewport's right edge so the menu stays right-aligned with
   * the button, which is where the eye already is.
   */
  useEffect(() => {
    if (state === 'closed') return;
    const measure = (): void => {
      const r = trigger.current?.getBoundingClientRect();
      if (!r) return;
      const need = NEEDED[state];
      const right = Math.max(8, window.innerWidth - r.right);
      // Prefer upward — the action row is the last thing in the card, so downward
      // covers the next card. Flip only when there genuinely isn't room above.
      if (r.top - need - 8 >= 0) {
        setPlace({ right, bottom: window.innerHeight - r.top + 5 });
        return;
      }
      // Downward, but never off the bottom: in a short window neither direction
      // fits, and a panel hanging past the viewport cannot be scrolled to because
      // it is fixed. Clamp to 8px from the bottom and let it sit over the card.
      setPlace({
        right,
        top: Math.min(r.bottom + 5, Math.max(8, window.innerHeight - need - 8)),
      });
    };
    measure();
    // Capture phase: the scroll happens on .fl-panebody, not on window.
    window.addEventListener('scroll', measure, true);
    window.addEventListener('resize', measure);
    return () => {
      window.removeEventListener('scroll', measure, true);
      window.removeEventListener('resize', measure);
    };
  }, [state]);

  // A menu that only closes via its own button is a menu you leave open by
  // accident, on a screen where every other card is one click away.
  useEffect(() => {
    if (state === 'closed') return;
    const onDown = (e: MouseEvent): void => {
      const t = e.target as Node;
      if (!wrap.current?.contains(t) && !pop.current?.contains(t)) setState('closed');
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [state]);

  const reset = (): void => {
    cmd.dismiss();
    setName(project.name);
    setPath(project.path);
    setMonthly(budgetText());
    setColour(project.color ?? null);
    setTestCommand(project.testCommand ?? '');
    setState('closed');
  };

  const save = (): void =>
    void cmd.run('Updating the project', async () => {
      const patch: Parameters<typeof editProject>[1] = {};
      if (name.trim() && name.trim() !== project.name) patch.name = name.trim();
      if (path.trim() && path.trim() !== project.path) patch.path = path.trim();
      if ('send' in monthlyNow && monthlyNow.send !== undefined) patch.monthlyBudgetUsd = monthlyNow.send;
      if (colour !== (project.color ?? null)) patch.color = colour;
      // Emptied is none, sent as null; the daemon trims it.
      if (testCommand.trim() !== (project.testCommand ?? '')) patch.testCommand = testCommand.trim() || null;
      if (Object.keys(patch).length === 0) {
        setState('closed');
        return null;
      }
      const result = await editProject(project.id, patch);
      setState('closed');
      return result;
    });

  /*
   * On success the project leaves the snapshot and this whole card unmounts with
   * it, so the outcome CANNOT be shown here — it is handed up to the Fleet screen,
   * which survives. The same reasoning the Project screen used before this moved.
   */
  const remove = (): void =>
    void cmd.run('Removing the project', async () => {
      const { removed } = await removeProject(project.id);
      onRemoved(removed);
      return removed;
    });

  const stop = (e: { stopPropagation: () => void }): void => e.stopPropagation();

  return (
    <div className="fl-menu-wrap" ref={wrap} onClick={stop} onKeyDown={stop}>
      <button
        ref={trigger}
        type="button"
        className="fl-btn is-ghost"
        aria-haspopup="menu"
        aria-expanded={state !== 'closed'}
        aria-label={`More actions for ${project.name}`}
        onClick={() => setState((s) => (s === 'closed' ? 'menu' : 'closed'))}
      >
        …
      </button>

      {/*
       * Portalled to <body>. `.fl-card:hover` sets a transform, and a transformed
       * ancestor becomes the containing block for `position: fixed` — so the menu,
       * positioned from viewport coordinates, landed inside the card's own box and was
       * clipped by its `overflow: hidden`. React events still bubble through a portal
       * to the card's navigating onClick, hence the `stop` handlers on this root.
       */}
      {state !== 'closed' &&
        createPortal(
          <div ref={pop} className="fl-menu-portal" onClick={stop} onKeyDown={stop}>
            {state === 'menu' && (
              <div className="fl-menu" role="menu" style={place}>
                <button type="button" role="menuitem" onClick={() => setState('edit')}>
                  ✎ edit project
                </button>
                <button type="button" role="menuitem" onClick={() => setState('dirs')}>
                  ▤ folders…
                </button>
                {onMove && !first && (
                  <button type="button" role="menuitem" onClick={() => { onMove(-1); setState('closed'); }}>
                    ← move earlier
                  </button>
                )}
                {onMove && !last && (
                  <button type="button" role="menuitem" onClick={() => { onMove(1); setState('closed'); }}>
                    → move later
                  </button>
                )}
                <button
                  type="button"
                  role="menuitem"
                  className="is-danger"
                  onClick={() => setState('remove')}
                >
                  ⌫ remove project
                </button>
              </div>
            )}

            {state === 'edit' && (
              <div className="fl-menu fl-menu--panel" style={place}>
                <label className="fl-f">
                  <span>name</span>
                  <input value={name} autoFocus onChange={(e) => setName(e.target.value)} />
                </label>
                <label className="fl-f">
                  <span>main folder</span>
                  <input
                    value={path}
                    spellCheck={false}
                    onChange={(e) => setPath(e.target.value)}
                  />
                </label>
                {/*
                 * Said out loud because the daemon will not stop you. Changing the path
                 * rewrites this row and nothing else: existing worktrees, `jobs.worktree_path`
                 * and the transcripts stay where they are, so a project with history ends
                 * up naming one directory while its history describes another.
                 */}
                {path.trim() !== project.path && jobs > 0 && (
                  <p className="fl-f-warn">
                    {jobs === 1 ? '1 job' : `${jobs} jobs`} already ran here. Their worktrees and
                    transcripts keep pointing at the old directory — only new work uses this path.
                  </p>
                )}
                <label className="fl-f">
                  <span>monthly budget, $</span>
                  <input
                    value={monthly}
                    inputMode="decimal"
                    placeholder="none"
                    title="This project's spend this month is held up against it. A warning only: nothing stops."
                    onChange={(e) => setMonthly(e.target.value)}
                  />
                </label>
                {'problem' in monthlyNow && <p className="fl-f-warn">{monthlyNow.problem}</p>}
                <label className="fl-f">
                  <span>test command</span>
                  <input
                    value={testCommand}
                    spellCheck={false}
                    placeholder="none, e.g. make test"
                    title="What a job's when-done Test runs in its folder, in your login shell, for up to 30 minutes. Exit 0 passes; anything else stops the steps after it. Empty for none: Test can't be turned on without one."
                    onChange={(e) => setTestCommand(e.target.value)}
                  />
                </label>
                {/*
                 * The colour of its bar in the navigator, here and on its screens (Amendment 210).
                 * auto is the default and shows the colour it gives now; a swatch keeps that one.
                 */}
                <div className="fl-f">
                  <span>colour</span>
                  <div className="fl-swatches" role="radiogroup" aria-label="Colour bar">
                    <button
                      type="button"
                      role="radio"
                      aria-checked={colour === null}
                      className={`fl-swatch is-auto ${projClass(autoKey)}${colour === null ? ' is-on' : ''}`}
                      title="Auto: the colour fewest projects before this one have"
                      onClick={() => setColour(null)}
                    >
                      auto
                    </button>
                    {PROJECT_COLORS.map((k) => (
                      <button
                        key={k}
                        type="button"
                        role="radio"
                        aria-checked={colour === k}
                        aria-label={k}
                        title={k}
                        className={`fl-swatch ${projClass(k)}${colour === k ? ' is-on' : ''}`}
                        onClick={() => setColour(k)}
                      />
                    ))}
                  </div>
                </div>
                <div className="fl-menu-row">
                  <button type="button" className="fl-btn" disabled={cmd.busy || 'problem' in monthlyNow} onClick={save}>
                    {cmd.busy ? 'saving…' : 'save'}
                  </button>
                  <button
                    type="button"
                    className="fl-btn is-ghost"
                    disabled={cmd.busy}
                    onClick={reset}
                  >
                    cancel
                  </button>
                </div>
                {cmd.notice && (
                  <div className={`fl-menu-note t-${cmd.notice.tone}`} onClick={cmd.dismiss}>
                    {cmd.notice.text}
                  </div>
                )}
              </div>
            )}

            {state === 'dirs' && <DirsPanel project={project} place={place} onDone={reset} />}

            {state === 'remove' && (
              <div className="fl-menu fl-menu--panel" style={place}>
                <p className="fl-f-q">
                  Remove <b>{project.name}</b> from Conductor?
                </p>
                <p className="fl-f-b">
                  Forgets {jobs === 1 ? '1 job' : `${jobs} jobs`} and{' '}
                  {agents === 1 ? '1 agent' : `${agents} agents`}. Nothing is deleted from your
                  machine — the folder, any worktrees under <code>.conductor/wt</code> and every
                  branch an agent made all stay where they are.
                </p>
                <div className="fl-menu-row">
                  <button
                    type="button"
                    className="fl-btn is-danger"
                    disabled={cmd.busy}
                    onClick={remove}
                  >
                    {cmd.busy ? 'removing…' : 'remove'}
                  </button>
                  <button
                    type="button"
                    className="fl-btn is-ghost"
                    disabled={cmd.busy}
                    onClick={reset}
                  >
                    cancel
                  </button>
                </div>
                {cmd.notice && (
                  <div className={`fl-menu-note t-${cmd.notice.tone}`} onClick={cmd.dismiss}>
                    {cmd.notice.text}
                  </div>
                )}
              </div>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}

/**
 * A project's directories (Amendment 39): the first, where its agents start, and the
 * others they can also reach. The Files screen shows exactly these, so this is where
 * you give a project another folder.
 *
 * Removing one is two clicks, and the second says what it does not do: Conductor
 * forgets the directory, the folder stays. The first can't be removed — it is the
 * project's path, changed with "edit project".
 */
function DirsPanel({
  project,
  place,
  onDone,
}: {
  project: Project;
  place: { right: number; top?: number; bottom?: number };
  onDone: () => void;
}) {
  const [draft, setDraft] = useState('');
  const [confirm, setConfirm] = useState<string | null>(null);
  const cmd = useCommand();
  const completions = usePathComplete(draft, draft.trim() !== '');
  const extra = project.extraDirs ?? [];

  const add = (): void => {
    const path = draft.trim().replace(/\/+$/, '') || draft.trim();
    if (!path) return;
    void cmd.run(
      'Adding the folder',
      async () => {
        const r = await addProjectDir(project.id, path);
        setDraft('');
        return r;
      },
      (r: { existing: boolean }) => (r.existing ? `${project.name} already has that folder.` : ''),
    );
  };

  const remove = (path: string): void =>
    void cmd.run('Removing the folder', async () => {
      const r = await removeProjectDir(project.id, path);
      setConfirm(null);
      return r;
    });

  const listId = `fl-dirs-${project.id}`;
  return (
    <div className="fl-menu fl-menu--panel" style={place}>
      <p className="fl-f-q">{project.name}'s folders</p>
      <ul className="fl-dirs">
        <li>
          <code title={project.path}>{project.path}</code>
          <span className="fl-dirs-tag">main · agents work here</span>
        </li>
        {extra.map((d) => (
          <li key={d}>
            <code title={d}>{d}</code>
            <span className="fl-dirs-tag">referenced</span>
            {confirm === d ? (
              <span className="fl-dirs-confirm">
                <button
                  type="button"
                  className="fl-btn is-danger"
                  disabled={cmd.busy}
                  onClick={() => remove(d)}
                >
                  forget it
                </button>
                <button type="button" className="fl-btn is-ghost" onClick={() => setConfirm(null)}>
                  keep
                </button>
              </span>
            ) : (
              <button
                type="button"
                className="fl-btn is-ghost"
                aria-label={`Remove ${d} from ${project.name}`}
                onClick={() => setConfirm(d)}
              >
                ✕
              </button>
            )}
          </li>
        ))}
      </ul>
      {confirm && (
        <p className="fl-f-b">
          Conductor forgets <code>{confirm}</code>. The folder and everything in it stay where they
          are.
        </p>
      )}
      <label className="fl-f">
        <span>add a referenced folder — agents can read and edit it too</span>
        <input
          value={draft}
          list={listId}
          autoFocus
          spellCheck={false}
          placeholder="~/code/another-repo"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') add();
            else if (e.key === 'Escape') onDone();
          }}
        />
        <datalist id={listId}>
          {(completions?.entries ?? []).map((en) => (
            <option key={en.path} value={`${en.path}/`}>
              {en.repo ? 'git repo' : ''}
            </option>
          ))}
        </datalist>
      </label>
      <div className="fl-menu-row">
        <button
          type="button"
          className="fl-btn"
          disabled={cmd.busy || draft.trim() === ''}
          onClick={add}
        >
          {cmd.busy ? 'adding…' : 'add'}
        </button>
        <button type="button" className="fl-btn is-ghost" disabled={cmd.busy} onClick={onDone}>
          done
        </button>
      </div>
      {cmd.notice && (
        <div className={`fl-menu-note t-${cmd.notice.tone}`} onClick={cmd.dismiss}>
          {cmd.notice.text}
        </div>
      )}
    </div>
  );
}

export function ProjectCard({
  project,
  onRemoved,
  onMove,
  first = false,
  last = false,
}: {
  project: Project;
  onRemoved: (removal: ProjectRemoval) => void;
  /** Move this card one place in your order (Amendment 54). */
  onMove?: (step: -1 | 1) => void;
  first?: boolean;
  last?: boolean;
}) {
  // The card's notes panel, open or not (Amendment 55).
  const [notesOpen, setNotesOpen] = useState(false);
  // ⟳ repeat… on its job, open or not (Amendment 216).
  const [repeatOpen, setRepeatOpen] = useState(false);
  const status = useProjectStatus(project.id);
  const key = STATUS_KEY[status];
  const jobs = useJobs(project.id);
  const job = primaryJob(jobs);
  // Its jobs that repeat, and the schedule its job came from (Amendment 211).
  const recurring = useRecurring();
  const repeating = repeatingCount(recurring.filter((r) => r.projectId === project.id).length);
  const from = job ? fromMark(job.recurringId, recurring) : null;
  const allAgents = useAgents();
  const allPending = usePending();
  const allAlerts = useAlerts();
  const servers = useServers();
  const diff = useJobDiffstat(job?.id ?? null);
  const activity = useJobActivity(job?.id ?? null);
  const selectedId = useNavParams(SCREEN.project)['projectId'] ?? recall().projectId ?? null;
  const allUnseen = useUnseenJobs();
  const unseen = useMemo(() => allUnseen.filter((j) => j.projectId === project.id), [allUnseen, project.id]);

  const agents = useMemo(
    () => allAgents.filter((a) => a.projectId === project.id),
    [allAgents, project.id],
  );
  const pending = useMemo(
    () => allPending.filter((p) => p.projectId === project.id),
    [allPending, project.id],
  );
  const server = useMemo(
    () => servers.find((s) => s.jobId === job?.id && s.alive),
    [servers, job?.id],
  );
  // The list of agents folds, and starts folded; what needs you keeps its row (Amendment 173).
  const listOpen = agentsOpen(useSetting(FLEET_AGENTS_KEY), project.id);
  const rows = shownAgents(agents, listOpen, pending, allAlerts);
  const needing = agents.filter((a) => needsYou(a, pending, allAlerts)).length;

  const blocked = pending.length > 0;
  const working = agents.filter((a) => a.status === 'working').length;
  // What the project spent today, this month (Amendment 182) and in total (Amendment 146), kept
  // when agents are removed.
  const spendList = useProjectSpend();
  const spend = projectPairWords(projectSpendOf(spendList, project.id, agents));

  /*
   * Every card opens its Project screen, blocked or not (Amendment 66). A blocked card
   * used to go straight to Needs you; now the card's amber says it needs you, and the
   * navigator's Needs you entry for the project is one click from there.
   */
  const open = () => openProject(project.id);

  /*
   * The stripe is the project's worst state. useProjectStatus rolls up agent
   * statuses, but a live request outranks all of them — and can exist before the
   * agent entity has been transitioned to `blocked`. A project someone is
   * waiting on is amber whatever the rollup says; that is what the stripe is for.
   */
  /*
   * At rest, the stripe and the word are quiet unless a job here finished and is unseen
   * (Amendment 130): a green stripe and a filled FINISHED mean "open this one".
   */
  const rest = restOf(status, agents.length, unseen.length > 0);
  const stripe = blocked ? 'need' : rest === 'status' ? key : 'idle';
  // Its colour bar (Amendment 210), the navigator's: the stripe says how it is, this which it is.
  const color = useProjectColor(project.id);

  /*
   * The headline tags (Amendment 194): needs you, or N working, with finished beside it when a
   * job here finished unseen (Amendment 87); else finished, or the rest's quiet word. The rule is
   * `headlineTags`, which the navigator's project and stack rows draw too.
   */
  const statuses = useMemo(() => rollupStatuses(agents, allAlerts), [agents, allAlerts]);
  const headline = headlineTags(statuses, blocked, unseen).map((t) => (
    <Tag key={t.word} tone={t.tone}>
      {t.word}
    </Tag>
  ));

  return (
    <div
      className={`fl-card s-${stripe} ${projClass(color)}${selectedId === project.id ? ' is-sel' : ''}`}
      onClick={open}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          open();
        }
      }}
    >
      <div className="fl-card-h">
        <h3>{project.name}</h3>
        {headline}
      </div>

      <div className="fl-card-path">
        {tildePath(project.path)}{' '}
        {job && (
          <>
            <b>⑂ {job.branch}</b> · {job.isolation.replace('_', ' ')}
          </>
        )}
        {from && <span className="fl-from"> · {from}</span>}
        {repeating && (
          <span className="fl-from" title="Jobs that repeat here: on the Project screen's Repeating list">
            {' · '}
            {repeating}
          </span>
        )}
      </div>

      <LatestNote project={project} />

      <div className="fl-card-agents">
        {agents.length === 0 ? (
          <div className="fl-arow is-empty">
            <span className="fl-arow-act">no agents yet</span>
          </div>
        ) : (
          <>
            <button
              type="button"
              className={`fl-card-fold${needing > 0 ? ' is-need' : ''}`}
              aria-expanded={listOpen}
              onClick={(e) => {
                e.stopPropagation();
                writeSetting(FLEET_AGENTS_KEY, toggleAgents(readSetting(FLEET_AGENTS_KEY), project.id));
              }}
              onKeyDown={(e) => e.stopPropagation()}
            >
              <Chevron open={listOpen} />
              {agentsToggleWords(agents.length, needing)}
            </button>
            {rows.map((a) => (
              <AgentRow key={a.id} agent={a} siblings={agents} pending={pending} />
            ))}
          </>
        )}
      </div>

      <div className="fl-card-foot">
        <Spark activity={activity} tone={blocked ? 'need' : 'live'} />
        {diff.files > 0 ? (
          <span>
            <DiffNums added={diff.added} removed={diff.removed} /> ·{' '}
            {diff.files === 1 ? '1 file' : `${diff.files} files`}
          </span>
        ) : (
          <span>
            {activity.moving
              ? 'working'
              : working > 0 && activity.running
                ? 'a tool call is still running'
                : 'no recent tool calls'}
          </span>
        )}
        <span
          className="fl-card-spend"
          title={`${spend.today}${spend.month ? ` · ${spend.month}` : ''} · ${spend.total}. Spent by this project's agents today, this month, and since Conductor started counting. Removing an agent or a job keeps it.`}
        >
          {spend.today}
          {spend.month && ` · ${spend.month}`} · {spend.total}
        </span>

        <span className="fl-card-actions">
          {job && (
            <button
              type="button"
              className="fl-btn is-ghost"
              onClick={(e) => {
                e.stopPropagation();
                openFiles(job);
              }}
            >
              ▤ files
            </button>
          )}
          {job && <RepeatJobButton job={job} open={repeatOpen} onToggle={() => setRepeatOpen((o) => !o)} />}
          {server && (
            <button
              type="button"
              className="fl-btn is-ghost"
              onClick={(e) => {
                e.stopPropagation();
                openPreview(server);
              }}
            >
              ↗ :{server.port}
            </button>
          )}
          <NotesButton project={project} open={notesOpen} onToggle={() => setNotesOpen((o) => !o)} />
          <CardMenu
            project={project}
            jobs={jobs.length}
            agents={agents.length}
            onRemoved={onRemoved}
            {...(onMove ? { onMove, first, last } : {})}
          />
        </span>
      </div>
      {notesOpen && <NotesPanel project={project} />}
      {repeatOpen && job && <RepeatJobForm key={job.id} job={job} onClose={() => setRepeatOpen(false)} />}
    </div>
  );
}
