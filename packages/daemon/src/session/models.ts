/**
 * What an agent can be given to run on — GET /api/models.  TRACK A. (Amendment 40)
 *
 * Two lists, and neither is enough alone:
 *
 *   the model API's  `GET /v1/models` on ANTHROPIC_BASE_URL: what is served right now.
 *                    The only list that knows a model has been retired — the one that
 *                    would have said `claude-opus-5` was gone before an agent failed
 *                    on it. It knows nothing about Claude Code.
 *   Claude Code's    `Query.supportedModels()`: what your settings name, with a display
 *                    name and effort levels for each. It lists models the gateway does
 *                    not serve, because it only reports what the settings say.
 *
 * So the gateway decides what is offered and Claude Code decides what it is called. When
 * the gateway can't be asked, Claude Code's list is offered instead and says so.
 *
 * The credential is read to make the one call, from the environment and then from
 * Claude Code's settings file — where Claude Code itself reads it. It is never logged,
 * never stored, and never leaves this file.
 *
 * Asked lazily and cached: `supportedModels()` starts a Claude Code process, which takes
 * seconds. Routes that check a model use `known()`, which never asks — the picker that
 * offers the models has always asked first, so in practice it is warm.
 *
 * Every other provider lists its own models through its backend's `listModels()`, cached
 * the same ten minutes (Amendment 78, at the end of this file).
 */

import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { query, type ModelInfo, type Query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { ClaudeSourceResponse, ClaudeUsageResponse, CodexUsageWindow, EffortLevel, ModelCatalog, ModelOption, ModelTier, ProviderModelList } from '@conductor/shared';
import { MODEL_NICKNAMES } from '@conductor/shared';
import { UsageCache } from './usage-cache.js';
import { allowanceAccount, subscriptionAllowance } from './allowance-history.js';
import type { Db } from '../db/index.js';
import type { BackendFactory } from './backend.js';
import { recordWindows } from './windows.js';

const TTL_MS = 10 * 60_000;
const ASK_TIMEOUT_MS = 20_000;
const TIERS: ModelTier[] = ['opus', 'sonnet', 'haiku'];
/** Claude Code rows that say what a choice is for rather than which model it is. */
const UNNAMED = ['default', 'best', 'opusplan'];

/** One model as the API lists it. */
export interface ServedModel {
  id: string;
  displayName?: string;
  /** What the gateway says it takes in (`max_input_tokens`), when it says (Amendment 120). */
  contextTokens?: number;
}

type ClaudeUsageQuery = Pick<Query, 'accountInfo' | 'close'> &
  Partial<Pick<Query, 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET'>>;

/** Provider calls, replaceable in verification without starting a CLI or contacting a provider. */
export const modelSources: {
  gateway: () => Promise<{ host: string; models: ServedModel[] }>;
  claudeCode: () => Promise<ModelInfo[]>;
  claudeUsage: () => ClaudeUsageQuery;
} = {
  gateway: askGateway,
  claudeCode: askClaudeCode,
  claudeUsage: () => query({ prompt: silence(), options: { cwd: homedir() } }),
};

// ─────────────────────────────────────────────────────────────────────────────
// Asking
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The model API and a way in, as Claude Code would find them. With `loose`, a missing credential
 * is no error: the headers just carry none (Amendment 192's check, which asks whether it answers).
 */
function endpoint(loose = false): { base: string; headers: Record<string, string> } {
  let env: Record<string, unknown> = {};
  try {
    const dir = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
    const settings = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')) as { env?: unknown };
    if (settings.env && typeof settings.env === 'object') env = settings.env as Record<string, unknown>;
  } catch {
    // No settings file is an ordinary setup; the environment may still say.
  }
  const read = (k: string): string | undefined => {
    const v = process.env[k] ?? env[k];
    return typeof v === 'string' && v.trim() ? v.trim() : undefined;
  };

  const base = (read('ANTHROPIC_BASE_URL') ?? 'https://api.anthropic.com').replace(/\/+$/, '');
  const bearer = read('ANTHROPIC_AUTH_TOKEN');
  const key = read('ANTHROPIC_API_KEY');
  if (!bearer && !key) {
    if (loose) return { base, headers: { 'anthropic-version': '2023-06-01' } };
    throw new Error('no API credential Conductor can read — a Claude login is not one');
  }
  return {
    base,
    headers: {
      'anthropic-version': '2023-06-01',
      ...(bearer ? { authorization: `Bearer ${bearer}` } : { 'x-api-key': key! }),
    },
  };
}

/**
 * Whether the Claude API answers (Amendment 192): the check an outage makes before it resumes an
 * agent. The same `GET /v1/models` the list is asked with, one model's worth, with the credential
 * when Conductor can read one and none when it can't (a Claude login), so then it says the host
 * answers, and the first agent resumed is the real test. Up is any answer but a throttle (429, 529)
 * or a server error; down is one of those, or none at all. A `Retry-After` is passed on.
 */
export async function probeGateway(): Promise<{ up: boolean; retryAt?: number }> {
  const { base, headers } = endpoint(true);
  try {
    const res = await fetch(`${base}/v1/models?limit=1`, { headers, signal: AbortSignal.timeout(ASK_TIMEOUT_MS) });
    // Seconds, or an HTTP date.
    const raw = res.headers.get('retry-after');
    const at = raw === null ? NaN : /^\d+$/.test(raw.trim()) ? Date.now() + Number(raw) * 1000 : Date.parse(raw);
    const retryAt = Number.isFinite(at) && at > Date.now() ? { retryAt: at } : {};
    void res.body?.cancel().catch(() => {});
    return { up: !(res.status === 429 || res.status === 529 || res.status >= 500), ...retryAt };
  } catch {
    return { up: false };
  }
}

function hostOf(base: string): string {
  try {
    return new URL(base).host;
  } catch {
    return base;
  }
}

/** Only source metadata leaves the daemon. CLI account details and credentials stay local. */
export function claudeSource(): Promise<ClaudeSourceResponse> {
  const { base, headers } = endpoint(true);
  let host: string | null = null;
  try { host = new URL(base).host || null; } catch { /* An invalid base cannot identify a host. */ }
  const status: ClaudeSourceResponse = { mode: 'unknown', host, plan: null, platform: null };
  if (host && host !== 'api.anthropic.com') return Promise.resolve({ ...status, mode: 'gateway' });
  if (headers.authorization || headers['x-api-key']) return Promise.resolve({ ...status, mode: 'api' });
  return new Promise((resolve) => {
    execFile('claude', ['auth', 'status', '--json'], { cwd: homedir(), timeout: 5_000, maxBuffer: 32_768 }, (_err, stdout) => {
      try {
        const auth = JSON.parse(stdout) as Record<string, unknown>;
        const slug = (value: unknown): string | null =>
          typeof value === 'string' && /^[a-z0-9_-]{1,40}$/i.test(value) ? value : null;
        const platform = slug(auth.apiProvider);
        const plan = slug(auth.subscriptionType);
        const mode = auth.loggedIn === false ? 'signed-out' : auth.loggedIn === true && auth.authMethod === 'claude.ai' ? 'subscription'
          : auth.loggedIn === true ? 'api' : 'unknown';
        resolve({ ...status, mode, platform, plan: mode === 'subscription' ? plan : null });
      } catch {
        resolve(status);
      }
    });
  });
}

/**
 * The headers an AI gateway says what is left of its budget in, in cents (Amendment 247): after the
 * request, and before it, which is the same for one refused before it ran.
 */
export const BALANCE_HEADERS = ['aigw-spend-remaining-cents', 'aigw-spend-remaining-before-cents'] as const;

/** The gateway exposes no billing account ID. Use the endpoint and currently configured credential. */
export function gatewayAllowanceAccount(db: Db): string | null {
  const { base, headers } = endpoint(true);
  const credential = headers.authorization ?? headers['x-api-key'];
  const host = hostOf(base);
  return credential && host && host !== 'api.anthropic.com'
    ? allowanceAccount(db, JSON.stringify([base, credential]), true) : null;
}

/**
 * What the AI gateway has left of its budget, in dollars, or null when it doesn't say (Amendment 247).
 * Read from the headers of a message asking for 0 tokens, which the gateway refuses before it runs a
 * model and so costs nothing; if that answer carries none, one asking for 1, which costs a fraction
 * of a cent. On a served model: the gateway refuses a name it doesn't know before it says its balance.
 * The answer's body is never read, as it can echo what was sent. Throws without a gateway in front.
 */
export async function askBalance(): Promise<number | null> {
  const { base, headers } = endpoint();
  const host = hostOf(base);
  if (host === 'api.anthropic.com') throw new Error('Claude goes straight to api.anthropic.com, which has no gateway balance to read');
  const served = (await modelSources.gateway()).models.map((m) => m.id);
  const model = served.find((id) => isClaude(id) && !/\[1m\]$/i.test(id)) ?? served[0];
  if (!model) throw new Error(`${host} lists no models to ask about`);
  for (const maxTokens of [0, 1]) {
    const res = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ model, max_tokens: maxTokens, messages: [{ role: 'user', content: '.' }] }),
      signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
    });
    void res.body?.cancel().catch(() => {});
    for (const name of BALANCE_HEADERS) {
      const raw = res.headers.get(name);
      const cents = raw === null ? NaN : Number(raw.trim());
      if (raw !== null && raw.trim() !== '' && Number.isFinite(cents) && cents >= 0) return cents / 100;
    }
    // A refused login won't say on a second try either.
    if (res.status === 401 || res.status === 403) break;
  }
  return null;
}

/** Exported so session/verify.ts can read a served list from a local server (Amendment 120). */
export async function askGateway(): Promise<{ host: string; models: ServedModel[] }> {
  const { base, headers } = endpoint();
  const host = hostOf(base);
  const models: ServedModel[] = [];
  let after: string | null = null;
  // Pages, in case a gateway serves more than one page's worth. Five is far past any seen.
  for (let page = 0; page < 5; page++) {
    const url = `${base}/v1/models?limit=1000${after ? `&after_id=${encodeURIComponent(after)}` : ''}`;
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(ASK_TIMEOUT_MS) });
    // The status only: a body can echo what was sent.
    if (!res.ok) throw new Error(`${host} answered ${res.status} to a request for its models`);
    const body = (await res.json()) as {
      data?: { id?: unknown; display_name?: unknown; max_input_tokens?: unknown }[];
      has_more?: unknown;
      last_id?: unknown;
    };
    for (const m of body.data ?? []) {
      if (typeof m.id !== 'string' || !m.id) continue;
      models.push({
        id: m.id,
        ...(typeof m.display_name === 'string' && m.display_name !== m.id ? { displayName: m.display_name } : {}),
        // The window the handoff cap is a quarter of (Amendment 120); a gateway that does not say leaves the floor.
        ...(typeof m.max_input_tokens === 'number' && m.max_input_tokens >= 1 ? { contextTokens: m.max_input_tokens } : {}),
      });
    }
    if (body.has_more !== true || typeof body.last_id !== 'string') break;
    after = body.last_id;
  }
  return { host, models };
}

/** A prompt that never sends: the query is opened only to be asked a question. */
async function* silence(): AsyncGenerator<SDKUserMessage> {
  await new Promise(() => {});
}

async function askClaudeCode(): Promise<ModelInfo[]> {
  const q = query({ prompt: silence(), options: { cwd: homedir() } });
  try {
    return await withTimeout(q.supportedModels(), 'Claude Code did not list its models');
  } finally {
    q.close();
  }
}

const claudeUsageCache = new UsageCache();
let claudeUsageInFlight: ReturnType<typeof readClaudeUsage> | undefined;

export async function claudeUsage(db: Db, includeHistory: boolean): Promise<ClaudeUsageResponse> {
  claudeUsageInFlight ??= readClaudeUsage().finally(() => { claudeUsageInFlight = undefined; });
  const { account, data } = await claudeUsageInFlight;
  return { ...data,
    fiveHour: subscriptionAllowance(db, 'claude-five-hour', account, data.fiveHour, data.checkedAt, data.stale, includeHistory),
    weekly: subscriptionAllowance(db, 'claude-week', account, data.weekly, data.checkedAt, data.stale, includeHistory),
  };
}

async function readClaudeUsage(): Promise<{ account: string | null; data: ClaudeUsageResponse }> {
  const q = modelSources.claudeUsage();
  try {
    const usage = q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
    const unavailable = { account: null, data: { fiveHour: null, weekly: null, checkedAt: null } };
    if (typeof usage !== 'function') return unavailable;
    const account = await withTimeout(q.accountInfo(), 'Claude Code did not identify its account');
    if (account.apiProvider && account.apiProvider !== 'firstParty') {
      return unavailable;
    }
    const key = account.email ? JSON.stringify([account.email, account.organization, account.subscriptionType]) : null;
    const result = await claudeUsageCache.read(key, async () => {
      const usageData = await withTimeout(usage.call(q, { skipBehaviors: true }), 'Claude Code did not report subscription usage');
      const limits = usageData.rate_limits_available ? usageData.rate_limits : null;
      const windows: CodexUsageWindow[] = [];
      for (const [window, durationMinutes] of [[limits?.five_hour, 300], [limits?.seven_day, 10_080]] as const) {
        const used = window?.utilization;
        if (typeof used !== 'number' || !Number.isFinite(used) || used < 0 || used > 100) continue;
        const reset = window?.resets_at;
        windows.push({ remainingPercent: 100 - used, durationMinutes,
          resetsAt: typeof reset === 'string' && Number.isFinite(Date.parse(reset)) ? reset : null });
      }
      return windows;
    });
    return { account: key, data: {
      fiveHour: result.windows.find((w) => w.durationMinutes === 300) ?? null,
      weekly: result.windows.find((w) => w.durationMinutes === 10_080) ?? null,
      checkedAt: result.checkedAt ?? null,
      ...(result.stale ? { stale: true } : {}),
    } };
  } finally {
    q.close();
  }
}

function withTimeout<T>(p: Promise<T>, why: string): Promise<T> {
  let t: NodeJS.Timeout | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      t = setTimeout(() => reject(new Error(`${why} within ${ASK_TIMEOUT_MS / 1000}s`)), ASK_TIMEOUT_MS);
    }),
  ]).finally(() => clearTimeout(t));
}

const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err));

// ─────────────────────────────────────────────────────────────────────────────
// Combining — pure, so verify.ts checks it without either source
// ─────────────────────────────────────────────────────────────────────────────

/** Claude Code's `[1m]` suffix asks for the 1M context window of the model before it. */
const baseId = (id: string): string => id.replace(/\[1m\]$/i, '');

export const isClaude = (id: string): boolean => /anthropic|claude/i.test(id);

const EFFORTS: EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const efforts = (m: ModelInfo | undefined): EffortLevel[] | undefined => {
  const levels = m?.supportedEffortLevels?.filter((e): e is EffortLevel => EFFORTS.includes(e as EffortLevel));
  return levels && levels.length > 0 ? levels : undefined;
};

/** What Claude Code resolves a row to — an alias row names the id it stands for. */
const resolvedOf = (m: ModelInfo): string => m.resolvedModel ?? m.value;

export function combine(
  served: { host: string; models: ServedModel[] } | null,
  claudeCode: ModelInfo[] | null,
  notes: string[] = [],
  now = new Date(),
): ModelCatalog {
  const cc = claudeCode ?? [];
  const fetchedAt = now.toISOString();
  const note = notes.length ? notes.join(' · ') : undefined;

  /**
   * Claude Code's row for an exact id: the row named for it, else a tier row that resolves
   * to it. Never `default` or `best` — "Default (recommended)" is what a row is for, not
   * what the model is called.
   */
  const rowFor = (id: string): ModelInfo | undefined =>
    cc.find((m) => m.value === id) ??
    cc.find((m) => resolvedOf(m) === id && !UNNAMED.includes(m.value));
  const order = (id: string): number => {
    const i = cc.findIndex((m) => resolvedOf(m) === id || m.value === id);
    return i < 0 ? Number.MAX_SAFE_INTEGER : i;
  };
  const sort = (xs: ModelOption[]): ModelOption[] =>
    xs.sort(
      (a, b) =>
        Number(b.claude) - Number(a.claude) || order(a.id) - order(b.id) || a.id.localeCompare(b.id),
    );

  if (served) {
    const ids = new Set(served.models.map((m) => m.id));
    const options: ModelOption[] = served.models.map((m) => {
      const r = rowFor(m.id);
      const levels = efforts(r);
      return {
        id: m.id,
        label: r?.displayName ?? m.displayName ?? m.id,
        claude: isClaude(m.id),
        ...(levels ? { effortLevels: levels } : {}),
      };
    });
    // Claude Code can ask for a served model's 1M context window; offer that as its own
    // choice, since it is billed and behaves differently.
    for (const m of cc) {
      const id = resolvedOf(m);
      if (id === baseId(id) || !ids.has(baseId(id)) || options.some((o) => o.id === id)) continue;
      const of = options.find((o) => o.id === baseId(id))!;
      const levels = efforts(m);
      options.push({ id, label: `${of.label} · 1M context`, claude: of.claude, ...(levels ? { effortLevels: levels } : {}) });
    }
    return {
      models: sort(options),
      tiers: tiersFrom(cc, (id) => ids.has(baseId(id))),
      source: 'gateway',
      host: served.host,
      ...(note ? { note } : {}),
      fetchedAt,
    };
  }

  if (cc.length > 0) {
    const options = new Map<string, ModelOption>();
    for (const m of cc) {
      const id = resolvedOf(m);
      if (options.has(id)) continue;
      const levels = efforts(m);
      options.set(id, { id, label: m.displayName, claude: isClaude(id), ...(levels ? { effortLevels: levels } : {}) });
    }
    return {
      models: sort([...options.values()]),
      tiers: tiersFrom(cc, () => true),
      source: 'claude-code',
      ...(note ? { note } : {}),
      fetchedAt,
    };
  }

  return { models: [], tiers: {}, source: 'none', ...(note ? { note } : {}), fetchedAt };
}

function tiersFrom(cc: ModelInfo[], served: (id: string) => boolean): ModelCatalog['tiers'] {
  const tiers: ModelCatalog['tiers'] = {};
  for (const t of TIERS) {
    const row = cc.find((m) => m.value === t);
    if (row && served(resolvedOf(row))) tiers[t] = resolvedOf(row);
  }
  return tiers;
}

// ─────────────────────────────────────────────────────────────────────────────
// The cache
// ─────────────────────────────────────────────────────────────────────────────

let last: ModelCatalog | null = null;
let lastAt = 0;
let asking: Promise<ModelCatalog> | null = null;

/** The catalog, asked for when it is older than ten minutes or `fresh` is set. */
export function catalog(fresh = false): Promise<ModelCatalog> {
  if (!fresh && last && Date.now() - lastAt < TTL_MS) return Promise.resolve(last);
  // One question at a time: two tabs opening Spawn start one Claude Code process, not two.
  asking ??= (async () => {
    const [g, c] = await Promise.allSettled([
      withTimeout(modelSources.gateway(), 'the model API did not list its models'),
      modelSources.claudeCode(),
    ]);
    const notes: string[] = [];
    if (g.status === 'rejected') notes.push(`${reason(g.reason)} — showing Claude Code's list, which is what your settings name rather than what is served`);
    if (c.status === 'rejected') notes.push(`Claude Code: ${reason(c.reason)} — names and effort levels are missing`);
    last = combine(g.status === 'fulfilled' ? g.value : null, c.status === 'fulfilled' ? c.value : null, notes);
    lastAt = Date.now();
    // What the gateway said each model takes in, for the handoff cap (Amendment 120).
    if (g.status === 'fulfilled') recordWindows('claude', g.value.models.map((m) => ({ id: m.id, tokens: m.contextTokens })));
    return last;
  })().finally(() => {
    asking = null;
  });
  return asking;
}

/** The last catalog, without asking. Null until something has asked. */
export function known(): ModelCatalog | null {
  return last;
}

/** Forget the cache — verify.ts, between its fakes. */
export function forgetCatalog(): void {
  last = null;
  lastAt = 0;
}

/**
 * Why `model` can't be given to an agent, or null when it can.
 *
 * Nicknames are refused outright: an agent keeps the exact id it runs on. An id is
 * refused for not being served only when the gateway itself said what it serves —
 * Claude Code's list is what the settings name, and nothing at all proves nothing.
 */
export function refusal(model: string): string | null {
  const cat = known();
  if ((MODEL_NICKNAMES as readonly string[]).includes(model)) {
    const means = TIERS.includes(model as ModelTier) ? cat?.tiers[model as ModelTier] : undefined;
    return `"${model}" is a nickname, and Conductor gives agents exact ids${means ? ` — it currently means ${means}` : ''}.`;
  }
  if (cat?.source === 'gateway' && !cat.models.some((m) => m.id === model)) {
    return `${cat.host ?? 'the model API'} does not serve "${model}" — pick one of ${cat.models.map((m) => m.id).join(', ')}.`;
  }
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Every other provider (Amendment 78)
// ─────────────────────────────────────────────────────────────────────────────

/** What this needs of a provider's factory. Passed in, so models.ts never imports the registry. */
type Lister = Pick<BackendFactory, 'listModels'>;

const lists = new Map<string, ProviderModelList>();
const listedAt = new Map<string, number>();
const listing = new Map<string, Promise<ProviderModelList>>();

/** Where a credential could be read from, so a failure's words can't carry one out. */
const SECRET_ENV = ['OPENROUTER_API_KEY', 'COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'];

/**
 * A failure in words fit for a note: its first line, cut short, with anything shaped like
 * a credential — or equal to one in the environment — taken out.
 */
function plain(err: unknown): string {
  let text = (reason(err).split('\n')[0] ?? '').trim();
  for (const name of SECRET_ENV) {
    const v = process.env[name];
    if (v && v.length >= 8) text = text.split(v).join('[redacted]');
  }
  text = text
    .replace(/\b(?:sk|ghp|gho|ghu|ghs|ghr)[-_][A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{8,}/g, '[redacted]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]');
  return text.length > 300 ? `${text.slice(0, 300)}…` : text || 'no reason given';
}

/**
 * What `provider` offers, from `factory.listModels()`. Never throws: a provider that isn't
 * registered, or whose listing fails or hangs, answers an empty list with a note saying
 * why. Only a list that came back is cached, so a failure is asked again next time.
 */
export function providerModels(provider: string, factory: Lister | undefined, fresh = false): Promise<ProviderModelList> {
  if (!factory) {
    return Promise.resolve({
      provider,
      models: [],
      note: `${provider} isn't available in this build yet, so it can't say what it offers`,
      fetchedAt: new Date().toISOString(),
    });
  }
  const cached = lists.get(provider);
  if (!fresh && cached && Date.now() - (listedAt.get(provider) ?? 0) < TTL_MS) return Promise.resolve(cached);
  const pending = listing.get(provider);
  if (pending) return pending;
  const asked = (async (): Promise<ProviderModelList> => {
    try {
      const raw = await withTimeout(Promise.resolve().then(() => factory.listModels()), `${provider} did not list its models`);
      const models: ProviderModelList['models'] = [];
      for (const m of Array.isArray(raw) ? raw : []) {
        const id = typeof m?.id === 'string' ? m.id.trim() : '';
        if (!id || models.some((x) => x.id === id)) continue;
        const name = typeof m.displayName === 'string' && m.displayName.trim() ? m.displayName.trim() : id;
        const efforts = Array.isArray(m.efforts) ? m.efforts.filter((e): e is string => typeof e === 'string') : [];
        models.push({ id, displayName: name, ...(efforts.length > 0 ? { efforts } : {}) });
      }
      const list: ProviderModelList = {
        provider,
        models,
        ...(models.length === 0 ? { note: `${provider} listed no models` } : {}),
        fetchedAt: new Date().toISOString(),
      };
      lists.set(provider, list);
      listedAt.set(provider, Date.now());
      return list;
    } catch (err) {
      return { provider, models: [], note: `${provider} couldn't be asked for its models: ${plain(err)}`, fetchedAt: new Date().toISOString() };
    }
  })().finally(() => listing.delete(provider));
  listing.set(provider, asked);
  return asked;
}

/** Forget every provider's list — verify.ts, between its fakes. */
export function forgetProviderModels(): void {
  lists.clear();
  listedAt.clear();
}

/**
 * Why `model` can't be given to an agent on the provider `list` is from, or null when it
 * can. An empty list refuses nothing: the provider couldn't be asked, and nothing at all
 * proves nothing — the same rule as Claude's.
 */
export function providerModelRefusal(list: ProviderModelList, model: string): string | null {
  if (list.models.length === 0 || list.models.some((m) => m.id === model)) return null;
  const some = list.models.length <= 12
    ? `pick one of ${list.models.map((m) => m.id).join(', ')}`
    : `pick one of the ${list.models.length} it lists at GET /api/models?provider=${list.provider}`;
  return `${list.provider} does not offer "${model}" — ${some}.`;
}
