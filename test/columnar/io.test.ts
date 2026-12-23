import { describe, expect, it } from 'vitest';
import { Reader, Writer } from '../../src/columnar/io';
import { decodeNumbers, encodeNumbers } from '../../src/columnar/numbers';
import { createContexts, RangeDecoder, RangeEncoder } from '../../src/columnar/range';
import { EDGE_NUMBERS, random } from './support';


describe('writer', () => {
    // Regression: `buf[reserve(1)] = x` evaluates `buf` first and loses the byte when it grows.
    it('loses nothing when a write lands on a growth boundary', () => {
        for (let size = 1; size < 80; size++) {
            let out = new Writer(size);

            for (let i = 0; i < 40; i++) {
                out.u8(i);
                out.uint(i * 1000);
                out.int(-i);
                out.f64(i / 3);
                out.str('é' + i);
                out.u32(i);
            }

            let from = new Reader(out.finish(), 0, out.pos, 0);

            for (let i = 0; i < 40; i++) {
                expect([from.u8(), from.uint(), from.int(), from.f64(), from.str(), from.u32()]).toEqual([i, i * 1000, 0 - i, i / 3, 'é' + i, i]);
            }
        }
    });

    it('varints cover the full safe range', () => {
        let out = new Writer(8),
            values = [0, 127, 128, 2 ** 31, 2 ** 32, 2 ** 52, 2 ** 53 - 1];

        for (let value of values) {
            out.uint(value);
            out.int(-Math.min(value, 2 ** 52));
        }

        let from = new Reader(out.buf, 0, out.pos, 0);

        for (let value of values) {
            expect(from.uint()).toBe(value);
            expect(Math.abs(from.int())).toBe(Math.min(value, 2 ** 52));
        }
    });
});


describe('number vectors', () => {
    let sources: Record<string, (i: number, r: () => number) => number> = {
        constant: () => 42.5,
        decimals: (_, r) => Math.round(r() * 1e6) / 1e3,
        doubles: (_, r) => r() + r() / 2 ** 30,
        edges: (i) => EDGE_NUMBERS[i % EDGE_NUMBERS.length]!,
        float32: (_, r) => Math.fround(r() * 500 - 250),
        ids: (i) => 918273000 + i,
        'leading exceptions': (i, r) => i < 3 ? NaN : Math.round(r() * 100) / 100,
        'long decimals among short': (i, r) => i % 10 === 0 ? 0.123456789 : Math.round(r() * 100) / 100,
        outliers: (i) => i % 100 === 50 ? 1e14 : i % 7,
        times: (i, r) => 1.7e12 + i * 50 + Math.floor(r() * 5),
        'wide integers': (_, r) => Math.floor((r() - 0.5) * 2 ** 53),
    };

    it.each(Object.keys(sources))('%s are bit-exact at any length and buffer size', (name) => {
        let r = random(11),
            values = Float64Array.from({ length: 1024 }, (_, i) => sources[name]!(i, r));

        // Repeats so both the plain loop and the generated kernels run.
        for (let round = 0; round < 8; round++) {
            for (let count of [1, 2, 31, 32, 33, 64, 100, 1000, 1023, 1024]) {
                let out = new Writer(1 + round * 13);

                encodeNumbers(values, 0, count, out);

                let decoded = new Float64Array(count + 2).fill(-7),
                    from = new Reader(out.buf, 0, out.pos, 0);

                decodeNumbers(from, decoded, 1, count);

                expect(from.pos).toBe(out.pos);
                expect(decoded[0]).toBe(-7);
                expect(decoded[count + 1]).toBe(-7);
                expect(decoded.subarray(1, count + 1).every((value, i) => Object.is(value, values[i]))).toBe(true);
            }
        }
    });
});


describe('range coder', () => {
    it('restores random decision sequences of any length', () => {
        let r = random(12);

        for (let trial = 0; trial < 1500; trial++) {
            let bias = r() ** 3,
                ops = Array.from({ length: trial % 400 }, () => {
                    let k = trial % 5 === 0 ? 1 : Math.floor(r() * 3);

                    return [k, k === 0 ? +(r() < bias) : k === 1 ? (trial % 5 === 0 ? 65535 : Math.floor(r() * 65536)) : Math.floor(r() * 64)] as const;
                }),
                out = new Writer(1 + trial % 9),
                contexts = createContexts(70),
                encoder = new RangeEncoder(out);

            for (let [kind, value] of ops) {
                if (kind === 0) {
                    encoder.bit(contexts, 0, value);
                }
                else if (kind === 1) {
                    encoder.direct(value, 16);
                }
                else {
                    encoder.tree(contexts, 1, 6, value);
                }
            }

            encoder.finish();
            contexts = createContexts(70);

            let decoder = new RangeDecoder(out.buf, 0, out.pos);

            let read: number[] = [];

            for (let [kind] of ops) {
                read.push(kind === 0 ? decoder.bit(contexts, 0) : kind === 1 ? decoder.direct(16) : decoder.tree(contexts, 1, 6));
            }

            expect(read).toEqual(ops.map(([, value]) => value));
        }
    });
});
