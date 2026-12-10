import { afterEach, describe, expect, it, vi } from 'vitest';
import { GqlChain, QuerySorGetSwapPathsArgs } from '../../apps/api/gql/generated-schema';
import { prisma } from '../../prisma/prisma-client';
import { tokenService } from '../token/token.service';
import { SorAbortError, SorTraversalLimitError } from './errors';
import { SOR } from './lib/sor';
import { SorService } from './sor.service';
import { logger } from '../common/logger';
import { clearSorPoolsCache } from './utils/data';

const SWAP_ARGS: QuerySorGetSwapPathsArgs = {
    chain: 'SEPOLIA' as GqlChain,
    tokenIn: '0x0000000000000000000000000000000000000001',
    tokenOut: '0x0000000000000000000000000000000000000002',
    swapType: 'EXACT_IN',
    swapAmount: '100',
};

describe('SorService deadline checks', () => {
    afterEach(() => {
        clearSorPoolsCache();
        vi.restoreAllMocks();
    });

    it('throws SorAbortError instead of returning a zero quote when validateTokens fails after deadlineMs', async () => {
        const service = new SorService();
        let nowMs = 1_000;
        vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
        vi.spyOn(tokenService, 'getTokenDecimals').mockImplementation(async () => {
            nowMs = 15_000;
            throw new Error('DB lookup failed after deadline');
        });

        await expect(service.getSorSwapPaths(SWAP_ARGS, undefined, 13_000)).rejects.toMatchObject({
            name: 'SorAbortError',
            reason: 'timeout',
        });
    });

    it('returns a zero quote when validateTokens fails before deadlineMs', async () => {
        const service = new SorService();
        vi.spyOn(performance, 'now').mockReturnValue(1_000);
        vi.spyOn(tokenService, 'getTokenDecimals').mockResolvedValue(undefined);

        const res = await service.getSorSwapPaths(SWAP_ARGS, undefined, 13_000);

        expect(res.returnAmount).toBe('0');
        expect(res.swaps).toEqual([]);
    });

    it('throws SorAbortError instead of returning a zero quote when getSwapPaths fails after deadlineMs', async () => {
        const service = new SorService();
        let nowMs = 1_000;
        vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
        vi.spyOn(tokenService, 'getTokenDecimals').mockResolvedValue(18);
        vi.spyOn(prisma.prismaPool, 'findMany').mockImplementation((() => {
            nowMs = 15_000;
            return Promise.reject(new Error('DB pool query timed out'));
        }) as any);

        try {
            await service.getSorSwapPaths(SWAP_ARGS, undefined, 13_000);
            expect.unreachable('Expected SorAbortError');
        } catch (err) {
            expect(err).toBeInstanceOf(SorAbortError);
            expect((err as SorAbortError).reason).toBe('timeout');
        }
    });

    it('rethrows SorTraversalLimitError instead of returning a zero quote', async () => {
        const service = new SorService();
        const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
        vi.spyOn(tokenService, 'getTokenDecimals').mockResolvedValue(18);
        vi.spyOn(tokenService, 'getErc4626Data').mockResolvedValue({});
        vi.spyOn(tokenService, 'getTokens').mockResolvedValue([]);
        vi.spyOn(tokenService, 'getTokenPrices').mockResolvedValue([]);
        vi.spyOn(prisma.prismaPool, 'findMany').mockResolvedValue([
            {
                id: '0xpool',
                address: '0x0000000000000000000000000000000000000099',
                chain: 'SEPOLIA',
                protocolVersion: 3,
                type: 'WEIGHTED',
                hook: null,
                tokens: [
                    {
                        address: SWAP_ARGS.tokenIn,
                        priceRateProvider: null,
                        token: { address: SWAP_ARGS.tokenIn, underlyingTokenAddress: null },
                    },
                    {
                        address: SWAP_ARGS.tokenOut,
                        priceRateProvider: null,
                        token: { address: SWAP_ARGS.tokenOut, underlyingTokenAddress: null },
                    },
                ],
                dynamicData: { totalLiquidity: 1_000 },
            },
        ] as any);
        vi.spyOn(prisma.prismaTokenType, 'findMany').mockResolvedValue([] as any);
        vi.spyOn(prisma.prismaToken, 'findMany').mockResolvedValue([] as any);
        vi.spyOn(prisma.prismaPriceRateProviderData, 'findMany').mockResolvedValue([] as any);
        const sorSpy = vi.spyOn(SOR, 'getPathsWithPools').mockRejectedValue(new SorTraversalLimitError());

        await expect(service.getSorSwapPaths(SWAP_ARGS, undefined, performance.now() + 10_000)).rejects.toThrow(
            SorTraversalLimitError,
        );
        expect(sorSpy).toHaveBeenCalledOnce();
        expect(errorSpy).not.toHaveBeenCalled();
    });
});
