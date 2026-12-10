import { GraphQLError, Kind, ValueNode } from 'graphql';
import { describe, expect, it } from 'vitest';
import { resolvers } from '../resolvers';

describe('Date scalar resolver', () => {
    it('is registered at the top level of resolvers and serializes/parses ISO dates', () => {
        const dateScalar = resolvers.Date;
        expect(dateScalar).toBeDefined();

        const sample = new Date('2026-10-27T00:00:00.000Z');
        expect(dateScalar!.serialize(sample)).toBe('2026-10-27T00:00:00.000Z');
        expect(dateScalar!.serialize('not-a-date' as unknown as Date)).toBeNull();

        expect(dateScalar!.parseValue('2026-10-27T00:00:00.000Z')).toEqual(sample);
        expect(dateScalar!.parseValue(123)).toBeNull();

        expect(dateScalar!.parseLiteral({ kind: Kind.STRING, value: '2026-10-27T00:00:00.000Z' }, {})).toEqual(sample);
        expect(dateScalar!.parseLiteral({ kind: Kind.INT, value: '123' }, {})).toBeNull();
    });
});

describe('AmountHumanReadable scalar resolver', () => {
    it('is registered at the top level of resolvers', () => {
        expect(resolvers.AmountHumanReadable).toBeDefined();
    });

    it.each(['0', '0.01', '100', '.5', '123.456789012345678901', '-1', '100.', '9'.repeat(100)])(
        'parseValue accepts valid decimal string %j',
        (valid) => {
            expect(resolvers.AmountHumanReadable.parseValue(valid)).toBe(valid);
        },
    );

    it.each([
        [['1']],
        [{ amount: '1' }],
        [123],
        [true],
        [null],
        ['Infinity'],
        ['NaN'],
        ['1e30'],
        ['1e-6'],
        ['0x10'],
        ['+1'],
        [' 1 '],
        [''],
        ['9'.repeat(101)],
    ])('parseValue rejects invalid input %j with 400 BAD_USER_INPUT', (invalid) => {
        let caught: unknown;
        try {
            resolvers.AmountHumanReadable.parseValue(invalid);
        } catch (err) {
            caught = err;
        }
        expect(caught).toBeInstanceOf(GraphQLError);
        expect((caught as GraphQLError).extensions).toMatchObject({
            code: 'BAD_USER_INPUT',
            http: { status: 400 },
        });
    });

    it('parseLiteral accepts valid STRING literals and rejects non-STRING or invalid decimal literals', () => {
        const scalar = resolvers.AmountHumanReadable;
        expect(scalar.parseLiteral({ kind: Kind.STRING, value: '0.01' }, {})).toBe('0.01');
        expect(scalar.parseLiteral({ kind: Kind.STRING, value: '0' }, {})).toBe('0');
        expect(scalar.parseLiteral({ kind: Kind.STRING, value: '-1' }, {})).toBe('-1');

        const invalidLiterals: ValueNode[] = [
            { kind: Kind.INT, value: '123' },
            { kind: Kind.FLOAT, value: '1.5' },
            { kind: Kind.LIST, values: [{ kind: Kind.STRING, value: '1' }] },
            { kind: Kind.OBJECT, fields: [] },
            { kind: Kind.BOOLEAN, value: true },
            { kind: Kind.STRING, value: 'Infinity' },
            { kind: Kind.STRING, value: '1e30' },
            { kind: Kind.STRING, value: '0x10' },
            { kind: Kind.STRING, value: '9'.repeat(101) },
        ];

        for (const ast of invalidLiterals) {
            let caught: unknown;
            try {
                scalar.parseLiteral(ast, {});
            } catch (err) {
                caught = err;
            }
            expect(caught).toBeInstanceOf(GraphQLError);
            expect((caught as GraphQLError).extensions).toMatchObject({
                code: 'BAD_USER_INPUT',
                http: { status: 400 },
            });
        }
    });

    it('serialize preserves valid output strings including Infinity/negative decimals and converts numbers', () => {
        const scalar = resolvers.AmountHumanReadable;
        expect(scalar.serialize('Infinity')).toBe('Infinity');
        expect(scalar.serialize('-0.0123')).toBe('-0.0123');
        expect(scalar.serialize('0')).toBe('0');
        expect(scalar.serialize('1.5')).toBe('1.5');
        expect(scalar.serialize(1.5 as unknown as string)).toBe('1.5');
        expect(() => scalar.serialize({} as unknown as string)).toThrow(GraphQLError);
    });
});
