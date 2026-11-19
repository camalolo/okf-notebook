/**
 * EVM wallet tooling via Blockscout (read-only public data — no wallet keys).
 *
 * Three capabilities, all chain-aware:
 *   - `balances()`         — token holdings of an address: ERC-20 rows (with
 *                            USD values), the native coin balance, or NFT
 *                            collections, per chain or across all chains.
 *   - `transfers()`        — transfer history (what moved, with direction),
 *                            paginated with an opaque cursor, bounded by a
 *                            `since` timestamp.
 *   - `portfolioSnapshot()`— one-call normalized portfolio for up to 10
 *                            addresses across chains, with USD totals.
 *
 * Provider order per request:
 *   1. Blockscout PRO API (`https://api.blockscout.com/{chainId}/api/v2/…`)
 *      when `BLOCKSCOUT_API_KEY` is set. One free key covers every chain
 *      (dev.blockscout.com); it is not bot-walled.
 *   2. The chain's public Blockscout v2 instance (keyless). Several official
 *      instances (gnosis, base, arbitrum, polygon) now answer plain HTTP
 *      clients with a Cloudflare challenge, so keyless works reliably only
 *      for ethereum and optimism. Errors say so instead of failing silently.
 *
 * Endpoints used: /addresses/{addr}/token-balances, /addresses/{addr},
 * /addresses/{addr}/token-transfers, /stats.
 */

// --- Chains ------------------------------------------------------------------

export const SUPPORTED_CHAINS = [
  'ethereum',
  'gnosis',
  'base',
  'arbitrum',
  'optimism',
  'polygon',
] as const;

export type ChainName = (typeof SUPPORTED_CHAINS)[number];

export interface ChainInfo {
  name: ChainName;
  chainId: number;
  /** Public (keyless) Blockscout v2 instance. */
  instance: string;
  native: { symbol: string; name: string };
}

const CHAINS: Record<ChainName, ChainInfo> = {
  ethereum: {
    name: 'ethereum',
    chainId: 1,
    instance: 'https://eth.blockscout.com',
    native: { symbol: 'ETH', name: 'Ether' },
  },
  gnosis: {
    name: 'gnosis',
    chainId: 100,
    instance: 'https://gnosis.blockscout.com',
    native: { symbol: 'XDAI', name: 'xDAI' },
  },
  base: {
    name: 'base',
    chainId: 8453,
    instance: 'https://base.blockscout.com',
    native: { symbol: 'ETH', name: 'Ether' },
  },
  arbitrum: {
    name: 'arbitrum',
    chainId: 42161,
    instance: 'https://arbitrum.blockscout.com',
    native: { symbol: 'ETH', name: 'Ether' },
  },
  optimism: {
    name: 'optimism',
    chainId: 10,
    instance: 'https://explorer.optimism.io',
    native: { symbol: 'ETH', name: 'Ether' },
  },
  polygon: {
    name: 'polygon',
    chainId: 137,
    instance: 'https://polygon.blockscout.com',
    native: { symbol: 'POL', name: 'Polygon' },
  },
};

/** Tolerated aliases (LLMs and humans shorten chain names). */
const CHAIN_ALIASES: Record<string, ChainName> = {
  eth: 'ethereum',
  ethereum_mainnet: 'ethereum',
  mainnet: 'ethereum',
  gno: 'gnosis',
  xdai: 'gnosis',
  gnosis_chain: 'gnosis',
  base_mainnet: 'base',
  arb: 'arbitrum',
  arbitrum_one: 'arbitrum',
  op: 'optimism',
  op_mainnet: 'optimism',
  optimism_mainnet: 'optimism',
  matic: 'polygon',
  pol: 'polygon',
  polygon_pos: 'polygon',
};

export function resolveChain(input: string): ChainInfo {
  const key = input.trim().toLowerCase().replace(/\s+/g, '_');
  const name = (CHAIN_ALIASES[key] ?? key) as ChainName;
  const chain = CHAINS[name];
  if (!chain) {
    throw new Error(
      `Unsupported chain: "${input}". Supported: ${SUPPORTED_CHAINS.join(', ')} ` +
        '(one chain at a time, or "all" for every chain).',
    );
  }
  return chain;
}

/** Resolve a chain argument into an ordered, de-duplicated chain list. */
function resolveChainList(input: string | string[] | undefined, fallback: ChainName): ChainInfo[] {
  const raw = input === undefined || input === null ? [fallback] : Array.isArray(input) ? input : [input];
  const out: ChainInfo[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const v = String(item ?? '').trim();
    if (!v) continue;
    if (v.toLowerCase() === 'all') {
      for (const name of SUPPORTED_CHAINS) {
        if (!seen.has(name)) {
          seen.add(name);
          out.push(CHAINS[name]);
        }
      }
      continue;
    }
    const chain = resolveChain(v);
    if (!seen.has(chain.name)) {
      seen.add(chain.name);
      out.push(chain);
    }
  }
  if (out.length === 0) out.push(CHAINS[fallback]);
  return out;
}

// --- Types -------------------------------------------------------------------

export type BalanceKind = 'erc20' | 'native' | 'nft';
export type ReputationFilter = 'ok' | 'all';

export interface BalanceRow {
  chain: string;
  kind: 'erc20' | 'native' | 'nft';
  /** Token contract; absent for the native coin. */
  token_address?: string;
  symbol: string;
  name: string;
  /** Exact raw integer amount (wei / token units). */
  raw_balance: string;
  /** Normalized amount: token units for erc20, whole coins for native, item count for nft. */
  balance: number;
  /** USD value (balance × exchange rate / coin price) or null when unknown. */
  usd_value: number | null;
  /** Blockscout token reputation ("ok", or a spam/scam marker when flagged). */
  reputation?: string | null;
  /** NFT rows only: ERC-721 / ERC-1155 / other. */
  token_type?: string;
  /** NFT rows only: number of distinct token instances held. */
  instances?: number;
  /** NFT rows only: first few token ids (capped). */
  token_ids?: string[];
}

export interface ChainStatus {
  chain: string;
  ok: boolean;
  rows?: number;
  error?: string;
}

export interface BalancesResult {
  address: string;
  kind: BalanceKind;
  reputation: ReputationFilter;
  tokens: BalanceRow[];
  chains: ChainStatus[];
  truncated?: true;
  /** Row count before the cap (present only when truncated). */
  total?: number;
  /** Rows dropped by reputation='ok' as API-flagged spam/scam. */
  spam_filtered?: number;
  /** Present when every requested chain failed. */
  error?: string;
}

export interface TransferRow {
  timestamp: string;
  transaction_hash: string;
  direction: 'in' | 'out' | 'self';
  from: string;
  to: string;
  /** token_transfer | token_minting | token_burning */
  type: string;
  method: string | null;
  token: {
    address: string;
    symbol: string;
    name: string;
    type: string;
    reputation: string | null;
  } | null;
  /** Normalized amount (token units; 1 per ERC-721 item). */
  value: number | null;
  raw_value: string | null;
  token_id: string | null;
}

export interface TransfersResult {
  address: string;
  chain: string;
  direction: 'in' | 'out' | 'all';
  since?: string;
  transfers: TransferRow[];
  /** Pass back as `cursor` to fetch the next page. */
  next_cursor?: string;
  /** True when the `since` bound was reached before the item limit. */
  reached_since?: true;
  pages: number;
}

export interface SnapshotRow extends BalanceRow {
  address: string;
}

export interface SnapshotTotal {
  address: string;
  chain: string;
  native_usd: number;
  erc20_usd: number;
  total_usd: number;
  erc20_count: number;
  nft_count: number;
}

export interface SnapshotResult {
  as_of: string;
  addresses: string[];
  rows: SnapshotRow[];
  totals: SnapshotTotal[];
  total_usd: number;
  truncated?: true;
  total_rows?: number;
  chains: ChainStatus[];
  error?: string;
}

export interface BalancesOptions {
  address: string;
  chains?: string | string[];
  kind?: string;
  reputation?: string;
}

export interface TransfersOptions {
  address: string;
  chain?: string;
  direction?: string;
  since?: string;
  token?: string;
  cursor?: string;
  limit?: number;
}

export interface SnapshotOptions {
  addresses: string[];
  chain?: string;
  reputation?: string;
  includeNft?: boolean;
}

// --- Provider ----------------------------------------------------------------

const PRO_BASE = 'https://api.blockscout.com';
const REQUEST_TIMEOUT_MS = 60_000;
const PRO_HINT = 'set BLOCKSCOUT_API_KEY (free key: https://dev.blockscout.com) to unlock every chain';

class HttpError extends Error {
  status: number;
  body: string;

  constructor(status: number, body: string) {
    super(`HTTP ${status}`);
    this.name = 'HttpError';
    this.status = status;
    this.body = body;
  }
}

/** Read lazily so tests / runtime env changes take effect per call. */
function blockscoutKey(): string {
  return (process.env.BLOCKSCOUT_API_KEY ?? '').trim();
}

function describeError(err: unknown): string {
  if (err instanceof HttpError) {
    if (err.status === 402 && /requires one of the following plans/i.test(err.body)) {
      return 'HTTP 402 (featured chain — the free Blockscout plan does not include it)';
    }
    const gated = err.status === 403 && /cloudflare|just a moment|cf-mitigated/i.test(err.body);
    return gated ? 'HTTP 403 (Cloudflare bot challenge)' : `HTTP ${err.status}`;
  }
  return err instanceof Error ? err.message : String(err);
}

function queryString(params: Record<string, string | number | undefined>): string {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== '') u.set(k, String(v));
  }
  const s = u.toString();
  return s ? `?${s}` : '';
}

function retryWaitMs(header: string | null): number {
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds * 1000, 5_000);
  return 1_500;
}

async function getJson(url: string): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      throw new Error(err instanceof Error ? err.message : String(err), { cause: err });
    }
    if (res.ok) return (await res.json()) as unknown;
    const body = await res.text().catch(() => '');
    // Free-tier rate limits are low (5 rps): give 429/5xx two retries.
    if ((res.status === 429 || res.status >= 500) && attempt < 2) {
      await new Promise((resolve) => setTimeout(resolve, retryWaitMs(res.headers.get('retry-after'))));
      continue;
    }
    throw new HttpError(res.status, body.slice(0, 500));
  }
}

/**
 * Fetch one Blockscout REST v2 resource: PRO API first (when keyed), then the
 * chain's public instance. Throws an error naming every provider it tried.
 */
async function bsRequest(
  chain: ChainInfo,
  path: string,
  params: Record<string, string | number | undefined> = {},
): Promise<unknown> {
  const failures: string[] = [];
  const key = blockscoutKey();

  if (key) {
    try {
      return await getJson(`${PRO_BASE}/${chain.chainId}/api/v2${path}${queryString({ ...params, apikey: key })}`);
    } catch (err) {
      failures.push(`PRO API ${describeError(err)}`);
    }
  }

  try {
    return await getJson(`${chain.instance}/api/v2${path}${queryString(params)}`);
  } catch (err) {
    const host = new URL(chain.instance).host;
    failures.push(`${host} ${describeError(err)}`);
  }

  const gated = !key && failures.some((f) => /\b(402|403)\b/.test(f));
  throw new Error(`Blockscout ${chain.name}: ${failures.join('; ')}${gated ? ` — ${PRO_HINT}` : ''}`);
}

// --- Helpers -----------------------------------------------------------------

/** Hard cap on returned rows so huge wallets (mostly spam airdrops) can't flood the chat context. */
const MAX_ROWS = 200;
const SNAPSHOT_MAX_ROWS = 300;
const MAX_PAGES = 20;

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

function validateAddress(address: unknown): string {
  const addr = String(address ?? '').trim();
  if (!ADDRESS_RE.test(addr)) {
    throw new Error(`Invalid address: "${String(address ?? '')}" — expected a 0x-prefixed 42-char hex address.`);
  }
  return addr.toLowerCase();
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : value == null ? '' : String(value);
}

function asNumberOrNull(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * Convert a raw uint256 string + decimals into a JS number, rounding to 10
 * decimal places via BigInt so there is no float error in the meaningful
 * digits. Returns null for unparseable input or overflow.
 */
function rawToNumber(raw: string, decimals: number): number | null {
  if (!/^\d+$/.test(raw)) return null;
  // Clamp decimals to something sane (uint256 tokens cap at 18-ish; be generous).
  const d = Math.max(0, Math.min(Math.trunc(decimals) || 0, 78));
  try {
    const SCALE = 10n ** 10n; // 10 fractional digits of output precision
    const shift = 10n ** BigInt(d);
    const scaled = (BigInt(raw) * SCALE + shift / 2n) / shift; // rounded
    const n = Number(scaled) / 1e10;
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

function usdValue(balance: number | null, rate: number | null): number | null {
  if (balance === null || rate === null || rate <= 0) return null;
  return Math.round(rate * balance * 100) / 100;
}

function normalizeKind(value: string | undefined): BalanceKind {
  const kind = asString(value ?? 'erc20').trim().toLowerCase();
  if (kind === 'erc20' || kind === 'native' || kind === 'nft') return kind;
  throw new Error(`Unsupported kind: "${value}". Use "erc20", "native" or "nft".`);
}

function normalizeReputation(value: string | undefined): ReputationFilter {
  const rep = asString(value ?? 'ok').trim().toLowerCase();
  if (rep === 'ok' || rep === 'all') return rep;
  throw new Error(`Unsupported reputation filter: "${value}". Use "ok" or "all".`);
}

/** Blockscout flags junk tokens via the per-token `reputation` field. */
function isFlagged(reputation: unknown): boolean {
  const r = asString(reputation).trim().toLowerCase();
  return r !== '' && r !== 'ok' && r !== 'neutral' && r !== 'unknown';
}

function sortRows(rows: BalanceRow[]): void {
  rows.sort((a, b) => {
    if (a.usd_value !== null && b.usd_value !== null) return b.usd_value - a.usd_value;
    if (a.usd_value !== null) return -1;
    if (b.usd_value !== null) return 1;
    return b.balance - a.balance;
  });
}

/** Run `fn` over items with a small concurrency cap (keeps free-tier rate limits happy). */
async function mapPool<T, R>(items: T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i]!);
    }
  });
  await Promise.all(workers);
  return results;
}

// --- Raw Blockscout shapes ---------------------------------------------------

interface RawTokenMeta {
  address?: string | null;
  address_hash?: string | null;
  symbol?: string | null;
  name?: string | null;
  decimals?: string | null;
  type?: string | null;
  exchange_rate?: string | null;
  reputation?: string | null;
}

interface RawTokenBalance {
  value?: string | null;
  token?: RawTokenMeta | null;
  token_id?: string | null;
}

interface RawAddress {
  coin_balance?: string | null;
}

interface RawTransfer {
  timestamp?: string;
  transaction_hash?: string;
  log_index?: number;
  from?: { hash?: string } | null;
  to?: { hash?: string } | null;
  token?: RawTokenMeta | null;
  total?: { value?: string | null; decimals?: string | null; token_id?: string | null } | null;
  type?: string;
  method?: string | null;
}

interface RawTransfersPage {
  items?: RawTransfer[];
  next_page_params?: Record<string, string | number> | null;
}

// --- Raw fetches -------------------------------------------------------------

async function fetchTokenBalances(chain: ChainInfo, address: string): Promise<RawTokenBalance[]> {
  const data = await bsRequest(chain, `/addresses/${address}/token-balances`);
  if (!Array.isArray(data)) {
    throw new Error(`Blockscout ${chain.name} returned an unexpected (non-array) token-balances response.`);
  }
  return data as RawTokenBalance[];
}

async function fetchCoinBalance(chain: ChainInfo, address: string): Promise<string | null> {
  const data = (await bsRequest(chain, `/addresses/${address}`)) as RawAddress | null;
  const raw = asString(data?.coin_balance ?? '');
  return /^\d+$/.test(raw) ? raw : null;
}

const priceCache = new Map<string, { at: number; price: number | null }>();
const PRICE_TTL_MS = 5 * 60_000;

/** Native coin USD price (Blockscout /stats), cached per chain for 5 minutes. */
async function coinPrice(chain: ChainInfo): Promise<number | null> {
  const hit = priceCache.get(chain.name);
  if (hit && Date.now() - hit.at < PRICE_TTL_MS) return hit.price;
  let price: number | null;
  try {
    const stats = (await bsRequest(chain, '/stats')) as Record<string, unknown> | null;
    price = asNumberOrNull(stats?.coin_price);
  } catch {
    price = null;
  }
  priceCache.set(chain.name, { at: Date.now(), price });
  return price;
}

/** Exposed for tests — forget cached native prices. */
export function clearPriceCache(): void {
  priceCache.clear();
}

// --- Normalizers -------------------------------------------------------------

function tokenAddress(token: RawTokenMeta | null | undefined): string {
  return asString(token?.address_hash ?? token?.address ?? '').toLowerCase();
}

/** ERC-20 rows (plus ERC-404, which is fungible-with-decimals) from token-balances items. */
function erc20Rows(items: RawTokenBalance[], chain: ChainName): BalanceRow[] {
  const rows: BalanceRow[] = [];
  for (const item of items) {
    const token = item.token;
    if (!token) continue;
    const type = asString(token.type);
    if (type !== 'ERC-20' && type !== 'ERC-404') continue;

    const raw = asString(item.value);
    if (!raw || raw === '0') continue; // keep only balance > 0

    const decimals = Number(token.decimals);
    const balance = rawToNumber(raw, Number.isInteger(decimals) ? decimals : 0);
    if (balance === null || balance === 0) continue;

    rows.push({
      chain,
      kind: 'erc20',
      token_address: tokenAddress(token),
      symbol: asString(token.symbol),
      name: asString(token.name),
      raw_balance: raw,
      balance,
      usd_value: usdValue(balance, asNumberOrNull(token.exchange_rate)),
      reputation: token.reputation ?? null,
    });
  }
  return rows;
}

/** NFT collections (ERC-721/ERC-1155 and other non-fungible types), aggregated per contract. */
function nftRows(items: RawTokenBalance[], chain: ChainName): BalanceRow[] {
  interface Group {
    token: RawTokenMeta;
    type: string;
    instances: number;
    quantity: number;
    ids: string[];
  }
  const groups = new Map<string, Group>();
  for (const item of items) {
    const token = item.token;
    if (!token) continue;
    const type = asString(token.type);
    if (type === 'ERC-20' || type === 'ERC-404') continue;

    const contract = tokenAddress(token);
    if (!contract) continue;

    const decimals = Number(token.decimals);
    const quantity = rawToNumber(asString(item.value) || '0', Number.isInteger(decimals) ? decimals : 0) ?? 0;
    const group = groups.get(contract) ?? { token, type, instances: 0, quantity: 0, ids: [] };
    group.instances += 1;
    group.quantity += quantity || 1;
    const id = asString(item.token_id);
    if (id && group.ids.length < 20 && !group.ids.includes(id)) group.ids.push(id);
    groups.set(contract, group);
  }

  const rows: BalanceRow[] = [];
  for (const [contract, group] of groups) {
    if (group.quantity <= 0) continue;
    rows.push({
      chain,
      kind: 'nft',
      token_address: contract,
      symbol: asString(group.token.symbol),
      name: asString(group.token.name),
      raw_balance: String(group.quantity),
      balance: group.quantity,
      usd_value: null,
      reputation: group.token.reputation ?? null,
      token_type: group.type,
      instances: group.instances,
      token_ids: group.ids,
    });
  }
  return rows;
}

function applyReputation(rows: BalanceRow[], filter: ReputationFilter): { rows: BalanceRow[]; filtered: number } {
  if (filter === 'all') return { rows, filtered: 0 };
  const kept = rows.filter((row) => !isFlagged(row.reputation));
  return { rows: kept, filtered: rows.length - kept.length };
}

function nativeRow(chain: ChainInfo, raw: string | null, price: number | null): BalanceRow | null {
  if (raw === null || raw === '0') return null;
  const balance = rawToNumber(raw, 18);
  if (balance === null || balance === 0) return null;
  return {
    chain: chain.name,
    kind: 'native',
    symbol: chain.native.symbol,
    name: chain.native.name,
    raw_balance: raw,
    balance,
    usd_value: usdValue(balance, price),
  };
}

/** Rows for one (address, chain) pair. */
async function chainRows(
  chain: ChainInfo,
  address: string,
  kind: BalanceKind,
  reputation: ReputationFilter,
): Promise<{ rows: BalanceRow[]; filtered: number }> {
  if (kind === 'native') {
    const raw = await fetchCoinBalance(chain, address);
    const row = nativeRow(chain, raw, await coinPrice(chain));
    return { rows: row ? [row] : [], filtered: 0 };
  }
  const items = await fetchTokenBalances(chain, address);
  const all = kind === 'erc20' ? erc20Rows(items, chain.name) : nftRows(items, chain.name);
  return applyReputation(all, reputation);
}

// --- Balances ----------------------------------------------------------------

/**
 * Token holdings of `address`. `chains` accepts one chain, an array, or "all"
 * (default: ethereum). Per-chain failures are reported in `chains` instead of
 * aborting the whole call, so one blocked RPC can't hide the other results.
 */
export async function balances(opts: BalancesOptions): Promise<BalancesResult> {
  const address = validateAddress(opts.address);
  const kind = normalizeKind(opts.kind);
  const reputation = normalizeReputation(opts.reputation);
  const chainList = resolveChainList(opts.chains, 'ethereum');

  const perChain = await mapPool(chainList, 3, async (chain) => {
    try {
      const { rows, filtered } = await chainRows(chain, address, kind, reputation);
      return { chain, rows, filtered, status: { chain: chain.name, ok: true, rows: rows.length } as ChainStatus };
    } catch (err) {
      return {
        chain,
        rows: [] as BalanceRow[],
        filtered: 0,
        status: { chain: chain.name, ok: false, error: describeError(err) } as ChainStatus,
      };
    }
  });

  const rows = perChain.flatMap((r) => r.rows);
  const spamFiltered = perChain.reduce((sum, r) => sum + r.filtered, 0);
  sortRows(rows);

  const result: BalancesResult = {
    address,
    kind,
    reputation,
    tokens: rows.slice(0, MAX_ROWS),
    chains: perChain.map((r) => r.status),
  };
  if (spamFiltered > 0) result.spam_filtered = spamFiltered;
  if (rows.length > MAX_ROWS) {
    result.truncated = true;
    result.total = rows.length;
  }
  if (rows.length === 0 && perChain.every((r) => !r.status.ok)) {
    result.error = perChain.map((r) => `${r.chain.name}: ${r.status.error}`).join('; ');
  }
  return result;
}

// --- Transfers ---------------------------------------------------------------

function parseSince(input: unknown): { ms: number | null; iso?: string } {
  const raw = asString(input).trim();
  if (!raw) return { ms: null };
  if (/^\d{13}$/.test(raw)) {
    const ms = Number(raw);
    return { ms, iso: new Date(ms).toISOString() };
  }
  if (/^\d{10}$/.test(raw)) {
    const ms = Number(raw) * 1000;
    return { ms, iso: new Date(ms).toISOString() };
  }
  const ms = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T00:00:00Z` : raw);
  if (!Number.isFinite(ms)) {
    throw new Error(`Invalid since: "${raw}" — use an ISO date (2026-11-01 or full ISO) or unix seconds.`);
  }
  return { ms, iso: new Date(ms).toISOString() };
}

function encodeCursor(params: Record<string, string | number>): string {
  return Buffer.from(JSON.stringify(params), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): Record<string, string> {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (v !== null && v !== undefined) out[k] = String(v);
    }
    return out;
  } catch (err) {
    throw new Error('Invalid cursor — pass back the exact next_cursor value from a previous erc20_transfers call.', {
      cause: err,
    });
  }
}

function normalizeTransfer(item: RawTransfer, address: string): TransferRow {
  const from = asString(item.from?.hash).toLowerCase();
  const to = asString(item.to?.hash).toLowerCase();
  const direction = from === address && to === address ? 'self' : to === address ? 'in' : 'out';

  const token = item.token;
  const rawValue = asString(item.total?.value ?? '');
  const decimals = Number(item.total?.decimals ?? token?.decimals ?? 0);
  const timestamp = item.timestamp ? new Date(item.timestamp) : null;

  return {
    timestamp: timestamp && Number.isFinite(timestamp.getTime()) ? timestamp.toISOString() : asString(item.timestamp),
    transaction_hash: asString(item.transaction_hash),
    direction,
    from,
    to,
    type: asString(item.type) || 'token_transfer',
    method: item.method ?? null,
    token: token
      ? {
          address: tokenAddress(token),
          symbol: asString(token.symbol),
          name: asString(token.name),
          type: asString(token.type),
          reputation: token.reputation ?? null,
        }
      : null,
    value: /^\d+$/.test(rawValue) ? rawToNumber(rawValue, Number.isInteger(decimals) ? decimals : 0) : null,
    raw_value: /^\d+$/.test(rawValue) ? rawValue : null,
    token_id: asString(item.total?.token_id) || null,
  };
}

/**
 * Transfer history for one address on one chain, newest first.
 *
 * Pages through the raw API (50 items/page) server-side so a caller's `limit`
 * is honoured even though the upstream REST page is small; `filter=to|from`
 * narrows direction upstream and the `since` bound stops pagination as soon as
 * the window is exhausted. The returned `next_cursor` is opaque — pass it back
 * unchanged to continue where this call stopped.
 */
export async function transfers(opts: TransfersOptions): Promise<TransfersResult> {
  const address = validateAddress(opts.address);
  const chain = resolveChain(asString(opts.chain || 'ethereum'));
  const dirInput = asString(opts.direction || 'all').trim().toLowerCase();
  const direction = dirInput === 'in' || dirInput === 'to' ? 'in' : dirInput === 'out' || dirInput === 'from' ? 'out' : 'all';
  if (!['in', 'out', 'all'].includes(dirInput)) {
    throw new Error(`Unsupported direction: "${opts.direction}". Use "in", "out" or "all".`);
  }
  const since = parseSince(opts.since);
  const tokenFilter = asString(opts.token).trim();
  if (tokenFilter && !ADDRESS_RE.test(tokenFilter)) {
    throw new Error(`Invalid token contract: "${opts.token}" — expected a 0x-prefixed 42-char hex address.`);
  }
  const limitInput = Number(opts.limit);
  const limit = Number.isFinite(limitInput) && limitInput > 0 ? Math.min(Math.trunc(limitInput), 100) : 25;

  let pageParams: Record<string, string> | null = opts.cursor ? decodeCursor(opts.cursor) : {};
  const out: TransferRow[] = [];
  let nextCursor: string | undefined;
  let reachedSince = false;
  let pages = 0;

  while (out.length < limit && pages < MAX_PAGES) {
    const params: Record<string, string> = { ...(pageParams ?? {}) };
    delete params.filter; // always re-derive: a cursor from another direction must not leak its filter
    if (direction === 'in') params.filter = 'to';
    else if (direction === 'out') params.filter = 'from';
    if (tokenFilter) params.token = tokenFilter;

    const page = (await bsRequest(chain, `/addresses/${address}/token-transfers`, params)) as RawTransfersPage | null;
    pages += 1;
    const items = Array.isArray(page?.items) ? page.items : [];

    for (const item of items) {
      const ts = item.timestamp ? Date.parse(item.timestamp) : NaN;
      if (since.ms !== null && Number.isFinite(ts) && ts < since.ms) {
        reachedSince = true;
        break;
      }
      const row = normalizeTransfer(item, address);
      // Direction guard: never trust the upstream filter alone (instances differ).
      if (direction !== 'all' && row.direction !== direction) continue;
      out.push(row);
      if (out.length >= limit) break;
    }

    const more = page?.next_page_params ?? null;
    if (reachedSince) {
      nextCursor = undefined;
      break;
    }
    if (out.length >= limit) {
      nextCursor = more ? encodeCursor(more) : undefined;
      break;
    }
    if (!more) {
      nextCursor = undefined;
      break;
    }
    pageParams = Object.fromEntries(Object.entries(more).map(([k, v]) => [k, String(v)]));
  }

  const result: TransfersResult = {
    address,
    chain: chain.name,
    direction,
    transfers: out.slice(0, limit),
    pages,
  };
  if (since.iso) result.since = since.iso;
  if (nextCursor) result.next_cursor = nextCursor;
  if (reachedSince) result.reached_since = true;
  return result;
}

// --- Portfolio snapshot ------------------------------------------------------

/**
 * One-call portfolio snapshot: native coin + ERC-20 holdings (plus NFTs when
 * asked) for up to 10 addresses, across one chain or every chain. Prices are
 * live at call time; `as_of` records exactly when the numbers were taken.
 */
export async function portfolioSnapshot(opts: SnapshotOptions): Promise<SnapshotResult> {
  const rawAddresses = Array.isArray(opts.addresses) ? opts.addresses : [opts.addresses];
  const addresses = [...new Set(rawAddresses.map((a) => validateAddress(a)))];
  if (addresses.length === 0) throw new Error('addresses is required (one or more 0x addresses).');
  if (addresses.length > 10) throw new Error(`Too many addresses (${addresses.length}) — the snapshot accepts at most 10.`);
  const reputation = normalizeReputation(opts.reputation);
  const includeNft = opts.includeNft === true;
  const chainList = resolveChainList(opts.chain, 'ethereum');

  const jobs = addresses.flatMap((address) => chainList.map((chain) => ({ address, chain })));
  const chainStatus = new Map<string, ChainStatus>();
  for (const chain of chainList) chainStatus.set(chain.name, { chain: chain.name, ok: true, rows: 0 });

  const perJob = await mapPool(jobs, 2, async ({ address, chain }) => {
    try {
      const [items, coinRaw, price] = await Promise.all([
        fetchTokenBalances(chain, address),
        fetchCoinBalance(chain, address).catch(() => null),
        coinPrice(chain),
      ]);
      const native = nativeRow(chain, coinRaw, price);
      const erc20 = applyReputation(erc20Rows(items, chain.name), reputation);
      const nft = includeNft ? applyReputation(nftRows(items, chain.name), reputation) : { rows: [], filtered: 0 };

      const rows: SnapshotRow[] = [...erc20.rows, ...(native ? [native] : []), ...nft.rows].map((row) => ({
        ...row,
        address,
      }));
      const status = chainStatus.get(chain.name)!;
      status.rows = (status.rows ?? 0) + rows.length;
      return {
        address,
        chain: chain.name,
        rows,
        erc20Usd: erc20.rows.reduce((sum, r) => sum + (r.usd_value ?? 0), 0),
        nativeUsd: native?.usd_value ?? 0,
        erc20Count: erc20.rows.length,
        nftCount: nft.rows.reduce((sum, r) => sum + (r.instances ?? 0), 0),
        filtered: erc20.filtered + nft.filtered,
      };
    } catch (err) {
      const status = chainStatus.get(chain.name)!;
      status.ok = false;
      status.error = describeError(err);
      return { address, chain: chain.name, rows: [] as SnapshotRow[], erc20Usd: 0, nativeUsd: 0, erc20Count: 0, nftCount: 0, filtered: 0 };
    }
  });

  const rows = perJob.flatMap((j) => j.rows);
  sortRows(rows);
  const totals: SnapshotTotal[] = perJob.map((j) => ({
    address: j.address,
    chain: j.chain,
    native_usd: Math.round(j.nativeUsd * 100) / 100,
    erc20_usd: Math.round(j.erc20Usd * 100) / 100,
    total_usd: Math.round((j.nativeUsd + j.erc20Usd) * 100) / 100,
    erc20_count: j.erc20Count,
    nft_count: j.nftCount,
  }));

  const result: SnapshotResult = {
    as_of: new Date().toISOString(),
    addresses,
    rows: rows.slice(0, SNAPSHOT_MAX_ROWS),
    totals,
    total_usd: Math.round(totals.reduce((sum, t) => sum + t.total_usd, 0) * 100) / 100,
    chains: chainList.map((c) => chainStatus.get(c.name)!),
  };
  if (rows.length > SNAPSHOT_MAX_ROWS) {
    result.truncated = true;
    result.total_rows = rows.length;
  }
  if (rows.length === 0 && result.chains.every((c) => !c.ok)) {
    result.error = result.chains.map((c) => `${c.chain}: ${c.error}`).join('; ');
  }
  return result;
}

/**
 * Backwards-compatible single-chain ERC-20 listing (tool name `erc20_balances`
 * predates the multi-kind API). Prefer `balances()`.
 */
export async function erc20Balances(
  address: string,
  chain: string,
  opts: { kind?: string; reputation?: string } = {},
): Promise<BalancesResult> {
  return balances({ address, chains: chain, kind: opts.kind ?? 'erc20', reputation: opts.reputation ?? 'all' });
}
