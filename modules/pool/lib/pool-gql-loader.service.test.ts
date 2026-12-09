import { Chain, PrismaPriceRateProviderData } from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { zeroAddress } from 'viem';
import { prisma } from '../../../prisma/prisma-client';
import * as contentControllerModule from '../../content/content-controller';
import { PoolGqlLoaderService } from './pool-gql-loader.service';
import { PoolAggregatorLoader } from './pool-aggregator-loader';
import { tokenService } from '../../token/token.service';

describe('PoolGqlLoaderService', () => {
    const loader = new PoolGqlLoaderService();
    const reviewedProvider = (chain: Chain, rateProviderAddress: string): PrismaPriceRateProviderData => ({
        chain,
        rateProviderAddress,
        tokenAddress: rateProviderAddress,
        reviewed: true,
        name: null,
        summary: null,
        reviewUrl: null,
        warnings: null,
        upgradableComponents: null,
    });

    it('limits the reviewed-provider lookup to requested chains', async () => {
        const provider = '0x0000000000000000000000000000000000000099';
        const reviewLookup = vi
            .spyOn(prisma.prismaPriceRateProviderData, 'findMany')
            .mockResolvedValue([reviewedProvider(Chain.SEPOLIA, provider)]);
        const poolLookup = vi.spyOn(prisma.prismaPool, 'findMany').mockResolvedValue([]);

        await loader.getPools({ first: 1, where: { chainIn: [Chain.SEPOLIA], reviewedOnly: true } });

        expect(reviewLookup).toHaveBeenCalledWith({
            where: { reviewed: true, chain: { in: [Chain.SEPOLIA] } },
            select: { chain: true, rateProviderAddress: true },
        });
        const where = poolLookup.mock.calls[0][0]?.where as { AND: unknown[] };
        expect((where.AND[1] as { OR: unknown[] }).OR).toEqual([
            {
                chain: Chain.SEPOLIA,
                tokens: {
                    every: {
                        OR: [{ priceRateProvider: null }, { priceRateProvider: { in: ['', zeroAddress, provider] } }],
                    },
                },
            },
        ]);
    });

    it('loads reviews for every chain when no chain filter is supplied', async () => {
        const provider = '0x0000000000000000000000000000000000000098';
        const reviewLookup = vi
            .spyOn(prisma.prismaPriceRateProviderData, 'findMany')
            .mockResolvedValue([reviewedProvider(Chain.BASE, provider)]);
        const poolCount = vi.spyOn(prisma.prismaPool, 'count').mockResolvedValue(0);

        await loader.getPoolsCount({ where: { reviewedOnly: true } });

        expect(reviewLookup).toHaveBeenCalledWith({
            where: { reviewed: true },
            select: { chain: true, rateProviderAddress: true },
        });
        const where = poolCount.mock.calls[0][0]?.where as { AND: unknown[] };
        const reviewFilter = where.AND[1] as { OR: { chain: Chain; tokens: unknown }[] };
        expect(reviewFilter.OR.map((condition) => condition.chain)).toEqual(Object.values(Chain));
        expect(reviewFilter.OR.find((condition) => condition.chain === Chain.BASE)).toEqual({
            chain: Chain.BASE,
            tokens: {
                every: {
                    OR: [{ priceRateProvider: null }, { priceRateProvider: { in: ['', zeroAddress, provider] } }],
                },
            },
        });
    });

    it('applies address and symbol token restrictions inside both paginated search and count SQL', async () => {
        const address = '0x00000000000000000000000000000000000000aa';
        const query = vi
            .spyOn(prisma, '$queryRaw')
            .mockResolvedValueOnce([])
            .mockResolvedValueOnce([{ count: 0n }]);
        const args = {
            textSearch: 'usd',
            first: 10,
            where: { tokensIn: [address, 'DAI'], tokensNotIn: ['BAD', address] },
        };
        await loader.getPools(structuredClone(args));
        expect(await loader.getPoolsCount(structuredClone(args))).toBe(0);
        for (const [statement] of query.mock.calls) {
            const sql = statement as unknown as { strings: string[]; values: unknown[] };
            const text = sql.strings.join('?');
            expect(sql.values).toEqual(expect.arrayContaining([address, '%DAI%', '%BAD%']));
            expect(text).toContain('NOT EXISTS');
            expect(text).toContain('t.address =');
            expect(text).toContain(' OR EXISTS');
            if (text.includes('LIMIT')) expect(text.indexOf('NOT EXISTS')).toBeLessThan(text.indexOf('LIMIT'));
        }
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('excludes BLACK_LISTED pools when where filters are provided unless explicitly requested', async () => {
        const findManySpy = vi.spyOn(prisma.prismaPool, 'findMany').mockResolvedValue([]);

        await loader.getPools({ where: { chainIn: [Chain.SEPOLIA] } });

        expect(findManySpy).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    NOT: { categories: { hasSome: ['BLACK_LISTED'] } },
                }),
            }),
        );

        findManySpy.mockClear();
        await loader.getPools({ where: { chainIn: [Chain.SEPOLIA], categoryIn: ['BLACK_LISTED'] } });

        const callWhere = findManySpy.mock.calls[0][0]?.where as Record<string, unknown>;
        expect(callWhere.categories).toEqual({ hasSome: ['BLACK_LISTED'] });
        expect(callWhere.NOT).toBeUndefined();
    });

    it('joins on poolId and chain in textSearch and does not double-apply pagination', async () => {
        const queryRawSpy = vi
            .spyOn(prisma, '$queryRaw')
            .mockResolvedValue([{ id: '0x0000000000000000000000000000000000000001' }]);
        const findManySpy = vi.spyOn(prisma.prismaPool, 'findMany').mockResolvedValue([]);

        await loader.getPools({
            textSearch: 'usdc',
            first: 10,
            skip: 5,
            where: { chainIn: [Chain.SEPOLIA] },
        });

        expect(queryRawSpy).toHaveBeenCalledTimes(1);
        const sqlArg = queryRawSpy.mock.calls[0][0] as { strings: string[]; values: unknown[] };
        const joinedSql = sqlArg.strings.join('?');
        expect(joinedSql).toContain('p.id = d."poolId" AND p.chain = d.chain');

        // Secondary findMany must not re-apply take/skip
        expect(findManySpy).toHaveBeenCalledWith(
            expect.objectContaining({
                take: undefined,
                skip: undefined,
                where: expect.objectContaining({
                    id: { in: ['0x0000000000000000000000000000000000000001'], notIn: undefined },
                }),
            }),
        );
    });

    it('returns empty array without querying findMany when textSearch matches no pools', async () => {
        vi.spyOn(prisma, '$queryRaw').mockResolvedValue([]);
        const findManySpy = vi.spyOn(prisma.prismaPool, 'findMany').mockResolvedValue([]);

        const result = await loader.getPools({ textSearch: 'nonexistent' });

        expect(result).toEqual([]);
        expect(findManySpy).not.toHaveBeenCalled();
    });

    it('skips missing featured pools instead of crashing getFeaturedPools', async () => {
        vi.spyOn(contentControllerModule, 'ContentController').mockReturnValue({
            getFeaturedPools: vi.fn().mockResolvedValue([
                { poolId: '0xmissing', chain: Chain.SEPOLIA, primary: true, description: 'Missing' },
                { poolId: '0xpresent', chain: Chain.SEPOLIA, primary: false, description: 'Present' },
            ]),
        } as any);

        vi.spyOn(loader, 'getPool').mockImplementation(async (_fields, id) => {
            if (id === '0xmissing') {
                throw new Error('Pool with id does not exist');
            }
            return { id: '0xpresent', chain: Chain.SEPOLIA } as any;
        });

        const featured = await loader.getFeaturedPools([Chain.SEPOLIA]);

        expect(featured).toHaveLength(1);
        expect(featured[0].poolId).toBe('0xpresent');
    });

    it('returns undefined priceRateProviderData for zeroAddress and explicit unreviewed unsafe data for unreviewed non-zero rate providers', async () => {
        const aggregatorLoader = new PoolAggregatorLoader();
        vi.spyOn(prisma.prismaToken, 'findMany').mockResolvedValue([
            {
                address: '0xtoken0',
                chain: Chain.SEPOLIA,
                name: 'Token 0',
                symbol: 'TK0',
                decimals: 18,
                isBufferAllowed: true,
                maxDeposit: '0',
                maxWithdraw: '0',
                underlyingTokenAddress: null,
            } as any,
        ]);
        vi.spyOn(prisma.prismaTokenType, 'findMany').mockResolvedValue([]);
        vi.spyOn(prisma.prismaErc4626ReviewData, 'findMany').mockResolvedValue([]);
        vi.spyOn(prisma.prismaPriceRateProviderData, 'findMany').mockResolvedValue([]);
        const basePool = {
            id: '0xpool1',
            address: '0xpool1',
            chain: Chain.SEPOLIA,
            protocolVersion: 3,
            type: 'WEIGHTED',
            typeData: {},
            hook: null,
            liquidityManagement: null,
            dynamicData: {
                poolId: '0xpool1',
                swapFee: '0.003',
                aggregateSwapFee: '0.5',
                aggregateYieldFee: '0.5',
                totalShares: '100',
                totalShares24hAgo: '100',
                totalLiquidity: 1000,
                totalLiquidity24hAgo: 1000,
                isInRecoveryMode: false,
                isPaused: false,
                swapEnabled: true,
            },
            tokens: [
                {
                    id: '0xpool1-0xtoken0',
                    poolId: '0xpool1',
                    chain: Chain.SEPOLIA,
                    address: '0xtoken0',
                    index: 0,
                    balance: '1000',
                    balanceUSD: 1000,
                    weight: '0.5',
                    priceRate: '1',
                    priceRateProvider: '0x0000000000000000000000000000000000000000',
                    exemptFromProtocolYieldFee: false,
                    scalingFactor: '1',
                },
            ],
        };
        vi.spyOn(prisma.prismaPool, 'findMany').mockResolvedValue([basePool as any]);

        const pools = await aggregatorLoader.aggregatorPools({ where: { chainIn: [Chain.SEPOLIA] } });
        expect(pools).toHaveLength(1);
        expect(pools[0].poolTokens[0].priceRateProviderData).toBeUndefined();

        // Non-zero unreviewed rate provider: mapPoolToAggregatorPool populates explicit unsafe/unreviewed data, and aggregatorPools filters it out
        const unreviewedPool = {
            ...basePool,
            id: '0xpool2',
            address: '0xpool2',
            tokens: [
                {
                    ...basePool.tokens[0],
                    priceRateProvider: '0x0000000000000000000000000000000000000099',
                    token: {
                        address: '0xtoken0',
                        chain: Chain.SEPOLIA,
                        name: 'Token 0',
                        symbol: 'TK0',
                        decimals: 18,
                        isBufferAllowed: true,
                        maxDeposit: '0',
                        maxWithdraw: '0',
                        underlyingTokenAddress: null,
                        types: [],
                    },
                },
            ],
        };
        const mappedUnreviewed = (aggregatorLoader as any).mapPoolToAggregatorPool(unreviewedPool, {}, {}, {});
        expect(mappedUnreviewed.poolTokens[0].priceRateProviderData).toEqual({
            address: '0x0000000000000000000000000000000000000099',
            reviewed: false,
            name: null,
            summary: 'unsafe',
            reviewFile: null,
            warnings: [],
            upgradeableComponents: [],
        });

        // PoolGqlLoaderService.enrichWithRateproviderData also populates explicit unreviewed data.
        vi.spyOn(prisma.prismaPriceRateProviderData, 'findUnique').mockResolvedValue(null);
        const gqlPoolMock: any = {
            id: '0xpool2',
            chain: Chain.SEPOLIA,
            poolTokens: [
                {
                    address: '0xtoken0',
                    priceRateProvider: '0x0000000000000000000000000000000000000099',
                    hasNestedPool: false,
                },
            ],
        };
        await (loader as any).enrichWithRateproviderData(gqlPoolMock);
        expect(gqlPoolMock.poolTokens[0].priceRateProviderData).toEqual({
            address: '0x0000000000000000000000000000000000000099',
            reviewed: false,
            name: null,
            summary: 'unsafe',
            reviewFile: null,
            warnings: [],
            upgradeableComponents: [],
        });
    });

    it('keys rateProviderData by address and chain in TokenService.getTokenDefinition and returns empty warnings array for empty string', async () => {
        const tokenAddress = '0x0000000000000000000000000000000000000010';
        vi.spyOn(prisma.prismaToken, 'findUnique').mockResolvedValue({
            address: tokenAddress,
            chain: Chain.SEPOLIA,
            name: 'Token 0',
            symbol: 'TK0',
            decimals: 18,
            isBufferAllowed: true,
            coingeckoTokenId: null,
            underlyingTokenAddress: null,
            types: [],
        } as any);
        vi.spyOn(prisma.prismaPriceRateProviderData, 'findMany').mockResolvedValue([
            {
                chain: Chain.SEPOLIA,
                tokenAddress,
                rateProviderAddress: '0x0000000000000000000000000000000000000020',
                reviewed: true,
                summary: 'safe',
                warnings: '',
            } as any,
        ]);
        vi.spyOn(prisma.prismaErc4626ReviewData, 'findMany').mockResolvedValue([]);

        const def = await tokenService.getTokenDefinition(tokenAddress, Chain.SEPOLIA);
        expect(def?.rateProviderData?.address).toBe('0x0000000000000000000000000000000000000020');
        expect(def?.priceRateProviderData?.address).toBe('0x0000000000000000000000000000000000000020');
        expect(def?.rateProviderData?.warnings).toEqual([]);
    });

    it('filters tokensIn by address with equals and by token symbol with case-insensitive contains', async () => {
        const findManySpy = vi.spyOn(prisma.prismaPool, 'findMany').mockResolvedValue([]);

        await loader.getPools({
            where: {
                chainIn: [Chain.SEPOLIA],
                tokensIn: ['0x94a9D9AC8a22534E3FaCa9F4e7F2E2cf85d5E4C8', 'USDC'],
            },
        });

        expect(findManySpy).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    AND: [
                        {
                            OR: [
                                {
                                    allTokens: {
                                        some: {
                                            token: {
                                                address: {
                                                    equals: '0x94a9d9ac8a22534e3faca9f4e7f2e2cf85d5e4c8',
                                                },
                                            },
                                        },
                                    },
                                },
                                {
                                    allTokens: {
                                        some: {
                                            token: {
                                                symbol: {
                                                    contains: 'USDC',
                                                    mode: 'insensitive',
                                                },
                                            },
                                        },
                                    },
                                },
                            ],
                        },
                    ],
                }),
            }),
        );
    });

    it('keeps BOOSTED and BOOSTED_AAVE in categories while filtering out unknown dynamic tags', () => {
        const poolMock: any = {
            id: '0xpool1',
            address: '0xpool1',
            chain: Chain.SEPOLIA,
            protocolVersion: 3,
            type: 'STABLE',
            typeData: { amp: '100' },
            categories: ['BOOSTED', 'BOOSTED_AAVE', 'INCENTIVIZED', 'CUSTOM_UNLISTED_TAG'],
            hook: null,
            liquidityManagement: null,
            tokens: [],
            allTokens: [],
            aprItems: [],
            dynamicData: {
                poolId: '0xpool1',
                totalLiquidity: 1000,
                totalLiquidity24hAgo: 1000,
                totalShares: '100',
                totalShares24hAgo: '100',
                fees24h: 0,
                volume24h: 0,
                surplus24h: 0,
                fees48h: 0,
                volume48h: 0,
                surplus48h: 0,
                yieldCapture24h: 0,
                yieldCapture48h: 0,
                lifetimeVolume: 0,
                lifetimeSwapFees: 0,
                holdersCount: 1,
                swapsCount: 1,
                protocolFees24h: 0,
                protocolFees48h: 0,
                protocolYieldCapture24h: 0,
                protocolYieldCapture48h: 0,
            },
        };

        const minimal = loader.mapToMinimalGqlPool(poolMock);
        expect(minimal.categories).toEqual(['BOOSTED', 'BOOSTED_AAVE', 'INCENTIVIZED']);
        expect(minimal.tags).toEqual(['BOOSTED', 'BOOSTED_AAVE', 'INCENTIVIZED', 'CUSTOM_UNLISTED_TAG']);
    });

    describe('input validation', () => {
        it.each([
            ['negative skip', { skip: -5 }],
            ['negative first', { first: -1 }],
            ['excessive first', { first: 1001 }],
            ['excessive skip', { skip: 100_001 }],
            ['negative minTvl', { where: { minTvl: -10 } }],
            ['NaN minTvl', { where: { minTvl: Number.NaN } }],
            ['Infinity minTvl', { where: { minTvl: Number.POSITIVE_INFINITY } }],
            ['negative createTime.gt', { where: { createTime: { gt: -1 } } }],
            ['overflow createTime.lt', { where: { createTime: { lt: 2_147_483_648 } } }],
        ])(
            'rejects %s in getPools and getPoolsCount with BAD_USER_INPUT before hitting Prisma',
            async (_label, args) => {
                const findManySpy = vi.spyOn(prisma.prismaPool, 'findMany').mockResolvedValue([]);
                const countSpy = vi.spyOn(prisma.prismaPool, 'count').mockResolvedValue(0);
                const queryRawSpy = vi.spyOn(prisma, '$queryRaw').mockResolvedValue([]);

                await expect(loader.getPools(args as any)).rejects.toMatchObject({
                    extensions: { code: 'BAD_USER_INPUT' },
                });
                await expect(loader.getPoolsCount(args as any)).rejects.toMatchObject({
                    extensions: { code: 'BAD_USER_INPUT' },
                });

                expect(findManySpy).not.toHaveBeenCalled();
                expect(countSpy).not.toHaveBeenCalled();
                expect(queryRawSpy).not.toHaveBeenCalled();
            },
        );

        it('rejects negative skip/first and invalid minTvl on textSearch paths without running raw SQL', async () => {
            const queryRawSpy = vi.spyOn(prisma, '$queryRaw').mockResolvedValue([]);
            const findManySpy = vi.spyOn(prisma.prismaPool, 'findMany').mockResolvedValue([]);

            for (const args of [
                { textSearch: 'usdc', skip: -5 },
                { textSearch: 'usdc', first: -1 },
                { textSearch: 'usdc', where: { minTvl: -10 } },
                { textSearch: 'usdc', where: { minTvl: Number.POSITIVE_INFINITY } },
            ]) {
                await expect(loader.getPools(args as any)).rejects.toMatchObject({
                    extensions: { code: 'BAD_USER_INPUT' },
                });
                await expect(loader.getPoolsCount(args as any)).rejects.toMatchObject({
                    extensions: { code: 'BAD_USER_INPUT' },
                });
            }

            expect(queryRawSpy).not.toHaveBeenCalled();
            expect(findManySpy).not.toHaveBeenCalled();
        });

        it('validates pagination on userbalanceUsd in-memory slicing and handles first: 0', async () => {
            const findManySpy = vi.spyOn(prisma.prismaPool, 'findMany').mockResolvedValue([]);
            const userAddress = '0x00000000000000000000000000000000000000aa';

            await expect(
                loader.getPools({
                    skip: -5,
                    orderBy: 'userbalanceUsd',
                    where: { userAddress },
                }),
            ).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
            await expect(
                loader.getPools({
                    first: -1,
                    orderBy: 'userbalanceUsd',
                    where: { userAddress },
                }),
            ).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
            expect(findManySpy).not.toHaveBeenCalled();

            const poolMock: any = {
                id: '0xpool1',
                address: '0xpool1',
                chain: Chain.SEPOLIA,
                protocolVersion: 3,
                type: 'WEIGHTED',
                categories: [],
                hook: null,
                liquidityManagement: null,
                tokens: [],
                allTokens: [],
                aprItems: [],
                userWalletBalances: [{ balance: '10', balanceNum: 10 }],
                dynamicData: {
                    poolId: '0xpool1',
                    totalLiquidity: 1000,
                    totalLiquidity24hAgo: 1000,
                    totalShares: '100',
                    totalShares24hAgo: '100',
                    fees24h: 0,
                    volume24h: 0,
                    surplus24h: 0,
                    fees48h: 0,
                    volume48h: 0,
                    surplus48h: 0,
                    yieldCapture24h: 0,
                    yieldCapture48h: 0,
                    lifetimeVolume: 0,
                    lifetimeSwapFees: 0,
                    holdersCount: 1,
                    swapsCount: 1,
                    protocolFees24h: 0,
                    protocolFees48h: 0,
                    protocolYieldCapture24h: 0,
                    protocolYieldCapture48h: 0,
                },
            };
            findManySpy.mockResolvedValue([poolMock]);

            const zeroResult = await loader.getPools({
                first: 0,
                skip: 0,
                orderBy: 'userbalanceUsd',
                where: { userAddress },
            });
            expect(zeroResult).toEqual([]);
        });

        it('passes valid skip: 0, first: 20, minTvl: 0, minTvl: 1000, and createTime through unchanged', async () => {
            const findManySpy = vi.spyOn(prisma.prismaPool, 'findMany').mockResolvedValue([]);

            await loader.getPools({
                first: 20,
                skip: 0,
                where: {
                    chainIn: [Chain.SEPOLIA],
                    minTvl: 0,
                    createTime: { gt: 0, lt: 1_700_000_000 },
                },
            });

            expect(findManySpy).toHaveBeenCalledWith(
                expect.objectContaining({
                    take: 20,
                    skip: 0,
                    where: expect.objectContaining({
                        dynamicData: expect.objectContaining({
                            totalLiquidity: { gte: 0 },
                        }),
                        createTime: { gt: 0, lt: 1_700_000_000 },
                    }),
                }),
            );

            findManySpy.mockClear();
            await loader.getPools({
                first: 20,
                skip: 0,
                where: { chainIn: [Chain.SEPOLIA], minTvl: 1000 },
            });

            expect(findManySpy).toHaveBeenCalledWith(
                expect.objectContaining({
                    take: 20,
                    skip: 0,
                    where: expect.objectContaining({
                        dynamicData: expect.objectContaining({
                            totalLiquidity: { gte: 1000 },
                        }),
                    }),
                }),
            );
        });

        it('uses consistent >= minTvl semantics across textSearch raw SQL and follow-up Prisma query', async () => {
            const queryRawSpy = vi
                .spyOn(prisma, '$queryRaw')
                .mockResolvedValueOnce([{ id: '0x0000000000000000000000000000000000000001' }])
                .mockResolvedValueOnce([{ count: 1n }]);
            const findManySpy = vi.spyOn(prisma.prismaPool, 'findMany').mockResolvedValue([]);

            await loader.getPools({ textSearch: 'usdc', where: { chainIn: [Chain.SEPOLIA], minTvl: 0 } });
            expect(
                await loader.getPoolsCount({ textSearch: 'usdc', where: { chainIn: [Chain.SEPOLIA], minTvl: 0 } }),
            ).toBe(1);

            for (const [statement] of queryRawSpy.mock.calls) {
                const sql = statement as unknown as { strings: string[]; values: unknown[] };
                expect(sql.strings.join('?')).toContain('d."totalLiquidity" >= ?');
                expect(sql.values).toContain(0);
            }
            expect(findManySpy).toHaveBeenCalledWith(
                expect.objectContaining({
                    where: expect.objectContaining({
                        dynamicData: expect.objectContaining({
                            totalLiquidity: { gte: 0 },
                        }),
                    }),
                }),
            );
        });

        it.each([
            ['negative skip', { skip: -5 }],
            ['negative first', { first: -1 }],
            ['negative minTvl', { where: { minTvl: -10 } }],
            ['NaN minTvl', { where: { minTvl: Number.NaN } }],
            ['Infinity minTvl', { where: { minTvl: Number.POSITIVE_INFINITY } }],
            ['negative createTime.gt', { where: { createTime: { gt: -1 } } }],
        ])('rejects %s in PoolAggregatorLoader.aggregatorPools before hitting Prisma', async (_label, args) => {
            const aggregatorLoader = new PoolAggregatorLoader();
            const tokenSpy = vi.spyOn(prisma.prismaToken, 'findMany').mockResolvedValue([]);
            const poolSpy = vi.spyOn(prisma.prismaPool, 'findMany').mockResolvedValue([]);

            await expect(aggregatorLoader.aggregatorPools(args as any)).rejects.toMatchObject({
                extensions: { code: 'BAD_USER_INPUT' },
            });

            expect(tokenSpy).not.toHaveBeenCalled();
            expect(poolSpy).not.toHaveBeenCalled();
        });

        it('passes valid skip: 0, first: 20, and minTvl: 0 / 1000 in PoolAggregatorLoader.aggregatorPools', async () => {
            const aggregatorLoader = new PoolAggregatorLoader();
            vi.spyOn(prisma.prismaToken, 'findMany').mockResolvedValue([]);
            vi.spyOn(prisma.prismaTokenType, 'findMany').mockResolvedValue([]);
            vi.spyOn(prisma.prismaErc4626ReviewData, 'findMany').mockResolvedValue([]);
            vi.spyOn(prisma.prismaPriceRateProviderData, 'findMany').mockResolvedValue([]);
            const poolSpy = vi.spyOn(prisma.prismaPool, 'findMany').mockResolvedValue([]);

            await aggregatorLoader.aggregatorPools({
                first: 20,
                skip: 0,
                where: { chainIn: [Chain.SEPOLIA], minTvl: 0 },
            });
            expect(poolSpy).toHaveBeenCalledWith(
                expect.objectContaining({
                    take: 20,
                    skip: 0,
                    where: expect.objectContaining({
                        dynamicData: expect.objectContaining({
                            totalLiquidity: { gte: 0 },
                        }),
                    }),
                }),
            );

            poolSpy.mockClear();
            await aggregatorLoader.aggregatorPools({
                first: 20,
                skip: 0,
                where: { chainIn: [Chain.SEPOLIA], minTvl: 1000 },
            });
            expect(poolSpy).toHaveBeenCalledWith(
                expect.objectContaining({
                    take: 20,
                    skip: 0,
                    where: expect.objectContaining({
                        dynamicData: expect.objectContaining({
                            totalLiquidity: { gte: 1000 },
                        }),
                    }),
                }),
            );
        });
    });

    it('gates aggregatorPools canUseBufferForSwaps on isBufferAllowed and underlying BLOCKED_V3 while preserving undefined for non-ERC4626 tokens', async () => {
        const aggregatorLoader = new PoolAggregatorLoader();
        vi.spyOn(prisma.prismaToken, 'findMany').mockResolvedValue([
            {
                address: '0xallowed-wrap',
                chain: Chain.SEPOLIA,
                name: 'Allowed Wrapper',
                symbol: 'AW',
                decimals: 18,
                isBufferAllowed: true,
                maxDeposit: '0',
                maxWithdraw: '0',
                underlyingTokenAddress: '0xunderlying-ok',
            } as any,
            {
                address: '0xblocked-buffer-wrap',
                chain: Chain.SEPOLIA,
                name: 'Blocked Buffer Wrapper',
                symbol: 'BBW',
                decimals: 18,
                isBufferAllowed: false,
                maxDeposit: '0',
                maxWithdraw: '0',
                underlyingTokenAddress: '0xunderlying-ok',
            } as any,
            {
                address: '0xblocked-underlying-wrap',
                chain: Chain.SEPOLIA,
                name: 'Blocked Underlying Wrapper',
                symbol: 'BUW',
                decimals: 18,
                isBufferAllowed: true,
                maxDeposit: '0',
                maxWithdraw: '0',
                underlyingTokenAddress: '0xunderlying-blocked',
            } as any,
            {
                address: '0xplain',
                chain: Chain.SEPOLIA,
                name: 'Plain Token',
                symbol: 'PLN',
                decimals: 18,
                isBufferAllowed: true,
                maxDeposit: '0',
                maxWithdraw: '0',
                underlyingTokenAddress: null,
            } as any,
            {
                address: '0xunderlying-ok',
                chain: Chain.SEPOLIA,
                name: 'Underlying OK',
                symbol: 'UOK',
                decimals: 18,
                isBufferAllowed: true,
                maxDeposit: '0',
                maxWithdraw: '0',
                underlyingTokenAddress: null,
            } as any,
            {
                address: '0xunderlying-blocked',
                chain: Chain.SEPOLIA,
                name: 'Underlying Blocked',
                symbol: 'UBL',
                decimals: 18,
                isBufferAllowed: true,
                maxDeposit: '0',
                maxWithdraw: '0',
                underlyingTokenAddress: null,
            } as any,
        ]);
        vi.spyOn(prisma.prismaTokenType, 'findMany').mockResolvedValue([
            { chain: Chain.SEPOLIA, tokenAddress: '0xallowed-wrap', type: 'ERC4626' } as any,
            { chain: Chain.SEPOLIA, tokenAddress: '0xblocked-buffer-wrap', type: 'ERC4626' } as any,
            { chain: Chain.SEPOLIA, tokenAddress: '0xblocked-underlying-wrap', type: 'ERC4626' } as any,
            { chain: Chain.SEPOLIA, tokenAddress: '0xunderlying-blocked', type: 'BLOCKED_V3' } as any,
        ]);
        vi.spyOn(prisma.prismaErc4626ReviewData, 'findMany').mockResolvedValue([
            {
                chain: Chain.SEPOLIA,
                erc4626Address: '0xallowed-wrap',
                canUseBufferForSwaps: true,
                useUnderlyingForAddRemove: true,
                useWrappedForAddRemove: true,
            } as any,
            {
                chain: Chain.SEPOLIA,
                erc4626Address: '0xblocked-buffer-wrap',
                canUseBufferForSwaps: true,
                useUnderlyingForAddRemove: true,
                useWrappedForAddRemove: true,
            } as any,
            {
                chain: Chain.SEPOLIA,
                erc4626Address: '0xblocked-underlying-wrap',
                canUseBufferForSwaps: true,
                useUnderlyingForAddRemove: true,
                useWrappedForAddRemove: true,
            } as any,
        ]);
        vi.spyOn(prisma.prismaPriceRateProviderData, 'findMany').mockResolvedValue([]);

        const makePoolToken = (address: string, index: number) => ({
            id: `0xpool-${address}`,
            poolId: '0xpool',
            chain: Chain.SEPOLIA,
            address,
            index,
            balance: '1000',
            balanceUSD: 1000,
            weight: '0.25',
            priceRate: '1',
            priceRateProvider: '0x0000000000000000000000000000000000000000',
            exemptFromProtocolYieldFee: false,
            scalingFactor: '1',
        });

        vi.spyOn(prisma.prismaPool, 'findMany').mockResolvedValue([
            {
                id: '0xpool',
                address: '0xpool',
                chain: Chain.SEPOLIA,
                protocolVersion: 3,
                type: 'WEIGHTED',
                typeData: {},
                hook: null,
                liquidityManagement: null,
                dynamicData: {
                    poolId: '0xpool',
                    swapFee: '0.003',
                    aggregateSwapFee: '0.5',
                    aggregateYieldFee: '0.5',
                    totalShares: '100',
                    totalShares24hAgo: '100',
                    totalLiquidity: 4000,
                    totalLiquidity24hAgo: 4000,
                    isInRecoveryMode: false,
                    isPaused: false,
                    swapEnabled: true,
                },
                tokens: [
                    makePoolToken('0xallowed-wrap', 0),
                    makePoolToken('0xblocked-buffer-wrap', 1),
                    makePoolToken('0xblocked-underlying-wrap', 2),
                    makePoolToken('0xplain', 3),
                ],
            } as any,
        ]);

        const pools = await aggregatorLoader.aggregatorPools({ where: { chainIn: [Chain.SEPOLIA] } });
        expect(pools).toHaveLength(1);
        expect(pools[0].poolTokens.map((t) => [t.address, t.canUseBufferForSwaps])).toEqual([
            ['0xallowed-wrap', true],
            ['0xblocked-buffer-wrap', false],
            ['0xblocked-underlying-wrap', false],
            ['0xplain', undefined],
        ]);
    });

    it('filters out V3 pools with a BLOCKED_V3 pool address or pool token in aggregatorPools', async () => {
        const aggregatorLoader = new PoolAggregatorLoader();
        vi.spyOn(prisma.prismaToken, 'findMany').mockResolvedValue([
            {
                address: '0xok',
                chain: Chain.SEPOLIA,
                name: 'OK',
                symbol: 'OK',
                decimals: 18,
                isBufferAllowed: true,
                maxDeposit: '0',
                maxWithdraw: '0',
                underlyingTokenAddress: null,
            } as any,
            {
                address: '0xbad-token',
                chain: Chain.SEPOLIA,
                name: 'Bad',
                symbol: 'BAD',
                decimals: 18,
                isBufferAllowed: true,
                maxDeposit: '0',
                maxWithdraw: '0',
                underlyingTokenAddress: null,
            } as any,
        ]);
        vi.spyOn(prisma.prismaTokenType, 'findMany').mockResolvedValue([
            { chain: Chain.SEPOLIA, tokenAddress: '0xbad-token', type: 'BLOCKED_V3' } as any,
            { chain: Chain.SEPOLIA, tokenAddress: '0xblocked-pool', type: 'BLOCKED_V3' } as any,
        ]);
        vi.spyOn(prisma.prismaErc4626ReviewData, 'findMany').mockResolvedValue([]);
        vi.spyOn(prisma.prismaPriceRateProviderData, 'findMany').mockResolvedValue([]);

        const makePool = (id: string, tokenAddress: string) => ({
            id,
            address: id,
            chain: Chain.SEPOLIA,
            protocolVersion: 3,
            type: 'WEIGHTED',
            typeData: {},
            hook: null,
            liquidityManagement: null,
            dynamicData: {
                poolId: id,
                swapFee: '0.003',
                aggregateSwapFee: '0.5',
                aggregateYieldFee: '0.5',
                totalShares: '100',
                totalShares24hAgo: '100',
                totalLiquidity: 1000,
                totalLiquidity24hAgo: 1000,
                isInRecoveryMode: false,
                isPaused: false,
                swapEnabled: true,
            },
            tokens: [
                {
                    id: `${id}-${tokenAddress}`,
                    poolId: id,
                    chain: Chain.SEPOLIA,
                    address: tokenAddress,
                    index: 0,
                    balance: '1000',
                    balanceUSD: 1000,
                    weight: '1',
                    priceRate: '1',
                    priceRateProvider: '0x0000000000000000000000000000000000000000',
                    exemptFromProtocolYieldFee: false,
                    scalingFactor: '1',
                },
            ],
        });

        vi.spyOn(prisma.prismaPool, 'findMany').mockResolvedValue([
            makePool('0xclean-pool', '0xok') as any,
            makePool('0xblocked-token-pool', '0xbad-token') as any,
            makePool('0xblocked-pool', '0xok') as any,
        ]);

        const pools = await aggregatorLoader.aggregatorPools({ where: { chainIn: [Chain.SEPOLIA] } });
        expect(pools.map((p) => p.id)).toEqual(['0xclean-pool']);
    });
});
