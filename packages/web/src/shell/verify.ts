/**
 * Shell verification — the project navigator, as a pure model.  (Amendment 66)
 *
 *   pnpm --filter @conductor/web exec tsx src/shell/verify.ts
 *
 * No daemon, no browser. `navtree.ts` decides what each project's submenus hold, in what
 * order, where a click goes and which nodes are open; Navigator.tsx only draws it. A
 * wrong answer here still draws a tidy panel — another project's agent under this one,
 * an amber heading over nothing, a folder that opens the wrong root, one submenu closing
 * another — so these are checked here rather than by eye.
 *
 * §7 (Amendment 69): the panel lists projects in the Fleet's order, for every Sort by,
 * from the same facts; and a drag in it writes your order and the `mine` sort.
 *
 * §8 (Amendment 86): a project's agents are grouped by job, newest first, headed by the
 * prompt on one line, with the worst dot and the sum of what waits; groups start open.
 *
 * §9 (Amendment 92): a project's folders open into their directories as a tree, sharing
 * the Files screen's own `useFileTree`; `navDirId` names each directory's node, and
 * `navFileLink` is the link a file row hands `navigate('files', …)`.
 *
 * §14 (Amendment 169): once an orchestrator has ended, its ended helpers fold into one row
 * after it; one still going or waiting on you stays out; the fold starts closed under its own
 * node, and every helper is still there.
 */

import type { Agent, Alert, FileNode, PendingRequest } from '@conductor/shared';
import { agentTabs } from '../agent/tabs.js';
import { readFileSync } from 'node:fs';
import { ORDER_KEY, SORTS, SORT_KEY, SORT_RANK, fleetSort, moveBefore, parseOrder, sortFacts, sortProjects } from '../fleet/order.js';
import { dirRoot, parseDirRoot } from '../files/tabs.js';
import { projectNeeds } from './describe.js';
import { NavFailureTag, NavTags, navTagWords, navTags } from './navtags.js';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { budgetOf, sumBudgets } from './autonomy.js';
import { allowanceStatus, type AllowanceSample } from './spend.js';
import { AllowanceGauge } from './AllowanceGauge.js';
import { Allowances } from './Allowances.js';
import {
  DETAILS_KEY,
  NAV_OPEN_KEY,
  NAV_TREE_KEY,
  currentProject,
  detailsShown,
  foldHelpers,
  foldLabel,
  foldOf,
  folderName,
  groupByJob,
  isOpen,
  jobLine,
  jobShown,
  meterTitle,
  navDirId,
  navDrop,
  navFileLink,
  navFoldId,
  navId,
  navJobId,
  navProjects,
  navShown,
  navTree,
  parseOpen,
  projectFolders,
  rightPanelFor,
  serializeOpen,
  toggleOpen,
} from './navtree.js';
import { AGENT_INSPECTOR, NAV_PANEL, PREVIEW_DOCK, PROJECT_COLUMN, PROJECT_DOCK, QUEUE_PANEL, panelMax, panelSize, storedPanel } from './panels.js';

let failures = 0;

function check(label: string, cond: boolean, detail = ''): void {
  if (cond) {
    console.log(`  ✓ ${label}`);
  } else {
    failures += 1;
    console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

const src = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8');

// ── fixtures ────────────────────────────────────────────────────────────────

const agent = (id: string, projectId: string, jobId: string, role: Agent['role'], status: Agent['status'] = 'working'): Agent => ({
  id,
  jobId,
  projectId,
  role,
  model: 'claude-opus-5',
  sdkSessionId: null,
  status,
  blockMode: null,
  costUsd: 0,
  inputTokens: 0,
  outputTokens: 0,
  dependsOn: [],
  autonomy: { mode: 'acceptEdits', allowedTools: [], disallowedTools: [], budgetUsd: null },
  startedAt: null,
  endedAt: null,
});

const request = (requestId: string, projectId: string, agentId: string, command: string): PendingRequest => ({
  requestId,
  projectId,
  jobId: 'j',
  agentId,
  agentRole: 'builder',
  projectName: projectId,
  kind: 'permission',
  blockMode: 'parked',
  createdAt: '2026-10-02T10:00:00Z',
  toolName: 'Bash',
  input: { command },
});

const alert = (id: string, projectId: string | null, agentIds: string[]): Alert => ({
  id,
  kind: 'failed',
  cause: 'max_turns',
  projectId,
  jobId: null,
  agentIds,
  since: '2026-10-02T10:00:00Z',
});

const projects = [
  { id: 'web', name: 'web-app', path: '/src/web-app', extraDirs: ['/src/lib', '/src/docs/'] },
  { id: 'api', name: 'api', path: '/src/api' },
];
const agents = [
  agent('a1', 'web', 'jOld', 'builder', 'done'),
  agent('a2', 'web', 'jNew', 'reviewer', 'working'),
  agent('a3', 'web', 'jNew', 'builder', 'queued'),
  agent('b1', 'api', 'jApi', 'builder', 'working'),
];
const jobs = [
  { id: 'jOld', createdAt: '2026-10-01T09:00:00Z', prompt: 'Add dark mode' },
  { id: 'jNew', createdAt: '2026-10-02T09:00:00Z', prompt: '  Fix the login\n\n  page   on Safari\n' },
  { id: 'jApi', createdAt: '2026-10-02T08:00:00Z', prompt: 'Speed up /search' },
];
const pending = [request('r1', 'web', 'a3', 'npm test'), request('r2', 'api', 'b1', 'rm -rf dist')];
const alerts = [alert('al1', 'web', ['a2']), alert('al2', null, ['a1', 'b1'])];

const tree = navTree(projects, agents, pending, alerts, jobs);
const web = tree.find((p) => p.id === 'web')!;
const api = tree.find((p) => p.id === 'api')!;

console.log('\n1 · each project lists its own agents, in the Agent tabs\' order');
{
  check('one node per project, in the order they came', tree.map((p) => p.id).join() === 'web,api');
  check("a project's agents are its own and nobody else's", web.agents.every((a) => ['a1', 'a2', 'a3'].includes(a.id)) && api.agents.map((a) => a.id).join() === 'b1');
  check(
    'newest job first, then the order they were made — as the Agent screen\'s tabs',
    web.agents.map((a) => a.id).join() === 'a2,a3,a1',
    web.agents.map((a) => a.id).join(),
  );
  check('a role that appears twice is numbered', web.agents.map((a) => a.label).join() === 'reviewer,builder 1,builder 2', web.agents.map((a) => a.label).join());
  const a3 = web.agents.find((a) => a.id === 'a3')!;
  check('an agent a request waits on shows blocked, with its count', a3.status === 'blocked' && a3.needs === 1, JSON.stringify(a3));
  const a1 = web.agents.find((a) => a.id === 'a1')!;
  check('an alert counts against the agents it names', a1.needs === 1 && a1.status === 'blocked', JSON.stringify(a1));
  check('an alert across projects counts against each agent it names', api.agents[0]!.needs === 2 && web.agents.find((a) => a.id === 'a1')!.needs === 1);
  check('each row carries its job, so a click can open it', web.agents.every((a) => a.jobId === agents.find((x) => x.id === a.id)!.jobId));
  const noJobs = navTree(projects, agents, [], []);
  check('without jobs the agents keep the order they were given', noJobs[0]!.agents.map((a) => a.id).join() === 'a1,a2,a3');
  check('with nothing waiting each agent keeps its own status', noJobs[0]!.agents.map((a) => a.status).join() === 'done,working,queued' && noJobs[0]!.agents.every((a) => a.needs === 0));
}

console.log('\n2 · Needs you lists only this project\'s, and lights only when something waits');
{
  check('the count is projectNeeds, the rule the projects list used', web.needs === projectNeeds('web', pending, alerts) && web.needs === 2, String(web.needs));
  check('one row per request and alert, requests first', web.needsRows.map((n) => n.key).join() === 'r:r1,a:al1', web.needsRows.map((n) => n.key).join());
  check('the count is the rows', tree.every((p) => p.needs === p.needsRows.length));
  check("another project's request is not here", !web.needsRows.some((n) => n.key === 'r:r2') && api.needsRows.map((n) => n.key).join() === 'r:r2');
  check('an alert with no project is under none of them (the rail still has it)', !tree.some((p) => p.needsRows.some((n) => n.key === 'a:al2')));
  check('a request opens Needs you on itself', JSON.stringify(web.needsRows[0]!.params) === JSON.stringify({ requestId: 'r1' }));
  check('an alert opens Needs you on itself', JSON.stringify(web.needsRows[1]!.params) === JSON.stringify({ alertId: 'al1' }));
  check('a request reads who, as its tab names it, then what it wants', web.needsRows[0]!.label === 'builder 1 · Bash · npm test', web.needsRows[0]!.label);
  check('an alert reads as its sentence', web.needsRows[1]!.label === 'reviewer ran out of turns', web.needsRows[1]!.label);
  const quiet = navTree(projects, agents, [], [])[0]!;
  check('nothing waiting: no count, no rows', quiet.needs === 0 && quiet.needsRows.length === 0);

  const nav = src('./Navigator.tsx');
  check('the heading is amber exactly when the count is above zero', /lit=\{needs > 0\}/.test(nav) && /is-need/.test(nav));
  check('and shows a count only then', /count=\{needs > 0 \? needs : null\}/.test(nav));
  check('a row opens Needs you with its own params', /navigate\(SCREEN\.attention, n\.params\)/.test(nav));
}

console.log('\n3 · Files lists the main folder first, then the referenced ones');
{
  check('main first, then in the order added', web.folders.map((f) => f.dir).join() === '/src/web-app,/src/lib,/src/docs/', web.folders.map((f) => f.dir).join());
  check('only the main one is marked main', web.folders.map((f) => f.main).join() === 'true,false,false');
  check('each is named by its last segment, trailing slash or not', web.folders.map((f) => f.name).join() === 'web-app,lib,docs', web.folders.map((f) => f.name).join());
  check('a project from an older daemon, with no extraDirs, has its main folder', api.folders.length === 1 && api.folders[0]!.main);
  check('each opens Files on its own root', web.folders.every((f) => f.root === dirRoot('web', f.dir) && parseDirRoot(f.root)?.dir === f.dir));
  const twice = projectFolders({ id: 'x', path: '/a', extraDirs: ['/b', '/a', '/b'] });
  check('a folder listed twice is shown once', twice.map((f) => f.dir).join() === '/a,/b', twice.map((f) => f.dir).join());
  check('a root path keeps a name', folderName('/') === '/' && folderName('C:\\src\\app') === 'app');
  const nav = src('./Navigator.tsx');
  check('a folder opens and closes, as FolderNode, rather than jumping straight to Files', /function FolderNode/.test(nav) && !/navigate\(SCREEN\.files, \{ jobId: f\.root \}\)/.test(nav));
  check('open, it fetches its tree with the Files screen\'s own hook', /useFileTree\(root\)/.test(nav));
}

console.log('\n4 · every node opens and closes on its own');
{
  const ids = ['p:web', 'p:web:agents', 'p:web:needs', 'p:web:files'];
  check('node ids are p:<id> and p:<id>:<part>', [navId('web'), navId('web', 'agents'), navId('web', 'needs'), navId('web', 'files')].join() === ids.join());

  let open = parseOpen(null);
  open = toggleOpen(open, navId('web'));
  open = toggleOpen(open, navId('web', 'agents'));
  open = toggleOpen(open, navId('api'));
  open = toggleOpen(open, navId('api', 'needs'));
  check('opening several keeps them all open', ['p:web', 'p:web:agents', 'p:api', 'p:api:needs'].every((id) => isOpen(open, id)));
  const after = toggleOpen(open, navId('web', 'files'));
  check("opening one doesn't close another, in its project or any other", ['p:web', 'p:web:agents', 'p:api', 'p:api:needs', 'p:web:files'].every((id) => isOpen(after, id)));
  const closed = toggleOpen(after, navId('web'));
  check('closing a project leaves its submenus as they were, for when it opens again', !isOpen(closed, 'p:web') && isOpen(closed, 'p:web:agents') && isOpen(closed, 'p:web:files'));
  check('toggling never changes the set it was given', isOpen(open, 'p:web') && !isOpen(open, 'p:web:files'));
  check('toggling twice is where it started', [...toggleOpen(toggleOpen(open, 'p:web:needs'), 'p:web:needs')].sort().join() === [...open].sort().join());

  check('the set survives a round trip through the setting', [...parseOpen(serializeOpen(after))].sort().join() === [...after].sort().join());
  check('nothing open removes the setting', serializeOpen(new Set()) === null);
  const broken: (string | null)[] = [null, '', '{', 'null', '"p:web"', '{"p:web":true}', '42'];
  check('a missing or broken setting is nothing open, never a throw', broken.every((raw) => parseOpen(raw).size === 0));
  check('stray non-strings in the array are dropped, the rest kept', [...parseOpen('[1, "p:web", null, "p:api:files"]')].join() === 'p:web,p:api:files');
  check('the keys are the ones the plan names', NAV_TREE_KEY === 'conductor.navTree' && NAV_OPEN_KEY === 'conductor.navOpen');
}

console.log('\n5 · the top bar\'s icons, and which project is highlighted');
{
  check('the navigator is up unless it was put away', navShown(null) && navShown('') && navShown('shown') && !navShown('hidden'));
  check('the right-panel icon is there on the Agent screen', rightPanelFor('agent') === 'conductor.agentDetails');
  check('and nowhere else, since nowhere else has a right panel', ['fleet', 'project', 'attention', 'files', 'preview', 'spawn', 'settings', 'diagnostics', ''].every((id) => rightPanelFor(id) === null));
  const agentSrc = src('../agent/agent.tsx');
  check("it toggles the setting the Agent screen's own button and `i` use", agentSrc.includes(`const DETAILS_KEY = '${DETAILS_KEY}';`));
  check('read the same way: shown unless hidden', detailsShown(null) && detailsShown('shown') && !detailsShown('hidden') && /useSetting\(DETAILS_KEY\) !== 'hidden'/.test(agentSrc));

  const r = (id: string, params: Record<string, string> = {}) => ({ id, params });
  check('the project the hash names is highlighted', currentProject(r('project', { projectId: 'api' }), agents, 'web') === 'api');
  check("on the Agent screen it's the open agent's project", currentProject(r('agent', { agentId: 'b1' }), agents, 'web') === 'api');
  check('with nothing named, the last one opened', currentProject(r('fleet'), agents, 'web') === 'web' && currentProject(r('agent', { agentId: 'gone' }), agents, 'web') === 'web');
  check('and none at all before anything was', currentProject(r(''), agents, undefined) === undefined);

  const shell = src('./shell.tsx');
  check('the update indicator opens Diagnostics at Build and has a text label', shell.includes("hrefFor('diagnostics', { section: 'build' })") &&
    shell.includes('data-tone={update.tone}') && shell.includes('{update.text}'));
  check('only Check now requests a GitHub check', src('../diagnostics/useBuild.ts').includes("manual ? api<Build>('/api/build/check'") &&
    src('../diagnostics/route.tsx').includes('refreshBuild(true)'));
  const body = shell.slice(shell.indexOf('<div className="sh-body">'));
  check('the shell draws the navigator before the screen, on every screen', /\{navUp && <Navigator \/>\}\s*<div className="sh-screen">/.test(body));
  check('both icons sit in the top bar', /<NavToggle \/>/.test(shell) && /<RightToggle screen=\{screen\} \/>/.test(shell));
  check('the right one follows the current screen through lib/nav', /useRoute\(\)\.id/.test(shell) && /onNavigate\(/.test(src('./Navigator.tsx')) && /currentRoute/.test(src('./Navigator.tsx')));
  check('the panel stays up when an agent is opened from it: nothing in it hides itself', !/writeSetting\(NAV_OPEN_KEY/.test(src('./Navigator.tsx')));
  check('the old project rail stays gone', !/<ProjectRail|function ProjectRail|sh-rail/.test(shell + src('./Navigator.tsx') + src('./shell.css')));
}

console.log('\n6 · the navigator is resizable like the other side panels (Amendment 34)');
{
  const room = 1280;
  check('it starts at the size it had', panelSize(NAV_PANEL, NAV_PANEL.fallback, room) === NAV_PANEL.fallback);
  check('it stops at its minimum', panelSize(NAV_PANEL, 10, room) === NAV_PANEL.min);
  check('it leaves the screen the larger share', panelMax(NAV_PANEL, room) <= room * 0.5);
  check('junk stored is the fallback', [null, '', 'wide', '0', '-5'].every((raw) => storedPanel(NAV_PANEL, raw) === NAV_PANEL.fallback));
  const keys = [NAV_PANEL, AGENT_INSPECTOR, QUEUE_PANEL, PROJECT_COLUMN, PROJECT_DOCK, PREVIEW_DOCK].map((p) => p.key);
  check('it is kept under its own key', new Set(keys).size === keys.length);

  const css = src('./shell.css');
  const at = css.indexOf('.sh-nav {');
  const rule = at < 0 ? '' : css.slice(at, css.indexOf('}', at));
  check('the CSS width before a drag is the fallback', new RegExp(`\\n\\s*width:\\s*${NAV_PANEL.fallback}px;`).test(rule), rule);
  check("the Splitter draws its edge, so the panel doesn't draw another", rule !== '' && !/border-(left|right)/.test(rule));
  const nav = src('./Navigator.tsx');
  const split = nav.indexOf('<Splitter');
  check('it is sized by its own panel, and drags the right way', nav.includes('usePanel(NAV_PANEL)') && split >= 0 && nav.slice(split, nav.indexOf('/>', split)).includes('grow={1}'));
  check('colours are tokens, never hex', !/#[0-9a-fA-F]{3,8}\b/.test(css));
  check('kept in settings, never localStorage', !/localStorage\./.test(nav + src('./navtree.ts') + src('./shell.tsx')));
  check('its toggles say whether they are open', (nav.match(/aria-expanded=/g) ?? []).length >= 2);
}

console.log("\n7 · the projects come in the Fleet's order, and a drag sets yours (Amendment 69)");
{
  const at = (createdAt: string) => ({ createdAt });
  const ps = [
    { id: 'p1', name: 'delta', ...at('2026-09-01T00:00:00Z') },
    { id: 'p2', name: 'alpha', ...at('2026-09-03T00:00:00Z') },
    { id: 'p3', name: 'charlie', ...at('2026-09-02T00:00:00Z') },
    { id: 'p4', name: 'bravo', ...at('2026-09-04T00:00:00Z') },
  ];
  const as: Agent[] = [
    { ...agent('x1', 'p1', 'j1', 'builder', 'failed'), costUsd: 1.5, startedAt: '2026-10-01T08:00:00Z', endedAt: '2026-10-01T09:00:00Z' },
    { ...agent('x2', 'p1', 'j1', 'reviewer', 'done'), costUsd: 0.25, startedAt: '2026-10-01T07:00:00Z', endedAt: null },
    { ...agent('x3', 'p2', 'j2', 'builder', 'working'), costUsd: 0.5, startedAt: '2026-10-02T09:00:00Z', endedAt: null },
    { ...agent('x4', 'p2', 'j2', 'tester', 'working'), costUsd: 0.5, startedAt: null, endedAt: null },
    { ...agent('x5', 'p3', 'j3', 'builder', 'paused'), costUsd: 4, startedAt: '2026-09-30T00:00:00Z', endedAt: null },
  ];
  const wait = [request('q1', 'p3', 'x5', 'make')];

  // sortFacts is what fleet.tsx's useMemo computed, moved verbatim.
  const facts = sortFacts(ps, as, wait);
  const f = (id: string) => JSON.stringify(facts.get(id));
  check('one entry per project, agents or none', facts.size === ps.length);
  check("rank is the project's worst agent", facts.get('p1')!.rank === SORT_RANK.failed && facts.get('p2')!.rank === SORT_RANK.working, f('p1'));
  check('a live request outranks everything: -1', facts.get('p3')!.rank === -1, f('p3'));
  check('no agents is done, nothing working, never active, nothing spent', f('p4') === JSON.stringify({ rank: SORT_RANK.done, working: 0, lastActive: 0, spend: 0 }), f('p4'));
  check('working counts the working agents', facts.get('p2')!.working === 2 && facts.get('p1')!.working === 0);
  check('last active is the latest start or end of any of its agents', facts.get('p1')!.lastActive === Date.parse('2026-10-01T09:00:00Z') && facts.get('p2')!.lastActive === Date.parse('2026-10-02T09:00:00Z'), f('p1'));
  check('spend is the sum of its agents', facts.get('p1')!.spend === 1.75 && facts.get('p2')!.spend === 1 && facts.get('p3')!.spend === 4, f('p1'));
  check('worst first: blocked, failed, working, queued, paused, stopped, done', ['blocked', 'failed', 'working', 'queued', 'paused', 'stopped', 'done'].every((st, i) => SORT_RANK[st as Agent['status']] === i));

  // The Fleet's own path: fleetSort over the raw setting, then sortProjects over sortFacts.
  const fleet = (rawSort: string | null, rawOrder: string | null) => {
    const order = parseOrder(rawOrder);
    return sortProjects(ps, fleetSort(rawSort, order), order, sortFacts(ps, as, wait)).map((p) => p.id).join();
  };
  const mine = JSON.stringify(['p4', 'p2']);
  for (const s of SORTS) {
    for (const rawOrder of [null, mine]) {
      const nav = navProjects(ps, s.id, rawOrder, as, wait).map((p) => p.id).join();
      check(`"${s.label}"${rawOrder ? ' with an order' : ''}: the panel's order is the Fleet's`, nav === fleet(s.id, rawOrder), `${nav} vs ${fleet(s.id, rawOrder)}`);
    }
  }
  const ids = (rawSort: string | null, rawOrder: string | null = null) => navProjects(ps, rawSort, rawOrder, as, wait).map((p) => p.id).join();
  check('needs you first: the waiting one, then the failure, then working, then the rest', ids('attention') === 'p3,p1,p2,p4', ids('attention'));
  check('name: A to Z', ids('name') === 'p2,p4,p3,p1', ids('name'));
  check('my order: yours first, the rest after in the order they came', ids('mine', mine) === 'p4,p2,p1,p3', ids('mine', mine));
  check('newest: the project added last first', ids('added') === 'p4,p2,p3,p1', ids('added'));
  check('no sort picked: needs you first, or mine once there is an order', ids(null) === ids('attention') && ids(null, mine) === ids('mine', mine) && ids('junk', mine) === ids('mine', mine));
  check('a different Sort by is a different panel', ids('name') !== ids('attention'));
  const t = navTree(navProjects(ps.map((p) => ({ ...p, path: `/src/${p.id}` })), 'name', null, as, wait), as, wait, []);
  check('navTree keeps the order it is given', t.map((p) => p.id).join() === ids('name'), t.map((p) => p.id).join());

  // A drag, as a Fleet drag: moveBefore over what is shown, then the sort that shows it.
  const shownNow = navProjects(ps, 'attention', null, as, wait);
  const drop = navDrop(shownNow, 'p4', 'p1');
  check("dropping one on another is moveBefore over what's shown", JSON.stringify(drop?.order) === JSON.stringify(moveBefore(shownNow, 'p4', 'p1')) && drop!.order.join() === 'p3,p4,p1,p2', drop?.order.join());
  check("and switches the sort to 'mine'", drop?.sort === 'mine');
  check('so the panel then shows exactly that order', ids(drop!.sort, JSON.stringify(drop!.order)) === drop!.order.join());
  check('dropping below the last one puts it at the end', navDrop(shownNow, 'p3', null)?.order.join() === 'p1,p2,p4,p3');
  check('dropping one on itself, or one not shown, writes nothing', navDrop(shownNow, 'p1', 'p1') === null && navDrop(shownNow, 'gone', 'p1') === null);

  const nav = src('./Navigator.tsx');
  const fl = src('../fleet/fleet.tsx');
  check('the panel reads the Fleet\'s two settings', /useSetting\(SORT_KEY\)/.test(nav) && /useSetting\(ORDER_KEY\)/.test(nav) && SORT_KEY === 'conductor.fleetSort' && ORDER_KEY === 'conductor.fleetOrder');
  check('and orders its tree by navProjects', /navProjects\(projects, rawSort, rawOrder, agents, pending, spent\)/.test(nav) && /navTree\(ordered,/.test(nav));
  check("a drop writes your order and the sort, as the Fleet's place() does", /writeSetting\(ORDER_KEY, JSON\.stringify\(w\.order\)\)/.test(nav) && /writeSetting\(SORT_KEY, w\.sort\)/.test(nav) && /navDrop\(ordered,/.test(nav));
  check('a project row drags with HTML5 drag, as a Fleet card does', /draggable/.test(nav) && /onDragStart=/.test(nav) && /onDragOver=/.test(nav) && /onDrop=/.test(nav));
  check('fleet.tsx builds its facts with sortFacts, not its own loop', /useMemo\(\(\) => sortFacts\(projects, agents, pending, spent\)/.test(fl) && !/SORT_RANK/.test(fl));
  check('and sorts as the panel does', /fleetSort\(useSetting\(SORT_KEY\), order\)/.test(fl) && /sortProjects\(projects, sort, order, facts\)/.test(fl));
  const css = src('./shell.css');
  check('the drag cue is drawn, never in amber', /\.sh-nav-proj\.is-drop\s*\{/.test(css) && /\.sh-nav-proj\.is-dragging\s*\{/.test(css) && !/is-drop[^}]*--need/.test(css));
}

console.log('\n8 · a project\'s agents are grouped by job (Amendment 86)');
{
  check('job groups are alphabetical by displayed heading', web.jobs.map((j) => j.id).join() === 'jOld,jNew' && api.jobs.map((j) => j.id).join() === 'jApi', web.jobs.map((j) => j.id).join());
  check(
    'each group displays its agents alphabetically',
    web.jobs[0]!.agents.map((a) => a.id).join() === 'a1' &&
      web.jobs[1]!.rows.map((row) => row.kind === 'agent' ? row.agent.label : row.fold.label).join() === 'builder 1,reviewer',
  );
  check('a group is headed by its prompt, on one line', web.jobs[0]!.label === 'Add dark mode' && web.jobs[1]!.label === 'Fix the login page on Safari', JSON.stringify(web.jobs[1]!.label));
  const named = groupByJob(web.agents, jobs.map((j) => (j.id === 'jNew' ? { ...j, name: 'Full Stack' } : j)));
  check('a launched stack name replaces its prompt as the group heading', named.find((j) => j.id === 'jNew')?.label === 'Full Stack');
  check('jobLine folds every run of whitespace, newlines too, and trims', jobLine(' a\n\tb  c \n') === 'a b c' && jobLine('') === '');
  check('a group counts what waits on you across its agents', web.jobs[0]!.needs === 1 && web.jobs[1]!.needs === 2 && api.jobs[0]!.needs === 2);
  const calm = navTree(projects, agents, [], [], jobs)[0]!;
  check("a group's dot is its unhappiest agent's", calm.jobs[0]!.status === 'done' && calm.jobs[1]!.status === 'working', calm.jobs.map((j) => j.status).join());
  const failed = groupByJob([{ id: 'x', jobId: 'j', label: 'x', status: 'done', needs: 0, toRead: false, orchestrator: false, budget: null, paused: null }, { id: 'y', jobId: 'j', label: 'y', status: 'failed', needs: 0, toRead: false, orchestrator: false, budget: null, paused: null }, { id: 'z', jobId: 'j', label: 'z', status: 'working', needs: 0, toRead: false, orchestrator: false, budget: null, paused: null }], []);
  check('a failure outranks working, by the Fleet\'s SORT_RANK', failed.length === 1 && failed[0]!.status === 'failed' && SORT_RANK.failed < SORT_RANK.working);
  check('a project with one job still gets its group', api.jobs.length === 1 && api.jobs[0]!.agents.length === 1);
  const unknown = navTree(projects, agents, [], [])[0]!;
  check("a job it wasn't told about is headed by its id", unknown.jobs.map((j) => j.label).join() === 'jNew,jOld', unknown.jobs.map((j) => j.label).join());
  check('a project with no agents has no groups', navTree([{ id: 'e', name: 'e', path: '/e' }], agents, [], [], jobs)[0]!.jobs.length === 0);
  const marked = navTree(projects, agents, [], [], jobs, new Set(['jOld']))[0]!;
  check('a job that finished and you have not seen says so on its group (Amendment 87)', marked.jobs.find((j) => j.id === 'jOld')!.finished && !marked.jobs.find((j) => j.id === 'jNew')!.finished);
  check('and none does when it is not told of any', calm.jobs.every((j) => !j.finished));
  // Amendment 193 (of 105): an agent's own tag is "its latest reply, not ticked read".
  const readRows = navTree(projects, agents, [], [], jobs, new Set(), new Set(['a1', 'a2']))[0]!;
  check('an agent whose latest reply you have not ticked says to read on its row (Amendment 193)', readRows.agents.find((a) => a.id === 'a1')!.toRead);
  check('and so does one that is working again, since only the tick marks it', readRows.agents.find((a) => a.id === 'a2')!.toRead && agents.find((a) => a.id === 'a2')!.status !== 'done');
  check('without any to read no row says so, done or not', calm.agents.every((a) => !a.toRead) && calm.agents.some((a) => a.status === 'done'));
  check('the navigator reads the agents to read, not the unseen ones', /const toRead = useToRead\(\)/.test(src('./Navigator.tsx')) && !/useUnseenAgents/.test(src('./Navigator.tsx')));
  const navSrc = src('./Navigator.tsx');
  // Amendment 194: the group draws its headline, the Fleet card's rule, which says finished from the unseen jobs.
  check(
    'the navigator marks it from the unseen jobs, never in amber',
    /navTree\(ordered, agents, pending, alerts, jobs, finished, toRead\)/.test(navSrc) &&
      /<NavTags tags=\{job\.tags\} needs=\{job\.needs\} hideFailure \/>/.test(navSrc) &&
      marked.jobs.find((j) => j.id === 'jOld')!.tags.some((t) => t.word === 'finished' && t.tone === 'done') &&
      marked.jobs.every((j) => j.tags.every((t) => t.tone !== 'need')),
  );

  const id = navJobId('web', 'jNew');
  check('a group is p:<id>:job:<jobId>', id === 'p:web:job:jNew');
  check('a group starts open: nothing stored shows it', jobShown(parseOpen(null), id));
  const closed = toggleOpen(parseOpen(null), id);
  check('one toggle closes it, a second opens it again', !jobShown(closed, id) && jobShown(toggleOpen(closed, id), id));
  check('closing a group touches no other node', jobShown(closed, navJobId('web', 'jOld')) && !isOpen(closed, navId('web', 'agents')) && closed.size === 1);
  check('a closed group survives the setting', !jobShown(parseOpen(serializeOpen(closed)), id));

  const nav = src('./Navigator.tsx');
  check('the Agents submenu draws the groups, not a flat list', /project\.jobs\.map\(/.test(nav) && !/project\.agents\.map\(/.test(nav));
  check('a group opens by jobShown on navJobId, through the same toggle', /jobShown\(open, id\)/.test(nav) && /navJobId\(project\.id, job\.id\)/.test(nav) && /onClick=\{\(\) => toggle\(id\)\}/.test(nav));
  check("a group's head has the dot, the prompt, the count and what waits", /<Dot status=\{job\.status\} \/>/.test(nav) && /\{job\.label\}/.test(nav) && /\{job\.agents\.length\}/.test(nav) && /job\.needs > 0 && <span className="sh-nav-need">/.test(nav));
  const css = src('./shell.css');
  check('the group head is drawn, and not in amber', /\.sh-nav-jhead\s*\{/.test(css) && !/\.sh-nav-jhead[^}]*--need/.test(css));
}

{
  const nav = readFileSync(new URL('./Navigator.tsx', import.meta.url), 'utf8');
  check("the navigator's + adds a project, on Fleet's form, not new work (Amendment 71)", /navigate\(SCREEN\.fleet, \{ add: '1' \}\)/.test(nav) && !/openSpawn\(\)/.test(nav));
}

console.log('\n9 · Files opens into a folder\'s directories as a tree (Amendment 92)');
{
  check('a folder\'s own node is navDirId with no path', navDirId('web', 'root', '') === 'p:web:files:root:');
  check('format: p:<projectId>:files:<root>:<path>', navDirId('p1', 'r1', 'src/app') === 'p:p1:files:r1:src/app');

  check(
    'a different project never shares an id with another, root and path held equal',
    navDirId('p1', 'r', 'a/b') !== navDirId('p2', 'r', 'a/b'),
  );
  check(
    'a different root never shares an id with another, project and path held equal',
    navDirId('p1', 'r1', 'a/b') !== navDirId('p1', 'r2', 'a/b'),
  );
  check(
    'a different path never shares an id with another, project and root held equal',
    navDirId('p1', 'r', 'a') !== navDirId('p1', 'r', 'a/b') && navDirId('p1', 'r', 'a') !== navDirId('p1', 'r', 'b'),
  );
  check("a folder's own node and one of its directories never collide", navDirId('p1', 'r', '') !== navDirId('p1', 'r', 'a'));

  check('a file row\'s link is the root as jobId, and the file\'s own path', JSON.stringify(navFileLink('root', 'src/app.ts')) === JSON.stringify({ jobId: 'root', path: 'src/app.ts' }));
  check(
    "that link is exactly what a #files deep link, and applyLink, read for a file (files/tabs.ts)",
    Object.keys(navFileLink('r', 'p')).sort().join() === 'jobId,path',
  );

  const nav = src('./Navigator.tsx');
  const tabs = src('../files/tabs.ts');
  check("FolderNode and the top of its tree share one node id, path ''", /navDirId\(project\.id, folder\.root, ''\)/.test(nav));
  check('a directory under it is named by its own root-relative path', /navDirId\(projectId, root, kid\.path\)/.test(nav));
  check('a file row navigates with navFileLink, through SCREEN.files', /navigate\(SCREEN\.files, navFileLink\(root, kid\.path\)\)/.test(nav));
  check('folders and files alike open and close by the same toggle every other nav node uses', /onClick=\{\(\) => toggle\(id\)\}/.test(nav));
  check('every toggle says whether it is open', /aria-expanded=\{shown\}/.test(nav));
  check('the tree is fetched with the Files screen\'s own hook, not a second one', /import \{[^}]*\buseFileTree\b[^}]*\} from '\.\.\/files\/useWorkspace\.js'/.test(nav) && /useFileTree\(root\)/.test(nav));
  check('no change marks: nothing here reads a node\'s change', !/kid\.change|node\.change/.test(nav));
  check('applyLink reads the same shape a file row sends', /path\s*\?\s*openTab\(s, jobId, path, now, keep\)/.test(tabs));
}

console.log('\n10 · the carry-through: filled marks and a nested repo\'s branch (Amendment 94)');
{
  const nav = src('./Navigator.tsx');
  const css = src('./shell.css');

  const rule = (c: string, selector: string): string => {
    const i = c.indexOf(`${selector} {`);
    return i === -1 ? '' : c.slice(i, c.indexOf('}', i));
  };

  check(
    "an agent row's own tag is filled live while working, filled done while its reply is to read (Amendments 105, 193)",
    /a\.status === 'working' && <span className="sh-nav-tag is-live">working<\/span>/.test(nav) &&
      /a\.toRead && <span className="sh-nav-tag is-done">to read<\/span>/.test(nav) &&
      !/a\.finished/.test(nav) &&
      !/a\.status === 'done' && <span className="sh-nav-tag is-done">/.test(nav),
  );
  // Amendment 194: the group's tag is its headline, "N working" in the same filled is-live, drawn by NavTags.
  check(
    "a job's group gets the same filled working tag when nothing has finished yet",
    /<NavTags tags=\{job\.tags\} needs=\{job\.needs\} hideFailure \/>/.test(nav) &&
      /className=\{`sh-nav-tag is-\$\{t\.tone\}`\}/.test(src('./navtags.tsx')) &&
      navTree(projects, agents, [], [], jobs)[0]!.jobs.find((j) => j.id === 'jNew')!.tags.map((t) => `${t.word}/${t.tone}`).join() === '1 working/live',
  );
  check(
    '.sh-nav-tag.is-live and .is-done are filled the same way .ui-tag.t-live/.t-done are (Amendment 93) — reused tokens, nothing invented',
    /background:\s*var\(--live\)/.test(rule(css, '.sh-nav-tag.is-live')) &&
      /font-weight:\s*700/.test(rule(css, '.sh-nav-tag.is-live')) &&
      /background:\s*var\(--done\)/.test(rule(css, '.sh-nav-tag.is-done')) &&
      /font-weight:\s*700/.test(rule(css, '.sh-nav-tag.is-done')),
  );
  check(
    'a nested repo\'s branch shows beside its folder in FileRows, "detached" when there is none',
    /kid\.repo && <span className="sh-nav-repo">⑂ \{kid\.repo\.branch \?\? 'detached'\}<\/span>/.test(nav),
  );
}

console.log('\n11 · an orchestrator wears the Agent tab\'s mark in the navigator too (Amendment 142)');
{
  // An orchestrated stack: the orchestrator with two roles listed, one helper started, and a plain agent beside it.
  const orch: Agent = { ...agent('o1', 'web', 'jP', 'orchestrator'), pipelineRoles: ['developer', 'reviewer'] };
  const helper: Agent = { ...agent('h1', 'web', 'jP', 'developer'), parentId: 'o1' };
  // An orchestrator whose stack is one agent: nothing to mark (Amendment 128, `showsOrchestrator`).
  const alone: Agent = { ...agent('o2', 'api', 'jQ', 'orchestrator'), pipelineRoles: [] };
  const all = [...agents, orch, helper, alone];
  const t = navTree(projects, all, [], [], [...jobs, { id: 'jP', createdAt: '2026-10-03T09:00:00Z', prompt: 'Run it' }]);
  const row = (id: string) => t.flatMap((p) => p.agents).find((a) => a.id === id)!;
  check('the orchestrator\'s row is marked', row('o1').orchestrator === true);
  check('its helper is not, nor a plain agent, nor an orchestrator with nothing listed', !row('h1').orchestrator && !row('a1').orchestrator && !row('o2').orchestrator && !row('b1').orchestrator);
  check('it is the Agent tab\'s own answer, for every agent', t.every((p) => p.agents.every((a) => a.orchestrator === agentTabs(all, p.id, ['jP', 'jNew', 'jApi', 'jOld'], [], []).find((x) => x.id === a.id)!.orchestrator)));
  check('a job\'s group carries the same rows, mark and all', t[0]!.jobs.find((j) => j.id === 'jP')!.agents.find((a) => a.id === 'o1')!.orchestrator);

  const nav = src('./Navigator.tsx');
  const tab = src('../agent/agent.tsx');
  check('the row draws the mark the Agent tab draws, OrchestratorMark short', /\{a\.orchestrator && <OrchestratorMark short \/>\}/.test(nav) && /\{t\.orchestrator && <OrchestratorMark short \/>\}/.test(tab));
  check('and its title says what the tab\'s says', /a\.orchestrator \? ' · orchestrator: starts the others' : ''/.test(nav) && /t\.orchestrator \? ' · orchestrator: starts the others' : ''/.test(tab));
  check('the mark comes from shell/ui.tsx, so its own title is the one every screen shows', /import \{[^}]*OrchestratorMark[^}]*\} from '\.\/ui\.js';/.test(nav));
}

console.log('\n12 · each agent row has its budget meter, and a job row the sum (Amendment 140)');
{
  const DAY = '2032-03-04';
  const spent = (a: Agent, usd: number, budgetUsd: number | null, tokens?: { spent: number; budget: number }): Agent => ({
    ...a,
    spentToday: { day: DAY, usd, tokens: tokens?.spent ?? 0 },
    autonomy: { ...a.autonomy, budgetUsd, ...(tokens ? { budgetTokens: tokens.budget } : {}) },
  });
  const ps = [{ id: 'm', name: 'meters', path: '/src/m' }];
  const as = [
    spent(agent('m1', 'm', 'jm', 'builder'), 5, 25), // 20%: ok
    spent(agent('m2', 'm', 'jm', 'reviewer'), 20, 25), // 80%: warn
    spent(agent('m3', 'm', 'jm', 'tester'), 0, null), // no budget
    spent(agent('n1', 'm', 'jn', 'builder'), 0, null), // a job with no budgets at all
    spent(agent('t1', 'm', 'jt', 'builder'), 0, null, { spent: 480_000, budget: 500_000 }), // 96% of a token budget: over
  ];
  const js = [
    { id: 'jm', createdAt: '2032-03-04T10:00:00Z', prompt: 'meters' },
    { id: 'jn', createdAt: '2032-03-04T09:00:00Z', prompt: 'none' },
    { id: 'jt', createdAt: '2032-03-04T08:00:00Z', prompt: 'tokens' },
  ];
  const [m] = navTree(ps, as, [], [], js, new Set(), new Set(), DAY);
  const row = (id: string) => m!.agents.find((a) => a.id === id)!;
  const group = (id: string) => m!.jobs.find((j) => j.id === id)!;

  check("an agent row's meter is the Fleet lane's own figure: budgetOf, the same day", JSON.stringify(row('m1').budget) === JSON.stringify(budgetOf(as[0]!, DAY)) && row('m1').budget?.tone === 'ok');
  check('the same tones: green under 75%, yellow from it, red from 95%', row('m1').budget?.tone === 'ok' && row('m2').budget?.tone === 'warn' && row('t1').budget?.tone === 'over', [row('m1'), row('m2'), row('t1')].map((r) => r.budget?.tone).join());
  check('an agent with no budget has no meter', row('m3').budget === null && row('n1').budget === null);
  check("a job's meter is its agents' summed: $25 of $50, 50%, and the one without a budget adds nothing", group('jm').budget?.spent === 25 && group('jm').budget?.cap === 50 && group('jm').budget?.pct === 50 && group('jm').budget?.tone === 'ok', JSON.stringify(group('jm').budget));
  check('a job none of whose agents has a budget has none', group('jn').budget === null);
  check('a job of token budgets sums in tokens, and reads red as its agent does', group('jt').budget?.unit === 'tokens' && group('jt').budget?.tone === 'over' && group('jt').budget?.cap === 500_000);
  check('dollars and tokens are never added: with any dollar budget, the sum is of those', sumBudgets([budgetOf(as[0]!, DAY), budgetOf(as[4]!, DAY)])?.unit === 'usd' && sumBudgets([budgetOf(as[0]!, DAY), budgetOf(as[4]!, DAY)])?.cap === 25);
  check('and a sum of nothing is nothing', sumBudgets([]) === null && sumBudgets([null, null]) === null);
  check('a stale day stamp reads nothing spent, as the lane does', navTree(ps, as, [], [], js, new Set(), new Set(), '2032-03-05')[0]!.agents.find((a) => a.id === 'm2')!.budget?.spent === 0);
  check(
    'the hover says the figure, its unit, and what over means',
    meterTitle(row('m2').budget!, "builder's daily budget") === "builder's daily budget: $20.00 of $25.00 today, 80%" &&
      meterTitle(row('t1').budget!, 'x') === 'x: 480k tokens of 500k tokens today, 96%' &&
      /over it; a warning only, nothing stops$/.test(meterTitle(budgetOf(spent(agent('o', 'm', 'jm', 'builder'), 30, 25), DAY)!, 'x')),
    meterTitle(row('t1').budget!, 'x'),
  );
  check('and it names no ceiling, since there is none (Amendment 180): $75 of $25 is only over', budgetOf(spent(agent('o', 'm', 'jm', 'builder'), 75, 25), DAY)?.state === 'over' && !/stops at|ceiling/.test(meterTitle(budgetOf(spent(agent('o', 'm', 'jm', 'builder'), 75, 25), DAY)!, 'x')));

  const nav = src('./Navigator.tsx');
  const css = src('./shell.css');
  check(
    "the rows draw the Fleet's pj-meter with its data-tone, on the agent row and the job's heading",
    /className="pj-meter sh-nav-meter" data-tone=\{budget\.tone\}/.test(nav) &&
      /<NavMeter budget=\{a\.budget\}/.test(nav) &&
      /<NavMeter budget=\{job\.budget\}/.test(nav) &&
      /if \(!budget\) return null;/.test(nav),
  );
  check('the Fleet\'s stylesheet is loaded with the panel, so its tones are there on every screen', /import '\.\.\/fleet\/fleet\.css';/.test(nav));
  const i = css.indexOf('.pj-meter.sh-nav-meter {');
  const rule = i === -1 ? '' : css.slice(i, css.indexOf('}', i));
  check('the panel only sizes it: no colour of its own, so the tones are the Fleet\'s tokens', rule !== '' && !/#|rgb|hsl|background|color/.test(rule), rule);
}

console.log('\n13 · a file or folder in the navigator can be renamed and deleted (Amendment 165)');
{
  const nav = src('./Navigator.tsx');
  const css = src('./shell.css');
  check('the verbs are labelled, with their keys in the title', /title=\{`Rename \$\{node\.path\} \(F2\)`\}\s*aria-label=\{`Rename \$\{node\.path\}`\}/.test(nav) && /title=\{`Delete \$\{node\.path\} \(Delete\)`\}\s*aria-label=\{`Delete \$\{node\.path\}`\}/.test(nav));
  check('a file row has them beside its button, as a folder row has its +', /\{row\}\s*<EditButtons node=\{kid\} edit=\{edit\} \/>/.test(nav) && /<div className="sh-nav-file" key=\{`f:\$\{kid\.path\}`\}>\s*<div className="sh-nav-dirrow">/.test(nav));
  check('a folder row has them after its +', /<AddButton dir=\{kid\.path\} label=\{kid\.path\} add=\{add\} \/>\s*<EditButtons node=\{kid\} edit=\{edit\} \/>/.test(nav));
  check("a project's folder itself has neither, as the Files tree's root has neither", /<AddButton dir="" label=\{folder\.name\} add=\{add\} \/>\s*<\/div>/.test(nav));
  const { onDisk } = await import('../files/deleting.js');
  const gone: FileNode = { path: 'x.md', name: 'x.md', type: 'file', change: { added: 0, removed: 1, created: false, at: '', deleted: true } };
  check('a file only git still lists has neither, asked of deleting.ts rather than read here', !onDisk(gone) && onDisk({ ...gone, change: undefined }) && /const here = onDisk\(kid\);/.test(nav) && /return here \? \(/.test(nav));
  check("rename is the Files tree's: its box in the row's place, renameEntry, then followRename", /kind=\{node\.type === 'dir' \? 'rename-dir' : 'rename-file'\}/.test(nav) && /const done = await renameEntry\(folder\.root, from, to\);\s*followRename\(folder\.root, done\.from, done\.to\);/.test(nav));
  check("delete is the Files tree's DeleteConfirm, which closes the tabs it took", /import \{ DeleteConfirm \} from '\.\.\/files\/DeleteConfirm\.js';/.test(nav) && /<DeleteConfirm key=\{node\.path\} root=\{root\} node=\{edit\.deleting\}/.test(nav));
  check('F2 renames the focused row, and Delete or ⌘⌫ deletes it', /if \(e\.key === 'F2'\) edit\.rename\(node\.path\);\s*else if \(e\.key === 'Delete' \|\| \(e\.key === 'Backspace' && e\.metaKey\)\) edit\.remove\(node\);/.test(nav) && (nav.match(/onKeyDown=\{[^}]*editKeys\(e, kid, edit\)/g) ?? []).length === 2);
  check('one box at a time: the + puts a rename or a confirm away, and they the +', /open: \(dir\) => \{\s*edit\.done\(\);/.test(nav) && /rename: \(path\) => \{\s*setAt\(null\);/.test(nav) && /remove: \(node\) => \{\s*setAt\(null\);/.test(nav));
  const ours = css.slice(css.indexOf('Rename (✎) and delete (⌫) beside a file or folder'));
  check('delete turns to --fail as in Files, in existing tokens only', /\.sh-nav-del:hover,\s*\.sh-nav-del:focus-visible \{\s*color: var\(--fail\);/.test(ours) && !/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/.test(ours.slice(0, ours.indexOf('/* ── status bar'))));

  // A file dragged from the Files tree passes over the navigator on its way; a project's
  // drag passes over the Files tree. Neither is taken for the other.
  check("a project's drag ignores any other drag: every target returns before taking it", (nav.match(/if \(drag\.dragging === null\) return;/g) ?? []).length === 2 && (nav.match(/if \(!dragging\) return;/g) ?? []).length === 2);
  check('and only a project row sets what is being dragged', (nav.match(/drag\.start\(/g) ?? []).length === 1 && /drag\.start\(project\.id\);/.test(nav) && !/MOVE_MIME|x-conductor-path/.test(nav));
  const { canDrop } = await import('../files/moving.js');
  check("and a project's drag, text/plain only, is never a move in the Files tree", !canDrop(['text/plain'], 'README.md', 'docs'));
}

console.log('\n14 · an ended orchestrator\'s ended helpers fold into one row (Amendment 169)');
{
  const helper = (id: string, status: Agent['status'], parentId = 'o'): Agent => ({ ...agent(id, 'p', 'jS', `builder-${id}` as Agent['role'], status), parentId });
  const stack = (orch: Agent['status'], ...hs: Agent[]): Agent[] => [{ ...agent('o', 'p', 'jS', 'architect', orch), pipelineRoles: ['developer'] } as Agent, ...hs];
  const proj = [{ id: 'p', name: 'p', path: '/p' }];
  const job = [{ id: 'jS', createdAt: '2026-10-15T09:00:00Z', prompt: 'Build it' }];
  const rowsOf = (as: Agent[], pend: PendingRequest[] = [], al: Alert[] = []) => navTree(proj, as, pend, al, job)[0]!.jobs[0]!;
  const shape = (j: ReturnType<typeof rowsOf>): string => j.rows.map((r) => (r.kind === 'agent' ? r.agent.id : `[${r.fold.helpers.map((h) => h.id).join(' ')}]`)).join(',');

  const done3 = [helper('h1', 'done'), helper('h2', 'done'), helper('h3', 'done')];
  const running = rowsOf(stack('working', ...done3));
  check('an orchestrator still working folds nothing', shape(running) === 'o,h1,h2,h3', shape(running));
  check('nor does one waiting on its turn', shape(rowsOf(stack('queued', ...done3))) === 'o,h1,h2,h3');

  const twelve = Array.from({ length: 12 }, (_, i) => helper(`h${i + 1}`, 'done'));
  const ended = rowsOf(stack('done', ...twelve));
  const fold = ended.rows[1]?.kind === 'fold' ? ended.rows[1].fold : null;
  check('once it has ended, its ended helpers are one row, right after it', ended.rows.length === 2 && ended.rows[0]?.kind === 'agent' && fold?.helpers.length === 12, shape(ended));
  check('which says how many, all done', fold?.label === '↳ 12 helpers · all done', fold?.label);
  check('failed and stopped orchestrators end too', ['failed', 'stopped'].every((s) => rowsOf(stack(s as Agent['status'], ...done3)).rows.length === 2));

  const mixed = rowsOf(stack('done', helper('h1', 'done'), helper('h2', 'working'), helper('h3', 'failed'), helper('h4', 'done'), helper('h5', 'done'), helper('h6', 'stopped')), [request('rq', 'p', 'h5', 'npm test')]);
  check('a helper still working, and one waiting on you, keep their rows and their places', shape(mixed) === 'o,[h1 h3 h4 h6],h2,h5', shape(mixed));
  const mf = mixed.rows.find((r) => r.kind === 'fold');
  const mfold = mf?.kind === 'fold' ? mf.fold : null;
  check("a mixed fold counts each ending, done first", mfold?.label === '↳ 4 helpers · 2 done, 1 failed, 1 stopped', mfold?.label);
  check("its dot is the worst inside, by the Fleet's SORT_RANK", mfold?.status === 'failed' && SORT_RANK.failed < SORT_RANK.stopped);
  check('and never blocked: nothing that waits on you is in it', mixed.rows.every((r) => r.kind === 'agent' || r.fold.helpers.every((h) => h.needs === 0)));
  const alerted = rowsOf(stack('done', helper('h1', 'failed'), helper('h2', 'done'), helper('h3', 'done')), [], [alert('al', 'p', ['h1'])]);
  check("a failed helper whose alert waits on you stays out", shape(alerted) === 'o,[h2 h3],h1', shape(alerted));
  check('one ended helper is not folded: a row for a row', shape(rowsOf(stack('done', helper('h1', 'done'), helper('h2', 'working')))) === 'o,h1,h2');
  check('foldLabel reads all failed, and one helper', foldLabel(['failed', 'failed']) === '↳ 2 helpers · all failed' && foldLabel(['done']) === '↳ 1 helper · all done');

  // A helper's helper is the orchestrator's too, as nestHelpers nests it.
  const deep = rowsOf(stack('done', helper('h1', 'done'), helper('g1', 'done', 'h1'), helper('h2', 'done')));
  check("a helper's own helpers fold with the rest", shape(deep) === 'o,[g1 h1 h2]', shape(deep));
  const two = rowsOf([...stack('done', helper('h1', 'done'), helper('h2', 'done')), agent('v', 'p', 'jS', 'validator', 'done')]);
  check('an agent of the job that is no one\'s helper keeps its row', shape(two) === 'o,[h1 h2],v', shape(two));
  check('groupByJob alone folds nothing: rows are the agents', groupByJob([{ id: 'x', jobId: 'j', label: 'x', status: 'done', needs: 0, toRead: false, orchestrator: false, budget: null, paused: null }], [])[0]!.rows.map((r) => r.kind).join() === 'agent');
  check('foldHelpers without the agents behind the rows folds nothing', foldHelpers(ended.agents, []).length === ended.agents.length);

  // Display only.
  const all = stack('done', ...twelve);
  const before = JSON.stringify(all);
  const t = navTree(proj, all, [], [], job)[0]!;
  check("every helper is still in its job's agents and the project's", t.jobs[0]!.agents.length === 13 && t.agents.length === 13);
  check('and the agents handed in are untouched, cost and all', JSON.stringify(all) === before);
  check('a helper with a reply to read marks its fold (Amendment 193)', navTree(proj, all, [], [], job, new Set(), new Set(['h3']))[0]!.jobs[0]!.rows.some((r) => r.kind === 'fold' && r.fold.toRead) && !fold?.toRead);

  // Open and closed.
  const id = navFoldId('p', 'o');
  check('a fold is p:<id>:fold:<orchestratorId>, apart from every other node', id === 'p:p:fold:o' && ![navId('p'), navId('p', 'agents'), navJobId('p', 'jS'), navDirId('p', 'r', '')].includes(id));
  check('a fold starts closed: nothing stored opens it', !isOpen(parseOpen(null), id));
  const opened = toggleOpen(parseOpen(null), id);
  check('one toggle opens it, and touches nothing else', isOpen(opened, id) && opened.size === 1 && jobShown(opened, navJobId('p', 'jS')));
  check('an open fold survives the setting', isOpen(parseOpen(serializeOpen(opened)), id) && !isOpen(parseOpen(serializeOpen(toggleOpen(opened, id))), id));
  const tree14 = navTree(proj, all, [], [], job);
  check('foldOf finds the fold a helper is in, and none for the orchestrator or nothing', foldOf(tree14, 'h7') === id && foldOf(tree14, 'o') === null && foldOf(tree14, undefined) === null);

  const nav = src('./Navigator.tsx');
  check('the group draws its rows, an agent or a fold', /job\.rows\.map\(\(r\) =>/.test(nav) && /<FoldRow key=\{`fold:\$\{r\.fold\.orchestratorId\}`\}/.test(nav));
  check('a fold opens by isOpen on navFoldId, through the same toggle', /const id = navFoldId\(project\.id, fold\.orchestratorId\);\s*const shown = isOpen\(open, id\);/.test(nav));
  check('arriving on a helper in a closed fold opens it, once', /const holder = foldOf\(tree, agentId\);/.test(nav) && /\}, \[holder, agentId\]\);/.test(nav));
}

console.log('\n15 · an agent, launched stack and project can be renamed from the navigator (Amendments 184 and 186)');
{
  const renamed = navTree(projects, agents.map((a) => (a.id === 'a3' ? { ...a, name: 'login fix' } : a)), [], [], jobs);
  const rows = renamed.find((p) => p.id === 'web')!.agents;
  check("a named agent's row reads as its name", rows.find((r) => r.id === 'a3')?.label === 'login fix', rows.map((r) => r.label).join());
  check('and the other of its role loses its number', rows.find((r) => r.id === 'a1')?.label === 'builder', rows.map((r) => r.label).join());

  const nav = src('./Navigator.tsx');
  const css = src('./shell.css');
  check("an agent's row has ✎ beside its button, and F2 on it renames", /<div className="sh-nav-dirrow">[\s\S]*?<RenameButton name=\{a\.label\} onClick=\{\(\) => setRenaming\(true\)\} \/>/.test(nav) && (nav.match(/if \(e\.key !== 'F2'\) return;/g) ?? []).length === 4); // a project, a job, an agent, and an Action group (Action #6)
  check('saving it sends the name, or null when emptied', /await renameAgent\(a\.id, name \|\| null\);/.test(nav));
  check("a launched stack's heading has the same pencil and F2 rename", /<RenameButton name=\{job\.label\} onClick=\{\(\) => setRenaming\(true\)\} \/>/.test(nav) && /await renameJob\(job\.id, name \|\| null\);/.test(nav));
  check("a project's row has ✎ too, through the Fleet card's own editProject, and refuses an empty name", /<RenameButton name=\{project\.name\} onClick=\{\(\) => setRenaming\(true\)\} \/>/.test(nav) && /if \(!name\) throw new Error\('A project needs a name\.'\);\s*await editProject\(project\.id, \{ name \}\);/.test(nav));
  check("the project's ✎ shows on hover, as a folder's +", /\.sh-nav-prow:hover \.sh-nav-add,\s*\.sh-nav-prow:focus-within \.sh-nav-add,/.test(css));
  const projectScreen = src('../fleet/project.tsx');
  check('the Project screen follows a launched stack name too', /\{\(job\.name \?\? job\.prompt\) \|\| 'waiting for instructions'\}/.test(projectScreen));
}

console.log('\n16 · a project\'s and a stack\'s status show in the navigator, as on the Fleet card (Amendment 194)');
{
  const words = (tags: readonly { word: string; tone: string }[]): string => tags.map((t) => `${t.word}/${t.tone}`).join();
  const jobOf = (p: (typeof tree)[number], id: string) => p.jobs.find((j) => j.id === id)!;
  // web: a1 done (jOld); a2 working and a3 queued with r1 waiting on it (jNew). api: b1 working, r2 waiting.
  check('a project waiting on you is headed needs you, as its card is', words(web.tags) === 'needs you/need' && words(api.tags) === 'needs you/need', `${words(web.tags)} | ${words(api.tags)}`);
  check('the stack the request is for says it; the finished one beside it says done', words(jobOf(web, 'jNew').tags) === 'needs you/need' && words(jobOf(web, 'jOld').tags) === 'done/idle', `${words(jobOf(web, 'jNew').tags)} | ${words(jobOf(web, 'jOld').tags)}`);
  const calm = navTree(projects, agents, [], [], jobs);
  check('with nothing waiting, the project counts its working agents, as the card does', words(calm[0]!.tags) === '1 working/live' && words(calm[1]!.tags) === '1 working/live', words(calm[0]!.tags));
  const marked = navTree(projects, agents, pending, alerts, jobs, new Set(['jOld']))[0]!;
  check('a finished job not yet seen adds finished to its project and heads its stack', words(marked.tags) === 'needs you/need,finished/done' && words(jobOf(marked, 'jOld').tags) === 'finished/done', `${words(marked.tags)} | ${words(jobOf(marked, 'jOld').tags)}`);
  const failedJobs = [...jobs.slice(1), { ...jobs[0]!, status: 'failed' as const }];
  const failedTree = navTree(projects, agents.map((a) => (a.id === 'a1' ? { ...a, status: 'failed' as const } : a)), [], [], failedJobs, new Set(['jOld']))[0]!;
  check('and finished is red when that job failed', words(failedTree.tags) === '1 working/live,finished/fail' && words(jobOf(failedTree, 'jOld').tags) === 'finished/fail', words(failedTree.tags));
  const mixedAgents = [
    { ...agents[0]!, jobId: 'jNew', name: 'Scribe (Opus)', status: 'failed' as const },
    { ...agents[1]!, name: 'Validator', status: 'failed' as const, endedAt: '2026-10-02T11:00:00Z' },
    { ...agents[2]!, name: 'Analyst', status: 'paused' as const },
    agent('recovered', 'web', 'jNew', 'Developer', 'done'),
  ];
  const failureAlerts = [
    { ...alert('latest', 'web', ['a1']), since: '2026-10-02T12:00:00Z',
      detail: 'No conversation found with session ID: hidden-session-id' },
    { ...alert('old', 'web', ['a1']), cause: 'launch_failed', since: '2026-10-02T11:30:00Z' },
    alert('stale', 'web', ['a3', 'recovered']),
  ];
  const mixed = navTree(projects, mixedAgents, [], failureAlerts, jobs)[0]!;
  const mixedStack = jobOf(mixed, 'jNew');
  check('Failed tags preserve priority alongside a paused agent', words(mixed.tags) === 'failed/fail,1 paused/pause' &&
    words(mixedStack.tags) === 'failed/fail,1 paused/pause');
  check('project and stack list only currently failed agents, by displayed name, with the newest failure time',
    JSON.stringify(mixed.failures) === JSON.stringify(mixedStack.failures) && mixed.failures.map((f) => f.label).join() === 'Scribe (Opus),Validator' &&
    mixed.failures[0]?.at === '2026-10-02T12:00:00Z' && mixed.failures[1]?.at === '2026-10-02T11:00:00Z');
  const details = renderToStaticMarkup(createElement(NavFailureTag, { tags: mixed.tags, failures: mixed.failures }));
  check('failure details use a keyboard-ready button and show only safe reasons with a fallback',
    details.includes('<button type="button"') && details.includes('aria-expanded="false"') &&
    details.includes('Claude conversation missing') && details.includes('Failure details unavailable') &&
    !details.includes('hidden-session-id'));
  const recoveredTree = navTree(projects, mixedAgents.map((a) => ({ ...a, status: 'done' as const })), [], failureAlerts, jobs)[0]!;
  check('recovered agents leave the current failure list even while their old alerts exist',
    recoveredTree.failures.length === 0 && jobOf(recoveredTree, 'jNew').failures.length === 0);
  check('one project headline at most, plus finished', tree.every((p) => p.tags.length >= 1 && p.tags.length <= 2 && p.tags.filter((t) => t.word !== 'finished').length === 1));
  const empty = navTree([{ id: 'e', name: 'e', path: '/e' }], agents, [], [], jobs)[0]!;
  check('a project with no agents says so quietly', words(empty.tags) === 'no agents/idle', words(empty.tags));

  // The amber count already says needs you, and how many: the word is left out beside it.
  check('needs you is left out where the row has its count, and kept where it has none', words(navTags(marked.tags, 2)) === 'finished/done' && words(navTags(marked.tags, 0)) === 'needs you/need,finished/done');
  check('the tooltip words follow the same rule', navTagWords(marked.tags, 2) === 'finished' && navTagWords(calm[0]!.tags, 0) === '1 working');
  const html = (needs: number, tags = marked.tags): string => renderToStaticMarkup(createElement(NavTags, { tags, needs }));
  check('rendered, a row draws sh-nav-tag chips in the card\'s tones', html(2) === '<span class="sh-nav-tag is-done">finished</span>' && html(0) === '<span class="sh-nav-tag is-need">needs you</span><span class="sh-nav-tag is-done">finished</span>', html(0));
  check('and a working stack its filled live chip', html(0, jobOf(calm[0]!, 'jNew').tags) === '<span class="sh-nav-tag is-live">1 working</span>', html(0, jobOf(calm[0]!, 'jNew').tags));

  const nav = src('./Navigator.tsx');
  check('the project row draws its tags before the amber count, and its title says them', /<NavTags tags=\{project\.tags\} needs=\{needs\} hideFailure \/>\s*\{needs > 0 && <span className="sh-nav-need">\{needs\}<\/span>\}/.test(nav) && /navTagWords\(project\.tags, needs\),/.test(nav));
  check("the stack row draws them and its title says them", /<NavTags tags=\{job\.tags\} needs=\{job\.needs\} hideFailure \/>/.test(nav) && /navTagWords\(job\.tags, job\.needs\)/.test(nav));
  const css = src('./shell.css');
  const rule = (sel: string): string => css.match(new RegExp(`${sel.replace(/\./g, '\\.')} \\{([^}]*)\\}`))?.[1] ?? '';
  check('the need and queue chips are in the theme\'s tokens, no fixed colour', /var\(--need\)/.test(rule('.sh-nav-tag.is-need')) && /var\(--queue\)/.test(rule('.sh-nav-tag.is-queue')) && !/#[0-9a-f]{3,6}\b/i.test(rule('.sh-nav-tag.is-need') + rule('.sh-nav-tag.is-queue')));
}

console.log('\n17 · an agent you paused wears a filled chip in the navigator, and its stack and project count it (Amendment 205)');
{
  const words = (tags: readonly { word: string; tone: string }[]): string => tags.map((t) => `${t.word}/${t.tone}`).join();
  const now = new Date(2026, 10, 9, 14, 5);
  const wake = new Date(2026, 10, 9, 16, 30).toISOString();
  // web: p1 paused until 16:30 and p2 paused with no time (jNew); w1 paused waiting for the model (jOld).
  const sleepy = [
    { ...agent('p1', 'web', 'jNew', 'builder', 'paused'), resumeAt: wake },
    agent('p2', 'web', 'jNew', 'reviewer', 'paused'),
    agent('w1', 'web', 'jOld', 'scribe', 'paused'),
    agent('b1', 'api', 'jApi', 'builder', 'working'),
  ];
  const outage = { ...alert('out', null, ['w1']), kind: 'connection', waiting: 1 } as Alert;
  const t = navTree(projects, sleepy, [], [outage], jobs, new Set(), new Set(), undefined, now);
  const row = (id: string) => t.flatMap((p) => p.agents).find((a) => a.id === id)!;
  check('a row paused until a time wears ⏸ until 16:30, one with none ⏸ paused', row('p1').paused === '⏸ until 16:30' && row('p2').paused === '⏸ paused', `${row('p1').paused} | ${row('p2').paused}`);
  check('one waiting for the model wears none, and a working one none', row('w1').paused === null && row('b1').paused === null);
  check('it is the Agent tab\'s own chip', t.every((p) => p.agents.every((a) => a.paused === agentTabs(sleepy, p.id, ['jNew', 'jOld', 'jApi'], [], [outage], now).find((x) => x.id === a.id)!.paused)));
  const web = t.find((p) => p.id === 'web')!;
  check(
    'the stack of two paused agents is headed 2 paused, filled, in place of the plain word',
    words(web.jobs.find((j) => j.id === 'jNew')!.tags) === '2 paused/pause',
    words(web.jobs.find((j) => j.id === 'jNew')!.tags),
  );
  check(
    'the model\'s wait is not counted: its stack reads working, and the project 1 working beside 2 paused',
    words(web.jobs.find((j) => j.id === 'jOld')!.tags) === '1 working/live' && words(web.tags) === '1 working/live,2 paused/pause',
    words(web.tags),
  );
  check('rendered, the headline\'s chip is is-pause', renderToStaticMarkup(createElement(NavTags, { tags: web.tags, needs: 0 })) === '<span class="sh-nav-tag is-live">1 working</span><span class="sh-nav-tag is-pause">2 paused</span>');
  const nav = src('./Navigator.tsx');
  check('the agent row draws its chip, filled, after working and before to read', /a\.status === 'working' && <span className="sh-nav-tag is-live">working<\/span>\}[\s\S]*?\{a\.paused && <span className="sh-nav-tag is-pause">\{a\.paused\}<\/span>\}\s*\{a\.toRead/.test(nav));
  const css = src('./shell.css');
  const rule = (sel: string): string => css.match(new RegExp(`${sel.replace(/\./g, '\\.')} \\{([^}]*)\\}`))?.[1] ?? '';
  check(
    '.sh-nav-tag.is-pause is filled as is-live is: --bg ink on --idle, heavier, no fixed colour (lib/verify.ts checks the pair in both themes)',
    /color: var\(--bg\);/.test(rule('.sh-nav-tag.is-pause')) && /background: var\(--idle\);/.test(rule('.sh-nav-tag.is-pause')) && /font-weight: 700;/.test(rule('.sh-nav-tag.is-pause')) && !/#[0-9a-f]{3,6}\b/i.test(rule('.sh-nav-tag.is-pause')),
    rule('.sh-nav-tag.is-pause'),
  );
}

console.log('\n· remaining provider allowances and the status bar');
{
  const start = Date.parse('2026-03-01T05:00:00Z');
  const reset = Date.parse('2026-04-01T04:00:00Z');
  const halfway = start + (reset - start) / 2;
  const sample: AllowanceSample = { remaining: 1_200, limit: 2_000, checkedAt: halfway, startsAt: start, resetsAt: reset, stale: false };
  const tone = (remaining: number) => allowanceStatus({ ...sample, remaining }, halfway, 120_000).tone;
  check('halfway, 60% left is green, 40% is yellow, and 5% and zero are red',
    tone(1_200) === 'steady' && tone(800) === 'fast' && tone(100) === 'low' && tone(0) === 'low');
  check('only a projection strictly before reset is yellow, without rounding',
    tone(1_000) === 'steady' && tone(999.99) === 'fast' && tone(100.01) === 'fast');
  const projection = allowanceStatus({ ...sample, remaining: 800 }, halfway, 120_000);
  check('the estimated depletion reflects the actual DST-shortened calendar month',
    reset - start === 743 * 3_600_000 && projection.depletion === start + (halfway - start) / 0.6 && projection.depletion < reset);

  const week = { ...sample, remaining: 60, limit: 100, startsAt: halfway - 84 * 3_600_000, resetsAt: halfway + 84 * 3_600_000 };
  const fiveHours = { ...week, remaining: 40, startsAt: halfway - 2.5 * 3_600_000, resetsAt: halfway + 2.5 * 3_600_000 };
  check('Claude windows with independent measurements can have different colors simultaneously',
    allowanceStatus(week, halfway, 120_000).tone === 'steady' && allowanceStatus(fiveHours, halfway, 120_000).tone === 'fast');
  check('missing, invalid and stale samples are gray even if another window is current',
    allowanceStatus(null, halfway, 120_000).tone === 'unknown' &&
    allowanceStatus({ ...week, remaining: -1 }, halfway, 120_000).tone === 'unknown' &&
    allowanceStatus({ ...fiveHours, remaining: 0, stale: true }, halfway, 120_000).stale &&
    allowanceStatus(week, halfway + 120_001, 120_000).stale && allowanceStatus(week, halfway, 120_000).tone === 'steady');
  const missingTiming = { ...fiveHours, startsAt: NaN, resetsAt: NaN };
  check('with unknown or zero elapsed time only a fresh critical balance can be colored',
    allowanceStatus(missingTiming, halfway, 120_000).tone === 'unknown' &&
    allowanceStatus({ ...missingTiming, remaining: 5 }, halfway, 120_000).tone === 'low' &&
    allowanceStatus({ ...week, startsAt: halfway }, halfway, 120_000).depletion === null);
  const beforeReset = { ...sample, checkedAt: reset - 1, remaining: 0 };
  const afterReset = { ...sample, startsAt: reset, resetsAt: Date.parse('2026-05-01T04:00:00Z'), checkedAt: reset + 1, remaining: 2_000 };
  check('the old month turns stale exactly at reset and a new reading uses the new boundaries',
    allowanceStatus(beforeReset, reset - 1, 120_000).tone === 'low' && allowanceStatus(beforeReset, reset, 120_000).stale &&
    allowanceStatus(afterReset, reset + 1, 120_000).tone === 'steady');

  const markup = (remaining: number, data = fiveHours, now = halfway) => {
    const status = allowanceStatus({ ...data, remaining }, now, 120_000);
    return renderToStaticMarkup(createElement(AllowanceGauge, {
      label: 'Claude 5-hour', amount: `${remaining}% left`, fraction: status.fraction, onPace: status.onPace,
    }));
  };
  for (const remaining of [0, 5, 40, 50, 100]) {
    const html = markup(remaining);
    check(`the gauge represents ${remaining}% with the actual fill and a 50% halfway marker`,
      html.includes(`width:${remaining}%`) && html.includes(`aria-valuenow="${remaining}"`) &&
      html.includes(`aria-valuetext="${remaining}% left"`) && html.includes('--on-pace:50%') && html.includes('On pace'));
  }
  check('a valid reading without timing has a fill and no pace marker',
    markup(40, missingTiming).includes('width:40%') && !markup(40, missingTiming).includes('sh-allowance-tick'));
  check('stale, expired, and missing values have neither a fill nor a pace marker',
    [markup(40, { ...fiveHours, stale: true }), markup(40, fiveHours, fiveHours.resetsAt), markup(NaN)].every((html) =>
      !html.includes('sh-allowance-fill') && !html.includes('sh-allowance-tick') && !html.includes('role="meter"')));
  const gatewayGauge = allowanceStatus(sample, halfway, 120_000);
  const gatewayMarkup = renderToStaticMarkup(createElement(AllowanceGauge, {
    label: 'AI Gateway', amount: '$1,200.00 of $2,000.00 left', fraction: gatewayGauge.fraction, onPace: gatewayGauge.onPace,
  }));
  check('Gateway exposes dollars and a ratio against its configured budget',
    gatewayMarkup.includes('aria-label="AI Gateway remaining allowance"') &&
    gatewayMarkup.includes('aria-valuetext="$1,200.00 of $2,000.00 left"') && gatewayMarkup.includes('width:60%'));
  check('the marker uses the time of the reading and the two Claude windows have independent timing',
    allowanceStatus(fiveHours, halfway + 1_000, 120_000).onPace === 0.5 &&
    allowanceStatus({ ...week, startsAt: halfway - 63 * 3_600_000 }, halfway, 120_000).onPace === 4 / 7);
  check('a reading at cycle start puts the marker at 100% and has no forecast',
    allowanceStatus({ ...week, startsAt: halfway }, halfway, 120_000).onPace === 1 &&
    allowanceStatus({ ...week, startsAt: halfway }, halfway, 120_000).atReset === null);

  const shell = src('./shell.tsx');
  const css = src('./shell.css');
  const footer = shell.split('function StatusBar()')[1]!.split('</footer>')[0]!;
  const readings = renderToStaticMarkup(createElement(Allowances, { live: false })).match(/<details\b.*?<\/details>/g) ?? [];
  const labels = ['AI Gateway', 'ChatGPT weekly', 'Claude 5-hour', 'Claude weekly'];
  check('each allowance has its own disclosure with the full label and value together, even when unavailable',
    readings.length === labels.length && labels.every((label, i) => {
      const reading = readings[i]!;
      return reading.includes('sh-allowance"') && reading.includes('>' + label + ' <strong>Unavailable</strong></summary>') &&
        reading.includes('sh-allowance-gauge');
    }));
  check('the clickable allowance summary has a thin theme border, padding and a visible keyboard focus ring',
    /\.sh-allowance > summary \{[^}]*border: 1px solid var\(--line2\);[^}]*padding:/.test(css) &&
    /\.sh-allowance > summary:focus-visible \{[^}]*outline: 2px solid var\(--live\)/.test(css));
  check('the native Shortcuts disclosure contains screen and terminal keys and the footer keeps the controls',
    /<details[^>]*sh-shortcuts"[^>]*>\s*<summary>Shortcuts/.test(shell) && /<kbd>Ctrl-`<\/kbd> terminal/.test(shell) &&
    ['<Shortcuts', '<DockButton', '<PauseAll', 'sh-down', 'agent slots'].every((part) => footer.includes(part)));
  check('feed labels distinguish connected, reconnecting, error and fixture and identify live updates to assistive tech',
    ['● Connected', 'Reconnecting · updates stale', 'Live feed unavailable · updates stale', 'Fixture replay'].every((label) => shell.includes(label)) &&
    /role="status"\s*aria-label=\{`Conductor live updates/.test(footer) && !/7777|cursor seq|ThemeToggle/.test(footer));
  check('the footer wraps, and menus fit the viewport with token-based colors',
    /\.sh-statusbar \{[^}]*flex-wrap: wrap/.test(css) && /\.sh-right \{[^}]*flex-wrap: wrap/.test(css) &&
    /\.sh-status-details \{[^}]*width: min\(22rem, calc\(100vw - 24px\)\)/.test(css) &&
    ['done', 'need', 'fail'].every((token) => new RegExp(`sh-allowance[^\n]*color: var\\(--${token}\\)`).test(css)));
}

console.log(
  failures === 0
    ? '\nShell verify: PASS — each project lists only its own agents, needs and folders, in order; Needs you lights only when something waits; every node opens on its own and a broken setting opens nothing; the right-panel icon shows only on the Agent screen; the projects follow the Fleet\'s Sort by, and a drag sets your order; the agents are grouped by job, open to start with; a folder opens into its directories as a tree, and a file row\'s link matches what applyLink reads; working and finished are filled in the navigator too, and a nested repo\'s branch shows beside its folder; an orchestrator wears the Agent tab\'s mark; each agent row has its budget meter in the Fleet\'s tones, and a job row the sum; a file or folder can be renamed and deleted from the navigator, and a project\'s drag takes no file\'s; an ended orchestrator\'s ended helpers fold into one row, closed to start with, and nothing waiting on you is in it; and an agent or a project can be renamed from it; and a project\'s and a stack\'s status show beside their names, by the Fleet card\'s rule; and an agent you paused wears a filled ⏸ chip with the time it wakes, and its stack and project say N paused (Amendment 205).\n'
    : `\nShell verify: FAIL — ${failures} check(s) failed.\n`,
);
process.exit(failures === 0 ? 0 : 1);
