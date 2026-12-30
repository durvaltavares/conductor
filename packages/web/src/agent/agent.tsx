/**
 * Screen 3 — AGENT.  TRACK B.
 *
 * One agent's full transcript, a composer to talk to it, and an inspector.
 * Reserved slot: order 30, hotkey `3`.
 */

import { useAgentLabel, useAgentLabels } from './label.js';
import { readSetting, useSetting, writeSetting } from '../lib/settings.js';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api } from '../lib/feed.js';
import { ReleaseDetails } from './ReleaseDetails.js';
import { DEFAULT_DEPLOY_MINUTES, type Agent, type CommandRun, type Event } from '@conductor/shared';
import { useAgent, useAgentEvents, useAgents, useJobs, useNeedsAlerts, usePending, useProjects } from '../lib/store.js';
import { useNavParams } from '../lib/nav.js';
import { SCREEN, highlight, openAgent, openProject, recall } from '../shell/nav.js';
import { agentTabs } from './tabs.js';
import { useReplyAcks, useToRead } from '../lib/replies.js';
import { TermPanel } from './TermPanel.js';
import { useElapsedMs } from '../shell/clock.js';
import { currentAction, dependencyNames, isOutage, shownStatus, startedMs } from '../shell/describe.js';
import { fullStamp } from '../lib/when.js';
import { budgetOf, budgetWords } from '../shell/autonomy.js';
import { Chevron, Dot, OrchestratorMark, ProviderBadge, STATUS_KEY, STATUS_WORD, Tag, fmtElapsed } from '../shell/ui.js';
import { Splitter } from '../shell/Splitter.js';
import { SourceMark } from '../shell/SourceMark.js';
import { useFallbackPaths, useFileTree } from '../files/useWorkspace.js';
import {
  foldAll,
  foldEvery,
  isFolded,
  shownFolded,
  unfoldAll,
  unfoldEvery,
  updateActivityOpen,
  updateFoldState,
  useActivityOpen,
  useFolds,
  useUnfolds,
} from './folds.js';
import { ActionLookup, Transcript, buildTranscript, replyKeys, replyStates, startFoldedKeys, type ActionDetail } from './transcript.js';
import { ReadAllButton, toTick } from './readall.js';
import { Composer } from './composer.js';
import { EditAgent } from './EditAgent.js';
import { InstructionSync, SyncLabel, useInstructionRows } from './InstructionSync.js';
import { AgentSetup } from './AgentSetup.js';
import { HelperLock, lockedBy } from './HelperLock.js';
import { projClass, projectColors } from '../lib/projectColor.js';
import { Inspector } from './inspector.js';
import { NeedsPanel } from '../attention/NeedsPanel.js';
import { Reconnect } from './Reconnect.js';
import { fileLinks, filesIn } from './links.js';
import { FOLLOW_PX, scrollIntent } from './scroll.js';
import { pausedByYou, pausedChip, pausedPill, resumesAt, sleepControl } from './sleep.js';
import { PauseMenu } from './PauseMenu.js';
import { rerunControl, rerunDone } from './rerun.js';
import {
  interruptAgent,
  pauseAgent,
  removeAgent,
  rerunAfter,
  resumeAgent,
  setResumeAt,
  terminateAgent,
  useCommand,
  type CommandHandle,
} from './endpoints.js';
import { rewirePreview } from '../spawn/stack.js';
import '../fleet/fleet.css';
import './agent.css';

/**
 * What you last told this agent, pinned to the top of the transcript.
 *
 * The question "what did I actually ask for" is the one you need answered while reading
 * a long reply, and it is exactly the moment the instruction has scrolled off. The pale
 * bar on your own turns helps you find it by scanning; this removes the scan.
 *
 * SYNTHETIC TURNS DON'T COUNT. `user_text` also carries Conductor's own resume nudges,
 * which the transcript already labels `auto` rather than `you` — showing one here would
 * answer the question with something you never said.
 *
 * Sticky, so it costs one row at the top and then follows you down. It lives inside the
 * scroll container because that is what `position: sticky` resolves against.
 */
function LastAsk({ events }: { events: readonly Event[] }) {
  const last = useMemo(() => {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const e = events[i]!;
      if (e.payload.kind === 'user_text' && e.payload.synthetic !== true) {
        return { seq: e.seq, text: e.payload.text };
      }
    }
    return null;
  }, [events]);

  if (last === null) return null;

  return (
    <button
      type="button"
      className="ag-lastask"
      title="Jump to it in the transcript"
      onClick={() =>
        document.getElementById(`t-u${last.seq}`)?.scrollIntoView({ block: 'start' })
      }
    >
      <span className="ui-lab">You asked</span>
      <span className="ag-lastask-t">{last.text}</span>
    </button>
  );
}

/** Statuses an agent cannot be stopped out of, because it already has. */
const ENDED: ReadonlySet<string> = new Set(['done', 'failed', 'stopped']);

/**
 * Stop controls, in increasing order of finality.
 *
 *   interrupt  — stops this run. The agent stays and can be redirected. For "no, do it
 *                differently", which is the common case and so it needs no confirmation.
 *   pause      — puts it to sleep: frees its slot, keeps its conversation and any
 *                question it asked. Resume wakes it in the same session (sleep.ts).
 *   terminate  — ends it. Confirmed, because it is not undoable.
 *
 * The confirm is the two-step used for removing a project: the first press arms, the
 * second commits, and `cancel` is the wider target. No modal, because there is still no
 * modal anywhere in this app and a header button is the wrong place to introduce one.
 *
 * What terminate does NOT do, and the confirm says so: delete anything. The transcript,
 * the spend and every file the agent wrote all survive.
 *
 *   remove from stack — terminate and remove in one (Amendment 89), offered in terminate's
 *                confirm. The banner under the header says who waits for what afterwards
 *                (`rewirePreview`): "scribe will wait for architect instead." So does an
 *                ended agent's remove, which is the same call.
 */
function StopControls({
  agent,
  events,
  cmd,
  onAsk,
}: {
  agent: Agent;
  events: readonly Event[];
  cmd: CommandHandle;
  /** What removing it does to the rest of its job, for the banner under the header; null when not asked. */
  onAsk: (consequence: string | null) => void;
}) {
  const [armed, setArmed] = useState(false);
  // ⏸'s menu (Amendment 205): pause, or set the time of one already paused.
  const [menu, setMenu] = useState<'pause' | 'set' | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  // The ⏸ menu closes on a click outside it as on Esc, as a Fleet card's … menu does (fleet/card.tsx):
  // a menu that only closes from its own button is one you leave open by accident.
  const pauseWrap = useRef<HTMLSpanElement | null>(null);
  useEffect(() => {
    if (menu === null) return;
    const onDown = (e: MouseEvent): void => {
      if (!pauseWrap.current?.contains(e.target as Node)) setMenu(null);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [menu]);
  const job = useAgents(agent.jobId);

  const ended = ENDED.has(agent.status);
  const sleep = sleepControl(agent.status);
  /*
   * Removing is also removing from the stack (Amendments 88, 89): who moves is said before
   * you press, in the banner under the header, since it can be longer than the header is wide.
   */
  const moves = rewirePreview(job, agent.id, useAgentLabels()) || 'Nothing in its job waits for it.';
  const consequence = !armed
    ? null
    : ended
      ? moves
      : `Or remove it from the stack: it stops, leaves its job and its transcript goes; your files stay. ${moves}`;
  useEffect(() => {
    onAsk(consequence);
    return () => onAsk(null);
  }, [consequence, onAsk]);
  // Its name, as the navigator and its tab show it (Amendment 232).
  const label = useAgentLabel(agent);

  if (armed) {
    const question = ended
      ? `Remove ${label} from Conductor? Its transcript goes; your files do not.`
      : `Terminate ${label}? It stops for good — nothing on disk is touched.`;
    return (
      <>
        <span className="ag-confirm-q" title={question}>
          {ended ? (
            <>
              Remove <b>{label}</b> from Conductor? Its transcript goes; your files
              do not.
            </>
          ) : (
            <>
              Terminate <b>{label}</b>? It stops for good — nothing on disk is touched.
            </>
          )}
        </span>
        <button
          type="button"
          className="fl-btn is-danger"
          disabled={cmd.busy}
          onClick={() =>
            void cmd
              .run(ended ? 'Removing' : 'Terminating', () =>
                ended ? removeAgent(agent.id) : terminateAgent(agent.id),
              )
              .then((ok) => {
                if (ok) setArmed(false);
              })
          }
        >
          {cmd.busy ? 'working…' : ended ? '✕ remove' : '✕ terminate'}
        </button>
        {/*
         * Terminate and remove in one, while it is live or still waiting (Amendment 89): it
         * leaves its job, and the agents waiting for it wait for what it waited for. Once it
         * has ended, ✕ remove is the same call.
         */}
        {!ended && (
          <button
            type="button"
            className="fl-btn is-danger"
            disabled={cmd.busy}
            title={consequence ?? undefined}
            onClick={() =>
              void cmd.run('Removing', () => removeAgent(agent.id)).then((ok) => {
                if (ok) setArmed(false);
              })
            }
          >
            remove from stack
          </button>
        )}
        <button
          type="button"
          className="fl-btn is-ghost"
          disabled={cmd.busy}
          onClick={() => {
            cmd.dismiss();
            setArmed(false);
          }}
        >
          cancel
        </button>
      </>
    );
  }

  return (
    <>
      {sleep && (
        <span className="ag-pause" ref={pauseWrap}>
          {/*
           * ⏸ opens its menu: until you resume it, or a time it resumes by itself at (Amendment
           * 205). Not for a blocked agent: pausing it only lets go of its slot, and answering is
           * what wakes it, so there is no time to choose.
           */}
          <button
            type="button"
            className={`fl-btn is-ghost${menu === 'pause' ? ' is-on' : ''}`}
            disabled={cmd.busy}
            title={sleep.title}
            aria-haspopup={sleep.action === 'pause' && agent.status !== 'blocked' ? 'menu' : undefined}
            aria-expanded={sleep.action === 'pause' && agent.status !== 'blocked' ? menu === 'pause' : undefined}
            onClick={() => {
              if (sleep.action === 'pause' && agent.status !== 'blocked') {
                setMenu(menu === 'pause' ? null : 'pause');
                return;
              }
              void cmd.run(sleep.doing, () => (sleep.action === 'resume' ? resumeAgent(agent.id) : pauseAgent(agent.id)));
            }}
          >
            {sleep.label}
          </button>
          {/* When it resumes by itself, and change or clear; only a pause of yours has one. */}
          {sleep.action === 'resume' && pausedByYou(events) && (
            <>
              {agent.resumeAt ? (
                <>
                  <span className="ag-pause-due" title={`It resumes by itself ${fullStamp(agent.resumeAt)}`}>
                    {resumesAt(agent)}
                  </span>
                  <button type="button" className="ag-pill" disabled={cmd.busy} onClick={() => setMenu(menu === 'set' ? null : 'set')}>
                    change
                  </button>
                  <button
                    type="button"
                    className="ag-pill"
                    disabled={cmd.busy}
                    title="It sleeps until you press ▶ resume"
                    onClick={() => void cmd.run('Clearing its time', () => setResumeAt(agent.id, null))}
                  >
                    clear
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="ag-pill"
                  disabled={cmd.busy}
                  title="Choose a time it resumes by itself"
                  onClick={() => setMenu(menu === 'set' ? null : 'set')}
                >
                  set a time
                </button>
              )}
            </>
          )}
          {menu && (
            <PauseMenu
              mode={menu}
              busy={cmd.busy}
              onClose={closeMenu}
              onPick={(until) => {
                const call = menu === 'pause' ? () => pauseAgent(agent.id, until ?? undefined) : () => setResumeAt(agent.id, until);
                void cmd.run(menu === 'pause' ? 'Pausing' : 'Setting its time', call).then((ok) => {
                  if (ok) setMenu(null);
                });
              }}
            />
          )}
        </span>
      )}
      {/*
       * One button, two meanings, because they are two stages of one intention: stop the
       * work, then clear it away. An agent that has already ended cannot be terminated
       * again, and leaving a dead control there was what made "I terminated it and it
       * still hangs on" the obvious conclusion.
       */}
      <button
        type="button"
        className="fl-btn is-danger"
        disabled={cmd.busy}
        onClick={() => setArmed(true)}
        title={
          ended
            ? 'Remove this agent from Conductor — the transcript goes, your files stay'
            : 'Stop this agent for good, or remove it from its job'
        }
      >
        {ended ? '✕ remove' : '✕ terminate'}
      </button>
    </>
  );
}

/**
 * Re-run from here (Amendment 102): start the agents AFTER this one again, now that you have
 * changed what it said. Manual, so a chat with the architect doesn't re-run the whole stack
 * on every message.
 *
 * Only on an agent that has agents after it. Armed first, like terminate: the first press
 * says what it will do, in the banner under the header (who goes again, that running ones
 * are stopped first, that the folder is left as it is), and the second commits. When
 * something is in the way (it is still working, an agent after it was stopped) the button is
 * there, disabled, and its hover text is the reason; a refusal from the daemon is shown the
 * same way, as it said it.
 *
 * Armed, it takes the header: stop controls give way, as they do for each other.
 */
function RerunControl({
  agent,
  events,
  cmd,
  hidden,
  onAsk,
}: {
  agent: Agent;
  events: readonly Event[];
  cmd: CommandHandle;
  /** Another confirm is showing; this one waits its turn. */
  hidden: boolean;
  /** What pressing it will do, for the banner under the header; null when not armed. */
  onAsk: (explain: string | null) => void;
}) {
  const [armed, setArmed] = useState(false);
  const siblings = useAgents(agent.jobId);
  const hasReply = events.some((e) => e.payload.kind === 'text');
  const names = useAgentLabels();
  const control = rerunControl(siblings, agent.id, hasReply, names);

  // It stopped being possible while armed (the agent started again, another tab removed one).
  const open = armed && control !== null && control.blocked === null;
  const explain = open ? control.explain : null;
  useEffect(() => {
    onAsk(explain);
    return () => onAsk(null);
  }, [explain, onAsk]);
  useEffect(() => {
    if (armed && !open) setArmed(false);
  }, [armed, open]);

  if (control === null || (hidden && !open)) return null;

  if (open) {
    return (
      <>
        <span className="ag-confirm-q" title={control.question}>
          {control.question}
        </span>
        <button
          type="button"
          className="fl-btn is-primary"
          disabled={cmd.busy}
          onClick={() =>
            void cmd
              .run('Re-running', () => rerunAfter(agent.id), (done) => rerunDone(done, names, agent.id))
              .then(() => setArmed(false))
          }
        >
          {cmd.busy ? 'working…' : control.confirm}
        </button>
        <button
          type="button"
          className="fl-btn is-ghost"
          disabled={cmd.busy}
          onClick={() => {
            cmd.dismiss();
            setArmed(false);
          }}
        >
          cancel
        </button>
      </>
    );
  }

  return (
    <button
      type="button"
      className="fl-btn is-ghost"
      disabled={cmd.busy || control.blocked !== null}
      title={control.blocked ?? control.title}
      aria-label={control.blocked ? `${control.label} — unavailable: ${control.blocked}` : control.label}
      onClick={() => {
        cmd.dismiss();
        setArmed(true);
      }}
    >
      {control.label}
    </button>
  );
}

/** Composer height limits, in px. Below MIN the textarea is unusable; above MAX
 *  the transcript stops being readable, which defeats the point of the screen. */
const COMPOSER_MIN = 150;
const COMPOSER_MAX = 620;
const COMPOSER_DEFAULT = 260;
const COMPOSER_KEY = 'conductor.composerH';

const clampH = (h: number): number => Math.min(COMPOSER_MAX, Math.max(COMPOSER_MIN, h));

/** Whether the inspector is shown (F18). Persisted like the composer height. */
const DETAILS_KEY = 'conductor.agentDetails';

/** Follow a running deployment or the specific receipt linked from a transcript or Action. */
function DeploymentStatus({ agentId, receipt }: { agentId: string; receipt?: string }) {
  const [run, setRun] = useState<CommandRun | null>(null);
  const [reload, setReload] = useState(0);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      const path = `/api/agents/${encodeURIComponent(agentId)}/commands/${encodeURIComponent(receipt || 'latest')}`;
      const result = await api<CommandRun | null>(path).catch(() => undefined);
      if (stopped) return;
      setFailed(result === undefined);
      setRun(result ?? null);
      if (!receipt || result?.state === 'running' || result?.state === 'queued' || result === undefined) {
        timer = setTimeout(refresh, result?.state === 'running' || result?.state === 'queued' ? 1500 : 6000);
      }
    };
    void refresh();
    return () => { stopped = true; clearTimeout(timer); };
  }, [agentId, receipt, reload]);
  if (failed && receipt) return <div role="status">Could not load the command report.</div>;
  if (run?.plan.request && run.plan.requester?.agentId === agentId) return <ReleaseDetails run={run} linked={!!receipt} refresh={() => setReload(n=>n+1)} />;
  if (!run || (!receipt && (!run.plan.destination || run.state !== 'running'))) return null;
  const check = run.check;
  const elapsed = check?.elapsedMs ?? (check && run.state === 'running' ? Date.now() - Date.parse(check.startedAt) : null);
  return <div className="ag-command-report">
    <strong>{run.current ?? run.state}</strong>
    {run.plan.destination && <> · {run.plan.destination} · deploy limit {run.plan.deployTimeoutMinutes ?? DEFAULT_DEPLOY_MINUTES} min</>}
    {check && <div>
      {check.stage !== run.current && <>{check.stage} · </>}
      Started {fullStamp(check.startedAt)}{elapsed !== null && <> · elapsed {fmtElapsed(elapsed)}</>} · limit {check.limitMinutes} min
    </div>}
    {receipt && <ol>{run.report.map((line, i) => <li key={i}>{line}</li>)}</ol>}
  </div>;
}

export function AgentScreen() {
  const { agentId: routed, commandId } = useNavParams(SCREEN.agent);
  const agents = useAgents();
  const projects = useProjects();
  const remembered = recall();

  /*
   * Arriving by hotkey the hash names no agent, so pick the one most worth
   * looking at — blocked first, then working — scoped to the project last opened
   * if there was one. An empty screen would be the only wrong answer.
   */
  const fallback = useMemo(() => {
    const rank = (s: string) => (s === 'blocked' ? 0 : s === 'working' ? 1 : s === 'failed' ? 2 : 3);
    const scope = remembered.projectId;
    const scoped = scope ? agents.filter((a) => a.projectId === scope) : agents;
    return [...(scoped.length > 0 ? scoped : agents)].sort(
      (a, b) => rank(a.status) - rank(b.status),
    )[0];
  }, [agents, remembered.projectId]);

  /*
   * Persisted, because this screen remounts on every navigation and a height you
   * dragged would otherwise reset each time you came back from Files. In the settings
   * file (Amendment 46), like every other size.
   */
  const savedH = Number(useSetting(COMPOSER_KEY));
  const composerH = Number.isFinite(savedH) && savedH > 0 ? clampH(savedH) : COMPOSER_DEFAULT;
  const setComposerH = (h: number): void => writeSetting(COMPOSER_KEY, String(h));

  /*
   * The inspector, shown or not (F18). Starts shown, and never hides itself by window
   * width: a panel that vanishes on its own looks like a bug. Unmounted when hidden — it
   * derives everything from the store, so bringing it back costs nothing.
   */
  const details = useSetting(DETAILS_KEY) !== 'hidden';
  // Reply or terminal, in the bottom panel (Amendment 58). Remembered like the rest.
  const savedTab = useSetting('conductor.agentBottom');
  const bottomTab = savedTab === 'terminal' || savedTab === 'setup' ? savedTab : 'reply';
  const setBottomTab = (t: 'reply' | 'terminal' | 'setup'): void => writeSetting('conductor.agentBottom', t === 'reply' ? null : t);
  const setDetails = (next: boolean | ((d: boolean) => boolean)): void => {
    // Read now, not from this render: the `i` key's listener outlives the render it saw.
    const v = typeof next === 'function' ? next(readSetting(DETAILS_KEY) !== 'hidden') : next;
    writeSetting(DETAILS_KEY, v ? 'shown' : 'hidden');
  };

  /*
   * The Needs you panel (Amendment 108), in the details' place while it's open. Opened only
   * by a click: the blocked banner, the header's "needs you" button, or a tab's amber count.
   * Not a setting: it's about what's waiting now, and kept across an agent change because
   * this screen stays mounted. The ref is for the `i` key's listener, which outlives renders.
   */
  const [needsOpen, setNeedsOpenState] = useState(false);
  const needsRef = useRef(false);
  const setNeedsOpen = (open: boolean): void => {
    needsRef.current = open;
    setNeedsOpenState(open);
  };
  // `i` and the details button close it and show the details; otherwise they toggle them.
  const toggleDetails = (): void => {
    if (needsRef.current) {
      setNeedsOpen(false);
      setDetails(true);
    } else setDetails((d) => !d);
  };

  // `i`, with the guards the screen keys use (main.tsx): no modifier, and not while
  // typing — an `i` in the composer is a letter, not a command.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'i' || e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (target && (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable)) {
        return;
      }
      toggleDetails();
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, []);

  const exists = (id: string | undefined) =>
    id !== undefined && agents.some((a) => a.id === id) ? id : undefined;
  const active = exists(routed) ?? exists(remembered.agentId) ?? fallback?.id ?? null;
  const agent = useAgent(active);

  /*
   * Files follows the project you're in (Amendment 91): openAgent() already says so, but an
   * Agent screen reached by its own URL, or still here after a reload, never called it. Once
   * the agent is known, say so — a reload lands here before anything else is on screen.
   */
  useEffect(() => {
    if (agent) highlight(agent.projectId);
  }, [agent?.projectId]);

  const events = useAgentEvents(active);
  const jobs = useJobs(agent?.projectId);
  const job = jobs.find((j) => j.id === agent?.jobId) ?? null;
  const labels = useAgentLabels();
  const allPending = usePending();
  const allAlerts = useNeedsAlerts();
  // The agents whose latest reply you haven't ticked read; their tabs say so (Amendment 193).
  const toRead = useToRead();
  // Switching to an agent with nothing waiting closes the panel; answering the last one doesn't.
  // The same count its tab shows (agent/tabs.ts): its requests, and the alerts that name it.
  const needsHere =
    active === null
      ? 0
      : allPending.filter((p) => p.agentId === active).length +
        allAlerts.filter((a) => a.agentIds.includes(active)).length;
  useEffect(() => {
    if (needsHere === 0) setNeedsOpen(false);
  }, [active]);
  // Shared by interrupt, pause and terminate — see StopControls.
  const control = useCommand();
  // What removing it would do to its job, while that confirm is armed (Amendment 89).
  const [ask, setAsk] = useState<string | null>(null);
  // What re-running the agents after it will do, while that confirm is armed (Amendment 102).
  const [rerunAsk, setRerunAsk] = useState<string | null>(null);
  /*
   * The helper whose shut message box you unlocked (Amendment 209), until you leave it: another
   * agent here resets it, and another screen unmounts this one. Not a setting, so it is never kept.
   */
  const [unlocked, setUnlocked] = useState<string | null>(null);
  useEffect(() => setUnlocked(null), [active]);
  const bodyRef = useRef<HTMLDivElement>(null);
  const elapsedMs = useElapsedMs(
    agent ? startedMs(agent, events) : null,
    agent?.endedAt ?? null,
    events,
  );

  /*
   * File names link to Files (F16). The tree is the one Files fetches, and it is what
   * decides whether a path in the prose is a real file or only looks like one.
   */
  const jobId = job?.id ?? null;
  const worktree = job?.worktreePath ?? null;
  const tree = useFileTree(jobId);
  const branchPaths = useFallbackPaths(tree.status === 410 && job?.isolation === 'worktree' ? jobId : null);
  const files = useMemo(() => {
    if (tree.data) return filesIn(tree.data.root);
    return branchPaths.data ? new Set(branchPaths.data.paths) : null;
  }, [tree.data, branchPaths.data]);
  const links = useMemo(
    () => (jobId !== null && worktree !== null ? fileLinks({ id: jobId, worktreePath: worktree }, files) : null),
    [jobId, worktree, files],
  );

  /*
   * Built here rather than in <Transcript> because "fold all" needs the replies' keys
   * too (Amendment 33).
   */
  const worktreePath = links?.worktreePath ?? '';
  const turns = useMemo(() => buildTranscript(events, worktreePath), [events, worktreePath]);
  const replies = useMemo(() => replyKeys(turns), [turns]);
  /*
   * An agent that may start helpers is sent their report as an auto turn, and in its
   * transcript those start folded (Amendment 164). `helperCap` is what the daemon checks
   * before it sends one (`#takeHelperReport`), so it is every agent that can get one.
   */
  const orchestrator = (agent?.helperCap ?? 0) > 0;
  const startFolded = useMemo(() => startFoldedKeys(turns, orchestrator), [turns, orchestrator]);
  const folds = useFolds();
  const unfolds = useUnfolds();
  const activityOpen = useActivityOpen();
  /*
   * A reply you haven't ticked read stays open, "fold all" or not, and one you ticked starts
   * folded (Amendment 193); so "fold all" folds the rest, and back to the fold is where a read
   * one goes. It folds every turn's activity too, and "unfold all" opens it.
   */
  const acks = useReplyAcks();
  const streaming = agent?.status === 'working';
  const read = useMemo(
    () => (active === null ? { read: [], unread: [] } : replyStates(turns, streaming, active, acks)),
    [turns, streaming, active, acks],
  );
  // What "mark all read" ticks (Amendment 200): the unread replies here, and the latest if it is.
  const replySeq = agent?.replySeq;
  const unticked = useMemo(
    () => (active === null ? { seqs: [], keys: [] } : toTick(turns, streaming, active, acks, replySeq)),
    [turns, streaming, active, acks, replySeq],
  );
  const foldable = useMemo(() => replies.filter((k) => !read.unread.includes(k)), [replies, read]);
  const byDefault = useMemo(() => [...startFolded, ...read.read], [startFolded, read]);
  const agentTurns = useMemo(() => turns.filter((t) => t.who === 'agent').map((t) => t.key), [turns]);
  const shownOpen = (k: string): boolean =>
    active !== null && (read.unread.includes(k) || !shownFolded({ folds, unfolds }, active, k, byDefault.includes(k)));
  const anyOpen =
    active !== null &&
    (foldable.some(shownOpen) || agentTurns.some((k) => shownOpen(k) && isFolded(activityOpen, active, k)));

  /*
   * Where to scroll (F15; the decision is `scrollIntent` in scroll.ts). Arriving lands on
   * the latest reply; after that, the stream is followed only while you're reading the
   * bottom of it.
   *
   * A layout effect, so the jump happens before paint and the top never flashes.
   * `fromBottom` is kept on every scroll and after every jump, so a change is judged by
   * where you were before it arrived.
   */
  const landedOn = useRef<string | null>(null);
  const fromBottom = useRef(0);
  // New events arrived below you while you were reading further up.
  const [behind, setBehind] = useState(false);
  const eventCount = events.length;
  const lastSeq = events.at(-1)?.seq ?? 0;
  const hasPane = agent !== null;

  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const intent = scrollIntent({
      landedOn: landedOn.current,
      agentId: active,
      eventCount,
      fromBottom: fromBottom.current,
    });
    if (intent === 'stay') {
      if (landedOn.current === active && eventCount > 0) setBehind(true);
      return;
    }
    el.scrollTop = el.scrollHeight;
    fromBottom.current = 0;
    if (intent === 'jump') landedOn.current = active;
    setBehind(false);
  }, [active, eventCount, lastSeq, hasPane]);

  const onScroll = useCallback(() => {
    const el = bodyRef.current;
    if (!el) return;
    fromBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (fromBottom.current < FOLLOW_PX) setBehind(false);
  }, []);

  const toLatest = useCallback(() => {
    const el = bodyRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    setBehind(false);
  }, []);

  // Its name, as the navigator and its tab show it (Amendment 232); before the return for no agent, as a hook.
  const label = useAgentLabel(agent);
  const sync = useInstructionRows(agent);
  const instructionStatus = sync.rows.find(r => r.agentId === agent?.id && r.jobId === agent?.jobId)?.status ?? undefined;
  // An Actions step in the transcript unfolds to the whole Action (Action #9): found by its # in this agent's project.
  const actionLookup = useMemo(() => {
    const groups = projects.find((p) => p.id === agent?.projectId)?.actions ?? [];
    return (n: number): ActionDetail | null => {
      for (const g of groups) {
        const item = g.items.find((i) => i.number === n);
        if (item) return { item, group: g.name };
      }
      return null;
    };
  }, [projects, agent?.projectId]);
  if (!agent) {
    return (
      <div className="fl-screen">
        <div className="fl-pane">
          <div className="fl-empty">
            <p className="fl-empty-h">No agent selected.</p>
            <p>Pick a lane on the Project screen, or an agent row on the Fleet grid.</p>
          </div>
        </div>
      </div>
    );
  }

  const project = projects.find((p) => p.id === agent.projectId);
  const siblings = agents.filter((a) => a.jobId === agent.jobId);
  const pending = allPending.filter((p) => p.agentId === agent.id);
  const shown = shownStatus(agent, pending);
  /*
   * Paused by you, or by anything but the model (Amendment 205): filled in --idle, with the time
   * it resumes at. One paused waiting for the model keeps its own display (Amendment 192).
   */
  const modelWait = allAlerts.some((a) => isOutage(a) && a.agentIds.includes(agent.id));
  const asleep = shown === 'paused' && pausedChip(agent, modelWait) !== null;
  const key = asleep ? 'pause' : STATUS_KEY[shown];
  const action = currentAction(agent, events, pending, dependencyNames(agent, siblings, labels));

  const elapsed = elapsedMs === null ? null : fmtElapsed(elapsedMs);
  /*
   * Over its daily budget (Amendments 124, 129): a warning, and only that (Amendment 180), so
   * it works on however far past it goes. Not once stopped: nothing is coming back to spend.
   */
  const budgetNow = budgetOf(agent);
  const overBudget = budgetNow?.state === 'over' && agent.status !== 'stopped';
  // A helper's message box is shut, pointing at its orchestrator, until you unlock it (Amendment 209).
  const lockOf = lockedBy(agent, agents, unlocked);

  const exportTranscript = () => {
    const blob = new Blob([JSON.stringify(events, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${project?.name ?? 'agent'}-${agent.role}-transcript.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // Newest job first (Amendment 49), the way the Project screen lists them.
  const jobOrder = [...jobs].sort((x, y) => Date.parse(y.createdAt) - Date.parse(x.createdAt)).map((j) => j.id);
  const tabs = agentTabs(agents, agent.projectId, jobOrder, allPending, allAlerts);

  return (
    <div className="fl-screen ag-command-screen">
      <div className="fl-pane">
        {/*
         * One tab per agent in this project (Amendment 49). Only with more than one: a
         * single tab is a label that repeats the header.
         */}
        {tabs.length > 1 && (
          <div className="ag-tabs" role="tablist" aria-label={`Agents in ${project?.name ?? 'this project'}`}>
            {tabs.map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={t.id === agent.id}
                className={`ag-tab${t.id === agent.id ? ' is-on' : ''}${t.needs > 0 ? ' is-need' : ''}${t.newJob ? ' is-newjob' : ''}${t.orchestrator ? ' is-orch' : ''}`}
                title={`${
                  t.needs > 0 ? `${t.label} — ${t.needs === 1 ? 'needs you' : `${t.needs} things need you`}` : `${t.label} — ${STATUS_WORD[t.status]}`
                }${t.orchestrator ? ' · orchestrator: starts the others' : ''}${t.budget ? ` · ${t.budget.pct}% of its daily budget${t.budget.state === 'ok' ? '' : ' — over'}` : ''}`}
                onClick={() => {
                  const target = agents.find((a) => a.id === t.id);
                  if (target && t.id !== agent.id) openAgent(target);
                }}
              >
                <Dot status={t.status} />
                {/* Who made its model (Amendment 208). */}
                <SourceMark agent={agents.find((a) => a.id === t.id)} />
                {t.label}
                {sync.rows.filter(r => r.agentId === t.id).map(r => <SyncLabel key={r.agentId} row={r} />)}
                {/* The orchestrator of an orchestrated stack (Amendment 128). */}
                {t.orchestrator && <OrchestratorMark short />}
                {/* Filled, the same look as the status Tag (Amendment 94); working
                    already pulses via the Dot above. Its latest reply, until you tick it
                    read, whatever it is doing now (Amendment 193, of 105's finished). */}
                {/* An agent you paused, filled in --idle, with when it resumes (Amendment 205). */}
                {t.paused && <span className="ag-tab-tag is-pause">{t.paused}</span>}
                {toRead.has(t.id) && <span className="ag-tab-tag">to read</span>}
                {/* How full its budget is, along the foot of the tab, in the daily meter's colours (Amendment 125). */}
                {t.budget && (
                  <span className="ag-tab-bar" data-tone={t.budget.tone} aria-hidden="true">
                    <i style={{ width: `${Math.round(t.budget.fraction * 100)}%` }} />
                  </span>
                )}
                {/* The count opens that agent with its Needs you panel (Amendment 108); the
                    rest of the tab only switches agent. */}
                {t.needs > 0 && (
                  <span
                    className="ag-tab-need"
                    title="Open what is waiting on you, beside the transcript"
                    onClick={(e) => {
                      e.stopPropagation();
                      const target = agents.find((a) => a.id === t.id);
                      if (target && t.id !== agent.id) openAgent(target);
                      setNeedsOpen(true);
                    }}
                  >
                    {t.needs}
                  </span>
                )}
              </button>
            ))}
          </div>
        )}
        <div className={`fl-panehead has-proj ${projClass(projectColors(projects).get(agent.projectId))}`}>
          <button
            type="button"
            className="ui-crumb ag-crumb is-agent"
            title={`${project?.name ?? agent.projectId} / ${label}`}
            onClick={() => openProject(agent.projectId)}
          >
            {project?.name ?? agent.projectId}
            <i>/</i>
            <b title={label !== agent.role ? `${label} · ${agent.role}` : undefined}>{label}</b>
          </button>
          <div className="ag-header-settings">
            {(!agent.provider || agent.provider === 'claude' || agent.provider === 'codex') &&
              <InstructionSync key={'sync-' + agent.id} agent={agent} project={project?.name ?? agent.projectId} data={sync} />}
            <EditAgent key={agent.id} agent={agent} status={instructionStatus} />
          </div>
          <div className="ag-header-tools" role="group" aria-label="Agent status and actions">
            <Dot status={shown} />
            <Tag tone={key}>
              {asleep && agent.resumeAt ? pausedPill(agent) : STATUS_WORD[shown]}
              {elapsed && agent.status !== 'queued' && !(asleep && agent.resumeAt) ? ` · ${elapsed}` : ''}
            </Tag>
            {agent.blockMode && <Tag tone="need">{agent.blockMode}</Tag>}
            {needsHere > 0 && (
              <button
                type="button"
                className="ui-tag t-need atn-needs-btn"
                aria-pressed={needsOpen}
                title={needsOpen ? 'Close the needs you panel' : 'Answer it here, beside the transcript'}
                onClick={() => setNeedsOpen(!needsOpen)}
              >
                needs you · {needsHere}
              </button>
            )}
            {overBudget && (
              <Tag tone="need">
                <span title="A warning only: nothing stops it">over today's budget</span>
              </Tag>
            )}
            {/* Who made its model, as its tab and its navigator row show it (Amendment 208). */}
            <SourceMark agent={agent} />
            <span className="ag-model" title={agent.model}>
              {agent.model.replace(/^claude-/, '')}
            </span>
            <ProviderBadge provider={agent.provider} />

            <div className="fl-panehead-r">
              <button
                type="button"
                className="fl-btn is-ghost"
                aria-pressed={details && !needsOpen}
                title={details && !needsOpen ? 'Hide the details panel (i)' : 'Show the details panel (i)'}
                onClick={toggleDetails}
              >
                {/* Names the panel, and the arrow says which way it will go. */}
                {details && !needsOpen ? (
                  <>
                    details <span aria-hidden="true">⇥</span>
                  </>
                ) : (
                  <>
                    <span aria-hidden="true">⇤</span> details
                  </>
                )}
              </button>
              {/*
               * While terminate or remove is armed, the header is the decision: its confirm
               * needs the room, and these can wait (Amendment 89).
               */}
              {ask === null && rerunAsk === null && <ReadAllButton agentId={agent.id} tick={unticked} />}
              {ask === null && rerunAsk === null && replies.length > 0 && (
                <button
                  type="button"
                  className="fl-btn is-ghost"
                  title={anyOpen ? 'Fold your messages and every reply you have read to one line, and every turn to its latest step' : 'Unfold every reply, and every step'}
                  onClick={() => {
                    updateFoldState((s) =>
                      anyOpen ? foldEvery(s, agent.id, foldable, byDefault) : unfoldEvery(s, agent.id, byDefault),
                    );
                    updateActivityOpen((f) => (anyOpen ? unfoldAll(f, agent.id) : foldAll(f, agent.id, agentTurns)));
                  }}
                >
                  <Chevron open={anyOpen} />
                  {anyOpen ? 'fold all' : 'unfold all'}
                </button>
              )}
              {ask === null && rerunAsk === null && (
                <>
                  <button type="button" className="fl-btn is-ghost" onClick={exportTranscript}>
                    ⤓ export
                  </button>
                  <button
                    type="button"
                    className="fl-btn is-danger"
                    disabled={control.busy || ENDED.has(agent.status) || agent.status === 'paused'}
                    onClick={() => void control.run('Interrupting', () => interruptAgent(agent.id))}
                  >
                    ⎋ {control.busy ? 'working…' : 'interrupt'}
                  </button>
                </>
              )}
              <RerunControl agent={agent} events={events} cmd={control} hidden={ask !== null} onAsk={setRerunAsk} />
              {rerunAsk === null && <StopControls agent={agent} events={events} cmd={control} onAsk={setAsk} />}
            </div>
          </div>
        </div>

        <DeploymentStatus key={`${agent.id}:${commandId ?? ''}`} agentId={agent.id} receipt={commandId} />
        {(ask ?? rerunAsk) && <div className="ag-notice is-banner t-warn" role="status">{ask ?? rerunAsk}</div>}
        {control.notice && (
          <div className={`ag-notice is-banner t-${control.notice.tone}`} onClick={control.dismiss}>
            {control.notice.text}
          </div>
        )}

        {/* Waiting to be tried again because the model couldn't be reached (Amendment 123). */}
        <Reconnect agent={agent} events={events} cmd={control} />

        {pending.length > 0 && (
          <button
            type="button"
            className="ag-blocked"
            onClick={() => setNeedsOpen(true)}
          >
            <span className="ui-lab">Waiting on you</span>
            <span className="ag-blocked-act">
              {action.head} <b>{action.subject}</b>
            </span>
            <span className="ag-blocked-go">answer →</span>
          </button>
        )}

        <div className="fl-panebody" ref={bodyRef} onScroll={onScroll}>
          <LastAsk events={events} />
          <ActionLookup.Provider value={actionLookup}>
            <Transcript
              turns={turns}
              agentId={agent.id}
              role={label}
              streaming={streaming}
              links={links}
              startFolded={startFolded}
            />
          </ActionLookup.Provider>
          {/*
            * Without it, the follow rule's restraint reads as "nothing is happening":
            * you scrolled up, and the agent kept talking below you.
            */}
          {behind && (
            <button type="button" className="ag-latest" onClick={toLatest}>
              ↓ latest
            </button>
          )}
        </div>

        {/*
          * Drag to resize (Amendment 25). The composer grew a mode row and a
          * guardrail row, and a fixed height meant the thing you are typing into is
          * the thing with least room. The handle sets a height in px and the
          * transcript above takes what is left, because the transcript is the part
          * that can scroll. Dragging up grows it, hence `grow={-1}`.
          */}
        <Splitter
          orientation="horizontal"
          size={composerH}
          min={COMPOSER_MIN}
          max={COMPOSER_MAX}
          grow={-1}
          onSize={(h) => setComposerH(clampH(h))}
          onReset={() => setComposerH(COMPOSER_DEFAULT)}
          label="Resize the composer"
        />

        {/* Reply, or a terminal in this agent's folder (Amendments 58, 112). */}
        <div className="ag-bottom-tabs" role="tablist">
          <button type="button" role="tab" className="ag-bottom-tab" aria-selected={bottomTab === 'reply'} onClick={() => setBottomTab('reply')}>
            reply
          </button>
          <button type="button" role="tab" className="ag-bottom-tab" aria-selected={bottomTab === 'terminal'} onClick={() => setBottomTab('terminal')}>
            ›_ terminal
          </button>
          <button type="button" role="tab" className="ag-bottom-tab" aria-selected={bottomTab === 'setup'} onClick={() => setBottomTab('setup')}>
            setup
          </button>
        </div>
        <div className="ag-composer-wrap" style={{ height: `${composerH}px` }}>
          {bottomTab === 'terminal' ? <TermPanel agent={agent} /> : bottomTab === 'setup' ? <AgentSetup key={agent.id} agent={agent} /> : lockOf ? (
            <HelperLock orchestrator={lockOf} onOpen={() => openAgent(lockOf)} onUnlock={() => setUnlocked(agent.id)} />
          ) : (
            <Composer key={agent.id} agent={agent} status={instructionStatus} />
          )}
        </div>
      </div>

      {/* The Needs you panel takes the details' place while it's open (Amendment 108). */}
      {needsOpen ? (
        <NeedsPanel agent={agent} onClose={() => setNeedsOpen(false)} />
      ) : (
        details && <Inspector agent={agent} job={job} events={events} elapsedMs={elapsedMs} links={links} />
      )}
    </div>
  );
}
