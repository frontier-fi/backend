import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Chain, PrismaPoolType, PrismaTokenTypeOption } from '@prisma/client';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../../prisma/prisma-client';
import { resetTestDatabase } from './database';

const MIGRATION_SQL_PATH = resolve(
    process.cwd(),
    'prisma/schema/migrations/20261209094000_prune_orphan_tokens_and_tokenlist_bloat/migration.sql',
);

function loadMigrationStatements(): string[] {
    const raw = readFileSync(MIGRATION_SQL_PATH, 'utf8')
        .split('\n')
        .filter((line) => !line.trim().startsWith('--'))
        .join('\n');

    return raw
        .split(';')
        .map((statement) => statement.trim())
        .filter((statement) => statement.length > 0);
}

describe('prune_orphan_tokens_and_tokenlist_bloat migration', () => {
    beforeEach(async () => {
        await resetTestDatabase();
    });

    afterAll(async () => {
        await prisma.$disconnect();
    });

    it('prunes unreferenced tokens and legacy bloat while preserving every referenced token', async () => {
        const poolId = '0x0000000000000000000000000000000000000001';
        const wrappedPoolToken = '0x0000000000000000000000000000000000000010';
        const underlyingL1 = '0x0000000000000000000000000000000000000011';
        const underlyingL2 = '0x0000000000000000000000000000000000000012';
        const expandedOnlyToken = '0x0000000000000000000000000000000000000013';
        const blockedToken = '0x0000000000000000000000000000000000000014';
        const walletBalanceToken = '0x0000000000000000000000000000000000000015';
        const rewardToken = '0x0000000000000000000000000000000000000016';
        const wmon = '0x3bd359c1119da7da1d913d1c4d2b7c461115433a';
        const syzUsd = '0x484be0540ad49f351eaa04eeb35df0f937d4e73f';
        const orphanStandard = '0x0000000000000000000000000000000000000090';
        const orphanVault = '0x0000000000000000000000000000000000000091';
        const orphanVaultUnderlying = '0x0000000000000000000000000000000000000092';

        await prisma.prismaToken.createMany({
            data: [
                { address: poolId, chain: Chain.MONAD, symbol: 'BPT', name: 'Pool BPT', decimals: 18 },
                {
                    address: wrappedPoolToken,
                    chain: Chain.MONAD,
                    symbol: 'waUSDC',
                    name: 'Wrapped USDC',
                    decimals: 6,
                    underlyingTokenAddress: underlyingL1,
                },
                {
                    address: underlyingL1,
                    chain: Chain.MONAD,
                    symbol: 'sUSDC',
                    name: 'Nested Vault USDC',
                    decimals: 6,
                    underlyingTokenAddress: underlyingL2,
                },
                { address: underlyingL2, chain: Chain.MONAD, symbol: 'USDC', name: 'USD Coin', decimals: 6 },
                { address: expandedOnlyToken, chain: Chain.MONAD, symbol: 'EXP', name: 'Expanded', decimals: 18 },
                { address: blockedToken, chain: Chain.MONAD, symbol: 'BLK', name: 'Blocked', decimals: 18 },
                { address: walletBalanceToken, chain: Chain.MONAD, symbol: 'WBT', name: 'Wallet Token', decimals: 18 },
                { address: rewardToken, chain: Chain.MONAD, symbol: 'RWD', name: 'Reward Token', decimals: 18 },
                { address: wmon, chain: Chain.MONAD, symbol: 'WMON', name: 'Wrapped MON', decimals: 18 },
                {
                    address: syzUsd,
                    chain: Chain.MONAD,
                    symbol: 'syzUSD',
                    name: 'Staked Yuzu USD',
                    decimals: 18,
                    coingeckoTokenId: 'staked-yuzu-usd',
                },
                {
                    address: orphanStandard,
                    chain: Chain.MONAD,
                    symbol: 'ORPH',
                    name: 'Orphan Token',
                    decimals: 18,
                    coingeckoTokenId: 'orphan-coin',
                },
                {
                    address: orphanVault,
                    chain: Chain.MONAD,
                    symbol: 'waORPH',
                    name: 'Orphan Vault',
                    decimals: 18,
                    underlyingTokenAddress: orphanVaultUnderlying,
                },
                {
                    address: orphanVaultUnderlying,
                    chain: Chain.MONAD,
                    symbol: 'ORPHU',
                    name: 'Orphan Vault Underlying',
                    decimals: 18,
                },
            ],
        });

        await prisma.prismaTokenType.createMany({
            data: [
                { id: `${poolId}-BPT`, tokenAddress: poolId, chain: Chain.MONAD, type: PrismaTokenTypeOption.BPT },
                {
                    id: `${wrappedPoolToken}-ERC4626`,
                    tokenAddress: wrappedPoolToken,
                    chain: Chain.MONAD,
                    type: PrismaTokenTypeOption.ERC4626,
                },
                {
                    id: `${wrappedPoolToken}-WL`,
                    tokenAddress: wrappedPoolToken,
                    chain: Chain.MONAD,
                    type: PrismaTokenTypeOption.WHITE_LISTED,
                },
                {
                    id: `${blockedToken}-BLK`,
                    tokenAddress: blockedToken,
                    chain: Chain.MONAD,
                    type: PrismaTokenTypeOption.BLOCKED_V3,
                },
                {
                    id: `${orphanStandard}-WL`,
                    tokenAddress: orphanStandard,
                    chain: Chain.MONAD,
                    type: PrismaTokenTypeOption.WHITE_LISTED,
                },
                {
                    id: `${orphanVault}-ERC4626`,
                    tokenAddress: orphanVault,
                    chain: Chain.MONAD,
                    type: PrismaTokenTypeOption.ERC4626,
                },
            ],
        });

        await prisma.prismaPool.create({
            data: {
                id: poolId,
                address: poolId,
                chain: Chain.MONAD,
                createTime: 1_700_000_000,
                symbol: 'BPT',
                name: 'Test Pool',
                type: PrismaPoolType.STABLE,
                protocolVersion: 3,
                swapFeeManager: '0x0000000000000000000000000000000000000000',
            },
        });

        await prisma.prismaPoolToken.createMany({
            data: [
                {
                    id: `${poolId}-${wrappedPoolToken}`,
                    poolId,
                    chain: Chain.MONAD,
                    address: wrappedPoolToken,
                    index: 0,
                    balance: '100',
                },
                {
                    id: `${poolId}-${syzUsd}`,
                    poolId,
                    chain: Chain.MONAD,
                    address: syzUsd,
                    index: 1,
                    balance: '100',
                },
            ],
        });

        await prisma.prismaPoolExpandedTokens.create({
            data: {
                tokenAddress: expandedOnlyToken,
                poolId,
                chain: Chain.MONAD,
            },
        });

        await prisma.prismaPoolAprItem.create({
            data: {
                id: `${poolId}-reward`,
                poolId,
                chain: Chain.MONAD,
                title: 'Reward APR',
                rewardTokenAddress: rewardToken.toUpperCase(),
                apr: 0.05,
            },
        });

        await prisma.prismaUser.create({
            data: { address: '0x000000000000000000000000000000000000abcd' },
        });
        await prisma.prismaUserWalletBalance.create({
            data: {
                id: `bal-${walletBalanceToken}`,
                chain: Chain.MONAD,
                balance: '1',
                balanceNum: 1,
                userAddress: '0x000000000000000000000000000000000000abcd',
                tokenAddress: walletBalanceToken,
            },
        });

        await prisma.prismaTokenCurrentPrice.createMany({
            data: [
                { tokenAddress: underlyingL2, chain: Chain.MONAD, timestamp: 1_700_000_000, price: 1 },
                { tokenAddress: orphanStandard, chain: Chain.MONAD, timestamp: 1_700_000_000, price: 2 },
            ],
        });

        await prisma.prismaTokenPrice.create({
            data: {
                tokenAddress: orphanStandard,
                chain: Chain.MONAD,
                timestamp: 1_700_000_000,
                price: 2,
                high: 2,
                low: 2,
                open: 2,
                close: 2,
            },
        });

        await prisma.prismaTokenDynamicData.createMany({
            data: [
                {
                    tokenAddress: underlyingL2,
                    chain: Chain.MONAD,
                    coingeckoId: 'usd-coin',
                    price: 1,
                    ath: 1,
                    atl: 1,
                    high24h: 1,
                    low24h: 1,
                    priceChange24h: 0,
                    priceChangePercent24h: 0,
                },
                {
                    tokenAddress: orphanStandard,
                    chain: Chain.MONAD,
                    coingeckoId: 'orphan-coin',
                    price: 2,
                    ath: 2,
                    atl: 2,
                    high24h: 2,
                    low24h: 2,
                    priceChange24h: 0,
                    priceChangePercent24h: 0,
                },
            ],
        });

        const statements = loadMigrationStatements();
        expect(statements.length).toBeGreaterThanOrEqual(4);
        for (const statement of statements) {
            await prisma.$executeRawUnsafe(statement);
        }

        const remainingTokens = await prisma.prismaToken.findMany({
            where: { chain: Chain.MONAD },
            select: { address: true, coingeckoTokenId: true },
        });
        const remainingAddresses = new Set(remainingTokens.map((t) => t.address));

        expect(remainingAddresses).toEqual(
            new Set([
                poolId,
                wrappedPoolToken,
                underlyingL1,
                underlyingL2,
                expandedOnlyToken,
                blockedToken,
                walletBalanceToken,
                rewardToken,
                wmon,
                syzUsd,
            ]),
        );

        // Bogus legacy coingeckoTokenId on Monad syzUSD is cleared
        const syzRow = remainingTokens.find((t) => t.address === syzUsd);
        expect(syzRow?.coingeckoTokenId).toBeNull();

        // WHITE_LISTED is removed while BPT, ERC4626, and BLOCKED_V3 are preserved on kept tokens
        const remainingTypes = await prisma.prismaTokenType.findMany({ where: { chain: Chain.MONAD } });
        expect(remainingTypes.map((t) => `${t.tokenAddress}:${t.type}`).sort()).toEqual(
            [`${poolId}:BPT`, `${wrappedPoolToken}:ERC4626`, `${blockedToken}:BLOCKED_V3`].sort(),
        );

        // Cascaded price rows for orphans and all stale dynamicData rows are removed
        expect(await prisma.prismaTokenCurrentPrice.findMany({ where: { chain: Chain.MONAD } })).toHaveLength(1);
        expect(await prisma.prismaTokenPrice.count()).toBe(0);
        expect(await prisma.prismaTokenDynamicData.count()).toBe(0);
    });
});
