import { Resolvers } from '../generated-schema';
import { GraphQLError, GraphQLScalarType, Kind } from 'graphql';

export const MAX_AMOUNT_HUMAN_READABLE_LENGTH = 100;
export const AMOUNT_HUMAN_READABLE_REGEX = /^-?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)$/;

function parseAmountHumanReadableInput(value: unknown): string {
    if (
        typeof value !== 'string' ||
        value.length > MAX_AMOUNT_HUMAN_READABLE_LENGTH ||
        !AMOUNT_HUMAN_READABLE_REGEX.test(value)
    ) {
        throw new GraphQLError('AmountHumanReadable must be a decimal numeric string', {
            extensions: { code: 'BAD_USER_INPUT', http: { status: 400 } },
        });
    }
    return value;
}

export const amountHumanReadableScalar = new GraphQLScalarType<string, string>({
    name: 'AmountHumanReadable',
    description: 'Decimal numeric string representing a human-readable amount',
    serialize(value) {
        if (typeof value === 'string') {
            return value;
        }
        if (typeof value === 'number') {
            return String(value);
        }
        throw new GraphQLError('AmountHumanReadable cannot represent non-string value');
    },
    parseValue(value) {
        return parseAmountHumanReadableInput(value);
    },
    parseLiteral(ast) {
        if (ast.kind !== Kind.STRING) {
            throw new GraphQLError('AmountHumanReadable must be a decimal numeric string', {
                extensions: { code: 'BAD_USER_INPUT', http: { status: 400 } },
            });
        }
        return parseAmountHumanReadableInput(ast.value);
    },
});

const dateScalar = new GraphQLScalarType<Date | null, string | null>({
    name: 'Date',
    description: 'Date custom scalar type',
    serialize(value) {
        if (value instanceof Date) {
            return value.toISOString(); // Convert outgoing Date to integer for JSON
        }
        return null;
    },
    parseValue(value) {
        if (typeof value === 'string') {
            return new Date(value); // Convert incoming integer to Date
        }
        return null;
    },
    parseLiteral(ast) {
        if (ast.kind === Kind.STRING) {
            return new Date(ast.value); // Convert hard-coded AST string to integer and then to Date
        }
        return null; // Invalid hard-coded value (not an integer)
    },
});

const scalarResolver: Resolvers = {
    Date: dateScalar,
    AmountHumanReadable: amountHumanReadableScalar,
};

export default scalarResolver;
