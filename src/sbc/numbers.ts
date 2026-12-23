// Numbers on the wire. The first byte says how the rest is laid out, so a reader never needs to
// know in advance whether a field holds a small integer, a price or a raw double:
//
//   00–7F  the value itself, 0–127
//   C7     raw float64                       C8  float32, when it holds the value exactly
//   CE     -1 - u8, i.e. -1 to -256          D0  128 + u8, i.e. 128 to 383
//   D1–D5  integer, zigzag, in 2, 3, 4, 6 or 7 bytes
//   D6–FD  decimal: 1–8 places x 1, 2, 3, 4 or 6 bytes, value = integer / 10^places
//
// All of it is lossless: an encoding is only used when it gives back the identical double.

const DECIMAL = 0xD6;

const F32 = 0xC8;

const F64 = 0xC7;

// Keeps the lowest 0 to 4 bytes.
const MASK = new Int32Array([0, 0xFF, 0xFFFF, 0xFFFFFF, -1]);

const NEGATIVE = 0xCE;

const POSITIVE = 0xD0;

const POW10 = [1, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8];

const TWO_31 = 2147483648;

const TWO_32 = 4294967296;

const TWO_47 = 2 ** 47;

const TWO_52 = 2 ** 52;

// Bytes after the tag for D0–FF, and the divisor for the decimals. FE and FF are not used.
const SCALE = new Float64Array(48).fill(1);

const WIDTH = new Uint8Array(48);

WIDTH.set([1, 2, 3, 4, 6, 7]);

for (let places = 1; places < 9; places++) {
    for (let i = 0; i < 5; i++) {
        SCALE[1 + places * 5 + i] = POW10[places]!;
        WIDTH[1 + places * 5 + i] = i === 4 ? 6 : i + 1;
    }
}


let f32 = new Float32Array(1),
    f32Bytes = new Uint8Array(f32.buffer),
    f64 = new Float64Array(1),
    f64Words = new Uint32Array(f64.buffer);


function readF32(b: Uint8Array, p: number): number {
    f32Bytes[0] = b[p]!;
    f32Bytes[1] = b[p + 1]!;
    f32Bytes[2] = b[p + 2]!;
    f32Bytes[3] = b[p + 3]!;

    return f32[0]!;
}

function readF64(b: Uint8Array, p: number): number {
    f64Words[0] = b[p]! | (b[p + 1]! << 8) | (b[p + 2]! << 16) | (b[p + 3]! << 24);
    f64Words[1] = b[p + 4]! | (b[p + 5]! << 8) | (b[p + 6]! << 16) | (b[p + 7]! << 24);

    return f64[0]!;
}

// The number after a D0–FD tag. The caller makes sure that WIDTH[tag - D0] bytes are there.
function readScaled(b: Uint8Array, p: number, tag: number): number {
    let index = tag - POSITIVE,
        lo: number,
        value: number,
        width = WIDTH[index]!;

    if (width < 5) {
        // All four bytes, then the surplus masked off: prices vary in width, which makes a branch
        // on it expensive. Near the end of the buffer there may not be four.
        if (p + 4 > b.length) {
            lo = b[p]!;

            for (let i = 1; i < width; i++) {
                lo |= b[p + i]! << (i * 8);
            }
        }
        else {
            lo = (b[p]! | (b[p + 1]! << 8) | (b[p + 2]! << 16) | (b[p + 3]! << 24)) & MASK[width]!;
        }

        if (tag === POSITIVE) {
            return 128 + lo;
        }

        // The sign is in the lowest bit.
        value = (lo >>> 1) ^ -(lo & 1);
    }
    else {
        lo = b[p]! | (b[p + 1]! << 8) | (b[p + 2]! << 16) | (b[p + 3]! << 24);
        value = (lo >>> 1) + (b[p + 4]! | (b[p + 5]! << 8) | (width === 7 ? b[p + 6]! << 16 : 0)) * TWO_31;

        if (lo & 1) {
            value = -1 - value;
        }
    }

    return tag < DECIMAL ? value : value / SCALE[index]!;
}

function writeRaw(b: Uint8Array, p: number, v: number): number {
    f32[0] = v;

    if (f32[0] === v) {
        b[p] = F32;
        b[p + 1] = f32Bytes[0]!;
        b[p + 2] = f32Bytes[1]!;
        b[p + 3] = f32Bytes[2]!;
        b[p + 4] = f32Bytes[3]!;

        return p + 5;
    }

    f64[0] = v;
    b[p] = F64;

    let lo = f64Words[0]!,
        hi = f64Words[1]!;

    b[p + 1] = lo;
    b[p + 2] = lo >>> 8;
    b[p + 3] = lo >>> 16;
    b[p + 4] = lo >>> 24;
    b[p + 5] = hi;
    b[p + 6] = hi >>> 8;
    b[p + 7] = hi >>> 16;
    b[p + 8] = hi >>> 24;

    return p + 9;
}

// Writes `tag` plus an offset for the width, then the integer. `tag` is that of the 1-byte width.
function writeScaled(b: Uint8Array, p: number, tag: number, k: number): number {
    let z = k < 0 ? -2 * k - 1 : 2 * k;

    if (z < 256) {
        b[p] = tag;
        b[p + 1] = z;

        return p + 2;
    }

    if (z < 65536) {
        b[p] = tag + 1;
        b[p + 1] = z;
        b[p + 2] = z >>> 8;

        return p + 3;
    }

    let lo = z >>> 0;

    b[p + 1] = lo;
    b[p + 2] = lo >>> 8;
    b[p + 3] = lo >>> 16;

    if (z < 16777216) {
        b[p] = tag + 2;

        return p + 4;
    }

    b[p + 4] = lo >>> 24;

    if (z < TWO_32) {
        b[p] = tag + 3;

        return p + 5;
    }

    let hi = (z - lo) / TWO_32;

    b[p + 5] = hi;
    b[p + 6] = hi >>> 8;

    if (hi < 65536) {
        b[p] = tag + 4;

        return p + 7;
    }

    b[p] = tag + 5;
    b[p + 7] = hi >>> 16;

    return p + 8;
}

// Returns the position after the number, which is past the end of `b` when it did not fit.
function writeNumber(b: Uint8Array, p: number, v: number): number {
    if ((v | 0) === v) {
        if (v > 0 || (v === 0 && 1 / v > 0)) {
            if (v < 128) {
                b[p] = v;

                return p + 1;
            }

            if (v < 384) {
                b[p] = POSITIVE;
                b[p + 1] = v - 128;

                return p + 2;
            }

            return writeScaled(b, p, POSITIVE, v);
        }

        if (v === 0) {
            return writeRaw(b, p, v);
        }

        if (v >= -256) {
            b[p] = NEGATIVE;
            b[p + 1] = -1 - v;

            return p + 2;
        }

        return writeScaled(b, p, POSITIVE, v);
    }

    if (v % 1 === 0) {
        return v < TWO_52 && v > -TWO_52 ? writeScaled(b, p, POSITIVE, v) : writeRaw(b, p, v);
    }

    // Two places first: prices. Otherwise one test at eight places rejects a raw double outright.
    let k = Math.round(v * 100),
        places = 2;

    if (k / 100 !== v) {
        k = Math.round(v * 1e8);

        if (k / 1e8 !== v || !(k <= TWO_52 && k >= -TWO_52)) {
            return writeRaw(b, p, v);
        }

        places = 8;
    }

    // Dropping a trailing zero keeps the same rational number, so the division still rounds to `v`.
    while (k % 10 === 0) {
        k /= 10;
        places--;
    }

    if (!(k < TWO_47 && k > -TWO_47)) {
        return writeRaw(b, p, v);
    }

    return writeScaled(b, p, 1 + POSITIVE + places * 5, k);
}


export { F32, F64, NEGATIVE, POSITIVE, readF32, readF64, readScaled, WIDTH, writeNumber };
