import { useEffect, useId, useRef, useState } from 'react';
import {
  PERSONAS_KEY, RELEASE_PERMISSIONS, WRITE_TOOLS, normaliseAutonomy, personaFor, personasFrom, readingAgent, readingAutonomy,
  renamedPersona, type Agent, type AgentEdit, type AgentEditSnapshot, type Autonomy, type HelperSetup, type InstructionStatus,
} from '@conductor/shared';
import { api } from '../lib/feed.js';
import { errorText } from '../lib/errors.js';
import { useModels } from '../lib/models.js';
import { hrefFor } from '../lib/nav.js';
import { capabilitiesOf, offersMode, parseTokens, providerLabel, providerOf, useProviderModels, useProviders } from '../lib/providers.js';
import { useSetting } from '../lib/settings.js';
import { CODEX_MODES, DEFAULT_EFFORT, effortMovedLine, effortsFor, nearestEffort, NO_TEST_COMMAND_TITLE, WHEN_DONE_NEEDS_WORKTREE } from '../spawn/autonomy.js';
import { MODES, PILLS, WHEN_DONE_PILLS } from './composer.js';
import { GrantControls } from './GrantControls.js';
import { enableAllPatch, everyGuardrailOn, releaseRestriction, workspaceNetwork } from './guardrails.js';
import { useAgents } from '../lib/store.js';
import { AgentSetup, helperSummary, useHelperSetup } from './AgentSetup.js';
import { getHelperSetup, saveHelperSetup, setAutonomy, setModel } from './endpoints.js';
import { WORKING_SAYS } from './settingsfold.js';
import { DeployAccess } from './DeployAccess.js';
import { BUDGET_RAISES, budgetOf } from '../shell/autonomy.js';
import { agentPairWords } from '../shell/spend.js';
import { useAgentLabel } from './label.js';

type EditProps = { agent: Agent; status?: InstructionStatus; onHelpersSaved: () => void };

export function EditAgent({ agent, status, onHelpersSaved }: EditProps) {
  const [open, setOpen] = useState<'edit' | 'guardrails' | null>(null);
  useEffect(() => {
    const review = (event: Event) => {
      if ((event as CustomEvent).detail === agent.id) setOpen('guardrails');
    };
    document.addEventListener('conductor:guardrails', review);
    return () => document.removeEventListener('conductor:guardrails', review);
  }, [agent.id]);
  return <>
    <button type="button" className="ag-pill" aria-haspopup="dialog" onClick={() => setOpen('edit')}>Edit Agent</button>
    {open && <Editor agent={agent} status={status} onHelpersSaved={onHelpersSaved} guardrails={open === 'guardrails'} close={() => setOpen(null)} />}
  </>;
}

function Editor({ agent, close, status, guardrails, onHelpersSaved }: EditProps & { guardrails: boolean; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const label = useAgentLabel(agent);
  const [saved, setSaved] = useState<AgentEditSnapshot>();
  const [draft, setDraft] = useState<AgentEdit>();
  const [error, setError] = useState('');
  const [success, setSuccess] = useState(false);
  const [saving, setSaving] = useState(false);
  const [reload, setReload] = useState(0);
  const helpers = useAgents(agent.jobId).filter(a => a.parentId === agent.id);
  const future = useHelperSetup(agent, reload);
  const [helperDraft, setHelperDraft] = useState<HelperSetup>();
  const [helperModels, setHelperModels] = useState<Record<string, string>>({});
  const changedModels = helpers.filter(h => helperModels[h.id] !== undefined && helperModels[h.id]!.trim() !== h.model);
  const helperBlocked = agent.status === 'working' || agent.blockMode === 'held';
  const helperChanged = !!helperDraft && JSON.stringify(helperDraft) !== JSON.stringify(future.setup);
  const changed = draft !== saved?.values || helperChanged || changedModels.length > 0;
  const waitingForHelpers = helperChanged && (helperBlocked || !!future.unavailable || !!future.error);
  const path = '/api/agents/' + encodeURIComponent(agent.id) + '/edit';
  const provider = providerOf(agent);
  const shared = useSetting(PERSONAS_KEY);
  const personas = personasFrom(shared);
  const models = useModels();
  const other = useProviderModels(provider === 'claude' ? null : provider);
  const caps = capabilitiesOf(provider, useProviders());
  const modelList = useId();
  const mode = useRef<HTMLSelectElement>(null);
  const [tokens, setTokens] = useState<string>();
  const [delivery, setDelivery] = useState('');
  const [moved, setMoved] = useState('');
  const busy = agent.status === 'working' || agent.status === 'blocked' || agent.blockMode === 'held';

  const identityChanged = draft && saved && (['name', 'role', 'persona', 'instructions', 'skills'] as const)
    .some(key => draft[key] !== saved.values[key]);

  function readback(result: AgentEditSnapshot) {
    if (result.agentId !== agent.id || result.jobId !== agent.jobId) throw new Error('The agent or job changed. Reload this agent.');
    result = { ...result, values: { ...result.values, autonomy: normaliseAutonomy(result.values.autonomy) } };
    setTokens(undefined);
    setMoved('');
    setSaved(result);
    setDraft(result.values);
  }

  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);

  useEffect(() => {
    let active = true;
    setError('');
    setSuccess(false);
    setHelperDraft(undefined);
    setHelperModels({});
    setSaved(undefined);
    setDraft(undefined);
    void api<AgentEditSnapshot>(path).then((result) => {
      if (active) readback(result);
    }).catch((err) => { if (active) setError(errorText(err)); });
    return () => { active = false; };
  }, [path, agent.jobId, reload]);

  const loaded = !!saved;
  useEffect(() => {
    if (guardrails && loaded) dialog.current?.querySelector('#ag-edit-guardrails')?.scrollIntoView({ block: 'start' });
  }, [guardrails, loaded]);

  async function save() {
    if (!draft || !saved || saving || !changed || (busy && identityChanged) || waitingForHelpers) return;
    setSaving(true);
    setError('');
    const applied: string[] = [];
    try {
      if (helperChanged && JSON.stringify(await getHelperSetup(agent.id)) !== JSON.stringify(future.setup)) {
        throw new Error('Subagent settings changed. Reload saved settings before editing them.');
      }
      if (draft !== saved.values && busy) {
        const current = await api<AgentEditSnapshot>(path);
        if (current.revision !== saved.revision || current.jobId !== agent.jobId || current.agentId !== agent.id) {
          throw new Error('Settings changed. Reload this agent before saving.');
        }
        const patch = Object.fromEntries(Object.entries(draft.autonomy).filter(([key, val]) =>
          JSON.stringify(val) !== JSON.stringify(saved.values.autonomy[key as keyof Autonomy])));
        if (Object.keys(patch).length) {
          const result = await setAutonomy(agent.id, { autonomy: patch });
          if (result.agentId !== agent.id || result.jobId !== agent.jobId ||
              (patch.release && Object.keys(RELEASE_PERMISSIONS).some(key => {
                const permission = key as keyof typeof RELEASE_PERMISSIONS;
                return !!result.autonomy.release?.[permission] !== !!draft.autonomy.release?.[permission];
              }))) throw new Error('Could not confirm the saved permissions for this agent and job.');
          applied.push('Settings · ' + result.appliesTo);
        }
        if (draft.model !== saved.values.model) {
          const result = await setModel(agent.id, { model: draft.model });
          applied.push('Model · ' + result.appliesTo);
        }
        readback(await api<AgentEditSnapshot>(path));
      } else if (draft !== saved.values) {
        const result = await api<AgentEditSnapshot>(path, { method: 'POST', body: {
          agentId: agent.id, jobId: agent.jobId, revision: saved.revision,
          values: { ...draft, skills: draft.skills && [...new Set(draft.skills.map((s) => s.trim()).filter(Boolean))] },
        } });
        readback(result);
        applied.push('Agent settings saved for the next turn');
      }
      if (helperChanged && helperDraft) {
        const setup = await saveHelperSetup(agent.id, helperDraft.helpers ? helperDraft : { ...helperDraft, helperModel: null });
        future.setSetup(setup);
        setHelperDraft(undefined);
        onHelpersSaved();
        applied.push('Future helpers saved');
      }
      for (const helper of changedModels) {
        const result = await setModel(helper.id, { model: helperModels[helper.id]!.trim() });
        applied.push((helper.name || helper.role) + ' model · ' + result.appliesTo);
        setHelperModels(models => {
          const next = { ...models };
          delete next[helper.id];
          return next;
        });
      }
      setDelivery(applied.join('. '));
      setSuccess(true);
      dialog.current?.querySelector('form')?.scrollTo(0, 0);
    } catch (err) { setError([...applied, errorText(err)].join('. ')); }
    finally { setSaving(false); }
  }

  function form(base: AgentEditSnapshot, value: AgentEdit) {
    const codex = provider === 'codex';
    const claude = provider === 'claude';
    const a = value.autonomy;
    const selected = value.persona ? personaFor(personas, renamedPersona(value.persona)) : undefined;
    const inherited = value.persona === base.values.persona ? base.inherited :
      { instructions: selected?.systemPrompt.trim() ?? '', skills: selected?.skills ?? [] };
    const readingRole = readingAgent(value.role.trim(), value.persona, personas);
    const reader = readingRole || (codex && a.mode === 'plan');
    const locked = base.readOnly && !reader;
    const restriction = releaseRestriction(!!agent.parentId, reader || a.mode === 'plan' ||
      WRITE_TOOLS.every((t) => a.disallowedTools.includes(t)), base.exclusive);
    const levels = effortsFor(claude ? models.catalog?.models.find((m) => m.id === value.model)?.effortLevels :
      other.list?.models.find((m) => m.id === value.model)?.efforts);
    const modes = codex ? CODEX_MODES.filter(m => !busy || (a.mode === 'plan') === (m.id === 'plan')).map((m) => ({ ...m, says: m.warn ?? m.hint })) :
      MODES.filter((m) => offersMode(m.id, caps, a.mode));
    const update = (patch: Partial<AgentEdit>) => {
      const next = { ...value, ...patch };
      if (readingAgent(next.role.trim(), next.persona, personas) || (codex && next.autonomy.mode === 'plan')) {
        next.autonomy = readingAutonomy(next.autonomy, provider);
      } else {
        // Keep saved selections when ownership or tool availability changes.
        const policy = { ...next.autonomy };
        if (!workspaceNetwork(policy.mode)) delete policy.allowNetwork;
        next.autonomy = policy;
      }
      setDraft(next);
      setSuccess(false);
    };
    const change = (patch: Partial<Autonomy>) => update({ autonomy: { ...a, ...patch } });
    const before = base.values;
    const summary = (v: AgentEdit) => {
      const policy = v.autonomy;
      return [policy.mode, ...(codex ? [policy.allowGithub && 'Allow GitHub Push by Agents', policy.allowNetwork && 'Shell network'] :
        PILLS.filter((p) => p.on(policy)).map((p) => p.label)),
        ...Object.entries(RELEASE_PERMISSIONS).filter(([key]) => policy.release?.[key as keyof typeof RELEASE_PERMISSIONS]).map(([, label]) => label),
      ].filter(Boolean).join(' · ');
    };
    const done = (v: AgentEdit) => WHEN_DONE_PILLS.filter((p) => p.on(v.autonomy)).map((p) => p.label).join(', ') || 'None';
    const changes = [
      ['Name', before.name, value.name],
      ['Role', before.role, value.role],
      ['Persona', before.persona ?? 'None', value.persona ?? 'None'],
      ['Instructions', before.instructions ?? base.inherited.instructions, value.instructions ?? inherited.instructions],
      ['Skills', (before.skills ?? base.inherited.skills).join(', '), (value.skills ?? inherited.skills).join(', ')],
      ['Model', before.model, value.model],
      ...changedModels.map(h => [(h.name || h.role) + ' model', h.model, helperModels[h.id]!.trim()]),
      ['Effort', before.autonomy.effort ?? 'Model default', a.effort ?? 'Model default'],
      ['Daily budget', String(before.autonomy.budgetTokens ?? before.autonomy.budgetUsd ?? 'No limit'), String(a.budgetTokens ?? a.budgetUsd ?? 'No limit')],
      ['Guardrails', summary(before), summary(value)],
      ['Environment grant', base.environmentGrant ? 'Granted' : '', base.environmentGrant ? (reader ? 'Removed' : 'Granted') : ''],
      ['When Done', done(before), done(value)],
    ].filter(([, old, next]) => old !== next);
    const offered = {
      github: codex && caps.githubTools === true,
      network: codex && workspaceNetwork(a.mode),
      release: (claude || codex) && !restriction,
    };
    const guardPills = codex ? [] : PILLS.filter(p => !(p.id === 'bash' && a.disallowedTools.includes('Bash')));
    const pair = agentPairWords(agent, caps.costUsd);
    const spend = budgetOf({ ...agent, autonomy: a });
    const budget = caps.costUsd ? a.budgetUsd : a.budgetTokens;
    const grants = (section: 'tools' | 'release' | 'effective') => (claude || codex) && <GrantControls section={section} status={status} pill="ag-pill" busy={reader} codex={codex} mode={a.mode} focusMode={() => mode.current?.focus()}
            github={!!caps.githubTools} githubOn={!!a.allowGithub} toggleGithub={() => change({ allowGithub: !a.allowGithub })}
            networkOn={!!a.allowNetwork} toggleNetwork={() => change({ allowNetwork: !a.allowNetwork })}
            ownsFolder={base.worktree} release={a.release} restriction={restriction} toggleRelease={(key) => {
              const release = { ...a.release };
              if (release[key]) delete release[key]; else release[key] = true;
              change({ release });
            }} />;
    const pill = (p: typeof PILLS[number]) => {
      const denied = !guardPills.includes(p);
      return <button key={p.id} className={'ag-pill' + (p.on(a) ? ' is-on' : '')} type="button"
        title={denied ? 'A tool deny rule restricts this control.' : p.hint} aria-pressed={p.on(a)} disabled={denied}
        onClick={() => change(p.flip(a, !p.on(a)))}>{p.label}</button>;
    };
    return <form id="ag-edit-form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <fieldset disabled={saving}>
        <legend>General</legend>
        <div className="ag-edit-grid">
          <label>Name<input disabled={busy} value={value.name} maxLength={60} placeholder="Use role" onChange={(e) => update({ name: e.target.value })} /></label>
          <label>Role<input disabled={busy} required maxLength={60} value={value.role} list="ag-edit-roles" onChange={(e) => update({ role: e.target.value })} /></label>
          <datalist id="ag-edit-roles">{personas.map((p) => <option key={p.id} value={p.id} />)}</datalist>
          <label>Persona<select disabled={busy} value={value.persona ?? ''} onChange={(e) => update({ persona: e.target.value || null })}>
            <option value="">None</option>
            {value.persona && !personas.some((p) => p.id === value.persona) && <option value={value.persona}>{selected?.name ?? value.persona} (saved)</option>}
            {personas.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select></label>
          <label>Provider<input readOnly value={providerLabel(provider)} title="Set when this conversation starts" /></label>
          <label>Model<input required value={value.model} list={modelList} onChange={(e) => {
            const model = e.target.value;
            const list = claude ? models.catalog?.models.find(m => m.id === model)?.effortLevels :
              other.list?.models.find(m => m.id === model)?.efforts;
            const from = a.effort ?? DEFAULT_EFFORT;
            const to = caps.effort && list ? nearestEffort(from, effortsFor(list)) : from;
            setMoved(to === from ? '' : effortMovedLine(model, from, to));
            update(to === from ? { model } : { model, autonomy: { ...a, effort: to } });
          }} /></label>
          <datalist id={modelList}>{(claude ? models.catalog?.models : other.list?.models)?.map((m) => <option key={m.id} value={m.id} />)}</datalist>
        </div>
      </fieldset>
      <fieldset disabled={saving}>
        <legend>Subagents (helpers)</legend>
        {future.unavailable || future.error ? <p role="status">{future.unavailable || future.error}</p>
          : future.setup ? <AgentSetup agent={{ ...agent, model: value.model, autonomy: a }} listId={modelList}
              tiers={models.catalog?.tiers} setup={helperDraft ?? future.setup} blocked={helperBlocked}
              setSetup={next => { setHelperDraft(next); setSuccess(false); }} />
          : <p role="status">Loading subagent settings…</p>}
        {helpers.length > 0 && <>
          <h3>Existing helpers</h3>
          <p>Changing future helpers leaves these models alone. Individual model changes apply now if supported, otherwise on the helper’s next turn.</p>
          <div className="ag-edit-grid">{helpers.map(h => (
            <label key={h.id}>{h.name || h.role} model
              <input required pattern=".*\S.*" list={modelList} value={helperModels[h.id] ?? h.model}
                onChange={e => { setHelperModels({ ...helperModels, [h.id]: e.target.value }); setSuccess(false); }} />
            </label>
          ))}</div>
        </>}
      </fieldset>
      <fieldset disabled={saving}>
        <legend>Behavior</legend>
        <label>Interaction mode<select disabled={readingRole || base.readOnly} ref={mode} value={a.mode} onChange={(e) => {
          const next = e.target.value as Autonomy['mode'];
          change({ mode: next });
        }}>
          {!modes.some((m) => m.id === a.mode) && <option value={a.mode}>{a.mode} (saved)</option>}
          {modes.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
        </select></label>
        <p>{modes.find((m) => m.id === a.mode)?.says}</p>
        {busy && <p>{codex ? 'Provider changes apply next turn.' : WORKING_SAYS}</p>}
        <div className="ag-edit-grid">
          <label>Thinking effort<select value={a.effort ?? ''} disabled={!caps.effort}
            onChange={(e) => change({ effort: (e.target.value || (busy ? DEFAULT_EFFORT : undefined)) as Autonomy['effort'] })}>
            <option value="">Model default</option>
            {a.effort && !levels.some((l) => l.id === a.effort) && <option value={a.effort}>{a.effort} (unavailable)</option>}
            {levels.map((l) => <option key={l.id} value={l.id}>{l.label}</option>)}
          </select>{!caps.effort && 'Unavailable on this engine.'}</label>
          <label>Daily budget ({caps.costUsd ? 'USD' : 'tokens'})
            {caps.costUsd ? <input type="number" placeholder="No limit" min="0.01" step="any" value={budget ?? ''}
              onChange={e => change({ budgetUsd: e.target.value === '' ? null : e.target.valueAsNumber })} /> :
              <input placeholder="No limit" value={tokens ?? budget ?? ''} onChange={e => {
                setTokens(e.target.value);
                const parsed = parseTokens(e.target.value);
                e.target.setCustomValidity('why' in parsed ? parsed.why : '');
                if ('cap' in parsed) change({ budgetTokens: parsed.cap });
              }} />}
          </label>
        </div>
        {spend?.state === 'over' && <p role="status">The budget is below what this agent has already spent today. It keeps working.</p>}
        {moved && <p role="status">{moved}</p>}
        <div className="ag-crow">
          {spend && <meter min={0} max={spend.cap} value={Math.min(spend.spent, spend.cap)} aria-label="Daily budget used" />}
          <span className="ag-budget-spent" data-tone={spend?.tone}>{pair.today}</span>
          <span className="ag-budget-total">· {pair.total}</span>
          {caps.costUsd && a.budgetUsd !== null && BUDGET_RAISES.map(n =>
            <button type="button" className="ag-pill" key={n} onClick={() => change({ budgetUsd: (a.budgetUsd ?? 0) + n })}>+${n}</button>)}
        </div>
      </fieldset>
      <fieldset id="ag-edit-guardrails" disabled={saving || readingRole || base.readOnly}>
        <legend>GUARDRAILS</legend>
        {(readingRole || base.readOnly) && <p>Guardrails are locked for this read-only agent.</p>}
        <div className="ag-crow">
          <button className="ag-pill ag-allon" type="button" disabled={reader || everyGuardrailOn(a, guardPills, offered)}
            title="Enable standard controls. Production deployment, project-wide access, mode and When Done stay unchanged."
            onClick={() => change(enableAllPatch(a, guardPills, offered))}>✓ enable all</button>
          {!codex && PILLS.filter(p => p.id !== 'push').map(pill)}
          {grants('tools')}
        </div>
      </fieldset>
      <fieldset disabled={saving || reader || locked}>
        <legend>Release Permissions</legend>
        <div className="ag-crow">
          {!codex && PILLS.filter(p => p.id === 'push').map(pill)}
          {grants('release')}
        </div>
        {!claude && !codex && <p>Agent release commands require Claude or Codex.</p>}
      </fieldset>
      <fieldset disabled={saving || reader || locked}>
        <legend>When Done</legend>
        <p>Automatic job steps are separate from agent permissions. Steps set by other agents still apply.</p>
        <div className="ag-crow">{WHEN_DONE_PILLS.map((p) => <button type="button" key={p.id}
          title={!base.worktree ? WHEN_DONE_NEEDS_WORKTREE : p.step === 'test' && !base.test ? NO_TEST_COMMAND_TITLE : p.hint}
          className={'ag-pill' + (p.on(a) ? ' is-on' : '')} aria-pressed={p.on(a)}
          disabled={!p.on(a) && (!base.worktree || (p.step === 'test' && !base.test))}
          onClick={() => change(p.flip(a, !p.on(a)))}>{p.label}</button>)}</div>
        {!base.worktree ? <p>{WHEN_DONE_NEEDS_WORKTREE}</p> : !base.test && <p>{NO_TEST_COMMAND_TITLE}</p>}
      </fieldset>
      <fieldset disabled={saving || busy}>
        <legend>Instructions and skills</legend>
        <p>Overrides apply to this agent only. <a href={hrefFor('settings', { section: 'personas', persona: selected?.id ?? '' })} target="_blank" rel="noreferrer">Edit shared personas ↗</a> changes every agent that inherits them.</p>
        <label>Instructions {value.instructions === null ? '· inherited' : '· this agent only'}
          <textarea rows={5} maxLength={20000} value={value.instructions ?? inherited.instructions} onChange={(e) => update({ instructions: e.target.value })} />
        </label>
        {value.instructions !== null && <button type="button" className="ag-pill" onClick={() => update({ instructions: null })}>Use inherited instructions</button>}
        <label>Skills · one per line<textarea rows={2} disabled={!claude} value={(value.skills ?? inherited.skills).join('\n')}
          onChange={(e) => update({ skills: e.target.value.split('\n') })} /></label>
        {!claude ? <p>Only Claude can preload skills.</p> : value.skills !== null &&
          <button type="button" className="ag-pill" onClick={() => update({ skills: null })}>Use inherited skills</button>}
      </fieldset>
      <fieldset>
        <legend>Effective Permissions</legend>
        {grants('effective')}
        {(claude || codex) && <DeployAccess key={base.revision} agent={agent} />}
      </fieldset>
      {changed && <section className="ag-edit-review" id="ag-edit-review"><h3>Review changes</h3>
        {!changes.length && !helperChanged && <p>Effective settings are unchanged.</p>}
        {helperChanged && helperDraft && <div><b>Future helpers</b>
          <div>{helperSummary(helperDraft, value.model)}</div>
          {helperDraft.helperRoles.map(r => <div key={r.id}>{r.id} · {r.model} {r.brief}</div>)}
        </div>}
        {changes.map(([field, old, next]) => <div key={field}><b>{field}</b><div>{old || 'None'}</div><div>→ {next || 'None'}</div></div>)}
      </section>}
    </form>;
  }
  const pinned = draft && (readingAgent(draft.role.trim(), draft.persona, personas) || (provider === 'codex' && draft.autonomy.mode === 'plan'));
  return <dialog className="ag-edit" ref={dialog} aria-labelledby="ag-edit-title" onCancel={(e) => { e.preventDefault(); if (!saving) close(); }}>
    <header><h2 id="ag-edit-title">Edit Agent</h2><span>{label} · {provider} · {agent.jobId}</span></header>
    {saved && draft ? form(saved, draft) : !error && <p>Loading settings…</p>}
    <footer>
      {busy && <p>Save permissions here during work. Identity and instruction changes wait until the turn ends.</p>}
      {pinned && <p>Read-only. Saving removes incompatible grants{saved?.environmentGrant ? ', including the environment grant,' : ''} and automatic steps. Writing requires a new agent.</p>}
      {saved?.readOnly && !pinned && <p role="alert">Launch a new agent to enable writing.</p>}
      {error && <p role="alert">{error} <button className="ag-pill" type="button" onClick={() => setReload(reload + 1)}>Reload saved settings</button></p>}
      <div>{success ? <span role="status">Saved for {saved?.values.name || saved?.values.role}. {delivery}</span> : <span>Release permissions apply on save. Provider tools refresh next turn.</span>}
        {draft && saved && changed && <button className="ag-pill" type="button"
          onClick={() => dialog.current?.querySelector('#ag-edit-review')?.scrollIntoView()}>Review changes</button>}
        <button className="ag-pill" type="button" disabled={saving} onClick={close}>{success ? 'Close' : 'Cancel'}</button>
        <button type="submit" form="ag-edit-form" className="ag-pill is-on" disabled={(busy && identityChanged) || saving || !saved || (saved.readOnly && !pinned) || !changed || waitingForHelpers}>
          {saving ? 'Saving…' : 'Save changes'}</button>
      </div>
    </footer>
  </dialog>;
}
