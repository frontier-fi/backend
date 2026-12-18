import { Chain } from '@prisma/client';
import { prisma } from '../../../prisma/prisma-client';
import { syncRateProviderReviews } from './sync-rate-provider-reviews';

describe('syncRateProviderReviews', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('persists normalized factory addresses and defaults empty or malformed factories to null', async () => {
        const registry = {
            monad: {
                '0xD44eE0eEb93Db6bCc2EAB1a726aD9932c58c0D8D': {
                    asset: '0xe7e553cd128f0011777323a0b44a7b96ea1cb540',
                    name: 'DynamicWrappedSP500xStockRateProvider',
                    summary: 'safe',
                    review: './DynamicWrappedSP500xStockRateProviderReview0737.md',
                    warnings: ['market-rate'],
                    factory: '0xD2d6f1006Dd97e4b6194e9Dcd2181a97B4B7be84',
                    upgradeableComponents: [],
                },
                '0x1111111111111111111111111111111111111111': {
                    asset: '0x2222222222222222222222222222222222222222',
                    name: 'CustomRateProvider',
                    summary: 'safe',
                    review: './Custom.md',
                    warnings: [],
                    factory: '',
                    upgradeableComponents: [],
                },
                '0x3333333333333333333333333333333333333333': {
                    asset: '0x4444444444444444444444444444444444444444',
                    name: 'MalformedFactoryRateProvider',
                    summary: 'safe',
                    review: './Malformed.md',
                    warnings: [],
                    factory: 'not-an-address',
                    upgradeableComponents: [],
                },
            },
            sonic: {
                '0xb7b5d20dba8afac9049909e3be080d4841f5f144': {
                    asset: '0x039e2fb66102314ce7b64ce5ce3e5183bc94ad38',
                    name: 'IgnoredChainRateProvider',
                    summary: 'safe',
                    review: './Ignored.md',
                    warnings: [],
                    factory: '',
                    upgradeableComponents: [],
                },
            },
        };

        vi.stubGlobal(
            'fetch',
            vi.fn().mockResolvedValue({
                json: async () => registry,
            }),
        );

        const deleteMany = vi
            .spyOn(prisma.prismaPriceRateProviderData, 'deleteMany')
            .mockReturnValue('deleteOp' as any);
        const createMany = vi
            .spyOn(prisma.prismaPriceRateProviderData, 'createMany')
            .mockReturnValue('createOp' as any);
        const transaction = vi.spyOn(prisma, '$transaction').mockResolvedValue([] as any);

        await syncRateProviderReviews();

        expect(deleteMany).toHaveBeenCalledTimes(1);
        expect(createMany).toHaveBeenCalledTimes(1);
        expect(transaction).toHaveBeenCalledWith(['deleteOp', 'createOp']);

        const data = createMany.mock.calls[0]?.[0]?.data;
        expect(data).toEqual([
            {
                reviewed: true,
                name: 'DynamicWrappedSP500xStockRateProvider',
                chain: Chain.MONAD,
                summary: 'safe',
                tokenAddress: '0xe7e553cd128f0011777323a0b44a7b96ea1cb540',
                rateProviderAddress: '0xd44ee0eeb93db6bcc2eab1a726ad9932c58c0d8d',
                reviewUrl: './DynamicWrappedSP500xStockRateProviderReview0737.md',
                warnings: 'market-rate',
                factory: '0xd2d6f1006dd97e4b6194e9dcd2181a97b4b7be84',
                upgradableComponents: [],
            },
            {
                reviewed: true,
                name: 'CustomRateProvider',
                chain: Chain.MONAD,
                summary: 'safe',
                tokenAddress: '0x2222222222222222222222222222222222222222',
                rateProviderAddress: '0x1111111111111111111111111111111111111111',
                reviewUrl: './Custom.md',
                warnings: '',
                factory: null,
                upgradableComponents: [],
            },
            {
                reviewed: true,
                name: 'MalformedFactoryRateProvider',
                chain: Chain.MONAD,
                summary: 'safe',
                tokenAddress: '0x4444444444444444444444444444444444444444',
                rateProviderAddress: '0x3333333333333333333333333333333333333333',
                reviewUrl: './Malformed.md',
                warnings: '',
                factory: null,
                upgradableComponents: [],
            },
        ]);
    });
});
