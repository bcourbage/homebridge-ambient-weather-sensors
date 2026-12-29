import { setTimeout as wait } from 'node:timers/promises';

const MAX_RETRIES = 3;
const MAX_WAIT = 60_000;

function retryDelay(header: string | null, attempt: number): number {
  const backoff = 1000 * 2 ** attempt + Math.floor(Math.random() * 500);
  if (!header) {
    return backoff;
  }
  const delay = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(delay) ? Math.max(delay, backoff) : backoff;
}

// Use only known labels. Arbitrary error fields can contain the credential-bearing URL.
function failureReason(error: unknown): string {
  if (error instanceof SyntaxError) {
    return 'invalid JSON';
  }
  const failure = error as { name?: string; code?: string; cause?: { code?: string } };
  const code = failure?.cause?.code ?? failure?.code;
  if (failure?.name === 'TimeoutError' || code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') {
    return 'request timed out';
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return `DNS lookup failed (${code})`;
  }
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'ENETUNREACH') {
    return `network failure (${code})`;
  }
  return 'request failed';
}

/** One request budget per platform, including discovery and safe mode. */
export class StationClient {
  private readonly controller = new AbortController();
  private busy = false;
  private nextAllowed = 0;

  get stopped(): boolean {
    return this.controller.signal.aborted;
  }

  stop(): void {
    this.controller.abort();
  }

  async sleep(ms: number): Promise<void> {
    await wait(ms, undefined, { signal: this.controller.signal }).catch(() => undefined);
  }

  async read(url: string, warn: (message: string) => void): Promise<unknown> {
    if (this.stopped || this.busy || Date.now() < this.nextAllowed) {
      return undefined;
    }
    this.busy = true;
    try {
      for (let attempt = 0; !this.stopped; attempt++) {
        const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(30_000)]);
        const response = await fetch(url, { signal });
        if (response.status === 429) {
          const delay = retryDelay(response.headers.get('retry-after'), attempt);
          this.nextAllowed = Date.now() + delay;
          await response.body?.cancel();
          if (attempt >= MAX_RETRIES || delay > MAX_WAIT) {
            warn('Ambient Weather rate limit reached. Deferring to a later poll after the cooldown.');
            return undefined;
          }
          warn(`Ambient Weather rate limit reached. Retry ${attempt + 1}/${MAX_RETRIES} in ${delay} ms.`);
          await this.sleep(delay);
          continue;
        }
        if (response.ok === false || response.status >= 400 || !response.headers.get('content-type')?.includes('application/json')) {
          await response.body?.cancel();
          warn(`Ambient Weather request failed (HTTP ${response.status}, expected JSON).`);
          return undefined;
        }
        const result: unknown = await response.json();
        return this.stopped ? undefined : result;
      }
    } catch (error) {
      // Never log the request URL or a fetch error carrying API keys.
      if (!this.stopped) {
        warn(`Ambient Weather: ${failureReason(error)}.`);
      }
    } finally {
      this.busy = false;
    }
    return undefined;
  }
}
