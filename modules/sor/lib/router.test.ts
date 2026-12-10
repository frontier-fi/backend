import { Chain } from '@prisma/client';
import { SwapKind, Token, TokenAmount } from '@frontier-fi/maths';
import { parseEther } from 'viem';
import { afterEach, vi } from 'vitest';

import { Router } from './router';
import { SOR } from './sor';
import { SorAbortError, SorTraversalLimitError } from '../errors';
import { PathGraph } from './pathGraph/pathGraph';
import { BasePool } from './basePool';
import { PathLocal, PathWithAmount } from './path';
import { BufferPool } from './poolsV3/buffer/bufferPool';
import { WeightedPoolV3 } from './poolsV3/weighted/weightedPool';
import { StablePoolV3 } from './poolsV3/stable/stablePool';
import { BasePoolToken } from './utils/basePoolToken';
import { getInputAmount, getOutputAmount } from './utils/helpers';
import {
    poolTokenFactory,
    prismaPoolDynamicDataFactory,
    prismaPoolFactory,
    prismaPoolTokenFactory,
} from '../../../test/factories';

/**
 * Regression scenario: a boosted pool swap that requires wrapping more underlying than the
 * lending protocol accepts (erc4626 maxDeposit almost exhausted, e.g. an Aave market at its
 * supply cap). The SOR used to quote these paths anyway and the swap reverted onchain with
 * an opaque EstimateGasExecutionError.
 */
describe('Router buffer capacity limits', () => {
    const chainId = 1;
    const underlying = new Token(chainId, '0x000000000000000000000000000000000000aaa1', 6);
    const wrapped = new Token(chainId, '0x000000000000000000000000000000000000bbb1', 6);

    // buffer holds 100/100, lending protocol has room for 696.89 more underlying
    const bufferBalance = 100_000000n;
    const maxDeposit = 696_890000n;
    const maxWithdraw = 1_000_000_000000n;

    function createBufferPool(): BufferPool {
        return new BufferPool(
            '0x000000000000000000000000000000000000bbb1',
            '0x000000000000000000000000000000000000bbb1',
            chainId,
            parseEther('1'), // 1:1 unwrap rate
            new BasePoolToken(wrapped, bufferBalance, 0),
            new BasePoolToken(underlying, bufferBalance, 1),
            maxDeposit,
            maxWithdraw,
        );
    }

    function createWrapPath(): PathLocal {
        return new PathLocal([underlying, wrapped], [createBufferPool()], [true]);
    }

    describe('PathWithAmount.swapStepsExceedingBufferCapacity', () => {
        it('flags a wrap that exceeds the lending protocol deposit capacity', () => {
            const path = createWrapPath();
            const swapAmount = TokenAmount.fromRawAmount(underlying, 699_729300n);

            const pathWithAmount = new PathWithAmount(path.tokens, path.pools, path.isBuffer, swapAmount);

            expect(pathWithAmount.swapStepsExceedingBufferCapacity).toBe(1);
        });

        it('does not flag a wrap within the deposit capacity', () => {
            const path = createWrapPath();
            const swapAmount = TokenAmount.fromRawAmount(underlying, 690_000000n);

            const pathWithAmount = new PathWithAmount(path.tokens, path.pools, path.isBuffer, swapAmount);

            expect(pathWithAmount.swapStepsExceedingBufferCapacity).toBe(0);
        });
    });

    describe('Router.getBestPaths', () => {
        it('returns no paths when the only path exceeds buffer capacity', () => {
            const router = new Router();
            const swapAmount = TokenAmount.fromRawAmount(underlying, 699_729300n);

            const bestPaths = router.getBestPaths([createWrapPath()], SwapKind.GivenIn, swapAmount);

            expect(bestPaths).toBeNull();
        });

        it('returns a quote when the swap is within buffer capacity', () => {
            const router = new Router();
            const swapAmount = TokenAmount.fromRawAmount(underlying, 690_000000n);

            const bestPaths = router.getBestPaths([createWrapPath()], SwapKind.GivenIn, swapAmount);

            expect(bestPaths).not.toBeNull();
            expect(bestPaths![0].outputAmount.amount).toBe(690_000000n);
        });

        it('returns no paths when a givenOut swap exceeds buffer capacity', () => {
            const router = new Router();
            // givenOut wrap limit = buffer wrapped balance + maxDeposit room = 100 + 696.89
            const swapAmount = TokenAmount.fromRawAmount(wrapped, 800_000000n);

            const bestPaths = router.getBestPaths([createWrapPath()], SwapKind.GivenOut, swapAmount);

            expect(bestPaths).toBeNull();
        });

        it('rejects a multi-hop path when an intermediate hop returns 0n', () => {
            const tokenC = new Token(chainId, '0x000000000000000000000000000000000000ccc1', 6);
            const zeroPool = {
                id: '0x000000000000000000000000000000000000ddd1',
                address: '0x000000000000000000000000000000000000ddd1',
                poolType: 'Weighted',
                swapGivenIn: () => TokenAmount.fromRawAmount(tokenC, 0n),
                swapGivenOut: () => TokenAmount.fromRawAmount(wrapped, 0n),
            } as any;

            const multiHopPath = new PathLocal(
                [underlying, wrapped, tokenC],
                [createBufferPool(), zeroPool],
                [true, false],
            );

            expect(() => {
                new PathWithAmount(
                    multiHopPath.tokens,
                    multiHopPath.pools,
                    multiHopPath.isBuffer,
                    TokenAmount.fromRawAmount(underlying, 10_000000n),
                );
            }).toThrow(/Zero output amount/);

            expect(() => {
                new PathWithAmount(
                    multiHopPath.tokens,
                    multiHopPath.pools,
                    multiHopPath.isBuffer,
                    TokenAmount.fromRawAmount(tokenC, 10_000000n),
                );
            }).toThrow(/Zero input amount/);
        });
    });
});

describe('Router split-routing & conservation invariants', () => {
    const chainId = 11155111;
    const tokenA = new Token(chainId, '0x00000000000000000000000000000000000000a1', 18, 'TKA');
    const tokenB = new Token(chainId, '0x00000000000000000000000000000000000000b1', 18, 'TKB');
    const tokenC = new Token(chainId, '0x00000000000000000000000000000000000000c1', 18, 'TKC');

    function createWeightedPairPool(
        address: `0x${string}`,
        t0: Token,
        t1: Token,
        balance0 = '10000',
        balance1 = '10000',
        swapFee = '0.003',
        normalizedLiquidity = '5000000000000000000000',
    ): WeightedPoolV3 {
        const pt0 = prismaPoolTokenFactory.build({
            address: t0.address,
            index: 0,
            balance: balance0,
            weight: '0.5',
            priceRate: '1',
            token: poolTokenFactory.build({ address: t0.address, decimals: t0.decimals }),
        });
        const pt1 = prismaPoolTokenFactory.build({
            address: t1.address,
            index: 1,
            balance: balance1,
            weight: '0.5',
            priceRate: '1',
            token: poolTokenFactory.build({ address: t1.address, decimals: t1.decimals }),
        });

        return WeightedPoolV3.fromPrismaPool(
            prismaPoolFactory.build({
                id: address,
                address,
                chain: Chain.SEPOLIA,
                type: 'WEIGHTED',
                protocolVersion: 3,
                tokens: [pt0, pt1],
                dynamicData: prismaPoolDynamicDataFactory.build({
                    swapFee,
                    aggregateSwapFee: '0',
                    totalShares: '10000',
                    tokenPairsData: [
                        {
                            tokenA: t0.address,
                            tokenB: t1.address,
                            normalizedLiquidity,
                            spotPrice: '1',
                        },
                    ],
                }),
                liquidityManagement: {
                    disableUnbalancedLiquidity: true,
                    enableAddLiquidityCustom: false,
                    enableDonation: false,
                    enableRemoveLiquidityCustom: false,
                },
            }),
        );
    }

    it('conserves exact input amount (zero wei lost) across odd and even swapAmounts when 50/50 split is chosen (GivenIn)', () => {
        const router = new Router();
        const pool1 = createWeightedPairPool('0x0000000000000000000000000000000000001001', tokenA, tokenB);
        const pool2 = createWeightedPairPool('0x0000000000000000000000000000000000001002', tokenA, tokenB);

        const candidatePaths = [
            new PathLocal([tokenA, tokenB], [pool1], [false]),
            new PathLocal([tokenA, tokenB], [pool2], [false]),
        ];

        // Test both even and odd wei amounts that trigger a 50/50 split across two identical pools
        const amountsToTest = [
            100_000000000000000000n, // even
            100_000000000000000001n, // odd (+1 wei)
            500_123456789012345679n, // odd
            999_999999999999999999n, // odd
        ];

        for (const rawAmount of amountsToTest) {
            const swapAmount = TokenAmount.fromRawAmount(tokenA, rawAmount);
            const bestPaths = router.getBestPaths(candidatePaths, SwapKind.GivenIn, swapAmount);

            expect(bestPaths).not.toBeNull();
            expect(bestPaths!.length).toBe(2);

            const totalQuotedInput = getInputAmount(bestPaths!).amount;
            expect(totalQuotedInput).toBe(rawAmount);
        }
    });

    it('conserves exact output amount (zero wei lost) across odd and even swapAmounts when 50/50 split is chosen (GivenOut)', () => {
        const router = new Router();
        const pool1 = createWeightedPairPool('0x0000000000000000000000000000000000001001', tokenA, tokenB);
        const pool2 = createWeightedPairPool('0x0000000000000000000000000000000000001002', tokenA, tokenB);

        const candidatePaths = [
            new PathLocal([tokenA, tokenB], [pool1], [false]),
            new PathLocal([tokenA, tokenB], [pool2], [false]),
        ];

        const oddOutputAmount = 100_000000000000000001n;
        const swapAmount = TokenAmount.fromRawAmount(tokenB, oddOutputAmount);
        const bestPaths = router.getBestPaths(candidatePaths, SwapKind.GivenOut, swapAmount);

        expect(bestPaths).not.toBeNull();
        expect(bestPaths!.length).toBe(2);

        const totalQuotedOutput = getOutputAmount(bestPaths!).amount;
        expect(totalQuotedOutput).toBe(oddOutputAmount);
    });

    it('does not drop a valid 100% single-path swap when the 25% checkpoint rounds down to 0 output (Bug: 25%-first cascading pruning)', () => {
        const router = new Router();
        const tokenIn18 = new Token(chainId, '0x0000000000000000000000000000000000000018', 18, 'WETH');
        const tokenOut6 = new Token(chainId, '0x0000000000000000000000000000000000000006', 6, 'USDC');

        const pool = createWeightedPairPool(
            '0x0000000000000000000000000000000000001009',
            tokenIn18,
            tokenOut6,
            '100000',
            '100000',
        );
        const path = new PathLocal([tokenIn18, tokenOut6], [pool], [false]);

        // 3e12 wei of 18-decimal tokenIn (~0.000003 tokenIn):
        // - At 100% (3e12 wei), output in 6-decimal tokenOut is 2n (> 0n), so a direct 100% swap is valid!
        // - At 25% (7.5e11 wei), output in 6-decimal tokenOut rounds down to 0n.
        const smallSwapAmount = TokenAmount.fromRawAmount(tokenIn18, 3_000_000_000_000n);
        const direct100Quote = new PathWithAmount(path.tokens, path.pools, path.isBuffer, smallSwapAmount);
        expect(direct100Quote.outputAmount.amount).toBeGreaterThan(0n);

        // Router.getBestPaths must still return the valid 100% path rather than returning null
        const bestPaths = router.getBestPaths([path], SwapKind.GivenIn, smallSwapAmount);
        expect(bestPaths).not.toBeNull();
        expect(getOutputAmount(bestPaths!).amount).toBe(direct100Quote.outputAmount.amount);
    });

    it('does not return a split path where the rounding remainder pushes pathDown over buffer capacity (Bug: splitPaths remainder overflow)', () => {
        const router = new Router();
        const underlying = new Token(chainId, '0x000000000000000000000000000000000000aaa1', 6, 'USDC');
        const wrapped1 = new Token(chainId, '0x000000000000000000000000000000000000bbb1', 6, 'stataUSDC1');
        const wrapped2 = new Token(chainId, '0x000000000000000000000000000000000000bbb2', 6, 'stataUSDC2');

        // Buffer 1 and Buffer 2 each have a wrap limit of exactly 50_000000n (50 USDC):
        // balance = 50 USDC each, maxDeposit = 50 USDC -> wrapRequiredToRebalance = 0 -> wrapLimit = 50_000000n
        const buf1 = new BufferPool(
            wrapped1.address,
            wrapped1.address,
            chainId,
            parseEther('1'),
            new BasePoolToken(wrapped1, 50_000000n, 0),
            new BasePoolToken(underlying, 50_000000n, 1),
            50_000000n,
            1_000_000_000000n,
        );
        const buf2 = new BufferPool(
            wrapped2.address,
            wrapped2.address,
            chainId,
            parseEther('1'),
            new BasePoolToken(wrapped2, 50_000000n, 0),
            new BasePoolToken(underlying, 50_000000n, 1),
            50_000000n,
            1_000_000_000000n,
        );

        const pool1 = createWeightedPairPool(
            '0x0000000000000000000000000000000000004001',
            wrapped1,
            tokenC,
            '100000',
            '100000',
        );
        const pool2 = createWeightedPairPool(
            '0x0000000000000000000000000000000000004002',
            wrapped2,
            tokenC,
            '100000',
            '100000',
        );

        const path1 = new PathLocal([underlying, wrapped1, tokenC], [buf1, pool1], [true, false]);
        const path2 = new PathLocal([underlying, wrapped2, tokenC], [buf2, pool2], [true, false]);

        // Odd swapAmount = 100_000001n:
        // - 50% checkpoint (mulDownFixed(0.5)) is 50_000000n, which is <= buf2's 50_000000n limit.
        // - In splitPaths, swapAmountUp = 50_000000n, and swapAmountDown = 100_000001n - 50_000000n = 50_000001n,
        //   which EXCEEDS buf2's 50_000000n limit (swapStepsExceedingBufferCapacity === 1)!
        const oddSwapAmount = TokenAmount.fromRawAmount(underlying, 100_000001n);
        const bestPaths = router.getBestPaths([path1, path2], SwapKind.GivenIn, oddSwapAmount);

        // Any returned path must NEVER have swapStepsExceedingBufferCapacity > 0
        if (bestPaths !== null) {
            for (const path of bestPaths) {
                expect(path.swapStepsExceedingBufferCapacity).toBe(0);
            }
        }
    });

    it('updates totalSupply/totalShares when mutating balances on BPT add/remove liquidity hops (Bug: BasePoolV3 BPT mutation)', () => {
        const pool = WeightedPoolV3.fromPrismaPool(
            prismaPoolFactory.build({
                id: '0x0000000000000000000000000000000000005001',
                address: '0x0000000000000000000000000000000000005001',
                chain: Chain.SEPOLIA,
                type: 'WEIGHTED',
                protocolVersion: 3,
                tokens: [
                    prismaPoolTokenFactory.build({
                        address: tokenA.address,
                        index: 0,
                        balance: '10000',
                        weight: '0.5',
                        priceRate: '1',
                        token: poolTokenFactory.build({ address: tokenA.address, decimals: 18 }),
                    }),
                    prismaPoolTokenFactory.build({
                        address: tokenB.address,
                        index: 1,
                        balance: '10000',
                        weight: '0.5',
                        priceRate: '1',
                        token: poolTokenFactory.build({ address: tokenB.address, decimals: 18 }),
                    }),
                ],
                dynamicData: prismaPoolDynamicDataFactory.build({
                    swapFee: '0.003',
                    aggregateSwapFee: '0',
                    totalShares: '10000',
                }),
                liquidityManagement: {
                    disableUnbalancedLiquidity: false,
                    enableAddLiquidityCustom: false,
                    enableDonation: false,
                    enableRemoveLiquidityCustom: false,
                },
            }),
        );

        const bpt = new Token(chainId, pool.id, 18, 'BPT');
        const initialSupply = pool.getPoolState().totalSupply;

        // Add liquidity (tokenA -> BPT) with mutateBalances = true: BPT totalSupply must increase by minted BPT
        const mintedBpt = pool.swapGivenIn(tokenA, bpt, TokenAmount.fromRawAmount(tokenA, parseEther('1000')), true);
        expect(mintedBpt.amount).toBeGreaterThan(0n);
        expect(pool.getPoolState().totalSupply).toBe(initialSupply + mintedBpt.amount);
    });

    it('never selects overlapping pools in a 50/50 split (quoted output must match sequential stateful execution)', () => {
        const router = new Router();
        // Two parallel pools for hop 1 (A -> B), but ONE shared pool for hop 2 (B -> C)
        const poolAB1 = createWeightedPairPool('0x0000000000000000000000000000000000002001', tokenA, tokenB);
        const poolAB2 = createWeightedPairPool('0x0000000000000000000000000000000000002002', tokenA, tokenB);
        const poolBCShared = createWeightedPairPool('0x0000000000000000000000000000000000002003', tokenB, tokenC);

        const candidatePaths = [
            new PathLocal([tokenA, tokenB, tokenC], [poolAB1, poolBCShared], [false, false]),
            new PathLocal([tokenA, tokenB, tokenC], [poolAB2, poolBCShared], [false, false]),
        ];

        const swapAmount = TokenAmount.fromRawAmount(tokenA, parseEther('1000'));
        const bestPaths = router.getBestPaths(candidatePaths, SwapKind.GivenIn, swapAmount);

        expect(bestPaths).not.toBeNull();

        // 1. Disjoint-pool invariant: no pool ID may appear in more than one split path
        const seenPools = new Set<string>();
        for (const path of bestPaths!) {
            for (const pool of path.pools) {
                expect(seenPools.has(pool.id)).toBe(false);
                seenPools.add(pool.id);
            }
        }

        // 2. Sequential execution invariant: executing the returned paths sequentially against
        // a shared stateful pool map (mutating balances after each path) must yield the exact
        // same total output as getOutputAmount(bestPaths).
        const livePools = new Map([
            [poolAB1.id, poolAB1.copy()],
            [poolAB2.id, poolAB2.copy()],
            [poolBCShared.id, poolBCShared.copy()],
        ]);

        let actualSequentialOutput = 0n;
        for (const path of bestPaths!) {
            const statefulPathPools = path.pools.map((p) => livePools.get(p.id)!);
            const executedPath = new PathWithAmount(
                path.tokens,
                statefulPathPools,
                path.isBuffer,
                path.inputAmount,
                true, // mutateBalances = true as the Vault does during a BatchRouter transaction
            );
            actualSequentialOutput += executedPath.outputAmount.amount;
        }

        expect(getOutputAmount(bestPaths!).amount).toBe(actualSequentialOutput);
    });

    it('splits a trade across two Boosted pools that share ERC-4626 BufferPools when buffer capacity is sufficient', () => {
        const router = new Router();
        const wTokenA = new Token(chainId, '0x0000000000000000000000000000000000000a01', 18, 'wTokenA');
        const wTokenC = new Token(chainId, '0x0000000000000000000000000000000000000c01', 18, 'wTokenC');

        const sharedBufferIn = new BufferPool(
            '0x000000000000000000000000000000000000b010',
            '0x000000000000000000000000000000000000b010',
            chainId,
            parseEther('1'),
            new BasePoolToken(wTokenA, 0n, 0),
            new BasePoolToken(tokenA, 0n, 1),
            parseEther('1000000'), // ample wrap capacity
            parseEther('1000000'),
        );

        const sharedBufferOut = new BufferPool(
            '0x000000000000000000000000000000000000b020',
            '0x000000000000000000000000000000000000b020',
            chainId,
            parseEther('1'),
            new BasePoolToken(wTokenC, 0n, 0),
            new BasePoolToken(tokenC, 0n, 1),
            parseEther('1000000'),
            parseEther('1000000'), // ample unwrap capacity
        );

        const boostedPool1 = createWeightedPairPool(
            '0x0000000000000000000000000000000000002011',
            wTokenA,
            wTokenC,
            '10000',
            '10000',
        );
        const boostedPool2 = createWeightedPairPool(
            '0x0000000000000000000000000000000000002012',
            wTokenA,
            wTokenC,
            '10000',
            '10000',
        );

        const boostedPath1 = new PathLocal(
            [tokenA, wTokenA, wTokenC, tokenC],
            [sharedBufferIn, boostedPool1, sharedBufferOut],
            [true, false, true],
        );
        const boostedPath2 = new PathLocal(
            [tokenA, wTokenA, wTokenC, tokenC],
            [sharedBufferIn, boostedPool2, sharedBufferOut],
            [true, false, true],
        );

        const swapAmount = TokenAmount.fromRawAmount(tokenA, parseEther('1000'));
        const singlePoolOutput = new PathWithAmount(
            boostedPath1.tokens,
            boostedPath1.pools,
            boostedPath1.isBuffer,
            swapAmount,
        ).outputAmount.amount;

        const bestPaths = router.getBestPaths([boostedPath1, boostedPath2], SwapKind.GivenIn, swapAmount);

        expect(bestPaths).not.toBeNull();
        // Should split 50/50 across the two independent Boosted pools despite sharing the linear BufferPools
        expect(bestPaths!).toHaveLength(2);
        expect(getOutputAmount(bestPaths!).amount).toBeGreaterThan(singlePoolOutput);
    });

    it('mutates BufferPool remaining capacity when mutateBalances=true and rejects split paths whose combined wrap exceeds shared buffer capacity', () => {
        const router = new Router();
        const wTokenA = new Token(chainId, '0x0000000000000000000000000000000000000a02', 18, 'wTokenA');
        const wTokenC = new Token(chainId, '0x0000000000000000000000000000000000000c02', 18, 'wTokenC');

        // Shared buffer only allows wrapping up to 1500 tokenA in total (0 internal buffer balance + 1500 maxDeposit)
        const constrainedSharedBufferIn = new BufferPool(
            '0x000000000000000000000000000000000000b030',
            '0x000000000000000000000000000000000000b030',
            chainId,
            parseEther('1'),
            new BasePoolToken(wTokenA, 0n, 0),
            new BasePoolToken(tokenA, 0n, 1),
            parseEther('1500'),
            parseEther('1500'),
        );

        // 1. Direct unit check: mutating a copy of BufferPool with a 1000 tokenA wrap must reduce remaining wrap limit to 500
        const bufferCopy: BasePool = constrainedSharedBufferIn.copy();
        expect(bufferCopy.getLimitAmountSwap(tokenA, wTokenA, SwapKind.GivenIn)).toBe(parseEther('1500'));
        bufferCopy.swapGivenIn(tokenA, wTokenA, TokenAmount.fromRawAmount(tokenA, parseEther('1000')), true);
        expect(bufferCopy.getLimitAmountSwap(tokenA, wTokenA, SwapKind.GivenIn)).toBe(parseEther('500'));

        // 2. End-to-end Router check: for a 2000 tokenA swap, each 50% leg (1000 tokenA) fits in 1500 individually,
        // but together (1000 + 1000 = 2000 > 1500) they exceed the shared buffer's capacity and must not be paired.
        const sharedBufferOut = new BufferPool(
            '0x000000000000000000000000000000000000b040',
            '0x000000000000000000000000000000000000b040',
            chainId,
            parseEther('1'),
            new BasePoolToken(wTokenC, 0n, 0),
            new BasePoolToken(tokenC, 0n, 1),
            parseEther('1000000'),
            parseEther('1000000'),
        );

        const boostedPool1 = createWeightedPairPool(
            '0x0000000000000000000000000000000000002021',
            wTokenA,
            wTokenC,
            '50000',
            '50000',
        );
        const boostedPool2 = createWeightedPairPool(
            '0x0000000000000000000000000000000000002022',
            wTokenA,
            wTokenC,
            '50000',
            '50000',
        );

        const boostedPath1 = new PathLocal(
            [tokenA, wTokenA, wTokenC, tokenC],
            [constrainedSharedBufferIn, boostedPool1, sharedBufferOut],
            [true, false, true],
        );
        const boostedPath2 = new PathLocal(
            [tokenA, wTokenA, wTokenC, tokenC],
            [constrainedSharedBufferIn, boostedPool2, sharedBufferOut],
            [true, false, true],
        );

        // Total swap = 2000 tokenA -> 100% (2000) exceeds 1500, 75% (1500) + 25% (500) = 2000 exceeds 1500,
        // and 50% (1000) + 50% (1000) = 2000 exceeds 1500. No valid route can use only constrainedSharedBufferIn.
        const swapAmount = TokenAmount.fromRawAmount(tokenA, parseEther('2000'));
        const bestPaths = router.getBestPaths([boostedPath1, boostedPath2], SwapKind.GivenIn, swapAmount);

        expect(bestPaths).toBeNull();
    });

    it('continues searching for a valid 50/50 split partner when the first candidate pair exceeds shared buffer capacity', () => {
        const router = new Router();
        const wTokenA = new Token(chainId, '0x0000000000000000000000000000000000000a03', 18, 'wTokenA');
        const wTokenC = new Token(chainId, '0x0000000000000000000000000000000000000c03', 18, 'wTokenC');

        // Shared buffer has capacity 1500: enough for ONE 50% leg (1000), but NOT two 50% legs (1000 + 1000 = 2000 > 1500)
        const constrainedSharedBufferIn = new BufferPool(
            '0x000000000000000000000000000000000000b050',
            '0x000000000000000000000000000000000000b050',
            chainId,
            parseEther('1'),
            new BasePoolToken(wTokenA, 0n, 0),
            new BasePoolToken(tokenA, 0n, 1),
            parseEther('1500'),
            parseEther('1500'),
        );
        const sharedBufferOut = new BufferPool(
            '0x000000000000000000000000000000000000b060',
            '0x000000000000000000000000000000000000b060',
            chainId,
            parseEther('1'),
            new BasePoolToken(wTokenC, 0n, 0),
            new BasePoolToken(tokenC, 0n, 1),
            parseEther('1000000'),
            parseEther('1000000'),
        );

        // Boosted pools 1 & 2 are the most liquid (so they rank #1 and #2 at 50%), but both share constrainedSharedBufferIn
        const boostedPool1 = createWeightedPairPool(
            '0x0000000000000000000000000000000000002031',
            wTokenA,
            wTokenC,
            '50000',
            '50000',
        );
        const boostedPool2 = createWeightedPairPool(
            '0x0000000000000000000000000000000000002032',
            wTokenA,
            wTokenC,
            '45000',
            '45000',
        );
        // Pool 3 is a direct non-buffer pool (tokenA -> tokenC) ranked #3 at 50%
        const directPool3 = createWeightedPairPool(
            '0x0000000000000000000000000000000000002033',
            tokenA,
            tokenC,
            '20000',
            '20000',
        );

        const boostedPath1 = new PathLocal(
            [tokenA, wTokenA, wTokenC, tokenC],
            [constrainedSharedBufferIn, boostedPool1, sharedBufferOut],
            [true, false, true],
        );
        const boostedPath2 = new PathLocal(
            [tokenA, wTokenA, wTokenC, tokenC],
            [constrainedSharedBufferIn, boostedPool2, sharedBufferOut],
            [true, false, true],
        );
        const directPath3 = new PathLocal([tokenA, tokenC], [directPool3], [false]);

        const swapAmount = TokenAmount.fromRawAmount(tokenA, parseEther('2000'));
        const singleDirectOutput = new PathWithAmount(
            directPath3.tokens,
            directPath3.pools,
            directPath3.isBuffer,
            swapAmount,
        ).outputAmount.amount;

        // Pairing boostedPath1 (#1) + boostedPath2 (#2) fails because 1000 + 1000 = 2000 > 1500 on constrainedSharedBufferIn.
        // Router must fall back to pairing boostedPath1 (#1, 1000 <= 1500) + directPath3 (#3, 1000), which beats 100% on directPath3!
        const bestPaths = router.getBestPaths([boostedPath1, boostedPath2, directPath3], SwapKind.GivenIn, swapAmount);

        expect(bestPaths).not.toBeNull();
        expect(bestPaths!).toHaveLength(2);
        expect(getOutputAmount(bestPaths!).amount).toBeGreaterThan(singleDirectOutput);
        for (const path of bestPaths!) {
            expect(path.swapStepsExceedingBufferCapacity).toBe(0);
        }
    });

    it('refines split ratios locally (e.g. 40/60) to beat coarse 25/75 and 50/50 splits on asymmetric pools', () => {
        const router = new Router();
        // Pool 1 has 40,000 liquidity and Pool 2 has 60,000 liquidity -> exact optimal split is 40% / 60%
        const pool40 = createWeightedPairPool(
            '0x0000000000000000000000000000000000002041',
            tokenA,
            tokenB,
            '40000',
            '40000',
        );
        const pool60 = createWeightedPairPool(
            '0x0000000000000000000000000000000000002042',
            tokenA,
            tokenB,
            '60000',
            '60000',
        );

        const path40 = new PathLocal([tokenA, tokenB], [pool40], [false]);
        const path60 = new PathLocal([tokenA, tokenB], [pool60], [false]);
        const swapAmount = TokenAmount.fromRawAmount(tokenA, parseEther('5000'));

        // Compute coarse 50/50 and 25/75 outputs for comparison
        const out50 =
            new PathWithAmount(
                path40.tokens,
                [pool40.copy()],
                [false],
                TokenAmount.fromRawAmount(tokenA, parseEther('2500')),
            ).outputAmount.amount +
            new PathWithAmount(
                path60.tokens,
                [pool60.copy()],
                [false],
                TokenAmount.fromRawAmount(tokenA, parseEther('2500')),
            ).outputAmount.amount;
        const out25_75 =
            new PathWithAmount(
                path40.tokens,
                [pool40.copy()],
                [false],
                TokenAmount.fromRawAmount(tokenA, parseEther('1250')),
            ).outputAmount.amount +
            new PathWithAmount(
                path60.tokens,
                [pool60.copy()],
                [false],
                TokenAmount.fromRawAmount(tokenA, parseEther('3750')),
            ).outputAmount.amount;

        const bestPaths = router.getBestPaths([path40, path60], SwapKind.GivenIn, swapAmount);
        expect(bestPaths).not.toBeNull();
        expect(bestPaths!).toHaveLength(2);

        const refinedOut = getOutputAmount(bestPaths!).amount;
        expect(refinedOut).toBeGreaterThan(out50);
        expect(refinedOut).toBeGreaterThan(out25_75);
    });

    it('clamps a buffer-constrained Boosted path to its exact buffer limit when it fails even the 25% grid checkpoint', () => {
        const router = new Router();
        const wTokenA = new Token(chainId, '0x0000000000000000000000000000000000000a04', 18, 'wTokenA');

        // Buffer only has capacity for 200 tokenA (20% of a 1000 tokenA swap -> fails at 25%, 50%, 75%, and 100% checkpoints!)
        const tightBufferIn = new BufferPool(
            '0x000000000000000000000000000000000000b070',
            '0x000000000000000000000000000000000000b070',
            chainId,
            parseEther('1'),
            new BasePoolToken(wTokenA, 0n, 0),
            new BasePoolToken(tokenA, 0n, 1),
            parseEther('200'),
            parseEther('200'),
        );

        // Deep Boosted pool with low fee (0.01%) vs shallower direct pool with higher fee (0.3%)
        const deepBoostedPool = createWeightedPairPool(
            '0x0000000000000000000000000000000000002051',
            wTokenA,
            tokenC,
            '100000',
            '100000',
            '0.0001',
        );
        const directPool = createWeightedPairPool(
            '0x0000000000000000000000000000000000002052',
            tokenA,
            tokenC,
            '10000',
            '10000',
            '0.003',
        );

        const boostedPath = new PathLocal([tokenA, wTokenA, tokenC], [tightBufferIn, deepBoostedPool], [true, false]);
        const directPath = new PathLocal([tokenA, tokenC], [directPool], [false]);

        const swapAmount = TokenAmount.fromRawAmount(tokenA, parseEther('1000'));
        const singleDirectOut = new PathWithAmount(directPath.tokens, directPath.pools, directPath.isBuffer, swapAmount)
            .outputAmount.amount;

        const bestPaths = router.getBestPaths([boostedPath, directPath], SwapKind.GivenIn, swapAmount);
        expect(bestPaths).not.toBeNull();
        expect(bestPaths!).toHaveLength(2);
        // First leg is clamped to the exact 200 tokenA buffer cap, second leg routes the remaining 800 tokenA
        expect(bestPaths![0].inputAmount.amount).toBe(parseEther('200'));
        expect(bestPaths![1].inputAmount.amount).toBe(parseEther('800'));
        expect(getOutputAmount(bestPaths!).amount).toBeGreaterThan(singleDirectOut);
        for (const path of bestPaths!) {
            expect(path.swapStepsExceedingBufferCapacity).toBe(0);
        }
    });

    it('avoids unnecessary 2-path splits when splitting yields zero improvement or falls below minSplitBenefitBps', () => {
        const router = new Router();
        const wTokenA = new Token(chainId, '0x0000000000000000000000000000000000000a05', 18, 'wTokenA');

        // 1. Two linear 1:1 BufferPools have zero price impact -> splitting 50/50 produces 0 gain over a single path
        const linearBuf1 = new BufferPool(
            '0x000000000000000000000000000000000000b081',
            '0x000000000000000000000000000000000000b081',
            chainId,
            parseEther('1'),
            new BasePoolToken(wTokenA, parseEther('10000'), 0),
            new BasePoolToken(tokenA, parseEther('10000'), 1),
            parseEther('10000'),
            parseEther('10000'),
        );
        const linearBuf2 = new BufferPool(
            '0x000000000000000000000000000000000000b082',
            '0x000000000000000000000000000000000000b082',
            chainId,
            parseEther('1'),
            new BasePoolToken(wTokenA, parseEther('10000'), 0),
            new BasePoolToken(tokenA, parseEther('10000'), 1),
            parseEther('10000'),
            parseEther('10000'),
        );

        const bufPath1 = new PathLocal([tokenA, wTokenA], [linearBuf1], [true]);
        const bufPath2 = new PathLocal([tokenA, wTokenA], [linearBuf2], [true]);
        const swapAmount = TokenAmount.fromRawAmount(tokenA, parseEther('100'));

        const linearBest = router.getBestPaths([bufPath1, bufPath2], SwapKind.GivenIn, swapAmount);
        expect(linearBest).not.toBeNull();
        expect(linearBest!).toHaveLength(1);

        // 2. Two Weighted pools where 50/50 split improves output by ~49 bps:
        //    - With default minSplitBenefitBps = 0n, it splits into 2 paths.
        //    - With minSplitBenefitBps = 100n (100 bps hurdle), it prefers the single 100% path.
        const pool1 = createWeightedPairPool('0x0000000000000000000000000000000000002061', tokenA, tokenB);
        const pool2 = createWeightedPairPool('0x0000000000000000000000000000000000002062', tokenA, tokenB);
        const wPath1 = new PathLocal([tokenA, tokenB], [pool1], [false]);
        const wPath2 = new PathLocal([tokenA, tokenB], [pool2], [false]);

        const splitWithHurdle = router.getBestPaths([wPath1, wPath2], SwapKind.GivenIn, swapAmount, 100n);
        expect(splitWithHurdle).not.toBeNull();
        expect(splitWithHurdle!).toHaveLength(1);
    });

    it('caches BasePool prototypes in SOR.getPathsWithPools across repeated calls while isolating balance mutations and invalidating on state change', async () => {
        const prismaPool = prismaPoolFactory.build({
            id: '0x0000000000000000000000000000000000002071',
            address: '0x0000000000000000000000000000000000002071',
            chain: Chain.SEPOLIA,
            type: 'WEIGHTED',
            protocolVersion: 3,
            tokens: [
                prismaPoolTokenFactory.build({
                    address: tokenA.address,
                    index: 0,
                    balance: '10000',
                    weight: '0.5',
                    priceRate: '1',
                    token: poolTokenFactory.build({ address: tokenA.address, decimals: 18 }),
                }),
                prismaPoolTokenFactory.build({
                    address: tokenB.address,
                    index: 1,
                    balance: '10000',
                    weight: '0.5',
                    priceRate: '1',
                    token: poolTokenFactory.build({ address: tokenB.address, decimals: 18 }),
                }),
            ],
            dynamicData: prismaPoolDynamicDataFactory.build({
                swapFee: '0.003',
                aggregateSwapFee: '0',
                totalShares: '10000',
                tokenPairsData: [
                    {
                        tokenA: tokenA.address,
                        tokenB: tokenB.address,
                        normalizedLiquidity: '5000000000000000000000',
                        spotPrice: '1',
                    },
                ],
            }),
            liquidityManagement: {
                disableUnbalancedLiquidity: true,
                enableAddLiquidityCustom: false,
                enableDonation: false,
                enableRemoveLiquidityCustom: false,
            },
        });

        const quote1 = await SOR.getPathsWithPools(
            tokenA,
            tokenB,
            SwapKind.GivenIn,
            parseEther('500'),
            [prismaPool],
            [],
            3,
            new Map(),
        );
        const quote2 = await SOR.getPathsWithPools(
            tokenA,
            tokenB,
            SwapKind.GivenIn,
            parseEther('500'),
            [prismaPool],
            [],
            3,
            new Map(),
        );

        expect(quote1).not.toBeNull();
        expect(quote2).not.toBeNull();
        expect(quote1![0].outputAmount.amount).toBe(quote2![0].outputAmount.amount);

        // Mutating token balance on the same prismaPool object reference must invalidate the cached prototype
        prismaPool.tokens[1].balance = '20000';
        const quoteAfterBalanceIncrease = await SOR.getPathsWithPools(
            tokenA,
            tokenB,
            SwapKind.GivenIn,
            parseEther('500'),
            [prismaPool],
            [],
            3,
            new Map(),
        );
        expect(quoteAfterBalanceIncrease![0].outputAmount.amount).toBeGreaterThan(quote1![0].outputAmount.amount);

        // Threading swapOptions.minSplitBenefitBps through SOR.getPathsWithPools:
        // With two identical pools, default minSplitBenefitBps splits into 2 paths, whereas a 500 bps hurdle keeps 1 path
        const prismaPool2 = {
            ...prismaPool,
            id: '0x0000000000000000000000000000000000002072' as const,
            address: '0x0000000000000000000000000000000000002072' as const,
        };
        const splitQuote = await SOR.getPathsWithPools(
            tokenA,
            tokenB,
            SwapKind.GivenIn,
            parseEther('200'),
            [prismaPool, prismaPool2],
            [],
            3,
            new Map(),
        );
        expect(splitQuote).toHaveLength(2);

        const singleWithHurdleQuote = await SOR.getPathsWithPools(
            tokenA,
            tokenB,
            SwapKind.GivenIn,
            parseEther('200'),
            [prismaPool, prismaPool2],
            [],
            3,
            new Map(),
            { minSplitBenefitBps: 500n },
        );
        expect(singleWithHurdleQuote).toHaveLength(1);
    });

    it('retries with maxDepthFallback in SOR.getPathsWithPools without rebuilding PathGraph when shallow paths fail multi-hop quoting', async () => {
        const tokenM1 = new Token(chainId, '0x00000000000000000000000000000000000000d1', 18, 'M1');
        const tokenM2 = new Token(chainId, '0x00000000000000000000000000000000000000d2', 18, 'M2');

        const makePrismaWeightedPool = (id: `0x${string}`, t0: Token, t1: Token, bal0: string, bal1: string) =>
            prismaPoolFactory.build({
                id,
                address: id,
                chain: Chain.SEPOLIA,
                type: 'WEIGHTED',
                protocolVersion: 3,
                tokens: [
                    prismaPoolTokenFactory.build({
                        address: t0.address,
                        index: 0,
                        balance: bal0,
                        weight: '0.5',
                        priceRate: '1',
                        token: poolTokenFactory.build({ address: t0.address, decimals: 18 }),
                    }),
                    prismaPoolTokenFactory.build({
                        address: t1.address,
                        index: 1,
                        balance: bal1,
                        weight: '0.5',
                        priceRate: '1',
                        token: poolTokenFactory.build({ address: t1.address, decimals: 18 }),
                    }),
                ],
                dynamicData: prismaPoolDynamicDataFactory.build({
                    swapFee: '0.003',
                    aggregateSwapFee: '0',
                    totalShares: bal0,
                    tokenPairsData: [
                        {
                            tokenA: t0.address,
                            tokenB: t1.address,
                            normalizedLiquidity: '5000000000000000000000',
                            spotPrice: '1',
                        },
                    ],
                }),
                liquidityManagement: {
                    disableUnbalancedLiquidity: true,
                    enableAddLiquidityCustom: false,
                    enableDonation: false,
                    enableRemoveLiquidityCustom: false,
                },
            });

        // Shallow 2-hop path (A -> M1 -> C, token length 3 <= maxDepth 3):
        // Hop 1 (A -> M1) has deep liquidity (passes 50% minLimitThreshold),
        // Hop 2 (M1 -> C) has tiny liquidity (100 M1, max swap = 30 M1) -> passes PathGraph's > 0n check when no USD prices
        // are provided, so getCandidatePaths(maxDepth: 3) returns [A -> M1 -> C], which then reverts in getBestPaths even at 25% (250 A).
        const shallowHop1 = makePrismaWeightedPool(
            '0x0000000000000000000000000000000000002081',
            tokenA,
            tokenM1,
            '10000',
            '10000',
        );
        const shallowHop2Bottleneck = makePrismaWeightedPool(
            '0x0000000000000000000000000000000000002082',
            tokenM1,
            tokenC,
            '100',
            '100',
        );

        // Deeper 3-hop path (A -> M2 -> B -> C, token length 4 > maxDepth 3, <= maxDepthFallback 5): all hops have deep liquidity
        const deepHop1 = makePrismaWeightedPool(
            '0x0000000000000000000000000000000000002083',
            tokenA,
            tokenM2,
            '10000',
            '10000',
        );
        const deepHop2 = makePrismaWeightedPool(
            '0x0000000000000000000000000000000000002084',
            tokenM2,
            tokenB,
            '10000',
            '10000',
        );
        const deepHop3 = makePrismaWeightedPool(
            '0x0000000000000000000000000000000000002085',
            tokenB,
            tokenC,
            '10000',
            '10000',
        );

        const buildGraphSpy = vi.spyOn(PathGraph.prototype, 'buildGraph');
        try {
            const paths = await SOR.getPathsWithPools(
                tokenA,
                tokenC,
                SwapKind.GivenIn,
                parseEther('1000'),
                [shallowHop1, shallowHop2Bottleneck, deepHop1, deepHop2, deepHop3],
                [],
                3,
                new Map(),
                {
                    graphTraversalConfig: {
                        maxDepth: 3,
                        maxDepthFallback: 5,
                    },
                },
            );

            expect(paths).not.toBeNull();
            expect(paths!).toHaveLength(1);
            expect(paths![0].tokens.map((t) => t.address)).toEqual([
                tokenA.address,
                tokenM2.address,
                tokenB.address,
                tokenC.address,
            ]);
            // Graph was built only once across initial + fallback traversal
            expect(buildGraphSpy).toHaveBeenCalledTimes(1);
        } finally {
            buildGraphSpy.mockRestore();
        }
    });
});

describe('SOR pool & routing mathematical property tests', () => {
    const chainId = 11155111;
    const token6 = new Token(chainId, '0x0000000000000000000000000000000000000066', 6, 'USDC');
    const token18 = new Token(chainId, '0x0000000000000000000000000000000000000018', 18, 'DAI');

    function buildWeightedPool(rate0 = '1', rate1 = '1.05'): WeightedPoolV3 {
        const pt0 = prismaPoolTokenFactory.build({
            address: token6.address,
            index: 0,
            balance: '500000',
            weight: '0.5',
            priceRate: rate0,
            token: poolTokenFactory.build({ address: token6.address, decimals: 6 }),
        });
        const pt1 = prismaPoolTokenFactory.build({
            address: token18.address,
            index: 1,
            balance: '500000',
            weight: '0.5',
            priceRate: rate1,
            token: poolTokenFactory.build({ address: token18.address, decimals: 18 }),
        });
        return WeightedPoolV3.fromPrismaPool(
            prismaPoolFactory.build({
                id: '0x0000000000000000000000000000000000003001',
                address: '0x0000000000000000000000000000000000003001',
                chain: Chain.SEPOLIA,
                type: 'WEIGHTED',
                protocolVersion: 3,
                tokens: [pt0, pt1],
                dynamicData: prismaPoolDynamicDataFactory.build({
                    swapFee: '0.003',
                    aggregateSwapFee: '0.5',
                    totalShares: '500000',
                }),
                liquidityManagement: {
                    disableUnbalancedLiquidity: false,
                    enableAddLiquidityCustom: false,
                    enableDonation: false,
                    enableRemoveLiquidityCustom: false,
                },
            }),
        );
    }

    function buildStablePool(rate0 = '1.02', rate1 = '1.08'): StablePoolV3 {
        const pt0 = prismaPoolTokenFactory.build({
            address: token6.address,
            index: 0,
            balance: '500000',
            priceRate: rate0,
            token: poolTokenFactory.build({ address: token6.address, decimals: 6 }),
        });
        const pt1 = prismaPoolTokenFactory.build({
            address: token18.address,
            index: 1,
            balance: '500000',
            priceRate: rate1,
            token: poolTokenFactory.build({ address: token18.address, decimals: 18 }),
        });
        return StablePoolV3.fromPrismaPool(
            prismaPoolFactory.build({
                id: '0x0000000000000000000000000000000000003002',
                address: '0x0000000000000000000000000000000000003002',
                chain: Chain.SEPOLIA,
                type: 'STABLE',
                protocolVersion: 3,
                typeData: { amp: '500' },
                tokens: [pt0, pt1],
                dynamicData: prismaPoolDynamicDataFactory.build({
                    swapFee: '0.0004',
                    aggregateSwapFee: '0.5',
                    totalShares: '1000000',
                }),
                liquidityManagement: {
                    disableUnbalancedLiquidity: false,
                    enableAddLiquidityCustom: false,
                    enableDonation: false,
                    enableRemoveLiquidityCustom: false,
                },
            }),
        );
    }

    it.each([
        ['WeightedPoolV3 (6 vs 18 decimals, non-unit rate)', () => buildWeightedPool()],
        ['StablePoolV3 (6 vs 18 decimals, non-unit rates)', () => buildStablePool()],
    ])('satisfies monotonicity and convex price impact for %s', (_label, createPool) => {
        const pool = createPool();
        const amountsIn = [100_000000n, 1_000_000000n, 10_000_000000n, 50_000_000000n];
        const outputs = amountsIn.map(
            (amt) => pool.swapGivenIn(token6, token18, TokenAmount.fromRawAmount(token6, amt)).amount,
        );

        for (let i = 1; i < outputs.length; i++) {
            // Strictly monotonic output
            expect(outputs[i]).toBeGreaterThan(outputs[i - 1]);
            // Convex slippage: output[i] / input[i] <= output[i-1] / input[i-1]
            expect(outputs[i] * amountsIn[i - 1]).toBeLessThanOrEqual(outputs[i - 1] * amountsIn[i]);
        }
    });

    it.each([
        ['WeightedPoolV3', () => buildWeightedPool()],
        ['StablePoolV3', () => buildStablePool()],
    ])('satisfies no-free-lunch round-trip invariant (A -> B -> A < A) for %s', (_label, createPool) => {
        const tradeSizes = [10_000000n, 500_000000n, 5_000_000000n, 25_000_000000n];

        for (const rawIn of tradeSizes) {
            const pool = createPool();
            const amountIn = TokenAmount.fromRawAmount(token6, rawIn);
            const outB = pool.swapGivenIn(token6, token18, amountIn, true);
            const roundTripA = pool.swapGivenIn(token18, token6, outB, true);

            // Round-trip must strictly lose value due to swap fees and upward rounding of fees
            expect(roundTripA.amount).toBeLessThan(rawIn);
        }
    });

    it.each([
        ['WeightedPoolV3', () => buildWeightedPool()],
        ['StablePoolV3', () => buildStablePool()],
    ])('satisfies ExactIn <-> ExactOut duality within rounding tolerance for %s', (_label, createPool) => {
        const pool = createPool();
        const tradeSizes = [50_000000n, 1_000_000000n, 15_000_000000n];

        for (const rawIn of tradeSizes) {
            const amountOut = pool.swapGivenIn(token6, token18, TokenAmount.fromRawAmount(token6, rawIn));
            const requiredIn = pool.swapGivenOut(token6, token18, amountOut);

            // Because token6 has 6 decimals (1 unit = 1e12 in scale18), requiredIn should be within 2 units of rawIn
            const diff = requiredIn.amount > rawIn ? requiredIn.amount - rawIn : rawIn - requiredIn.amount;
            expect(diff).toBeLessThanOrEqual(2n);
        }
    });
});

describe('SOR deterministic property & brute-force optimality fuzzing', () => {
    const chainId = 11155111;
    const tokenIn6 = new Token(chainId, '0x0000000000000000000000000000000000000f06', 6, 'USDC');
    const tokenMid18 = new Token(chainId, '0x0000000000000000000000000000000000000f12', 18, 'WETH');
    const tokenOut18 = new Token(chainId, '0x0000000000000000000000000000000000000f18', 18, 'DAI');
    const wTokenIn6 = new Token(chainId, '0x0000000000000000000000000000000000000f66', 6, 'stataUSDC');
    const wTokenOut18 = new Token(chainId, '0x0000000000000000000000000000000000000f88', 18, 'stataDAI');

    // Mulberry32 deterministic PRNG for reproducible fuzz trials
    function createRng(seed: number) {
        let state = seed >>> 0;
        return {
            nextFloat(): number {
                state = (state + 0x6d2b79f5) >>> 0;
                let t = Math.imul(state ^ (state >>> 15), 1 | state);
                t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
                return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
            },
            nextInt(min: number, max: number): number {
                return Math.floor(this.nextFloat() * (max - min + 1)) + min;
            },
        };
    }

    function buildRandomWeightedPool(
        id: `0x${string}`,
        t0: Token,
        t1: Token,
        bal0: string,
        bal1: string,
        fee: string,
        rate0 = '1',
        rate1 = '1',
    ): WeightedPoolV3 {
        return WeightedPoolV3.fromPrismaPool(
            prismaPoolFactory.build({
                id,
                address: id,
                chain: Chain.SEPOLIA,
                type: 'WEIGHTED',
                protocolVersion: 3,
                tokens: [
                    prismaPoolTokenFactory.build({
                        address: t0.address,
                        index: 0,
                        balance: bal0,
                        weight: '0.5',
                        priceRate: rate0,
                        token: poolTokenFactory.build({ address: t0.address, decimals: t0.decimals }),
                    }),
                    prismaPoolTokenFactory.build({
                        address: t1.address,
                        index: 1,
                        balance: bal1,
                        weight: '0.5',
                        priceRate: rate1,
                        token: poolTokenFactory.build({ address: t1.address, decimals: t1.decimals }),
                    }),
                ],
                dynamicData: prismaPoolDynamicDataFactory.build({
                    swapFee: fee,
                    aggregateSwapFee: '0.5',
                    totalShares: bal0,
                }),
                liquidityManagement: {
                    disableUnbalancedLiquidity: false,
                    enableAddLiquidityCustom: false,
                    enableDonation: false,
                    enableRemoveLiquidityCustom: false,
                },
            }),
        );
    }

    function canSplitOracle(pathA: PathLocal, pathB: PathLocal): boolean {
        return !pathA.pools.some((pool) => pool.poolType !== 'Buffer' && pathB.pools.some((p) => p.id === pool.id));
    }

    function simulateQuoteOracle(
        swapAmount: TokenAmount,
        pathA: PathLocal,
        ratioBps: bigint,
        pathB?: PathLocal,
    ): PathWithAmount[] | null {
        try {
            if (!pathB || ratioBps === 10_000n) {
                const single = new PathWithAmount(pathA.tokens, pathA.pools, pathA.isBuffer, swapAmount);
                if (single.swapStepsExceedingBufferCapacity > 0) return null;
                const calc = single.swapKind === SwapKind.GivenIn ? single.outputAmount : single.inputAmount;
                return calc.amount > 0n ? [single] : null;
            }

            if (!canSplitOracle(pathA, pathB)) return null;

            const amountUp = swapAmount.mulDownFixed((ratioBps * 10n ** 18n) / 10_000n);
            const amountDown = swapAmount.sub(amountUp);
            if (amountUp.amount <= 0n || amountDown.amount <= 0n) return null;

            // Check individual legs first just like quotePathsByRatio
            const quoteA = new PathWithAmount(pathA.tokens, pathA.pools, pathA.isBuffer, amountUp);
            const quoteB = new PathWithAmount(pathB.tokens, pathB.pools, pathB.isBuffer, amountDown);
            if (quoteA.swapStepsExceedingBufferCapacity > 0 || quoteB.swapStepsExceedingBufferCapacity > 0) return null;

            const uniquePools = [...new Set(pathA.pools.concat(pathB.pools))];
            const poolsCopy = uniquePools.map((p) => p.copy());
            const poolsA = pathA.pools.map((p) => poolsCopy.find((c) => c.id === p.id)!) as BasePool[];
            const poolsB = pathB.pools.map((p) => poolsCopy.find((c) => c.id === p.id)!) as BasePool[];

            const pathUp = new PathWithAmount(pathA.tokens, poolsA, pathA.isBuffer, amountUp, true);
            const pathDown = new PathWithAmount(pathB.tokens, poolsB, pathB.isBuffer, amountDown, true);
            if (pathUp.swapStepsExceedingBufferCapacity > 0 || pathDown.swapStepsExceedingBufferCapacity > 0) {
                return null;
            }
            return [pathUp, pathDown];
        } catch {
            return null;
        }
    }

    it('matches brute-force oracle optimality, wei conservation, and stateful Vault execution across 40 randomized multi-pool & Boosted topologies', () => {
        const rng = createRng(0xdecafbad);
        const router = new Router();

        for (let trial = 0; trial < 40; trial++) {
            const swapKind = trial % 2 === 0 ? SwapKind.GivenIn : SwapKind.GivenOut;

            // Randomly sized direct, 2-hop, and shared-buffer Boosted pools
            const balDirect1 = String(rng.nextInt(5_000, 80_000));
            const balDirect2 = String(rng.nextInt(5_000, 80_000));
            const balBoosted1 = String(rng.nextInt(10_000, 100_000));
            const balBoosted2 = String(rng.nextInt(10_000, 100_000));
            const balHop = String(rng.nextInt(15_000, 90_000));

            const fee1 = `0.00${rng.nextInt(1, 9)}`;
            const fee2 = `0.00${rng.nextInt(1, 9)}`;
            const rateIn = `1.0${rng.nextInt(0, 9)}`;
            const rateOut = `1.0${rng.nextInt(0, 9)}`;

            const directPool1 = buildRandomWeightedPool(
                '0x000000000000000000000000000000000000f001',
                tokenIn6,
                tokenOut18,
                balDirect1,
                balDirect1,
                fee1,
            );
            const directPool2 = buildRandomWeightedPool(
                '0x000000000000000000000000000000000000f002',
                tokenIn6,
                tokenOut18,
                balDirect2,
                balDirect2,
                fee2,
            );
            const hopPoolA = buildRandomWeightedPool(
                '0x000000000000000000000000000000000000f003',
                tokenIn6,
                tokenMid18,
                balHop,
                balHop,
                '0.002',
            );
            const hopPoolB = buildRandomWeightedPool(
                '0x000000000000000000000000000000000000f004',
                tokenMid18,
                tokenOut18,
                balHop,
                balHop,
                '0.002',
            );
            const boostedPool1 = buildRandomWeightedPool(
                '0x000000000000000000000000000000000000f005',
                wTokenIn6,
                wTokenOut18,
                balBoosted1,
                balBoosted1,
                '0.001',
                rateIn,
                rateOut,
            );
            const boostedPool2 = buildRandomWeightedPool(
                '0x000000000000000000000000000000000000f006',
                wTokenIn6,
                wTokenOut18,
                balBoosted2,
                balBoosted2,
                '0.0015',
                rateIn,
                rateOut,
            );

            // Vary buffer deposit/withdraw caps from tight (e.g. 1,200 USDC) to ample (200,000 USDC)
            const bufferCapIn = BigInt(rng.nextInt(1_200, 120_000)) * 10n ** 6n;
            const bufferCapOut = BigInt(rng.nextInt(1_200, 120_000)) * 10n ** 18n;

            const bufferIn = new BufferPool(
                wTokenIn6.address,
                wTokenIn6.address,
                chainId,
                parseEther(rateIn),
                new BasePoolToken(wTokenIn6, 0n, 0),
                new BasePoolToken(tokenIn6, 0n, 1),
                bufferCapIn,
                bufferCapIn,
            );
            const bufferOut = new BufferPool(
                wTokenOut18.address,
                wTokenOut18.address,
                chainId,
                parseEther(rateOut),
                new BasePoolToken(wTokenOut18, 0n, 0),
                new BasePoolToken(tokenOut18, 0n, 1),
                bufferCapOut,
                bufferCapOut,
            );

            const allPools: BasePool[] = [
                directPool1,
                directPool2,
                hopPoolA,
                hopPoolB,
                boostedPool1,
                boostedPool2,
                bufferIn,
                bufferOut,
            ];

            // Include odd-wei trade amounts to stress rounding conservation
            const rawTradeUnits = BigInt(rng.nextInt(200, 8_000));
            const rawAmount =
                swapKind === SwapKind.GivenIn
                    ? rawTradeUnits * 10n ** 6n + BigInt(rng.nextInt(0, 7))
                    : rawTradeUnits * 10n ** 18n + BigInt(rng.nextInt(0, 7));
            const amountToken = swapKind === SwapKind.GivenIn ? tokenIn6 : tokenOut18;
            const swapAmount = TokenAmount.fromRawAmount(amountToken, rawAmount);

            const candidatePaths = router.getCandidatePaths(
                tokenIn6,
                tokenOut18,
                allPools,
                swapAmount,
                swapKind,
                false,
                new Map(),
            );

            expect(candidatePaths.length).toBeGreaterThan(0);

            const bestPaths = router.getBestPaths(candidatePaths, swapKind, swapAmount);

            const isBetter = (candidate: bigint, current: bigint | null) =>
                current === null || (swapKind === SwapKind.GivenIn ? candidate > current : candidate < current);

            // 1. Brute-force reference oracle over all single paths (100%) and valid 50/50 & 25/75 splits
            let oracleGridBestScore: bigint | null = null;
            // 2. Continuous 10%-step brute-force oracle (10/90, 20/80, ..., 90/10) to bound discretization loss
            let continuous10PctBestScore: bigint | null = null;

            for (const pA of candidatePaths) {
                const single = simulateQuoteOracle(swapAmount, pA, 10_000n);
                if (single) {
                    const score =
                        swapKind === SwapKind.GivenIn ? getOutputAmount(single).amount : getInputAmount(single).amount;
                    if (isBetter(score, oracleGridBestScore)) {
                        oracleGridBestScore = score;
                    }
                    if (isBetter(score, continuous10PctBestScore)) {
                        continuous10PctBestScore = score;
                    }
                }
            }

            // Evaluate 2-path splits across candidate pairs for both the SOR grid (25/75, 50/50) and 10%-step continuous grid
            for (let i = 0; i < candidatePaths.length; i++) {
                for (let j = 0; j < candidatePaths.length; j++) {
                    if (i === j) continue;
                    const pA = candidatePaths[i];
                    const pB = candidatePaths[j];
                    if (!canSplitOracle(pA, pB)) continue;

                    for (const gridBps of [2_500n, 5_000n]) {
                        const split = simulateQuoteOracle(swapAmount, pA, gridBps, pB);
                        if (split) {
                            const score =
                                swapKind === SwapKind.GivenIn
                                    ? getOutputAmount(split).amount
                                    : getInputAmount(split).amount;
                            if (isBetter(score, oracleGridBestScore)) {
                                oracleGridBestScore = score;
                            }
                        }
                    }

                    for (const stepBps of [1_000n, 2_000n, 3_000n, 4_000n, 5_000n, 6_000n, 7_000n, 8_000n, 9_000n]) {
                        const split = simulateQuoteOracle(swapAmount, pA, stepBps, pB);
                        if (split) {
                            const score =
                                swapKind === SwapKind.GivenIn
                                    ? getOutputAmount(split).amount
                                    : getInputAmount(split).amount;
                            if (isBetter(score, continuous10PctBestScore)) {
                                continuous10PctBestScore = score;
                            }
                        }
                    }
                }
            }

            if (oracleGridBestScore !== null) {
                expect(bestPaths).not.toBeNull();

                // Invariant 1: Exact wei conservation
                if (swapKind === SwapKind.GivenIn) {
                    expect(getInputAmount(bestPaths!).amount).toBe(swapAmount.amount);
                } else {
                    expect(getOutputAmount(bestPaths!).amount).toBe(swapAmount.amount);
                }

                // Invariant 2: Zero buffer capacity violations & no duplicate non-buffer pools across split legs
                const seenNonBufferPools = new Set<string>();
                for (const p of bestPaths!) {
                    expect(p.swapStepsExceedingBufferCapacity).toBe(0);
                    for (const pool of p.pools) {
                        if (pool.poolType !== 'Buffer') {
                            expect(seenNonBufferPools.has(pool.id)).toBe(false);
                            seenNonBufferPools.add(pool.id);
                        }
                    }
                }

                const routerScore =
                    swapKind === SwapKind.GivenIn
                        ? getOutputAmount(bestPaths!).amount
                        : getInputAmount(bestPaths!).amount;

                // Invariant 3: Router must match both the brute-force 25/50/75/100 grid optimum
                // and the continuous 10%-step brute-force optimum within 1 bp (99.99%)
                if (swapKind === SwapKind.GivenIn) {
                    expect(routerScore * 10_000n).toBeGreaterThanOrEqual(oracleGridBestScore * 9_999n);
                    expect(routerScore * 10_000n).toBeGreaterThanOrEqual(continuous10PctBestScore! * 9_999n);
                } else {
                    expect(routerScore * 9_999n).toBeLessThanOrEqual(oracleGridBestScore * 10_000n);
                    expect(routerScore * 9_999n).toBeLessThanOrEqual(continuous10PctBestScore! * 10_000n);
                }

                // Invariant 4: Stateful sequential execution invariant (BatchRouter simulation with mutateBalances = true)
                const livePoolMap = new Map(allPools.map((p) => [p.id, p.copy()]));
                let sequentialTotal = 0n;
                for (const p of bestPaths!) {
                    const statefulPools = p.pools.map((pool) => livePoolMap.get(pool.id)!);
                    const executed = new PathWithAmount(p.tokens, statefulPools, p.isBuffer, p.swapAmount, true);
                    expect(executed.swapStepsExceedingBufferCapacity).toBe(0);
                    sequentialTotal +=
                        swapKind === SwapKind.GivenIn ? executed.outputAmount.amount : executed.inputAmount.amount;
                }
                expect(routerScore).toBe(sequentialTotal);
            }
        }
    });

    it('clamps multi-hop buffer paths when backward swapGivenOut propagation rounds up by 1+ wei and pairs with lower-ratio partner candidates', () => {
        const router = new Router();
        const tokenA = new Token(1, '0x0000000000000000000000000000000000000001', 18, 'A');
        const tokenMid = new Token(1, '0x0000000000000000000000000000000000000002', 18, 'MID');
        const tokenB = new Token(1, '0x0000000000000000000000000000000000000003', 18, 'B');

        // Pool 1 (non-buffer): swapGivenOut rounds up by +3 wei relative to swapGivenIn inverse
        const poolHop1: BasePool = {
            id: '0x0000000000000000000000000000000000000011',
            address: '0x0000000000000000000000000000000000000011',
            poolType: 'Weighted',
            swapFee: 0n,
            tokens: [],
            getPoolTokens: (tIn: Token, tOut: Token) => ({
                tIn: new BasePoolToken(tIn, parseEther('1000000'), 0),
                tOut: new BasePoolToken(tOut, parseEther('1000000'), 1),
            }),
            getNormalizedLiquidity: () => parseEther('1'),
            getLimitAmountSwap: () => parseEther('1000000'),
            swapGivenIn: (_tIn: Token, _tOut: Token, amount: TokenAmount) =>
                TokenAmount.fromRawAmount(tokenMid, (amount.amount * 110n) / 100n),
            swapGivenOut: (_tIn: Token, _tOut: Token, amount: TokenAmount) =>
                TokenAmount.fromRawAmount(tokenA, (amount.amount * 100n) / 110n + 3n),
            copy: function () {
                return { ...this };
            },
        };

        // Buffer step at hop 2 with limit = 44 ETH (so max input to hop 1 is 40 ETH, which is 40% of 100 ETH swap)
        const bufferHop2 = new BufferPool(
            '0x0000000000000000000000000000000000000022',
            '0x0000000000000000000000000000000000000022',
            1,
            parseEther('1'),
            new BasePoolToken(tokenB, 0n, 0),
            new BasePoolToken(tokenMid, 0n, 1),
            parseEther('44'),
            parseEther('44'),
        );

        // Partner path only succeeds up to 75% (capped by its own buffer at 70 ETH)
        const partnerBuffer = new BufferPool(
            '0x0000000000000000000000000000000000000033',
            '0x0000000000000000000000000000000000000033',
            1,
            parseEther('1'),
            new BasePoolToken(tokenB, 0n, 0),
            new BasePoolToken(tokenA, 0n, 1),
            parseEther('70'),
            parseEther('70'),
        );

        const cappedMultiHopPath = new PathLocal([tokenA, tokenMid, tokenB], [poolHop1, bufferHop2], [false, true]);
        const partnerPath = new PathLocal([tokenA, tokenB], [partnerBuffer], [true]);

        const bestPaths = router.getBestPaths(
            [cappedMultiHopPath, partnerPath],
            SwapKind.GivenIn,
            TokenAmount.fromRawAmount(tokenA, parseEther('100')),
        );

        expect(bestPaths).not.toBeNull();
        expect(bestPaths).toHaveLength(2);
        expect(getInputAmount(bestPaths!).amount).toBe(parseEther('100'));
        for (const p of bestPaths!) {
            expect(p.swapStepsExceedingBufferCapacity).toBe(0);
        }
    });

    it('rejects a split leg whose 2-decimal ERC4626 buffer step falls below minWrapAmount and keeps the valid 100% single path', async () => {
        const wbtc = new Token(11155111, '0x0000000000000000000000000000000000003001', 8, 'WBTC');
        const eurs = new Token(11155111, '0x0000000000000000000000000000000000003002', 2, 'EURS');
        const stataEurs = new Token(11155111, '0x0000000000000000000000000000000000003003', 2, 'stataEURS');

        // Path 1: direct Weighted pool wbtc -> eurs (~575 EURS out for 0.005 WBTC)
        const directPool = prismaPoolFactory.build({
            id: '0x0000000000000000000000000000000000003011',
            address: '0x0000000000000000000000000000000000003011',
            chain: Chain.SEPOLIA,
            type: 'WEIGHTED',
            protocolVersion: 3,
            tokens: [
                prismaPoolTokenFactory.build({
                    address: wbtc.address,
                    index: 0,
                    balance: '0.1',
                    weight: '0.5',
                    priceRate: '1',
                    token: poolTokenFactory.build({ address: wbtc.address, decimals: 8 }),
                }),
                prismaPoolTokenFactory.build({
                    address: eurs.address,
                    index: 1,
                    balance: '12000',
                    weight: '0.5',
                    priceRate: '1',
                    token: poolTokenFactory.build({ address: eurs.address, decimals: 2 }),
                }),
            ],
            dynamicData: prismaPoolDynamicDataFactory.build({
                swapFee: '0.003',
                aggregateSwapFee: '0.5',
                totalShares: '100',
            }),
            liquidityManagement: {
                disableUnbalancedLiquidity: false,
                enableAddLiquidityCustom: false,
                enableDonation: false,
                enableRemoveLiquidityCustom: false,
            },
        });

        // Path 2: shallower boosted Weighted pool wbtc -> stataEURS -> Buffer -> EURS
        // At 100% of 0.0015 WBTC (~180 EURS), high slippage makes Path 2 worse than Path 1,
        // while a 20–30% split leg (~30–45 stataEURS = 3,000–4,500 raw) beats 100% Path 1 on paper
        // IF minWrapAmount were 1,000n — but reverts on-chain because < 10,000 raw stataEURS!
        const boostedPool = prismaPoolFactory.build({
            id: '0x0000000000000000000000000000000000003012',
            address: '0x0000000000000000000000000000000000003012',
            chain: Chain.SEPOLIA,
            type: 'WEIGHTED',
            protocolVersion: 3,
            tokens: [
                prismaPoolTokenFactory.build({
                    address: wbtc.address,
                    index: 0,
                    balance: '0.01',
                    weight: '0.5',
                    priceRate: '1',
                    token: poolTokenFactory.build({ address: wbtc.address, decimals: 8 }),
                }),
                prismaPoolTokenFactory.build({
                    address: stataEurs.address,
                    index: 1,
                    balance: '990', // ~1,237.5 EURS value; 30% max out = 297 stataEURS, but optimal split leg is ~3,500 raw (< 10,000)
                    weight: '0.5',
                    priceRate: '1.25',
                    token: poolTokenFactory.build({ address: stataEurs.address, decimals: 2 }),
                }),
            ],
            dynamicData: prismaPoolDynamicDataFactory.build({
                swapFee: '0.001',
                aggregateSwapFee: '0.5',
                totalShares: '100',
            }),
            liquidityManagement: {
                disableUnbalancedLiquidity: false,
                enableAddLiquidityCustom: false,
                enableDonation: false,
                enableRemoveLiquidityCustom: false,
            },
        });

        const makeBufferData = (minWrapAmount: bigint) => ({
            poolId: stataEurs.address as `0x${string}`,
            address: stataEurs.address as `0x${string}`,
            chainId: 11155111,
            poolType: 'Buffer',
            unwrapRate: 1_250_000_000_000_000_000n,
            maxDeposit: 10_000_000n,
            maxWithdraw: 10_000_000n,
            minWrapAmount,
            mainToken: { address: stataEurs.address as `0x${string}`, decimals: 2, balance: 1_000_000n },
            underlyingToken: { address: eurs.address as `0x${string}`, decimals: 2, balance: 1_000_000n },
        });

        const prices = new Map([
            [wbtc.address, 120_000],
            [eurs.address, 1],
            [stataEurs.address, 1.25],
        ]);

        // With legacy 1,000n minWrapAmount, SOR emits a 2-path split where the boosted leg unwraps < 10,000 raw
        const legacyPaths = await SOR.getPathsWithPools(
            wbtc,
            eurs,
            SwapKind.GivenIn,
            150_000n, // 0.0015 WBTC (~180 EURS)
            [directPool, boostedPool],
            [makeBufferData(1_000n)],
            3,
            prices,
        );
        expect(legacyPaths).toHaveLength(2);

        // With Vault minWrapAmount = 10,000n, SOR rejects every < 10,000 raw split leg and returns 100% directPool
        const paths = await SOR.getPathsWithPools(
            wbtc,
            eurs,
            SwapKind.GivenIn,
            150_000n,
            [directPool, boostedPool],
            [makeBufferData(10_000n)],
            3,
            prices,
        );

        expect(paths).not.toBeNull();
        expect(paths!).toHaveLength(1);
        expect(paths![0].pools[0].id).toBe(directPool.id);
    });

    it('solves asymmetric EXACT_IN and EXACT_OUT splits when the secondary pool limit is below 50% of swapAmount', async () => {
        const wbtc = new Token(11155111, '0x0000000000000000000000000000000000003101', 8, 'WBTC');
        const aave = new Token(11155111, '0x0000000000000000000000000000000000003102', 18, 'AAVE');

        const makePool = (id: `0x${string}`, wbtcBal: string, aaveBal: string) =>
            prismaPoolFactory.build({
                id,
                address: id,
                chain: Chain.SEPOLIA,
                type: 'WEIGHTED',
                protocolVersion: 3,
                tokens: [
                    prismaPoolTokenFactory.build({
                        address: wbtc.address,
                        index: 0,
                        balance: wbtcBal,
                        weight: '0.5',
                        priceRate: '1',
                        token: poolTokenFactory.build({ address: wbtc.address, decimals: 8 }),
                    }),
                    prismaPoolTokenFactory.build({
                        address: aave.address,
                        index: 1,
                        balance: aaveBal,
                        weight: '0.5',
                        priceRate: '1',
                        token: poolTokenFactory.build({ address: aave.address, decimals: 18 }),
                    }),
                ],
                dynamicData: prismaPoolDynamicDataFactory.build({
                    swapFee: '0.003',
                    aggregateSwapFee: '0.5',
                    totalShares: '100',
                }),
                liquidityManagement: {
                    disableUnbalancedLiquidity: false,
                    enableAddLiquidityCustom: false,
                    enableDonation: false,
                    enableRemoveLiquidityCustom: false,
                },
            });

        // Pool 1 (matches Sepolia w5bs): 30% max in = 0.0465 WBTC (62% of 0.075 -> <75%, only in quotePaths50!), 30% max out = 17.4 AAVE (< 22)
        // Pool 2 (matches Sepolia w5wa): 30% max in = 0.0303 WBTC (40.4% < 50% -> only in quotePaths25!), 30% max out = 6.0 AAVE (27% < 50%!)
        const poolPrimary = makePool('0x0000000000000000000000000000000000003111', '0.155', '58');
        const poolSecondary = makePool('0x0000000000000000000000000000000000003112', '0.101', '20');
        const prices = new Map([
            [wbtc.address, 75_000],
            [aave.address, 280],
        ]);

        const exactInPaths = await SOR.getPathsWithPools(
            wbtc,
            aave,
            SwapKind.GivenIn,
            7_500_000n, // 0.075 WBTC
            [poolPrimary, poolSecondary],
            [],
            3,
            prices,
        );
        expect(exactInPaths).not.toBeNull();
        expect(exactInPaths!).toHaveLength(2);
        expect(getInputAmount(exactInPaths!).amount).toBe(7_500_000n);

        const exactOutPaths = await SOR.getPathsWithPools(
            wbtc,
            aave,
            SwapKind.GivenOut,
            parseEther('22'), // 22 AAVE
            [poolPrimary, poolSecondary],
            [],
            3,
            prices,
        );
        expect(exactOutPaths).not.toBeNull();
        expect(exactOutPaths!).toHaveLength(2);
        expect(getOutputAmount(exactOutPaths!).amount).toBe(parseEther('22'));
    });

    it('solves a buffer-clamped <10% remainder split via the minSwapAmountRatio=0 fallback retry in SOR.getPathsWithPools', async () => {
        const wbtc = new Token(11155111, '0x0000000000000000000000000000000000003201', 8, 'WBTC');
        const stataWbtc = new Token(11155111, '0x0000000000000000000000000000000000003202', 8, 'stataWBTC');

        // Direct buffer maxWithdraw = 0.49 WBTC (98% of 0.50 stataWBTC swap)
        const wbtcBufferData = {
            poolId: stataWbtc.address as `0x${string}`,
            address: stataWbtc.address as `0x${string}`,
            chainId: 11155111,
            poolType: 'Buffer',
            unwrapRate: parseEther('1'),
            maxDeposit: 49_000_000n,
            maxWithdraw: 49_000_000n,
            minWrapAmount: 10_000n,
            mainToken: { address: stataWbtc.address as `0x${string}`, decimals: 8, balance: 0n },
            underlyingToken: { address: wbtc.address as `0x${string}`, decimals: 8, balance: 0n },
        };

        // Secondary Weighted pool has 0.13 stataWBTC balance -> 30% limit = 0.039 stataWBTC (7.8% < 10% primary ratio!)
        const smallDetourPool = prismaPoolFactory.build({
            id: '0x0000000000000000000000000000000000003211',
            address: '0x0000000000000000000000000000000000003211',
            chain: Chain.SEPOLIA,
            type: 'WEIGHTED',
            protocolVersion: 3,
            tokens: [
                prismaPoolTokenFactory.build({
                    address: stataWbtc.address,
                    index: 0,
                    balance: '0.13',
                    weight: '0.5',
                    priceRate: '1',
                    token: poolTokenFactory.build({ address: stataWbtc.address, decimals: 8 }),
                }),
                prismaPoolTokenFactory.build({
                    address: wbtc.address,
                    index: 1,
                    balance: '0.13',
                    weight: '0.5',
                    priceRate: '1',
                    token: poolTokenFactory.build({ address: wbtc.address, decimals: 8 }),
                }),
            ],
            dynamicData: prismaPoolDynamicDataFactory.build({
                swapFee: '0.003',
                aggregateSwapFee: '0.5',
                totalShares: '100',
            }),
            liquidityManagement: {
                disableUnbalancedLiquidity: false,
                enableAddLiquidityCustom: false,
                enableDonation: false,
                enableRemoveLiquidityCustom: false,
            },
        });

        const paths = await SOR.getPathsWithPools(
            stataWbtc,
            wbtc,
            SwapKind.GivenIn,
            50_000_000n, // 0.50 stataWBTC
            [smallDetourPool],
            [wbtcBufferData],
            3,
            new Map([
                [wbtc.address, 75_000],
                [stataWbtc.address, 75_000],
            ]),
        );

        expect(paths).not.toBeNull();
        expect(paths!).toHaveLength(2);
        expect(getInputAmount(paths!).amount).toBe(50_000_000n);
        for (const p of paths!) {
            expect(p.swapStepsExceedingBufferCapacity).toBe(0);
        }
    });

    it('packs 3- and 4-leg capacity-rescue splits when 1- and 2-path splits cannot cover swapAmount, while respecting shared BufferPool caps', async () => {
        const wbtc = new Token(11155111, '0x0000000000000000000000000000000000003301', 8, 'WBTC');
        const stataWbtc = new Token(11155111, '0x0000000000000000000000000000000000003302', 8, 'stataWBTC');
        const aave = new Token(11155111, '0x0000000000000000000000000000000000003303', 18, 'AAVE');

        const makePool = (id: `0x${string}`, t0: Token, bal0: string, t1: Token, bal1: string, fee = '0.003') =>
            prismaPoolFactory.build({
                id,
                address: id,
                chain: Chain.SEPOLIA,
                type: 'WEIGHTED',
                protocolVersion: 3,
                tokens: [
                    prismaPoolTokenFactory.build({
                        address: t0.address,
                        index: 0,
                        balance: bal0,
                        weight: '0.5',
                        priceRate: '1',
                        token: poolTokenFactory.build({ address: t0.address, decimals: t0.decimals }),
                    }),
                    prismaPoolTokenFactory.build({
                        address: t1.address,
                        index: 1,
                        balance: bal1,
                        weight: '0.5',
                        priceRate: '1',
                        token: poolTokenFactory.build({ address: t1.address, decimals: t1.decimals }),
                    }),
                ],
                dynamicData: prismaPoolDynamicDataFactory.build({
                    swapFee: fee,
                    aggregateSwapFee: '0.5',
                    totalShares: '100',
                }),
                liquidityManagement: {
                    disableUnbalancedLiquidity: false,
                    enableAddLiquidityCustom: false,
                    enableDonation: false,
                    enableRemoveLiquidityCustom: false,
                },
            });

        // Mirrors Sepolia WBTC -> AAVE topology:
        // - p1 (direct): 30% max out = 17.4 AAVE
        // - p2 (boosted): 30% max out = 5.7 AAVE  (p1 + p2 = 23.1 AAVE)
        // - p3 (boosted): 30% max out = 2.7 AAVE  (p1 + p2 + p3 = 25.8 AAVE)
        // - p4 (boosted): 30% max out = 1.8 AAVE  (p1 + p2 + p3 + p4 = 27.6 AAVE)
        const p1 = makePool('0x0000000000000000000000000000000000003311', wbtc, '0.22', aave, '58', '0.001');
        const p2 = makePool('0x0000000000000000000000000000000000003312', stataWbtc, '0.08', aave, '19', '0.002');
        const p3 = makePool('0x0000000000000000000000000000000000003313', stataWbtc, '0.04', aave, '9', '0.003');
        const p4 = makePool('0x0000000000000000000000000000000000003314', stataWbtc, '0.03', aave, '6', '0.005');

        const deepBuffer = {
            poolId: stataWbtc.address as `0x${string}`,
            address: stataWbtc.address as `0x${string}`,
            chainId: 11155111,
            poolType: 'Buffer',
            unwrapRate: parseEther('1'),
            maxDeposit: 100_000_000n, // 1.0 WBTC
            maxWithdraw: 100_000_000n,
            minWrapAmount: 10_000n,
            mainToken: { address: stataWbtc.address as `0x${string}`, decimals: 8, balance: 0n },
            underlyingToken: { address: wbtc.address as `0x${string}`, decimals: 8, balance: 0n },
        };

        const prices = new Map([
            [wbtc.address, 75_000],
            [stataWbtc.address, 75_000],
            [aave.address, 280],
        ]);

        // 25 AAVE (> 23.1 two-path max, <= 25.8 three-path max) uses 3 legs (does not unnecessarily add p4)
        const threeLeg = await SOR.getPathsWithPools(
            wbtc,
            aave,
            SwapKind.GivenOut,
            parseEther('25'),
            [p1, p2, p3, p4],
            [deepBuffer],
            3,
            prices,
        );
        expect(threeLeg).not.toBeNull();
        expect(threeLeg!).toHaveLength(3);
        expect(getOutputAmount(threeLeg!).amount).toBe(parseEther('25'));

        // 27 AAVE (> 25.8 three-path max, <= 27.6 four-path max) packs all 4 legs via fallback retry
        const fourLeg = await SOR.getPathsWithPools(
            wbtc,
            aave,
            SwapKind.GivenOut,
            parseEther('27'),
            [p1, p2, p3, p4],
            [deepBuffer],
            3,
            prices,
        );
        expect(fourLeg).not.toBeNull();
        expect(fourLeg!).toHaveLength(4);
        expect(getOutputAmount(fourLeg!).amount).toBe(parseEther('27'));

        // When shared stataWBTC Buffer maxDeposit is tightened to 0.015 WBTC (only enough for ~3.5 AAVE total across p2+p3+p4),
        // combined capacity drops to ~17.4 + 3.5 = 20.9 AAVE < 25 AAVE, so SOR safely returns null instead of overflowing the shared buffer!
        const tightBuffer = {
            ...deepBuffer,
            maxDeposit: 1_500_000n, // 0.015 WBTC
        };
        const blockedBySharedBuffer = await SOR.getPathsWithPools(
            wbtc,
            aave,
            SwapKind.GivenOut,
            parseEther('25'),
            [p1, p2, p3, p4],
            [tightBuffer],
            3,
            prices,
        );
        expect(blockedBySharedBuffer).toBeNull();
    });
});

describe('Router and SOR wall-clock deadline enforcement', () => {
    const chainId = 11155111;
    const tokenA = new Token(chainId, '0x00000000000000000000000000000000000000a1', 18, 'TKA');
    const tokenB = new Token(chainId, '0x00000000000000000000000000000000000000b1', 18, 'TKB');

    afterEach(() => {
        vi.restoreAllMocks();
    });

    function createPrismaWeightedPool(address: `0x${string}`, t0: Token, t1: Token) {
        return prismaPoolFactory.build({
            id: address,
            address,
            chain: Chain.SEPOLIA,
            type: 'WEIGHTED',
            protocolVersion: 3,
            tokens: [
                prismaPoolTokenFactory.build({
                    address: t0.address,
                    index: 0,
                    balance: '10000',
                    weight: '0.5',
                    priceRate: '1',
                    token: poolTokenFactory.build({ address: t0.address, decimals: t0.decimals }),
                }),
                prismaPoolTokenFactory.build({
                    address: t1.address,
                    index: 1,
                    balance: '10000',
                    weight: '0.5',
                    priceRate: '1',
                    token: poolTokenFactory.build({ address: t1.address, decimals: t1.decimals }),
                }),
            ],
            dynamicData: prismaPoolDynamicDataFactory.build({
                swapFee: '0.003',
                aggregateSwapFee: '0',
                totalShares: '10000',
                tokenPairsData: [
                    {
                        tokenA: t0.address,
                        tokenB: t1.address,
                        normalizedLiquidity: '5000000000000000000000',
                        spotPrice: '1',
                    },
                ],
            }),
            liquidityManagement: {
                disableUnbalancedLiquidity: true,
                enableAddLiquidityCustom: false,
                enableDonation: false,
                enableRemoveLiquidityCustom: false,
            },
        });
    }

    it('throws SorAbortError with reason="timeout" from Router.getBestPaths when deadlineMs is exceeded', () => {
        const router = new Router();
        const pool1 = WeightedPoolV3.fromPrismaPool(
            createPrismaWeightedPool('0x0000000000000000000000000000000000006001', tokenA, tokenB),
        );
        const pool2 = WeightedPoolV3.fromPrismaPool(
            createPrismaWeightedPool('0x0000000000000000000000000000000000006002', tokenA, tokenB),
        );
        const candidatePaths = [
            new PathLocal([tokenA, tokenB], [pool1], [false]),
            new PathLocal([tokenA, tokenB], [pool2], [false]),
        ];
        const swapAmount = TokenAmount.fromRawAmount(tokenA, parseEther('100'));

        // Already expired deadline
        try {
            router.getBestPaths(candidatePaths, SwapKind.GivenIn, swapAmount, 0n, undefined, performance.now() - 1);
            expect.unreachable('Expected SorAbortError');
        } catch (err) {
            expect(err).toBeInstanceOf(SorAbortError);
            expect((err as SorAbortError).reason).toBe('timeout');
        }

        // Expires mid-execution (after coarse quoting begins, during split/refinement loops)
        let checks = 0;
        vi.spyOn(performance, 'now').mockImplementation(() => {
            checks += 1;
            return checks > 10 ? 10_000 : 1_000;
        });

        expect(() => router.getBestPaths(candidatePaths, SwapKind.GivenIn, swapAmount, 0n, undefined, 5_000)).toThrow(
            SorAbortError,
        );
        expect(checks).toBeGreaterThan(10);
    });

    it('throws SorAbortError from SOR.getPathsWithPools when deadlineMs expires during or right after getBestPaths', async () => {
        const prismaPool1 = createPrismaWeightedPool('0x0000000000000000000000000000000000006011', tokenA, tokenB);
        const prismaPool2 = createPrismaWeightedPool('0x0000000000000000000000000000000000006012', tokenA, tokenB);

        // Expired at entry
        await expect(
            SOR.getPathsWithPools(
                tokenA,
                tokenB,
                SwapKind.GivenIn,
                parseEther('100'),
                [prismaPool1, prismaPool2],
                [],
                3,
                new Map(),
                undefined,
                undefined,
                performance.now() - 1,
            ),
        ).rejects.toThrow(SorAbortError);

        // Expires right as router.getBestPaths finishes (before returning bestPaths)
        let nowMs = 1_000;
        vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
        const originalGetBestPaths = Router.prototype.getBestPaths;
        vi.spyOn(Router.prototype, 'getBestPaths').mockImplementation(function (this: Router, ...args) {
            const result = originalGetBestPaths.apply(this, args);
            nowMs = 10_000;
            return result;
        });

        await expect(
            SOR.getPathsWithPools(
                tokenA,
                tokenB,
                SwapKind.GivenIn,
                parseEther('100'),
                [prismaPool1, prismaPool2],
                [],
                3,
                new Map(),
                undefined,
                undefined,
                5_000,
            ),
        ).rejects.toThrow(SorAbortError);
    });

    it('throws SorTraversalLimitError from SOR.getPathsWithPools when search budget is exhausted without a viable route', async () => {
        const prismaPool1 = createPrismaWeightedPool('0x0000000000000000000000000000000000006021', tokenA, tokenB);

        // 1. Direct SorTraversalLimitError from candidate search propagates instead of returning null
        vi.spyOn(Router.prototype, 'getCandidatePaths').mockImplementation(() => {
            throw new SorTraversalLimitError();
        });

        await expect(
            SOR.getPathsWithPools(tokenA, tokenB, SwapKind.GivenIn, parseEther('100'), [prismaPool1], [], 3, new Map()),
        ).rejects.toThrow(SorTraversalLimitError);

        vi.restoreAllMocks();

        // 2. Truncated candidate search whose candidates all fail getBestPaths still throws SorTraversalLimitError
        const pool1 = WeightedPoolV3.fromPrismaPool(prismaPool1);
        vi.spyOn(Router.prototype, 'getCandidatePaths').mockReturnValue([
            new PathLocal([tokenA, tokenB], [pool1], [false]),
        ]);
        vi.spyOn(Router.prototype, 'wasLastSearchTruncated', 'get').mockReturnValue(true);
        vi.spyOn(Router.prototype, 'getBestPaths').mockReturnValue(null);

        await expect(
            SOR.getPathsWithPools(
                tokenA,
                tokenB,
                SwapKind.GivenIn,
                parseEther('100'),
                [prismaPool1],
                [],
                3,
                new Map(),
                { graphTraversalConfig: { minSwapAmountRatio: 0 } },
            ),
        ).rejects.toThrow(SorTraversalLimitError);
    });
});
