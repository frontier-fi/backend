import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError, GraphQLResolveInfo } from 'graphql';
import { REQUEST_ABORTED_ERROR_CODE } from '../../apollo/error-logger';
import { logger } from '../../../../modules/common/logger';
import { SorAbortError, SorTraversalLimitError } from '../../../../modules/sor/errors';
import { sorService } from '../../../../modules/sor/sor.service';
import { MAX_SOR_POOL_IDS } from '../../../../modules/sor/utils/validation';
import { GqlChain, GqlSorGetSwapPaths, QuerySorGetSwapPathsArgs } from '../generated-schema';
import sorResolvers, { handleSorCall, sorProxyUrl } from './sor.resolvers';

const SWAP_ARGS: QuerySorGetSwapPathsArgs = {
    chain: 'SEPOLIA' as GqlChain,
    tokenIn: '0x0000000000000000000000000000000000000001',
    tokenOut: '0x0000000000000000000000000000000000000002',
    swapType: 'EXACT_IN',
    swapAmount: '100',
    considerPoolsWithHooks: false,
    poolIds: ['0xpool1', '0xpool2'],
};

const NAMED_INFO = {
    operation: { name: { value: 'SorGetSwapPaths' } },
} as unknown as GraphQLResolveInfo;

describe('sorProxyUrl', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('quotes in process on the SOR instance', () => {
        expect(sorProxyUrl({ SOR_INSTANCE: true, SOR_SERVICE_URL: 'http://sor:8080/graphql', PORT: 8080 })).toBe(
            undefined,
        );
    });

    it('quotes in process when no SOR service is configured', () => {
        expect(sorProxyUrl({ SOR_INSTANCE: false, PORT: 4000 })).toBe(undefined);
        expect(sorProxyUrl({ SOR_INSTANCE: false, SOR_SERVICE_URL: '', PORT: 4000 })).toBe(undefined);
    });

    it('proxies to a separate SOR service', () => {
        expect(sorProxyUrl({ SOR_INSTANCE: false, SOR_SERVICE_URL: 'http://sor:8080/graphql', PORT: 8080 })).toBe(
            'http://sor:8080/graphql',
        );
        expect(sorProxyUrl({ SOR_INSTANCE: false, SOR_SERVICE_URL: 'http://localhost:4001/graphql', PORT: 4000 })).toBe(
            'http://localhost:4001/graphql',
        );
    });

    it.each([
        ['http://localhost:4000/graphql', 4000],
        ['http://127.0.0.1:4000/graphql', 4000],
        ['http://0.0.0.0:4000/graphql', 4000],
        ['http://[::1]:4000/graphql', 4000],
        ['http://localhost/graphql', 80],
    ])('quotes in process instead of proxying to itself at %s', (url, port) => {
        const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);

        expect(sorProxyUrl({ SOR_INSTANCE: false, SOR_SERVICE_URL: url, PORT: port })).toBe(undefined);
        expect(warn).toHaveBeenCalledOnce();
    });

    it('rejects poolIds exceeding MAX_SOR_POOL_IDS with 400 BAD_USER_INPUT before running SOR', async () => {
        const sorSpy = vi.spyOn(sorService, 'getSorSwapPaths');
        const resolver = sorResolvers.Query!.sorGetSwapPaths as (...args: any[]) => Promise<unknown>;

        await expect(
            resolver(
                {},
                {
                    chain: 'SEPOLIA',
                    tokenIn: '0x0000000000000000000000000000000000000001',
                    tokenOut: '0x0000000000000000000000000000000000000002',
                    swapType: 'EXACT_IN',
                    swapAmount: '1',
                    poolIds: Array.from({ length: MAX_SOR_POOL_IDS + 1 }, (_, i) => `0xpool${i}`),
                },
                { req: { on: vi.fn() } },
                {},
            ),
        ).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT', http: { status: 400 } } });
        expect(sorSpy).not.toHaveBeenCalled();
    });
});

describe('handleSorCall deadline & observability', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('threads a monotonic deadlineMs to sorService and logs structured warning on timeout', async () => {
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
        const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
        const sorSpy = vi
            .spyOn(sorService, 'getSorSwapPaths')
            .mockImplementation(async (_args, _signal, deadlineMs) => {
                expect(typeof deadlineMs).toBe('number');
                throw new SorAbortError('SOR computation deadline exceeded', 'timeout');
            });

        await expect(
            handleSorCall(SWAP_ARGS, new AbortController(), NAMED_INFO, { timeoutMs: 12_000 }),
        ).rejects.toThrow('SOR Request aborted: The operation timed out after 12 seconds.');

        expect(sorSpy).toHaveBeenCalledOnce();
        expect(errorSpy).not.toHaveBeenCalled();
        expect(warnSpy).toHaveBeenCalledWith(
            'SOR request timed out',
            expect.objectContaining({
                chain: 'SEPOLIA',
                tokenIn: SWAP_ARGS.tokenIn,
                tokenOut: SWAP_ARGS.tokenOut,
                swapType: 'EXACT_IN',
                swapAmount: '100',
                poolIdsCount: 2,
                considerPoolsWithHooks: false,
                operationName: 'SorGetSwapPaths',
                durationMs: expect.any(Number),
            }),
        );
    });

    it('logs client disconnect aborts at debug with REQUEST_ABORTED code and truncates oversized fields', async () => {
        const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => undefined);
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
        const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
        const controller = new AbortController();
        vi.spyOn(sorService, 'getSorSwapPaths').mockImplementation(async () => {
            controller.abort();
            throw new SorAbortError('SOR request aborted', 'aborted');
        });

        const hugeArgs: QuerySorGetSwapPathsArgs = {
            ...SWAP_ARGS,
            swapAmount: '9'.repeat(300),
            poolIds: undefined,
            considerPoolsWithHooks: undefined,
        };

        let caught: unknown;
        try {
            await handleSorCall(hugeArgs, controller, undefined, { timeoutMs: 12_000 });
        } catch (err) {
            caught = err;
        }
        expect(caught).toBeInstanceOf(GraphQLError);
        expect((caught as GraphQLError).message).toBe('SOR Request aborted: The operation was cancelled.');
        expect((caught as GraphQLError).extensions).toEqual({ code: REQUEST_ABORTED_ERROR_CODE });

        expect(warnSpy).not.toHaveBeenCalled();
        expect(errorSpy).not.toHaveBeenCalled();
        expect(debugSpy).toHaveBeenCalledWith(
            'SOR request aborted',
            expect.objectContaining({
                chain: 'SEPOLIA',
                poolIdsCount: 0,
                considerPoolsWithHooks: null,
                operationName: 'anonymous',
                durationMs: expect.any(Number),
            }),
        );
        const loggedFields = debugSpy.mock.calls[0]?.[1] as Record<string, unknown>;
        expect((loggedFields.swapAmount as string).length).toBeLessThanOrEqual(81);
    });

    it('logs unexpected non-abort failures at warn and throws a plain Error so apolloErrorLoggerPlugin records them', async () => {
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
        const boom = new Error('unexpected math failure');
        vi.spyOn(sorService, 'getSorSwapPaths').mockRejectedValue(boom);

        let caught: unknown;
        try {
            await handleSorCall(SWAP_ARGS, new AbortController(), NAMED_INFO, { timeoutMs: 12_000 });
        } catch (err) {
            caught = err;
        }

        expect(caught).toBeInstanceOf(Error);
        expect(caught).not.toBeInstanceOf(GraphQLError);
        expect(warnSpy).toHaveBeenCalledWith(
            'SOR request failed',
            expect.objectContaining({
                chain: 'SEPOLIA',
                operationName: 'SorGetSwapPaths',
                err: boom,
            }),
        );
    });

    it('logs SOR search budget exceeded at warn and throws a plain Error on SorTraversalLimitError', async () => {
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
        const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
        vi.spyOn(sorService, 'getSorSwapPaths').mockRejectedValue(new SorTraversalLimitError());

        let caught: unknown;
        try {
            await handleSorCall(SWAP_ARGS, new AbortController(), NAMED_INFO, { timeoutMs: 12_000 });
        } catch (err) {
            caught = err;
        }

        expect(caught).toBeInstanceOf(Error);
        expect(caught).not.toBeInstanceOf(GraphQLError);
        expect((caught as Error).message).toBe('SOR Request aborted: Search budget exceeded.');
        expect(errorSpy).not.toHaveBeenCalled();
        expect(warnSpy).toHaveBeenCalledWith(
            'SOR search budget exceeded',
            expect.objectContaining({
                chain: 'SEPOLIA',
                tokenIn: SWAP_ARGS.tokenIn,
                tokenOut: SWAP_ARGS.tokenOut,
                swapType: 'EXACT_IN',
                swapAmount: '100',
                operationName: 'SorGetSwapPaths',
                durationMs: expect.any(Number),
            }),
        );
    });

    it('logs Slow SOR quote warning when a completed quote meets or exceeds slowThresholdMs', async () => {
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
        let nowMs = 1_000;
        vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
        vi.spyOn(sorService, 'getSorSwapPaths').mockImplementation(async () => {
            nowMs = 3_500;
            return { returnAmount: '1.23' } as GqlSorGetSwapPaths;
        });

        const res = await handleSorCall(SWAP_ARGS, new AbortController(), NAMED_INFO, {
            timeoutMs: 12_000,
            slowThresholdMs: 2_000,
        });

        expect(res.returnAmount).toBe('1.23');
        expect(warnSpy).toHaveBeenCalledWith(
            'Slow SOR quote',
            expect.objectContaining({
                chain: 'SEPOLIA',
                tokenIn: SWAP_ARGS.tokenIn,
                tokenOut: SWAP_ARGS.tokenOut,
                swapType: 'EXACT_IN',
                swapAmount: '100',
                poolIdsCount: 2,
                considerPoolsWithHooks: false,
                operationName: 'SorGetSwapPaths',
                durationMs: 2_500,
            }),
        );
    });

    it('settles immediately when timeout fires even while sorService is awaiting a stalled lookup', async () => {
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
        const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
        const controller = new AbortController();
        const removeSpy = vi.spyOn(controller.signal, 'removeEventListener');

        let releaseStalledLookup!: () => void;
        vi.spyOn(sorService, 'getSorSwapPaths').mockImplementation(
            (_args, signal) =>
                new Promise((_resolve, reject) => {
                    releaseStalledLookup = () => {
                        reject(new SorAbortError(signal?.aborted ? 'late abort' : 'late error', 'timeout'));
                    };
                }),
        );

        const startMs = performance.now();
        await expect(handleSorCall(SWAP_ARGS, controller, NAMED_INFO, { timeoutMs: 40 })).rejects.toThrow(
            'SOR Request aborted: The operation timed out after 0.04 seconds.',
        );
        const elapsedMs = performance.now() - startMs;

        expect(elapsedMs).toBeLessThan(200);
        expect(controller.signal.aborted).toBe(true);
        expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
        expect(errorSpy).not.toHaveBeenCalled();
        expect(warnSpy).toHaveBeenCalledWith(
            'SOR request timed out',
            expect.objectContaining({ chain: 'SEPOLIA', operationName: 'SorGetSwapPaths' }),
        );

        // Late rejection of the detached service promise must be observed by Promise.race (no unhandledRejection)
        releaseStalledLookup();
        await new Promise((resolve) => setTimeout(resolve, 10));
    });

    it('rejects immediately without starting sorService when signal is already aborted', async () => {
        const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => undefined);
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
        const sorSpy = vi.spyOn(sorService, 'getSorSwapPaths');
        const controller = new AbortController();
        controller.abort();

        await expect(handleSorCall(SWAP_ARGS, controller, NAMED_INFO, { timeoutMs: 12_000 })).rejects.toMatchObject({
            message: 'SOR Request aborted: The operation was cancelled.',
            extensions: { code: REQUEST_ABORTED_ERROR_CODE },
        });

        expect(sorSpy).not.toHaveBeenCalled();
        expect(warnSpy).not.toHaveBeenCalled();
        expect(debugSpy).toHaveBeenCalledWith(
            'SOR request aborted',
            expect.objectContaining({ chain: 'SEPOLIA', operationName: 'SorGetSwapPaths' }),
        );
    });

    it('aborts on premature res.close (writableFinished=false), ignores req.close and finished res.close', async () => {
        const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => undefined);
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
        const resolver = sorResolvers.Query!.sorGetSwapPaths as (...args: any[]) => Promise<unknown>;

        // 1. req.close must NOT abort; premature res.close (writableFinished=false) MUST abort immediately
        const req = new EventEmitter();
        const res = Object.assign(new EventEmitter(), {
            writableFinished: false,
            closed: false,
            destroyed: false,
        });

        let observedSignal: AbortSignal | undefined;
        vi.spyOn(sorService, 'getSorSwapPaths').mockImplementation((_args, signal) => {
            observedSignal = signal;
            return new Promise<GqlSorGetSwapPaths>(() => undefined);
        });

        const pending = resolver({}, SWAP_ARGS, { req, res }, NAMED_INFO);

        // Request body stream finishing does not cancel the quote
        req.emit('close');
        expect(observedSignal?.aborted).toBe(false);

        // Client disconnecting before response finishes aborts and settles immediately
        res.emit('close');
        await expect(pending).rejects.toMatchObject({
            message: 'SOR Request aborted: The operation was cancelled.',
            extensions: { code: REQUEST_ABORTED_ERROR_CODE },
        });
        expect(observedSignal?.aborted).toBe(true);
        expect(res.listenerCount('close')).toBe(0);
        expect(warnSpy).not.toHaveBeenCalled();
        expect(debugSpy).toHaveBeenCalledWith(
            'SOR request aborted',
            expect.objectContaining({ chain: 'SEPOLIA', operationName: 'SorGetSwapPaths' }),
        );

        // 2. res.close with writableFinished=true does NOT abort
        vi.restoreAllMocks();
        const finishedRes = Object.assign(new EventEmitter(), {
            writableFinished: true,
            closed: false,
            destroyed: false,
        });
        let finishedSignal: AbortSignal | undefined;
        vi.spyOn(sorService, 'getSorSwapPaths').mockImplementation(async (_args, signal) => {
            finishedSignal = signal;
            finishedRes.emit('close');
            return { returnAmount: '42' } as GqlSorGetSwapPaths;
        });

        const ok = await resolver({}, SWAP_ARGS, { req: new EventEmitter(), res: finishedRes }, NAMED_INFO);
        expect((ok as GqlSorGetSwapPaths).returnAmount).toBe('42');
        expect(finishedSignal?.aborted).toBe(false);
        expect(finishedRes.listenerCount('close')).toBe(0);

        // 3. Already-closed premature response aborts before starting sorService
        vi.restoreAllMocks();
        vi.spyOn(logger, 'debug').mockImplementation(() => undefined);
        const sorSpy = vi.spyOn(sorService, 'getSorSwapPaths');
        const alreadyClosedRes = Object.assign(new EventEmitter(), {
            writableFinished: false,
            closed: true,
            destroyed: true,
        });

        await expect(
            resolver({}, SWAP_ARGS, { req: new EventEmitter(), res: alreadyClosedRes }, NAMED_INFO),
        ).rejects.toMatchObject({
            message: 'SOR Request aborted: The operation was cancelled.',
            extensions: { code: REQUEST_ABORTED_ERROR_CODE },
        });
        expect(sorSpy).not.toHaveBeenCalled();
    });
});
