import { prisma } from '../../../prisma/prisma-client';
import { Chain, PrismaTokenCurrentPrice, PrismaTokenPrice } from '@prisma/client';
import moment from 'moment-timezone';
import { GqlTokenChartDataRange } from '../../../apps/api/gql/generated-schema';
import config from '../../../config';
import { addressesMatch } from '../../web3/addresses';

export class TokenPriceService {
    public async getCurrentTokenPrices(chains: Chain[]): Promise<PrismaTokenCurrentPrice[]> {
        const tokenPrices = await prisma.prismaTokenCurrentPrice.findMany({
            where: { chain: { in: chains } },
            orderBy: { timestamp: 'desc' },
        });

        // also add ETH price (0xeee..)
        this.addNativeEthPrice(chains, tokenPrices);

        return tokenPrices;
    }

    public async getTokenPricesForRange(
        tokenAddresses: string[],
        range: GqlTokenChartDataRange,
        chain: Chain,
    ): Promise<PrismaTokenPrice[]> {
        if (range === 'ALL') {
            const rawRecords = await prisma.$queryRaw<
                {
                    tokenAddress: string;
                    chain: Chain;
                    daily_timestamp: number;
                    price: number;
                }[]
            >`SELECT
                "tokenAddress",
                chain,
                FLOOR("timestamp" / 86400) * 86400 AS daily_timestamp,
                ROUND(AVG(price)::NUMERIC, 2) AS price
            FROM "PrismaTokenPrice"
            WHERE "tokenAddress" = ANY(${tokenAddresses})
            AND "chain" = ${chain}::"Chain"
            GROUP BY
                "tokenAddress",
                chain,
                FLOOR("timestamp" / 86400) * 86400
            ORDER BY
                daily_timestamp DESC`;

            const records = rawRecords.map((record) => ({
                ...record,
                timestamp: record.daily_timestamp,
                updatedAt: new Date(record.daily_timestamp * 1000),
                updatedBy: '',
                low: record.price, // not returned by the graphql query
                high: record.price, // not returned by the graphql query
                open: record.price, // not returned by the graphql query
                close: record.price, // not returned by the graphql query
            }));

            return records;
        }

        const startTimestamp = this.getStartTimestampFromRange(range);

        return prisma.prismaTokenPrice.findMany({
            where: { tokenAddress: { in: tokenAddresses }, timestamp: { gt: startTimestamp }, chain: chain },
            orderBy: { timestamp: 'asc' },
        });
    }

    private getStartTimestampFromRange(range: GqlTokenChartDataRange): number {
        switch (range) {
            case 'SEVEN_DAY':
                return moment().subtract(7, 'days').unix();
            case 'THIRTY_DAY':
                return moment().subtract(30, 'days').unix();
            case 'NINETY_DAY':
                return moment().subtract(90, 'days').unix();
            case 'ONE_HUNDRED_EIGHTY_DAY':
                return moment().subtract(180, 'days').unix();
            case 'ONE_YEAR':
                return moment().subtract(365, 'days').unix();
            default:
                return moment().subtract(7, 'days').unix();
        }
    }

    public async purgeOldTokenPricesForAllChains(): Promise<number> {
        // DATE(to_timestamp(timestamp)) will return the midnight timestamp. We'll delete all prices that are not midnight timestamps AND are older than 100 days.
        const deleted =
            await prisma.$executeRaw`DELETE FROM "PrismaTokenPrice" WHERE DATE(to_timestamp(timestamp)) != to_timestamp(timestamp) AND to_timestamp(timestamp) < CURRENT_DATE - INTERVAL '100 days'`;

        return deleted;
    }

    private addNativeEthPrice(chains: Chain[], tokenPrices: { tokenAddress: string; chain: Chain }[]) {
        for (const chain of chains) {
            const wethPrice = tokenPrices.find(
                (tokenPrice) =>
                    addressesMatch(tokenPrice.tokenAddress, config[chain].weth.address) && tokenPrice.chain === chain,
            );

            if (wethPrice) {
                tokenPrices.push({
                    ...wethPrice,
                    tokenAddress: config[chain].eth.address,
                });
            }
        }
    }
}
