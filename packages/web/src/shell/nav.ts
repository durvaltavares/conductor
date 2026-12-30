/**
 * Navigation and selection.  TRACK B.
 *
 * Screen switching goes through `lib/nav.ts` (Amendment 3) — `navigate()`,
 * `currentRoute()`, `onNavigate()`. Nothing here touches `location.hash`, and
 * nothing hand-rolls a route.
 *
 * Two things this module adds on top:
 *
 *  1. NAMED DESTINATIONS.  `openFiles(job)` rather than a bare string, so a
 *     screen id typed wrong is a compile error at one site instead of a dead
 *     button. Ids for other tracks' screens match their directory names per
 *     CONTRACT's reserved table; main.tsx ignores a hash whose id has no
 *     registered screen, so jumping to Files before Track C lands is a quiet
 *     no-op rather than a blank page.
 *
 *  2. A FALLBACK MEMORY.  Params ride the hash, which is the source of truth and
 *     survives a reload. But pressing `2` for Project sends you there with no
 *     params, and landing on "whatever is first" after you had been looking at
 *     something specific is worse than landing back where you were. So the last
 *     explicit choice is remembered and used ONLY when the hash says nothing —
 *     the "leave my selection alone" policy `useNavParams` leaves to the screen.
 *
 * Reading params is NOT reimplemented here: use `useNavParams` from lib/nav.ts
 * (Amendment 5). It already covers both halves — the mount-time read for arriving
 * from another screen, and the listener for new params while already open.
 */

import type { Agent, DevServer, Job, Project } from '@conductor/shared';
import { navigate, type NavParams } from '../lib/nav.js';
import { writeSetting } from '../lib/settings.js';
import { PROJECTS_ALL_KEY } from './navorder.js';
import { setScope } from './scope.js';

/**
 * Screen ids. Track B's own are definitive; the rest are other tracks' and are
 * their directory names (CONTRACT §3, reserved screen slots).
 */
export const SCREEN = {
  fleet: 'fleet',
  project: 'project',
  agent: 'agent',
  attention: 'attention',
  files: 'files',
  actions: 'actions',
  preview: 'preview',
  branches: 'branches',
  metrics: 'metrics',
  spawn: 'spawn',
  diagnostics: 'diagnostics',
} as const;

// ── fallback memory ─────────────────────────────────────────────────────────

interface Remembered {
  projectId?: string;
  jobId?: string;
  agentId?: string;
}

let remembered: Remembered = {};

function remember(patch: Remembered): void {
  remembered = { ...remembered, ...patch };
  // Opening a project, or one of its agents, from anywhere selects it in the navigator too (Amendment 236).
  if (patch.projectId) setScope(patch.projectId);
}

/** The last thing explicitly opened. Consulted only when the hash is silent. */
export function recall(): Remembered {
  return remembered;
}

/**
 * Say which project is highlighted — the one the Project screen's list shows selected,
 * or the one an Agent screen is showing. Files opens on it (Amendment 44) when the route
 * names no project of its own (Amendment 91), so what you were looking at is what you
 * get, not the first project in the list. Choosing a project inside Files says so too,
 * so the two never disagree about which project is "this one".
 */
export function highlight(projectId: string): void {
  if (remembered.projectId !== projectId) remember({ projectId });
}

/** The screens that take the project in their hash, and are sent it when the navigator's choice changes. */
const PROJECT_PARAM_SCREENS: readonly string[] = ['project', 'actions', 'files', 'branches'];
/** The screens that read the navigator's choice as it is, with nothing in their hash to change. */
const SCOPE_SCREENS: readonly string[] = ['fleet', 'attention', 'preview', 'metrics', 'notes', 'repeating'];

/**
 * The navigator's choice of project, or `null` for all projects (Amendment 236): every screen shows it, so
 * the screen you are on stays and shows that project. The Agent screen opens the project's latest agent
 * (or its Project screen, with none); a screen about no project at all (Settings, Diagnostics, Spawn) opens
 * the project's page, or Fleet for all projects.
 */
export function selectProject(
  projectId: string | null,
  here: { id: string; params: NavParams },
  agents: readonly Pick<Agent, 'id' | 'jobId' | 'projectId'>[],
): void {
  setScope(projectId);
  if (projectId) remembered = { ...remembered, projectId };
  if (here.id === SCREEN.agent) {
    if (!projectId) return;
    const on = agents.find((a) => a.id === here.params['agentId']);
    if (on?.projectId === projectId) return;
    const latest = agents.filter((a) => a.projectId === projectId).at(-1);
    if (latest) openAgent(latest);
    else openProject(projectId);
    return;
  }
  if (here.id === SCREEN.actions && projectId && here.params.allGroups === 'true') {
    openActionGroups(projectId);
    return;
  }
  if (here.id === SCREEN.project && projectId) return openProject(projectId);
  if (PROJECT_PARAM_SCREENS.includes(here.id)) {
    navigate(here.id, projectId ? { projectId } : {});
    return;
  }
  if (SCOPE_SCREENS.includes(here.id)) return;
  if (projectId) openProject(projectId);
  else navigate(SCREEN.fleet);
}

// ── destinations ────────────────────────────────────────────────────────────

export function openProject(projectId: string): void {
  writeSetting(PROJECTS_ALL_KEY, null);
  remember({ projectId });
  navigate(SCREEN.project, { projectId });
}

/** A separate history entry lets Back restore the filtered overview after opening an item. */
export function openActionGroups(projectId: string, fromGroup?: string): void {
  remember({ projectId });
  navigate(SCREEN.actions, { projectId, allGroups: 'true', ...(fromGroup ? { fromGroup } : {}) });
}

/** A project's Actions (Amendment 224), on one of its groups when one is named, and one of its items open. */
export function openActions(projectId: string, groupId?: string, itemId?: string): void {
  remember({ projectId });
  navigate(SCREEN.actions, { projectId, ...(groupId ? { groupId } : {}), ...(itemId ? { itemId } : {}) });
}

export function openAgent(agent: Pick<Agent, 'id' | 'jobId' | 'projectId'>): void {
  remember({ agentId: agent.id, jobId: agent.jobId, projectId: agent.projectId });
  navigate(SCREEN.agent, { agentId: agent.id });
}

/**
 * Track C's screen. Told which job's worktree to show and, optionally, which file in
 * it — worktree-relative, as Files takes it. A transcript's file names are `<a>`s built
 * with `hrefFor` instead (agent/links.ts); this is for callers that aren't links.
 */
export function openFiles(job: Job | null, projectId?: string, path?: string): void {
  const params: NavParams = {};
  if (job) {
    params['jobId'] = job.id;
    params['projectId'] = job.projectId;
    if (path) params['path'] = path;
    remember({ jobId: job.id, projectId: job.projectId });
  } else if (projectId) {
    params['projectId'] = projectId;
  }
  navigate(SCREEN.files, params);
}

/** Track D's screen. Told which dev server to frame. */
export function openPreview(server: DevServer): void {
  remember({ jobId: server.jobId });
  navigate(SCREEN.preview, { jobId: server.jobId });
}

/**
 * The Branches screen (Amendment 109), on one project's branches. Remembered, so pressing
 * `7` again later comes back to the same project.
 */
export function openBranches(projectId: string): void {
  remember({ projectId });
  navigate(SCREEN.branches, { projectId });
}

/** The Metrics screen (Amendment 122): model usage, calls, time and errors. Key `8`. */
export function openMetrics(): void {
  navigate(SCREEN.metrics);
}

/** Track E's queue. */
export function openAttention(): void {
  navigate(SCREEN.attention);
}

/**
 * Needs You, on one alert's card, scrolled into view: what a clicked notification does. Fleet's
 * "not handed off" chip goes to the card with the hand-off box (Amendment 120).
 */
export function openAlert(alertId: string): void {
  navigate(SCREEN.attention, { alertId });
}

/** Track A's spawn screen, optionally pre-aimed at a project. */
export function openSpawn(project?: Project | null): void {
  navigate(SCREEN.spawn, project ? { projectId: project.id } : {});
}
