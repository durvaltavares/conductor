import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { isDeepStrictEqual } from 'node:util';
import { getAgent } from '../session/store.js';
import { authorityServer, managed } from '../session/workflow.js';
import { assignedScope } from '../session/environment.js';
import { NO_ENVIRONMENT_GRANT, AGENT_COMMANDS, type AgentCommand } from '@conductor/shared';
import { openDb } from '../db/index.js';
import { inspectDeploy, isExecuting, latestCommand, prepareAgentCommand, readCommand, recoverAgentCommands, startAgentCommand, type PreparedCommand } from '../session/agent-commands.js';
import { followDeployments, releaseReservation, verifyReservation } from '../session/deploy-reservation.js';
import { retryRelease, decideRelease, projectReleasePending, recoverReleaseRequests } from '../session/release-requests.js';
import { RELEASE_SCOPE_HEADER } from '../session/release-scope.js';
import { BranchError } from '../workspace/branches.js';

const TTL = 5 * 60_000;
const MAX_PLANS = 200;

export default async function agentCommandRoutes(app: FastifyInstance): Promise<void> {
  const db = openDb();
  if (process.env.LISTEN_PID === String(process.pid) && process.env.LISTEN_FDS === '1' &&
      process.env.LISTEN_FDNAMES === 'workflow-authority') {
    const server = authorityServer();
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen({ fd: 3 }, resolve));
    app.addHook('onClose', async () => { server.close(); });
  }
  recoverAgentCommands(db);
  // An agent's release runs when it asks (Amendment 251): nothing is queued to pump.
  recoverReleaseRequests(db);
  // A deployment cut off by the restart is followed or verified before anything else deploys (Amendment 252).
  const stopFollowing = followDeployments(db, isExecuting);
  app.addHook('onClose', async () => { stopFollowing(); });
  const proposals = new Map<string, { at: number; prepared: PreparedCommand }>();
  const base = '/api/agents/:agentId/commands';
  app.get<{ Params: { agentId: string } }>(`${base}/eligibility`, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return (await inspectDeploy(db, req.params.agentId)).eligibility;
  });
  app.post<{ Params: { agentId: string }; Body: { jobId?: string; scope?: unknown } }>(`${base}/environment`, async (req, reply) => {
    if (req.headers[RELEASE_SCOPE_HEADER] !== undefined) return reply.code(403).send({ error: 'Only the user can change an environment grant.' });
    const { agentId } = req.params;
    const { jobId, scope } = req.body ?? {};
    const agent = getAgent(db, agentId);
    if (!agent || agent.jobId !== jobId) return reply.code(409).send({ error: 'The selected agent or job changed.' });
    if (scope !== null && managed(agentId)) return reply.code(409).send({ error: 'workflow.dev uses the owner request policy.' });
    if (scope === null) {
      db.prepare('DELETE FROM environment_grants WHERE agent_id = ?').run(agentId);
    } else {
      const { eligibility } = await inspectDeploy(db, agentId);
      const fresh = getAgent(db, agentId);
      const grant = eligibility.candidate;
      if (!fresh || !grant || !isDeepStrictEqual(grant, scope) || !assignedScope(db, fresh, grant) ||
          fresh.autonomy.release?.deploy || eligibility.approved || eligibility.reasons.some((r) => r !== NO_ENVIRONMENT_GRANT)) {
        return reply.code(409).send({ error: 'The restricted scope is unavailable, changed or already granted. Check eligibility again.' });
      }
      db.prepare('INSERT INTO environment_grants (agent_id, action_id, scope) VALUES (?, ?, ?)').run(agentId, grant.actionId, JSON.stringify(grant));
    }
    return (await inspectDeploy(db, agentId)).eligibility;
  });
  app.post<{ Params: { agentId: string }; Body: { command?: unknown } }>(`${base}/plan`, async (req, reply) => {
    const command = req.body?.command;
    if (!AGENT_COMMANDS.includes(command as AgentCommand)) return reply.code(400).send({ error: 'Unknown command.' });
    try {
      const prepared = await prepareAgentCommand(db, req.params.agentId, command as AgentCommand);
      const { plan } = prepared;
      if (command === 'preview-cleanup' || plan.reason || command !== 'deploy' && plan.eligible.length === 0) return { plan, confirmation: null };
      for (const [id, entry] of proposals) if (Date.now() - entry.at > TTL) proposals.delete(id);
      if (proposals.size >= MAX_PLANS) proposals.delete(proposals.keys().next().value!);
      const confirmation = randomUUID();
      proposals.set(confirmation, { at: Date.now(), prepared });
      return { plan, confirmation };
    } catch (error) {
      return reply.code(error instanceof BranchError ? error.status : 409)
        .send({ error: error instanceof BranchError ? error.message : 'The repository or its configured origin could not be verified.' });
    }
  });
  app.post<{ Params: { agentId: string }; Body: { confirmation?: unknown } }>(base, async (req, reply) => {
    const id = req.body?.confirmation;
    if (typeof id !== 'string') return reply.code(400).send({ error: 'A confirmed plan is required.' });
    const expected = proposals.get(id);
    if (!expected || expected.prepared.agentId !== req.params.agentId || Date.now() - expected.at > TTL) {
      return reply.code(409).send({ error: 'This plan expired or was already used. Preview again.' });
    }
    proposals.delete(id);
    try {
      const fresh = await prepareAgentCommand(db, req.params.agentId, expected.prepared.plan.command);
      if (projectReleasePending(db, fresh.projectId)) throw new BranchError(409, 'A release request is already pending for this project. Review or cancel that request first.');
      if (fresh.plan.reason) throw new BranchError(409, fresh.plan.reason);
      if (JSON.stringify(fresh) !== JSON.stringify(expected.prepared)) throw new BranchError(409, 'The scope or configuration changed. Preview again.');
      return reply.code(202).send(startAgentCommand(db, fresh, id));
    } catch (error) {
      return reply.code(error instanceof BranchError ? error.status : 409)
        .send({ error: error instanceof BranchError ? error.message : 'The command could not be started.' });
    }
  });
  app.get<{ Params: { agentId: string } }>(`${base}/latest`, async (req) => latestCommand(db, req.params.agentId));
  app.get<{ Params: { agentId: string; id: string } }>(`${base}/:id`, async (req, reply) => {
    const { agentId, id } = req.params;
    const run = readCommand(db, agentId, id);
    return run ?? reply.code(404).send({ error: 'Command report unavailable.' });
  });
  app.post<{ Params: { agentId: string; id: string } }>(`${base}/:id/retry`, async (req, reply) => {
    if (req.headers[RELEASE_SCOPE_HEADER] !== undefined) return reply.code(403).send({ error:'Use the linked receipt to retry.' });
    try { return await retryRelease(db, req.params.agentId, req.params.id); }
    catch (error) { return reply.code(409).send({ error: error instanceof BranchError ? error.message : 'Check the saved release scope.' }); }
  });
  app.get<{ Params: { projectId: string } }>('/api/projects/:projectId/release-reports', async (req) =>
    db.prepare(`SELECT r.id, r.agent_id AS agentId, r.job_id AS jobId, r.state, json_extract(c.result,'$.current') AS stage,
      json_extract(c.result,'$.plan.requester.name') AS name FROM release_requests r JOIN agent_commands c ON c.id=r.id
      WHERE r.project_id=? ORDER BY r.created_at DESC LIMIT 12`).all(req.params.projectId));

  // Accounting for a deployment whose outcome is unknown (Amendment 252): yours, from Needs You, never an agent's.
  app.post<{ Params: { id: string }; Body: { action?: unknown } }>('/api/deployments/:id/reconcile', async (req, reply) => {
    if (req.headers[RELEASE_SCOPE_HEADER] !== undefined) return reply.code(403).send({ error: 'Only you can account for a deployment, in Needs You.' });
    const action = req.body?.action;
    if (action !== 'verify' && action !== 'release') return reply.code(400).send({ error: 'Choose verify, or release after checking it yourself.' });
    try {
      return action === 'verify' ? await verifyReservation(db, req.params.id) : releaseReservation(db, req.params.id);
    } catch (error) {
      return reply.code(error instanceof BranchError ? error.status : 409)
        .send({ error: error instanceof BranchError ? error.message : 'This deployment could not be accounted for.' });
    }
  });
  app.post<{ Params: { id: string }; Body: { approve?: unknown } }>('/api/release-requests/:id/decide', async (req, reply) => {
    if (req.headers[RELEASE_SCOPE_HEADER] !== undefined) return reply.code(403).send({ error: 'Use Needs You to decide this release request.' });
    if (typeof req.body?.approve !== 'boolean') return reply.code(400).send({ error: 'Choose Approve or Decline for this exact release plan.' });
    try {
      return decideRelease(db, req.params.id, req.body.approve);
    } catch (error) {
      return reply.code(error instanceof BranchError ? error.status : 409)
        .send({ error: error instanceof BranchError ? error.message : 'This release decision could not be saved.' });
    }
  });
}
