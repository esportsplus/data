import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { min } from '../../src/validators';
import { createValidator, evaluate, transformCode } from '../utils';


type Result = { data: Record<string, unknown>; errors?: Array<{ message: string; path: string }>; ok: boolean };


// Config suites reference hoisted `const v_… = min(…)` consts that createValidator strips,
// so execute the full emitted module with the factory injected (mirrors config.test.ts).
async function build(source: string, injected: Record<string, unknown> = {}): Promise<(input: unknown) => Result> {
    let body = (await transformCode(source))
            .split('\n')
            .filter((line) => !/^\s*import\b/.test(line) && !/^\s*type\b/.test(line))
            .join('\n');

    return evaluate(`${body}\nreturn validate.validate;`, injected) as (input: unknown) => Result;
}


describe('Output construction never mutates input', () => {
    describe('frozen input (C5)', async () => {
        let validate = await createValidator(`
            type Data = { n: number };
            validator.build<Data>();
        `);

        it('validates a frozen object without throwing', () => {
            let input = Object.freeze({ n: 42 });

            expect(() => validate(input)).not.toThrow();
            expect(validate(input).ok).toBe(true);
        });

        it('coerces a frozen string field without throwing', () => {
            let input = Object.freeze({ n: '42' });
            let result = validate(input);

            expect(result.ok).toBe(true);
            expect(result.data).toEqual({ n: 42 });
            expect(input.n).toBe('42');
        });
    });

    describe('zero mutation of caller object (C5)', async () => {
        let validate = await createValidator(`
            type Data = { n: number };
            validator.build<Data>();
        `);

        it('leaves a coercible string field untouched', () => {
            let input = { n: '42' };
            let before = structuredClone(input);
            let result = validate(input);

            expect(result.ok).toBe(true);
            expect(input).toEqual(before);
            expect(input.n).toBe('42');
            expect(result.data.n).toBe(42);
        });

        it('leaves a rejected field untouched', () => {
            let input = { n: 'abc' };
            let before = structuredClone(input);
            let result = validate(input);

            expect(result.ok).toBe(false);
            expect(input).toEqual(before);
            expect(input.n).toBe('abc');
        });
    });

    describe('coercion lands in data, not input (C5/C15)', async () => {
        let validate = await createValidator(`
            type Data = { n: number };
            validator.build<Data>();
        `);

        it('coerces the numeric string in data while input keeps the string', () => {
            let input = { n: '42' };
            let result = validate(input);

            expect(result.data.n).toBe(42);
            expect(typeof result.data.n).toBe('number');
            expect(input.n).toBe('42');
            expect(typeof input.n).toBe('string');
        });
    });
});


describe('Strict number coercion (C15)', async () => {
    let validate = await createValidator(`
        type Data = { n: number };
        validator.build<Data>();
    `);

    it('accepts a decimal string', () => {
        expect(validate({ n: '42' }).ok).toBe(true);
        expect(validate({ n: '-3.14' }).ok).toBe(true);
        expect(validate({ n: '1e3' }).ok).toBe(true);
    });

    it('accepts a finite number', () => {
        expect(validate({ n: 0 }).ok).toBe(true);
        expect(validate({ n: -10.5 }).ok).toBe(true);
    });

    it('rejects the empty string', () => {
        let result = validate({ n: '' });

        expect(result.ok).toBe(false);
        expect(result.errors![0].message).toBe('must be a number');
    });

    it('rejects a boolean', () => {
        expect(validate({ n: true }).ok).toBe(false);
    });

    it('rejects an array', () => {
        expect(validate({ n: [] }).ok).toBe(false);
    });

    it('rejects a hex string', () => {
        expect(validate({ n: '0x10' }).ok).toBe(false);
    });

    it('still rejects a non-numeric string, NaN and Infinity', () => {
        expect(validate({ n: 'abc' }).ok).toBe(false);
        expect(validate({ n: NaN }).ok).toBe(false);
        expect(validate({ n: Infinity }).ok).toBe(false);
    });

    it('rejects a bigint without throwing (unary + would throw)', () => {
        let result: Result | undefined;

        expect(() => { result = validate({ n: 10n }); }).not.toThrow();
        expect(result!.ok).toBe(false);
        expect(result!.errors![0].message).toBe('must be a number');
    });

    it('rejects a symbol without throwing (unary + would throw)', () => {
        let result: Result | undefined;

        expect(() => { result = validate({ n: Symbol('x') }); }).not.toThrow();
        expect(result!.ok).toBe(false);
    });
});


describe('Union branch speculation is isolated (C6)', async () => {
    let validate = await createValidator(`
        type A = { a: number; kind: 'a' };
        type B = { b: string; kind: 'b' };
        type Data = { v: A | B };
        validator.build<Data>();
    `);

    it('does not invent keys on the caller object from a failed branch', () => {
        let input = { v: { b: 'x', kind: 'b' } };
        let result = validate(input);

        expect(result.ok).toBe(true);
        expect(Object.keys(input.v).sort()).toEqual(['b', 'kind']);
    });

    it('produces data without the failed branch keys', () => {
        let input = { v: { b: 'x', kind: 'b' } };
        let result = validate(input);

        expect(result.ok).toBe(true);
        expect(result.data.v).not.toHaveProperty('a');
        expect(result.data.v).toEqual({ b: 'x', kind: 'b' });
    });
});


describe('Root guard never throws (C7)', async () => {
    let validate = await createValidator(`
        type Data = { n: number };
        validator.build<Data>();
    `);

    it('returns ok:false for null', () => {
        let result = validate(null);

        expect(result.ok).toBe(false);
        expect(result.errors!.length).toBeGreaterThan(0);
    });

    it('returns ok:false for undefined', () => {
        expect(validate(undefined).ok).toBe(false);
    });

    it('returns ok:false for a primitive', () => {
        expect(validate(42).ok).toBe(false);
    });

    it('returns ok:false for an array', () => {
        expect(validate([1, 2, 3]).ok).toBe(false);
    });
});


describe('__proto__ property lands as an own key (C16)', async () => {
    let validate = await createValidator(`
        type Data = { "__proto__": string };
        validator.build<Data>();
    `);

    it('sets __proto__ as an own enumerable property, not the prototype', () => {
        let result = validate({ ['__proto__']: 'value' });

        expect(result.ok).toBe(true);
        expect(Object.keys(result.data)).toContain('__proto__');
        expect(Object.getPrototypeOf(result.data)).toBe(Object.prototype);
    });
});


describe('Map validation builds a fresh, own-key container', async () => {
    let validate = await createValidator(`
        type Data = { m: Map<string, number> };
        validator.build<Data>();
    `);

    it('coerces values into the fresh Map', () => {
        let result = validate({ m: new Map([['a', '30']]) });

        expect(result.ok).toBe(true);
        expect((result.data.m as Map<string, number>).get('a')).toBe(30);
        expect(typeof (result.data.m as Map<string, number>).get('a')).toBe('number');
    });

    it('returns a Map that is not the input Map and does not alias it', () => {
        let inputMap = new Map([['a', '30']]);
        let result = validate({ m: inputMap });

        expect(result.ok).toBe(true);
        expect(result.data.m).not.toBe(inputMap);

        (result.data.m as Map<string, number>).set('b', 99);
        expect(inputMap.has('b')).toBe(false);
    });

    it('reports an invalid Map value with the key in its path', () => {
        let result = validate({ m: new Map([['a', 'not-a-number']]) });

        expect(result.ok).toBe(false);
        expect(result.errors!.length).toBeGreaterThan(0);
        expect(result.errors![0].path).toContain('a');
    });
});


describe('Set validation builds a fresh, own-value container', async () => {
    let validate = await createValidator(`
        type Data = { s: Set<number> };
        validator.build<Data>();
    `);

    it('coerces values into a fresh Set that is not the input Set', () => {
        let inputSet = new Set(['1', '2']);
        let result = validate({ s: inputSet });

        expect(result.ok).toBe(true);
        expect(result.data.s).not.toBe(inputSet);
        expect([...(result.data.s as Set<number>)]).toEqual([1, 2]);
    });
});


describe('Record validation copies own keys only', () => {
    let poison = '__poison__';

    afterEach(() => {
        delete (Object.prototype as Record<string, unknown>)[poison];
    });

    it('omits an enumerable property inherited from Object.prototype', async () => {
        let validate = await createValidator(`
            type Data = { r: Record<string, number> };
            validator.build<Data>();
        `);

        (Object.prototype as Record<string, unknown>)[poison] = 1;

        let result = validate({ r: { a: 1 } });

        expect(result.ok).toBe(true);
        expect(Object.keys(result.data.r as object)).toEqual(['a']);
    });

    it('places an own __proto__ key via defineProperty without mutating the prototype', async () => {
        let validate = await createValidator(`
            type Data = { r: Record<string, { a: number }> };
            validator.build<Data>();
        `);

        let result = validate({ r: JSON.parse('{"__proto__": {"a": 1}}') });

        expect(result.ok).toBe(true);
        expect(Object.keys(result.data.r as object)).toContain('__proto__');
        expect(Object.getPrototypeOf(result.data.r)).toBe(Object.prototype);
    });
});


describe('Record key type is resolved through brands', () => {
    it('copies entries for a plain string key', async () => {
        let validate = await createValidator(`
            type Data = { r: Record<string, number> };
            validator.build<Data>();
        `);

        let result = validate({ r: { a: 1, b: 2 } });

        expect(result.ok).toBe(true);
        expect(result.data.r).toEqual({ a: 1, b: 2 });
    });

    it('copies entries when the key is a branded string, checking each key against the brand', async () => {
        let validate = await createValidator(`
            type Brand<T, B extends string> = T & { __brand: B };
            type Key = Brand<string, 'Key'>;
            type ErrorType = { push(message: string): void };
            type Data = { r: Record<Key, number> };
            validator.set((value: Key, errors: ErrorType) => { if (value.length !== 1) { errors.push('bad key'); } });
            validator.build<Data>();
        `);

        let result = validate({ r: { a: 1, b: 2 } });

        expect(result.ok).toBe(true);
        expect(result.data.r).toEqual({ a: 1, b: 2 });

        let bad = validate({ r: { a: 1, long: 2 } });

        expect(bad.ok).toBe(false);
        expect(bad.errors).toEqual([{ message: 'bad key', path: 'r.long' }]);
    });

    it('checks a template literal record key against its pattern', async () => {
        let validate = await createValidator(`
            type Data = { r: Record<\`id_\${number}\`, string> };
            validator.build<Data>();
        `);

        expect(validate({ r: { id_1: 'a', id_22: 'b' } }).ok).toBe(true);
        expect(validate({ r: { id_1: 'a', other: 'b' } }).ok).toBe(false);
    });
});


describe('Nullable non-union property short-circuits null (E-P1)', () => {
    it('accepts null without invoking the configured validator', async () => {
        let calls = 0,
            counted = (...args: unknown[]) => {
                let inner = (min as (...a: unknown[]) => (value: unknown, errors: unknown) => void)(...args);

                return (value: unknown, errors: unknown) => {
                    calls++;

                    return inner(value, errors);
                };
            };

        let validate = await build(
            `type Data = { value: number | null };
             const validate = validator.build<Data>({ value: counted(3) });`,
            { counted }
        );

        let result = validate({ value: null });

        expect(result.ok).toBe(true);
        expect(result.data).toEqual({ value: null });
        expect(calls).toBe(0);
    });

    it('still runs the configured validator for a present value', async () => {
        let validate = await build(
            `type Data = { value: number | null };
             const validate = validator.build<Data>({ value: min(3, 'too small') });`,
            { min }
        );

        expect(validate({ value: 5 }).ok).toBe(true);
        expect(validate({ value: 1 }).ok).toBe(false);
    });
});


describe('__proto__ read goes through an own-property probe (validator-proto-property-reads)', () => {
    it('reports an optional __proto__ ABSENT when the input has no own __proto__', async () => {
        let validate = await createValidator(`
            type Data = { a: number; "__proto__"?: { x: number } };
            validator.build<Data>();
        `);

        let result = validate({ a: 1 });

        expect(result.ok).toBe(true);
        expect(Object.keys(result.data)).not.toContain('__proto__');
        expect(Object.getPrototypeOf(result.data)).toBe(Object.prototype);
    });

    it('validates a genuine own __proto__ and places it under an own key', async () => {
        let validate = await createValidator(`
            type Data = { "__proto__"?: { x: number } };
            validator.build<Data>();
        `);

        let result = validate(JSON.parse('{"__proto__":{"x":1}}'));

        expect(result.ok).toBe(true);
        expect(Object.keys(result.data)).toContain('__proto__');
        expect((result.data['__proto__'] as { x: number }).x).toBe(1);
        expect(Object.getPrototypeOf(result.data)).toBe(Object.prototype);
    });

    it('applies a __proto__ default when the input has no own __proto__', async () => {
        let validate = await build(`
            type Data = { "__proto__": number };
            const validate = validator.build<Data>({ "__proto__": ((_v, _e) => {}).default(7) });
        `);

        let result = validate({ a: 1 });

        expect(result.ok).toBe(true);
        expect(result.data['__proto__']).toBe(7);
        expect(Object.getPrototypeOf(result.data)).toBe(Object.prototype);
    });

    it('treats inherited constructor and toString as absent (own-property presence only)', async () => {
        let validate = await createValidator(`
            type Data = { a: number; "constructor"?: { x: number }; "toString"?: { x: number } };
            validator.build<Data>();
        `);

        let result = validate({ a: 1 });

        expect(result.ok).toBe(true);
        expect(Object.keys(result.data)).toEqual(['a']);
        expect(Object.getPrototypeOf(result.data)).toBe(Object.prototype);
    });

    it('validates an own constructor property when the input carries one', async () => {
        let validate = await createValidator(`
            type Data = { "constructor"?: { x: number } };
            validator.build<Data>();
        `);

        let result = validate(JSON.parse('{"constructor":{"x":2}}'));

        expect(result.ok).toBe(true);
        expect(Object.keys(result.data)).toContain('constructor');
        expect((result.data['constructor'] as { x: number }).x).toBe(2);
    });

    it('special-cases PROTO_KEY in BOTH propertyAccess and outputAccess', () => {
        let source = readFileSync(resolve(process.cwd(), 'src/compiler/validator.ts'), 'utf8'),
            bodyOf = (name: string) => {
                let start = source.indexOf(`function ${name}(`),
                    next = source.indexOf('\nfunction ', start + 1);

                return source.slice(start, next === -1 ? undefined : next);
            };

        expect(bodyOf('propertyAccess')).toContain('PROTO_KEY');
        expect(bodyOf('outputAccess')).toContain('PROTO_KEY');
    });
});
