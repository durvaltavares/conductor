/**
 * The project the screens show (Action #8, Amendment 236): one, chosen in the navigator, or all of them.
 *
 * "The tabs on the top menu should be synced with the left menu panel." Every screen reads this instead of
 * keeping a project picker of its own: Fleet, Project, Actions, Agent, Needs you, Files, Preview, Branches,
 * Metrics, Notes and Repeating. The navigator sets it (a project's name, or All projects at its top), and so
 * does opening a project or one of its agents from anywhere (nav.ts `remember`), so the two never disagree.
 *
 * Kept in this browser (localStorage), so a reload comes back to the same project. `null` is all projects.
 */

import { useSyncExternalStore } from 'react';

export type Scope = string | null;

const KEY = 'conductor.projectScope';

function read(): Scope {
  try {
    const raw = globalThis.localStorage?.getItem(KEY);
    return raw ? raw : null;
  } catch {
    return null;
  }
}

let scope: Scope = read();
const listeners = new Set<() => void>();

export function getScope(): Scope {
  return scope;
}

/** Choose the project the screens show, or `null` for all of them. */
export function setScope(next: Scope): void {
  if (next === scope) return;
  scope = next;
  try {
    if (next) globalThis.localStorage?.setItem(KEY, next);
    else globalThis.localStorage?.removeItem(KEY);
  } catch {
    /* storage off: it lasts the page */
  }
  for (const l of listeners) l();
}

export function onScope(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useScope(): Scope {
  return useSyncExternalStore(onScope, getScope, getScope);
}

/** Whether something of `projectId` is shown under `scope`: everything is, under all projects. */
export function inScope(projectId: string | null | undefined, s: Scope): boolean {
  return s === null || projectId === s;
}

/** The scope a list of projects reads under: a project that has gone since is all of them again. */
export function liveScope(s: Scope, projects: readonly { id: string }[]): Scope {
  return s !== null && projects.some((p) => p.id === s) ? s : null;
}

/** The screens that need one project and say so under all projects, rather than picking one themselves. */
export const ONE_PROJECT_SCREENS = new Set(['project', 'files', 'branches']);
