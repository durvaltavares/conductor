/** Annotate an existing project commit, independently of the Workflow snapshot builder. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../workspace/git.js';
import { annotatedTag, checkWorkflow, digest, initTagRepo, isolated, requireRelease, safeGit, tagRef } from './workflow-snapshot.js';
import { installTag, local, localTag, tagRefs, type Operation } from './workflow-publish.js';

interface TagPublisher {
  root: string;
  login: string;
  authorize: () => Promise<void>;
  remote: (dir: string, args: string[]) => Promise<string>;
}

// Tag events can read workflows on either the default branch or the tagged commit.
async function checkActions(root: string, revision: string) {
  const entries = await local(root, 'ls-tree', '-rz', revision, '--', '.github/workflows');
  for (const row of entries.split('\0')) {
    const [info, path] = row.split('\t');
    if (!path || !/\.ya?ml$/i.test(path)) continue;
    const bytes = await git(root, [...safeGit, 'cat-file', 'blob', info!.split(' ')[2]!], { env: isolated });
    checkWorkflow(path, digest(Buffer.from(bytes)));
  }
}

export async function publishTag(mode: Operation, tag: string, commit: string, message: string, publisher: TagPublisher) {
  const { root, login, authorize, remote } = publisher;
  const ref = await tagRef(root, tag);
  requireRelease(/^[0-9a-f]{40}$/.test(commit), 'Supply the full commit SHA.');
  const dir = await mkdtemp(join(tmpdir(), 'conductor-tag-'));
  const inspect = async () => {
    const result = await remote(dir, ['ls-remote', '--', 'origin', 'HEAD', 'refs/heads/*', 'refs/tags/*']);
    const refs = tagRefs(result, ref);
    return { head: refs.get('HEAD'), object: refs.get(ref), peeled: refs.get(ref + '^{}'), refs };
  };
  try {
    await authorize();
    await initTagRepo(dir, login);
    const existing = await localTag(root, ref);
    const before = await inspect();
    let object = before.object;
    if (mode === 'verify') {
      requireRelease(object && before.peeled === commit && (!existing || existing === object),
        'Missing annotated tag, wrong commit or conflicting local tag.');
      await remote(dir, ['fetch', '--no-tags', '--depth=1', '--no-recurse-submodules', '--', 'origin', ref + ':refs/verified/tag']);
      requireRelease(await local(dir, 'rev-parse', 'refs/verified/tag') === object &&
        (await local(dir, 'cat-file', 'tag', object)).startsWith(`object ${commit}\ntype commit\ntag ${tag}\n`),
        'Remote tag does not directly annotate the requested commit.');
    } else {
      requireRelease(!existing && !object && !before.peeled, 'Tag already exists locally or remotely.');
      requireRelease(before.head && await local(root, 'cat-file', '-t', commit) === 'commit', 'Expected an existing project commit.');
      // Require evidence of membership in a current remote branch, including older revisions.
      const branches = await local(root, 'for-each-ref', '--contains=' + commit, '--format=%(objectname)', 'refs/heads', 'refs/remotes/origin');
      const tips = new Set([commit, ...branches.split('\n')]);
      requireRelease([...before.refs].some(([key, id]) => key?.startsWith('refs/heads/') && id && tips.has(id)),
        'Commit is not on a known GitHub branch. Refresh the project refs and retry.');
      for (const revision of new Set([before.head, commit])) await checkActions(root, revision);
      if (mode === 'preview') return { state: 'preview', tag, commit };
      await local(dir, 'fetch', '--no-tags', '--depth=1', '--no-recurse-submodules', '--', root, commit);
      object = await annotatedTag(dir, tag, commit, message);
      const current = await inspect();
      requireRelease(!current.object && current.head === before.head && !await localTag(root, ref),
        'Tag or default branch changed during publication.');
      await authorize();
      const result = await remote(dir, ['push', '--porcelain', '--no-follow-tags', '--recurse-submodules=no',
        '--', 'origin', ref + ':' + ref]);
      requireRelease(result.split('\n').some(line => line.startsWith('*\t' + ref + ':' + ref + '\t')),
        'GitHub did not report creation of a new tag.');
    }
    const after = await inspect();
    requireRelease(after.object === object && after.peeled === commit, 'Remote tag or peeled commit mismatch.');
    await installTag(root, dir, ref, object, commit, authorize);
    return { state: 'verified', tag, commit, object };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
