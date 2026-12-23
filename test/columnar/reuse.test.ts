import { describe, expect, it } from 'vitest';
import { codec, createCache, table } from '../../src/index';
import { normalize, random, records } from './support';


// Decoders keep node trees, scratch vectors and strings from earlier messages. What one message
// left behind must never show in another.

type Row = Record<string, unknown>;


function fresh() {
    return codec({ cache: createCache() });
}

function list<T>(count: number, row: (i: number) => T): T[] {
    return Array.from({ length: count }, (_, i) => row(i));
}


describe('state kept between messages', () => {
    it('reads each message with its own dictionary', () => {
        let c = fresh(),
            words = ['red', 'blue', 'grün', '', 'a much longer entry than the others'],
            messages = list(60, (m) => list(20 + m, (i) => ({ id: m * 100 + i, team: words[(i + m) % (1 + m % 5)], zone: 'z' + (m >> 3) }))),
            encoded = messages.map((rows) => c.encode(rows));

        for (let pass = 0; pass < 2; pass++) {
            for (let i = 0; i < messages.length; i++) {
                expect(normalize(c.decode(encoded[i]!))).toStrictEqual(normalize(messages[i]));
            }
        }
    });

    it('tells apart trees that begin alike', () => {
        let c = fresh(),
            r = random(7),
            // Same first key and column count, so these compete for the same place.
            messages = list(12, (k) => list(18, (i) => ({ id: i, ['k' + k]: k % 2 ? 's' + (i % 3) : r() * 100, last: i % 2 === 0 }))),
            encoded = messages.map((rows) => c.encode(rows));

        for (let i = 0; i < 200; i++) {
            let pick = Math.floor(r() * messages.length);

            expect(normalize(c.decode(encoded[pick]!))).toStrictEqual(normalize(messages[pick]));
        }
    });

    it('does not carry nulls and missing keys over', () => {
        let c = fresh(),
            shape = (i: number, hole: boolean): Row => ({ at: hole ? null : new Date(i), on: hole ? null : i % 2 === 0, side: hole ? null : 'side' + (i % 2), ...(hole ? {} : { x: i / 4 }) }),
            messages = list(8, (m) => list(40, (i) => shape(i, m % 2 === 1 && i % 3 === 0)));

        for (let rows of [...messages, ...messages]) {
            expect(normalize(c.decode(c.encode(rows)))).toStrictEqual(normalize(rows));
        }
    });

    it('keeps results intact while later messages are decoded', () => {
        let c = fresh(),
            numbers = list(100, (i) => i / 8),
            rows = list(100, (i) => ({ a: i / 8, b: [i, i + 0.5], c: { d: i * 3 } })),
            first = c.decode(c.encode(numbers)),
            second = c.decode(c.encode(rows));

        for (let i = 0; i < 50; i++) {
            c.decode(c.encode(list(100, (j) => -j - i)));
            c.decode(c.encode(list(100, (j) => ({ a: -j, b: [i, j], c: { d: 0.25 } }))));
        }

        expect(first).toStrictEqual(numbers);
        expect(normalize(second)).toStrictEqual(normalize(rows));
    });

    it('survives a getter that encodes and decodes lists itself', () => {
        let c = fresh(),
            inner = list(64, (i) => ({ v: i * 1.5, w: 'w' + (i % 4) })),
            rows = list(32, (i) => Object.defineProperty({ a: i / 2 } as Row, 'b', {
                enumerable: true,
                get: () => (c.decode<Row[]>(c.encode(inner))[i]!['v'] as number) + i,
            }));

        expect(normalize(c.decode(c.encode(rows)))).toStrictEqual(normalize(list(32, (i) => ({ a: i / 2, b: i * 2.5 }))));
    });

    it('returns to a clean state after a corrupt message', () => {
        let c = fresh(),
            r = random(3),
            rows = records(r, 40, true),
            good = c.encode(rows);

        for (let i = 0; i < 500; i++) {
            let bad = new Uint8Array(good);

            bad[Math.floor(r() * bad.length)] = Math.floor(r() * 256);

            try {
                c.decode(bad);
            }
            catch (error) {
                expect(String(error)).toContain('@esportsplus/data');
            }
        }

        expect(normalize(c.decode(good))).toStrictEqual(normalize(rows));
    });

    it('leaves the rest of a caller-owned array alone', () => {
        let into = new Float64Array(1024).fill(-1),
            t = table.open<{ n: number }>(table.encode(list(40, (i) => ({ n: i * 3 }))));

        t.numbers('n', into);

        expect([...into.subarray(0, 40)]).toStrictEqual(list(40, (i) => i * 3));
        expect(into.subarray(40).every((value) => value === -1)).toBe(true);
    });
});


describe('generated record readers', () => {
    it('follow fields whose type, width or shape changes', () => {
        let c = fresh(),
            values = [1, 200, 70_000, -5, -70_000, 2 ** 40, -(2 ** 40), 1.25, 1234.5, -0.001, Math.PI, 2 ** 60, -0, NaN, 'x', 'status', 'status', 'ünï', 'n'.repeat(40), '', true, null, { a: 1 }, { b: 2 }, [1, 'two']],
            steady = c.encode({ v: 1, w: 'status', x: { a: 1 }, y: 1_766_400_000_000 });

        for (let i = 0; i < 40; i++) {
            c.decode(steady);
        }

        for (let v of [...values, ...values]) {
            for (let input of [{ v, w: 'status', x: { a: 1 }, y: 1 }, { v: 1, w: v, x: v, y: v }]) {
                expect(normalize(c.decode(c.encode(input)))).toStrictEqual(normalize(input));
            }
        }
    });

    it('keep apart strings that share their ends', () => {
        let c = fresh(),
            names = ['abcd1234wxyz', 'abcd9234wxyz', 'abcd12345wxyz', 'abcdwxyz', 'abcdxyz', 'abcd', 'abcd\0', 'é234', 'è234'];

        for (let i = 0; i < 400; i++) {
            let name = names[(i * 7) % names.length]!;

            expect(c.decode<{ name: string }>(c.encode({ name })).name).toBe(name);
        }
    });

    it('report a message cut short at any point', () => {
        let c = fresh(),
            value = { a: 300, b: 'a string that is longer than sixteen bytes', c: { d: -70_000, e: 'x' }, f: 1.25, g: true, h: Math.PI },
            whole = c.encode(value),
            // Bytes of a neighbouring value behind the end must not complete it.
            padded = new Uint8Array(whole.length * 2).fill(1);

        for (let i = 0; i < 40; i++) {
            c.decode(whole);
        }

        padded.set(whole);

        for (let length = 1; length < whole.length; length++) {
            expect(() => c.decode(whole.slice(0, length))).toThrow('@esportsplus/data');
            expect(() => c.decode(Buffer.from(whole).subarray(0, length))).toThrow('@esportsplus/data');
            expect(() => c.decode(padded, length)).toThrow('@esportsplus/data');
        }
    });
});


describe('Buffer', () => {
    it('comes back as a Buffer and a Uint8Array as a Uint8Array', () => {
        let c = fresh(),
            check = (value: unknown, expected: Uint8Array) => {
                expect(Object.getPrototypeOf(value)).toBe(Object.getPrototypeOf(expected));
                expect(value).toStrictEqual(expected);
            };

        for (let bytes of [Buffer.from('héllo'), new Uint8Array([1, 2, 3]), Buffer.alloc(0)]) {
            let rows = c.decode<{ b: Uint8Array; i: number }[]>(c.encode(list(20, (i) => ({ b: bytes, i }))));

            check(c.decode(c.encode(bytes)), bytes);
            check(c.decode<{ b: Uint8Array }>(c.encode({ b: bytes })).b, bytes);
            check(c.extractField(c.encode({ b: bytes }), 'b'), bytes);
            check(rows[19]!.b, bytes);
        }

        expect(c.decode<Buffer>(c.encode(Buffer.from('héllo'))).toString()).toBe('héllo');
    });

    it('is a copy', () => {
        let c = fresh(),
            source = c.encode(Buffer.from('abc')),
            out = c.decode<Buffer>(source);

        source.fill(0);

        expect(out.toString()).toBe('abc');
    });
});
