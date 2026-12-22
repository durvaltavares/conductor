/**
 * What Spawn starts from — set on the Settings tab (Amendment 47).
 *
 * Each is one setting, parsed with a fallback, so a value from an older build, or one
 * edited by hand, never leaves Spawn unable to open: a bad value reads as the built-in
 * default. Pure, so spawn/verify.ts checks the parsing under Node.
 */

import type { Autonomy, EffortLevel } from '@conductor/shared';
import { DEFAULT_BUDGET_USD, DEFAULT_EFFORT, DEFAULT_MODE, EFFORTS, MODES, PILLS, WHEN_DONE_PILLS, defaultPills, whenDonePillId, type PillState } from './autonomy.js';
import { DEFAULT_METHOD, methodFrom, type Method } from './launch.js';
import { DEFAULT_PRESET, PRESETS } from './presets.js';
import { developmentDefault, type DevelopmentMode } from './development.js';

export const LAUNCH_KEYS = {
  preset: 'conductor.launch.preset',
  development: 'conductor.launch.development',
  isolation: 'conductor.launch.isolation',
  pills: 'conductor.launch.pills',
  budget: 'conductor.launch.budget',
  effort: 'conductor.launch.effort',
  model: 'conductor.launch.model',
  mode: 'conductor.launch.mode',
} as const;

export interface LaunchDefaults {
  preset: string;
  development: DevelopmentMode;
  /** Which git methodology a launch starts on (Amendment 115), kept in `conductor.launch.isolation`. */
  method: Method;
  pills: PillState;
  /** Dollars per agent, as the budget field holds it; '' for no cap. */
  budget: string;
  effort: EffortLevel;
  /** One exact model id for every role, or null to keep each role's preset tier. */
  model: string | null;
  /** How the agents interact with you (Amendment 65). */
  mode: Autonomy['mode'];
}

export const BUILT_IN: LaunchDefaults = {
  preset: DEFAULT_PRESET,
  development: 'parallel',
  method: DEFAULT_METHOD,
  pills: defaultPills(),
  budget: String(DEFAULT_BUDGET_USD),
  effort: DEFAULT_EFFORT,
  model: null,
  mode: DEFAULT_MODE,
};

/** The defaults, from whatever the settings hold. `read` returns a setting or null. */
export function launchDefaults(read: (key: string) => string | null): LaunchDefaults {
  const preset = read(LAUNCH_KEYS.preset);
  const isolation = read(LAUNCH_KEYS.isolation);
  const effort = read(LAUNCH_KEYS.effort);
  const budget = read(LAUNCH_KEYS.budget);
  const model = read(LAUNCH_KEYS.model);
  const mode = read(LAUNCH_KEYS.mode);
  return {
    preset: PRESETS.some((p) => p.id === preset) ? preset! : BUILT_IN.preset,
    development: developmentDefault(read(LAUNCH_KEYS.development), PRESETS.some((p) => p.id === preset) ? preset : null),
    method: methodFrom(isolation),
    pills: parsePills(read(LAUNCH_KEYS.pills)),
    budget: budget !== null && (budget === '' || (Number.isFinite(Number(budget)) && Number(budget) > 0)) ? budget : BUILT_IN.budget,
    effort: EFFORTS.some((e) => e.id === effort) ? (effort as EffortLevel) : BUILT_IN.effort,
    model: model && model.trim() ? model.trim() : null,
    mode: MODES.some((m) => m.id === mode) ? (mode as Autonomy['mode']) : BUILT_IN.mode,
  };
}

/** Only the pills that exist, only as booleans; anything missing keeps its default. */
function parsePills(raw: string | null): PillState {
  const out = defaultPills();
  if (!raw) return out;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object') {
      const r = parsed as Record<string, unknown>;
      for (const p of [...PILLS, ...WHEN_DONE_PILLS]) {
        const v = r[p.id];
        if (typeof v === 'boolean') out[p.id] = v;
      }
      // Saved before Amendment 219: "merge into main and clean up when done" is merge and clean up.
      if (r['mergeWhenDone'] === true && !WHEN_DONE_PILLS.some((p) => p.id in r)) {
        out[whenDonePillId('merge')] = true;
        out[whenDonePillId('cleanup')] = true;
      }
    }
  } catch {
    // A broken value is the default, not an error.
  }
  return out;
}

/** The settings that say `d`: a key set to what differs from built in, null to clear the rest. */
export function launchPatch(d: LaunchDefaults): Record<string, string | null> {
  const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
  return {
    [LAUNCH_KEYS.preset]: d.preset === BUILT_IN.preset ? null : d.preset,
    [LAUNCH_KEYS.development]: d.development === BUILT_IN.development && (d.preset === BUILT_IN.preset || d.preset === 'single') ? null : d.development,
    [LAUNCH_KEYS.isolation]: d.method === BUILT_IN.method ? null : d.method,
    [LAUNCH_KEYS.pills]: same(d.pills, BUILT_IN.pills) ? null : JSON.stringify(d.pills),
    [LAUNCH_KEYS.budget]: d.budget === BUILT_IN.budget ? null : d.budget,
    [LAUNCH_KEYS.effort]: d.effort === BUILT_IN.effort ? null : d.effort,
    [LAUNCH_KEYS.model]: d.model,
    [LAUNCH_KEYS.mode]: d.mode === BUILT_IN.mode ? null : d.mode,
  };
}
