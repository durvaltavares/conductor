/** Offline Workflow publisher checks. All origins and checkouts are disposable. */
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { git } from '../workspace/git.js';
import { workflowRunner } from './workflow.js';
import { branches, checkWorkflow, digest, isolated, readReview, repositories, safeGit, type Pair, type Repository } from './workflow-snapshot.js';
import { checkRepository, publishPair } from './workflow-publish.js';

const home = await mkdtemp(join(tmpdir(), 'wf-publisher-test-'));
const tag = 'WF-DEV-20261230-RELEASE-08';
const ref = 'refs/tags/' + tag;
const binary = 'clearances/clearances';
const run = async (dir: string, ...args: string[]) =>
  (await git(dir, [...safeGit, ...args], { env: isolated })).trim();
const json = (value: unknown) => Buffer.from(JSON.stringify(value));
const roots = { Automation: join(home, 'Automation'), Dashboard: join(home, 'Dashboard') };
const heads = {} as Pair<string>;
const origin = (name: Repository) => roots[name] + '.git';

async function fixture() {
  const inputs: Pair<Record<string, Buffer>> = {
    Automation: Object.fromEntries(workflowRunner.map(file => ['workflow-ec2-ubuntu/' + file, Buffer.from(file)])),
    Dashboard: { 'source file': Buffer.from('source\n'), [binary]: Buffer.from([0, 255, 127, 69]) },
  };
  const ids = {} as Pair<string>;
  const indexes = {} as Pair<Buffer>;
  for (const name of repositories) {
    const dir = roots[name];
    await mkdir(dir);
    await run(dir, 'init', '--template=', '-b', branches[name]);
    await writeFile(join(dir, 'source file'), 'source\n');
    await writeFile(join(dir, '.gitignore'), binary + '\n');
    await run(dir, 'add', '.');
    await run(dir, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.org', 'commit', '-m', 'base ' + name);
    heads[name] = await run(dir, 'rev-parse', 'HEAD');
    await run(dir, 'tag', 'prior', 'HEAD');
    await run(home, 'clone', '--bare', '--template=', dir, origin(name));
    await writeFile(join(dir, 'source file'), 'uncommitted work');
    indexes[name] = json(Object.fromEntries(Object.entries(inputs[name]).map(([path, bytes]) =>
      [path, [path === binary ? 0o500 : 0o400, digest(bytes)]])));
    ids[name] = digest(indexes[name]);
  }
  const runner = digest(Buffer.from(workflowRunner.join('')));
  const hash = digest(inputs.Dashboard[binary]!);
  const index = json({ target: 'workflow-dev', tag, ids, runner, runtime: { [binary]: hash } });
  const bundle = digest(index);
  const root = join(home, '.local/share/workflow-release/review', bundle);
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'index.json'), index);
  for (const name of repositories) {
    await writeFile(join(root, name + '.json'), indexes[name]);
    for (const [path, bytes] of Object.entries(inputs[name])) {
      const input = join(root, name, path);
      await mkdir(dirname(input), { recursive: true });
      await writeFile(input, bytes, { mode: path === binary ? 0o500 : 0o400 });
    }
  }
  const downloads = join(home, 'Downloads/workflow-dev-08');
  await mkdir(downloads, { recursive: true });
  const manifest = json({ proposed_tag: tag, automation_tooling_base: heads.Automation, dashboard_source: heads.Dashboard,
    bundle_sha256: bundle, runner_sha256: runner, runtime: { [binary]: { path: binary, repository: 'Dashboard', source_sha256: hash } } });
  await writeFile(join(downloads, 'build-manifest.json'), manifest);
  return { root, checksum: digest(manifest) };
}

try {
  const { root, checksum } = await fixture();
  const review = await readReview(home, tag, checksum);
  await assert.rejects(readReview(home, tag, '0'.repeat(64)), /Checksum/);
  await assert.rejects(readReview(home, tag.replace('DEV', 'US'), checksum), /DEV/);
  await chmod(join(root, 'Dashboard', binary), 0o400);
  await assert.rejects(readReview(home, tag, checksum), /mode/);
  await chmod(join(root, 'Dashboard', binary), 0o500);
  assert.throws(() => checkWorkflow('.github/workflows/push.yaml', checksum), /Unreviewed/);
  // The DEV identity can publish without rulesets or access to the rules API.
  const metadata = (name: Repository) => ({
    full_name: 'RailPod/' + name, default_branch: branches[name], permissions: { push: true },
  });
  const checkAccess = (name: Repository) => checkRepository(async path => {
    assert.equal(path, 'repos/RailPod/' + name);
    return metadata(name);
  }, name);
  for (const invalid of [
    { full_name: 'RailPod/Dashboard' }, { default_branch: 'development' },
    { permissions: { push: false } }, { permissions: {} },
  ]) {
    await assert.rejects(checkRepository(async () => ({ ...metadata('Automation'), ...invalid }), 'Automation'),
      /unexpected repository, default branch or missing push permission/);
  }
  await assert.rejects(checkRepository(async () => { throw new Error('metadata unavailable'); }, 'Dashboard'),
    /metadata unavailable/);
  const publisher = {
    roots, login: 'test', authorize: async () => {},
    checkAccess,
    remote: (dir: string, name: Repository, args: string[]) => run(dir, ...args.map(a => a === 'origin' ? origin(name) : a)),
  };
  const absent = async (dir: string) => assert.equal(await run(dir, 'for-each-ref', ref), '');
  assert.equal((await publishPair(review, 'preview', publisher)).state, 'preview');
  await assert.rejects(publishPair(review, 'publish', { ...publisher, remote: async (dir, name, args) =>
    (await publisher.remote(dir, name, args)).replace(heads.Automation, heads.Dashboard) }), /revision/);
  // A grant can disappear between preflight and the first push.
  let automationChecks = 0;
  await assert.rejects(publishPair(review, 'publish', { ...publisher, checkAccess: async name => {
    if (name === 'Automation' && ++automationChecks === 2) {
      return checkRepository(async () => ({ ...metadata(name), permissions: { push: false } }), name);
    }
    await checkAccess(name);
  } }), /missing push permission/);
  let allowed = true;
  await assert.rejects(publishPair(review, 'publish', { ...publisher, authorize: async () => {
    if (!allowed) throw new Error('revoked');
    allowed = false;
  } }), /revoked/);
  for (const name of repositories) {
    await absent(roots[name]);
    await absent(origin(name));
  }
  const result = await publishPair(review, 'publish', publisher);
  assert.equal(result.state, 'verified');
  for (const name of repositories) {
    const dir = roots[name];
    const commit = await run(dir, 'rev-parse', ref + '^{}');
    assert.equal(await run(dir, 'rev-list', '-1', '--parents', commit), commit);
    assert.equal(await run(dir, 'cat-file', '-t', ref), 'tag');
    assert.equal(await run(dir, 'rev-parse', ref), await run(origin(name), 'rev-parse', ref));
    assert.equal(await run(origin(name), 'rev-parse', 'refs/heads/' + branches[name]), heads[name]);
    assert.equal(await run(origin(name), 'rev-parse', 'prior'), heads[name]);
    assert.equal(await run(dir, 'status', '--porcelain'), 'M "source file"');
  }
  assert.match(await run(roots.Dashboard, 'ls-tree', ref, binary), /^100755 blob /);
  await assert.rejects(publishPair(review, 'publish', publisher), /local tag already exists/);
  assert.deepEqual(await publishPair(review, 'verify', publisher), result);
  const fresh = { Automation: join(home, 'new-a'), Dashboard: join(home, 'new-d') };
  for (const name of repositories) await run(home, 'clone', '--no-tags', '--template=', origin(name), fresh[name]);
  await assert.rejects(publishPair({ ...review, bundle: '0'.repeat(64) }, 'verify', { ...publisher, roots: fresh }), /differs from review/);
  for (const name of repositories) await absent(fresh[name]);
  assert.deepEqual(await publishPair(review, 'verify', { ...publisher, roots: fresh }), result);
  for (const name of repositories) assert.equal(await run(fresh[name], 'rev-parse', ref), await run(origin(name), 'rev-parse', ref));
  const next = { ...review, tag: tag.slice(0, -1) + '9' };
  await assert.rejects(publishPair(next, 'publish', { ...publisher, remote: async (dir, name, args) => {
    if (name === 'Dashboard' && args[0] === 'push') throw new Error('rejected');
    return publisher.remote(dir, name, args);
  } }), /Verified at GitHub: Automation.*rejected/);
  const first = await run(origin('Automation'), 'rev-parse', next.tag);
  await assert.rejects(publishPair(next, 'publish', publisher), /remote tag already exists/);
  assert.equal(await run(origin('Automation'), 'rev-parse', next.tag), first);
  for (const dir of [roots.Automation, roots.Dashboard, origin('Dashboard')]) {
    assert.equal(await run(dir, 'for-each-ref', 'refs/tags/' + next.tag), '');
  }
  console.log('Workflow tag publication without rulesets, verification, access, drift, collisions and partial failure passed.');
} finally {
  await rm(home, { recursive: true, force: true });
}
