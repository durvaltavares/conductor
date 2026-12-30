import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../workspace/git.js';
import {
  annotation, branches, buildSnapshot, isolated, repositories, requireRelease, safeGit,
  type Pair, type Repository, type Review,
} from './workflow-snapshot.js';

export type Operation = 'preview' | 'publish' | 'verify';
export type Api = (path: string) => Promise<unknown>;
type Snapshot = Awaited<ReturnType<typeof buildSnapshot>>;
interface Ruleset {
  id: number;
  enforcement: string;
  target: string;
  conditions?: { ref_name?: { include: string[]; exclude: string[] } };
  rules?: { type: string }[];
}

// Workflow tags have one path component. Interpret only patterns whose meaning is unambiguous.
function matches(pattern: string, ref: string) {
  if (pattern === '~ALL') return true;
  if (pattern === '~DEFAULT_BRANCH') return false;
  requireRelease(/^refs\/tags\/[a-z0-9_*?.-]+$/i.test(pattern), 'Unsupported GitHub tag ruleset pattern.');
  return new RegExp('^' + pattern.replaceAll('.', '\\.').replaceAll('*', '.*').replaceAll('?', '.') + '$').test(ref);
}

export async function checkPolicy(api: Api, name: Repository, ref: string) {
  const repo = 'RailPod/' + name;
  const path = 'repos/' + repo;
  const metadata = await api(path) as { full_name: string; default_branch: string; permissions?: { push?: boolean } };
  requireRelease(metadata.full_name === repo && metadata.default_branch === branches[name] && metadata.permissions?.push,
    repo + ': unexpected repository, default branch or missing push permission.');
  const active = new Set<string>();
  for (let page = 1; ; page++) {
    const rulesets = await api(path + '/rulesets?includes_parents=true&targets=tag&per_page=100&page=' + page) as Ruleset[];
    requireRelease(Array.isArray(rulesets), 'Cannot establish GitHub tag protection.');
    for (const summary of rulesets) {
      if (summary.target !== 'tag' || summary.enforcement !== 'active') continue;
      const rule = await api(path + '/rulesets/' + summary.id + '?includes_parents=true') as Ruleset;
      const names = rule.conditions?.ref_name;
      if (rule.target !== 'tag' || rule.enforcement !== 'active' || !names ||
          !names.include.some(p => matches(p, ref)) || names.exclude.some(p => matches(p, ref))) continue;
      for (const r of rule.rules ?? []) active.add(r.type);
    }
    if (rulesets.length < 100) break;
  }
  requireRelease(active.has('update') && active.has('deletion'),
    repo + ': active rules protecting ' + ref + ' against updates and deletion are required.');
}

interface Publisher {
  roots: Pair<string>;
  login: string;
  authorize: () => Promise<void>;
  policy: (name: Repository, ref: string) => Promise<void>;
  remote: (dir: string, name: Repository, args: string[]) => Promise<string>;
}

const local = async (dir: string, ...args: string[]) =>
  (await git(dir, [...safeGit, ...args], { env: isolated, timeoutMs: 30_000 })).trimEnd();

async function localTag(root: string, ref: string) {
  const refs = await local(root, 'for-each-ref', '--format=%(refname) %(objectname)', ref);
  return refs.split('\n').find(line => line.startsWith(ref + ' '))?.split(' ')[1];
}

// Also inspect the pinned default branch. create events can use workflows there, and
// [skip ci] alone does not suppress them. Only the reviewed manual workflow may be present.
async function checkSource(root: string, head: string, dir: string, name: Repository, tree: string) {
  const entries = (await local(root, 'ls-tree', '-rz', head)).split('\0').filter(Boolean);
  const frozen = (await local(dir, 'ls-tree', '-rz', tree)).split('\0').filter(Boolean);
  const source = new Map(entries.map(entry => {
    const tab = entry.indexOf('\t');
    return [entry.slice(tab + 1), entry.slice(0, tab).split(' ')[2]];
  }));
  for (const path of source.keys()) {
    if (path && /^\.github\/workflows\/.*\.ya?ml$/i.test(path)) {
      requireRelease(frozen.some(e => e.endsWith('\t' + path) && e.startsWith('100') && e.includes(' ' + source.get(path) + '\t')),
        name + ': unreviewed GitHub Actions workflow on the default branch.');
    }
  }
  if (name === 'Dashboard') {
    for (const entry of frozen) {
      const [info, path] = entry.split('\t');
      if (path !== 'clearances/clearances') requireRelease(source.get(path!) === info!.split(' ')[2],
        'Dashboard source differs from the review: ' + path);
    }
  }
}

export async function publishPair(review: Review, mode: Operation, publisher: Publisher) {
  const { roots, login, authorize, remote, policy } = publisher;
  const ref = 'refs/tags/' + review.tag;
  const stage = await mkdtemp(join(tmpdir(), 'conductor-workflow-'));
  const directory = (name: Repository) => join(stage, name);
  const snapshots = {} as Pair<Snapshot>;
  const verified: string[] = [];
  let phase = 'Preparing review';
  const inspect = async (name: Repository) => {
    const branch = 'refs/heads/' + branches[name];
    const raw = await remote(directory(name), name, ['ls-remote', '--', 'origin', branch, ref, ref + '^{}']);
    const found = new Map(raw.trim().split('\n').map(line => {
      const [hash, key] = line.split('\t');
      return [key, hash];
    }));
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
      await checkSource(roots[name], review.heads[name], dir, name, snapshot.tree);
      await policy(name, ref);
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
    if (mode === 'preview') return { state: 'preview', tag: review.tag, heads: review.heads,
      trees: { Automation: snapshots.Automation.tree, Dashboard: snapshots.Dashboard.tree } };
    if (mode === 'publish') {
      for (const name of repositories) {
        phase = name + ' publication';
        await policy(name, ref);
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
      await authorize();
      if (!await localTag(root, ref)) {
        await local(root, 'fetch', '--no-tags', '--no-prune', '--no-write-fetch-head', '--no-recurse-submodules', '--', directory(name), object);
        await authorize();
        await local(root, 'update-ref', '--no-deref', ref, object, '0'.repeat(40));
      }
      requireRelease(await localTag(root, ref) === object && await local(root, 'rev-parse', ref + '^{commit}') === commit,
        name + ': local tag verification failed.');
    }
    return { state: 'verified', tag: review.tag, Automation: snapshots.Automation.commit, Dashboard: snapshots.Dashboard.commit,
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
