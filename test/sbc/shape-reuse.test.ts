import { describe, expect, it } from 'vitest';
import { codec, createCache } from '../../src/sbc';


describe('schema reuse', () => {
    it('a value the known schema cannot hold still gets its own', () => {
        let c = codec({ cache: createCache() });

        c.encode({ a: 1, b: 'x' });

        for (let value of [{ b: 'x', a: 300 }, { b: 5, a: 1 }, { b: 'y', a: -1 }, { b: 'x', a: null }]) {
            expect(c.decode(c.encode(value))).toEqual(value);
        }
    });
});
