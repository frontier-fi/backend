import { ApolloServer } from '@apollo/server';
import { GraphQLError } from 'graphql';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { logger } from '../../../modules/common/logger';
import { prisma } from '../../../prisma/prisma-client';
import { schema } from '../gql/generated-schema-ast';
import { resolvers } from '../gql/resolvers';
import { ResolverContext } from '../gql/resolver-context';
import { apolloProtection } from './armor';
import { apolloErrorLoggerPlugin, formatApolloError, REQUEST_ABORTED_ERROR_CODE } from './error-logger';

describe('apolloErrorLoggerPlugin and formatApolloError', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    function createServer(queryResolvers: Record<string, (...args: any[]) => unknown>) {
        const protection = apolloProtection();
        return new ApolloServer<ResolverContext>({
            typeDefs: schema,
            resolvers: {
                Query: queryResolvers,
            },
            ...protection,
            formatError: formatApolloError,
            plugins: [...protection.plugins, apolloErrorLoggerPlugin],
        });
    }

    async function execute(server: ApolloServer<ResolverContext>, request: { query?: string; operationName?: string }) {
        const response = await server.executeOperation(request as { query: string; operationName?: string }, {
            contextValue: { req: {} as ResolverContext['req'] },
        });
        if (response.body.kind !== 'single') {
            throw new Error('Expected a single GraphQL result');
        }
        return { status: response.http.status, ...response.body.singleResult };
    }

    it('logs full unexpected Prisma/DB errors while returning a masked message to clients', async () => {
        const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
        const prismaFailure = new Error(
            'Invalid `prisma.prismaPool.findMany()` invocation: dynamicData.totalSharesNum BLACK_LISTED',
        );

        const server = createServer({
            poolGetPoolsCount: () => {
                throw prismaFailure;
            },
        });
        await server.start();

        const result = await execute(server, { query: 'query CountPools { poolGetPoolsCount }' });

        expect(errorSpy).toHaveBeenCalledWith('GraphQL execution error', {
            operationName: 'CountPools',
            err: prismaFailure,
        });
        expect(result.errors).toHaveLength(1);
        expect(result.errors?.[0]?.message).toBe('Internal server error');
        expect(result.errors?.[0]?.extensions).toEqual({ code: 'INTERNAL_SERVER_ERROR' });
        expect(JSON.stringify(result.errors)).not.toContain('prismaPool');
        expect(JSON.stringify(result.errors)).not.toContain('totalSharesNum');
        expect(JSON.stringify(result.errors)).not.toContain('BLACK_LISTED');

        await server.stop();
    });

    it('skips logging BAD_REQUEST (empty query body) and preserves safe client error messages', async () => {
        const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);

        const server = createServer({
            poolGetPool: () => {
                throw new GraphQLError('Pool with id does not exist', { extensions: { code: 'NOT_FOUND' } });
            },
            poolGetPools: () => {
                throw new GraphQLError('Invalid value for skip: must be an integer between 0 and 100000.', {
                    extensions: { code: 'BAD_USER_INPUT' },
                });
            },
        });
        await server.start();

        const emptyQuery = await execute(server, { query: '' });
        expect(emptyQuery.status).toBe(400);
        expect(emptyQuery.errors?.[0]?.extensions?.code).toBe('BAD_REQUEST');
        expect(emptyQuery.errors?.[0]?.message).toMatch(/non-empty `query`/i);

        const missingOp = await execute(server, {
            query: 'query A { poolGetPoolsCount }',
            operationName: 'DoesNotExist',
        });
        expect(missingOp.errors?.[0]?.extensions?.code).toBe('OPERATION_RESOLUTION_FAILURE');

        const notFound = await execute(server, {
            query: 'query GetMissing { poolGetPool(id: "0x1", chain: SEPOLIA) { id } }',
        });
        expect(notFound.errors?.[0]?.extensions?.code).toBe('NOT_FOUND');
        expect(notFound.errors?.[0]?.message).toBe('Pool with id does not exist');

        const badInput = await execute(server, {
            query: 'query BadSkip { poolGetPools(skip: -5) { id } }',
        });
        expect(badInput.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
        expect(badInput.errors?.[0]?.message).toBe('Invalid value for skip: must be an integer between 0 and 100000.');

        const invalidMutation = await execute(server, {
            query: 'mutation { protocolCacheMetrics(chain: SEPOLIA) }',
        });
        expect(invalidMutation.errors?.[0]?.extensions?.code).toBe('GRAPHQL_VALIDATION_FAILED');
        expect(invalidMutation.errors?.[0]?.message).toMatch(/not configured to execute mutation/i);

        expect(errorSpy).not.toHaveBeenCalled();

        await server.stop();
    });

    it('masks errors with missing or unrecognized non-client error codes', () => {
        expect(
            formatApolloError({
                message: 'Sensitive internal detail',
                path: ['poolGetPools'],
                extensions: { code: 'P2025', meta: { table: 'PrismaPool' } },
            }),
        ).toEqual({
            message: 'Internal server error',
            path: ['poolGetPools'],
            extensions: { code: 'INTERNAL_SERVER_ERROR' },
        });

        expect(formatApolloError({ message: 'No code error' })).toEqual({
            message: 'Internal server error',
            extensions: { code: 'INTERNAL_SERVER_ERROR' },
        });

        expect(
            formatApolloError({
                message: 'Too many requests',
                extensions: { code: 'TOO_MANY_REQUESTS' },
            }),
        ).toEqual({
            message: 'Too many requests',
            extensions: { code: 'TOO_MANY_REQUESTS' },
        });
    });

    it('rejects invalid pagination and minTvl via real resolvers as BAD_USER_INPUT without logging server errors', async () => {
        const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
        const poolFindManySpy = vi.spyOn(prisma.prismaPool, 'findMany').mockResolvedValue([]);
        const poolCountSpy = vi.spyOn(prisma.prismaPool, 'count').mockResolvedValue(0);
        const eventFindManySpy = vi.spyOn(prisma.prismaPoolEvent, 'findMany').mockResolvedValue([]);

        const protection = apolloProtection();
        const server = new ApolloServer<ResolverContext>({
            typeDefs: schema,
            resolvers,
            ...protection,
            formatError: formatApolloError,
            plugins: [...protection.plugins, apolloErrorLoggerPlugin],
        });
        await server.start();

        const badPoolSkip = await execute(server, { query: '{ poolGetPools(skip: -5) { id } }' });
        expect(badPoolSkip.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
        expect(badPoolSkip.errors?.[0]?.message).toMatch(/Invalid value for skip/i);

        const badAggMinTvl = await execute(server, {
            query: '{ aggregatorPools(where: { minTvl: -10 }) { id } }',
        });
        expect(badAggMinTvl.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
        expect(badAggMinTvl.errors?.[0]?.message).toMatch(/Invalid value for minTvl/i);

        // GraphQLFloat.parseLiteral parses overflow literals like 1e309 to JS Infinity.
        for (const query of [
            '{ poolGetPools(where: { minTvl: 1e309 }) { id } }',
            '{ poolGetPoolsCount(where: { minTvl: 1e309 }) }',
            '{ aggregatorPools(where: { minTvl: 1e309 }) { id } }',
        ]) {
            const overflowMinTvl = await execute(server, { query });
            expect(overflowMinTvl.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
            expect(overflowMinTvl.errors?.[0]?.message).toMatch(/Invalid value for minTvl/i);
        }

        const badEventsFirst = await execute(server, {
            query: '{ poolEvents(first: -1, where: { chainIn: [SEPOLIA] }) { id } }',
        });
        expect(badEventsFirst.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
        expect(badEventsFirst.errors?.[0]?.message).toMatch(/Invalid value for first/i);

        expect(poolFindManySpy).not.toHaveBeenCalled();
        expect(poolCountSpy).not.toHaveBeenCalled();
        expect(eventFindManySpy).not.toHaveBeenCalled();
        expect(errorSpy).not.toHaveBeenCalled();

        await server.stop();
    });

    it('skips logging REQUEST_ABORTED client disconnects while still masking them via formatApolloError', async () => {
        const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);

        const server = createServer({
            poolGetPoolsCount: () => {
                throw new GraphQLError('SOR Request aborted: The operation was cancelled.', {
                    extensions: { code: REQUEST_ABORTED_ERROR_CODE },
                });
            },
        });
        await server.start();

        const result = await execute(server, { query: '{ poolGetPoolsCount }' });

        expect(errorSpy).not.toHaveBeenCalled();
        expect(result.errors?.[0]?.message).toBe('Internal server error');
        expect(result.errors?.[0]?.extensions).toEqual({ code: 'INTERNAL_SERVER_ERROR' });

        await server.stop();
    });
});
