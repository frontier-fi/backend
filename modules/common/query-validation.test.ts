import { GraphQLError } from 'graphql';
import { describe, expect, it } from 'vitest';
import {
    DEFAULT_MAX_FIRST,
    DEFAULT_MAX_SKIP,
    MAX_INT32,
    validateBoundedInt,
    validateNonNegativeFloat,
    validatePagination,
    validateTimestampRange,
} from './query-validation';

function expectBadUserInput(fn: () => unknown) {
    try {
        fn();
        expect.unreachable('Expected GraphQLError with BAD_USER_INPUT');
    } catch (error) {
        expect(error).toBeInstanceOf(GraphQLError);
        expect((error as GraphQLError).extensions?.code).toBe('BAD_USER_INPUT');
    }
}

describe('query-validation', () => {
    describe('validateBoundedInt', () => {
        it('returns undefined for nullish values and preserves valid bounds including zero', () => {
            expect(validateBoundedInt(undefined, 'first', 0, 100)).toBeUndefined();
            expect(validateBoundedInt(null, 'first', 0, 100)).toBeUndefined();
            expect(Object.is(validateBoundedInt(0, 'first', 0, 100), 0)).toBe(true);
            expect(Object.is(validateBoundedInt(-0, 'first', 0, 100), 0)).toBe(true);
            expect(validateBoundedInt(100, 'first', 0, 100)).toBe(100);
        });

        it('rejects negative, fractional, non-finite, out-of-range, and non-numeric values', () => {
            expectBadUserInput(() => validateBoundedInt(-1, 'first', 0, 100));
            expectBadUserInput(() => validateBoundedInt(101, 'first', 0, 100));
            expectBadUserInput(() => validateBoundedInt(1.5, 'first', 0, 100));
            expectBadUserInput(() => validateBoundedInt(Number.NaN, 'first', 0, 100));
            expectBadUserInput(() => validateBoundedInt(Number.POSITIVE_INFINITY, 'first', 0, 100));
            expectBadUserInput(() => validateBoundedInt('10' as unknown as number, 'first', 0, 100));
        });
    });

    describe('validatePagination', () => {
        it('accepts valid pagination values and defaults', () => {
            expect(validatePagination({})).toEqual({ first: undefined, skip: undefined });
            expect(validatePagination({ first: null, skip: null })).toEqual({ first: undefined, skip: undefined });
            expect(validatePagination({ first: 0, skip: 0 })).toEqual({ first: 0, skip: 0 });
            expect(validatePagination({ first: DEFAULT_MAX_FIRST, skip: DEFAULT_MAX_SKIP })).toEqual({
                first: DEFAULT_MAX_FIRST,
                skip: DEFAULT_MAX_SKIP,
            });
        });

        it('rejects negative or excessive first and skip values', () => {
            expectBadUserInput(() => validatePagination({ skip: -5 }));
            expectBadUserInput(() => validatePagination({ first: -1 }));
            expectBadUserInput(() => validatePagination({ first: DEFAULT_MAX_FIRST + 1 }));
            expectBadUserInput(() => validatePagination({ skip: DEFAULT_MAX_SKIP + 1 }));
            expectBadUserInput(() => validatePagination({ skip: MAX_INT32 + 1 }));
        });
    });

    describe('validateNonNegativeFloat', () => {
        it('returns undefined for nullish values and preserves zero and positive finite numbers', () => {
            expect(validateNonNegativeFloat(undefined, 'minTvl')).toBeUndefined();
            expect(validateNonNegativeFloat(null, 'minTvl')).toBeUndefined();
            expect(Object.is(validateNonNegativeFloat(0, 'minTvl'), 0)).toBe(true);
            expect(Object.is(validateNonNegativeFloat(-0, 'minTvl'), 0)).toBe(true);
            expect(validateNonNegativeFloat(1000.25, 'minTvl')).toBe(1000.25);
        });

        it('rejects negative, NaN, infinite, and non-numeric values', () => {
            expectBadUserInput(() => validateNonNegativeFloat(-10, 'minTvl'));
            expectBadUserInput(() => validateNonNegativeFloat(-0.0001, 'minTvl'));
            expectBadUserInput(() => validateNonNegativeFloat(Number.NaN, 'minTvl'));
            expectBadUserInput(() => validateNonNegativeFloat(Number.POSITIVE_INFINITY, 'minTvl'));
            expectBadUserInput(() => validateNonNegativeFloat(Number.NEGATIVE_INFINITY, 'minTvl'));
            expectBadUserInput(() => validateNonNegativeFloat('100' as unknown as number, 'minTvl'));
        });
    });

    describe('validateTimestampRange', () => {
        it('returns undefined when omitted and validates gt/lt int32 timestamps', () => {
            expect(validateTimestampRange(undefined)).toBeUndefined();
            expect(validateTimestampRange(null)).toBeUndefined();
            expect(validateTimestampRange({ gt: 0, lt: MAX_INT32 })).toEqual({ gt: 0, lt: MAX_INT32 });
            expect(validateTimestampRange({ gt: null, lt: 1_700_000_000 })).toEqual({
                gt: undefined,
                lt: 1_700_000_000,
            });
        });

        it('rejects negative or int32-overflowing timestamps', () => {
            expectBadUserInput(() => validateTimestampRange({ gt: -1 }));
            expectBadUserInput(() => validateTimestampRange({ lt: -100 }));
            expectBadUserInput(() => validateTimestampRange({ gt: MAX_INT32 + 1 }));
            expectBadUserInput(() => validateTimestampRange({ lt: 1.5 }));
        });
    });
});
