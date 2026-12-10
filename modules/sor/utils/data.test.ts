import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearSorPoolsCache, getBasePoolsFromDb, getBufferPoolsFromDBPools, SORDbPool } from './data';
import { MAX_SOR_POOL_IDS } from './validation';
import { prisma } from '../../../prisma/prisma-client';
import { tokenService } from '../../token/token.service';

beforeEach(() => clearSorPoolsCache());
afterEach(() => {
    clearSorPoolsCache();
    vi.restoreAllMocks();
});

describe('routing safety', () => {
    it('rechecks provider verdicts and blocklists even when candidate pools are cached', async () => {
        const wrapped = '0x0000000000000000000000000000000000000462';
        const underlying = '0x0000000000000000000000000000000000000a01';
        const provider = '0x0000000000000000000000000000000000000099';
        const pool = {
            id: 'safety-pool',
            address: 'safety-pool',
            protocolVersion: 3,
            hook: null,
            tokens: [
                {
                    address: wrapped,
                    priceRateProvider: provider,
                    token: {
                        address: wrapped,
                        decimals: 6,
                        underlyingTokenAddress: underlying,
                        isBufferAllowed: true,
                        bufferBalanceWrapped: '1000',
                        bufferBalanceUnderlying: '1000',
                        unwrapRate: '1',
                        maxDeposit: '1000',
                        maxWithdraw: '1000',
                    },
                },
            ],
        };
        const poolQuery = vi.spyOn(prisma.prismaPool, 'findMany').mockResolvedValue([pool] as any);
        const blocks = vi.spyOn(prisma.prismaTokenType, 'findMany').mockResolvedValue([]);
        const bufferBlocks = vi.spyOn(prisma.prismaToken, 'findMany').mockResolvedValue([]);
        const providers = vi
            .spyOn(prisma.prismaPriceRateProviderData, 'findMany')
            .mockResolvedValue([{ rateProviderAddress: provider }] as any);
        vi.spyOn(tokenService, 'getTokens').mockResolvedValue([{ address: underlying, decimals: 6 }] as any);
        vi.spyOn(tokenService, 'getErc4626Data').mockResolvedValue({
            [wrapped]: {
                chain: 'SEPOLIA',
                erc4626Address: wrapped,
                assetAddress: underlying,
                canUseBufferForSwaps: true,
            },
        } as any);
        const load = () => getBasePoolsFromDb('SEPOLIA', 3, true, ['safety-pool']);
        expect((await load()).bufferPools).toHaveLength(1);
        expect(providers).toHaveBeenCalledWith(
            expect.objectContaining({ where: { chain: 'SEPOLIA', reviewed: true, summary: 'safe' } }),
        );
        providers.mockResolvedValue([]);
        expect((await load()).pools).toHaveLength(0);
        providers.mockResolvedValue([{ rateProviderAddress: provider }] as any);
        bufferBlocks.mockResolvedValue([{ address: wrapped }] as any);
        const disabledBuffer = await load();
        expect(disabledBuffer.pools).toHaveLength(1);
        expect(disabledBuffer.bufferPools).toHaveLength(0);
        bufferBlocks.mockResolvedValue([]);
        blocks.mockResolvedValue([{ tokenAddress: underlying }] as any);
        expect((await load()).bufferPools).toHaveLength(0);
        blocks.mockResolvedValue([{ tokenAddress: wrapped }] as any);
        expect((await load()).pools).toHaveLength(0);
        blocks.mockResolvedValue([{ tokenAddress: pool.address }] as any);
        expect((await load()).pools).toHaveLength(0);
        expect(poolQuery).toHaveBeenCalledTimes(1);
    });

    it('deduplicates concurrent cold getBasePoolsFromDb loads for the same chain and poolIds', async () => {
        const pool = {
            id: 'single-flight-pool',
            address: 'single-flight-pool',
            protocolVersion: 3,
            hook: null,
            tokens: [],
        };
        const poolQuery = vi.spyOn(prisma.prismaPool, 'findMany').mockImplementation((async () => {
            await Promise.resolve();
            return [pool];
        }) as any);
        vi.spyOn(prisma.prismaTokenType, 'findMany').mockResolvedValue([]);
        vi.spyOn(prisma.prismaToken, 'findMany').mockResolvedValue([]);
        vi.spyOn(prisma.prismaPriceRateProviderData, 'findMany').mockResolvedValue([]);
        vi.spyOn(tokenService, 'getErc4626Data').mockResolvedValue({});
        vi.spyOn(tokenService, 'getTokens').mockResolvedValue([]);

        const results = await Promise.all(
            Array.from({ length: 10 }, () => getBasePoolsFromDb('SEPOLIA', 3, true, ['single-flight-pool'])),
        );

        expect(poolQuery).toHaveBeenCalledTimes(1);
        expect(results.every((r) => r.pools.length === 1)).toBe(true);
    });

    it('caches base pools strictly per chain and filters poolIds in memory without extra DB queries', async () => {
        const poolA = { id: '0xpoola', address: '0xpoola', protocolVersion: 3, hook: null, tokens: [] };
        const poolB = { id: '0xpoolb', address: '0xpoolb', protocolVersion: 3, hook: null, tokens: [] };
        const poolQuery = vi.spyOn(prisma.prismaPool, 'findMany').mockResolvedValue([poolA, poolB] as any);
        vi.spyOn(prisma.prismaTokenType, 'findMany').mockResolvedValue([]);
        vi.spyOn(prisma.prismaToken, 'findMany').mockResolvedValue([]);
        vi.spyOn(prisma.prismaPriceRateProviderData, 'findMany').mockResolvedValue([]);
        vi.spyOn(tokenService, 'getErc4626Data').mockResolvedValue({});
        vi.spyOn(tokenService, 'getTokens').mockResolvedValue([]);

        const onlyA = await getBasePoolsFromDb('SEPOLIA', 3, true, ['0xPoolA']);
        const onlyB = await getBasePoolsFromDb('SEPOLIA', 3, true, ['0xpoolb']);
        const both = await getBasePoolsFromDb('SEPOLIA', 3, true, ['0xpoolb', '0xpoola']);
        const emptyFilter = await getBasePoolsFromDb('SEPOLIA', 3, true, []);
        const unfiltered = await getBasePoolsFromDb('SEPOLIA', 3, true);

        expect(poolQuery).toHaveBeenCalledTimes(1);
        expect(onlyA.pools.map((p) => p.id)).toEqual(['0xpoola']);
        expect(onlyB.pools.map((p) => p.id)).toEqual(['0xpoolb']);
        expect(both.pools.map((p) => p.id)).toEqual(['0xpoola', '0xpoolb']);
        expect(emptyFilter.pools.map((p) => p.id)).toEqual(['0xpoola', '0xpoolb']);
        expect(unfiltered.pools.map((p) => p.id)).toEqual(['0xpoola', '0xpoolb']);
    });

    it('applies the $100 liquidity threshold on non-Sepolia chains only during automatic selection, preserving explicit poolIds quotes', async () => {
        const lowLiqPool = {
            id: '0xlowliq',
            address: '0xlowliq',
            protocolVersion: 3,
            hook: null,
            tokens: [],
            dynamicData: { totalLiquidity: 10 },
        };
        const liquidPool = {
            id: '0xliquid',
            address: '0xliquid',
            protocolVersion: 3,
            hook: null,
            tokens: [],
            dynamicData: { totalLiquidity: 500 },
        };
        const poolQuery = vi.spyOn(prisma.prismaPool, 'findMany').mockResolvedValue([lowLiqPool, liquidPool] as any);
        vi.spyOn(prisma.prismaTokenType, 'findMany').mockResolvedValue([]);
        vi.spyOn(prisma.prismaToken, 'findMany').mockResolvedValue([]);
        vi.spyOn(prisma.prismaPriceRateProviderData, 'findMany').mockResolvedValue([]);
        vi.spyOn(tokenService, 'getErc4626Data').mockResolvedValue({});
        vi.spyOn(tokenService, 'getTokens').mockResolvedValue([]);

        const automatic = await getBasePoolsFromDb('BASE', 3, true);
        const automaticEmpty = await getBasePoolsFromDb('BASE', 3, true, []);
        const explicitLowLiq = await getBasePoolsFromDb('BASE', 3, true, ['0xlowliq']);

        expect(poolQuery).toHaveBeenCalledTimes(1);
        expect(poolQuery).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    chain: 'BASE',
                    NOT: {
                        categories: {
                            has: 'BLACK_LISTED',
                        },
                    },
                    dynamicData: {
                        totalSharesNum: { gt: 0.000000000001 },
                        swapEnabled: true,
                        isPaused: false,
                    },
                }),
            }),
        );
        expect(automatic.pools.map((p) => p.id)).toEqual(['0xliquid']);
        expect(automaticEmpty.pools.map((p) => p.id)).toEqual(['0xliquid']);
        expect(explicitLowLiq.pools.map((p) => p.id)).toEqual(['0xlowliq']);
    });

    it('excludes BLACK_LISTED pools at the DB query level and in memory even when requested via explicit poolIds', async () => {
        const blacklistedPool = {
            id: '0x1111111111111111111111111111111111111111',
            address: '0x1111111111111111111111111111111111111111',
            protocolVersion: 3,
            categories: ['BLACK_LISTED'],
            hook: null,
            tokens: [],
            dynamicData: { totalLiquidity: 100_000 },
        };
        const healthyPool = {
            id: '0x2222222222222222222222222222222222222222',
            address: '0x2222222222222222222222222222222222222222',
            protocolVersion: 3,
            categories: [],
            hook: null,
            tokens: [],
            dynamicData: { totalLiquidity: 100_000 },
        };
        const poolQuery = vi
            .spyOn(prisma.prismaPool, 'findMany')
            .mockResolvedValue([blacklistedPool, healthyPool] as any);
        vi.spyOn(prisma.prismaTokenType, 'findMany').mockResolvedValue([]);
        vi.spyOn(prisma.prismaToken, 'findMany').mockResolvedValue([]);
        vi.spyOn(prisma.prismaPriceRateProviderData, 'findMany').mockResolvedValue([]);
        vi.spyOn(tokenService, 'getErc4626Data').mockResolvedValue({});
        vi.spyOn(tokenService, 'getTokens').mockResolvedValue([]);

        const automatic = await getBasePoolsFromDb('BASE', 3, true);
        const explicit = await getBasePoolsFromDb('BASE', 3, true, [blacklistedPool.id]);

        expect(poolQuery).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    NOT: {
                        categories: {
                            has: 'BLACK_LISTED',
                        },
                    },
                }),
            }),
        );
        expect(automatic.pools.map((p) => p.id)).toEqual([healthyPool.id]);
        expect(explicit.pools).toEqual([]);
    });

    it('rejects poolIds arrays exceeding MAX_SOR_POOL_IDS with 400 BAD_USER_INPUT before hitting the DB', async () => {
        const poolQuery = vi.spyOn(prisma.prismaPool, 'findMany').mockResolvedValue([]);
        const tooMany = Array.from({ length: MAX_SOR_POOL_IDS + 1 }, (_, i) => `0xpool${i}`);

        await expect(getBasePoolsFromDb('SEPOLIA', 3, true, tooMany)).rejects.toMatchObject({
            extensions: { code: 'BAD_USER_INPUT', http: { status: 400 } },
        });
        expect(poolQuery).not.toHaveBeenCalled();
    });
});

describe('getBufferPoolsFromDBPools', () => {
    it('deduplicates buffer pools when multiple v3 pools share the same ERC4626 token', async () => {
        const wrappedAddress = '0x0000000000000000000000000000000000000462';
        const underlyingAddress = '0x0000000000000000000000000000000000000a01';

        vi.spyOn(tokenService, 'getErc4626Data').mockResolvedValue({
            [wrappedAddress]: {
                chain: 'SEPOLIA',
                erc4626Address: wrappedAddress,
                assetAddress: underlyingAddress,
                canUseBufferForSwaps: true,
                useUnderlyingForAddRemove: true,
                useWrappedForAddRemove: true,
                summary: 'safe',
                warnings: [],
            } as any,
        });

        vi.spyOn(tokenService, 'getTokens').mockResolvedValue([
            {
                address: underlyingAddress,
                chain: 'SEPOLIA',
                decimals: 6,
                symbol: 'USDC',
                name: 'USD Coin',
            } as any,
        ]);

        const makePool = (id: string): SORDbPool =>
            ({
                id,
                address: id,
                chain: 'SEPOLIA',
                protocolVersion: 3,
                tokens: [
                    {
                        address: wrappedAddress,
                        token: {
                            address: wrappedAddress,
                            decimals: 6,
                            underlyingTokenAddress: underlyingAddress,
                            bufferBalanceWrapped: '1000',
                            bufferBalanceUnderlying: '1000',
                            unwrapRate: '1',
                            maxWithdraw: '5000',
                            maxDeposit: '5000',
                        },
                    },
                ],
            }) as unknown as SORDbPool;

        const pools = [
            makePool('0x0000000000000000000000000000000000000001'),
            makePool('0x0000000000000000000000000000000000000002'),
        ];

        const bufferPools = await getBufferPoolsFromDBPools(pools, 'SEPOLIA');

        expect(bufferPools).toHaveLength(1);
        expect(bufferPools[0].address).toBe(wrappedAddress);
        expect(bufferPools[0].underlyingToken.address).toBe(underlyingAddress);

        pools.forEach((pool) => {
            pool.tokens[0].token.isBufferAllowed = false;
        });
        expect(await getBufferPoolsFromDBPools(pools, 'SEPOLIA')).toEqual([]);

        vi.restoreAllMocks();
    });
});
