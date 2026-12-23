import { describe, expect, it } from 'vitest';
import { codec, createCache } from '../../src/sbc';


// An inline `{ schema: [...] }` is a new array on every call.
describe('inline schema hints', () => {
    it('register one schema however many literals describe it', () => {
        let c = codec({ cache: createCache() }),
            sizes = new Set<number>();

        for (let i = 0; i < 50; i++) {
            let encoded = c.encode({ a: i, b: 'x' }, { schema: [{ name: 'a', type: 'uint8' }, { name: 'b', type: 'string' }] });

            expect(c.decode(encoded)).toEqual({ a: i, b: 'x' });
            sizes.add(c.serializeRegistry().length);
        }

        expect(sizes.size).toBe(1);
    });

    it('resolve the same schema whatever order the fields are listed in', () => {
        let c = codec({ cache: createCache() }),
            sorted = c.encode({ a: 1, b: 'x' }, { schema: [{ name: 'a', type: 'uint8' }, { name: 'b', type: 'string' }] });

        for (let i = 0; i < 3; i++) {
            expect(c.encode({ a: 1, b: 'x' }, { schema: [{ name: 'b', type: 'string' }, { name: 'a', type: 'uint8' }] })).toEqual(sorted);
        }
    });

    it('stay correct when more distinct literals are in use than are remembered', () => {
        let c = codec({ cache: createCache() });

        for (let i = 0; i < 100; i++) {
            let name = 'f' + (i % 40);

            expect(c.decode(c.encode({ [name]: i }, { schema: [{ name, type: 'uint8' }] }))).toEqual({ [name]: i });
        }
    });
});
