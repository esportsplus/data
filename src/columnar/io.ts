// Byte cursors shared by the columnar formats. Both work on plain Uint8Arrays so the same code
// runs in Node, workers and browsers.

import { allocUnsafe, byteLen, decodeUtf8, writeUtf8 } from '../sbc/platform';


const TRUNCATED = '@esportsplus/data: columnar data is truncated';


let f64 = new Float64Array(1),
    f64Bytes = new Uint8Array(f64.buffer);


class Reader {
    // Values this reader may still produce. Constant and all-null runs cost almost no bytes, so
    // without a ceiling a tiny hostile payload could demand gigabytes.
    cells: number;

    constructor(readonly buf: Uint8Array, public pos: number, public end: number, cells: number) {
        this.cells = cells;
    }

    bytes(length: number): Uint8Array {
        let start = this.skip(length);

        return this.buf.subarray(start, start + length);
    }

    f64(): number {
        let start = this.skip(8);

        for (let i = 0; i < 8; i++) {
            f64Bytes[i] = this.buf[start + i]!;
        }

        return f64[0]!;
    }

    // Signed integer up to 2^52 in magnitude.
    int(): number {
        let value = this.uint();

        return value % 2 === 0 ? value / 2 : -(value + 1) / 2;
    }

    skip(length: number): number {
        let start = this.pos;

        if (length > this.end - start) {
            throw new Error(TRUNCATED);
        }

        this.pos = start + length;

        return start;
    }

    str(): string {
        return this.utf8(this.uint());
    }

    take(count: number): void {
        if ((this.cells -= count) < 0) {
            throw new Error('@esportsplus/data: columnar data exceeds the maxCells limit');
        }
    }

    u32(): number {
        let buf = this.buf,
            p = this.skip(4);

        return (buf[p]! | (buf[p + 1]! << 8) | (buf[p + 2]! << 16) | (buf[p + 3]! << 24)) >>> 0;
    }

    u8(): number {
        return this.buf[this.skip(1)]!;
    }

    // Unsigned varint up to 2^53.
    uint(): number {
        let byte = this.u8(),
            value = byte & 127;

        for (let scale = 128; byte > 127; scale *= 128) {
            if (scale > 2 ** 49) {
                throw new Error('@esportsplus/data: columnar varint is too long');
            }

            byte = this.u8();
            value += (byte & 127) * scale;
        }

        return value;
    }

    utf8(length: number): string {
        let start = this.skip(length);

        return decodeUtf8(this.buf, start, start + length);
    }
}

class Writer {
    buf: Uint8Array;

    pos = 0;

    constructor(size: number) {
        this.buf = allocUnsafe(size);
    }

    bytes(value: Uint8Array): void {
        let start = this.reserve(value.length);

        this.buf.set(value, start);
    }

    f64(value: number): void {
        let start = this.reserve(8);

        f64[0] = value;

        for (let i = 0; i < 8; i++) {
            this.buf[start + i] = f64Bytes[i]!;
        }
    }

    finish(): Uint8Array {
        let out = allocUnsafe(this.pos);

        out.set(this.buf.subarray(0, this.pos));

        return out;
    }

    int(value: number): void {
        this.uint(value < 0 ? -value * 2 - 1 : value * 2);
    }

    // Puts the byte length of everything written since `start` in front of it, as a varint.
    prefix(start: number): void {
        let end = this.pos,
            length = end - start,
            size = 1;

        for (let rest = length; rest > 127; rest = Math.floor(rest / 128)) {
            size++;
        }

        this.reserve(size);
        this.buf.copyWithin(start + size, start, end);
        this.pos = start;
        this.uint(length);
        this.pos = end + size;
    }

    // Returns the start of `length` writable bytes and advances past them. May replace `buf`, so
    // read `buf` after calling this, never in the same expression.
    reserve(length: number): number {
        let start = this.pos,
            end = start + length;

        if (end > this.buf.length) {
            let grown = allocUnsafe(Math.max(end, this.buf.length * 2));

            grown.set(this.buf.subarray(0, start));
            this.buf = grown;
        }

        this.pos = end;

        return start;
    }

    str(value: string): void {
        this.uint(byteLen(value));
        this.utf8(value);
    }

    u32(value: number): void {
        this.setU32(this.reserve(4), value);
    }

    u8(value: number): void {
        let at = this.reserve(1);

        this.buf[at] = value;
    }

    uint(value: number): void {
        while (value > 127) {
            this.u8((value % 128) | 128);
            value = Math.floor(value / 128);
        }

        this.u8(value);
    }

    setU32(at: number, value: number): void {
        let buf = this.buf;

        buf[at] = value;
        buf[at + 1] = value >>> 8;
        buf[at + 2] = value >>> 16;
        buf[at + 3] = value >>> 24;
    }

    utf8(value: string): number {
        let length = byteLen(value),
            start = this.reserve(length);

        if (length > 0) {
            writeUtf8.call(this.buf, value, start, length);
        }

        return length;
    }
}


export { Reader, TRUNCATED, Writer };
