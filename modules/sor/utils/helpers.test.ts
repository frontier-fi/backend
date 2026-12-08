import { afterEach, describe, expect, it, vi } from 'vitest';
import { tokenService } from '../../token/token.service';
import { getToken } from './helpers';
import { validateTokens } from './validation';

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
});
