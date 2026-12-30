import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../workspace/git.js';
import {
  annotation, branches, buildSnapshot, isolated, repositories, requireRelease, safeGit, tagRef,
  type Pair, type Repository, type Review,
} from './workflow-snapshot.js';

export type Operation = 'preview' | 'publish' | 'verify';
export type Api = (path: string) => Promise<unknown>;
type Snapshot = Awaited<ReturnType<typeof buildSnapshot>>;

// GitHub enforces any server-side restrictions on tag creation. Publishing
// needs repository access but does not require permission to inspect rulesets.
export async function checkRepository(api: Api, name: Repository) {
  const repo = 'RailPod/' + name;
  const metadata = await api('repos/' + repo) as { full_name: string; default_branch: string; permissions?: { push?: boolean } };
  requireRelease(metadata.full_name === repo && metadata.default_branch === branches[name] && metadata.permissions?.push === true,
    repo + ': unexpected repository, default branch or missing push permission.');
}

interface Publisher {
  roots: Pair<string>;
  login: string;
  authorize: () => Promise<void>;
  checkAccess: (name: Repository) => Promise<void>;
  remote: (dir: string, name: Repository, args: string[]) => Promise<string>;
}

export const local = async (dir: string, ...args: string[]) =>
  (await git(dir, [...safeGit, ...args], { env: isolated, timeoutMs: 30_000 })).trimEnd();

// An existing "release" also prevents creating "release/09", and vice versa.
// Check both repositories before pushing the first tag of a pair.
export function tagRefs(raw: string, ref: string) {
  const refs = new Map<string, string>();
  for (const line of raw.split('\n')) {
    const [id, key] = line.split('\t');
    if (!id || !key) continue;
    requireRelease(!key.startsWith(ref + '/') && !ref.startsWith(key + '/'),
      'Tag name conflicts with an existing ref: ' + key);
    refs.set(key, id);
  }
  return refs;
}

export async function localTag(root: string, ref: string) {
  const refs = await git(root, [...safeGit, 'for-each-ref', '--format=%(objectname)%09%(refname)', 'refs/tags'],
    { env: isolated, timeoutMs: 30_000 });
  return tagRefs(refs, ref).get(ref);
}

export async function installTag(root: string, dir: string, ref: string, object: string, commit: string, authorize: () => Promise<void>) {
  await authorize();
  if (!await localTag(root, ref)) {
    await local(root, 'fetch', '--no-tags', '--no-prune', '--no-write-fetch-head', '--no-recurse-submodules', '--', dir, object);
    await authorize();
    await local(root, 'update-ref', '--no-deref', ref, object, '0'.repeat(40));
  }
  requireRelease(await localTag(root, ref) === object && await local(root, 'rev-parse', ref + '^{commit}') === commit,
    'Local tag verification failed.');
}

// Also inspect the pinned default branch. create events can use workflows there, and
// [skip ci] alone does not suppress them. Only the reviewed manual workflow may be present.
async function checkSource(root: string, review: Review, dir: string, name: Repository, tree: string) {
  const head = review.heads[name];
  const entries = (await local(root, 'ls-tree', '-rz', head)).split('\0').filter(Boolean);
  const frozen = (await local(dir, 'ls-tree', '-rz', tree)).split('\0').filter(Boolean);
  const source = new Map(entries.map(entry => {
    const tab = entry.indexOf('\t');
    return [entry.slice(tab + 1), entry.slice(0, tab)];
  }));
  for (const path of source.keys()) {
    if (path && /^\.github\/workflows\/.*\.ya?ml$/i.test(path)) {
      requireRelease(frozen.includes(source.get(path) + '\t' + path),
        name + ': unreviewed GitHub Actions workflow on the default branch.');
    }
  }
  if (name === 'Automation' && !review.automationPatch) return;
  let baseline = frozen;
  if (name === 'Automation' && review.automationPatch) {
    // Undo the reviewed delta only in the disposable bare index. The snapshot
    // commit, review directory and both project checkouts remain untouched.
    await writeFile(join(dir, 'review.patch'), review.automationPatch, { flag: 'wx', mode: 0o600 });
    await local(dir, 'apply', '--cached', '--reverse', '--whitespace=nowarn', 'review.patch');
    baseline = (await local(dir, 'ls-tree', '-rz', await local(dir, 'write-tree'))).split('\0').filter(Boolean);
    requireRelease(baseline.length === frozen.length && frozen.every((entry, i) =>
      baseline[i]!.split('\t')[1] === entry.split('\t')[1]), 'Unexpected Automation patch paths.');
  }
  for (const entry of baseline) {
    const [info, path] = entry.split('\t');
    if (name === 'Dashboard' && path === 'clearances/clearances') continue;
    if (name === 'Automation' && path === 'legacy-deploy.fixture') {
      requireRelease(review.files.Automation.some(f => f.path === path && f.mode === 0o400 &&
        f.hash === 'a133fd4ea611d10f9f3bd911ff4dd48f2ba568e2c42a8dd68a8e93c3ba1819b3'), 'Unexpected legacy deployment fixture.');
      continue;
    }
    requireRelease(source.get(path!) === info, name + ' source differs from the review: ' + path);
  }
}

export async function publishPair(review: Review, mode: Operation, publisher: Publisher) {
  const { roots, login, authorize, remote, checkAccess } = publisher;
  const ref = await tagRef(roots.Automation, review.tag);
  const stage = await mkdtemp(join(tmpdir(), 'conductor-workflow-'));
  const directory = (name: Repository) => join(stage, name);
  const snapshots = {} as Pair<Snapshot>;
  const verified: string[] = [];
  let phase = 'Preparing review';
  const inspect = async (name: Repository) => {
    const branch = 'refs/heads/' + branches[name];
    const raw = await remote(directory(name), name, ['ls-remote', '--', 'origin', branch, 'refs/tags/*']);
    const found = tagRefs(raw, ref);
    requireRelease(found.get(branch) === review.heads[name], name + ': unexpected remote branch revision.');
    return { object: found.get(ref), commit: found.get(ref + '^{}') };
  };
  const confirm = async (name: Repository) => {
    const actual = await inspect(name);
    const expected = snapshots[name];
    requireRelease(actual.object === expected.object && actual.commit === expected.commit,
      name + ': remote tag object or peeled commit mismatch.');
  };
  try {
    await authorize();
    for (const name of repositories) {
      phase = name + ' preflight';
      const dir = directory(name);
      await mkdir(dir);
      const snapshot = await buildSnapshot(dir, review, name, login);
      snapshots[name] = snapshot;
      const existing = await localTag(roots[name], ref);
      requireRelease(mode === 'verify' || !existing, name + ': local tag already exists.');
      await checkSource(roots[name], review, dir, name, snapshot.tree);
      await checkAccess(name);
      const found = await inspect(name);
      if (mode !== 'verify') {
        requireRelease(!found.object && !found.commit, name + ': remote tag already exists.');
        continue;
      }
      // Recovery is read-only at GitHub. Accept only an annotated tag directly naming
      // a root commit whose tree and review evidence match the frozen inputs.
      requireRelease(found.object && found.commit && (!existing || existing === found.object),
        name + ': missing annotated remote tag or conflicting local tag.');
      await remote(dir, name, ['fetch', '--no-tags', '--no-prune', '--no-recurse-submodules', '--', 'origin', ref + ':refs/verified/release']);
      const content = await local(dir, 'cat-file', 'tag', found.object);
      requireRelease(await local(dir, 'rev-parse', 'refs/verified/release') === found.object &&
        content.startsWith(`object ${found.commit}\ntype commit\ntag ${review.tag}\n`) &&
        content.split('\n\n').slice(1).join('\n\n') === annotation(review, name) &&
        await local(dir, 'rev-list', '--parents', '-1', found.commit) === found.commit &&
        await local(dir, 'rev-parse', found.commit + '^{tree}') === snapshot.tree,
        name + ': existing tag or snapshot differs from review.');
      Object.assign(snapshot, found);
    }
    const identity = { tag: review.tag, target: review.target, host: review.host };
    if (mode === 'preview') return { state: 'preview', ...identity, heads: review.heads,
      trees: { Automation: snapshots.Automation.tree, Dashboard: snapshots.Dashboard.tree } };
    if (mode === 'publish') {
      for (const name of repositories) {
        phase = name + ' publication';
        await checkAccess(name);
        requireRelease(!(await inspect(name)).object && !await localTag(roots[name], ref), name + ': tag appeared during publication.');
        await authorize();
        // Never force, follow other tags, push a branch or delete a ref. A racing creator wins.
        const result = await remote(directory(name), name, ['push', '--porcelain', '--no-follow-tags', '--recurse-submodules=no',
          '--', 'origin', ref + ':' + ref]);
        requireRelease(result.split('\n').some(line => line.startsWith('*\t' + ref + ':' + ref + '\t')),
          'GitHub did not report creation of a new tag.');
        await confirm(name);
        verified.push(name + ' ' + snapshots[name].object + ' → ' + snapshots[name].commit);
      }
    }
    phase = 'Final remote verification';
    for (const name of repositories) await confirm(name);
    for (const name of repositories) {
      phase = name + ' local installation';
      const root = roots[name];
      const { object, commit } = snapshots[name];
      await installTag(root, directory(name), ref, object, commit, authorize);
    }
    return { state: 'verified', ...identity, Automation: snapshots.Automation.commit, Dashboard: snapshots.Dashboard.commit,
      objects: { Automation: snapshots.Automation.object, Dashboard: snapshots.Dashboard.object } };
  } catch (error) {
    throw new Error(phase + ' failed. ' +
      (verified.length ? 'Verified at GitHub: ' + verified.join(', ') + '. ' : '') +
      (phase.endsWith('publication') ? 'Inspect both origins before any retry. No tags were rolled back. ' : '') +
      (error instanceof Error ? error.message : 'Unknown error'));
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
