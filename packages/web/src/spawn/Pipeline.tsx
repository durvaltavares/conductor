/**
 * The roles an orchestrated stack may start, listed under the orchestrator's row in Spawn's
 * plan (Amendment 128), editable like the other plan rows: each with the model tier it runs on,
 * a role removed, another added. It is what the daemon will let the orchestrator start, and
 * nothing else.
 *
 * With no role left the stack is one agent and says so: no orchestrator, no helpers. The rules
 * are `orchestrated.ts`'s, pure, and checked by spawn/verify.ts.
 */

import type { Autonomy, ModelCatalog, ModelTier, ProviderModelList } from '@conductor/shared';
import { PIPELINE_ROLES_MAX } from '@conductor/shared';
import { Fragment } from 'react';
import type { PillState } from './autonomy.js';
import { personaFor, type Persona } from './personas.js';
import { isReadOnlyRole, rowOverrides } from './presets.js';
import {
  CODEX_PIPELINE_WORKER,
  helperChoices,
  moveListedRole,
  offeredRoles,
  orchestrates,
  sendBackWords,
  exactOf,
  withModel,
  withRole,
  withTier,
  withoutRole,
  type ListedRole,
} from './orchestrated.js';

const TIERS: readonly ModelTier[] = ['opus', 'sonnet', 'haiku'];

export function Pipeline({
  listed,
  personas,
  pills,
  mode,
  tiers,
  claude,
  model,
  claudeCatalog,
  codexCatalog,
  onChange,
  helpers,
  onHelpers,
  stacks,
  fixedRoles = false,
}: {
  listed: readonly ListedRole[];
  personas: readonly Persona[];
  /** The launch's pills and mode, so a role pinned read-only says what that changes (Amendment 147). */
  pills: PillState;
  mode: Autonomy['mode'];
  /** What each tier means now (GET /api/models); only Claude has tiers. */
  tiers: ModelCatalog['tiers'];
  claude: boolean;
  /** The one model every role runs on, off Claude. */
  model: string;
  fixedRoles?: boolean;
  claudeCatalog?: ModelCatalog['models'] | undefined;
  codexCatalog?: ProviderModelList['models'];
  onChange: (next: ListedRole[]) => void;
  /** The helpers it may start in all, as this launch sends them (`helpersInAll`), and the place to choose (Amendment 151). */
  helpers: number;
  onHelpers: (n: number) => void;
  /**
   * How many stacks this launch starts from one plan (Amendment 181), the most there may be
   * (`conductor.launch.stacks`), and what the control says under it. Absent, no control.
   */
  stacks?: { n: number; max: number; onChange: (n: number) => void; notes: readonly string[] };
}) {
  const offered = offeredRoles(listed, personas);
  return (
    <div className="sp-pipe" aria-label="Roles the orchestrator may start">
      {orchestrates(listed) ? (
        <>
          <div className="sp-pipe-head">
            may start up to{' '}
            {/*
             * Helpers in all (Amendment 151), styled as the "+ up to N helpers" picker: each role
             * once and sent back twice unless you choose more, for a plan of many lanes.
             */}
            <select
              className="ui-select sp-helpers sp-pipe-helpers"
              value={helpers}
              aria-label="Helpers in all"
              title="Helpers in all: how many agents the orchestrator may start, every lane and send-back counted. Each takes a slot and its own budget."
              onChange={(e) => onHelpers(Number(e.target.value))}
            >
              {[...new Set([...helperChoices(listed), helpers])]
                .sort((a, b) => a - b)
                .map((n) => (
                  <option key={n} value={n}>
                    {n} helper{n === 1 ? '' : 's'} in all
                  </option>
                ))}
            </select>
            , as these roles and no others
            {stacks && stacks.max > 1 && (
              <span className="sp-stacks" role="group" aria-label="Stacks">
                {' · stacks '}
                {Array.from({ length: stacks.max }, (_, i) => i + 1).map((k) => (
                  <button
                    key={k}
                    type="button"
                    className="sp-pill is-tight sp-stack"
                    aria-pressed={k === stacks.n}
                    title={
                      k === 1
                        ? 'One stack: this launch, as always.'
                        : `${k} stacks from this one plan, each its own job, worktree and branch, told its number by {track} in the prompt.`
                    }
                    onClick={() => stacks.onChange(k)}
                  >
                    {k}
                  </button>
                ))}
              </span>
            )}
          </div>
          {stacks?.notes.map((note) => (
            <div className="sp-pipe-note" key={note}>
              {note}
            </div>
          ))}
          {listed.map((l, i) => {
            const persona = personaFor(personas, l.id);
            const reads = isReadOnlyRole(l.id) || persona?.tools.write === false;
            // As `helperRolesFor` builds the role: its persona is the one of its id.
            const note = rowOverrides({ role: l.id, model: l.tier, does: '', brief: '' }, pills, mode, personas);
            // The exact id it runs on, its own or its persona's: offered over the tiers (Amendment 155).
            const exact = l.model ?? exactOf(persona);
            return (
              <Fragment key={l.id}>
                <div className="sp-pipe-row">
                  <i className="sp-pipe-dot" />
                  <span className="sp-pipe-role" title={persona?.description || undefined}>
                    {l.id}
                  </span>
                  {reads && <span className="sp-ro">read-only</span>}
                  <span className="sp-pipe-does">{persona?.description ?? ''}</span>
                  {claude ? (
                    <select
                      className="ui-select sp-pipe-tier"
                      value={l.model ?? l.tier}
                      aria-label={`Model tier for ${l.id}`}
                      title={
                        l.model
                          ? `${l.model}: the exact model its persona names`
                          : tiers[l.tier]
                            ? `${l.tier}: ${tiers[l.tier]}`
                            : `${l.tier}: no such model is served right now`
                      }
                      onChange={(e) =>
                        onChange(
                          TIERS.some((t) => t === e.target.value)
                            ? withTier(listed, l.id, e.target.value as ModelTier)
                            : withModel(listed, l.id, e.target.value),
                        )
                      }
                    >
                      {exact && !claudeCatalog?.some(({ id }) => id === exact) && <option value={exact}>{exact}</option>}
                      {claudeCatalog?.map(({ id }) => <option key={id} value={id}>{id}</option>)}
                      {TIERS.map((t) => (
                        <option key={t} value={t}>
                          {t}
                          {tiers[t] ? ` · ${tiers[t]}` : ' · not served'}
                        </option>
                      ))}
                    </select>
                  ) : codexCatalog ? (
                    <select
                      className="ui-select sp-pipe-tier"
                      value={l.codexModel ?? ''}
                      aria-label={`Model for helper ${l.id}`}
                      onChange={(e) => onChange(listed.map((role) => role.id === l.id ? { ...role, codexModel: e.target.value || undefined } : role))}
                    >
                      <option value="">Default · {CODEX_PIPELINE_WORKER}</option>
                      {l.codexModel && !codexCatalog.some((m) => m.id === l.codexModel) && (
                        <option value={l.codexModel}>{l.codexModel} · not listed</option>
                      )}
                      {codexCatalog.map((m) => <option key={m.id} value={m.id}>{m.id}</option>)}
                    </select>
                  ) : (
                    <span className="sp-pipe-model">{model || 'pick a model above'}</span>
                  )}
                  {!fixedRoles && <>
                  <span>
                    <button type="button" className="sp-ghost" aria-label={`Move ${l.id} up`} disabled={i === 0} onClick={() => onChange(moveListedRole(listed, i, i - 1))}>↑</button>
                    <button type="button" className="sp-ghost" aria-label={`Move ${l.id} down`} disabled={i === listed.length - 1} onClick={() => onChange(moveListedRole(listed, i, i + 1))}>↓</button>
                  </span>
                  <button
                    type="button"
                    className="sp-ghost sp-pipe-x"
                    aria-label={`Remove ${l.id} from the roles it may start`}
                    title={`It will not be able to start ${l.id}`}
                    onClick={() => onChange(withoutRole(listed, l.id))}
                  >
                    ×
                  </button>
                  </>}
                </div>
                {note && <div className="sp-rownote sp-pipe-rownote">{note}</div>}
              </Fragment>
            );
          })}
          <div className="sp-pipe-note">{sendBackWords()}</div>
        </>
      ) : (
        <div className="sp-pipe-note">No helper roles selected.</div>
      )}
      {!fixedRoles && offered.length > 0 && listed.length < PIPELINE_ROLES_MAX && (
        <select
          className="ui-select sp-pipe-add"
          value=""
          aria-label="Add a role it may start"
          onChange={(e) => e.target.value && onChange(withRole(listed, e.target.value, personas))}
        >
          <option value="">+ add a role…</option>
          {offered.map((p) => (
            <option key={p.id} value={p.id}>
              {p.id}
            </option>
          ))}
        </select>
      )}
    </div>
  );
}
