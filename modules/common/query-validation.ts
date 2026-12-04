import { GraphQLError } from 'graphql';

export const MAX_INT32 = 2_147_483_647;
export const DEFAULT_MAX_FIRST = 1_000;
export const DEFAULT_MAX_SKIP = 100_000;

function badUserInput(message: string): GraphQLError {
    return new GraphQLError(message, { extensions: { code: 'BAD_USER_INPUT' } });
}

/**
 * Validates an optional integer parameter within `[min, max]`.
 * Returns `undefined` when omitted or null; throws `BAD_USER_INPUT` otherwise.
 */
export function validateBoundedInt(
    value: number | null | undefined,
    field: string,
    min: number,
    max: number,
): number | undefined {
    if (value === undefined || value === null) {
        return undefined;
    }

    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
        throw badUserInput(`Invalid value for ${field}: must be an integer between ${min} and ${max}.`);
    }

    return value === 0 ? 0 : value;
}

/**
 * Validates optional pagination arguments (`first`, `skip`) before they reach Prisma or SQL.
 */
export function validatePagination(
    args: { first?: number | null; skip?: number | null },
    options: { maxFirst?: number; maxSkip?: number } = {},
): { first: number | undefined; skip: number | undefined } {
    const maxFirst = options.maxFirst ?? DEFAULT_MAX_FIRST;
    const maxSkip = options.maxSkip ?? DEFAULT_MAX_SKIP;

    return {
        first: validateBoundedInt(args.first, 'first', 0, maxFirst),
        skip: validateBoundedInt(args.skip, 'skip', 0, maxSkip),
    };
}

/**
 * Validates an optional non-negative finite floating-point filter (e.g. `minTvl`).
 */
export function validateNonNegativeFloat(value: number | null | undefined, field: string): number | undefined {
    if (value === undefined || value === null) {
        return undefined;
    }

    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        throw badUserInput(`Invalid value for ${field}: must be a finite number >= 0.`);
    }

    return value === 0 ? 0 : value;
}

/**
 * Validates optional int32 unix timestamp bounds (`gt`, `lt`) such as `createTime`.
 */
export function validateTimestampRange(
    period: { gt?: number | null; lt?: number | null } | null | undefined,
    field = 'createTime',
): { gt: number | undefined; lt: number | undefined } | undefined {
    if (period === undefined || period === null) {
        return undefined;
    }

    return {
        gt: validateBoundedInt(period.gt, `${field}.gt`, 0, MAX_INT32),
        lt: validateBoundedInt(period.lt, `${field}.lt`, 0, MAX_INT32),
    };
}
