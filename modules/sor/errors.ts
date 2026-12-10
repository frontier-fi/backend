export type SorAbortReason = 'aborted' | 'timeout';

export class SorAbortError extends Error {
    public readonly reason: SorAbortReason;

    constructor(message: string = 'SOR request aborted', reason: SorAbortReason = 'aborted') {
        super(message);
        this.name = 'SorAbortError';
        this.reason = reason;

        // Maintains proper stack trace for where our error was thrown (only available on V8)
        if (Error.captureStackTrace) {
            Error.captureStackTrace(this, SorAbortError);
        }
    }
}

export class SorTraversalLimitError extends Error {
    constructor(message: string = 'SOR path search budget exceeded') {
        super(message);
        this.name = 'SorTraversalLimitError';

        if (Error.captureStackTrace) {
            Error.captureStackTrace(this, SorTraversalLimitError);
        }
    }
}

export function checkSorAbort(signal?: AbortSignal, deadlineMs?: number): void {
    if (signal?.aborted) {
        throw new SorAbortError('SOR request aborted', 'aborted');
    }
    if (deadlineMs !== undefined && performance.now() >= deadlineMs) {
        throw new SorAbortError('SOR computation deadline exceeded', 'timeout');
    }
}
