import { useEffect, useState } from 'react';
import {
  HELPERS_MAX, PERSONAS_KEY, PIPELINE_HELPERS_MAX, PIPELINE_ROLES_MAX, personasFrom,
  type Agent, type HelperRole, type HelperSetup, type ModelCatalog,
} from '@conductor/shared';
import { errorText } from '../lib/errors.js';
import { shortModel } from '../lib/models.js';
import { capabilitiesOf, providerOf, useProviders } from '../lib/providers.js';
import { useSetting } from '../lib/settings.js';
import { defaultPills } from '../spawn/autonomy.js';
import { autonomyOn } from '../spawn/engine.js';
import { CODEX_PIPELINE_LEAD, CODEX_PIPELINE_WORKER, tierOf } from '../spawn/orchestrated.js';
import { helperRolesFor, readsOnly } from '../spawn/presets.js';
import { getHelperSetup } from './endpoints.js';

export function helperSummary(setup: HelperSetup, agentModel: string) {
  if (!setup.helpers) return 'Subagents disabled';
  const limit = `Subagents enabled · up to ${setup.helpers}`;
  const model = setup.helperRoles[0]?.model ?? setup.helperModel ?? agentModel;
  if (setup.helperRoles.some(role => role.model !== model)) return limit + ' · mixed models';
  const label = model === CODEX_PIPELINE_WORKER ? 'Sol'
    : model === CODEX_PIPELINE_LEAD ? 'Astra' : shortModel(model);
  return limit + ' × ' + label;
}

export function useHelperSetup(agent: Agent, reload: number) {
  const caps = capabilitiesOf(agent, useProviders());
  const unavailable = agent.parentId ? 'Subagents cannot start their own helpers.'
    : !caps.helperTools ? 'This provider does not support subagents.'
    : agent.status === 'stopped' ? 'Stopped agents cannot start subagents.' : '';
  const [setup, setSetup] = useState<HelperSetup>();
  const [error, setError] = useState('');
  useEffect(() => {
    if (unavailable) return;
    let current = true;
    setError('');
    getHelperSetup(agent.id).then(value => {
      if (current) setSetup(value);
    }, err => {
      if (current) setError(errorText(err));
    });
    return () => { current = false; };
  }, [agent.id, unavailable, reload]);
  return { setup, setSetup, unavailable, error };
}

export function SubagentStatus({ agent, reload }: { agent: Agent; reload: number }) {
  const { setup, unavailable, error } = useHelperSetup(agent, reload);
  const text = unavailable ? 'Subagents unavailable' : error ? 'Subagent settings unavailable'
    : setup ? helperSummary(setup, agent.model) : 'Loading subagents…';
  const detail = setup?.helperRoles.map(role => role.id + ' · ' + role.model).join('\n');
  return <span className="ag-subagent-status" title={unavailable || error || detail ||
    (setup?.helpers ? setup.helperModel ?? agent.model : text)}>{text}</span>;
}

export function AgentSetup({ agent, listId, tiers, setup, setSetup, blocked }: {
  agent: Agent; listId: string; tiers?: ModelCatalog['tiers']; setup: HelperSetup;
  setSetup: (setup: HelperSetup) => void; blocked: boolean;
}) {
  const provider = providerOf(agent);
  const caps = capabilitiesOf(provider, useProviders());
  const personas = personasFrom(useSetting(PERSONAS_KEY));
  const max = setup.helperRoles.length ? PIPELINE_HELPERS_MAX : HELPERS_MAX;
  const roles = setup.helperRoles;
  const addable = personas.filter((p) => p.id.length <= 31 && !roles.some((r) => r.id === p.id));
  const addRole = (id: string) => {
    const persona = personas.find((p) => p.id === id);
    if (!persona || roles.length >= PIPELINE_ROLES_MAX) return;
    const tier = tierOf(persona);
    const tierModel = provider === 'claude' ? tiers?.[tier] : undefined;
    const model = tierModel ?? (provider === 'codex' ? CODEX_PIPELINE_WORKER : agent.model);
    const role = helperRolesFor([{ id, tier, model }], defaultPills(), agent.autonomy.budgetUsd,
      agent.autonomy.effort, tierModel ? tiers! : {}, agent.autonomy.mode, personas)[0]!;
    const reads = readsOnly({ role: id, model: tier, brief: '', does: '' }, personas);
    // A new writing role inherits the lead's settings. Reading roles use the same restrictions as Spawn.
    role.autonomy = reads ? autonomyOn(role.autonomy, {
      provider, caps, model, budgetTokens: agent.autonomy.budgetTokens ?? null,
    }) : agent.autonomy;
    if (!tierModel) delete role.tier;
    setSetup({ ...setup, helpers: Math.max(1, setup.helpers || 0), helperModel: null, helperRoles: [...roles, role] });
  };
  const moveRole = (index: number, next: number) => {
    const helperRoles = [...roles];
    [helperRoles[index], helperRoles[next]] = [helperRoles[next]!, helperRoles[index]!];
    setSetup({ ...setup, helperRoles });
  };
  const changeRole = (id: string, patch: Partial<HelperRole>) =>
    setSetup({ ...setup, helperRoles: roles.map((r) => r.id === id ? { ...r, ...patch } : r) });
  const removeRole = (id: string) => {
    const helperRoles = roles.filter((r) => r.id !== id);
    setSetup({ ...setup, helperRoles, helpers: helperRoles.length ? setup.helpers : 0 });
  };

  return (
    <fieldset disabled={blocked}>
      <legend>Future helpers</legend>
      <p>Set the limit to 0 to disable subagents. A positive limit allows up to that many helpers.</p>
      {!roles.length && setup.helpers > 0 && <p>Leave the default model blank to use the agent’s model.</p>}
      {blocked && <p>Pause the agent or let this turn finish to change future helpers.</p>}
      {roles.length > 0 && <p>Each role has its own model. Remove all roles to disable subagents or use a default model.</p>}
      <div className="ag-setup-row">
        <label>Helper limit <input type="number" required min={roles.length ? 1 : 0} max={max} value={Number.isNaN(setup.helpers) ? '' : setup.helpers}
          onChange={(e) => setSetup({ ...setup, helpers: e.target.valueAsNumber })} /></label>
        {!roles.length && setup.helpers > 0 && (
          <label>Default helper model <input list={listId} value={setup.helperModel ?? ''} placeholder={agent.model}
            onChange={(e) => setSetup({ ...setup, helperModel: e.target.value || null })} /></label>
        )}
      </div>
      {roles.map((role, index) => (
        <div key={role.id} className="ag-setup-section">
          <div className="ag-setup-row">
            <label>{role.id} model <input required pattern=".*\S.*" list={listId} value={role.model}
              onChange={(e) => changeRole(role.id, { model: e.target.value, tier: undefined, tiers: undefined })} /></label>
            <button type="button" className="ag-pill" aria-label={`Move ${role.id} up`} disabled={index === 0} onClick={() => moveRole(index, index - 1)}>↑</button>
            <button type="button" className="ag-pill" aria-label={`Move ${role.id} down`} disabled={index === roles.length - 1} onClick={() => moveRole(index, index + 1)}>↓</button>
            <button type="button" className="ag-pill" aria-label={`Remove ${role.id}`} onClick={() => removeRole(role.id)}>Remove</button>
          </div>
          <label className="ag-setup-brief">Helper brief <textarea rows={2} value={role.brief ?? ''}
            onChange={(e) => changeRole(role.id, { brief: e.target.value })} /></label>
        </div>
      ))}
      <div className="ag-setup-row">
        <select className="ui-select" aria-label="Add a helper role" value="" disabled={!addable.length || roles.length >= PIPELINE_ROLES_MAX}
          onChange={(e) => addRole(e.target.value)}>
          <option value="">Add a helper role…</option>
          {addable.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        {roles.length >= PIPELINE_ROLES_MAX ? <span>All {PIPELINE_ROLES_MAX} role slots are in use.</span>
          : !addable.length && <span>No more roles are available.</span>}
      </div>
    </fieldset>
  );
}
