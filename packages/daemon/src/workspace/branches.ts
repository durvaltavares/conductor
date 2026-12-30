/**
 * A project's branches: list them against the default branch, merge them into it, commit
 * a branch's uncommitted work, push, fetch (Amendment 109, ADR 0008), remove the ones
 * that are merged (Amendment 143), and pull or rebase one (N3).
 *
 * The first code in the daemon that writes history and talks to a remote, so it is
 * deliberately narrow:
 *   - every call goes through `git()` (execFile, never a shell), with fixed argument lists;
 *   - a branch name is used only after it is found in `for-each-ref refs/heads`, a name
 *     starting with '-' is refused before that, and every ref is passed fully qualified
 *     (`refs/heads/<name>`) and after `--` where git takes it, so no name can become an option;
 *   - nothing is ever forced: push names an explicit `src:dst` refspec without '+', so a
 *     configured `remote.origin.push = +…` is never used, and there is no `--force` anywhere;
 *     a branch is deleted with `branch -d`, never `-D`, and only local branches ever are;
 *     pull only fast-forwards, and a pushed branch that was rebased is refused at push;
 *   - fetch never prunes;
 *   - every mutating action holds `branches:<repoRoot>` so two never interleave.
 *
 * Nothing newer than git 2.30 is used.
 */

import { execFile } from 'node:child_process';
import { internal } from '../session/checkpoint.js';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import type {
  BranchTargetSource,
  BranchAction,
  BranchActionResult,
  BranchCommit,
  BranchesResponse,
  BranchInfo,
  BranchMergePreview,
} from '@conductor/shared';
import { GitError, git, gitBoth, gitOk, isRepo, listWorktrees, repoRoot } from './git.js';
import { KeyedLock } from './lock.js';

const exec = promisify(execFile);

/** Push and fetch give up after this long: a remote that never answers is a 504. */
export const REMOTE_TIMEOUT_MS = 60_000;

/** `log target..branch` is cut at this many commits. */
const COMMITS_MAX = 20;

/** Git calls in flight at once while listing. A repo can have a hundred job branches. */
const LIST_CONCURRENCY = 8;

/** A refusal with its HTTP status, `{ error, detail }` on the wire. */
export class BranchError extends Error {
  readonly status: number;
  readonly detail: string | undefined;
  constructor(status: number, message: string, detail?: string) {
    super(message);
    this.name = 'BranchError';
    this.status = status;
    this.detail = detail;
  }
}

/** What the store knows of a branch: the job it belongs to, and whether an agent is on it. */
export type BranchLookup = (branch: string) => { jobId: string | null; live: boolean };

/** One of the project's jobs, as `delete` needs it (Amendment 143). */
export interface BranchJob {
  id: string;
  branch: string;
  worktreePath: string;
  /** An agent of it is working, blocked or queued. */
  live: boolean;
}

/**
 * The store's side of `delete` (Amendment 143), supplied by the route so this file stays
 * narrow: the project's jobs, and removing one exactly as DELETE /api/jobs/:jobId does
 * (`Supervisor.deleteJob`: the job row and its agents go, the events table keeps their
 * transcripts, and the workspace is forgotten, not closed).
 */
export interface BranchJobs {
  jobs: () => BranchJob[];
  forgetJob: (jobId: string) => Promise<void>;
  /**
   * Amendment 219's clean-up, which keeps the job: stop watching its folder and mark its
   * workspace removed, as `workspace().close` does, before the folder goes. Never throws.
   * Absent where there is no workspace service; the folder is still removed.
   */
  closeJob?: (jobId: string) => Promise<void>;
  disposable?: (job: BranchJob) => boolean;
  withFileLock?: <T>(jobId: string, operation: () => Promise<T>) => Promise<T>;
}

export interface BranchRepo {
  projectId: string;
  /** The repo's top level. */
  root: string;
  /**
   * The project's own folder — `set_default`'s checkout runs here (Amendment 117). Usually
   * the same as `root`; kept apart in case the project was added below the repo's top level.
   */
  path: string;
  /** The branch everything is drawn against: `resolveTarget`'s answer. */
  target: string;
  /** Where it came from. */
  targetFrom?: BranchTargetSource;
  lookup: BranchLookup;
  /**
   * Whether an `in_place` or `branch` job of this project has a live agent right now
   * (Amendment 117): `set_default`'s checkout is refused while this is true, since both
   * isolations work directly in `path`. In another of the project's repos (N4), whether
   * an agent that can reach it is (`project-repo.ts`).
   */
  rootLive: boolean;
  protectedBranches?: readonly string[];
  /** Store `branch` as the project's default, and mark it chosen (Amendment 117). */
  setDefault: (branch: string) => void;
  /** The project's jobs, and how to forget one (Amendment 143). */
  jobs: BranchJobs;
}

/** No jobs, and nothing to forget: `openRepo`'s default, for a caller that has no store. */
const NO_JOBS: BranchJobs = {
  jobs: () => [],
  forgetJob: async (jobId) => {
    throw new BranchError(500, 'jobs cannot be removed here', jobId);
  },
};

const locks = new KeyedLock();

/**
 * Branches rebased here while they had an upstream, by `<root>\0<name>` (N3). Until one is
 * pushed, a listing marks it `rebased` while it has diverged from that upstream, and Push
 * refuses it: the push would need a force. In memory: after a restart the remote's own
 * rejection is what a push gets.
 */
const rebasedSincePush = new Set<string>();
const rebasedKey = (root: string, name: string): string => `${root}\0${name}`;

/** What a pushed branch's rebase means for its next push (N3), in the confirm and in Push's refusal. */
export const FORCE_SENTENCE =
  "this branch is pushed; after rebasing, the next push needs a force, which Conductor never does — you'd do it yourself";

/**
 * The repo a project's path is in, or a 400, with the branch to draw against resolved.
 * `recorded` is the project's `defaultBranch`; `chosen` is the one you picked on the screen;
 * `defaultBranchSet`, `rootLive` and `setDefault` are Amendment 117's, from the store and
 * the project's jobs — this file stays narrow and never touches either itself.
 */
export async function openRepo(
  projectId: string,
  path: string,
  recorded: string,
  lookup: BranchLookup,
  chosen: string | null = null,
  defaultBranchSet = false,
  rootLive = false,
  setDefault: (branch: string) => void = () => {},
  jobs: BranchJobs = NO_JOBS,
): Promise<BranchRepo> {
  if (!(await isRepo(path))) throw new BranchError(400, 'not a git repo', path);
  const root = await repoRoot(path);
  const { target, from } = await resolveTarget(root, recorded, chosen, defaultBranchSet);
  return { projectId, root, path, target, targetFrom: from, lookup, rootLive, setDefault, jobs };
}

/**
 * Which branch to draw everything against (Amendment 113). The project's `defaultBranch` is
 * whatever was checked out when it was added, and is never updated by name — only
 * `setDefaultBranch` (Amendment 117) changes it, from the screen's "Make default". So, the
 * first of these that exists as a local branch:
 *
 *   1. the one you chose on the screen (`chosen`);
 *   2. the recorded one, when it was set on purpose (`defaultBranchSet`, Amendment 117);
 *   3. origin's default branch, from `refs/remotes/origin/HEAD` (set by clone, or by
 *      `git remote set-head origin -a`);
 *   4. the recorded one anyway — most often just captured at add time;
 *   5. `main`, then `master`;
 *   6. what the repo's own folder has checked out.
 *
 * With no local branch at all (a repo with no commits) it is the recorded one, from `project`.
 */
export async function resolveTarget(
  root: string,
  recorded: string,
  chosen: string | null,
  defaultBranchSet = false,
): Promise<{ target: string; from: BranchTargetSource }> {
  const local = new Set(
    (await git(root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']))
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean),
  );
  if (chosen && local.has(chosen)) return { target: chosen, from: 'chosen' };
  if (defaultBranchSet && local.has(recorded)) return { target: recorded, from: 'project' };
  const originHead = (await git(root, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']).catch(() => '')).trim();
  const fromOrigin = originHead.startsWith('origin/') ? originHead.slice('origin/'.length) : '';
  if (fromOrigin && local.has(fromOrigin)) return { target: fromOrigin, from: 'origin' };
  if (local.has(recorded)) return { target: recorded, from: 'project' };
  for (const name of ['main', 'master']) if (local.has(name)) return { target: name, from: 'main' };
  const head = (await git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => '')).trim();
  if (head && local.has(head)) return { target: head, from: 'head' };
  const any = [...local][0];
  return any ? { target: any, from: 'head' } : { target: recorded, from: 'project' };
}

// ─────────────────────────────────────────────────────────────────────────────
// Parsing the request
// ─────────────────────────────────────────────────────────────────────────────

/** A `BranchAction` from a request body, or a 400 saying what is wrong with it. */
export function parseBranchAction(raw: unknown): BranchAction {
  const body = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const action = body['action'];
  const branchOf = (): string => {
    const b = body['branch'];
    if (typeof b !== 'string' || b.length === 0) throw new BranchError(400, 'branch is required');
    if (b.startsWith('-')) throw new BranchError(400, 'not a branch name', b);
    return b;
  };
  switch (action) {
    case 'merge': {
      const branch = branchOf();
      const into = body['into'];
      if (into === undefined || into === null) return { action, branch };
      if (typeof into !== 'string' || into.length === 0) throw new BranchError(400, 'into must be a branch name');
      if (into.startsWith('-')) throw new BranchError(400, 'not a branch name', into);
      return { action, branch, into };
    }
    case 'push':
    case 'pull':
      return { action, branch: branchOf() };
    case 'rebase': {
      const branch = branchOf();
      const onto = body['onto'];
      if (onto === undefined || onto === null) return { action, branch };
      if (typeof onto !== 'string' || onto.length === 0) throw new BranchError(400, 'onto must be a branch name');
      if (onto.startsWith('-')) throw new BranchError(400, 'not a branch name', onto);
      return { action, branch, onto };
    }
    case 'commit': {
      const branch = branchOf();
      const message = body['message'];
      if (typeof message !== 'string' || message.trim().length === 0) {
        throw new BranchError(400, 'a commit needs a message');
      }
      return { action, branch, message: message.trim() };
    }
    case 'merge_all':
    case 'fetch':
      return { action };
    case 'set_default': {
      const branch = branchOf();
      const checkout = body['checkout'];
      if (checkout !== undefined && typeof checkout !== 'boolean') {
        throw new BranchError(400, 'checkout must be a boolean');
      }
      return { action, branch, checkout: checkout === true };
    }
    case 'delete': {
      const branch = branchOf();
      const forgetJob = body['forgetJob'];
      if (forgetJob !== undefined && typeof forgetJob !== 'boolean') throw new BranchError(400, 'forgetJob must be a boolean');
      return forgetJob === true ? { action, branch, forgetJob: true } : { action, branch };
    }
    case 'clean_merged': {
      const forgetJobs = body['forgetJobs'];
      if (forgetJobs !== undefined && typeof forgetJobs !== 'boolean') throw new BranchError(400, 'forgetJobs must be a boolean');
      return forgetJobs === true ? { action, forgetJobs: true } : { action };
    }
    default:
      throw new BranchError(
        400,
        'unknown action',
        'one of merge, merge_all, commit, push, fetch, pull, rebase, set_default, delete, clean_merged',
      );
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Listing
// ─────────────────────────────────────────────────────────────────────────────

interface Ref {
  name: string;
  head: string;
  at: string;
  /** Full ref, `refs/remotes/origin/x`; '' when none is configured. */
  upstream: string;
  upstreamShort: string;
  subject: string;
}

const heads = (name: string): string => `refs/heads/${name}`;

function iso(raw: string): string {
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? raw : d.toISOString();
}

async function readRefs(root: string): Promise<Ref[]> {
  const out = await git(root, [
    'for-each-ref',
    '--format=%(refname)%00%(objectname)%00%(committerdate:iso-strict)%00%(upstream)%00%(upstream:short)%00%(subject)',
    'refs/heads',
  ]);
  const refs: Ref[] = [];
  for (const line of out.split('\n')) {
    if (!line) continue;
    const [refname = '', head = '', at = '', upstream = '', upstreamShort = '', ...rest] =
      line.split('\0');
    if (!refname.startsWith('refs/heads/')) continue;
    refs.push({
      name: refname.slice('refs/heads/'.length),
      head,
      at: iso(at),
      upstream,
      upstreamShort,
      subject: rest.join('\0'),
    });
  }
  return refs;
}

/**
 * The branch names under `refs/remotes/origin`, as last fetched (nothing fetches here),
 * without `origin/HEAD` (Amendment 139). Empty for a repo with no origin.
 */
async function originNames(root: string): Promise<string[]> {
  const out = await git(root, ['for-each-ref', '--format=%(refname)', 'refs/remotes/origin']);
  const prefix = 'refs/remotes/origin/';
  return out
    .split('\n')
    .filter((l) => l.startsWith(prefix))
    .map((l) => l.slice(prefix.length))
    .filter((n) => n.length > 0 && n !== 'HEAD');
}

/**
 * Origin's web page (Amendment 248): `https://host/owner/repo` for an https, `ssh://` or
 * `git@host:` remote, `.git` dropped; null for a local path or anything else. A user or token
 * in an https remote is left out. An SSH host is what `hostOf` makes of it: `ssh -G` reads an
 * alias (`Host work.github.com`) to its real host.
 */
export async function remoteWebUrl(url: string, hostOf: (alias: string) => Promise<string> = sshHostname): Promise<string | null> {
  const page = (base: string, path: string): string | null => {
    const repo = path.replace(/\/+$/, '').replace(/\.git$/i, '');
    return /^[\w.-]+(\/[\w.-]+)+$/.test(repo) ? `${base}/${repo}` : null;
  };
  const web = /^(https?):\/\/(?:[^@/]*@)?([^@/]+)\/(.+)$/i.exec(url);
  if (web) return page(`${web[1]!.toLowerCase()}://${web[2]}`, web[3]!);
  const ssh = /^ssh:\/\/(?:[^@/]*@)?([\w.-]+)(?::\d+)?\/(.+)$/i.exec(url) ?? /^(?:[^@/:]*@)?([\w.-]+):(?!\/)(.+)$/.exec(url);
  if (!ssh) return null;
  const host = await hostOf(ssh[1]!);
  return page(`https://${host === 'ssh.github.com' ? 'github.com' : host}`, ssh[2]!);
}

/** The host `ssh` would connect to for `alias`, or `alias` itself when it can't say. */
async function sshHostname(alias: string): Promise<string> {
  try {
    const { stdout } = await exec('ssh', ['-G', alias], { timeout: 3_000 });
    return /^hostname (\S+)\r?$/m.exec(stdout)?.[1] ?? alias;
  } catch {
    return alias;
  }
}

/** Origin's branches with no local branch of the same name, sorted (Amendment 139). Pure. */
export function remoteOnlyNames(origin: readonly string[], local: readonly string[]): string[] {
  const have = new Set(local);
  return [...new Set(origin)].filter((n) => !have.has(n)).sort((a, b) => a.localeCompare(b));
}

/** `rev-list --left-right --count a...b` → [left only, right only]. */
async function leftRight(root: string, a: string, b: string): Promise<[number, number]> {
  const out = (await git(root, ['rev-list', '--left-right', '--count', `${a}...${b}`, '--'])).trim();
  const [l = '0', r = '0'] = out.split(/\s+/);
  return [Number(l) || 0, Number(r) || 0];
}

async function mergeBase(root: string, a: string, b: string): Promise<string | null> {
  try {
    return (await git(root, ['merge-base', a, b])).trim() || null;
  } catch {
    return null; // unrelated histories
  }
}

async function commitsOn(root: string, target: string, b: string): Promise<BranchCommit[]> {
  const out = await git(root, [
    'log',
    '--format=%H%x00%cI%x00%s',
    '-n',
    String(COMMITS_MAX),
    `${target}..${b}`,
    '--',
  ]);
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [sha = '', at = '', ...subject] = line.split('\0');
      return { sha, at: iso(at), subject: subject.join('\0') };
    });
}

/** Files changed and not committed, untracked included; null when the checkout is unreadable. */
async function uncommitted(path: string): Promise<number | null> {
  try {
    return (await git(path, ['status', '--porcelain'])).split('\n').filter(Boolean).length;
  } catch {
    return null;
  }
}

/** No tracked changes: what a merge needs. Untracked files don't count; git won't overwrite them. */
async function trackedClean(path: string): Promise<boolean> {
  return (await git(path, ['status', '--porcelain', '-uno'])).trim().length === 0;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** Where each branch is checked out. Prunable entries (the folder is gone) are skipped. */
async function checkouts(root: string): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  for (const w of await listWorktrees(root)) {
    if (w.branch && !w.prunable && !map.has(w.branch)) map.set(w.branch, w.path);
  }
  return map;
}

/** What `path` has checked out right now (Amendment 117); null when detached. */
async function rootBranchOf(path: string): Promise<string | null> {
  return (await git(path, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => '')).trim() || null;
}

export async function listBranches(repo: BranchRepo): Promise<BranchesResponse> {
  const { root, target } = repo;
  const [refs, where, remotes, rootBranch, rootClean, origin, remoteUrl] = await Promise.all([
    readRefs(root),
    checkouts(root),
    git(root, ['remote']),
    rootBranchOf(repo.path),
    trackedClean(repo.path).catch(() => undefined),
    originNames(root),
    git(root, ['remote', 'get-url', 'origin']).then((url) => remoteWebUrl(url.trim()), () => null),
  ]);
  const hasTarget = refs.some((r) => r.name === target);
  const targetRef = heads(target);

  const branches = await mapLimit(refs, LIST_CONCURRENCY, async (r): Promise<BranchInfo> => {
    const ref = heads(r.name);
    const isTarget = r.name === target;
    let ahead = 0;
    let behind = 0;
    let forkedAt: string | null = null;
    let commits: BranchCommit[] = [];
    if (hasTarget && !isTarget) {
      [[behind, ahead], forkedAt, commits] = await Promise.all([
        leftRight(root, targetRef, ref),
        mergeBase(root, targetRef, ref),
        commitsOn(root, targetRef, ref),
      ]);
    } else if (isTarget) {
      forkedAt = r.head;
    }

    let upstream: BranchInfo['upstream'] = null;
    // A configured upstream whose remote branch is gone reads as "not on origin".
    if (r.upstream && (await gitOk(root, ['rev-parse', '--verify', '--quiet', r.upstream]))) {
      const [a, b] = await leftRight(root, ref, r.upstream);
      upstream = { ref: r.upstreamShort || r.upstream, ahead: a, behind: b };
    }

    const path = where.get(r.name);
    const count = path ? await uncommitted(path) : null;
    const { jobId, live } = repo.lookup(r.name);
    const rebased = upstream !== null && upstream.behind > 0 && rebasedSincePush.has(rebasedKey(root, r.name));
    return {
      name: r.name,
      head: r.head,
      subject: r.subject,
      at: r.at,
      isTarget,
      ahead,
      behind,
      forkedAt,
      commits,
      worktree: path && count !== null ? { path, uncommitted: count } : null,
      jobId,
      live,
      upstream,
      ...(rebased ? { rebased: true as const } : {}),
    };
  });

  branches.sort((a, b) => {
    if (a.isTarget !== b.isTarget) return a.isTarget ? -1 : 1;
    if (a.at !== b.at) return a.at < b.at ? 1 : -1;
    return a.name.localeCompare(b.name);
  });

  const targetPath = hasTarget ? where.get(target) : undefined;
  let targetCheckout: BranchesResponse['targetCheckout'] = null;
  if (targetPath) {
    try {
      targetCheckout = { path: targetPath, clean: await trackedClean(targetPath) };
    } catch {
      targetCheckout = null;
    }
  }

  return {
    projectId: repo.projectId,
    target,
    ...(repo.targetFrom ? { targetFrom: repo.targetFrom } : {}),
    remote: remotes.split('\n').some((l) => l.trim() === 'origin') ? 'origin' : null,
    remoteUrl,
    targetCheckout,
    branches,
    rootBranch,
    ...(rootClean !== undefined ? { rootClean } : {}),
    rootLive: repo.rootLive,
    remoteOnly: remoteOnlyNames(origin, refs.map((r) => r.name)),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Actions
// ─────────────────────────────────────────────────────────────────────────────

function known(state: BranchesResponse, name: string): BranchInfo {
  if (name.startsWith('-')) throw new BranchError(400, 'not a branch name', name);
  const b = state.branches.find((x) => x.name === name);
  if (!b) throw new BranchError(400, 'no such branch', name);
  return b;
}

function refuseLive(b: BranchInfo): void {
  if (b.live) {
    throw new BranchError(409, 'an agent is working on this branch', `${b.name}: wait for it to finish or stop it`);
  }
}

/** Where a merge runs, or the reason it can't. */
function mergeCheckout(state: BranchesResponse): string {
  const target = state.branches.find((b) => b.isTarget);
  if (!target || !state.targetCheckout) {
    throw new BranchError(409, `${state.target} isn't checked out`, `check out ${state.target} somewhere first`);
  }
  // An agent working in place on the target would have the merge land under it.
  refuseLive(target);
  if (!state.targetCheckout.clean) {
    throw new BranchError(
      409,
      `${state.target}'s checkout has changes`,
      `commit or discard the tracked changes in ${state.targetCheckout.path} first`,
    );
  }
  return state.targetCheckout.path;
}

/**
 * Where a merge into `into` would run, or the reason it can't (Amendment 110). The target
 * is `mergeCheckout`. Any other branch merges in the worktree it is checked out in: a
 * branch checked out nowhere is refused rather than checked out for the occasion, so a
 * merge never moves anyone's files but the branch's own.
 */
async function intoCheckout(state: BranchesResponse, into: BranchInfo): Promise<string> {
  if (into.isTarget) return mergeCheckout(state);
  if (!into.worktree) {
    throw new BranchError(409, `${into.name} isn't checked out`, `a merge lands in a checkout: check ${into.name} out somewhere first`);
  }
  refuseLive(into);
  if (!(await trackedClean(into.worktree.path))) {
    throw new BranchError(
      409,
      `${into.name}'s checkout has changes`,
      `commit or discard the tracked changes in ${into.worktree.path} first`,
    );
  }
  return into.worktree.path;
}

/** The branch a merge goes into: `into` when named, else the target. */
function intoOf(state: BranchesResponse, into: string | undefined): BranchInfo {
  if (into !== undefined) return known(state, into);
  const target = state.branches.find((b) => b.isTarget);
  if (!target) throw new BranchError(409, `${state.target} isn't checked out`, `there is no branch called ${state.target}`);
  return target;
}

interface MergePlan {
  from: BranchInfo;
  into: BranchInfo;
  ahead: number;
  behind: number;
  related: boolean;
}

/**
 * What a merge of `branch` into `into` checks before it needs a checkout, in the order the
 * refusals are given. The POST and the preview both come here, so the preview's reason is
 * the sentence the merge would answer with.
 */
async function planMerge(
  root: string,
  state: BranchesResponse,
  branch: string,
  intoName: string | undefined,
): Promise<MergePlan> {
  const from = known(state, branch);
  const into = intoOf(state, intoName);
  if (from.name === into.name) throw new BranchError(400, `can't merge ${into.name} into itself`);
  refuseLive(from);
  // Against the target the listing has counted already; against any other branch, count now.
  if (into.isTarget) return { from, into, ahead: from.ahead, behind: from.behind, related: from.forkedAt !== null };
  const [[behind, ahead], base] = await Promise.all([
    leftRight(root, heads(into.name), heads(from.name)),
    mergeBase(root, heads(into.name), heads(from.name)),
  ]);
  return { from, into, ahead, behind, related: base !== null };
}

/** The refusals that come after the checkout's: nothing to merge, nothing in common. */
function refuseEmpty(p: MergePlan): void {
  if (p.ahead === 0) throw new BranchError(409, 'nothing to merge', `${p.into.name} already has every commit on ${p.from.name}`);
  if (!p.related) throw new BranchError(409, 'unrelated histories', `${p.from.name} shares no history with ${p.into.name}`);
}

/**
 * The files merging `from` into `into` would conflict in, worked out in the object store
 * with `merge-tree --write-tree` (git 2.38): no checkout, no index, nothing to undo. [] for
 * a clean merge; null when this git is older and can't say. Only the preview uses it, so
 * the merge itself still needs nothing newer than 2.30.
 */
async function conflictsOf(root: string, into: string, from: string): Promise<string[] | null> {
  try {
    await git(root, ['merge-tree', '--write-tree', '--name-only', '--no-messages', heads(into), heads(from)]);
    return [];
  } catch (err) {
    // Exit 1 is "it would conflict": the tree id, then one conflicted path per line.
    if (err instanceof GitError && err.code === 1 && err.stdout) {
      const files: string[] = [];
      for (const line of err.stdout.split('\n').slice(1)) {
        if (!line) break;
        if (!files.includes(line)) files.push(line);
      }
      return files;
    }
    return null;
  }
}

/** What merging `branch` into `into` (the target when absent) would do (Amendment 110). Reads only. */
export async function previewMerge(
  repo: BranchRepo,
  branch: string,
  into: string | undefined,
): Promise<BranchMergePreview> {
  if (!branch) throw new BranchError(400, 'branch is required');
  if (branch.startsWith('-')) throw new BranchError(400, 'not a branch name', branch);
  if (into !== undefined && into.startsWith('-')) throw new BranchError(400, 'not a branch name', into);
  const state = await listBranches(repo);
  const p = await planMerge(repo.root, state, branch, into || undefined);
  const commits = p.into.isTarget ? p.from.commits : await commitsOn(repo.root, heads(p.into.name), heads(p.from.name));
  let reason: string | null = null;
  try {
    await intoCheckout(state, p.into);
    refuseEmpty(p);
  } catch (err) {
    if (!(err instanceof BranchError)) throw err;
    reason = err.detail ? `${err.message} — ${err.detail}` : err.message;
  }
  const conflicts = p.ahead === 0 ? [] : p.related ? await conflictsOf(repo.root, p.into.name, p.from.name) : null;
  return { branch: p.from.name, into: p.into.name, ahead: p.ahead, behind: p.behind, commits, conflicts, reason };
}

type MergeOutcome = { sha: string } | { conflict: string[] };

async function mergeOne(cwd: string, target: string, branch: string, revision?: string): Promise<MergeOutcome> {
  try {
    await git(cwd, [
      'merge',
      '--no-ff',
      '--no-edit',
      '--no-overwrite-ignore',
      '-m',
      `Merge branch '${branch}' into ${target}`,
      '--',
      revision ?? heads(branch),
    ]);
  } catch (err) {
    const files = (await git(cwd, ['diff', '--name-only', '--diff-filter=U']).catch(() => ''))
      .split('\n')
      .filter(Boolean);
    // Undo whatever the merge left, conflict or not, so the checkout is as it was.
    if (await gitOk(cwd, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'])) {
      await git(cwd, ['merge', '--abort']);
    }
    if (files.length > 0) return { conflict: files };
    throw err;
  }
  return { sha: (await git(cwd, ['rev-parse', 'HEAD'])).trim() };
}

/** Commits on `branch` that the target doesn't have, counted now (an earlier merge may include them). */
async function aheadNow(root: string, target: string, branch: string): Promise<number> {
  return (await leftRight(root, heads(target), heads(branch)))[1];
}

function sshEnv(): Record<string, string> {
  // SSH must not stop to ask for a passphrase; keys come from the agent, as in a terminal.
  return process.env['GIT_SSH_COMMAND'] ? {} : { GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' };
}

function remoteOf(state: BranchesResponse): string {
  if (!state.remote) throw new BranchError(409, 'the repo has no origin', 'add a remote called origin first');
  return state.remote;
}

const REJECTED = /\[rejected\]|\[remote rejected\]|non-fast-forward|fetch first|failed to push/;

/** A push or fetch failure, in the ADR's codes. */
function remoteFailure(err: unknown, what: 'push' | 'fetch'): never {
  if (err instanceof GitError) {
    if (err.timedOut) {
      throw new BranchError(504, `${what} timed out`, `no answer from the remote in ${REMOTE_TIMEOUT_MS / 1000}s`);
    }
    if (what === 'push' && REJECTED.test(err.stderr)) {
      throw new BranchError(409, 'the push was rejected', err.stderr.trim());
    }
  }
  throw err;
}

function said(out: { stdout: string; stderr: string }): string {
  return [out.stdout.trim(), out.stderr.trim()].filter(Boolean).join('\n');
}

const commits = (n: number): string => `${n} commit${n === 1 ? '' : 's'}`;

/**
 * Where a pull or a rebase runs (N3): the branch's own checkout, with nothing working on it
 * and no tracked changes. A branch checked out nowhere is refused, as a merge into it is.
 */
async function ownCheckout(b: BranchInfo, what: 'pull' | 'rebase'): Promise<string> {
  refuseLive(b);
  if (!b.worktree) {
    throw new BranchError(409, `${b.name} isn't checked out`, `a ${what} runs in its checkout: check ${b.name} out somewhere first`);
  }
  if (!(await trackedClean(b.worktree.path))) {
    throw new BranchError(409, `${b.name}'s checkout has changes`, `commit or discard the tracked changes in ${b.worktree.path} first`);
  }
  return b.worktree.path;
}

/**
 * Pull (N3): fetch the branch's remote (never pruning), then fast-forward it to its upstream
 * in its own checkout. Never a merge commit, never a rebase: a branch that has diverged is
 * refused, and you choose.
 */
async function pullOne(root: string, b: BranchInfo): Promise<Omit<BranchActionResult, 'branches'>> {
  const cwd = await ownCheckout(b, 'pull');
  if (!b.upstream) throw new BranchError(409, `${b.name} has no upstream`, 'there is nothing to pull from: push it first');
  const remote = (await git(root, ['config', '--get', `branch.${b.name}.remote`]).catch(() => '')).trim();
  let fetched = '';
  // '.' is a local upstream: nothing to fetch.
  if (remote && remote !== '.') {
    try {
      fetched = said(await gitBoth(root, ['fetch', '--no-prune', '--', remote], { env: sshEnv(), timeoutMs: REMOTE_TIMEOUT_MS }));
    } catch (err) {
      remoteFailure(err, 'fetch');
    }
  }
  // `refs/heads/x@{upstream}` doesn't resolve, and `x@{upstream}` could name a tag; the
  // upstream's own full refname is unambiguous.
  const up = (await git(root, ['for-each-ref', '--format=%(upstream)', '--', heads(b.name)])).trim();
  if (!up || !(await gitOk(root, ['rev-parse', '--verify', '--quiet', up]))) {
    throw new BranchError(409, `${b.name} has no upstream`, `${b.upstream.ref} is gone from its remote`);
  }
  const [ahead, behind] = await leftRight(root, heads(b.name), up);
  if (behind === 0) throw new BranchError(409, 'nothing to pull', `${b.name} already has every commit on ${b.upstream.ref}`);
  if (ahead > 0) {
    throw new BranchError(
      409,
      'diverged — merge or rebase',
      `${b.name} has ${commits(ahead)} ${b.upstream.ref} doesn't, and ${b.upstream.ref} has ${commits(behind)} it doesn't`,
    );
  }
  const out = await gitBoth(cwd, ['merge', '--ff-only', '--', up]);
  const sha = (await git(cwd, ['rev-parse', 'HEAD'])).trim();
  return { ok: true, merged: [], sha, output: [fetched, said(out)].filter(Boolean).join('\n') };
}

/**
 * Rebase (N3): replay `b`'s commits onto `onto` in `b`'s own checkout. On a conflict the
 * rebase is aborted, so the checkout is as it was, and the files are reported as a merge's
 * are. A branch with an upstream is rebased too; it is then remembered, so its next push is
 * refused with `FORCE_SENTENCE` rather than sent to be rejected.
 */
async function rebaseOne(root: string, b: BranchInfo, onto: BranchInfo): Promise<Omit<BranchActionResult, 'branches'>> {
  if (onto.name === b.name) throw new BranchError(400, `can't rebase ${b.name} onto itself`);
  const cwd = await ownCheckout(b, 'rebase');
  const [[behind], base] = await Promise.all([
    leftRight(root, heads(onto.name), heads(b.name)),
    mergeBase(root, heads(onto.name), heads(b.name)),
  ]);
  if (base === null) throw new BranchError(409, 'unrelated histories', `${b.name} shares no history with ${onto.name}`);
  if (behind === 0) throw new BranchError(409, 'nothing to rebase', `${b.name} already has every commit on ${onto.name}`);
  let output: string;
  try {
    output = said(await gitBoth(cwd, ['rebase', '--no-autostash', '--', heads(onto.name)]));
  } catch (err) {
    const files = (await git(cwd, ['diff', '--name-only', '--diff-filter=U']).catch(() => ''))
      .split('\n')
      .filter(Boolean);
    // Undo whatever the rebase left, conflict or not, so the checkout is as it was.
    await gitOk(cwd, ['rebase', '--abort']);
    if (files.length > 0) return { ok: false, merged: [], into: onto.name, conflict: { branch: b.name, files } };
    throw err;
  }
  if (b.upstream) rebasedSincePush.add(rebasedKey(root, b.name));
  const sha = (await git(cwd, ['rev-parse', 'HEAD'])).trim();
  return { ok: true, merged: [], into: onto.name, sha, ...(output ? { output } : {}) };
}

// ─────────────────────────────────────────────────────────────────────────────
// Deleting a merged branch (Amendment 143)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The refusal for a branch whose job's agents could still be resumed. A `done` job's agent
 * can be messaged again, and it then needs its folder: removing a done job's worktree once
 * broke a user's agent (9 Oct; Amendment 114 is what that agent saw). So a job's folder and
 * branch only go when the job goes too, and only when asked.
 */
export function ownedSentence(jobId: string): string {
  return `job ${jobId}'s agents can still be messaged, and they need this folder; remove the job, or choose 'forget the job too'`;
}

interface Deleted {
  branch: string;
  forgot: string[];
  output: string;
}

/**
 * Remove one merged branch and its worktree, or refuse with one plain sentence (409 unless
 * said). Every check runs before anything changes, in this order: the target; the project
 * folder's own branch; not merged into the target; what `git branch -d` would judge it by;
 * uncommitted files in its folder; a live agent; a job that owns it with `jobs` 'refuse'. Then:
 * the owning jobs are removed ('forget'), or kept with their workspaces closed ('keep',
 * Amendment 219's clean-up), `git worktree remove -- <path>` (never `--force`, so git refuses a
 * dirty folder itself too), `git worktree prune`, and `git branch -d -- <name>` (never `-D`).
 * Nothing here talks to a remote.
 */
async function checkDelete(repo: BranchRepo, state: BranchesResponse, name: string, jobsMode: 'refuse' | 'forget' | 'keep', preparingJobId?: string) {
  const b = known(state, name);
  const target = state.target;
  if (b.isTarget) throw new BranchError(409, `${b.name} is the branch everything is compared with; it isn't deleted here`);

  // Read the checkouts again rather than trusting `worktree`, which is null when the folder
  // couldn't be read, and a branch checked out anywhere can't be deleted.
  const where = await checkouts(repo.root);
  const path = where.get(b.name) ?? null;
  if (state.rootBranch === b.name || path === repo.path || path === repo.root) {
    throw new BranchError(409, `${b.name} is checked out in the project's own folder (${repo.path}); switch that folder to another branch first`);
  }

  if (!state.branches.some((x) => x.isTarget)) throw new BranchError(409, `there is no ${target} to check ${b.name} against, so it isn't known to be merged`);
  if (b.forkedAt === null) throw new BranchError(409, `${b.name} shares no history with ${target}, so it isn't merged into it`);
  if (b.ahead > 0) {
    throw new BranchError(409, `${b.name} has ${b.ahead} commit${b.ahead === 1 ? '' : 's'} ${target} doesn't; it isn't merged, and git branch -d would refuse it`);
  }
  // `git branch -d` judges by the branch's upstream when it has one, else by HEAD where it
  // runs: it runs in the target's checkout, so HEAD is the target, unless that isn't
  // checked out. Ask the same question first, so it can't refuse after the folder went.
  const cwd = state.targetCheckout?.path ?? repo.root;
  if (b.upstream && b.upstream.ahead > 0) {
    throw new BranchError(409, `${b.name} has ${b.upstream.ahead} commit${b.upstream.ahead === 1 ? '' : 's'} ${b.upstream.ref} doesn't, and git branch -d checks against it; push it first`);
  }
  if (!b.upstream && !(await gitOk(cwd, ['merge-base', '--is-ancestor', heads(b.name), 'HEAD']))) {
    throw new BranchError(409, `git branch -d judges by what ${cwd} has checked out, and that doesn't have all of ${b.name}; check ${target} out there first`);
  }

  if (path) {
    const n = await uncommitted(path);
    if (n === null) throw new BranchError(409, `${path} can't be read, so it isn't known to be clean`);
    if (n > 0) throw new BranchError(409, `${path} has ${n} uncommitted file${n === 1 ? '' : 's'} (untracked ones count); commit or discard ${n === 1 ? 'it' : 'them'} first`);
  }

  // The jobs it belongs to: by branch, and any whose folder is the one that would go.
  const jobs = repo.jobs.jobs().filter((j) => j.branch === b.name || (path !== null && j.worktreePath === path));
  if (b.jobId && !jobs.some((j) => j.id === b.jobId)) jobs.push({ id: b.jobId, branch: b.name, worktreePath: path ?? '', live: b.live });
  const ownPreview = jobsMode === 'keep' && jobs.length === 1 && jobs[0]?.id === preparingJobId;
  const live = jobs.find((j) => j.live);
  if (!ownPreview && (b.live || live)) {
    throw new BranchError(409, `an agent is working on ${b.name}${live ? ` (job ${live.id})` : ''}; wait for it to finish or stop it`);
  }
  const owner = jobs[0];
  if (owner && jobsMode === 'refuse') throw new BranchError(409, ownedSentence(owner.id));

  if (jobsMode === 'keep') {
    if (repo.protectedBranches?.includes(name)) throw new BranchError(409, `${name} is a protected branch`);
    if (jobs.length !== 1 || (path !== null && jobs[0]?.worktreePath !== path)) {
      throw new BranchError(409, `${name} has no exclusive disposable job worktree`);
    }
    if (!ownPreview && repo.jobs.disposable && !repo.jobs.disposable(jobs[0]!)) throw new BranchError(409, `${name} has pending work or uncertain workspace provenance`);
    if (path) await checkDisposableWorktree(path);
  }
  return { b, path, cwd, jobs };
}

/** Read only. Refuse even ignored, nested, or otherwise unverified work. */
export async function checkDisposableWorktree(path: string): Promise<void> {
  // Git status can hide changes on skip-worktree or assume-unchanged paths.
  const tracked = await git(path, ['ls-files', '-v', '-z']);
  if (tracked.split('\0').some((file) => /^[Sa-z] /.test(file)) ||
      (await git(path, ['ls-files', '--stage', '-z'])).split('\0').some((file) => file.startsWith('160000 '))) {
    throw new BranchError(409, `${path} contains hidden index entries or submodules`);
  }
  if (await git(path, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored', '--ignore-submodules=none'])) {
    throw new BranchError(409, `${path} contains modified, untracked or ignored files`);
  }
  // The dry-run also notices empty directories and nested repositories.
  if (await git(path, ['clean', '-n', '-d', '-x'])) throw new BranchError(409, `${path} contains files or directories outside the commit`);
}

export async function previewSafeCleanup(repo: BranchRepo, branch: string, preparingJobId?: string): Promise<void> {
  await checkDelete(repo, await listBranches(repo), branch, 'keep', preparingJobId);
}

async function deleteOne(repo: BranchRepo, state: BranchesResponse, name: string, jobsMode: 'refuse' | 'forget' | 'keep', guard?: () => Promise<void>): Promise<Deleted> {
  const { b, path, cwd, jobs } = await checkDelete(repo, state, name, jobsMode);
  await guard?.();
  // Explicit job deletion uses its existing route. Safe cleanup keeps the record.
  const forgot: string[] = [];
  for (const j of jobs) {
    if (jobsMode === 'keep') continue;
    await repo.jobs.forgetJob(j.id);
    forgot.push(j.id);
  }
  if (path && existsSync(path)) {
    const remove = async () => {
      if (jobsMode === 'keep') {
        if (repo.jobs.disposable && !repo.jobs.disposable(jobs[0]!)) throw new BranchError(409, 'Workspace ownership or activity changed.');
        await checkDisposableWorktree(path);
      }
      try {
        await git(repo.root, ['worktree', 'remove', '--', path]);
      } catch (err) {
        if (err instanceof GitError) throw new BranchError(409, `git wouldn't remove ${path}; the branch stays`, err.stderr.trim() || undefined);
        throw err;
      }
    };
    if (jobsMode === 'keep' && repo.jobs.withFileLock) await repo.jobs.withFileLock(jobs[0]!.id, remove);
    else await remove();
  }
  if (jobsMode === 'keep') {
    for (const j of jobs) await repo.jobs.closeJob?.(j.id);
    if ((await git(repo.root, ['rev-parse', heads(b.name)])).trim() !== b.head ||
        !await gitOk(repo.root, ['merge-base', '--is-ancestor', heads(b.name), heads(state.target)])) {
      throw new BranchError(409, `${b.name} or its integration target changed; the branch was kept`);
    }
  } else await git(repo.root, ['worktree', 'prune']);
  try {
    const out = await gitBoth(cwd, ['branch', '-d', '--', b.name]);
    return { branch: b.name, forgot, output: said(out) };
  } catch (err) {
    if (err instanceof GitError) throw new BranchError(409, `git branch -d refused ${b.name}`, err.stderr.trim() || undefined);
    throw err;
  }
}

/** A refusal as the one sentence `kept` carries. */
function why(err: unknown): string {
  if (err instanceof BranchError) return err.detail ? `${err.message}: ${err.detail}` : err.message;
  if (err instanceof GitError) return `git failed: ${err.stderr.trim() || err.message}`;
  return err instanceof Error ? err.message : String(err);
}

/** The branches clean_merged tries, oldest tip first: every one but the target with nothing the target lacks. */
export function mergedBranches(state: BranchesResponse): BranchInfo[] {
  return state.branches
    .filter((b) => !b.isTarget && b.ahead === 0 && b.forkedAt !== null)
    .sort((a, b) => (a.at !== b.at ? (a.at < b.at ? -1 : 1) : a.name.localeCompare(b.name)));
}

/**
 * Amendment 219's when-done clean-up: remove a job's merged branch and its folder and KEEP the job
 * and its agents, done, so their transcripts and sessions stay and a message to one puts the
 * folder back (`Supervisor.restoreFolder`). Every check `delete` makes is made, so an unmerged
 * branch is refused with its sentence and `git branch -d` is never `-D`. Daemon-internal, not a
 * wire action: from the Branches screen, a job-owned branch still goes only with its job.
 */
export async function cleanUpMerged(repo: BranchRepo, branch: string, guard?: () => Promise<void>): Promise<BranchActionResult> {
  return locks.run(`branches:${repo.root}`, async () => {
    const d = await deleteOne(repo, await listBranches(repo), branch, 'keep', guard);
    return { ok: true, merged: [], removed: [d.branch], forgotJobs: [], ...(d.output ? { output: d.output } : {}), branches: await listBranches(repo) };
  });
}

/** Run one action under the repo's lock, and answer with the state after it. */
export async function branchAction(repo: BranchRepo, action: BranchAction, guard?: () => Promise<void>, revision?: string): Promise<BranchActionResult> {
  return locks.run(`branches:${repo.root}`, async () => {
    const before = await listBranches(repo);
    await guard?.();
    const result = await act(repo, before, action, revision);
    return { ...result, branches: await listBranches(repo) };
  });
}

async function act(
  repo: BranchRepo,
  state: BranchesResponse,
  action: BranchAction,
  revision?: string,
): Promise<Omit<BranchActionResult, 'branches'>> {
  const { root, target } = repo;

  switch (action.action) {
    case 'merge': {
      const p = await planMerge(root, state, action.branch, action.into);
      const cwd = await intoCheckout(state, p.into);
      refuseEmpty(p);
      const into = p.into.name;
      if (revision !== undefined && revision !== p.from.head) throw new BranchError(409, `${p.from.name} changed after confirmation`);
      const out = await mergeOne(cwd, into, p.from.name, revision);
      if ('conflict' in out) return { ok: false, merged: [], into, conflict: { branch: p.from.name, files: out.conflict } };
      return { ok: true, merged: [p.from.name], into, sha: out.sha };
    }

    case 'merge_all': {
      const cwd = mergeCheckout(state);
      const queue = state.branches
        .filter((b) => !b.isTarget && !b.live && b.ahead > 0 && b.forkedAt !== null)
        .sort((a, b) => (a.at !== b.at ? (a.at < b.at ? -1 : 1) : a.name.localeCompare(b.name)));
      const merged: string[] = [];
      let sha: string | undefined;
      for (const b of queue) {
        if ((await aheadNow(root, target, b.name)) === 0) continue;
        const out = await mergeOne(cwd, target, b.name);
        if ('conflict' in out) {
          return { ok: false, merged, conflict: { branch: b.name, files: out.conflict }, ...(sha ? { sha } : {}) };
        }
        merged.push(b.name);
        sha = out.sha;
      }
      return { ok: true, merged, ...(sha ? { sha } : {}) };
    }

    case 'commit': {
      const b = known(state, action.branch);
      refuseLive(b);
      if (!b.worktree) throw new BranchError(409, `${b.name} isn't checked out`, 'there is no worktree to commit from');
      const message = action.message.trim();
      if (!message) throw new BranchError(400, 'a commit needs a message');
      const cwd = b.worktree.path;
      if (b.worktree.uncommitted === 0) throw new BranchError(409, 'nothing to commit', `${b.name} has no uncommitted changes`);
      const entries = (await git(cwd, ['status','--porcelain=v1','-z','--no-renames','-uall'])).split('\0').filter(Boolean);
      if (entries.some(e => internal(e.slice(3)) && !e.startsWith('??') || !/^(?:[AMD] | [MD]|\?\?)/.test(e))) {
        throw new BranchError(409, 'Review partially staged, conflicted or internal files before committing.');
      }
      const paths = entries.filter(e => !internal(e.slice(3)) && e[1] !== ' ').map(e => e.slice(3));
      if (paths.length) await git(cwd, ['--literal-pathspecs','add','--',...paths]);
      if (await gitOk(cwd, ['diff', '--cached', '--quiet'])) {
        throw new BranchError(409, 'nothing to commit', `${b.name} has no changes git would commit`);
      }
      await git(cwd, ['commit', '-m', message]);
      return { ok: true, merged: [], sha: (await git(cwd, ['rev-parse', 'HEAD'])).trim() };
    }

    case 'push': {
      const b = known(state, action.branch);
      refuseLive(b);
      const remote = remoteOf(state);
      // Rebased here after it was pushed (N3): only a force would land it, and that is yours.
      const key = rebasedKey(root, b.name);
      const needsForce = (): BranchError => new BranchError(409, `${b.name} was rebased after it was pushed`, FORCE_SENTENCE);
      if (b.rebased) throw needsForce();
      const ref = heads(b.name);
      const args = ['push', ...(b.upstream ? [] : ['-u']), '--', remote, `${ref}:${ref}`];
      try {
        const out = await gitBoth(root, args, { env: sshEnv(), timeoutMs: REMOTE_TIMEOUT_MS });
        rebasedSincePush.delete(key);
        return { ok: true, merged: [], output: said(out) };
      } catch (err) {
        if (rebasedSincePush.has(key) && err instanceof GitError && REJECTED.test(err.stderr)) throw needsForce();
        remoteFailure(err, 'push');
      }
    }

    case 'pull':
      return pullOne(root, known(state, action.branch));

    case 'rebase': {
      const b = known(state, action.branch);
      return rebaseOne(root, b, intoOf(state, action.onto));
    }

    case 'fetch': {
      const remote = remoteOf(state);
      try {
        const out = await gitBoth(root, ['fetch', '--no-prune', '--', remote], {
          env: sshEnv(),
          timeoutMs: REMOTE_TIMEOUT_MS,
        });
        return { ok: true, merged: [], output: said(out) || 'Already up to date.' };
      } catch (err) {
        remoteFailure(err, 'fetch');
      }
    }
    case 'set_default': {
      const b = known(state, action.branch);
      if (action.checkout) {
        if (!(await trackedClean(repo.path))) {
          throw new BranchError(409, `${repo.path} has uncommitted changes`, 'commit or discard the tracked changes there first');
        }
        if (repo.rootLive) {
          throw new BranchError(409, 'an agent is working in the project folder', 'wait for it to finish or stop it, then try again');
        }
        if (b.worktree && b.worktree.path !== repo.path) {
          throw new BranchError(409, `${b.name} is checked out elsewhere`, b.worktree.path);
        }
      }
      // Store it first: even if the checkout below somehow still failed, the pick stands.
      repo.setDefault(b.name);
      // resolveTarget would now put it ahead of origin/HEAD too — ahead of everything but a
      // chosen branch, which still wins. Say so now, so the state right after this answer
      // (returned below, and in the `branches` frame) already draws against it.
      if (repo.targetFrom !== 'chosen') {
        repo.target = b.name;
        repo.targetFrom = 'project';
      }
      if (action.checkout) {
        await git(repo.path, ['switch', '--', b.name]);
      }
      return { ok: true, merged: [] };
    }

    case 'delete': {
      const d = await deleteOne(repo, state, action.branch, action.forgetJob === true ? 'forget' : 'refuse');
      return { ok: true, merged: [], removed: [d.branch], forgotJobs: d.forgot, ...(d.output ? { output: d.output } : {}) };
    }

    case 'clean_merged': {
      // One at a time, each against a fresh listing: removing one job's folder can change
      // what the next one is (a shared folder, a job that owned both).
      const removed: string[] = [];
      const kept: { branch: string; why: string }[] = [];
      const forgotJobs: string[] = [];
      for (const b of mergedBranches(state)) {
        try {
          const now = await listBranches(repo);
          const d = await deleteOne(repo, now, b.name, action.forgetJobs === true ? 'forget' : 'refuse');
          removed.push(d.branch);
          forgotJobs.push(...d.forgot);
        } catch (err) {
          kept.push({ branch: b.name, why: why(err) });
        }
      }
      return { ok: true, merged: [], removed, kept, forgotJobs };
    }
  }
}

/** Pin the source object and use the same configured push endpoint for verification. */
export async function commandRemote(repo: BranchRepo): Promise<string> {
  const urls = (await git(repo.root, ['remote', 'get-url', '--push', '--all', 'origin'])).trim().split('\n');
  if (urls.length !== 1 || !/^(https:\/\/|ssh:\/\/|git@|\/)/.test(urls[0]!)) {
    throw new BranchError(409, 'Configure a single supported origin push endpoint.');
  }
  return urls[0]!;
}

export async function commandRemoteTip(repo: BranchRepo, endpoint: string, branch: string): Promise<string> {
  const ref = heads(branch);
  const out = await git(repo.root, ['ls-remote', '--exit-code', '--refs', '--', endpoint, ref], { env: sshEnv(), timeoutMs: REMOTE_TIMEOUT_MS });
  const [sha, got] = out.trim().split('\t');
  if (!sha || got !== ref) throw new BranchError(409, 'Origin did not report the expected target ref.');
  return sha;
}

/** Publish only an owned job ref. A normal push refuses a divergent remote. */
export async function pushJobRevision(repo: BranchRepo, endpoint: string, item: { name: string; head: string }, guard: () => Promise<void>) {
  await locks.run(`branches:${repo.root}`, async () => {
    if (item.name === repo.target || await commandRemote(repo) !== endpoint) throw new BranchError(409, 'Job target or origin changed.');
    const ref = heads(item.name);
    const options = { env: sshEnv(), timeoutMs: REMOTE_TIMEOUT_MS };
    const current = await git(repo.root, ['ls-remote', '--refs', '--', endpoint, ref], options);
    await guard();
    if (current.trim() !== item.head + '\t' + ref) {
      await git(repo.root, ['-c', 'push.followTags=false', 'push', '--', endpoint, item.head + ':' + ref], options);
    }
    if (await commandRemoteTip(repo, endpoint, item.name) !== item.head) throw new BranchError(409, 'Job branch publication could not be verified.');
    await git(repo.root, ['update-ref', 'refs/remotes/origin/' + item.name, item.head]);
  });
}

export async function pushCommandRevision(repo: BranchRepo, endpoint: string, sha: string, before: string, guard: () => Promise<void>): Promise<void> {
  await locks.run(`branches:${repo.root}`, async () => {
    if (await commandRemote(repo) !== endpoint || await commandRemoteTip(repo, endpoint, repo.target) !== before) {
      throw new BranchError(409, 'Origin changed after the plan was confirmed.');
    }
    await guard();
    await git(repo.root, ['-c', 'push.followTags=false', 'push', '--', endpoint, `${sha}:${heads(repo.target)}`],
      { env: sshEnv(), timeoutMs: REMOTE_TIMEOUT_MS });
    if (await commandRemoteTip(repo, endpoint, repo.target) !== sha) throw new BranchError(409, 'Origin did not verify the pushed revision.');
    // The endpoint is origin's own (checked above): its tracking ref moves to the verified revision, so a
    // when-done push after this one finds nothing left to push (Amendment 251).
    await git(repo.root, ['update-ref', `refs/remotes/origin/${repo.target}`, sha]);
  });
}

/** An exact Git index snapshot for an explicitly reviewed command commit. Read only. */
export async function commandIndex(path: string): Promise<{ raw: string; paths: string[] } | null> {
  const entries = (await git(path, ['ls-files', '-v', '-z'])).split('\0');
  if (entries.some((entry) => /^[Sa-z] /.test(entry))) return null;
  const status = (await git(path, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignore-submodules=none']))
    .split('\0').filter(Boolean);
  if (status.some((entry) => internal(entry.slice(3)) || !/^[AMDT] /.test(entry))) return null;
  const raw = await git(path, ['diff', '--cached', '--raw', '-z', '--no-abbrev', '--no-renames']);
  if (raw.split('\0').some((entry, index) => index % 2 === 0 && /^:(?:160000 \d+|\d+ 160000) /.test(entry))) return null;
  return raw ? { raw, paths: status.map((entry) => entry.slice(3)) } : null;
}

/** Commit only the confirmed index. This path never stages worktree files. */
export async function commitCommandIndex(repo: BranchRepo, item: { path: string; name: string; head: string }, raw: string, guard: () => Promise<void>, review?: () => Promise<{ paths: string[]; raw: string }>): Promise<string> {
  return locks.run(`branches:${repo.root}`, async () => {
    await guard();
    if (review) {
      const snapshot = await review();
      if (snapshot.raw !== raw || !snapshot.paths.length) throw new BranchError(409, 'Owner checkpoint changed before commit.');
      await guard();
      await git(item.path, ['--literal-pathspecs','add','--',...snapshot.paths]);
      const after = await review();
      const contents = (data: string) => JSON.stringify(JSON.parse(data)[2].map(([,path,digest]: string[]) => [path,digest]).sort());
      if (contents(after.raw) !== contents(raw)) throw new BranchError(409, 'Contents changed during staging. Review the preserved index.');
      const index = await commandIndex(item.path);
      if (!index) throw new BranchError(409, 'Could not verify staged files.');
      raw = index.raw;
      await guard();
    }
    if ((await git(item.path, ['symbolic-ref', 'HEAD'])).trim() !== heads(item.name) ||
        (await git(item.path, ['rev-parse', 'HEAD'])).trim() !== item.head ||
        (await commandIndex(item.path))?.raw !== raw) throw new BranchError(409, 'The staged content or branch changed after confirmation.');
    await git(item.path, ['commit', '-m', 'Finalize reviewed changes']);
    const revised = (await git(item.path, ['rev-parse', 'HEAD'])).trim();
    const committed = await git(item.path, ['diff', '--raw', '-z', '--no-abbrev', '--no-renames', item.head, revised]);
    if (committed !== raw || (await git(item.path, ['rev-parse', 'HEAD^'])).trim() !== item.head) {
      throw new BranchError(409, 'The local commit differed from the reviewed index. It was kept for review.');
    }
    return revised;
  });
}
