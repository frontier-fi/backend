import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { ApolloServer } from '@apollo/server';
import { expressMiddleware } from '@as-integrations/express5';
import { FieldNode, Kind, Lexer, OperationDefinitionNode, parse, Source, TokenKind } from 'graphql';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { logger } from '../../../../modules/common/logger';
import { SorTraversalLimitError } from '../../../../modules/sor/errors';
import { sorService } from '../../../../modules/sor/sor.service';
import { apolloProtection, MAX_TOKENS, maxTokensForServer, SOR_PROXY_TOKEN_OVERHEAD } from '../../apollo/armor';
import { apolloEdgePlugin } from '../../apollo/edge';
import { apolloErrorLoggerPlugin, formatApolloError } from '../../apollo/error-logger';
import { createLowerCaseMiddleware, lowerCaseMiddleware } from '../../middleware/lowerCaseMiddleware';
import { GqlSorGetSwapPaths } from '../generated-schema';
import { schema } from '../generated-schema-ast';
import { ResolverContext, resolverContext } from '../resolver-context';
import scalarResolver from './scalar.resolvers';
import sorResolvers, { proxySorRequest } from './sor.resolvers';

interface ForwardedRequest {
    query: string;
    variables: Record<string, unknown>;
    operationName: string;
}

const QUOTE = { returnAmount: '1.5', swaps: [{ poolId: '0xpool', amount: '10' }] };
const QUOTE_ARGS = 'chain: SEPOLIA, tokenIn: "0x1", tokenOut: "0x2", swapType: EXACT_IN';

function rootFields(query: string): FieldNode[] {
    const operation = parse(query).definitions.find(
        (definition): definition is OperationDefinitionNode => definition.kind === Kind.OPERATION_DEFINITION,
    );
    return (operation?.selectionSet.selections ?? []) as FieldNode[];
}

function countGraphQLTokens(query: string): number {
    const lexer = new Lexer(new Source(query));
    let count = 0;
    while (lexer.advance().kind !== TokenKind.EOF) {
        count += 1;
    }
    return count;
}

describe('proxySorRequest', () => {
    const forwarded: ForwardedRequest[] = [];
    let sorError: string | undefined;
    let sorRawErrors: { message: string; extensions?: { code?: string } }[] | undefined;
    let sorDelayMs = 0;
    let proxyTimeoutMs: number | undefined;
    let sorUrl: string;
    let sor: Server;
    let sorApollo: ApolloServer;
    let api: ApolloServer;

    beforeAll(async () => {
        // Real ApolloServer on the SOR side validates and executes the forwarded SorProxy query + variables
        sorApollo = new ApolloServer({
            typeDefs: schema,
            resolvers: {
                AmountHumanReadable: scalarResolver.AmountHumanReadable!,
                Query: {
                    sorGetSwapPaths: () => {
                        if (sorError) {
                            throw new Error(sorError);
                        }
                        return QUOTE;
                    },
                },
            },
        });
        await sorApollo.start();

        const app = express();
        app.use(express.json());
        app.post('/graphql', async (req, res) => {
            forwarded.push(req.body);
            if (sorDelayMs > 0) {
                await new Promise<void>((resolve) => {
                    const timer = setTimeout(resolve, sorDelayMs);
                    req.on('close', () => {
                        clearTimeout(timer);
                        resolve();
                    });
                });
                if (res.writableEnded || req.destroyed) return;
            }
            if (sorRawErrors) {
                res.json({ errors: sorRawErrors });
                return;
            }
            const executed = await sorApollo.executeOperation({
                query: req.body.query,
                variables: req.body.variables,
                operationName: req.body.operationName,
            });
            if (executed.body.kind !== 'single') {
                res.status(500).json({ errors: [{ message: 'Unexpected incremental response' }] });
                return;
            }
            res.json(executed.body.singleResult);
        });
        sor = await new Promise<Server>((resolve) => {
            const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
        });
        sorUrl = `http://127.0.0.1:${(sor.address() as AddressInfo).port}/graphql`;

        api = new ApolloServer({
            typeDefs: schema,
            resolvers: {
                AmountHumanReadable: scalarResolver.AmountHumanReadable!,
                Query: {
                    sorGetSwapPaths: (_parent, args, _context, info) =>
                        proxySorRequest(sorUrl, args, info, new AbortController(), proxyTimeoutMs),
                    poolGetPools: () => [],
                    poolGetPoolsCount: () => 3,
                },
            },
        });
        await api.start();
    });

    afterAll(async () => {
        await api.stop();
        await sorApollo.stop();
        await new Promise((resolve) => sor.close(resolve));
    });

    beforeEach(() => {
        forwarded.length = 0;
        sorError = undefined;
        sorRawErrors = undefined;
        sorDelayMs = 0;
        proxyTimeoutMs = undefined;
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    async function execute(query: string, variables?: Record<string, unknown>) {
        const response = await api.executeOperation({ query, variables });
        if (response.body.kind !== 'single') throw new Error('Expected a single result');
        return response.body.singleResult;
    }

    it('forwards each aliased copy with identical parameterized query text and distinct variables', async () => {
        const result = await execute(`{
            a: sorGetSwapPaths(${QUOTE_ARGS}, swapAmount: "1") { returnAmount }
            b: sorGetSwapPaths(${QUOTE_ARGS}, swapAmount: "2") { returnAmount }
            c: sorGetSwapPaths(${QUOTE_ARGS}, swapAmount: "3") { returnAmount }
            poolGetPoolsCount
        }`);

        expect(result.errors).toBeUndefined();
        expect(result.data).toEqual({
            a: { returnAmount: '1.5' },
            b: { returnAmount: '1.5' },
            c: { returnAmount: '1.5' },
            poolGetPoolsCount: 3,
        });
        expect(forwarded).toHaveLength(3);
        for (const request of forwarded) {
            const fields = rootFields(request.query);
            expect(fields.map((field) => field.name.value)).toEqual(['sorGetSwapPaths']);
            expect(fields[0].alias).toBeUndefined();
        }
        // All three calls share the exact same query document (keeps SOR documentStore cardinality tiny)
        expect(new Set(forwarded.map((request) => request.query)).size).toBe(1);
        const amounts = forwarded.map((request) => request.variables.swapAmount).sort();
        expect(amounts).toEqual(['1', '2', '3']);
    });

    it('normalizes field arguments to canonical GraphQL variables, whatever the client named its variables', async () => {
        const result = await execute(
            `query Quote($amount: AmountHumanReadable!, $hooks: Boolean!, $pool: String!) {
                sorGetSwapPaths(${QUOTE_ARGS}, swapAmount: $amount, considerPoolsWithHooks: $hooks, poolIds: [$pool]) {
                    returnAmount
                }
            }`,
            { amount: '0.01', hooks: false, pool: '0xpool' },
        );

        expect(result.errors).toBeUndefined();
        expect(forwarded[0].variables).toEqual({
            chain: 'SEPOLIA',
            tokenIn: '0x1',
            tokenOut: '0x2',
            swapType: 'EXACT_IN',
            swapAmount: '0.01',
            considerPoolsWithHooks: false,
            poolIds: ['0xpool'],
        });
        expect(forwarded[0].query).toContain('swapAmount: $swapAmount');
        expect(forwarded[0].query).toContain('considerPoolsWithHooks: $considerPoolsWithHooks');
        expect(forwarded[0].query).toContain('poolIds: $poolIds');
        expect(forwarded[0].query).not.toContain('$amount');
        expect(forwarded[0].query).not.toContain('$hooks');
        expect(forwarded[0].query).not.toContain('$pool)');
    });

    it('forwards only the fragments and selection variables used, avoiding collisions with field argument variables', async () => {
        const result = await execute(
            `query Quote($withSwaps: Boolean!, $swapAmount: Boolean!) {
                quote: sorGetSwapPaths(${QUOTE_ARGS}, swapAmount: "1") {
                    amount: returnAmount @include(if: $swapAmount)
                    ...Swaps @include(if: $withSwaps)
                }
                poolGetPools { ...PoolFields }
            }
            fragment Swaps on GqlSorGetSwapPaths { swaps { pool: poolId } }
            fragment PoolFields on GqlPoolMinimal { id }`,
            { withSwaps: true, swapAmount: true },
        );

        expect(result.errors).toBeUndefined();
        expect(result.data).toEqual({ quote: { amount: '1.5', swaps: [{ pool: '0xpool' }] }, poolGetPools: [] });
        expect(forwarded).toHaveLength(1);
        expect(forwarded[0].variables).toEqual({
            withSwaps: true,
            swapAmount: true,
            chain: 'SEPOLIA',
            tokenIn: '0x1',
            tokenOut: '0x2',
            swapType: 'EXACT_IN',
            __sor_swapAmount: '1',
        });
        expect(forwarded[0].query).toContain('fragment Swaps on GqlSorGetSwapPaths');
        expect(forwarded[0].query).not.toContain('PoolFields');
        expect(forwarded[0].query).not.toMatch(/\b(quote|amount|pool):/);
    });

    it('turns an error from the SOR instance into an error on the field', async () => {
        sorError = 'no paths';

        const result = await execute(`{ sorGetSwapPaths(${QUOTE_ARGS}, swapAmount: "1") { returnAmount } }`);

        expect(result.errors?.[0]?.message).toBe('Request failed: no paths');
    });

    it('logs sanitized request context when proxySorRequest times out', async () => {
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
        sorDelayMs = 200;
        proxyTimeoutMs = 40;

        const result = await execute(
            `query SlowQuote {
                sorGetSwapPaths(${QUOTE_ARGS}, swapAmount: "500", considerPoolsWithHooks: false, poolIds: ["0xp1"]) {
                    returnAmount
                }
            }`,
        );

        expect(result.errors?.[0]?.message).toBe('Request aborted: The operation timed out after 0.04 seconds.');
        expect(warnSpy).toHaveBeenCalledWith(
            'SOR proxy request timed out',
            expect.objectContaining({
                chain: 'SEPOLIA',
                tokenIn: '0x1',
                tokenOut: '0x2',
                swapType: 'EXACT_IN',
                swapAmount: '500',
                poolIdsCount: 1,
                considerPoolsWithHooks: false,
                operationName: 'SlowQuote',
                durationMs: expect.any(Number),
            }),
        );
    });

    it('detects premature client disconnect via res.close over HTTP without logging warnings or errors', async () => {
        const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => undefined);
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
        const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
        let capturedSignal: AbortSignal | undefined;
        let resolveEntered!: () => void;
        let rejectEntered!: (err: unknown) => void;
        const entered = new Promise<void>((resolve, reject) => {
            resolveEntered = resolve;
            rejectEntered = reject;
        });
        let resolveAborted!: () => void;
        const aborted = new Promise<void>((resolve) => {
            resolveAborted = resolve;
        });

        vi.spyOn(sorService, 'getSorSwapPaths').mockImplementation((_args, signal) => {
            capturedSignal = signal;
            signal?.addEventListener('abort', () => resolveAborted(), { once: true });
            resolveEntered();
            return new Promise(() => undefined);
        });

        const server = new ApolloServer<ResolverContext>({
            typeDefs: schema,
            resolvers: sorResolvers,
            formatError: formatApolloError,
            plugins: [apolloErrorLoggerPlugin],
        });
        await server.start();

        const app = express();
        app.use(
            '/graphql',
            express.json(),
            expressMiddleware(server, {
                context: async ({ req, res }) => resolverContext(req, res),
            }),
        );
        const httpServer = await new Promise<Server>((resolve) => {
            const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
        });
        const url = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}/graphql`;

        try {
            const clientAbort = new AbortController();
            const requestPromise = fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    query: `{ sorGetSwapPaths(${QUOTE_ARGS}, swapAmount: "1") { returnAmount } }`,
                }),
                signal: clientAbort.signal,
            }).catch((err) => {
                if (!clientAbort.signal.aborted) {
                    rejectEntered(err);
                }
            });

            await entered;
            // Express already finished reading the POST body; signal must still be active
            expect(capturedSignal?.aborted).toBe(false);

            // Client disconnects mid-quote -> Node emits res.close with writableFinished=false
            clientAbort.abort();
            await aborted;
            await requestPromise;

            expect(capturedSignal?.aborted).toBe(true);
            await vi.waitFor(() => {
                expect(debugSpy).toHaveBeenCalledWith(
                    'SOR request aborted',
                    expect.objectContaining({ chain: 'SEPOLIA', swapAmount: '1' }),
                );
            });
            expect(warnSpy).not.toHaveBeenCalled();
            expect(errorSpy).not.toHaveBeenCalled();
        } finally {
            await server.stop();
            await new Promise((resolve) => httpServer.close(resolve));
        }
    });

    it('lets a waiting HTTP client succeed when the leading client disconnects mid-quote under edge dedup', async () => {
        vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
        let calls = 0;
        let resolveLeaderEntered!: () => void;
        let rejectLeaderEntered!: (err: unknown) => void;
        const leaderEntered = new Promise<void>((resolve, reject) => {
            resolveLeaderEntered = resolve;
            rejectLeaderEntered = reject;
        });

        vi.spyOn(sorService, 'getSorSwapPaths').mockImplementation(() => {
            calls += 1;
            if (calls === 1) {
                resolveLeaderEntered();
                return new Promise<GqlSorGetSwapPaths>(() => undefined);
            }
            return Promise.resolve(QUOTE as unknown as GqlSorGetSwapPaths);
        });

        const server = new ApolloServer<ResolverContext>({
            typeDefs: schema,
            resolvers: sorResolvers,
            plugins: [apolloEdgePlugin({ SOR_INSTANCE: false })!],
        });
        await server.start();

        const app = express();
        app.use(
            '/graphql',
            express.json(),
            expressMiddleware(server, {
                context: async ({ req, res }) => resolverContext(req, res),
            }),
        );
        const httpServer = await new Promise<Server>((resolve) => {
            const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
        });
        const url = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}/graphql`;
        const body = JSON.stringify({
            query: `{ sorGetSwapPaths(${QUOTE_ARGS}, swapAmount: "1") { returnAmount } }`,
        });

        try {
            const client1Abort = new AbortController();
            const req1 = fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body,
                signal: client1Abort.signal,
            }).catch((err) => {
                if (!client1Abort.signal.aborted) {
                    rejectLeaderEntered(err);
                }
            });

            await leaderEntered;

            // Client 2 sends the identical quote request and shares Client 1's in-flight entry
            const req2 = fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body,
            });
            await new Promise((resolve) => setTimeout(resolve, 25));
            expect(calls).toBe(1);

            // Client 1 disconnects; Client 2 stays connected and must succeed on retry
            client1Abort.abort();
            await req1;

            const res2 = await req2;
            const json2 = (await res2.json()) as {
                data?: { sorGetSwapPaths: { returnAmount: string } };
                errors?: unknown[];
            };
            expect(res2.status).toBe(200);
            expect(json2.errors).toBeUndefined();
            expect(json2.data).toEqual({ sorGetSwapPaths: { returnAmount: '1.5' } });
            expect(calls).toBe(2);
        } finally {
            await server.stop();
            await new Promise((resolve) => httpServer.close(resolve));
        }
    });

    it('rejects non-decimal AmountHumanReadable variables with 400 BAD_USER_INPUT before fetching SOR and without error logging', async () => {
        const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
        const fetchSpy = vi.spyOn(globalThis, 'fetch');

        const hardenedApi = new ApolloServer<ResolverContext>({
            typeDefs: schema,
            resolvers: {
                AmountHumanReadable: scalarResolver.AmountHumanReadable!,
                Query: {
                    sorGetSwapPaths: (_parent, args, _context, info) =>
                        proxySorRequest(sorUrl, args, info, new AbortController()),
                },
            },
            formatError: formatApolloError,
            plugins: [apolloErrorLoggerPlugin],
        });
        await hardenedApi.start();

        const query = `query Quote($amount: AmountHumanReadable!) {
            sorGetSwapPaths(${QUOTE_ARGS}, swapAmount: $amount) {
                returnAmount
            }
        }`;

        try {
            for (const badAmount of [['1'], { amount: '1' }, 'Infinity']) {
                const response = await hardenedApi.executeOperation(
                    { query, variables: { amount: badAmount } },
                    { contextValue: { req: {} as ResolverContext['req'] } },
                );
                if (response.body.kind !== 'single') throw new Error('Expected a single result');
                expect(response.http.status).toBe(400);
                expect(response.body.singleResult.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
            }

            expect(fetchSpy).not.toHaveBeenCalled();
            expect(forwarded).toHaveLength(0);
            expect(errorSpy).not.toHaveBeenCalled();

            // Valid "0" still passes scalar validation and succeeds (HTTP 200)
            const zeroResponse = await hardenedApi.executeOperation(
                { query, variables: { amount: '0' } },
                { contextValue: { req: {} as ResolverContext['req'] } },
            );
            if (zeroResponse.body.kind !== 'single') throw new Error('Expected a single result');
            expect(zeroResponse.http.status).toBeUndefined();
            expect(zeroResponse.body.singleResult.errors).toBeUndefined();
            expect(zeroResponse.body.singleResult.data).toEqual({ sorGetSwapPaths: { returnAmount: '1.5' } });
            expect(errorSpy).not.toHaveBeenCalled();

            // Upstream BAD_USER_INPUT from SOR propagates as 400 BAD_USER_INPUT without error logging
            sorRawErrors = [
                {
                    message: 'AmountHumanReadable must be a decimal numeric string',
                    extensions: { code: 'BAD_USER_INPUT' },
                },
            ];
            const upstreamBadInput = await hardenedApi.executeOperation(
                { query, variables: { amount: '1' } },
                { contextValue: { req: {} as ResolverContext['req'] } },
            );
            if (upstreamBadInput.body.kind !== 'single') throw new Error('Expected a single result');
            expect(upstreamBadInput.http.status).toBe(400);
            expect(upstreamBadInput.body.singleResult.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
            expect(upstreamBadInput.body.singleResult.errors?.[0]?.message).toBe(
                'AmountHumanReadable must be a decimal numeric string',
            );
            expect(errorSpy).not.toHaveBeenCalled();
        } finally {
            await hardenedApi.stop();
        }
    });

    it('logs proxy client disconnects at debug and skips apolloErrorLoggerPlugin', async () => {
        const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => undefined);
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
        const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
        sorDelayMs = 200;

        const clientAbort = new AbortController();
        const proxyApi = new ApolloServer<ResolverContext>({
            typeDefs: schema,
            resolvers: {
                AmountHumanReadable: scalarResolver.AmountHumanReadable!,
                Query: {
                    sorGetSwapPaths: (_parent, args, _context, info) =>
                        proxySorRequest(sorUrl, args, info, clientAbort, 15_000),
                },
            },
            formatError: formatApolloError,
            plugins: [apolloErrorLoggerPlugin],
        });
        await proxyApi.start();

        try {
            const pending = proxyApi.executeOperation(
                { query: `{ sorGetSwapPaths(${QUOTE_ARGS}, swapAmount: "1") { returnAmount } }` },
                { contextValue: { req: {} as ResolverContext['req'] } },
            );
            await vi.waitFor(() => {
                expect(forwarded).toHaveLength(1);
            });
            clientAbort.abort();

            const response = await pending;
            if (response.body.kind !== 'single') throw new Error('Expected a single result');
            expect(response.body.singleResult.errors?.[0]?.message).toBe('Internal server error');
            expect(debugSpy).toHaveBeenCalledWith(
                'SOR proxy request aborted',
                expect.objectContaining({ chain: 'SEPOLIA', swapAmount: '1' }),
            );
            expect(warnSpy).not.toHaveBeenCalled();
            expect(errorSpy).not.toHaveBeenCalled();
        } finally {
            await proxyApi.stop();
        }
    });

    it('forwards near-limit queries accepted at MAX_TOKENS without exceeding the SOR instance token budget', async () => {
        const forwardedQueries: { query: string; variables: Record<string, unknown> }[] = [];
        let observedArgs: Record<string, unknown> | undefined;

        const protectedSorApollo = new ApolloServer({
            typeDefs: schema,
            resolvers: {
                AmountHumanReadable: scalarResolver.AmountHumanReadable!,
                Query: {
                    sorGetSwapPaths: (_parent, args) => {
                        observedArgs = args;
                        return QUOTE;
                    },
                },
            },
            ...apolloProtection({ SOR_INSTANCE: true }),
        });
        await protectedSorApollo.start();

        const sorApp = express();
        sorApp.use('/graphql', createLowerCaseMiddleware(maxTokensForServer({ SOR_INSTANCE: true })));
        sorApp.use('/graphql', (req, _res, next) => {
            if (req.method === 'POST' && req.body) {
                forwardedQueries.push({ query: req.body.query, variables: req.body.variables });
            }
            next();
        });
        sorApp.use('/graphql', express.json(), expressMiddleware(protectedSorApollo));
        const protectedSorHttp = await new Promise<Server>((resolve) => {
            const listening = sorApp.listen(0, '127.0.0.1', () => resolve(listening));
        });
        const protectedSorUrl = `http://127.0.0.1:${(protectedSorHttp.address() as AddressInfo).port}/graphql`;

        const protectedApiApollo = new ApolloServer({
            typeDefs: schema,
            resolvers: {
                AmountHumanReadable: scalarResolver.AmountHumanReadable!,
                Query: {
                    sorGetSwapPaths: (_parent, args, _context, info) =>
                        proxySorRequest(protectedSorUrl, args, info, new AbortController()),
                },
            },
            ...apolloProtection({ SOR_INSTANCE: false }),
        });
        await protectedApiApollo.start();

        const apiApp = express();
        apiApp.use('/graphql', lowerCaseMiddleware);
        apiApp.use('/graphql', express.json(), expressMiddleware(protectedApiApollo));
        const protectedApiHttp = await new Promise<Server>((resolve) => {
            const listening = apiApp.listen(0, '127.0.0.1', () => resolve(listening));
        });
        const protectedApiUrl = `http://127.0.0.1:${(protectedApiHttp.address() as AddressInfo).port}/graphql`;

        const validQuoteArgs =
            'chain: SEPOLIA, tokenIn: "0x0000000000000000000000000000000000000001", tokenOut: "0x0000000000000000000000000000000000000002", swapType: EXACT_IN';

        try {
            // 1. 982-token shorthand query -> expands to 1,016 tokens (> MAX_TOKENS = 1,000) when variable declarations are added
            const query982 = `{ sorGetSwapPaths(${validQuoteArgs}, swapAmount: "1") { ${'returnAmount '.repeat(960)} } }`;
            expect(countGraphQLTokens(query982)).toBe(982);

            const res982 = await fetch(protectedApiUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ query: query982 }),
            });
            const body982 = (await res982.json()) as {
                data?: { sorGetSwapPaths: { returnAmount: string } };
                errors?: unknown[];
            };
            expect(res982.status).toBe(200);
            expect(body982.errors).toBeUndefined();
            expect(body982.data?.sorGetSwapPaths.returnAmount).toBe('1.5');
            expect(forwardedQueries).toHaveLength(1);
            const forwardedTokens982 = countGraphQLTokens(forwardedQueries[0].query);
            expect(forwardedTokens982).toBeGreaterThan(MAX_TOKENS);
            expect(forwardedTokens982).toBeLessThanOrEqual(maxTokensForServer({ SOR_INSTANCE: true }));

            // 2. Worst-case expansion with all 10 sorGetSwapPaths arguments right at MAX_TOKENS (999 tokens)
            const checksummedPool = '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14';
            const allArgsPrefix = `{ sorGetSwapPaths(${validQuoteArgs}, swapAmount: "1", queryBatchSwap: false, useProtocolVersion: 3, considerPoolsWithHooks: false, poolIds: ["${checksummedPool}"], callDataInput: null) { `;
            const baseCount = countGraphQLTokens(`${allArgsPrefix} } }`);
            const padCount = MAX_TOKENS - 1 - baseCount;
            const queryAllArgs = `${allArgsPrefix}${'returnAmount '.repeat(padCount)} } }`;
            expect(countGraphQLTokens(queryAllArgs)).toBe(MAX_TOKENS - 1);

            const resAllArgs = await fetch(protectedApiUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ query: queryAllArgs }),
            });
            const bodyAllArgs = (await resAllArgs.json()) as {
                data?: { sorGetSwapPaths: { returnAmount: string } };
                errors?: unknown[];
            };
            expect(resAllArgs.status).toBe(200);
            expect(bodyAllArgs.errors).toBeUndefined();
            expect(bodyAllArgs.data?.sorGetSwapPaths.returnAmount).toBe('1.5');
            expect(observedArgs?.poolIds).toEqual([checksummedPool.toLowerCase()]);

            const forwardedTokensAllArgs = countGraphQLTokens(forwardedQueries[1].query);
            const addedTokens = forwardedTokensAllArgs - countGraphQLTokens(queryAllArgs);
            expect(forwardedTokensAllArgs).toBeGreaterThan(MAX_TOKENS);
            expect(addedTokens).toBeLessThanOrEqual(SOR_PROXY_TOKEN_OVERHEAD);

            // 3. Public API still rejects queries exceeding MAX_TOKENS before forwarding to SOR
            const queryOverApi = `{ sorGetSwapPaths(${validQuoteArgs}, swapAmount: "1") { ${'returnAmount '.repeat(980)} } }`;
            expect(countGraphQLTokens(queryOverApi)).toBeGreaterThan(MAX_TOKENS);
            const resOverApi = await fetch(protectedApiUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ query: queryOverApi }),
            });
            const bodyOverApi = (await resOverApi.json()) as {
                errors?: { extensions?: { code?: string } }[];
            };
            expect(resOverApi.status).toBe(400);
            expect(bodyOverApi.errors?.[0]?.extensions?.code).toBe('GRAPHQL_PARSE_FAILED');
            expect(forwardedQueries).toHaveLength(2);
        } finally {
            await protectedApiApollo.stop();
            await protectedSorApollo.stop();
            await new Promise((resolve) => protectedApiHttp.close(resolve));
            await new Promise((resolve) => protectedSorHttp.close(resolve));
        }
    });

    it('does not cache a zero quote under apolloEdgePlugin when SOR search budget is exceeded', async () => {
        vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
        vi.spyOn(logger, 'error').mockImplementation(() => undefined);

        let calls = 0;
        vi.spyOn(sorService, 'getSorSwapPaths').mockImplementation(async () => {
            calls += 1;
            if (calls === 1) {
                throw new SorTraversalLimitError();
            }
            return QUOTE as unknown as GqlSorGetSwapPaths;
        });

        const server = new ApolloServer<ResolverContext>({
            typeDefs: schema,
            resolvers: sorResolvers,
            formatError: formatApolloError,
            plugins: [apolloEdgePlugin({ SOR_INSTANCE: false })!, apolloErrorLoggerPlugin],
        });
        await server.start();

        const query = `{ sorGetSwapPaths(${QUOTE_ARGS}, swapAmount: "1") { returnAmount } }`;

        try {
            const first = await server.executeOperation(
                { query },
                { contextValue: { req: {} as ResolverContext['req'] } },
            );
            if (first.body.kind !== 'single') throw new Error('Expected a single result');
            expect(first.body.singleResult.errors).toHaveLength(1);
            expect(first.body.singleResult.data).toBeNull();
            expect(first.http.headers.get('x-cache')).toBeUndefined();

            // Subsequent request executes fresh and gets the real quote rather than a cached zero quote
            const second = await server.executeOperation(
                { query },
                { contextValue: { req: {} as ResolverContext['req'] } },
            );
            if (second.body.kind !== 'single') throw new Error('Expected a single result');
            expect(second.body.singleResult.errors).toBeUndefined();
            expect(second.body.singleResult.data).toEqual({ sorGetSwapPaths: { returnAmount: '1.5' } });
            expect(second.http.headers.get('x-cache')).toBe('MISS');
            expect(calls).toBe(2);
        } finally {
            await server.stop();
        }
    });
});
