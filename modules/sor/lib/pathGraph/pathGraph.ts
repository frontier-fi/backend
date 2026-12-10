import { SwapKind, Token, TokenAmount } from '@frontier-fi/maths';
import { PathSegment, PathGraphTraversalConfig } from './pathGraphTypes';
import { BasePool } from '../basePool';
import { PathLocal } from '../path';
import { Address, formatUnits } from 'viem';
import { checkSorAbort, SorTraversalLimitError } from '../../errors';

const DEFAULT_MAX_PATH_SEGMENTS_PER_TOKEN_PAIR = 4;
export const DEFAULT_MAX_DEPTH = 8;
export const DEFAULT_MAX_DEPTH_FALLBACK = 10;
export const DEFAULT_MAX_QUEUE = 50_000;

type PathCandidateProps = { ranks: number[]; boundNL: bigint };
type SortedNeighborEntry = { neighbor: string; poolIds: string[] };

export class PathGraph {
    private nodes: Set<string>;
    private edges: Map<string, Map<string, PathSegment[]>>;
    private reverseEdges: Map<string, Set<string>>;
    private sortedNeighbors: Map<string, SortedNeighborEntry[]>;
    private poolAddressMap: Map<string, BasePool>;
    private lastSearchTruncated: boolean;

    /**
     * A directed graph used to find optimal swap paths between tokens.
     *
     * Graph structure:
     * - Nodes: token addresses
     * - Edges: connections between tokens (tokenIn -> tokenOut via pool)
     *
     * Each edge stores pool data enabling swaps between two tokens.
     * Multiple edges can exist between the same token pair (different pools),
     * sorted by normalized liquidity to prioritize the most liquid routes.
     */
    constructor() {
        this.nodes = new Set();
        this.edges = new Map();
        this.reverseEdges = new Map();
        this.sortedNeighbors = new Map();
        this.poolAddressMap = new Map();
        this.lastSearchTruncated = false;
    }

    public get wasLastSearchTruncated(): boolean {
        return this.lastSearchTruncated;
    }

    /**
     * We build a directed graph for all pools.
     * Nodes are tokens and edges are triads: [tokenIn, tokenOut, pool].
     *
     * The current criterion for including a path segment into this graph is the
     * following:
     *
     * - For any token pair x -> y, we include only the most liquid ${maxPathSegmentsPerTokenPair}
     * pool that is able to support a swap size of at least ${minLimitThresholdUSD}
     */

    public buildGraph({
        pools,
        maxPathSegmentsPerTokenPair = DEFAULT_MAX_PATH_SEGMENTS_PER_TOKEN_PAIR,
        enableAddRemoveLiquidityPaths,
        swapKind,
        tokenPrices,
        minLimitThresholdUSD,
        signal,
        deadlineMs,
    }: {
        pools: BasePool[];
        maxPathSegmentsPerTokenPair?: number;
        enableAddRemoveLiquidityPaths: boolean;
        swapKind: SwapKind;
        tokenPrices: Map<string, number>;
        minLimitThresholdUSD: number;
        signal?: AbortSignal;
        deadlineMs?: number;
    }) {
        checkSorAbort(signal, deadlineMs);

        this.poolAddressMap = new Map();
        this.nodes = new Set();
        this.edges = new Map();
        this.reverseEdges = new Map();
        this.sortedNeighbors = new Map();
        this.lastSearchTruncated = false;

        this.buildPoolAddressMap(pools);
        this.addAllTokensAsGraphNodes({ pools, enableAddRemoveLiquidityPaths });
        this.addTokenPairsAsGraphEdges({
            pools,
            maxPathSegmentsPerTokenPair,
            enableAddRemoveLiquidityPaths,
            swapKind,
            tokenPrices,
            minLimitThresholdUSD,
            signal,
            deadlineMs,
        });
        this.buildSortedNeighbors();
    }

    // Since the path combinations here can get quite large, we use configurable parameters
    // to enforce upper limits across several dimensions, defined in the pathConfig.
    // (a) maxDepth - the max depth of the traversal (length of token path), defaults to 4.
    // (b) maxTokenPaths - the max number of token paths to search for, defaults to 50.
    // (b) maxQueue - an extra emergency brake to cut off exploration time with too many partial paths
    // (c) maxBuffersInPath - the max number of buffers in a path, defaults to 5.
    // (d) maxCandidatesPerTokenPath - search for up to this many candidates within a single token path
    // (e) minSwapAmountRatio - the min swap amount ratio, defaults to 0.5.
    // (f) poolIdsToInclude - Only include paths with these poolIds (optional)

    // Additionally, we impose the following requirements for a path to be considered valid
    // (a) It does not visit the same token twice
    // (b) It does not use the same pool twice
    public getCandidatePaths({
        tokenIn,
        tokenOut,
        swapAmount,
        swapKind,
        graphTraversalConfig,
        signal,
        deadlineMs,
    }: {
        tokenIn: Token;
        tokenOut: Token;
        swapAmount: TokenAmount;
        swapKind: SwapKind;
        graphTraversalConfig?: Partial<PathGraphTraversalConfig>;
        signal?: AbortSignal;
        deadlineMs?: number;
    }): PathLocal[] {
        const effectiveDeadlineMs = deadlineMs ?? graphTraversalConfig?.deadlineMs;

        // Check if already aborted or past wall-clock deadline
        checkSorAbort(signal, effectiveDeadlineMs);

        const isHyperEvm = tokenIn.chainId === 999;

        // apply defaults, allowing caller override whatever they'd like
        const config: PathGraphTraversalConfig = {
            maxDepth: DEFAULT_MAX_DEPTH,
            maxDepthFallback: DEFAULT_MAX_DEPTH_FALLBACK,
            maxQueue: DEFAULT_MAX_QUEUE,
            maxTokenPaths: 50,
            maxBuffersInPath: isHyperEvm ? 2 : 5, // limited only on HyperEvm due to gas cost limits on small blocks - virtually unlimited otherwise
            maxCandidatesPerTokenPath: 20,
            maxCandidatesGlobally: 100,
            minSwapAmountRatio: 0.1, // Default to 10% so asymmetric split partners (e.g. 75/25, 90/10) are retained
            ...graphTraversalConfig,
            deadlineMs: effectiveDeadlineMs,
        };

        // Calculate minimum limit threshold based on swap amount and ratio (basis-point precision)
        const minLimitThreshold =
            (swapAmount.amount * BigInt(Math.floor(config.minSwapAmountRatio * 10_000))) / 10_000n;

        this.lastSearchTruncated = false;

        const primarySearch = this.findAndValidatePathsForConfig({
            tokenIn: tokenIn.address,
            tokenOut: tokenOut.address,
            swapKind,
            minLimitThreshold,
            config,
            signal,
            deadlineMs: effectiveDeadlineMs,
        });
        let paths = primarySearch.paths;
        let truncated = primarySearch.truncated;

        // If shallow paths within config.maxDepth were discovered by BFS (preventing findAllValidTokenPaths
        // from using config.maxDepthFallback), but all of those shallow paths failed validation,
        // retry traversal up to config.maxDepthFallback.
        if (paths.length === 0 && config.maxDepthFallback > config.maxDepth && primarySearch.tokenPathsFound > 0) {
            checkSorAbort(signal, effectiveDeadlineMs);
            const fallbackSearch = this.findAndValidatePathsForConfig({
                tokenIn: tokenIn.address,
                tokenOut: tokenOut.address,
                swapKind,
                minLimitThreshold,
                config: {
                    ...config,
                    minDepth: config.maxDepth + 1,
                    maxDepth: config.maxDepthFallback,
                },
                signal,
                deadlineMs: effectiveDeadlineMs,
            });
            paths = fallbackSearch.paths;
            truncated = truncated || fallbackSearch.truncated;
        }

        this.lastSearchTruncated = truncated;
        if (paths.length === 0 && truncated) {
            throw new SorTraversalLimitError();
        }

        return paths.map((path) => {
            const pathTokens: Token[] = path.map((segment) => segment.tokenOut);
            pathTokens.unshift(tokenIn);
            pathTokens[pathTokens.length - 1] = tokenOut;

            return new PathLocal(
                pathTokens,
                path.map((segment) => segment.pool),
                path.map((segment) => segment.isBuffer),
            );
        });
    }

    private findAndValidatePathsForConfig({
        tokenIn,
        tokenOut,
        swapKind,
        minLimitThreshold,
        config,
        signal,
        deadlineMs,
    }: {
        tokenIn: string;
        tokenOut: string;
        swapKind: SwapKind;
        minLimitThreshold: bigint;
        config: PathGraphTraversalConfig;
        signal?: AbortSignal;
        deadlineMs?: number;
    }): { paths: PathSegment[][]; tokenPathsFound: number; truncated: boolean } {
        const effectiveDeadlineMs = deadlineMs ?? config.deadlineMs;
        const { tokenPaths, truncated } = this.findTokenPathsWithBudget({
            tokenIn,
            tokenOut,
            config,
            signal,
            deadlineMs: effectiveDeadlineMs,
        });

        // Check if aborted after finding token paths
        checkSorAbort(signal, effectiveDeadlineMs);

        // Step 1: Generate all candidate combinations across all token paths
        const candidateGroups: Array<{
            tokenPath: string[];
            pathSegmentsPerTokenPair: PathSegment[][];
            candidates: PathCandidateProps[];
        }> = [];

        for (const tokenPath of tokenPaths) {
            // Check for abort periodically
            checkSorAbort(signal, effectiveDeadlineMs);

            const segmentCount = tokenPath.length - 1;
            if (segmentCount <= 0) continue;

            // Gather candidate edges per segment (already sorted by normalizedLiquidity desc)
            const pathSegmentsPerTokenPair: PathSegment[][] = Array.from(
                { length: segmentCount },
                (_, i) => this.edges.get(tokenPath[i])?.get(tokenPath[i + 1]) || [],
            );

            // Generate all combinations for this token path using beam search
            const pathCandidates = this.selectTopCandidatesPerTokenPath(
                pathSegmentsPerTokenPair,
                config.maxCandidatesPerTokenPath,
            );

            if (pathCandidates.length > 0) {
                candidateGroups.push({
                    tokenPath,
                    pathSegmentsPerTokenPair,
                    candidates: pathCandidates,
                });
            }
        }

        // Apply global beam search cap across all token paths by bottleneck normalized liquidity
        const allPathCandidates = this.selectTopCandidatesGlobally(
            candidateGroups,
            config.maxCandidatesGlobally ?? 100,
        );

        // Check if aborted before validation
        checkSorAbort(signal, effectiveDeadlineMs);

        // Step 2: Expand and validate the selected candidates
        const paths = this.expandAndValidateCandidates(
            allPathCandidates,
            swapKind,
            minLimitThreshold,
            config,
            signal,
            effectiveDeadlineMs,
        );

        return { paths, tokenPathsFound: tokenPaths.length, truncated };
    }

    private buildPoolAddressMap(pools: BasePool[]) {
        for (const pool of pools) {
            this.poolAddressMap.set(pool.address.toLowerCase(), pool);
        }
    }

    private addAllTokensAsGraphNodes({
        pools,
        enableAddRemoveLiquidityPaths,
    }: {
        pools: BasePool[];
        enableAddRemoveLiquidityPaths: boolean;
    }) {
        for (const pool of pools) {
            const tokens = pool.tokens.map((t) => t.token);
            if (enableAddRemoveLiquidityPaths && pool.poolType !== 'Buffer') {
                tokens.push(new Token(pool.tokens[0].token.chainId, pool.address.toLowerCase() as Address, 18)); // Add BPT as token nodes
            }
            for (const token of tokens) {
                if (!this.nodes.has(token.address)) {
                    this.addNode(token);
                }
            }
        }
    }

    private addTokenPairsAsGraphEdges({
        pools,
        maxPathSegmentsPerTokenPair,
        enableAddRemoveLiquidityPaths,
        swapKind,
        tokenPrices,
        minLimitThresholdUSD,
        signal,
        deadlineMs,
    }: {
        pools: BasePool[];
        maxPathSegmentsPerTokenPair: number;
        enableAddRemoveLiquidityPaths: boolean;
        swapKind?: SwapKind;
        tokenPrices?: Map<string, number>;
        minLimitThresholdUSD?: number;
        signal?: AbortSignal;
        deadlineMs?: number;
    }) {
        for (const pool of pools) {
            checkSorAbort(signal, deadlineMs);
            const tokens = pool.tokens.map((t) => t.token);
            if (enableAddRemoveLiquidityPaths && pool.poolType !== 'Buffer') {
                tokens.push(new Token(pool.tokens[0].token.chainId, pool.address.toLowerCase() as Address, 18)); // Also consider BPT token pairs
            }
            for (const tokenIn of tokens) {
                for (const tokenOut of tokens) {
                    if (tokenIn === tokenOut) continue;
                    try {
                        const pathSegment = this.buildPathSegment({ pool, tokenIn, tokenOut, swapKind, tokenPrices });
                        // Skip edges whose USD limit is known and below threshold; allow undefined to pass
                        if (
                            minLimitThresholdUSD !== undefined &&
                            pathSegment.limitUSD !== undefined &&
                            pathSegment.limitUSD < minLimitThresholdUSD
                        ) {
                            continue;
                        }
                        this.addEdge({ pathSegment, maxPathSegmentsPerTokenPair });
                    } catch {
                        // leave edge undefined if anything fails
                    }
                }
            }
        }
    }

    // Build edge properties including optional limitUSD using tokenPrices for the given swapKind
    private buildPathSegment({
        pool,
        tokenIn,
        tokenOut,
        swapKind,
        tokenPrices,
    }: {
        pool: BasePool;
        tokenIn: Token;
        tokenOut: Token;
        swapKind?: SwapKind;
        tokenPrices?: Map<string, number>;
    }): PathSegment {
        let limitUSD: number | undefined = undefined;
        if (swapKind !== undefined) {
            const limit = pool.getLimitAmountSwap(tokenIn, tokenOut, swapKind);
            if (limit <= 0n) {
                throw new Error('Zero swap limit');
            }
            if (tokenPrices) {
                const priceToken = (swapKind as SwapKind) === SwapKind.GivenIn ? tokenIn : tokenOut;
                const price = tokenPrices.get(priceToken.address.toLowerCase());
                if (price !== undefined) {
                    const amount = Number(formatUnits(limit, priceToken.decimals));
                    limitUSD = amount * price;
                }
            }
        }

        return {
            pool,
            tokenIn,
            tokenOut,
            normalizedLiquidity: pool.getNormalizedLiquidity(tokenIn, tokenOut),
            isBuffer: pool.poolType === 'Buffer',
            limitUSD,
        };
    }

    private addNode(token: Token): void {
        this.nodes.add(token.address);

        if (!this.edges.has(token.address)) {
            this.edges.set(token.address, new Map());
        }
    }

    /**
     * Adds a directed edge from a source vertex to a destination
     */
    private addEdge({
        pathSegment,
        maxPathSegmentsPerTokenPair,
    }: {
        pathSegment: PathSegment;
        maxPathSegmentsPerTokenPair: number;
    }): void {
        const tokenInVertex = this.nodes.has(pathSegment.tokenIn.address);
        const tokenOutVertex = this.nodes.has(pathSegment.tokenOut.address);
        const tokenInNode = this.edges.get(pathSegment.tokenIn.address);

        if (!tokenInVertex || !tokenOutVertex || !tokenInNode) {
            throw new Error('Attempting to add invalid edge');
        }

        const existingPathSegment = tokenInNode.get(pathSegment.tokenOut.address) || [];

        const sorted = [...existingPathSegment, pathSegment].sort((a, b) =>
            a.normalizedLiquidity > b.normalizedLiquidity ? -1 : a.normalizedLiquidity < b.normalizedLiquidity ? 1 : 0,
        );

        tokenInNode.set(
            pathSegment.tokenOut.address,
            sorted.length > maxPathSegmentsPerTokenPair ? sorted.slice(0, maxPathSegmentsPerTokenPair) : sorted,
        );

        let incoming = this.reverseEdges.get(pathSegment.tokenOut.address);
        if (!incoming) {
            incoming = new Set();
            this.reverseEdges.set(pathSegment.tokenOut.address, incoming);
        }
        incoming.add(pathSegment.tokenIn.address);
        this.sortedNeighbors.delete(pathSegment.tokenIn.address);
    }

    private buildSortedNeighborsForNode(neighbors: Map<string, PathSegment[]>): SortedNeighborEntry[] {
        return [...neighbors.entries()]
            .sort((a, b) => {
                const liqA = a[1][0]?.normalizedLiquidity ?? 0n;
                const liqB = b[1][0]?.normalizedLiquidity ?? 0n;
                return liqA > liqB ? -1 : liqA < liqB ? 1 : 0;
            })
            .map(([neighbor, segments]) => {
                const poolIds: string[] = [];
                for (let i = 0; i < segments.length; i++) {
                    const poolId = segments[i].pool.id;
                    if (!poolIds.includes(poolId)) {
                        poolIds.push(poolId);
                    }
                }
                return { neighbor, poolIds };
            });
    }

    private buildSortedNeighbors(): void {
        this.sortedNeighbors = new Map();
        for (const [tokenIn, neighbors] of this.edges.entries()) {
            this.sortedNeighbors.set(tokenIn, this.buildSortedNeighborsForNode(neighbors));
        }
    }

    private getSortedNeighbors(node: string): SortedNeighborEntry[] | undefined {
        const cached = this.sortedNeighbors.get(node);
        if (cached) {
            return cached;
        }
        const neighbors = this.edges.get(node);
        if (!neighbors) {
            return undefined;
        }
        const sorted = this.buildSortedNeighborsForNode(neighbors);
        this.sortedNeighbors.set(node, sorted);
        return sorted;
    }

    /**
     * Reverse BFS from `tokenOut` up to `maxEdges` hops to compute shortest directed edge distance
     * from every reachable token to `tokenOut` (`dist.get(tokenOut) === 0`).
     */
    private computeDistToTarget(
        tokenOut: string,
        maxEdges: number,
        signal?: AbortSignal,
        deadlineMs?: number,
    ): Map<string, number> {
        const dist = new Map<string, number>();
        if (!this.nodes.has(tokenOut)) {
            return dist;
        }
        dist.set(tokenOut, 0);
        if (maxEdges <= 0) {
            return dist;
        }

        const queue: string[] = [tokenOut];
        let head = 0;
        let ops = 0;

        while (head < queue.length) {
            if ((ops++ & 0xff) === 0) {
                checkSorAbort(signal, deadlineMs);
            }

            const current = queue[head++];
            const currentDist = dist.get(current)!;
            if (currentDist >= maxEdges) {
                continue;
            }

            const predecessors = this.reverseEdges.get(current);
            if (!predecessors) {
                continue;
            }

            const nextDist = currentDist + 1;
            for (const prev of predecessors) {
                if ((ops++ & 0xff) === 0) {
                    checkSorAbort(signal, deadlineMs);
                }
                if (!dist.has(prev)) {
                    dist.set(prev, nextDist);
                    queue.push(prev);
                }
            }
        }

        return dist;
    }

    private findAllValidTokenPaths(params: {
        tokenIn: string;
        tokenOut: string;
        config: PathGraphTraversalConfig;
        signal?: AbortSignal;
        deadlineMs?: number;
    }): string[][] {
        const { tokenPaths, truncated } = this.findTokenPathsWithBudget(params);
        if (tokenPaths.length === 0 && truncated) {
            throw new SorTraversalLimitError();
        }
        return tokenPaths;
    }

    private findTokenPathsWithBudget({
        tokenIn,
        tokenOut,
        config,
        signal,
        deadlineMs,
    }: {
        tokenIn: string;
        tokenOut: string;
        config: PathGraphTraversalConfig;
        signal?: AbortSignal;
        deadlineMs?: number;
    }): { tokenPaths: string[][]; truncated: boolean } {
        const effectiveDeadlineMs = deadlineMs ?? config.deadlineMs;
        checkSorAbort(signal, effectiveDeadlineMs);

        if (tokenIn === tokenOut) {
            return { tokenPaths: [], truncated: false };
        }

        const maxPossibleDepth = Math.max(config.maxDepth, config.maxDepthFallback);
        if (maxPossibleDepth < 2) {
            return { tokenPaths: [], truncated: false };
        }

        const distToTarget = this.computeDistToTarget(tokenOut, maxPossibleDepth - 1, signal, effectiveDeadlineMs);
        const startDist = distToTarget.get(tokenIn);
        // The first path discovered must fit within config.maxDepthFallback; if even the shortest
        // directed path exceeds it, no path can ever be discovered.
        if (startDist === undefined || startDist + 1 > config.maxDepthFallback) {
            return { tokenPaths: [], truncated: false };
        }

        const results: string[][] = [];
        const queue: Array<{ node: string; tokenPath: string[]; forcedPools: readonly string[] }> = [
            { node: tokenIn, tokenPath: [tokenIn], forcedPools: [] },
        ];
        let head = 0;
        let truncated = false;

        while (head < queue.length && results.length < config.maxTokenPaths) {
            // Check for abort and wall-clock deadline periodically (every 256 pops, including head === 0)
            if ((head & 0xff) === 0) {
                checkSorAbort(signal, effectiveDeadlineMs);
            }

            const { node, tokenPath, forcedPools } = queue[head++];

            const maxDepthAtNode = results.length > 0 ? config.maxDepth : config.maxDepthFallback;
            const nodeDist = distToTarget.get(node);
            if (nodeDist === undefined || tokenPath.length + nodeDist > maxDepthAtNode) {
                continue;
            }

            // Once a reachable prefix has been dropped at the enqueue cap, no new intermediate prefixes
            // can be queued, so only already-queued prefixes with a direct edge to tokenOut (nodeDist === 1)
            // can finish a path.
            if (truncated && nodeDist !== 1) {
                continue;
            }

            const sortedNeighbors = this.getSortedNeighbors(node);
            if (!sortedNeighbors) continue;

            for (let nIdx = 0; nIdx < sortedNeighbors.length; nIdx++) {
                const { neighbor, poolIds } = sortedNeighbors[nIdx];
                if (truncated && neighbor !== tokenOut) {
                    continue;
                }
                // Re-read maxDepth because discovering tokenOut switches results.length > 0 immediately
                const maxDepth = results.length > 0 ? config.maxDepth : config.maxDepthFallback;
                const remDist = distToTarget.get(neighbor);
                if (remDist === undefined || tokenPath.length + 1 + remDist > maxDepth) {
                    continue;
                }

                // no cycles
                if (tokenPath.includes(neighbor)) continue;

                // Same-pool re-entry pruning: skip outgoing edges whose candidate pools are all already
                // forced-used earlier in this prefix (any expansion would fail isValidPath's unique-pool check).
                let freeCount = 0;
                let onlyFreePool: string | undefined;
                for (let pIdx = 0; pIdx < poolIds.length; pIdx++) {
                    const poolId = poolIds[pIdx];
                    if (!forcedPools.includes(poolId)) {
                        freeCount++;
                        onlyFreePool = poolId;
                        if (freeCount > 1) break;
                    }
                }
                if (freeCount === 0) continue;

                const newTokenPath = [...tokenPath, neighbor];

                if (neighbor === tokenOut) {
                    if (!config.minDepth || newTokenPath.length >= config.minDepth) {
                        results.push(newTokenPath);
                        if (results.length >= config.maxTokenPaths) {
                            break;
                        }
                    }
                } else if (queue.length < config.maxQueue) {
                    const nextForcedPools = freeCount === 1 ? [...forcedPools, onlyFreePool!] : forcedPools;
                    // push longer path into queue
                    queue.push({ node: neighbor, tokenPath: newTokenPath, forcedPools: nextForcedPools });
                } else {
                    truncated = true;
                    if (nodeDist !== 1) {
                        break;
                    }
                }
            }
        }

        return { tokenPaths: results, truncated };
    }

    private isValidPath({
        path,
        config,
        swapKind,
        minLimitThreshold,
    }: {
        path: PathSegment[];
        config: PathGraphTraversalConfig;
        swapKind: SwapKind;
        minLimitThreshold: bigint;
    }) {
        const poolIdsInPath = path.map((segment) => segment.pool.id);

        if (config.poolIdsToInclude) {
            for (const poolId of poolIdsInPath) {
                if (!config.poolIdsToInclude.map((id) => id.toLowerCase()).includes(poolId.toLowerCase())) {
                    //path includes a pool that is not allowed for this traversal
                    return false;
                }
            }
        }

        //dont include any path that hops through the same pool twice
        const uniquePools = [...new Set(poolIdsInPath)];
        if (uniquePools.length !== poolIdsInPath.length) {
            return false;
        }

        //dont include any path that has more than maxBuffersInPath buffers
        if (path.filter((segment) => segment.isBuffer).length > config.maxBuffersInPath) {
            return false;
        }

        if (this.getLimitAmountSwapForPath(path, swapKind) < minLimitThreshold) {
            return false;
        }

        return true;
    }

    private getLimitAmountSwapForPath(path: PathSegment[], swapKind: SwapKind): bigint {
        if (swapKind === SwapKind.GivenIn) {
            let limit = path[path.length - 1].pool.getLimitAmountSwap(
                path[path.length - 1].tokenIn,
                path[path.length - 1].tokenOut,
                SwapKind.GivenIn,
            );

            for (let i = path.length - 2; i >= 0; i--) {
                const poolLimitExactIn = path[i].pool.getLimitAmountSwap(
                    path[i].tokenIn,
                    path[i].tokenOut,
                    SwapKind.GivenIn,
                );
                const poolLimitExactOut = path[i].pool.getLimitAmountSwap(
                    path[i].tokenIn,
                    path[i].tokenOut,
                    SwapKind.GivenOut,
                );

                if (poolLimitExactOut <= limit) {
                    limit = poolLimitExactIn;
                } else {
                    try {
                        const pulledLimit = path[i].pool.swapGivenOut(
                            path[i].tokenIn,
                            path[i].tokenOut,
                            TokenAmount.fromRawAmount(path[i].tokenOut, limit),
                        ).amount;

                        limit = pulledLimit > poolLimitExactIn ? poolLimitExactIn : pulledLimit;
                    } catch {
                        limit = (poolLimitExactIn * limit) / poolLimitExactOut;
                    }
                }
            }

            return limit;
        }

        let limit = path[0].pool.getLimitAmountSwap(path[0].tokenIn, path[0].tokenOut, SwapKind.GivenOut);

        for (let i = 1; i < path.length; i++) {
            const poolLimitExactIn = path[i].pool.getLimitAmountSwap(
                path[i].tokenIn,
                path[i].tokenOut,
                SwapKind.GivenIn,
            );
            const poolLimitExactOut = path[i].pool.getLimitAmountSwap(
                path[i].tokenIn,
                path[i].tokenOut,
                SwapKind.GivenOut,
            );

            if (poolLimitExactIn <= limit) {
                limit = poolLimitExactOut;
            } else {
                try {
                    const pushedLimit = path[i].pool.swapGivenIn(
                        path[i].tokenIn,
                        path[i].tokenOut,
                        TokenAmount.fromRawAmount(path[i].tokenIn, limit),
                    ).amount;

                    limit = pushedLimit > poolLimitExactOut ? poolLimitExactOut : pushedLimit;
                } catch {
                    limit = (poolLimitExactOut * limit) / poolLimitExactIn;
                }
            }
        }

        return limit;
    }

    /**
     * Generates candidate combinations for a single token path using beam search.
     *
     * @param pathSegmentsPerTokenPair - Array of edge arrays for each segment
     * @param beamWidth - Maximum number of candidates to keep
     * @returns Array of candidate rank combinations
     */
    private selectTopCandidatesPerTokenPath(
        pathSegmentsPerTokenPair: PathSegment[][],
        beamWidth: number,
    ): PathCandidateProps[] {
        const segmentCount = pathSegmentsPerTokenPair.length;
        if (segmentCount <= 0) return [];

        // Beam search: keep only the top K partial combos by bottleneck normalizedLiquidity
        let pathCandidateProps: PathCandidateProps[] = [{ ranks: [], boundNL: 0n }];

        for (let seg = 0; seg < segmentCount; seg++) {
            const edges = pathSegmentsPerTokenPair[seg];
            const next: PathCandidateProps[] = [];

            for (const p of pathCandidateProps) {
                for (let r = 0; r < edges.length; r++) {
                    const edge = edges[r];

                    // bottleneck normalizedLiquidity across segments so far
                    const edgeNL = edge.normalizedLiquidity;
                    const newBoundNL = p.ranks.length === 0 || edgeNL < p.boundNL ? edgeNL : p.boundNL;

                    const ranks = p.ranks.length === 0 ? [r] : [...p.ranks, r];
                    next.push({ ranks, boundNL: newBoundNL });
                }
            }

            if (next.length === 0) return [];

            // Keep only the best by bottleneck NL (desc)
            next.sort((a, b) => (a.boundNL < b.boundNL ? 1 : a.boundNL > b.boundNL ? -1 : 0));
            pathCandidateProps = next.slice(0, beamWidth);
        }

        return pathCandidateProps;
    }

    /**
     * Applies global beam search to select the top candidates across all token paths.
     *
     * This method aggregates all candidates from different token paths and applies beam search
     * globally to select the most promising candidates based on bottleneck normalized liquidity.
     *
     * @param allCandidates - Array of candidate groups from all token paths
     * @param beamWidth - Maximum number of candidates to select globally
     * @returns Array of top candidates with their associated data
     */
    private selectTopCandidatesGlobally(
        allCandidates: Array<{
            tokenPath: string[];
            pathSegmentsPerTokenPair: PathSegment[][];
            candidates: PathCandidateProps[];
        }>,
        beamWidth: number,
    ): Array<{
        tokenPath: string[];
        pathSegmentsPerTokenPair: PathSegment[][];
        pathCandidateProps: PathCandidateProps;
    }> {
        // Flatten all candidates with their associated data
        const flattenedCandidates = allCandidates.flatMap(({ tokenPath, pathSegmentsPerTokenPair, candidates }) =>
            candidates.map((pathCandidateProps) => ({
                tokenPath,
                pathSegmentsPerTokenPair,
                pathCandidateProps,
            })),
        );

        // Sort by bottleneck normalized liquidity (descending) and take top K
        flattenedCandidates.sort((a, b) =>
            a.pathCandidateProps.boundNL < b.pathCandidateProps.boundNL
                ? 1
                : a.pathCandidateProps.boundNL > b.pathCandidateProps.boundNL
                  ? -1
                  : 0,
        );

        return flattenedCandidates.slice(0, beamWidth);
    }

    /**
     * Expands and validates the selected candidates to return final paths.
     *
     * This method takes the top candidates selected by global beam search and performs
     * the expensive path expansion and validation only for these candidates.
     *
     * @param pathCandidates - Array of top candidates with their associated data
     * @param swapKind - Type of swap (exact input or exact output)
     * @param minLimitThreshold - Minimum swap limit threshold
     * @param config - Path graph traversal configuration
     * @param signal - AbortSignal for cancellation
     * @returns Array of valid paths that meet the criteria
     */
    private expandAndValidateCandidates(
        pathCandidates: Array<{
            tokenPath: string[];
            pathSegmentsPerTokenPair: PathSegment[][];
            pathCandidateProps: PathCandidateProps;
        }>,
        swapKind: SwapKind,
        minLimitThreshold: bigint,
        config: PathGraphTraversalConfig,
        signal?: AbortSignal,
        deadlineMs?: number,
    ): PathSegment[][] {
        const effectiveDeadlineMs = deadlineMs ?? config.deadlineMs;
        const validPaths: PathSegment[][] = [];

        for (const { pathSegmentsPerTokenPair, pathCandidateProps } of pathCandidates) {
            // Check for abort and wall-clock deadline periodically
            checkSorAbort(signal, effectiveDeadlineMs);

            try {
                const path = this.expandTokenPathWithRanks({
                    pathSegmentsPerTokenPair,
                    ranks: pathCandidateProps.ranks,
                });
                if (this.isValidPath({ path, config, swapKind, minLimitThreshold })) {
                    validPaths.push(path);
                }
            } catch {
                // getLimitAmountSwapForPath failed (likely due to trade/wrap amount too small)
                continue;
            }
        }

        return validPaths;
    }

    /**
     * Expands a token path using different liquidity ranks for each segment.
     * This allows exploring all combinations of pool liquidity ranks for different token pairs in a path.
     * @param tokenPath - Array of token addresses representing the path
     * @param ranks - Array of liquidity ranks to use for each segment (must match path length - 1)
     */
    private expandTokenPathWithRanks({
        pathSegmentsPerTokenPair,
        ranks,
    }: {
        pathSegmentsPerTokenPair: PathSegment[][];
        ranks: number[];
    }) {
        const segments: PathSegment[] = [];

        for (let i = 0; i < pathSegmentsPerTokenPair.length; i++) {
            const edgeChoices = pathSegmentsPerTokenPair[i];
            const rank = ranks[i];
            if (!edgeChoices[rank]) {
                throw new Error('Missing rank on edge for segment');
            }
            segments.push(edgeChoices[rank]);
        }

        return segments;
    }
}
