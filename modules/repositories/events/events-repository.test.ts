import { Chain } from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../../prisma/prisma-client';
import { eventsRepository } from './events-repository';

describe('eventsRepository.getEvents', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('applies userAddress filter even when poolId is omitted and supports poolIdIn and eventTypeIn', async () => {
        const findManySpy = vi.spyOn(prisma.prismaPoolEvent, 'findMany').mockResolvedValue([]);
        const userAddress = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
        const poolA = '0x00000000000000000000000000000000000000aa';
        const poolB = '0x00000000000000000000000000000000000000bb';

        await eventsRepository.getEvents({
            chain: Chain.SEPOLIA,
            userAddress,
            poolIdIn: [poolA, poolB],
            eventTypeIn: ['JOIN', 'EXIT'],
        });

        expect(findManySpy).toHaveBeenCalledWith(
            expect.objectContaining({
                where: {
                    chain: Chain.SEPOLIA,
                    userAddress: userAddress.toLowerCase(),
                    poolId: { in: [poolA.toLowerCase(), poolB.toLowerCase()] },
                    type: { in: ['JOIN', 'EXIT'] },
                },
            }),
        );
    });

    it('rejects negative limit or offset with BAD_USER_INPUT before querying Prisma', async () => {
        const findManySpy = vi.spyOn(prisma.prismaPoolEvent, 'findMany').mockResolvedValue([]);

        await expect(eventsRepository.getEvents({ chain: Chain.SEPOLIA, offset: -5 })).rejects.toMatchObject({
            message: expect.stringMatching(/Invalid value for offset/i),
            extensions: { code: 'BAD_USER_INPUT' },
        });
        await expect(eventsRepository.getEvents({ chain: Chain.SEPOLIA, limit: -1 })).rejects.toMatchObject({
            message: expect.stringMatching(/Invalid value for limit/i),
            extensions: { code: 'BAD_USER_INPUT' },
        });

        expect(findManySpy).not.toHaveBeenCalled();
    });
});
