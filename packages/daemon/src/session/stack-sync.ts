import { createHash, randomUUID } from 'node:crypto';
import {
  PERSONAS_KEY, personaFor, personasFrom, readingAgent, readingAutonomy, renamedPersona,
  type Agent, type AgentEditSnapshot, type AgentSpec, type StackEditPreview,
} from '@conductor/shared';
import type { Db } from '../db/index.js';
import { patchSettings, readSettings } from '../settings.js';
import { getAgent, getAgentBrief, getAgentPersona, getProject } from './store.js';

export const SETUPS = 'conductor.setups';
interface Row {
  rowId: string;
  role: string;
  persona?: string;
  brief: string;
  dependsOnRoles: string[];
  orchestrates?: boolean;
}
export interface Stack {
  stackId: string;
  name: string;
  roles: Row[];
  models: Record<string, string>;
  codexModels?: Record<string, string>;
}
const validId = (id: unknown) => typeof id === 'string' && /^[a-z0-9-]{16,64}$/i.test(id);
const hash = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex');
export function savedStacks(): Stack[] {
  const parsed = JSON.parse(readSettings()[SETUPS] ?? '[]');
  if (!Array.isArray(parsed)) throw new Error('Invalid saved stacks.');
  return parsed;
}

/** Give pre-ID templates a future identity. Never try to attach their old agents. */
export function identifyLegacyStacks() {
  if (!readSettings()[SETUPS]) return;
  try {
    const stacks = savedStacks();
    let changed = false;
    for (const stack of stacks) {
      if (!stack?.name || !Array.isArray(stack.roles) || !stack.roles.every(r => typeof r?.role === 'string')) continue;
      if (!stack.stackId) { stack.stackId = randomUUID(); changed = true; }
      for (const row of stack.roles) {
        if (!row.rowId) { row.rowId = randomUUID(); changed = true; }
      }
    }
    if (changed) patchSettings({ [SETUPS]: JSON.stringify(stacks) });
  } catch {
    // A malformed or oversized legacy setting must not prevent the daemon from starting.
    console.warn('[stacks] Could not assign template IDs. Review older stacks in Spawn.');
  }
}

export function parseLink(value: unknown): AgentSpec['stackLink'] {
  const link = value as AgentSpec['stackLink'];
  if (!link) return;
  if (!validId(link.stackId) || !validId(link.rowId)) throw new Error('Invalid saved stack link.');
  return { stackId: link.stackId, rowId: link.rowId };
}

function fingerprints(db: Db, agent: Agent) {
  return {
    role: hash(agent.role), model: hash(agent.model), persona: hash(getAgentPersona(db, agent.id).persona),
    brief: hash(getAgentBrief(db, agent.id) ?? ''),
  };
}

export function linkMember(db: Db, agent: Agent, link: NonNullable<AgentSpec['stackLink']>) {
  if (agent.parentId) return;
  let matches: Stack[];
  try { matches = savedStacks().filter(s => s?.stackId === link.stackId && Array.isArray(s.roles)); }
  catch { return; }
  const rows = matches[0]?.roles.filter(r => r.rowId === link.rowId);
  // A repeated launch may outlive the saved stack. Never attach it to a replacement.
  if (matches.length !== 1 || rows?.length !== 1) return;
  const row = rows[0]!;
  const base = fingerprints(db, agent);
  const expected = (agent.provider === 'codex' ? matches[0]!.codexModels : matches[0]!.models)?.[row.role];
  if (expected) base.model = hash(expected);
  base.role = hash(row.role);
  const persona = personaFor(personasFrom(readSettings()[PERSONAS_KEY] ?? null), row.persona ?? row.role);
  base.persona = hash(persona?.id ?? null);
  base.brief = hash(row.brief.trim() || persona?.brief.trim() || '');
  db.prepare('INSERT INTO stack_members(agent_id,stack_id,row_id,baseline) VALUES(?,?,?,?)')
    .run(agent.id, link.stackId, link.rowId, JSON.stringify(base));
}

export function validateStack(db: Db, next: Stack, original: string | null) {
  if ((readSettings()[SETUPS] ?? null) !== original) throw new Error('Saved stacks changed. Reload the stack before saving.');
  const all = savedStacks();
  const modelsValid = (map: unknown) => !!map && typeof map === 'object' && !Array.isArray(map) &&
    Object.values(map).every(value => typeof value === 'string' && value.length <= 256);
  if (!next || !modelsValid(next.models) || next.codexModels !== undefined && !modelsValid(next.codexModels) || !validId(next.stackId) || typeof next.name !== 'string' || !next.name.trim() || next.name.length > 60 ||
      !Array.isArray(next.roles) || !next.roles.length || next.roles.some(r => !r || !validId(r.rowId) || typeof r.role !== 'string' ||
        !/^[a-z][a-z0-9-]{0,30}$/.test(r.role) || typeof r.brief !== 'string' || r.brief.length > 20000 ||
        !Array.isArray(r.dependsOnRoles) || (r.persona !== undefined && typeof r.persona !== 'string')) ||
      new Set(next.roles.map(r => r.rowId)).size !== next.roles.length ||
      new Set(next.roles.map(r => r.role)).size !== next.roles.length) throw new Error('Invalid or duplicate stack rows.');
  const seen = new Set<string>();
  for (const row of next.roles) {
    if (row.dependsOnRoles.some(role => !seen.has(role))) throw new Error('Invalid stack dependency.');
    seen.add(row.role);
  }
  const previous = all.find(s => s.name === next.name);
  if (previous?.stackId && previous.stackId !== next.stackId || all.some(s => s.stackId === next.stackId && s !== previous)) {
    throw new Error('Open the saved stack before replacing it.');
  }
  if (!previous?.stackId && db.prepare('SELECT 1 FROM stack_members WHERE stack_id=?').get(next.stackId)) throw new Error('This stack was removed. Save a new copy.');
  return JSON.stringify([...all.filter(s => s !== previous), next]);
}

export function stackPlans(db: Db, next: Stack, snapshot: (agent: Agent) => AgentEditSnapshot) {
  const personas = personasFrom(readSettings()[PERSONAS_KEY] ?? null);
  const members = db.prepare('SELECT * FROM stack_members WHERE stack_id=? ORDER BY agent_id').all(next.stackId);
  return members.map(link => {
    const a = getAgent(db, String(link.agent_id))!;
    const before = snapshot(a);
    const values = { ...before.values };
    const row = next.roles.find(r => r.rowId === link.row_id);
    const base = JSON.parse(String(link.baseline)) as ReturnType<typeof fingerprints>;
    const now = fingerprints(db, a);
    const overrides = (Object.keys(now) as (keyof typeof now)[]).filter(k => now[k] !== base[k]) as string[];
    if (values.instructions !== null) overrides.push('instructions');
    if (values.skills !== null) overrides.push('skills');
    const preview: StackEditPreview = {
      name: a.name || a.role, project: getProject(db, a.projectId)!.name, jobId: a.jobId, agentId: a.id,
      revision: hash([before.revision, link, now, next]), changes: [], overrides, expansion: [],
    };
    if (!row) preview.problem = 'Row removed. Existing work is preserved.';
    else if (a.parentId) preview.problem = 'Helpers cannot receive stack edits.';
    else if (a.provider && !['claude', 'codex'].includes(a.provider)) preview.problem = 'Review this provider individually in Edit Agent.';
    else if (before.busy) preview.problem = 'Busy or waiting. Retry when idle.';
    let brief: string | undefined;
    if (row) {
      const target = personaFor(personas, row.persona ?? row.role);
      const model = (a.provider === 'codex' ? next.codexModels : next.models)?.[row.role];
      if (!overrides.includes('role')) values.role = row.role;
      if (!overrides.includes('persona')) values.persona = target?.id ?? null;
      if (model && !overrides.includes('model')) values.model = model;
      for (const key of ['role', 'persona', 'model'] as const) {
        if (values[key] !== before.values[key]) preview.changes.push(key + ' · ' + (before.values[key] || 'none') + ' → ' + (values[key] || 'none'));
      }
      const desired = row.brief.trim() || target?.brief.trim() || '';
      if (!overrides.includes('brief') && hash(desired) !== now.brief) {
        brief = desired;
        preview.changes.push('Brief → ' + (brief || 'clear'));
      }
      const reading = readingAgent(values.role, values.persona, personas) || (a.provider === 'codex' && values.autonomy.mode === 'plan');
      if (before.readOnly && !reading) preview.problem = 'Read-only agents cannot become writers.';
      if (reading && !before.readOnly) {
        values.autonomy = readingAutonomy(values.autonomy, a.provider ?? 'claude');
        preview.changes.push('Make read-only and remove write grants, deployment scope and automatic steps');
      }
      const limits = (id: string | null) => id ? personaFor(personas, renamedPersona(id))?.tools : undefined;
      for (const key of ['write', 'bash', 'network', 'mcp', 'push'] as const) {
        if (limits(before.values.persona)?.[key] === false && limits(values.persona)?.[key] !== false) preview.expansion.push(key);
      }
      if (values.persona !== before.values.persona && !overrides.includes('skills') && a.provider !== 'codex' &&
          target?.skills.some(skill => !before.inherited.skills.includes(skill))) preview.expansion.push('additional skills');
    }
    return {
      preview, values, before,
      record() {
        if (brief !== undefined) db.prepare('UPDATE agents SET brief=? WHERE id=?').run(brief || null, a.id);
        const revised = fingerprints(db, getAgent(db, a.id)!);
        for (const key of Object.keys(base) as (keyof typeof base)[]) if (!overrides.includes(key)) base[key] = revised[key];
        db.prepare('UPDATE stack_members SET baseline=?, brief_changed=brief_changed OR ? WHERE agent_id=?')
          .run(JSON.stringify(base), brief !== undefined ? 1 : 0, a.id);
      },
    };
  });
}
