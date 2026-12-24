import type { Autonomy } from './wire.js';
import { isReadOnlyRole, READ_ONLY_BASH_DENIED, WRITE_TOOLS } from './stack.js';
import { personaFor, renamedPersona, type Persona } from './personas.js';

export interface AgentEdit {
  name: string;
  role: string;
  persona: string | null;
  instructions: string | null;
  skills: string[] | null;
  model: string;
  autonomy: Autonomy;
}

export interface AgentEditSnapshot {
  agentId: string;
  jobId: string;
  revision: string;
  values: AgentEdit;
  inherited: { instructions: string; skills: string[] };
  busy: boolean;
  readOnly: boolean;
  exclusive: boolean;
  worktree: boolean;
  test: boolean;
  environmentGrant: boolean;
}

export function readingAgent(role: string, persona: string | null, list: readonly Persona[]): boolean {
  return isReadOnlyRole(role.toLowerCase()) || (!!persona && (isReadOnlyRole(renamedPersona(persona)) ||
    personaFor(list, renamedPersona(persona))?.tools.write === false));
}

/** A change of role can remove access, never restore it from the new persona's defaults. */
export function readingAutonomy(a: Autonomy, provider: string): Autonomy {
  const { allowGithub, allowNetwork, release, whenDone, ...rest } = a;
  return {
    ...rest, mode: provider === 'codex' || a.mode === 'plan' ? 'plan' : 'default',
    allowedTools: [],
    disallowedTools: provider === 'codex' ? [] : [...new Set([...a.disallowedTools, ...WRITE_TOOLS, ...READ_ONLY_BASH_DENIED, 'Bash(git push:*)'])],
  };
}
