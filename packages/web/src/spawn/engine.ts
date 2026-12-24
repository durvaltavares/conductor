/**
 * Launching on an engine that isn't Claude (Amendment 80).  Screen 7.
 *
 * Spawn builds every launch the way it always has — `toAgentSpecs` — and this turns
 * those specs into ones for the chosen engine. For Claude it hands back the very same
 * array, so a Claude launch sends exactly what it sent before. For any other engine:
 *  - each spec names the provider, and runs on the launch default or its Codex role override
 *    (free-form, from that engine's list — Amendment 78);
 *  - the budget is in tokens where the engine reports no dollars (Amendment 77). A
 *    dollar figure is never sent there: the daemon refuses one rather than run uncapped;
 *  - what the engine can't do is left out rather than sent to do nothing: effort, helpers,
 *    and plan mode, which becomes "ask me" — still nothing done unasked.
 *
 * Pure, so spawn/verify.ts checks it under Node.
 */

import { WRITE_TOOLS, type AgentSpec, type Autonomy, type ProviderModelList } from '@conductor/shared';
import { workspaceNetwork } from '../agent/guardrails.js';
import { effortsFor, nearestEffort } from './autonomy.js';
import { CODEX_PIPELINE_WORKER } from './orchestrated.js';
import type { RoleModels } from './presets.js';
import { CLAUDE, CODEX, offersMode, type Capabilities } from '../lib/providers.js';

export interface EngineLaunch {
  provider: string;
  caps: Capabilities;
  /** The default model for this launch. Claude resolves models in its own rows. */
  model: string;
  roleModels?: RoleModels;
  helperRoleModels?: RoleModels;
  modelCatalog?: ProviderModelList['models'];
  /** Tokens per agent per day, input plus output, for an engine without dollars. Null is uncapped. */
  budgetTokens: number | null;
  allowGithub?: boolean;
  allowNetwork?: boolean;
  /**
   * Amendment 228: the model an orchestrator's plain helpers run on, a second model of the engine
   * (Codex: another ChatGPT model). Empty or the launch's own model: they run on `model`.
   */
  helperModel?: string;
}

/**
 * Each agent's cap in tokens per day (Amendment 129), unless you say otherwise. A cap rather than none,
 * as the dollar default is: an engine whose spend can't be seen in dollars is the last
 * one to leave unbounded.
 */
export const DEFAULT_BUDGET_TOKENS = 5_000_000;

/** The mode a launch sends: plan mode, on an engine without it, asks you instead. */
export function modeOn(mode: Autonomy['mode'], caps: Capabilities): Autonomy['mode'] {
  return offersMode(mode, caps) ? mode : 'default';
}

/** One agent's autonomy on the engine. Claude's is returned as it is. */
export function autonomyOn(a: Autonomy, l: EngineLaunch): Autonomy {
  if (l.provider === CLAUDE) return a;
  const { effort, budgetTokens: _dropped, ...rest } = a;
  const codex = l.provider === CODEX ? codexAutonomy(rest, true) : null;
  return {
    ...rest,
    // On Codex the launch mode is from CODEX_MODES (spawn/route.tsx), so a bypass here is its Full access.
    ...(codex ?? { mode: modeOn(a.mode, l.caps) }),
    ...(codex && l.allowGithub ? { allowGithub: true } : {}),
    ...(codex && workspaceNetwork(codex.mode) && l.allowNetwork ? { allowNetwork: true } : {}),
    ...(l.caps.costUsd
      ? { budgetUsd: a.budgetUsd }
      : { budgetUsd: null, ...(l.budgetTokens !== null ? { budgetTokens: l.budgetTokens } : {}) }),
    ...(l.caps.effort && effort ? { effort } : {}),
  };
}

/**
 * Translate generated presets to Codex's native sandbox and approval modes. Full access (Amendment 226)
 * is kept only when `fullAccess` says it was picked on Codex's own list in Spawn: a Claude preset's
 * bypass, or an added agent's, is workspace with prompts. A reading role stays read-only either way.
 */
export function codexAutonomy(a: Autonomy, fullAccess = false): Autonomy {
  const readOnly = a.mode === 'plan' || WRITE_TOOLS.every((tool) => a.disallowedTools.includes(tool));
  return {
    ...a,
    mode: readOnly ? 'plan' : a.mode === 'dontAsk' ? 'dontAsk' : fullAccess && a.mode === 'bypassPermissions' ? 'bypassPermissions' : 'default',
    allowedTools: [],
    disallowedTools: [],
  };
}

/** The specs for the engine. Claude's are the same array, untouched. */
export function specsOn(specs: AgentSpec[], l: EngineLaunch): AgentSpec[] {
  if (l.provider === CLAUDE) return specs;
  return specs.map(({ helpers, helperRoles, ...s }) => {
    const override = l.provider === CODEX ? l.roleModels?.[s.role]?.trim() : undefined;
    const model = override || l.model;
    const autonomy = autonomyOn(s.autonomy, l);
    if (override) matchEffort(autonomy, model, l.modelCatalog);
    return {
      ...s,
      model,
      ...(l.caps.helperTools && helpers ? { helpers } : {}),
      autonomy,
      provider: l.provider,
      ...(l.caps.helperTools && helpers && helperRoles?.length
        ? { helperRoles: helperRoles.map(({ tier: _tier, tiers: _tiers, ...r }) => {
          const model = l.provider === CODEX ? l.helperRoleModels?.[r.id] || CODEX_PIPELINE_WORKER : l.model;
          const autonomy = autonomyOn(r.autonomy, l);
          if (l.provider === CODEX) matchEffort(autonomy, model, l.modelCatalog);
          return { ...r, model, autonomy };
        }) }
        : {}),
      // Generic helpers may use a separate model (Amendment 228).
      ...(l.caps.helperTools && helpers && !helperRoles?.length && l.helperModel?.trim() && l.helperModel.trim() !== model
        ? { helperModel: l.helperModel.trim() }
        : {}),
    };
  });
}

function matchEffort(autonomy: Autonomy, model: string, catalog: EngineLaunch['modelCatalog']): void {
  if (autonomy.effort) autonomy.effort = nearestEffort(autonomy.effort, effortsFor(catalog?.find((entry) => entry.id === model)?.efforts));
}

/** The job's dollar cap: the agents' caps summed, and none where they aren't in dollars. */
export function jobBudgetUsd(perAgent: number | null, agents: number, caps: Capabilities): number | null {
  return caps.costUsd && perAgent !== null ? perAgent * agents : null;
}
