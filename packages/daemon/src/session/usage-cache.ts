import type { CodexUsageResponse, CodexUsageWindow } from '@conductor/shared';

const FRESH_MS = 60_000;
const MAX_BACKOFF_MS = 5 * 60_000;

/** Cache only identified accounts. Never serve one account's last reading to another. */
export class UsageCache {
  #accounts = new Map<string, {
    value?: CodexUsageResponse;
    inFlight?: Promise<CodexUsageResponse>;
    retryAt?: number;
    failures: number;
  }>();

  constructor(private readonly now: () => number = Date.now) {}

  async read(account: string | null, load: () => Promise<CodexUsageWindow[]>): Promise<CodexUsageResponse> {
    const sample = async (): Promise<CodexUsageResponse> => ({
      windows: await load(),
      checkedAt: new Date(this.now()).toISOString(),
    });
    if (!account) return sample();
    let entry = this.#accounts.get(account);
    if (!entry) {
      entry = { failures: 0 };
      this.#accounts.set(account, entry);
    }
    if (entry.inFlight) return entry.inFlight;
    const cached = entry.value;
    const now = this.now();
    const checkedAt = Date.parse(cached?.checkedAt ?? '');
    const expired = cached?.windows.some((w) => {
      const reset = Date.parse(w.resetsAt ?? '');
      return checkedAt < reset && reset <= now;
    });
    if (entry.retryAt && entry.retryAt > now) {
      if (cached) return { ...cached, stale: true };
      throw new Error('Usage is temporarily unavailable.');
    }
    if (cached && now - checkedAt < FRESH_MS && !expired) return cached;

    const target = entry;
    target.inFlight = sample().then((value) => {
      target.value = value;
      target.failures = 0;
      target.retryAt = undefined;
      return value;
    }, (err: unknown) => {
      target.failures++;
      target.retryAt = this.now() + Math.min(FRESH_MS * 2 ** (target.failures - 1), MAX_BACKOFF_MS);
      if (cached) return { ...cached, stale: true };
      throw err;
    }).finally(() => { target.inFlight = undefined; });
    return target.inFlight;
  }
}
