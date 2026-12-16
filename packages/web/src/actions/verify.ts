/**
 * Validator checks for Amendment 224's web half (the Actions screen and the navigator's Actions).
 *
 * No daemon and no DOM: the rules in actions.ts and the shared group status are pure and run on
 * fixtures; the registration, the status bar and the navigator are read as source, because importing
 * route.tsx would pull in its CSS.
 *
 * Run: pnpm --filter @conductor/web exec tsx src/actions/verify.ts
 */

import { readFileSync } from 'node:fs';
import type { ActionGroup, ActionItem, Agent } from '@conductor/shared';
import { actionDeleteRefusal, actionGroupDeleteRefusal, actionGroupStatus, alertIsStatus } from '@conductor/shared';
import { addTarget, agentLabelMap, agentName, itemSort, sortItems, blockedWhy, groupBlocked, stalledItem, assignable, canEdit, dropOrder, groupsOf, holdMove, filterItems, pickLabel, pickWith, pickedProjects, progress, togglePick, toldWords } from './actions.js';
import { navActionId, navId, navTree } from '../shell/navtree.js';
import { inScope, liveScope } from '../shell/scope.js';
import { alertTitle } from '../shell/describe.js';
import { alertActions } from '../attention/alerts.js';
import { needsByProject } from '../attention/alerts.js';
import { CODEX_MODES } from '../spawn/autonomy.js';
import { codexAutonomy } from '../spawn/engine.js';

let failures = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (ok) console.log(`  ✓ ${name}`);
  else {
    failures++;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}
const src = (rel: string): string => readFileSync(new URL(rel, import.meta.url), 'utf8');

const item = (n: number, status: ActionItem['status'], agentId?: string): ActionItem => ({
  id: `i${n}`, groupId: 'g', number: n, name: `item ${n}`, description: '', priority: 3, status,
  ...(agentId ? { agentId } : {}), createdAt: 'x', updatedAt: 'x',
});
const group = (name: string, items: ActionItem[], held = false): ActionGroup => ({
  id: name, projectId: 'p', name, held, status: actionGroupStatus(held, items), items, createdAt: 'x', updatedAt: 'x',
});

console.log('\n1 · a group reads New, Active, Hold or Done from its items');
check('no items, nothing done: New', actionGroupStatus(false, []) === 'new');
check('assigned but none worked on: New', actionGroupStatus(false, [item(1, 'assigned'), item(2, 'closed')]) === 'new');
check('one active: Active', actionGroupStatus(false, [item(1, 'active'), item(2, 'new')]) === 'active');
check('every one closed: Done', actionGroupStatus(false, [item(1, 'closed'), item(2, 'closed')]) === 'done');
check('one on hold keeps it from Done', actionGroupStatus(false, [item(1, 'closed'), item(2, 'hold')]) === 'new');
check('held: Hold, whatever its items', actionGroupStatus(true, [item(1, 'active')]) === 'hold' && actionGroupStatus(true, []) === 'hold');

console.log('\n2 · what you can do to an item');
check('edited only while New or Assigned', canEdit(item(1, 'new')) && canEdit(item(1, 'assigned')) && !canEdit(item(1, 'active')) && !canEdit(item(1, 'hold')) && !canEdit(item(1, 'closed')));
check('Hold puts on and takes off; a closed one is reopened instead', holdMove(item(1, 'active')) === 'hold' && holdMove(item(1, 'hold')) === 'unhold' && holdMove(item(1, 'closed')) === null);
check('progress counts the closed', progress(group('a', [item(1, 'closed'), item(2, 'new'), item(3, 'active')])) === '1/3 closed' && progress(group('a', [])) === 'empty');

console.log('\n3 · groups by name, items in your order');
check('groups sorted by name, case and numbers as people read them', groupsOf({ actions: [group('beta', []), group('Alpha', []), group('v10', []), group('v9', [])] }).map((g) => g.name).join() === 'Alpha,beta,v9,v10');
check('no actions is no groups', groupsOf({}).length === 0 && groupsOf(undefined).length === 0);
const three = [item(1, 'new'), item(2, 'new'), item(3, 'new')];
check('a drop moves the dragged before the target', dropOrder(three, 'i3', 'i1')?.join() === 'i3,i1,i2');
check('dropped at the end', dropOrder(three, 'i1', null)?.join() === 'i2,i3,i1');
check('a drop that changes nothing sends nothing', dropOrder(three, 'i1', 'i1') === null && dropOrder(three, 'i3', null) === null && dropOrder(three, 'nope', 'i1') === null);

console.log('\n4 · who it can be given to');
const agent = (id: string, o: Partial<Agent> = {}): Agent => ({ id, jobId: 'j', projectId: 'p', role: 'developer', status: 'done', ...o }) as Agent;
const agents = [agent('a1'), agent('a2', { status: 'stopped' }), agent('a3', { parentId: 'a1' }), agent('a4', { projectId: 'q' }), agent('a5', { name: 'Ada' } as Partial<Agent>)];
check("the project's agents, not a stopped one nor a helper", assignable(agents, 'p').map((a) => a.id).join() === 'a1,a5');
const jobs = [{ id: 'j', createdAt: '2026-11-01T00:00:00Z' }, { id: 'j2', createdAt: '2026-11-02T00:00:00Z' }];
const labels = agentLabelMap([agent('a1'), agent('a5', { name: 'Ada' } as Partial<Agent>), agent('a6', { jobId: 'j2' }), agent('a4', { projectId: 'q' })], 'p', jobs);
check('an agent reads as the navigator names it: the name you gave it, else its role, numbered when there are more (developer 2)', labels.get('a5') === 'Ada' && labels.get('a6') === 'developer 1' && labels.get('a1') === 'developer 2', JSON.stringify([...labels]));
check("only the project's agents", !labels.has('a4'));
check('the same labels as the navigator and the Agent tabs: both from agentTabs', /return agentLabelsOf\(agents, projectId, jobs\)/.test(src('./actions.ts')) && /agentTabs\(\[\.\.\.agents\], projectId, jobOrder/.test(src('../agent/tabs.ts')) && /agentTabs\(agents, p\.id, jobOrder/.test(src('../shell/navtree.ts')));
check('the Fleet card rows, Project lanes and the Agent screen name an agent the same way (Amendment 232)', /<span className="fl-arow-nm">\{label\}<\/span>/.test(src('../fleet/card.tsx')) && /<span className="pj-lane-nm">\{label\}<\/span>/.test(src('../fleet/lane.tsx')) && /<i>\/<\/i>\s*<b[^>]*>\{label\}<\/b>/.test(src('../agent/agent.tsx')) && /useAgentLabel\(agent\)/.test(src('../agent/inspector.tsx')) && /Reply to \$\{label\}/.test(src('../agent/composer.tsx')));
check('a removed agent says so, and none is none', agentName(labels, 'a1') === labels.get('a1') && agentName(labels, 'gone') === 'a removed agent' && agentName(labels, undefined) === null);
check('the give-to list names each agent by that label, with its status', /\{labels\.get\(a\.id\) \?\? a\.name \?\? a\.role\} \(\{a\.status\}\)/.test(src('./route.tsx')));
check('the notice says whether the agent was told', /told\./.test(toldWords('sent')) && /after its first turn/.test(toldWords('when done')) && /could not be told: folder gone/.test(toldWords('not told', 'folder gone')));

console.log('\n5 · the navigator has an Actions section, first of its sections, which are alphabetical');
const tree = navTree([{ id: 'p', name: 'web', path: '/w', actions: [group('Release', [item(1, 'closed'), item(2, 'active')]), group('Auth', [])] }], [], [], []);
check('its groups by name, with status, progress and their items in order', JSON.stringify(tree[0]!.actions) === JSON.stringify([
  { id: 'Auth', name: 'Auth', status: 'new', progress: 'empty', items: [], blocked: false },
  { id: 'Release', name: 'Release', status: 'active', progress: '1/2 closed', items: [
    { id: 'i1', number: 1, name: 'item 1', status: 'closed', blocked: false },
    { id: 'i2', number: 2, name: 'item 2', status: 'active', blocked: false },
  ], blocked: false },
]), JSON.stringify(tree[0]!.actions));
check('a project without actions has an empty section', navTree([{ id: 'p', name: 'web', path: '/w' }], [], [], [])[0]!.actions.length === 0);
check('its node id is p:<id>:actions', navId('web', 'actions') === 'p:web:actions');
const nav = src('../shell/Navigator.tsx');
const at = (t: string): number => nav.indexOf(`title="${t}"`);
check('the sections in alphabetical order: Actions, Agents, Files, Needs you', at('Actions') > 0 && at('Actions') < at('Agents') && at('Agents') < at('Files') && at('Files') < at('Needs you'));
check('a group opens the Actions screen on it', /onClick=\{\(\) => openActions\(project\.id, group\.id\)\}/.test(nav));
check('each group folds open to its items, open until you close it, as a job does', /function ActionFold/.test(nav) && /const shown = jobShown\(open, id\);/.test(nav.slice(nav.indexOf('function ActionFold'))) && navActionId('web', 'g1') === 'p:web:agrp:g1');
check('an item shows its # and status, and opens the screen on it', /#\{i\.number\}/.test(nav) && /ITEM_STATUS\[i\.status\]/.test(nav) && /openActions\(project\.id, group\.id, i\.id\)/.test(nav));
check('the screen opens the linked item and scrolls to it', /focused=\{item\.id === itemId\}/.test(src('./route.tsx')) && /scrollIntoView/.test(src('./route.tsx')));

console.log('\n6 · the screen is registered, on 3, between Project and Agent');
const route = src('./route.tsx');
check('id actions, label Actions, hotkey 3, order 25: between Project and Agent (Amendment 225)', /id: 'actions',\s*label: 'Actions',\s*hotkey: '3',\s*order: 25,/.test(route));
check('in the reserved table, between Project and Agent, which is 4 now', /20\s+'2'\s+Project[\s\S]*25\s+'3'\s+Actions[\s\S]*30\s+'4'\s+Agent/.test(src('../lib/screens.ts')) && /hotkey: '4'/.test(src('../agent/route.tsx')));
check("not a, which is Needs You's allow always", /case 'a':/.test(src('../attention/route.tsx')) && !/hotkey: 'a'/.test(route));
check('nav.ts opens it with the project, the group and the item', /export function openActions\(projectId: string, groupId\?: string, itemId\?: string\)/.test(src('../shell/nav.ts')));
check('only colour tokens in its CSS', !/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/.test(src('./actions.css')));

console.log('\n7 · Codex: Full access, no prompts (Amendment 226)');
const full = CODEX_MODES.find((m) => m.id === 'bypassPermissions');
check('on Codex\'s own list, last, with a warning that nothing asks', CODEX_MODES.at(-1)?.id === 'bypassPermissions' && full?.label === 'Full access, no prompts' && /No sandbox/.test(full.warn ?? ''));
const base = { mode: 'bypassPermissions' as const, allowedTools: ['Bash'], disallowedTools: [], budgetUsd: null };
check('kept when picked on Codex\'s list in Spawn', codexAutonomy(base, true).mode === 'bypassPermissions' && codexAutonomy(base, true).allowedTools.length === 0);
check("never carried over from a Claude preset's or an added agent's bypass", codexAutonomy(base).mode === 'default');
check('a reading role stays read-only even then', codexAutonomy({ ...base, disallowedTools: ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'] }, true).mode === 'plan');

console.log('\n8 · several projects at once, or All (Action #4)');
const ps = [{ id: 'a', name: 'alpha' }, { id: 'b', name: 'beta' }, { id: 'c', name: 'gamma' }];
const ids = ps.map((p) => p.id);
check('All shows every project, in the page\'s order', pickedProjects(ps, 'all').map((p) => p.id).join() === 'a,b,c');
check('a pick shows those ticked, in the page\'s order, and drops one that has gone', pickedProjects(ps, ['c', 'a', 'gone']).map((p) => p.id).join() === 'a,c');
check('unticking one from All leaves the rest', JSON.stringify(togglePick('all', 'b', ids)) === '["a","c"]');
check('ticking the last one back is All again', togglePick(['a', 'c'], 'b', ids) === 'all');
check('ticking and unticking one', JSON.stringify(togglePick(['a'], 'c', ids)) === '["a","c"]' && JSON.stringify(togglePick(['a'], 'a', ids)) === '[]');
check('a link to a project already shown changes nothing; to another, shows it alone', pickWith('all', 'b') === 'all' && JSON.stringify(pickWith(['a', 'b'], 'b')) === '["a","b"]' && JSON.stringify(pickWith(['a'], 'c')) === '["c"]' && JSON.stringify(pickWith(['a'], undefined)) === '["a"]');
check('the button says All projects, the one name, N projects, or none', pickLabel(ps, 'all') === 'All projects' && pickLabel(ps, ['b']) === 'beta' && pickLabel(ps, ['a', 'c']) === '2 projects' && pickLabel(ps, []) === 'No projects');
check('a new group goes to the project you chose, from all of them', addTarget(ps, [ps[0]!], 'c') === 'c');
check('else the only one shown, else none until you choose', addTarget(ps, [ps[1]!], null) === 'b' && addTarget(ps, ps, null) === null && addTarget(ps, ps, 'gone') === null);
const screenSrc = src('./route.tsx');
check('the navigator chooses the project (Amendment 236): no picker of its own; a project for a new group only under all projects, with the groups under each project', !/ProjectPicker/.test(screenSrc) && /const scope = liveScope\(useScope\(\), projects\);/.test(screenSrc) && /\{!one && \(\s*<>\s*<span className="ac-quiet">· add a group to<\/span>/.test(screenSrc) && /className=\{`ac-proj \$\{projClass/.test(screenSrc));
check('the add waits for a project, and saying why', /disabled=\{!to \|\| cmd\.busy \|\| !name\.trim\(\)\}/.test(screenSrc) && /Choose the project it goes to first/.test(screenSrc));

console.log('\n9 · an agent that stopped mid-Action (Amendment 230)');
check('Active under an agent that ended its turn is stalled; under one working, or not Active, it is not', stalledItem({ status: 'active', agentId: 'a1' }, [{ id: 'a1', status: 'done' }]) && !stalledItem({ status: 'active', agentId: 'a1' }, [{ id: 'a1', status: 'working' }]) && !stalledItem({ status: 'assigned', agentId: 'a1' }, [{ id: 'a1', status: 'done' }]));
const stall = { id: 'action_stalled:i5:9', kind: 'action_stalled' as const, cause: 'stopped with an Action active', projectId: 'p', jobId: 'j', agentIds: ['a1'], since: 'x', actionNumber: 5, actionName: 'Paste a reservation', actionItemId: 'i5', detail: 'Needs an MX record.' };
const devAgent = agent('a1', { status: 'done' });
check('the card names the stalled Action and its agent', JSON.stringify(alertTitle(stall, [devAgent])) === JSON.stringify({ head: 'developer', subject: 'has a stalled Action: its session ended with #5 Paste a reservation still active' }));
check('its buttons: carry on, hold it and go on, open the agent, dismiss', alertActions(stall, [devAgent]).map((a) => a.id).join() === 'action_carry_on,action_hold,open,dismiss');
check('the agent\'s reason is on the card, as "it said"', /alert\.kind === 'action_stalled' && alert\.detail !== undefined && <Kv k="it said"/.test(src('../attention/AlertCard.tsx')));
check('hold only holds: the daemon sends the agent on to its next', /case 'action_hold':[\s\S]{0,200}patchItem\(a\.projectId, a\.itemId, \{ held: true \}\), SENT\)/.test(src('../attention/AlertCard.tsx')));

const ready = { ...stall, id: 'action_ready:i5:a1:t', kind: 'action_ready' as const };
check('a ready Action offers the same start endpoint as Resume', alertActions(ready, [devAgent])[0]?.id === 'action_carry_on' &&
  /startItem\(a\.projectId, a\.itemId\)/.test(src('../attention/AlertCard.tsx')));
check('the Actions screen shows waiting numbers, a start button and stalled recovery',
  screenSrc.includes('Waiting on {waits}') && screenSrc.includes('Start ${who} on #${item.number}') &&
  screenSrc.includes('Reassign #${item.number}') && screenSrc.includes('session ended${ended'));

console.log('\n10 · a blocked task says so (Amendment 231)');
const held = { status: 'hold' as const, agentId: 'a1', blockedReason: 'Needs an MX record.' };
check('an item its agent blocked reads as Blocked, with what it needs', blockedWhy(held, [{ id: 'a1', status: 'working' }]) === 'Needs an MX record.');
check('a stalled item and a plain hold do not read as Blocked', blockedWhy({ status: 'active', agentId: 'a1' }, [{ id: 'a1', status: 'done' }]) === null && blockedWhy({ status: 'hold', agentId: 'a1' }, [{ id: 'a1', status: 'done' }]) === null);
check('a group with a blocked item reads as Blocked', groupBlocked({ items: [item(1, 'closed'), { ...item(2, 'hold'), blockedReason: 'x' }] }, []) && !groupBlocked({ items: [item(1, 'hold')] }, []));
const navBlocked = navTree([{ id: 'p', name: 'web', path: '/w', actions: [group('G', [{ ...item(3, 'hold', 'a1'), blockedReason: 'needs DNS' }])] }], [], [], []);
check('the navigator marks the item and its group Blocked', navBlocked[0]!.actions[0]!.blocked && navBlocked[0]!.actions[0]!.items[0]!.blocked);
check('and draws Blocked, in amber, for both', /i\.blocked \? 'Blocked' : ITEM_STATUS\[i\.status\]/.test(nav) && /group\.blocked \? 'Blocked' : GROUP_STATUS\[group\.status\]/.test(nav) && /\.sh-nav-act\.is-blocked \{\s*color: var\(--need\);/.test(src('../shell/shell.css')));
check('the Actions screen shows Blocked and the reason', /'Blocked'|>\s*Blocked\s*</.test(src('./route.tsx')) && /<b>blocked:<\/b> \{blocked\}/.test(src('./route.tsx')));
const blockedCard = { ...stall, id: 'action_blocked:i5:t', kind: 'action_blocked' as const, cause: 'blocked', detail: 'Needs an MX record.' };
check('Needs You: who is blocked on which, and it needs you', JSON.stringify(alertTitle(blockedCard, [devAgent])) === JSON.stringify({ head: 'developer', subject: 'is blocked on #5 Paste a reservation and needs you' }));
const blockedButtons = alertActions(blockedCard, [devAgent]);
check('the blocked card can resume the Action or dismiss it while it stays on hold',
  blockedButtons.map((a) => a.id).join() === 'action_unhold,open,dismiss' &&
  blockedButtons.some((a) => a.id === 'dismiss' && a.keepOnHold) &&
  /case 'action_unhold':[\s\S]{0,200}patchItem\(a\.projectId, a\.itemId, \{ held: false \}\)/.test(src('../attention/AlertCard.tsx')));

console.log('\n11 · deleting several at once (Action #5)');
const scr = src('./route.tsx');
check('each item has a box to select it', /className="ac-pickbox"/.test(scr) && /onPick\(e\.target\.checked\)/.test(scr));
check('Select all uses the filtered rows, and delete selected asks first', /setPicked\(new Set\(visible\.map\(\(i\) => i\.id\)\)\)/.test(scr) && /select all/.test(scr) && /label=\{`delete selected \(\$\{chosen\.length\}\)`\}/.test(scr) && /<DeleteButton[\s\S]{0,200}what=\{`\$\{chosen\.length\} item/.test(scr));
const selectable = [item(1, 'new'), item(2, 'assigned'), item(3, 'active'), item(4, 'hold'), item(5, 'closed'), item(6, 'closed')];
check('the group filter shows all items or only items with the chosen status',
  filterItems(selectable, null).length === selectable.length &&
  selectable.slice(0, 4).every((i) => filterItems(selectable, i.status).map((a) => a.id).join() === i.id) &&
  filterItems(selectable, 'closed').map((i) => i.id).join() === 'i5,i6');
check('bulk assignment sends just the selected visible items',
  /const chosen = visible\.filter/.test(scr) && /assign\(project\.id, agentId, \{ itemIds: chosen\.map\(\(item\) => item\.id\) \}\)/.test(scr));
check('in one call, which the daemon checks whole', /deleteItems\(project\.id, chosen\.map\(\(i\) => i\.id\)\)/.test(scr) && /\/items\/delete`, \{ method: 'POST', body: \{ itemIds \} \}/.test(src('./endpoints.ts')));
check('active, assigned and held assignments block deletion; closed items keep their attribution',
  Boolean(actionDeleteRefusal(item(1, 'active'))) && Boolean(actionDeleteRefusal(item(2, 'assigned', 'a1'))) &&
  Boolean(actionDeleteRefusal(item(3, 'hold', 'a1'))) && !actionDeleteRefusal(item(4, 'closed', 'a1')) && !actionDeleteRefusal(item(5, 'hold')));
check('a group is protected by its own assignment or a protected child, even on hold',
  Boolean(actionGroupDeleteRefusal({ ...group('G', []), agentId: 'a1' })) &&
  Boolean(actionGroupDeleteRefusal(group('G', [item(1, 'active')], true))) && !actionGroupDeleteRefusal(group('G', [item(1, 'closed', 'a1')])));
check('single, group and bulk deletion all show the guard and disable the button',
  scr.includes('refusal={deleteRefusal}') && scr.includes('refusal={actionGroupDeleteRefusal(group)}') &&
  scr.includes('refusal={chosen.map(actionDeleteRefusal)') && scr.includes('disabled={busy || Boolean(refusal)}') &&
  scr.includes('<span className="ac-quiet ac-delete-reason">{refusal}</span>'));

console.log('\n12 · renaming a group (Action #6)');
const navSrc = src('../shell/Navigator.tsx');
const fold = navSrc.slice(navSrc.indexOf('function ActionFold'), navSrc.indexOf('function ActionFold') + 3000);
check('the navigator renames a group in place: ✎, or F2 on it, as a job or an agent', /<RenameButton name=\{group\.name\} onClick=\{\(\) => setRenaming\(true\)\} \/>/.test(fold) && /e\.key !== 'F2'/.test(fold) && /await patchGroup\(project\.id, group\.id, \{ name \}\)/.test(fold));
check('an emptied name is refused there, not sent', /if \(!name\) throw new Error\('a group needs a name'\)/.test(fold));
check('the Actions screen has a visible ✎ rename beside the group\'s name', /✎ rename/.test(src('./route.tsx')) && /onClick=\{\(\) => setRenaming\(group\.name\)\}/.test(src('./route.tsx')));

console.log('\n13 · not every alert is equal: status apart from what needs you (Action #7)');
check('completions, retries, backlog and budget warnings are updates', ['merged', 'finished', 'turn_complete', 'turn_unresolved', 'action_ready', 'action_stalled', 'reconnecting', 'budget_over', 'daily_budget', 'monthly_budget'].every((k) => alertIsStatus({ kind: k as never })));
check('failures, blocks, hand-offs, connections and the rest need you', ['failed', 'action_blocked', 'turn_manual', 'handoff_held', 'connection', 'blocked_dep', 'folder_gone', 'note_due', 'server_down', 'budget'].every((k) => !alertIsStatus({ kind: k as never })));
check('an automatic provider retry is an update, but failed retries and sign-in need input',
  alertIsStatus({ kind: 'connection', cause: 'unreachable' }) &&
  !alertIsStatus({ kind: 'connection', cause: 'auth' }) &&
  !alertIsStatus({ kind: 'connection', cause: 'unreachable', gaveUp: true }));
check('a queued confirmation is an update until its delivery fails',
  alertIsStatus({ kind: 'turn_manual', confirmationPending: true }) &&
  !alertIsStatus({ kind: 'turn_manual', confirmationPending: false }));
check('the counts, the tree, the Agent tabs and the desktop notices read only what needs you', [src('../shell/Navigator.tsx'), src('../agent/agent.tsx'), src('../attention/NeedsPanel.tsx'), src('../attention/always.tsx')].every((f) => /useNeedsAlerts\(\)/.test(f) && !/useAlerts\(\)/.test(f)));
check('the top bar lights only for what needs you, and says "N updates" quietly', /const alerts = useNeedsAlerts\(\);\s*const updates = useStatusAlerts\(\);/.test(src('../shell/shell.tsx')) && /update\{updates\.length === 1 \? '' : 's'\}/.test(src('../shell/shell.tsx')));
check('Needs You lists updates after, folded, with dismiss all', /<UpdatesSection [^>]*updates=\{updates\} card=\{card\} startOpen=\{showUpdates \|\| updates\.some\(\(a\) => a\.id === focusedAlertId\)\} \/>/.test(src('../attention/route.tsx')) && /dismiss all/.test(src('../attention/route.tsx')) && /Promise\.allSettled\(dismissible\.map\(\(a\) => dismissAlert\(a\.id\)\)\)/.test(src('../attention/route.tsx')));

console.log('\n14 · the description box grows its box');
const css = src('./actions.css');
check('the description keeps its own height, not flex: 1, so the form grows as it is dragged taller', /\.ac-desc \{\s*flex: none;[\s\S]{0,60}resize: vertical;/.test(css));
check('and the pane never squeezes its parts: it scrolls', /\.ac-pane > \* \{\s*flex-shrink: 0;/.test(css));

console.log('\n15 · the top menu follows the left menu (Action #8, Amendment 236)');
check('under all projects everything is in scope; under one, only its own', inScope('a', null) && inScope('a', 'a') && !inScope('b', 'a') && !inScope(undefined, 'a'));
check('a project that has gone is all projects again', liveScope('gone', [{ id: 'a' }]) === null && liveScope('a', [{ id: 'a' }]) === 'a');
const navTs = src('../shell/nav.ts');
check('opening a project or its agent anywhere selects it in the navigator', /if \(patch\.projectId\) setScope\(patch\.projectId\);/.test(navTs));
check('choosing in the navigator keeps the screen you are on, now on that project', /export function selectProject\(/.test(navTs) && /PROJECT_PARAM_SCREENS: readonly string\[\] = \['project', 'actions', 'files', 'branches'\]/.test(navTs) && /SCOPE_SCREENS: readonly string\[\] = \['fleet', 'attention', 'preview', 'metrics', 'notes', 'repeating'\]/.test(navTs));
const navTsx = src('../shell/Navigator.tsx');
check('the navigator has All projects first, and a project\'s name selects it', /'✓ All projects' : 'All projects'\}<\/span>/.test(navTsx) && /onClick=\{\(\) => selectProject\(null, route, agents\)\}/.test(navTsx) && /onSelect=\{\(\) => selectProject\(p\.id, route, agents\)\}/.test(navTsx));
const follows: [string, RegExp][] = [
  ['../fleet/project.tsx', /known\(scope \?\? undefined\)/],
  ['../attention/route.tsx', /allPending\.filter\(\(r\) => inScope\(r\.projectId, scope\)\)/],
  ['../files/route.tsx', /const scope = liveScope\(useScope\(\), projects\);/],
  ['../branches/route.tsx', /return routed \?\? scope \?\? null;/],
  ['../preview/route.tsx', /inScope\(jobs\.find\(\(j\) => j\.id === s\.jobId\)\?\.projectId, scope\)/],
  ['../notes/route.tsx', /const projectId = liveScope\(useScope\(\), projects\);/],
  ['../repeating/route.tsx', /inScope\(p\.id, scope\)/],
  ['../metrics/route.tsx', /liveScope\(useScope\(\), projects\)/],
];
check('project-scoped screens follow the navigator selection', follows.every(([f, re]) => re.test(src(f))), follows.filter(([f, re]) => !re.test(src(f))).map(([f]) => f).join());
check('Fleet sorts all projects independently of the navigator selection', /const shown = sortProjects\(projects, sort, order, facts\);/.test(src('../fleet/fleet.tsx')));
check('and none keeps a project picker of its own', ['../files/route.tsx', '../notes/route.tsx', '../metrics/route.tsx'].every((f) => !/aria-label="project"/.test(src(f))) && !/Choose one to see its branches/.test(src('../branches/route.tsx')));

console.log('\n16 · the groups column is resizable (Amendment 237)');
check('dragged by a splitter, as the Project screen\'s column, its width kept as a setting', /const column = usePanel\(ACTIONS_GROUPS\);/.test(src('./route.tsx')) && /<div className="ac-groups" style=\{\{ width: `\$\{column\.size\}px` \}\}>/.test(src('./route.tsx')) && /<Splitter orientation="vertical" grow=\{1\} label="Resize the groups column" \{\.\.\.column\.handle\} \/>/.test(src('./route.tsx')) && /key: 'conductor\.actionsGroupsW'/.test(src('../shell/panels.ts')) && !/\.ac-groups \{[^}]*width: 260px/.test(src('./actions.css')));

console.log('\n17 · All projects on Actions and Needs you (Amendment 238)');
const rt = src('./route.tsx');
check('Actions has its own All projects switch, kept as a setting', /aria-pressed=\{allProjects\}/.test(rt) && /writeSetting\(ACTIONS_ALL_KEY, allProjects \? null : 'true'\)/.test(rt));
check('on, every project\'s Actions on one page, in the left menu\'s order, each item going back to its project', /<AllActions projects=\{ordered\} agents=\{agents\} colors=\{colors\} sort=\{sort\} \/>/.test(rt) && /const ordered = useNavOrderedProjects\(\);/.test(rt) && /writeSetting\(ACTIONS_ALL_KEY, null\);\s*openActions\(projectId, groupId, itemId\);/.test(rt));
check('the left menu\'s order is the navigator\'s own', /navProjects\(projects, rawSort, rawOrder, agents, pending, spent\)/.test(src('../shell/navorder.ts')));
const atnSrc = src('../attention/route.tsx');
check('Needs you has the switch in every head, and its alerts go per project in that order', (atnSrc.match(/\{allSwitch\}/g) ?? []).length === 3 && /const chosen = liveScope\(useScope\(\), projects\);\s*const scope = allProjects \? null : chosen;/.test(atnSrc) && /needsByProject\(needs, ordered\)/.test(atnSrc));
check('separated per project, in the given order, those about no project first', JSON.stringify(needsByProject([{ id: 'x', projectId: 'b' }, { id: 'y', projectId: null }, { id: 'z', projectId: 'a' }] as never, [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }]).map((g) => g.name)) === '["every project","A","B"]');

console.log('\n18 · "N updates" opens them, and an empty page says what waits elsewhere (Amendment 239)');
check('the top bar\'s N updates opens Needs you on every project, its Updates open', /function openUpdates\(\): void \{\s*writeSetting\(NEEDS_ALL_KEY, 'true'\);\s*navigate\('attention', \{ updates: '1' \}\);/.test(src('../shell/shell.tsx')) && /onClick=\{openUpdates\}/.test(src('../shell/shell.tsx')));
check('a project with nothing says how many wait in others, and offers all projects', /\{elsewhere\} \{elsewhere === 1 \? 'thing' : 'things'\} in other projects\./.test(src('../attention/route.tsx')) && /show all projects/.test(src('../attention/route.tsx')));

console.log('\n19 · All projects shows when it is on (Amendment 240)');
check('both switches and the navigator\'s row say ✓ All projects when on', /\{allProjects \? '✓ All projects' : 'All projects'\}/.test(src('./route.tsx')) && /\{allProjects \? '✓ All projects' : 'All projects'\}/.test(src('../attention/route.tsx')) && /\{selected === null \? '✓ All projects' : 'All projects'\}/.test(src('../shell/Navigator.tsx')));
check('and are filled sky with its edge, not a grey that read as off', [src('./actions.css'), src('../attention/attention.css'), src('../shell/shell.css')].every((c) => /background: color-mix\(in srgb, var\(--proj-sky\) 22%, transparent\);\s*border-color: var\(--proj-sky\);/.test(c)));

console.log('\n20 · a Fleet card keeps its buttons, … and edit project included (Amendment 241)');
const fcss = src('../fleet/fleet.css');
check('the spend line gives way, the buttons do not, and they wrap rather than leave the card', /\.fl-card-foot \{\s*flex-wrap: wrap;/.test(fcss) && /\.fl-card-spend \{\s*flex: 1 1 12ch;\s*min-width: 0;\s*overflow: hidden;\s*text-overflow: ellipsis;/.test(fcss) && /\.fl-card-actions \{[^}]*flex: none;/.test(fcss));
check('the card still has its … menu with ✎ edit project', /✎ edit project/.test(src('../fleet/card.tsx')) && /<CardMenu\s/.test(src('../fleet/card.tsx')));

console.log('\n21 · All projects on the Project screen too (Amendment 242)');
const pj = src('../fleet/project.tsx');
check('its own switch, kept as a setting, plainly on when on', /writeSetting\(PROJECTS_ALL_KEY, allProjects \? null : 'true'\)/.test(pj) && /\{allProjects \? '✓ All projects' : 'All projects'\}/.test(pj) && /\.pj-allswitch\.is-on \{[^}]*var\(--proj-sky\)/.test(src('../fleet/fleet.css')));
check('on, every project\'s jobs and lanes in the left menu\'s order; a project\'s name opens its own page', /<AllProjectsPage projects=\{ordered\}/.test(pj) && /<JobGroup\s/.test(pj.slice(pj.indexOf('function AllProjectsPage'))) && /writeSetting\(PROJECTS_ALL_KEY, null\);\s*openProject\(id\);/.test(pj));
check('and the switch sits on the one-project page too, to turn it on', /<div className="fl-panehead-r">\s*\{allSwitch\}/.test(pj));

console.log('\n22 · sort the items by #, name, status or priority (Amendment 243)');
const mk = (number: number, name: string, status: ActionItem['status'], priority: number): ActionItem => ({ ...item(number, status), name, priority });
const list = [mk(3, 'beta', 'closed', 2), mk(1, 'Gamma', 'new', 5), mk(4, 'alpha', 'active', 1), mk(2, 'delta', 'hold', 1)];
const sortedIds = (sort: Parameters<typeof sortItems>[1]) => sortItems(list, sort).map((i) => i.number).join();
check('your order is as given', sortedIds('order') === '3,1,4,2');
check('by #', sortedIds('number') === '1,2,3,4');
check('by name, as people read them', sortedIds('name') === '4,3,2,1');
check('by status: active, assigned, new, hold, closed', sortedIds('status') === '4,1,2,3');
check('by priority, P1 first, ties by #', sortedIds('priority') === '2,4,3,1');
check('a stored sort, or your order for anything else', itemSort('priority') === 'priority' && itemSort('nonsense') === 'order' && itemSort(null) === 'order');
const r22 = src('./route.tsx');
check('the menu is in the head, kept as a setting, and both views use it', /aria-label="sort the items"/.test(r22) && /writeSetting\(ACTIONS_SORT_KEY, e\.target\.value === 'order' \? null : e\.target\.value\)/.test(r22) && /sortItems\(visible, sort\)/.test(r22) && /sortItems\(g\.items, sort\)/.test(r22));
check('dragging only in unfiltered manual order, with the grip shown only then', /const canDrag = sort === 'order' && status === null/.test(r22) && /canDrag=\{canDrag\}/.test(r22) && /draggable=\{canDrag && !editing\}/.test(r22) && /\{canDrag && \(\s*<span className="ac-grip"/.test(r22));

console.log(
  failures === 0
    ? '\nAmendment 224 web verify: PASS — a group reads New, Active, Hold or Done from its items; an item is edited only while New or Assigned; groups by name, items in your order, dragged; given only to the project\'s own agents; the navigator lists them first, its sections alphabetical; 3 opens the screen, between Project and Agent.'
    : `\nAmendment 224 web verify: FAIL — ${failures} check(s) failed.`,
);
process.exit(failures === 0 ? 0 : 1);
