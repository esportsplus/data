// Short strings of one record field. Fields such as a status, a side or a symbol hold a handful of
// values, and finding the last string made from the same bytes is cheaper than making it again. It
// also leaves one string in memory where there would be one per record.

import { readStr } from './platform';


// Bytes of the strings looked up. Up to three are made faster than they are found.
const LONGEST = 32;

const SHORTEST = 4;

// Reads after which a field that mostly holds new strings (names, ids) stops looking.
const PROBATION = 64;

const SLOTS = 16;

// Per slot: byte length, first four bytes, last four, and the words between them.
const STRIDE = LONGEST / 4 + 1;


function wordAt(buf: Uint8Array, p: number): number {
    return buf[p]! | (buf[p + 1]! << 8) | (buf[p + 2]! << 16) | (buf[p + 3]! << 24);
}


class Strings {
    private hits = 0;

    private reads = 0;

    private seen: string[] = new Array<string>(SLOTS).fill('');

    // Null once the field has turned out not to repeat.
    private words: Int32Array | null = new Int32Array(SLOTS * STRIDE);


    read(buf: Uint8Array, start: number, length: number): string {
        let words = this.words;

        if (words === null || length < SHORTEST || length > LONGEST) {
            return readStr(buf, start, length);
        }

        let end = start + length - 4,
            first = wordAt(buf, start),
            last = wordAt(buf, end),
            slot = Math.imul(first ^ Math.imul(last, 0x9E3779B1) ^ length, 0x85EBCA6B) >>> 28,
            w = slot * STRIDE;

        if (++this.reads === PROBATION) {
            if (this.hits * 2 < PROBATION) {
                this.seen = [];
                this.words = null;

                return readStr(buf, start, length);
            }

            this.hits = this.reads = 0;
        }

        if (words[w] === length && words[w + 1] === first && words[w + 2] === last) {
            let i = w + 3,
                p = start + 4;

            while (p < end && words[i] === wordAt(buf, p)) {
                i++;
                p += 4;
            }

            if (p >= end) {
                this.hits++;

                return this.seen[slot]!;
            }
        }

        words[w] = length;
        words[w + 1] = first;
        words[w + 2] = last;

        for (let i = w + 3, p = start + 4; p < end; i++, p += 4) {
            words[i] = wordAt(buf, p);
        }

        return this.seen[slot] = readStr(buf, start, length);
    }
}


export { SHORTEST, Strings };
