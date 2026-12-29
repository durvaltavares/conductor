import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILT_IN_PERSONAS, COMMAND_GUIDANCE_KEY, PERSONAS_KEY, withPersona } from '@conductor/shared';
import Fastify from 'fastify';
import helperRoutes from '../routes/helpers.js';
import { releaseScopeHeaders } from './release-scope.js';
import { closeDb, openDb, migrate } from '../db/index.js';
import { patchSettings } from '../settings.js';
import { actionCorrection, beginDelivery, refreshInstructions, resolveInstructions } from './instructions.js';
import { DEFAULT_AUTONOMY, getAgent, insertAgent, insertJob, insertProject, setAgentAutonomy, setAgentSession } from './store.js';
import { addActionGroup, addActionItem, assignActions, getActionItem } from './actions.js';
import { capabilityDenial, releasePermitted, migrateReleaseGrants } from './agent-commands.js';

import { instructionScope, scopedRequest, directRelease } from './release-requests.js';
import { toolsFor } from '../routes/helpers.js';

const full = { scope: 'project', steps: ['commit','merge','push'] };
assert.deepEqual(instructionScope('merge all branches, commit, push'), full);
assert.deepEqual(instructionScope('commit, merge all branches and push'), full);
assert.equal(instructionScope('do not push all branches'), null);
assert.equal(instructionScope('merge all'), null);
assert.equal(instructionScope('merge all branches or my branch'), null);
assert.equal(scopedRequest(full).command, 'finalize-all');
assert.equal(scopedRequest({steps:['deploy']}).push, false);
assert.equal(scopedRequest({steps:['merge']}).request?.scope, 'job');
assert.deepEqual(directRelease('/release finalize'), { command: 'finalize' });
for (const invalid of [{ scope:'other' }, { agentId:'other' }, { steps: ['push','push'] }, { push:true }]) {
  assert.throws(() => scopedRequest({ ...full, ...invalid }));
}
assert.match(JSON.stringify(toolsFor({ release:true }).find(t => t.name === 'command_finalize')), /project/);
const dir = mkdtempSync(join(tmpdir(), 'instruction-test-'));
const path = join(dir, 'old.db');
process.env.CONDUCTOR_DB = path;
let db = new DatabaseSync(path);
try {
  const file = '530_instruction_sync.sql';
  migrate(db);
  db.exec('DROP TABLE instruction_sync');
  const projectId = insertProject(db, { path: dir, name: 'test', defaultBranch: 'main' }).id;
  const grant = { ...DEFAULT_AUTONOMY, release: { finalize: true as const }, whenDone: { push: true as const } };
  for (const id of ['a', 'b', 'c']) {
    const jobId = 'job_' + id;
    insertJob(db, { id: jobId, projectId, prompt: 'preserve', isolation: 'worktree', worktreePath: join(dir, id), branch: id, status: 'done', budgetUsd: null });
    insertAgent(db, { id, jobId, projectId, role: 'builder', name: 'same', model: 'model', status: 'done',
      persona: 'developer', systemPrompt: 'launch copy', sdkSessionId: 'old-' + id, blockMode: null, dependsOn: [],
      costUsd: 0, inputTokens: 0, outputTokens: 0, autonomy: grant, ...(id === 'b' ? { provider: 'codex' } : {}) });
  }
  for (const id of ['a','b']) {
    const agent = getAgent(db, id)!;
    for (const key of ['commit', 'merge', 'push', 'deploy', 'cleanup'] as const) {
      const only = { ...agent, autonomy: { ...agent.autonomy, allowGithub: key === 'push',
        disallowedTools: key === 'push' ? [] : ['Bash(git push:*)'], release: { [key === 'merge' ? 'finalize' : key]: true as const } } };
      for (const step of ['commit', 'merge', 'push', 'deploy', 'cleanup'] as const) {
        assert.equal(!capabilityDenial(only, [step], false, db), step === key);
      }
      assert.ok(capabilityDenial(only, [key], true, db));
    }
    db.prepare("UPDATE agents SET persona='architect' WHERE id=?").run(id);
    db.prepare('INSERT INTO release_review(agent_id,job_id) VALUES (?,?)').run(id,agent.jobId);
    migrateReleaseGrants(db);
    assert.match(capabilityDenial(agent, ['merge'], false, db)!, /Review previously blocked/);
    db.prepare("UPDATE release_review SET operations='[]' WHERE agent_id=?").run(id);
    assert.equal(capabilityDenial(agent, ['merge'], false, db), null);
    assert.ok(capabilityDenial({ ...agent, autonomy: DEFAULT_AUTONOMY }, ['merge'], false, db));
    db.prepare("UPDATE agents SET persona='developer' WHERE id=?").run(id);
  }
  const before = getAgent(db, 'a');
  db.prepare('DELETE FROM _migrations WHERE name=?').run(file);
  migrate(db);
  const view = (id = 'a') => resolveInstructions(db, id).status;
  const old = view();
  assert.equal(old.state, 'pending');
  assert.equal(old.delivered, null);
  assert.deepEqual(getAgent(db, 'a'), before);
  assert.equal(old.capabilities.merge?.permission, 'allowed');
  assert.equal(view('b').capabilities.push?.permission, 'denied');
  assert.deepEqual(view('b').whenDone, ['push']);
  assert.notEqual(old.current, view('c').current);
  assert.equal(old.current, view().current);
  patchSettings({ 'conductor.theme': 'light' });
  assert.equal(old.current, view().current);
  const developer = BUILT_IN_PERSONAS.find(p => p.id === 'developer')!;
  patchSettings({ [PERSONAS_KEY]: withPersona(null, { ...developer, systemPrompt: 'private-inherited' }) });
  assert.equal(resolveInstructions(db, 'a').systemPrompt.includes('private-inherited'), true);
  assert.notEqual(old.current, view().current);
  db.prepare("UPDATE agents SET local_prompt='private-local',local_skills='[]' WHERE id='a'").run();
  const local = view();
  patchSettings({ [PERSONAS_KEY]: withPersona(null, { ...developer, systemPrompt: 'other' }) });
  assert.equal(local.current, view().current);
  assert.ok(resolveInstructions(db, 'a').systemPrompt.includes('private-local'));
  assert.ok(!JSON.stringify(local).includes('private-'));
  const delivery = beginDelivery(db, 'a', true);
  delivery.tools(['Bash', 'Read']);
  assert.equal(view().capabilities.merge?.availability, 'unavailable');
  assert.equal(view().capabilities.read?.availability, 'active');
  delivery.accept('other');
  assert.equal(view().state, 'pending');
  delivery.accept('old-a');
  delivery.end();
  for (let n = 0; n < 2; n++) {
    db.close();
    db = new DatabaseSync(path);
    migrate(db);
    assert.equal(view().state, 'synced');
    assert.equal(view().current, local.current);
    assert.equal(view('b').state, 'pending');
  }
  patchSettings({ [COMMAND_GUIDANCE_KEY]: 'private-policy' });
  assert.equal(view().state, 'pending');
  const racing = beginDelivery(db, 'a', true);
  setAgentAutonomy(db, 'a', DEFAULT_AUTONOMY);
  assert.match(actionCorrection(db, 'a'), /guardrails/);
  assert.equal(actionCorrection(db, 'a'), '');
  racing.accept('old-a');
  racing.end();
  assert.equal(view().state, 'pending');
  assert.equal(view().capabilities.merge?.permission, 'denied');
  assert.match(releasePermitted(getAgent(db, 'a')!, 'finalize')!, /Allow Branch Merges/);
  const interrupted = beginDelivery(db, 'a', true);
  const newer = beginDelivery(db, 'a', true);
  interrupted.accept('old-a');
  interrupted.end();
  assert.equal(view().state, 'pending');
  newer.end();
  const failed = beginDelivery(db, 'a', true);
  failed.end();
  assert.equal(view().state, 'failed');
  const retry = beginDelivery(db, 'a', true);
  retry.accept('old-a');
  retry.end();
  assert.equal(view().state, 'synced');
  setAgentSession(db, 'a', 'different');
  assert.equal(view().state, 'pending');
  db.exec("UPDATE agents SET parent_id='a' WHERE id='c'");
  assert.equal(view('c').capabilities.merge?.permission, 'denied');
  setAgentAutonomy(db, 'b', { ...grant, allowGithub: true });
  const missing = beginDelivery(db, 'b', true);
  missing.github(false);
  assert.equal(view('b').capabilities['GitHub tools']?.availability, 'unavailable');
  missing.end();
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM instruction_sync').all()).includes('private-'));
  const active = beginDelivery(db, 'a', true);
  const beforeRefresh = getAgent(db, 'a');
  const queue = () => refreshInstructions(db, projectId, 'a', 'job_a', view().current);
  assert.throws(() => refreshInstructions(db, projectId, 'a', 'job_a', 'stale'));
  assert.throws(() => refreshInstructions(db, 'wrong', 'a', 'job_a', view().current));
  queue();
  active.accept('different');
  active.end();
  assert.equal(view().state, 'pending');
  assert.deepEqual(getAgent(db, 'a'), beforeRefresh);
  const renewed = beginDelivery(db, 'a', true);
  renewed.accept('different');
  renewed.end();
  assert.equal(view().state, 'synced');
  db.exec("UPDATE agents SET status='paused' WHERE id='a'");
  assert.equal(queue().state, 'pending');
  assert.equal(getAgent(db, 'a')?.status, 'paused');
  const app = Fastify();
  await app.register(helperRoutes);
  const serverDb = openDb(path);
  const query = async (id: string, caller: string, args: object = {}) => {
    const response = await app.inject({ method: 'POST', url: '/mcp/agents/' + id, headers: releaseScopeHeaders(caller),
      payload: { id: 1, method: 'tools/call', params: { name: 'get_current_permissions', arguments: args } } });
    return response.json().result;
  };
  const total = () => serverDb.prepare('SELECT total_changes() n').get()?.n;
  const writes = total();
  assert.equal((await query('a', 'b')).isError, true);
  assert.equal((await query('a', 'a', { agentId: 'b' })).isError, true);
  assert.equal((await query('c', 'c', { jobId: 'job_a' })).isError, true);
  const read = async (id: string) => JSON.parse((await query(id, id)).content[0].text);
  assert.deepEqual(await read('a'), view('a'));
  assert.equal((await read('c')).capabilities.deploy.permission, 'denied');
  assert.equal((await read('b')).capabilities.web.permission, 'unsupported');
  assert.equal((await read('b')).capabilities.merge.permission, 'allowed');
  setAgentAutonomy(db, 'b', DEFAULT_AUTONOMY);
  assert.equal((await read('b')).capabilities.merge.permission, 'denied');
  assert.ok(!JSON.stringify(await read('a')).includes('private-'));
  const group = addActionGroup(db, projectId, 'Scoped test');
  const item = addActionItem(db, group.id, { name: 'Test only' });
  assignActions(db, 'b', { itemId: item.id });
  db.prepare('INSERT INTO environment_grants(agent_id, action_id, scope) VALUES (?, ?, ?)').run('b', item.id, JSON.stringify({
    agentId: 'b', projectId, jobId: 'job_b', actionId: item.id, actionUpdatedAt: getActionItem(db, item.id)!.updatedAt,
    actionNumber: item.number, host: 'test.invalid', identity: 'private-service', region: 'us-east-1',
    instance: 'i-' + '0'.repeat(17), deployDigest: 'a'.repeat(64), verifyDigest: 'b'.repeat(64),
    repositories: [{ directory: dir, branch: 'main', revision: 'a'.repeat(40) }],
  }));
  const scoped = await read('b');
  assert.match(scoped.deployment, /test.invalid only/);
  assert.equal(scoped.capabilities.deploy.permission, 'allowed');
  assert.ok(!JSON.stringify(scoped).includes('private-service'));
  assert.equal(getActionItem(db, item.id)?.status, 'assigned');
  assert.equal(total(), writes);
  await app.close();
  closeDb();
  console.log('Authenticated permission queries rejected spoofing and made zero writes.');
  console.log('Instruction identity, policy, delivery, isolation and restart checks passed.');
} finally {
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
