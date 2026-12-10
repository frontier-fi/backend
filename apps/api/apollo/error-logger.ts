import { ApolloServerPlugin } from '@apollo/server';
import { GraphQLFormattedError } from 'graphql';
import { logger } from '../../../modules/common/logger';
import { ResolverContext } from '../gql/resolver-context';

export const REQUEST_ABORTED_ERROR_CODE = 'REQUEST_ABORTED';

const CLIENT_ERROR_CODES = new Set([
    'BAD_REQUEST',
    'BAD_USER_INPUT',
    'GRAPHQL_PARSE_FAILED',
    'GRAPHQL_VALIDATION_FAILED',
    'OPERATION_RESOLUTION_FAILURE',
    'NOT_FOUND',
    'TOO_MANY_REQUESTS',
    'PERSISTED_QUERY_NOT_FOUND',
    'PERSISTED_QUERY_NOT_SUPPORTED',
]);

/**
 * Masks unexpected internal error details in GraphQL responses while preserving safe client error messages.
 * Full original errors are still seen by `apolloErrorLoggerPlugin.didEncounterErrors` before formatting runs.
 */
export function formatApolloError(formattedError: GraphQLFormattedError): GraphQLFormattedError {
    const code = formattedError.extensions?.code;
    if (typeof code === 'string' && CLIENT_ERROR_CODES.has(code)) {
        return formattedError;
    }

    return {
        message: 'Internal server error',
        ...(formattedError.locations ? { locations: formattedError.locations } : {}),
        ...(formattedError.path ? { path: formattedError.path } : {}),
        extensions: { code: 'INTERNAL_SERVER_ERROR' },
    };
}

/**
 * Logs unexpected GraphQL execution errors to stderr so they are captured by Better Stack.
 * Client input, validation, auth, and rate-limit errors are skipped.
 */
export const apolloErrorLoggerPlugin: ApolloServerPlugin<ResolverContext> = {
    async requestDidStart({ request }) {
        return {
            async didEncounterErrors(ctx) {
                for (const err of ctx.errors) {
                    if (CLIENT_ERROR_CODES.has(err.extensions?.code as string)) {
                        continue;
                    }
                    if (err.extensions?.code === REQUEST_ABORTED_ERROR_CODE) {
                        continue;
                    }
                    if (err.message === 'SOR queryBatchSwap failed') {
                        continue;
                    }

                    logger.error('GraphQL execution error', {
                        operationName: ctx.operationName ?? request.operationName ?? 'anonymous',
                        err: err.originalError ?? err,
                    });
                }
            },
        };
    },
};
