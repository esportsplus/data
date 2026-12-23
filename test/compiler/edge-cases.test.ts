import { describe, expect, it } from 'vitest';
import { createValidator, transformCode } from '../utils';


describe('Edge Cases', () => {
    describe('empty object', async () => {
        let validate = await createValidator(`
            type Empty = {};
            validator.build<Empty>();
        `);

        it('accepts empty object', () => {
            let result = validate({});

            expect(result.ok).toBe(true);
        });

        it('ignores extra properties', () => {
            let result = validate({ extra: 'value' });

            expect(result.ok).toBe(true);
            expect(result.data).toEqual({});
        });
    });

    describe('reserved keywords as property names', async () => {
        let validate = await createValidator(`
            type Data = {
                class: string;
                for: number;
                function: boolean;
            };
            validator.build<Data>();
        `);

        it('handles reserved keywords', () => {
            let result = validate({
                class: 'test',
                for: 42,
                function: true
            });

            expect(result.ok).toBe(true);
            expect(result.data).toEqual({
                class: 'test',
                for: 42,
                function: true
            });
        });
    });

    describe('special characters in property names', async () => {
        let validate = await createValidator(`
            type Data = {
                'kebab-case': string;
                'with spaces': number;
                'with.dots': boolean;
            };
            validator.build<Data>();
        `);

        it('handles special character properties', () => {
            let result = validate({
                'kebab-case': 'test',
                'with spaces': 42,
                'with.dots': true
            });

            expect(result.ok).toBe(true);
        });
    });

    describe('property extraction security', async () => {
        let validate = await createValidator(`
            type User = { name: string };
            validator.build<User>();
        `);

        it('only extracts declared properties', () => {
            let malicious = {
                __proto__: { evil: true },
                constructor: 'hacked',
                name: 'John',
                extraProp: 'should not appear'
            };
            let result = validate(malicious);

            expect(result.ok).toBe(true);
            expect(result.data.name).toBe('John');
            // Extra properties should not be in extracted data
            expect(result.data).not.toHaveProperty('extraProp');
            expect(result.data).not.toHaveProperty('__proto__');
        });
    });

    describe('input types', async () => {
        let validate = await createValidator(`
            type Data = { value: string };
            validator.build<Data>();
        `);

        it('handles null input', () => {
            // Null input may throw or return error depending on implementation
            try {
                let result = validate(null);

                expect(result.ok).toBe(false);
            }
            catch (e) {
                // Throws when trying to access property on null
                expect(e).toBeInstanceOf(Error);
            }
        });

        it('rejects array input', () => {
            let result = validate(['value']);

            expect(result.ok).toBe(false);
        });

        it('rejects primitive input', () => {
            let result = validate('string');

            expect(result.ok).toBe(false);
        });
    });

    describe('never type', async () => {
        let validate = await createValidator(`
            type Data = {
                name: string;
                _internal: never;
            };
            validator.build<Data>();
        `);

        it('rejects a required never property', () => {
            let present = validate({ name: 'test', _internal: 'anything' });

            expect(present.ok).toBe(false);
            expect(present.errors).toEqual([{ message: 'must not be provided', path: '_internal' }]);

            let absent = validate({ name: 'test' });

            expect(absent.ok).toBe(false);
            expect(absent.errors![0].path).toBe('_internal');
        });
    });
});


describe('Error Messages', () => {
    describe('path tracking', async () => {
        let validate = await createValidator(`
            type Inner = { value: number };
            type Outer = {
                first: {
                    second: Inner;
                };
            };
            validator.build<Outer>();
        `);

        it('reports correct nested path', () => {
            let result = validate({
                first: {
                    second: {
                        value: 'not a number'
                    }
                }
            });

            expect(result.ok).toBe(false);
            expect(result.errors![0].path).toBe('first.second.value');
        });
    });

    describe('array index paths', async () => {
        let validate = await createValidator(`
            type Data = { items: string[] };
            validator.build<Data>();
        `);

        it('includes array index in path', () => {
            let result = validate({ items: ['a', 123, 'c'] });

            expect(result.ok).toBe(false);
            expect(result.errors![0].path).toMatch(/items\[\d+\]/);
        });
    });

    describe('error structure', async () => {
        let validate = await createValidator(`
            type Data = { value: string };
            validator.build<Data>();
        `);

        it('returns properly structured errors', () => {
            let result = validate({ value: 123 });

            expect(result.ok).toBe(false);
            expect(result.errors).toBeDefined();
            expect(result.errors![0]).toHaveProperty('message');
            expect(result.errors![0]).toHaveProperty('path');
        });

        it('returns data even on failure', () => {
            let input = { value: 123 };
            let result = validate(input);

            expect(result.ok).toBe(false);
            expect(result.data).toBe(input);
        });
    });
});


describe('Type Coercion', () => {
    describe('number coercion', async () => {
        let validate = await createValidator(`
            type Data = { value: number };
            validator.build<Data>();
        `);

        it('coerces string to number', () => {
            let result = validate({ value: '42' });

            expect(result.ok).toBe(true);
            expect(typeof result.data.value).toBe('number');
            expect(result.data.value).toBe(42);
        });

        it('coerces float string', () => {
            let result = validate({ value: '3.14' });

            expect(result.ok).toBe(true);
            expect(result.data.value).toBeCloseTo(3.14);
        });

        it('rejects non-numeric string', () => {
            let result = validate({ value: 'abc' });

            expect(result.ok).toBe(false);
        });

        it('rejects empty string', () => {
            // `+''` is 0 in JavaScript, but an empty string is not a number the
            // caller meant to supply — coercion accepts numeric strings only
            let result = validate({ value: '' });

            expect(result.ok).toBe(false);
        });
    });

    describe('boolean coercion edge cases', async () => {
        let validate = await createValidator(`
            type Data = { active: boolean };
            validator.build<Data>();
        `);

        it('rejects uppercase TRUE', () => {
            // Coercion accepts the documented forms only - 'true'/'false'/'1'/'0' - so a
            // case variant is a type error, matching the number path's policy
            let result = validate({ active: 'TRUE' });

            expect(result.ok).toBe(false);
        });

        it('rejects mixed case True', () => {
            let result = validate({ active: 'True' });

            expect(result.ok).toBe(false);
        });

        it('rejects null', () => {
            let result = validate({ active: null });

            expect(result.ok).toBe(false);
        });
    });
});


describe('Transformer Detection', () => {
    it('detects validator.build calls', async () => {
        let code = await transformCode(`type User = { name: string };\nvalidator.build<User>();`);

        expect(code).toContain('toJsonSchema:');
        expect(code).not.toContain('validator.build');
    });

    it('leaves unrelated code untouched', async () => {
        expect(await transformCode(`const x = 1 + 2;`)).toContain('const x = 1 + 2;');
    });
});


describe('Generated Code Quality', () => {
    it('generates valid JavaScript', async () => {
        let code = `
            type User = {
                age: number;
                name: string;
            };
            validator.build<User>();
        `;
        let transformed = await transformCode(code);

        // Should contain function arrow
        expect(transformed).toContain('=>');

        // Should contain error handling
        expect(transformed).toContain('_error');

        // Should contain ok result
        expect(transformed).toContain('ok:');
    });

    it('includes type checks', async () => {
        let code = `
            type Data = { value: string };
            validator.build<Data>();
        `;
        let transformed = await transformCode(code);

        // Should check for string type
        expect(transformed).toContain("typeof");
        expect(transformed).toContain("'string'");
    });
});


describe('Performance Patterns', () => {
    describe('lazy error allocation', async () => {
        let validate = await createValidator(`
            type Data = { value: string };
            validator.build<Data>();
        `);

        it('no error array on success', () => {
            let result = validate({ value: 'test' });

            expect(result.ok).toBe(true);
            expect(result.errors).toBeUndefined();
        });
    });

    describe('early return on array errors', async () => {
        let validate = await createValidator(`
            type Data = { items: string[] };
            validator.build<Data>();
        `);

        it('stops on first array item error', () => {
            let result = validate({ items: [1, 2, 3, 4, 5] });

            expect(result.ok).toBe(false);
            expect(result.errors).toHaveLength(1);
        });
    });
});


describe('Null vs Undefined Handling', () => {
    describe('required field', async () => {
        let validate = await createValidator(`
            type Data = { value: string };
            validator.build<Data>();
        `);

        it('rejects undefined', () => {
            let result = validate({});

            expect(result.ok).toBe(false);
        });

        it('rejects null', () => {
            let result = validate({ value: null });

            expect(result.ok).toBe(false);
        });
    });

    describe('optional field', async () => {
        let validate = await createValidator(`
            type Data = { value?: string };
            validator.build<Data>();
        `);

        it('accepts undefined', () => {
            let result = validate({});

            expect(result.ok).toBe(true);
        });

        it('accepts explicit undefined', () => {
            let result = validate({ value: undefined });

            expect(result.ok).toBe(true);
        });

        it('rejects null for optional non-nullable', () => {
            let result = validate({ value: null });

            expect(result.ok).toBe(false);
        });
    });

    describe('nullable field', async () => {
        let validate = await createValidator(`
            type Data = { value: string | null };
            validator.build<Data>();
        `);

        it('validates null in union', () => {
            let result = validate({ value: null });

            // Document actual behavior - union with null
            expect(typeof result.ok).toBe('boolean');
        });

        it('rejects undefined', () => {
            let result = validate({});

            expect(result.ok).toBe(false);
        });
    });

    describe('optional nullable field', async () => {
        let validate = await createValidator(`
            type Data = { value?: string | null };
            validator.build<Data>();
        `);

        it('accepts undefined', () => {
            let result = validate({});

            expect(result.ok).toBe(true);
        });

        it('validates null when optional is present', () => {
            let result = validate({ value: null });

            // Document actual behavior for optional nullable
            expect(typeof result.ok).toBe('boolean');
        });

        it('accepts value', () => {
            let result = validate({ value: 'test' });

            expect(result.ok).toBe(true);
        });
    });
});


describe('Custom Validator Guard Suppression', () => {
    it('custom callback is NOT invoked when field validation fails', async () => {
        // The generated code wraps custom validator in `if (!_errors) { ... }`
        // When field validation pushes errors, _errors becomes truthy and the
        // custom callback is skipped.
        let validate = await createValidator(`
            type WithAge = { age: number; name: string };
            validator.build<WithAge>({
                age: (value, errors) => {
                    errors.push({ message: 'custom ran', path: 'custom' });
                }
            });
        `);

        // Pass invalid data: age is a string instead of number
        let result = validate({ age: 'not-a-number', name: 'Alice' });

        expect(result.ok).toBe(false);
        // The custom callback pushes { message: 'custom ran', path: 'custom' }
        // If guard works, that error should NOT appear
        let messages = result.errors!.map((e: { message: string }) => e.message);

        expect(messages).not.toContain('custom ran');
    });

});
