/**
 * Read-only client for the Hubstaff public API v2, used while Hubstaff is still the time tracker.
 *
 * Verified against Hubstaff's API reference (activities, members, projects, tasks):
 * - GET /v2/organizations/{id}/activities with time_slot[start] and time_slot[stop] (stop exclusive), at most 7 days per request
 * - activity times (tracked, overall, keyboard, mouse) are seconds
 * - pagination parameters page_start_id and page_limit
 * Still to confirm against the Authentication and Pagination sections of the docs:
 * - how an access token is obtained (this client takes one ready-made)
 * - the response field that carries the next page id (read here from pagination.next_page_start_id)
 */

const DAY_MS = 24 * 3600 * 1000;
export const MAX_RANGE_DAYS = 7;

export interface HubstaffActivity {
  id: number;
  user_id: number;
  project_id: number;
  task_id: number | null;
  date: string;
  starts_at: string;
  tracked: number;
  overall: number;
  keyboard?: number;
  mouse?: number;
  billable?: boolean;
  updated_at?: string;
}

export interface HubstaffMember {
  user_id: number;
  user?: { id: number; name?: string; email?: string };
}

export interface HubstaffProject {
  id: number;
  name: string;
  status?: string;
}

export interface HubstaffClientOptions {
  accessToken: string;
  organizationId: string;
  baseUrl?: string;
  pageLimit?: number;
  fetch?: typeof fetch;
  /** Waits between retries; replaceable in tests. */
  sleep?: (ms: number) => Promise<void>;
  maxRetries?: number;
}

export class HubstaffError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'HubstaffError';
    this.status = status;
  }
}

/** Splits [start, stop) into windows of at most 7 days. */
export function windows(start: Date, stop: Date, maxDays = MAX_RANGE_DAYS): Array<[Date, Date]> {
  if (stop <= start) throw new Error('stop must be after start');
  const out: Array<[Date, Date]> = [];
  for (let t = start.getTime(); t < stop.getTime(); t += maxDays * DAY_MS) {
    out.push([new Date(t), new Date(Math.min(t + maxDays * DAY_MS, stop.getTime()))]);
  }
  return out;
}

export function createHubstaffClient(opts: HubstaffClientOptions) {
  const base = (opts.baseUrl ?? 'https://api.hubstaff.com').replace(/\/$/, '');
  const doFetch = opts.fetch ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const pageLimit = opts.pageLimit ?? 500;
  const maxRetries = opts.maxRetries ?? 5;
  const org = encodeURIComponent(opts.organizationId);

  async function get(path: string, params: Record<string, string>): Promise<Record<string, unknown>> {
    const url = `${base}${path}?${new URLSearchParams(params).toString()}`;
    for (let attempt = 0; ; attempt++) {
      const res = await doFetch(url, { headers: { Authorization: `Bearer ${opts.accessToken}`, Accept: 'application/json' } });
      if (res.ok) return (await res.json()) as Record<string, unknown>;
      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable || attempt >= maxRetries) {
        const body = await res.text().catch(() => '');
        throw new HubstaffError(res.status, `Hubstaff ${res.status} on ${path}: ${body.slice(0, 300)}`);
      }
      const retryAfter = Number(res.headers.get('retry-after'));
      await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** attempt);
    }
  }

  async function* paged<T>(path: string, key: string, params: Record<string, string>): AsyncGenerator<T> {
    let pageStart: string | undefined;
    const seen = new Set<string>();
    do {
      const body = await get(path, { ...params, page_limit: String(pageLimit), ...(pageStart ? { page_start_id: pageStart } : {}) });
      for (const item of (body[key] as T[] | undefined) ?? []) yield item;
      const next = (body.pagination as { next_page_start_id?: number | string } | undefined)?.next_page_start_id;
      pageStart = next === undefined || next === null ? undefined : String(next);
      if (pageStart && seen.has(pageStart)) throw new Error(`Hubstaff pagination repeated page ${pageStart} on ${path}`);
      if (pageStart) seen.add(pageStart);
    } while (pageStart);
  }

  return {
    /** Every 10-minute activity slot in [start, stop), fetched 7 days at a time. */
    async *activities(start: Date, stop: Date): AsyncGenerator<HubstaffActivity> {
      for (const [a, b] of windows(start, stop)) {
        yield* paged<HubstaffActivity>(`/v2/organizations/${org}/activities`, 'activities', {
          'time_slot[start]': a.toISOString(),
          'time_slot[stop]': b.toISOString(),
        });
      }
    },
    members: (): AsyncGenerator<HubstaffMember> => paged<HubstaffMember>(`/v2/organizations/${org}/members`, 'members', { include: 'users' }),
    projects: (): AsyncGenerator<HubstaffProject> => paged<HubstaffProject>(`/v2/organizations/${org}/projects`, 'projects', { status: 'all' }),
  };
}

export type HubstaffClient = ReturnType<typeof createHubstaffClient>;
