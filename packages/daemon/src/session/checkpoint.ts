import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { releaseLead } from '@conductor/shared';
import { agentsForJob } from './store.js';
import type { Db } from '../db/index.js';
import { git } from '../workspace/git.js';
import type { RunnerScope } from './backend.js';

type Scope = Pick<RunnerScope, 'agentId' | 'jobId' | 'worktreePath'>;
export function internal(path: string) {
  return path.split('/').some(part => ['.git', '.conductor', '..'].includes(part));
}

function fingerprint(root: string, path: string) {
  const file = resolve(root, path);
  if (internal(path) || relative(root, file) !== path || !path || path.includes('\uFFFD')) throw Error('Invalid checkpoint path');
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return 'deleted';
  if (!stat.isFile() || stat.size > 32 * 1024 * 1024 || realpathSync(file) !== file) throw Error('Unverified path');
  return createHash('sha256').update(String(stat.mode)).update(readFileSync(file)).digest('hex');
}

function checkpointOwner(db: Db, scope: Scope) {
  const members = agentsForJob(db, scope.jobId);
  const lead = releaseLead(members);
  return lead && members.some(a => a.id === scope.agentId) ? lead.id : scope.agentId;
}

function recorded(db: Db, owner: string, job: string, path: string, head: string) {
  return db.prepare('SELECT digest FROM release_files WHERE agent_id=? AND job_id=? AND path=? AND head=?')
    .get(owner, job, path, head)?.digest;
}

// Capture clean inputs before a provider edit. A pre-existing human change cannot become
// an owner checkpoint merely because the provider subsequently touched the same file.
export async function beginEdit(db: Db, scope: Scope, names: string[]) {
  const root = scope.worktreePath;
  try {
    const paths = names.map(name => relative(root, resolve(root, name))).filter(p => p && !internal(p));
    if (!paths.length) return;
    const head = (await git(root, ['rev-parse','HEAD'])).trim();
    const dirty = new Set((await git(root, ['--literal-pathspecs','status','--porcelain=v1','-z','--no-renames','-uall','--',...paths]))
      .split('\0').filter(Boolean).map(line => line.slice(3)));
    const owner = checkpointOwner(db, scope);
    const trusted = paths.filter(path => !dirty.has(path) || recorded(db, owner, scope.jobId, path, head) === fingerprint(root, path));
    return () => {
      if (checkpointOwner(db, scope) !== owner) return;
      for (const path of trusted) {
        try {
          db.prepare('INSERT OR REPLACE INTO release_files(agent_id,job_id,path,head,digest) VALUES (?,?,?,?,?)')
            .run(owner, scope.jobId, path, head, fingerprint(root, path));
        } catch { /* Unsupported paths remain ineligible. */ }
      }
    };
  } catch { return; }
}

export async function checkpoint(db: Db, scope: Scope, head: string, allowReviewedIndex = false) {
  const root = scope.worktreePath;
  const entries = (await git(root, ['status','--porcelain=v1','-z','--no-renames','-uall','--ignore-submodules=none'])).split('\0').filter(Boolean);
  const paths: string[] = [];
  const manifest: string[][] = [];
  const owner = checkpointOwner(db, scope);
  for (const entry of entries) {
    const path = entry.slice(3);
    if (internal(path) && entry.startsWith('??')) continue;
    if (internal(path) || !/^(?:[AMD] | [MD]|\?\?)/.test(entry)) throw Error('Partial, conflicted or internal change: ' + path);
    const digest = fingerprint(root, path);
    if (!(allowReviewedIndex && entry[1] === ' ') && recorded(db, owner, scope.jobId, path, head) !== digest) {
      throw Error('No matching owner checkpoint for ' + path + '. Preserve the edit and review it with the owner.');
    }
    paths.push(path);
    manifest.push([entry.slice(0,2),path,digest]);
  }
  const staged = await git(root, ['diff','--cached','--raw','-z','--no-abbrev','--no-renames']);
  return { paths, raw: JSON.stringify([head,scope.agentId,manifest,staged]) };
}
