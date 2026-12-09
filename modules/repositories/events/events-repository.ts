import { Prisma, Chain, PoolEventType } from '@prisma/client';
import { prisma } from '../../../prisma/prisma-client';
import { JoinExitEvent, SwapEvent } from '../../../prisma/prisma-types';
import type { RawQueryClient, SwapStats } from './types';
import { daysAgo, now } from '../../common/time';
import { DEFAULT_MAX_SKIP, validateBoundedInt } from '../../common/query-validation';
import { normalizeAddress } from '../../web3/addresses';

const orderBy: Prisma.PrismaPoolEventOrderByWithRelationInput[] = [
    { blockTimestamp: 'desc' },
    { blockNumber: 'desc' },
    { logIndex: 'desc' },
];

export const eventsRepository = {
    getEvents: async ({
        chain,
        poolId,
        poolIdIn,
        eventType,
        eventTypeIn,
        userAddress,
        limit,
        offset,
    }: {
        chain: Chain;
        poolId?: string;
        poolIdIn?: string[];
        eventType?: PoolEventType;
        eventTypeIn?: PoolEventType[];
        userAddress?: string;
        limit?: number;
        offset?: number;
    }): Promise<(SwapEvent | JoinExitEvent)[]> => {
        limit = validateBoundedInt(limit, 'limit', 0, 1000) ?? 1000;
        offset = validateBoundedInt(offset, 'offset', 0, DEFAULT_MAX_SKIP) ?? 0;

        const normalizedPoolIds = poolIdIn?.filter(Boolean).map((id) => normalizeAddress(id));
        const normalizedTypes = eventTypeIn?.filter(Boolean);

        const where: Prisma.PrismaPoolEventWhereInput = {
            chain,
            ...(poolId
                ? { poolId: normalizeAddress(poolId) }
                : normalizedPoolIds && normalizedPoolIds.length === 1
                  ? { poolId: normalizedPoolIds[0] }
                  : normalizedPoolIds && normalizedPoolIds.length > 1
                    ? { poolId: { in: normalizedPoolIds } }
                    : {}),
            ...(userAddress ? { userAddress: normalizeAddress(userAddress) } : {}),
            ...(eventType
                ? { type: eventType }
                : normalizedTypes && normalizedTypes.length === 1
                  ? { type: normalizedTypes[0] }
                  : normalizedTypes && normalizedTypes.length > 1
                    ? { type: { in: normalizedTypes } }
                    : {}),
        };

        const dbEvents = await prisma.prismaPoolEvent.findMany({
            where,
            take: limit,
            skip: offset,
            orderBy,
        });

        const results = dbEvents.map((event) =>
            event.type === 'SWAP' ? (event as SwapEvent) : (event as JoinExitEvent),
        );

        return results;
    },
    getLatestEvent: async ({
        chain,
        protocolVersion,
        types,
        timestamp,
        block,
        poolId,
    }: {
        chain: Chain;
        protocolVersion?: number;
        types?: PoolEventType[];
        timestamp?: number;
        block?: number;
        poolId?: string;
    }) => {
        if (timestamp && (timestamp < 0 || timestamp > now() || timestamp < now() - 3 * 365 * 24 * 60 * 60)) {
            throw new Error(`Invalid timestamp ${timestamp}`);
        }

        const where: Prisma.PrismaPoolEventWhereInput = {
            chain,
            ...(protocolVersion ? { protocolVersion } : {}),
            ...(timestamp ? { blockTimestamp: { lte: timestamp } } : {}),
            ...(block ? { blockNumber: { lte: block } } : {}),
            ...(poolId ? { poolId } : {}),
        };

        if (!types) {
            types = ['EXIT', 'JOIN', 'SWAP'];
        }

        // To use the index properly, query must have a type
        // Get events for all types separately and match which one is the latest
        const events = await Promise.all(
            types.map(async (type) =>
                prisma.prismaPoolEvent.findFirst({
                    where: {
                        ...where,
                        type,
                    },
                    orderBy,
                }),
            ),
        );

        const sortedEvents = events
            .filter((event): event is NonNullable<typeof event> => event !== null)
            .sort((a, b) => b.blockNumber - a.blockNumber);

        const latestEvent = sortedEvents[0] || null;

        if (!latestEvent) {
            return null;
        }

        return latestEvent.type === 'SWAP' ? (latestEvent as SwapEvent) : (latestEvent as JoinExitEvent);
    },
    getDailySwapsStats: async (
        chain: Chain,
        since: number,
        until?: number,
        poolIds?: string[],
        db: RawQueryClient = prisma,
    ) => {
        if (since < 0 || since > now()) {
            throw new Error(`Invalid timestamp for since ${since}`);
        }
        if (until && (until < 0 || until < since)) {
            throw new Error(`Invalid timestamp for until ${until}`);
        }

        const untilCondition = until ? Prisma.sql`AND "blockTimestamp" <= ${until}` : Prisma.empty;
        const poolCondition =
            poolIds && poolIds.length > 0 && poolIds.length < 30
                ? Prisma.sql`AND "poolId" = ANY(${poolIds})`
                : Prisma.empty;

        const query = Prisma.sql`
          SELECT
            extract(epoch from date_trunc('day', to_timestamp("blockTimestamp")))::int AS timestamp,
            "poolId",
            SUM("valueUSD") AS volume24h,
            SUM((payload->'fee'->>'valueUSD')::numeric) AS fees24h,
            SUM((payload->'surplus'->>'valueUSD')::numeric) AS surplus24h,
            MAX("blockNumber") AS "latestBlockNumber",
            count(*) AS "swapsCount"
          FROM "PartitionedPoolEvent"
          WHERE
            "blockTimestamp" >= ${since}
            ${untilCondition}
            AND chain = ${chain}::"Chain"
            AND type = 'SWAP'
            ${poolCondition}
          GROUP BY 1, 2`;

        const result = await db.$queryRaw(query);

        return result as {
            timestamp: number;
            poolId: string;
            volume24h: number;
            fees24h: number;
            surplus24h: number;
            swapsCount: bigint;
            latestBlockNumber: number;
        }[];
    },
    getSwapStats: async ({
        chain,
        poolIds,
        since,
        until,
        db = prisma,
    }: {
        chain: Chain;
        poolIds?: string[];
        since: number;
        until?: number;
        db?: RawQueryClient;
    }) => {
        if (since < 0 || since > now() || since < now() - 3 * 365 * 24 * 60 * 60) {
            throw new Error(`Invalid timestamp for since ${since}`);
        }
        if (until && (until < 0 || until < since)) {
            throw new Error(`Invalid timestamp for until ${until}`);
        }

        const untilCondition = until ? Prisma.sql`AND "blockTimestamp" <= ${until}` : Prisma.empty;
        const poolCondition =
            poolIds && poolIds.length > 0 && poolIds.length < 30
                ? Prisma.sql`AND "poolId" = ANY(${poolIds})`
                : Prisma.empty;

        const query = Prisma.sql`
          SELECT
            "poolId",
            SUM("valueUSD") AS volume,
            SUM((payload->'fee'->>'valueUSD')::numeric) AS fees,
            SUM((payload->'dynamicFee'->>'valueUSD')::numeric) AS "dynamicFees",
            SUM((payload->'surplus'->>'valueUSD')::numeric) AS surplus,
            MAX("blockNumber") AS "latestBlockNumber",
            count(*) AS "swapsCount"
          FROM "PartitionedPoolEvent"
          WHERE
            "blockTimestamp" >= ${since}
            ${untilCondition}
            AND chain = ${chain}::"Chain"
            AND type = 'SWAP'
            ${poolCondition}
          GROUP BY 1`;

        const stats = await db.$queryRaw<SwapStats[]>(query);

        return stats;
    },
    getDailyBlockNumbers: async (chain: Chain, days: number) => {
        const since = daysAgo(days);
        const blocks = await prisma.$queryRaw<{ timestamp: number; number: number }[]>(Prisma.sql`
            SELECT
                ("blockTimestamp"/86400)::INTEGER * 86400 as timestamp,
                MIN("blockNumber") as number
            FROM "PartitionedPoolEvent"
            WHERE chain = ${chain}::"Chain"
            AND type = 'SWAP'
            AND "blockTimestamp" >= ${since}
            GROUP BY 1
            ORDER BY 1 DESC`);

        return blocks;
    },
    getSwapsForPricing: async (chain: Chain) => {
        const swaps = await prisma.prismaPoolEvent.findMany({
            select: { payload: true },
            where: {
                chain,
                type: 'SWAP',
                blockTimestamp: { gt: now() - 900 }, // only search for the last 15 minutes
            },
            orderBy,
        });

        return swaps as SwapEvent[];
    },
    storeEvents: async (events: (SwapEvent | JoinExitEvent)[]) => {
        await prisma.prismaPoolEvent.createMany({
            skipDuplicates: true,
            data: events,
        });

        return true;
    },
};
