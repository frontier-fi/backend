import { Prisma, PrismaErc4626ReviewData, PrismaPriceRateProviderData, PrismaTokenType } from '@prisma/client';
import { prisma } from '../../../prisma/prisma-client';
import { HookData } from '../../../prisma/prisma-types';
import {
    GqlChain,
    GqlPoolAggregator,
    QueryAggregatorPoolsArgs,
    LiquidityManagement,
} from '../../../apps/api/gql/generated-schema';
import _ from 'lodash';
import { EclpData, resolveStableAmp, StableData } from '../subgraph-pool';
import { mapHookToGqlHook } from '../../sources/transformers';
import { chainToChainId } from '../../../config/chain-id-to-chain';
import { zeroAddress } from 'viem';
import { validateNonNegativeFloat, validatePagination, validateTimestampRange } from '../../common/query-validation';

const aggregatorPrismaValidator = Prisma.validator<Prisma.PrismaPoolDefaultArgs>()({
    include: {
        dynamicData: true,
        tokens: {
            include: {
                token: {
                    include: {
                        types: true,
                    },
                },
            },
        },
        // allTokens: true,
    },
});

type AggregatorPrismaSchema = Prisma.PrismaPoolGetPayload<typeof aggregatorPrismaValidator>;

const aggregatorPrismaPoolTokenValidator = Prisma.validator<Prisma.PrismaPoolTokenDefaultArgs>()({
    include: {
        token: {
            include: {
                types: true,
            },
        },
    },
});

type AggregatorPrismaPoolTokenSchema = Prisma.PrismaPoolTokenGetPayload<typeof aggregatorPrismaPoolTokenValidator>;

const tokenWithTypes = Prisma.validator<Prisma.PrismaTokenDefaultArgs>()({
    include: {
        types: true,
    },
});

type TokenWithTypes = Prisma.PrismaTokenGetPayload<typeof tokenWithTypes>;

export class PoolAggregatorLoader {
    public async aggregatorPools(args: QueryAggregatorPoolsArgs): Promise<GqlPoolAggregator[]> {
        const { first, skip } = validatePagination(args);
        const minTvl = validateNonNegativeFloat(args.where?.minTvl, 'minTvl');
        validateTimestampRange(args.where?.createTime, 'createTime');

        const baseQuery: Prisma.PrismaPoolFindManyArgs = {
            take: first,
            skip,
            orderBy: {
                dynamicData: {
                    totalLiquidity: 'desc',
                },
            },
        };

        const where: Prisma.PrismaPoolWhereInput = {
            id: {
                in: args.where?.idIn?.map((id) => id.toLowerCase()) || undefined,
            },
            chain: {
                in: args.where?.chainIn || undefined,
            },
            protocolVersion: {
                in: args.where?.protocolVersionIn || undefined,
            },
            type: {
                in: args.where?.poolTypeIn || undefined,
            },
            dynamicData: {
                swapEnabled: true,
                isPaused: false,
                isInRecoveryMode: false,
                totalSharesNum: {
                    gt: 0.000000000001,
                },
                ...(minTvl !== undefined
                    ? {
                          totalLiquidity: {
                              gte: minTvl,
                          },
                      }
                    : {}),
            },
            NOT: {
                categories: {
                    has: 'BLACK_LISTED',
                },
            },
            ...(args.where?.tokensIn
                ? {
                      AND: args.where.tokensIn.map((token) => ({
                          allTokens: {
                              some: {
                                  token: /^0x[0-9a-fA-F]{40}$/.test(token)
                                      ? {
                                            address: {
                                                equals: token.toLowerCase(),
                                            },
                                        }
                                      : {
                                            symbol: {
                                                contains: token,
                                                mode: 'insensitive' as const,
                                            },
                                        },
                              },
                          },
                      })),
                  }
                : {}),
        };

        // Get all the tokens for the chain - most likely scenario is client is fetching the chain information
        const [dbTokens, dbTypes, erc4626ReviewData, rateProviderData] = await Promise.all([
            prisma.prismaToken.findMany({
                where: {
                    ...(args.where?.chainIn ? { chain: { in: args.where?.chainIn } } : {}),
                },
            }),
            prisma.prismaTokenType.findMany({
                where: {
                    ...(args.where?.chainIn ? { chain: { in: args.where?.chainIn } } : {}),
                },
            }),
            prisma.prismaErc4626ReviewData.findMany({
                where: {
                    chain: {
                        in: args.where?.chainIn || undefined,
                    },
                },
            }),
            prisma.prismaPriceRateProviderData.findMany({
                where: {
                    chain: {
                        in: args.where?.chainIn || undefined,
                    },
                },
            }),
        ]);

        const typesMap = dbTypes.reduce(
            (agg, item) => {
                agg[`${item.chain}-${item.tokenAddress}`] ||= [];
                agg[`${item.chain}-${item.tokenAddress}`].push(item);
                return agg;
            },
            {} as Record<string, PrismaTokenType[]>,
        );

        const tokensMap = Object.fromEntries(
            dbTokens.map((token) => [
                `${token.chain}-${token.address}`,
                { ...token, types: typesMap[`${token.chain}-${token.address}`] },
            ]),
        );

        const pools = await prisma.prismaPool
            .findMany({
                ...baseQuery,
                where,
                include: {
                    dynamicData: true,
                    tokens: { orderBy: [{ index: 'asc' }] },
                    ...(args.where?.tokensIn
                        ? {
                              allTokens: true,
                          }
                        : {}),
                },
            })
            .then((pools) =>
                pools.map((pool) => ({
                    ...pool,
                    tokens: pool.tokens.map((token) => ({
                        ...token,
                        token: tokensMap[`${token.chain}-${token.address}`],
                    })),
                })),
            );
        // const [dbPools, dbPoolTokens, dbDynamicData] = await Promise.all([
        //     prisma.prismaPool.findMany({
        //         where: poolsWhere,
        //     }),
        //     prisma.prismaPoolToken
        //         .findMany({
        //             where: {
        //                 chain: poolsWhere.chain,
        //             },
        //         })
        //         .then((records) =>
        //             records.map((token) => ({ ...token, token: tokensMap[`${token.chain}-${token.address}`] })),
        //         )
        //         .then((records) =>
        //             records.reduce(
        //                 (acc, token) => {
        //                     const key = `${token.poolId}-${token.chain}`;
        //                     if (!acc[key]) {
        //                         acc[key] = [];
        //                     }
        //                     acc[key].push(token);
        //                     return acc;
        //                 },
        //                 {} as Record<string, AggregatorPrismaPoolTokenSchema[]>,
        //             ),
        //         ),
        //     prisma.prismaPoolDynamicData
        //         .findMany({
        //             where: dynamicDataWhere,
        //         })
        //         .then((records) => Object.fromEntries(records.map((pool) => [`${pool.id}-${pool.chain}`, pool]))),
        // ]);

        // // Merge pools with dynamic data, only including pools that have matching dynamic data
        // const pools = dbPools
        //     .map((pool) => {
        //         const dynamicData = dbDynamicData[`${pool.id}-${pool.chain}`];
        //         const tokens = dbPoolTokens[`${pool.id}-${pool.chain}`];
        //         if (!dynamicData) {
        //             return null;
        //         }
        //         return {
        //             ...pool,
        //             dynamicData,
        //             tokens,
        //         };
        //     })
        //     .filter((pool): pool is NonNullable<typeof pool> => pool !== null);

        // Get review data
        const erc4626ReviewDataMap = Object.fromEntries(
            erc4626ReviewData.map((data) => [`${data.chain}-${data.erc4626Address}`, data]),
        );

        // Get rateproviderdata data
        const rateproviderDataMap = Object.fromEntries(
            rateProviderData.map((data) => [`${data.chain}-${data.rateProviderAddress.toLowerCase()}`, data]),
        );

        const gqlPools = pools.map((pool) =>
            this.mapPoolToAggregatorPool(pool, tokensMap, erc4626ReviewDataMap, rateproviderDataMap),
        );
        const filteredPools = [];

        for (const mappedPool of gqlPools) {
            if (mappedPool.hook) {
                if (!args.where?.includeHooks || !args.where.includeHooks.includes(mappedPool.hook.type)) {
                    continue;
                }
            }

            // filter out pools that have a rateprovider without a reviewed safe verdict
            if (
                mappedPool.poolTokens.some(
                    (token) =>
                        token.priceRateProvider &&
                        token.priceRateProvider !== zeroAddress &&
                        (!token.priceRateProviderData?.reviewed || token.priceRateProviderData.summary !== 'safe'),
                )
            ) {
                continue;
            }

            // filter out V3 pools whose pool address or any pool token is tagged BLOCKED_V3 (matches SOR)
            if (
                mappedPool.protocolVersion === 3 &&
                (typesMap[`${mappedPool.chain}-${mappedPool.address.toLowerCase()}`]?.some(
                    (t) => t.type === 'BLOCKED_V3',
                ) ||
                    mappedPool.poolTokens.some((token) => !token.isAllowed))
            ) {
                continue;
            }

            filteredPools.push(mappedPool);
        }

        return filteredPools;
    }

    private mapPoolToAggregatorPool(
        pool: AggregatorPrismaSchema,
        underlyingMap: Record<string, TokenWithTypes>,
        erc4626ReviewMap: Record<string, PrismaErc4626ReviewData>,
        rateproviderDataMap: Record<string, PrismaPriceRateProviderData>,
    ): GqlPoolAggregator {
        const { typeData, ...poolWithoutTypeData } = pool;

        const hook = (pool.hook as HookData)?.address ? (pool.hook as HookData) : null;

        const mappedData = {
            ...poolWithoutTypeData,
            decimals: 18,
            swapFee: pool.dynamicData!.swapFee,
            dynamicData: {
                ...pool.dynamicData,
                apr: {
                    apr: {
                        total: '0',
                    },
                    thirdPartyApr: {
                        total: '0',
                    },
                    nativeRewardApr: {
                        total: '0',
                    },
                    swapApr: '0',
                    hasRewardApr: false,
                    items: [],
                },
                poolId: pool.dynamicData!.poolId,
                aggregateSwapFee: pool.dynamicData!.aggregateSwapFee,
                aggregateYieldFee: pool.dynamicData!.aggregateYieldFee,
                aprItems: [],
                totalSupply: pool.dynamicData!.totalShares,
                isInRecoveryMode: pool.dynamicData!.isInRecoveryMode,
                isPaused: pool.dynamicData!.isPaused,
                swapEnabled: pool.dynamicData!.swapEnabled,
                swapFee: pool.dynamicData!.swapFee,
                totalLiquidity: `${pool.dynamicData!.totalLiquidity}`,
                totalLiquidity24hAgo: `${pool.dynamicData!.totalLiquidity24hAgo}`,
                totalShares: pool.dynamicData!.totalShares,
                totalShares24hAgo: pool.dynamicData!.totalShares24hAgo,
                swapsCount: '0',
                lifetimeSwapFees: '0',
                lifetimeVolume: '0',
                protocolFees24h: '0',
                protocolFees48h: '0',
                surplus24h: '0',
                surplus48h: '0',
                volume24h: '0',
                volume48h: '0',
                yieldCapture24h: '0',
                yieldCapture48h: '0',
                protocolYieldCapture24h: '0',
                protocolYieldCapture48h: '0',
                volume24hAth: '0',
                volume24hAthTimestamp: 0,
                volume24hAtl: '0',
                volume24hAtlTimestamp: 0,
                fees24h: '0',
                fees48h: '0',
                holdersCount: '0',
                fees24hAth: '0',
                fees24hAthTimestamp: 0,
                fees24hAtl: '0',
                fees24hAtlTimestamp: 0,
                sharePriceAth: '0',
                sharePriceAthTimestamp: 0,
                sharePriceAtl: '0',
                sharePriceAtlTimestamp: 0,
                totalLiquidityAth: '0',
                totalLiquidityAthTimestamp: 0,
                totalLiquidityAtl: '0',
                totalLiquidityAtlTimestamp: 0,
            },
            poolTokens: pool.tokens.map((token) => {
                const underlying = token.token.underlyingTokenAddress
                    ? underlyingMap[`${token.chain}-${token.token.underlyingTokenAddress}`]
                    : null;
                const underlyingTypes = underlying?.types?.map((t) => t.type) || [];
                const erc4626Review = erc4626ReviewMap[`${token.chain}-${token.address}`];
                const hasRateProvider = Boolean(token.priceRateProvider && token.priceRateProvider !== zeroAddress);
                const rateProviderData = hasRateProvider
                    ? rateproviderDataMap[`${token.chain}-${token.priceRateProvider!.toLowerCase()}`]
                    : undefined;
                const types = token.token.types?.map((t) => t.type) || [];
                const isBufferBlocked = token.token.isBufferAllowed === false || underlyingTypes.includes('BLOCKED_V3');
                return {
                    address: token.address,
                    name: token.token.name,
                    symbol: token.token.symbol,
                    decimals: token.token.decimals,
                    balance: token.balance,
                    weight: token.weight,
                    isErc4626: token.token.types ? types.includes('ERC4626') : false,
                    balanceUSD: `${token.balanceUSD}`,
                    hasNestedPool: token.token.types ? token.address !== pool.address && types.includes('BPT') : false,
                    index: token.index,
                    id: token.id,
                    isAllowed: !types.includes('BLOCKED_V3'),
                    isBufferAllowed: token.token.isBufferAllowed,
                    isExemptFromProtocolYieldFee: token.exemptFromProtocolYieldFee,
                    canUseBufferForSwaps: isBufferBlocked ? false : erc4626Review?.canUseBufferForSwaps,
                    useUnderlyingForAddRemove: erc4626Review?.useUnderlyingForAddRemove,
                    useWrappedForAddRemove: erc4626Review?.useWrappedForAddRemove,
                    priceRate: token.priceRate,
                    priceRateProvider: token.priceRateProvider,
                    priceRateProviderData: hasRateProvider
                        ? rateProviderData
                            ? {
                                  ...rateProviderData,
                                  warnings: rateProviderData.warnings?.split(',').filter(Boolean) || [],
                                  upgradeableComponents:
                                      (rateProviderData.upgradableComponents as {
                                          implementationReviewed: string;
                                          entryPoint: string;
                                      }[]) || [],
                                  address: rateProviderData.rateProviderAddress,
                                  reviewFile: rateProviderData.reviewUrl,
                              }
                            : {
                                  address: token.priceRateProvider!,
                                  reviewed: false,
                                  name: null,
                                  summary: 'unsafe',
                                  reviewFile: null,
                                  warnings: [],
                                  upgradeableComponents: [],
                              }
                        : undefined,
                    maxDeposit: token.token.maxDeposit === '0' ? undefined : token.token.maxDeposit,
                    maxWithdraw: token.token.maxWithdraw === '0' ? undefined : token.token.maxWithdraw,
                    scalingFactor: token.scalingFactor,
                    underlyingToken: underlying
                        ? {
                              address: underlying.address,
                              symbol: underlying.symbol,
                              name: underlying.name,
                              decimals: underlying.decimals,
                              isBufferAllowed: underlying.isBufferAllowed,
                              chain: underlying.chain as GqlChain,
                              chainId: Number(chainToChainId[underlying.chain]),
                              isErc4626: underlyingTypes?.includes('ERC4626') || false,
                              tradable: !underlyingTypes?.includes('BPT'),
                              priority: 0,
                          }
                        : undefined,
                };
            }),
            chain: pool.chain as GqlChain,
            protocolVersion: pool.protocolVersion,
            liquidityManagement: (pool.liquidityManagement as LiquidityManagement) || undefined,
            hook: hook ? mapHookToGqlHook(hook) : undefined,
        };

        switch (pool.type) {
            case 'STABLE':
                return {
                    ...mappedData,
                    amp: resolveStableAmp(typeData as StableData),
                };
            case 'GYROE':
                return {
                    ...mappedData,
                    ...(typeData as EclpData),
                };
        }

        return {
            ...poolWithoutTypeData,
            ...mappedData,
        };
    }
}
