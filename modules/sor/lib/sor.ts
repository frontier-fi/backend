import { SwapKind, Token } from '@frontier-fi/maths';

import { Router } from './router';
import { DEFAULT_MAX_DEPTH, DEFAULT_MAX_DEPTH_FALLBACK } from './pathGraph/pathGraph';
import { checkSorAbort, SorTraversalLimitError } from '../errors';
import { PrismaPoolAndHookWithDynamic } from '../../../prisma/prisma-types';
import { computeStableAmp, StableData } from '../../pool/subgraph-pool';
import { checkInputs, isLiquidityManagement } from './utils/helpers';
import { BasePool } from './basePool';
import { SorSwapOptions } from './types';
import { PathLocal, PathWithAmount } from './path';
import { BufferPool, GyroECLPPool, StablePoolV3, WeightedPoolV3 } from './poolsV3';
import { BufferPoolData } from '../utils/data';
import { logger } from '../../common/logger';

export class SOR {
    private static readonly prismaPoolCache = new WeakMap<
        PrismaPoolAndHookWithDynamic,
        { stateKey: string; pool: BasePool }
    >();
    private static readonly bufferPoolCache = new WeakMap<BufferPoolData, { stateKey: string; pool: BufferPool }>();

    static async getPathsWithPools(
        tokenIn: Token,
        tokenOut: Token,
        swapKind: SwapKind,
        swapAmountEvm: bigint,
        prismaPools: PrismaPoolAndHookWithDynamic[],
        bufferPools: BufferPoolData[],
        protocolVersion: number,
        tokenPrices: Map<string, number>,
        swapOptions?: Omit<SorSwapOptions, 'graphTraversalConfig.poolIdsToInclude'>,
        signal?: AbortSignal,
        deadlineMs?: number,
    ): Promise<PathWithAmount[] | null> {
        const effectiveDeadlineMs = deadlineMs ?? swapOptions?.graphTraversalConfig?.deadlineMs;

        // Check if already aborted or past wall-clock deadline
        checkSorAbort(signal, effectiveDeadlineMs);

        const checkedSwapAmount = checkInputs(tokenIn, tokenOut, swapKind, swapAmountEvm);

        // get current block timestamp if not provided
        const currentTimestamp = swapOptions?.currentTimestamp ?? BigInt(Date.now()) / 1000n;

        const basePools: BasePool[] = [];

        for (const prismaPool of prismaPools) {
            // Check for abort periodically
            checkSorAbort(signal, effectiveDeadlineMs);

            if (prismaPool.protocolVersion !== 3) {
                continue;
            }
            if (!isLiquidityManagement(prismaPool.liquidityManagement)) {
                continue;
            }
            try {
                const stableAmpKey =
                    prismaPool.type === 'STABLE'
                        ? String(computeStableAmp(prismaPool.typeData as StableData, currentTimestamp))
                        : JSON.stringify(prismaPool.typeData ?? '');
                const tokenPairsKey = Array.isArray(prismaPool.dynamicData?.tokenPairsData)
                    ? (
                          prismaPool.dynamicData.tokenPairsData as Array<{
                              tokenA?: string;
                              tokenB?: string;
                              normalizedLiquidity?: string;
                          }>
                      )
                          .map((tp) => `${tp.tokenA ?? ''}:${tp.tokenB ?? ''}:${tp.normalizedLiquidity ?? ''}`)
                          .join(',')
                    : '';
                const lm = prismaPool.liquidityManagement;
                const lmKey = `${lm.disableUnbalancedLiquidity}:${lm.enableAddLiquidityCustom}:${lm.enableDonation}:${lm.enableRemoveLiquidityCustom}`;
                const hookKey = prismaPool.hook ? JSON.stringify(prismaPool.hook) : '';
                const stateKey = `${prismaPool.dynamicData?.swapFee ?? ''}:${prismaPool.dynamicData?.aggregateSwapFee ?? ''}:${prismaPool.dynamicData?.isInRecoveryMode ?? false}:${prismaPool.dynamicData?.totalShares ?? ''}:${stableAmpKey}:${tokenPairsKey}:${lmKey}:${hookKey}:${prismaPool.tokens.map((t) => `${t.balance}:${t.priceRate}:${t.weight ?? ''}`).join(',')}`;
                const cached = this.prismaPoolCache.get(prismaPool);
                if (cached && cached.stateKey === stateKey) {
                    basePools.push(cached.pool.copy());
                    continue;
                }

                let pool: BasePool | undefined;
                switch (prismaPool.type) {
                    case 'WEIGHTED':
                        pool = WeightedPoolV3.fromPrismaPool(prismaPool);
                        break;
                    case 'STABLE':
                        pool = StablePoolV3.fromPrismaPool(prismaPool, currentTimestamp);
                        break;
                    case 'GYROE':
                        pool = GyroECLPPool.fromPrismaPool(prismaPool);
                        break;
                    default:
                        break;
                }
                if (pool) {
                    this.prismaPoolCache.set(prismaPool, { stateKey, pool });
                    basePools.push(pool.copy());
                }
            } catch (e: any) {
                // Do nothing, just skip the pool
                logger.warn('Skipped malformed pool in SOR', {
                    chain: prismaPool.chain,
                    poolId: prismaPool.id,
                    err: e,
                });
            }
        }

        if (protocolVersion === 3) {
            for (const bufferPool of bufferPools) {
                checkSorAbort(signal, effectiveDeadlineMs);
                const stateKey = `${bufferPool.unwrapRate}:${bufferPool.mainToken.balance}:${bufferPool.underlyingToken.balance}:${bufferPool.maxDeposit}:${bufferPool.maxWithdraw}:${bufferPool.minWrapAmount ?? ''}`;
                const cached = this.bufferPoolCache.get(bufferPool);
                if (cached && cached.stateKey === stateKey) {
                    basePools.push(cached.pool.copy());
                    continue;
                }
                const pool = BufferPool.fromBufferPoolData(bufferPool);
                this.bufferPoolCache.set(bufferPool, { stateKey, pool });
                basePools.push(pool.copy());
            }
        }

        // Check for abort before starting router
        checkSorAbort(signal, effectiveDeadlineMs);

        const router = new Router();

        let traversalLimitError: SorTraversalLimitError | undefined;
        let traversalTruncated = false;

        let candidatePaths: PathLocal[] = [];
        try {
            candidatePaths = router.getCandidatePaths(
                tokenIn,
                tokenOut,
                basePools,
                checkedSwapAmount,
                swapKind,
                protocolVersion === 3,
                tokenPrices,
                swapOptions?.graphTraversalConfig,
                signal,
                true,
                effectiveDeadlineMs,
            );
            traversalTruncated = traversalTruncated || router.wasLastSearchTruncated;
        } catch (err) {
            if (err instanceof SorTraversalLimitError) {
                traversalLimitError = err;
                traversalTruncated = true;
            } else {
                throw err;
            }
        }

        let bestPaths: PathWithAmount[] | null = null;
        if (candidatePaths.length > 0) {
            // Check for abort before getBestPaths
            checkSorAbort(signal, effectiveDeadlineMs);

            bestPaths = router.getBestPaths(
                candidatePaths,
                swapKind,
                checkedSwapAmount,
                swapOptions?.minSplitBenefitBps,
                signal,
                effectiveDeadlineMs,
            );
            checkSorAbort(signal, effectiveDeadlineMs);
        }

        // Retry traversal with maxDepthFallback on the already-built graph if shallow paths were found by BFS
        // but all failed end-to-end quoting in getBestPaths
        const maxDepth = swapOptions?.graphTraversalConfig?.maxDepth ?? DEFAULT_MAX_DEPTH;
        const maxDepthFallback = swapOptions?.graphTraversalConfig?.maxDepthFallback ?? DEFAULT_MAX_DEPTH_FALLBACK;
        if (!bestPaths && candidatePaths.length > 0 && maxDepthFallback > maxDepth) {
            checkSorAbort(signal, effectiveDeadlineMs);
            let fallbackCandidates: PathLocal[] = [];
            try {
                fallbackCandidates = router.getCandidatePaths(
                    tokenIn,
                    tokenOut,
                    basePools,
                    checkedSwapAmount,
                    swapKind,
                    protocolVersion === 3,
                    tokenPrices,
                    {
                        ...swapOptions?.graphTraversalConfig,
                        minDepth: maxDepth + 1,
                        maxDepth: maxDepthFallback,
                        maxDepthFallback,
                    },
                    signal,
                    false,
                    effectiveDeadlineMs,
                );
                traversalTruncated = traversalTruncated || router.wasLastSearchTruncated;
            } catch (err) {
                if (err instanceof SorTraversalLimitError) {
                    traversalLimitError = traversalLimitError ?? err;
                    traversalTruncated = true;
                } else {
                    throw err;
                }
            }
            if (fallbackCandidates.length > 0) {
                checkSorAbort(signal, effectiveDeadlineMs);
                bestPaths = router.getBestPaths(
                    fallbackCandidates,
                    swapKind,
                    checkedSwapAmount,
                    swapOptions?.minSplitBenefitBps,
                    signal,
                    effectiveDeadlineMs,
                );
                checkSorAbort(signal, effectiveDeadlineMs);
            }
        }

        // If no route succeeded at the default 10% single-path threshold (e.g. a primary buffer path capped at 96%
        // needs a <10% capacity partner detour), retry with minSwapAmountRatio: 0 so small partner paths are included.
        if (!bestPaths && swapOptions?.graphTraversalConfig?.minSwapAmountRatio === undefined) {
            checkSorAbort(signal, effectiveDeadlineMs);
            let lowRatioCandidates: PathLocal[] = [];
            try {
                lowRatioCandidates = router.getCandidatePaths(
                    tokenIn,
                    tokenOut,
                    basePools,
                    checkedSwapAmount,
                    swapKind,
                    protocolVersion === 3,
                    tokenPrices,
                    {
                        ...swapOptions?.graphTraversalConfig,
                        maxDepth: maxDepthFallback,
                        maxDepthFallback,
                        minSwapAmountRatio: 0,
                    },
                    signal,
                    true,
                    effectiveDeadlineMs,
                );
                traversalTruncated = traversalTruncated || router.wasLastSearchTruncated;
            } catch (err) {
                if (err instanceof SorTraversalLimitError) {
                    traversalLimitError = traversalLimitError ?? err;
                    traversalTruncated = true;
                } else {
                    throw err;
                }
            }
            if (lowRatioCandidates.length > 0) {
                checkSorAbort(signal, effectiveDeadlineMs);
                bestPaths = router.getBestPaths(
                    lowRatioCandidates,
                    swapKind,
                    checkedSwapAmount,
                    swapOptions?.minSplitBenefitBps,
                    signal,
                    effectiveDeadlineMs,
                );
                checkSorAbort(signal, effectiveDeadlineMs);
            }
        }

        checkSorAbort(signal, effectiveDeadlineMs);

        if (!bestPaths) {
            if (traversalLimitError || traversalTruncated) {
                throw traversalLimitError ?? new SorTraversalLimitError();
            }
            return null;
        }

        return bestPaths;
    }
}
