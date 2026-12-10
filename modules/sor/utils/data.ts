import { Address, parseEther, parseUnits, zeroAddress } from 'viem';
import { Chain, PrismaPoolType, PrismaToken } from '@prisma/client';

import { prisma } from '../../../prisma/prisma-client';
import { PrismaPoolAndHookWithDynamic, HookData } from '../../../prisma/prisma-types';
import config from '../../../config';
import { chainToChainId } from '../../../config/chain-id-to-chain';
import { poolsToIgnore } from './constants';
import { tokenService } from '../../token/token.service';
import { env } from '../../../apps/env';
import { logger } from '../../common/logger';
import { normalizeSorPoolIds } from './validation';

export type BufferPoolData = {
    poolId: string;
    address: Address;
    chainId: number;
    mainToken: { address: Address; decimals: number; balance: bigint };
    underlyingToken: { address: Address; decimals: number; balance: bigint };
    poolType: string;
    unwrapRate: bigint;
    maxDeposit: bigint;
    maxWithdraw: bigint;
    minWrapAmount?: bigint;
};

export type SORDbPool = PrismaPoolAndHookWithDynamic;

type CachedChainPools = {
    pools: SORDbPool[];
    bufferPools: BufferPoolData[];
    expiresAt: number;
};

// Bounded strictly by the number of configured chains; user-supplied poolIds and automatic thresholds filter in memory.
const chainPoolsCache = new Map<Chain, CachedChainPools>();
const inFlight = new Map<Chain, Promise<{ pools: SORDbPool[]; bufferPools: BufferPoolData[] }>>();
const IGNORED_POOL_IDS = new Set(poolsToIgnore.map((id) => id.toLowerCase()));
const MIN_AUTO_POOL_LIQUIDITY = 100;

export function clearSorPoolsCache(): void {
    chainPoolsCache.clear();
    inFlight.clear();
}

export async function getBasePoolsFromDb(
    chain: Chain,
    protocolVersion: number,
    considerPoolsWithHooks: boolean,
    poolIds?: string[],
): Promise<{ pools: SORDbPool[]; bufferPools: BufferPoolData[] }> {
    const normalizedPoolIds = normalizeSorPoolIds(poolIds);
    const poolIdFilter = normalizedPoolIds ? new Set(normalizedPoolIds) : undefined;

    const now = Date.now();
    const cachedEntry = chainPoolsCache.get(chain);
    let cached: { pools: SORDbPool[]; bufferPools: BufferPoolData[] } | undefined =
        cachedEntry && cachedEntry.expiresAt > now ? cachedEntry : undefined;

    if (!cached) {
        if (cachedEntry) {
            chainPoolsCache.delete(chain);
        }
        let pending = inFlight.get(chain);
        if (!pending) {
            const loadPromise = (async () => {
                const pools = await getPools(chain);
                const bufferPools = await getBufferPoolsFromDBPools(pools, chain);
                const ttlMs = Math.max(1, parseInt(env.SOR_POOLS_CACHE_TTL_SECONDS, 10) || 10) * 1_000;
                const entry = { pools, bufferPools };
                chainPoolsCache.set(chain, { ...entry, expiresAt: Date.now() + ttlMs });
                return entry;
            })().finally(() => {
                if (inFlight.get(chain) === loadPromise) {
                    inFlight.delete(chain);
                }
            });
            inFlight.set(chain, loadPromise);
            pending = loadPromise;
        }
        cached = await pending;
    }

    // Filter by protocol version, optional poolIds whitelist, and hook preferences
    const [blockedTypes, blockedBuffers, safeProviders] = await Promise.all([
        prisma.prismaTokenType.findMany({
            where: { chain, type: 'BLOCKED_V3' },
            select: { tokenAddress: true },
        }),
        prisma.prismaToken.findMany({
            where: { chain, isBufferAllowed: false },
            select: { address: true },
        }),
        prisma.prismaPriceRateProviderData.findMany({
            where: { chain, reviewed: true, summary: 'safe' },
            select: { rateProviderAddress: true },
        }),
    ]);
    const blockedAddresses = new Set(blockedTypes.map((token) => token.tokenAddress.toLowerCase()));
    const blockedBufferAddresses = new Set(blockedBuffers.map((token) => token.address.toLowerCase()));
    const safeProviderAddresses = new Set(safeProviders.map((provider) => provider.rateProviderAddress.toLowerCase()));
    const pools = cached.pools
        .filter((pool) => {
            const poolId = pool.id.toLowerCase();
            if (poolIdFilter) {
                return poolIdFilter.has(poolId);
            }
            if (IGNORED_POOL_IDS.has(poolId)) {
                return false;
            }
            return chain === 'SEPOLIA' || (pool.dynamicData?.totalLiquidity ?? 0) >= MIN_AUTO_POOL_LIQUIDITY;
        })
        .filter((pool) => !pool.categories?.includes('BLACK_LISTED'))
        .filter((pool) => pool.protocolVersion === protocolVersion)
        .filter((pool) => !blockedAddresses.has(pool.address.toLowerCase()))
        .filter((pool) =>
            pool.tokens.every(
                (token) =>
                    !blockedAddresses.has(token.address.toLowerCase()) &&
                    (!token.priceRateProvider ||
                        token.priceRateProvider === zeroAddress ||
                        safeProviderAddresses.has(token.priceRateProvider.toLowerCase())),
            ),
        )
        .filter((pool) => {
            if (considerPoolsWithHooks) return true;
            return !pool.hook || Object.keys(pool.hook).length === 0;
        });

    const activeTokenAddresses = new Set(pools.flatMap((pool) => pool.tokens.map((t) => t.address.toLowerCase())));

    const bufferPools = cached.bufferPools.filter(
        (bufferPool) =>
            activeTokenAddresses.has(bufferPool.address.toLowerCase()) &&
            !blockedBufferAddresses.has(bufferPool.address.toLowerCase()) &&
            !blockedAddresses.has(bufferPool.address.toLowerCase()) &&
            !blockedAddresses.has(bufferPool.underlyingToken.address.toLowerCase()),
    );

    return { pools, bufferPools };
}

async function getPools(chain: Chain): Promise<SORDbPool[]> {
    const type = {
        in: ['WEIGHTED', 'STABLE', 'GYROE'] as PrismaPoolType[],
    };

    let pools = await prisma.prismaPool.findMany({
        where: {
            chain,
            type,
            NOT: {
                categories: {
                    has: 'BLACK_LISTED',
                },
            },
            dynamicData: {
                totalSharesNum: { gt: 0.000000000001 },
                swapEnabled: true,
                isPaused: false,
            },
        },
        include: {
            tokens: {
                orderBy: [{ index: 'asc' }],
                include: {
                    token: true,
                },
            },
            dynamicData: true,
        },
    });

    // Remove pools with unsupported hooks (invariant regardless of caller preferences)
    pools = pools.filter((pool) => {
        if (!pool.hook || Object.keys(pool.hook).length === 0) return true;
        const hook = pool.hook as HookData;
        // UNKNOWN means the address is stored, but this deployment has no math for it yet.
        return hook.type !== undefined && hook.type !== 'UNKNOWN';
    });

    return pools;
}

export async function getBufferPoolsFromDBPools(pools: SORDbPool[], chain: Chain): Promise<BufferPoolData[]> {
    const v3Pools = pools.filter((pool) => pool.protocolVersion === 3);

    const tokensWithUnderlying = v3Pools.flatMap((pool) =>
        pool.tokens.filter((token) => token.token.underlyingTokenAddress !== null).map((token) => token.address),
    );

    const erc4626Reviews = await tokenService.getErc4626Data();

    const erc4626ThatCanBeUsedForSwaps = Object.values(erc4626Reviews)
        .filter(
            (review): review is NonNullable<typeof review> =>
                review?.chain === chain &&
                review?.canUseBufferForSwaps === true &&
                tokensWithUnderlying.includes(review?.erc4626Address),
        )
        .map((review) => review);

    const wrappedTokenAddresses = erc4626ThatCanBeUsedForSwaps.map((data) => data.erc4626Address);
    const underlyingTokenAddresses = erc4626ThatCanBeUsedForSwaps.map((data) => data.assetAddress);

    const tokens = await tokenService.getTokens(chain);
    const tokensMap = Object.fromEntries(tokens.map((token) => [token.address.toLowerCase(), token]));

    logMissingTokens(tokens, underlyingTokenAddresses, chain);

    // instead of an actual buffer pool, I'd like to return an object that can be used to build a buffer pool
    const bufferPools: BufferPoolData[] = [];
    const seenAddresses = new Set<string>();
    for (const pool of v3Pools) {
        for (const poolToken of pool.tokens) {
            const normalizedTokenAddress = poolToken.address.toLowerCase();
            if (seenAddresses.has(normalizedTokenAddress)) {
                continue;
            }
            // check if token can be used for swaps through buffer pools
            if (
                poolToken.token.isBufferAllowed !== false &&
                poolToken.token.underlyingTokenAddress &&
                wrappedTokenAddresses.includes(poolToken.address)
            ) {
                // check if underlying token exists in the database
                const underlyingToken = tokensMap[poolToken.token.underlyingTokenAddress];
                if (underlyingToken) {
                    seenAddresses.add(normalizedTokenAddress);
                    bufferPools.push({
                        poolId: pool.id,
                        address: normalizedTokenAddress as Address,
                        chainId: Number(chainToChainId[chain]),
                        mainToken: {
                            address: normalizedTokenAddress as Address,
                            decimals: poolToken.token.decimals,
                            balance: parseUnits(poolToken.token.bufferBalanceWrapped, poolToken.token.decimals),
                        },
                        underlyingToken: {
                            address: underlyingToken.address.toLowerCase() as Address,
                            decimals: underlyingToken.decimals,
                            balance: parseUnits(poolToken.token.bufferBalanceUnderlying, underlyingToken.decimals),
                        },
                        poolType: 'Buffer',
                        unwrapRate: parseEther(poolToken.token.unwrapRate), // the way we store rates already takes into account main/underlying decimals differences
                        maxWithdraw: parseUnits(poolToken.token.maxWithdraw, underlyingToken.decimals),
                        maxDeposit: parseUnits(poolToken.token.maxDeposit, underlyingToken.decimals),
                        minWrapAmount: config[chain]?.vaultParams?.minWrapAmount,
                    });
                }
            }
        }
    }
    return bufferPools;
}

function logMissingTokens(underlyingTokens: PrismaToken[], underlyingTokenAddresses: string[], chain: Chain) {
    if (underlyingTokens.length !== underlyingTokenAddresses.length) {
        underlyingTokenAddresses.forEach((address) => {
            if (!underlyingTokens.find((token) => token.address === address)) {
                logger.warn('Underlying Prisma token missing for buffer pool', { chain, tokenAddress: address });
            }
        });
    }
}

/**
 * Fetches current token prices for a chain and returns a lowercase-address -> price map.
 * Uses the shared tokenService cache to avoid redundant DB hits.
 */
export async function getTokenPricesMap(chain: Chain): Promise<Map<string, number>> {
    const prices = await tokenService.getTokenPrices(chain);
    const map = new Map<string, number>();
    for (const p of prices) {
        map.set(p.tokenAddress.toLowerCase(), p.price);
    }
    return map;
}
