/**
 * Tests for the web_search provider chain: the search proxy is tried first
 * (no key needed, works from the LAN), filters and snippet controls are
 * forwarded, rich ranking metadata is passed through; keyed direct providers
 * are the fallback (with filter awareness — never unfiltered). No network —
 * fetch is stubbed and dispatches on URL.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { webSearch } from './web-search.js';

const ENV_KEYS = [
  'LLM_BASE_URL',
  'SEARCH_PROXY_URL',
  'SEARCH_API_KEY',
  'LLM_API_KEY',
  'INFERENCE_API_KEY',
  'EXA_API_KEY',
  'TAVILY_API_KEY',
  'TINYFISH_API_KEY',
  'SERPER_API_KEY',
] as const;

const savedEnv = new Map<string, string | undefined>(
  ENV_KEYS.map((k) => [k, process.env[k]]),
);
beforeEach(() => {
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.LLM_BASE_URL = 'http://127.0.0.1:3003/api/v1';
});
afterEach(() => {
  for (const [k, v] of savedEnv) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  vi.unstubAllGlobals();
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('webSearch', () => {
  it('prefers the proxy, forwards filters and passes rich metadata through', async () => {
    process.env.EXA_API_KEY = 'exa-key'; // configured but must NOT be used
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.startsWith('http://127.0.0.1:3003/api/search')) {
        return jsonResponse({
          query: 'q',
          provider: 'tavily',
          count: 1,
          limit: 5,
          results: [
            {
              title: 'T',
              url: 'https://example.com/a',
              snippet: 'S',
              score: 0.92,
              relevance: 0.88,
              type: 'docs',
              source_quality: 'high',
              snippet_type: 'list',
              provider: 'tavily',
              published: '2026-12-01',
              cluster_size: 2,
            },
          ],
          stats: { input: 8, returned: 1, dropped_relevance: 3, relevance_floor: 0.1 },
          filters: {
            sites: ['example.com/blog'],
            exclude_sites: ['reddit.com'],
            date_from: '2026-01-01',
            applied: true,
            applied_by: { sites: true, dates: true },
            date_mode: 'strict',
          },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const out = await webSearch('q', {
      numResults: 5,
      sites: ['https://www.Example.com/blog/'],
      excludeSites: ['reddit.com'],
      dateFrom: '2026-01-01',
      dateStrict: true,
      detail: 'long',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = new URL(String(fetchMock.mock.calls[0][0]));
    expect(url.searchParams.get('limit')).toBe('5');
    expect(url.searchParams.get('sites')).toBe('example.com/blog');
    expect(url.searchParams.get('exclude_sites')).toBe('reddit.com');
    expect(url.searchParams.get('date_from')).toBe('2026-01-01');
    expect(url.searchParams.get('date_strict')).toBe('true');
    expect(url.searchParams.get('detail')).toBe('long');

    expect(out).toEqual({
      query: 'q',
      provider: 'proxy:tavily',
      count: 1,
      limit: 5,
      results: [
        {
          title: 'T',
          url: 'https://example.com/a',
          snippet: 'S',
          score: 0.92,
          relevance: 0.88,
          type: 'docs',
          source_quality: 'high',
          snippet_type: 'list',
          provider: 'tavily',
          published: '2026-12-01',
          cluster_size: 2,
        },
      ],
      stats: { input: 8, returned: 1, dropped_relevance: 3, relevance_floor: 0.1 },
      filters: {
        sites: ['example.com/blog'],
        exclude_sites: ['reddit.com'],
        date_from: '2026-01-01',
        applied: true,
        applied_by: { sites: true, dates: true },
        date_mode: 'strict',
      },
    });
  });

  it('returns an honest empty result set without falling through', async () => {
    process.env.EXA_API_KEY = 'exa-key';
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.startsWith('http://127.0.0.1:3003/api/search')) {
        return jsonResponse({
          query: 'q',
          provider: 'exa',
          count: 0,
          results: [],
          empty_reason: 'no_relevant_results',
          stats: { input: 10, returned: 0, dropped_relevance: 10 },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const out = await webSearch('q', { numResults: 5 });

    expect(fetchMock).toHaveBeenCalledTimes(1); // no exa fallback on a valid empty answer
    expect(out.provider).toBe('proxy:exa');
    expect(out.results).toEqual([]);
    expect(out.empty_reason).toBe('no_relevant_results');
    expect(out.stats?.dropped_relevance).toBe(10);
  });

  it('falls through to keyed providers when the proxy fails', async () => {
    process.env.EXA_API_KEY = 'exa-key';
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.startsWith('http://127.0.0.1:3003/api/search')) return jsonResponse({ error: 'down' }, 502);
      if (url.startsWith('https://api.exa.ai/search')) {
        return jsonResponse({ results: [{ title: 'E', url: 'u', text: 'text' }] });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const out = await webSearch('q', { numResults: 5 });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(out.provider).toBe('exa');
    expect(out.results[0]?.title).toBe('E');
    expect(out.results[0]?.content).toBe('text');
    expect(out.results[0]?.snippet).toBe('text');
    expect(out.count).toBe(1);
    expect(out.limit).toBe(5);
  });

  it('reports the proxy attempt in the error when everything fails', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ error: 'all providers failed' }, 502));
    vi.stubGlobal('fetch', fetchMock);

    const out = await webSearch('q', { numResults: 5 });

    expect(out.provider).toBe('none');
    expect(out.results).toEqual([]);
    expect(out.count).toBe(0);
    const err = out.error ?? '';
    expect(err).toContain('proxy');
    expect(err).toContain('proxy: search proxy search HTTP 502');
  });

  it('passes filters and snippet length to the Exa fallback', async () => {
    process.env.EXA_API_KEY = 'exa-key';
    const longText = 'x'.repeat(1000);
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.startsWith('http://127.0.0.1:3003/api/search')) return jsonResponse({ error: 'down' }, 502);
      if (url.startsWith('https://api.exa.ai/search')) {
        return jsonResponse({ results: [{ title: 'E', url: 'u', text: longText }] });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const out = await webSearch('q', {
      numResults: 3,
      sites: ['example.com'],
      dateFrom: '2026-01-01',
      dateTo: '2026-06-30',
      dateStrict: true,
      detail: 'short',
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [exaUrl, exaInit] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(exaUrl).toBe('https://api.exa.ai/search');
    const body = JSON.parse(String(exaInit.body)) as Record<string, unknown> & {
      contents: { text: { maxCharacters: number } };
    };
    expect(body).toMatchObject({
      query: 'q',
      numResults: 3,
      includeDomains: ['example.com'],
      startPublishedDate: '2026-01-01T00:00:00Z',
      endPublishedDate: '2026-06-30T23:59:59Z',
    });
    expect(body.contents.text.maxCharacters).toBeGreaterThanOrEqual(2000);
    expect(out.provider).toBe('exa');
    expect(out.results[0]?.snippet).toHaveLength(250);
    expect(out.results[0]?.content).toBe(longText);
  });

  it('uses Tavily advanced search and relative date window on direct fallback', async () => {
    process.env.TAVILY_API_KEY = 'tavily-key';
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.startsWith('http://127.0.0.1:3003/api/search')) return jsonResponse({ error: 'down' }, 502);
      if (url.startsWith('https://api.tavily.com/search')) {
        return jsonResponse({ results: [{ title: 'T', url: 'u', content: 'y'.repeat(700) }] });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const out = await webSearch('q', {
      numResults: 4,
      sites: ['example.com'],
      excludeSites: ['reddit.com'],
      date: 'month',
      detail: 'short',
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [tavilyUrl, tavilyInit] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(tavilyUrl).toBe('https://api.tavily.com/search');
    const body = JSON.parse(String(tavilyInit.body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      query: 'q',
      max_results: 4,
      include_domains: ['example.com'],
      exclude_domains: ['reddit.com'],
      time_range: 'month',
      search_depth: 'advanced',
      chunks_per_source: 3,
    });
    expect(body).not.toHaveProperty('start_date');
    expect(out.provider).toBe('tavily');
    expect(out.results[0]?.snippet).toHaveLength(250);
  });

  it('never falls back to a provider that cannot honor filters', async () => {
    process.env.TINYFISH_API_KEY = 'tiny-key';
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.startsWith('http://127.0.0.1:3003/api/search')) return jsonResponse({ error: 'down' }, 502);
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const out = await webSearch('q', { numResults: 5, sites: ['example.com'] });

    expect(fetchMock).toHaveBeenCalledTimes(1); // tinyfish was skipped, not queried unfiltered
    expect(out.provider).toBe('none');
    expect(out.results).toEqual([]);
    expect(out.error).toContain('tinyfish: skipped (cannot honor site filters)');
    expect(out.error).toContain('refusing unfiltered fallback');
  });

  it('returns a proxy 400 without trying fallbacks', async () => {
    process.env.EXA_API_KEY = 'exa-key';
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({ error: { message: 'invalid site: "bad site"' } }, 400),
    );
    vi.stubGlobal('fetch', fetchMock);

    const out = await webSearch('q', { numResults: 5 });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(out.provider).toBe('none');
    expect(out.error).toContain('invalid site: "bad site"');
  });

  it('tries a capable direct provider after a proxy 422 filters_unsupported', async () => {
    process.env.EXA_API_KEY = 'exa-key';
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.startsWith('http://127.0.0.1:3003/api/search')) {
        return jsonResponse(
          {
            error: {
              code: 'filters_unsupported',
              message: 'No enabled search provider can honor the requested filter(s): sites',
              unsupported_filters: ['sites'],
            },
          },
          422,
        );
      }
      if (url.startsWith('https://api.exa.ai/search')) {
        return jsonResponse({ results: [{ title: 'E', url: 'u', text: 'filtered' }] });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const out = await webSearch('q', { numResults: 5, sites: ['example.com'] });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(out.provider).toBe('exa');
    expect(out.results[0]?.title).toBe('E');
  });

  it('surfaces a proxy 422 when no filter-capable provider remains', async () => {
    process.env.TINYFISH_API_KEY = 'tiny-key';
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.startsWith('http://127.0.0.1:3003/api/search')) {
        return jsonResponse(
          {
            error: {
              code: 'filters_unsupported',
              message: 'No enabled search provider can honor the requested filter(s): sites',
              unsupported_filters: ['sites'],
            },
          },
          422,
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const out = await webSearch('q', { numResults: 5, sites: ['example.com'] });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(out.provider).toBe('none');
    expect(out.error).toContain('can honor the requested filter');
    expect(out.error).toContain('refusing unfiltered fallback');
  });

  it('validates filters and snippet options locally before any request', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    expect((await webSearch('q', { date: 'decade' })).error).toMatch(/date must be one of/);
    expect((await webSearch('q', { sites: ['not a domain'] })).error).toMatch(/invalid sites/);
    expect((await webSearch('q', { excludeSites: 'bad domain' })).error).toMatch(/invalid exclude_sites/);
    expect((await webSearch('q', { dateFrom: '2026-02-31' })).error).toMatch(/date_from must be a valid/);
    expect((await webSearch('q', { dateTo: '26-01-01' })).error).toMatch(/date_to must be a valid/);
    expect((await webSearch('q', { dateFrom: '2026-06-01', dateTo: '2026-01-01' })).error).toMatch(/is after/);
    expect((await webSearch('q', { detail: 'huge' })).error).toMatch(/detail must be one of/);
    expect((await webSearch('q', { snippetLength: 0 })).error).toMatch(/snippet_length/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
