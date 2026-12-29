/** A deployment service outside Conductor owns the restricted identity and immutable operations.
 * Only its local, operator-owned socket can attest a scope. No shell or daemon credentials cross it. */
import { lstatSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { request } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { isAbsolute } from 'node:path';
import type { Agent, EnvironmentGrant, Project } from '@conductor/shared';
import type { Db } from '../db/index.js';
import { BranchError } from '../workspace/branches.js';
import { git } from '../workspace/git.js';
import { managed, workflowCall } from './workflow.js';
import { nextAction } from './actions.js';

const unavailable = () => new BranchError(409, 'Cannot verify the restricted deployment service, identity and target.');
const socketPath = '/run/conductor-deploy/service.sock';
const digest = /^[a-f0-9]{64}$/;
const identifier = /^[a-zA-Z0-9_:@./-]{1,200}$/;

function manifest(value: unknown): EnvironmentGrant | null {
  const g = value as EnvironmentGrant;
  if (!g || typeof g !== 'object' || Object.keys(g).length !== 13 ||
    ![g.projectId, g.agentId, g.jobId, g.actionId, g.identity, g.actionUpdatedAt].every((s) => typeof s === 'string' && identifier.test(s)) ||
    !Number.isSafeInteger(g.actionNumber) || g.actionNumber < 1 || typeof g.host !== 'string' ||
    !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(g.host) || g.host.length > 253 || typeof g.instance !== 'string' ||
    !/^i-[a-f0-9]{17}$/.test(g.instance) || typeof g.region !== 'string' || !/^[a-z]{2}-[a-z-]+-\d+$/.test(g.region) ||
    ![g.deployDigest, g.verifyDigest].every((s) => typeof s === 'string' && digest.test(s)) ||
    !Array.isArray(g.repositories) || !g.repositories.length || g.repositories.length > 32 ||
    !g.repositories.every((r) => r && Object.keys(r).length === 3 && typeof r.directory === 'string' && isAbsolute(r.directory) &&
      typeof r.branch === 'string' && /^[\w./-]+$/.test(r.branch) && !r.branch.includes('..') &&
      typeof r.revision === 'string' && /^[a-f0-9]{40}$/.test(r.revision))) return null;
  return g;
}

type Operation = 'inspect' | 'deploy' | 'verify';

export const environmentService = {
  endpoint() {
    for (const path of ['/run', '/run/conductor-deploy', socketPath]) {
      const stat = lstatSync(path);
      if (stat.uid !== 0 || (path === socketPath ? !stat.isSocket() : !stat.isDirectory() || (stat.mode & 0o022) !== 0)) throw unavailable();
    }
    return socketPath;
  },
  async call(operation: Operation, agentId: string, scope?: EnvironmentGrant, receipt?: string, headers?: Record<string, string>): Promise<unknown> {
    const socketPath = this.endpoint();
    return new Promise((resolve, reject) => {
      const req = request({
        socketPath, method: operation === 'inspect' ? 'GET' : 'POST',
        path: '/v1/' + operation + '/' + encodeURIComponent(agentId),
        signal: AbortSignal.timeout(operation === 'inspect' ? 5000 : headers ? 55 * 60_000 : 30 * 60_000),
        headers: { ...headers, 'content-type': 'application/json' },
      }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          body += chunk;
          if (body.length > 65_536) res.destroy(unavailable());
        });
        res.on('error', () => reject(unavailable()));
        res.on('end', () => {
          try {
            if (res.statusCode !== 200) throw unavailable();
            resolve(JSON.parse(body));
          } catch { reject(unavailable()); }
        });
      });
      req.on('error', () => reject(unavailable()));
      req.end(scope ? JSON.stringify({ scope, receipt }) : undefined);
    });
  },
};

export async function attested(operation: Operation, agentId: string, scope?: EnvironmentGrant, receipt?: string,
  db?: Db, report?: string[]): Promise<EnvironmentGrant> {
  const call = db && managed(agentId) ? workflowCall(db, agentId, operation, receipt) : null;
  const reply = await environmentService.call(operation, agentId, scope, receipt, call?.headers).catch(() => null).finally(() => call?.close()) as
    { evidence?: unknown; restricted?: boolean; targetVerified?: boolean; scope?: unknown; receipt?: string; completed?: boolean } | null;
  const g = manifest(reply?.scope);
  if (!g || g.agentId !== agentId || reply?.restricted !== true || reply.targetVerified !== true ||
    (scope && (!isDeepStrictEqual(scope, g) || !receipt || reply.receipt !== receipt || reply.completed !== true))) throw unavailable();
  if (call && scope && report) {
    const e = reply.evidence as { run: string; commits: Record<string, string>; objects: Record<string, string>;
      before: string; after: string; workers: number; queues: number; database: string[]; https: boolean; canary: boolean };
    if (!e || typeof e.run !== 'string' || !/^\d{8}T\d{6}Z-[a-f0-9]{16}$/.test(e.run) ||
        !digest.test(e.before) || !digest.test(e.after) || e.before === e.after) throw unavailable();
    const pair = ['Automation', 'Dashboard'].map((name, i) => {
      const repo = g.repositories[i]!;
      const oid = e.objects?.[name];
      if (e.commits?.[name] !== repo.revision || typeof oid !== 'string' || !/^[a-f0-9]{40}$/.test(oid)) throw unavailable();
      return name + ' ' + repo.revision + ' (tag object ' + oid + ')';
    });
    const line = g.repositories[0]!.branch + ' · run ' + e.run + ' · ' + pair.join(' · ');
    if (operation === 'verify') {
      if ((report.some(s => s.startsWith('refs/tags/')) && !report.includes(line)) || e.workers !== 2 || e.queues !== 6 ||
          !isDeepStrictEqual(e.database, ['node', 'python']) || e.https !== true || e.canary !== true) throw unavailable();
      report.push('Verified backup, both workers, six queues, Node and Python database clients, HTTPS and canary.');
    }
    if (!report.includes(line)) report.push(line);
  }
  return g;
}

export function savedEnvironment(db: Db, agentId: string): EnvironmentGrant | null {
  const row = db.prepare('SELECT scope FROM environment_grants WHERE agent_id = ?').get(agentId);
  if (!row) return null;
  const scope = manifest(JSON.parse(String(row.scope)));
  if (!scope) throw unavailable();
  return scope;
}

export function readyAction(db: Db, agentId: string) {
  const current = nextAction(db, agentId, undefined, false);
  return current.kind === 'item' ? current.item : undefined;
}

export function assignedScope(db: Db, agent: Agent, scope: EnvironmentGrant): boolean {
  const item = readyAction(db, agent.id);
  return scope.agentId === agent.id && scope.jobId === agent.jobId && scope.projectId === agent.projectId &&
    item?.id === scope.actionId && item.number === scope.actionNumber &&
    (item.updatedAt === scope.actionUpdatedAt || (item.status === 'active' &&
      db.prepare('SELECT claimed_at FROM environment_grants WHERE agent_id = ? AND action_id = ?').get(agent.id, item.id)?.claimed_at === item.updatedAt));
}

/** Resolve local branches or the exact paired annotated tags for owner requests. No pulls, provider commands, paths outside the project or lazy fetches. */
export async function revisionProblems(project: Project, scope: EnvironmentGrant, tags = false): Promise<string[]> {
  const allowed = new Set([project.path, ...project.extraDirs ?? []]);
  const seen = new Set<string>();
  const problems: string[] = [];
  for (const r of scope.repositories) {
    const ok = await (async () => {
      if (!allowed.has(r.directory) || seen.has(r.directory) || await realpath(r.directory) !== r.directory) return false;
      seen.add(r.directory);
      const read = (args: string[]) => git(r.directory, args, { timeoutMs: 3000, env: { GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' } });
      const ref = tags ? r.branch : 'refs/heads/' + r.branch;
      return (await read(['rev-parse', '--show-toplevel'])).trim() === r.directory &&
        (!tags || (/^refs\/tags\/WF-DEV-\d{8}-RELEASE-\d{2}$/.test(ref) && (await read(['cat-file', '-t', ref])).trim() === 'tag')) &&
        (await read(['rev-parse', '--verify', ref + '^{commit}'])).trim() === r.revision;
    })().catch(() => false);
    if (!ok) problems.push('Repository or branch revision does not match the approved commit for ' + r.directory + '.');
  }
  if (scope.repositories[0]?.directory !== project.path) problems.push('The primary project repository must be first.');
  return problems;
}
