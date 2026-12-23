// Audit spec — SBC public type/runtime characteristics: STANDING findings.
//
// H8 (createCache capacity loop) was fixed; its regression guard now lives in
// test/audit/fixes/sbc-cache.test.ts. What remains here documents intentional contracts:
//   M7b — the runtime rejects DataView (the type was tightened to match; this pins the runtime side).
//   M7c — decode<T>() is an unchecked assertion (no validation against T) — a documented contract.

import { describe, expect, it } from 'vitest';

import { codec } from '../../src/sbc';


// ---------------------------------------------------------------------------
// M7b — the runtime rejects DataView
// ---------------------------------------------------------------------------
//
// EncodablePrimitive was tightened so the type no longer admits DataView (it excludes it from
// ArrayBufferView). This pins the runtime side of that contract: encodeSbc's `case 'object'`
// excludes DataView and falls through to unrepresentable().
describe('M7b — DataView rejected at runtime', () => {
    it('encode(new DataView(...)) throws at runtime', () => {
        const c = codec();
        const dv = new DataView(new ArrayBuffer(8));

        dv.setFloat64(0, 3.14);

        expect(() => c.encode(dv as never))
            .toThrow('@esportsplus/data: codec unrepresentable value of type DataView');
    });
});


// ---------------------------------------------------------------------------
// M7c — decode<T>() is an unchecked assertion (documented contract)
// ---------------------------------------------------------------------------
//
// `decode<T>(buffer)` returns the shape actually present on the wire; T is erased and never
// consulted at runtime. This is intentional (no runtime validation cost) and is documented in the
// public API JSDoc; the test pins the contract.
describe('M7c — decode<T>() unchecked assertion', () => {
    it('returns wire data cast to a mismatched T without validation', () => {
        const c = codec();
        const buf = c.encode({ a: 5 }); // wire truth: { a: 5 }

        const wrongType = c.decode<{ a: string }>(buf);

        expect(wrongType).toEqual({ a: 5 });
        expect(typeof wrongType.a).toBe('number');
    });

    it('a T with fields that do not exist on the payload is not detected', () => {
        const c = codec();
        const buf = c.encode({ a: 5 });

        const wrongShape = c.decode<{ a: number; b: string; nested: { c: boolean } }>(buf);

        expect(wrongShape).toEqual({ a: 5 });
        expect((wrongShape as Record<string, unknown>).b).toBeUndefined();
        expect((wrongShape as Record<string, unknown>).nested).toBeUndefined();
    });
});
