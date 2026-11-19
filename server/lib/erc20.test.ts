import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import {
  balances,
  erc20Balances,
  portfolioSnapshot,
  transfers,
  clearPriceCache,
  SUPPORTED_CHAINS,
} from './erc20.js';

const ADDR = '0xe2680516C89bd1D814A21fE6eCbf34eeC2b8793f';
const ADDR2 = '0x1111111111111111111111111111111111111111';
const ZERO = '0x0000000000000000000000000000000000000000';
const TOKEN_A = '0xE2D31990CD39213249A858cE3C39C6347F1b9f02';
const TOKEN_B = '0x6A023CCd18ff134537eC7294b19F72DEA0e25BEf';
const TOKEN_C = '0x4234567890123456789012345678901234567890';
const NFT_721 = '0x1234567890123456789012345678901234567890';
const NFT_1155 = '0x2234567890123456789012345678901234567890';

// --- fetch harness -----------------------------------------------------------

let calls: URL[] = [];
const realFetch = globalThis.fetch;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function mockFetch(handler: (url: URL) => Response | undefined): void {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    calls.push(url);
    return handler(url) ?? json({ message: `unexpected url ${url}` }, 404);
  }) as typeof fetch;
}

const isTokenBalances = (url: URL): boolean => url.pathname.endsWith('/token-balances');
const isAddress = (url: URL): boolean => /\/api\/v2\/addresses\/0x[0-9a-fA-F]{40}$/.test(url.pathname);
const isStats = (url: URL): boolean => url.pathname.endsWith('/api/v2/stats');

beforeEach(() => {
  calls = [];
  delete process.env.BLOCKSCOUT_API_KEY;
  clearPriceCache();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.BLOCKSCOUT_API_KEY;
});

// --- fixtures ----------------------------------------------------------------

/** A realistic Blockscout token-balances payload (subset). */
function blockscoutPayload(): unknown[] {
  return [
    {
      value: '2500000000000000000',
      token: {
        address: TOKEN_A,
        symbol: 'AAA',
        name: 'Token A',
        decimals: '18',
        type: 'ERC-20',
        exchange_rate: '10',
        reputation: 'ok',
      },
    },
    {
      value: '5000000000000000000',
      token: {
        address: TOKEN_B,
        symbol: 'NO-RATE',
        name: 'Token without exchange rate',
        decimals: '18',
        type: 'ERC-20',
        exchange_rate: null,
        reputation: null,
      },
    },
    {
      value: '1000000000000000000',
      token: {
        address: TOKEN_C,
        symbol: 'JUNK',
        name: 'Spam airdrop',
        decimals: '18',
        type: 'ERC-20',
        exchange_rate: null,
        reputation: 'spam',
      },
    },
    {
      value: '1',
      token: {
        address: NFT_721,
        symbol: 'NFT',
        name: 'An NFT collection',
        decimals: '0',
        type: 'ERC-721',
        exchange_rate: null,
        reputation: 'ok',
      },
      token_id: '1',
    },
    {
      value: '1',
      token: {
        address: NFT_721,
        symbol: 'NFT',
        name: 'An NFT collection',
        decimals: '0',
        type: 'ERC-721',
        exchange_rate: null,
        reputation: 'ok',
      },
      token_id: '2',
    },
    {
      value: '3',
      token: {
        address: NFT_1155,
        symbol: 'NFT1155',
        name: 'A multi-token',
        decimals: '0',
        type: 'ERC-1155',
        exchange_rate: null,
        reputation: 'ok',
      },
      token_id: '7',
    },
    {
      // Zero balance — must be dropped.
      value: '0',
      token: {
        address: '0x3234567890123456789012345678901234567890',
        symbol: 'ZERO',
        name: 'Empty',
        decimals: '18',
        type: 'ERC-20',
        exchange_rate: '5',
        reputation: 'ok',
      },
    },
    {
      // Native-coin entry (token null) — dropped from token rows.
      value: '1000000000000000000',
      token: null,
    },
  ];
}

function transfer(over: {
  hash: string;
  timestamp: string;
  from: string;
  to: string;
  symbol?: string;
  value?: string;
  decimals?: string;
  type?: string;
  tokenId?: string;
}): unknown {
  return {
    timestamp: over.timestamp,
    transaction_hash: over.hash,
    log_index: 1,
    block_number: 100,
    type: over.type ?? 'token_transfer',
    method: '0x12345678',
    from: { hash: over.from },
    to: { hash: over.to },
    token: {
      address_hash: TOKEN_A,
      symbol: over.symbol ?? 'AAA',
      name: 'Token A',
      decimals: over.decimals ?? '18',
      type: 'ERC-20',
      reputation: 'ok',
    },
    total: {
      value: over.value ?? '1000000000000000000',
      decimals: over.decimals ?? '18',
      token_id: over.tokenId ?? null,
    },
  };
}

// --- chain routing -----------------------------------------------------------

describe('chain routing', () => {
  it('routes to the correct Blockscout instance per chain', async () => {
    mockFetch((url) => (isTokenBalances(url) ? json([]) : undefined));
    for (const chain of ['ethereum', 'gnosis', 'base', 'arbitrum', 'optimism', 'polygon']) {
      await balances({ address: ADDR, chains: chain });
    }
    expect(calls.map((u) => u.host).sort()).toEqual(
      [
        'arbitrum.blockscout.com',
        'base.blockscout.com',
        'eth.blockscout.com',
        'explorer.optimism.io',
        'gnosis.blockscout.com',
        'polygon.blockscout.com',
      ].sort(),
    );
    expect(SUPPORTED_CHAINS).toEqual(['ethereum', 'gnosis', 'base', 'arbitrum', 'optimism', 'polygon']);
  });

  it('accepts chain aliases and is case-insensitive', async () => {
    mockFetch((url) => (isTokenBalances(url) ? json([]) : undefined));
    const r = await balances({ address: ADDR, chains: 'ETH' });
    expect(r.chains[0]!.chain).toBe('ethereum');
    const r2 = await balances({ address: ADDR, chains: 'xdai' });
    expect(r2.chains[0]!.chain).toBe('gnosis');
    const r3 = await balances({ address: ADDR, chains: 'arb' });
    expect(r3.chains[0]!.chain).toBe('arbitrum');
    const r4 = await balances({ address: ADDR, chains: 'op' });
    expect(r4.chains[0]!.chain).toBe('optimism');
    const r5 = await balances({ address: ADDR, chains: 'matic' });
    expect(r5.chains[0]!.chain).toBe('polygon');
  });

  it('chain "all" queries every supported chain', async () => {
    mockFetch((url) => (isTokenBalances(url) ? json([]) : undefined));
    const r = await balances({ address: ADDR, chains: 'all' });
    expect(r.chains).toHaveLength(6);
    expect(r.chains.map((c) => c.chain)).toEqual([...SUPPORTED_CHAINS]);
  });

  it('uses the Blockscout PRO API (one key, any chain) when configured', async () => {
    process.env.BLOCKSCOUT_API_KEY = 'proapi_test';
    mockFetch((url) => (isTokenBalances(url) ? json([]) : undefined));
    await balances({ address: ADDR, chains: 'base' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.origin).toBe('https://api.blockscout.com');
    expect(calls[0]!.pathname).toBe(`/8453/api/v2/addresses/${ADDR.toLowerCase()}/token-balances`);
    expect(calls[0]!.searchParams.get('apikey')).toBe('proapi_test');
  });

  it('keeps going when one chain is blocked, reporting it in chains[]', async () => {
    mockFetch((url) => {
      if (!isTokenBalances(url)) return undefined;
      if (url.host === 'arbitrum.blockscout.com') {
        return new Response('<!DOCTYPE html><title>Just a moment...</title>', { status: 403 });
      }
      return json(blockscoutPayload());
    });
    const r = await balances({ address: ADDR, chains: ['ethereum', 'arbitrum'] });
    expect(r.tokens.length).toBeGreaterThan(0);
    const arb = r.chains.find((c) => c.chain === 'arbitrum')!;
    expect(arb.ok).toBe(false);
    expect(arb.error).toMatch(/403/);
    expect(arb.error).toMatch(/BLOCKSCOUT_API_KEY/);
    expect(r.chains.find((c) => c.chain === 'ethereum')!.ok).toBe(true);
    expect(r.error).toBeUndefined();
  });
});

// --- balances ----------------------------------------------------------------

describe('balances (kind=erc20)', () => {
  it('keeps ERC-20 with balance > 0, normalizes, prices, and filters spam by default', async () => {
    mockFetch((url) => (isTokenBalances(url) ? json(blockscoutPayload()) : undefined));
    const r = await balances({ address: ADDR, chains: 'gnosis' });

    expect(r.address).toBe(ADDR.toLowerCase());
    expect(r.kind).toBe('erc20');
    expect(r.reputation).toBe('ok');
    expect(r.spam_filtered).toBe(1);

    const symbols = r.tokens.map((t) => t.symbol);
    expect(symbols).toContain('AAA');
    expect(symbols).toContain('NO-RATE');
    expect(symbols).not.toContain('JUNK');
    expect(symbols).not.toContain('NFT');
    expect(symbols).not.toContain('NFT1155');
    expect(symbols).not.toContain('ZERO');
    expect(r.tokens).toHaveLength(2);

    const aaa = r.tokens.find((t) => t.symbol === 'AAA')!;
    expect(aaa.raw_balance).toBe('2500000000000000000');
    expect(aaa.balance).toBeCloseTo(2.5, 8);
    expect(aaa.token_address).toBe(TOKEN_A.toLowerCase());
    expect(aaa.usd_value).toBeCloseTo(25, 2);
    expect(aaa.reputation).toBe('ok');

    const noRate = r.tokens.find((t) => t.symbol === 'NO-RATE')!;
    expect(noRate.balance).toBeCloseTo(5, 8);
    expect(noRate.usd_value).toBeNull();
  });

  it('keeps flagged tokens when reputation="all" (no spam_filtered)', async () => {
    mockFetch((url) => (isTokenBalances(url) ? json(blockscoutPayload()) : undefined));
    const r = await balances({ address: ADDR, chains: 'gnosis', reputation: 'all' });
    expect(r.tokens.map((t) => t.symbol)).toContain('JUNK');
    expect(r.spam_filtered).toBeUndefined();
  });

  it('sorts by USD value descending, unknown-rate tokens last', async () => {
    mockFetch((url) => (isTokenBalances(url) ? json(blockscoutPayload()) : undefined));
    const r = await balances({ address: ADDR, chains: 'gnosis' });
    expect(r.tokens[0]!.symbol).toBe('AAA');
    expect(r.tokens[r.tokens.length - 1]!.usd_value).toBeNull();
  });

  it('caps output at 200 rows and reports truncation', async () => {
    const many = Array.from({ length: 250 }, (_, i) => ({
      value: String(1000 + i),
      token: {
        address: `0x${String(i).padStart(40, '0')}`,
        symbol: `TK${i}`,
        name: `Token ${i}`,
        decimals: '0',
        type: 'ERC-20',
        exchange_rate: null,
        reputation: 'ok',
      },
    }));
    mockFetch((url) => (isTokenBalances(url) ? json(many) : undefined));
    const r = await balances({ address: ADDR, chains: 'gnosis' });
    expect(r.tokens).toHaveLength(200);
    expect(r.truncated).toBe(true);
    expect(r.total).toBe(250);
    expect(r.tokens[0]!.symbol).toBe('TK249');
  });
});

describe('balances (kind=native)', () => {
  it('returns the native coin balance with a USD value from /stats', async () => {
    mockFetch((url) => {
      if (isStats(url)) return json({ coin_price: '2000' });
      if (isAddress(url)) return json({ coin_balance: '1500000000000000000' });
      return undefined;
    });
    const r = await balances({ address: ADDR, chains: 'base', kind: 'native' });
    expect(r.tokens).toHaveLength(1);
    const row = r.tokens[0]!;
    expect(row.kind).toBe('native');
    expect(row.symbol).toBe('ETH');
    expect(row.balance).toBeCloseTo(1.5, 8);
    expect(row.usd_value).toBe(3000);
    expect(row.token_address).toBeUndefined();
  });

  it('omits the row for a zero native balance', async () => {
    mockFetch((url) => {
      if (isStats(url)) return json({ coin_price: '1' });
      if (isAddress(url)) return json({ coin_balance: '0' });
      return undefined;
    });
    const r = await balances({ address: ADDR, chains: 'gnosis', kind: 'native' });
    expect(r.tokens).toHaveLength(0);
  });
});

describe('balances (kind=nft)', () => {
  it('aggregates NFT items per collection with instance counts and token ids', async () => {
    mockFetch((url) => (isTokenBalances(url) ? json(blockscoutPayload()) : undefined));
    const r = await balances({ address: ADDR, chains: 'optimism', kind: 'nft' });
    expect(r.tokens).toHaveLength(2);
    const erc721 = r.tokens.find((t) => t.symbol === 'NFT')!;
    expect(erc721.kind).toBe('nft');
    expect(erc721.token_type).toBe('ERC-721');
    expect(erc721.instances).toBe(2);
    expect(erc721.balance).toBe(2);
    expect(erc721.usd_value).toBeNull();
    expect(erc721.token_ids?.sort()).toEqual(['1', '2']);

    const erc1155 = r.tokens.find((t) => t.symbol === 'NFT1155')!;
    expect(erc1155.balance).toBe(3);
    expect(erc1155.instances).toBe(1);
    expect(erc1155.token_ids).toEqual(['7']);
  });
});

// --- transfers ---------------------------------------------------------------

describe('erc20_transfers', () => {
  const page1 = {
    items: [
      transfer({ hash: '0xaaa', timestamp: '2026-11-18T00:00:00Z', from: ZERO, to: ADDR }),
      transfer({ hash: '0xbbb', timestamp: '2026-11-17T00:00:00Z', from: ADDR, to: ZERO }),
      transfer({ hash: '0xccc', timestamp: '2026-11-16T00:00:00Z', from: ZERO, to: ADDR }),
    ],
    next_page_params: { index: 5, block_number: 100 },
  };
  const page2 = {
    items: [
      transfer({ hash: '0xddd', timestamp: '2026-11-15T00:00:00Z', from: ZERO, to: ADDR }),
      transfer({ hash: '0xeee', timestamp: '2026-11-14T00:00:00Z', from: ADDR, to: ZERO }),
    ],
    next_page_params: null,
  };

  it('normalizes rows, classifies direction, and paginates via next_cursor', async () => {
    mockFetch((url) => {
      if (!url.pathname.endsWith('/token-transfers')) return undefined;
      return json(url.searchParams.get('index') === '5' ? page2 : page1);
    });

    const first = await transfers({ address: ADDR, chain: 'optimism', limit: 2 });
    expect(first.transfers).toHaveLength(2);
    expect(first.transfers[0]).toMatchObject({
      transaction_hash: '0xaaa',
      direction: 'in',
      from: ZERO,
      to: ADDR.toLowerCase(),
      method: '0x12345678',
      type: 'token_transfer',
      raw_value: '1000000000000000000',
    });
    expect(first.transfers[0]!.value).toBeCloseTo(1, 8);
    expect(first.transfers[0]!.token).toMatchObject({ symbol: 'AAA', type: 'ERC-20', reputation: 'ok' });
    expect(first.transfers[1]!.direction).toBe('out');
    expect(first.next_cursor).toBeTruthy();
    expect(first.pages).toBe(1);

    const second = await transfers({ address: ADDR, chain: 'optimism', limit: 2, cursor: first.next_cursor });
    expect(second.transfers.map((t) => t.transaction_hash)).toEqual(['0xddd', '0xeee']);
    expect(second.next_cursor).toBeUndefined();
    // The cursor page was requested with the upstream page params.
    expect(calls[1]!.searchParams.get('index')).toBe('5');
    expect(calls[1]!.searchParams.get('block_number')).toBe('100');
  });

  it('passes the direction filter upstream and never returns the wrong side', async () => {
    mockFetch((url) => {
      if (!url.pathname.endsWith('/token-transfers')) return undefined;
      // Deliberately ignore the filter to prove the client-side guard works.
      return json({ items: page1.items, next_page_params: null });
    });
    const r = await transfers({ address: ADDR, chain: 'ethereum', direction: 'in', limit: 10 });
    expect(calls[0]!.searchParams.get('filter')).toBe('to');
    expect(r.direction).toBe('in');
    expect(r.transfers).toHaveLength(2);
    expect(r.transfers.every((t) => t.direction === 'in')).toBe(true);
  });

  it('stops at the since bound and reports reached_since (no next_cursor)', async () => {
    mockFetch((url) => {
      if (!url.pathname.endsWith('/token-transfers')) return undefined;
      return json({ items: page1.items, next_page_params: { index: 9, block_number: 90 } });
    });
    const r = await transfers({ address: ADDR, chain: 'ethereum', since: '2026-11-17T12:00:00Z', limit: 10 });
    expect(r.transfers.map((t) => t.transaction_hash)).toEqual(['0xaaa']);
    expect(r.reached_since).toBe(true);
    expect(r.next_cursor).toBeUndefined();
    expect(r.since).toBe('2026-11-17T12:00:00.000Z');
  });

  it('accepts unix seconds for since', async () => {
    mockFetch((url) => {
      if (!url.pathname.endsWith('/token-transfers')) return undefined;
      return json({ items: page1.items, next_page_params: null });
    });
    const since = Math.floor(Date.parse('2026-11-16T12:00:00Z') / 1000);
    const r = await transfers({ address: ADDR, chain: 'ethereum', since: String(since) });
    expect(r.transfers.map((t) => t.transaction_hash)).toEqual(['0xaaa', '0xbbb']);
  });

  it('rejects a bad cursor, since and direction with clear errors', async () => {
    mockFetch(() => json({ items: [], next_page_params: null }));
    await expect(transfers({ address: ADDR, cursor: 'not-a-cursor' })).rejects.toThrow(/invalid cursor/i);
    await expect(transfers({ address: ADDR, since: 'last tuesday' })).rejects.toThrow(/invalid since/i);
    await expect(transfers({ address: ADDR, direction: 'sideways' })).rejects.toThrow(/unsupported direction/i);
  });
});

// --- portfolio snapshot ------------------------------------------------------

describe('portfolio_snapshot', () => {
  it('aggregates native + ERC-20 rows and USD totals per address/chain', async () => {
    mockFetch((url) => {
      if (isTokenBalances(url)) return json(blockscoutPayload());
      if (isStats(url)) return json({ coin_price: '2000' });
      if (isAddress(url)) {
        const addr = url.pathname.split('/').pop()!.toLowerCase();
        return json({ coin_balance: addr === ADDR.toLowerCase() ? '1000000000000000000' : '0' });
      }
      return undefined;
    });

    const r = await portfolioSnapshot({ addresses: [ADDR, ADDR2], chain: 'ethereum' });
    expect(r.as_of).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(r.addresses).toEqual([ADDR.toLowerCase(), ADDR2.toLowerCase()]);
    expect(r.rows.every((row) => typeof row.address === 'string')).toBe(true);
    expect(r.rows.some((row) => row.kind === 'native')).toBe(true);
    expect(r.rows.some((row) => row.kind === 'erc20' && row.symbol === 'AAA')).toBe(true);
    expect(r.rows.some((row) => row.symbol === 'JUNK')).toBe(false); // spam filtered by default

    const first = r.totals.find((t) => t.address === ADDR.toLowerCase())!;
    expect(first.native_usd).toBe(2000);
    expect(first.erc20_usd).toBe(25);
    expect(first.total_usd).toBe(2025);
    expect(first.erc20_count).toBe(2);
    expect(r.totals.find((t) => t.address === ADDR2.toLowerCase())!.total_usd).toBe(25);
    expect(r.total_usd).toBe(2050);
  });

  it('includes NFT collections only when include_nft is set', async () => {
    mockFetch((url) => {
      if (isTokenBalances(url)) return json(blockscoutPayload());
      if (isStats(url)) return json({ coin_price: '1' });
      if (isAddress(url)) return json({ coin_balance: '0' });
      return undefined;
    });
    const plain = await portfolioSnapshot({ addresses: [ADDR], chain: 'optimism' });
    expect(plain.rows.some((row) => row.kind === 'nft')).toBe(false);

    const withNfts = await portfolioSnapshot({ addresses: [ADDR], chain: 'optimism', includeNft: true });
    expect(withNfts.rows.filter((row) => row.kind === 'nft')).toHaveLength(2);
    expect(withNfts.totals[0]!.nft_count).toBe(3);
  });

  it('rejects more than 10 addresses and invalid addresses', async () => {
    const eleven = Array.from({ length: 11 }, (_, i) => `0x${String(i + 1).padStart(40, '0')}`);
    await expect(portfolioSnapshot({ addresses: eleven })).rejects.toThrow(/at most 10/i);
    await expect(portfolioSnapshot({ addresses: ['0x123'] })).rejects.toThrow(/invalid address/i);
  });
});

// --- errors ------------------------------------------------------------------

describe('errors', () => {
  it('rejects invalid addresses', async () => {
    await expect(balances({ address: '0x123' })).rejects.toThrow(/invalid address/i);
    await expect(balances({ address: 'not-an-address' })).rejects.toThrow(/invalid address/i);
  });

  it('rejects unsupported chains with the supported list', async () => {
    await expect(balances({ address: ADDR, chains: 'solana' })).rejects.toThrow(
      /unsupported chain.*ethereum.*polygon/i,
    );
  });

  it('surfaces HTTP errors with status', async () => {
    mockFetch(() => new Response('{"message":"boom"}', { status: 500 }));
    const r = await balances({ address: ADDR, chains: 'gnosis' });
    expect(r.error).toMatch(/HTTP 500/);
    await expect(transfers({ address: ADDR, chain: 'gnosis' })).rejects.toThrow(/HTTP 500/);
  });

  it('retries once on 429 honouring Retry-After', async () => {
    let first = true;
    mockFetch((url) => {
      if (!isTokenBalances(url)) return undefined;
      if (first) {
        first = false;
        return new Response('rate limited', { status: 429, headers: { 'retry-after': '0.05' } });
      }
      return json(blockscoutPayload());
    });
    const r = await balances({ address: ADDR, chains: 'gnosis' });
    expect(r.tokens.length).toBeGreaterThan(0);
    expect(calls).toHaveLength(2);
  });

  it('legacy erc20Balances wrapper keeps the single-chain contract', async () => {
    mockFetch((url) => (isTokenBalances(url) ? json(blockscoutPayload()) : undefined));
    const r = await erc20Balances(ADDR, 'gnosis');
    expect(r.chains[0]!.chain).toBe('gnosis');
    expect(r.tokens.length).toBe(3); // default keeps flagged tokens
  });
});
