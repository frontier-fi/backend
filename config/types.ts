import type { Chain } from '@prisma/client';
import type { GqlChain, GqlHookType, GqlPriceRateProviderType } from '../apps/api/gql/generated-schema';
import { AprHandlerConfigs } from '../modules/aprs/handlers/types';

export interface WorkerJob {
    name: string;
    interval: number;
}

export interface NetworkData {
    chain: {
        slug: string;
        id: number;
        prismaId: Chain;
        gqlId: GqlChain;
    };
    eth: {
        address: string;
        symbol: string;
        name: string;
        logoURI?: string;
    };
    weth: {
        address: string;
    };
    rpcUrl: string;
    rpcMaxBlockRange: number;
    maxRpcBackfillRange?: number;
    acceptableSGLag: number;
    coingecko: {
        nativeAssetId: string;
        platformId: string;
        excludedTokenAddresses: string[];
    };
    subgraphs: {
        vault?: string;
        pools?: string;
    };
    gyro?: {
        config: string;
    };
    // Active contract addresses from frontier-fi/deployments. Mock contracts are omitted.
    contracts: Record<string, string>;
    // Immutable Vault parameters read from on-chain VaultAdmin getters.
    vaultParams?: {
        minTradeAmount: bigint;
        minWrapAmount: bigint;
    };
    hooks?: Record<string, GqlHookType>;
    rateProviderFactories?: Record<string, GqlPriceRateProviderType>;
    multicall3: string;
    aprHandlers: AprHandlerConfigs;
    workerJobs: WorkerJob[];
}
