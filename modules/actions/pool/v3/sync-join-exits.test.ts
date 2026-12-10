import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Chain, PoolEventType } from '@prisma/client';

const {
    mockGetLastSyncedBlock,
    mockUpsertLastSyncedBlock,
    mockJoinExitsUsd,
    mockDynamicDataFindMany,
    mockDynamicDataUpdateMany,
} = vi.hoisted(() => ({
    mockGetLastSyncedBlock: vi.fn(),
    mockUpsertLastSyncedBlock: vi.fn(),
    mockJoinExitsUsd: vi.fn(),
    mockDynamicDataFindMany: vi.fn(),
    mockDynamicDataUpdateMany: vi.fn(),
}));

vi.mock('../../../../prisma/prisma-client', () => ({
    prisma: {
        prismaPoolDynamicData: {
            findMany: mockDynamicDataFindMany,
            updateMany: mockDynamicDataUpdateMany,
        },
    },
}));

vi.mock('../../last-synced-block', () => ({
    getLastSyncedBlock: mockGetLastSyncedBlock,
    upsertLastSyncedBlock: mockUpsertLastSyncedBlock,
}));

vi.mock('../../../sources/enrichers/join-exits-usd', () => ({
    joinExitsUsd: mockJoinExitsUsd,
}));

import { syncJoinExits } from './sync-join-exits';
import { logger } from '../../../common/logger';
import { V3VaultSubgraphClient } from '../../../sources/subgraphs';
import { EventStoreRepository, LatestEventRepository } from '../../../repositories/events';

const makeAddRemove = (overrides: { id: string; poolId: string; blockNumber: number; type?: 'Add' | 'Remove' }) => ({
    id: overrides.id,
    type: overrides.type ?? 'Remove',
    transactionHash: `0xtx-${overrides.id}`,
    user: '0xuser1',
    blockNumber: String(overrides.blockNumber),
    blockTimestamp: '1700000000',
    logIndex: '1',
    amounts: ['1.5'],
    pool: {
        id: overrides.poolId,
        tokens: [{ address: '0xtoken1', index: 0 }],
    },
});

describe('syncJoinExits', () => {
    const mockStoreEvents = vi.fn();
    const mockEventRepo = {
        storeEvents: mockStoreEvents,
        getLatestEvent: vi.fn(),
    } as unknown as LatestEventRepository & EventStoreRepository;

    beforeEach(() => {
        vi.clearAllMocks();
        mockJoinExitsUsd.mockImplementation(async (entries: unknown[]) => entries);
        mockStoreEvents.mockResolvedValue(true);
        mockDynamicDataFindMany.mockResolvedValue([]);
        mockDynamicDataUpdateMany.mockResolvedValue({ count: 0 });
    });

    it('flags pools with pendingResync when POOLS_V3 has already passed an ADD/REMOVE block that dynamic data missed', async () => {
        const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
        const vaultSubgraphClient = {
            getAddRemovesFromBlock: vi
                .fn()
                .mockResolvedValue([
                    makeAddRemove({ id: 'evt-stale', poolId: '0xPoolStale', blockNumber: 68_178_797 }),
                    makeAddRemove({ id: 'evt-synced', poolId: '0xpoolsynced', blockNumber: 68_178_790 }),
                    makeAddRemove({ id: 'evt-future', poolId: '0xpoolfuture', blockNumber: 68_178_950 }),
                ]),
        } as unknown as V3VaultSubgraphClient;

        mockGetLastSyncedBlock.mockImplementation(async (_chain: Chain, category: string) => {
            if (category === 'JOIN_EXITS_V3') return 68_178_000;
            if (category === 'POOLS_V3') return 68_178_900;
            return 1;
        });

        mockDynamicDataFindMany.mockResolvedValue([
            // Stale: last synced before the REMOVE at 68_178_797
            { poolId: '0xpoolstale', blockNumber: 68_178_400 },
            // Healthy: already synced at or after 68_178_790
            { poolId: '0xpoolsynced', blockNumber: 68_178_850 },
        ]);
        mockDynamicDataUpdateMany.mockResolvedValue({ count: 1 });

        const ids = await syncJoinExits(vaultSubgraphClient, Chain.BASE, mockEventRepo);

        expect(ids).toEqual(['evt-stale', 'evt-synced', 'evt-future']);
        expect(mockStoreEvents).toHaveBeenCalledWith(
            expect.arrayContaining([
                expect.objectContaining({ id: 'evt-stale', type: PoolEventType.EXIT, blockNumber: 68_178_797 }),
            ]),
        );
        expect(mockDynamicDataFindMany).toHaveBeenCalledWith({
            where: {
                chain: Chain.BASE,
                poolId: { in: ['0xpoolstale', '0xpoolsynced'] },
                pendingResync: false,
            },
            select: { poolId: true, blockNumber: true },
        });
        expect(mockDynamicDataUpdateMany).toHaveBeenCalledWith({
            where: { chain: Chain.BASE, poolId: { in: ['0xpoolstale'] }, pendingResync: false },
            data: { pendingResync: true },
        });
        expect(warn).toHaveBeenCalledWith('Flagged stale pools for resync after missed join/exit event', {
            event: 'join-exit-resync-guard',
            chain: Chain.BASE,
            poolsV3LastSyncedBlock: 68_178_900,
            flaggedPools: 1,
            poolIds: ['0xpoolstale'],
        });
        expect(mockUpsertLastSyncedBlock).toHaveBeenCalledWith(Chain.BASE, 'JOIN_EXITS_V3', 68_178_950);
        warn.mockRestore();
    });

    it('uses the highest passed event block per pool and skips pendingResync updates when all pools are caught up', async () => {
        const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
        const vaultSubgraphClient = {
            getAddRemovesFromBlock: vi
                .fn()
                .mockResolvedValue([
                    makeAddRemove({ id: 'evt-1', poolId: '0xpool1', blockNumber: 1000, type: 'Add' }),
                    makeAddRemove({ id: 'evt-2', poolId: '0xpool1', blockNumber: 1050, type: 'Remove' }),
                ]),
        } as unknown as V3VaultSubgraphClient;

        mockGetLastSyncedBlock.mockImplementation(async (_chain: Chain, category: string) => {
            if (category === 'JOIN_EXITS_V3') return 900;
            if (category === 'POOLS_V3') return 1100;
            return 1;
        });

        mockDynamicDataFindMany.mockResolvedValue([{ poolId: '0xpool1', blockNumber: 1050 }]);

        await syncJoinExits(vaultSubgraphClient, Chain.BASE, mockEventRepo);

        expect(mockDynamicDataUpdateMany).not.toHaveBeenCalled();
        expect(warn).not.toHaveBeenCalled();
        expect(mockUpsertLastSyncedBlock).toHaveBeenCalledWith(Chain.BASE, 'JOIN_EXITS_V3', 1050);

        // If dynamic data was only synced at 1020 (after evt-1 but before evt-2), it must be flagged.
        mockDynamicDataFindMany.mockResolvedValueOnce([{ poolId: '0xpool1', blockNumber: 1020 }]);
        await syncJoinExits(vaultSubgraphClient, Chain.BASE, mockEventRepo);
        expect(mockDynamicDataUpdateMany).toHaveBeenCalledWith({
            where: { chain: Chain.BASE, poolId: { in: ['0xpool1'] }, pendingResync: false },
            data: { pendingResync: true },
        });
        warn.mockRestore();
    });

    it('does not query dynamic data when all ingested events are ahead of the POOLS_V3 checkpoint', async () => {
        const vaultSubgraphClient = {
            getAddRemovesFromBlock: vi
                .fn()
                .mockResolvedValue([makeAddRemove({ id: 'evt-1', poolId: '0xpool1', blockNumber: 2000 })]),
        } as unknown as V3VaultSubgraphClient;

        mockGetLastSyncedBlock.mockImplementation(async (_chain: Chain, category: string) => {
            if (category === 'JOIN_EXITS_V3') return 1500;
            if (category === 'POOLS_V3') return 1999;
            return 1;
        });

        await syncJoinExits(vaultSubgraphClient, Chain.BASE, mockEventRepo);

        expect(mockDynamicDataFindMany).not.toHaveBeenCalled();
        expect(mockDynamicDataUpdateMany).not.toHaveBeenCalled();
        expect(mockUpsertLastSyncedBlock).toHaveBeenCalledWith(Chain.BASE, 'JOIN_EXITS_V3', 2000);
    });
});
