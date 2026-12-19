/**
 * Multi-provider web search with automatic fallback.
 *
 * Tries providers in preference order: inference proxy → exa → tavily →
 * tinyfish → serper. The proxy (same host as the LLM endpoint, see
 * search-proxy.ts) needs no key on the LAN and does its own provider
 * failover server-side plus ranking, dedupe and snippet selection; the
 * direct providers each need their own API key env var. Providers without a
 * key are skipped silently; providers that error at runtime fall through to
 * the next.
 *
 * Filters (sites / exclude_sites / dates) are honored by the proxy and by
 * the direct Exa/Tavily fallbacks. Providers that cannot honor a requested
 * filter are skipped: a filtered request never silently degrades to
 * unfiltered results (the proxy's 422 filters_unsupported is respected).
 */

import { proxySearch, SearchProxyError } from './search-proxy.js';
import type { ProxySearchFilters, ProxySearchStats } from './search-proxy.js';

export type SearchDateRange = 'day' | 'week' | 'month' | 'year';
export type SearchDetail = 'short' | 'medium' | 'long';

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  /** Full text content if the provider returned it (exa). */
  content?: string;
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

export interface WebSearchResult {
  query: string;
  provider: string;
  results: SearchResult[];
  count: number;
  limit?: number;
  /** Present when an honest empty result set was returned (e.g. no_relevant_results). */
  empty_reason?: string;
  stats?: ProxySearchStats;
  /** Filter echo (requested values, applied/applied_by, notes, truncation). */
  filters?: ProxySearchFilters;
  error?: string;
}

export interface WebSearchOptions {
  /** Number of results (default 5, clamped 1–50). */
  numResults?: number;
  /** Restrict results to these domains (array or comma-separated string). */
  sites?: string[] | string;
  /** Exclude these domains (array or comma-separated string). */
  excludeSites?: string[] | string;
  /** Relative publication-date window (day/week/month/year). */
  date?: SearchDateRange | string;
  /** Explicit publication-date range, YYYY-MM-DD (wins over `date`). */
  dateFrom?: string;
  dateTo?: string;
  /** Enforce the date window (drop undated / out-of-range results). */
  dateStrict?: boolean;
  /** Snippet length preset (250 / 600 / 1200 chars). */
  detail?: SearchDetail | string;
  /** Target snippet max chars, 120–2000 (wins over `detail`). */
  snippetLength?: number;
}

const MAX_RESULTS = 50;
const DEFAULT_RESULTS = 5;
const SNIPPET_CHARS: Record<SearchDetail, number> = { short: 250, medium: 600, long: 1200 };
const DEFAULT_SNIPPET_CHARS = 600;
const SEARCH_TIME_RANGE_DAYS: Record<SearchDateRange, number> = { day: 1, week: 7, month: 30, year: 365 };
const DATE_RANGES: SearchDateRange[] = ['day', 'week', 'month', 'year'];
const DETAILS: SearchDetail[] = ['short', 'medium', 'long'];

interface NormalizedSearchOptions {
  limit: number;
  sites?: string[];
  excludeSites?: string[];
  date?: SearchDateRange;
  dateFrom?: string;
  dateTo?: string;
  dateStrict: boolean;
  detail?: SearchDetail;
  snippetLength?: number;
  /** Target snippet max chars used by direct fallbacks. */
  snippetChars: number;
}

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

function isValidIsoDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/**
 * Mirror of the proxy's site-list normalization: tolerates pasted URLs
 * (scheme stripped to host[+path]), a leading `www.` and path prefixes
 * (`example.com/blog`). Returns undefined when no sites were supplied.
 */
function normalizeSiteList(raw: unknown, field: string): Parsed<string[] | undefined> {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: undefined };
  const items = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : null;
  if (!items) return { ok: false, error: `${field} must be a comma-separated string or an array of domains` };
  const seen = new Set<string>();
  for (const item of items) {
    if (typeof item !== 'string') continue;
    const original = item.trim();
    let d = original.toLowerCase();
    if (!d) continue;
    if (/^[a-z][a-z0-9+.-]*:\/\//.test(d)) {
      try {
        const u = new URL(d);
        d = u.hostname + (u.pathname && u.pathname !== '/' ? u.pathname : '');
      } catch {
        return { ok: false, error: `invalid ${field}: "${original}"` };
      }
    }
    if (d.startsWith('www.')) d = d.slice(4);
    while (d.endsWith('/')) d = d.slice(0, -1);
    if (!d || !/^[a-z0-9.*/-]+$/.test(d) || d.length > 500) {
      return { ok: false, error: `invalid ${field}: "${original}"` };
    }
    seen.add(d);
  }
  const out = [...seen];
  return { ok: true, value: out.length ? out : undefined };
}

function normalizeOptions(opts: WebSearchOptions): Parsed<NormalizedSearchOptions> {
  const rawLimit = Number(opts.numResults);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0
    ? Math.min(MAX_RESULTS, Math.max(1, Math.round(rawLimit)))
    : DEFAULT_RESULTS;

  const sitesRes = normalizeSiteList(opts.sites, 'sites');
  if (!sitesRes.ok) return sitesRes;
  const excludeRes = normalizeSiteList(opts.excludeSites, 'exclude_sites');
  if (!excludeRes.ok) return excludeRes;

  let date: SearchDateRange | undefined;
  if (opts.date !== undefined && String(opts.date).trim() !== '') {
    const v = String(opts.date).trim().toLowerCase();
    if (!DATE_RANGES.includes(v as SearchDateRange)) {
      return { ok: false, error: 'date must be one of: day, week, month, year' };
    }
    date = v as SearchDateRange;
  }

  const dateFrom = typeof opts.dateFrom === 'string' ? opts.dateFrom.trim() : '';
  if (dateFrom && !isValidIsoDate(dateFrom)) {
    return { ok: false, error: 'date_from must be a valid YYYY-MM-DD date' };
  }
  const dateTo = typeof opts.dateTo === 'string' ? opts.dateTo.trim() : '';
  if (dateTo && !isValidIsoDate(dateTo)) {
    return { ok: false, error: 'date_to must be a valid YYYY-MM-DD date' };
  }
  if (dateFrom && dateTo && dateFrom > dateTo) {
    return { ok: false, error: `date_from (${dateFrom}) is after date_to (${dateTo})` };
  }

  let detail: SearchDetail | undefined;
  if (opts.detail !== undefined && String(opts.detail).trim() !== '') {
    const v = String(opts.detail).trim().toLowerCase();
    if (!DETAILS.includes(v as SearchDetail)) {
      return { ok: false, error: 'detail must be one of: short, medium, long' };
    }
    detail = v as SearchDetail;
  }

  let snippetLength: number | undefined;
  if (opts.snippetLength !== undefined && opts.snippetLength !== null) {
    const n = Number(opts.snippetLength);
    if (!Number.isFinite(n) || n <= 0) {
      return { ok: false, error: 'snippet_length must be a number between 120 and 2000' };
    }
    snippetLength = Math.min(2000, Math.max(120, Math.round(n)));
  }

  const snippetChars = snippetLength ?? (detail ? SNIPPET_CHARS[detail] : DEFAULT_SNIPPET_CHARS);
  return {
    ok: true,
    value: {
      limit,
      ...(sitesRes.value ? { sites: sitesRes.value } : {}),
      ...(excludeRes.value ? { excludeSites: excludeRes.value } : {}),
      ...(date ? { date } : {}),
      ...(dateFrom ? { dateFrom } : {}),
      ...(dateTo ? { dateTo } : {}),
      dateStrict: opts.dateStrict === true,
      ...(detail ? { detail } : {}),
      ...(snippetLength !== undefined ? { snippetLength } : {}),
      snippetChars,
    },
  };
}

/** What a provider search returns: hits plus optional label/ranking metadata. */
interface ProviderOutcome {
  results: SearchResult[];
  /** Refines the reported provider name, e.g. the upstream a proxy picked. */
  upstream?: string;
  count?: number;
  limit?: number;
  emptyReason?: string;
  stats?: ProxySearchStats;
  filters?: ProxySearchFilters;
}

interface Provider {
  name: string;
  /** Returns the API key, or empty string if not configured. Absent = no key needed. */
  key?: () => string;
  /** Filter kinds this provider can honor upstream. */
  supports?: { sites: boolean; dates: boolean };
  search: (query: string, opts: NormalizedSearchOptions, key: string) => Promise<ProviderOutcome>;
}

/** Minimal shape of a provider search response (union of their fields). */
interface RawSearchResponse {
  results?: RawSearchItem[];
  organic?: RawSearchItem[];
}

interface RawSearchItem {
  title?: string;
  url?: string;
  /** Serper names the destination field `link`. */
  link?: string;
  content?: string;
  /** Exa names the text field `text`. */
  text?: string;
  snippet?: string;
}

// --- Inference proxy (default — same host as the LLM API) --------------------

async function searchViaProxy(query: string, opts: NormalizedSearchOptions): Promise<ProviderOutcome> {
  const data = await proxySearch(query, {
    limit: opts.limit,
    sites: opts.sites,
    excludeSites: opts.excludeSites,
    date: opts.date,
    dateFrom: opts.dateFrom,
    dateTo: opts.dateTo,
    dateStrict: opts.dateStrict || undefined,
    detail: opts.detail,
    snippetLength: opts.snippetLength,
  });
  return {
    results: data.results,
    upstream: data.provider,
    count: data.count,
    limit: data.limit,
    ...(data.empty_reason ? { emptyReason: data.empty_reason } : {}),
    ...(data.stats ? { stats: data.stats } : {}),
    ...(data.filters ? { filters: data.filters } : {}),
  };
}

// --- Exa ---------------------------------------------------------------------

async function searchExa(query: string, opts: NormalizedSearchOptions, key: string): Promise<ProviderOutcome> {
  const body: Record<string, unknown> = {
    query,
    numResults: opts.limit,
    contents: { text: { maxCharacters: Math.max(2000, opts.snippetChars * 3) } },
  };
  if (opts.sites?.length) body.includeDomains = opts.sites;
  if (opts.excludeSites?.length) body.excludeDomains = opts.excludeSites;
  if (opts.dateFrom) body.startPublishedDate = `${opts.dateFrom}T00:00:00Z`;
  else if (opts.date) {
    body.startPublishedDate = new Date(
      Date.now() - SEARCH_TIME_RANGE_DAYS[opts.date] * 86_400_000,
    ).toISOString();
  }
  if (opts.dateTo) body.endPublishedDate = `${opts.dateTo}T23:59:59Z`;

  const res = await fetch('https://api.exa.ai/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': key },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`exa HTTP ${res.status}: ${await res.text()}`);
  const data = (await res.json()) as RawSearchResponse;
  return {
    results: (data.results ?? []).slice(0, opts.limit).map((r) => {
      const text = r.text ?? '';
      return {
        title: r.title ?? '',
        url: r.url ?? '',
        snippet: text.slice(0, opts.snippetChars),
        content: text,
      };
    }),
  };
}

// --- Tavily ------------------------------------------------------------------

async function searchTavily(query: string, opts: NormalizedSearchOptions, key: string): Promise<ProviderOutcome> {
  const body: Record<string, unknown> = {
    api_key: key,
    query,
    max_results: opts.limit,
    include_answer: false,
    search_depth: 'advanced',
    chunks_per_source: 3,
  };
  if (opts.sites?.length) body.include_domains = opts.sites;
  if (opts.excludeSites?.length) body.exclude_domains = opts.excludeSites;
  if (opts.dateFrom || opts.dateTo) {
    if (opts.dateFrom) body.start_date = opts.dateFrom;
    if (opts.dateTo) body.end_date = opts.dateTo;
  } else if (opts.date) {
    body.time_range = opts.date;
  }

  const res = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`tavily HTTP ${res.status}: ${await res.text()}`);
  const data = (await res.json()) as RawSearchResponse;
  return {
    results: (data.results ?? []).slice(0, opts.limit).map((r) => ({
      title: r.title ?? '',
      url: r.url ?? '',
      snippet: (r.content ?? '').slice(0, opts.snippetChars),
    })),
  };
}

// --- TinyFish ----------------------------------------------------------------

async function searchTinyfish(query: string, opts: NormalizedSearchOptions, key: string): Promise<ProviderOutcome> {
  const url = new URL('https://api.search.tinyfish.ai');
  url.searchParams.set('query', query);
  const res = await fetch(url, {
    headers: { 'X-API-Key': key },
  });
  if (!res.ok) throw new Error(`tinyfish HTTP ${res.status}: ${await res.text()}`);
  const data = (await res.json()) as RawSearchResponse;
  return {
    results: (data.results ?? []).slice(0, opts.limit).map((r) => ({
      title: r.title ?? '',
      url: r.url ?? '',
      snippet: (r.snippet ?? '').slice(0, opts.snippetChars),
    })),
  };
}

// --- Serper ------------------------------------------------------------------

async function searchSerper(query: string, opts: NormalizedSearchOptions, key: string): Promise<ProviderOutcome> {
  const res = await fetch('https://google.serper.dev/search', {
    method: 'POST',
    headers: { 'X-API-KEY': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ q: query, num: opts.limit }),
  });
  if (!res.ok) throw new Error(`serper HTTP ${res.status}: ${await res.text()}`);
  const data = (await res.json()) as RawSearchResponse;
  return {
    results: (data.organic ?? []).slice(0, opts.limit).map((r) => ({
      title: r.title ?? '',
      url: r.link ?? '',
      snippet: (r.snippet ?? '').slice(0, opts.snippetChars),
    })),
  };
}

// --- Dispatch ----------------------------------------------------------------

const PROVIDERS: Provider[] = [
  { name: 'proxy', search: searchViaProxy },
  {
    name: 'exa',
    key: () => process.env.EXA_API_KEY || '',
    supports: { sites: true, dates: true },
    search: searchExa,
  },
  {
    name: 'tavily',
    key: () => process.env.TAVILY_API_KEY || '',
    supports: { sites: true, dates: true },
    search: searchTavily,
  },
  {
    name: 'tinyfish',
    key: () => process.env.TINYFISH_API_KEY || '',
    supports: { sites: false, dates: false },
    search: searchTinyfish,
  },
  {
    name: 'serper',
    key: () => process.env.SERPER_API_KEY || '',
    supports: { sites: false, dates: false },
    search: searchSerper,
  },
];

/** Run a web search, trying providers in preference order until one succeeds. */
export async function webSearch(query: string, options: WebSearchOptions = {}): Promise<WebSearchResult> {
  const normalized = normalizeOptions(options);
  if (!normalized.ok) {
    return { query, provider: 'none', results: [], count: 0, error: normalized.error };
  }
  const opts = normalized.value;
  const errors: string[] = [];
  const needSites = !!(opts.sites?.length || opts.excludeSites?.length);
  const needDates = !!(opts.date || opts.dateFrom || opts.dateTo);

  for (const p of PROVIDERS) {
    const key = p.key?.() ?? '';
    if (p.key && !key) continue;
    // A filtered request never degrades to an unfiltered provider.
    if (p.supports) {
      if (needSites && !p.supports.sites) {
        errors.push(`${p.name}: skipped (cannot honor site filters)`);
        continue;
      }
      if (needDates && !p.supports.dates) {
        errors.push(`${p.name}: skipped (cannot honor date filters)`);
        continue;
      }
    }
    try {
      const outcome = await p.search(query, opts, key);
      return {
        query,
        provider: outcome.upstream ? `${p.name}:${outcome.upstream}` : p.name,
        results: outcome.results,
        count: outcome.count ?? outcome.results.length,
        limit: outcome.limit ?? opts.limit,
        ...(outcome.emptyReason ? { empty_reason: outcome.emptyReason } : {}),
        ...(outcome.stats ? { stats: outcome.stats } : {}),
        ...(outcome.filters ? { filters: outcome.filters } : {}),
      };
    } catch (err) {
      // 400 = malformed request/filter — never mask it with a fallback provider.
      // 422 (filters_unsupported) may still succeed on a capable direct provider.
      if (err instanceof SearchProxyError && err.status === 400) {
        return { query, provider: 'none', results: [], count: 0, error: err.message };
      }
      errors.push(`${p.name}: ${err instanceof Error ? err.message : String(err)}`);
      // Fall through to next provider
    }
  }

  const filterNote = needSites || needDates
    ? ' Requested filters can only be honored by the search proxy or a configured Exa/Tavily key — refusing unfiltered fallback.'
    : '';
  return {
    query,
    provider: 'none',
    results: [],
    count: 0,
    error:
      'No search provider available or all failed. The search proxy (' +
      'SEARCH_PROXY_URL / LLM_BASE_URL host) is tried first and needs no key; ' +
      'as fallback set at least one of: EXA_API_KEY, TAVILY_API_KEY, TINYFISH_API_KEY, SERPER_API_KEY. ' +
      filterNote +
      (errors.length ? `Details: ${errors.join('; ')}` : ''),
  };
}
