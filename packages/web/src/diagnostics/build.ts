/**
 * What is running — the daemon's commit and dates, in words.  W0.
 * (Amendment 38)
 *
 * Conductor runs from source, so "the build" is the checkout the daemon started from
 * (daemon/src/build.ts). The web side needs no record of its own: Vite serves what is
 * on disk and reloads itself, while the daemon keeps the code it booted with. The local restart warning stays independent of GitHub.
 *
 * The words are pure and import no CSS, so lib/verify.ts checks them under Node.
 */

import { api } from '../lib/feed.js';

export interface Build {
  version: string;
  commit: string | null;
  branch: string | null;
  committedAt: string | null;
  dirty: boolean;
  startedAt: string;
  node: string;
  /** HEAD now. */
  head: string | null;
  /** HEAD has moved since the daemon started. */
  behind: boolean;
  port?: number;
  revision?: string | null;
  checkout?: { detached: boolean; dirty: boolean } | null;
  updates?: Updates;
}

export function getBuild(): Promise<Build> {
  return api('/api/build');
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const two = (n: number): string => String(n).padStart(2, '0');

/** "29 Sep 2026 11:30", in the viewer's time zone. */
export function fmtWhen(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** "cleanup@34e4579*" — `*` for uncommitted changes, as git prompts write it. */
export function buildTag(b: Build): string {
  if (!b.commit) return `v${b.version}`;
  return `${b.branch ? `${b.branch}@` : ''}${b.commit}${b.dirty ? '*' : ''}`;
}

/** The status bar's hover: everything, one fact per line. */
export function buildTitle(b: Build): string {
  return [
    `Conductor ${b.version}`,
    b.commit ? `commit ${b.commit}${b.dirty ? ' with uncommitted changes' : ''}, made ${fmtWhen(b.committedAt)}` : 'not a git checkout',
    `daemon started ${fmtWhen(b.startedAt)} · node ${b.node}`,
    ...(b.behind ? [behindLine(b)] : []),
  ].join('\n');
}

/** Said only when the daemon is running older code than the checkout. */
export function behindLine(b: Build): string {
  return `The checkout is at ${b.head ?? '?'}, but the daemon is still running ${b.commit ?? '?'}. make restart to run it.`;
}

type Relation = 'same' | 'ahead' | 'behind' | 'diverged' | 'unknown';
export interface Updates {
  main: string | null;
  github?: string;
  repo?: string;
  local: Relation;
  running: Relation;
  checkedAt: string | null;
  error: string | null;
  checking: boolean;
  stale: boolean;
}

export function updateStatus(b: Build | null, unavailable = false) {
  const u = b?.updates;
  const restart = !!b?.behind;
  const unknown = unavailable || !u?.github || u.stale || !!u.error || u.local === 'unknown' || u.running === 'unknown';
  const labels: string[] = [];
  let current = false;
  if (restart) labels.push('Restart needed');
  if (unknown) labels.push(u?.checking ? 'Checking GitHub' : 'GitHub unknown');
  else {
    if (u.local === 'behind') labels.push('Update available');
    if (u.local === 'ahead') labels.push('Local main ahead');
    if (u.local === 'diverged') labels.push('Main diverged');
    if (u.running !== u.local) {
      if (u.running === 'diverged') labels.push('Running diverged');
      if (u.running === 'ahead') labels.push('Running ahead');
      if (u.running === 'behind' && !restart) labels.push('Running behind');
    }
    if (b?.checkout === null) labels.push('Checkout unknown');
    if (b?.dirty || b?.checkout?.dirty) labels.push('Local edits');
    if (!b?.branch || b?.checkout?.detached) labels.push('Detached');
    current = !labels.length;
    if (current) labels.push('Up to date');
  }
  const tone = restart ? 'restart' : unknown ? 'unknown' : u.local === 'behind' ? 'update'
    : current ? 'current' : 'unknown';
  return { tone, text: labels.join(' · ') };
}

export function comparisonLink(b: Build): string | null {
  const { repo, main, github } = b.updates ?? {};
  const base = main && main !== github ? main : b.revision;
  if (!repo || !/^[\w-]+\/[\w.-]+$/.test(repo) || /\/\.{1,2}$/.test(repo) || !base || !github ||
      base === github || ![base, github].every((s) => /^[0-9a-f]{40}$/.test(s))) return null;
  return 'https://github.com/' + repo + '/compare/' + base + '...' + github;
}
