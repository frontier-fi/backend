import {
    prismaPoolMinimal,
    PrismaPoolMinimal,
    prismaPoolWithExpandedNesting,
    PrismaPoolWithExpandedNesting,
    HookData,
} from '../../../prisma/prisma-types';
import {
    GqlChain,
    GqlPoolDynamicData,
    GqlPoolFeaturedPool,
    GqlPoolMinimal,
    GqlPoolUnion,
    GqlPoolUserBalance,
    QueryPoolGetPoolsArgs,
    GqlPoolFilterCategory,
    LiquidityManagement,
} from '../../../apps/api/gql/generated-schema';
import { prisma } from '../../../prisma/prisma-client';
import { Chain, Prisma, PrismaUserWalletBalance } from '@prisma/client';
import { fixedNumber } from '../../view-helpers/fixed-number';
import { EclpData, resolveStableAmp, StableData } from '../subgraph-pool';
import { zeroAddress } from 'viem';
import { mapHookToGqlHook } from '../../sources/transformers';
import { GraphQLError } from 'graphql';
import { mapPoolToken, enrichWithErc4626Data, mapAprItems } from './pool-gql-mapper-helper';
import { ContentController } from '../../content/content-controller';
import { validateNonNegativeFloat, validatePagination, validateTimestampRange } from '../../common/query-validation';

const isToken = (text: string) => text.match(/^0x[0-9a-fA-F]{40}$/);
const isPoolId = (text: string) => isToken(text) || text.match(/^0x[0-9a-fA-F]{64}$/);

const VALID_POOL_FILTER_CATEGORIES = new Set<string>(['INCENTIVIZED', 'BLACK_LISTED', 'BOOSTED', 'BOOSTED_AAVE']);

const filterValidPoolFilterCategories = (categories: string[]): GqlPoolFilterCategory[] =>
    categories.filter((category): category is GqlPoolFilterCategory => VALID_POOL_FILTER_CATEGORIES.has(category));

export class PoolGqlLoaderService {
    public async getPool(fields: any, id: string, chain: Chain, userAddress?: string): Promise<GqlPoolUnion> {
        let pool = undefined;
        pool = await prisma.prismaPool.findUnique({
            where: { id_chain: { id, chain: chain } },
            include: {
                ...this.getPoolInclude(userAddress),
            },
        });

        if (!pool) {
            throw new GraphQLError('Pool with id does not exist', { extensions: { code: 'NOT_FOUND' } });
        }

        const mappedPool = this.mapPoolToGqlPool(pool, pool.userWalletBalances);

        // load rate provider data into PoolTokenDetail model
        await this.enrichWithRateproviderData(mappedPool);

        // load underlying token info into PoolTokenDetail
        await enrichWithErc4626Data(mappedPool.poolTokens, mappedPool.chain);

        return mappedPool;
    }

    private async enrichWithRateproviderData(mappedPool: GqlPoolMinimal | GqlPoolUnion) {
        for (const token of mappedPool.poolTokens) {
            if (token.priceRateProvider && token.priceRateProvider !== zeroAddress) {
                const rateproviderData = await prisma.prismaPriceRateProviderData.findUnique({
                    where: {
                        chain_rateProviderAddress: {
                            chain: mappedPool.chain,
                            rateProviderAddress: token.priceRateProvider.toLowerCase(),
                        },
                    },
                });
                if (rateproviderData) {
                    token.priceRateProviderData = {
                        ...rateproviderData,
                        warnings: rateproviderData.warnings?.split(',').filter(Boolean) || [],
                        upgradeableComponents:
                            (rateproviderData.upgradableComponents as {
                                implementationReviewed: string;
                                entryPoint: string;
                            }[]) || [],
                        address: rateproviderData.rateProviderAddress,
                        reviewFile: rateproviderData.reviewUrl,
                    };
                } else {
                    token.priceRateProviderData = {
                        address: token.priceRateProvider,
                        reviewed: false,
                        name: null,
                        summary: 'unsafe',
                        reviewFile: null,
                        warnings: [],
                        upgradeableComponents: [],
                    };
                }
            }
            if (token.hasNestedPool) {
                for (const nestedToken of token.nestedPool!.tokens) {
                    if (nestedToken.priceRateProvider && nestedToken.priceRateProvider !== zeroAddress) {
                        const rateproviderData = await prisma.prismaPriceRateProviderData.findUnique({
                            where: {
                                chain_rateProviderAddress: {
                                    chain: mappedPool.chain,
                                    rateProviderAddress: nestedToken.priceRateProvider.toLowerCase(),
                                },
                            },
                        });
                        if (rateproviderData) {
                            nestedToken.priceRateProviderData = {
                                ...rateproviderData,
                                warnings: rateproviderData.warnings?.split(',').filter(Boolean) || [],
                                upgradeableComponents:
                                    (rateproviderData.upgradableComponents as {
                                        implementationReviewed: string;
                                        entryPoint: string;
                                    }[]) || [],
                                address: rateproviderData.rateProviderAddress,
                                reviewFile: rateproviderData.reviewUrl,
                            };
                        } else {
                            nestedToken.priceRateProviderData = {
                                address: nestedToken.priceRateProvider,
                                reviewed: false,
                                name: null,
                                summary: 'unsafe',
                                reviewFile: null,
                                warnings: [],
                                upgradeableComponents: [],
                            };
                        }
                    }
                }
            }
        }
    }

    private async loadSafeRateProvidersByChain(where?: QueryPoolGetPoolsArgs['where']): Promise<Map<Chain, string[]>> {
        const rows = await prisma.prismaPriceRateProviderData.findMany({
            where: {
                chain: {
                    in: where?.chainIn || undefined,
                    notIn: where?.chainNotIn || undefined,
                },
                reviewed: true,
                summary: 'safe',
            },
            select: {
                chain: true,
                rateProviderAddress: true,
            },
        });

        const byChain = new Map<Chain, string[]>();
        for (const row of rows) {
            const existing = byChain.get(row.chain);
            const normalized = row.rateProviderAddress.toLowerCase();
            if (existing) {
                existing.push(normalized);
            } else {
                byChain.set(row.chain, [normalized]);
            }
        }
        return byChain;
    }

    public async getPools(args: QueryPoolGetPoolsArgs): Promise<GqlPoolMinimal[]> {
        const { first, skip } = validatePagination(args);
        validateNonNegativeFloat(args.where?.minTvl, 'minTvl');
        validateTimestampRange(args.where?.createTime, 'createTime');

        // only include wallet and staked balances if the query requests it
        // this makes sure that we don't load ALL user balances when we don't filter on userAddress
        // need to support ordering and paging by userbalanceUsd. Need to take care of that here, as the DB does not (and should not) store the usd balance
        if (args.where?.userAddress) {
            const safeProvidersByChain = args.where.reviewedOnly
                ? await this.loadSafeRateProvidersByChain(args.where)
                : undefined;
            const effectiveSkip = skip ?? 0;
            const queryArgs =
                args.orderBy === 'userbalanceUsd'
                    ? // we need to retrieve all pools, regardless of paging request as we can't page on a DB level because there is no balance usd stored
                      { ...args, first: undefined, skip: undefined }
                    : { ...args, first, skip };
            const pools = await prisma.prismaPool.findMany({
                ...this.mapQueryArgsToPoolQuery(queryArgs, safeProvidersByChain),
                include: {
                    ...this.getPoolMinimalInclude(args.where.userAddress),
                },
            });

            const gqlPools = pools.map((pool) => this.mapToMinimalGqlPool(pool, pool.userWalletBalances));

            for (const mappedPool of gqlPools) {
                // load rate provider data into PoolTokenDetail model
                await this.enrichWithRateproviderData(mappedPool);

                // load underlying token info into PoolTokenDetail
                await enrichWithErc4626Data(mappedPool.poolTokens, mappedPool.chain);
            }

            if (args.orderBy === 'userbalanceUsd') {
                let sortedPools = [];
                if (args.orderDirection === 'asc') {
                    sortedPools = gqlPools.sort(
                        (a, b) => a.userBalance!.totalBalanceUsd - b.userBalance!.totalBalanceUsd,
                    );
                } else {
                    sortedPools = gqlPools.sort(
                        (a, b) => b.userBalance!.totalBalanceUsd - a.userBalance!.totalBalanceUsd,
                    );
                }
                return first !== undefined
                    ? sortedPools.slice(effectiveSkip, effectiveSkip + first)
                    : sortedPools.slice(effectiveSkip);
            }

            return gqlPools;
        }

        let queryArgs: QueryPoolGetPoolsArgs = args;

        // Use full-text search using search_vector
        if (args.textSearch && args.textSearch.trim().length > 0) {
            const orderColumn =
                orderingColumnsSqlMap[(args.orderBy || 'totalLiquidity') as keyof typeof orderingColumnsSqlMap] ||
                orderingColumnsSqlMap.totalLiquidity;
            const orderDirection = args.orderDirection === 'asc' ? Prisma.sql`ASC` : Prisma.sql`DESC`;

            const searchQuery = sanitiseTextSearch(args.textSearch);
            const likePattern = `%${searchQuery}%`;
            const limit = Math.min(100, first ?? 20);
            const offset = skip ?? 0;
            const filters = searchFilters(args);

            // Use parameterized SQL for the search vector + case-insensitive substring match
            const query = Prisma.sql`
                SELECT p.id, p.chain
                FROM "PrismaPool" p
                LEFT JOIN "PrismaPoolDynamicData" d ON (p.id = d."poolId" AND p.chain = d.chain)
                WHERE (
                    p.search_vector @@ websearch_to_tsquery('simple', ${searchQuery})
                    OR p.name ILIKE ${likePattern}
                    OR p.symbol ILIKE ${likePattern}
                    OR EXISTS (
                        SELECT 1
                        FROM "PrismaPoolExpandedTokens" pet
                        JOIN "PrismaToken" t ON pet."tokenAddress" = t.address AND pet.chain = t.chain
                        WHERE pet."poolId" = p.id
                          AND pet.chain = p.chain
                          AND (
                              t.symbol ILIKE ${likePattern}
                              OR t.name ILIKE ${likePattern}
                              OR t.address ILIKE ${likePattern}
                          )
                    )
                )
                  AND d."totalSharesNum" > 0.000000000001
                  AND NOT ('BLACK_LISTED' = ANY(p.categories))
                  AND ${filters}
                ORDER BY ${orderColumn} ${orderDirection}
                LIMIT ${limit} OFFSET ${offset}
            `;

            const searchResults = await prisma.$queryRaw<{ id: string }[]>(query);
            if (searchResults.length === 0) {
                return [];
            }

            // Use the results to show pools
            const idIn = searchResults.map((r) => r.id);
            const filteredIdIn = args.where?.idIn
                ? args.where.idIn.map((id) => id.toLowerCase()).filter((id) => idIn.includes(id))
                : idIn;
            if (filteredIdIn.length === 0) {
                return [];
            }
            queryArgs = {
                ...args,
                where: {
                    ...args.where,
                    idIn: filteredIdIn,
                },
                textSearch: undefined,
                skip: undefined,
                first: undefined,
            };
        }

        const safeProvidersByChain = queryArgs.where?.reviewedOnly
            ? await this.loadSafeRateProvidersByChain(queryArgs.where)
            : undefined;

        const pools = await prisma.prismaPool.findMany({
            ...this.mapQueryArgsToPoolQuery(queryArgs, safeProvidersByChain),
            include: this.getPoolInclude(),
        });

        const gqlPools = pools.map((pool) => this.mapToMinimalGqlPool(pool));

        for (const mappedPool of gqlPools) {
            // load rate provider data into PoolTokenDetail model
            await this.enrichWithRateproviderData(mappedPool);

            // load underlying token info into PoolTokenDetail
            await enrichWithErc4626Data(mappedPool.poolTokens, mappedPool.chain);
        }

        return gqlPools;
    }

    public mapToMinimalGqlPool(
        pool: PrismaPoolMinimal,
        userWalletbalances: PrismaUserWalletBalance[] = [],
    ): GqlPoolMinimal {
        return {
            ...pool,
            chain: pool.chain as GqlChain,
            liquidityManagement: (pool.liquidityManagement as LiquidityManagement) || undefined,
            hook: mapHookToGqlHook(pool.hook as HookData),
            incentivized: pool.categories.some((category) => category === 'INCENTIVIZED'),
            vaultVersion: pool.protocolVersion,
            decimals: 18,
            dynamicData: this.getPoolDynamicData(pool),
            poolTokens: pool.tokens.map((token) => mapPoolToken(token, pool.protocolVersion)),
            userBalance: this.getUserBalance(pool, userWalletbalances),
            categories: filterValidPoolFilterCategories(pool.categories),
            tags: pool.categories,
            hasErc4626: pool.allTokens.some((token) => token.token.types.some((type) => type.type === 'ERC4626')),
            hasNestedErc4626: pool.allTokens.some((token) =>
                token.nestedPool?.allTokens.some((token) => token.token.types.some((type) => type.type === 'ERC4626')),
            ),
            hasAnyAllowedBuffer: pool.allTokens.some(
                (token) => token.token.types.some((type) => type.type === 'ERC4626') && token.token.isBufferAllowed,
            ),
        };
    }

    public async getPoolsCount(args: QueryPoolGetPoolsArgs): Promise<number> {
        validatePagination(args);
        validateNonNegativeFloat(args.where?.minTvl, 'minTvl');
        validateTimestampRange(args.where?.createTime, 'createTime');

        if (args.textSearch && args.textSearch.trim().length > 0) {
            const searchQuery = sanitiseTextSearch(args.textSearch);
            const likePattern = `%${searchQuery}%`;
            const filters = searchFilters(args);

            const query = Prisma.sql`
                SELECT count(*) as count
                FROM "PrismaPool" p
                LEFT JOIN "PrismaPoolDynamicData" d ON (p.id = d."poolId" AND p.chain = d.chain)
                WHERE (
                    p.search_vector @@ websearch_to_tsquery('simple', ${searchQuery})
                    OR p.name ILIKE ${likePattern}
                    OR p.symbol ILIKE ${likePattern}
                    OR EXISTS (
                        SELECT 1
                        FROM "PrismaPoolExpandedTokens" pet
                        JOIN "PrismaToken" t ON pet."tokenAddress" = t.address AND pet.chain = t.chain
                        WHERE pet."poolId" = p.id
                          AND pet.chain = p.chain
                          AND (
                              t.symbol ILIKE ${likePattern}
                              OR t.name ILIKE ${likePattern}
                              OR t.address ILIKE ${likePattern}
                          )
                    )
                )
                  AND d."totalSharesNum" > 0.000000000001
                  AND NOT ('BLACK_LISTED' = ANY(p.categories))
                  AND ${filters}
            `;

            const searchResults = await prisma.$queryRaw<{ count: bigint }[]>(query);

            // graphql type parsing doesnt seem to understand bigints
            return parseInt(searchResults[0].count as unknown as string);
        } else {
            const safeProvidersByChain = args.where?.reviewedOnly
                ? await this.loadSafeRateProvidersByChain(args.where)
                : undefined;
            return prisma.prismaPool.count({
                where: this.mapQueryArgsToPoolQuery(args, safeProvidersByChain).where,
            });
        }
    }

    public async getFeaturedPools(chains: Chain[]): Promise<GqlPoolFeaturedPool[]> {
        const featuredPoolsFromService = await ContentController().getFeaturedPools(chains);

        const featuredPools: GqlPoolFeaturedPool[] = [];

        for (const contentPool of featuredPoolsFromService) {
            try {
                const pool = await this.getPool({}, contentPool.poolId.toLowerCase(), contentPool.chain);
                featuredPools.push({
                    poolId: contentPool.poolId,
                    primary: contentPool.primary,
                    pool: pool,
                    description: contentPool.description,
                });
            } catch {
                // Skip featured pools that have not been synced into the database yet
                continue;
            }
        }

        return featuredPools;
    }

    private mapQueryArgsToPoolQuery(
        args: QueryPoolGetPoolsArgs,
        safeProvidersByChain?: Map<Chain, string[]>,
    ): Prisma.PrismaPoolFindManyArgs {
        const { first, skip } = validatePagination(args);
        const minTvl = validateNonNegativeFloat(args.where?.minTvl, 'minTvl');
        const createTime = validateTimestampRange(args.where?.createTime, 'createTime');
        const orderBy = getOrderBy(args);
        const userAddress = args.where?.userAddress;

        const baseQuery: Prisma.PrismaPoolFindManyArgs = {
            take: first,
            skip,
            orderBy,
        };

        if (!args.where && !args.textSearch) {
            return {
                ...baseQuery,
                where: {
                    NOT: {
                        categories: {
                            has: 'BLACK_LISTED',
                        },
                    },
                    dynamicData: {
                        totalSharesNum: {
                            gt: 0.000000000001,
                        },
                    },
                },
            };
        }

        const where = { ...(args.where || {}) };
        let textSearch: Prisma.StringFilter | undefined;
        if (args.textSearch && isPoolId(args.textSearch)) {
            where.idIn = [args.textSearch];
        } else if (args.textSearch) {
            textSearch = { contains: args.textSearch, mode: 'insensitive' as const };
        }

        const allTokensFilter: Prisma.PrismaPoolWhereInput[] = [];
        const allTokensFilterNot: Prisma.PrismaPoolWhereInput[] = [];
        where?.tokensIn?.forEach((token) => {
            allTokensFilter.push({
                allTokens: {
                    some: {
                        token: isToken(token)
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
            });
        });

        if (where?.tokensNotIn) {
            const addressesNotIn = where.tokensNotIn.filter((t) => isToken(t)).map((t) => t.toLowerCase());
            const symbolsNotIn = where.tokensNotIn.filter((t) => !isToken(t));
            if (addressesNotIn.length > 0) {
                allTokensFilterNot.push({
                    allTokens: {
                        every: {
                            token: {
                                address: {
                                    notIn: addressesNotIn,
                                },
                            },
                        },
                    },
                });
            }
            for (const sym of symbolsNotIn) {
                allTokensFilterNot.push({
                    allTokens: {
                        none: {
                            token: {
                                symbol: {
                                    contains: sym,
                                    mode: 'insensitive' as const,
                                },
                            },
                        },
                    },
                });
            }
        }

        const userArgs: Prisma.PrismaPoolWhereInput = userAddress
            ? {
                  OR: [
                      {
                          userWalletBalances: {
                              some: {
                                  userAddress: {
                                      equals: userAddress.toLowerCase(),
                                  },
                                  balanceNum: { gt: 0 },
                              },
                          },
                      },
                  ],
              }
            : {};

        const tokenFilters: Prisma.PrismaPoolWhereInput[] = [];
        if (allTokensFilter.length > 0) tokenFilters.push({ OR: allTokensFilter });
        if (allTokensFilterNot.length > 0) tokenFilters.push({ AND: allTokensFilterNot });
        if (where?.reviewedOnly && safeProvidersByChain) {
            tokenFilters.push(buildReviewedOnlyWhere(safeProvidersByChain));
        }

        const requestedCategories = [
            ...(where?.categoryIn && !where?.tagIn ? where.categoryIn.map((s) => s.toUpperCase()) : []),
            ...(where?.tagIn && !where?.categoryIn ? where.tagIn.map((s) => s.toUpperCase()) : []),
        ];
        const excludedCategories = new Set<string>([
            ...(where?.categoryNotIn && !where?.tagNotIn ? where.categoryNotIn.map((s) => s.toUpperCase()) : []),
            ...(where?.tagNotIn && !where?.categoryNotIn ? where.tagNotIn.map((s) => s.toUpperCase()) : []),
        ]);
        if (!requestedCategories.includes('BLACK_LISTED')) {
            excludedCategories.add('BLACK_LISTED');
        }

        const filterArgs: Prisma.PrismaPoolWhereInput = {
            ...(tokenFilters.length > 0 ? { AND: tokenFilters } : {}),
            dynamicData: {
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
            chain: {
                in: where?.chainIn || undefined,
                notIn: where?.chainNotIn || undefined,
            },
            protocolVersion: {
                in: where?.protocolVersionIn || undefined,
            },
            type: {
                in: where?.poolTypeIn || undefined,
                notIn: where?.poolTypeNotIn || undefined,
            },
            ...(createTime && (createTime.gt !== undefined || createTime.lt !== undefined)
                ? {
                      createTime: {
                          ...(createTime.gt !== undefined ? { gt: createTime.gt } : {}),
                          ...(createTime.lt !== undefined ? { lt: createTime.lt } : {}),
                      },
                  }
                : {}),
            id: {
                in: where?.idIn?.map((id) => id.toLowerCase()) || undefined,
                notIn: where?.idNotIn?.map((id) => id.toLowerCase()) || undefined,
            },
            ...(requestedCategories.length > 0 ? { categories: { hasSome: requestedCategories } } : {}),
            ...(excludedCategories.size > 0 ? { NOT: { categories: { hasSome: [...excludedCategories] } } } : {}),
            filters: {
                ...(where?.filterNotIn
                    ? {
                          every: {
                              filterId: {
                                  notIn: where.filterNotIn,
                              },
                          },
                      }
                    : {}),
                ...(where?.filterIn
                    ? {
                          some: {
                              filterId: {
                                  in: where.filterIn,
                              },
                          },
                      }
                    : {}),
            },
            ...(where?.hasHook !== undefined && where.hasHook
                ? { hook: { path: ['address'], string_starts_with: '0x' } }
                : where?.hasHook !== undefined && !where.hasHook
                  ? { hook: { equals: Prisma.DbNull } }
                  : {}),
        };

        if (!textSearch) {
            return {
                ...baseQuery,
                where: {
                    ...filterArgs,
                    ...userArgs,
                },
            };
        }

        return {
            ...baseQuery,
            where: {
                OR: [
                    { name: textSearch, ...filterArgs, ...userArgs },
                    { symbol: textSearch, ...filterArgs, ...userArgs },
                    {
                        ...filterArgs,
                        ...userArgs,
                        allTokens: {
                            some: {
                                token: {
                                    OR: [{ symbol: textSearch }, { name: textSearch }, { address: textSearch }],
                                },
                            },
                        },
                    },
                ],
            },
        };
    }

    private mapPoolToGqlPool(
        pool: PrismaPoolWithExpandedNesting,
        userWalletbalances: PrismaUserWalletBalance[] = [],
    ): GqlPoolUnion {
        const { typeData, ...poolWithoutTypeData } = pool;

        const mappedData = {
            chain: pool.chain as GqlChain,
            decimals: 18,
            owner: pool.swapFeeManager, // Keep for backwards compatibility
            dynamicData: this.getPoolDynamicData(pool),
            poolTokens: pool.tokens.map((token) => mapPoolToken(token, pool.protocolVersion)),
            userBalance: this.getUserBalance(pool, userWalletbalances),
            vaultVersion: poolWithoutTypeData.protocolVersion,
            categories: filterValidPoolFilterCategories(pool.categories),
            tags: pool.categories,
            hook: mapHookToGqlHook(pool.hook as HookData),
            liquidityManagement: (pool.liquidityManagement as LiquidityManagement) || undefined,
            hasErc4626: pool.allTokens.some((token) => token.token.types.some((type) => type.type === 'ERC4626')),
            hasNestedErc4626: pool.allTokens.some((token) =>
                token.nestedPool?.allTokens.some((token) => token.token.types.some((type) => type.type === 'ERC4626')),
            ),
            hasAnyAllowedBuffer: pool.allTokens.some(
                (token) => token.token.types.some((type) => type.type === 'ERC4626') && token.token.isBufferAllowed,
            ),
        };

        switch (pool.type) {
            case 'STABLE':
                return {
                    __typename: 'GqlPoolStable',
                    ...poolWithoutTypeData,
                    ...(typeData as StableData),
                    amp: resolveStableAmp(typeData as StableData),
                    ...mappedData,
                };
            case 'GYROE': {
                const eclpData: EclpData = {
                    alpha: '',
                    beta: '',
                    c: '',
                    s: '',
                    lambda: '',
                    tauAlphaX: '',
                    tauAlphaY: '',
                    tauBetaX: '',
                    tauBetaY: '',
                    u: '',
                    v: '',
                    w: '',
                    z: '',
                    dSq: '',
                    ...(typeData as Partial<EclpData>),
                };
                return {
                    __typename: 'GqlPoolGyro',
                    ...poolWithoutTypeData,
                    ...eclpData,
                    ...mappedData,
                };
            }
        }

        return {
            __typename: 'GqlPoolWeighted',
            ...poolWithoutTypeData,
            ...mappedData,
        };
    }

    private getUserBalance(pool: PrismaPoolMinimal, userWalletBalances: PrismaUserWalletBalance[]): GqlPoolUserBalance {
        let bptPrice = 0;
        if (pool.dynamicData && pool.dynamicData.totalLiquidity > 0 && parseFloat(pool.dynamicData.totalShares) > 0) {
            bptPrice = pool.dynamicData.totalLiquidity / parseFloat(pool.dynamicData.totalShares);
        }
        const walletBalance = userWalletBalances.at(0)?.balance || '0';
        const walletBalanceNum = userWalletBalances.at(0)?.balanceNum || 0;

        return {
            walletBalance: walletBalance,
            walletBalanceUsd: walletBalanceNum * bptPrice,
            totalBalance: walletBalanceNum.toString(),
            totalBalanceUsd: walletBalanceNum * bptPrice,
        };
    }

    private getPoolDynamicData(pool: PrismaPoolMinimal): GqlPoolDynamicData {
        const {
            fees24h,
            totalLiquidity,
            volume24h,
            surplus24h,
            fees48h,
            volume48h,
            surplus48h,
            yieldCapture24h,
            yieldCapture48h,
            totalLiquidity24hAgo,
            totalShares24hAgo,
            lifetimeVolume,
            lifetimeSwapFees,
            holdersCount,
            swapsCount,
            protocolFees24h,
            protocolFees48h,
            protocolYieldCapture24h,
            protocolYieldCapture48h,
        } = pool.dynamicData!;

        const aprItems = mapAprItems(pool);

        return {
            ...pool.dynamicData!,
            totalLiquidity: `${fixedNumber(totalLiquidity, 2)}`,
            totalLiquidity24hAgo: `${fixedNumber(totalLiquidity24hAgo, 2)}`,
            totalShares24hAgo,
            totalSupply: pool.dynamicData?.totalShares || '0',
            fees24h: `${fixedNumber(fees24h, 2)}`,
            volume24h: `${fixedNumber(volume24h, 2)}`,
            surplus24h: `${fixedNumber(surplus24h, 2)}`,
            surplus48h: `${fixedNumber(surplus48h, 2)}`,
            yieldCapture24h: `${fixedNumber(yieldCapture24h, 2)}`,
            yieldCapture48h: `${fixedNumber(yieldCapture48h, 2)}`,
            fees48h: `${fixedNumber(fees48h, 2)}`,
            volume48h: `${fixedNumber(volume48h, 2)}`,
            lifetimeVolume: `${fixedNumber(lifetimeVolume, 2)}`,
            lifetimeSwapFees: `${fixedNumber(lifetimeSwapFees, 2)}`,
            holdersCount: `${holdersCount}`,
            swapsCount: `${swapsCount}`,
            sharePriceAth: '0',
            sharePriceAtl: '0',
            totalLiquidityAth: '0',
            totalLiquidityAtl: '0',
            volume24hAtl: '0',
            volume24hAth: '0',
            fees24hAtl: '0',
            fees24hAth: '0',
            sharePriceAthTimestamp: 0,
            sharePriceAtlTimestamp: 0,
            totalLiquidityAthTimestamp: 0,
            totalLiquidityAtlTimestamp: 0,
            fees24hAthTimestamp: 0,
            fees24hAtlTimestamp: 0,
            volume24hAthTimestamp: 0,
            volume24hAtlTimestamp: 0,
            protocolYieldCapture24h: `${fixedNumber(protocolYieldCapture24h || 0, 2)}`,
            protocolYieldCapture48h: `${fixedNumber(protocolYieldCapture48h || 0, 2)}`,
            protocolFees24h: `${fixedNumber(protocolFees24h || 0, 2)}`,
            protocolFees48h: `${fixedNumber(protocolFees48h || 0, 2)}`,
            aprItems: aprItems,
        };
    }

    private getPoolMinimalInclude(userAddress?: string) {
        if (!userAddress) {
            return {
                ...prismaPoolMinimal.include,
                userWalletBalances: false,
            };
        }

        return {
            ...prismaPoolMinimal.include,
            userWalletBalances: {
                where: {
                    userAddress: {
                        equals: userAddress.toLowerCase(),
                    },
                    balanceNum: { gt: 0 },
                },
            },
        };
    }

    private getPoolInclude(userAddress?: string) {
        if (!userAddress) {
            return {
                ...prismaPoolWithExpandedNesting.include,
                userWalletBalances: false,
            };
        }

        return {
            ...prismaPoolWithExpandedNesting.include,
            userWalletBalances: {
                where: {
                    userAddress: {
                        equals: userAddress.toLowerCase(),
                    },
                    balanceNum: { gt: 0 },
                },
            },
        };
    }
}

const orderingColumnsMap = {
    totalLiquidity: 'totalLiquidity',
    totalShares: 'totalSharesNum',
    volume24h: 'volume24h',
    fees24h: 'fees24h',
    apr: 'apr',
};

const orderingColumnsSqlMap = {
    totalLiquidity: Prisma.sql`d."totalLiquidity"`,
    totalShares: Prisma.sql`d."totalSharesNum"`,
    volume24h: Prisma.sql`d."volume24h"`,
    fees24h: Prisma.sql`d."fees24h"`,
    apr: Prisma.sql`d."apr"`,
};

const getOrderBy = (args: QueryPoolGetPoolsArgs) => {
    const orderDirection = args.orderDirection || 'desc';
    const orderColumn = orderingColumnsMap[(args.orderBy || 'totalLiquidity') as keyof typeof orderingColumnsMap];

    if (!orderColumn) {
        return undefined;
    }

    const orderBy = {
        dynamicData: {
            [orderColumn]: orderDirection,
        },
    };

    return orderBy;
};

const sanitizeInput = (input: any) => `${input}`.replace(/[^a-zA-Z0-9._ ]/g, '').trim();

const sanitiseTextSearch = (textSearch: string) => sanitizeInput(textSearch).toLowerCase();

const searchFilters = (args: QueryPoolGetPoolsArgs): Prisma.Sql => {
    const conditions: Prisma.Sql[] = [Prisma.sql`1=1`];
    const tokenCondition = (token: string): Prisma.Sql => Prisma.sql`EXISTS (
        SELECT 1 FROM "PrismaPoolExpandedTokens" pet
        JOIN "PrismaToken" t ON pet."tokenAddress" = t.address AND pet.chain = t.chain
        WHERE pet."poolId" = p.id AND pet.chain = p.chain
        AND ${
            isToken(token) ? Prisma.sql`t.address = ${token.toLowerCase()}` : Prisma.sql`t.symbol ILIKE ${`%${token}%`}`
        }
    )`;
    if (args.where?.tokensIn?.length) {
        conditions.push(Prisma.sql`(${Prisma.join(args.where.tokensIn.map(tokenCondition), ' OR ')})`);
    }
    for (const token of args.where?.tokensNotIn ?? []) {
        conditions.push(Prisma.sql`NOT ${tokenCondition(token)}`);
    }

    if (args.where?.chainIn && args.where.chainIn.length > 0) {
        conditions.push(Prisma.sql`p.chain::text = ANY(${args.where.chainIn.map(sanitizeInput)})`);
    }

    if (args.where?.protocolVersionIn && args.where.protocolVersionIn.length > 0) {
        conditions.push(Prisma.sql`p."protocolVersion" = ANY(${args.where.protocolVersionIn}::int[])`);
    }

    if (args.where?.poolTypeIn && args.where.poolTypeIn.length > 0) {
        conditions.push(Prisma.sql`p.type::text = ANY(${args.where.poolTypeIn.map(sanitizeInput)})`);
    }

    if (args.where?.categoryIn && args.where.categoryIn.length > 0) {
        conditions.push(
            Prisma.sql`p.categories @> ${args.where.categoryIn.map((c) => sanitizeInput(c).toUpperCase())}::text[]`,
        );
    }

    if (args.where?.tagIn && args.where.tagIn.length > 0) {
        conditions.push(
            Prisma.sql`p.categories @> ${args.where.tagIn.map((t) => sanitizeInput(t).toUpperCase())}::text[]`,
        );
    }

    const minTvl = validateNonNegativeFloat(args.where?.minTvl, 'minTvl');
    if (minTvl !== undefined) {
        conditions.push(Prisma.sql`d."totalLiquidity" >= ${minTvl}`);
    }

    if (args.where?.reviewedOnly) {
        conditions.push(Prisma.sql`NOT EXISTS (
            SELECT 1
            FROM "PrismaPoolToken" pt
            WHERE pt."poolId" = p.id
              AND pt.chain = p.chain
              AND (
                  (
                      pt."priceRateProvider" IS NOT NULL
                      AND pt."priceRateProvider" <> ''
                      AND LOWER(pt."priceRateProvider") <> ${zeroAddress}
                      AND NOT EXISTS (
                          SELECT 1
                          FROM "PrismaPriceRateProviderData" prpd
                          WHERE prpd.chain = pt.chain
                            AND LOWER(prpd."rateProviderAddress") = LOWER(pt."priceRateProvider")
                            AND prpd.reviewed = true
                            AND prpd.summary = 'safe'
                      )
                  )
                  OR (
                      pt."nestedPoolId" IS NOT NULL
                      AND EXISTS (
                          SELECT 1
                          FROM "PrismaPoolToken" npt
                          WHERE npt."poolId" = pt."nestedPoolId"
                            AND npt.chain = pt.chain
                            AND npt."priceRateProvider" IS NOT NULL
                            AND npt."priceRateProvider" <> ''
                            AND LOWER(npt."priceRateProvider") <> ${zeroAddress}
                            AND NOT EXISTS (
                                SELECT 1
                                FROM "PrismaPriceRateProviderData" nprpd
                                WHERE nprpd.chain = npt.chain
                                  AND LOWER(nprpd."rateProviderAddress") = LOWER(npt."priceRateProvider")
                                  AND nprpd.reviewed = true
                                  AND nprpd.summary = 'safe'
                            )
                      )
                  )
              )
        )`);
    }

    return Prisma.join(conditions, ' AND ');
};

const buildSafeTokenRateProviderCondition = (
    safeProvidersByChain: Map<Chain, string[]>,
): Prisma.PrismaPoolTokenWhereInput => {
    const allowedProviderConditions: Prisma.PrismaPoolTokenWhereInput[] = [
        { priceRateProvider: null },
        { priceRateProvider: '' },
        { priceRateProvider: { equals: zeroAddress, mode: 'insensitive' } },
    ];
    for (const [chain, addresses] of safeProvidersByChain.entries()) {
        if (addresses.length > 0) {
            allowedProviderConditions.push({
                chain,
                priceRateProvider: { in: addresses, mode: 'insensitive' },
            });
        }
    }
    return { OR: allowedProviderConditions };
};

const buildReviewedOnlyWhere = (safeProvidersByChain: Map<Chain, string[]>): Prisma.PrismaPoolWhereInput => {
    const safeTokenCondition = buildSafeTokenRateProviderCondition(safeProvidersByChain);
    return {
        tokens: {
            every: {
                AND: [
                    safeTokenCondition,
                    {
                        OR: [
                            { nestedPoolId: null },
                            {
                                nestedPool: {
                                    tokens: {
                                        every: safeTokenCondition,
                                    },
                                },
                            },
                        ],
                    },
                ],
            },
        },
    };
};
