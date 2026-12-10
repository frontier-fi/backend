import { NextFunction, Request, Response, json } from 'express';
import { GraphQLError, parse, print, visit } from 'graphql';
import { InvalidAddressError, normalizeAddress } from '../../../modules/web3/addresses';
import { MAX_TOKENS } from '../apollo/armor';

// Case-insensitive so camelCase arguments such as tokenAddress match too.
// `id` is anchored so chainId and similar fields are left alone.
const LOWER_REGEX =
    /(^id$|^idin$|^idnotin$|poolid|address|tokensin|tokensnotin|tokeninin|tokenoutin|tokenin|tokenout)/i;
const ADDRESS_REGEX = /(address|tokensin|tokensnotin|tokeninin|tokenoutin|tokenin|tokenout)/i;

const UPPER_REGEX = /categories/;
const EVM_ADDRESS = /^0x[a-fA-F0-9]{40}$/;

export const MAX_VARIABLES_DEPTH = 16;

class VariablesDepthError extends GraphQLError {
    constructor() {
        super(`Variables exceed maximum nesting depth of ${MAX_VARIABLES_DEPTH}`, {
            extensions: { code: 'BAD_USER_INPUT' },
        });
        this.name = 'VariablesDepthError';
    }
}

function normalizeQueryValue(value: string, fieldName?: string): string {
    if ((fieldName && ADDRESS_REGEX.test(fieldName)) || EVM_ADDRESS.test(value)) {
        return normalizeAddress(value);
    }
    return value.toLowerCase();
}

function normalizeVariableValue(value: unknown, fieldName: string): unknown {
    if (typeof value === 'string') {
        return UPPER_REGEX.test(fieldName) ? value.toUpperCase() : normalizeQueryValue(value, fieldName);
    }
    if (Array.isArray(value)) {
        return value.map((item) =>
            typeof item === 'string'
                ? UPPER_REGEX.test(fieldName)
                    ? item.toUpperCase()
                    : normalizeQueryValue(item, fieldName)
                : item,
        );
    }
    return value;
}

// Iteratively convert values of poolId, address, id to lowercase while enforcing a nesting cap.
// Used when passing variables to queries.
const convertLetterCase = (root: object) => {
    const stack: { value: unknown; depth: number }[] = [{ value: root, depth: 0 }];

    while (stack.length > 0) {
        const { value, depth } = stack.pop()!;
        if (typeof value !== 'object' || value === null) {
            continue;
        }
        if (depth > MAX_VARIABLES_DEPTH) {
            throw new VariablesDepthError();
        }

        if (Array.isArray(value)) {
            for (let i = 0; i < value.length; i++) {
                const item = value[i];
                if (typeof item === 'object' && item !== null) {
                    if (depth + 1 > MAX_VARIABLES_DEPTH) {
                        throw new VariablesDepthError();
                    }
                    stack.push({ value: item, depth: depth + 1 });
                }
            }
            continue;
        }

        const obj = value as Record<string, unknown>;
        for (const key of Object.keys(obj)) {
            const entry = obj[key];
            if (typeof entry === 'string' && LOWER_REGEX.test(key)) {
                obj[key] = normalizeQueryValue(entry, key);
            } else if (typeof entry === 'string' && UPPER_REGEX.test(key)) {
                obj[key] = entry.toUpperCase();
            } else if (Array.isArray(entry) && LOWER_REGEX.test(key)) {
                if (depth + 1 > MAX_VARIABLES_DEPTH) {
                    throw new VariablesDepthError();
                }
                obj[key] = entry.map((item: unknown) => {
                    if (typeof item === 'string') {
                        return normalizeQueryValue(item, key);
                    }
                    if (typeof item === 'object' && item !== null) {
                        if (depth + 2 > MAX_VARIABLES_DEPTH) {
                            throw new VariablesDepthError();
                        }
                        stack.push({ value: item, depth: depth + 2 });
                    }
                    return item;
                });
            } else if (Array.isArray(entry) && UPPER_REGEX.test(key)) {
                if (depth + 1 > MAX_VARIABLES_DEPTH) {
                    throw new VariablesDepthError();
                }
                obj[key] = entry.map((item: unknown) => {
                    if (typeof item === 'string') {
                        return item.toUpperCase();
                    }
                    if (typeof item === 'object' && item !== null) {
                        if (depth + 2 > MAX_VARIABLES_DEPTH) {
                            throw new VariablesDepthError();
                        }
                        stack.push({ value: item, depth: depth + 2 });
                    }
                    return item;
                });
            } else if (typeof entry === 'object' && entry !== null) {
                if (depth + 1 > MAX_VARIABLES_DEPTH) {
                    throw new VariablesDepthError();
                }
                stack.push({ value: entry, depth: depth + 1 });
            }
        }
    }
};

function recordReferencedVariables(
    valueNode: { kind: string; name?: { value: string }; values?: readonly any[] },
    fieldName: string,
    variableFields: Map<string, string>,
) {
    if (valueNode.kind === 'Variable' && valueNode.name?.value) {
        variableFields.set(valueNode.name.value, fieldName);
    } else if (valueNode.kind === 'ListValue' && valueNode.values) {
        for (const item of valueNode.values) {
            if (item.kind === 'Variable' && item.name?.value) {
                variableFields.set(item.name.value, fieldName);
            }
        }
    }
}

const casedQueryParams = (
    query: string,
    variables?: Record<string, unknown>,
    maxTokens: number = MAX_TOKENS,
): string => {
    // Parse the query into an AST
    const ast = parse(query, { maxTokens });
    const variableFields = new Map<string, string>();

    // Visit each node in the AST
    const modifiedAst = visit(ast, {
        ObjectField(node) {
            const fieldName = node.name.value;
            if (LOWER_REGEX.test(fieldName)) {
                recordReferencedVariables(node.value, fieldName, variableFields);
                if (node.value.kind === 'StringValue') {
                    return {
                        ...node,
                        value: {
                            ...node.value,
                            value: normalizeQueryValue(node.value.value, fieldName),
                        },
                    };
                }
                if (node.value.kind === 'ListValue') {
                    const values = node.value.values.map((value) => {
                        if (value.kind === 'StringValue') {
                            return {
                                ...value,
                                value: normalizeQueryValue(value.value, fieldName),
                            };
                        }
                        return value;
                    });
                    return {
                        ...node,
                        value: {
                            ...node.value,
                            values,
                        },
                    };
                }
            } else if (UPPER_REGEX.test(fieldName)) {
                recordReferencedVariables(node.value, fieldName, variableFields);
                if (node.value.kind === 'ListValue') {
                    const values = node.value.values.map((value) => {
                        if (value.kind === 'StringValue') {
                            return {
                                ...value,
                                value: value.value.toUpperCase(),
                            };
                        }
                        return value;
                    });
                    return {
                        ...node,
                        value: {
                            ...node.value,
                            values,
                        },
                    };
                }
            }
        },
        Argument(node) {
            const fieldName = node.name.value;
            if (LOWER_REGEX.test(fieldName)) {
                recordReferencedVariables(node.value, fieldName, variableFields);
                if (node.value.kind === 'StringValue') {
                    const value = normalizeQueryValue(node.value.value, fieldName);
                    return {
                        ...node,
                        value: {
                            ...node.value,
                            value,
                        },
                    };
                } else if (node.value.kind === 'ListValue') {
                    const values = node.value.values.map((value) => {
                        if (value.kind === 'StringValue') {
                            return {
                                ...value,
                                value: normalizeQueryValue(value.value, fieldName),
                            };
                        }
                        return value;
                    });
                    return {
                        ...node,
                        value: {
                            ...node.value,
                            values,
                        },
                    };
                }
            } else if (UPPER_REGEX.test(fieldName)) {
                recordReferencedVariables(node.value, fieldName, variableFields);
                if (node.value.kind === 'StringValue') {
                    const value = node.value.value.toUpperCase();
                    return {
                        ...node,
                        value: {
                            ...node.value,
                            value,
                        },
                    };
                } else if (node.value.kind === 'ListValue') {
                    const values = node.value.values.map((value) => {
                        if (value.kind === 'StringValue') {
                            return {
                                ...value,
                                value: value.value.toUpperCase(),
                            };
                        }
                        return value;
                    });
                    return {
                        ...node,
                        value: {
                            ...node.value,
                            values,
                        },
                    };
                }
            }
            return node;
        },
    });

    if (variables && typeof variables === 'object') {
        for (const [varName, fieldName] of variableFields) {
            if (Object.hasOwn(variables, varName)) {
                variables[varName] = normalizeVariableValue(variables[varName], fieldName);
            }
        }
    }

    // Convert the modified AST back to a query string
    return print(modifiedAst);
};

function hasGetGraphQlOperationParams(url: string): boolean {
    const queryStart = url.indexOf('?');
    if (queryStart === -1) {
        return false;
    }
    const params = new URLSearchParams(url.slice(queryStart + 1));
    return params.has('query') || params.has('variables') || params.has('extensions');
}

/**
 * Middleware that normalizes address arguments before they reach case-sensitive database filters.
 * A 20-byte address is checksum-checked and stored lowercase. A bad checksum or overly nested
 * variables payload is answered with a 400 BAD_USER_INPUT error before the request reaches Apollo.
 * GraphQL query execution over GET is rejected with 405 while bare GET /graphql stays open for
 * Apollo Sandbox.
 *
 * @param req The request object
 * @param res The response object
 * @param next The next function
 */
export function createLowerCaseMiddleware(maxTokens: number = MAX_TOKENS) {
    return async function lowerCaseMiddleware(req: Request, res: Response, next: NextFunction) {
        if (req.method === 'GET' && hasGetGraphQlOperationParams(req.url)) {
            res.setHeader('Allow', 'POST');
            res.status(405).json({
                errors: [
                    {
                        message: 'GraphQL operations must use POST',
                        extensions: { code: 'METHOD_NOT_ALLOWED' },
                    },
                ],
            });
            return;
        }

        json()(req, res, (err) => {
            if (err) {
                return next(err);
            }

            if (req.method === 'POST' && req.is('application/json') && req.body) {
                try {
                    const { query, variables } = req.body;

                    if (variables && typeof variables === 'object') {
                        convertLetterCase(variables);
                    }

                    if (typeof query === 'string') {
                        // Replacing the original query with the lowercase one
                        req.body.query = casedQueryParams(
                            query,
                            variables && typeof variables === 'object' && !Array.isArray(variables)
                                ? variables
                                : undefined,
                            maxTokens,
                        );
                    }
                } catch (error) {
                    if (error instanceof InvalidAddressError || error instanceof VariablesDepthError) {
                        res.status(400).json({ errors: [{ message: error.message, extensions: error.extensions }] });
                        return;
                    }
                    // A syntax error: leave the query as sent, so Apollo answers with GRAPHQL_PARSE_FAILED.
                    if (error instanceof GraphQLError) {
                        return next();
                    }
                    return next(error);
                }
            }

            next();
        });
    };
}

export const lowerCaseMiddleware = createLowerCaseMiddleware();
