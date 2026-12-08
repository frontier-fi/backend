type Frame = { kind: 'value'; value: unknown } | { kind: 'literal'; text: string } | { kind: 'exit'; ref: object };

/** Canonical JSON serialization with sorted object keys and undefined properties omitted. */
export function stableStringify(value: unknown): string {
    if (value === null || typeof value !== 'object') {
        return JSON.stringify(value);
    }

    const parts: string[] = [];
    const ancestors = new Set<object>();
    const stack: Frame[] = [{ kind: 'value', value }];

    while (stack.length > 0) {
        const frame = stack.pop()!;
        if (frame.kind === 'literal') {
            parts.push(frame.text);
            continue;
        }
        if (frame.kind === 'exit') {
            ancestors.delete(frame.ref);
            continue;
        }

        const current = frame.value;
        if (current === null || typeof current !== 'object') {
            parts.push(current === undefined ? 'null' : JSON.stringify(current));
            continue;
        }

        if (ancestors.has(current)) {
            throw new TypeError('Converting circular structure to JSON');
        }
        ancestors.add(current);
        stack.push({ kind: 'exit', ref: current });

        if (Array.isArray(current)) {
            parts.push('[');
            stack.push({ kind: 'literal', text: ']' });
            for (let i = current.length - 1; i >= 0; i--) {
                stack.push({ kind: 'value', value: current[i] });
                if (i > 0) {
                    stack.push({ kind: 'literal', text: ',' });
                }
            }
            continue;
        }

        const entries = Object.entries(current as Record<string, unknown>)
            .filter(([, v]) => v !== undefined)
            .sort(([a], [b]) => a.localeCompare(b));

        parts.push('{');
        stack.push({ kind: 'literal', text: '}' });
        for (let i = entries.length - 1; i >= 0; i--) {
            const [k, v] = entries[i];
            stack.push({ kind: 'value', value: v });
            stack.push({ kind: 'literal', text: `${JSON.stringify(k)}:` });
            if (i > 0) {
                stack.push({ kind: 'literal', text: ',' });
            }
        }
    }

    return parts.join('');
}
