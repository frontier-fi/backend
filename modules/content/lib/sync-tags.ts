import { Chain } from '@prisma/client';
import { prisma } from '../../../prisma/prisma-client';
import _ from 'lodash';
import { chainIdToChain } from '../../../config/chain-id-to-chain';
import { HookData } from '../../../prisma/prisma-types';
import { contentSources } from '../../../config/content-sources';
import { clearSorPoolsCache } from '../../sor/utils/data';

type TagItem = {
    id: string;
    pools: string[];
    tokens: { [chainId: string]: string[] };
};

type ERC4626Metadata = {
    id: string;
    addresses: {
        [chainId: string]: string[];
    };
};

export const syncTags = async (): Promise<void> => {
    // Get metadata as tags
    let allTags = await getPoolMetadataTags({});
    allTags = await getErc4626Tags(allTags);
    allTags = await getPoolHookTags(allTags);

    // Add incentivized category to pools with rewards
    const poolsWithReward = await prisma.prismaPoolAprItem.findMany({
        select: { poolId: true },
        where: {
            type: {
                in: ['NATIVE_REWARD', 'MERKL'],
            },
            apr: {
                gt: 0,
            },
        },
    });

    // Add incentivized category to tags array
    poolsWithReward.forEach(({ poolId }) => {
        if (allTags[poolId]) {
            allTags[poolId].add('INCENTIVIZED');
        } else {
            allTags[poolId] = new Set(['INCENTIVIZED']);
        }
    });

    // Convert the transformed object to an array of PoolTags
    const externalCategoriesMap = Object.entries(allTags).reduce(
        (acc, [id, tags]) => {
            acc[id] = new Set(
                [...tags].map((tag) => tag.toUpperCase()).map((tag) => (tag === 'BLACKLISTED' ? 'BLACK_LISTED' : tag)),
            );
            return acc;
        },
        {} as Record<string, Set<string>>,
    );

    // Get DB data
    const dbPools = await prisma.prismaPool.findMany({
        select: {
            chain: true,
            id: true,
            categories: true,
        },
    });
    const dbCategoriesMap = dbPools.reduce(
        (acc, { id, categories }) => {
            acc[id] = new Set(categories);
            return acc;
        },
        {} as Record<string, Set<string>>,
    );
    const dbPoolIds = Object.keys(dbCategoriesMap);
    const idToChain = dbPools.reduce(
        (acc, { id, chain }) => {
            acc[id] = chain;
            return acc;
        },
        {} as Record<string, Chain>,
    );

    const poolsToUpdate = new Set<string>();
    const poolsToRemove = new Set<string>();

    Object.entries(externalCategoriesMap).forEach(([id, tags]) => {
        const dbCategories = dbCategoriesMap[id];
        if (!dbCategories) {
            // Pool does not exist in the DB
            return;
        }
        if (_.xor([...dbCategories], [...tags]).length === 0) {
            // External tags are the same as the DB, no need to update
            return;
        }
        // Tags are different
        poolsToUpdate.add(id);
    });

    // Remove categories from pools that are not in the metadata
    dbPoolIds.forEach((id) => {
        const dbCategories = dbCategoriesMap[id];
        const tags = externalCategoriesMap[id];
        if (dbCategories.size > 0 && (!tags || tags.size === 0)) {
            // Pool shouldn't have categories
            poolsToRemove.add(id);
            return;
        }
    });

    const queries: any[] = [];

    if (poolsToUpdate.size > 0) {
        poolsToUpdate.forEach((id) => {
            const categories = externalCategoriesMap[id];
            queries.push(
                prisma.prismaPool.update({
                    where: { id_chain: { id, chain: idToChain[id] } },
                    data: { categories: [...categories] },
                }),
            );
        });
    }
    if (poolsToRemove.size > 0) {
        poolsToRemove.forEach((id) => {
            queries.push(
                prisma.prismaPool.update({
                    where: { id_chain: { id, chain: idToChain[id] } },
                    data: { categories: [] },
                }),
            );
        });
    }

    if (queries.length > 0) {
        await prisma.$transaction(queries);
        clearSorPoolsCache();
    }
};

const getPoolMetadataTags = async (existingTags: Record<string, Set<string>>): Promise<Record<string, Set<string>>> => {
    const response = await fetch(contentSources.poolTags);
    if (!response.ok) {
        throw new Error(`Failed to fetch pool tags: ${response.status} ${response.statusText}`);
    }
    const tagsList = (await response.json()) as TagItem[];

    for (const tag of tagsList) {
        if (tag.pools) {
            tag.pools.forEach((poolId) => {
                poolId = poolId.toLowerCase();
                if (!existingTags[poolId]) {
                    existingTags[poolId] = new Set();
                }
                existingTags[poolId].add(tag.id.toUpperCase());
            });
        }

        if (tag.tokens) {
            for (const chainId in tag.tokens) {
                const chain = chainIdToChain[chainId];
                if (!chain) {
                    continue;
                }
                for (const tokenAddress of tag.tokens[chainId]) {
                    const poolsWithToken = await prisma.prismaPool.findMany({
                        where: { chain: chain, allTokens: { some: { tokenAddress: tokenAddress.toLowerCase() } } },
                    });
                    poolsWithToken.forEach((pool) => {
                        if (!existingTags[pool.id]) {
                            existingTags[pool.id] = new Set();
                        }
                        existingTags[pool.id].add(tag.id.toUpperCase());
                    });
                }
            }
        }
    }

    return existingTags;
};

type HooksMetadata = {
    id: string;
    addresses: {
        [chainId: string]: string[];
    };
};

const getPoolHookTags = async (existingTags: Record<string, Set<string>>): Promise<Record<string, Set<string>>> => {
    const response = await fetch(contentSources.hookTags);
    if (!response.ok) {
        throw new Error(`Failed to fetch hook tags: ${response.status} ${response.statusText}`);
    }
    const hooksMetadataList = (await response.json()) as HooksMetadata[];

    // Get hook addresses from the database
    const poolsWithHooks = await prisma.prismaPool.findMany({
        where: { hook: { path: ['address'], string_starts_with: '0x' } },
    });

    for (const hookMetadata of hooksMetadataList) {
        for (const chainId in hookMetadata.addresses) {
            const chain = chainIdToChain[chainId];
            if (!chain) {
                continue;
            }
            const addresses = hookMetadata.addresses[chainId].map((address) => address.toLowerCase());
            for (const pool of poolsWithHooks) {
                if (pool.chain === chain && addresses.includes((pool.hook as HookData).address)) {
                    if (!existingTags[pool.id]) {
                        existingTags[pool.id] = new Set();
                    }
                    existingTags[pool.id].add(`${hookMetadata.id.toUpperCase()}`);
                }
            }
        }
    }

    return existingTags;
};

const getErc4626Tags = async (existingTags: Record<string, Set<string>>): Promise<Record<string, Set<string>>> => {
    const response = await fetch(contentSources.erc4626Tags);
    if (!response.ok) {
        throw new Error(`Failed to fetch ERC4626 tags: ${response.status} ${response.statusText}`);
    }
    const erc4626MetadataList = (await response.json()) as ERC4626Metadata[];

    for (const erc4626Metadata of erc4626MetadataList) {
        for (const chainId in erc4626Metadata.addresses) {
            const chain = chainIdToChain[chainId];
            if (!chain) {
                continue;
            }
            const addresses = erc4626Metadata.addresses[chainId].map((address) => address.toLowerCase());
            const poolsWithThisErc4626Token = await prisma.prismaPool.findMany({
                where: {
                    chain,
                    protocolVersion: 3,
                    allTokens: { some: { tokenAddress: { in: addresses } } },
                },
            });
            for (const pool of poolsWithThisErc4626Token) {
                if (!existingTags[pool.id]) {
                    existingTags[pool.id] = new Set();
                }
                existingTags[pool.id].add(`${erc4626Metadata.id.toUpperCase()}`);
                existingTags[pool.id].add(`BOOSTED`);
            }
        }
    }

    return existingTags;
};
