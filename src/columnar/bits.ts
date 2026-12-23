// Bit packing — values of a known width laid end to end in little-endian 32-bit words.
//
// Decoding fuses unpack + base/delta + decimal scale into one pass so a column goes straight from
// packed words to a Float64Array. Kernels are unrolled over 32 values (exactly `width` words) and
// generated per width on demand; a plain loop covers cold widths and hosts that forbid eval.

import { compile } from '../sbc/platform';


type Kernel = (words: Uint32Array, out: Float64Array, offset: number, end: number, base: number, step: number, scale: number) => void;


// Rows per vector. Every column is cut at the same row boundaries, so one vector is the unit of
// random access, zone maps and skipping.
const VECTOR = 1024;

// Vectors decoded by the plain loop before a width earns a generated kernel.
const WARM = 4;

// Bytes up to which a loop over words beats `subarray` + `set`.
const SMALL_COPY = 192;


// One word past the largest vector so the straddling read never leaves the array.
let kernels: (Kernel | null)[] = new Array<Kernel | null>(33 * 4).fill(null),
    uses = new Uint32Array(33 * 4),
    words = new Uint32Array(VECTOR + 2),
    wordBytes = new Uint8Array(words.buffer);


function compileKernel(width: number, delta: boolean, scaled: boolean): Kernel | null {
    let body = '',
        mask = width === 32 ? 0xFFFFFFFF : 2 ** width - 1;

    for (let i = 0; i < width; i++) {
        body += `let w${i}=w[p+${i}];`;
    }

    for (let i = 0; i < 32; i++) {
        let bit = (i * width) & 31,
            word = (i * width) >>> 5,
            value = bit === 0 ? `w${word}` : `(w${word}>>>${bit})`;

        if (bit + width > 32) {
            value = `(${value}|(w${word + 1}<<${32 - bit}))`;
        }

        if (width === 32) {
            value = `w${word}`;
        }
        else if (bit + width !== 32) {
            value = `(${value}&${mask})`;
        }

        value = delta ? `(a+=d+${value})` : `(a+${value})`;
        body += `o[i+${i}]=${value}${scaled ? '/s' : ''};`;
    }

    return compile<Kernel>([], `return function unpack${width}(w,o,i,e,a,d,s){for(let p=0;i<e;i+=32,p+=${width}){${body}}}`, []);
}


// Values `from` to `count` of the packed words.
function unpackLoop(width: number, from: number, count: number, out: Float64Array, offset: number, base: number, step: number, delta: boolean, scale: number): void {
    let bit = from * width,
        mask = width === 32 ? 0xFFFFFFFF : 2 ** width - 1;

    for (let i = from; i < count; i++) {
        let shift = bit & 31,
            word = bit >>> 5,
            value = words[word]! >>> shift;

        if (shift + width > 32) {
            value |= words[word + 1]! << (32 - shift);
        }

        value = (value & mask) >>> 0;
        bit += width;

        if (delta) {
            base += step + value;
            out[offset + i] = base / scale;
        }
        else {
            out[offset + i] = (base + value) / scale;
        }
    }
}


function packedBytes(count: number, width: number): number {
    return Math.ceil(count * width / 8);
}


// Packs `count` values (< 2^width) into `buf` at `pos`; the caller guarantees the space.
function pack(values: Uint32Array, count: number, width: number, buf: Uint8Array, pos: number): number {
    let bytes = packedBytes(count, width);

    if (width === 0) {
        return pos;
    }

    let bit = 0,
        current = 0,
        word = 0;

    for (let i = 0; i < count; i++) {
        let value = values[i]!;

        current |= value << bit;
        bit += width;

        if (bit >= 32) {
            words[word++] = current;
            bit -= 32;
            current = bit === 0 ? 0 : value >>> (width - bit);
        }
    }

    words[word] = current;
    buf.set(wordBytes.subarray(0, bytes), pos);

    return pos + bytes;
}


// out[i] = (base + v[i]) / scale, or with `delta` the running sum base += step + v[i]. `padded` lets
// it write garbage behind the values, up to the next multiple of 32: kernels then do all the work.
function unpack(buf: Uint8Array, pos: number, width: number, count: number, out: Float64Array, offset: number, base: number, step: number, delta: boolean, scale: number, padded: boolean): void {
    if (width === 0) {
        if (delta) {
            for (let i = 0; i < count; i++) {
                base += step;
                out[offset + i] = base / scale;
            }
        }
        else {
            out.fill(base / scale, offset, offset + count);
        }

        return;
    }

    let bytes = packedBytes(count, width);

    // Small copies are cheaper as a loop than as subarray + set.
    if (bytes <= SMALL_COPY) {
        let whole = bytes >>> 2;

        for (let i = 0, p = pos; i < whole; i++, p += 4) {
            words[i] = buf[p]! | (buf[p + 1]! << 8) | (buf[p + 2]! << 16) | (buf[p + 3]! << 24);
        }

        for (let i = whole << 2; i < bytes; i++) {
            wordBytes[i] = buf[pos + i]!;
        }
    }
    else {
        wordBytes.set(buf.subarray(pos, pos + bytes));
    }

    let id = width * 4 + (delta ? 2 : 0) + (scale === 1 ? 0 : 1),
        kernel = kernels[id]!;

    if (!kernel && (count >= 32 || padded) && uses[id] !== 0xFFFFFFFF && ++uses[id]! > WARM) {
        kernel = kernels[id] = compileKernel(width, delta, scale !== 1)!;

        if (!kernel) {
            uses[id] = 0xFFFFFFFF;
        }
    }

    if (!kernel) {
        unpackLoop(width, 0, count, out, offset, base, step, delta, scale);

        return;
    }

    let whole = (padded ? count + 31 : count) & ~31;

    if (whole > 0) {
        kernel(words, out, offset, offset + whole, base, step, scale);
    }

    if (whole < count) {
        if (delta && whole > 0) {
            base = Math.round(out[offset + whole - 1]! * scale);
        }

        unpackLoop(width, whole, count, out, offset, base, step, delta, scale);
    }
}


export { pack, packedBytes, unpack, VECTOR };
