import { describe, expect, it } from 'vitest';
import { table } from '../../src/columnar/table';
import { EDGE_NUMBERS, EDGE_STRINGS, normalize, random, records } from './support';


function roundTrip(rows: Record<string, unknown>[]): void {
    expect(normalize(table.open(table.encode(rows)).rows())).toStrictEqual(normalize(rows));
}


describe('table round trip', () => {
    it.each([
        ['no rows', []],
        ['empty rows', [{}, {}]],
        ['one row', [{ a: 1, b: 'x' }]],
        ['all null', [{ a: null }, { a: null }]],
        ['undefined becomes null, missing stays missing', [{ a: undefined }, {}, { a: 1 }]],
        ['disjoint keys', [{ a: 1 }, { b: 2 }, { c: 3 }]],
        ['mixed types in one field', [{ a: 1 }, { a: 'x' }, { a: null }, { a: [1, ['q']] }, { a: { b: 1 } }, { a: 5n }, { a: true }, { a: new Date(5) }, { a: new Uint8Array([1]) }, { a: new Float32Array([1.5]) }]],
        ['int64 bounds', [{ a: -(2n ** 63n) }, { a: 2n ** 63n - 1n }, { a: 0n }, { a: -1n }]],
        ['invalid date', [{ a: new Date(NaN) }, { a: new Date(0) }]],
        ['Object.prototype names', [{ hasOwnProperty: 1, toString: 2 }, { hasOwnProperty: 3, toString: 4 }]],
        ['nested records', [{ p: { x: 1, y: { z: 'é' } } }, { p: { x: 2, y: { z: '\uFEFFb' } } }, { p: null }]],
        ['only empty lists', [{ l: [] }, { l: [] }]],
        ['nested lists', [{ l: [[1, 2], []] }, { l: [] }, { l: [[3], [null, 4]] }]],
    ])('%s', (_, rows) => roundTrip(rows as Record<string, unknown>[]));

    it('an own __proto__ key stays data', () => {
        let decoded = table.open(table.encode([JSON.parse('{"__proto__":{"polluted":1}}'), JSON.parse('{"__proto__":{"polluted":2}}')])).rows();

        expect(Object.keys(decoded[0]!)).toEqual(['__proto__']);
        expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    });

    it('edge numbers and strings survive at every vector boundary', () => {
        for (let count of [1, 31, 32, 33, 1023, 1024, 1025, 2049]) {
            roundTrip(Array.from({ length: count }, (_, i) => ({ n: EDGE_NUMBERS[i % EDGE_NUMBERS.length], s: EDGE_STRINGS[i % EDGE_STRINGS.length] })));
        }
    });

    it('lone surrogates split across rows are preserved or replaced per row, never shifted', () => {
        let rows = table.open(table.encode([{ s: 'a\ud83d' }, { s: '\ude00b' }, { s: 'end' }])).rows() as { s: string }[];

        expect(rows[2]!.s).toBe('end');
        expect(rows.map((row) => row.s.length)).toEqual([2, 2, 3]);
    });

    it('compresses and restores long unique text', () => {
        let r = random(9),
            rows = Array.from({ length: 5000 }, (_, i) => ({ email: `user${Math.floor(r() * 1e9)}@example.com`, i, note: i % 50 ? 'ascii' + r() : 'ünïcödé 😀' + r() })),
            encoded = table.encode(rows);

        expect(encoded.length).toBeLessThan(JSON.stringify(rows.map((row) => row.email + row.note)).length * 0.75);
        roundTrip(rows);
    });

    it('random records, clean and messy', () => {
        for (let seed = 0; seed < 300; seed++) {
            let r = random(seed),
                rows = records(r, Math.floor(r() * (seed % 20 === 0 ? 2500 : 60)), seed % 2 === 0);

            try {
                roundTrip(rows);
            }
            catch (cause) {
                throw new Error('seed ' + seed, { cause });
            }
        }
    });

    it('rejects what the row codec rejects', () => {
        expect(() => table.encode([{ a: new Map() }])).toThrow('unrepresentable value of type Map');
        expect(() => table.encode([{ a: 2n ** 63n }])).toThrow('bigint out of int64 range');
        expect(() => table.encode([[1] as never])).toThrow('rows must be plain objects');

        let loop: Record<string, unknown> = {};

        loop.self = loop;
        expect(() => table.encode([loop])).toThrow('max depth exceeded');
    });
});


describe('table reads', () => {
    let rows = Array.from({ length: 5000 }, (_, i) => ({
        at: new Date(1.7e12 + i * 1000),
        big: BigInt(i),
        flag: i % 3 === 0,
        gap: i % 10 === 0 ? null : i,
        id: i,
        price: Math.round((100 + Math.sin(i / 50) * 10) * 100) / 100,
        symbol: ['BTC', 'ETH', 'SOL'][i % 3]!,
        text: 'row ' + i,
    }));

    let t = table.open<(typeof rows)[number]>(table.encode(rows));

    function plain<T>(values: T): unknown {
        return normalize(values);
    }

    it('exposes length and names', () => {
        expect(t.length).toBe(5000);
        expect(t.names).toEqual(['at', 'big', 'flag', 'gap', 'id', 'price', 'symbol', 'text']);
    });

    it('column returns the same values as the rows', () => {
        for (let name of t.names as (keyof (typeof rows)[number])[]) {
            expect(t.column(name)).toStrictEqual(rows.map((row) => row[name]));
        }
    });

    it('numbers returns doubles, with NaN for null, optionally into a caller buffer', () => {
        let into = new Float64Array(6000);

        expect(t.numbers('price', into)).toBe(into);
        expect([...into.subarray(0, 5000)]).toEqual(rows.map((row) => row.price));
        expect([...t.numbers('gap')]).toEqual(rows.map((row) => row.gap ?? NaN));
        expect([...t.numbers('at')]).toEqual(rows.map((row) => row.at.getTime()));
        expect([...t.numbers('flag')]).toEqual(rows.map((row) => +row.flag));
        expect(() => t.numbers('symbol')).toThrow('is not numeric');
        expect(() => t.numbers('price', new Float64Array(10))).toThrow(RangeError);
    });

    it('row reads any single row', () => {
        for (let i of [0, 1, 1023, 1024, 4999]) {
            expect(plain(t.row(i))).toStrictEqual(plain(rows[i]));
        }

        expect(() => t.row(5000)).toThrow(RangeError);
        expect(() => t.row(-1)).toThrow(RangeError);
        expect(() => t.row(0.5)).toThrow(RangeError);
    });

    it('bounds matches a full scan', () => {
        expect(t.bounds('id')).toEqual([0, 4999]);
        expect(t.bounds('price')).toEqual([Math.min(...rows.map((row) => row.price)), Math.max(...rows.map((row) => row.price))]);
        expect(table.open(table.encode([{ a: null }])).bounds('a')).toBeNull();
    });

    it.each([
        ['range', { id: { max: 2050, min: 2040 } }, (row: (typeof rows)[number]) => row.id >= 2040 && row.id <= 2050],
        ['open range', { id: { min: 4990 } }, (row: (typeof rows)[number]) => row.id >= 4990],
        ['number equality', { price: rows[77]!.price }, (row: (typeof rows)[number]) => row.price === rows[77]!.price],
        ['string equality', { symbol: 'ETH' }, (row: (typeof rows)[number]) => row.symbol === 'ETH'],
        ['unknown string', { symbol: 'DOGE' }, () => false],
        ['undictionaried string', { text: 'row 4321' }, (row: (typeof rows)[number]) => row.text === 'row 4321'],
        ['boolean', { flag: true }, (row: (typeof rows)[number]) => row.flag],
        ['bigint range', { big: { max: 12n, min: 10n } }, (row: (typeof rows)[number]) => row.big >= 10n && row.big <= 12n],
        ['date range', { at: { max: rows[1030]!.at, min: rows[1020]!.at } }, (row: (typeof rows)[number]) => row.id >= 1020 && row.id <= 1030],
        ['null never matches', { gap: { min: -Infinity } }, (row: (typeof rows)[number]) => row.gap !== null],
        ['conjunction', { id: { min: 1000 }, price: { min: 105 }, symbol: 'SOL' }, (row: (typeof rows)[number]) => row.id >= 1000 && row.price >= 105 && row.symbol === 'SOL'],
    ])('scan: %s', (_, where, predicate) => {
        expect(plain(t.scan({ where: where as never }))).toStrictEqual(plain(rows.filter(predicate as never)));
    });

    it('scan: select and limit', () => {
        expect(plain(t.scan({ limit: 3, select: ['id', 'symbol'], where: { id: { min: 1022 } } }))).toStrictEqual(plain([1022, 1023, 1024].map((i) => ({ id: i, symbol: rows[i]!.symbol }))));
        expect(t.scan({ limit: 1500 }).length).toBe(1500);
        expect(() => t.scan({ select: ['nope'] })).toThrow("no column 'nope'");
    });
});


describe('table hostile input', () => {
    let encoded = table.encode(records(random(5), 1500, true));

    function readAll(buf: Uint8Array): void {
        let t = table.open(buf, { maxCells: 2 ** 20 });

        t.rows();
    }

    it('every truncation throws instead of returning partial data', () => {
        for (let i = 0; i < encoded.length; i += 1 + Math.floor(encoded.length / 400)) {
            expect(() => readAll(encoded.subarray(0, i))).toThrow();
        }
    });

    it('byte flips either decode or throw an Error, and never hang or crash', () => {
        let r = random(6);

        for (let i = 0; i < 1500; i++) {
            let copy = new Uint8Array(encoded);

            copy[Math.floor(r() * (i % 2 ? copy.length : 200))] = r() * 256;

            try {
                readAll(copy);
            }
            catch (error) {
                expect(error).toBeInstanceOf(Error);
                expect((error as Error).message).not.toMatch(/undefined|not a function/);
            }
        }
    });

    it('a tiny payload cannot claim an enormous result', () => {
        // One list column whose single row claims 2^26 nulls.
        let bomb = table.encode([{ a: Array.from({ length: 100000 }, () => null) }]);

        expect(bomb.length).toBeLessThan(100);
        expect(() => table.open(bomb, { maxCells: 1000 }).rows()).toThrow('maxCells');
        expect(table.open(bomb).rows().length).toBe(1);
    });
});
