import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILT_IN_PERSONAS, PERSONAS_KEY, withPersona, type StackEditPreview } from '@conductor/shared';
import { openDb, closeDb } from '../db/index.js';
import { patchSettings, readSettings } from '../settings.js';
import { DEFAULT_AUTONOMY, getAgent, getAgentBrief, insertAgent, insertJob, insertProject } from './store.js';
import { identifyLegacyStacks, linkMember, SETUPS } from './stack-sync.js';
import { resolveInstructions } from './instructions.js';

const dir = mkdtempSync(join(tmpdir(), 'stack-sync-'));
process.env.CONDUCTOR_DB = join(dir, 'isolated.db');
process.env.LOG_LEVEL = 'silent';
delete process.env.CONDUCTOR_TOKEN;
const { build } = await import('../index.js');
const app = await build();
try {
  const db = openDb();
  const projectId = insertProject(db, { path: dir, name: 'Demo', defaultBranch: 'main' }).id;
  const stackId = randomUUID();
  const rowId = randomUUID();
  const original = { name: 'team', stackId, models: {}, roles: [{ rowId, role: 'engineer', persona: '', brief: 'initial', dependsOnRoles: [] }] };
  patchSettings({ [SETUPS]: JSON.stringify([{ name: 'legacy', models: {}, roles: [{ role: 'dev', brief: '', dependsOnRoles: [] }] }]) });
  identifyLegacyStacks();
  const migrated = readSettings()[SETUPS]!;
  assert.ok(JSON.parse(migrated)[0].roles[0].rowId && JSON.parse(migrated)[0].stackId);
  identifyLegacyStacks();
  assert.equal(readSettings()[SETUPS], migrated);
  patchSettings({ [SETUPS]: JSON.stringify([original]) });
  for (const id of ['a', 'b', 'legacy', 'helper', 'reader']) {
    const jobId = 'job_' + id;
    insertJob(db, { id: jobId, projectId, prompt: 'keep this', isolation: 'in_place', worktreePath: dir,
      branch: 'main', status: 'done', budgetUsd: null });
    const agent = insertAgent(db, { id, jobId, projectId, name: 'same', role: 'engineer', brief: 'initial',
      model: 'model', status: 'paused', sdkSessionId: 'session-' + id, blockMode: null, dependsOn: [],
      ...(id === 'helper' ? { parentId: 'a' } : {}), costUsd: 0, inputTokens: 0, outputTokens: 0, autonomy: DEFAULT_AUTONOMY });
    if (id !== 'legacy') linkMember(db, agent, { stackId, rowId });
  }
  db.exec("UPDATE agents SET local_prompt='local' WHERE id='a'; UPDATE agents SET edit_read_only=1 WHERE id='reader'");
  const post = async (payload: object, status = 200) => {
    const reply = await app.inject({ method: 'POST', url: '/api/stacks/edit', payload });
    assert.equal(reply.statusCode, status, reply.body);
    return reply.json();
  };
  const request = (role: string) => ({ original: readSettings()[SETUPS],
    setup: { ...original, roles: [{ ...original.roles[0]!, role, brief: 'edited' }] } });
  const select = (p: StackEditPreview) => ({ agentId: p.agentId, revision: p.revision, expand: false });
  const unchanged = getAgent(db, 'b');
  const draft = request('writer');
  const preview: StackEditPreview[] = await post(draft);
  assert.deepEqual(preview.map(p => p.agentId), ['a', 'b', 'reader']);
  assert.ok(preview[0]?.overrides.includes('instructions'));
  assert.match(preview[2]!.problem!, /Read-only/);
  assert.deepEqual(getAgent(db, 'b'), unchanged); // cancel
  await post({ ...draft, selection: [] }); // future only
  assert.deepEqual(getAgent(db, 'b'), unchanged);
  await post(draft, 409);
  const chosen = request('designer');
  const list: StackEditPreview[] = await post(chosen);
  const result = await post({ ...chosen, selection: [select(list[0]!)] });
  assert.equal(result.results[0].error, '', JSON.stringify(result));
  assert.equal(getAgent(db, 'a')?.role, 'designer');
  assert.equal(getAgentBrief(db, 'a'), 'edited');
  assert.ok(resolveInstructions(db, 'a').systemPrompt.includes('local'));
  assert.equal(getAgent(db, 'a')?.sdkSessionId, 'session-a');
  assert.equal(getAgent(db, 'a')?.status, 'paused');
  assert.deepEqual(getAgent(db, 'b'), unchanged);
  const all = request('maintainer');
  const every: StackEditPreview[] = await post(all);
  db.exec("UPDATE agents SET model='my override' WHERE id='b'");
  const partial = await post({ ...all, selection: every.map(select) });
  assert.equal(partial.results[0].error, '');
  assert.match(partial.results[1].error, /Stale/);
  assert.match(partial.results[2].error, /Read-only/);
  assert.equal(getAgent(db, 'a')?.role, 'maintainer');
  assert.equal(getAgent(db, 'b')?.model, 'my override');
  assert.equal(getAgent(db, 'legacy')?.role, 'engineer');
  assert.equal(getAgent(db, 'helper')?.role, 'engineer');
  const launched = await app.inject({ method: 'POST', url: '/api/jobs', payload: {
    projectId, isolation: 'in_place', waitForInstructions: true, prompt: '', name: 'same',
    agents: [{ role: 'maintainer', brief: 'edited', model: 'claude-fixture', autonomy: DEFAULT_AUTONOMY,
      stackLink: { stackId, rowId } }],
  } });
  assert.equal(launched.statusCode, 201, launched.body);
  const launchId = launched.json().agents[0].id;
  const linked = db.prepare('SELECT * FROM stack_members WHERE agent_id=?').get(launchId);
  assert.equal(linked?.stack_id, stackId);
  assert.equal(linked?.row_id, rowId);
  const refresh = await app.inject({ method: 'POST', url: '/api/projects/' + projectId + '/instructions', payload: {
    targets: ['a','b'].map(id => ({ agentId: id, jobId: 'job_' + id, current: id === 'a' ? resolveInstructions(db, id).status.current : 'stale' })),
  } });
  assert.equal(refresh.json()[0].status.state, 'pending');
  assert.match(refresh.json()[1].error, /changed/);
  const developer = BUILT_IN_PERSONAS.find(p => p.id === 'developer')!;
  patchSettings({ [PERSONAS_KEY]: withPersona(null, { ...developer, skills: ['extra-skill'] }) });
  const expansion = request('maintainer');
  expansion.setup.roles[0]!.persona = 'developer';
  const increased: StackEditPreview[] = await post(expansion);
  const target = increased.find(r => r.agentId === 'a')!;
  assert.ok(target.expansion.includes('additional skills'));
  const skipped = await post({ ...expansion, selection: [select(target)] });
  assert.match(skipped.results[0].error, /not selected/);
  assert.equal(resolveInstructions(db, 'a').skills, null);
  expansion.original = readSettings()[SETUPS];
  const allowed = await post({ ...expansion, selection: [{ ...select(target), expand: true }] });
  assert.equal(allowed.results[0].error, '');
  assert.deepEqual(resolveInstructions(db, 'a').skills, ['extra-skill']);
  assert.deepEqual(getAgent(db, 'a')?.autonomy.release, undefined);
  const otherId = randomUUID();
  const pair = { ...original, roles: [original.roles[0]!, { ...original.roles[0]!, rowId: otherId, role: 'second' }] };
  patchSettings({ [SETUPS]: JSON.stringify([pair]) });
  const pairJob = await app.inject({ method: 'POST', url: '/api/jobs', payload: {
    projectId, isolation: 'in_place', waitForInstructions: true, prompt: '', name: 'pair',
    agents: pair.roles.map(row => ({ role: row.role, model: 'claude-fixture', autonomy: DEFAULT_AUTONOMY,
      stackLink: { stackId, rowId: row.rowId } })),
  } });
  assert.equal(pairJob.statusCode, 201, pairJob.body);
  const pairIds = pairJob.json().agents.map((a: { id: string }) => a.id);
  const changePair = { original: readSettings()[SETUPS], setup: { ...pair, roles: pair.roles.map(r => ({ ...r, role: 'new-' + r.role })) } };
  const both: StackEditPreview[] = await post(changePair);
  const updated = await post({ ...changePair, selection: both.filter(r => pairIds.includes(r.agentId)).map(select) });
  assert.deepEqual(updated.results.map((r: {error: string}) => r.error), ['', '']);
  for (const id of pairIds) assert.match(getAgent(db, id)!.role, /^new-/);
  const recreate = { ...original, stackId: randomUUID() };
  patchSettings({ [SETUPS]: null });
  assert.deepEqual(await post({ original: null, setup: recreate }), []);
  await post({ original: null, setup: original }, 409);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM agent_runs').get()?.n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM release_requests').get()?.n, 0);
  console.log('Stack preview, cancel, future, selected, all, stale, partial, legacy, helper and read-only cases passed.');
} finally {
  await app.close();
  closeDb();
  rmSync(dir, { recursive: true, force: true });
}
