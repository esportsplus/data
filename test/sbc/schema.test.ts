import { describe, expect, it } from 'vitest';
import { codec } from '../../src/sbc';


function readShapeHash(buf: Uint8Array): number {
    return (buf[1]! | (buf[2]! << 8) | (buf[3]! << 16) | (buf[4]! << 24)) >>> 0;
}


describe('SBC schema — nullable inference defers base type instead of collapsing to mixed', () => {
    it('case 4 — a buffer encoded under the provisional schema still decodes after the field resolves', () => {
        let c = codec(),
            bufProvisional = c.encode({ count: null }),
            bufResolved = c.encode({ count: 7 }),
            bufProvisionalAgain = c.encode({ count: null });

        expect(c.decode(bufProvisional)).toEqual({ count: null });
        expect(c.decode(bufResolved)).toEqual({ count: 7 });
        expect(c.decode(bufProvisionalAgain)).toEqual({ count: null });
    });

    it('case 5 — a genuinely heterogeneous field survives as the mixed escape hatch and round-trips', () => {
        let c = codec();

        c.encode({ v: 1 });

        expect(c.decode(c.encode({ v: 'x' }))).toEqual({ v: 'x' });
        expect(c.decode(c.encode({ v: 1 }))).toEqual({ v: 1 });
    });

    it('case 6 — {a: undefined} round-trips to {a: null} (documented undefined-collapse, unaffected by this fix)', () => {
        let c = codec();

        expect(c.decode(c.encode({ a: undefined }))).toEqual({ a: null });
    });

    it('case 8 — an identity-cached provisional object re-encodes under the resolved schema once its field gains a value', () => {
        let obj: { count: number | null } = { count: null },
            c = codec();

        c.encode(obj);
        obj.count = 7;

        let buf = c.encode(obj);

        let cold = codec();

        cold.encode({ count: null });

        let coldResolved = cold.encode({ count: 7 });

        expect(readShapeHash(buf)).toBe(readShapeHash(coldResolved));
        expect(c.decode(buf)).toEqual({ count: 7 });
    });
});
