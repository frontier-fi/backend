import { Chain, Prisma, PrismaPoolType } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PoolAPRData } from '../../types';

vi.mock('../../../../prisma/prisma-client', () => ({
    prisma: {
        $queryRaw: vi.fn(),
    },
}));

import { prisma } from '../../../../prisma/prisma-client';
import { MIN_TVL_FOR_SWAP_FEE_APR, SwapFeeAprHandler } from './swap-fee-apr-handler';

const queryRaw = prisma.$queryRaw as unknown as ReturnType<typeof vi.fn>;

const pool = (overrides: Record<string, unknown> = {}) =>
    ({
        id: 'pool',
        chain: Chain.SEPOLIA,
        type: PrismaPoolType.WEIGHTED,
        version: 1,
        protocolVersion: 3,
        dynamicData: {
            totalLiquidity: 3650,
            protocolSwapFee: '0',
            protocolYieldFee: '0',
            aggregateSwapFee: '0.1',
            isInRecoveryMode: false,
        },
        ...overrides,
    }) as unknown as PoolAPRData;

describe('SwapFeeAprHandler', () => {
    beforeEach(() => {
        queryRaw.mockReset();
    });

    it('annualizes 24h swap and dynamic fees after the protocol fee', async () => {
        queryRaw.mockResolvedValue([{ poolId: 'pool', dynamic_fees_24h: 20, fees_24h: 10 }]);

        const items = await new SwapFeeAprHandler().calculateAprForPools([pool()]);

        expect(items.find((item) => item.type === 'SWAP_FEE_24H')?.apr).toBeCloseTo(0.9);
        expect(items.find((item) => item.type === 'DYNAMIC_SWAP_FEE_24H')?.apr).toBeCloseTo(1.8);
    });

    it('does not charge a protocol fee while the pool is in recovery mode', async () => {
        queryRaw.mockResolvedValue([{ poolId: 'pool', dynamic_fees_24h: 0, fees_24h: 10 }]);

        const items = await new SwapFeeAprHandler().calculateAprForPools([
            pool({
                dynamicData: {
                    totalLiquidity: 3650,
                    protocolSwapFee: '0',
                    protocolYieldFee: '0',
                    aggregateSwapFee: '0.5',
                    isInRecoveryMode: true,
                },
            }),
        ]);

        expect(items.find((item) => item.type === 'SWAP_FEE_24H')?.apr).toBeCloseTo(1);
    });

    it('uses the yield fee for a GyroE pool that is not protocol version 3, and aggregateSwapFee for v3 GyroE', async () => {
        queryRaw.mockResolvedValue([{ poolId: 'pool', dynamic_fees_24h: 0, fees_24h: 10 }]);

        const v2Items = await new SwapFeeAprHandler().calculateAprForPools([
            pool({
                type: PrismaPoolType.GYROE,
                version: 1,
                protocolVersion: 2,
                dynamicData: {
                    totalLiquidity: 3650,
                    protocolSwapFee: '0.9',
                    protocolYieldFee: '0.5',
                    aggregateSwapFee: '0',
                    isInRecoveryMode: false,
                },
            }),
        ]);

        expect(v2Items.find((item) => item.type === 'SWAP_FEE_24H')?.apr).toBeCloseTo(0.5);

        const v3Items = await new SwapFeeAprHandler().calculateAprForPools([
            pool({
                type: PrismaPoolType.GYROE,
                version: 2,
                protocolVersion: 3,
                dynamicData: {
                    totalLiquidity: 3650,
                    protocolSwapFee: '0',
                    protocolYieldFee: '0',
                    aggregateSwapFee: '0.2',
                    isInRecoveryMode: false,
                },
            }),
        ]);

        expect(v3Items.find((item) => item.type === 'SWAP_FEE_24H')?.apr).toBeCloseTo(0.8);
    });

    it('skips a pool with no swaps or no liquidity', async () => {
        queryRaw.mockResolvedValue([{ poolId: 'other', dynamic_fees_24h: 10, fees_24h: 10 }]);

        const missing = await new SwapFeeAprHandler().calculateAprForPools([pool()]);
        expect(missing).toEqual([]);

        queryRaw.mockResolvedValue([{ poolId: 'pool', dynamic_fees_24h: 10, fees_24h: 10 }]);
        const empty = await new SwapFeeAprHandler().calculateAprForPools([
            pool({
                dynamicData: {
                    totalLiquidity: 0,
                    protocolSwapFee: '0',
                    protocolYieldFee: '0',
                    aggregateSwapFee: '0',
                    isInRecoveryMode: false,
                },
            }),
        ]);

        expect(empty.find((item) => item.type === 'SWAP_FEE_24H')?.apr).toBe(0);
    });

    it('zeroes swap fee APR for dust-TVL pools below MIN_TVL_FOR_SWAP_FEE_APR and computes normally at or above the floor', async () => {
        queryRaw.mockResolvedValue([
            { poolId: 'drained-gyroe', dynamic_fees_24h: 0.9, fees_24h: 0.9 },
            { poolId: 'just-below-floor', dynamic_fees_24h: 1, fees_24h: 1 },
            { poolId: 'at-floor', dynamic_fees_24h: 0, fees_24h: 1 },
        ]);

        const items = await new SwapFeeAprHandler().calculateAprForPools([
            pool({
                id: 'drained-gyroe',
                chain: Chain.BASE,
                type: PrismaPoolType.GYROE,
                protocolVersion: 3,
                dynamicData: {
                    totalLiquidity: 5e-7,
                    protocolSwapFee: '0',
                    protocolYieldFee: '0',
                    aggregateSwapFee: '0.5',
                    isInRecoveryMode: false,
                },
            }),
            pool({
                id: 'just-below-floor',
                chain: Chain.BASE,
                dynamicData: {
                    totalLiquidity: MIN_TVL_FOR_SWAP_FEE_APR - 0.01,
                    protocolSwapFee: '0',
                    protocolYieldFee: '0',
                    aggregateSwapFee: '0',
                    isInRecoveryMode: false,
                },
            }),
            pool({
                id: 'at-floor',
                chain: Chain.BASE,
                dynamicData: {
                    totalLiquidity: MIN_TVL_FOR_SWAP_FEE_APR,
                    protocolSwapFee: '0',
                    protocolYieldFee: '0',
                    aggregateSwapFee: '0',
                    isInRecoveryMode: false,
                },
            }),
        ]);

        expect(items.find((item) => item.poolId === 'drained-gyroe' && item.type === 'SWAP_FEE_24H')?.apr).toBe(0);
        expect(items.find((item) => item.poolId === 'drained-gyroe' && item.type === 'DYNAMIC_SWAP_FEE_24H')?.apr).toBe(
            0,
        );
        expect(items.find((item) => item.poolId === 'just-below-floor' && item.type === 'SWAP_FEE_24H')?.apr).toBe(0);
        expect(items.find((item) => item.poolId === 'at-floor' && item.type === 'SWAP_FEE_24H')?.apr).toBeCloseTo(3.65);
    });

    it('handles PostgreSQL Prisma.Decimal fee sums, null dynamic fees, and empty pool inputs', async () => {
        expect(await new SwapFeeAprHandler().calculateAprForPools([])).toEqual([]);
        expect(queryRaw).not.toHaveBeenCalled();

        queryRaw.mockResolvedValue([{ poolId: 'pool', dynamic_fees_24h: null, fees_24h: new Prisma.Decimal('10') }]);

        const items = await new SwapFeeAprHandler().calculateAprForPools([pool()]);
        expect(items.find((item) => item.type === 'SWAP_FEE_24H')?.apr).toBeCloseTo(0.9);
        expect(items.find((item) => item.type === 'DYNAMIC_SWAP_FEE_24H')?.apr).toBe(0);
    });
});
