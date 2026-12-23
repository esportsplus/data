import { describe, expect, it } from 'vitest';
import { codec, createCache } from '../../src/sbc';
import { normalize, random, records, value } from './support';


type Any = ReturnType<typeof codec>;


function fresh(): Any {
    return codec({ cache: createCache() });
}


describe('codec with columns', () => {
    it('round-trips arbitrary values', () => {
        let compact = fresh();

        for (let seed = 0; seed < 600; seed++) {
            let r = random(seed),
                input = (seed % 3 === 0 ? { items: records(r, Math.floor(r() * 40), seed % 2 === 0), tail: value(r, 2) } : seed % 3 === 1 ? records(r, Math.floor(r() * 40), true) : value(r, 4)) as never;

            try {
                let encoded = compact.encode(input);

                expect(normalize(compact.decode(encoded))).toStrictEqual(normalize(input));
                expect(compact.computeSize(input)).toBe(encoded.length);
                expect(normalize(compact.decodeAt(new Uint8Array([9, ...encoded]), 1))).toStrictEqual(normalize(compact.decode(encoded)));
            }
            catch (cause) {
                throw new Error('seed ' + seed, { cause });
            }
        }
    });

    it('small records still support extractField', () => {
        let c = fresh(),
            encoded = c.encode({ a: true });

        expect(encoded.length).toBeLessThan(9);
        expect(c.extractField(encoded, 'a')).toBe(true);
    });

    it('grows its buffer for large messages', () => {
        let c = fresh(),
            rows = Array.from({ length: 20000 }, (_, i) => ({ blob: 'z'.repeat(i % 90) + i, i }));

        expect(normalize(c.decode(c.encode({ note: 'x'.repeat(70000), rows })))).toStrictEqual(normalize({ note: 'x'.repeat(70000), rows }));
    });

    it('truncated and corrupted frames throw', () => {
        let c = fresh(),
            r = random(3),
            encoded = c.encode({ rows: records(r, 200, true), v: 1.5, when: new Date(5) });

        for (let i = 0; i < encoded.length; i += 7) {
            expect(() => c.decode(encoded.slice(0, i))).toThrow();
        }

        for (let i = 0; i < 1000; i++) {
            let copy = new Uint8Array(encoded);

            copy[Math.floor(r() * copy.length)] = r() * 256;

            try {
                c.decode(copy);
            }
            catch (error) {
                expect(error).toBeInstanceOf(Error);
            }
        }
    });

    it('maxCells bounds what a message may expand to', () => {
        let rows = Array.from({ length: 5000 }, () => ({ a: 1, b: 2 })),
            encoded = fresh().encode(rows);

        expect(() => codec({ maxCells: 1000 }).decode(encoded)).toThrow('maxCells');
    });
});
