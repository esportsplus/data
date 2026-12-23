import { it } from 'vitest';
import { transformCode } from '../../test/utils';


it('Compile - Validator', async ({ bench }) => {
    await bench.compare(
        bench('compile: simple type', async () => {
            await transformCode(`
                type T = { name: string };
                validator.build<T>();
            `);
        }),

        bench('compile: complex type (6 fields)', async () => {
            await transformCode(`
                type T = { active: boolean; age: number; email: string; name: string; score: number; tags: string[] };
                validator.build<T>();
            `);
        }),

        bench('compile: nested type', async () => {
            await transformCode(`
                type T = { address: { city: string; zip: string }; name: string };
                validator.build<T>();
            `);
        })
    );
});
