import { useEffect, useId, useState } from 'react';
import {
  HELPERS_MAX, PERSONAS_KEY, PIPELINE_HELPERS_MAX, PIPELINE_ROLES_MAX, personasFrom,
  type Agent, type HelperRole, type HelperSetup, type ModelCatalog,
} from '@conductor/shared';
import { errorText } from '../lib/errors.js';
import { useModels } from '../lib/models.js';
import { capabilitiesOf, providerOf, useProviderModels, useProviders } from '../lib/providers.js';
import { useSetting } from '../lib/settings.js';
import { useAgents } from '../lib/store.js';
import { defaultPills } from '../spawn/autonomy.js';
import { autonomyOn } from '../spawn/engine.js';
import { CODEX_PIPELINE_WORKER, tierOf } from '../spawn/orchestrated.js';
import { helperRolesFor, readsOnly } from '../spawn/presets.js';
import { getHelperSetup, saveHelperSetup, setModel, useCommand } from './endpoints.js';

export function AgentSetup({ agent }: { agent: Agent }) {
  const provider = providerOf(agent);
  const caps = capabilitiesOf(provider, useProviders());
  const catalog = useModels();
  const other = useProviderModels(provider === 'claude' ? null : provider);
  const listId = useId();
  const agents = useAgents(agent.jobId);
  const helpers = agents.filter((a) => a.parentId === agent.id);
  const canConfigureHelpers = !agent.parentId && caps.helperTools && agent.status !== 'stopped';

  return (
    <div className="ag-setup">
      <datalist id={listId}>
        {(provider === 'claude' ? catalog.catalog?.models : other.list?.models)?.map((m) => (
          <option key={m.id} value={m.id} />
        ))}
      </datalist>
      <AgentModel agent={agent} listId={listId} label={agent.parentId ? 'Helper model' : 'Agent model'} />
      {canConfigureHelpers && <HelperSetupEditor agent={agent} listId={listId} tiers={catalog.catalog?.tiers} />}
      {helpers.length > 0 && (
        <section className="ag-setup-section">
          <h3>Existing helpers</h3>
          {helpers.map((helper) => (
            <AgentModel key={helper.id} agent={helper} listId={listId} label={`${helper.name || helper.role} model`} />
          ))}
        </section>
      )}
    </div>
  );
}

function AgentModel({ agent, listId, label }: { agent: Agent; listId: string; label: string }) {
  const [model, setDraft] = useState(agent.model);
  const cmd = useCommand();
  useEffect(() => setDraft(agent.model), [agent.model]);
  return (
    <form className="ag-setup-row" onSubmit={(e) => {
      e.preventDefault();
      if (model.trim() && model.trim() !== agent.model) {
        void cmd.run('Changing the model', () => setModel(agent.id, { model: model.trim() }),
          (result: Awaited<ReturnType<typeof setModel>>) => result.appliesTo === 'now' ? 'Model changed for this turn.' : 'Model saved for the next turn.');
      }
    }}>
      <label>{label} <input list={listId} value={model} disabled={cmd.busy} onChange={(e) => setDraft(e.target.value)} /></label>
      <button type="submit" className="ag-pill" disabled={cmd.busy || !model.trim() || model.trim() === agent.model}>Save model</button>
      {cmd.notice && <span role="status">{cmd.notice.text}</span>}
    </form>
  );
}

function HelperSetupEditor({ agent, listId, tiers }: { agent: Agent; listId: string; tiers?: ModelCatalog['tiers'] }) {
  const [setup, setSetup] = useState<HelperSetup | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cmd = useCommand();
  const provider = providerOf(agent);
  const caps = capabilitiesOf(provider, useProviders());
  const personas = personasFrom(useSetting(PERSONAS_KEY));
  const max = setup?.helperRoles.length ? PIPELINE_HELPERS_MAX : HELPERS_MAX;

  useEffect(() => {
    let current = true;
    getHelperSetup(agent.id).then((value) => {
      if (current) setSetup(value);
    }, (err: unknown) => {
      if (current) setError(errorText(err));
    });
    return () => { current = false; };
  }, [agent.id]);

  if (!setup) return <p role="status">{error ?? 'Loading helper setup…'}</p>;
  const ready = agent.status !== 'working' && agent.blockMode !== 'held';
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
    setSetup({ ...setup, helpers: Math.max(1, setup.helpers), helperModel: null, helperRoles: [...roles, role] });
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
    <section className="ag-setup-section">
      <h3>Future helpers</h3>
      <p>These settings apply to future helpers. Edit individual models for existing helpers below.</p>
      {!ready && <p>Pause the agent or let its current turn finish before saving.</p>}
      <div className="ag-setup-row">
        <label>Helper limit <input type="number" min={roles.length ? 1 : 0} max={max} value={setup.helpers}
          onChange={(e) => setSetup({ ...setup, helpers: Number(e.target.value), helperModel: e.target.valueAsNumber > 0 ? setup.helperModel : null })} /></label>
        {!roles.length && setup.helpers > 0 && (
          <label>Default helper model <input list={listId} value={setup.helperModel ?? ''} placeholder={agent.model}
            onChange={(e) => setSetup({ ...setup, helperModel: e.target.value || null })} /></label>
        )}
      </div>
      {roles.map((role, index) => (
        <div key={role.id} className="ag-setup-section">
          <div className="ag-setup-row">
            <label>{role.id} model <input list={listId} value={role.model}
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
        <button type="button" className="ag-pill" disabled={cmd.busy || !ready || !Number.isInteger(setup.helpers) ||
            setup.helpers < (roles.length ? 1 : 0) || setup.helpers > max || roles.some((r) => !r.model.trim())}
          onClick={() => void cmd.run('Saving helper setup', async () => {
            setSetup(await saveHelperSetup(agent.id, setup));
          }, 'Helper setup saved.')}>
          Save helper setup
        </button>
        {cmd.notice && <span role="status">{cmd.notice.text}</span>}
      </div>
    </section>
  );
}
