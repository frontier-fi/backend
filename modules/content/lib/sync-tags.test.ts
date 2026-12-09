import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Chain } from '@prisma/client';

const { mockPoolFindMany, mockPoolUpdate, mockAprItemFindMany, mockTransaction, mockClearSorPoolsCache } = vi.hoisted(
    () => ({
        mockPoolFindMany: vi.fn(),
        mockPoolUpdate: vi.fn((args: unknown) => args),
        mockAprItemFindMany: vi.fn(),
        mockTransaction: vi.fn(),
        mockClearSorPoolsCache: vi.fn(),
    }),
);

vi.mock('../../sor/utils/data', () => ({
    clearSorPoolsCache: mockClearSorPoolsCache,
}));

vi.mock('../../../prisma/prisma-client', () => ({
    prisma: {
        prismaPool: {
            findMany: mockPoolFindMany,
            update: mockPoolUpdate,
        },
        prismaPoolAprItem: {
            findMany: mockAprItemFindMany,
        },
        $transaction: mockTransaction,
    },
}));

import { syncTags } from './sync-tags';

const UNCONFIGURED_CHAIN_ID = '999999';

describe('syncTags', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockAprItemFindMany.mockResolvedValue([]);
        mockPoolFindMany.mockResolvedValue([]);
        mockTransaction.mockResolvedValue([]);
    });

    it('skips unconfigured chainIds instead of querying prismaPool with chain: undefined', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(async (url: string) => {
                if (url.includes('pools/tags')) {
                    return {
                        ok: true,
                        json: async () => [
                            {
                                id: 'test_tag',
                                pools: [],
                                tokens: {
                                    [UNCONFIGURED_CHAIN_ID]: ['0x1111111111111111111111111111111111111111'],
                                    '11155111': ['0x2222222222222222222222222222222222222222'],
                                },
                            },
                        ],
                    };
                }
                if (url.includes('erc4626')) {
                    return {
                        ok: true,
                        json: async () => [
                            {
                                id: 'erc4626_aave',
                                addresses: {
                                    [UNCONFIGURED_CHAIN_ID]: ['0x3333333333333333333333333333333333333333'],
                                    '11155111': ['0xde46e43f46ff74a23a65ebb0580cbe3dfe684a17'],
                                },
                            },
                        ],
                    };
                }
                return {
                    ok: true,
                    json: async () => [
                        {
                            id: 'hooks_stablesurge',
                            addresses: {
                                [UNCONFIGURED_CHAIN_ID]: ['0x4444444444444444444444444444444444444444'],
                                '11155111': ['0x5555555555555555555555555555555555555555'],
                            },
                        },
                    ],
                };
            }),
        );

        await syncTags();

        const findManyCallsWithChain = mockPoolFindMany.mock.calls
            .map(([arg]) => arg?.where)
            .filter((where) => where && 'chain' in where);

        expect(findManyCallsWithChain).toHaveLength(2);
        for (const where of findManyCallsWithChain) {
            expect(where.chain).toBe(Chain.SEPOLIA);
        }
        expect(mockClearSorPoolsCache).not.toHaveBeenCalled();
    });

    it('invalidates the SOR pools cache when pool categories change (e.g. BLACK_LISTED added)', async () => {
        const poolId = '0x1111111111111111111111111111111111111111';
        vi.stubGlobal(
            'fetch',
            vi.fn(async (url: string) => {
                if (url.includes('pools/tags')) {
                    return {
                        ok: true,
                        json: async () => [{ id: 'BLACKLISTED', pools: [poolId], tokens: {} }],
                    };
                }
                return { ok: true, json: async () => [] };
            }),
        );
        mockPoolFindMany
            .mockResolvedValueOnce([]) // getPoolHookTags
            .mockResolvedValueOnce([{ chain: Chain.BASE, id: poolId, categories: [] }]); // dbPools

        await syncTags();

        expect(mockPoolUpdate).toHaveBeenCalledWith({
            where: { id_chain: { id: poolId, chain: Chain.BASE } },
            data: { categories: ['BLACK_LISTED'] },
        });
        expect(mockTransaction).toHaveBeenCalledTimes(1);
        expect(mockClearSorPoolsCache).toHaveBeenCalledTimes(1);
    });
});
