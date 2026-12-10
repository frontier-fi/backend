import { prisma } from '../../../prisma/prisma-client';
import { chainIdToChain, chainToChainId as chainToIdMap } from '../../../config/chain-id-to-chain';
import { Chain, Prisma, PrismaTokenTypeOption } from '@prisma/client';
import { contentSources } from '../../../config/content-sources';
import { syncErc4626Tokens } from '../../actions/token/sync-erc4626-tokens';
import { fetchErc20Headers } from '../../sources/contracts';
import { getViemClient } from '../../sources/viem-client';
import { logger } from '../../common/logger';
import config from '../../../config';

const ERC20_HEADERS_CHUNK_SIZE = 50;
const LEGACY_TOKENLIST_LOGO_PREFIX = 'https://raw.githubusercontent.com/frontier-fi/tokenlists/';

export interface TokenOverride {
    name?: string;
    symbol?: string;
    logo?: string;
    coingeckoId?: string | null;
}

export type TokenOverridesByChain = {
    [chainId: string]: {
        [address: string]: TokenOverride;
    };
};

interface NormalizedTokenOverride {
    chain: Chain;
    address: string;
    override: TokenOverride;
}

function sanitizeString(value: string): string {
    return value.replace(/[\x00]/g, '').trim();
}

function resolveOnchainField(value: string | undefined): string | undefined {
    if (!value || value === 'undefined') {
        return undefined;
    }
    const cleaned = sanitizeString(value);
    return cleaned.length > 0 ? cleaned : undefined;
}

export function resolveTokenLogoUri(logo: string | undefined): string | undefined {
    if (!logo) {
        return undefined;
    }
    if (/^https?:\/\//i.test(logo)) {
        return logo;
    }
    return `${contentSources.tokenImagesBaseUrl}/${logo}`;
}

function getCoingeckoFields(
    override: TokenOverride,
    chain: Chain,
    address: string,
    isCreate: boolean,
): { coingeckoTokenId?: string | null; excludedFromCoingecko?: boolean } {
    const hasCoingeckoId = Object.hasOwn(override, 'coingeckoId');
    if (hasCoingeckoId && override.coingeckoId === null) {
        return {
            coingeckoTokenId: null,
            excludedFromCoingecko: true,
        };
    }
    if (typeof override.coingeckoId === 'string' && override.coingeckoId.length > 0) {
        return {
            coingeckoTokenId: override.coingeckoId,
            excludedFromCoingecko: false,
        };
    }
    if (isCreate && address === config[chain]?.weth.address.toLowerCase()) {
        const nativeAssetId = config[chain]?.coingecko.nativeAssetId;
        if (nativeAssetId) {
            return { coingeckoTokenId: nativeAssetId };
        }
    }
    return {};
}

export async function syncTokenContentData(chains: Chain[], filterAddresses?: string[]): Promise<void> {
    const response = await fetch(contentSources.tokenOverrides);
    if (!response.ok) {
        throw new Error(`Failed to fetch token overrides: ${response.status} ${response.statusText}`);
    }
    const overridesByChain = (await response.json()) as TokenOverridesByChain;

    const allowedAddressSet = filterAddresses ? new Set(filterAddresses.map((addr) => addr.toLowerCase())) : null;
    const allEntriesByChain = new Map<Chain, NormalizedTokenOverride[]>();
    const scopedEntries: NormalizedTokenOverride[] = [];

    for (const chain of chains) {
        const chainId = chainToIdMap[chain];
        const rawChainOverrides = chainId ? overridesByChain[chainId] : undefined;
        const deduped = new Map<string, TokenOverride>();

        if (rawChainOverrides && typeof rawChainOverrides === 'object') {
            for (const [rawAddress, override] of Object.entries(rawChainOverrides)) {
                if (!override || typeof override !== 'object') {
                    continue;
                }
                deduped.set(rawAddress.toLowerCase(), override);
            }
        }

        const chainEntries: NormalizedTokenOverride[] = Array.from(deduped.entries()).map(([address, override]) => ({
            chain,
            address,
            override,
        }));
        allEntriesByChain.set(chain, chainEntries);

        for (const entry of chainEntries) {
            if (!allowedAddressSet || allowedAddressSet.has(entry.address)) {
                scopedEntries.push(entry);
            }
        }
    }

    const existingTokens =
        scopedEntries.length > 0
            ? await prisma.prismaToken.findMany({
                  where: {
                      OR: scopedEntries.map(({ chain, address }) => ({ chain, address })),
                  },
                  select: { address: true, chain: true },
              })
            : [];
    const existingTokenKeys = new Set(existingTokens.map((token) => `${token.address}-${token.chain}`));

    const existingEntries: NormalizedTokenOverride[] = [];
    const missingEntriesByChain = new Map<Chain, NormalizedTokenOverride[]>();

    for (const entry of scopedEntries) {
        if (existingTokenKeys.has(`${entry.address}-${entry.chain}`)) {
            existingEntries.push(entry);
        } else {
            const list = missingEntriesByChain.get(entry.chain) ?? [];
            list.push(entry);
            missingEntriesByChain.set(entry.chain, list);
        }
    }

    type WriteOp = {
        chain: Chain;
        address: string;
        operation: Prisma.PrismaPromise<unknown>;
    };

    const writeOps: WriteOp[] = [];
    const newlyCreatedByChain = new Map<
        Chain,
        { address: string; decimals: number; name: string; symbol: string; chain: Chain }[]
    >();

    for (const { chain, address, override } of existingEntries) {
        const logoURI = resolveTokenLogoUri(override.logo);
        const cgFields = getCoingeckoFields(override, chain, address, false);
        const updateData: Prisma.PrismaTokenUpdateInput = {
            ...(override.name !== undefined ? { name: sanitizeString(override.name) } : {}),
            ...(override.symbol !== undefined ? { symbol: sanitizeString(override.symbol) } : {}),
            ...(logoURI !== undefined ? { logoURI } : {}),
            ...cgFields,
        };

        if (Object.keys(updateData).length > 0) {
            writeOps.push({
                chain,
                address,
                operation: prisma.prismaToken.update({
                    where: { address_chain: { address, chain } },
                    data: updateData,
                }),
            });
        }
    }

    for (const [chain, missingEntries] of missingEntriesByChain.entries()) {
        const viemClient = getViemClient(chain);
        const headers: Record<string, { name: string; symbol: string; decimals: number }> = {};

        try {
            for (let i = 0; i < missingEntries.length; i += ERC20_HEADERS_CHUNK_SIZE) {
                const chunk = missingEntries
                    .slice(i, i + ERC20_HEADERS_CHUNK_SIZE)
                    .map((entry) => entry.address as `0x${string}`);
                Object.assign(headers, await fetchErc20Headers(chunk, viemClient));
            }
        } catch (error) {
            logger.error('Failed to fetch on-chain ERC20 headers for missing override tokens', {
                chain,
                count: missingEntries.length,
                err: error,
            });
            continue;
        }

        const createdForChain: { address: string; decimals: number; name: string; symbol: string; chain: Chain }[] = [];

        for (const { address, override } of missingEntries) {
            const header = headers[address];
            const decimals = header?.decimals;
            const name =
                override.name !== undefined ? sanitizeString(override.name) : resolveOnchainField(header?.name);
            const symbol =
                override.symbol !== undefined ? sanitizeString(override.symbol) : resolveOnchainField(header?.symbol);

            if (!Number.isInteger(decimals) || decimals < 0 || !name || !symbol) {
                logger.warn('Skipping token override pre-creation due to invalid on-chain ERC20 metadata', {
                    chain,
                    address,
                    decimals,
                    hasName: Boolean(name),
                    hasSymbol: Boolean(symbol),
                });
                continue;
            }

            const logoURI = resolveTokenLogoUri(override.logo);
            const cgFields = getCoingeckoFields(override, chain, address, true);
            const createData = {
                address,
                chain,
                name,
                symbol,
                decimals,
                ...(logoURI !== undefined ? { logoURI } : {}),
                ...cgFields,
            };

            writeOps.push({
                chain,
                address,
                operation: prisma.prismaToken.upsert({
                    where: { address_chain: { address, chain } },
                    create: createData,
                    update: {
                        ...(override.name !== undefined ? { name } : {}),
                        ...(override.symbol !== undefined ? { symbol } : {}),
                        ...(logoURI !== undefined ? { logoURI } : {}),
                        ...cgFields,
                    },
                }),
            });

            createdForChain.push({ address, decimals, name, symbol, chain });
        }

        if (createdForChain.length > 0) {
            newlyCreatedByChain.set(chain, createdForChain);
        }
    }

    // Sort deterministically by (chain, address) so concurrent transactions acquire row locks in the same order
    writeOps.sort((a, b) => a.chain.localeCompare(b.chain) || a.address.localeCompare(b.address));

    if (writeOps.length > 0) {
        await prisma.$transaction(writeOps.map((op) => op.operation));
    }

    for (const [chain, createdTokens] of newlyCreatedByChain.entries()) {
        await syncErc4626Tokens(getViemClient(chain), chain, createdTokens);
    }

    if (!allowedAddressSet && chains.length > 0) {
        await reconcileChainTokenOverrides(chains, allEntriesByChain);
    }

    await syncBlockedTokens();
}

/**
 * Reconciles declarative override state on full sync:
 * - Clears stale CoinGecko IDs from ERC4626 tokens unless explicitly overridden with a string coingeckoId
 * - Resets excludedFromCoingecko for tokens no longer explicitly excluded via `coingeckoId: null`
 * - Clears legacy frontier-fi/tokenlists logo URIs so CoinGecko-backed tokens can backfill cleanly
 */
async function reconcileChainTokenOverrides(
    chains: Chain[],
    entriesByChain: Map<Chain, NormalizedTokenOverride[]>,
): Promise<void> {
    for (const chain of chains) {
        const entries = entriesByChain.get(chain) ?? [];
        const explicitStringCoingeckoIds = entries
            .filter(({ override }) => typeof override.coingeckoId === 'string' && override.coingeckoId.length > 0)
            .map(({ address }) => address);
        const explicitNullCoingeckoIds = entries
            .filter(({ override }) => Object.hasOwn(override, 'coingeckoId') && override.coingeckoId === null)
            .map(({ address }) => address);

        await prisma.$transaction([
            prisma.prismaToken.updateMany({
                where: {
                    chain,
                    coingeckoTokenId: { not: null },
                    types: { some: { type: PrismaTokenTypeOption.ERC4626 } },
                    ...(explicitStringCoingeckoIds.length > 0
                        ? { address: { notIn: explicitStringCoingeckoIds } }
                        : {}),
                },
                data: { coingeckoTokenId: null },
            }),
            prisma.prismaToken.updateMany({
                where: {
                    chain,
                    excludedFromCoingecko: true,
                    ...(explicitNullCoingeckoIds.length > 0 ? { address: { notIn: explicitNullCoingeckoIds } } : {}),
                },
                data: { excludedFromCoingecko: false },
            }),
            prisma.prismaToken.updateMany({
                where: {
                    chain,
                    logoURI: { startsWith: LEGACY_TOKENLIST_LOGO_PREFIX },
                },
                data: { logoURI: null },
            }),
        ]);
    }
}

type TokenBlocklist = {
    [chainId: string]: string[];
};

async function syncBlockedTokens() {
    const [existingBlockedTypes, blockedTokensByChain] = await Promise.all([
        prisma.prismaTokenType.findMany({
            select: { id: true, tokenAddress: true, chain: true, type: true },
            where: { type: PrismaTokenTypeOption.BLOCKED_V3 },
        }),
        fetch(contentSources.blockedTokens).then(async (response) => {
            if (!response.ok) {
                throw new Error(`Failed to fetch blocked tokens: ${response.status} ${response.statusText}`);
            }
            return (await response.json()) as TokenBlocklist;
        }),
    ]);

    const githubBlockedTokens = Object.entries(blockedTokensByChain).flatMap(([chainId, addresses]) => {
        const chain = chainIdToChain[chainId];
        if (!chain || !Array.isArray(addresses)) {
            return [];
        }
        return Array.from(new Set(addresses.filter(Boolean).map((address) => address.toLowerCase()))).map(
            (tokenAddress) => ({
                tokenAddress,
                chain,
            }),
        );
    });

    const existingTokensInDB =
        githubBlockedTokens.length > 0
            ? await prisma.prismaToken.findMany({
                  where: {
                      OR: githubBlockedTokens.map((token) => ({
                          address: token.tokenAddress,
                          chain: token.chain,
                      })),
                  },
                  select: { address: true, chain: true },
              })
            : [];

    const tokenExistsInDB = new Set(existingTokensInDB.map((token) => `${token.address}-${token.chain}`));

    const { tokensToAdd, tokensToRemove } = getTokensToSync(
        PrismaTokenTypeOption.BLOCKED_V3,
        githubBlockedTokens,
        existingBlockedTypes,
        tokenExistsInDB,
    );

    const operations = [];

    if (tokensToAdd.length > 0) {
        operations.push(
            prisma.prismaTokenType.createMany({
                skipDuplicates: true,
                data: tokensToAdd,
            }),
        );
    }

    if (tokensToRemove.length > 0) {
        operations.push(
            prisma.prismaTokenType.deleteMany({
                where: { id: { in: tokensToRemove } },
            }),
        );
    }

    if (operations.length > 0) {
        await prisma.$transaction(operations);
    }
}

function getTokensToSync(
    blockType: PrismaTokenTypeOption,
    githubBlockedTokens: {
        tokenAddress: string;
        chain: Chain;
    }[],
    existingBlockedTypes: {
        id: string;
        tokenAddress: string;
        chain: Chain;
        type: PrismaTokenTypeOption;
    }[],
    tokenExistsInDB: Set<string>,
) {
    const tokensToAdd = githubBlockedTokens
        .filter(
            (token) =>
                tokenExistsInDB.has(`${token.tokenAddress}-${token.chain}`) &&
                !existingBlockedTypes.some(
                    (dbToken) =>
                        dbToken.tokenAddress === token.tokenAddress &&
                        dbToken.chain === token.chain &&
                        dbToken.type === blockType,
                ),
        )
        .map((token) => ({
            id: `${token.tokenAddress}-${token.chain}-${blockType}`,
            type: blockType,
            tokenAddress: token.tokenAddress,
            chain: token.chain,
        }));

    const tokensToRemove = existingBlockedTypes
        .filter(
            (dbToken) =>
                dbToken.type === blockType &&
                !githubBlockedTokens.some(
                    (githubToken) =>
                        githubToken.tokenAddress === dbToken.tokenAddress && githubToken.chain === dbToken.chain,
                ),
        )
        .map((dbToken) => dbToken.id);

    return { tokensToAdd, tokensToRemove };
}
