import { Chain, PrismaLastBlockSyncedCategory } from '@prisma/client';
import { prisma } from '../../../../../prisma/prisma-client';
import { zeroAddress } from 'viem';
import _ from 'lodash';
import { balancesToDb } from './balances-to-db';
import { getLastSyncedBlock } from '../../../../actions/last-synced-block';
import config, { BALANCES_SYNC_BLOCKS_MARGIN } from '../../../../../config';
import { UserBalancesSubgraphClient } from '../../../../sources/subgraphs/types';
import { getViemClient } from '../../../../sources/viem-client';
import { logger } from '../../../../common/logger';

/**
 *
 * @param poolIds needs a list of pools existing in the DB, some are deleted, like Linear pools
 * @param subgraphClient implementing lastSyncedBlock and getAllPoolSharesWithBalance
 * @param chain
 * @param syncCategory used to store the last synced block in the DB based on the category, skipping the sync block when not provided
 * @returns the number of blocks synced (or the subgraph's last indexed block when syncCategory is omitted; 0 if skipped or persistence failed)
 */
export const syncBptBalancesFromSubgraph = async (
    poolIds: string[],
    subgraphClient: UserBalancesSubgraphClient,
    chain: Chain,
    syncCategory?: PrismaLastBlockSyncedCategory,
) => {
    // Must have poolIds to sync
    if (poolIds.length === 0) {
        return 0;
    }

    // endBlock is the latest synced block on the subgraph
    const endBlock = await subgraphClient.lastSyncedBlock();

    // Only enforce the per-chain lag threshold for incremental category syncs (which fall back to RPC);
    // initial pool backfills from addPoolsV3 pass syncCategory = undefined and must not abort after pool insert.
    if (syncCategory) {
        const viemClient = getViemClient(chain);
        const latestBlock = await viemClient.getBlockNumber();
        const acceptableLag = config[chain]?.acceptableSGLag ?? 60;
        const lag = Number(latestBlock) - endBlock;
        if (lag > acceptableLag) {
            throw new Error(
                `syncBptBalancesFromSubgraph ${syncCategory} on ${chain} subgraph lagging behind by ${lag} blocks (acceptable: ${acceptableLag})`,
            );
        }
    }

    // Get the balances synced block from the DB
    const startBlock = syncCategory ? await getLastSyncedBlock(chain, syncCategory) : 0;
    const fromBlock = Math.max(startBlock - BALANCES_SYNC_BLOCKS_MARGIN, 1);
    const poolShares = await subgraphClient.getAllPoolSharesWithBalance(poolIds, [zeroAddress], fromBlock);
    const operations = balancesToDb(poolShares, chain, endBlock, syncCategory);
    if (operations.length > 0) {
        try {
            await prisma.$transaction(operations);
        } catch (e: any) {
            logger.error('Failed to persist BPT balances from subgraph', { chain, syncCategory, err: e });
            return 0;
        }
    }

    return endBlock - startBlock;
};
