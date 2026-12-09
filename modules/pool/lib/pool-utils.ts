import { zeroAddress } from 'viem';
import { PrismaPoolDynamicData, PrismaPoolToken } from '@prisma/client';

type PoolWithYieldMetadata = {
    dynamicData?: PrismaPoolDynamicData | null;
    protocolVersion: number;
};

export function collectsYieldFee(pool: PoolWithYieldMetadata) {
    return capturesYield(pool) && !pool.dynamicData?.isInRecoveryMode;
}

export function tokenCollectsYieldFee(token: PrismaPoolToken) {
    return !token.exemptFromProtocolYieldFee && token.priceRateProvider && token.priceRateProvider !== zeroAddress;
}

export function capturesYield(pool: PoolWithYieldMetadata) {
    return pool.protocolVersion === 3;
}
