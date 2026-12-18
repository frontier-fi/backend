import { Chain } from '@prisma/client';
import {
    classifyRateProvider,
    mapPriceRateProviderData,
    mapUnreviewedPriceRateProviderData,
} from './rate-provider-data';

describe('rate-provider-data', () => {
    describe('classifyRateProvider', () => {
        it('classifies UpdatableRateProviderBalV3Factory across all configured chains case-insensitively', () => {
            const factoryMixed = '0xD2d6f1006Dd97e4b6194e9Dcd2181a97B4B7be84';
            const factoryLower = factoryMixed.toLowerCase();

            for (const chain of [Chain.MAINNET, Chain.BASE, Chain.MONAD, Chain.SEPOLIA]) {
                expect(classifyRateProvider(chain, factoryMixed)).toBe('DYNAMIC');
                expect(classifyRateProvider(chain, factoryLower)).toBe('DYNAMIC');
            }
        });

        it('classifies chain-specific factories and isolates them per chain', () => {
            const mainnetChainlink = '0x1311fbc9f60359639174c1e7cc2032dbdb5cc4d1';
            const baseErc4626 = '0xefd3af73d3359014f3b864d37ac672a6d3d7ff1a';
            const monadCombined = '0x8942c1e1e0d48e14efba4cc48d2e3584116e367f';

            expect(classifyRateProvider(Chain.MAINNET, mainnetChainlink)).toBe('CHAINLINK');
            expect(classifyRateProvider(Chain.BASE, mainnetChainlink)).toBe('UNKNOWN');

            expect(classifyRateProvider(Chain.BASE, baseErc4626)).toBe('ERC4626');
            expect(classifyRateProvider(Chain.MAINNET, baseErc4626)).toBe('UNKNOWN');

            expect(classifyRateProvider(Chain.MONAD, monadCombined)).toBe('COMBINED');
            expect(classifyRateProvider(Chain.SEPOLIA, monadCombined)).toBe('UNKNOWN');
        });

        it('returns UNKNOWN when factory is missing, empty, or unregistered', () => {
            expect(classifyRateProvider(Chain.MAINNET, null)).toBe('UNKNOWN');
            expect(classifyRateProvider(Chain.MAINNET, undefined)).toBe('UNKNOWN');
            expect(classifyRateProvider(Chain.MAINNET, '')).toBe('UNKNOWN');
            expect(classifyRateProvider(Chain.MAINNET, '0x0000000000000000000000000000000000000001')).toBe('UNKNOWN');
        });
    });

    describe('mapPriceRateProviderData', () => {
        it('maps Prisma row with factory and derived classification', () => {
            const mapped = mapPriceRateProviderData({
                chain: Chain.MONAD,
                rateProviderAddress: '0xd44ee0eeb93db6bcc2eab1a726ad9932c58c0d8d',
                tokenAddress: '0xe7e553cd128f0011777323a0b44a7b96ea1cb540',
                reviewed: true,
                name: 'DynamicWrappedSP500xStockRateProvider',
                summary: 'safe',
                reviewUrl: './DynamicWrappedSP500xStockRateProviderReview0737.md',
                warnings: 'market-rate',
                factory: '0xd2d6f1006dd97e4b6194e9dcd2181a97b4b7be84',
                upgradableComponents: [],
            });

            expect(mapped).toEqual({
                address: '0xd44ee0eeb93db6bcc2eab1a726ad9932c58c0d8d',
                reviewed: true,
                name: 'DynamicWrappedSP500xStockRateProvider',
                summary: 'safe',
                reviewFile: './DynamicWrappedSP500xStockRateProviderReview0737.md',
                warnings: ['market-rate'],
                factory: '0xd2d6f1006dd97e4b6194e9dcd2181a97b4b7be84',
                type: 'DYNAMIC',
                upgradeableComponents: [],
            });
        });

        it('maps unreviewed rate providers with null factory and UNKNOWN type', () => {
            expect(mapUnreviewedPriceRateProviderData('0x0000000000000000000000000000000000000099')).toEqual({
                address: '0x0000000000000000000000000000000000000099',
                reviewed: false,
                name: null,
                summary: 'unsafe',
                reviewFile: null,
                warnings: [],
                factory: null,
                type: 'UNKNOWN',
                upgradeableComponents: [],
            });
        });
    });
});
