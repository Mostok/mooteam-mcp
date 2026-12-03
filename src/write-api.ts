import type { Config } from './config.js';
import { MooTeamError } from './errors.js';
import { readLimited } from './api-client.js';

const reads = /^\/(?:workspaces\/profile|tasks\/\d+|projects\/\d+|project-team-maps|task-statuses|comments(?:\/\d+)?|task-times|files\/\d+)$/;
const writes: Record<string, RegExp> = {
  POST: /^\/(?:comments|task-times|files\/upload)$/,
  PUT: /^\/(?:comments|tasks)\/\d+$/,
  DELETE: /^\/comments\/\d+$/,
};

export class WriteRejection extends MooTeamError {}

/** Separate v2 transport. A dispatched mutation is never automatically retried. */
export class WriteApi {
  private nextRequest = 0;
  private pacing: Promise<void> = Promise.resolve();
  constructor(readonly config: Config, readonly fetcher: typeof fetch = fetch) {}

  private async pace() {
    const turn = this.pacing.then(async () => {
      const delay = Math.max(0, this.nextRequest - Date.now());
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      this.nextRequest = Date.now() + (this.config.writeRequestIntervalMs ?? 500);
    });
    this.pacing = turn.catch(() => {});
    await turn;
  }

  async request(method: string, path: string, body?: FormData | Record<string, unknown>, query: Record<string, string | number> = {}, readAttempt = 0): Promise<any> {
    if (method === 'GET' ? !reads.test(path) : !writes[method]?.test(path)) throw new MooTeamError('ROUTE_NOT_ALLOWED', 'Unsupported write API method or route.');
    if (method !== 'GET' && !this.config.writesEnabled) throw new MooTeamError('WRITES_DISABLED', 'Set MOOTEAM_WRITES=on to enable task updates.');
    const url = new URL('https://api.moo.team/api/v2' + path);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
    const headers: Record<string, string> = { Authorization: 'Bearer ' + this.config.token, 'X-MT-Company': this.config.company };
    const multipart = body instanceof FormData;
    if (body && !multipart) headers['Content-Type'] = 'application/json';
    let response: Response;
    try {
      await this.pace();
      response = await this.fetcher(url, { method, headers, body: body ? multipart ? body : JSON.stringify(body) : undefined, redirect: 'manual', signal: AbortSignal.timeout(this.config.timeoutMs) });
      if (!response.ok) {
        await response.body?.cancel();
        if (method === 'GET' && [429, 502, 503, 504].includes(response.status) && readAttempt < 3) {
          const delay = Math.min(10000, Math.max(1000, Number(response.headers.get('retry-after')) * 1000 || 2000));
          await new Promise(resolve => setTimeout(resolve, delay));
          return this.request(method, path, body, query, readAttempt + 1);
        }
        const code = response.status >= 500 || response.status === 408 ? 'WRITE_OUTCOME_UNKNOWN' : response.status === 401 ? 'AUTH_EXPIRED' : response.status === 403 ? 'ACCESS_DENIED' : 'API_REJECTED';
        const ErrorType = method !== 'GET' && response.status < 500 && response.status !== 408 ? WriteRejection : MooTeamError;
        throw new ErrorType(code, `Moo.team returned HTTP ${response.status}.`, response.status);
      }
      if (response.status === 204) return {};
      return JSON.parse(Buffer.from(await readLimited(response, 8 * 1024 * 1024)).toString('utf8'));
    } catch (error) {
      if (error instanceof MooTeamError && error.status) throw error;
      throw new MooTeamError(method === 'GET' ? 'READ_FAILED' : 'WRITE_OUTCOME_UNKNOWN', 'Could not verify the API response. Check the operation before retrying.');
    }
  }

  async collection(path: string, query: Record<string, string | number> = {}) {
    const items: any[] = [];
    let expectedTotal: number | undefined;
    const seenPages = new Set<string>();
    for (let page = 1; page <= this.config.maxPages; page++) {
      const body = await this.request('GET', path, undefined, { ...query, page, 'per-page': 100 });
      if (!Array.isArray(body.items) || !body._meta || Number(body._meta.currentPage) !== page) throw new MooTeamError('INCOMPLETE_SOURCE', 'Write validation requires complete, consistent pagination.');
      const total = Number(body._meta.totalCount);
      if (!Number.isSafeInteger(total) || total < 0 || expectedTotal !== undefined && expectedTotal !== total) throw new MooTeamError('INCOMPLETE_SOURCE', 'Collection changed during write validation.');
      expectedTotal = total;
      const fingerprint = JSON.stringify(body.items);
      if (body.items.length && seenPages.has(fingerprint)) throw new MooTeamError('INCOMPLETE_SOURCE', 'A validation page was repeated.');
      seenPages.add(fingerprint);
      items.push(...body.items);
      if (page >= Number(body._meta.pageCount)) {
        if (items.length !== Number(body._meta.totalCount)) break;
        return items;
      }
    }
    throw new MooTeamError('INCOMPLETE_SOURCE', 'The validation collection exceeded its page budget or changed during reading.');
  }
}

export function form(values: Record<string, unknown>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(values)) data.append(key, typeof value === 'string' ? value : JSON.stringify(value));
  return data;
}
