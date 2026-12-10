import { Chain } from '@prisma/client';
import { GraphQLError } from 'graphql';
import config from '../../../config';
import { addressesMatch } from '../../web3/addresses';
import { getToken } from './helpers';

export const MAX_SOR_POOL_IDS = 10;
const MAX_SWAP_AMOUNT_LENGTH = 100;
const POSITIVE_DECIMAL_REGEX = /^(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)$/;

export function normalizeSorPoolIds(poolIds?: readonly string[] | null): string[] | undefined {
    if (!poolIds || poolIds.length === 0) {
        return undefined;
    }
    if (poolIds.length > MAX_SOR_POOL_IDS) {
        throw new GraphQLError(`poolIds cannot exceed ${MAX_SOR_POOL_IDS} entries`, {
            extensions: { code: 'BAD_USER_INPUT', http: { status: 400 } },
        });
    }
    return [...new Set(poolIds.map((id) => id.toLowerCase()))].sort();
}

export function isValidSwapRequest(tokenIn: string, tokenOut: string, swapAmount: string, chain: Chain): boolean {
    if (
        typeof swapAmount !== 'string' ||
        swapAmount.length > MAX_SWAP_AMOUNT_LENGTH ||
        !POSITIVE_DECIMAL_REGEX.test(swapAmount)
    ) {
        return false;
    }

    const swapAmountNumber = Number(swapAmount);
    if (!Number.isFinite(swapAmountNumber) || swapAmountNumber <= 0) {
        return false;
    }

    const wethIsEth =
        addressesMatch(tokenIn, config[chain].eth.address) || addressesMatch(tokenOut, config[chain].eth.address);

    // Check if tokens are the same or if trying to swap between WETH/ETH
    if (
        addressesMatch(tokenIn, tokenOut) ||
        (wethIsEth &&
            (addressesMatch(tokenIn, config[chain].weth.address) ||
                addressesMatch(tokenOut, config[chain].weth.address)))
    ) {
        return false;
    }

    return true;
}

export async function validateTokens(tokenIn: string, tokenOut: string, chain: Chain): Promise<boolean> {
    try {
        await getToken(tokenIn, chain);
        await getToken(tokenOut, chain);
        return true;
    } catch {
        return false;
    }
}
