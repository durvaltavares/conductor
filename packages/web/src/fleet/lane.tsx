/**
 * Screen 2's agent lane.  TRACK B.
 *
 * One lane per agent. The tail streams the last four lines of its stream —
 * enough to know it is on track without reading everything — and the foot
 * carries elapsed time, spend against its cap, and tokens.
 *
 * A queued agent shows what it is waiting on, resolved from `dependsOn`, with a
 * tick against the dependencies that have already finished. That is the only
 * honest way to explain why an agent that exists is not running.
 */

import type { Agent, PendingRequest } from '@conductor/shared';
import { marksOrchestrator } from '@conductor/shared';
import { useAgentEvents } from '../lib/store.js';
import { useActivity, useElapsedMs } from '../shell/clock.js';
import { budgetOf } from '../shell/autonomy.js';
import { firstLine, currentAction, shownStatus, startedMs, tailLines } from '../shell/describe.js';
import { hrefFor } from '../lib/nav.js';
import { SCREEN, openActions, openAgent } from '../shell/nav.js';
import { HandOffChip } from './HandOffChip.js';
import { shortModel } from '../lib/models.js';
import { capabilitiesOf, tokenWords, useProviders } from '../lib/providers.js';
import {
  Chevron,
  Dot,
  OrchestratorMark,
  ProviderBadge,
  Spark,
  STATUS_KEY,
  STATUS_WORD,
  Tag,
  fmtAge,
  fmtElapsed,
  fmtMoney,
  fmtTokens,
} from '../shell/ui.js';
import { SourceMark } from '../shell/SourceMark.js';
import { useAgentLabel, useAgentLabels } from '../agent/label.js';
import { agentPairWords } from '../shell/spend.js';
import type { Row, Work } from './dashboardRows.js';
import { reportHref } from '../agent/ReleaseDetails.js';

export function Lane({
  agent,
  siblings,
  pending,
}: {
  agent: Agent;
  siblings: readonly Agent[];
  pending: readonly PendingRequest[];
}) {
  const labels = useAgentLabels();
  const events = useAgentEvents(agent.id);
  const activity = useActivity(agent.id);
  const budget = budgetOf(agent);
  // An engine that reports no dollars shows none, rather than a $0.00 it never spent (Amendment 80).
  const dollars = capabilitiesOf(agent, useProviders()).costUsd;
  const pair = agentPairWords(agent, dollars);
  const shown = shownStatus(agent, pending);
  const key = STATUS_KEY[shown];
  const elapsedMs = useElapsedMs(startedMs(agent, events), agent.endedAt, events);
  const elapsed =
    agent.status === 'queued' || elapsedMs === null ? '—' : fmtElapsed(elapsedMs);

  const blockedHere = pending.find((p) => p.agentId === agent.id);
  const tail = tailLines(events, 4);
  const action = currentAction(
    agent,
    events,
    pending,
    agent.dependsOn.map((id) => labels.get(id) ?? id),
  );

  // The left edge: --live while working, --done once finished (Amendment 93). A
  // blocked lane keeps its amber treatment instead — `shown` already reads
  // `blocked` there, so `key` can't also be `live` or `done` at the same time.
  const edge = key === 'live' ? ' s-live' : key === 'done' ? ' s-done' : '';
  // The orchestrator of an orchestrated stack of two or more agents wears its own mark and top edge (Amendment 128).
  const orchestrator = marksOrchestrator(agent, siblings);
  // Its name, as the navigator and its tab show it (Amendment 232).
  const label = useAgentLabel(agent);

  return (
    <div
      className={`pj-lane${blockedHere ? ' is-need' : edge}${orchestrator ? ' is-orch' : ''}`}
      role="button"
      tabIndex={0}
      onClick={() => openAgent(agent)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          openAgent(agent);
        }
      }}
    >
      <div className="pj-lanehead">
        <Dot status={shown} />
        {/* Who made its model (Amendment 208). */}
        <SourceMark agent={agent} />
        <span className="pj-lane-nm">{label}</span>
        {orchestrator && <OrchestratorMark short />}
        <Tag tone={key}>{STATUS_WORD[shown]}</Tag>
        <span className="pj-lane-mdl" title={agent.model}>{shortModel(agent.model)}</span>
        <ProviderBadge provider={agent.provider} />
      </div>

      {/* Held for not handing off (Amendment 120): the way to its card in Needs You. */}
      <HandOffChip agent={agent} siblings={siblings} />

      <div className="pj-tail">
        {agent.status === 'queued' ? (
          <>
            <div className="pj-tail-wait">
              waiting on:{' '}
              {agent.dependsOn.length === 0
                ? 'a free slot'
                : agent.dependsOn.map((id) => {
                    const dep = siblings.find((s) => s.id === id);
                    const ok = dep?.status === 'done';
                    return (
                      <span key={id} className={ok ? 'is-ok' : ''}>
                        {ok ? '✓ ' : ''}
                        {labels.get(id) ?? id}{' '}
                      </span>
                    );
                  })}
            </div>
            <div className="pj-tail-auto">
              {agent.dependsOn.length === 0
                ? 'starts when a slot frees'
                : 'auto-starts when they finish'}
            </div>
          </>
        ) : blockedHere ? (
          <div className="pj-tail-need">
            <div>
              {action.head} <b>{action.subject}</b>
            </div>
            <div className="pj-tail-auto">waiting for your decision · {blockedHere.blockMode}</div>
          </div>
        ) : tail.length === 0 ? (
          <div className="pj-tail-auto">no activity yet</div>
        ) : (
          tail.map((l, i) => (
            <div
              key={l.key}
              className={
                l.kind === 'tool'
                  ? 'is-tool'
                  : l.kind === 'result'
                    ? l.ok === false
                      ? 'is-bad'
                      : 'is-ok'
                    : i === tail.length - 1 && agent.status === 'working'
                      ? 'is-cur'
                      : ''
              }
            >
              {l.kind === 'text' ? l.text : `› ${l.text}`}
            </div>
          ))
        )}
      </div>

      <div className="pj-lanefoot">
        <span>{elapsed}</span>
        <Spark activity={activity} tone={blockedHere ? 'need' : 'live'} />
        {budget?.unit === 'tokens' ? (
          <>
            <span className="pj-meter" data-tone={budget.tone}>
              <i style={{ width: `${Math.round(budget.fraction * 100)}%` }} />
            </span>
            <span
              className="pj-budget"
              data-tone={budget.tone}
              title={`${tokenWords(budget.spent)} of a ${tokenWords(budget.cap)}-token daily budget, spent today${budget.state === 'ok' ? '' : ' — over it; a warning only, nothing stops'}`}
            >
              {budget.pct}% of {tokenWords(budget.cap)} tok/day{budget.over ? ' · over' : ''}
            </span>
          </>
        ) : budget ? (
          <>
            <span className="pj-meter" data-tone={budget.tone}>
              <i style={{ width: `${Math.round(budget.fraction * 100)}%` }} />
            </span>
            <span
              className="pj-budget"
              data-tone={budget.tone}
              title={`${fmtMoney(budget.spent)} of a ${fmtMoney(budget.cap)} daily budget, spent today${budget.state === 'ok' ? '' : ' — over it; a warning only, nothing stops'}`}
            >
              {budget.pct}% of {fmtMoney(budget.cap)}/day
              {budget.over ? ' · over' : ''}
            </span>
          </>
        ) : (
          <span className="pj-meter-none">uncapped</span>
        )}
        {/* Today (what the budget counts) and its whole life, side by side (Amendment 146). An
            engine that reports no dollars has both in tokens, and its lifetime tokens are the pair's. */}
        {dollars && (
          <span title={`${agent.inputTokens} in / ${agent.outputTokens} out`}>
            {fmtTokens(agent.inputTokens + agent.outputTokens)} tok
          </span>
        )}
        <span
          className="pj-spendpair"
          title={`Spent today, which its budget counts and which starts again at midnight; and over its whole life${dollars ? '' : ` (${agent.inputTokens} in / ${agent.outputTokens} out)`}`}
        >
          {pair.today} · {pair.total}
        </span>
      </div>
    </div>
  );
}

export function WorkLink({ work, short, context = 'work' }: { work: Work; short?: boolean; context?: string }) {
  const { item, group } = work;
  return <button type="button" className="pd-link" data-focus={context + item.id} title={group.name + ' · ' + item.name}
    aria-label={`#${item.number} ${item.name}`}
    onClick={() => openActions(group.projectId, group.id, item.id)}>
    #{item.number}{!short && ' ' + item.name}
  </button>;
}

export function DashboardLane({ row, helpers, open, toggle, now, parentName }: {
  parentName: string | undefined;
  row: Row; helpers: Row[]; open: boolean; toggle: () => void; now: number;
}) {
  const { agent, name, status, idle, ended, active, last, ask, step, events, lastAt, command } = row;
  const request = row.request;
  const start = startedMs(agent, events);
  const end = ended ? agent.endedAt ?? lastAt : null;
  const elapsed = !start || idle || status === 'queued' || (ended && !end) ? '—' :
    fmtElapsed((end ? Date.parse(end) : now) - start);
  const badge = <Tag tone={idle ? 'idle' : STATUS_KEY[status]}>{idle || status === 'done' ? 'idle' : STATUS_WORD[status]}</Tag>;
  return <div className="pd-row">
    <div>
      <button className="pd-link pd-name" data-focus={agent.id} onClick={() => openAgent(agent)}>{name}</button>
      {parentName && <div className="pd-meta">Helper for {parentName}</div>}
      <div className="pd-meta" title={agent.model}>{shortModel(agent.model)}</div>
      {helpers.length > 0 && <button className="pd-link" onClick={toggle} aria-expanded={open}>
        <Chevron open={open} /> Helpers · {helpers.length}
      </button>}
    </div>
    <div>
      {request ? <a data-focus={'request-' + request.requestId} href={hrefFor(SCREEN.attention, { requestId: request.requestId })}>{badge}</a> : badge}
      <div className="pd-meta">{elapsed === '—' ? '—' : (ended ? 'Last run ' : 'Elapsed ') + elapsed}</div>
    </div>
    <div>
      <div className="ui-lab">{row.stalled ? 'Stalled Action' : active ? 'Active Action' : ended && last ? 'Last closed' : ended ? 'Last instruction' : 'Instruction'}</div>
      {active ? <WorkLink work={active} /> : ended && last ? <WorkLink work={last} /> :
        <span title={ask}>{firstLine(ask) || '—'}</span>}
    </div>
    <div>
      <div className="ui-lab">{command ? 'Command' : 'Step'}</div>
      {command ? <a data-focus={command.id} className="pd-link" href={reportHref(agent.id, command.id)}>{step}</a>
        : row.tool && status === 'working' ? <button className="pd-link" data-focus={'tool-' + agent.id} onClick={() => openAgent(agent)}>{firstLine(step)}</button>
        : firstLine(step)}
      <div className="pd-meta" title={lastAt ?? ''}>Last activity · {lastAt ? fmtAge(now - Date.parse(lastAt)) : '—'}</div>
    </div>
  </div>;
}
