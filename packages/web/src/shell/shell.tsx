/**
 * The app shell.  TRACK B.
 *
 * main.tsx discovers this by glob (`./＊/shell.tsx`, export `shell: ShellDef`)
 * and drops its fallback chrome the moment this file exists. It hands us the
 * screen nav already rendered, and the active screen as children.
 *
 * Three fixed pieces, in order of importance:
 *
 *  1. THE ATTENTION RAIL.  The one element at the top that ever changes. Dark
 *     means nothing needs you; amber means it does, and how long it has waited.
 *     Everything else up there is inert chrome on purpose — if the rail is the
 *     only thing that can light up, you can trust it from across the room.
 *  2. The screen nav (built by main.tsx, styled here).
 *  3. The status bar: what the daemon is doing and what it is costing.
 *
 * There used to be a fourth, a rail of project pips down the left of every screen. It
 * was a second list of the same projects the Project screen lists by name, so it went
 * (Amendment 43); its needs-you marks moved onto that list's rows.
 *
 * That list is back on every screen, as the project navigator (Navigator.tsx, Amendment
 * 66): one list, not two, since the Project screen no longer draws its own. The top bar
 * gains the two icons that put panels away — the navigator's, always, and the Agent
 * inspector's, only on the Agent screen, because no other screen has a right panel.
 *
 * Under every screen, above the status bar, the Terminal dock (terminal/dock.tsx, Amendment
 * 141): the project's shells, opened and closed with Ctrl-` or the status bar's ▸ terminal.
 */

import type { ShellDef } from '../lib/screens.js';
import { useAlerts, useFeedStatus, useNeedsAlerts, usePending, useProjects, useStatusAlerts, useStatusBar } from '../lib/store.js';
import { alertWord, isOutage } from './describe.js';
import { providerLabel } from '../lib/providers.js';
import { openAttention } from './nav.js';
import { hrefFor, navigate } from '../lib/nav.js';
import { NEEDS_ALL_KEY } from './navorder.js';
import { readSetting, useSetting, writeSetting } from '../lib/settings.js';
import { Navigator, useRoute } from './Navigator.js';
import { DETAILS_KEY, NAV_OPEN_KEY, detailsShown, navShown, rightPanelFor } from './navtree.js';
import { DAILY_KEY, dailyMeter, parseBudget } from './spend.js';
import { useBuild } from '../diagnostics/useBuild.js';
import { buildTitle, updateStatus } from '../diagnostics/build.js';
import { Allowances } from './Allowances.js';
import { useNow } from './clock.js';
import { PauseAll } from './pauseall.js';
import { fmtAge, fmtMoney } from './ui.js';
import { installTheme } from './theme.js';
import type { FeedStatus } from '../lib/feed.js';
import { DockButton, TerminalDock, useDockKey } from '../terminal/dock.js';
import './shell.css';

// Before the first render, so the app never paints in the wrong theme.
installTheme();

// ─────────────────────────────────────────────────────────────────────────────
// The attention rail
// ─────────────────────────────────────────────────────────────────────────────

/**
 * How long each pending request has waited.
 *
 * Deliberately plain wall clock, with no replay anchoring — unlike the sparklines
 * and elapsed times in shell/clock.ts, which anchor to the newest event because a
 * wall-clock window over a recording would report a working agent as flat-lined.
 *
 * The difference is that this number is not ours. The rail is a pointer to Track
 * E's queue, and Track E ages requests against wall clock; two different answers
 * to "how long has web-ui been waiting" in one viewport is a worse bug than an
 * implausible duration in a fixture. Live, they are the same number anyway.
 */
function useWaitClock(): number {
  return useNow();
}

/**
 * The rail's "N updates" counts every project's, so it opens them where they are (Amendment 239): Needs you
 * with its All projects switch on and its Updates open. It opened the navigator's project alone, where they
 * often weren't, which read as a blank page.
 */
function openUpdates(): void {
  writeSetting(NEEDS_ALL_KEY, 'true');
  navigate('attention', { updates: '1' });
}

function AttentionRail() {
  const pending = usePending();
  // What needs you lights the rail; status (a merge, a budget warning) only says how many, quietly (Amendment 234).
  const alerts = useNeedsAlerts();
  const updates = useStatusAlerts();
  const projects = useProjects();
  const now = useWaitClock();

  if (pending.length === 0 && alerts.length === 0) {
    return (
      <div className="sh-alert is-clear">
        <i className="sh-alert-off" aria-hidden="true" />
        <span>nothing needs you</span>
        {updates.length > 0 ? (
          <button type="button" className="sh-alert-updates" onClick={openUpdates} title="Merges and warnings: status, nothing to do. See them in Needs you.">
            {updates.length} update{updates.length === 1 ? '' : 's'}
          </button>
        ) : (
          <em>every agent is running unattended</em>
        )}
      </div>
    );
  }

  // Oldest first — usePending() already sorts that way, and that is the order
  // they should be answered in.
  const waits = pending.map((p) => ({
    id: p.requestId,
    text: `${p.projectName} · ${fmtAge(now - Date.parse(p.createdAt))}`,
  }));
  // After the waits: a stopped agent doesn't age, and the request is what ⏎ answers.
  const stopped = alerts.map((a) => {
    const project = projects.find((p) => p.id === a.projectId)?.name;
    return { id: a.id, text: project ? `${project} · ${alertWord(a)}` : alertWord(a) };
  });
  const items = [...waits, ...stopped];
  const total = items.length;
  const label = [
    pending.length === 0
      ? null
      : pending.length === 1
        ? '1 agent is waiting on you'
        : `${pending.length} agents are waiting on you`,
    alerts.length === 0 ? null : alerts.length === 1 ? '1 alert' : `${alerts.length} alerts`,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <button
      type="button"
      className="sh-alert is-live"
      onClick={openAttention}
      title={pending.length > 0 ? 'Go to the oldest agent waiting on you' : 'Go to what stopped'}
    >
      <i className="sh-alert-n">{total}</i>
      <span>{label}</span>
      <em>
        {items.slice(0, 3).map((w, i) => (
          <span key={w.id}>
            {i > 0 ? ' / ' : ''}
            {w.text}
          </span>
        ))}
        {total > 3 ? ` / +${total - 3} more` : ''}
        <b>{pending.length > 0 ? ' → answer next ⏎' : ' → see what stopped'}</b>
      </em>
    </button>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Status bar
// ─────────────────────────────────────────────────────────────────────────────

const FEED_WORD: Record<FeedStatus, string> = {
  live: '● Connected',
  fixture: 'Fixture replay',
  connecting: 'Connecting live feed…',
  reconnecting: 'Reconnecting · updates stale',
  error: 'Live feed unavailable · updates stale',
};

function Shortcuts() {
  return (
    <details className="sh-status-menu sh-shortcuts" name="status-bar-details">
      <summary>Shortcuts</summary>
      <div className="sh-status-details">
        <span><kbd>1</kbd>–<kbd>8</kbd> screens</span>
        <span><kbd>⏎</kbd> answer next blocked agent</span>
        <span><kbd>s</kbd> settings</span>
        <span><kbd>d</kbd> diagnostics</span>
        <span><kbd>n</kbd> notes</span>
        <span><kbd>m</kbd> metrics</span>
        <span><kbd>r</kbd> repeating</span>
        <span><kbd>Ctrl-`</kbd> terminal</span>
      </div>
    </details>
  );
}

function DailySpend({ costToday }: { costToday: number }) {
  const budget = parseBudget(useSetting(DAILY_KEY));
  if (budget === null) return <span>{fmtMoney(costToday)} today</span>;

  const m = dailyMeter(costToday, budget);
  return (
    <span className="sh-spend" data-tone={m.tone} title={m.title}>
      <span className="sh-spend-bar" aria-hidden="true">
        <i style={{ width: `${Math.round(m.fraction * 100)}%` }} />
      </span>
      {m.label}
    </span>
  );
}

function StatusBar() {
  const status = useFeedStatus();
  const { slots, costToday } = useStatusBar();
  const { build, note } = useBuild();
  const update = updateStatus(build, !!note);
  // A provider no agent can reach (Amendment 192): its agents wait, and this says so on every screen.
  const down = useAlerts().filter(isOutage);
  return (
    <footer className="sh-statusbar">
      <Shortcuts />
      <DockButton />
      <div className="sh-right">
        <a className="sh-update" data-tone={update.tone} href={hrefFor('diagnostics', { section: 'build' })}
          title={`${build ? buildTitle(build) : 'Conductor'}
${note ?? build?.updates?.error ?? update.text}
Open Diagnostics → Build`}>
          {update.text}
        </a>
        <PauseAll />
        {down.map((a) => (
          <button key={a.id} type="button" className="sh-down" title={`${a.waiting ?? 0} waiting — open Needs You`} onClick={() => openAttention()}>
            ⚠ {providerLabel(a.provider)} down
          </button>
        ))}
        <a className="sh-slot-link" href={hrefFor('metrics', { section: 'slots' })}>
          {slots.used}/{slots.total} agent slots
        </a>
        <DailySpend costToday={costToday} />
        <Allowances live={status === 'live'} />
        <span className="sh-feed" data-status={status} role="status"
          aria-label={`Conductor live updates. ${FEED_WORD[status]}`}
          title="Connection for live Conductor updates. Provider status is shown separately.">
          {FEED_WORD[status]}
        </span>
      </div>
    </footer>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Panel icons (Amendment 66)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A window with its left or right side filled: the panel that side is. Filled when the
 * panel is up, so the icon says what you have, and the title says what a click does.
 */
function PaneIcon({ side, shown, onClick, what }: { side: 'left' | 'right'; shown: boolean; onClick: () => void; what: string }) {
  return (
    <button
      type="button"
      className={`sh-pane is-${side}`}
      aria-pressed={shown}
      onClick={onClick}
      title={`${shown ? 'Hide' : 'Show'} ${what}`}
    >
      <i className={`sh-pane-ico${shown ? ' is-on' : ''}`} aria-hidden="true" />
    </button>
  );
}

/** The navigator's: on every screen. Absent is up, so a first visit has it. */
function NavToggle() {
  const shown = navShown(useSetting(NAV_OPEN_KEY));
  return (
    <PaneIcon
      side="left"
      shown={shown}
      what="the project navigator"
      onClick={() => writeSetting(NAV_OPEN_KEY, navShown(readSetting(NAV_OPEN_KEY)) ? 'hidden' : null)}
    />
  );
}

/**
 * The right panel's, where there is one: only the Agent screen's inspector, through the
 * same setting its own **details** button and `i` write, so all three agree.
 */
function RightToggle({ screen }: { screen: string }) {
  const key = rightPanelFor(screen);
  // Read whatever the screen, so the hooks run in the same order on every one.
  const raw = useSetting(key ?? DETAILS_KEY);
  if (!key) return null;
  const shown = detailsShown(raw);
  return (
    <PaneIcon
      side="right"
      shown={shown}
      what="the details panel"
      onClick={() => writeSetting(key, detailsShown(readSetting(key)) ? 'hidden' : 'shown')}
    />
  );
}

// ─────────────────────────────────────────────────────────────────────────────

function Shell({ children, nav }: { children: React.ReactNode; nav: React.ReactNode }) {
  const screen = useRoute().id;
  const navUp = navShown(useSetting(NAV_OPEN_KEY));
  useDockKey();
  return (
    <div className="sh-root conductor-grid conductor-grain">
      <header className="sh-top">
        <NavToggle />
        <div className="sh-mark">
          <i className="sh-baton" aria-hidden="true" />
          <b>CONDUCTOR</b>
        </div>
        <AttentionRail />
        <nav className="sh-screens">{nav}</nav>
        <RightToggle screen={screen} />
      </header>

      <div className="sh-body">
        {navUp && <Navigator />}
        <div className="sh-screen">{children}</div>
      </div>

      {/* The project's shells, under whichever screen is up (Amendment 141). */}
      <TerminalDock />

      <StatusBar />
    </div>
  );
}

export const shell: ShellDef = { Component: Shell };
