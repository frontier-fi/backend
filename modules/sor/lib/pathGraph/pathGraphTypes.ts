import { Token } from '@frontier-fi/maths';
import { BasePool } from '../basePool';

export interface PoolTokenPair {
    id: string;
    pool: BasePool;
    tokenIn: Token;
    tokenOut: Token;
}

export type PoolAddressDictionary = {
    [address: string]: BasePool;
};

export type PoolPairMap = {
    [tokenInTokenOut: string]: {
        poolPair: PoolTokenPair;
        normalizedLiquidity: bigint;
    }[];
};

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
    deadlineMs?: number;
}

export interface PathSegment {
    pool: BasePool;
    normalizedLiquidity: bigint;
    tokenIn: Token;
    tokenOut: Token;
    isBuffer: boolean;
    limitUSD?: number;
}
