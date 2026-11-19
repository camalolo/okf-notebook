/**
 * DEX swap quotes (forecast swap costs before executing) — read-only, keyless.
 *
 * Provider order:
 *   1. CoW Protocol (api.cow.fi) on ethereum / gnosis / arbitrum / base — solver
 *      competition, explicit `feeAmount`, gas paid by the solver.
 *   2. LI.FI (li.quest) on every supported chain — aggregates 1inch/0x/… and
 *      returns fee + gas cost breakdowns.
 *
 * Quotes are indicative: they expire (validTo / executionDuration) and do not
 * execute anything.
 */

import { parseAbi } from 'viem';
import { evmClient, parseTokenAmount, resolveChainSafe, toAddress, unitsToNumber } from './evm.js';
import type { ChainName, ChainInfo } from './erc20.js';

const ERC20_ABI = parseAbi([
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
]);

/** CoW API network slugs (note gnosis is "xdai" upstream). */
const COW_NETWORKS: Partial<Record<ChainName, string>> = {
  ethereum: 'mainnet',
  gnosis: 'xdai',
  arbitrum: 'arbitrum_one',
  base: 'base',
};

/** Wrapped-native addresses — CoW quotes in wrapped tokens only. */
const WRAPPED_NATIVE: Record<ChainName, `0x${string}`> = {
  ethereum: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
  gnosis: '0xe91D153E0b41518A2Ce8Dd3D7944Fa863463a97d',
  base: '0x4200000000000000000000000000000000000006',
  arbitrum: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1',
  optimism: '0x4200000000000000000000000000000000000006',
  polygon: '0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270',
};

/** LI.FI / aggregator native placeholder. */
const LIFI_NATIVE = '0x0000000000000000000000000000000000000000';
const ZERO = '0x0000000000000000000000000000000000000000';

const NATIVE_ALIASES = new Set(['native', 'eth', 'ether', 'xdai', 'pol', 'matic', 'bnb']);

interface TokenMeta {
  address: string;
  decimals: number;
  symbol: string;
  native: boolean;
}

const metaCache = new Map<string, { at: number; meta: { decimals: number; symbol: string } }>();
const META_TTL_MS = 60 * 60_000;

async function tokenMeta(chain: ChainInfo, input: string): Promise<TokenMeta> {
  const raw = String(input ?? '').trim();
  if (!raw) throw new Error('sell_token and buy_token are required (address or "native").');
  const isNative = NATIVE_ALIASES.has(raw.toLowerCase());
  if (isNative) {
    return { address: LIFI_NATIVE, decimals: 18, symbol: chain.native.symbol, native: true };
  }
  const address = toAddress(raw, 'token');
  const key = `${chain.chainId}:${address.toLowerCase()}`;
  const cached = metaCache.get(key);
  if (cached && Date.now() - cached.at < META_TTL_MS) {
    return { address: address.toLowerCase(), decimals: cached.meta.decimals, symbol: cached.meta.symbol, native: false };
  }
  const client = evmClient(chain);
  const [decimals, symbol] = await Promise.all([
    client.readContract({ address, abi: ERC20_ABI, functionName: 'decimals' }),
    client
      .readContract({ address, abi: ERC20_ABI, functionName: 'symbol' })
      .catch(() => ''),
  ]);
  const meta = { decimals: Number(decimals), symbol: String(symbol) };
  metaCache.set(key, { at: Date.now(), meta });
  return { address: address.toLowerCase(), decimals: meta.decimals, symbol: meta.symbol, native: false };
}

export interface DexQuoteFee {
  name?: string;
  amount_raw?: string;
  amount?: number | null;
  usd?: number | null;
  token?: string;
}

export interface DexQuote {
  chain: string;
  provider: 'cow' | 'lifi';
  side: 'sell' | 'buy';
  sell_token: { address: string; symbol: string; decimals: number; native: boolean };
  buy_token: { address: string; symbol: string; decimals: number; native: boolean };
  sell_amount_raw: string;
  buy_amount_raw: string;
  sell_amount: number;
  buy_amount: number;
  /** Buy units per 1 sell unit (includes the provider fee). */
  price: number | null;
  min_buy_amount_raw?: string;
  fee: { amount_raw?: string; usd?: number | null; details?: DexQuoteFee[] };
  gas_usd?: number | null;
  valid_to?: string;
  expires_in_seconds?: number;
  route?: string;
  notes?: string[];
}

export interface DexQuoteOptions {
  chain?: string;
  sell_token: string;
  buy_token: string;
  amount: string;
  side?: string;
  from_address?: string;
  /** Slippage tolerance in percent (default 0.5). LI.FI only. */
  slippage?: number;
}

function httpTimeout(ms: number): AbortSignal {
  return AbortSignal.timeout(ms);
}

async function readJson(res: Response, label: string): Promise<Record<string, unknown>> {
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`${label} HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error(`${label} returned non-JSON: ${text.slice(0, 120)}`);
  }
}

// --- CoW ---------------------------------------------------------------------

interface CowQuote {
  sellAmount?: string;
  buyAmount?: string;
  feeAmount?: string;
  validTo?: number;
}

async function cowQuote(opts: {
  chain: ChainInfo;
  sell: TokenMeta;
  buy: TokenMeta;
  side: 'sell' | 'buy';
  amountRaw: bigint;
  from?: string;
}): Promise<DexQuote> {
  const network = COW_NETWORKS[opts.chain.name];
  if (!network) throw new Error(`CoW Protocol is not available on ${opts.chain.name}.`);

  const notes: string[] = [];
  const wrapped = WRAPPED_NATIVE[opts.chain.name];
  let sellToken = opts.sell.address;
  let buyToken = opts.buy.address;
  if (opts.sell.native) {
    sellToken = wrapped.toLowerCase();
    notes.push(`native ${opts.chain.native.symbol} quoted as wrapped (wrap/unwrap not included)`);
  }
  if (opts.buy.native) {
    buyToken = wrapped.toLowerCase();
    notes.push(`native ${opts.chain.native.symbol} quoted as wrapped (wrap/unwrap not included)`);
  }
  const trader = opts.from ? toAddress(opts.from, 'from_address').toLowerCase() : ZERO;

  const body: Record<string, unknown> = {
    sellToken,
    buyToken,
    from: trader,
    receiver: trader,
    kind: opts.side,
    partiallyFillable: false,
    ...(opts.side === 'sell'
      ? { sellAmountBeforeFee: opts.amountRaw.toString() }
      : { buyAmount: opts.amountRaw.toString() }),
  };

  const res = await fetch(`https://api.cow.fi/${network}/api/v1/quote`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
    signal: httpTimeout(25_000),
  });
  const data = await readJson(res, 'CoW quote');
  const quote = (data.quote ?? (Array.isArray(data.quotes) ? data.quotes[0] : undefined)) as CowQuote | undefined;
  if (!quote || quote.sellAmount === undefined || quote.buyAmount === undefined) {
    throw new Error(`CoW quote returned no usable price: ${JSON.stringify(data).slice(0, 200)}`);
  }

  const sellRaw = BigInt(quote.sellAmount);
  const buyRaw = BigInt(quote.buyAmount);
  const sellAmount = unitsToNumber(sellRaw, opts.sell.decimals);
  const buyAmount = unitsToNumber(buyRaw, opts.buy.decimals);
  const feeRaw = quote.feeAmount !== undefined ? BigInt(quote.feeAmount) : undefined;

  return {
    chain: opts.chain.name,
    provider: 'cow',
    side: opts.side,
    sell_token: { ...opts.sell },
    buy_token: { ...opts.buy },
    sell_amount_raw: sellRaw.toString(),
    buy_amount_raw: buyRaw.toString(),
    sell_amount: sellAmount,
    buy_amount: buyAmount,
    price: sellAmount > 0 ? Math.round((buyAmount / sellAmount) * 1e10) / 1e10 : null,
    fee: {
      ...(feeRaw !== undefined
        ? {
            amount_raw: feeRaw.toString(),
            details: [
              {
                name: 'solver fee',
                amount_raw: feeRaw.toString(),
                amount: unitsToNumber(feeRaw, opts.sell.decimals),
                token: opts.sell.symbol,
              },
            ],
          }
        : {}),
    },
    valid_to: quote.validTo ? new Date(quote.validTo * 1000).toISOString() : undefined,
    route: 'CoW Protocol (batch auction)',
    ...(notes.length ? { notes } : {}),
  };
}

// --- LI.FI -------------------------------------------------------------------

interface LifiCost {
  name?: string;
  description?: string;
  amount?: string;
  amountUSD?: string;
  token?: { symbol?: string; address?: string; decimals?: number };
}

interface LifiQuote {
  tool?: string;
  executionDuration?: number;
  action?: { fromAmount?: string; toAmount?: string };
  estimate?: {
    fromAmount?: string;
    toAmount?: string;
    toAmountMin?: string;
    feeCosts?: LifiCost[];
    gasCosts?: LifiCost[];
  };
}

async function lifiQuote(opts: {
  chain: ChainInfo;
  sell: TokenMeta;
  buy: TokenMeta;
  side: 'sell' | 'buy';
  amountRaw: bigint;
  from?: string;
  slippage: number;
}): Promise<DexQuote> {
  const params = new URLSearchParams({
    fromChain: String(opts.chain.chainId),
    toChain: String(opts.chain.chainId),
    fromToken: opts.sell.address,
    toToken: opts.buy.address,
    fromAddress: opts.from ? toAddress(opts.from, 'from_address') : ZERO,
    slippage: String(Math.max(0, Math.min(opts.slippage, 50)) / 100),
    order: 'CHEAPEST',
  });
  if (opts.side === 'sell') params.set('fromAmount', opts.amountRaw.toString());
  else params.set('toAmount', opts.amountRaw.toString());

  const res = await fetch(`https://li.quest/v1/quote?${params.toString()}`, {
    headers: { Accept: 'application/json' },
    signal: httpTimeout(25_000),
  });
  const data = (await readJson(res, 'LI.FI quote')) as unknown as LifiQuote;
  const estimate = data.estimate ?? {};
  const sellRaw = BigInt(estimate.fromAmount ?? opts.amountRaw.toString());
  const buyRaw = BigInt(estimate.toAmount ?? '0');
  if (buyRaw === 0n) throw new Error('LI.FI quote returned a zero amount.');

  const sellAmount = unitsToNumber(sellRaw, opts.sell.decimals);
  const buyAmount = unitsToNumber(buyRaw, opts.buy.decimals);
  const feeCosts = (estimate.feeCosts ?? []).map((f) => ({
    name: f.name ?? f.description ?? 'fee',
    amount_raw: f.amount,
    amount: f.amount !== undefined && f.token?.decimals !== undefined
      ? unitsToNumber(BigInt(f.amount), f.token.decimals)
      : null,
    usd: f.amountUSD !== undefined ? Number(f.amountUSD) : null,
    token: f.token?.symbol,
  }));
  const feeUsd = feeCosts.reduce((sum, f) => sum + (f.usd ?? 0), 0);
  const gasUsdRaw = (estimate.gasCosts ?? []).reduce((sum, g) => sum + (Number(g.amountUSD) || 0), 0);

  return {
    chain: opts.chain.name,
    provider: 'lifi',
    side: opts.side,
    sell_token: { ...opts.sell },
    buy_token: { ...opts.buy },
    sell_amount_raw: sellRaw.toString(),
    buy_amount_raw: buyRaw.toString(),
    sell_amount: sellAmount,
    buy_amount: buyAmount,
    price: sellAmount > 0 ? Math.round((buyAmount / sellAmount) * 1e10) / 1e10 : null,
    min_buy_amount_raw: estimate.toAmountMin,
    fee: { usd: Math.round(feeUsd * 100) / 100, details: feeCosts },
    gas_usd: Math.round(gasUsdRaw * 100) / 100,
    expires_in_seconds: data.executionDuration,
    route: data.tool ? `LI.FI → ${data.tool}` : 'LI.FI',
  };
}

// --- Public API --------------------------------------------------------------

/**
 * Best keyless quote for swapping `amount` of `sell_token` into `buy_token` on
 * one chain. `side: "sell"` (default) = exact input, `"buy"` = exact output.
 */
export async function dexQuote(opts: DexQuoteOptions): Promise<DexQuote> {
  const { chain } = resolveChainSafe(opts.chain);
  const sideInput = String(opts.side ?? 'sell').trim().toLowerCase();
  const side = sideInput === 'buy' ? 'buy' : sideInput === 'sell' ? 'sell' : null;
  if (!side) throw new Error(`Unsupported side: "${opts.side}". Use "sell" or "buy".`);
  const slippage = Number(opts.slippage);
  const effectiveSlippage = Number.isFinite(slippage) && slippage > 0 ? slippage : 0.5;

  const [sell, buy] = await Promise.all([tokenMeta(chain, opts.sell_token), tokenMeta(chain, opts.buy_token)]);
  if (sell.address.toLowerCase() === buy.address.toLowerCase()) {
    throw new Error('sell_token and buy_token must differ.');
  }
  if (sell.decimals !== buy.decimals && sell.native) sell.decimals = 18;
  const amountRaw = parseTokenAmount(opts.amount, side === 'sell' ? sell.decimals : buy.decimals);

  const failures: string[] = [];
  if (COW_NETWORKS[chain.name]) {
    try {
      return await cowQuote({ chain, sell, buy, side, amountRaw, from: opts.from_address });
    } catch (err) {
      failures.push(`CoW ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  try {
    return await lifiQuote({
      chain, sell, buy, side, amountRaw,
      from: opts.from_address,
      slippage: effectiveSlippage,
    });
  } catch (err) {
    failures.push(`LI.FI ${err instanceof Error ? err.message : String(err)}`);
  }
  throw new Error(`No DEX quote available — ${failures.join('; ')}`);
}

/** Exposed for tests. */
export function clearTokenMetaCache(): void {
  metaCache.clear();
}
