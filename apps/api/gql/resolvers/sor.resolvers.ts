import { GqlSorGetSwapPaths, QuerySorGetSwapPathsArgs, Resolvers } from '../generated-schema';
import { REQUEST_ABORTED_ERROR_CODE } from '../../apollo/error-logger';
import { logger } from '../../../../modules/common/logger';
import { SorAbortError, SorTraversalLimitError } from '../../../../modules/sor/errors';
import { sorService } from '../../../../modules/sor/sor.service';
import { normalizeSorPoolIds } from '../../../../modules/sor/utils/validation';
import {
    ArgumentNode,
    ASTNode,
    DocumentNode,
    FieldNode,
    FragmentDefinitionNode,
    GraphQLError,
    GraphQLInputType,
    GraphQLResolveInfo,
    isListType,
    isNonNullType,
    Kind,
    ListTypeNode,
    NamedTypeNode,
    OperationTypeNode,
    print,
    TypeNode,
    VariableDefinitionNode,
    visit,
} from 'graphql';
import { env } from '../../../env';

export const SOR_PROXY_TIMEOUT_MS = 15_000;
export const SOR_COMPUTE_TIMEOUT_MS = 12_000;
export const SLOW_SOR_QUOTE_THRESHOLD_MS = 2_000;

const MAX_LOG_FIELD_CHARS = 80;

function capLogField(value: unknown, maxChars: number = MAX_LOG_FIELD_CHARS): string {
    const str = typeof value === 'string' ? value : String(value ?? '');
    return str.length <= maxChars ? str : `${str.slice(0, maxChars)}…`;
}

function sorLogContext(
    args: QuerySorGetSwapPathsArgs,
    info: GraphQLResolveInfo | undefined,
    durationMs: number,
): Record<string, unknown> {
    return {
        chain: args.chain,
        tokenIn: capLogField(args.tokenIn),
        tokenOut: capLogField(args.tokenOut),
        swapType: args.swapType,
        swapAmount: capLogField(args.swapAmount),
        poolIdsCount: args.poolIds?.length ?? 0,
        considerPoolsWithHooks: args.considerPoolsWithHooks ?? null,
        operationName: capLogField(info?.operation?.name?.value ?? 'anonymous'),
        durationMs,
    };
}

export const handleSorCall = async (
    args: QuerySorGetSwapPathsArgs,
    abortController: AbortController,
    info?: GraphQLResolveInfo,
    options?: { timeoutMs?: number; slowThresholdMs?: number },
): Promise<GqlSorGetSwapPaths> => {
    const timeoutMs = options?.timeoutMs ?? SOR_COMPUTE_TIMEOUT_MS;
    const slowThresholdMs = options?.slowThresholdMs ?? SLOW_SOR_QUOTE_THRESHOLD_MS;
    const startMs = performance.now();
    const deadlineMs = startMs + timeoutMs;
    let timedOut = false;
    let abortTimeout: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;

    try {
        if (abortController.signal.aborted) {
            throw new SorAbortError('SOR request aborted', 'aborted');
        }

        const abortPromise = new Promise<never>((_resolve, reject) => {
            onAbort = () => {
                reject(
                    timedOut
                        ? new SorAbortError('SOR computation deadline exceeded', 'timeout')
                        : new SorAbortError('SOR request aborted', 'aborted'),
                );
            };
            abortController.signal.addEventListener('abort', onAbort, { once: true });
        });

        // Terminate after SOR_COMPUTE_TIMEOUT_MS (below API proxy timeout so SOR fails cleanly first)
        abortTimeout = setTimeout(() => {
            timedOut = true;
            abortController.abort();
        }, timeoutMs);

        const response = await Promise.race([
            sorService.getSorSwapPaths(args, abortController.signal, deadlineMs),
            abortPromise,
        ]);
        const durationMs = Math.round(performance.now() - startMs);
        if (durationMs >= slowThresholdMs) {
            logger.warn('Slow SOR quote', sorLogContext(args, info, durationMs));
        }
        return response;
    } catch (error: any) {
        if (error instanceof GraphQLError) {
            throw error;
        }
        const durationMs = Math.round(performance.now() - startMs);
        const isTimeout = timedOut || (error instanceof SorAbortError && error.reason === 'timeout');
        if (isTimeout) {
            logger.warn('SOR request timed out', sorLogContext(args, info, durationMs));
            throw new Error(`SOR Request aborted: The operation timed out after ${timeoutMs / 1000} seconds.`);
        }
        const isClientAbort =
            error instanceof SorAbortError || error?.name === 'AbortError' || abortController.signal.aborted;
        if (isClientAbort) {
            logger.debug('SOR request aborted', sorLogContext(args, info, durationMs));
            throw new GraphQLError('SOR Request aborted: The operation was cancelled.', {
                extensions: { code: REQUEST_ABORTED_ERROR_CODE },
            });
        }
        if (error instanceof SorTraversalLimitError) {
            logger.warn('SOR search budget exceeded', sorLogContext(args, info, durationMs));
            throw new Error('SOR Request aborted: Search budget exceeded.');
        }
        logger.warn('SOR request failed', {
            ...sorLogContext(args, info, durationMs),
            err: error,
        });
        throw new Error('SOR Request aborted: The operation was cancelled.');
    } finally {
        if (abortTimeout !== undefined) {
            clearTimeout(abortTimeout);
        }
        if (onAbort) {
            abortController.signal.removeEventListener('abort', onAbort);
        }
    }
};

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '[::1]']);

/**
 * Where to proxy SOR queries, or undefined to quote in this process. A URL that points back at
 * this process would proxy each query to itself until the timeout.
 */
export function sorProxyUrl(settings: {
    SOR_INSTANCE: boolean;
    SOR_SERVICE_URL?: string;
    PORT: number;
}): string | undefined {
    const { SOR_INSTANCE, SOR_SERVICE_URL, PORT } = settings;
    if (SOR_INSTANCE || !SOR_SERVICE_URL) {
        return undefined;
    }

    const target = new URL(SOR_SERVICE_URL);
    const port = Number(target.port || (target.protocol === 'https:' ? 443 : 80));
    if (LOOPBACK_HOSTS.has(target.hostname) && port === PORT) {
        logger.warn('SOR_SERVICE_URL points at this API; quoting swaps in process', {
            sorServiceUrl: SOR_SERVICE_URL,
            port: PORT,
        });
        return undefined;
    }

    return SOR_SERVICE_URL;
}

const proxyUrl = sorProxyUrl(env);

const stripAliases = <T extends ASTNode>(node: T): T =>
    visit(node, {
        Field: { leave: (field) => (field.alias ? { ...field, alias: undefined } : undefined) },
    });

function typeNodeFromGraphQLType(type: GraphQLInputType): TypeNode {
    if (isNonNullType(type)) {
        return {
            kind: Kind.NON_NULL_TYPE,
            type: typeNodeFromGraphQLType(type.ofType) as NamedTypeNode | ListTypeNode,
        };
    }
    if (isListType(type)) {
        return {
            kind: Kind.LIST_TYPE,
            type: typeNodeFromGraphQLType(type.ofType),
        };
    }
    return {
        kind: Kind.NAMED_TYPE,
        name: { kind: Kind.NAME, value: type.name },
    };
}

/**
 * The request forwarded to the SOR instance: only this field, with the client's selection,
 * canonical GraphQL variables for the field arguments (keeping the SOR documentStore compact),
 * and just the fragments and variables that selection uses. Aliases are removed so the response
 * keys are field names, which the API resolves the client's selection against.
 *
 * The SOR instance reserves `SOR_PROXY_TOKEN_OVERHEAD` parser tokens above `MAX_TOKENS`
 * (`maxTokensForServer`) so rewriting near-limit queries with generated variable declarations
 * stays within the upstream token budget.
 */
export function sorProxyRequest(
    info: GraphQLResolveInfo,
    args: object,
): { query: string; variables: Record<string, unknown> } {
    const selections = info.fieldNodes.flatMap((node) => node.selectionSet?.selections ?? []);

    const fragments = new Map<string, FragmentDefinitionNode>();
    const addFragmentsUsedBy = (node: ASTNode) => {
        visit(node, {
            FragmentSpread(spread) {
                const fragment = info.fragments[spread.name.value];
                if (fragment && !fragments.has(fragment.name.value)) {
                    fragments.set(fragment.name.value, fragment);
                    addFragmentsUsedBy(fragment);
                }
            },
        });
    };
    selections.forEach(addFragmentsUsedBy);

    const usedVariables = new Set<string>();
    for (const node of [...selections, ...fragments.values()]) {
        visit(node, {
            Variable(variable) {
                usedVariables.add(variable.name.value);
            },
        });
    }

    const variables: Record<string, unknown> = Object.fromEntries(
        [...usedVariables].map((name) => [name, info.variableValues[name]]),
    );
    const variableDefinitions: VariableDefinitionNode[] = (info.operation.variableDefinitions ?? []).filter(
        (definition) => usedVariables.has(definition.variable.name.value),
    );
    const claimedVariables = new Set<string>(usedVariables);
    const argumentNodes: ArgumentNode[] = [];

    for (const argument of info.parentType.getFields()[info.fieldName].args) {
        if (!(argument.name in args)) continue;
        const value = (args as Record<string, unknown>)[argument.name];
        if (value === undefined) continue;

        let varName = argument.name;
        while (claimedVariables.has(varName)) {
            varName = `__sor_${varName}`;
        }
        claimedVariables.add(varName);

        variableDefinitions.push({
            kind: Kind.VARIABLE_DEFINITION,
            variable: { kind: Kind.VARIABLE, name: { kind: Kind.NAME, value: varName } },
            type: typeNodeFromGraphQLType(argument.type),
        });
        argumentNodes.push({
            kind: Kind.ARGUMENT,
            name: { kind: Kind.NAME, value: argument.name },
            value: { kind: Kind.VARIABLE, name: { kind: Kind.NAME, value: varName } },
        });
        variables[varName] = value;
    }

    const field: FieldNode = {
        kind: Kind.FIELD,
        name: { kind: Kind.NAME, value: info.fieldName },
        arguments: argumentNodes,
        selectionSet: stripAliases({ kind: Kind.SELECTION_SET, selections }),
    };
    const document: DocumentNode = {
        kind: Kind.DOCUMENT,
        definitions: [
            {
                kind: Kind.OPERATION_DEFINITION,
                operation: OperationTypeNode.QUERY,
                name: { kind: Kind.NAME, value: 'SorProxy' },
                variableDefinitions,
                selectionSet: { kind: Kind.SELECTION_SET, selections: [field] },
            },
            ...[...fragments.values()].map(stripAliases),
        ],
    };

    return {
        query: print(document),
        variables,
    };
}

export async function proxySorRequest(
    url: string,
    args: QuerySorGetSwapPathsArgs,
    info: GraphQLResolveInfo,
    abortController: AbortController,
    timeoutMs: number = SOR_PROXY_TIMEOUT_MS,
): Promise<GqlSorGetSwapPaths> {
    const startMs = performance.now();
    let timedOut = false;
    const timeout = setTimeout(() => {
        timedOut = true;
        abortController.abort();
    }, timeoutMs);

    try {
        const { query, variables } = sorProxyRequest(info, args);
        const response = await fetch(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({ query, variables, operationName: 'SorProxy' }),
            signal: abortController.signal,
        });

        const responseData = (await response.json()) as {
            data?: { sorGetSwapPaths: GqlSorGetSwapPaths };
            errors?: { message: string; extensions?: { code?: string } }[];
        };

        if (responseData.errors || !responseData.data) {
            const errors = responseData.errors ?? [];
            const error = errors.map((e) => e.message).join(';') || 'no data';
            if (
                errors.length > 0 &&
                errors.every(
                    (e) =>
                        e.extensions?.code === 'BAD_USER_INPUT' || e.extensions?.code === 'GRAPHQL_VALIDATION_FAILED',
                )
            ) {
                throw new GraphQLError(error, {
                    extensions: { code: 'BAD_USER_INPUT', http: { status: 400 } },
                });
            }
            throw new Error(`Request failed: ${error}`);
        }

        return responseData.data.sorGetSwapPaths;
    } catch (error) {
        if (timedOut) {
            const durationMs = Math.round(performance.now() - startMs);
            logger.warn('SOR proxy request timed out', sorLogContext(args, info, durationMs));
            throw new Error(`Request aborted: The operation timed out after ${timeoutMs / 1000} seconds.`);
        }
        if (abortController.signal.aborted) {
            const durationMs = Math.round(performance.now() - startMs);
            logger.debug('SOR proxy request aborted', sorLogContext(args, info, durationMs));
            throw new GraphQLError('Request aborted: The operation was cancelled.', {
                extensions: { code: REQUEST_ABORTED_ERROR_CODE },
            });
        }
        throw error;
    } finally {
        clearTimeout(timeout);
    }
}

const balancerSdkResolvers: Resolvers = {
    Query: {
        sorGetSwapPaths: async (parent, args, context, info) => {
            const normalizedPoolIds = normalizeSorPoolIds(args.poolIds);
            const normalizedArgs: QuerySorGetSwapPathsArgs =
                normalizedPoolIds === args.poolIds ? args : { ...args, poolIds: normalizedPoolIds };

            // Abort when the client disconnects before the HTTP response finishes
            const abortController = new AbortController();
            const res = context.res;
            const onClose = () => {
                if (!res?.writableFinished) {
                    abortController.abort();
                }
            };
            const alreadyDisconnected = Boolean((res?.closed || res?.destroyed) && !res?.writableFinished);
            if (alreadyDisconnected) {
                abortController.abort();
            } else {
                res?.on('close', onClose);
            }

            try {
                if (!proxyUrl) {
                    return await handleSorCall(normalizedArgs, abortController, info);
                }

                return await proxySorRequest(proxyUrl, normalizedArgs, info, abortController);
            } finally {
                if (!alreadyDisconnected) {
                    res?.off?.('close', onClose);
                }
            }
        },
    },
};

export default balancerSdkResolvers;
