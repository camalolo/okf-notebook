/**
 * Aave v3 protocol-state reads (read-only, no wallet keys).
 *
 * One tool: `aavePositions(address, chain)` returns the user's supplied and
 * borrowed reserves (aToken / variable / stable debt balances), the protocol's
 * reserve rates converted to compounded APYs, per-reserve collateral flags,
 * and the account-level health factor from `Pool.getUserAccountData()` — the
 * data a balance list cannot show.
 *
 * All numbers come from on-chain contract calls over public RPC:
 *   Pool (getReservesList, getUserAccountData, getUserConfiguration,
 *   getReserveData, ADDRESSES_PROVIDER), AaveOracle (getAssetsPrices,
 *   BASE_CURRENCY_UNIT) and standard ERC-20 balanceOf/decimals/symbol.
 * Pool addresses are the canonical Aave v3 deployments (aave-address-book).
 */

import { parseAbi, type PublicClient } from 'viem';
import { evmClient, resolveChainSafe, toAddress, unitsToNumber } from './evm.js';
import type { ChainName } from './erc20.js';

export const AAVE_POOLS: Partial<Record<ChainName, `0x${string}`>> = {
  ethereum: '0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2',
  gnosis: '0xb50201558B00496A145fE76f7424749556E326D8',
  base: '0xA238Dd80C259a72e81d7e4664a9801593F98d1c5',
  arbitrum: '0x794a61358D6845594F94dc1DB02A252b5b4814aD',
  optimism: '0x794a61358D6845594F94dc1DB02A252b5b4814aD',
  polygon: '0x794a61358D6845594F94dc1DB02A252b5b4814aD',
};

export const AAVE_CHAINS = Object.keys(AAVE_POOLS);

const POOL_ABI = parseAbi([
  'function getReservesList() view returns (address[])',
  'function getUserAccountData(address user) view returns (uint256 totalCollateralBase, uint256 totalDebtBase, uint256 availableBorrowsBase, uint256 currentLiquidationThreshold, uint256 ltv, uint256 healthFactor)',
  'function getUserConfiguration(address user) view returns (uint256 data)',
  'function ADDRESSES_PROVIDER() view returns (address)',
  'function getReserveData(address asset) view returns (uint256 configuration, uint128 liquidityIndex, uint128 currentLiquidityRate, uint128 variableBorrowIndex, uint128 currentVariableBorrowRate, uint128 currentStableBorrowRate, uint40 lastUpdateTimestamp, uint16 id, address aTokenAddress, address stableDebtTokenAddress, address variableDebtTokenAddress, address interestRateStrategyAddress, uint128 accruedToTreasury, uint128 unbacked, uint128 isolationModeTotalDebt)',
]);

const PROVIDER_ABI = parseAbi(['function getPriceOracle() view returns (address)']);

const ORACLE_ABI = parseAbi([
  'function getAssetsPrices(address[] assets) view returns (uint256[])',
  'function BASE_CURRENCY_UNIT() view returns (uint256)',
]);

const ERC20_ABI = parseAbi([
  'function balanceOf(address owner) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
]);

const SECONDS_PER_YEAR = 31_536_000;
const RAY = 1e27;

/** Aave ray rate (per-second, 1e27) → compounded annual percentage (e.g. 5.23). */
export function rayToApyPct(ray: bigint): number {
  const perSecond = Number(ray) / RAY;
  const apy = Math.pow(1 + perSecond / SECONDS_PER_YEAR, SECONDS_PER_YEAR) - 1;
  return Math.round(apy * 10_000) / 100;
}

/**
 * Aave packs two bits per reserve in the user-configuration bitmap: even bit =
 * borrowing, odd bit = using the reserve as collateral. Returns the collateral
 * bit (bit `2 × reserveIndex + 1`).
 */
export function isCollateralBit(configuration: bigint, reserveIndex: number): boolean {
  if (reserveIndex < 0) return false;
  return ((configuration >> BigInt(reserveIndex * 2 + 1)) & 1n) === 1n;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyCall = { address: `0x${string}`; abi: readonly unknown[]; functionName: string; args?: readonly unknown[] };

/** Run multicall in small batches (public RPCs dislike 100-call payloads). */
async function multicallChunked(client: PublicClient, calls: AnyCall[], chunkSize = 25): Promise<unknown[]> {
  const out: unknown[] = [];
  for (let i = 0; i < calls.length; i += chunkSize) {
    const chunk = calls.slice(i, i + chunkSize);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const results = await (client as any).multicall({ contracts: chunk, allowFailure: false });
    out.push(...(results as unknown[]));
  }
  return out;
}

export interface AaveAccountSummary {
  total_collateral_usd: number;
  total_debt_usd: number;
  net_worth_usd: number;
  available_borrows_usd: number;
  /** null when there is no debt (Aave reports uint256.max = "infinite"). */
  health_factor: number | null;
  health_factor_note?: string;
  ltv_pct: number;
  liquidation_threshold_pct: number;
}

export interface AavePositionRow {
  underlying: string;
  symbol: string;
  decimals: number;
  supplied: number;
  supplied_usd: number;
  supply_apy_pct: number;
  collateral_enabled: boolean;
  variable_debt: number;
  variable_debt_usd: number;
  variable_borrow_apy_pct: number;
  stable_debt: number;
  stable_debt_usd: number;
  stable_borrow_apy_pct: number;
  a_token: string;
}

export interface AavePositionsResult {
  chain: string;
  user: string;
  as_of: string;
  pool: string;
  oracle: string;
  account: AaveAccountSummary;
  positions: AavePositionRow[];
}

/** viem decodes multi-output functions positionally; accept named objects too. */
function field<T>(value: unknown, key: string, index: number): T {
  if (Array.isArray(value)) return value[index] as T;
  if (value && typeof value === 'object') return (value as Record<string, unknown>)[key] as T;
  throw new Error('Unexpected ABI decode shape (expected array or object).');
}

interface RawReserveData {
  currentLiquidityRate: bigint;
  currentVariableBorrowRate: bigint;
  currentStableBorrowRate: bigint;
  id: number;
  aTokenAddress: `0x${string}`;
  stableDebtTokenAddress: `0x${string}`;
  variableDebtTokenAddress: `0x${string}`;
}

function decodeReserve(raw: unknown): RawReserveData {
  return {
    currentLiquidityRate: field<bigint>(raw, 'currentLiquidityRate', 2),
    currentVariableBorrowRate: field<bigint>(raw, 'currentVariableBorrowRate', 4),
    currentStableBorrowRate: field<bigint>(raw, 'currentStableBorrowRate', 5),
    id: Number(field<bigint>(raw, 'id', 7)),
    aTokenAddress: field<`0x${string}`>(raw, 'aTokenAddress', 8),
    stableDebtTokenAddress: field<`0x${string}`>(raw, 'stableDebtTokenAddress', 9),
    variableDebtTokenAddress: field<`0x${string}`>(raw, 'variableDebtTokenAddress', 10),
  };
}

/** Token amount × oracle price (both raw) → USD, rounded to cents. */
function usdAmount(amount: bigint, decimals: number, price: bigint, unit: bigint): number {
  if (amount <= 0n || price <= 0n || unit === 0n) return 0;
  const value = unitsToNumber(amount, decimals) * (Number(price) / Number(unit));
  return Math.round(value * 100) / 100;
}

/** Account totals are already USD in `unit` decimals (8 on every v3 market). */
function usdBase(raw: bigint, unit: bigint): number {
  if (unit === 0n) return 0;
  return Math.round((Number(raw) / Number(unit)) * 100) / 100;
}

/**
 * Supplied/borrowed positions, rate APYs and health factor for one address on
 * one chain. Reverts to a clear error when Aave v3 is not deployed on the chain
 * or the address is invalid.
 */
export async function aavePositions(opts: { address: unknown; chain?: string }): Promise<AavePositionsResult> {
  const user = toAddress(opts.address);
  const { chain } = resolveChainSafe(opts.chain);
  const pool = AAVE_POOLS[chain.name];
  if (!pool) {
    throw new Error(`Aave v3 is not deployed on ${chain.name}. Supported: ${AAVE_CHAINS.join(', ')}.`);
  }
  const client = evmClient(chain);
  const asOf = new Date().toISOString();

  // Round 1: reserves list, account totals, per-user collateral bitmap, provider.
  const calls: AnyCall[] = [
    { address: pool, abi: POOL_ABI, functionName: 'getReservesList' },
    { address: pool, abi: POOL_ABI, functionName: 'getUserAccountData', args: [user] },
    { address: pool, abi: POOL_ABI, functionName: 'getUserConfiguration', args: [user] },
    { address: pool, abi: POOL_ABI, functionName: 'ADDRESSES_PROVIDER' },
  ];
  const [reservesRaw, accountRaw, configRaw, providerRaw] = await multicallChunked(client, calls, 10);
  const reserves = reservesRaw as `0x${string}`[];
  const totalCollateralRaw = field<bigint>(accountRaw, 'totalCollateralBase', 0);
  const totalDebtRaw = field<bigint>(accountRaw, 'totalDebtBase', 1);
  const availableBorrowsRaw = field<bigint>(accountRaw, 'availableBorrowsBase', 2);
  const liquidationThresholdRaw = field<bigint>(accountRaw, 'currentLiquidationThreshold', 3);
  const ltvRaw = field<bigint>(accountRaw, 'ltv', 4);
  const healthFactorRaw = field<bigint>(accountRaw, 'healthFactor', 5);
  const configData = configRaw as bigint;
  const provider = providerRaw as `0x${string}`;
  if (!Array.isArray(reserves) || reserves.length === 0) {
    throw new Error(`Aave v3 on ${chain.name}: pool returned no reserves (unexpected).`);
  }

  const oracle = await client.readContract({
    address: provider,
    abi: PROVIDER_ABI,
    functionName: 'getPriceOracle',
  });

  // Round 2: oracle prices (USD, `unit` decimals) + per-reserve data.
  const pricesPromise = client.readContract({
    address: oracle,
    abi: ORACLE_ABI,
    functionName: 'getAssetsPrices',
    args: [reserves],
  });
  const unitPromise = client.readContract({
    address: oracle,
    abi: ORACLE_ABI,
    functionName: 'BASE_CURRENCY_UNIT',
  });
  const reserveCalls: AnyCall[] = reserves.map((asset) => ({
    address: pool,
    abi: POOL_ABI,
    functionName: 'getReserveData',
    args: [asset],
  }));

  const [prices, unit, reserveDataRaw] = await Promise.all([
    pricesPromise,
    unitPromise,
    multicallChunked(client, reserveCalls, 10),
  ]);
  const reserveData = reserveDataRaw.map(decodeReserve);

  // Round 3: user balances on every aToken / variable-debt / stable-debt token.
  const balanceCalls: AnyCall[] = [];
  for (const rd of reserveData) {
    balanceCalls.push({ address: rd.aTokenAddress, abi: ERC20_ABI, functionName: 'balanceOf', args: [user] });
    balanceCalls.push({
      address: rd.variableDebtTokenAddress,
      abi: ERC20_ABI,
      functionName: 'balanceOf',
      args: [user],
    });
    balanceCalls.push({
      address: rd.stableDebtTokenAddress,
      abi: ERC20_ABI,
      functionName: 'balanceOf',
      args: [user],
    });
  }
  const balances = (await multicallChunked(client, balanceCalls, 30)) as bigint[];

  interface Held {
    index: number;
    supplied: bigint;
    variableDebt: bigint;
    stableDebt: bigint;
    asset: `0x${string}`;
    rd: RawReserveData;
  }
  const held: Held[] = [];
  reserveData.forEach((rd, i) => {
    const supplied = balances[i * 3] ?? 0n;
    const variableDebt = balances[i * 3 + 1] ?? 0n;
    const stableDebt = balances[i * 3 + 2] ?? 0n;
    if (supplied > 0n || variableDebt > 0n || stableDebt > 0n) {
      held.push({ index: i, supplied, variableDebt, stableDebt, asset: reserves[i]!, rd });
    }
  });

  // Round 4: metadata for the held reserves only.
  const metaCalls: AnyCall[] = held.flatMap((h) => [
    { address: h.asset, abi: ERC20_ABI, functionName: 'decimals' },
    { address: h.asset, abi: ERC20_ABI, functionName: 'symbol' },
  ]);
  const meta = metaCalls.length > 0 ? ((await multicallChunked(client, metaCalls, 30)) as unknown[]) : [];

  const positions: AavePositionRow[] = held.map((h, i) => {
    const decimals = Number(meta[i * 2] ?? 18);
    const symbol = typeof meta[i * 2 + 1] === 'string' ? (meta[i * 2 + 1] as string) : '';
    const price = prices[h.index] ?? 0n;
    const supplied = unitsToNumber(h.supplied, decimals);
    const variableDebt = unitsToNumber(h.variableDebt, decimals);
    const stableDebt = unitsToNumber(h.stableDebt, decimals);
    return {
      underlying: h.asset.toLowerCase(),
      symbol,
      decimals,
      supplied,
      supplied_usd: h.supplied > 0n ? usdAmount(h.supplied, decimals, price, unit) : 0,
      supply_apy_pct: rayToApyPct(h.rd.currentLiquidityRate),
      collateral_enabled: isCollateralBit(configData, Number(h.rd.id)),
      variable_debt: variableDebt,
      variable_debt_usd: h.variableDebt > 0n ? usdAmount(h.variableDebt, decimals, price, unit) : 0,
      variable_borrow_apy_pct: rayToApyPct(h.rd.currentVariableBorrowRate),
      stable_debt: stableDebt,
      stable_debt_usd: h.stableDebt > 0n ? usdAmount(h.stableDebt, decimals, price, unit) : 0,
      stable_borrow_apy_pct: rayToApyPct(h.rd.currentStableBorrowRate),
      a_token: h.rd.aTokenAddress.toLowerCase(),
    };
  });
  // Drop dust rows (a few wei left over from rounding in the protocol).
  const active = positions.filter((p) => p.supplied > 0 || p.variable_debt > 0 || p.stable_debt > 0);
  active.sort((a, b) => b.supplied_usd + b.variable_debt_usd - (a.supplied_usd + a.variable_debt_usd));

  const totalCollateral = usdBase(totalCollateralRaw, unit);
  const totalDebt = usdBase(totalDebtRaw, unit);
  const availableBorrows = usdBase(availableBorrowsRaw, unit);
  const noDebt = healthFactorRaw > 10n ** 30n;

  return {
    chain: chain.name,
    user: user.toLowerCase(),
    as_of: asOf,
    pool: pool.toLowerCase(),
    oracle: String(oracle).toLowerCase(),
    account: {
      total_collateral_usd: totalCollateral,
      total_debt_usd: totalDebt,
      net_worth_usd: Math.round((totalCollateral - totalDebt) * 100) / 100,
      available_borrows_usd: availableBorrows,
      health_factor: noDebt ? null : Math.round(Number(healthFactorRaw) / 1e14) / 10_000,
      health_factor_note: noDebt ? 'no debt — health factor infinite' : undefined,
      ltv_pct: Number(ltvRaw) / 100,
      liquidation_threshold_pct: Number(liquidationThresholdRaw) / 100,
    },
    positions: active,
  };
}
