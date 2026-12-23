// String columns.
//
// Decoding a string normally means one native call per value. A column stores its strings as one
// contiguous UTF-8 run plus their lengths in UTF-16 units, so the whole vector costs a single
// native decode followed by `slice` calls. Repetitive columns go through a dictionary instead,
// where decoding is an array lookup and equal rows share one string.

import { decodeUtf8 } from '../sbc/platform';
import { readCompressed, writeCompressed } from './fsst';
import { decodeNumbers, encodeNumbers } from './numbers';

import type { SymbolTable } from './fsst';
import type { Reader, Writer } from './io';


const CACHE = 256;

// Entries searched one by one.
const FEW = 12;

const MAX_DICTIONARY = 65536;


let cacheCodes = new Uint32Array(CACHE),
    cacheKeys: (string | undefined)[] = new Array<string | undefined>(CACHE).fill(undefined),
    cacheSlots = new Uint8Array(CACHE),
    lengths = new Float64Array(1024);


// Assigns dictionary codes, or returns null as soon as the column looks too distinct to benefit.
function buildDictionary(values: string[], count: number, codes: Float64Array): string[] | null {
    let dictionary: string[] = [],
        // Not needed while there are few enough to look through.
        index: Map<string, number> | null = null,
        limit = Math.min(MAX_DICTIONARY, Math.max(1, count >>> 1)),
        result: string[] | null = dictionary,
        touched = 0;

    for (let i = 0; i < count; i++) {
        let value = values[i]!,
            length = value.length,
            slot = length === 0 ? 0 : (value.charCodeAt(0) * 31 + value.charCodeAt(length - 1) * 7 + length) & (CACHE - 1);

        if (cacheKeys[slot] === value) {
            codes[i] = cacheCodes[slot]!;
            continue;
        }

        let code = index ? index.get(value) ?? -1 : dictionary.indexOf(value);

        if (code < 0) {
            code = dictionary.length;

            // Bail early on unique columns: after 256 rows, more than 3/4 distinct will not recover.
            if (code >= limit || (i > 256 && code * 4 > i * 3)) {
                result = null;
                break;
            }

            dictionary.push(value);

            if (index) {
                index.set(value, code);
            }
            else if (code === FEW) {
                index = new Map(dictionary.map((known, at) => [known, at]));
            }
        }

        if (touched < CACHE) {
            cacheSlots[touched++] = slot;
        }

        cacheCodes[slot] = code;
        cacheKeys[slot] = value;
        codes[i] = code;
    }

    // Do not pin the caller's strings in module state.
    if (touched === CACHE) {
        cacheKeys.fill(undefined);
    }
    else {
        for (let i = 0; i < touched; i++) {
            cacheKeys[cacheSlots[i]!] = undefined;
        }
    }

    return result;
}


function encodeStrings(values: string[], start: number, count: number, symbols: SymbolTable | null, out: Writer): void {
    for (let i = 0; i < count; i += 1024) {
        let size = Math.min(1024, count - i),
            text = '';

        for (let j = 0; j < size; j++) {
            let value = values[start + i + j]!;

            lengths[j] = value.length;
            text += value;
        }

        encodeNumbers(lengths, 0, size, out);

        if (symbols) {
            writeCompressed(symbols, text, out);
        }
        else {
            out.str(text);
        }
    }
}


function readText(from: Reader, symbols: SymbolTable | null): string {
    if (!symbols) {
        return from.str();
    }

    let { buf, length } = readCompressed(symbols, from);

    return decodeUtf8(buf, 0, length);
}


function decodeStrings(from: Reader, out: unknown[], start: number, count: number, symbols: SymbolTable | null): void {
    for (let i = 0; i < count; i += 1024) {
        let size = Math.min(1024, count - i);

        decodeNumbers(from, lengths, 0, size, true);

        let at = 0,
            text = readText(from, symbols);

        for (let j = 0; j < size; j++) {
            let end = at + lengths[j]!;

            // Written so NaN and fractional garbage from a corrupt vector fail as well.
            if (!(end >= at && end <= text.length)) {
                throw new Error('@esportsplus/data: columnar string lengths do not match their text');
            }

            out[start + i + j] = text.slice(at, end);
            at = end;
        }

        if (at !== text.length) {
            throw new Error('@esportsplus/data: columnar string lengths do not match their text');
        }
    }
}


export { buildDictionary, decodeStrings, encodeStrings };
