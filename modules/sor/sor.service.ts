import { Address, formatUnits } from 'viem';

import { GqlSorGetSwapPaths, QuerySorGetSwapPathsArgs } from '../../apps/api/gql/generated-schema';
import { GetSwapPathsInput } from './types';
import { SOR } from './lib/sor';
import { checkSorAbort, SorAbortError, SorTraversalLimitError } from './errors';
import {
    getBasePoolsFromDb,
    getToken,
    getTokenPricesMap,
    isValidSwapRequest,
    mapSwapKind,
    mapToGetSwapPathsInput,
    mapToSorSwapPaths,
    normalizeSorPoolIds,
    swapPathsZeroResponse,
    validateTokens,
} from './utils';
import { PathWithAmount } from './lib/path';
import { getInputAmount, getOutputAmount } from './lib/utils';
import { Chain } from '@prisma/client';
import { logger } from '../common/logger';

export class SorService {
    async getSorSwapPaths(
        args: QuerySorGetSwapPathsArgs,
        signal?: AbortSignal,
        deadlineMs?: number,
    ): Promise<GqlSorGetSwapPaths> {
        checkSorAbort(signal, deadlineMs);

        const poolIds = normalizeSorPoolIds(args.poolIds);
        const tokenIn = args.tokenIn.toLowerCase();
        const tokenOut = args.tokenOut.toLowerCase();

        const chain = args.chain as Chain;

        // early returns for invalid requests
        if (!isValidSwapRequest(tokenIn, tokenOut, args.swapAmount, chain)) {
            return swapPathsZeroResponse(args.tokenIn, args.tokenOut, chain);
        }
        const tokensValid = await validateTokens(tokenIn, tokenOut, chain);
        checkSorAbort(signal, deadlineMs);
        if (!tokensValid) {
            return swapPathsZeroResponse(args.tokenIn, args.tokenOut, chain);
        }

        // map SOR Service inputs to SOR inputs
        const getSwapPathsInput = await mapToGetSwapPathsInput({ ...args, tokenIn, tokenOut, poolIds });

        checkSorAbort(signal, deadlineMs);

        // Short-circuit sub-1-wei dust strings that round down to 0n
        if (getSwapPathsInput.swapAmount.amount <= 0n) {
            return swapPathsZeroResponse(
                getSwapPathsInput.tokenIn,
                getSwapPathsInput.tokenOut,
                getSwapPathsInput.chain,
            );
        }

        const { paths, protocolVersion } = await this.getSwapPaths({
            ...getSwapPathsInput,
            protocolVersion: 3,
            signal,
            deadlineMs,
        });

        checkSorAbort(signal, deadlineMs);

        // return zero response if no paths are found
        if (!paths) {
            return swapPathsZeroResponse(
                getSwapPathsInput.tokenIn,
                getSwapPathsInput.tokenOut,
                getSwapPathsInput.chain,
            );
        }

        // map SOR output to SOR Service output
        const mappedPaths = await mapToSorSwapPaths(paths, args.swapType, chain, protocolVersion);

        checkSorAbort(signal, deadlineMs);

        return mappedPaths;
    }

    private async getSwapPaths(
        input: GetSwapPathsInput & { signal?: AbortSignal; deadlineMs?: number },
    ): Promise<{ paths: PathWithAmount[] | null; protocolVersion: number; returnAmount: string }> {
        try {
            // Check if already aborted or past deadline
            checkSorAbort(input.signal, input.deadlineMs);

            const { pools: poolsFromDb, bufferPools } = await getBasePoolsFromDb(
                input.chain,
                input.protocolVersion,
                input.considerPoolsWithHooks,
                input.poolIds,
            );

            // Check again after async operation
            checkSorAbort(input.signal, input.deadlineMs);

            const tokenIn = await getToken(input.tokenIn as Address, input.chain);
            const tokenOut = await getToken(input.tokenOut as Address, input.chain);
            const swapKind = mapSwapKind(input.swapType);

            checkSorAbort(input.signal, input.deadlineMs);

            // Check if the tokens are in the pools
            const allTokens = [
                ...new Set(
                    poolsFromDb
                        .flatMap((pool) => [
                            ...pool.tokens.flatMap((t) => [t.token.address, t.token.underlyingTokenAddress]),
                            // v3 supports add/remove liquidity paths, so BPT addresses are valid swap tokens
                            ...(input.protocolVersion === 3 ? [pool.address] : []),
                        ])
                        .filter((t) => t !== null),
                ),
            ];

            const tokenInFound = allTokens.find((t) => tokenIn.isSameAddress(t as Address));
            const tokenOutFound = allTokens.find((t) => tokenOut.isSameAddress(t as Address));

            if (!tokenInFound || !tokenOutFound) {
                return { paths: null, protocolVersion: input.protocolVersion, returnAmount: '0' };
            }

            // used for early pruning of paths based on swap limits
            const tokenPrices = await getTokenPricesMap(input.chain);

            // Check again after async operation
            checkSorAbort(input.signal, input.deadlineMs);

            const paths = await SOR.getPathsWithPools(
                tokenIn,
                tokenOut,
                swapKind,
                input.swapAmount.amount,
                poolsFromDb,
                bufferPools,
                input.protocolVersion,
                tokenPrices,
                undefined,
                input.signal,
                input.deadlineMs,
            );

            checkSorAbort(input.signal, input.deadlineMs);

            if (!paths) {
                return { paths: null, protocolVersion: input.protocolVersion, returnAmount: '0' };
            }

            // add returnAmount to result using getInputAmount and getOutputAmount
            const inputAmount = getInputAmount(paths);
            const outputAmount = getOutputAmount(paths);
            const returnAmountEvm = input.swapType === 'EXACT_IN' ? outputAmount : inputAmount;
            const returnAmount = formatUnits(returnAmountEvm.amount, returnAmountEvm.token.decimals);

            return { paths, protocolVersion: input.protocolVersion, returnAmount };
        } catch (err: any) {
            // Re-throw abort, deadline, and search-budget errors instead of returning a zero quote
            if (err instanceof SorAbortError || err instanceof SorTraversalLimitError || err?.name === 'AbortError') {
                throw err;
            }
            checkSorAbort(input.signal, input.deadlineMs);
            this.logSwapPathError(err, input);
            return { paths: null, protocolVersion: input.protocolVersion, returnAmount: '0' };
        }
    }

    private logSwapPathError(err: any, input: GetSwapPathsInput): void {
        logger.error('SOR swap path calculation failed', {
            chain: input.chain,
            tokenIn: input.tokenIn,
            tokenOut: input.tokenOut,
            swapAmount: input.swapAmount.amount.toString(),
            swapType: input.swapType,
            err,
        });
    }
}

export const sorService = new SorService();
