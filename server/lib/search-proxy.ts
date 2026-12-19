/**
 * Client for the inference proxy's search/scrape API — the same local proxy
 * that serves the OpenAI-compatible LLM endpoint (see llm.ts). One request in,
 * one normalized response out; provider failover happens server-side.
 *
 *   GET /api/search?q=<query>&limit=<1-50>[&sites=a.com,b.com][&exclude_sites=…]
 *                  [&date=day|week|month|year][&date_from=YYYY-MM-DD&date_to=YYYY-MM-DD]
 *                  [&date_strict=true][&detail=short|medium|long|&snippet_length=120..2000]
 *     → { results: [{title, url, snippet, score?, relevance?, type?, source_quality?,
 *         snippet_type?, provider?, published?, cluster_size?}], query, provider,
 *         count, limit, empty_reason?, stats?, filters? }
 *   GET /api/scrape?url=<https-url>&format=json
 *     → { url, title, content, provider }
 *
 * Errors: 400 bad request · 422 filters_unsupported (no proxy provider can
 * honor the requested filters — the proxy never returns unfiltered results)
 * · 429 rate limited (Retry-After) · 502 all providers failed · 503 scrape
 * disabled. Callers treat 400 as a request error (no fallback), 422 as "no
 * proxy provider can honor these filters" (only filter-capable direct
 * fallbacks may still be tried, never unfiltered), and other failures as
 * "proxy unavailable" (web-search to the next provider, web-fetch to the
 * direct hardened fetch).
 *
 * Configuration (env vars):
 *   SEARCH_PROXY_URL  Proxy root (e.g. http://127.0.0.1:3003). Defaults to
 *                     LLM_BASE_URL with its version segment stripped
 *                     (…/api/v1 → root), so the zero-config setup points at
 *                     the same host as the LLM calls.
 *   SEARCH_API_KEY    Bearer key (`Authorization: Bearer ik-…`). Defaults to
 *                     LLM_API_KEY (legacy: INFERENCE_API_KEY) — same proxy,
 *                     same key. Unset is fine: requests from the LAN skip
 *                     auth.
 *
 * The scrape `depth` parameter is left at its `auto` default — the proxy's
 * own tip: only pin `advanced`/`basic` when you already know the page type.
 */

const DEFAULT_LLM_BASE_URL = 'http://127.0.0.1:3003/api/v1';

const PROXY_TIMEOUT_MS = 30_000; // scrape may fail over between providers server-side
const RETRY_AFTER_CAP_MS = 5_000; // a chat tool call must not stall on a long rate limit

/**
 * Root of the search/scrape proxy (no trailing slash): SEARCH_PROXY_URL when
 * set, else LLM_BASE_URL minus its version segment (`/v1`, `/api/v1`,
 * `/api/paas/v4`, …).
 */
export function searchProxyBase(): string {
  const override = process.env.SEARCH_PROXY_URL?.replace(/\/+$/, '');
  if (override) return override;
  const llmBase = (process.env.LLM_BASE_URL || DEFAULT_LLM_BASE_URL).replace(/\/+$/, '');
  return llmBase.replace(/\/(api\/)?v\d+$/, '');
}

/** Bearer key for the proxy: SEARCH_API_KEY, else the LLM key; LAN needs none. */
function authHeaders(): Record<string, string> {
  const key = process.env.SEARCH_API_KEY || process.env.LLM_API_KEY || process.env.INFERENCE_API_KEY || '';
  return key ? { Authorization: `Bearer ${key}` } : {};
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * GET {proxy}{path}?<params> with auth and a timeout. Honors a single 429
 * `Retry-After` (capped — past the cap the caller is better served by its
 * own fallback than by waiting).
 */
async function proxyApiGet(
  path: string,
  params: Record<string, string>,
  timeoutMs = PROXY_TIMEOUT_MS,
): Promise<Response> {
  const url = new URL(path, searchProxyBase());
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const headers = authHeaders();

  let res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  if (res.status === 429) {
    const secs = Number(res.headers.get('retry-after'));
    const waitMs = Number.isFinite(secs) && secs > 0 ? Math.min(secs * 1000, RETRY_AFTER_CAP_MS) : 0;
    void res.body?.cancel().catch(() => {});
    if (waitMs > 0) await sleep(waitMs);
    res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  }
  return res;
}

/**
 * Structured error from the proxy. Callers distinguish request errors
 * (400 malformed / 422 filters_unsupported) from unavailability (network,
 * 429, 502, …), which are safe to fall back from.
 */
export class SearchProxyError extends Error {
  status: number;
  code?: string;
  unsupportedFilters?: string[];

  constructor(
    message: string,
    status: number,
    info: { code?: string; unsupportedFilters?: string[] } = {},
  ) {
    super(message);
    this.name = 'SearchProxyError';
    this.status = status;
    this.code = info.code;
    this.unsupportedFilters = info.unsupportedFilters;
  }
}

async function errorFrom(res: Response, what: string): Promise<SearchProxyError> {
  const text = await res.text().catch(() => '');
  let message = text.slice(0, 300);
  let code: string | undefined;
  let unsupportedFilters: string[] | undefined;
  try {
    const body = JSON.parse(text) as { error?: unknown };
    const e = body?.error;
    if (e && typeof e === 'object') {
      const obj = e as { code?: unknown; message?: unknown; unsupported_filters?: unknown };
      if (typeof obj.message === 'string') message = obj.message;
      if (typeof obj.code === 'string') code = obj.code;
      if (Array.isArray(obj.unsupported_filters)) unsupportedFilters = obj.unsupported_filters.map(String);
    } else if (typeof e === 'string') {
      message = e;
    }
  } catch {
    // not JSON — keep the raw text excerpt
  }
  return new SearchProxyError(
    `search proxy ${what} HTTP ${res.status}: ${message.slice(0, 300)}`,
    res.status,
    { code, unsupportedFilters },
  );
}

// --- Search ------------------------------------------------------------------

export interface ProxySearchOptions {
  /** Results to request (default 8, clamped 1–50; the proxy may cap lower). */
  limit?: number;
  /** Restrict results to these domains (path prefixes allowed). */
  sites?: string[];
  /** Exclude these domains. */
  excludeSites?: string[];
  /** Relative publication-date window (day/week/month/year). */
  date?: 'day' | 'week' | 'month' | 'year';
  /** Explicit publication-date range, YYYY-MM-DD (wins over `date`). */
  dateFrom?: string;
  dateTo?: string;
  /** Enforce the date window locally in the proxy's ranker (drop undated). */
  dateStrict?: boolean;
  /** Snippet length preset (250 / 600 / 1200 chars). */
  detail?: 'short' | 'medium' | 'long';
  /** Target snippet max chars, 120–2000 (wins over `detail`). */
  snippetLength?: number;
}

export interface ProxySearchHit {
  title: string;
  url: string;
  snippet: string;
  /** Combined ranking score (0..1), when ranked by the proxy. */
  score?: number;
  /** Relevance component of `score` (0..1). */
  relevance?: number;
  /** Inferred content type (article, docs, forum, …). */
  type?: string;
  /** Domain-quality tier: high | medium | low | unknown. */
  source_quality?: string;
  /** Snippet shape: list | prose. */
  snippet_type?: string;
  /** Upstream provider that returned this hit. */
  provider?: string;
  /** Publication date (YYYY-MM-DD), when reported. */
  published?: string;
  /** Near-duplicate cluster size (absent when 1). */
  cluster_size?: number;
}

export interface ProxySearchFilters {
  sites?: string[];
  sites_truncated?: { requested_total: number; applied: number };
  exclude_sites?: string[];
  exclude_sites_truncated?: { requested_total: number; applied: number };
  date?: string;
  date_from?: string;
  date_to?: string;
  applied?: boolean;
  applied_by?: Record<string, boolean>;
  truncated?: boolean;
  truncation_note?: string;
  date_mode?: string;
  date_strict?: boolean;
  note?: string;
  date_note?: string;
}

export interface ProxySearchStats {
  input?: number;
  returned?: number;
  dropped_relevance?: number;
  dropped_date?: number;
  dropped_diversity?: number;
  duplicates?: number;
  clusters?: number;
  relevance_floor?: number;
  date_mode?: string;
  max_per_domain?: number;
}

export interface ProxySearchResponse {
  /** Echoed query (per the API spec; may differ in normalization). */
  query: string;
  /** Upstream provider the proxy's failover picked (exa, tavily, …). */
  provider: string;
  results: ProxySearchHit[];
  count: number;
  limit?: number;
  /** Present when the search completed with zero results (e.g. no_relevant_results). */
  empty_reason?: string;
  stats?: ProxySearchStats;
  filters?: ProxySearchFilters;
}

interface RawProxySearchHit {
  title?: string;
  url?: string;
  snippet?: string;
  score?: number;
  relevance?: number;
  type?: string;
  source_quality?: string;
  snippet_type?: string;
  provider?: string;
  published?: string;
  cluster_size?: number;
}

function mapProxyHit(r: RawProxySearchHit): ProxySearchHit {
  const hit: ProxySearchHit = { title: r.title ?? '', url: r.url ?? '', snippet: r.snippet ?? '' };
  if (typeof r.score === 'number') hit.score = r.score;
  if (typeof r.relevance === 'number') hit.relevance = r.relevance;
  if (typeof r.type === 'string') hit.type = r.type;
  if (typeof r.source_quality === 'string') hit.source_quality = r.source_quality;
  if (typeof r.snippet_type === 'string') hit.snippet_type = r.snippet_type;
  if (typeof r.provider === 'string') hit.provider = r.provider;
  if (typeof r.published === 'string') hit.published = r.published;
  if (typeof r.cluster_size === 'number') hit.cluster_size = r.cluster_size;
  return hit;
}

/** Search via the proxy. Throws SearchProxyError on any failure — the caller decides. */
export async function proxySearch(
  query: string,
  options: ProxySearchOptions = {},
): Promise<ProxySearchResponse> {
  const rawLimit = Number(options.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 8;
  const params: Record<string, string> = {
    q: query,
    limit: String(Math.min(Math.max(1, Math.round(limit)), 50)),
  };
  if (options.sites?.length) params.sites = options.sites.join(',');
  if (options.excludeSites?.length) params.exclude_sites = options.excludeSites.join(',');
  if (options.date) params.date = options.date;
  if (options.dateFrom) params.date_from = options.dateFrom;
  if (options.dateTo) params.date_to = options.dateTo;
  if (options.dateStrict) params.date_strict = 'true';
  if (options.snippetLength !== undefined) params.snippet_length = String(options.snippetLength);
  else if (options.detail) params.detail = options.detail;

  const res = await proxyApiGet('/api/search', params);
  if (!res.ok) throw await errorFrom(res, 'search');

  const data = (await res.json()) as {
    query?: string;
    provider?: string;
    results?: RawProxySearchHit[];
    count?: number;
    limit?: number;
    empty_reason?: string;
    stats?: ProxySearchStats;
    filters?: ProxySearchFilters;
  };
  const results = (Array.isArray(data.results) ? data.results : []).map(mapProxyHit);
  return {
    query: data.query ?? query,
    provider: data.provider ?? 'proxy',
    results,
    count: typeof data.count === 'number' ? data.count : results.length,
    ...(typeof data.limit === 'number' ? { limit: data.limit } : {}),
    ...(typeof data.empty_reason === 'string' ? { empty_reason: data.empty_reason } : {}),
    ...(data.stats && typeof data.stats === 'object' ? { stats: data.stats } : {}),
    ...(data.filters && typeof data.filters === 'object' ? { filters: data.filters } : {}),
  };
}

// --- Scrape ------------------------------------------------------------------

export interface ProxyScrapeResult {
  /** Final URL (redirects resolved server-side), when reported. */
  url?: string;
  title?: string;
  content: string;
  /** Upstream scrape provider the proxy's failover picked. */
  provider?: string;
}

/**
 * Scrape a page to readable text via the proxy (`format=json`, `depth=auto`).
 * Throws on any failure — web-fetch then falls back to its direct fetch.
 */
export async function proxyScrape(url: string): Promise<ProxyScrapeResult> {
  const res = await proxyApiGet('/api/scrape', { url, format: 'json' });
  if (!res.ok) throw await errorFrom(res, 'scrape');

  const data = (await res.json()) as {
    url?: string;
    title?: string;
    content?: string;
    provider?: string;
  };
  return {
    url: data.url,
    title: data.title,
    content: String(data.content ?? ''),
    provider: data.provider,
  };
}
