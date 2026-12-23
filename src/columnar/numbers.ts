// Lossless number vectors (up to 1024 doubles). Each vector picks the cheapest of:
//
//   CONST  one value repeated
//   FOR    decimals/integers as `base + n-bit offset`
//   DELTA  decimals/integers as a running sum of `step + n-bit delta` (timestamps, ids, prices)
//   BITS   raw IEEE bits split in halves: high word frame-of-reference, low word without its
//          common trailing zeros (float32-origin doubles, values sharing an exponent)
//   RAW    8 bytes each
//
// FOR and DELTA apply the idea behind ALP (Afroozeh et al., SIGMOD 2024): most real doubles are
// short decimals, so `v === k / 10^e` for a small e and k packs as an integer. The division is
// correctly rounded, which makes the check exact for every k below 2^53. Values that fail it are
// stored verbatim as exceptions, and rare wide residuals are patched, so one outlier never widens
// the whole vector.

import { pack, packedBytes, unpack, VECTOR } from './bits';

import type { Reader, Writer } from './io';


const BITS = 3;

const CONST = 0;

const DELTA = 2;

const EXCEPTIONS = 0x20;

const FOR = 1;

const MAX_EXPONENT = 14;

// Deltas between two such integers reach 2^52, their residuals and zigzag forms 2^53 — the largest
// magnitude at which every integer is still an exact double.
const MAX_INT = 2 ** 51;

const PATCHES = 0x10;

const POW10 = Array.from({ length: MAX_EXPONENT + 1 }, (_, i) => 10 ** i);

const RAW = 4;

const RAW_NUMBER = 255;

const SAMPLES = 32;


let deltas = new Float64Array(VECTOR),
    exceptions = new Uint32Array(VECTOR),
    exponents = new Uint32Array(MAX_EXPONENT + 1),
    halves = new Float64Array(VECTOR),
    ints = new Float64Array(VECTOR),
    residuals = new Uint32Array(VECTOR),
    scratch = new Float64Array(VECTOR),
    scratchBytes = new Uint8Array(scratch.buffer),
    scratchWords = new Uint32Array(scratch.buffer),
    widths = new Uint32Array(55);


// Up to this magnitude `value * 10^e` is accurate enough to be conclusive: a value that is not a
// multiple of 10^-e is not one of any coarser step either.
const CONCLUSIVE = MAX_INT / 2;

// Smallest e with v === round(v * 10^e) / 10^e, or -1 when v is not a short decimal. `likely` is
// where to look first, usually the result for a neighbouring value.
function exponentOf(value: number, likely = 0): number {
    let e = 0,
        size = Math.abs(value);

    if (likely > 0 && size * POW10[likely]! <= CONCLUSIVE && isMultiple(value, likely) && !isMultiple(value, likely - 1)) {
        return likely;
    }

    // Raw doubles fail every test below. One at the finest conclusive step rules out all up to it.
    if (!isMultiple(value, 2) && size <= CONCLUSIVE) {
        let top = MAX_EXPONENT;

        while (size * POW10[top]! > CONCLUSIVE) {
            top--;
        }

        if (!isMultiple(value, top)) {
            e = top + 1;
        }
    }

    for (; e <= MAX_EXPONENT; e++) {
        // Also rejects NaN and the infinities.
        if (!(Math.round(size * POW10[e]!) <= MAX_INT)) {
            return -1;
        }

        if (isMultiple(value, e)) {
            return e;
        }
    }

    return -1;
}

function isMultiple(value: number, e: number): boolean {
    return Math.round(value * POW10[e]!) / POW10[e]! === value;
}


// Picks the exponent that covers the sample, letting a lone high-precision value fall out as an
// exception instead of multiplying every other value by it.
function chooseExponent(values: Float64Array, start: number, count: number): number {
    let failed = 0,
        likely = 0,
        sampled = 0,
        step = Math.max(1, Math.floor(count / SAMPLES));

    exponents.fill(0);

    for (let i = 0; i < count; i += step) {
        let e = exponentOf(values[start + i]!, likely);

        sampled++;

        if (e < 0) {
            if (++failed > 8 && failed * 2 > sampled) {
                return -1;
            }
        }
        else {
            exponents[e]!++;
            likely = e;
        }
    }

    if (failed * 4 > sampled) {
        return -1;
    }

    let allowed = Math.floor(sampled / 24);

    for (let e = MAX_EXPONENT; e >= 0; e--) {
        if (exponents[e]! > allowed) {
            return e;
        }

        allowed -= exponents[e]!;
    }

    return 0;
}


function toInts(values: Float64Array, start: number, count: number, scale: number): number {
    let failed = 0,
        previous = 0;

    for (let i = 0; i < count; i++) {
        let value = values[start + i]!,
            k = Math.round(value * scale);

        if (k / scale === value && k <= MAX_INT && k >= -MAX_INT && (k !== 0 || 1 / value > 0)) {
            previous = k;
        }
        else {
            exceptions[failed++] = i;
        }

        ints[i] = previous;
    }

    // Leading exceptions had no previous value to borrow; reuse the first real one.
    if (failed > 0 && failed < count && exceptions[0] === 0) {
        let first = 0;

        while (first < failed && exceptions[first] === first) {
            first++;
        }

        for (let i = 0; i < first; i++) {
            ints[i] = ints[first]!;
        }
    }

    return failed;
}


function bitLength(value: number): number {
    return value < 4294967296 ? 32 - Math.clz32(value) : 64 - Math.clz32(value / 4294967296);
}


let bestBits = 0,
    bestWidth = 0;

// Finds the pack width with the lowest total cost once wider residuals become patches.
function chooseWidth(source: Float64Array, count: number, base: number, max: number): void {
    let top = bitLength(max - base);

    // Most vectors have no outliers. When a sample shows no gain from patching, the full width
    // stands and the per-value histogram is skipped.
    if (top <= 32 && count > SAMPLES * 4) {
        histogram(source, count, base, top, Math.floor(count / (SAMPLES * 2)));

        if (bestWidth === top) {
            bestBits = count * top;

            return;
        }
    }

    histogram(source, count, base, top, 1);
}

function histogram(source: Float64Array, count: number, base: number, top: number, step: number): void {
    let patchBits = 0,
        total = 0;

    widths.fill(0);

    for (let i = 0; i < count; i += step) {
        widths[bitLength(source[i]! - base)]!++;
        total++;
    }

    bestBits = Infinity;

    for (let width = top; width >= 0; width--) {
        if (width <= 32) {
            let bits = total * width + patchBits;

            if (bits < bestBits) {
                bestBits = bits;
                bestWidth = width;
            }
        }

        patchBits += widths[width]! * (16 + 8 * Math.ceil((width + 1) / 7));
    }
}


function encodeInts(count: number, exponent: number, failed: number, limit: number, values: Float64Array, start: number, out: Writer): boolean {
    let max = -Infinity,
        maxDelta = -Infinity,
        min = Infinity,
        minDelta = Infinity,
        previous = ints[0]!;

    for (let i = 0; i < count; i++) {
        let k = ints[i]!,
            delta = k - previous;

        if (k < min) {
            min = k;
        }

        if (k > max) {
            max = k;
        }

        if (i > 0) {
            deltas[i] = delta;

            if (delta < minDelta) {
                minDelta = delta;
            }

            if (delta > maxDelta) {
                maxDelta = delta;
            }
        }

        previous = k;
    }

    chooseWidth(ints, count, min, max);

    let base = min,
        bits = bestBits,
        mode = FOR,
        source = ints,
        step = 0,
        width = bestWidth;

    // A delta column only pays when its spread is smaller; skip the second histogram otherwise.
    if (count > 2 && maxDelta - minDelta < max - min) {
        deltas[0] = minDelta;
        chooseWidth(deltas, count, minDelta, maxDelta);

        if (bestBits + 16 < bits) {
            base = ints[0]! - minDelta;
            bits = bestBits;
            mode = DELTA;
            source = deltas;
            step = minDelta;
            width = bestWidth;
        }
    }

    if (bits + failed * 80 >= limit) {
        return false;
    }

    let offset = mode === FOR ? min : step,
        patches = 0,
        span = 2 ** width;

    for (let i = 0; i < count; i++) {
        let residual = source[i]! - offset;

        if (residual < span) {
            residuals[i] = residual;
        }
        else {
            residuals[i] = 0;
            patches++;
        }
    }

    out.u8(mode | (patches > 0 ? PATCHES : 0) | (failed > 0 ? EXCEPTIONS : 0));
    out.u8(exponent);
    out.u8(width);
    out.int(base);

    if (mode === DELTA) {
        out.int(step);
    }

    let at = out.reserve(packedBytes(count, width));

    pack(residuals, count, width, out.buf, at);

    if (patches > 0) {
        out.uint(patches);

        for (let i = 0, last = 0; i < count; i++) {
            let residual = source[i]! - offset;

            if (residual >= span) {
                out.uint(i - last);
                out.uint(residual);
                last = i;
            }
        }
    }

    if (failed > 0) {
        out.uint(failed);

        for (let i = 0, last = 0; i < failed; i++) {
            let index = exceptions[i]!;

            out.uint(index - last);
            out.f64(values[start + index]!);
            last = index;
        }
    }

    return true;
}


function encodeBits(count: number, out: Writer): void {
    let low = 0,
        max = 0,
        min = 0xFFFFFFFF;

    for (let i = 0; i < count; i++) {
        let high = scratchWords[i * 2 + 1]!;

        // Rotate the sign into the lowest bit so values differing only in sign stay close.
        high = ((high << 1) | (high >>> 31)) >>> 0;
        halves[i] = high;
        low |= scratchWords[i * 2]!;

        if (high < min) {
            min = high;
        }

        if (high > max) {
            max = high;
        }
    }

    let highWidth = 32 - Math.clz32(max - min),
        zeros = low === 0 ? 32 : 31 - Math.clz32(low & -low),
        lowWidth = 32 - zeros;

    if (highWidth + lowWidth > 62) {
        out.u8(RAW);
        out.bytes(scratchBytes.subarray(0, count * 8));

        return;
    }

    out.u8(BITS);
    out.u8(highWidth);
    out.u8(zeros);
    out.u32(min);

    for (let i = 0; i < count; i++) {
        residuals[i] = halves[i]! - min;
    }

    let at = out.reserve(packedBytes(count, highWidth));

    pack(residuals, count, highWidth, out.buf, at);

    if (lowWidth > 0) {
        for (let i = 0; i < count; i++) {
            residuals[i] = scratchWords[i * 2]! >>> zeros;
        }

        at = out.reserve(packedBytes(count, lowWidth));
        pack(residuals, count, lowWidth, out.buf, at);
    }
}


// Scalar with the decimal trick applied: `[exponent][varint]`, or `[255][f64]`.
function writeNumber(value: number, out: Writer): void {
    let exponent = value === 0 && 1 / value < 0 ? -1 : exponentOf(value);

    if (exponent < 0) {
        out.u8(RAW_NUMBER);
        out.f64(value);
    }
    else {
        out.u8(exponent);
        out.int(Math.round(value * POW10[exponent]!));
    }
}

function readNumber(from: Reader): number {
    let exponent = from.u8();

    if (exponent === RAW_NUMBER) {
        return from.f64();
    }

    return from.int() / scaleOf(exponent);
}


function scaleOf(exponent: number): number {
    if (exponent > MAX_EXPONENT) {
        throw new Error('@esportsplus/data: columnar vector has an invalid exponent');
    }

    return POW10[exponent]!;
}


function encodeNumbers(values: Float64Array, start: number, count: number, out: Writer): void {
    if (count === 0) {
        return;
    }

    let first = values[start]!,
        same = 1;

    while (same < count && Object.is(values[start + same], first)) {
        same++;
    }

    if (same === count) {
        out.u8(CONST);
        writeNumber(first, out);

        return;
    }

    let exponent = chooseExponent(values, start, count);

    if (exponent >= 0) {
        let failed = toInts(values, start, count, POW10[exponent]!);

        // The sample missed a more precise group; widen once before giving up on decimals.
        while (failed * 16 > count && exponent < MAX_EXPONENT) {
            let next = exponentOf(values[start + exceptions[0]!]!);

            if (next <= exponent) {
                break;
            }

            exponent = next;
            failed = toInts(values, start, count, POW10[exponent]!);
        }

        if (failed * 2 < count && encodeInts(count, exponent, failed, count * 62, values, start, out)) {
            return;
        }
    }

    scratch.set(values.subarray(start, start + count));
    encodeBits(count, out);
}


// `padded`: what follows the values in `out`, up to the next multiple of 32, may be overwritten.
function decodeNumbers(from: Reader, out: Float64Array, start: number, count: number, padded = false): void {
    if (count === 0) {
        return;
    }

    let header = from.u8(),
        mode = header & 0x0F;

    switch (mode) {
        case CONST:
            out.fill(readNumber(from), start, start + count);

            return;

        case FOR:
        case DELTA: {
            let scale = scaleOf(from.u8()),
                width = readWidth(from),
                base = from.int(),
                step = mode === DELTA ? from.int() : 0,
                at = from.skip(packedBytes(count, width));

            if (header & PATCHES) {
                unpack(from.buf, at, width, count, scratch, 0, 0, 0, false, 1, true);
                readPatches(from, scratch, 0, count, false);

                for (let i = 0; i < count; i++) {
                    if (mode === DELTA) {
                        base += step + scratch[i]!;
                        out[start + i] = base / scale;
                    }
                    else {
                        out[start + i] = (base + scratch[i]!) / scale;
                    }
                }
            }
            else {
                unpack(from.buf, at, width, count, out, start, base, step, mode === DELTA, scale, padded);
            }

            if (header & EXCEPTIONS) {
                readPatches(from, out, start, count, true);
            }

            return;
        }

        case BITS: {
            let highWidth = readWidth(from),
                zeros = readWidth(from),
                min = from.u32(),
                lowWidth = 32 - zeros;

            unpack(from.buf, from.skip(packedBytes(count, highWidth)), highWidth, count, halves, 0, min, 0, false, 1, true);

            if (lowWidth > 0) {
                unpack(from.buf, from.skip(packedBytes(count, lowWidth)), lowWidth, count, deltas, 0, 0, 0, false, 1, true);
            }

            for (let i = 0; i < count; i++) {
                let high = halves[i]! >>> 0;

                // Shifting by 32 is a shift by 0 in JS, but zeros === 32 implies lowWidth === 0.
                scratchWords[i * 2] = lowWidth > 0 ? deltas[i]! << zeros : 0;
                scratchWords[i * 2 + 1] = (high >>> 1) | (high << 31);
            }

            copyScratch(out, start, count);

            return;
        }

        case RAW: {
            let buf = from.buf,
                p = from.skip(count * 8);

            for (let i = 0, n = count * 2; i < n; i++, p += 4) {
                scratchWords[i] = buf[p]! | (buf[p + 1]! << 8) | (buf[p + 2]! << 16) | (buf[p + 3]! << 24);
            }

            copyScratch(out, start, count);

            return;
        }

        default:
            throw new Error('@esportsplus/data: columnar vector has an unknown encoding ' + mode);
    }
}


function copyScratch(out: Float64Array, start: number, count: number): void {
    for (let i = 0; i < count; i++) {
        out[start + i] = scratch[i]!;
    }
}

function readWidth(from: Reader): number {
    let width = from.u8();

    if (width > 32) {
        throw new Error('@esportsplus/data: columnar vector has an invalid width');
    }

    return width;
}


function readPatches(from: Reader, out: Float64Array, start: number, count: number, raw: boolean): void {
    let patches = from.uint();

    for (let i = 0, index = 0; i < patches; i++) {
        index += from.uint();

        if (index >= count) {
            throw new Error('@esportsplus/data: columnar patch is out of range');
        }

        out[start + index] = raw ? from.f64() : from.uint();
    }
}


export { decodeNumbers, encodeNumbers, exponentOf, MAX_EXPONENT, MAX_INT, POW10 };
