/**
 * Screen 7 — Branches (Amendment 109, ADR 0008). A project's local branches drawn against
 * its default branch, and the four things you do to land an agent's work: merge one into
 * main, merge them all, commit what's uncommitted, push to origin. Plus Fetch, and Pull and
 * Rebase onto main (N3), each confirmed; a pushed branch's rebase warns that its next push
 * needs a force, which Conductor never does.
 *
 *   order 65 · hotkey 8 (7 until Amendment 225). Registered by main.tsx's `./＊/route.tsx` glob, like every screen.
 *
 * WHICH PROJECT. The one the route names (`openBranches(projectId)`), else the one you
 * were last on (`recall()`, which the Project and Agent screens keep up to date). The
 * route's own project wins over the remembered one, as in Files (Amendment 91). With
 * neither, the screen says so and lists the projects.
 *
 * WHEN IT RE-READS. On arriving, on the window getting focus back, after every action
 * (from the answer's own `branches`, not a second request), when a `branches` frame names
 * this project (another tab acted), and when this project's jobs or their agents change
 * status, because `live` and new commits follow those.
 *
 * WHAT IT REFUSES. Everything the daemon refuses, said beforehand: see rules.ts. The
 * daemon's 409 still has the last word, and its sentence is shown as it is.
 *
 * WHICH REPO (N4). The project's own folder, unless you pick another of its repos in the
 * header: an extra directory that is a repo, or one nested in either, as Files shows them.
 * Kept while you stay on the project; another project starts from its own folder. Another
 * repo has no default branch or chosen target, and no jobs.
 */

import { useScope } from '../shell/scope.js';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { BranchAction, BranchActionResult, BranchInfo, BranchMergePreview, BranchRepoChoice, BranchesResponse } from '@conductor/shared';
import { branchTargetKey } from '@conductor/shared';
import { useSetting, writeSetting } from '../lib/settings.js';
import { targetFromWords } from './rules.js';
import type { ScreenDef } from '../lib/screens.js';
import { ApiError, errorText } from '../lib/errors.js';
import { useNavParams } from '../lib/nav.js';
import { useAgents, useJobs, useProjects } from '../lib/store.js';
import { SCREEN, highlight, openBranches, recall } from '../shell/nav.js';
import { branchAction, getBranches, previewMerge } from './endpoints.js';
import { BranchGraph } from './graph.js';
import { onBranchesChanged } from './live.js';
import {
  FORCE_SENTENCE,
  FORGET_LABEL,
  checkoutConfirm,
  checkoutReason,
  cleanConfirm,
  cleanLine,
  cleanState,
  commitReason,
  deleteConfirm,
  deleteReason,
  defaultInto,
  defaultMessage,
  intoChoices,
  intoReason,
  makeDefaultReason,
  mergeAllState,
  mergeConfirm,
  mergeable,
  ownRepo,
  ownersIn,
  pullConfirm,
  pullReason,
  pushConfirm,
  previewLine,
  pushReason,
  rebaseConfirm,
  rebaseReason,
  removedText,
  repoChoices,
  repoParam,
  rootLine,
  showCommit,
  showPull,
  showPush,
  showRebase,
} from './rules.js';
import './branches.css';

type Outcome =
  | { kind: 'done'; action: BranchAction['action']; branch: string | null; res: BranchActionResult }
  | { kind: 'error'; label: string; text: string; tone: 'warn' | 'fail' };

type Confirming = 'merge' | 'merge_all' | 'push' | 'pull' | 'rebase' | 'checkout' | 'delete' | 'clean' | null;

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** The project the screen shows: the route's, else the navigator's (Amendment 236); none under all projects. */
function useProjectId(): string | null {
  const routed = useNavParams(SCREEN.branches)['projectId'];
  const scope = useScope();
  return routed ?? scope ?? null;
}

/** The branches of one project's repo, re-read whenever something says they may have changed. */
function useBranches(projectId: string | null, repo: string | null) {
  const [resp, setResp] = useState<BranchesResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  // Answers can come back out of order; only the newest request's counts.
  const seq = useRef(0);

  const load = useCallback(async () => {
    if (!projectId) return;
    const mine = ++seq.current;
    setLoading(true);
    try {
      const next = await getBranches(projectId, repo);
      if (mine !== seq.current) return;
      setResp(next);
      setError(null);
    } catch (err) {
      if (mine !== seq.current) return;
      setError(errorText(err));
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, [projectId, repo]);

  /** An action's answer carries the state after it: take it, and drop any older read in flight. */
  const accept = useCallback((next: BranchesResponse) => {
    seq.current++;
    setResp(next);
    setError(null);
    setLoading(false);
  }, []);

  useEffect(() => {
    setResp(null);
    setError(null);
    void load();
  }, [load]);

  useEffect(() => {
    const onFocus = () => void load();
    addEventListener('focus', onFocus);
    return () => removeEventListener('focus', onFocus);
  }, [load]);

  useEffect(() => onBranchesChanged((id) => id === projectId && void load()), [projectId, load]);

  /*
   * This project's jobs and their agents' statuses. A job's branch appears when it starts,
   * `live` changes with its agents, and an agent finishing is when its commits are there.
   * The first value is the mount, which the effect above already read for.
   */
  const jobs = useJobs(projectId ?? undefined);
  const agents = useAgents();
  const activity = useMemo(() => {
    const ids = new Set(jobs.map((j) => j.id));
    const js = jobs.map((j) => `${j.id}:${j.status}`).join(',');
    const as = agents.filter((a) => ids.has(a.jobId)).map((a) => `${a.id}:${a.status}`).join(',');
    return `${js}|${as}`;
  }, [jobs, agents]);
  const seen = useRef<string | null>(null);
  useEffect(() => {
    const first = seen.current === null;
    seen.current = activity;
    if (!first) void load();
  }, [activity, load]);

  return { resp, error, loading, load, accept };
}

/**
 * What merging the selected branch into `into` would do, asked whenever either changes or
 * the branches are re-read (Amendment 110). Stale answers are dropped; a failed one is
 * null, and the merge's own refusal says why.
 */
function usePreview(
  projectId: string | null,
  repo: string | null,
  branch: string | null,
  into: string,
  resp: BranchesResponse | null,
): BranchMergePreview | null {
  const [preview, setPreview] = useState<BranchMergePreview | null>(null);
  const seq = useRef(0);
  const heads = resp ? resp.branches.map((b) => `${b.name}@${b.head}:${b.worktree?.uncommitted ?? '-'}`).join(',') : '';
  useEffect(() => {
    const mine = ++seq.current;
    setPreview(null);
    if (!projectId || !branch || !into || branch === into) return;
    previewMerge(projectId, branch, into, repo)
      .then((p) => mine === seq.current && setPreview(p))
      .catch(() => mine === seq.current && setPreview(null));
  }, [projectId, repo, branch, into, heads]);
  return preview;
}

function Branches() {
  const projects = useProjects();
  const jobs = useJobs();
  const projectId = useProjectId();
  const project = projects.find((p) => p.id === projectId) ?? null;
  // Which of the project's repos (N4): null is its own folder. Both are kept with the project
  // they're for, so another project starts from its own folder on its very first read, never
  // asking for this one's repo. The choices are the last listing's, so the picker stays even
  // when the repo picked can't be read.
  const [picked, setPicked] = useState<{ projectId: string | null; repo: string | null }>({ projectId: null, repo: null });
  const repo = picked.projectId === projectId ? picked.repo : null;
  const setRepo = useCallback((next: string | null) => setPicked({ projectId, repo: next }), [projectId]);
  const [listed, setListed] = useState<{ projectId: string | null; repos: BranchRepoChoice[] }>({ projectId: null, repos: [] });
  const choices = listed.projectId === projectId ? listed.repos : [];
  const { resp, error, loading, load, accept } = useBranches(project ? project.id : null, repo);
  useEffect(() => {
    if (resp?.repos) setListed({ projectId: resp.projectId, repos: resp.repos });
  }, [resp?.projectId, resp?.repos]);

  const [selected, setSelected] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<Confirming>(null);
  const [busy, setBusy] = useState<BranchAction['action'] | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [message, setMessage] = useState('');
  // Where "merge into" points (Amendment 110): the target unless you pick another.
  const [into, setInto] = useState('');
  // "forget its job too" for Delete, and for Clean up merged (Amendment 143). Off each time.
  const [forget, setForget] = useState(false);
  const [forgetAll, setForgetAll] = useState(false);

  // This is the project you're on now, for the screens that open on "the one you were on".
  useEffect(() => {
    if (project) highlight(project.id);
  }, [project?.id]);

  // Another repo or project starts from nothing selected and nothing said.
  useEffect(() => {
    setSelected(null);
    setConfirming(null);
    setOutcome(null);
  }, [projectId, repo]);

  const branch: BranchInfo | null = resp?.branches.find((b) => b.name === selected) ?? null;

  // Each newly selected branch starts from its job's prompt as the message.
  useEffect(() => {
    setConfirming((c) => (c === 'merge_all' || c === 'clean' ? c : null));
    setForget(false);
    setMessage(branch ? defaultMessage(branch, jobs) : '');
    setInto(branch && resp ? defaultInto(resp, branch) : '');
  }, [selected]);

  const preview = usePreview(project?.id ?? null, repo, branch?.name ?? null, into, resp);

  const run = useCallback(
    async (action: BranchAction, label: string) => {
      if (!project) return;
      setBusy(action.action);
      setOutcome(null);
      try {
        const res = await branchAction(project.id, action, repo);
        accept(res.branches);
        setOutcome({ kind: 'done', action: action.action, branch: 'branch' in action ? action.branch : null, res });
      } catch (err) {
        const tone = err instanceof ApiError && err.status === 409 ? 'warn' : 'fail';
        setOutcome({ kind: 'error', label, text: errorText(err), tone });
      } finally {
        setBusy(null);
        setConfirming(null);
      }
    },
    [project, repo, accept],
  );

  if (!project) return <NoProject projectId={projectId} projects={projects} />;

  const all = resp ? mergeAllState(resp) : null;
  const target = resp?.target ?? 'main';
  // Who owns each branch, from the store's jobs (Amendment 143): a job keeps its folder.
  const owners = (b: BranchInfo): string[] => (resp ? ownersIn(resp, b, jobs, project.id) : []);
  const own = resp ? ownRepo(resp) : repo === null;
  const clean = resp ? cleanState(resp, owners, forgetAll) : null;
  // Enabled when something would go with the checkbox ticked; the count is for it as it is.
  const cleanable = resp ? cleanState(resp, owners, true).go.length : 0;
  const cleanJobs = clean ? clean.go.flatMap(owners) : [];

  return (
    <div className="br">
      <div className="br-head">
        <span className="ui-crumb">
          {project.name} <i>/</i> <b>branches</b>
        </span>
        <RepoPicker choices={repoChoices(choices)} repo={repo} onPick={setRepo} />
        {resp && own && <CompareWith projectId={project.id} resp={resp} />}
        {resp && !own && (
          <span className="br-quiet" title="another repo has no chosen target: it is drawn against origin's default, else main">
            compared with {resp.target}
            {resp.targetFrom ? ` · ${targetFromWords(resp.targetFrom)}` : ''}
          </span>
        )}
        {resp && own && <RootLine defaultBranch={project.defaultBranch} rootBranch={resp.rootBranch} />}
        {resp && (
          <span className="br-remote" title={resp.remote ? `the remote pushes go to` : 'this repo has no remote called origin'}>
            {resp.remote ? `⇅ ${resp.remote}` : 'no origin'}
            {resp.remoteUrl && (
              <>
                {' · '}
                <a href={resp.remoteUrl} target="_blank" rel="noreferrer" title={`Open ${resp.remoteUrl} in a new tab`}>
                  ↗ {resp.remoteUrl.replace(/^https?:\/\//, '')}
                </a>
              </>
            )}
          </span>
        )}
        {loading && <span className="br-quiet">reading…</span>}
        <div className="br-actions">
          <button
            type="button"
            className="br-btn"
            disabled={!resp?.remote || busy !== null}
            title={resp && !resp.remote ? 'this repo has no origin to fetch from' : `fetch ${resp?.remote ?? 'origin'} — nothing is pruned or merged`}
            onClick={() => void run({ action: 'fetch' }, 'Fetch')}
          >
            {busy === 'fetch' ? '⟳ Fetching…' : '⟳ Fetch'}
          </button>
          {all && (
            <>
              <button
                type="button"
                className="br-btn br-btn-go"
                disabled={all.reason !== null || busy !== null}
                title={all.reason ?? `merge ${plural(all.count, 'branch', 'branches')} into ${target}, one merge commit each`}
                aria-describedby={all.reason ? 'br-all-why' : undefined}
                onClick={() => setConfirming('merge_all')}
              >
                {busy === 'merge_all' ? '⇉ Merging…' : `⇉ Merge all into ${target} (${all.count})`}
              </button>
              {all.reason && (
                <span id="br-all-why" className="br-why">
                  {all.reason}
                </span>
              )}
            </>
          )}
          {clean && (
            <>
              <button
                type="button"
                className="br-btn"
                disabled={clean.reason !== null || cleanable === 0 || busy !== null}
                title={clean.reason ?? (cleanable === 0 ? 'every merged branch is kept for a reason: select one to see why' : `delete the merged branches and their folders; origin is not touched`)}
                onClick={() => setConfirming('clean')}
              >
                {busy === 'clean_merged' ? '⌫ Cleaning up…' : `⌫ Clean up merged (${clean.go.length})`}
              </button>
              {clean.reason && <span className="br-why">{clean.reason}</span>}
            </>
          )}
        </div>
      </div>

      {confirming === 'clean' && resp && clean && (
        <div className="br-confirm br-confirm-list" role="alertdialog" aria-label="confirm clean up merged">
          <span>{clean.go.length > 0 ? cleanConfirm(clean.go.length, forgetAll, cleanJobs.length) : 'Nothing would go as things stand.'}</span>
          {clean.go.length > 0 && (
            <ul className="br-clean-list">
              {clean.go.map((b) => (
                <li key={b.name}>{cleanLine(b, owners(b))}</li>
              ))}
            </ul>
          )}
          {clean.stay.length > 0 && (
            <ul className="br-clean-list br-quiet">
              {clean.stay.map((k) => (
                <li key={k.branch}>
                  {k.branch} stays — {k.why}
                </li>
              ))}
            </ul>
          )}
          {resp.branches.some((b) => !b.isTarget && b.ahead === 0 && owners(b).length > 0) && (
            <label className="br-check">
              <input type="checkbox" checked={forgetAll} onChange={(e) => setForgetAll(e.target.checked)} /> {FORGET_LABEL}
            </label>
          )}
          <button
            type="button"
            className="br-btn br-btn-go"
            disabled={busy !== null || clean.go.length === 0}
            onClick={() => void run(forgetAll ? { action: 'clean_merged', forgetJobs: true } : { action: 'clean_merged' }, 'Clean up merged')}
          >
            Clean up
          </button>
          <button type="button" className="br-btn" onClick={() => setConfirming(null)}>
            Cancel
          </button>
        </div>
      )}

      {confirming === 'merge_all' && resp && all && all.reason === null && (
        <div className="br-confirm" role="alertdialog" aria-label="confirm merge all">
          <span>
            Merge {plural(all.count, 'branch', 'branches')} into {target}, oldest first, one merge commit each?{' '}
            <span className="br-quiet">{mergeable(resp).map((b) => b.name).join(', ')}</span>. It stops at the first
            conflict, and undoes that one.
          </span>
          <button type="button" className="br-btn br-btn-go" disabled={busy !== null} onClick={() => void run({ action: 'merge_all' }, 'Merge all')}>
            Merge all
          </button>
          <button type="button" className="br-btn" onClick={() => setConfirming(null)}>
            Cancel
          </button>
        </div>
      )}

      <div className="br-body">
        {error && !resp && <div className="br-note fail">Couldn't read the branches — {error}</div>}
        {!error && !resp && <div className="br-note">Reading {repo ? (choices.find((c) => c.path === repo)?.name ?? repo) : project.name}'s branches…</div>}
        {error && resp && <div className="br-note fail">Couldn't refresh — {error}. Showing the last read.</div>}
        {resp && (
          <div className="br-scroll">
            <BranchGraph
              resp={resp}
              selected={selected}
              into={branch && into ? into : null}
              onSelect={(n) => setSelected((s) => (s === n ? null : n))}
            />
            {resp.branches.length <= 1 && (
              <div className="br-note">Only {target} so far. Branches appear here as agents start jobs.</div>
            )}
          </div>
        )}
      </div>

      {outcome && <Result outcome={outcome} target={target} onClose={() => setOutcome(null)} />}

      {resp && branch && (
        <ActionBar
          resp={resp}
          branch={branch}
          defaultBranch={project.defaultBranch}
          path={project.path}
          own={own}
          busy={busy}
          confirming={confirming}
          setConfirming={setConfirming}
          message={message}
          setMessage={setMessage}
          into={into}
          setInto={setInto}
          preview={preview}
          owners={owners(branch)}
          forget={forget}
          setForget={setForget}
          run={(a, l) => void run(a, l)}
          onClose={() => setSelected(null)}
        />
      )}
      {resp && !branch && !outcome && (
        <div className="br-hint">Choose a branch to merge it into another, commit or push it. {loading ? '' : <button type="button" className="br-link" onClick={() => void load()}>re-read</button>}</div>
      )}
    </div>
  );
}

/**
 * Which of the project's repos the screen shows (N4): its own folder first, then its extra
 * directories that are repos and the repos nested in either, as Files shows them. Absent
 * when the project has only the one.
 */
function RepoPicker({ choices, repo, onPick }: { choices: BranchRepoChoice[]; repo: string | null; onPick: (repo: string | null) => void }) {
  if (choices.length === 0) return null;
  const current = repo ?? choices.find((c) => c.main)?.path ?? '';
  return (
    <span className="br-compare">
      <label className="br-quiet" htmlFor="br-repo">
        repo
      </label>
      <select
        id="br-repo"
        className="br-select"
        value={current}
        onChange={(e) => onPick(repoParam(choices.find((c) => c.path === e.target.value)))}
        title={current}
      >
        {choices.map((c) => (
          <option key={c.path} value={c.path} title={c.path}>
            {c.main ? `${c.name} — the project's folder` : c.name}
          </option>
        ))}
      </select>
    </span>
  );
}

/**
 * What everything is drawn against (Amendment 113): automatic (origin's default branch,
 * else main) or a branch you pick. Kept per project as a setting, so every tab agrees.
 */
function CompareWith({ projectId, resp }: { projectId: string; resp: BranchesResponse }) {
  const key = branchTargetKey(projectId);
  const chosen = useSetting(key);
  const names = resp.branches.map((b) => b.name).sort((a, b) => a.localeCompare(b));
  return (
    <span className="br-compare">
      <label className="br-quiet" htmlFor="br-compare">
        compared with
      </label>
      <select
        id="br-compare"
        className="br-select"
        value={chosen && names.includes(chosen) ? chosen : ''}
        onChange={(e) => writeSetting(key, e.target.value || null)}
        title="The branch every other one is drawn against, and what Merge all merges into"
      >
        <option value="">automatic — {resp.target}</option>
        {names.map((n) => (
          <option key={n} value={n}>
            {n}
          </option>
        ))}
      </select>
      {resp.targetFrom && resp.targetFrom !== 'chosen' && <span className="br-quiet">{targetFromWords(resp.targetFrom)}</span>}
    </span>
  );
}

/** The header's line about the default branch and what the project's own folder has checked out (Amendment 117). */
function RootLine({ defaultBranch, rootBranch }: { defaultBranch: string; rootBranch: string | null | undefined }) {
  const { text, warn } = rootLine(defaultBranch, rootBranch);
  return <span className={warn ? 'br-warn' : 'br-quiet'}>{text}</span>;
}

/** A disabled-able button with its reason beside it, so it never just sits there grey. */
function Act({
  label,
  reason,
  busy,
  go,
  onClick,
}: {
  label: string;
  reason: string | null;
  busy: boolean;
  go?: boolean;
  onClick: () => void;
}) {
  return (
    <span className="br-act">
      <button
        type="button"
        className={`br-btn${go ? ' br-btn-go' : ''}`}
        disabled={reason !== null || busy}
        title={reason ?? undefined}
        onClick={onClick}
      >
        {label}
      </button>
      {reason && <span className="br-why">{reason}</span>}
    </span>
  );
}

function ActionBar({
  resp,
  branch: b,
  defaultBranch,
  path,
  own,
  busy,
  confirming,
  setConfirming,
  message,
  setMessage,
  into,
  setInto,
  preview,
  owners,
  forget,
  setForget,
  run,
  onClose,
}: {
  resp: BranchesResponse;
  branch: BranchInfo;
  defaultBranch: string;
  path: string;
  own: boolean;
  busy: BranchAction['action'] | null;
  confirming: Confirming;
  setConfirming: (c: Confirming) => void;
  message: string;
  setMessage: (m: string) => void;
  into: string;
  setInto: (b: string) => void;
  preview: BranchMergePreview | null;
  owners: string[];
  forget: boolean;
  setForget: (on: boolean) => void;
  run: (a: BranchAction, label: string) => void;
  onClose: () => void;
}) {
  const working = busy !== null;
  const intoBranch = resp.branches.find((x) => x.name === into) ?? null;
  const merge = intoReason(resp, b, intoBranch, preview);
  const current = preview && preview.branch === b.name && preview.into === into ? preview : null;
  const ahead = current ? current.ahead : intoBranch?.isTarget ? b.ahead : 0;
  const mergeAction: BranchAction = intoBranch?.isTarget ? { action: 'merge', branch: b.name } : { action: 'merge', branch: b.name, into };
  const commit = showCommit(b) ? commitReason(b) : null;
  const push = pushReason(resp, b);
  const pull = pullReason(b);
  const rebase = rebaseReason(resp, b);
  const confirmRebase = rebaseConfirm(resp, b);
  const confirmMerge = mergeConfirm(resp, b, into || resp.target, ahead);
  const commitBlocked = commit ?? (message.trim().length === 0 ? 'write a message first' : null);
  const makeDefault = makeDefaultReason(defaultBranch, b);
  const checkout = checkoutReason(resp, defaultBranch, b);
  const del = deleteReason(resp, b, owners, forget);
  const deleteAction: BranchAction = forget && owners.length > 0 ? { action: 'delete', branch: b.name, forgetJob: true } : { action: 'delete', branch: b.name };

  return (
    <div className="br-bar" role="region" aria-label={`actions for ${b.name}`}>
      <div className="br-bar-head">
        <b>{b.name}</b>
        <span className="br-quiet">
          {b.isTarget ? 'the branch merges go into' : b.forkedAt === null ? `shares no history with ${resp.target}` : `${plural(b.ahead, 'commit')} ahead, ${b.behind} behind`}
          {b.worktree ? ` · ${b.worktree.path}` : ' · not checked out'}
        </span>
        <button type="button" className="br-link br-close" onClick={onClose} aria-label="close the actions">
          ✕
        </button>
      </div>

      {into && (
        <div className={`br-preview${current?.conflicts?.length ? ' warn' : ''}`} aria-live="polite">
          {current ? (
            <>
              <span>{previewLine(current)}</span>
              {current.commits.length > 0 && (
                <ol className="br-preview-commits">
                  {current.commits.slice(0, 5).map((c) => (
                    <li key={c.sha}>
                      <code>{c.sha.slice(0, 7)}</code> {c.subject}
                    </li>
                  ))}
                  {current.ahead > 5 && <li className="br-quiet">and {current.ahead - 5} more</li>}
                </ol>
              )}
            </>
          ) : (
            <span className="br-quiet">working out what merging {b.name} into {into} would do…</span>
          )}
        </div>
      )}

      <div className="br-bar-acts">
        <span className="br-act br-into">
          <label className="br-quiet" htmlFor="br-into">
            merge into
          </label>
          <select
            id="br-into"
            className="br-select"
            value={into}
            onChange={(e) => {
              setInto(e.target.value);
              setConfirming(null);
            }}
            disabled={working}
          >
            {!into && <option value="">choose a branch…</option>}
            {intoChoices(resp, b).map((x) => (
              <option key={x.name} value={x.name}>
                {x.name}
                {x.isTarget ? ' (target)' : ''}
                {x.live ? ' — agent working' : ''}
              </option>
            ))}
          </select>
          <Act
            label={busy === 'merge' ? 'Merging…' : ahead > 0 ? `Merge ${plural(ahead, 'commit')}` : 'Merge'}
            reason={merge}
            busy={working}
            go
            onClick={() => setConfirming('merge')}
          />
        </span>

        {showCommit(b) && (
          <span className="br-act br-commit">
            <input
              className="br-input"
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && commitBlocked === null && !working) run({ action: 'commit', branch: b.name, message: message.trim() }, 'Commit');
              }}
              placeholder="commit message"
              aria-label={`commit message for ${b.name}`}
              disabled={commit !== null}
              spellCheck={false}
            />
            <Act
              label={busy === 'commit' ? 'Committing…' : `Commit ${plural(b.worktree?.uncommitted ?? 0, 'file')}…`}
              reason={commitBlocked}
              busy={working}
              onClick={() => run({ action: 'commit', branch: b.name, message: message.trim() }, 'Commit')}
            />
          </span>
        )}

        {showPush(resp, b) && (
          <Act label={busy === 'push' ? 'Pushing…' : `Push to ${resp.remote ?? 'origin'}`} reason={push} busy={working} onClick={() => setConfirming('push')} />
        )}
        {showPull(b) && <Act label={busy === 'pull' ? 'Pulling…' : 'Pull'} reason={pull} busy={working} onClick={() => setConfirming('pull')} />}
        {showRebase(b) && (
          <Act label={busy === 'rebase' ? 'Rebasing…' : `Rebase onto ${resp.target}`} reason={rebase} busy={working} onClick={() => setConfirming('rebase')} />
        )}

        {/* Only the project's own folder has a default branch (N4). */}
        {own && (
          <>
            <Act
              label={busy === 'set_default' ? 'Making default…' : 'Make default'}
              reason={makeDefault}
              busy={working}
              onClick={() => run({ action: 'set_default', branch: b.name, checkout: false }, 'Make default')}
            />
            <Act
              label={busy === 'set_default' ? 'Making default…' : 'Make default and check out'}
              reason={checkout}
              busy={working}
              onClick={() => setConfirming('checkout')}
            />
          </>
        )}

        <Act label={busy === 'delete' ? 'Deleting…' : 'Delete'} reason={del} busy={working} onClick={() => setConfirming('delete')} />
        {owners.length > 0 && !b.isTarget && (
          <label className="br-check">
            <input type="checkbox" checked={forget} onChange={(e) => setForget(e.target.checked)} disabled={working} /> {FORGET_LABEL}
          </label>
        )}

        {b.isTarget && !showCommit(b) && !showPush(resp, b) && (
          <span className="br-why">nothing to commit or push — {resp.remote ?? 'origin'} has all of {resp.target}</span>
        )}
      </div>

      {confirming === 'merge' && merge === null && (
        <div className="br-confirm" role="alertdialog" aria-label={`confirm merging ${b.name}`}>
          <span>
            {confirmMerge.ask}
            {confirmMerge.warn && <span className="br-warn"> {confirmMerge.warn}</span>}
          </span>
          <button type="button" className="br-btn br-btn-go" disabled={working} onClick={() => run(mergeAction, 'Merge')}>
            Merge
          </button>
          <button type="button" className="br-btn" onClick={() => setConfirming(null)}>
            Cancel
          </button>
        </div>
      )}

      {confirming === 'push' && push === null && (
        <div className="br-confirm" role="alertdialog" aria-label={`confirm pushing ${b.name}`}>
          <span>{pushConfirm(resp, b)}</span>
          <button type="button" className="br-btn br-btn-go" disabled={working} onClick={() => run({ action: 'push', branch: b.name }, 'Push')}>
            Push
          </button>
          <button type="button" className="br-btn" onClick={() => setConfirming(null)}>
            Cancel
          </button>
        </div>
      )}

      {confirming === 'pull' && pull === null && (
        <div className="br-confirm" role="alertdialog" aria-label={`confirm pulling ${b.name}`}>
          <span>{pullConfirm(resp, b)}</span>
          <button type="button" className="br-btn br-btn-go" disabled={working} onClick={() => run({ action: 'pull', branch: b.name }, 'Pull')}>
            Pull
          </button>
          <button type="button" className="br-btn" onClick={() => setConfirming(null)}>
            Cancel
          </button>
        </div>
      )}

      {confirming === 'rebase' && rebase === null && (
        <div className="br-confirm" role="alertdialog" aria-label={`confirm rebasing ${b.name}`}>
          <span>
            {confirmRebase.ask}
            {confirmRebase.warn && <span className="br-warn"> {confirmRebase.warn}</span>}
          </span>
          <button type="button" className="br-btn br-btn-go" disabled={working} onClick={() => run({ action: 'rebase', branch: b.name }, 'Rebase')}>
            Rebase
          </button>
          <button type="button" className="br-btn" onClick={() => setConfirming(null)}>
            Cancel
          </button>
        </div>
      )}

      {confirming === 'delete' && del === null && (
        <div className="br-confirm" role="alertdialog" aria-label={`confirm deleting ${b.name}`}>
          <span>
            {deleteConfirm(b, owners, forget)}
            {owners.length > 0 && forget && <span className="br-warn"> This can't be undone from here.</span>}
          </span>
          <button type="button" className="br-btn br-btn-go" disabled={working} onClick={() => run(deleteAction, 'Delete')}>
            Delete
          </button>
          <button type="button" className="br-btn" onClick={() => setConfirming(null)}>
            Cancel
          </button>
        </div>
      )}

      {own && confirming === 'checkout' && checkout === null && (
        <div className="br-confirm" role="alertdialog" aria-label={`confirm making ${b.name} the default and checking it out`}>
          <span>{checkoutConfirm(path, b.name)}</span>
          <button
            type="button"
            className="br-btn br-btn-go"
            disabled={working}
            onClick={() => run({ action: 'set_default', branch: b.name, checkout: true }, 'Make default and check out')}
          >
            Make default and check out
          </button>
          <button type="button" className="br-btn" onClick={() => setConfirming(null)}>
            Cancel
          </button>
        </div>
      )}
    </div>
  );
}

/** What an action did, in words, with git's own output where it said anything. */
function Result({ outcome, target: fallback, onClose }: { outcome: Outcome; target: string; onClose: () => void }) {
  if (outcome.kind === 'error') {
    return (
      <div className={`br-result ${outcome.tone}`} role="status">
        <span>
          {outcome.label} didn't happen — {outcome.text}
        </span>
        <button type="button" className="br-link br-close" onClick={onClose} aria-label="dismiss">
          ✕
        </button>
      </div>
    );
  }
  const { action, branch, res } = outcome;
  // Where a merge went: the answer says, since it can be any branch now (Amendment 110).
  const target = res.into ?? fallback;
  const sha = res.sha ? ` (${res.sha.slice(0, 7)})` : '';
  let text: string;
  if (action === 'merge' || action === 'merge_all') {
    text =
      res.merged.length > 0
        ? `Merged ${res.merged.join(', ')} into ${target}${res.merged.length === 1 ? sha : ''}.`
        : res.conflict
          ? ''
          : `Nothing was merged.`;
  } else if (action === 'commit') text = `Committed${sha}.`;
  else if (action === 'push') text = res.ok ? 'Pushed.' : 'The push did not go through.';
  else if (action === 'pull') text = `Pulled${sha}.`;
  else if (action === 'rebase') {
    // A pushed branch, rebased, is marked in the answer's listing: say what its next push needs.
    const rebased = res.branches.branches.find((x) => x.name === branch)?.rebased === true;
    text = res.conflict ? '' : `Rebased onto ${target}${sha}.${rebased ? ` Careful: ${FORCE_SENTENCE}.` : ''}`;
  }
  else if (action === 'set_default') text = res.ok ? 'Made the default.' : 'That did not go through.';
  else if (action === 'delete' || action === 'clean_merged') text = removedText(res.removed ?? [], res.forgotJobs ?? []);
  else text = res.ok ? 'Fetched.' : 'The fetch did not go through.';

  return (
    <div className={`br-result${res.conflict || !res.ok ? ' warn' : ' ok'}`} role="status">
      <div className="br-result-body">
        {text && <span>{text}</span>}
        {res.conflict && (
          <div className="br-conflict">
            {action === 'rebase' ? (
              <span>
                {res.conflict.branch} conflicts with {target} in {plural(res.conflict.files.length, 'file')} — the rebase was undone,
                and {res.conflict.branch} is as it was.
              </span>
            ) : (
              <span>
                {res.conflict.branch} conflicts with {target} in {plural(res.conflict.files.length, 'file')} — the merge was undone,
                and {target} is as it was{res.merged.length > 0 ? ' after the merges above' : ''}.
              </span>
            )}
            <ul>
              {res.conflict.files.map((f) => (
                <li key={f}>
                  <code>{f}</code>
                </li>
              ))}
            </ul>
          </div>
        )}
        {res.kept && res.kept.length > 0 && (
          <ul className="br-clean-list">
            {res.kept.map((k) => (
              <li key={k.branch}>
                {k.branch} stayed — {k.why}
              </li>
            ))}
          </ul>
        )}
        {res.output && <pre className="br-output">{res.output}</pre>}
      </div>
      <button type="button" className="br-link br-close" onClick={onClose} aria-label="dismiss">
        ✕
      </button>
    </div>
  );
}

function NoProject({ projectId, projects }: { projectId: string | null; projects: { id: string; name: string; path: string }[] }) {
  return (
    <div className="br">
      <div className="br-head">
        <span className="ui-crumb">
          <b>branches</b>
        </span>
      </div>
      <div className="br-body">
        <div className="br-pick">
          {projectId ? <p>That project isn't here any more.</p> : <p>All projects are selected.</p>}
          {projects.length === 0 ? (
            <p className="br-quiet">There are no projects. Add one on Fleet (1), and its branches show here.</p>
          ) : (
            // The navigator chooses the project (Amendment 236), so no list of them here.
            <p className="br-quiet">Choose a project in the left menu to see its branches.</p>
          )}
        </div>
      </div>
    </div>
  );
}

export const screen: ScreenDef = {
  id: 'branches',
  label: 'Branches',
  hotkey: '8',
  order: 65,
  Component: Branches,
};
