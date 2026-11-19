/**
 * Shared EVM plumbing for the protocol-read tools (`safe_info`, `aave_positions`,
 * `dex_quote`): one cached viem PublicClient per chain over keyless public RPC,
 * plus address / unit helpers.
 *
 * RPC endpoints are public and keyless (PublicNode). Override any chain with
 * `EVM_RPC_URL_<CHAIN>` (e.g. EVM_RPC_URL_GNOSIS=https://…) when a private
 * endpoint is preferred or a public one is blocked.
 */

import { createPublicClient, getAddress, http, parseAbi, parseUnits, type PublicClient } from 'viem';
import { arbitrum, base, gnosis, mainnet, optimism, polygon } from 'viem/chains';
import { resolveChain, type ChainInfo, type ChainName, SUPPORTED_CHAINS } from './erc20.js';

const VIEM_CHAINS = { ethereum: mainnet, gnosis, base, arbitrum, optimism, polygon } as const;

const DEFAULT_RPC: Record<ChainName, string> = {
  ethereum: 'https://ethereum-rpc.publicnode.com',
  gnosis: 'https://gnosis-rpc.publicnode.com',
  base: 'https://base-rpc.publicnode.com',
  arbitrum: 'https://arbitrum-one-rpc.publicnode.com',
  optimism: 'https://optimism-rpc.publicnode.com',
  polygon: 'https://polygon-bor-rpc.publicnode.com',
};

export function rpcUrl(chain: ChainName): string {
  const override = (process.env[`EVM_RPC_URL_${chain.toUpperCase()}`] ?? '').trim();
  return override || DEFAULT_RPC[chain];
}

/** Normalize (and validate) a 0x address; accepts lowercase or mixed-case input. */
export function toAddress(value: unknown, label = 'address'): `0x${string}` {
  const raw = String(value ?? '').trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) {
    throw new Error(`Invalid ${label}: "${raw}" — expected a 0x-prefixed 42-char hex address.`);
  }
  return getAddress(raw.toLowerCase());
}

export function chainIdOf(chain: ChainInfo): number {
  return chain.chainId;
}

const clients = new Map<ChainName, PublicClient>();

/** One shared viem client per chain (lazy, cached; no wallet, read-only). */
export function evmClient(chain: ChainInfo): PublicClient {
  const cached = clients.get(chain.name);
  if (cached) return cached;
  const client = createPublicClient({
    chain: VIEM_CHAINS[chain.name],
    transport: http(rpcUrl(chain.name), { timeout: 30_000, retryCount: 2 }),
  }) as PublicClient;
  clients.set(chain.name, client);
  return client;
}

/** Exposed for tests / long-running processes. */
export function clearEvmClients(): void {
  clients.clear();
}

export interface ResolvedChain {
  chain: ChainInfo;
  key: ChainName;
}

export function resolveChainSafe(input: string | undefined, fallback: ChainName = 'ethereum'): ResolvedChain {
  const name = String(input ?? '').trim() || fallback;
  const chain = resolveChain(name);
  return { chain, key: chain.name };
}

/** Exact human decimal string → base units (throws on too many decimals or garbage). */
export function parseTokenAmount(input: unknown, decimals: number): bigint {
  const raw = String(input ?? '').trim();
  if (!/^\d+(\.\d+)?$/.test(raw)) {
    throw new Error(`Invalid amount: "${raw}" — expected a positive decimal number, e.g. "1.5".`);
  }
  const amount = parseUnits(raw, decimals);
  if (amount <= 0n) throw new Error(`Invalid amount: "${raw}" — must be greater than zero.`);
  return amount;
}

/** Base units → JS number (display precision; exact digits stay available as raw strings). */
export function unitsToNumber(value: bigint, decimals: number): number {
  const negative = value < 0n;
  const v = negative ? -value : value;
  const base = 10n ** BigInt(decimals);
  const whole = v / base;
  const frac = v % base;
  const fracStr = frac.toString().padStart(decimals, '0').slice(0, 10);
  const n = Number(`${whole}.${fracStr}`);
  return negative ? -n : n;
}

// --- Safe -------------------------------------------------------------------

const SAFE_ABI = parseAbi([
  'function getOwners() view returns (address[])',
  'function getThreshold() view returns (uint256)',
  'function VERSION() view returns (string)',
  'function nonce() view returns (uint256)',
]);

export interface SafeInfo {
  chain: string;
  address: string;
  is_safe: true;
  owners: string[];
  threshold: number;
  /** "2-of-2" style label derived from the on-chain reads. */
  policy: string;
  version: string | null;
  nonce: number | null;
}

/**
 * Read a Safe multisig's owners + threshold straight from the chain. Works on
 * the Safe proxy address itself (SafeL2 proxies included); reverts are reported
 * as "not a Safe" instead of leaking RPC noise.
 */
export async function safeInfo(opts: { address: unknown; chain?: string }): Promise<SafeInfo> {
  const address = toAddress(opts.address);
  const { chain } = resolveChainSafe(opts.chain);
  const client = evmClient(chain);

  const results = await client.multicall({
    contracts: [
      { address, abi: SAFE_ABI, functionName: 'getOwners' },
      { address, abi: SAFE_ABI, functionName: 'getThreshold' },
      { address, abi: SAFE_ABI, functionName: 'VERSION' },
      { address, abi: SAFE_ABI, functionName: 'nonce' },
    ],
    allowFailure: true,
  });

  const [ownersRes, thresholdRes, versionRes, nonceRes] = results;
  if (ownersRes.status !== 'success' || !Array.isArray(ownersRes.result)) {
    throw new Error(
      `${address} on ${chain.name} is not a Safe (getOwners() reverted) — check the address and chain.`,
    );
  }
  if (thresholdRes.status !== 'success') {
    throw new Error(`Safe ${address} on ${chain.name}: getThreshold() reverted — not a Safe proxy?`);
  }

  const owners = ownersRes.result.map((o) => o.toLowerCase());
  const threshold = Number(thresholdRes.result);
  if (!Number.isFinite(threshold) || threshold <= 0) {
    throw new Error(`Safe ${address} on ${chain.name}: unexpected threshold (${String(thresholdRes.result)}).`);
  }

  return {
    chain: chain.name,
    address: address.toLowerCase(),
    is_safe: true,
    owners,
    threshold,
    policy: `${threshold}-of-${owners.length}`,
    version: versionRes.status === 'success' ? String(versionRes.result) : null,
    nonce: nonceRes.status === 'success' ? Number(nonceRes.result) : null,
  };
}

export const EVM_CHAINS = SUPPORTED_CHAINS;
