import { Token } from '@frontier-fi/maths';
import { BasePool } from '../basePool';

export interface PathGraphTraversalConfig {
    minDepth?: number;
    maxDepth: number;
    maxDepthFallback: number;
    maxQueue: number;
    maxTokenPaths: number;
    maxBuffersInPath: number;
    maxCandidatesPerTokenPath: number;
    maxCandidatesGlobally?: number;
    minSwapAmountRatio: number;
    poolIdsToInclude?: string[];
}

export interface PathSegment {
    pool: BasePool;
    normalizedLiquidity: bigint;
    tokenIn: Token;
    tokenOut: Token;
    isBuffer: boolean;
    limitUSD?: number;
}
