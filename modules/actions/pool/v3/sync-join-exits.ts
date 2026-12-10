import { Chain } from '@prisma/client';
import { prisma } from '../../../../prisma/prisma-client';
import { logger } from '../../../common/logger';
import { V3VaultSubgraphClient } from '../../../sources/subgraphs';
import { joinExitsUsd } from '../../../sources/enrichers/join-exits-usd';
import { joinExitV3Transformer } from '../../../sources/transformers/join-exit-v3-transformer';
import { eventsRepository, EventStoreRepository, LatestEventRepository } from '../../../repositories/events';
import { getLastSyncedBlock, upsertLastSyncedBlock } from '../../last-synced-block';

/**
 * Get the join and exit events from the subgraph and store them in the database
 *
 * @param vaultSubgraphClient
 */
export const syncJoinExits = async (
    vaultSubgraphClient: V3VaultSubgraphClient,
    chain: Chain,
    eventRepo: LatestEventRepository & EventStoreRepository = eventsRepository,
): Promise<string[]> => {
    const lastSyncedBlock = await getLastSyncedBlock(chain, 'JOIN_EXITS_V3');

    // Get events
    const addRemoves = await vaultSubgraphClient.getAddRemovesFromBlock(lastSyncedBlock);

    // Prepare DB entries
    const dbEntries = await joinExitV3Transformer(addRemoves, chain);
    if (dbEntries.length === 0) return [];

    // Enrich with USD values
    const dbEntriesWithUsd = await joinExitsUsd(dbEntries, chain);

    await eventRepo.storeEvents(dbEntriesWithUsd);

    // Self-healing guard: if POOLS_V3 already moved past a newly ingested ADD/REMOVE
    // without syncing that pool at or after the event block, flag it for resync.
    const poolsV3LastSyncedBlock = await getLastSyncedBlock(chain, 'POOLS_V3');
    const latestPassedEventBlockByPool = new Map<string, number>();
    for (const entry of dbEntriesWithUsd) {
        if (entry.blockNumber <= poolsV3LastSyncedBlock) {
            const poolId = entry.poolId.toLowerCase();
            const prev = latestPassedEventBlockByPool.get(poolId);
            if (prev === undefined || entry.blockNumber > prev) {
                latestPassedEventBlockByPool.set(poolId, entry.blockNumber);
            }
        }
    }

    if (latestPassedEventBlockByPool.size > 0) {
        const dynamicData = await prisma.prismaPoolDynamicData.findMany({
            where: {
                chain,
                poolId: { in: Array.from(latestPassedEventBlockByPool.keys()) },
                pendingResync: false,
            },
            select: { poolId: true, blockNumber: true },
        });
        const stalePoolIds = dynamicData
            .filter((row) => {
                const eventBlock = latestPassedEventBlockByPool.get(row.poolId.toLowerCase());
                return eventBlock !== undefined && row.blockNumber < eventBlock;
            })
            .map((row) => row.poolId);

        if (stalePoolIds.length > 0) {
            await prisma.prismaPoolDynamicData.updateMany({
                where: { chain, poolId: { in: stalePoolIds }, pendingResync: false },
                data: { pendingResync: true },
            });
            logger.warn('Flagged stale pools for resync after missed join/exit event', {
                event: 'join-exit-resync-guard',
                chain,
                poolsV3LastSyncedBlock,
                flaggedPools: stalePoolIds.length,
                poolIds: stalePoolIds.slice(0, 5),
            });
        }
    }

    // Store last block
    if (dbEntriesWithUsd.length === 0) return [];
    const lastBlockNumber = dbEntriesWithUsd.reduce(
        (max, entry) => Math.max(max, entry.blockNumber),
        dbEntriesWithUsd[0].blockNumber,
    );
    await upsertLastSyncedBlock(chain, 'JOIN_EXITS_V3', lastBlockNumber);

    return dbEntries.map((entry) => entry.id);
};
