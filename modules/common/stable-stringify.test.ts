import { describe, expect, it } from 'vitest';
import { stableStringify } from './stable-stringify';

describe('stableStringify', () => {
    it('sorts object keys deterministically and omits undefined properties', () => {
        expect(stableStringify({ b: 2, a: { d: 4, c: 3 }, skip: undefined })).toBe('{"a":{"c":3,"d":4},"b":2}');
        expect(stableStringify([1, { z: 1, a: 2 }, undefined, null])).toBe('[1,{"a":2,"z":1},null,null]');
    });

    it('handles deeply nested arrays and objects', () => {
        const depth = 10_000;
        const deepArray = JSON.parse('['.repeat(depth) + '1' + ']'.repeat(depth));
        expect(stableStringify(deepArray)).toBe('['.repeat(depth) + '1' + ']'.repeat(depth));

        let deepObj: Record<string, unknown> = { leaf: 1 };
        for (let i = 0; i < 5_000; i++) {
            deepObj = { a: deepObj };
        }
        const serialized = stableStringify(deepObj);
        expect(serialized.startsWith('{"a":{"a":')).toBe(true);
        expect(serialized.endsWith('{"leaf":1}' + '}'.repeat(5_000))).toBe(true);
    });

    it('throws TypeError on circular references', () => {
        const circular: Record<string, unknown> = {};
        circular.self = circular;
        expect(() => stableStringify(circular)).toThrow(TypeError);
    });
});
