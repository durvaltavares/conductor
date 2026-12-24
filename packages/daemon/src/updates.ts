/** One read-only GitHub check for the daemon's own checkout, shared by all browsers. */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { git } from './workspace/git.js';

const interval = 15 * 60_000;
const sha = /^[0-9a-f]{40}$/;
const exec = promisify(execFile);

export function localGit(root: string, ...args: string[]): Promise<string | null> {
  return git(root, args, {
    timeoutMs: 3000,
    env: { GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1' },
  }).then((s) => s.trim(), () => null);
}

export function localMain(root: string): Promise<string | null> {
  return localGit(root, 'rev-parse', '--verify', 'refs/heads/main');
}

type Relation = 'same' | 'behind' | 'ahead' | 'diverged' | 'unknown';
type Report = {
  repo: string;
  github: string;
  main: string | null;
  local: Relation;
  running: Relation;
  problem?: string;
};
class Unavailable extends Error {}

type Read = (path: string, signal: AbortSignal) => Promise<{ object?: { sha?: string }; status?: string }>;

// Never pass a remote URL, credentials or a subprocess error to a client. Authentication
// is optional for public origins and can only go to the fixed API host.
async function githubReader(signal: AbortSignal): Promise<Read> {
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || await exec('gh', ['auth', 'token', '--hostname', 'github.com'], {
    env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' }, timeout: 2000, signal,
  }).then(({ stdout }) => stdout.trim(), () => '');
  return async (path) => {
    const response = await fetch('https://api.github.com/repos/' + path, {
      signal, redirect: 'error', headers: token ? { authorization: 'Bearer ' + token } : {},
    });
    if (!response.ok) {
      void response.body?.cancel();
      if (response.status === 429 || (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0')) {
        throw new Unavailable('GitHub rate limit reached. Try again later.');
      }
      if ([401, 403, 404].includes(response.status)) throw new Unavailable('GitHub could not read this repository or revision. Check access and the main branch.');
      throw new Unavailable('GitHub could not complete the check.');
    }
    return await response.json() as Awaited<ReturnType<Read>>;
  };
}

export async function checkOrigin(root: string, boot: string | null, signal: AbortSignal, read?: Read): Promise<Report> {
  const origin = await localGit(root, 'remote', 'get-url', 'origin');
  const match = /^(?:https:\/\/(?:[^/@]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(origin ?? '');
  const repo = match?.[1];
  if (!repo || /\/\.{1,2}$/.test(repo)) throw new Unavailable('No supported GitHub origin for this Conductor installation.');
  const request = read ?? await githubReader(signal);
  const main = await localMain(root);
  const github = (await request(repo + '/git/ref/heads/main', signal)).object?.sha;
  if (!github || !sha.test(github)) throw new Unavailable('GitHub did not return a main revision.');
  const complete = await localGit(root, 'rev-parse', '--is-shallow-repository') === 'false';
  let problem: string | undefined;
  async function compare(base: string | null): Promise<Relation> {
    if (!base || !sha.test(base)) return 'unknown';
    if (base === github) return 'same';
    // A shallow boundary can look like a fork. Ask GitHub when either history is incomplete.
    const counts = complete && await localGit(root, 'rev-list', '--left-right', '--count', base + '...' + github);
    if (counts) {
      const [left, right] = counts.split(/\s+/);
      return left === '0' ? 'behind' : right === '0' ? 'ahead' : 'diverged';
    }
    const { status } = await request(repo + '/compare/' + base + '...' + github + '?per_page=1', signal).catch((err: unknown) => {
      problem = err instanceof Unavailable ? err.message : 'GitHub history is unavailable for comparison.';
      return { status: undefined };
    });
    // GitHub reports the head relative to the base. We describe the local side.
    return status === 'ahead' ? 'behind' : status === 'behind' ? 'ahead' : status === 'diverged' ? 'diverged' : 'unknown';
  }
  const local = await compare(main);
  const running = boot === main ? local : await compare(boot);
  return { repo, github, main, local, running, problem };
}

export class UpdateChecks {
  private pending?: Promise<void>;
  private last?: Report;
  private success: number | null = null;
  private error: string | null = null;
  private failures = 0;
  private timer?: NodeJS.Timeout;
  private controller?: AbortController;
  private active = false;

  constructor(private probe: (signal: AbortSignal) => Promise<Report>, private now = Date.now) {}

  start(): void {
    this.active = true;
    void this.check();
  }

  stop(): void {
    this.active = false;
    clearTimeout(this.timer);
    this.controller?.abort();
  }

  check(): Promise<void> {
    if (this.pending) return this.pending;
    clearTimeout(this.timer);
    this.controller = new AbortController();
    const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(12_000)]);
    this.pending = this.probe(signal).then((report) => {
      this.last = report;
      if (report.problem) {
        this.error = report.problem;
        this.failures++;
        return;
      }
      this.success = this.now();
      this.failures = 0;
      this.error = null;
    }).catch((err: unknown) => {
      this.failures++;
      this.error = err instanceof Unavailable ? err.message : signal.aborted ? 'GitHub check timed out.' : 'Cannot reach GitHub. Check the connection and try again.';
    }).finally(() => {
      this.pending = undefined;
      if (this.active) this.timer = setTimeout(() => void this.check(), interval * 2 ** Math.min(this.failures, 2)).unref();
    });
    return this.pending;
  }

  snapshot(main: string | null) {
    const changed = this.last && this.last.main !== main;
    return {
      ...this.last, main,
      local: changed ? 'unknown' : this.last?.local ?? 'unknown',
      running: this.last?.running ?? 'unknown',
      checkedAt: this.success === null ? null : new Date(this.success).toISOString(),
      checking: !!this.pending,
      stale: this.success === null || !!this.error || this.now() - this.success > interval + 60_000,
      error: this.error ?? (changed ? 'Local main changed. Check again to compare it.' : null),
    };
  }
}
