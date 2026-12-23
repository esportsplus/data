import { describe, expect, it } from 'vitest';
import { codec } from '../../src/sbc';


describe('Codec2 extractField', () => {
    it('extracts a field that follows a normal array without throwing', () => {
        let c = codec(),
            encoded = c.encode({ a: [1, 2, 3], z: 9 });

        expect(c.extractField(encoded, 'z')).toBe(9);
    });
});


describe('Codec2 extractField skips number arrays of every width', () => {
    let cases: { a: number[], name: string }[] = [
        { a: [0, 128, 255], name: 'uint8' },
        { a: [-5, 5], name: 'int8' },
        { a: [0, 65535], name: 'uint16' },
        { a: [256, 1000, -1], name: 'int16' },
        { a: [70000, 4294967295], name: 'uint32' },
        { a: [-2147483648, 2147483647], name: 'int32' },
        { a: [1.5, -0.25], name: 'float64' },
    ];

    for (let { a, name } of cases) {
        it('skips a ' + name + ' array to reach the following field', () => {
            let c = codec(),
                encoded = c.encode({ a, z: 9 });

            expect(c.extractField(encoded, 'z')).toBe(9);
        });
    }
});
