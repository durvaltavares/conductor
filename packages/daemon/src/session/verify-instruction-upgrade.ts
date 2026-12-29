/** Restart against a persisted pre-sync conversation. Neither SDK contacts a provider. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import type { Query } from '@anthropic-ai/claude-agent-sdk';
import { COMMAND_GUIDANCE_KEY, type InstructionResult, type InstructionStatus } from '@conductor/shared';
import { openDb, closeDb } from '../db/index.js';
import { eventLog, initEventLog } from '../eventlog.js';
import { patchSettings } from '../settings.js';
import { sdk } from './backends/claude.js';
import { codexRuntime } from './backends/codex-client.js';
import { releasePermitted } from './agent-commands.js';
import { releaseScopeHeaders } from './release-scope.js';
import { DEFAULT_AUTONOMY, getAgent, insertAgent, insertJob, insertProject, setAgentAutonomy } from './store.js';
import { callTool } from '../routes/helpers.js';

const dir = mkdtempSync(join(tmpdir(), 'conductor-upgrade-'));
const path = join(dir, 'fixture.db');
process.env.CONDUCTOR_DB = path;
process.env.LOG_LEVEL = 'silent';
delete process.env.CONDUCTOR_TOKEN;
const old = openDb(path);
initEventLog(old);
const projectId = insertProject(old, { name: 'Existing stack', path: dir, defaultBranch: 'main' }).id;
const providers = ['claude', 'codex'] as const;
const stale = 'Previously denied. Ask again for merge access.';
for (const provider of providers) {
  const jobId = 'job_' + provider;
  insertJob(old, { id: jobId, projectId, prompt: 'Keep my work', isolation: 'in_place', branch: 'main',
    worktreePath: dir, status: 'done', budgetUsd: null });
  insertAgent(old, { id: provider, jobId, projectId, provider, role: 'developer', persona: 'architect', name: 'Same name',
    model: 'fixture', sdkSessionId: 'history-' + provider, status: 'done', blockMode: null, costUsd: 0,
    inputTokens: 0, outputTokens: 0, dependsOn: [], autonomy: DEFAULT_AUTONOMY });
  eventLog().emit({ agentId: provider, jobId, projectId }, { kind: 'text', text: stale });
  setAgentAutonomy(old, provider, { ...DEFAULT_AUTONOMY, release: { finalize: true, deploy: true } });
}
old.exec("DROP TABLE release_files; DROP TABLE release_review; DROP TABLE workflow_requests; DROP TABLE stack_members; DROP TABLE instruction_sync; DELETE FROM _migrations WHERE name >= '530'");
closeDb();

let miss = false;
const notices: string[] = [];
const messages: string[] = [];
const accepted = (id: string) => callTool(id, 'turn_outcome', { status: 'complete' });
sdk.query = (({ options, prompt }) => {
  assert.equal(options?.resume, 'history-claude');
  assert.ok(options.allowedTools?.includes('mcp__conductor__get_current_permissions'));
  notices.push(JSON.stringify(options.systemPrompt));
  return (async function* () {
    yield { type: 'system', subtype: 'init', session_id: options.resume };
    if (typeof prompt !== 'string') for await (const m of prompt) { messages.push(String(m.message.content)); break; }
    if (miss) {
      yield { type: 'result', session_id: options.resume, subtype: 'error_during_execution', is_error: true,
        errors: ['private-provider-error'], total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 } };
      return;
    }
    accepted('claude');
    yield { type: 'result', session_id: options.resume, subtype: 'success', is_error: false, total_cost_usd: 0,
      terminal_reason: 'completed', usage: { input_tokens: 0, output_tokens: 0 } };
  })() as unknown as Query;
}) as typeof sdk.query;
codexRuntime.client = async () => ({
  async call(method, params) {
    if (method === 'account/read') return { account: { type: 'chatgpt' } };
    if (method === 'thread/resume') {
      assert.equal(params?.threadId, 'history-codex');
      notices.push(String(params?.developerInstructions));
      return { thread: { id: params.threadId } };
    }
    if (method === 'turn/start') {
      messages.push((params?.input as {text: string}[])[0]!.text);
      if (miss) throw new Error('private-provider-error');
      return { turn: { id: 'turn-' + messages.length } };
    }
    if (method === 'thread/unsubscribe') return {};
    throw new Error('Unexpected provider call ' + method);
  },
  watch(_thread, on) {
    const timer = setTimeout(() => {
      accepted('codex');
      on({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
    }, 15);
    return () => clearTimeout(timer);
  },
  reply() {}, rejectRequest() {}, close() {},
});
const { build } = await import('../index.js');
const app = await build();
try {
  const db = openDb();
  patchSettings({ [COMMAND_GUIDANCE_KEY]: 'New test policy' });
  for (const id of providers) {
    async function status() {
      const result = await app.inject({ method: 'POST', url: '/mcp/agents/' + id, headers: releaseScopeHeaders(id),
        payload: { id: 1, method: 'tools/call', params: { name: 'get_current_permissions', arguments: {} } } });
      const tool: InstructionStatus = JSON.parse(result.json().result.content[0].text);
      const rows: InstructionResult[] = (await app.inject({ method: 'GET', url: '/api/projects/' + projectId + '/instructions' })).json();
      assert.deepEqual(rows.find(r => r.agentId === id)?.status, tool);
      return tool;
    }
    async function resume(text: string) {
      const before = notices.length;
      const result = await app.inject({ method: 'POST', url: '/api/agents/' + id + '/message', payload: { text } });
      assert.ok(result.statusCode < 300, result.body);
      for (let n = 0; n < 150 && (notices.length === before || getAgent(db, id)?.status !== 'done'); n++) await wait(20);
      assert.equal(notices.length, before + 1);
      assert.equal(messages.length, notices.length);
      assert.equal(messages.at(-1), text);
      assert.equal(getAgent(db, id)?.sdkSessionId, 'history-' + id);
      assert.equal((await status()).state, 'synced');
      assert.match(notices.at(-1)!, /New test policy/);
      assert.match(notices.at(-1)!, /supersede older Conductor guidance/);
      assert.match(notices.at(-1)!, /get_current_permissions/);
      assert.ok(eventLog().forAgent(id).some(e => e.payload.kind === 'text' && e.payload.text === stale));
      return notices.at(-1)!;
    }
    assert.equal((await status()).state, 'pending');
    const review = (operation: string, enable: boolean, jobId = 'job_' + id) =>
      app.inject({ method: 'POST', url: '/api/agents/' + id + '/release-review', payload: { jobId, operation, enable } });
    assert.equal((await status()).capabilities.merge?.permission, 'denied');
    assert.ok((await status()).releaseReview?.includes('deploy'));
    assert.equal((await review('merge', true, id === 'claude' ? 'job_codex' : 'job_claude')).statusCode, 409);
    assert.equal((await review('merge', true)).statusCode, 200);
    assert.equal((await review('merge', true)).statusCode, 409);
    assert.equal((await review('deploy', false)).statusCode, 200);
    assert.ok(!getAgent(db, id)!.autonomy.release?.deploy);
    assert.equal((await status()).capabilities.merge?.permission, 'allowed');
    assert.match((await status()).capabilities.merge!.requires, /exclusive job worktree/);
    assert.equal((await status()).capabilities.project?.permission, 'denied');
    assert.match(await resume('Check the current settings'), /allowed: [^.]*merge/);
    assert.doesNotMatch(await resume('Continue once'), /Updated Initial delivery/);
    setAgentAutonomy(db, id, DEFAULT_AUTONOMY);
    assert.equal((await status()).state, 'pending');
    assert.equal((await status()).capabilities.merge?.permission, 'denied');
    assert.match(releasePermitted(getAgent(db, id)!, 'finalize')!, /Allow Branch Merges/);
    const revoked = await resume('Recheck without performing work');
    assert.match(revoked, /Updated guardrails/);
    assert.match(revoked, /denied: [^.]*merge/);
    const prior = (await status()).delivered;
    patchSettings({ [COMMAND_GUIDANCE_KEY]: 'New test policy · retry ' + id });
    miss = true;
    const attempted = messages.length;
    await app.inject({ method: 'POST', url: '/api/agents/' + id + '/message', payload: { text: 'Unconfirmed attempt' } });
    for (let n = 0; n < 150 && getAgent(db, id)?.status !== 'failed'; n++) await wait(20);
    const failed = await status();
    assert.equal(failed.state, 'failed');
    assert.equal(failed.delivered, prior);
    assert.ok(!JSON.stringify(failed).includes('private-provider-error'));
    assert.equal(messages.length, attempted + 1);
    miss = false;
    await resume('Retry with current instructions');
    assert.equal(messages.length, attempted + 2);
    console.log(id, 'upgrade, unchanged resume, revocation, failed confirmation and retry passed');
  }
  assert.equal(db.prepare('SELECT count(*) n FROM requests').get()?.n, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM release_requests').get()?.n, 0);
} finally {
  await app.close();
  closeDb();
  rmSync(dir, { recursive: true, force: true });
}
