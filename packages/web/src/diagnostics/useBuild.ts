import { useSyncExternalStore } from 'react';
import { api } from '../lib/feed.js';
import { errorText } from '../lib/errors.js';
import { getBuild, type Build } from './build.js';

// The status bar and Diagnostics share a local read. Only Check now requests a remote lookup.
const listeners = new Set<() => void>();
let state: { build: Build | null; note: string | null; busy: boolean } = { build: null, note: null, busy: false };
let timer: number;
let retry: number;
let generation = 0;

function publish(next: typeof state) {
  state = next;
  for (const notify of listeners) notify();
}

export async function refreshBuild(manual = false) {
  if (state.busy) return;
  const request = ++generation;
  if (manual) publish({ ...state, busy: true });
  try {
    const build = await (manual ? api<Build>('/api/build/check', { method: 'POST' }) : getBuild());
    if (request === generation) {
      publish({ build, note: null, busy: false });
      window.clearTimeout(retry);
      if (listeners.size && build.updates?.checking) retry = window.setTimeout(onFocus, 2000);
    }
  } catch (err) {
    if (request === generation) publish({ ...state, note: errorText(err), busy: false });
  }
}

function subscribe(notify: () => void) {
  listeners.add(notify);
  if (listeners.size === 1) {
    timer = window.setInterval(() => void refreshBuild(), 60_000);
    window.addEventListener('focus', onFocus);
  }
  void refreshBuild();
  return () => {
    listeners.delete(notify);
    if (!listeners.size) {
      window.clearInterval(timer);
      window.clearTimeout(retry);
      window.removeEventListener('focus', onFocus);
    }
  };
}
const onFocus = () => void refreshBuild();
export const useBuild = () => useSyncExternalStore(subscribe, () => state);
