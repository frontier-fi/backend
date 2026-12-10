import { afterEach, describe, expect, it, vi } from 'vitest';
import { GqlChain } from '../../../apps/api/gql/generated-schema';
import { prisma } from '../../../prisma/prisma-client';
import { tokenService } from '../../token/token.service';
import { SorService } from '../sor.service';
import { getToken } from './helpers';
import { isValidSwapRequest, validateTokens } from './validation';

describe('SOR token helpers', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('accepts 0-decimal tokens and rejects missing tokens', async () => {
        const zeroDecAddr = '0x0000000000000000000000000000000000000100';
        const otherAddr = '0x0000000000000000000000000000000000000200';
        const missingAddr = '0x0000000000000000000000000000000000000300';

        vi.spyOn(tokenService, 'getTokenDecimals').mockImplementation(async (addr) => {
            if (addr.toLowerCase() === zeroDecAddr) return 0;
            if (addr.toLowerCase() === otherAddr) return 18;
            return undefined;
        });

        const token = await getToken(zeroDecAddr, 'SEPOLIA');
        expect(token.decimals).toBe(0);
        expect(await validateTokens(zeroDecAddr, otherAddr, 'SEPOLIA')).toBe(true);

        await expect(getToken(missingAddr, 'SEPOLIA')).rejects.toThrow(
            `Missing token from tokenService ${missingAddr}`,
        );
        expect(await validateTokens(missingAddr, otherAddr, 'SEPOLIA')).toBe(false);
    });

    it('isValidSwapRequest accepts strictly positive decimal strings and rejects non-decimal or malformed values', () => {
        const tokenA = '0x0000000000000000000000000000000000000100';
        const tokenB = '0x0000000000000000000000000000000000000200';

        for (const valid of ['1', '0.01', '.5', '500.', '123456.789']) {
            expect(isValidSwapRequest(tokenA, tokenB, valid, 'SEPOLIA')).toBe(true);
        }

        for (const invalid of [
            'Infinity',
            'NaN',
            '1e30',
            '1e-6',
            '0x10',
            '+1',
            ' 1 ',
            ['1'] as unknown as string,
            { amount: '1' } as unknown as string,
            '9'.repeat(101),
            '0',
            '0.000',
            '-1',
            '',
        ]) {
            expect(isValidSwapRequest(tokenA, tokenB, invalid, 'SEPOLIA')).toBe(false);
        }
    });

    it('SorService.getSorSwapPaths short-circuits sub-1-wei dust amounts to a zero response without querying pools', async () => {
        const tokenA = '0x0000000000000000000000000000000000000100';
        const tokenB = '0x0000000000000000000000000000000000000200';
        vi.spyOn(tokenService, 'getTokenDecimals').mockResolvedValue(18);
        const poolQuerySpy = vi.spyOn(prisma.prismaPool, 'findMany');

        const service = new SorService();
        const res = await service.getSorSwapPaths({
            chain: 'SEPOLIA' as GqlChain,
            tokenIn: tokenA,
            tokenOut: tokenB,
            swapType: 'EXACT_IN',
            swapAmount: '0.000000000000000000001',
        });

        expect(res.returnAmount).toBe('0');
        expect(res.swaps).toEqual([]);
        expect(poolQuerySpy).not.toHaveBeenCalled();
    });
});
