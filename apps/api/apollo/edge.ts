import { ApolloServerPlugin, HeaderMap } from '@apollo/server';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import {
    DocumentNode,
    execute,
    FormattedExecutionResult,
    FragmentDefinitionNode,
    Kind,
    OperationDefinitionNode,
    OperationTypeNode,
    SelectionNode,
} from 'graphql';
import { ResolverContext } from '../gql/resolver-context';
import { BoundedLruCache, estimateByteSize } from '../../../modules/common/bounded-cache';
import { stableStringify } from '../../../modules/common/stable-stringify';

export interface CacheRule {
    description: string;
    queries: readonly string[];
    maxAge: number;
    swr: number;
}

/**
 * Response cache TTLs (in seconds) for every Query field in the schema.
 * A query that selects fields from several rules is cached for the shortest of them.
 */
export const CACHE_RULES: readonly CacheRule[] = [
    {
        description: 'Swap quotes',
        queries: ['sorGetSwapPaths'],
        maxAge: 5,
        swr: 5,
    },
    {
        description: 'Pools, user balances and events. The worker syncs these every 20-60s.',
        queries: [
            'poolGetPool',
            'poolGetPools',
            'poolGetPoolsCount',
            'poolEvents',
            'aggregatorPools',
            'poolGetAggregatorPools',
        ],
        maxAge: 10,
        swr: 20,
    },
    {
        description: 'Prices',
        queries: ['tokenGetCurrentPrices', 'tokenGetTokenDynamicData', 'tokenGetTokensDynamicData'],
        maxAge: 30,
        swr: 60,
    },
    {
        description: 'Mostly static',
        queries: [
            'tokenGetTokens',
            'tokenGetRateProviders',
            'poolGetFeaturedPools',
            'poolGetSnapshots',
            'tokenGetHistoricalPrices',
            'tokenGetRelativePriceChartData',
            'protocolMetricsChain',
            'protocolMetricsAggregated',
        ],
        maxAge: 60,
        swr: 300,
    },
];

export const RATE_LIMIT_WINDOW_MS = 60_000;
export const REQUESTS_PER_IP_BUDGET = 600;
export const SWAP_QUOTES_PER_IP_BUDGET = 120;

const DEFAULT_MAX_CACHE_ENTRIES = 1_000;
export const DEFAULT_MAX_CACHE_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_RATE_BUCKETS = 100_000;
export const DEFAULT_MAX_OVERFLOW_BUCKETS = 2_000;

const RULE_BY_QUERY = new Map<string, { maxAge: number; swr: number }>(
    CACHE_RULES.flatMap((rule) => rule.queries.map((query) => [query, { maxAge: rule.maxAge, swr: rule.swr }])),
);

export function collectRootFields(document: DocumentNode, operation: OperationDefinitionNode | undefined): string[] {
    if (!operation?.selectionSet) {
        return [];
    }

    const fragments = new Map<string, FragmentDefinitionNode>();
    for (const definition of document.definitions) {
        if (definition.kind === Kind.FRAGMENT_DEFINITION) {
            fragments.set(definition.name.value, definition);
        }
    }

    const fields: string[] = [];
    const visitedFragments = new Set<string>();

    const visitSelections = (selections: readonly SelectionNode[]) => {
        for (const selection of selections) {
            if (selection.kind === Kind.FIELD) {
                fields.push(selection.name.value);
            } else if (selection.kind === Kind.INLINE_FRAGMENT) {
                visitSelections(selection.selectionSet.selections);
            } else if (selection.kind === Kind.FRAGMENT_SPREAD) {
                const name = selection.name.value;
                if (!visitedFragments.has(name)) {
                    visitedFragments.add(name);
                    const fragment = fragments.get(name);
                    if (fragment) {
                        visitSelections(fragment.selectionSet.selections);
                    }
                }
            }
        }
    };

    visitSelections(operation.selectionSet.selections);
    return fields;
}

export function cacheTtlForOperation(
    operation: OperationDefinitionNode,
    rootFields: readonly string[],
): { maxAge: number; swr: number } | undefined {
    if (operation.operation !== OperationTypeNode.QUERY) {
        return undefined;
    }

    const queryFields = rootFields.filter((name) => name !== '__typename');
    if (queryFields.length === 0) {
        return undefined;
    }

    let maxAge = Infinity;
    let swr = Infinity;
    for (const field of queryFields) {
        const rule = RULE_BY_QUERY.get(field);
        if (!rule) {
            return undefined;
        }
        maxAge = Math.min(maxAge, rule.maxAge);
        swr = Math.min(swr, rule.swr);
    }

    return { maxAge, swr };
}

function buildCacheKey(
    queryHash: string,
    operationName: string | null | undefined,
    variables: Record<string, unknown> | undefined,
): string {
    const raw = `${queryHash}:${operationName ?? ''}:${variables ? stableStringify(variables) : ''}`;
    return createHash('sha256').update(raw).digest('hex');
}

function expandIpv6(ip: string): number[] | undefined {
    const lower = ip.toLowerCase();
    const parts = lower.split('::');
    if (parts.length > 2) return undefined;

    const parseSide = (side: string): number[] | undefined => {
        if (!side) return [];
        const tokens = side.split(':');
        const groups: number[] = [];
        for (let i = 0; i < tokens.length; i++) {
            const token = tokens[i];
            if (token.includes('.')) {
                if (i !== tokens.length - 1 || isIP(token) !== 4) return undefined;
                const octets = token.split('.').map(Number);
                groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
            } else {
                const value = parseInt(token, 16);
                if (Number.isNaN(value) || value < 0 || value > 0xffff) return undefined;
                groups.push(value);
            }
        }
        return groups;
    };

    const left = parseSide(parts[0]);
    if (!left) return undefined;

    if (parts.length === 1) {
        return left.length === 8 ? left : undefined;
    }

    const right = parseSide(parts[1]);
    if (!right) return undefined;

    const missing = 8 - (left.length + right.length);
    if (missing < 1) return undefined;

    return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function parseIp(raw: string | undefined): string | undefined {
    const value = raw?.trim();
    if (!value) return undefined;

    const version = isIP(value);
    if (version === 4) {
        return value;
    }
    if (version !== 6) {
        return undefined;
    }

    const groups = expandIpv6(value);
    if (!groups) {
        return undefined;
    }

    // Normalize IPv4-mapped IPv6 addresses (dotted or hex form) back to IPv4.
    if (
        groups[0] === 0 &&
        groups[1] === 0 &&
        groups[2] === 0 &&
        groups[3] === 0 &&
        groups[4] === 0 &&
        groups[5] === 0xffff
    ) {
        return `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;
    }

    // Group IPv6 addresses by their /64 network prefix.
    return `${groups
        .slice(0, 4)
        .map((g) => g.toString(16))
        .join(':')}::/64`;
}

export function clientIp(
    headers: HeaderMap | undefined,
    contextValue: Partial<ResolverContext> | undefined,
    trustedHeader?: string,
): string {
    const headerName = trustedHeader?.trim().toLowerCase();
    if (headerName) {
        const trusted = parseIp(headers?.get(headerName));
        if (trusted) return trusted;
    }

    return parseIp(contextValue?.req?.socket?.remoteAddress) ?? 'unknown';
}

/** Coarser network prefix (IPv6 /48, IPv4 /24) used when the primary per-IP table is at capacity. */
export function coarseOverflowKey(clientKey: string): string {
    if (clientKey.endsWith('::/64')) {
        const groups = clientKey.slice(0, -5).split(':');
        if (groups.length === 4) {
            return `${groups.slice(0, 3).join(':')}::/48`;
        }
    }
    const lastDot = clientKey.lastIndexOf('.');
    if (lastDot !== -1 && isIP(clientKey) === 4) {
        return `${clientKey.slice(0, lastDot)}.0/24`;
    }
    return clientKey;
}

function isResponseDisconnected(res: ResolverContext['res']): boolean {
    return Boolean(res && (res.closed || res.destroyed) && !res.writableFinished);
}

interface CacheEntry {
    data: Record<string, unknown>;
    freshUntil: number;
    staleUntil: number;
    revalidating: boolean;
}

interface RateBucket {
    reqCount: number;
    reqResetAt: number;
    sorCount: number;
    sorResetAt: number;
    expiresAt: number;
}

type InFlightOutcome =
    | { kind: 'data'; data: Record<string, unknown>; cacheable: boolean }
    | { kind: 'error'; status: number | undefined; singleResult: FormattedExecutionResult }
    | { kind: 'aborted' };

export interface EdgePluginOptions {
    now?: () => number;
    maxCacheEntries?: number;
    maxCacheBytes?: number;
    maxRateBuckets?: number;
    maxOverflowBuckets?: number;
    requestsPerIpBudget?: number;
    swapQuotesPerIpBudget?: number;
    clientIpHeader?: string;
}

export interface EdgeCacheStats {
    responseCacheEntries: number;
    responseCacheBytes: number;
    rateLimitBuckets: number;
    inFlightRequests: number;
}

/**
 * In-process GraphQL response cache (maxAge + stale-while-revalidate, bounded by entries and bytes),
 * cold-miss single-flight deduplication, and per-IP rate limiter.
 * Disabled on the SOR instance, whose traffic is internal proxy calls from the API container.
 */
export function createApolloEdgePlugin(
    settings: { SOR_INSTANCE: boolean; CLIENT_IP_HEADER?: string },
    options: EdgePluginOptions = {},
): { plugin: ApolloServerPlugin<ResolverContext>; getStats: () => EdgeCacheStats } | undefined {
    if (settings.SOR_INSTANCE) {
        return undefined;
    }

    const now = options.now ?? Date.now;
    const maxCacheEntries = options.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES;
    const maxCacheBytes = options.maxCacheBytes ?? DEFAULT_MAX_CACHE_BYTES;
    const maxRateBuckets = Math.max(1, options.maxRateBuckets ?? DEFAULT_MAX_RATE_BUCKETS);
    const maxOverflowBuckets = Math.max(1, options.maxOverflowBuckets ?? DEFAULT_MAX_OVERFLOW_BUCKETS);
    const requestsBudget = options.requestsPerIpBudget ?? REQUESTS_PER_IP_BUDGET;
    const swapQuotesBudget = options.swapQuotesPerIpBudget ?? SWAP_QUOTES_PER_IP_BUDGET;
    const trustedIpHeader = options.clientIpHeader ?? settings.CLIENT_IP_HEADER;

    const cache = new BoundedLruCache<CacheEntry>({
        maxEntries: maxCacheEntries,
        maxBytes: maxCacheBytes,
        sizeOf: (entry) => estimateByteSize(entry.data),
        now,
    });
    const inFlight = new Map<string, Promise<InFlightOutcome>>();
    // Both maps stay ordered by ascending `expiresAt` so expiry pruning pops from the front in O(1) amortized time.
    // Live entries are retained until expiry:
    // 1. Primary `rateBuckets` tracks IPv4 / IPv6 /64 keys up to `maxRateBuckets`.
    // 2. When full, untracked keys fall back to `overflowBuckets` grouped by IPv4 /24 or IPv6 /48 up to
    //    `maxOverflowBuckets`.
    // 3. If both maps are full, remaining unseen prefixes share `globalOverflowBucket`.
    const rateBuckets = new Map<string, RateBucket>();
    const overflowBuckets = new Map<string, RateBucket>();
    let globalOverflowBucket: RateBucket | undefined;

    const setCacheEntry = (key: string, entry: CacheEntry) => {
        cache.setSync(key, entry);
    };

    const pruneMap = (map: Map<string, RateBucket>, currentTime: number) => {
        for (const [k, b] of map) {
            if (b.expiresAt > currentTime) {
                break;
            }
            map.delete(k);
        }
    };

    const upsertMap = (
        map: Map<string, RateBucket>,
        key: string,
        existing: RateBucket | undefined,
        updated: RateBucket,
    ) => {
        if (existing) {
            if (updated.expiresAt > existing.expiresAt) {
                map.delete(key);
                map.set(key, updated);
            } else {
                existing.reqCount = updated.reqCount;
                existing.reqResetAt = updated.reqResetAt;
                existing.sorCount = updated.sorCount;
                existing.sorResetAt = updated.sorResetAt;
                existing.expiresAt = updated.expiresAt;
            }
        } else {
            map.set(key, updated);
        }
    };

    const pruneExpiredBuckets = (currentTime: number) => {
        pruneMap(rateBuckets, currentTime);
        pruneMap(overflowBuckets, currentTime);
        if (globalOverflowBucket && globalOverflowBucket.expiresAt <= currentTime) {
            globalOverflowBucket = undefined;
        }
    };

    const checkRateLimit = (
        ip: string,
        swapQuoteCount: number,
        currentTime: number,
    ): { allowed: boolean; retryAfterSeconds: number } => {
        pruneExpiredBuckets(currentTime);

        const primaryExisting = rateBuckets.get(ip);
        let tier: 'primary' | 'overflow' | 'global' = 'primary';
        let targetKey = ip;
        let target: RateBucket | undefined = primaryExisting;

        if (primaryExisting === undefined && rateBuckets.size >= maxRateBuckets) {
            const coarseKey = coarseOverflowKey(ip);
            const overflowExisting = overflowBuckets.get(coarseKey);
            if (overflowExisting !== undefined || overflowBuckets.size < maxOverflowBuckets) {
                tier = 'overflow';
                targetKey = coarseKey;
                target = overflowExisting;
            } else {
                tier = 'global';
                target = globalOverflowBucket;
            }
        }

        const resolvedTarget = target;
        const reqActive = resolvedTarget !== undefined && resolvedTarget.reqResetAt > currentTime;
        const reqCount = reqActive ? resolvedTarget.reqCount : 0;
        const reqResetAt = reqActive ? resolvedTarget.reqResetAt : currentTime + RATE_LIMIT_WINDOW_MS;

        if (reqCount + 1 > requestsBudget) {
            return {
                allowed: false,
                retryAfterSeconds: Math.max(1, Math.ceil((reqResetAt - currentTime) / 1_000)),
            };
        }

        const sorActive = resolvedTarget !== undefined && resolvedTarget.sorResetAt > currentTime;
        let sorCount = sorActive ? resolvedTarget.sorCount : 0;
        let sorResetAt = sorActive ? resolvedTarget.sorResetAt : 0;

        if (swapQuoteCount > 0) {
            if (!sorActive) {
                sorResetAt = currentTime + RATE_LIMIT_WINDOW_MS;
            }
            if (sorCount + swapQuoteCount > swapQuotesBudget) {
                return {
                    allowed: false,
                    retryAfterSeconds: Math.max(1, Math.ceil((sorResetAt - currentTime) / 1_000)),
                };
            }
            sorCount += swapQuoteCount;
        }

        const nextExpiresAt = Math.max(reqResetAt, sorResetAt);
        const updated: RateBucket = {
            reqCount: reqCount + 1,
            reqResetAt,
            sorCount,
            sorResetAt,
            expiresAt: nextExpiresAt,
        };

        if (tier === 'primary') {
            upsertMap(rateBuckets, targetKey, primaryExisting, updated);
        } else if (tier === 'overflow') {
            upsertMap(overflowBuckets, targetKey, target, updated);
        } else {
            globalOverflowBucket = updated;
        }

        return { allowed: true, retryAfterSeconds: 0 };
    };

    const plugin: ApolloServerPlugin<ResolverContext> = {
        async requestDidStart() {
            let cacheCandidate: { key: string; maxAge: number; swr: number } | undefined;
            let inFlightLeader:
                | {
                      key: string;
                      promise: Promise<InFlightOutcome>;
                      resolve: (outcome: InFlightOutcome) => void;
                  }
                | undefined;
            let cleanupLeaderDisconnect: (() => void) | undefined;
            let leaderDisconnected = false;
            let servedFromPlugin = false;

            const settleLeader = (outcome: InFlightOutcome) => {
                if (cleanupLeaderDisconnect) {
                    cleanupLeaderDisconnect();
                    cleanupLeaderDisconnect = undefined;
                }
                if (!inFlightLeader) {
                    return;
                }
                const leader = inFlightLeader;
                inFlightLeader = undefined;
                if (inFlight.get(leader.key) === leader.promise) {
                    inFlight.delete(leader.key);
                }
                leader.resolve(outcome);
            };

            return {
                async responseForOperation(requestContext) {
                    const currentTime = now();
                    const operation = requestContext.operation;
                    const rootFields = collectRootFields(requestContext.document, operation);
                    const swapQuoteCount = rootFields.filter((name) => name === 'sorGetSwapPaths').length;
                    const ip = clientIp(
                        requestContext.request.http?.headers,
                        requestContext.contextValue,
                        trustedIpHeader,
                    );

                    const rateLimit = checkRateLimit(ip, swapQuoteCount, currentTime);
                    if (!rateLimit.allowed) {
                        servedFromPlugin = true;
                        return {
                            http: {
                                status: 429,
                                headers: new HeaderMap([['retry-after', String(rateLimit.retryAfterSeconds)]]),
                            },
                            body: {
                                kind: 'single',
                                singleResult: {
                                    errors: [
                                        {
                                            message: 'Too many requests',
                                            extensions: { code: 'TOO_MANY_REQUESTS' },
                                        },
                                    ],
                                },
                            },
                        };
                    }

                    if (!operation || !requestContext.queryHash) {
                        return null;
                    }

                    const ttl = cacheTtlForOperation(operation, rootFields);
                    if (!ttl) {
                        return null;
                    }

                    const key = buildCacheKey(
                        requestContext.queryHash,
                        requestContext.operationName,
                        requestContext.request.variables,
                    );
                    const cacheControl = `public, max-age=${ttl.maxAge}, stale-while-revalidate=${ttl.swr}`;

                    for (let attempt = 0; attempt < 2; attempt++) {
                        const checkTime = now();
                        const entry = cache.getSync(key);

                        if (entry && checkTime < entry.staleUntil) {
                            servedFromPlugin = true;
                            const isFresh = checkTime < entry.freshUntil;

                            if (!isFresh && !entry.revalidating) {
                                entry.revalidating = true;
                                const bgContext: ResolverContext = {
                                    ...requestContext.contextValue,
                                    res: undefined,
                                    skipResponseCache: false,
                                };
                                Promise.resolve()
                                    .then(() =>
                                        execute({
                                            schema: requestContext.schema,
                                            document: requestContext.document,
                                            operationName: requestContext.operationName,
                                            variableValues: requestContext.request.variables,
                                            contextValue: bgContext,
                                        }),
                                    )
                                    .then((result) => {
                                        if (result.data && !result.errors?.length && !bgContext.skipResponseCache) {
                                            const refreshedAt = now();
                                            setCacheEntry(key, {
                                                data: result.data,
                                                freshUntil: refreshedAt + ttl.maxAge * 1_000,
                                                staleUntil: refreshedAt + (ttl.maxAge + ttl.swr) * 1_000,
                                                revalidating: false,
                                            });
                                        } else {
                                            entry.revalidating = false;
                                        }
                                    })
                                    .catch(() => {
                                        entry.revalidating = false;
                                    });
                            }

                            return {
                                http: {
                                    status: undefined,
                                    headers: new HeaderMap([
                                        ['cache-control', cacheControl],
                                        ['x-cache', isFresh ? 'HIT' : 'STALE'],
                                    ]),
                                },
                                body: {
                                    kind: 'single',
                                    singleResult: { data: entry.data },
                                },
                            };
                        }

                        if (entry) {
                            cache.deleteSync(key);
                        }

                        const pending = inFlight.get(key);
                        if (pending) {
                            const outcome = await pending;
                            if (outcome.kind === 'data') {
                                servedFromPlugin = true;
                                return {
                                    http: {
                                        status: undefined,
                                        headers: outcome.cacheable
                                            ? new HeaderMap([
                                                  ['cache-control', cacheControl],
                                                  ['x-cache', 'HIT'],
                                              ])
                                            : new HeaderMap([['cache-control', 'no-store']]),
                                    },
                                    body: {
                                        kind: 'single',
                                        singleResult: { data: outcome.data },
                                    },
                                };
                            }
                            if (outcome.kind === 'error') {
                                servedFromPlugin = true;
                                return {
                                    http: {
                                        status: outcome.status,
                                        headers: new HeaderMap(),
                                    },
                                    body: {
                                        kind: 'single',
                                        singleResult: outcome.singleResult,
                                    },
                                };
                            }
                            continue;
                        }

                        const res = requestContext.contextValue?.res;
                        if (isResponseDisconnected(res)) {
                            return null;
                        }

                        let resolveLeader!: (outcome: InFlightOutcome) => void;
                        const leaderPromise = new Promise<InFlightOutcome>((resolve) => {
                            resolveLeader = resolve;
                        });
                        inFlight.set(key, leaderPromise);
                        inFlightLeader = { key, promise: leaderPromise, resolve: resolveLeader };
                        cacheCandidate = { key, ...ttl };

                        if (typeof res?.on === 'function') {
                            const onClose = () => {
                                if (!res.writableFinished) {
                                    leaderDisconnected = true;
                                    settleLeader({ kind: 'aborted' });
                                }
                            };
                            res.on('close', onClose);
                            cleanupLeaderDisconnect = () => {
                                res.off?.('close', onClose);
                            };
                        }

                        return null;
                    }

                    return null;
                },

                async willSendResponse(requestContext) {
                    let outcome: InFlightOutcome = { kind: 'aborted' };
                    try {
                        if (
                            servedFromPlugin ||
                            !cacheCandidate ||
                            !inFlightLeader ||
                            leaderDisconnected ||
                            isResponseDisconnected(requestContext.contextValue?.res)
                        ) {
                            return;
                        }
                        if (requestContext.response.body.kind !== 'single') {
                            return;
                        }

                        const { singleResult } = requestContext.response.body;
                        if (requestContext.errors?.length || singleResult.errors?.length || !singleResult.data) {
                            outcome = {
                                kind: 'error',
                                status: requestContext.response.http.status,
                                singleResult,
                            };
                            return;
                        }

                        const cacheable = !requestContext.contextValue?.skipResponseCache;
                        outcome = { kind: 'data', data: singleResult.data, cacheable };
                        if (!cacheable) {
                            return;
                        }
                        const currentTime = now();
                        setCacheEntry(cacheCandidate.key, {
                            data: singleResult.data,
                            freshUntil: currentTime + cacheCandidate.maxAge * 1_000,
                            staleUntil: currentTime + (cacheCandidate.maxAge + cacheCandidate.swr) * 1_000,
                            revalidating: false,
                        });
                        requestContext.response.http.headers.set(
                            'cache-control',
                            `public, max-age=${cacheCandidate.maxAge}, stale-while-revalidate=${cacheCandidate.swr}`,
                        );
                        requestContext.response.http.headers.set('x-cache', 'MISS');
                    } finally {
                        settleLeader(outcome);
                    }
                },
            };
        },
    };

    return {
        plugin,
        getStats: () => ({
            responseCacheEntries: cache.entries,
            responseCacheBytes: cache.bytes,
            rateLimitBuckets: rateBuckets.size + overflowBuckets.size,
            inFlightRequests: inFlight.size,
        }),
    };
}

export function apolloEdgePlugin(
    settings: { SOR_INSTANCE: boolean; CLIENT_IP_HEADER?: string },
    options: EdgePluginOptions = {},
): ApolloServerPlugin<ResolverContext> | undefined {
    return createApolloEdgePlugin(settings, options)?.plugin;
}
