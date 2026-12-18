import { Chain, PrismaPriceRateProviderData } from '@prisma/client';
import { GqlPriceRateProviderData, GqlPriceRateProviderType } from '../../../apps/api/gql/generated-schema';
import config from '../../../config';
import { addressesMatch } from '../../web3/addresses';

export function classifyRateProvider(chain: Chain, factory: string | null | undefined): GqlPriceRateProviderType {
    if (!factory) {
        return 'UNKNOWN';
    }

    const factories = config[chain]?.rateProviderFactories;
    if (!factories) {
        return 'UNKNOWN';
    }

    const registered = Object.entries(factories).find(([address]) => addressesMatch(address, factory));
    return registered?.[1] ?? 'UNKNOWN';
}

export function mapPriceRateProviderData(provider: PrismaPriceRateProviderData): GqlPriceRateProviderData {
    const factory = provider.factory ?? null;
    return {
        address: provider.rateProviderAddress,
        reviewed: provider.reviewed,
        name: provider.name,
        summary: provider.summary,
        reviewFile: provider.reviewUrl,
        warnings: provider.warnings?.split(',').filter(Boolean) || [],
        factory,
        type: classifyRateProvider(provider.chain, factory),
        upgradeableComponents:
            (provider.upgradableComponents as {
                implementationReviewed: string;
                entryPoint: string;
            }[]) || [],
    };
}

export function mapUnreviewedPriceRateProviderData(address: string): GqlPriceRateProviderData {
    return {
        address,
        reviewed: false,
        name: null,
        summary: 'unsafe',
        reviewFile: null,
        warnings: [],
        factory: null,
        type: 'UNKNOWN',
        upgradeableComponents: [],
    };
}
