import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Chain } from '@prisma/client';

const {
    mockTokenFindMany,
    mockTokenUpsert,
    mockTokenTypeFindMany,
    mockTokenTypeCreateMany,
    mockTokenTypeDeleteMany,
    mockTransaction,
    mockSyncErc4626Tokens,
    mockGetViemClient,
} = vi.hoisted(() => ({
    mockTokenFindMany: vi.fn(),
    mockTokenUpsert: vi.fn((args: unknown) => args),
    mockTokenTypeFindMany: vi.fn(),
    mockTokenTypeCreateMany: vi.fn(),
    mockTokenTypeDeleteMany: vi.fn(),
    mockTransaction: vi.fn(),
    mockSyncErc4626Tokens: vi.fn(),
    mockGetViemClient: vi.fn(() => ({})),
}));

vi.mock('../../../prisma/prisma-client', () => ({
    prisma: {
        prismaToken: {
            findMany: mockTokenFindMany,
            upsert: mockTokenUpsert,
        },
        prismaTokenType: {
            findMany: mockTokenTypeFindMany,
            createMany: mockTokenTypeCreateMany,
            deleteMany: mockTokenTypeDeleteMany,
        },
        $transaction: mockTransaction,
    },
}));

vi.mock('../../actions/token/sync-erc4626-tokens', () => ({
    syncErc4626Tokens: mockSyncErc4626Tokens,
}));

vi.mock('../../sources/viem-client', () => ({
    getViemClient: mockGetViemClient,
}));

import { syncTokenContentData } from './sync-token-data';

describe('syncTokenContentData', () => {
    const existingAddress = '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238';
    const newAddress = '0xde46e43f46ff74a23a65ebb0580cbe3dfe684a17';

    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubGlobal(
            'fetch',
            vi.fn(async (url: string) => {
                if (url.includes('tokenlist')) {
                    return {
                        ok: true,
                        json: async () => ({
                            name: 'Test List',
                            timestamp: '2026-10-28T00:00:00Z',
                            tokens: [
                                {
                                    chainId: 11155111,
                                    address: existingAddress,
                                    name: 'USDC',
                                    symbol: 'USDC',
                                    decimals: 6,
                                    logoURI: '',
                                },
                                {
                                    chainId: 11155111,
                                    address: newAddress,
                                    name: 'Static Aave Ethereum DAI',
                                    symbol: 'stataEthDAI',
                                    decimals: 18,
                                    logoURI: '',
                                },
                            ],
                        }),
                    };
                }
                return {
                    ok: true,
                    json: async () => ({}),
                };
            }),
        );
        mockTokenTypeFindMany.mockResolvedValue([]);
        mockTransaction.mockResolvedValue([]);
    });

    it('calls syncErc4626Tokens only for tokens not already in PrismaToken', async () => {
        mockTokenFindMany.mockResolvedValueOnce([{ address: existingAddress, chain: Chain.SEPOLIA }]);

        await syncTokenContentData([Chain.SEPOLIA]);

        expect(mockSyncErc4626Tokens).toHaveBeenCalledTimes(1);
        expect(mockSyncErc4626Tokens).toHaveBeenCalledWith(expect.anything(), Chain.SEPOLIA, [
            {
                address: newAddress,
                decimals: 18,
                name: 'Static Aave Ethereum DAI',
                symbol: 'stataEthDAI',
                chain: Chain.SEPOLIA,
            },
        ]);
    });

    it('skips syncErc4626Tokens when all tokenlist tokens already exist in PrismaToken', async () => {
        mockTokenFindMany.mockResolvedValueOnce([
            { address: existingAddress, chain: Chain.SEPOLIA },
            { address: newAddress, chain: Chain.SEPOLIA },
        ]);

        await syncTokenContentData([Chain.SEPOLIA]);

        expect(mockSyncErc4626Tokens).not.toHaveBeenCalled();
    });

    it('falls back to nativeAssetId for configured WETH when tokenlist omits coingeckoId', async () => {
        const configuredSepoliaWeth = '0xfff9976782d46cc05630d1f6ebab18b2324d6b14';
        vi.stubGlobal(
            'fetch',
            vi.fn(async (url: string) => {
                if (url.includes('tokenlist')) {
                    return {
                        ok: true,
                        json: async () => ({
                            name: 'Test List',
                            timestamp: '2026-10-28T00:00:00Z',
                            tokens: [
                                {
                                    chainId: 11155111,
                                    address: '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14',
                                    name: 'Wrapped Ether',
                                    symbol: 'WETH',
                                    decimals: 18,
                                    logoURI: '',
                                },
                            ],
                        }),
                    };
                }
                return {
                    ok: true,
                    json: async () => ({}),
                };
            }),
        );
        mockTokenFindMany.mockResolvedValueOnce([{ address: configuredSepoliaWeth, chain: Chain.SEPOLIA }]);

        await syncTokenContentData([Chain.SEPOLIA]);

        expect(mockTokenUpsert).toHaveBeenCalledWith(
            expect.objectContaining({
                create: expect.objectContaining({
                    address: configuredSepoliaWeth,
                    coingeckoTokenId: 'ethereum',
                }),
            }),
        );
    });

    it('marks tokens with extensions.coingeckoId: null as excludedFromCoingecko without affecting omitted extensions', async () => {
        const excludedAddress = '0x0000000000000000000000000000000000000001';
        const unannotatedAddress = '0x0000000000000000000000000000000000000002';
        vi.stubGlobal(
            'fetch',
            vi.fn(async (url: string) => {
                if (url.includes('tokenlist')) {
                    return {
                        ok: true,
                        json: async () => ({
                            name: 'Test List',
                            timestamp: '2026-10-28T00:00:00Z',
                            tokens: [
                                {
                                    chainId: 11155111,
                                    address: excludedAddress,
                                    name: 'Excluded Token',
                                    symbol: 'EXCL',
                                    decimals: 18,
                                    logoURI: '',
                                    extensions: { coingeckoId: null },
                                },
                                {
                                    chainId: 11155111,
                                    address: unannotatedAddress,
                                    name: 'Plain Token',
                                    symbol: 'PLAIN',
                                    decimals: 18,
                                    logoURI: '',
                                },
                            ],
                        }),
                    };
                }
                return {
                    ok: true,
                    json: async () => ({}),
                };
            }),
        );
        mockTokenFindMany.mockResolvedValueOnce([
            { address: excludedAddress, chain: Chain.SEPOLIA },
            { address: unannotatedAddress, chain: Chain.SEPOLIA },
        ]);

        await syncTokenContentData([Chain.SEPOLIA]);

        expect(mockTokenUpsert).toHaveBeenCalledWith(
            expect.objectContaining({
                update: expect.objectContaining({
                    address: excludedAddress,
                    coingeckoTokenId: null,
                    excludedFromCoingecko: true,
                }),
            }),
        );
        const plainUpsert = mockTokenUpsert.mock.calls.find(
            ([call]) => (call as { create: { address: string } }).create.address === unannotatedAddress,
        )?.[0] as { create: Record<string, unknown> };
        expect(plainUpsert.create).not.toHaveProperty('excludedFromCoingecko');
    });

    it('filters upserts to filterAddresses and skips full-chain token scans when scoped', async () => {
        await syncTokenContentData([Chain.SEPOLIA], [newAddress]);

        expect(mockTokenUpsert).toHaveBeenCalledTimes(1);
        expect(mockTokenUpsert).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { address_chain: { address: newAddress, chain: Chain.SEPOLIA } },
            }),
        );
        expect(mockSyncErc4626Tokens).not.toHaveBeenCalled();
        expect(mockTokenFindMany).not.toHaveBeenCalled();
    });

    it('syncs blocked tokens from JSON per chain, normalizes/dedupes addresses, ignores unconfigured chains, and removes stale entries', async () => {
        const blockedMainnetChecksum = '0x39b8B6385416f4cA36a20319F70D28621895279D';
        const blockedMainnetLower = blockedMainnetChecksum.toLowerCase();
        const missingFromDb = '0x3231Cb76718CDeF2155FC47b5286d82e6eDA273f';
        const staleBlockedId = '0x0000000000000000000000000000000000000099-MAINNET-BLOCKED_V3';

        vi.stubGlobal(
            'fetch',
            vi.fn(async (url: string) => {
                if (url.includes('tokenlist')) {
                    return {
                        ok: true,
                        json: async () => ({
                            name: 'Test List',
                            timestamp: '2026-10-28T00:00:00Z',
                            tokens: [],
                        }),
                    };
                }
                return {
                    ok: true,
                    json: async () => ({
                        '1': [blockedMainnetChecksum, blockedMainnetLower, missingFromDb],
                        '100': ['0x420CA0f9B9b604cE0fd9C18EF134C705e5Fa3430'],
                    }),
                };
            }),
        );

        mockTokenFindMany
            .mockResolvedValueOnce([])
            .mockResolvedValueOnce([{ address: blockedMainnetLower, chain: Chain.MAINNET }]);
        mockTokenTypeFindMany.mockResolvedValueOnce([
            {
                id: staleBlockedId,
                tokenAddress: '0x0000000000000000000000000000000000000099',
                chain: Chain.MAINNET,
                type: 'BLOCKED_V3',
            },
        ]);

        await syncTokenContentData([Chain.MAINNET]);

        expect(mockTokenTypeCreateMany).toHaveBeenCalledWith({
            skipDuplicates: true,
            data: [
                {
                    id: `${blockedMainnetLower}-MAINNET-BLOCKED_V3`,
                    type: 'BLOCKED_V3',
                    tokenAddress: blockedMainnetLower,
                    chain: Chain.MAINNET,
                },
            ],
        });
        expect(mockTokenTypeDeleteMany).toHaveBeenCalledWith({
            where: { id: { in: [staleBlockedId] } },
        });
    });
});
