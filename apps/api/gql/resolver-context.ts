import { Request, Response } from 'express';

export interface ResolverContext {
    req: Request;
    res?: Response;
    skipResponseCache?: boolean;
}

export async function resolverContext(req: Request, res?: Response): Promise<ResolverContext> {
    return {
        req,
        res,
    };
}
