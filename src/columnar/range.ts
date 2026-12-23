// Adaptive binary range coder (the LZMA construction with two-speed probabilities).
//
// Every decision is coded against a probability that both ends learn from the data itself, so an
// outcome that is right 99.9% of the time costs about 0.0015 bits. That is what lets a frame in
// which nothing happened shrink to a couple of bytes without any special-casing.

import type { Writer } from './io';


const HALF = 32768;

const TOP = 2 ** 24;


// Two probabilities of "bit is 0" per context: one adapts fast, one slowly; their mean is used.
type Contexts = Uint16Array;


function createContexts(count: number): Contexts {
    return new Uint16Array(count * 2).fill(HALF);
}


class RangeEncoder {
    private cache = 0;

    private low = 0;

    private pending = 0;

    private range = 0xFFFFFFFF;

    private started = false;

    constructor(private readonly out: Writer) {}

    bit(contexts: Contexts, index: number, bit: number): void {
        let at = index * 2,
            fast = contexts[at]!,
            slow = contexts[at + 1]!,
            bound = (this.range >>> 16) * ((fast + slow) >>> 1);

        if (bit === 0) {
            this.range = bound;
            contexts[at] = fast + ((65535 - fast) >> 4);
            contexts[at + 1] = slow + ((65535 - slow) >> 7);
        }
        else {
            this.low += bound;
            this.range = (this.range - bound) >>> 0;
            contexts[at] = fast - (fast >> 4);
            contexts[at + 1] = slow - (slow >> 7);
        }

        while (this.range < TOP) {
            this.range = (this.range * 256) >>> 0;
            this.shift();
        }
    }

    // `width` equiprobable bits, width <= 16.
    direct(value: number, width: number): void {
        this.range = this.range >>> width;
        this.low += this.range * value;

        while (this.range < TOP) {
            this.range = (this.range * 256) >>> 0;
            this.shift();
        }
    }

    // Emits only as many bytes as it takes to land inside the final interval; the decoder reads
    // zeros past the end.
    finish(): void {
        for (let bytes = 1; bytes <= 4; bytes++) {
            let unit = 2 ** (32 - bytes * 8),
                value = Math.ceil(this.low / unit) * unit;

            if (value < this.low + this.range) {
                this.low = value;

                for (let i = 0; i <= bytes; i++) {
                    this.shift();
                }

                return;
            }
        }
    }

    // Symbol in [0, 2^bits), most significant bit first; uses 2^bits contexts from `base`.
    tree(contexts: Contexts, base: number, bits: number, symbol: number): void {
        for (let i = bits - 1, node = 1; i >= 0; i--) {
            let bit = (symbol >>> i) & 1;

            this.bit(contexts, base + node, bit);
            node = node * 2 + bit;
        }
    }

    // Moves the top byte of `low` out, holding back runs of 0xFF until a carry can no longer occur.
    private shift(): void {
        if (this.low < 0xFF000000 || this.low >= 4294967296) {
            let carry = this.low >= 4294967296 ? 1 : 0;

            // The very first byte is always zero; do not spend it.
            if (this.started) {
                this.out.u8(this.cache + carry);
            }

            this.started = true;

            for (; this.pending > 0; this.pending--) {
                this.out.u8(0xFF + carry);
            }

            this.cache = Math.floor(this.low / TOP) & 0xFF;
        }
        else {
            this.pending++;
        }

        this.low = (this.low % TOP) * 256;
    }
}


class RangeDecoder {
    private code = 0;

    private range = 0xFFFFFFFF;

    constructor(private readonly buf: Uint8Array, private pos: number, private readonly end: number) {
        for (let i = 0; i < 4; i++) {
            this.code = ((this.code << 8) | this.next()) >>> 0;
        }
    }

    bit(contexts: Contexts, index: number): number {
        let at = index * 2,
            bit = 0,
            fast = contexts[at]!,
            slow = contexts[at + 1]!,
            bound = (this.range >>> 16) * ((fast + slow) >>> 1);

        if (this.code < bound) {
            this.range = bound;
            contexts[at] = fast + ((65535 - fast) >> 4);
            contexts[at + 1] = slow + ((65535 - slow) >> 7);
        }
        else {
            bit = 1;
            this.code = this.code - bound;
            this.range = (this.range - bound) >>> 0;
            contexts[at] = fast - (fast >> 4);
            contexts[at + 1] = slow - (slow >> 7);
        }

        while (this.range < TOP) {
            this.range = (this.range * 256) >>> 0;
            this.code = ((this.code << 8) | this.next()) >>> 0;
        }

        return bit;
    }

    direct(width: number): number {
        this.range = this.range >>> width;

        // Only a corrupt stream can exceed the interval; clamp so the caller sees a valid symbol.
        let value = Math.min(Math.floor(this.code / this.range), 2 ** width - 1);

        this.code = (this.code - value * this.range) >>> 0;

        while (this.range < TOP) {
            this.range = (this.range * 256) >>> 0;
            this.code = ((this.code << 8) | this.next()) >>> 0;
        }

        return value;
    }

    tree(contexts: Contexts, base: number, bits: number): number {
        let node = 1;

        for (let i = 0; i < bits; i++) {
            node = node * 2 + this.bit(contexts, base + node);
        }

        return node - 2 ** bits;
    }

    private next(): number {
        // The encoder trims at most four bytes of slack, so reading further means a cut frame.
        if (this.pos >= this.end + 4) {
            throw new Error('@esportsplus/data: stream frame is truncated');
        }

        return this.pos < this.end ? this.buf[this.pos++]! : (this.pos++, 0);
    }
}


export { createContexts, RangeDecoder, RangeEncoder };
export type { Contexts };
