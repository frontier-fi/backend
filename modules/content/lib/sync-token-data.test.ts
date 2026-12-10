import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Chain } from '@prisma/client';

const {
    mockTokenFindMany,
    mockTokenUpdate,
    mockTokenUpdateMany,
    mockTokenUpsert,
    mockTokenTypeFindMany,
    mockTokenTypeCreateMany,
    mockTokenTypeDeleteMany,
    mockTransaction,
    mockSyncErc4626Tokens,
    mockFetchErc20Headers,
    mockGetViemClient,
} = vi.hoisted(() => ({
    mockTokenFindMany: vi.fn(),
    mockTokenUpdate: vi.fn((args: unknown) => args),
    mockTokenUpdateMany: vi.fn((args: unknown) => args),
    mockTokenUpsert: vi.fn((args: unknown) => args),
    mockTokenTypeFindMany: vi.fn(),
    mockTokenTypeCreateMany: vi.fn((args: unknown) => args),
    mockTokenTypeDeleteMany: vi.fn((args: unknown) => args),
    mockTransaction: vi.fn(),
    mockSyncErc4626Tokens: vi.fn(),
    mockFetchErc20Headers: vi.fn(),
    mockGetViemClient: vi.fn(() => ({})),
}));

vi.mock('../../../prisma/prisma-client', () => ({
    prisma: {
        prismaToken: {
            findMany: mockTokenFindMany,
            update: mockTokenUpdate,
            updateMany: mockTokenUpdateMany,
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

vi.mock('../../sources/contracts', () => ({
    fetchErc20Headers: mockFetchErc20Headers,
}));

vi.mock('../../sources/viem-client', () => ({
    getViemClient: mockGetViemClient,
}));

import { contentSources } from '../../../config/content-sources';
import { resolveTokenLogoUri, syncTokenContentData } from './sync-token-data';

function stubMetadataFetch(
    overrides: Record<string, Record<string, unknown>>,
    blocklist: Record<string, string[]> = {},
) {
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
            if (url === contentSources.tokenOverrides) {
                return {
                    ok: true,
                    status: 200,
                    statusText: 'OK',
                    json: async () => overrides,
                };
            }
            if (url === contentSources.blockedTokens) {
                return {
                    ok: true,
                    status: 200,
                    statusText: 'OK',
                    json: async () => blocklist,
                };
            }
            throw new Error(`Unexpected fetch URL: ${url}`);
        }),
    );
}

describe('resolveTokenLogoUri', () => {
    it('resolves relative image filenames to metadata tokens/images and preserves https URLs', () => {
        expect(resolveTokenLogoUri('0xabc.png')).toBe(`${contentSources.tokenImagesBaseUrl}/0xabc.png`);
        expect(resolveTokenLogoUri('https://coin-images.coingecko.com/coins/images/1/large/x.png')).toBe(
            'https://coin-images.coingecko.com/coins/images/1/large/x.png',
        );
        expect(resolveTokenLogoUri(undefined)).toBeUndefined();
    });
});

describe('syncTokenContentData', () => {
    const existingAddress = '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238';
    const newAddress = '0xde46e43f46ff74a23a65ebb0580cbe3dfe684a17';

    beforeEach(() => {
        vi.clearAllMocks();
        mockTokenFindMany.mockResolvedValue([]);
        mockTokenTypeFindMany.mockResolvedValue([]);
        mockTransaction.mockResolvedValue([]);
        mockFetchErc20Headers.mockResolvedValue({});
    });

    it('updates existing tokens sparsely and pre-creates missing override tokens via on-chain ERC20 headers + syncErc4626Tokens', async () => {
        stubMetadataFetch({
            '11155111': {
                '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238': {
                    coingeckoId: 'usd-coin',
                },
                '0xDE46e43F46ff74A23a65EBb0580cbe3dFE684a17': {
                    logo: `${newAddress}.png`,
                },
            },
        });
        mockTokenFindMany.mockResolvedValueOnce([{ address: existingAddress, chain: Chain.SEPOLIA }]);
        mockFetchErc20Headers.mockResolvedValueOnce({
            [newAddress]: {
                name: 'Static Aave Ethereum DAI',
                symbol: 'stataEthDAI',
                decimals: 18,
            },
        });

        await syncTokenContentData([Chain.SEPOLIA]);

        // Existing token is updated ONLY with specified override fields (does not clobber name/symbol/logoURI)
        expect(mockTokenUpdate).toHaveBeenCalledWith({
            where: { address_chain: { address: existingAddress, chain: Chain.SEPOLIA } },
            data: {
                coingeckoTokenId: 'usd-coin',
                excludedFromCoingecko: false,
            },
        });

        // Missing token is fetched on-chain, created, and passed to syncErc4626Tokens
        expect(mockFetchErc20Headers).toHaveBeenCalledWith([newAddress], expect.anything());
        expect(mockTokenUpsert).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { address_chain: { address: newAddress, chain: Chain.SEPOLIA } },
                create: {
                    address: newAddress,
                    chain: Chain.SEPOLIA,
                    name: 'Static Aave Ethereum DAI',
                    symbol: 'stataEthDAI',
                    decimals: 18,
                    logoURI: `${contentSources.tokenImagesBaseUrl}/${newAddress}.png`,
                },
            }),
        );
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

    it('falls back to nativeAssetId for configured WETH on create when override omits coingeckoId', async () => {
        const configuredSepoliaWeth = '0xfff9976782d46cc05630d1f6ebab18b2324d6b14';
        stubMetadataFetch({
            '11155111': {
                '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14': {},
            },
        });
        mockTokenFindMany.mockResolvedValueOnce([]);
        mockFetchErc20Headers.mockResolvedValueOnce({
            [configuredSepoliaWeth]: {
                name: 'Wrapped Ether',
                symbol: 'WETH',
                decimals: 18,
            },
        });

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

    it('applies explicit coingeckoId: null exclusion and reconciles stale ERC4626 IDs, removed exclusions, and legacy tokenlist logos on full sync', async () => {
        const excludedAddress = '0x0000000000000000000000000000000000000001';
        const explicitErc4626Address = '0xd11c452fc99cf405034ee446803b6f6c1f6d5ed8';
        stubMetadataFetch({
            '1': {
                [excludedAddress]: { coingeckoId: null },
                [explicitErc4626Address]: { coingeckoId: 'treehouse-eth' },
            },
        });
        mockTokenFindMany.mockResolvedValueOnce([
            { address: excludedAddress, chain: Chain.MAINNET },
            { address: explicitErc4626Address, chain: Chain.MAINNET },
        ]);

        await syncTokenContentData([Chain.MAINNET]);

        expect(mockTokenUpdate).toHaveBeenCalledWith({
            where: { address_chain: { address: excludedAddress, chain: Chain.MAINNET } },
            data: {
                coingeckoTokenId: null,
                excludedFromCoingecko: true,
            },
        });
        expect(mockTokenUpdate).toHaveBeenCalledWith({
            where: { address_chain: { address: explicitErc4626Address, chain: Chain.MAINNET } },
            data: {
                coingeckoTokenId: 'treehouse-eth',
                excludedFromCoingecko: false,
            },
        });

        // Reconcile clears stale coingeckoTokenId on non-overridden ERC4626 tokens, preserving explicit overrides
        expect(mockTokenUpdateMany).toHaveBeenCalledWith({
            where: {
                chain: Chain.MAINNET,
                coingeckoTokenId: { not: null },
                types: { some: { type: 'ERC4626' } },
                address: { notIn: [explicitErc4626Address] },
            },
            data: { coingeckoTokenId: null },
        });
        expect(mockTokenUpdateMany).toHaveBeenCalledWith({
            where: {
                chain: Chain.MAINNET,
                excludedFromCoingecko: true,
                address: { notIn: [excludedAddress] },
            },
            data: { excludedFromCoingecko: false },
        });
        expect(mockTokenUpdateMany).toHaveBeenCalledWith({
            where: {
                chain: Chain.MAINNET,
                logoURI: { startsWith: 'https://raw.githubusercontent.com/frontier-fi/tokenlists/' },
            },
            data: { logoURI: null },
        });
    });

    it('skips missing override tokens whose on-chain ERC20 header fetch returns invalid metadata', async () => {
        const brokenAddress = '0x0000000000000000000000000000000000000bad';
        stubMetadataFetch({
            '1': {
                [brokenAddress]: { logo: `${brokenAddress}.png` },
            },
        });
        mockTokenFindMany.mockResolvedValueOnce([]);
        mockFetchErc20Headers.mockResolvedValueOnce({
            [brokenAddress]: {
                name: 'undefined',
                symbol: 'undefined',
                decimals: Number.NaN,
            },
        });

        await syncTokenContentData([Chain.MAINNET]);

        expect(mockTokenUpsert).not.toHaveBeenCalled();
        expect(mockSyncErc4626Tokens).not.toHaveBeenCalled();
    });

    it('filters to filterAddresses and skips full-chain reconciliation when scoped', async () => {
        stubMetadataFetch({
            '11155111': {
                [existingAddress]: { coingeckoId: 'usd-coin' },
                [newAddress]: { logo: `${newAddress}.png` },
            },
        });
        mockTokenFindMany.mockResolvedValueOnce([{ address: newAddress, chain: Chain.SEPOLIA }]);

        await syncTokenContentData([Chain.SEPOLIA], [newAddress]);

        expect(mockTokenUpdate).toHaveBeenCalledTimes(1);
        expect(mockTokenUpdate).toHaveBeenCalledWith({
            where: { address_chain: { address: newAddress, chain: Chain.SEPOLIA } },
            data: { logoURI: `${contentSources.tokenImagesBaseUrl}/${newAddress}.png` },
        });
        expect(mockFetchErc20Headers).not.toHaveBeenCalled();
        expect(mockSyncErc4626Tokens).not.toHaveBeenCalled();
        expect(mockTokenUpdateMany).not.toHaveBeenCalled();
    });

    it('syncs blocked tokens from JSON per chain, normalizes/dedupes addresses, ignores unconfigured chains, and removes stale entries', async () => {
        const blockedMainnetChecksum = '0x39b8B6385416f4cA36a20319F70D28621895279D';
        const blockedMainnetLower = blockedMainnetChecksum.toLowerCase();
        const missingFromDb = '0x3231Cb76718CDeF2155FC47b5286d82e6eDA273f';
        const staleBlockedId = '0x0000000000000000000000000000000000000099-MAINNET-BLOCKED_V3';

        stubMetadataFetch(
            {},
            {
                '1': [blockedMainnetChecksum, blockedMainnetLower, missingFromDb],
                '100': ['0x420CA0f9B9b604cE0fd9C18EF134C705e5Fa3430'],
            },
        );

        mockTokenFindMany.mockResolvedValueOnce([{ address: blockedMainnetLower, chain: Chain.MAINNET }]);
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
