// FSST — Fast Static Symbol Table string compression (Boncz, Neumann, Leis; VLDB 2020).
//
// Up to 255 frequent byte sequences of 1-8 bytes each get a one-byte code; bytes no symbol covers
// are escaped as `255 byte`. The table is trained once per column on a small sample and every
// vector decompresses independently, unlike block compressors such as LZ4 or deflate.

import { byteLen, writeUtf8 } from '../sbc/platform';

import type { Reader, Writer } from './io';


type SymbolTable = {
    count: number;
    lengths: Uint8Array;
    // 8 bytes per symbol, zero padded.
    symbols: Uint8Array;
};


const CANDIDATES = 16384;

const ESCAPE = 255;

const HASH = 4096;

const NONE = 0xFFFF;

const ROUNDS = 5;

const SAMPLE = 8192;


// Matcher state for the table being trained or used to compress.
let candidateBytes = new Uint32Array(CANDIDATES * 2),
    candidateGains = new Uint32Array(CANDIDATES),
    candidateLengths = new Uint8Array(CANDIDATES),
    // Open-addressing index over the candidates: position + 1, or 0 when the slot is free.
    candidateSlots = new Uint16Array(CANDIDATES * 2),
    candidates = 0,
    hashCodes = new Uint16Array(HASH),
    pairCounts = new Uint16Array(512 * 512),
    pairTouched = new Uint32Array(SAMPLE),
    shortCodes = new Uint16Array(65536),
    singleCounts = new Uint32Array(512),
    singles = new Uint16Array(256),
    text = new Uint8Array(65536);


function hash(a: number, b: number, c: number): number {
    return (Math.imul(a | (b << 8) | (c << 16), 0x9E3779B1) >>> 20) & (HASH - 1);
}


function load(table: SymbolTable): void {
    let { count, lengths, symbols } = table;

    hashCodes.fill(NONE);
    shortCodes.fill(NONE);
    singles.fill(NONE);

    for (let code = count - 1; code >= 0; code--) {
        let at = code * 8,
            length = lengths[code]!;

        if (length === 1) {
            singles[symbols[at]!] = code;
        }
        else if (length === 2) {
            shortCodes[symbols[at]! | (symbols[at + 1]! << 8)] = code;
        }
        else {
            // Codes are ordered by gain, so on a collision the most valuable symbol is written last.
            hashCodes[hash(symbols[at]!, symbols[at + 1]!, symbols[at + 2]!)] = code;
        }
    }
}


// Longest-match lookup at `p`; NONE when no symbol covers the byte.
function match(table: SymbolTable, buf: Uint8Array, p: number, end: number): number {
    let first = buf[p]!;

    if (p + 2 < end) {
        let code = hashCodes[hash(first, buf[p + 1]!, buf[p + 2]!)]!;

        if (code !== NONE) {
            let at = code * 8,
                length = table.lengths[code]!,
                symbols = table.symbols;

            if (p + length <= end) {
                let i = 0;

                while (i < length && symbols[at + i] === buf[p + i]) {
                    i++;
                }

                if (i === length) {
                    return code;
                }
            }
        }
    }

    if (p + 1 < end) {
        let code = shortCodes[first | (buf[p + 1]! << 8)]!;

        if (code !== NONE) {
            return code;
        }
    }

    return singles[first]!;
}


// Compressed size of `buf[0, end)` under the loaded table.
function measure(table: SymbolTable, buf: Uint8Array, end: number): number {
    let size = 0;

    for (let p = 0; p < end;) {
        let code = match(table, buf, p, end);

        if (code === NONE) {
            p++;
            size += 2;
        }
        else {
            p += table.lengths[code]!;
            size++;
        }
    }

    return size;
}


function gather(values: ArrayLike<string>, count: number): number {
    let at = 0,
        step = Math.max(1, Math.floor(count / 256));

    for (let i = 0; i < count && at < SAMPLE; i += step) {
        let value = values[i]!.slice(0, 256),
            length = byteLen(value);

        if (at + length > SAMPLE) {
            break;
        }

        writeUtf8.call(text, value, at, length);
        at += length;
    }

    return at;
}


// Returns null when the column would not shrink enough to pay for the slower decode.
function trainSymbols(values: ArrayLike<string>, count: number): SymbolTable | null {
    let end = gather(values, count);

    if (end < 4096) {
        return null;
    }

    let table: SymbolTable = { count: 0, lengths: new Uint8Array(256), symbols: new Uint8Array(2048) };

    load(table);

    for (let round = 0; round < ROUNDS; round++) {
        // Early rounds only grow symbols that later rounds will revise, so a part of the sample does.
        let limit = round < 3 ? Math.floor(end / (8 >>> round)) : end,
            pairs = 0,
            previous = -1;

        singleCounts.fill(0);

        // Ids below 256 are current codes, 256 + byte is an uncovered byte.
        for (let p = 0; p < limit;) {
            let code = match(table, text, p, limit),
                id = code === NONE ? 256 + text[p]! : code;

            singleCounts[id]!++;

            if (previous >= 0) {
                let pair = previous * 512 + id;

                if (pairCounts[pair]!++ === 0) {
                    pairTouched[pairs++] = pair;
                }
            }

            p += code === NONE ? 1 : table.lengths[code]!;
            previous = id;
        }

        table = select(table, pairs);
        load(table);
    }

    return measure(table, text, end) + table.count * 4 < end * 0.75 ? table : null;
}


function addCandidate(low: number, high: number, length: number, uses: number): void {
    // An uncovered byte costs two, so single-byte symbols are worth more than their length.
    let gain = uses * (length === 1 ? 8 : length),
        slot = (Math.imul(low, 0x9E3779B1) ^ Math.imul(high + length, 0x85EBCA6B)) >>> 17;

    for (;; slot = (slot + 1) & (CANDIDATES * 2 - 1)) {
        let i = candidateSlots[slot]! - 1;

        if (i < 0) {
            break;
        }

        if (candidateBytes[i * 2] === low && candidateBytes[i * 2 + 1] === high && candidateLengths[i] === length) {
            candidateGains[i]! += gain;

            return;
        }
    }

    candidateBytes[candidates * 2] = low;
    candidateBytes[candidates * 2 + 1] = high;
    candidateGains[candidates] = gain;
    candidateLengths[candidates] = length;
    candidateSlots[slot] = ++candidates;
}

// Next generation: the 255 candidates (current symbols and concatenated neighbours) that would
// have saved the most bytes. Symbols are handled as two 32-bit halves.
function select(table: SymbolTable, pairs: number): SymbolTable {
    let halves = new Uint32Array(table.symbols.buffer),
        next: SymbolTable = { count: 0, lengths: new Uint8Array(256), symbols: new Uint8Array(2048) },
        nextHalves = new Uint32Array(next.symbols.buffer);

    candidates = 0;
    candidateSlots.fill(0);

    for (let id = 0; id < 512; id++) {
        if (singleCounts[id]! > 0) {
            if (id < 256) {
                addCandidate(halves[id * 2]!, halves[id * 2 + 1]!, table.lengths[id]!, singleCounts[id]!);
            }
            else {
                addCandidate(id - 256, 0, 1, singleCounts[id]!);
            }
        }
    }

    for (let i = 0; i < pairs; i++) {
        let pair = pairTouched[i]!,
            left = pair >>> 9,
            right = pair & 511,
            uses = pairCounts[pair]!;

        pairCounts[pair] = 0;

        let length = left < 256 ? table.lengths[left]! : 1;

        if (uses < 2 || length === 8) {
            continue;
        }

        let high = left < 256 ? halves[left * 2 + 1]! : 0,
            low = left < 256 ? halves[left * 2]! : left - 256,
            rightHigh = right < 256 ? halves[right * 2 + 1]! : 0,
            rightLow = right < 256 ? halves[right * 2]! : right - 256,
            shift = (length & 3) * 8;

        if (length >= 4) {
            high |= rightLow << shift;
        }
        else {
            low |= rightLow << shift;
            high = (rightHigh << shift) | (rightLow >>> (32 - shift));
        }

        addCandidate(low >>> 0, high >>> 0, Math.min(8, length + (right < 256 ? table.lengths[right]! : 1)), uses);
    }

    // Sorting `gain, age` packed into one double is far cheaper than sorting objects by a callback.
    let order = new Float64Array(candidates);

    for (let i = 0; i < candidates; i++) {
        order[i] = candidateGains[i]! * CANDIDATES + CANDIDATES - 1 - i;
    }

    order.sort();
    next.count = Math.min(ESCAPE, candidates);

    for (let i = 0; i < next.count; i++) {
        let from = CANDIDATES - 1 - order[candidates - 1 - i]! % CANDIDATES;

        next.lengths[i] = candidateLengths[from]!;
        nextHalves[i * 2] = candidateBytes[from * 2]!;
        nextHalves[i * 2 + 1] = candidateBytes[from * 2 + 1]!;
    }

    return next;
}


// `load(table)` must have run since the table was trained; one column compresses at a time.
function writeCompressed(table: SymbolTable, value: string, out: Writer): void {
    let length = byteLen(value);

    if (length > text.length) {
        text = new Uint8Array(length * 2);
    }

    writeUtf8.call(text, value, 0, length);
    out.uint(length);

    let sizeAt = out.reserve(4),
        start = out.reserve(length * 2),
        buf = out.buf,
        o = start;

    for (let p = 0; p < length;) {
        let code = match(table, text, p, length);

        if (code === NONE) {
            buf[o++] = ESCAPE;
            buf[o++] = text[p++]!;
        }
        else {
            buf[o++] = code;
            p += table.lengths[code]!;
        }
    }

    out.setU32(sizeAt, o - start);
    out.pos = o;
}


function readCompressed(table: SymbolTable, from: Reader): { buf: Uint8Array; length: number } {
    let length = from.uint(),
        size = from.u32(),
        p = from.skip(size),
        end = p + size;

    // A code expands to at most eight bytes, which bounds the allocation by the payload size.
    if (length > size * 8) {
        throw new Error('@esportsplus/data: columnar text is corrupt');
    }

    // Eight spare bytes let every symbol be copied without checking its length.
    if (length + 8 > text.length) {
        text = new Uint8Array((length + 8) * 2);
    }

    let buf = from.buf,
        { lengths, symbols } = table,
        o = 0,
        out = text;

    while (p < end && o <= length) {
        let code = buf[p++]!;

        if (code === ESCAPE) {
            out[o++] = buf[p++]!;
            continue;
        }

        let at = code * 8,
            size = lengths[code]!;

        out[o] = symbols[at]!;
        out[o + 1] = symbols[at + 1]!;

        if (size > 2) {
            out[o + 2] = symbols[at + 2]!;
            out[o + 3] = symbols[at + 3]!;

            if (size > 4) {
                out[o + 4] = symbols[at + 4]!;
                out[o + 5] = symbols[at + 5]!;
                out[o + 6] = symbols[at + 6]!;
                out[o + 7] = symbols[at + 7]!;
            }
        }

        o += size;
    }

    if (o !== length || p !== end) {
        throw new Error('@esportsplus/data: columnar text is corrupt');
    }

    return { buf: out, length };
}


function writeSymbols(table: SymbolTable, out: Writer): void {
    out.u8(table.count);
    out.bytes(table.lengths.subarray(0, table.count));

    for (let i = 0; i < table.count; i++) {
        out.bytes(table.symbols.subarray(i * 8, i * 8 + table.lengths[i]!));
    }
}


function readSymbols(from: Reader): SymbolTable {
    let count = from.u8(),
        table: SymbolTable = { count, lengths: new Uint8Array(256), symbols: new Uint8Array(2048) };

    table.lengths.set(from.bytes(count));

    for (let i = 0; i < count; i++) {
        if (table.lengths[i]! < 1 || table.lengths[i]! > 8) {
            throw new Error('@esportsplus/data: columnar symbol table is corrupt');
        }

        table.symbols.set(from.bytes(table.lengths[i]!), i * 8);
    }

    return table;
}


export { load, readCompressed, readSymbols, trainSymbols, writeCompressed, writeSymbols };
export type { SymbolTable };
