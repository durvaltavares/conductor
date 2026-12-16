import type { FastifyInstance } from 'fastify';
import type { TrafficHistory } from '@conductor/shared';
import { openDb, rows, type Db } from '../db/index.js';

const MINUTE = 60_000;
const MAX_RANGE = 7 * 24 * 60 * MINUTE;

export function trafficHistory(db: Db, now = Date.now(), range?: { start: number; end: number }): TrafficHistory {
  const end = range?.end ?? Math.floor(now / MINUTE) * MINUTE + MINUTE;
  const start = range?.start ?? end - 60 * MINUTE;
  const bucketMs = [1, 5, 15, 30, 60, 120].find((minutes) => (end - start) / (minutes * MINUTE) <= 120)! * MINUTE;
  const points = rows<TrafficHistory['points'][number]>(db.prepare(`
    SELECT ? + CAST((round(unixepoch(e.ts, 'subsec') * 1000) - ?) / ? AS INTEGER) * ? AS minute,
           CASE WHEN e.kind IN ('usage', 'api_retry', 'status')
             THEN coalesce(json_extract(e.payload, '$.traffic.provider'), a.provider, 'unknown')
             ELSE NULL END AS provider,
           sum(coalesce(json_extract(e.payload, '$.traffic.input'), 0)) AS input,
           sum(coalesce(json_extract(e.payload, '$.traffic.output'), 0)) AS output,
           sum(e.kind = 'usage') AS reports,
           sum(e.kind IN ('api_retry', 'status')) AS retries,
           sum(e.kind = 'user_text') AS messages,
           sum(e.kind = 'text') AS replies,
           sum(e.kind = 'tool_start') AS tools,
           sum(e.kind = 'request') AS requests
    FROM events e LEFT JOIN agents a ON a.id = e.agent_id
    WHERE e.ts >= ? AND e.ts < ?
      AND (e.kind IN ('usage', 'api_retry', 'user_text', 'text', 'tool_start', 'request')
           OR (e.kind = 'status' AND json_type(e.payload, '$.retry') = 'object'))
    GROUP BY 1, 2
    ORDER BY minute, provider
  `).all(start, start, bucketMs, bucketMs, new Date(start).toISOString(), new Date(Math.min(end, now + 1)).toISOString()));
  return { start, end, bucketMs, points };
}

export default async function trafficRoutes(app: FastifyInstance): Promise<void> {
  const db = openDb();
  app.get<{ Querystring: { start?: string; end?: string } }>('/api/diagnostics/traffic', async (req, reply) => {
    const { start: from, end: to } = req.query;
    if (from === undefined && to === undefined) return trafficHistory(db);
    const start = Number(from), end = Number(to);
    const now = Date.now();
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end > now + MINUTE || end <= start || end - start > MAX_RANGE) {
      return reply.code(400).send({ error: 'Choose a valid time range of up to seven days ending at or before now.' });
    }
    return trafficHistory(db, now, { start, end });
  });
}
