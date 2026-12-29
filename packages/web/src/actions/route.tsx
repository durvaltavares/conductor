/**
 * Actions (Amendment 224): a project's named groups of things to do, and the agent each is given to.
 *
 *   order 25 · hotkey 3: between Project and Agent on the top bar (Amendment 225). Registered by main.tsx's `./＊/route.tsx` glob, like every screen.
 *
 * The projects ticked in the header, or All (Action #4), each with its groups by name under its name and
 * colour bar. `#actions?projectId=…&groupId=…&itemId=…`, the navigator's link, shows that project too
 * (alone, unless it was shown already) and opens the group, else the first shown. A new group goes to the
 * project chosen beside its name: the only one shown, until you choose another.
 *
 * Left, the groups by name, each with its status and how many are closed. Right, the group: rename,
 * give it to an agent or take it back, Hold, delete; then its items in the order an agent works them,
 * dragged to change it. An item is edited only while New or Assigned; agents make it Active and
 * Closed; you can hold it, give it alone to an agent, delete it, and reopen a closed one.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import type { ActionDependencies, ActionGroup, ActionItem, Agent, Project, ProjectColor } from '@conductor/shared';
import { ACTION_DESCRIPTION_MAX, ACTION_NAME_MAX, actionAgentIdle, actionDeleteRefusal, actionGroupDeleteRefusal, actionMoveRefusal } from '@conductor/shared';
import type { ScreenDef } from '../lib/screens.js';
import { useAgents, useJobs, useProjects } from '../lib/store.js';
import { useRoute } from '../shell/Navigator.js';
import { openActionGroups, openActions, openProject } from '../shell/nav.js';
import { liveScope, useScope } from '../shell/scope.js';
import { ACTIONS_ALL_KEY, allOn, useNavOrderedProjects } from '../shell/navorder.js';
import { useSetting, writeSetting } from '../lib/settings.js';
import { ACTIONS_GROUPS, usePanel } from '../shell/panels.js';
import { Splitter } from '../shell/Splitter.js';
import { projClass, projectColors } from '../lib/projectColor.js';
import { useCommand, type CommandHandle } from '../agent/endpoints.js';
import {
  GROUP_STATUS,
  ITEM_STATUS,
  filterItems,
  keepPicked,
  statusWords,
  type StatusPick,
  PRIORITIES,
  addTarget,
  agentLabelMap,
  agentName,
  ACTIONS_SORT_KEY,
  ACTIONS_PROJECTS_KEY,
  groupFilterKey,
  groupOverview,
  pickedGroups,
  pickSetting,
  type ProjectPick,
  pickEmptyWords,
  pickLabel,
  pickedProjects,
  projectPick,
  ITEM_SORTS,
  itemSort,
  sortItems,
  type ItemSort,
  blockedWhy,
  stalledItem,
  groupBlocked,
  assignable,
  canEdit,
  dropOrder,
  groupsOf,
  holdMove,
  progress,
  toldWords,
} from './actions.js';
import {
  addGroup,
  addItem,
  assign,
  deleteGroup,
  deleteItem,
  deleteItems,
  moveItem,
  orderItems,
  patchGroup,
  patchItem,
  reopenItem,
  startItem,
  unassign,
} from './endpoints.js';
import { GroupFilter, ProjectFilter } from './projectfilter.js';
import { StatusFilter } from './statusfilter.js';
import './actions.css';

function Notice({ cmd }: { cmd: CommandHandle }) {
  return cmd.notice ? <div className={`ac-note t-${cmd.notice.tone}`}>{cmd.notice.text}</div> : null;
}

/** A delete that asks once: the button, then "delete? yes · no" in its place. */
function DeleteButton({ what, busy, onDelete, label = 'delete', refusal }: { what: string; busy: boolean; onDelete: () => void; label?: string; refusal?: string | null }) {
  const [asking, setAsking] = useState(false);
  useEffect(() => {
    if (refusal) setAsking(false);
  }, [refusal]);
  if (!asking || refusal) {
    return (
      <>
        <button type="button" className="ac-btn ac-del" disabled={busy || Boolean(refusal)} title={refusal ?? `Delete ${what}`} onClick={() => setAsking(true)}>
          {label}
        </button>
        {refusal && <span className="ac-quiet ac-delete-reason">{refusal}</span>}
      </>
    );
  }
  return (
    <span className="ac-confirm">
      delete {what}?
      <button type="button" className="ac-btn ac-del" disabled={busy} onClick={() => { setAsking(false); onDelete(); }}>
        yes
      </button>
      <button type="button" className="ac-btn" onClick={() => setAsking(false)}>
        no
      </button>
    </span>
  );
}

/** "give to…": the project's agents. Choosing one gives it; the notice says whether the agent was told. */
function AssignPick({
  agents,
  cmd,
  label,
  give,
  labels,
  placeholder = 'give to…',
}: {
  agents: Agent[];
  cmd: CommandHandle;
  label: string;
  give: (agentId: string) => ReturnType<typeof assign>;
  placeholder?: string;
  /** Each agent as the navigator names it (`agentLabelMap`): `developer 2`, or the name you gave it. */
  labels: ReadonlyMap<string, string>;
}) {
  return (
    <select
      className="ac-pick"
      aria-label={label}
      title={label}
      value=""
      disabled={cmd.busy || agents.length === 0}
      onChange={(e) => {
        const id = e.target.value;
        if (id) void cmd.run('Giving it to the agent', () => give(id), (r: Awaited<ReturnType<typeof assign>>) => toldWords(r.told, r.detail));
      }}
    >
      <option value="">{agents.length === 0 ? 'no agents to give it to' : placeholder}</option>
      {agents.map((a) => (
        <option key={a.id} value={a.id}>
          {labels.get(a.id) ?? a.name ?? a.role} ({a.status})
        </option>
      ))}
    </select>
  );
}

type ItemDraft = { name: string; description: string; priority: number; dependencies?: ActionDependencies };

function ItemForm({
  start,
  busy,
  saveLabel,
  onSave,
  onCancel,
}: {
  start: ItemDraft;
  busy: boolean;
  saveLabel: string;
  onSave: (item: ItemDraft) => Promise<boolean>;
  onCancel?: () => void;
}) {
  const [draft, setDraft] = useState(start);
  const [waits, setWaits] = useState(start.dependencies === 'group' ? 'group' : (start.dependencies ?? []).join(', '));
  const valid = waits === 'group' || !waits.trim() || /^#?\d+(?:[ ,]+#?\d+)*$/.test(waits.trim());
  const save = async () => {
    if (!valid || !draft.name.trim()) return;
    const dependencies = waits === 'group' ? waits : (waits.match(/\d+/g) ?? []).map(Number);
    if (await onSave({ ...draft, name: draft.name.trim(), description: draft.description.trim(), dependencies })) {
      if (!onCancel) {
        setDraft(start);
        setWaits('');
      }
    }
  };
  const dependencyFields = (
    <>
      <input
        className="ac-input"
        aria-label="Waits for Actions"
        aria-invalid={!valid}
        placeholder="Waits for, e.g. #5, #14, #15"
        value={waits === 'group' ? '' : waits}
        disabled={waits === 'group'}
        onChange={(e) => setWaits(e.target.value)}
      />
      <label>
        <input type="checkbox" checked={waits === 'group'} onChange={(e) => setWaits(e.target.checked ? 'group' : '')} />
        {' '}After every other item in this group
      </label>
    </>
  );
  const dependencyHint = /^(when done)\b/i.test(draft.name.trim()) && !waits.trim() && (
    <button type="button" className="ac-btn" onClick={() => setWaits('group')}>Use “when done” as a group dependency</button>
  );
  return (
    <div className="ac-form">
      <div className={onCancel ? 'ac-form-row' : 'ac-form-row ac-dependencies'}>
        <input
          className="ac-input"
          aria-label="name"
          placeholder="what to do"
          maxLength={ACTION_NAME_MAX}
          value={draft.name}
          onChange={(e) => setDraft({ ...draft, name: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && draft.name.trim()) void save();
          }}
        />
        {!onCancel && dependencyFields}
        <select
          className="ac-pick"
          aria-label="priority"
          title="Priority: 1 is the highest, 5 the lowest"
          value={draft.priority}
          onChange={(e) => setDraft({ ...draft, priority: Number(e.target.value) })}
        >
          {PRIORITIES.map((p) => (
            <option key={p} value={p}>
              P{p}
            </option>
          ))}
        </select>
        <button type="button" className="ac-btn" disabled={busy || !draft.name.trim() || !valid} onClick={() => void save()}>
          {saveLabel}
        </button>
        {onCancel && (
          <button type="button" className="ac-btn" onClick={onCancel}>
            cancel
          </button>
        )}
      </div>
      {onCancel && <div className="ac-form-row ac-dependencies">{dependencyFields}{dependencyHint}</div>}
      {!onCancel && dependencyHint && <div className="ac-form-row">{dependencyHint}</div>}
      <textarea
        className="ac-input ac-desc"
        aria-label="description"
        placeholder="the detail: what done looks like, files, constraints"
        maxLength={ACTION_DESCRIPTION_MAX}
        rows={3}
        value={draft.description}
        onChange={(e) => setDraft({ ...draft, description: e.target.value })}
      />
    </div>
  );
}

function ItemRow({
  project,
  group,
  item,
  agents,
  allAgents,
  dragging,
  setDragging,
  focused,
  labels,
  blocked,
  picked,
  canDrag,
  onPick,
}: {
  project: Project;
  group: ActionGroup;
  item: ActionItem;
  agents: Agent[];
  allAgents: readonly Agent[];
  dragging: string | null;
  setDragging: (id: string | null) => void;
  /** The item a link named (the navigator's): open, and scrolled to. */
  focused?: boolean;
  /** The project's agents as the navigator names them (`agentLabelMap`). */
  labels: ReadonlyMap<string, string>;
  /** Why it is blocked (Amendment 231): its agent's reason, or that it stopped mid-way. Null when it isn't. */
  blocked: string | null;
  /** Ticked for deleting with others (Action #5), and how to tick it. */
  picked: boolean;
  onPick: (on: boolean) => void;
  /** Dragged only in your order (Amendment 243): in a sorted list a drag would put it somewhere it is not shown. */
  canDrag: boolean;
}) {
  const cmd = useCommand();
  const [open, setOpen] = useState(focused === true);
  const row = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (focused) row.current?.scrollIntoView({ block: 'nearest' });
  }, [focused]);
  const [editing, setEditing] = useState(false);
  const who = agentName(labels, item.agentId);
  const move = holdMove(item);
  const deleteRefusal = actionDeleteRefusal(item);
  const moveRefusal = actionMoveRefusal(item);
  const destinations = groupsOf(project).filter((candidate) => candidate.id !== group.id);
  const owner = allAgents.find((agent) => agent.id === item.agentId);
  const stalled = stalledItem(item, allAgents);
  const waits = item.status !== 'closed' && item.waitingOn?.length ? item.waitingOn.map((n) => `#${n}`).join(', ') : null;
  const ready = !group.held && !waits && item.status === 'assigned' && owner && actionAgentIdle(owner.status) &&
    !project.actions?.some((g) => !g.held && g.items.some((i) => i.agentId === owner.id && i.status === 'active' && !i.waitingOn?.length));
  const ended = owner?.endedAt ? new Date(owner.endedAt).toLocaleString() : '';
  const stalledLabel = `Stalled: ${who ?? 'agent'}’s session ended${ended ? ` ${ended}` : ''}`;

  return (
    <li
      ref={row}
      className={`ac-item is-${item.status}${dragging === item.id ? ' is-dragged' : ''}${focused ? ' is-focused' : ''}`}
      draggable={canDrag && !editing}
      onDragStart={(e) => {
        e.dataTransfer.setData('text/plain', `#${item.number} ${item.name}`);
        e.dataTransfer.effectAllowed = 'move';
        setDragging(item.id);
      }}
      onDragEnd={() => setDragging(null)}
      onDragOver={(e) => {
        if (dragging && dragging !== item.id) e.preventDefault();
      }}
      onDrop={(e) => {
        e.preventDefault();
        const order = dragging ? dropOrder(group.items, dragging, item.id) : null;
        setDragging(null);
        if (order) void cmd.run('Moving it', () => orderItems(project.id, group.id, order));
      }}
    >
      <div className="ac-item-row">
        <input
          type="checkbox"
          className="ac-pickbox"
          checked={picked}
          aria-label={`Select #${item.number} to delete with others`}
          title="Select it, to delete several at once"
          onChange={(e) => onPick(e.target.checked)}
        />
        {canDrag && (
          <span className="ac-grip" aria-hidden="true" title="Drag to change the order">
            ⋮⋮
          </span>
        )}
        <button type="button" className="ac-item-name" aria-expanded={open} onClick={() => setOpen(!open)} title="Show the description">
          <span className="ac-num">#{item.number}</span> {item.name}
        </button>
        <span className={`ac-prio p${item.priority}`} title="Priority: 1 is the highest, 5 the lowest">
          P{item.priority}
        </span>
        {blocked ? (
          <span className="ac-status is-blocked" title={`Blocked: ${blocked}`}>
            Blocked
          </span>
        ) : stalled ? (
          <span className="ac-status is-stalled" title={stalledLabel}>{stalledLabel}</span>
        ) : waits ? (
          <span className="ac-status is-waiting">Waiting on {waits}</span>
        ) : (
          <span className={`ac-status is-${item.status}`}>{ITEM_STATUS[item.status]}</span>
        )}
        {who && <span className="ac-who" title="The agent it is given to">{who}</span>}
        {(ready || (stalled && !group.held && !waits)) && (
          <button type="button" className="ac-btn" disabled={cmd.busy}
            onClick={() => { setOpen(true); void cmd.run(stalled ? 'Resuming' : 'Starting', () => startItem(project.id, item.id)); }}>
            {stalled ? 'Resume' : `Start ${who} on #${item.number}`}
          </button>
        )}
      </div>
      {open && !editing && (
        <div className="ac-item-body">
          {blocked && (
            <p className="ac-text ac-blocked">
              <b>blocked:</b> {blocked}
            </p>
          )}
          <p className="ac-text">{item.description || 'No description.'}</p>
          {item.release && <p className="ac-text">
            <a href={`#agent?agentId=${encodeURIComponent(item.release.agentId)}&commandId=${encodeURIComponent(item.release.id)}`}>
              Release report · {item.release.state === 'done' ? 'completed · view verified steps' : item.release.state.replaceAll('_', ' ')}
            </a>
          </p>}
          {item.closeSummary && (
            <p className="ac-text ac-summary">
              <b>closed:</b> {item.closeSummary}
            </p>
          )}
          <div className="ac-actions">
            {canEdit(item) && (
              <button type="button" className="ac-btn" disabled={cmd.busy} onClick={() => setEditing(true)}>
                edit
              </button>
            )}
            {(canEdit(item) || stalled) && (
              <AssignPick
                agents={agents.filter((a) => a.id !== item.agentId)}
                cmd={cmd}
                label={stalled ? `Reassign #${item.number}` : `Give #${item.number} alone to an agent`}
                give={(agentId) => assign(project.id, agentId, { itemId: item.id })}
                labels={labels}
              />
            )}
            {deleteRefusal && (
              <button type="button" className="ac-btn" disabled={cmd.busy} title="Take it back from its agent" onClick={() => void cmd.run('Taking it back', () => unassign(project.id, { itemId: item.id }))}>
                unassign
              </button>
            )}
            {move && (
              <button
                type="button"
                className="ac-btn"
                disabled={cmd.busy}
                onClick={() => void cmd.run(move === 'hold' ? 'Holding it' : 'Taking it off hold', () => patchItem(project.id, item.id, { held: move === 'hold' }))}
              >
                {move === 'hold' ? 'Put on hold' : 'off hold'}
              </button>
            )}
            {item.status === 'closed' && (
              <button type="button" className="ac-btn" disabled={cmd.busy} onClick={() => void cmd.run('Reopening it', () => reopenItem(project.id, item.id))}>
                reopen
              </button>
            )}
            {destinations.length > 0 && (
              <select
                className="ac-pick"
                aria-label={`Move #${item.number} to another group`}
                title={moveRefusal ?? 'Move to another group'}
                value=""
                disabled={cmd.busy || moveRefusal !== null}
                onChange={async (event) => {
                  const groupId = event.target.value;
                  if (groupId && await cmd.run('Moving it', () => moveItem(project.id, item.id, groupId))) {
                    openActions(project.id, groupId, item.id);
                  }
                }}
              >
                <option value="">Move to group…</option>
                {destinations.map((destination) => (
                  <option key={destination.id} value={destination.id}>
                    {destination.name}{item.status !== 'closed' && destination.agentId && ` (assign to ${agentName(labels, destination.agentId) ?? 'group agent'})`}
                  </option>
                ))}
              </select>
            )}
            <DeleteButton what={`#${item.number}`} busy={cmd.busy} refusal={deleteRefusal} onDelete={() => void cmd.run('Deleting it', () => deleteItem(project.id, item.id))} />
          </div>
        </div>
      )}
      {editing && (
        <ItemForm
          start={{ name: item.name, description: item.description, priority: item.priority, ...(item.dependencies ? { dependencies: item.dependencies } : {}) }}
          busy={cmd.busy}
          saveLabel="save"
          onCancel={() => setEditing(false)}
          onSave={async (patch) => {
            const ok = await cmd.run('Saving it', () => patchItem(project.id, item.id, patch));
            if (ok) setEditing(false);
            return ok;
          }}
        />
      )}
      <Notice cmd={cmd} />
    </li>
  );
}

function GroupPane({ project, group, agents, itemId, sort, statuses, onStatuses }: { project: Project; group: ActionGroup; agents: Agent[]; itemId?: string; sort: ItemSort; statuses: StatusPick; onStatuses: (statuses: StatusPick) => void }) {
  const cmd = useCommand();
  const adding = useCommand();
  const allAgents = useAgents();
  const jobs = useJobs();
  const labels = useMemo(() => agentLabelMap(allAgents, project.id, jobs), [allAgents, jobs, project.id]);
  const [renaming, setRenaming] = useState<string | null>(null);
  // The screen's status filter (Action #28): an item shows when its status is any of those chosen.
  const visible = filterItems(group.items, statuses);
  const canDrag = sort === 'order' && statuses.length === 0;
  // Bulk commands use only the selected rows still visible in this group.
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const chosen = visible.filter((i) => picked.has(i.id));
  const canAssign = chosen.every((item) => canEdit(item) || stalledItem(item, allAgents));
  const [dragging, setDragging] = useState<string | null>(null);
  // A row the filter hides leaves the selection, and a change of filter drops a drag under way.
  const visibleIds = visible.map((i) => i.id).join();
  useEffect(() => setPicked((was) => keepPicked(was, visible)), [visibleIds]);
  useEffect(() => setDragging(null), [statuses]);
  const owner = agentName(labels, group.agentId);
  return (
    <section className="ac-pane">
      <div className="ac-pane-head">
        {renaming === null ? (
          <button type="button" className="ac-title" title="Rename the group" onClick={() => setRenaming(group.name)}>
            {group.name}
          </button>
        ) : (
          <input
            className="ac-input ac-rename"
            aria-label="group name"
            autoFocus
            maxLength={ACTION_NAME_MAX}
            value={renaming}
            onChange={(e) => setRenaming(e.target.value)}
            onBlur={() => setRenaming(null)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setRenaming(null);
              if (e.key === 'Enter' && renaming.trim()) {
                const name = renaming.trim();
                setRenaming(null);
                if (name !== group.name) void cmd.run('Renaming the group', () => patchGroup(project.id, group.id, { name }));
              }
            }}
          />
        )}
        {renaming === null && (
          <button type="button" className="ac-btn" title="Rename the group" onClick={() => setRenaming(group.name)}>
            ✎ rename
          </button>
        )}
        <span className={`ac-status is-${groupBlocked(group, allAgents) ? 'blocked' : group.status}`}>{groupBlocked(group, allAgents) ? 'Blocked' : GROUP_STATUS[group.status]}</span>
        <span className="ac-quiet">{progress(group)}</span>
        <span className="ac-grow" />
        {owner ? (
          <>
            <span className="ac-who" title="Default owner for new items">Default owner: {owner}</span>
            <button type="button" className="ac-btn" disabled={cmd.busy} title="Take the group back from its agent" onClick={() => void cmd.run('Taking the group back', () => unassign(project.id, { groupId: group.id }))}>
              unassign
            </button>
          </>
        ) : (
          <AssignPick agents={agents} cmd={cmd} label="Give the group to an agent" give={(agentId) => assign(project.id, agentId, { groupId: group.id })} labels={labels} />
        )}
        <button
          type="button"
          className="ac-btn"
          disabled={cmd.busy}
          onClick={() => void cmd.run(group.held ? 'Taking the group off hold' : 'Holding the group', () => patchGroup(project.id, group.id, { held: !group.held }))}
        >
          {group.held ? 'off hold' : 'hold'}
        </button>
        <DeleteButton
          what={`${group.name} and its ${group.items.length} item${group.items.length === 1 ? '' : 's'}`}
          busy={cmd.busy}
          refusal={actionGroupDeleteRefusal(group)}
          onDelete={() => void cmd.run('Deleting the group', () => deleteGroup(project.id, group.id))}
        />
      </div>
      <Notice cmd={cmd} />

      <ItemForm
        start={{ name: '', description: '', priority: 3 }}
        busy={adding.busy}
        saveLabel="add"
        onSave={(item) => adding.run('Adding it', () => addItem(project.id, group.id, item))}
      />
      <Notice cmd={adding} />

      {group.items.length > 0 && (
        <div className="ac-pickbar">
          <StatusFilter statuses={statuses} onChange={onStatuses} />
          <button type="button" className="ac-btn" onClick={() => setPicked(new Set(visible.map((i) => i.id)))} disabled={visible.length === 0} title="Select every visible item">
            select all
          </button>
          {chosen.length > 0 && (
            <>
              <button type="button" className="ac-btn" onClick={() => setPicked(new Set())}>
                clear
              </button>
              {canAssign && (
                <AssignPick
                  agents={agents.filter((a) => chosen.some((item) => item.agentId !== a.id))}
                  cmd={cmd}
                  label={`Assign ${chosen.length} selected Actions`}
                  placeholder="Assign selected…"
                  give={async (agentId) => {
                    const result = await assign(project.id, agentId, { itemIds: chosen.map((item) => item.id) });
                    setPicked(new Set());
                    return result;
                  }}
                  labels={labels}
                />
              )}
              {!canAssign && <span className="ac-quiet">Select New, Assigned, or stalled Active items to assign.</span>}
              <DeleteButton
                what={`${chosen.length} item${chosen.length === 1 ? '' : 's'}: ${chosen.map((i) => `#${i.number}`).join(', ')}`}
                label={`delete selected (${chosen.length})`}
                busy={cmd.busy}
                refusal={chosen.map(actionDeleteRefusal).find((reason) => reason !== null) ?? null}
                onDelete={() =>
                  void cmd.run('Deleting them', async () => {
                    const r = await deleteItems(project.id, chosen.map((i) => i.id));
                    setPicked(new Set());
                    return r;
                  }, (r: { deleted: number }) => `deleted ${r.deleted}`)
                }
              />
            </>
          )}
        </div>
      )}

      {group.items.length === 0 ? (
        <p className="ac-empty">Nothing in {group.name} yet. Add what to do above; an agent works them top to bottom.</p>
      ) : (
        visible.length === 0 ? (
          <p className="ac-empty">
            Nothing in {group.name} is {statusWords(statuses)}.{' '}
            <button type="button" className="ac-btn" onClick={() => onStatuses([])}>
              All statuses
            </button>
          </p>
        ) : <ol
          className="ac-items"
          onDragOver={(e) => {
            if (dragging) e.preventDefault();
          }}
          onDrop={(e) => {
            // Dropped below the last row: to the end.
            if (!canDrag || e.target !== e.currentTarget || !dragging) return;
            e.preventDefault();
            const order = dropOrder(group.items, dragging, null);
            setDragging(null);
            if (order) void cmd.run('Moving it', () => orderItems(project.id, group.id, order));
          }}
        >
          {sortItems(visible, sort).map((item) => (
            <ItemRow key={item.id} project={project} group={group} item={item} agents={agents} allAgents={allAgents} dragging={dragging} setDragging={setDragging} focused={item.id === itemId} labels={labels} blocked={blockedWhy(item, allAgents)} picked={picked.has(item.id)} canDrag={canDrag} onPick={(on) => setPicked((was) => {
              const next = new Set(was);
              if (on) next.add(item.id);
              else next.delete(item.id);
              return next;
            })} />
          ))}
        </ol>
      )}
    </section>
  );
}

/**
 * Every project's Actions on one page (Amendment 238), separated per project in the navigator's order: each
 * project's groups, each group's items with their #, priority, status and agent. A project's name, or an
 * item, goes back to the one-project view on it.
 */
function AllActions({ projects, agents, colors, sort, statuses, onStatuses, groupFilter }: {
  projects: Project[];
  agents: Agent[];
  colors: ReadonlyMap<string, ProjectColor>;
  sort: ItemSort;
  statuses: StatusPick;
  onStatuses: (statuses: StatusPick) => void;
  groupFilter?: { groups: ActionGroup[]; pick: ProjectPick; onPick: (pick: ProjectPick) => void };
}) {
  const jobs = useJobs();
  const back = (projectId: string, groupId?: string, itemId?: string): void => {
    if (!groupFilter) writeSetting(ACTIONS_ALL_KEY, null);
    openActions(projectId, groupId, itemId);
  };
  // The same status filter as one project's (Action #28), over the projects shown; a group's count is all its items.
  const sections = projects.map((project) => ({
    project, groups: groupFilter ? pickedGroups(project, groupFilter.pick) : groupsOf(project),
  }));
  const matching = sections.some(({ groups }) => groups.some((g) => filterItems(g.items, statuses).length > 0));
  return (
    <div className="ac-all">
      <div className="ac-pickbar">
        {groupFilter && <GroupFilter {...groupFilter} />}
        <StatusFilter statuses={statuses} onChange={onStatuses} />
      </div>
      {groupFilter && !matching ? (
        <p className="ac-empty">
          {groupFilter.groups.length === 0 ? 'No groups yet. Name one above.'
            : !sections[0]?.groups.length ? 'The selected groups are no longer here.'
            : statuses.length ? 'No Actions match the selected groups and statuses.'
            : 'These groups are empty. Open a group to add an Action.'}{' '}
          {(groupFilter.pick !== 'all' || statuses.length > 0) && (
            <button type="button" className="ac-btn" onClick={() => { groupFilter.onPick('all'); onStatuses([]); }}>
              Reset filters
            </button>
          )}
        </p>
      ) : statuses.length > 0 && !matching && (
        <p className="ac-empty">
          Nothing in {projects.length === 1 ? projects[0]!.name : 'these projects'} is {statusWords(statuses)}.{' '}
          <button type="button" className="ac-btn" onClick={() => onStatuses([])}>
            All statuses
          </button>
        </p>
      )}
      {(statuses.length === 0 || matching) && sections.map(({ project: p, groups }) => {
        if (groupFilter && !groups.length) return null;
        const labels = agentLabelMap(agents, p.id, jobs);
        return (
          <section key={p.id} className={`ac-allproj ${projClass(colors.get(p.id))}`}>
            <button type="button" className="ac-phead" title={groupFilter ? 'Open a single group' : `${p.name}: this project alone`} onClick={() => back(p.id, groupFilter ? groups[0]?.id : undefined)}>
              <b>{p.name}</b>
              <span className="ac-quiet">{groups.length === 0 ? 'no Actions' : `${groups.length} group${groups.length === 1 ? '' : 's'}`}</span>
            </button>
            {groups.map((g) => (
              <div key={g.id} className="ac-allgroup">
                <button type="button" className="ac-allgname" onClick={() => back(p.id, g.id)} title={`Open ${g.name}`}>
                  <b>{g.name}</b>
                  <span className={`ac-status is-${groupBlocked(g, agents) ? 'blocked' : g.status}`}>{groupBlocked(g, agents) ? 'Blocked' : GROUP_STATUS[g.status]}</span>
                  <span className="ac-quiet">{progress(g)}</span>
                </button>
                {filterItems(g.items, statuses).length > 0 && (
                  <ol className="ac-allitems">
                    {sortItems(filterItems(g.items, statuses), sort).map((i) => {
                      const blocked = blockedWhy(i, agents);
                      const stalled = stalledItem(i, agents);
                      const waits = i.status !== 'closed' && i.waitingOn?.length ? i.waitingOn.map((n) => `#${n}`).join(', ') : null;
                      const who = agentName(labels, i.agentId);
                      return (
                        <li key={i.id}>
                          <button type="button" className={`ac-allitem is-${i.status}`} onClick={() => back(p.id, g.id, i.id)} title={blocked ? `Blocked: ${blocked}` : i.description || i.name}>
                            <span className="ac-num">#{i.number}</span>
                            <span className="ac-allname">{i.name}</span>
                            <span className={`ac-prio p${i.priority}`}>P{i.priority}</span>
                            <span className={`ac-status is-${blocked ? 'blocked' : i.status}`}>{blocked ? 'Blocked' : stalled ? 'Stalled' : waits ? `Waiting on ${waits}` : ITEM_STATUS[i.status]}</span>
                            {who && <span className="ac-who">{who}</span>}
                          </button>
                        </li>
                      );
                    })}
                  </ol>
                )}
              </div>
            ))}
          </section>
        );
      })}
    </div>
  );
}

function Actions() {
  const projects = useProjects();
  const agents = useAgents();
  const route = useRoute();
  const cmd = useCommand();
  const [name, setName] = useState('');
  const [target, setTarget] = useState<string | null>(null);
  // The navigator's choice (Amendment 236), or the hash's project: its Actions, or every project's under All.
  const wanted = route.id === 'actions' ? route.params['projectId'] : undefined;
  const scope = liveScope(useScope(), projects);
  const column = usePanel(ACTIONS_GROUPS);
  // The screen's own All projects switch (Amendment 238): on, every project's Actions on one page, whatever
  // the navigator has chosen; off, the navigator's project again.
  const allProjects = allOn(useSetting(ACTIONS_ALL_KEY));
  // How the items are listed (Amendment 243): your order, or by #, name, status or priority. Kept as a setting.
  const sort = itemSort(useSetting(ACTIONS_SORT_KEY));
  // Which statuses both views show (Action #28): none chosen is every status.
  const [statuses, setStatuses] = useState<StatusPick>([]);
  const ordered = useNavOrderedProjects();
  // Which projects the combined view shows (Action #27): All, or those ticked, in the left menu's order still.
  const pick = projectPick(useSetting(ACTIONS_PROJECTS_KEY));
  const listed = pickedProjects(ordered, pick);
  const one = allProjects ? undefined : (projects.find((p) => p.id === wanted) ?? projects.find((p) => p.id === scope));
  const colors = useMemo(() => projectColors(projects), [projects]);
  const shown = one ? [one] : projects;
  const groupId = route.id === 'actions' ? route.params['groupId'] : undefined;
  const itemId = route.id === 'actions' ? route.params['itemId'] : undefined;
  const overview = route.id === 'actions' && groupOverview(route.params);
  const groupKey = groupFilterKey(one?.id ?? '');
  const groupPick = projectPick(useSetting(groupKey));
  const setGroups = (next: ProjectPick) => writeSetting(groupKey, pickSetting(next));
  const all = shown.flatMap((p) => groupsOf(p).map((g) => ({ project: p, group: g })));
  const itemGroup = itemId ? all.find(({ group }) => group.items.some((item) => item.id === itemId)) : undefined;
  const here = itemGroup ?? all.find((x) => x.group.id === groupId) ?? all[0];
  const givable = here ? assignable(agents, here.project.id) : [];
  // One project shown: a new group is its. All of them: you choose which, beside its name (Action #4).
  const to = one ? one.id : addTarget(projects, shown, target);

  // An old overview link must never fall through to another project or the global list.
  if (overview && !allProjects && (!one || one.id !== wanted)) {
    return <p className="ac-empty">This project is no longer available. Choose a project in the navigator.</p>;
  }

  const add = () => {
    const groupName = name.trim();
    if (!to || !groupName) return;
    void cmd.run('Adding the group', async () => {
      const made = await addGroup(to, groupName);
      setName('');
      const g = made.project.actions?.find((x) => x.name.toLowerCase() === groupName.toLowerCase());
      if (g) openActions(to, g.id);
    });
  };

  return (
    <div className="ac">
      <div className="ac-head">
        <span className="ui-crumb">
          <b>actions</b>
        </span>
        <button
          type="button"
          className={`ac-btn ac-allswitch${allProjects ? ' is-on' : ''}`}
          aria-pressed={allProjects}
          title={allProjects ? 'Back to the project chosen in the left menu' : 'Every project\'s Actions on one page, in the left menu\'s order'}
          onClick={() => writeSetting(ACTIONS_ALL_KEY, allProjects ? null : 'true')}
        >
          {allProjects ? '✓ All projects' : 'All projects'}
        </button>
        {!one && projects.length > 0 && <ProjectFilter projects={ordered} pick={pick} />}
        {one && (
          <button type="button" className={`ac-btn ac-allswitch${overview ? ' is-on' : ''}`}
            aria-pressed={overview} title={overview ? 'Back to one group' : 'Show this project’s groups together'}
            onClick={() => overview ? openActions(one.id, route.params.fromGroup) : openActionGroups(one.id, here?.group.id)}>
            {overview ? '✓ All action groups' : 'All action groups'}
          </button>
        )}
        <label className="ac-quiet ac-sortlab">
          sort
          <select
            className="ac-pick"
            aria-label="sort the items"
            title={sort === 'order' ? 'Your order, which an agent works them in: drag to change it' : 'Only how they are shown: an agent still takes them in your order'}
            value={sort}
            onChange={(e) => writeSetting(ACTIONS_SORT_KEY, e.target.value === 'order' ? null : e.target.value)}
          >
            {ITEM_SORTS.map((o) => (
              <option key={o.id} value={o.id}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
        {/* Whose: the navigator says (Amendment 236). */}
        <span className="ac-quiet">{one ? one.name : pick === 'all' ? 'all projects' : pickLabel(ordered, pick)}</span>
        {!one && (
          <>
            <span className="ac-quiet">· add a group to</span>
            <select
              className="ac-pick"
              aria-label="project for the new group"
              title="The project the new group goes to"
              value={to ?? ''}
              onChange={(e) => setTarget(e.target.value || null)}
            >
              <option value="">choose a project…</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </>
        )}
        <input
          className="ac-input ac-newgroup"
          aria-label="new group name"
          placeholder="new group"
          maxLength={ACTION_NAME_MAX}
          value={name}
          disabled={projects.length === 0}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') add();
          }}
        />
        <button
          type="button"
          className="ac-btn"
          disabled={!to || cmd.busy || !name.trim()}
          title={to ? 'Add the group' : 'Choose the project it goes to first'}
          onClick={add}
        >
          add group
        </button>
        <Notice cmd={cmd} />
      </div>

      {projects.length > 0 && !one ? (
        listed.length > 0 ? (
          <AllActions projects={listed} agents={agents} colors={colors} sort={sort} statuses={statuses} onStatuses={setStatuses} />
        ) : (
          <div className="ac-all">
            <p className="ac-empty">
              {pickEmptyWords(pick)}{' '}
              <button type="button" className="ac-btn" onClick={() => writeSetting(ACTIONS_PROJECTS_KEY, null)}>
                show all projects
              </button>
            </p>
          </div>
        )
      ) : one && overview ? (
        <AllActions key={one.id} projects={[one]} agents={agents} colors={colors}
          groupFilter={{ groups: pickedGroups(one, 'all'), pick: groupPick, onPick: setGroups }}
          sort={sort} statuses={statuses} onStatuses={setStatuses} />
      ) : projects.length === 0 ? (
        <p className="ac-empty">No projects yet. Add one on Fleet.</p>
      ) : (
        <div className="ac-body">
          <div className="ac-groups" style={{ width: `${column.size}px` }}>
            {shown.map((p) => {
              const groups = groupsOf(p);
              return (
                <section key={p.id} className={`ac-proj ${projClass(colors.get(p.id))}`}>
                  {/* Under All projects, each project's groups under its name; one project needs none. */}
                  {!one && (
                    <button type="button" className="ac-phead" title={`Open ${p.name}`} onClick={() => openProject(p.id)}>
                      <b>{p.name}</b>
                      <span className="ac-quiet">{groups.length === 0 ? 'no groups' : `${groups.length} group${groups.length === 1 ? '' : 's'}`}</span>
                    </button>
                  )}
                  {one && groups.length === 0 && <p className="ac-empty">No groups yet. Name one above.</p>}
                  <ul>
                    {groups.map((g) => (
                      <li key={g.id}>
                        <button
                          type="button"
                          className={`ac-group${g.id === here?.group.id ? ' is-here' : ''}`}
                          aria-current={g.id === here?.group.id}
                          onClick={() => openActions(p.id, g.id)}
                        >
                          <span className="ac-group-name">{g.name}</span>
                          <span className={`ac-status is-${groupBlocked(g, agents) ? 'blocked' : g.status}`}>{groupBlocked(g, agents) ? 'Blocked' : GROUP_STATUS[g.status]}</span>
                          <span className="ac-quiet">{progress(g)}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              );
            })}
          </div>
          {/* Its width is yours to drag (Amendment 237), as the Project screen's column is. */}
          <Splitter orientation="vertical" grow={1} label="Resize the groups column" {...column.handle} />
          {/* Keyed by the item too, so a link to another item of the same group opens that one. */}
          {here ? (
            <GroupPane key={`${here.group.id}:${itemId ?? ''}`} project={here.project} group={here.group} agents={givable} itemId={itemId} sort={sort} statuses={statuses} onStatuses={setStatuses} />
          ) : (
            <p className="ac-empty">No groups yet in {shown.length === 1 ? shown[0]!.name : 'these projects'}. Choose a project and name one above.</p>
          )}
        </div>
      )}
    </div>
  );
}

export const screen: ScreenDef = {
  id: 'actions',
  label: 'Actions',
  hotkey: '3',
  order: 25,
  Component: Actions,
};
