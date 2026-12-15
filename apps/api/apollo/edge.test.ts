import { EventEmitter } from 'node:events';
import { ApolloServer, HeaderMap } from '@apollo/server';
import { buildSchema, GraphQLEnumType } from 'graphql';
import { afterEach, describe, expect, it, vi } from 'vitest';
import config from '../../../config';
import { protocolService } from '../../../modules/protocol/protocol.service';
import { schema } from '../gql/generated-schema-ast';
import { ResolverContext } from '../gql/resolver-context';
import protocolResolvers from '../gql/resolvers/protocol.resolvers';
import {
    apolloEdgePlugin,
    CACHE_RULES,
    clientIp,
    coarseOverflowKey,
    createApolloEdgePlugin,
    EdgePluginOptions,
    RATE_LIMIT_WINDOW_MS,
} from './edge';

const QUOTE_ARGS = 'chain: SEPOLIA, tokenIn: "0x1", tokenOut: "0x2", swapType: EXACT_IN, swapAmount: "1"';

describe('apolloEdgePlugin', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('gives every query in the schema exactly one cache rule', () => {
        const queries = Object.keys(buildSchema(schema).getQueryType()!.getFields()).sort();
        const cached = CACHE_RULES.flatMap((rule) => rule.queries);

        expect([...cached].sort()).toEqual(queries);
    });

    it('only exposes configured chains in the GqlChain enum', () => {
        const gqlChainEnum = buildSchema(schema).getType('GqlChain') as GraphQLEnumType;
        const enumValues = gqlChainEnum
            .getValues()
            .map((v) => v.name)
            .sort();
        const configuredChains = Object.keys(config).sort();

        expect(enumValues).toEqual(configuredChains);
    });

    it('is off on the SOR instance', () => {
        expect(apolloEdgePlugin({ SOR_INSTANCE: true })).toBeUndefined();
    });

    async function createTestServer(
        resolvers: Record<string, Record<string, (...args: unknown[]) => unknown>>,
        options: EdgePluginOptions = {},
    ) {
        const server = new ApolloServer<ResolverContext>({
            typeDefs: schema,
            resolvers,
            plugins: [apolloEdgePlugin({ SOR_INSTANCE: false }, options)!],
        });
        await server.start();

        const run = async (
            query: string,
            {
                operationName,
                variables,
                headers = [],
            }: {
                operationName?: string;
                variables?: Record<string, unknown>;
                headers?: [string, string][];
            } = {},
        ) => {
            const response = await server.executeOperation(
                {
                    query,
                    operationName,
                    variables,
                    http: { method: 'POST', headers: new HeaderMap(headers), search: '', body: {} },
                },
                { contextValue: { req: {} as ResolverContext['req'] } },
            );
            if (response.body.kind !== 'single') throw new Error('Expected a single result');
            return {
                status: response.http.status,
                headers: response.http.headers,
                ...response.body.singleResult,
            };
        };

        return { server, run };
    }

    it('caches fresh responses, serves stale-while-revalidate and refreshes in the background', async () => {
        let currentTime = 1_000_000;
        let count = 0;
        const poolGetPoolsCount = vi.fn(() => ++count);
        const { server, run } = await createTestServer({ Query: { poolGetPoolsCount } }, { now: () => currentTime });

        // Initial request: cache miss (poolGetPoolsCount: maxAge=10s, swr=20s)
        const first = await run('{ poolGetPoolsCount }');
        expect(first.data).toEqual({ poolGetPoolsCount: 1 });
        expect(first.headers.get('x-cache')).toBe('MISS');
        expect(first.headers.get('cache-control')).toBe('public, max-age=10, stale-while-revalidate=20');
        expect(poolGetPoolsCount).toHaveBeenCalledTimes(1);

        // Within maxAge (t + 5s): fresh cache hit without calling the resolver
        currentTime += 5_000;
        const second = await run('{ poolGetPoolsCount }');
        expect(second.data).toEqual({ poolGetPoolsCount: 1 });
        expect(second.headers.get('x-cache')).toBe('HIT');
        expect(poolGetPoolsCount).toHaveBeenCalledTimes(1);

        // Inside SWR window (t + 15s): returns stale value immediately and refreshes in background
        currentTime += 10_000;
        const stale = await run('{ poolGetPoolsCount }');
        expect(stale.data).toEqual({ poolGetPoolsCount: 1 });
        expect(stale.headers.get('x-cache')).toBe('STALE');
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(poolGetPoolsCount).toHaveBeenCalledTimes(2);

        // Subsequent request after background refresh gets fresh value
        currentTime += 1_000;
        const refreshed = await run('{ poolGetPoolsCount }');
        expect(refreshed.data).toEqual({ poolGetPoolsCount: 2 });
        expect(refreshed.headers.get('x-cache')).toBe('HIT');

        // Past maxAge + swr (t + 35s): cache entry expires
        currentTime += 35_000;
        const expired = await run('{ poolGetPoolsCount }');
        expect(expired.data).toEqual({ poolGetPoolsCount: 3 });
        expect(expired.headers.get('x-cache')).toBe('MISS');
        expect(poolGetPoolsCount).toHaveBeenCalledTimes(3);

        await server.stop();
    });

    it('uses the shortest rule when a query combines fields from multiple rules, and skips errors', async () => {
        let shouldFail = false;
        const { server, run } = await createTestServer({
            Query: {
                tokenGetTokens: () => [],
                poolGetPoolsCount: () => {
                    if (shouldFail) throw new Error('db down');
                    return 5;
                },
            },
        });

        // tokenGetTokens (60s/300s) + poolGetPoolsCount (10s/20s) -> 10s/20s
        const combined = await run('{ tokenGetTokens(chains: [SEPOLIA]) { address } poolGetPoolsCount }');
        expect(combined.headers.get('cache-control')).toBe('public, max-age=10, stale-while-revalidate=20');

        shouldFail = true;
        const failed = await run('{ poolGetPoolsCount }');
        expect(failed.errors).toBeDefined();
        expect(failed.headers.get('x-cache')).toBeUndefined();

        await server.stop();
    });

    it('enforces per-IP rate limits and counts aliased sorGetSwapPaths fields individually', async () => {
        let currentTime = 1_000_000;
        const { server, run } = await createTestServer(
            {
                Query: {
                    poolGetPoolsCount: () => 1,
                    sorGetSwapPaths: () => ({ returnAmount: '1' }),
                },
            },
            {
                now: () => currentTime,
                requestsPerIpBudget: 5,
                swapQuotesPerIpBudget: 3,
                clientIpHeader: 'do-connecting-ip',
            },
        );

        const ipA: [string, string][] = [['do-connecting-ip', '203.0.113.1']];
        const ipB: [string, string][] = [['do-connecting-ip', '203.0.113.2']];

        // A single query with 3 aliased sorGetSwapPaths fields consumes all 3 units of the swap quote budget
        const aliasedQuotes = await run(
            `{
                a: sorGetSwapPaths(${QUOTE_ARGS}) { returnAmount }
                b: sorGetSwapPaths(${QUOTE_ARGS}) { returnAmount }
                c: sorGetSwapPaths(${QUOTE_ARGS}) { returnAmount }
            }`,
            { headers: ipA },
        );
        expect(aliasedQuotes.errors).toBeUndefined();

        // A 4th swap quote from the same IP is rejected with 429
        const blockedQuote = await run(`{ sorGetSwapPaths(${QUOTE_ARGS}) { returnAmount } }`, { headers: ipA });
        expect(blockedQuote.status).toBe(429);
        expect(blockedQuote.errors?.[0]?.extensions?.code).toBe('TOO_MANY_REQUESTS');
        expect(blockedQuote.headers.get('retry-after')).toBe('60');

        // Another IP is unaffected
        const otherIpQuote = await run(`{ sorGetSwapPaths(${QUOTE_ARGS}) { returnAmount } }`, { headers: ipB });
        expect(otherIpQuote.errors).toBeUndefined();

        // General queries from ipA still work until the general request budget (5) is exhausted
        for (let i = 0; i < 4; i++) {
            const ok = await run('{ poolGetPoolsCount }', { headers: ipA });
            expect(ok.errors).toBeUndefined();
        }
        const blockedGeneral = await run('{ poolGetPoolsCount }', { headers: ipA });
        expect(blockedGeneral.status).toBe(429);
        expect(blockedGeneral.errors?.[0]?.extensions?.code).toBe('TOO_MANY_REQUESTS');

        // After the 1-minute window resets, requests succeed again
        currentTime += RATE_LIMIT_WINDOW_MS + 1;
        const afterReset = await run(`{ sorGetSwapPaths(${QUOTE_ARGS}) { returnAmount } }`, { headers: ipA });
        expect(afterReset.errors).toBeUndefined();

        await server.stop();
    });

    it('deduplicates concurrent cold misses and shares failures without a retry burst', async () => {
        let resolveQuery!: (val: number) => void;
        let callCount = 0;
        const poolGetPoolsCount = vi.fn(() => {
            callCount += 1;
            if (callCount === 1) {
                return new Promise<number>((resolve) => {
                    resolveQuery = resolve;
                });
            }
            return callCount;
        });

        const { server, run } = await createTestServer({ Query: { poolGetPoolsCount } });

        const pending = Array.from({ length: 20 }, () => run('{ poolGetPoolsCount }'));
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(poolGetPoolsCount).toHaveBeenCalledTimes(1);

        resolveQuery(42);
        const results = await Promise.all(pending);
        expect(poolGetPoolsCount).toHaveBeenCalledTimes(1);
        expect(results.every((r) => r.data?.poolGetPoolsCount === 42)).toBe(true);
        expect(results.filter((r) => r.headers.get('x-cache') === 'MISS')).toHaveLength(1);
        expect(results.filter((r) => r.headers.get('x-cache') === 'HIT')).toHaveLength(19);
        await server.stop();

        // Five concurrent waiters on a failing leader share the failure with zero retries; next call retries once
        let rejectLeader!: (err: Error) => void;
        let failCalls = 0;
        const failingResolver = vi.fn(() => {
            failCalls += 1;
            if (failCalls === 1) {
                return new Promise<number>((_resolve, reject) => {
                    rejectLeader = reject;
                });
            }
            return 99;
        });
        const failServer = await createTestServer({ Query: { poolGetPoolsCount: failingResolver } });
        const failedBatch = Array.from({ length: 6 }, () => failServer.run('{ poolGetPoolsCount }'));
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(failingResolver).toHaveBeenCalledTimes(1);

        rejectLeader(new Error('boom'));
        const failedResults = await Promise.all(failedBatch);
        expect(failingResolver).toHaveBeenCalledTimes(1);
        expect(failedResults.every((res) => (res.errors?.length ?? 0) > 0)).toBe(true);

        // Errors are not cached, so a subsequent request executes normally and succeeds
        const recovered = await failServer.run('{ poolGetPoolsCount }');
        expect(recovered.errors).toBeUndefined();
        expect(recovered.data).toEqual({ poolGetPoolsCount: 99 });
        expect(failingResolver).toHaveBeenCalledTimes(2);
        await failServer.server.stop();
    });

    it('exposes a strictly read-only schema with no Mutation root type', () => {
        expect(buildSchema(schema).getMutationType()).toBeUndefined();
    });

    it('does not cache empty protocol metrics responses or overwrite cached metrics during SWR', async () => {
        let currentTime = 1_000_000;
        const makeMetrics = (poolCount: string, totalLiquidity: string) => ({
            chainId: '11155111',
            poolCount,
            totalLiquidity,
            totalSwapVolume: '0',
            totalSwapFee: '0',
            swapFee24h: '0',
            swapVolume24h: '0',
            yieldCapture24h: '0',
            surplus24h: '0',
            numLiquidityProviders: '0',
        });

        const getMetricsSpy = vi
            .spyOn(protocolService, 'getMetrics')
            .mockResolvedValueOnce(makeMetrics('0', '0'))
            .mockResolvedValueOnce(makeMetrics('2', '1234'))
            .mockResolvedValueOnce(makeMetrics('0', '0'));

        const { server, run } = await createTestServer(
            { Query: protocolResolvers.Query as Record<string, (...args: unknown[]) => unknown> },
            { now: () => currentTime },
        );

        // Even when the client omits poolCount from the selection set, an empty metrics response is not cached.
        const empty = await run('{ protocolMetricsChain(chain: SEPOLIA) { totalLiquidity } }');
        expect(empty.errors).toBeUndefined();
        expect(empty.data).toEqual({ protocolMetricsChain: { totalLiquidity: '0' } });
        expect(empty.headers.get('x-cache')).toBeUndefined();
        expect(empty.headers.get('cache-control')).toBe('no-store');

        // Once pools exist, the immediate next request reads fresh data and caches it.
        const populated = await run('{ protocolMetricsChain(chain: SEPOLIA) { totalLiquidity } }');
        expect(populated.data).toEqual({ protocolMetricsChain: { totalLiquidity: '1234' } });
        expect(populated.headers.get('x-cache')).toBe('MISS');
        expect(getMetricsSpy).toHaveBeenCalledTimes(2);

        // Inside the SWR window (t + 70s), a background refresh returning empty metrics must not overwrite the cache.
        currentTime += 70_000;
        const stale = await run('{ protocolMetricsChain(chain: SEPOLIA) { totalLiquidity } }');
        expect(stale.data).toEqual({ protocolMetricsChain: { totalLiquidity: '1234' } });
        expect(stale.headers.get('x-cache')).toBe('STALE');
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(getMetricsSpy).toHaveBeenCalledTimes(3);

        const stillPopulated = await run('{ protocolMetricsChain(chain: SEPOLIA) { totalLiquidity } }');
        expect(stillPopulated.data).toEqual({ protocolMetricsChain: { totalLiquidity: '1234' } });

        await server.stop();
    });

    it('evicts oldest entries when maxCacheBytes is exceeded and keeps keys fixed-length', async () => {
        const edge = createApolloEdgePlugin({ SOR_INSTANCE: false }, { maxCacheEntries: 100, maxCacheBytes: 150 })!;
        let aCalls = 0;
        let bCalls = 0;
        const server = new ApolloServer<ResolverContext>({
            typeDefs: schema,
            resolvers: {
                Query: {
                    poolGetPoolsCount: () => ++aCalls,
                    protocolMetricsAggregated: () => ({
                        totalLiquidity: String(++bCalls).padStart(16, '0'),
                        totalSwapVolume: '0',
                        totalSwapFee: '0',
                        poolCount: '1',
                    }),
                    tokenGetTokens: () => [],
                },
            },
            plugins: [edge.plugin],
        });
        await server.start();

        const run = async (query: string, variables?: Record<string, unknown>) => {
            const response = await server.executeOperation(
                { query, variables, http: { method: 'POST', headers: new HeaderMap(), search: '', body: {} } },
                { contextValue: { req: {} as ResolverContext['req'] } },
            );
            if (response.body.kind !== 'single') throw new Error('Expected single result');
            return { headers: response.http.headers, ...response.body.singleResult };
        };

        // SHA-256 key (64B) + {"poolGetPoolsCount":1} (23B) = 87B
        await run('{ poolGetPoolsCount }');
        expect(edge.getStats().responseCacheEntries).toBe(1);
        expect(edge.getStats().responseCacheBytes).toBe(87);
        expect(edge.getStats().rateLimitBuckets).toBe(1);
        expect(edge.getStats().inFlightRequests).toBe(0);

        // Large variables still hash to a fixed 64B key
        const bigFilterRes = await run(
            'query Q($where: GqlTokenFilter) { tokenGetTokens(chains: [SEPOLIA], where: $where) { address } }',
            {
                where: { tokensIn: Array.from({ length: 40 }, (_, i) => `0x${String(i).padStart(40, '0')}`) },
            },
        );
        expect(bigFilterRes.errors).toBeUndefined();
        expect(edge.getStats().responseCacheBytes).toBeLessThanOrEqual(150);

        // Second large response (64B + 67B = 131B) evicts earlier entries to stay within 150B
        const bigRes = await run('{ protocolMetricsAggregated(chains: [SEPOLIA]) { totalLiquidity } }');
        expect(bigRes.errors).toBeUndefined();
        expect(bigRes.headers.get('x-cache')).toBe('MISS');
        expect(edge.getStats().responseCacheEntries).toBe(1);
        expect(edge.getStats().responseCacheBytes).toBe(131);

        const evictedCheck = await run('{ poolGetPoolsCount }');
        expect(evictedCheck.headers.get('x-cache')).toBe('MISS');
        expect(aCalls).toBe(2);

        await server.stop();
    });

    it('only trusts the configured client IP header and validates IP syntax', () => {
        const reqWithSocket = {
            req: { socket: { remoteAddress: '::ffff:198.51.100.10' } } as ResolverContext['req'],
        };

        // Untrusted cf-connecting-ip and x-forwarded-for are ignored even when configured for do-connecting-ip
        expect(
            clientIp(
                new HeaderMap([
                    ['cf-connecting-ip', '203.0.113.9'],
                    ['x-forwarded-for', '203.0.113.8'],
                ]),
                reqWithSocket,
                'do-connecting-ip',
            ),
        ).toBe('198.51.100.10');

        // When no header is configured, even do-connecting-ip is ignored
        expect(clientIp(new HeaderMap([['do-connecting-ip', '203.0.113.1']]), reqWithSocket, undefined)).toBe(
            '198.51.100.10',
        );

        // Configured header wins when valid; IPv6 addresses collapse to their canonical /64 prefix
        expect(clientIp(new HeaderMap([['do-connecting-ip', '2001:DB8::1']]), reqWithSocket, 'do-connecting-ip')).toBe(
            '2001:db8:0:0::/64',
        );
        expect(
            clientIp(
                new HeaderMap([['do-connecting-ip', '2001:0db8:0000:0000:abcd:ef01:2345:6789']]),
                reqWithSocket,
                'do-connecting-ip',
            ),
        ).toBe('2001:db8:0:0::/64');
        expect(
            clientIp(new HeaderMap([['do-connecting-ip', '2001:db8:0:1::1']]), reqWithSocket, 'do-connecting-ip'),
        ).toBe('2001:db8:0:1::/64');

        // Hex-form IPv4-mapped IPv6 addresses also normalize to IPv4 rather than collapsing to 0:0:0:0::/64
        expect(
            clientIp(new HeaderMap([['do-connecting-ip', '::ffff:c633:640a']]), reqWithSocket, 'do-connecting-ip'),
        ).toBe('198.51.100.10');

        // Malformed / oversized values fall back to socket remoteAddress
        expect(
            clientIp(new HeaderMap([['do-connecting-ip', '1.2.3.4, 5.6.7.8']]), reqWithSocket, 'do-connecting-ip'),
        ).toBe('198.51.100.10');
        expect(clientIp(new HeaderMap([['do-connecting-ip', 'a'.repeat(500)]]), undefined, 'do-connecting-ip')).toBe(
            'unknown',
        );

        // Coarse overflow keys collapse IPv6 /64 -> /48 and IPv4 -> /24
        expect(coarseOverflowKey('2001:db8:abcd:12::/64')).toBe('2001:db8:abcd::/48');
        expect(coarseOverflowKey('2001:db8:abcd:ff::/64')).toBe('2001:db8:abcd::/48');
        expect(coarseOverflowKey('2001:db8:abce:0::/64')).toBe('2001:db8:abce::/48');
        expect(coarseOverflowKey('198.51.100.10')).toBe('198.51.100.0/24');
        expect(coarseOverflowKey('unknown')).toBe('unknown');
    });

    it('preserves active exhausted budgets at capacity, isolates overflow by /48 and /24, and prunes expired entries', async () => {
        let currentTime = 1_000_000;
        const edge = createApolloEdgePlugin(
            { SOR_INSTANCE: false, CLIENT_IP_HEADER: 'do-connecting-ip' },
            {
                now: () => currentTime,
                maxRateBuckets: 3,
                maxOverflowBuckets: 2,
                requestsPerIpBudget: 2,
                swapQuotesPerIpBudget: 1,
            },
        )!;
        const server = new ApolloServer<ResolverContext>({
            typeDefs: schema,
            resolvers: {
                Query: {
                    poolGetPoolsCount: () => 1,
                    sorGetSwapPaths: () => ({ returnAmount: '1' }),
                },
            },
            plugins: [edge.plugin],
        });
        await server.start();

        const runFrom = async (ip: string, query: string) => {
            const response = await server.executeOperation(
                {
                    query,
                    http: {
                        method: 'POST',
                        headers: new HeaderMap([['do-connecting-ip', ip]]),
                        search: '',
                        body: {},
                    },
                },
                { contextValue: { req: {} as ResolverContext['req'] } },
            );
            if (response.body.kind !== 'single') throw new Error('Expected single result');
            return { status: response.http.status, ...response.body.singleResult };
        };

        // Exhaust IP #1's request and quote budgets
        expect(
            (await runFrom('203.0.113.1', `{ sorGetSwapPaths(${QUOTE_ARGS}) { returnAmount } }`)).errors,
        ).toBeUndefined();
        expect((await runFrom('203.0.113.1', '{ poolGetPoolsCount }')).errors).toBeUndefined();
        expect((await runFrom('203.0.113.1', '{ poolGetPoolsCount }')).status).toBe(429);

        // Fill the remaining primary capacity (maxRateBuckets = 3)
        expect((await runFrom('203.0.113.2', '{ poolGetPoolsCount }')).errors).toBeUndefined();
        expect((await runFrom('203.0.113.3', '{ poolGetPoolsCount }')).errors).toBeUndefined();
        expect(edge.getStats().rateLimitBuckets).toBe(3);

        // Distinct /64s within the same /48 share one /48 overflow bucket
        expect((await runFrom('2001:db8:aaaa:1::1', '{ poolGetPoolsCount }')).errors).toBeUndefined();
        expect((await runFrom('2001:db8:aaaa:2::1', '{ poolGetPoolsCount }')).errors).toBeUndefined();
        expect((await runFrom('2001:db8:aaaa:3::1', '{ poolGetPoolsCount }')).status).toBe(429);
        expect(edge.getStats().rateLimitBuckets).toBe(4);

        // A separate /24 gets its own overflow bucket independent of the /48 bucket
        expect((await runFrom('198.51.100.10', '{ poolGetPoolsCount }')).errors).toBeUndefined();
        expect((await runFrom('198.51.100.11', '{ poolGetPoolsCount }')).errors).toBeUndefined();
        expect((await runFrom('198.51.100.12', '{ poolGetPoolsCount }')).status).toBe(429);
        expect(edge.getStats().rateLimitBuckets).toBe(5);

        // Once both primary (3) and coarse overflow (2) are full, unseen prefixes share the global fallback bucket
        expect((await runFrom('192.0.2.1', '{ poolGetPoolsCount }')).errors).toBeUndefined();
        expect((await runFrom('198.18.0.1', '{ poolGetPoolsCount }')).errors).toBeUndefined();
        expect((await runFrom('198.18.1.1', '{ poolGetPoolsCount }')).status).toBe(429);
        expect(edge.getStats().rateLimitBuckets).toBe(5);

        // IP #1's exhausted primary budget must still be enforced under full capacity pressure
        expect((await runFrom('203.0.113.1', '{ poolGetPoolsCount }')).status).toBe(429);
        expect((await runFrom('203.0.113.1', `{ sorGetSwapPaths(${QUOTE_ARGS}) { returnAmount } }`)).status).toBe(429);

        // Extend IP #2's window via a later swap quote so its expiresAt moves to the tail
        currentTime += 30_000;
        expect(
            (await runFrom('203.0.113.2', `{ sorGetSwapPaths(${QUOTE_ARGS}) { returnAmount } }`)).errors,
        ).toBeUndefined();
        expect(edge.getStats().rateLimitBuckets).toBe(5);

        // Advance past the initial 60s window: #1, #3, and all overflow buckets expire and prune; #2 stays active
        currentTime += 31_000;
        expect((await runFrom('203.0.113.1', '{ poolGetPoolsCount }')).errors).toBeUndefined();
        expect(edge.getStats().rateLimitBuckets).toBe(2);

        // Addresses within the same IPv6 /64 share one rate-limit bucket
        currentTime += RATE_LIMIT_WINDOW_MS + 1;
        expect((await runFrom('2001:db8:abcd:12::1', '{ poolGetPoolsCount }')).errors).toBeUndefined();
        expect((await runFrom('2001:db8:abcd:12::2', '{ poolGetPoolsCount }')).errors).toBeUndefined();
        expect((await runFrom('2001:db8:abcd:12::3', '{ poolGetPoolsCount }')).status).toBe(429);
        expect(edge.getStats().rateLimitBuckets).toBe(1);

        // A distinct IPv6 /64 prefix gets its own bucket
        expect((await runFrom('2001:db8:abcd:13::1', '{ poolGetPoolsCount }')).errors).toBeUndefined();
        expect(edge.getStats().rateLimitBuckets).toBe(2);

        await server.stop();
    });

    it('treats a disconnected in-flight leader as aborted so waiting clients retry and deduplicate cleanly', async () => {
        const edge = createApolloEdgePlugin({ SOR_INSTANCE: false })!;
        let callCount = 0;
        let resolveFirstEntered!: () => void;
        const firstEntered = new Promise<void>((resolve) => {
            resolveFirstEntered = resolve;
        });

        const sorGetSwapPaths = vi.fn((_parent: unknown, _args: unknown, context: ResolverContext) => {
            callCount += 1;
            const currentCall = callCount;
            if (currentCall === 1) {
                return new Promise((_resolve, reject) => {
                    context.res?.once('close', () => {
                        if (!context.res?.writableFinished) {
                            reject(new Error('SOR Request aborted: The operation was cancelled.'));
                        }
                    });
                    resolveFirstEntered();
                });
            }
            return Promise.resolve({ returnAmount: '1.5' });
        });

        const server = new ApolloServer<ResolverContext>({
            typeDefs: schema,
            resolvers: { Query: { sorGetSwapPaths } },
            plugins: [edge.plugin],
        });
        await server.start();

        const makeMockRes = (overrides: { writableFinished?: boolean; closed?: boolean; destroyed?: boolean } = {}) =>
            Object.assign(new EventEmitter(), {
                writableFinished: false,
                closed: false,
                destroyed: false,
                ...overrides,
            }) as unknown as ResolverContext['res'] & EventEmitter;

        const runWithRes = async (res: ResolverContext['res']) => {
            const response = await server.executeOperation(
                {
                    query: `{ sorGetSwapPaths(${QUOTE_ARGS}) { returnAmount } }`,
                    http: { method: 'POST', headers: new HeaderMap(), search: '', body: {} },
                },
                { contextValue: { req: {} as ResolverContext['req'], res } },
            );
            if (response.body.kind !== 'single') throw new Error('Expected single result');
            return { headers: response.http.headers, ...response.body.singleResult };
        };

        const res1 = makeMockRes();
        const res2 = makeMockRes();
        const res3 = makeMockRes();

        // Client 1 becomes leader; Clients 2 and 3 wait on the same in-flight promise
        const req1 = runWithRes(res1);
        await firstEntered;
        const req2 = runWithRes(res2);
        const req3 = runWithRes(res3);
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(sorGetSwapPaths).toHaveBeenCalledTimes(1);

        // Client 1 disconnects prematurely -> edge settles leader as aborted so Client 2 retries and Client 3 joins it
        res1.emit('close');

        const [out1, out2, out3] = await Promise.all([req1, req2, req3]);
        expect(out1.errors?.[0]?.message).toBe('SOR Request aborted: The operation was cancelled.');
        expect(out2.errors).toBeUndefined();
        expect(out2.data).toEqual({ sorGetSwapPaths: { returnAmount: '1.5' } });
        expect(out3.errors).toBeUndefined();
        expect(out3.data).toEqual({ sorGetSwapPaths: { returnAmount: '1.5' } });
        // Clients 2 & 3 deduplicated on the retry: only 1 retry ran (2 total calls)
        expect(sorGetSwapPaths).toHaveBeenCalledTimes(2);
        expect([out2.headers.get('x-cache'), out3.headers.get('x-cache')].sort()).toEqual(['HIT', 'MISS']);
        expect(res1.listenerCount('close')).toBe(0);
        expect(res2.listenerCount('close')).toBe(0);
        expect(edge.getStats().inFlightRequests).toBe(0);

        await server.stop();
    });

    it('skips cache writes when a disconnected leader finishes successfully after releasing its in-flight entry', async () => {
        const edge = createApolloEdgePlugin({ SOR_INSTANCE: false })!;
        let quoteCalls = 0;
        let resolveOldPoolCount!: (count: number) => void;
        let resolveFirstStarted!: () => void;
        const firstStarted = new Promise<void>((resolve) => {
            resolveFirstStarted = resolve;
        });

        const server = new ApolloServer<ResolverContext>({
            typeDefs: schema,
            resolvers: {
                Query: {
                    sorGetSwapPaths: () => {
                        quoteCalls += 1;
                        return { returnAmount: quoteCalls === 1 ? '11' : '22' };
                    },
                    poolGetPoolsCount: () => {
                        if (quoteCalls === 1) {
                            resolveFirstStarted();
                            return new Promise<number>((resolve) => {
                                resolveOldPoolCount = resolve;
                            });
                        }
                        return 2;
                    },
                },
            },
            plugins: [edge.plugin],
        });
        await server.start();

        const query = `{ sorGetSwapPaths(${QUOTE_ARGS}) { returnAmount } poolGetPoolsCount }`;
        const makeMockRes = () =>
            Object.assign(new EventEmitter(), {
                writableFinished: false,
                closed: false,
                destroyed: false,
            }) as unknown as ResolverContext['res'] & EventEmitter;

        const runWithRes = async (res: ResolverContext['res']) => {
            const response = await server.executeOperation(
                { query, http: { method: 'POST', headers: new HeaderMap(), search: '', body: {} } },
                { contextValue: { req: {} as ResolverContext['req'], res } },
            );
            if (response.body.kind !== 'single') throw new Error('Expected single result');
            return { headers: response.http.headers, ...response.body.singleResult };
        };

        const res1 = makeMockRes();
        const res2 = makeMockRes();

        // Client 1 starts (quote 11 already resolved, poolGetPoolsCount still pending); Client 2 waits
        const req1 = runWithRes(res1);
        await firstStarted;
        const req2 = runWithRes(res2);
        await new Promise((resolve) => setTimeout(resolve, 10));

        // Client 1 disconnects -> releases in-flight entry; Client 2 retries and caches quote 22
        res1.emit('close');
        const out2 = await req2;
        expect(out2.errors).toBeUndefined();
        expect(out2.data).toEqual({ sorGetSwapPaths: { returnAmount: '22' }, poolGetPoolsCount: 2 });
        expect(out2.headers.get('x-cache')).toBe('MISS');

        // Old disconnected leader finishes successfully with stale quote 11; must NOT overwrite cache
        resolveOldPoolCount(1);
        const out1 = await req1;
        expect(out1.data).toEqual({ sorGetSwapPaths: { returnAmount: '11' }, poolGetPoolsCount: 1 });
        expect(out1.headers.get('x-cache')).toBeUndefined();

        // Next client must receive the retry's fresher quote 22 as a cache HIT
        const out3 = await runWithRes(makeMockRes());
        expect(out3.errors).toBeUndefined();
        expect(out3.data).toEqual({ sorGetSwapPaths: { returnAmount: '22' }, poolGetPoolsCount: 2 });
        expect(out3.headers.get('x-cache')).toBe('HIT');
        expect(quoteCalls).toBe(2);

        await server.stop();
    });

    it('returns GraphQL operation resolution errors instead of 500 when operation is undefined and still rate-limits', async () => {
        const { server, run } = await createTestServer(
            { Query: { poolGetPoolsCount: () => 1 } },
            { requestsPerIpBudget: 2, clientIpHeader: 'do-connecting-ip' },
        );

        const ipHeaders: [string, string][] = [['do-connecting-ip', '203.0.113.50']];

        const unknownOp = await run('query A { poolGetPoolsCount }', {
            operationName: 'R',
            headers: ipHeaders,
        });
        expect(unknownOp.status).not.toBe(500);
        expect(unknownOp.errors?.[0]?.extensions?.code).not.toBe('INTERNAL_SERVER_ERROR');
        expect(unknownOp.errors?.[0]?.message).toContain('Unknown operation named "R"');

        const missingOp = await run('query A { poolGetPoolsCount } query B { poolGetPoolsCount }', {
            headers: ipHeaders,
        });
        expect(missingOp.status).not.toBe(500);
        expect(missingOp.errors?.[0]?.extensions?.code).not.toBe('INTERNAL_SERVER_ERROR');
        expect(missingOp.errors?.[0]?.message).toContain('Must provide operation name');

        const rateLimited = await run('query A { poolGetPoolsCount }', {
            operationName: 'R',
            headers: ipHeaders,
        });
        expect(rateLimited.status).toBe(429);
        expect(rateLimited.errors?.[0]?.extensions?.code).toBe('TOO_MANY_REQUESTS');

        await server.stop();
    });
});
