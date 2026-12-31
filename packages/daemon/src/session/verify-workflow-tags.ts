/** Offline Workflow publisher checks. All origins and checkouts are disposable. */
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { git } from '../workspace/git.js';
import { workflowRunner } from './workflow.js';
import { branches, buildSnapshot, checkWorkflow, digest, isolated, readReview, repositories, safeGit, auRuntime, usRuntime, type Pair, type Repository } from './workflow-snapshot.js';
import { publishTag } from './github-tag.js';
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

const usTag = 'WF-US-20261230-RELEASE-09';
const auTag = 'WF-AU-20261231-RELEASE-09';
async function fixture(region: 'dev' | 'us' | 'au' = 'dev', dirs = roots) {
  const regional = region !== 'dev';
  const au = region === 'au';
  const label = au ? auTag : regional ? usTag : tag;
  const downloads = join(home, 'Downloads', au ? 'workflow-au-09' : regional ? 'workflow-us-09' : 'workflow-dev-08');
  await mkdir(downloads, { recursive: true });
  const inputs: Pair<Record<string, Buffer>> = {
    Automation: Object.fromEntries(workflowRunner.map(file => ['workflow-ec2-ubuntu/' + file, Buffer.from(file)])),
    Dashboard: { 'source file': Buffer.from('source\n'), [binary]: Buffer.from([0, 255, 127, 69]) },
  };
  const runtime: Record<string, { path: string; repository: Repository; source_sha256: string; mode: string }> = {};
  let patch: Buffer | undefined;
  if (regional) {
    if (au) inputs.Automation['docs/WORKFLOW_AU_TAGS.json'] = json({ target: 'workflow-au', host: 'workflow.au.rail-pod.com',
      region: 'ap-southeast-2', selector: 'australia', workers: 2 });
    else inputs.Automation['docs/WORKFLOW_US_TAGS.json'] = json({ target: 'workflow', host: 'workflow.rail-pod.com',
      region: 'us-east-1', selector: 'production', workers: 4 });
    for (const [key, [repository, path, mode]] of (au ? auRuntime : usRuntime)) {
      const bytes = inputs[repository][path] ??= Buffer.from(path);
      runtime[key] = { path, repository, source_sha256: digest(bytes), mode };
    }
  } else {
    runtime[binary] = { path: binary, repository: 'Dashboard', source_sha256: digest(inputs.Dashboard[binary]!), mode: '0755' };
  }
  const ids = {} as Pair<string>;
  const indexes = {} as Pair<Buffer>;
  for (const name of repositories) {
    const dir = dirs[name];
    await mkdir(dir);
    await run(dir, 'init', '--template=', '-b', branches[name]);
    await writeFile(join(dir, 'source file'), 'source\n');
    await writeFile(join(dir, '.gitignore'), binary + '\n');
    if (regional) {
      for (const [path, bytes] of Object.entries(inputs[name])) {
        if (path === binary) continue;
        await mkdir(dirname(join(dir, path)), { recursive: true });
        await writeFile(join(dir, path), path === 'workflow-ec2-ubuntu/pilot.py' ? 'original' : bytes);
      }
    }
    await run(dir, 'add', '.');
    await run(dir, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.org', 'commit', '-m', 'base ' + name);
    heads[name] = await run(dir, 'rev-parse', 'HEAD');
    if (regional && name === 'Automation') {
      const path = 'workflow-ec2-ubuntu/pilot.py';
      await writeFile(join(dir, path), inputs.Automation[path]!);
      patch = Buffer.from(await run(dir, 'diff', '--', path) + '\n');
      await writeFile(join(downloads, 'automation-' + region + '-09.patch'), patch);
    }
    await run(dir, 'tag', 'prior', 'HEAD');
    await run(home, 'clone', '--bare', '--template=', dir, dir + '.git');
    await writeFile(join(dir, 'source file'), 'uncommitted work');
    indexes[name] = json(Object.fromEntries(Object.entries(inputs[name]).map(([path, bytes]) =>
      [path, [path === binary ? 0o500 : 0o400, digest(bytes)]])));
    ids[name] = digest(indexes[name]);
  }
  const runner = digest(Buffer.from(workflowRunner.join('')));
  const index = json({ target: au ? 'workflow-au' : regional ? 'workflow' : 'workflow-dev', tag: label, ids, runner,
    runtime: Object.fromEntries(Object.entries(runtime).map(([k, v]) => [k, v.source_sha256])) });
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
  const manifest = json({ proposed_tag: label, automation_tooling_base: heads.Automation, dashboard_source: heads.Dashboard,
    bundle_sha256: bundle, runner_sha256: runner, runtime, automation_patch_sha256: patch && digest(patch) });
  await writeFile(join(downloads, 'build-manifest.json'), manifest);
  return { root, downloads, manifest, checksum: digest(manifest) };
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
  // Git names are independent of the frozen package identifier and never become paths.
  const alias = await readReview(home, 'versions/2.0.0-rc.1+build.5', checksum, tag);
  const custom = await publishPair(alias, 'publish', publisher);
  assert.deepEqual(await publishPair(alias, 'verify', publisher), custom);
  assert.equal(custom.tag, alias.tag);
  await assert.rejects(readReview(home, usTag, checksum, tag), /regions differ/);
  const single = { root: roots.Automation, login: publisher.login, authorize: publisher.authorize,
    remote: (dir: string, args: string[]) => publisher.remote(dir, 'Automation', args) };
  for (const invalid of ['', 'bad name', '../outside', 'a:b', 'bad.lock', 'a//b', 'x@{1}', 'refs/*', 'x\ny', 'bad\0name']) {
    await assert.rejects(publishTag('preview', invalid, heads.Automation, invalid, single), /Invalid Git tag/);
    await assert.rejects(readReview(home, invalid, checksum, tag), /Invalid Git tag/);
  }
  const sha = heads.Automation;
  await assert.rejects(publishTag('preview', 'ok', 'HEAD', 'ok', single), /full commit/);
  for (const label of ['v1.2.3', 'production-2026-12-30', 'releases/東京+42', '-option', '#candidate', 'build$7']) {
    const named = 'refs/tags/' + label;
    assert.equal((await publishTag('preview', label, sha, label, single)).state, 'preview');
    assert.equal(await run(origin('Automation'), 'for-each-ref', named), '');
    const published = await publishTag('publish', label, sha, label, single);
    assert.equal(published.state, 'verified');
    assert.equal(await run(origin('Automation'), 'rev-parse', named + '^{}'), sha);
    assert.equal(await run(single.root, 'cat-file', '-t', named), 'tag');
    assert.deepEqual(await publishTag('verify', label, sha, label, single), published);
    await assert.rejects(publishTag('publish', label, sha, label, single), /already exists/);
    await assert.rejects(publishTag('verify', label, heads.Dashboard, label, single), /wrong commit/);
  }
  for (const conflict of ['v1.2.3/child', 'releases']) {
    await assert.rejects(publishTag('preview', conflict, sha, conflict, single), /conflicts/);
  }
  const remoteConflict = await readReview(home, 'team/first', checksum, tag);
  await run(origin('Dashboard'), 'tag', 'team', heads.Dashboard);
  await assert.rejects(publishPair(remoteConflict, 'publish', publisher), /conflicts/);
  assert.equal(await run(origin('Automation'), 'for-each-ref', 'refs/tags/team'), '');
  assert.equal(await run(origin('Automation'), 'rev-parse', 'master'), sha);
  assert.equal(await run(origin('Dashboard'), 'tag', '-l', 'v1.2.3'), '');
  assert.equal(await run(single.root, 'status', '--porcelain'), 'M "source file"');
  console.log('Custom paired and single-project annotated tags, verification, invalid names and collisions passed.');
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
  // Use separate repositories for US. Seed the verification fixtures without a push.
  const usRoots = { Automation: join(home, 'us-a'), Dashboard: join(home, 'us-d') };
  const us = await fixture('us', usRoots);
  const usReview = await readReview(home, usTag, us.checksum);
  assert.equal(usRuntime.size, 31);
  const offline = { ...publisher, roots: usRoots, remote: (dir: string, name: Repository, args: string[]) => {
    assert.ok(['ls-remote', 'fetch'].includes(args[0]!));
    return run(dir, ...args.map(a => a === 'origin' ? usRoots[name] + '.git' : a));
  } };
  const usAlias = await readReview(home, 'production/us-2026.12', us.checksum, usTag);
  assert.equal((await publishPair(usAlias, 'preview', offline)).host, 'workflow.rail-pod.com');
  const preview = await publishPair(usReview, 'preview', offline);
  assert.ok('trees' in preview && preview.state === 'preview');
  assert.equal(preview.target, 'workflow');
  assert.equal(preview.host, 'workflow.rail-pod.com');
  const drift = usReview.files.Automation.map(file => file.path === 'dashboard.services/startWorkflow.sh'
    ? { ...file, bytes: Buffer.from('unreviewed drift') } : file);
  await assert.rejects(publishPair({ ...usReview, files: { ...usReview.files, Automation: drift } }, 'preview', offline),
    /Automation source differs/);
  await assert.rejects(publishPair(usReview, 'verify', offline), /missing annotated remote tag/);
  for (const name of repositories) {
    const seed = join(home, 'seed-' + name);
    await mkdir(seed);
    const snapshot = await buildSnapshot(seed, usReview, name, 'test');
    const usRef = 'refs/tags/' + usTag;
    for (const dir of [usRoots[name], usRoots[name] + '.git']) assert.equal(await run(dir, 'for-each-ref', usRef), '');
    await run(usRoots[name] + '.git', 'fetch', '--no-tags', seed, usRef + ':' + usRef);
    assert.equal(snapshot.tree, preview.trees[name]);
  }
  await assert.rejects(publishPair(usReview, 'preview', offline), /remote tag already exists/);
  assert.equal((await publishPair(usReview, 'verify', offline)).state, 'verified');
  for (const name of repositories) {
    assert.equal(await run(usRoots[name], 'rev-parse', usTag), await run(usRoots[name] + '.git', 'rev-parse', usTag));
  }
  assert.match(await run(usRoots.Dashboard, 'ls-tree', usTag, binary), /^100755 blob /);
  await assert.rejects(readReview(home, usTag.replace('US', 'AU'), us.checksum, usTag), /regions differ/);
  await assert.rejects(readReview(home, usTag, checksum), /Checksum/);
  const invalid = async (changes: object, expected: RegExp) => {
    const changed = json({ ...JSON.parse(us.manifest.toString()), ...changes });
    await writeFile(join(us.downloads, 'build-manifest.json'), changed);
    await assert.rejects(readReview(home, usTag, digest(changed)), expected);
  };
  await invalid({ host: 'workflow.dev.rail-pod.com' }, /target/);
  await invalid({ proposed_tag: usTag.replace('US', 'DEV') }, /Unexpected tag/);
  await invalid({ dashboard_source: 'development' }, /source revisions/);
  await invalid({ bundle_sha256: review.bundle }, /target/);
  await invalid({ automation_patch_sha256: '0'.repeat(64) }, /patch checksum/);
  const { runtime } = JSON.parse(us.manifest.toString());
  runtime[binary].mode = '0644';
  await invalid({ runtime }, /runtime mapping/);
  await writeFile(join(us.downloads, 'build-manifest.json'), us.manifest);
  await chmod(join(us.root, 'Dashboard', binary), 0o400);
  await assert.rejects(readReview(home, usTag, us.checksum), /mode/);
  const auRoots = { Automation: join(home, 'au-a'), Dashboard: join(home, 'au-d') };
  const au = await fixture('au', auRoots);
  const auReview = await readReview(home, auTag, au.checksum);
  assert.equal(auRuntime.size, 29);
  assert.equal(auReview.target, 'workflow-au');
  assert.equal(auReview.host, 'workflow.au.rail-pod.com');
  await assert.rejects(readReview(home, usTag, au.checksum, auTag), /regions differ/);
  await assert.rejects(readReview(home, auTag.replace('09', '08'), au.checksum), /processing release/);
  const auOffline = { ...publisher, roots: auRoots, remote: (dir: string, name: Repository, args: string[]) => {
    assert.ok(['ls-remote', 'fetch'].includes(args[0]!));
    return run(dir, ...args.map(a => a === 'origin' ? auRoots[name] + '.git' : a));
  } };
  assert.equal((await publishPair(auReview, 'preview', auOffline)).state, 'preview');
  for (const name of repositories) {
    const seed = join(home, 'au-seed-' + name);
    await mkdir(seed);
    await buildSnapshot(seed, auReview, name, 'test');
    const ref = 'refs/tags/' + auTag;
    await run(auRoots[name] + '.git', 'fetch', '--no-tags', seed, ref + ':' + ref);
  }
  assert.equal((await publishPair(auReview, 'verify', auOffline)).state, 'verified');
  assert.match(await run(auRoots.Dashboard, 'ls-tree', auTag, binary), /^100755 blob /);
  const wrong = JSON.parse(au.manifest.toString());
  wrong.runtime['workflow-au-credentials'].mode = '0644';
  const bad = json(wrong);
  await writeFile(join(au.downloads, 'build-manifest.json'), bad);
  await assert.rejects(readReview(home, auTag, digest(bad)), /runtime mapping/);
  console.log('Workflow AU region, preview, verification and mode checks passed.');
  console.log('Workflow US preview, verification, collision, region, patch and mode checks passed.');
  console.log('Workflow tag publication without rulesets, verification, access, drift, collisions and partial failure passed.');
} finally {
  await rm(home, { recursive: true, force: true });
}
