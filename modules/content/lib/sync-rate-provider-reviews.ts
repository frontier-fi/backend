import { Chain } from '@prisma/client';
import { prisma } from '../../../prisma/prisma-client';
import { normalizeAddress } from '../../web3/addresses';
import { githubChainToChain } from './github-helper';
import { contentSources } from '../../../config/content-sources';
import { logger } from '../../common/logger';

const knownChains = new Set<string>(Object.values(Chain));

export const syncRateProviderReviews = async (): Promise<void> => {
    const rateProviders = await getRateProviderReviews();
    const data = [];
    let malformed = 0;

    for (const item of rateProviders) {
        // The registry covers every Balancer chain. Rows for chains we do not run have no enum value.
        if (!item.chain || !knownChains.has(item.chain)) {
            continue;
        }
        try {
            const rateProviderAddress = normalizeAddress(item.rateProviderAddress);
            let factory: string | null = null;
            const rawFactory = item.factory?.trim();
            if (rawFactory) {
                try {
                    factory = normalizeAddress(rawFactory);
                } catch {
                    logger.warn('Ignoring invalid rate provider factory address', {
                        chain: item.chain,
                        rateProviderAddress,
                        factory: rawFactory,
                    });
                }
            }

            data.push({
                reviewed: true,
                name: item.name,
                chain: item.chain,
                summary: item.summary,
                tokenAddress: normalizeAddress(item.asset),
                rateProviderAddress,
                reviewUrl: item.review,
                warnings: (item.warnings ?? []).join(','),
                factory,
                upgradableComponents: (item.upgradeableComponents ?? []).map((component) => ({
                    entryPoint: component.entrypoint,
                    implementationReviewed: component.implementationReviewed,
                })),
            });
        } catch {
            malformed += 1;
        }
    }

    if (malformed > 0) {
        logger.warn('Skipped malformed rate provider review rows', { malformedCount: malformed });
    }

    await prisma.$transaction([
        prisma.prismaPriceRateProviderData.deleteMany(),
        ...(data.length > 0 ? [prisma.prismaPriceRateProviderData.createMany({ data, skipDuplicates: true })] : []),
    ]);
};

interface RateProviderReview {
    [chain: string]: {
        [rateproviderAddress: string]: {
            name: string;
            asset: string;
            summary: string;
            review: string;
            warnings: string[];
            factory?: string | null;
            upgradeableComponents: {
                entrypoint: string;
                implementationReviewed: string;
            }[];
        };
    };
}

const getRateProviderReviews = async () => {
    const response = await fetch(contentSources.rateProviderReviews);
    const list = (await response.json()) as RateProviderReview;

    // Flatten the list by adding the chain and rate provider address to the object
    const rateProviders = Object.keys(list).flatMap((chain) =>
        Object.keys(list[chain]).map((rateProviderAddress) => ({
            ...list[chain][rateProviderAddress],
            chain: githubChainToChain[chain],
            rateProviderAddress,
        })),
    );

    return rateProviders;
};
