import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { isCollateralBit, rayToApyPct } from './aave.js';
import { parseTokenAmount, toAddress, unitsToNumber } from './evm.js';
import { dexQuote, clearTokenMetaCache } from './dex.js';

const TOKEN = '0xddafbb505ad214d7b80b1f830fccc89b60fb7a83'; // USDC.e, 6 decimals (mocked)
const USDC_SELECTOR = '0x313ce567'; // decimals()
const SYMBOL_SELECTOR = '0x95d89b41'; // symbol()

// --- fetch harness -----------------------------------------------------------

const realFetch = globalThis.fetch;
let calls: { url: string; init?: RequestInit }[] = [];

function encodeUint(n: number | bigint): string {
  return BigInt(n).toString(16).padStart(64, '0');
}

function encodeString(value: string): string {
  const hex = Buffer.from(value, 'utf8').toString('hex');
  const length = encodeUint(hex.length / 2);
  return `0x${encodeUint(32).slice(0, 64)}${length}${hex.padEnd(Math.ceil(hex.length / 64) * 64, '0')}`;
}

type Handler = (url: URL, init?: RequestInit) => Response | undefined;

function mockFetch(handler: Handler): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url: url.toString(), init });
    const body = typeof init?.body === 'string' ? init.body : '';
    if (body && body.includes('"jsonrpc"')) {
      const req = JSON.parse(body) as { id: number; method: string; params?: unknown[] };
      if (req.method === 'eth_call') {
        const call = (req.params?.[0] ?? {}) as { data?: string };
        const data = String(call.data ?? '');
        const result = data.startsWith(USDC_SELECTOR)
          ? `0x${encodeUint(6)}`
          : data.startsWith(SYMBOL_SELECTOR)
            ? encodeString('USDC')
            : `0x${encodeUint(0)}`;
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }), { status: 200 });
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: '0x1' }), { status: 200 });
    }
    return (
      handler(url, init) ??
      new Response(JSON.stringify({ error: `unexpected ${url}` }), { status: 404 })
    );
  }) as typeof fetch;
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  calls = [];
  clearTokenMetaCache();
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

// --- pure helpers ------------------------------------------------------------

describe('aave helpers', () => {
  it('converts ray rates to compounded APY percentages', () => {
    expect(rayToApyPct(0n)).toBe(0);
    // 2% per year (ray) compounds to ~2.02%
    const apy = rayToApyPct((2n * 10n ** 25n));
    expect(apy).toBeGreaterThan(2);
    expect(apy).toBeLessThan(2.1);
    expect(rayToApyPct(5n * 10n ** 25n)).toBeGreaterThan(5);
  });

  it('reads the collateral bit from the interleaved bitmap (2 bits per reserve)', () => {
    const reserve = 8;
    const collateralOnly = 1n << BigInt(reserve * 2 + 1);
    const borrowingOnly = 1n << BigInt(reserve * 2);
    expect(isCollateralBit(collateralOnly, reserve)).toBe(true);
    expect(isCollateralBit(borrowingOnly, reserve)).toBe(false);
    expect(isCollateralBit(0n, reserve)).toBe(false);
  });
});

describe('evm helpers', () => {
  it('normalizes and validates addresses', () => {
    expect(toAddress('0xe2680516c89bd1d814a21fe6ecbf34eec2b8793f')).toBe(
      '0xe2680516C89bd1D814A21fE6eCbf34eeC2b8793f',
    );
    expect(() => toAddress('0x123')).toThrow(/invalid address/i);
    expect(() => toAddress('nope', 'from_address')).toThrow(/invalid from_address/i);
  });

  it('parses human amounts exactly and formats units back', () => {
    expect(parseTokenAmount('1.5', 18)).toBe(1_500_000_000_000_000_000n);
    expect(parseTokenAmount('250', 6)).toBe(250_000_000n);
    expect(() => parseTokenAmount('0', 18)).toThrow(/greater than zero/i);
    expect(() => parseTokenAmount('abc', 18)).toThrow(/invalid amount/i);
    expect(unitsToNumber(1_500_000_000_000_000_000n, 18)).toBe(1.5);
    expect(unitsToNumber(999_879n, 6)).toBe(0.999879);
  });
});

// --- dex quotes --------------------------------------------------------------

const NATIVE = 'native';
const WXDAI = '0xe91d153e0b41518a2ce8dd3d7944fa863463a97d';

describe('dex_quote', () => {
  it('normalizes a CoW quote and wraps native input', async () => {
    mockFetch((url) => {
      if (url.host === 'api.cow.fi') {
        return json({
          quote: {
            sellAmount: '999000000000000000',
            buyAmount: '998000',
            feeAmount: '1000000000000000',
            validTo: 1795000000,
          },
        });
      }
      return undefined;
    });

    const q = await dexQuote({
      chain: 'gnosis',
      sell_token: NATIVE,
      buy_token: TOKEN,
      amount: '1',
      from_address: '0xe2680516C89bd1D814A21fE6eCbf34eeC2b8793f',
    });

    expect(q.provider).toBe('cow');
    expect(q.side).toBe('sell');
    expect(q.sell_amount).toBeCloseTo(0.999, 9);
    expect(q.buy_amount).toBeCloseTo(0.998, 9);
    expect(q.price).toBeCloseTo(0.998999, 6);
    expect(q.fee.amount_raw).toBe('1000000000000000');
    expect(q.fee.details?.[0]?.amount).toBeCloseTo(0.001, 12);
    expect(q.valid_to).toBe('2026-11-18T11:06:40.000Z');
    expect(q.notes?.join(' ')).toMatch(/wrapped/i);

    const cowCall = calls.find((c) => c.url.includes('api.cow.fi'))!;
    const body = JSON.parse(String(cowCall.init?.body)) as Record<string, unknown>;
    expect(cowCall.url).toContain('/xdai/api/v1/quote');
    expect(body.sellToken).toBe(WXDAI);
    expect(body.sellAmountBeforeFee).toBe('1000000000000000000');
    expect(body.kind).toBe('sell');
    expect(body.from).toBe('0xe2680516c89bd1d814a21fe6ecbf34eec2b8793f');
  });

  it('sends buyAmount for side="buy"', async () => {
    mockFetch((url) => {
      if (url.host === 'api.cow.fi') {
        return json({ quote: { sellAmount: '2000000', buyAmount: '1000000000000000000', feeAmount: '0' } });
      }
      return undefined;
    });
    const q = await dexQuote({
      chain: 'gnosis',
      sell_token: TOKEN,
      buy_token: NATIVE,
      amount: '1',
      side: 'buy',
    });
    expect(q.side).toBe('buy');
    expect(q.buy_amount).toBeCloseTo(1, 9);
    const body = JSON.parse(String(calls.find((c) => c.url.includes('api.cow.fi'))!.init?.body)) as Record<
      string,
      unknown
    >;
    expect(body.buyAmount).toBe('1000000000000000000');
    expect(body.sellAmountBeforeFee).toBeUndefined();
  });

  it('falls back to LI.FI when CoW fails, keeping fee and gas breakdowns', async () => {
    mockFetch((url) => {
      if (url.host === 'api.cow.fi') return new Response('boom', { status: 500 });
      if (url.host === 'li.quest') {
        return json({
          tool: '1inch',
          executionDuration: 30,
          estimate: {
            fromAmount: '1000000000000000000',
            toAmount: '998500',
            toAmountMin: '990000',
            feeCosts: [
              {
                name: 'LP fee',
                amount: '500',
                amountUSD: '0.5',
                token: { symbol: 'USDC', address: TOKEN, decimals: 6 },
              },
            ],
            gasCosts: [
              { amount: '1000000000000000', amountUSD: '0.02', token: { symbol: 'XDAI', decimals: 18 } },
            ],
          },
        });
      }
      return undefined;
    });

    const q = await dexQuote({ chain: 'gnosis', sell_token: NATIVE, buy_token: TOKEN, amount: '1' });
    expect(q.provider).toBe('lifi');
    expect(q.buy_amount).toBeCloseTo(0.9985, 9);
    expect(q.min_buy_amount_raw).toBe('990000');
    expect(q.fee.usd).toBe(0.5);
    expect(q.fee.details?.[0]?.name).toBe('LP fee');
    expect(q.gas_usd).toBe(0.02);
    expect(q.route).toBe('LI.FI → 1inch');
    expect(q.expires_in_seconds).toBe(30);
  });

  it('skips CoW entirely on chains it does not serve', async () => {
    mockFetch((url) => {
      if (url.host === 'api.cow.fi') return json({ error: 'should not be called' }, 500);
      if (url.host === 'li.quest') {
        return json({ tool: 'kyberswap', estimate: { fromAmount: '1000000000000000000', toAmount: '998500' } });
      }
      return undefined;
    });
    const q = await dexQuote({ chain: 'optimism', sell_token: NATIVE, buy_token: TOKEN, amount: '1' });
    expect(q.provider).toBe('lifi');
    expect(calls.some((c) => c.url.includes('api.cow.fi'))).toBe(false);
  });

  it('rejects bad tokens, amounts and chains', async () => {
    mockFetch(() => json({}));
    await expect(dexQuote({ chain: 'gnosis', sell_token: NATIVE, buy_token: '0x123', amount: '1' })).rejects.toThrow(
      /invalid token/i,
    );
    await expect(dexQuote({ chain: 'gnosis', sell_token: NATIVE, buy_token: TOKEN, amount: '0' })).rejects.toThrow(
      /greater than zero/i,
    );
    await expect(dexQuote({ chain: 'solana', sell_token: NATIVE, buy_token: TOKEN, amount: '1' })).rejects.toThrow(
      /unsupported chain/i,
    );
  });
});
