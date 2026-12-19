/**
 * The fleet's month, set to the AI gateway's figure (Amendment 206).
 *
 *   POST /api/spend/month-correction  { gatewayUsd: number | null } → MonthCorrectionResponse
 *   POST /api/spend/gateway-balance   → GatewayBalanceResponse (Amendment 247)
 *
 * "Sometimes there is a gap on spend to month and the actual calculated by the AI gateway." With a
 * number, the month as Conductor counted it is read now and the difference is kept, for this local
 * month, as the setting `conductor.monthCorrection`; `costMonth` adds it, and the spend counted
 * after it adds on top. With null the correction is cleared. Nothing in `cost_daily` is rewritten,
 * and the engines', routes' and projects' months are as counted.
 *
 * Whenever the setting changes, here or by PATCH /api/settings, every page is told the month again
 * and the budgets are looked at, so the status bar and the fleet's monthly alert follow.
 *
 * Errors are `{ error }`: 400 for a body that is not a figure in dollars or null.
 *
 * With the gateway's monthly budget set, the month is read from the gateway's balance instead, every
 * 15 minutes (`session/balance.ts`); the second route reads it now, for Settings' **read now**, and
 * says what happened. It is a 200 whether or not the read worked: `outcome` says.
 */

import type { FastifyInstance } from 'fastify';
import { MONTH_CORRECTION_KEY, MONTH_CORRECTION_MAX, type GatewayBalanceResponse, type MonthCorrection, type MonthCorrectionResponse } from '@conductor/shared';
import { openDb } from '../db/index.js';
import { broadcastSpend, costChanged } from '../daily.js';
import { hub } from '../hub.js';
import { gatewayHistory, readBalance, startBalance } from '../session/balance.js';
import { costMonth, costMonthRaw, localMonth, monthCorrection } from '../session/store.js';
import { onSettingsChanged, patchSettings } from '../settings.js';

export default async function spendRoutes(app: FastifyInstance): Promise<void> {
  const db = openDb();

  const off = onSettingsChanged((changed) => {
    if (!changed.includes(MONTH_CORRECTION_KEY)) return;
    broadcastSpend(db);
    costChanged();
  });
  const stopBalance = startBalance(db);
  app.addHook('onClose', async () => {
    off();
    stopBalance();
  });

  app.post('/api/spend/month-correction', async (req, reply) => {
    const body = (req.body ?? {}) as { gatewayUsd?: unknown };
    const g = body.gatewayUsd;
    if (g !== null && (typeof g !== 'number' || !Number.isFinite(g) || g < 0 || g > MONTH_CORRECTION_MAX)) {
      return reply.code(400).send({ error: `send { gatewayUsd }: the gateway's figure for this month, in dollars from 0 up to ${MONTH_CORRECTION_MAX.toLocaleString('en')}, or null to clear it` });
    }
    let next: MonthCorrection | null = null;
    if (g !== null) next = { month: localMonth(), usd: g - costMonthRaw(db), gatewayUsd: g, at: new Date().toISOString() };
    const settings = patchSettings({ [MONTH_CORRECTION_KEY]: next === null ? null : JSON.stringify(next) });
    hub().broadcast({ type: 'settings', settings });
    const answer: MonthCorrectionResponse = { costMonth: costMonth(db), counted: costMonthRaw(db), monthCorrection: monthCorrection() };
    return answer;
  });

  app.post('/api/spend/gateway-balance', async () => {
    const r = await readBalance(db);
    const answer: GatewayBalanceResponse = { ...r, costMonth: costMonth(db), counted: costMonthRaw(db), monthCorrection: monthCorrection() };
    return answer;
  });

  app.get('/api/spend/gateway-history', async (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return gatewayHistory(db);
  });
}
