import { describe, expect, it } from 'vitest';
import { codec, createCache, SchemaMissError } from '../../src/sbc';
import { normalize, random, records, value } from '../columnar/support';


type Codec = ReturnType<typeof codec>;


function fresh(options: Parameters<typeof codec>[0] = {}): Codec {
    return codec({ cache: createCache(), ...options });
}

function hex(bytes: Uint8Array): string {
    return Buffer.from(bytes).toString('hex');
}

function times<T>(count: number, make: (index: number) => T): T[] {
    return Array.from({ length: count }, (_, i) => make(i));
}


describe('wire format', () => {
    // The format reference. A change here breaks stored data and mixed-version peers.
    let c = fresh(),
        cases: [string, unknown, string][] = [
            ['null', null, 'c0'],
            ['undefined', undefined, 'c0'],
            ['false', false, 'c1'],
            ['true', true, 'c2'],
            ['0', 0, '00'],
            ['127', 127, '7f'],
            ['128', 128, 'd000'],
            ['383', 383, 'd0ff'],
            ['384', 384, 'd10003'],
            ['-1', -1, 'ce00'],
            ['-256', -256, 'ceff'],
            ['-257', -257, 'd10102'],
            ['70000', 70000, 'd2e02202'],
            ['a millisecond timestamp', 1766400000000, 'd400004a8b3603'],
            ['-0', -0, 'c800000080'],
            ['1.5', 1.5, 'd61e'],
            ['64250.57', 64250.57, 'ddc213c4'],
            ['0.1 + 0.2', 0.1 + 0.2, 'c7343333333333d33f'],
            ['a float32', Math.fround(0.1), 'c8cdcccc3d'],
            ['NaN', NaN, 'c7000000000000f87f'],
            ['""', '', '80'],
            ['"hi"', 'hi', '826869'],
            ['"é"', 'é', '82c3a9'],
            ['64 characters', 'a'.repeat(64), 'c340' + '61'.repeat(64)],
            ['5n', 5n, 'c605'],
            ['2n ** 62n', 2n ** 62n, 'ff000000000000000040'],
            ['Date', new Date(5), 'cc05'],
            ['Uint8Array', new Uint8Array([1, 2]), 'c4020102'],
            ['Uint16Array', new Uint16Array([1, 2]), 'c5070401000200'],
            ['[1, "a"]', [1, 'a'], 'c902018161'],
            ['{}', {}, 'ff0100'],
            ['{ a: 1 }', { a: 1 }, 'ca78f1998e01'],
            ['two records', [{ a: 1 }, { a: 2 }], 'cb0278f1998e0102'],
        ];

    for (let [name, input, bytes] of cases) {
        it(name, () => {
            expect(hex(c.encode(input as never))).toBe(bytes);
            expect(c.decode(c.encode(input as never))).toEqual(input === undefined ? null : input);
        });
    }

    it('numbers survive exactly at every boundary', () => {
        let edges = [2 ** 15, 2 ** 23, 2 ** 31, 2 ** 32, 2 ** 46, 2 ** 47, 2 ** 48, 2 ** 51, 2 ** 52, 2 ** 53];

        for (let edge of [...edges, ...edges.map((n) => n / 100), ...edges.map((n) => n / 1e8), 1e21, 5e-324, Number.MAX_VALUE, Infinity]) {
            for (let n of [edge - 1, edge - 0.5, edge, edge + 0.5, edge + 1]) {
                expect(Object.is(c.decode(c.encode(n)), n)).toBe(true);
                expect(Object.is(c.decode(c.encode(-n)), -n)).toBe(true);
            }
        }
    });

    it('stores long arrays by column', () => {
        expect(c.encode(times(100, (i) => i))[0]).toBe(0xCF);
        expect(c.encode(times(100, (i) => 'user-' + i))[0]).toBe(0xCF);
        expect(c.encode(times(100, (i) => ({ i })))[0]).toBe(0xCD);
        expect(c.encode(times(1000, (i) => 1e6 + i)).length).toBeLessThan(40);
    });

    it('stores fixed-length inner arrays position by position', () => {
        let book = times(100, (i) => [64250.5 - i / 2, 1.25]),
            bytes = c.encode(book);

        expect(c.decode(bytes)).toEqual(book);
        expect(bytes.length).toBeLessThan(60);
    });

    it('stores dictionary-like objects in a list as keys and values', () => {
        let rows = times(400, (i) => ({ id: i, scores: { ['p' + i]: i, ['q' + i * 7]: i / 2 } })),
            bytes = c.encode(rows);

        expect(bytes[0]).toBe(0xCD);
        expect(bytes.length).toBeLessThan(6000);
        expect(normalize(c.decode(bytes))).toStrictEqual(normalize(rows));
    });

    it('falls back when the elements are not alike', () => {
        for (let input of [
            [...times(40, (i) => i), 'x'],
            [...times(40, () => ({ a: 1 })), 5],
            times(40, (i) => ({ ['k' + i]: i })),
            [{ a: 1 }, { b: 2 }],
            [{ a: 1 }, null],
            [{ a: 1 }, [1]],
        ]) {
            expect(c.encode(input as never)[0]).toBe(0xC9);
            expect(normalize(c.decode(c.encode(input as never)))).toStrictEqual(normalize(input));
        }
    });
});


describe('malformed messages', () => {
    let c = fresh();

    it('every message cut short throws', () => {
        let inputs = [
            1000, 1.5, 0.1 + 0.2, Math.fround(0.1), -1, 'hello', 'x'.repeat(200), 5n, 2n ** 62n, new Date(1e12), new Uint8Array(9), new Float32Array(3),
            [1, 'a', [2]], { a: 1, b: { c: 'd' } }, [{ a: 1 }, { a: 2 }], {}, times(50, (i) => i), times(50, (i) => ({ i })), times(50, (i) => [i, i]),
        ];

        for (let input of inputs) {
            let bytes = c.encode(input as never);

            for (let end = 0; end < bytes.length; end++) {
                expect(() => c.decode(bytes.slice(0, end))).toThrow('@esportsplus/data');
                expect(() => c.decode(bytes, end)).toThrow('@esportsplus/data');
            }
        }
    });

    it('bytes after the value throw, which is how older formats are told apart', () => {
        expect(() => c.decode(new Uint8Array([5, 5]))).toThrow('1 bytes follow');

        // v0.15: { a: 1 } as tag 8, hash, u32 length, payload.
        expect(() => c.decode(new Uint8Array([8, 1, 2, 3, 4, 1, 0, 0, 0, 1]))).toThrow('the message is corrupt');
    });

    it('unassigned tags throw', () => {
        for (let bytes of [[0xFE], [0xFF], [0xFF, 2], [0xFF, 255]]) {
            expect(() => c.decode(new Uint8Array(bytes))).toThrow('@esportsplus/data');
        }
    });

    it('a count larger than the message throws before anything is allocated', () => {
        for (let tag of [0xC9, 0xCB]) {
            expect(() => c.decode(new Uint8Array([tag, 255, 255, 255, 255, 7, 0, 0]))).toThrow('truncated');
        }

        expect(() => c.decode(new Uint8Array([0xFF, 1, 255, 255, 255, 255, 7, 0, 0]))).toThrow('truncated');
        expect(() => c.decode(new Uint8Array([0xC4, 255, 255, 255, 255, 255, 255, 255, 255]))).toThrow('too long');
    });

    it('typed arrays with a bad type or length throw', () => {
        expect(() => c.decode(new Uint8Array([0xC5, 99, 0]))).toThrow('typed array');
        expect(() => c.decode(new Uint8Array([0xC5, 7, 3, 1, 2, 3]))).toThrow('typed array');
    });

    it('nesting is limited in both directions', () => {
        let deep: unknown = 1;

        for (let i = 0; i < 64; i++) {
            deep = i % 2 ? [deep] : { deep };
        }

        expect(normalize(c.decode(c.encode(deep as never)))).toStrictEqual(normalize(deep));
        expect(() => c.encode([deep] as never)).toThrow('max depth');
        expect(() => c.decode(new Uint8Array([...times(70, () => [0xC9, 1]).flat(), 1]))).toThrow('max decode depth');

        // A failed call leaves no depth behind.
        expect(c.decode(c.encode(deep as never))).toBeTruthy();
    });

    it('a value that refers to itself throws instead of overflowing the stack', () => {
        let loop: Record<string, unknown> = {};

        loop['self'] = loop;
        expect(() => c.encode(loop)).toThrow('refers to itself');
    });

    it('random corruption never crashes or hangs', () => {
        let r = random(11);

        for (let seed = 0; seed < 300; seed++) {
            let bytes = c.encode((seed % 2 ? records(r, 30, true) : value(r, 4)) as never).slice();

            for (let i = 0; i < 5; i++) {
                bytes[Math.floor(r() * bytes.length)] = r() * 256;

                try {
                    c.decode(bytes);
                }
                catch (error) {
                    expect((error as Error).message).toContain('@esportsplus/data');
                }
            }
        }
    });
});


describe('shapes', () => {
    it('one shape covers a field whatever type it holds', () => {
        let c = fresh(),
            hash = (bytes: Uint8Array) => hex(bytes.subarray(1, 5)),
            first = hash(c.encode({ a: 1, b: 'x' }));

        for (let input of [{ a: null, b: 'x' }, { a: -1.5, b: undefined }, { b: [1], a: 'text' }, { a: { c: 1 }, b: 2n }]) {
            expect(hash(c.encode(input as never))).toBe(first);
            expect(normalize(c.decode(c.encode(input as never)))).toStrictEqual(normalize(input));
        }
    });

    it('generated encoders and decoders follow a field that changes type', () => {
        let c = fresh(),
            values = [1, 200, 70000, 1.5, 0.1 + 0.2, -3, 'short', 'long '.repeat(30), true, false, null, [1], { x: 1 }, 5n, new Date(3)];

        // Each type gets to be the one the code was generated for.
        for (let [k, first] of values.entries()) {
            let key = 'k' + k;

            for (let i = 0; i < 40; i++) {
                expect(c.decode(c.encode({ a: i, [key]: first, z: 'end' } as never))).toEqual({ a: i, [key]: first, z: 'end' });
            }

            for (let other of values) {
                let bytes = c.encode({ a: other, [key]: other, z: other } as never);

                expect(c.decode(bytes)).toEqual({ a: other, [key]: other, z: other });
                expect(() => c.decode(bytes.slice(0, -1))).toThrow('@esportsplus/data');
            }
        }
    });

    it('past the shape limit records carry their own keys', () => {
        let c = fresh(),
            reader = fresh();

        for (let i = 0; i < 1500; i++) {
            c.encode({ ['key' + i]: i });
        }

        let bytes = c.encode({ late: 1, other: 'x' });

        expect(bytes[0]).toBe(0xFF);
        expect(reader.decode(bytes)).toEqual({ late: 1, other: 'x' });
        expect(reader.extractField(bytes, 'other')).toBe('x');
        expect(reader.extractField(bytes, 'missing')).toBe(undefined);
        expect(() => c.serializeRegistry()).not.toThrow();
    });

    it('a miss names the hash', () => {
        let bytes = fresh().encode({ a: 1 });

        try {
            fresh().decode(bytes);
            expect.unreachable();
        }
        catch (error) {
            expect(error).toBeInstanceOf(SchemaMissError);
            expect((error as SchemaMissError).hash).toBe(0x8E99F178);
        }
    });

    it('keys that shadow Object.prototype are ordinary keys', () => {
        let c = fresh(),
            input = JSON.parse('{"__proto__":{"x":1},"constructor":"c","hasOwnProperty":2,"toString":3,"":4}') as Record<string, unknown>;

        for (let i = 0; i < 40; i++) {
            let out = c.decode<Record<string, unknown>>(c.encode(input));

            expect(Object.keys(out).sort()).toEqual(Object.keys(input).sort());
            expect(out['__proto__']).toEqual({ x: 1 });
            expect(out['']).toBe(4);
        }

        expect(({} as Record<string, unknown>)['x']).toBe(undefined);
    });

    it('a declared schema is in the registry before anything is encoded', () => {
        let server = fresh(),
            client = fresh(),
            schema = server.defineSchema([{ name: 'id', type: 'uint32' }, { name: 'nick', nullable: true, type: 'string' }]);

        client.deserializeRegistry(server.serializeRegistry());

        expect(client.decode(server.encode({ id: 1, nick: 'a' }))).toEqual({ id: 1, nick: 'a' });
        expect(client.decode(server.encode({ id: 1 }, { schema }))).toEqual({ id: 1, nick: null });
    });

    it('a store entry that does not match its hash is a miss', () => {
        let bytes = fresh().encode({ a: 1 });

        for (let keys of [['b'], ['a', 'b'], undefined, [1]]) {
            expect(() => fresh({ store: { get: (hash) => ({ hash, keys }) as never, set() {} } }).decode(bytes)).toThrow('unknown schema hash');
        }
    });

    it('a store may decode while a message is being decoded', () => {
        let backing = new Map<number, Uint8Array>(),
            inner = fresh(),
            store = {
                get: (hash: number) => backing.has(hash) ? inner.decode<never>(backing.get(hash)!) : null,
                set: (hash: number, entry: unknown) => { backing.set(hash, inner.encode(entry as never)); },
            },
            bytes = fresh({ store }).encode({ child: { x: [1, { y: 2 }] }, z: 'end' });

        expect(fresh({ store }).decode(bytes)).toEqual({ child: { x: [1, { y: 2 }] }, z: 'end' });
    });

    it('a getter may encode while a record is being encoded', () => {
        let c = fresh(),
            nested: Uint8Array | null = null,
            outer = { a: 'before', get b() { nested = c.encode({ deep: times(50, (i) => ({ i })) }); return 1; }, c: 'after' };

        expect(c.decode(c.encode(outer))).toEqual({ a: 'before', b: 1, c: 'after' });
        expect(c.decode(c.encode([outer, outer]))).toEqual(times(2, () => ({ a: 'before', b: 1, c: 'after' })));
        expect(c.decode(nested!)).toEqual({ deep: times(50, (i) => ({ i })) });
    });
});


describe('schema checks', () => {
    it('complete absent nullable fields without touching the input', () => {
        let c = fresh(),
            child = c.defineSchema([{ name: 'x', type: 'uint8' }, { name: 'y', nullable: true, type: 'uint8' }]),
            schema = c.defineSchema([{ name: 'child', type: `object(${child})` }, { name: 'list', type: `array<object(${child})>` }]),
            input = Object.freeze({ child: Object.freeze({ x: 1 }), list: Object.freeze([Object.freeze({ x: 2 }), Object.freeze({ x: 3, y: 4 })]) });

        expect(c.decode(c.encode(input as never, { schema }))).toEqual({ child: { x: 1, y: null }, list: [{ x: 2, y: null }, { x: 3, y: 4 }] });
        expect(input).toEqual({ child: { x: 1 }, list: [{ x: 2 }, { x: 3, y: 4 }] });
    });

    it('do not change the bytes of a complete record', () => {
        let c = fresh(),
            input = { a: 1, b: 'x' };

        expect(c.encode(input, { schema: [{ name: 'b', type: 'string' }, { name: 'a', type: 'uint8' }] })).toEqual(c.encode(input));
    });

    it('reject a wrong type for every field type', () => {
        let c = fresh();

        for (let type of ['array', 'array<uint8>', 'boolean', 'bytes', 'date', 'float64', 'int16', 'int32', 'int64', 'int8', 'object', 'string', 'typedarray', 'uint16', 'uint32', 'uint8']) {
            expect(() => c.encode({ v: type === 'string' ? 1 : 'text' }, { schema: [{ name: 'v', type }] })).toThrow("field 'v'");
        }

        expect(() => c.encode(5 as never, { schema: [{ name: 'v', type: 'string' }] })).toThrow('only records');
        expect(() => c.defineSchema([{ name: 'a', type: 'uint8' }, { name: 'a', type: 'string' }])).toThrow('twice');
    });

    it('follow a hint array that is mutated and passed again', () => {
        let c = fresh(),
            schema = [{ name: 'a', type: 'uint8' }];

        expect(() => c.encode({ a: 70000 }, { schema })).toThrow('uint8 range');
        schema[0]!.type = 'uint32';
        expect(c.decode(c.encode({ a: 70000 }, { schema }))).toEqual({ a: 70000 });
    });
});


describe('registry exchange', () => {
    it('rejects a blob whose hash and keys disagree, and stores nothing from it', () => {
        let source = fresh(),
            sets = 0;

        source.defineSchema([{ name: 'a', type: 'uint8' }]);

        let blob = source.serializeRegistry();

        blob[1]! ^= 0xF0;

        let target = fresh({ store: { get: () => null, set: () => { sets++; } } });

        expect(() => target.deserializeRegistry(blob)).toThrow('hash mismatch');
        expect(sets).toBe(0);
        expect(target.serializeRegistry()).toEqual(fresh().serializeRegistry());
    });

    it('rejects truncated and oversized blobs', () => {
        let source = fresh();

        source.encode({ alpha: 1, beta: 2 });

        let blob = source.serializeRegistry();

        for (let end = 0; end < blob.length; end++) {
            expect(() => fresh().deserializeRegistry(blob.slice(0, end))).toThrow('truncated');
        }

        expect(() => fresh().deserializeRegistry(new Uint8Array([255, 255, 3]))).toThrow('limit');
    });
});
