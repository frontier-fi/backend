-- One-off cleanup of tokenlist bloat now that tokenlists has been replaced by sparse metadata overrides:
-- 1. Prune orphaned PrismaToken rows (and cascaded prices, types, and dynamic data) that are not referenced
--    by any pool, expanded pool token, BPT/BLOCKED_V3 classification, wallet balance, reward APR item,
--    chain native/wrapped-native asset, or recursively as an ERC4626 underlying of any kept token.
-- 2. Remove deprecated WHITE_LISTED rows from PrismaTokenType (no longer written after retiring tokenlists).
-- 3. Remove any stale rows from the deprecated PrismaTokenDynamicData table (no writers remain).
-- 4. Clear the invalid legacy CoinGecko ID ('staked-yuzu-usd') on Monad syzUSD.

WITH RECURSIVE
seed("address", "chain") AS (
    -- Tokens referenced by any pool (active, zero-TVL, paused, or blacklisted)
    SELECT pt."address", pt."chain"
    FROM "PrismaPoolToken" pt

    UNION

    -- Tokens referenced by expanded/nested pool token mappings (also protected by ON DELETE RESTRICT)
    SELECT pet."tokenAddress", pet."chain"
    FROM "PrismaPoolExpandedTokens" pet

    UNION

    -- Pool BPTs
    SELECT p."address", p."chain"
    FROM "PrismaPool" p

    UNION

    -- BPT and blocked tokens
    SELECT tt."tokenAddress", tt."chain"
    FROM "PrismaTokenType" tt
    WHERE tt."type" IN ('BPT', 'BLOCKED_V3')

    UNION

    -- Tokens with tracked user wallet balances
    SELECT uwb."tokenAddress", uwb."chain"
    FROM "PrismaUserWalletBalance" uwb

    UNION

    -- Reward tokens referenced by pool APR items
    SELECT t."address", t."chain"
    FROM "PrismaToken" t
    JOIN "PrismaPoolAprItem" a
      ON a."chain" = t."chain"
     AND a."rewardTokenAddress" IS NOT NULL
     AND LOWER(a."rewardTokenAddress") = LOWER(t."address")

    UNION

    -- Native sentinel and configured wrapped native per chain (used to synthesize native ETH/MON)
    SELECT t."address", t."chain"
    FROM "PrismaToken" t
    WHERE LOWER(t."address") = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'
       OR (t."chain" = 'MAINNET' AND LOWER(t."address") = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2')
       OR (t."chain" = 'BASE'    AND LOWER(t."address") = '0x4200000000000000000000000000000000000006')
       OR (t."chain" = 'MONAD'   AND LOWER(t."address") = '0x3bd359c1119da7da1d913d1c4d2b7c461115433a')
       OR (t."chain" = 'SEPOLIA' AND LOWER(t."address") = '0xfff9976782d46cc05630d1f6ebab18b2324d6b14')
),
kept("address", "chain") AS (
    SELECT "address", "chain"
    FROM seed

    UNION

    -- Underlying tokens of any kept ERC4626 token (recursively for nested wrappers)
    SELECT u."address", u."chain"
    FROM kept k
    JOIN "PrismaToken" t
      ON t."address" = k."address"
     AND t."chain" = k."chain"
    JOIN "PrismaToken" u
      ON u."chain" = t."chain"
     AND LOWER(u."address") = LOWER(t."underlyingTokenAddress")
    WHERE t."underlyingTokenAddress" IS NOT NULL
)
DELETE FROM "PrismaToken" t
WHERE NOT EXISTS (
    SELECT 1
    FROM kept k
    WHERE k."address" = t."address"
      AND k."chain" = t."chain"
);

DELETE FROM "PrismaTokenType"
WHERE "type" = 'WHITE_LISTED';

DELETE FROM "PrismaTokenDynamicData";

UPDATE "PrismaToken"
SET "coingeckoTokenId" = NULL
WHERE "chain" = 'MONAD'
  AND LOWER("address") = '0x484be0540ad49f351eaa04eeb35df0f937d4e73f'
  AND "coingeckoTokenId" = 'staked-yuzu-usd';
