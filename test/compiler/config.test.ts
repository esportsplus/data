import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { coordinator, languageService } from '@esportsplus/typescript/compiler';
import { describe, expect, it } from 'vitest';
import plugin from '../../src/compiler/index';
import { max, min } from '../../src/validators';
import { trim } from '../../src/transformers';
import { evaluate, transformCode, transformProject } from '../utils';
import type { ValidatorConfig } from '../../src/types';


type Result = { data: unknown; errors?: Array<{ message: string; path: string }>; ok: boolean };

type Validator = (input: unknown) => Result | Promise<Result>;


// The generated validator references module-level hoisted consts (`const v_… = min(…)`)
// that `createValidator` in test/utils.ts strips away, so config suites execute the FULL
// emitted module: drop the TS-only import/type lines, inject the config factories the
// hoisted consts call, and return the assigned `validate` binding.
async function build(source: string, injected: Record<string, unknown> = {}): Promise<Validator> {
    let body = (await transformCode(source))
            .split('\n')
            .filter((line) => !/^\s*import\b/.test(line) && !/^\s*type\b/.test(line))
            .join('\n');

    return evaluate(`${body}\nreturn validate.validate;`, injected) as Validator;
}

// Same eval strategy as build(), but compiled against the REAL project program (transformProject)
// so an imported factory's declared return type resolves — the only way a built-in transformer such
// as trim() is classified as a transformer rather than degrading to an assertion. The fixture must
// carry its own imports; they are dropped before eval and the factories are injected instead.
async function buildProject(source: string, injected: Record<string, unknown> = {}): Promise<Validator> {
    let body = (await transformProject(source))
            .split('\n')
            .filter((line) => !/^\s*import\b/.test(line) && !/^\s*type\b/.test(line) && !/^\s*export\b/.test(line))
            .join('\n');

    return evaluate(`${body}\nreturn validate.validate;`, injected) as Validator;
}

function messages(result: Result): string[] {
    return (result.errors ?? []).map((error) => error.message);
}


describe('validator.build config pipeline', () => {
    describe('single-fn config', () => {
        it('rejects short input with the custom message (the dead-config repro now fails)', async () => {
            let validate = await build(
                `type User = { name: string };
                 const validate = validator.build<User>({ name: min(5, 'too short') });`,
                { min }
            );

            let invalid = validate({ name: 'ab' }) as Result;

            expect(invalid.ok).toBe(false);
            expect(invalid.errors).toEqual([{ message: 'too short', path: 'name' }]);
        });

        it('accepts input that satisfies the configured validator', async () => {
            let validate = await build(
                `type User = { name: string };
                 const validate = validator.build<User>({ name: min(5, 'too short') });`,
                { min }
            );

            let valid = validate({ name: 'abcdef' }) as Result;

            expect(valid.ok).toBe(true);
            expect(valid.data).toEqual({ name: 'abcdef' });
        });

        it('does not run the config validator when the structural check already failed', async () => {
            let validate = await build(
                `type User = { name: string };
                 const validate = validator.build<User>({ name: min(5, 'too short') });`,
                { min }
            );

            let invalid = validate({ name: 123 }) as Result;

            expect(invalid.ok).toBe(false);
            expect(messages(invalid)).toEqual(['must be a string']);
        });
    });

    describe('array config', () => {
        it('runs the factory validators and reports the one that fails', async () => {
            let validate = await build(
                `type User = { name: string };
                 const validate = validator.build<User>({ name: [min(2, 'too short'), max(4, 'too long')] });`,
                { max, min }
            );

            expect(messages(validate({ name: 'a' }) as Result)).toEqual(['too short']);
            expect(messages(validate({ name: 'abcdef' }) as Result)).toEqual(['too long']);
            expect((validate({ name: 'abc' }) as Result).ok).toBe(true);
        });

        it('invokes every validator in declaration order', async () => {
            let validate = await build(
                `type User = { name: string };
                 const validate = validator.build<User>({ name: [(value, errors) => errors.push('first'), (value, errors) => errors.push('second')] });`
            );

            let result = validate({ name: 'x' }) as Result;

            expect(result.ok).toBe(false);
            expect(messages(result)).toEqual(['first', 'second']);
        });
    });

    describe('inline arrow config', () => {
        it('pushes its error attributed to the property path', async () => {
            let validate = await build(
                `type User = { email: string };
                 const validate = validator.build<User>({ email: (value, errors) => { if (!value.includes('@')) errors.push('bad email'); } });`
            );

            let invalid = validate({ email: 'nope' }) as Result;

            expect(invalid.ok).toBe(false);
            expect(invalid.errors).toEqual([{ message: 'bad email', path: 'email' }]);
            expect((validate({ email: 'a@b.com' }) as Result).ok).toBe(true);
        });
    });

    describe('async arrow config', () => {
        it('yields an async validator that awaits and fails', async () => {
            let source = `type User = { email: string };
                 const validate = validator.build<User>({ email: async (value, errors) => { let taken = await check(value); if (taken) errors.push('taken'); } });`,
                validate = await build(source, { check: async (value: unknown) => value === 'dup@x.com' });

            expect(await transformCode(source)).toContain('async (_input)');

            let pending = validate({ email: 'dup@x.com' });

            expect(pending).toBeInstanceOf(Promise);

            let invalid = await pending;

            expect(invalid.ok).toBe(false);
            expect(invalid.errors).toEqual([{ message: 'taken', path: 'email' }]);

            let valid = await validate({ email: 'new@x.com' });

            expect(valid.ok).toBe(true);
        });
    });

    describe('module-eval semantics', () => {
        it('calls each config factory exactly once, at module eval and never per validation', async () => {
            let calls = 0,
                counted = (...args: unknown[]) => {
                    calls++;

                    return (min as (...a: unknown[]) => unknown)(...args);
                };

            let validate = await build(
                `type User = { name: string };
                 const validate = validator.build<User>({ name: counted(3, 'short') });`,
                { counted }
            );

            expect(calls).toBe(1);

            void validate({ name: 'ab' });
            void validate({ name: 'abcd' });

            expect(calls).toBe(1);
        });
    });

    describe('transformers', () => {
        it('runs a transformer before an assertion listed ahead of it', async () => {
            let validate = await build(
                `type User = { name: string };
                 const validate = validator.build<User>({ name: [max(2, 'too long'), (value) => typeof value === 'string' ? value.trim() : value] });`,
                { max }
            );

            let result = validate({ name: '  hi  ' }) as Result;

            expect(result.ok).toBe(true);
            expect(result.data).toEqual({ name: 'hi' });
        });

        it('applies an inline arrow transformer to the output', async () => {
            let validate = await build(
                `type User = { name: string };
                 const validate = validator.build<User>({ name: (value) => typeof value === 'string' ? value.toUpperCase() : value });`
            );

            let result = validate({ name: 'abc' }) as Result;

            expect(result.ok).toBe(true);
            expect(result.data).toEqual({ name: 'ABC' });
        });

        it('awaits an async transformer and assigns its result', async () => {
            let source = `type User = { name: string };
                 const validate = validator.build<User>({ name: async (value) => { await tick(); return typeof value === 'string' ? value.trim() : value; } });`,
                validate = await build(source, { tick: async () => {} });

            expect(await transformCode(source)).toContain('async (_input)');

            let result = await validate({ name: '  hi  ' });

            expect(result.ok).toBe(true);
            expect(result.data).toEqual({ name: 'hi' });
        });

        it('ignores a transformer return when the transformer pushed an error', async () => {
            let validate = await build(
                `type User = { name: string };
                 const validate = validator.build<User>({ name: (value, errors) => { errors.push('bad'); return 'REPLACED'; } });`
            );

            let result = validate({ name: 'keep' }) as Result;

            expect(result.ok).toBe(false);
            expect(result.errors).toEqual([{ message: 'bad', path: 'name' }]);
            expect(result.data).toEqual({ name: 'keep' });
        });

        it('accepts a mix of Transformer and ValidatorFunction in one array', () => {
            let config: ValidatorConfig<{ name: string }> = {
                name: [(value, errors) => { if (!value) { errors.push('empty'); } }, (value) => value.trim()]
            };

            expect(Array.isArray(config.name)).toBe(true);
        });

        it('classifies and applies the built-in trim() transformer end-to-end', async () => {
            let validate = await buildProject(
                `import { validator } from '@esportsplus/data';
                 import { trim } from './transformers';
                 type User = { name: string };
                 const validate = validator.build<User>({ name: trim() });`,
                { trim }
            );

            let result = validate({ name: '  spaced  ' }) as Result;

            expect(result.ok).toBe(true);
            expect(result.data).toEqual({ name: 'spaced' });
        });

        it('runs the built-in trim() transformer before an assertion listed ahead of it', async () => {
            let validate = await buildProject(
                `import { validator } from '@esportsplus/data';
                 import { trim } from './transformers';
                 type User = { name: string };
                 const validate = validator.build<User>({ name: [max(2, 'too long'), trim()] });`,
                { max, trim }
            );

            let result = validate({ name: '  hi  ' }) as Result;

            expect(result.ok).toBe(true);
            expect(result.data).toEqual({ name: 'hi' });
        });
    });

    describe('config scope', () => {
        // The bound lives in another file of the project, where neither its position nor its order says
        // anything about the module being compiled
        it('accepts a constant declared in another file', async () => {
            let root = mkdtempSync(join(process.cwd(), '.fixture-scope-')).replace(/\\/g, '/'),
                file = root + '/user.ts',
                source = `import { validator } from '@esportsplus/data';
                    import { max } from '@esportsplus/data/validators';
                    type User = { age: number };
                    export const validate = validator.build<User>({ age: max(LIMIT, 'too old') });`;

            writeFileSync(root + '/globals.d.ts', 'declare const LIMIT: number;\n');
            writeFileSync(file, source);
            writeFileSync(root + '/tsconfig.json', JSON.stringify({
                compilerOptions: { module: 'esnext', moduleResolution: 'bundler', strict: true, target: 'esnext', types: [] },
                files: ['./globals.d.ts', './user.ts']
            }));

            let lease = await languageService.update(root + '/tsconfig.json', file, source);

            try {
                let result = await coordinator.transform(
                    [plugin], source, (await lease.program.getSourceFile(file))!, { checker: lease.checker, program: lease.program }, root, new Map()
                );

                expect(result.code).toMatch(/const \w+ = max\(LIMIT, 'too old'\);/);
            }
            finally {
                lease.release();
                await languageService.dispose(root + '/tsconfig.json');
                rmSync(root, { force: true, recursive: true });
            }
        });
    });

    describe('async derivation from config AST, not regex', () => {
        it('emits a NON-async validator for every built-in, `email()` and `url()` included', async () => {
            let code = await transformProject(
                `import { validator } from '@esportsplus/data';
                 import { date, email, hash, iso, url, uuid } from './validators';
                 type User = { at: string; born: Date; digest: string; id: string; mail: string; site: string };
                 const validate = validator.build<User>({
                     at: iso.date(), born: date.past(), digest: hash.md5(), id: uuid(), mail: email(), site: url()
                 });`
            );

            expect(code).toContain('(_input) =>');
            expect(code).not.toContain('async');
        });

        it('emits a NON-async validator when config text merely mentions await', async () => {
            let code = await transformCode(
                `type User = { name: string };
                 const validate = validator.build<User>({ name: min(5, 'await your turn') });`
            );

            expect(code).not.toContain('async (_input)');
        });

        it('emits a NON-async validator for a config-free build', async () => {
            let code = await transformCode(
                `type User = { name: string };
                 validator.build<User>();`
            );

            expect(code).not.toContain('async');
        });
    });
});
