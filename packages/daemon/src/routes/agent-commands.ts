import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { AGENT_COMMANDS, type AgentCommand } from '@conductor/shared';
import { openDb } from '../db/index.js';
import { latestCommand, prepareAgentCommand, readCommand, recoverAgentCommands, startAgentCommand, type PreparedCommand } from '../session/agent-commands.js';
import { decideRelease, projectReleasePending, pumpReleaseRequests, recoverReleaseRequests } from '../session/release-requests.js';
import { supervisor } from '../session/supervisor.js';
import { RELEASE_SCOPE_HEADER } from '../session/release-scope.js';
import { BranchError } from '../workspace/branches.js';

const TTL = 5 * 60_000;
const MAX_PLANS = 200;

export default async function agentCommandRoutes(app: FastifyInstance): Promise<void> {
  const db = openDb();
  recoverAgentCommands(db);
  recoverReleaseRequests(db);
  let polling = false;
  const timer = setInterval(() => {
    if (polling) return;
    polling = true;
    void pumpReleaseRequests(db, (id) => supervisor().isBusy(id)).catch((error) => {
      app.log.error(error, 'Could not process command requests');
    }).finally(() => { polling = false; });
  }, 500).unref();
  app.addHook('onClose', async () => { clearInterval(timer); });
  const proposals = new Map<string, { at: number; prepared: PreparedCommand }>();
  const base = '/api/agents/:agentId/commands';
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
