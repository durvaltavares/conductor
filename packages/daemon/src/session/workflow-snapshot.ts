/** Build a release from a content-addressed review, never from a worktree or its index. */
import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { git } from '../workspace/git.js';
import { workflowRunner } from './workflow.js';

export const branches = { Automation: 'master', Dashboard: 'development' } as const;
export type Repository = keyof typeof branches;
export const repositories = Object.keys(branches) as Repository[];
export type Pair<T> = Record<Repository, T>;
export const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const sha = /^[0-9a-f]{64}$/;
const oid = /^[0-9a-f]{40}$/;
const binary = 'clearances/clearances';
const workflow = '.github/workflows/workflow-ec2-automation.yml';
// The reviewed file has only workflow_dispatch. Unknown triggers (including create) fail closed.
const manual = 'b28725f761e99adda3b3bb9228a06474d76c0bff9012870f23c68a120fd4cce5';

export function requireRelease(ok: unknown, why: string): asserts ok {
  if (!ok) throw new Error(why);
}

export function checkWorkflow(path: string, hash: string) {
  if (/^\.github\/workflows\/.*\.ya?ml$/i.test(path)) {
    requireRelease(path === workflow && hash === manual, 'Unreviewed GitHub Actions workflow: ' + path);
  }
}

interface Entry { path: string; mode: number; bytes: Buffer; hash: string }
export interface Review {
  tag: string; bundle: string; runner: string; heads: Pair<string>; files: Pair<Entry[]>;
}

async function regular(path: string, mode?: number) {
  const stat = await lstat(path);
  requireRelease(stat.isFile() && await realpath(path) === path && stat.size <= 100 * 1024 * 1024 &&
    (mode === undefined || (stat.mode & 0o7777) === mode), 'Invalid file or mode: ' + path);
  return readFile(path);
}

async function checkedJson(path: string, expected: string) {
  const bytes = await regular(path);
  requireRelease(digest(bytes) === expected, 'Checksum mismatch: ' + path);
  return JSON.parse(bytes.toString('utf8'));
}

async function frozenFiles(root: string, name: Repository, expected: string) {
  const index = await checkedJson(join(root, name + '.json'), expected);
  const files: Entry[] = [];
  const visit = async (dir: string) => {
    const folder = join(root, name, dir);
    requireRelease((await lstat(folder)).isDirectory(), 'Unexpected review directory: ' + folder);
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const path = dir + entry.name;
      requireRelease(!/[\x00-\x1f\\]/.test(path) && entry.name.toLowerCase() !== '.git', 'Unsafe review path');
      if (entry.isDirectory()) {
        await visit(path + '/');
        continue;
      }
      const pair = index[path];
      requireRelease(entry.isFile() && Array.isArray(pair) && pair.length === 2 &&
        [0o400, 0o500].includes(pair[0]), name + ': unexpected file or mode: ' + path);
      const bytes = await regular(join(root, name, path), pair[0]);
      const hash = digest(bytes);
      requireRelease(hash === pair[1], name + ': changed input: ' + path);
      checkWorkflow(path, hash);
      files.push({ path, bytes, hash, mode: pair[0] });
    }
  };
  await visit('');
  requireRelease(files.length && files.length === Object.keys(index).length, name + ': incomplete snapshot');
  return files;
}

export async function readReview(home: string, tag: string, manifestSha256: string): Promise<Review> {
  requireRelease(/^WF-DEV-\d{8}-RELEASE-\d{2}$/.test(tag) && Number(tag.slice(-2)) >= 8 &&
    sha.test(manifestSha256), 'Provide a DEV processing release tag and the reviewed build-manifest.json SHA-256.');
  const manifest = await checkedJson(join(home, 'Downloads', 'workflow-dev-' + tag.slice(-2), 'build-manifest.json'), manifestSha256);
  const bundle = manifest.bundle_sha256;
  const heads = { Automation: manifest.automation_tooling_base, Dashboard: manifest.dashboard_source };
  requireRelease(manifest.proposed_tag === tag && typeof bundle === 'string' && sha.test(bundle) &&
    Object.values(heads).every(head => typeof head === 'string' && oid.test(head)), 'Unexpected tag, review digest or source revisions.');
  const root = join(home, '.local/share/workflow-release/review', bundle);
  const index = await checkedJson(join(root, 'index.json'), bundle);
  requireRelease(index.target === 'workflow-dev' && index.tag === tag && index.runner === manifest.runner_sha256,
    'Review target, tag or launcher mismatch.');
  const files = {
    Automation: await frozenFiles(root, 'Automation', index.ids.Automation),
    Dashboard: await frozenFiles(root, 'Dashboard', index.ids.Dashboard),
  };
  const launcher = workflowRunner.map(name => {
    const entry = files.Automation.find(f => f.path === 'workflow-ec2-ubuntu/' + name);
    requireRelease(entry, 'Missing launcher input: ' + name);
    return entry.bytes;
  });
  requireRelease(digest(Buffer.concat(launcher)) === index.runner, 'Launcher checksum mismatch.');
  requireRelease(Object.keys(manifest.runtime).length === Object.keys(index.runtime).length, 'Runtime inventory mismatch.');
  for (const [key, hash] of Object.entries(index.runtime)) {
    const file = manifest.runtime[key];
    requireRelease(file && Object.hasOwn(files, file.repository) && file.source_sha256 === hash &&
      files[file.repository as Repository].some(f => f.path === file.path && f.hash === hash),
      'Runtime input mismatch: ' + key);
  }
  requireRelease(files.Dashboard.some(f => f.path === binary && f.mode === 0o500 &&
    f.hash === index.runtime[binary]), 'Missing or changed clearance executable.');
  return { tag, bundle, heads, runner: index.runner, files };
}

export const isolated = {
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1',
  GIT_NO_LAZY_FETCH: '1', GIT_CONFIG_COUNT: '0',
};
export const safeGit = ['-c', 'core.hooksPath=/dev/null', '-c', 'gc.auto=0'];

export function annotation(review: Review, name: Repository) {
  return `${review.tag} ${name} offline release review\n\nReview SHA-256 ${review.bundle}\nRunner SHA-256 ${review.runner}`;
}

export async function buildSnapshot(dir: string, review: Review, name: Repository, login: string) {
  const run = async (...args: string[]) => (await git(dir, [...safeGit, ...args], { env: isolated })).trim();
  await run('init', '--bare', '--quiet', '--object-format=sha1', '--template=');
  await run('config', 'user.name', login);
  await run('config', 'user.email', login + '@users.noreply.github.com');
  // Raw bytes bypass attributes, clean filters, ignore rules and the user's staging area.
  for (const [i, file] of review.files[name].entries()) {
    const source = 'input-' + i;
    await writeFile(join(dir, source), file.bytes, { flag: 'wx', mode: 0o600 });
    const blob = await run('hash-object', '-w', '--no-filters', '--', source);
    await run('update-index', '--add', '--cacheinfo', file.mode === 0o500 ? '100755' : '100644', blob, file.path);
  }
  const tree = await run('write-tree');
  const message = annotation(review, name);
  const commit = await run('commit-tree', tree, '-m', message);
  await run('tag', '-a', review.tag, commit, '-m', message);
  const object = await run('rev-parse', '--verify', 'refs/tags/' + review.tag);
  return { tree, commit, object };
}
