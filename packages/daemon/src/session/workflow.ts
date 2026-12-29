/** Restricted workflow.dev owner requests. The agent transport, the owner gateway and
 * the adapter each have separate credentials. None is a command argument. */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { isDeepStrictEqual as equal } from 'node:util';
import type { CommandRun, EnvironmentGrant } from '@conductor/shared';
import type { Db } from '../db/index.js';
import { BranchError } from '../workspace/branches.js';
import { nextAction } from './actions.js';
import { getAgent } from './store.js';

const boot = randomBytes(32).toString('hex');
const now = () => Math.floor(Date.now() / 1000);
const denied = () => new BranchError(409, 'No current authenticated workflow.dev request for this assignment and release.');
const policyPath = '/etc/conductor-workflow-dev';
const target = { host: 'workflow.dev.rail-pod.com', instance: 'i-0b1c718e18d9b890c', region: 'us-east-1', identity: 'workflow-dev-51' };
export const workflowPolicy = {
  read() {
    try {
      const st = lstatSync(policyPath);
      if (!st.isFile() || st.uid !== 0 || st.nlink !== 1 || (st.mode & 0o027)) throw denied();
      const m = /^(prj_[\w-]+) (agt_[\w-]+) ([a-f0-9]{32}) ([a-f0-9]{64})$/.exec(readFileSync(policyPath, 'utf8').trim());
      if (!m) throw denied();
      return { project: m[1]!, agent: m[2]!, generation: m[3]!, owner: m[4]! };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw denied();
    }
  },
};

interface Selection {
  projectId: string; agentId: string; jobId: string; actionId: string;
  actionUpdatedAt: string; actionNumber: number; release: string;
}
interface Intent {
  message: string; generation: string; started: number; selection: Selection; scope: EnvironmentGrant | null;
}
export function managed(agentId: string) {
  return workflowPolicy.read()?.agent === agentId;
}

function assignment(db: Db, agentId: string, release: string): Selection {
  const agent = getAgent(db, agentId);
  const current = nextAction(db, agentId, undefined, false);
  const policy = workflowPolicy.read();
  if (!agent || !policy || policy.agent !== agentId || agent.projectId !== policy.project ||
      agent.autonomy.release?.deploy || agent.blockMode || agent.status === 'stopped' ||
      current.kind !== 'item' || !current.again || current.item.number < 51 ||
      (current.item.number === 51 ? release !== '07' : Number(release) <= 7) ||
      db.prepare('SELECT 1 FROM environment_grants WHERE agent_id = ? OR action_id = ?').get(agentId, current.item.id)) throw denied();
  return { agentId, projectId: agent.projectId, jobId: agent.jobId, actionId: current.item.id,
    actionUpdatedAt: current.item.updatedAt, actionNumber: current.item.number, release };
}

export function cancelPending(db: Db, agentId: string) {
  db.prepare("UPDATE workflow_requests SET boot = '' WHERE agent_id = ? AND receipt IS NULL AND boot != ''").run(agentId);
}

export function intent(db: Db, agentId: string, receipt?: string): Intent {
  const row = db.prepare('SELECT * FROM workflow_requests WHERE agent_id = ? AND ' +
    (receipt ? 'receipt = ?' : 'receipt IS NULL AND boot = ?')).get(agentId, receipt ?? boot);
  if (!row || row.generation !== workflowPolicy.read()?.generation || now() < Number(row.started) ||
      now() >= Number(row.started) + (receipt ? 7200 : 300)) throw denied();
  const selection = JSON.parse(String(row.selection)) as Selection;
  if (!equal(assignment(db, agentId, selection.release), selection)) throw denied();
  return { selection, generation: String(row.generation), started: Number(row.started), message: String(row.message),
    scope: row.scope ? JSON.parse(String(row.scope)) as EnvironmentGrant : null };
}

export async function ownerMessage(db: Db, agentId: string, text: string, key: unknown, credential: unknown,
  inspect: () => Promise<EnvironmentGrant>, deliver: (text: string) => string) {
  const release = /^deploy release ([0-9]{2}) to workflow\.dev\.?$/i.exec(text)?.[1];
  const policy = workflowPolicy.read();
  if (!release || !policy || policy.agent !== agentId || typeof credential !== 'string' || !/^[a-f0-9]{64}$/.test(credential) ||
      !timingSafeEqual(Buffer.from(credential), Buffer.from(policy.owner)) ||
      typeof key !== 'string' || !/^[0-9]{13}-[a-f0-9]{32}$/.test(key) ||
      Math.abs(Date.now() - Number(key.slice(0, 13))) > 60_000) throw denied();
  const prior = db.prepare('SELECT agent_id, selection, receipt FROM workflow_requests WHERE message = ?').get(key);
  if (prior) {
    if (prior.agent_id !== agentId || JSON.parse(String(prior.selection)).release !== release) throw denied();
    return { ok: true, delivery: 'sent', receipt: prior.receipt };
  }
  cancelPending(db, agentId);
  const selection = assignment(db, agentId, release);
  db.prepare('INSERT INTO workflow_requests(message, agent_id, generation, boot, started, selection) VALUES (?,?,?,?,?,?)')
    .run(key, agentId, policy.generation, boot, now(), JSON.stringify(selection));
  try {
    const scope = await inspect();
    if (intent(db, agentId).message !== key) throw denied();
    checkPair(selection, scope);
    db.prepare('UPDATE workflow_requests SET scope = ? WHERE message = ?').run(JSON.stringify(scope), key);
    const delivery = deliver(text + '\nUse command_deploy once and follow its receipt with command_status until it ends. Report verified revisions and checks.');
    if (delivery === 'deferred') throw denied();
    return { ok: true, delivery };
  } catch {
    db.prepare("UPDATE workflow_requests SET boot = '' WHERE message = ?").run(key);
    throw denied();
  }
}

function checkPair(s: Selection, scope: EnvironmentGrant) {
  const { release, ...assignment } = s;
  const ref = scope.repositories[0]?.branch;
  if (!ref || !/^refs\/tags\/WF-DEV-\d{8}-RELEASE-\d{2}$/.test(ref) || !ref.endsWith('-' + release) ||
      (s.actionNumber === 51 && ref !== 'refs/tags/WF-DEV-20261228-RELEASE-07') ||
      scope.repositories.length !== 2 || scope.repositories.some(r => r.branch !== ref) ||
      !equal(scope, { ...scope, ...target, ...assignment })) throw denied();
}

export function bindWorkflow(db: Db, agent: string, key: string, receipt: string, scope: EnvironmentGrant) {
  const pending = intent(db, agent);
  if (pending.message !== key || !equal(scope, pending.scope)) throw denied();
  db.prepare('UPDATE workflow_requests SET receipt = ? WHERE message = ?').run(receipt, key);
}

type Operation = 'inspect' | 'deploy' | 'verify';
interface Challenge {
  peer: number[]; operation: Operation; nonce: string; scope: EnvironmentGrant; receipt: string | null; token: string;
}
const calls = new Map<string, (q: Challenge) => object>();
export function workflowCall(db: Db, agent: string, op: Operation, receipt?: string) {
  const selected = intent(db, agent, receipt);
  const token = randomBytes(32).toString('hex');
  calls.set(token, q => {
    const current = intent(db, agent, receipt);
    if (!equal(selected, current) || !equal(q.peer, [process.pid, process.getuid!(), process.getgid!()]) ||
        !/^[a-f0-9]{64}$/.test(q.nonce)) throw denied();
    const { actionId, actionUpdatedAt } = selected.selection;
    const scope = { ...q.scope, actionId, actionUpdatedAt };
    checkPair(selected.selection, scope);
    if (selected.scope && !equal(scope, selected.scope)) throw denied();
    const proof = { nonce: q.nonce, authenticated: true, active: true, general: false, scope, actionId, actionUpdatedAt };
    if (q.operation === 'inspect' && q.receipt === null) return proof;
    if (!receipt || q.operation !== op || q.receipt !== receipt || !equal(scope, q.scope) || !selected.scope) throw denied();
    const row = db.prepare(`SELECT c.result FROM agent_commands c JOIN release_requests r USING(id)
      JOIN release_messages m ON m.receipt = r.id AND m.agent_id = r.agent_id
      WHERE c.id = ? AND c.running = 1 AND r.state = 'running' AND r.agent_id = ? AND r.project_id = ?
      AND r.job_id = ? AND r.action_id = ? AND m.message_id = ? AND r.source = ?`)
      .get(receipt, agent, scope.projectId, scope.jobId, actionId, current.message, 'message:' + current.message);
    const run = row && JSON.parse(String(row.result)) as CommandRun;
    const r = run?.reservation;
    if (!run || run.id !== receipt || run.state !== 'running' || run.plan.command !== 'deploy' || !run.deployStarted ||
        !r || r.phase !== (op === 'deploy' ? 'deploying' : 'verifying') || r.destination !== target.host ||
        r.revision !== scope.repositories[0]!.revision || r.config !== 'environment:' + scope.deployDigest + ':' + scope.verifyDigest) throw denied();
    return { ...proof, operation: op, receipt, current: true, revoked: false, generation: selected.generation,
      start: selected.started, end: selected.started + 7200 };
  });
  return { headers: { 'x-workflow-call': token, 'x-workflow-selection': Buffer.from(JSON.stringify(selected.selection)).toString('base64') },
    close: () => calls.delete(token) };
}

/** systemd owns the listening socket. Only the restricted adapter group can connect. */
export function authorityServer() {
  return createServer(socket => {
    socket.setTimeout(2000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    let line = '';
    socket.on('data', chunk => {
      line += chunk;
      if (line.length > 16384) return socket.destroy();
      if (!line.includes('\n')) return;
      socket.pause();
      try {
        const q = JSON.parse(line) as Challenge;
        const respond = calls.get(q.token);
        if (!respond) throw denied();
        socket.end(JSON.stringify(respond(q)) + '\n');
      } catch { socket.end('{}\n'); }
    });
  });
}
