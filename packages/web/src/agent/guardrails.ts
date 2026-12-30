/**
 * The composer's "enable all" (Amendment 249): every guardrail on in one change. Pure, so
 * agent/verify.ts checks it; the composer passes its own pills and says which of the rest apply.
 *
 * On a Claude agent that is its tool pills (bash, write, web, MCP tools, git push); on Codex,
 * whose tool rules are refused, its GitHub push grant and Allow network instead. Where an agent may
 * release, its commit, merge and cleanup grants (Amendment 251). The interaction mode and the
 * when-done steps are not guardrails and stay as they are.
 */

import type { Autonomy, ReleasePermission } from '@conductor/shared';

export interface GuardrailPill {
  on: (a: Autonomy) => boolean;
  flip: (a: Autonomy, on: boolean) => Partial<Autonomy>;
}

/** Which of the guardrails outside the pills this agent has. */
export interface GuardrailsOffered {
  github: boolean;
  network: boolean;
  release: boolean;
}

const RELEASE_ALL: Partial<Record<ReleasePermission, true>> = { commit: true, finalize: true, cleanup: true };

/** The one autonomy change that turns every guardrail on: each pill flipped on in turn, then the rest. */
export function enableAllPatch(a: Autonomy, pills: readonly GuardrailPill[], offered: GuardrailsOffered): Partial<Autonomy> {
  let next: Autonomy = { ...a };
  let patch: Partial<Autonomy> = {};
  for (const p of pills) {
    const change = p.flip(next, true);
    patch = { ...patch, ...change };
    next = { ...next, ...change };
  }
  return {
    ...patch,
    ...(offered.github ? { allowGithub: true } : {}),
    ...(offered.network ? { allowNetwork: true } : {}),
    ...(offered.release ? { release: { ...a.release, ...RELEASE_ALL } } : {}),
  };
}

/** Whether every guardrail it offers is on already, so "enable all" has nothing left to do. */
export function everyGuardrailOn(a: Autonomy, pills: readonly GuardrailPill[], offered: GuardrailsOffered): boolean {
  return pills.every((p) => p.on(a)) &&
    (!offered.github || a.allowGithub === true) &&
    (!offered.network || a.allowNetwork === true) &&
    (!offered.release || (a.release?.finalize === true && a.release.commit === true && a.release.cleanup === true));
}

/** The daemon checks these again when a release is requested. GitHub reads are independent. */
export function releaseRestriction(helper: boolean, readOnly: boolean, exclusive: boolean): string | null {
  if (helper) return 'Helpers cannot release. Ask the lead agent.';
  if (readOnly) return 'Releases require a writing agent with Write enabled.';
  if (!exclusive) return 'Releases require a dedicated worktree with one lead. Its helpers may share that worktree.';
  return null;
}

export function workspaceNetwork(mode: Autonomy['mode']): boolean {
  return mode !== 'plan' && mode !== 'bypassPermissions';
}
