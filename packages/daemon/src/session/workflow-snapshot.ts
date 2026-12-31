/** Build a release from a content-addressed review, never from a worktree or its index. */
import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { git } from '../workspace/git.js';
import { destinations, workflowRunner } from './workflow.js';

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
  target: string; host: string; automationPatch?: Buffer;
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

function checkRegionalInputs(code: keyof typeof destinations, files: Pair<Entry[]>, runtime: Record<string, string>) {
  const { name, host, region, selector, workers } = destinations[code];
  const inventory = files.Automation.find(f => f.path === 'docs/WORKFLOW_' + code.toUpperCase() + '_TAGS.json');
  const keys = Object.keys(runtime).filter(k => k.endsWith('-credentials') || k.endsWith('.service'));
  if (code === 'dev' && !inventory && !keys.length) return;
  requireRelease(inventory, 'Missing regional Workflow inventory.');
  const policy = JSON.parse(inventory.bytes.toString('utf8'));
  requireRelease(policy.target === name && policy.host === host && policy.region === region &&
    policy.selector === selector && policy.workers === workers, 'Regional Workflow inventory mismatch.');
  const regional = [name + '-credentials', name + '-dashboard.service',
    ...Array.from({ length: workers }, (_, i) => name + '-workflow-' + String(i + 1).padStart(2, '0') + '.service')];
  requireRelease(keys.length === regional.length && regional.every(k => keys.includes(k)), 'Regional runtime mismatch.');
}

// Installed modes are distinct from the frozen 0400/0500 and Git modes.
function processingRuntime(code: 'us' | 'au') {
  const { name, workers } = destinations[code];
  const runtime = new Map<string, [Repository, string, string]>([
    [`${name}-credentials`, ['Automation', `workflow-ec2-ubuntu/inputs/${name}-credentials`, '0600']],
    ['workflow/aws_profile.py', ['Automation', 'workflow-ec2-ubuntu/aws_profile.py', '0600']],
    [`${name}-dashboard.service`, ['Automation', `dashboard.services/${name}-dashboard.service`, '0644']],
    ['startDashboard.sh', ['Automation', 'dashboard.services/startDashboard.sh', '0750']],
    ['startWorkflow.sh', ['Automation', 'dashboard.services/startWorkflow.sh', '0750']],
    [binary, ['Dashboard', binary, '0755']],
  ]);
  for (let i = 1; i <= workers; i++) {
    runtime.set(`${name}-workflow-0${i}.service`, ['Automation', `dashboard.services/${name}-workflow.service`, '0644']);
  }
  for (const path of [
    'dashboard/app.js', 'dashboard/js/config.js', 'dashboard/js/dev_consumers.js', 'dashboard/js/handoff.js',
    'dashboard/js/secretsmanager.js', 'dashboard/js/workflow.js', 'dashboard/router/index.js',
    'dashboard/views/partials/functionalityjs.hbs', 'dashboard/views/partials/processjs.hbs',
    'pycommon/redisapi.py', 'scripts/s3utilities.py', 'scripts/settings.py', 'workflow-db-targets.json',
    'workflow/activities.py', 'workflow/admission.py', 'workflow/dev_consumers.py', 'workflow/handoff.py',
    'workflow/runWorker.py', 'workflow/runWorkflow.py', 'workflow/settings.py', 'workflow/workflows.py',
  ]) runtime.set(path, ['Dashboard', path, '0644']);
  return runtime;
}
export const usRuntime = processingRuntime('us');
export const auRuntime = processingRuntime('au');

export async function readReview(home: string, tag: string, manifestSha256: string, reviewTag = tag): Promise<Review> {
  await tagRef(home, tag);
  const match = /^WF-(DEV|US|AU)-\d{8}-RELEASE-(\d{2})$/.exec(reviewTag);
  requireRelease(match && Number(match[2]) >= (match[1] === 'DEV' ? 8 : 9) &&
    sha.test(manifestSha256), 'Provide a DEV (08+), US or AU (09+) processing release tag and the reviewed build-manifest.json SHA-256.');
  const regional = /^WF-(DEV|US|AU)-/.exec(tag);
  requireRelease(!regional || regional[1] === match[1], 'Tag and review regions differ.');
  const code = match[1] === 'US' ? 'us' : match[1] === 'AU' ? 'au' : 'dev';
  const layout = code === 'au' ? auRuntime : code === 'us' ? usRuntime : undefined;
  const { name: target, host } = destinations[code];
  const downloads = join(home, 'Downloads', 'workflow-' + code + '-' + match[2]);
  const manifest = await checkedJson(join(downloads, 'build-manifest.json'), manifestSha256);
  const bundle = manifest.bundle_sha256;
  const heads = { Automation: manifest.automation_tooling_base, Dashboard: manifest.dashboard_source };
  requireRelease(manifest.proposed_tag === reviewTag && typeof bundle === 'string' && sha.test(bundle) &&
    Object.values(heads).every(head => typeof head === 'string' && oid.test(head)), 'Unexpected tag, review digest or source revisions.');
  const root = join(home, '.local/share/workflow-release/review', bundle);
  const index = await checkedJson(join(root, 'index.json'), bundle);
  requireRelease(index.target === target && index.tag === reviewTag && index.runner === manifest.runner_sha256 &&
    [manifest, index].every(row => (row.host === undefined || row.host === host) &&
      (row.target === undefined || row.target === target)),
    'Review target, tag or launcher mismatch.');
  const files = {
    Automation: await frozenFiles(root, 'Automation', index.ids.Automation),
    Dashboard: await frozenFiles(root, 'Dashboard', index.ids.Dashboard),
  };
  checkRegionalInputs(code, files, index.runtime);
  let automationPatch: Buffer | undefined;
  if (layout) {
    requireRelease(Object.keys(index.runtime).length === layout.size, 'Unexpected regional runtime inventory.');
    automationPatch = await regular(join(downloads, 'automation-' + code + '-' + match[2] + '.patch'));
    requireRelease(digest(automationPatch) === manifest.automation_patch_sha256, 'Automation patch checksum mismatch.');
  }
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
    if (layout) {
      const expected = layout.get(key);
      requireRelease(expected && file.repository === expected[0] && file.path === expected[1] && file.mode === expected[2],
        'Regional runtime mapping mismatch: ' + key);
    }
  }
  requireRelease(files.Dashboard.some(f => f.path === binary && f.mode === 0o500 &&
    f.hash === index.runtime[binary]), 'Missing or changed clearance executable.');
  return { tag, target, host, bundle, heads, runner: index.runner, files, automationPatch };
}

export const isolated = {
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1',
  GIT_NO_LAZY_FETCH: '1', GIT_CONFIG_COUNT: '0',
};
export const safeGit = ['-c', 'core.hooksPath=/dev/null', '-c', 'gc.auto=0'];

export function annotation(review: Review, name: Repository) {
  return `${review.tag} ${name} offline release review\n\nReview SHA-256 ${review.bundle}\nRunner SHA-256 ${review.runner}`;
}

// Validate the complete ref with Git. No user-provided tag becomes a path or option.
export async function tagRef(dir: string, tag: string) {
  const ref = 'refs/tags/' + tag;
  requireRelease(tag && !tag.includes('\0') && Buffer.from(tag).toString() === tag &&
    await git(dir, [...safeGit, 'check-ref-format', ref], { env: isolated }).then(() => true, () => false),
    'Invalid Git tag name.');
  return ref;
}

export async function initTagRepo(dir: string, login: string) {
  const run = async (...args: string[]) => (await git(dir, [...safeGit, ...args], { env: isolated })).trim();
  await run('init', '--bare', '--quiet', '--object-format=sha1', '--template=');
  await run('config', 'user.name', login);
  await run('config', 'user.email', login + '@users.noreply.github.com');
  return run;
}

// Use the object format directly so leading '-' and '#' are literal, including
// in the annotation. Only create refs in this disposable repository.
export async function annotatedTag(dir: string, tag: string, commit: string, message: string) {
  const ref = await tagRef(dir, tag);
  const run = async (...args: string[]) => (await git(dir, [...safeGit, ...args], { env: isolated })).trim();
  const author = await run('var', 'GIT_COMMITTER_IDENT');
  await writeFile(join(dir, 'annotation'), `object ${commit}\ntype commit\ntag ${tag}\ntagger ${author}\n\n${message}\n`,
    { flag: 'wx', mode: 0o600 });
  const object = await run('hash-object', '-w', '-t', 'tag', '--', 'annotation');
  await run('update-ref', '--no-deref', ref, object, '0'.repeat(40));
  return object;
}

export async function buildSnapshot(dir: string, review: Review, name: Repository, login: string) {
  const run = await initTagRepo(dir, login);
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
  const object = await annotatedTag(dir, review.tag, commit, message);
  return { tree, commit, object };
}
