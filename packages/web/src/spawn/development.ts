import type { ModelCatalog } from '@conductor/shared';
import { CODEX_PIPELINE_WORKER, ORCHESTRATED_ID } from './orchestrated.js';
import { presetById, type Preset } from './presets.js';
import type { SinglePick } from './single.js';

export const DEVELOPMENT_MODES = [
  { id: 'fast', label: 'Fast', description: 'One developer for everyday Actions and targeted tests.' },
  { id: 'parallel', label: 'Parallel', description: 'A lead developer with up to three helpers for independent work.' },
  { id: 'thorough', label: 'Thorough', description: 'An ordered developer, validator, reviewer and scribe pipeline with full configured checks.' },
  { id: 'manual', label: 'Manual', description: 'Choose a preset or configure the roles yourself.' },
] as const;

export type DevelopmentMode = (typeof DEVELOPMENT_MODES)[number]['id'];
export type GuidedDevelopment = Exclude<DevelopmentMode, 'manual'>;

export function developmentDefault(raw: string | null, legacy: string | null): DevelopmentMode {
  return DEVELOPMENT_MODES.find(({ id }) => id === raw)?.id ?? (legacy && legacy !== 'single' ? 'manual' : 'parallel');
}

/** A project's saved role/persona remains the default until a mode is explicitly selected. */
export function preferredDevelopment(preferred: DevelopmentMode, single: SinglePick): DevelopmentMode {
  return single.role !== 'developer' || (single.persona !== undefined && single.persona !== 'developer') ? 'manual' : preferred;
}

export const PARALLEL_HELPERS = 3;

export function developmentPreset(mode: GuidedDevelopment): Preset {
  const option = DEVELOPMENT_MODES.find(({ id }) => id === mode)!;
  if (mode === 'thorough') {
    const pipeline = presetById(ORCHESTRATED_ID);
    return { ...pipeline, label: option.label, roles: pipeline.roles.map((role) => ({
      ...role,
      brief: 'Oversee the ordered developer, validator, reviewer and scribe pipeline. Verify the integrated result and run the full configured project checks before reporting completion.',
    })) };
  }
  const row = presetById('single').roles[0]!;
  return { id: mode, label: option.label, roles: [{
    ...row, model: mode === 'fast' ? 'sonnet' : 'opus',
    brief: mode === 'fast'
      ? 'Handle this task yourself and run targeted tests for the changed behavior.'
      : 'Delegate only independent scopes to helpers as needed. Assign disjoint files, coordinate shared interfaces, integrate and validate the results yourself. Run shared checks once at the integration level instead of asking each helper to repeat full CI.',
  }] };
}

export function developmentCodexModel(mode: GuidedDevelopment): string {
  return mode === 'fast' ? CODEX_PIPELINE_WORKER : 'gpt-6.3-astra';
}

export function parallelClaudeModel(catalog: ModelCatalog | null): string | undefined {
  const opus = (id: string) => /(?:^|[.:/])claude-opus-5[.-]5(?:$|[-:@])/i.test(id);
  const preferred = catalog?.tiers.opus;
  if (preferred && opus(preferred) && catalog.models.some(({ id }) => id === preferred)) return preferred;
  return catalog?.models.find(({ id }) => opus(id))?.id;
}

export function developmentOrdinaryHelpers(mode: GuidedDevelopment | null, manual: Record<string, number>): Record<string, number> {
  return mode === 'parallel' ? { developer: PARALLEL_HELPERS } : mode ? {} : manual;
}

export function unavailableDevelopmentModels(wanted: readonly string[], listed: readonly string[]): string[] {
  return [...new Set(wanted.filter((id) => !listed.includes(id)))];
}
