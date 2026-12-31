import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { createServer, type IncomingMessage } from 'node:http';
import { relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type { Db } from '../../db/index.js';
import { capabilityDenial } from '../agent-commands.js';
import { workflowProject } from '../workflow.js';
import { isolated, readReview, repositories, requireRelease, safeGit, tagRef } from '../workflow-snapshot.js';
import { publishTag } from '../github-tag.js';
import { checkRepository, publishPair } from '../workflow-publish.js';
import { jobWhenDone, readingAgent, releaseLead, personasFrom, PERSONAS_KEY } from '@conductor/shared';
import { git, gitBoth } from '../../workspace/git.js';
import type { RunnerScope } from '../backend.js';
import { readSettings } from '../../settings.js';
import { agentsForJob, getAgentPersona, getAgent, getJob, getProject } from '../store.js';
import { array, type Json, object, string } from './codex-client.js';

const exec = promisify(execFile);
const timeoutMs = 20_000;
const ssh = { GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' };
const gitOptions = { env: ssh, timeoutMs };
const gitConfig = ['-c', 'core.hooksPath=/dev/null', '-c', 'protocol.allow=never', '-c', 'protocol.ssh.allow=always', '-c', 'protocol.https.allow=always'];

type Remote = { url: string; repo: string; sshHost: string | null };
const str = { type: 'string' };
const number = { type: 'integer', minimum: 1 };

function tool(name: string, description: string, properties: Json = {}, required: string[] = []) {
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } };
}
const reads = [
  tool('github_issues', 'List open issues in this project’s GitHub repository, or read one issue by number.', { number }),
  tool('github_pull_requests', 'List open pull requests in this project’s GitHub repository, or read one by number.', { number }),
];
const tagInputs = { mode: { type: 'string', enum: ['preview', 'publish', 'verify'] }, tag: str };
const writes = [
  tool('github_publish_tag', 'Preview, publish or verify an annotated tag on an existing GitHub commit in this project. Use any valid Git tag name and the full commit SHA. Publish only on explicit instruction. Never overwrite a tag.',
    { ...tagInputs, commit: str, message: str }, ['mode', 'tag', 'commit']),
  tool('github_commit', 'Commit the specified changed files on this job’s worktree branch.', {
    message: str, paths: { type: 'array', items: str, minItems: 1, maxItems: 100 },
  }, ['message', 'paths']),
  tool('github_push', 'Push this job’s committed branch to its GitHub origin. When done → Push uses Conductor’s existing finish workflow instead. No force-push.'),
  tool('github_open_pull_request', 'Open a pull request from this job’s already-pushed branch into the project’s default branch.', {
    title: str, body: str, draft: { type: 'boolean' },
  }, ['title', 'body']),
];

export async function githubRemote(url: string): Promise<Remote> {
  const https = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)$/i.exec(url);
  if (https) return { url, repo: `${https[1]}/${https[2]!.replace(/\.git$/i, '')}`, sshHost: null };
  const match = /^git@([\w.-]+):([\w.-]+)\/([\w.-]+)$/.exec(url)
    ?? /^ssh:\/\/git@([\w.-]+)\/([\w.-]+)\/([\w.-]+)$/.exec(url);
  if (!match) throw new Error('Set origin to a GitHub HTTPS or SSH remote.');
  const [, host, owner, repo] = match;
  const { stdout } = await exec('ssh', ['-G', `git@${host}`], { timeout: 3_000 });
  if (!/^hostname (github\.com|ssh\.github\.com)\r?$/mi.test(stdout)) {
    throw new Error('The SSH alias for origin must resolve to GitHub in ~/.ssh/config.');
  }
  return { url, repo: `${owner}/${repo!.replace(/\.git$/i, '')}`, sshHost: host! };
}

async function ghEnvironment(remote: Remote, cwd: string): Promise<NodeJS.ProcessEnv> {
  const env: NodeJS.ProcessEnv = { ...process.env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1' };
  delete env.GH_DEBUG;
  if (!remote.sshHost) return env;
  const greeting = await exec('ssh', ['-T', '-o', 'BatchMode=yes', `git@${remote.sshHost}`], {
    cwd, timeout: timeoutMs,
  }).then(({ stderr }) => stderr, (err: { stderr?: string }) => err.stderr ?? '');
  const user = /Hi ([a-z\d][a-z\d-]*)! You.ve successfully authenticated/i.exec(greeting)?.[1];
  if (!user) throw new Error('GitHub did not identify the account for the project’s SSH remote.');
  const { stdout } = await exec('gh', ['auth', 'token', '--hostname', 'github.com', '--user', user], { cwd, timeout: 4_000 })
    .catch(() => { throw new Error(`Sign in to GitHub CLI as ${user} to use issues and pull requests.`); });
  if (!stdout.trim()) throw new Error(`Sign in to GitHub CLI as ${user} to use issues and pull requests.`);
  return { ...env, GH_TOKEN: stdout.trim() };
}

function boundedText(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) {
    throw new Error(`Provide a ${label} of at most ${max} characters.`);
  }
  return value.trim();
}

async function readRpc(req: IncomingMessage): Promise<Json> {
  let body = '';
  for await (const part of req) {
    body += String(part);
    if (body.length > 80_000) throw new Error('Request is too large.');
  }
  return object(JSON.parse(body));
}

export async function serveCodexGithub(db: Db, scope: RunnerScope) {
  const job = getJob(db, scope.jobId);
  const project = getProject(db, scope.projectId);
  if (!job || !project) throw new Error('The GitHub tool needs a project and job.');
  const cwd = scope.worktreePath;
  const remote = await githubRemote((await git(project.path, ['remote', 'get-url', 'origin'], gitOptions)).trim());
  const { branch } = job;
  const { path: projectPath, defaultBranch } = project;
  const canWrite = !getAgent(db, scope.agentId)?.parentId && scope.autonomy.mode !== 'plan' && job.isolation === 'worktree' && branch !== defaultBranch;
  const tools = canWrite ? [...reads, ...writes] : reads;
  const workflowTags = canWrite && !!workflowProject(db, scope.projectId);
  if (workflowTags) {
    tools.push(tool('github_publish_workflow_tags',
      'Preview, publish or verify paired Automation and Dashboard snapshots. tag is the desired Git tag name. When customizing it, supply the original DEV, US or AU package identifier in reviewTag. Publish only on explicit instruction. Never overwrite tags, deploy or dispatch workflows.',
      { ...tagInputs, reviewTag: str, manifestSha256: str },
      ['mode', 'tag', 'manifestSha256']));
  }
  const controller = new AbortController();
  const ghEnvs = new Map<string, Promise<NodeJS.ProcessEnv>>();
  const gh = async (args: string[], signal: AbortSignal, account = remote) => {
    const key = account.sshHost ?? 'https';
    let login = ghEnvs.get(key);
    if (!login) {
      login = ghEnvironment(account, cwd).catch((err) => { ghEnvs.delete(key); throw err; });
      ghEnvs.set(key, login);
    }
    const env = await login;
    allowed(signal, args[1] === 'create');
    const { stdout } = await exec('gh', args, { cwd, env, timeout: timeoutMs, maxBuffer: 256_000, signal })
      .catch((err: { stderr?: string }) => { throw new Error(err.stderr?.trim().slice(0, 600) || 'GitHub CLI did not complete the request.'); });
    return stdout.trim().slice(0, 16_000);
  };

  const allowed = (signal: AbortSignal, write = false): void => {
    signal.throwIfAborted();
    const agent = getAgent(db, scope.agentId);
    if (!agent || agent.jobId !== scope.jobId || agent.projectId !== scope.projectId || !agent.autonomy.allowGithub ||
        write && (agent.parentId || agent.editReadOnly || agent.autonomy.mode === 'plan' ||
          readingAgent(agent.role, getAgentPersona(db, agent.id).persona, personasFrom(readSettings()[PERSONAS_KEY] ?? null)))) {
      throw new Error('GitHub access is disabled for this agent.');
    }
  };

  async function call(name: string, input: Json, signal: AbortSignal): Promise<string> {
    allowed(signal);
    const cancellableGit = { ...gitOptions, signal };
    if (!tools.some((t) => t.name === name)) throw new Error('That GitHub operation is unavailable for this job.');
    if (name === 'github_issues' || name === 'github_pull_requests') {
      const kind = name === 'github_issues' ? 'issue' : 'pr';
      const fields = 'number,title,state,url';
      if (input.number === undefined) return gh([kind, 'list', '--repo', remote.repo, '--limit', '20', '--json', fields], signal);
      if (!Number.isSafeInteger(input.number) || Number(input.number) < 1) throw new Error('Provide a positive issue or pull request number.');
      return gh([kind, 'view', String(input.number), '--repo', remote.repo, '--json', `${fields},body`], signal);
    }

    // Resolve the branch again before a write.
    const verifyBranch = async () => {
      if ((await git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'], cancellableGit)).trim() !== branch) {
        throw new Error('The job worktree is no longer on its assigned branch.');
      }
    };
    await verifyBranch();
    if (name === 'github_publish_workflow_tags' || name === 'github_publish_tag') {
      const paired = name === 'github_publish_workflow_tags';
      const { mode, tag, manifestSha256, reviewTag, commit } = input;
      requireRelease((mode === 'preview' || mode === 'publish' || mode === 'verify') && typeof tag === 'string',
        'Expected mode and tag.');
      const dirs = paired ? workflowProject(db, scope.projectId) : [projectPath];
      requireRelease(dirs, 'The Workflow repository pair is no longer configured.');
      const authorize = async () => {
        await verifyBranch();
        const current = paired ? workflowProject(db, scope.projectId) : [getProject(db, scope.projectId)?.path];
        const owner = getJob(db, scope.jobId);
        requireRelease(current && current.every((path, i) => path === dirs[i]) && owner?.branch === branch &&
          owner.projectId === scope.projectId && owner.worktreePath === cwd && owner.isolation === 'worktree' &&
          releaseLead(agentsForJob(db, scope.jobId))?.id === scope.agentId, 'The tag publisher job or project changed.');
        for (const [i, root] of dirs.entries()) {
          const url = (await git(root, ['remote', 'get-url', '--push', '--all', 'origin'], cancellableGit)).trim();
          const expected = paired ? 'RailPod/' + repositories[i] : remote.repo;
          requireRelease((await githubRemote(url)).repo.toLowerCase() === expected.toLowerCase(),
            expected + ': unexpected push destination.');
        }
        allowed(signal, true);
        const denial = capabilityDenial(getAgent(db, scope.agentId)!, ['commit', 'push'], true, db);
        if (denial) throw new Error(denial);
      };
      await authorize();
      await tagRef(cwd, tag);
      let review;
      if (paired) {
        requireRelease(typeof manifestSha256 === 'string' && (reviewTag === undefined || typeof reviewTag === 'string'),
          'Expected manifestSha256 and optional reviewTag.');
        review = await readReview(homedir(), tag, manifestSha256, reviewTag);
      } else {
        requireRelease(typeof commit === 'string' && /^[0-9a-f]{40}$/.test(commit), 'Supply the full commit SHA.');
      }
      // Use the primary project's GitHub identity for both the API and Git transport.
      const env = await ghEnvironment(remote, cwd);
      const api = async (path: string) => {
        const { stdout } = await exec('gh', ['api', '--hostname', 'github.com', path],
          { cwd, env, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, signal })
          .catch(() => { throw new Error('Cannot read GitHub metadata for ' + path); });
        return JSON.parse(stdout);
      };
      const { login } = await api('user');
      requireRelease(typeof login === 'string' && /^[a-z0-9-]+$/i.test(login), 'Unknown GitHub release identity.');
      const transport = (dir: string, repo: string, args: string[]) => git(dir, [...safeGit,
        '-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always',
        '-c', 'http.followRedirects=false', '-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential',
        ...args.map(arg => arg === 'origin' ? 'https://github.com/' + repo + '.git' : arg)],
      { env: { ...isolated, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GH_DEBUG: '',
        ...(env.GH_TOKEN ? { GH_TOKEN: env.GH_TOKEN } : {}) }, timeoutMs: 60_000, signal });
      if (review) {
        return JSON.stringify(await publishPair(review, mode, {
          roots: { Automation: dirs[0]!, Dashboard: dirs[1]! }, login, authorize, checkAccess: repo => checkRepository(api, repo),
          remote: (dir, repo, args) => transport(dir, 'RailPod/' + repo, args),
        }));
      }
      const metadata = await api('repos/' + remote.repo);
      requireRelease(metadata.full_name?.toLowerCase() === remote.repo.toLowerCase() && metadata.permissions?.push === true,
        'Unexpected GitHub repository or missing push permission.');
      const message = input.message === undefined ? tag : boundedText(input.message, 'tag message', 2000);
      return JSON.stringify(await publishTag(mode, tag, commit as string, message, {
        root: projectPath, login, authorize, remote: (dir, args) => transport(dir, remote.repo, args),
      }));
    }
    let args: string[] = [];
    let push: Remote | undefined;
    let paths: string[] = [];
    if (name === 'github_commit') {
      const message = boundedText(input.message, 'commit message', 2_000);
      paths = array(input.paths).map((path) => {
        const rel = relative(cwd, resolve(cwd, boundedText(path, 'file path', 1_000)));
        if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || rel.split(sep).some(part => part === '.git' || part === '.conductor')) {
          throw new Error('Commit paths must name files or directories within the job worktree.');
        }
        return rel;
      });
      if (!paths.length || paths.length > 100) throw new Error('Provide between 1 and 100 paths.');
      args = ['--literal-pathspecs', 'commit', '--only', '-m', message, '--', ...paths];
    } else {
      const urls = (await git(projectPath, ['remote', 'get-url', '--push', '--all', 'origin'], cancellableGit)).trim().split('\n');
      if (urls.length !== 1) throw new Error('Origin must have exactly one push URL.');
      push = await githubRemote(urls[0]!);
      if (push.repo.toLowerCase() !== remote.repo.toLowerCase()) throw new Error('Origin fetch and push must target the same GitHub repository.');
      if (name === 'github_push' && jobWhenDone(agentsForJob(db, scope.jobId)).push) {
        return 'When done → Push is already enabled. Conductor will handle the push to origin after the job finishes and the earlier enabled steps succeed. No push has run from this call.';
      }
      if (name === 'github_open_pull_request') {
        const title = boundedText(input.title, 'pull request title', 256);
        const body = boundedText(input.body, 'pull request body', 20_000);
        args = ['pr', 'create', '--repo', remote.repo, '--head', branch, '--base', defaultBranch,
          '--title', title, '--body', body, ...(input.draft === true ? ['--draft'] : [])];
      }
    }
    allowed(signal);
    await verifyBranch();
    allowed(signal, true);
    if (name === 'github_commit' || name === 'github_push') {
      const denied = capabilityDenial(getAgent(db, scope.agentId)!, [name === 'github_commit' ? 'commit' : 'push'], false, db);
      if (denied) throw new Error(denied);
    }
    if (name === 'github_open_pull_request') return gh(args, signal, push);
    if (name === 'github_commit') await git(cwd, [...gitConfig, '--literal-pathspecs', 'add', '--', ...paths], cancellableGit);
    else args = ['push', '--no-verify', '--no-follow-tags', '--recurse-submodules=no', '--', push!.url, `refs/heads/${branch}:refs/heads/${branch}`];
    allowed(signal, true);
    if (name === 'github_commit' || name === 'github_push') {
      const denied = capabilityDenial(getAgent(db, scope.agentId)!, [name === 'github_commit' ? 'commit' : 'push'], false, db);
      if (denied) throw new Error(denied);
    }
    const out = await gitBoth(cwd, [...gitConfig, ...args], cancellableGit);
    return [out.stdout.trim(), out.stderr.trim()].filter(Boolean).join('\n').slice(0, 8_000) || 'Done.';
  }

  // Each turn owns an unguessable loopback endpoint. It is removed when the turn settles.
  const path = `/${randomUUID()}`;
  const server = createServer(async (req, res) => {
    if (req.url !== path || req.method !== 'POST') {
      res.writeHead(req.url === path ? 405 : 404).end();
      return;
    }
    let id: unknown;
    let result: Json;
    try {
      const body = await readRpc(req);
      id = body.id;
      if (id === undefined) { res.writeHead(202).end(); return; }
      const params = object(body.params);
      switch (body.method) {
        case 'initialize':
          result = { protocolVersion: string(params.protocolVersion) || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'conductor_github', version: '1' } };
          break;
        case 'ping': result = {}; break;
        case 'tools/list': result = { tools }; break;
        case 'tools/call': {
          const connection = new AbortController();
          res.once('close', () => connection.abort());
          const signal = AbortSignal.any([connection.signal, controller.signal]);
          const text = await call(string(params.name), object(params.arguments), signal);
          result = { content: [{ type: 'text', text }] };
          break;
        }
        default:
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Unknown method.' } }));
          return;
      }
    } catch (err) {
      result = { isError: true, content: [{ type: 'text', text: (err instanceof Error ? err.message : 'GitHub tool failed.').slice(0, 1_200) }] };
    }
    if (!res.destroyed) res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: id ?? null, result }));
  });

  await new Promise<void>((done, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', done);
  });
  return {
    workflowTags,
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}${path}`,
    close() {
      controller.abort();
      server.close();
      server.closeAllConnections();
    },
  };
}
