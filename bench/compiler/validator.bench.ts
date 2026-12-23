import { it } from 'vitest';
import { createValidator } from '../../test/utils';


// Setup: create validators outside bench functions (setup cost not measured)

let arrayValidator = await createValidator(`
    type T = { items: number[] };
    validator.build<T>();
`);

let complexValidator = await createValidator(`
    type T = { address: { city: string }; name: string };
    validator.build<T>();
`);

let multiFieldValidator = await createValidator(`
    type T = { active: boolean; age: number; name: string };
    validator.build<T>();
`);

let simpleValidator = await createValidator(`
    type T = { name: string };
    validator.build<T>();
`);

let unionValidator = await createValidator(`
    type T = { status: 'active' | 'inactive' };
    validator.build<T>();
`);


// Test data

let arrayDataInvalid = { items: 'not-an-array' },
    arrayDataValid = { items: [1, 2, 3, 4, 5] },
    complexDataValid = { address: { city: 'NYC' }, name: 'John' },
    multiFieldDataInvalid = { active: 'yes', age: 'thirty', name: 42 },
    multiFieldDataValid = { active: true, age: 30, name: 'John' },
    simpleDataValid = { name: 'John' },
    unionDataValid = { status: 'active' };


it('Validator - Valid Data', async ({ bench }) => {
    await bench.compare(
        bench('validate: simple type', () => {
            simpleValidator(simpleDataValid);
        }),

        bench('validate: multi-field', () => {
            multiFieldValidator(multiFieldDataValid);
        }),

        bench('validate: complex nested', () => {
            complexValidator(complexDataValid);
        }),

        bench('validate: array field', () => {
            arrayValidator(arrayDataValid);
        }),

        bench('validate: union type', () => {
            unionValidator(unionDataValid);
        })
    );
});


it('Validator - Invalid Data (Error Path)', async ({ bench }) => {
    await bench.compare(
        bench('validate: multi-field (all invalid)', () => {
            multiFieldValidator(multiFieldDataInvalid);
        }),

        bench('validate: array (invalid type)', () => {
            arrayValidator(arrayDataInvalid);
        })
    );
});
