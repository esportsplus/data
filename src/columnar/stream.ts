// Stream — keyed snapshots sent as deltas over an ordered, reliable channel (WebSocket, TCP).
//
// Both ends hold the last frame as columns. A frame codes, per row, only how it differs from what
// the receiver would have predicted:
//
//   - every row has an "as predicted" bit; its context is that row's recent history, so a world
//     that is mostly idle costs a small fraction of a bit per row
//   - numbers are predicted either to hold still or to keep moving at their last speed, whichever
//     has been cheaper for that column, and the miss is coded as an integer: decimal units for
//     prices and quantized positions, ULPs for raw doubles
//   - strings refer to recently used values; anything else is embedded as a one-row table
//
// All decisions go through one adaptive range coder. Lossless unless `precision` is set.

import { createTrie, findNode } from '../sbc/match';
import { byteLen, compile as compileSource, decodeUtf8, writeUtf8 } from '../sbc/platform';
import { exponentOf, MAX_EXPONENT, MAX_INT, POW10 } from './numbers';
import { Writer } from './io';
import { createContexts, RangeDecoder, RangeEncoder } from './range';
import { table } from './table';

import type { ShapeNode } from '../sbc/match';
import type { Contexts } from './range';


type Row = Record<string, unknown>;

type Key = number | string;

type StreamOptions<T> = {
    /** Field that identifies a row across frames. Must be a unique number or string. */
    key: keyof T & string;
    /**
     * Decimal places to keep per number field (dotted path for nested fields). Rounds before
     * encoding, so this is the one lossy setting. Omit a field to keep it exact.
     */
    precision?: Record<string, number>;
};

type EncodeOptions = {
    /** Emit a self-contained frame, e.g. when a client joins. All receivers may consume it. */
    keyframe?: boolean;
};

type StreamEncoder<T> = {
    /**
     * Encodes the full current set of rows; what changed is worked out internally. Rows may be
     * mutated in place between calls.
     */
    encode(rows: readonly T[], options?: EncodeOptions): Uint8Array;
};

type StreamDecoder<T> = {
    /**
     * Applies a frame and returns every current row, in the order they were encoded. Rows that did
     * not change are the same objects as in the previous result, so treat them as read-only.
     */
    decode(frame: Uint8Array): T[];
};


const BOOLEAN = 2;

const DATE = 3;

const HISTORY = 4;

const MAX_FIELDS = 4096;

const MAX_RECENT = 64;

const MAX_ROWS = 2 ** 20;

const NULLABLE = 0x80;

const NUMBER = 0;

const OTHER = 4;

const STRING = 1;

const VERSION = 1;


// Context layout of one bank of number coding, see `writeInt`.
const BANK = {
    bits: 0,
    // [bit length][3 bits below the leading one]
    mantissa: 64,
    sign: 64 + 54 * 8,
    size: 64 + 54 * 8 + 4,
};

// Contexts owned by one column, laid out back to back. An index past `size` would read an undefined
// probability and stall the coder, so every region is sized by its successor's offset.
const COLUMN_CONTEXTS = (() => {
    let size = 0,
        take = (count: number) => (size += count) - count;

    return {
        // Integer banks: decimal residuals, ULP residuals, misc (exponents, indexes, lengths).
        decimal: take(BANK.size),
        ulp: take(BANK.size),
        misc: take(BANK.size),
        // The decimal and ULP banks again, for cells of added rows.
        added: take(BANK.size * 2),
        changed: take(HISTORY),
        held: take(2),
        // 2-bit trees use nodes 1-3: decimal column, binary column, null state.
        mode: take(8),
        state: take(4),
        size,
    };
})();


type Column = {
    // Whether the cell changed the last two times its row did, one bit each.
    history: Uint8Array;
    contexts: Contexts;
    // Decayed cost of the two predictors, in residual bits.
    costHold: number;
    costLinear: number;
    // Decimal exponent the column currently uses, or -1 for binary residuals.
    exponent: number;
    flags: number;
    kind: number;
    linear: boolean;
    // Predicted values for this frame; only filled while `linear`.
    next: Float64Array;
    // Value the most recently added row had; the prediction for the next one.
    lastAdded: number;
    lastText: unknown;
    path: string[];
    precision: number;
    recent: string[];
    samples: number;
    // Encoder: cells left before looking for a decimal exponent again.
    searchIn: number;
    // Encoder: consecutive cells that would have fit one decimal place less.
    slack: number;
    speed: Float64Array;
    states: Uint8Array | null;
    // Numbers, booleans (0/1) and dates (ms).
    values: Float64Array;
    // Strings and everything else.
    texts: unknown[];
};

type Tree = { children: Map<string, Tree>; column: number };


let bits = new Float64Array(2),
    words = new Uint32Array(bits.buffer),
    utf8 = new Uint8Array(1024);


function invalid(detail: string): never {
    throw new Error('@esportsplus/data: stream frame is corrupt (' + detail + ')');
}


function sameNumber(a: number, b: number): boolean {
    return a === b ? a !== 0 || 1 / a === 1 / b : a !== a && b !== b;
}


function bitLength(value: number): number {
    return value < 4294967296 ? 32 - Math.clz32(value) : 64 - Math.clz32(value / 4294967296);
}


// Distance between two doubles in representable steps, or NaN when too far apart to be exact.
function ulpDistance(value: number, from: number): number {
    bits[0] = value;
    bits[1] = from;

    let high = words[1]! - words[3]!;

    return high > 1048575 || high < -1048575 ? NaN : high * 4294967296 + (words[0]! - words[2]!);
}

function ulpAdvance(from: number, distance: number): number {
    bits[0] = from;

    let high = Math.floor(distance / 4294967296),
        low = words[0]! + (distance - high * 4294967296);

    if (low >= 4294967296) {
        high++;
        low -= 4294967296;
    }

    words[1] = words[1]! + high;
    words[0] = low;

    return bits[0]!;
}


// -- Shared state ---------------------------------------------------------------------------------

// Everything both ends must agree on. Any computation here runs identically on sender and
// receiver, using only values both already know.
class State {
    columns: Column[] = [];

    count = 0;

    keyColumn = 0;

    keys: Key[] = [];

    // Columns whose cells are predicted to keep moving this frame.
    moving: Column[] = [];

    // [row history x4][removed][frame-level bits][literal bytes 256][counts bank]
    contexts = createContexts(HISTORY + 8 + 256 + BANK.size);

    rowHistory = new Uint8Array(64);

    sequence = 0;

    addColumn(path: string[], kind: number, nullable: boolean, precision: number): void {
        let capacity = this.rowHistory.length;

        this.columns.push({
            contexts: createContexts(COLUMN_CONTEXTS.size),
            costHold: 0,
            costLinear: 0,
            exponent: 0,
            flags: kind | (nullable ? NULLABLE : 0),
            history: new Uint8Array(capacity),
            kind,
            lastAdded: 0,
            lastText: '',
            linear: false,
            next: new Float64Array(capacity),
            path,
            precision,
            recent: [],
            samples: 0,
            searchIn: 0,
            slack: 0,
            speed: new Float64Array(capacity),
            states: nullable ? new Uint8Array(capacity) : null,
            texts: [],
            values: new Float64Array(capacity),
        });
    }

    grow(count: number): void {
        let capacity = this.rowHistory.length;

        if (count <= capacity) {
            return;
        }

        capacity = Math.max(count, capacity * 2);
        this.rowHistory = extend(this.rowHistory, new Uint8Array(capacity));

        for (let i = 0, n = this.columns.length; i < n; i++) {
            let column = this.columns[i]!;

            column.history = extend(column.history, new Uint8Array(capacity));
            column.next = extend(column.next, new Float64Array(capacity));
            column.speed = extend(column.speed, new Float64Array(capacity));
            column.states = column.states && extend(column.states, new Uint8Array(capacity));
            column.values = extend(column.values, new Float64Array(capacity));
        }
    }

    predict(column: Column, row: number): number {
        return column.linear ? column.next[row]! : column.values[row]!;
    }

    // Drops rows flagged in `removed`, keeping the order of the rest.
    remove(removed: Uint8Array): void {
        let kept = 0;

        for (let row = 0; row < this.count; row++) {
            if (removed[row]) {
                continue;
            }

            if (kept !== row) {
                this.keys[kept] = this.keys[row]!;
                this.rowHistory[kept] = this.rowHistory[row]!;

                for (let i = 0, n = this.columns.length; i < n; i++) {
                    let column = this.columns[i]!;

                    column.history[kept] = column.history[row]!;
                    column.speed[kept] = column.speed[row]!;
                    column.texts[kept] = column.texts[row];
                    column.values[kept] = column.values[row]!;

                    if (column.states) {
                        column.states[kept] = column.states[row]!;
                    }
                }
            }

            kept++;
        }

        this.truncate(kept);
    }

    // Applies a permutation: new row i is old row order[i].
    reorder(order: Uint32Array): void {
        let keys = this.keys.slice(0, this.count),
            rowHistory = this.rowHistory.slice(0, this.count);

        for (let i = 0; i < this.count; i++) {
            this.keys[i] = keys[order[i]!]!;
            this.rowHistory[i] = rowHistory[order[i]!]!;
        }

        for (let c = 0, n = this.columns.length; c < n; c++) {
            let column = this.columns[c]!,
                history = column.history.slice(0, this.count),
                speed = column.speed.slice(0, this.count),
                states = column.states?.slice(0, this.count),
                texts = column.texts.slice(0, this.count),
                values = column.values.slice(0, this.count);

            for (let i = 0; i < this.count; i++) {
                let from = order[i]!;

                column.history[i] = history[from]!;
                column.speed[i] = speed[from]!;
                column.values[i] = values[from]!;

                if (states) {
                    column.states![i] = states[from]!;
                }
            }

            if (texts.length > 0) {
                for (let i = 0; i < this.count; i++) {
                    column.texts[i] = texts[order[i]!];
                }
            }
        }
    }

    truncate(count: number): void {
        this.count = count;
        this.keys.length = count;

        for (let i = 0, n = this.columns.length; i < n; i++) {
            let column = this.columns[i]!;

            if (column.texts.length > count) {
                column.texts.length = count;
            }
        }
    }

    // Records the outcome of a number cell and scores both predictors on it.
    settle(column: Column, row: number, value: number): void {
        let previous = column.values[row]!,
            speed = value - previous;

        if (!(speed <= Number.MAX_VALUE && speed >= -Number.MAX_VALUE)) {
            speed = 0;
        }

        // A quarter of the cells is plenty once the scores have settled.
        if (column.samples < 64 || (column.samples & 3) === 0) {
            column.costHold = column.costHold * 0.96875 + residualBits(value, previous, column.exponent);
            column.costLinear = column.costLinear * 0.96875 + residualBits(value, previous + column.speed[row]!, column.exponent);
        }

        column.samples = (column.samples + 1) | (column.samples & 64);
        column.speed[row] = speed;
        column.values[row] = value;
    }

    // Picks each column's predictor from the scores of earlier frames and, for moving columns,
    // predicts every row up front. `moves` marks the rows a prediction would change.
    startFrame(moves: Uint8Array): void {
        this.moving.length = 0;

        for (let i = 0, n = this.columns.length; i < n; i++) {
            let column = this.columns[i]!;

            column.linear = column.costLinear < column.costHold;

            if (!column.linear) {
                continue;
            }

            let { next, speed, states, values } = column,
                scale = column.exponent > 0 ? POW10[column.exponent]! : 0;

            this.moving.push(column);

            for (let row = 0, m = this.count; row < m; row++) {
                let value = values[row]!;

                next[row] = value;

                if (speed[row] === 0 || (states && states[row] !== 0)) {
                    continue;
                }

                let predicted = value + speed[row]!;

                // Decimal columns predict decimals: 100.1 + 0.1 must give 100.2, not
                // 100.19999999999999.
                if (scale > 0) {
                    let k = Math.round(predicted * scale);

                    if (k <= MAX_INT && k >= -MAX_INT) {
                        predicted = k / scale;
                    }
                }

                if (!sameNumber(predicted, value)) {
                    moves[row] = 1;
                    next[row] = predicted;
                }
            }
        }
    }
}


function extend<A extends Float64Array | Uint8Array>(from: A, to: A): A {
    to.set(from as never);

    return to;
}


function residualBits(value: number, predicted: number, exponent: number): number {
    let distance = exponent < 0
        ? ulpDistance(value, predicted)
        : Math.round(value * POW10[exponent]!) - Math.round(predicted * POW10[exponent]!);

    distance = Math.abs(distance);

    return distance <= 2 ** 53 ? bitLength(distance) : 54;
}


// -- Integers -------------------------------------------------------------------------------------

// Bit length through an adaptive tree, then sign, then the three bits below the leading one
// adaptively and the rest as-is.
function writeInt(coder: RangeEncoder, contexts: Contexts, base: number, value: number, signed: boolean): void {
    let magnitude = Math.abs(value),
        length = bitLength(magnitude);

    coder.tree(contexts, base + BANK.bits, 6, length);

    if (length === 0) {
        return;
    }

    if (signed) {
        coder.bit(contexts, base + BANK.sign + (length > 3 ? 1 : 0), value < 0 ? 1 : 0);
    }

    let rest = length - 1,
        modelled = Math.min(rest, 3);

    if (modelled > 0) {
        rest -= modelled;
        coder.tree(contexts, base + BANK.mantissa + (length - 1) * 8, modelled, Math.floor(magnitude / 2 ** rest) % (1 << modelled));
    }

    while (rest > 0) {
        let width = Math.min(rest, 16);

        rest -= width;
        coder.direct(Math.floor(magnitude / 2 ** rest) % 65536 & ((1 << width) - 1), width);
    }
}

function readInt(coder: RangeDecoder, contexts: Contexts, base: number, signed: boolean): number {
    let length = coder.tree(contexts, base + BANK.bits, 6);

    if (length === 0) {
        return 0;
    }

    if (length > 53) {
        invalid('integer');
    }

    let negative = signed && coder.bit(contexts, base + BANK.sign + (length > 3 ? 1 : 0)) === 1,
        rest = length - 1,
        modelled = Math.min(rest, 3),
        value = 1;

    if (modelled > 0) {
        rest -= modelled;
        value = value * (1 << modelled) + coder.tree(contexts, base + BANK.mantissa + (length - 1) * 8, modelled);
    }

    while (rest > 0) {
        let width = Math.min(rest, 16);

        rest -= width;
        value = value * 2 ** width + coder.direct(width);
    }

    return negative ? -value : value;
}


// -- Numbers --------------------------------------------------------------------------------------

const MODE_DECIMAL = 0;

const MODE_ULP = 1;

const MODE_RAW = 2;

const MODE_EXPONENT = 3;


function writeNumber(coder: RangeEncoder, column: Column, bank: number, value: number, predicted: number): void {
    let contexts = column.contexts,
        mode = COLUMN_CONTEXTS.mode + (column.exponent < 0 ? 4 : 0);

    if (value !== 0 || 1 / value > 0) {
        let exponent = column.exponent;

        if (exponent < 0 || Math.round(value * POW10[exponent]!) / POW10[exponent]! !== value) {
            exponent = -1;

            // Failing the search costs ~15 divisions, so binary columns only retry now and then.
            if (column.searchIn-- <= 0) {
                exponent = exponentOf(value);

                if (exponent < 0) {
                    column.searchIn = 32;
                }
                else {
                    column.searchIn = 0;
                }
            }
        }

        // One unusually precise value must not make every later residual wider for good.
        if (exponent > 0 && exponent === column.exponent) {
            let scale = POW10[exponent - 1]!;

            column.slack = Math.round(value * scale) / scale === value ? column.slack + 1 : 0;

            if (column.slack > 32) {
                column.slack = 0;
                exponent--;
            }
        }

        if (exponent >= 0) {
            let k = Math.round(value * POW10[exponent]!),
                p = Math.round(predicted * POW10[exponent]!);

            if (k <= MAX_INT && k >= -MAX_INT && p <= MAX_INT && p >= -MAX_INT) {
                if (exponent !== column.exponent) {
                    coder.tree(contexts, mode, 2, MODE_EXPONENT);
                    writeInt(coder, contexts, COLUMN_CONTEXTS.misc, exponent, false);
                    column.exponent = exponent;
                }
                else {
                    coder.tree(contexts, mode, 2, MODE_DECIMAL);
                }

                writeInt(coder, contexts, bank + COLUMN_CONTEXTS.decimal, k - p, true);

                return;
            }
        }
    }

    let distance = ulpDistance(value, predicted);

    if (Math.abs(distance) < 2 ** 52) {
        coder.tree(contexts, mode, 2, MODE_ULP);
        writeInt(coder, contexts, bank + COLUMN_CONTEXTS.ulp, distance, true);
    }
    else {
        coder.tree(contexts, mode, 2, MODE_RAW);
        bits[0] = value;

        for (let i = 1; i >= 0; i--) {
            coder.direct(words[i]! >>> 16, 16);
            coder.direct(words[i]! & 0xFFFF, 16);
        }
    }

    column.exponent = -1;
}

function readNumber(coder: RangeDecoder, column: Column, bank: number, predicted: number): number {
    let contexts = column.contexts,
        mode = coder.tree(contexts, COLUMN_CONTEXTS.mode + (column.exponent < 0 ? 4 : 0), 2);

    switch (mode) {
        case MODE_EXPONENT:
        case MODE_DECIMAL: {
            if (mode === MODE_EXPONENT) {
                column.exponent = readInt(coder, contexts, COLUMN_CONTEXTS.misc, false);
            }

            if (column.exponent < 0 || column.exponent > MAX_EXPONENT) {
                invalid('exponent');
            }

            let scale = POW10[column.exponent]!,
                k = Math.round(predicted * scale) + readInt(coder, contexts, bank + COLUMN_CONTEXTS.decimal, true);

            return k / scale;
        }

        case MODE_ULP:
            column.exponent = -1;

            return ulpAdvance(predicted, readInt(coder, contexts, bank + COLUMN_CONTEXTS.ulp, true));

        default: {
            column.exponent = -1;

            let high = coder.direct(16) * 65536 + coder.direct(16),
                low = coder.direct(16) * 65536 + coder.direct(16);

            words[1] = high;
            words[0] = low;

            return bits[0]!;
        }
    }
}


// -- Strings and other values ---------------------------------------------------------------------

const LITERALS = HISTORY + 8;

const COUNTS = LITERALS + 256;

const KEYFRAME = 1;


function writeText(coder: RangeEncoder, state: State, column: Column, value: string): void {
    let index = column.recent.indexOf(value);

    writeInt(coder, column.contexts, COLUMN_CONTEXTS.misc, index + 1, false);

    if (index < 0) {
        let length = byteLen(value);

        if (length > utf8.length) {
            utf8 = new Uint8Array(length * 2);
        }

        writeUtf8.call(utf8, value, 0, length);
        writeInt(coder, column.contexts, COLUMN_CONTEXTS.ulp, length, false);

        for (let i = 0; i < length; i++) {
            coder.tree(state.contexts, LITERALS, 8, utf8[i]!);
        }

        // Lone surrogates do not survive UTF-8; remember what the receiver will have.
        remember(column, decodeUtf8(utf8, 0, length));
    }
}

function readText(coder: RangeDecoder, state: State, column: Column): string {
    let index = readInt(coder, column.contexts, COLUMN_CONTEXTS.misc, false);

    if (index > 0) {
        return column.recent[index - 1] ?? invalid('string reference');
    }

    let length = readInt(coder, column.contexts, COLUMN_CONTEXTS.ulp, false),
        used = 0;

    // Grow as bytes actually arrive instead of trusting the claimed length.
    for (; used < length; used++) {
        if (used === utf8.length) {
            utf8 = extend(utf8, new Uint8Array(used * 2));
        }

        utf8[used] = coder.tree(state.contexts, LITERALS, 8);
    }

    let value = decodeUtf8(utf8, 0, length);

    remember(column, value);

    return value;
}

function remember(column: Column, value: string): void {
    column.recent.unshift(value);

    if (column.recent.length > MAX_RECENT) {
        column.recent.pop();
    }
}


function writeOther(coder: RangeEncoder, state: State, value: unknown): Uint8Array {
    let encoded = table.encode([{ v: value }]);

    writeInt(coder, state.contexts, COUNTS, encoded.length, false);

    for (let i = 0, n = encoded.length; i < n; i++) {
        coder.direct(encoded[i]!, 8);
    }

    return encoded;
}

function readOther(coder: RangeDecoder, state: State): unknown {
    let length = readInt(coder, state.contexts, COUNTS, false),
        used = 0;

    for (; used < length; used++) {
        if (used === utf8.length) {
            utf8 = extend(utf8, new Uint8Array(used * 2));
        }

        utf8[used] = coder.direct(8);
    }

    return table.open(utf8.slice(0, length)).row(0).v;
}


// Structural equality for values the stream keeps as-is; `a` came out of a table, so its own
// objects have a null prototype.
function sameValue(a: unknown, b: unknown): boolean {
    if (typeof a === 'number' && typeof b === 'number') {
        return sameNumber(a, b);
    }

    if (a === b || (a === null && b === undefined)) {
        return true;
    }

    if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
        return false;
    }

    if (Array.isArray(a)) {
        return Array.isArray(b) && a.length === b.length && a.every((value, i) => sameValue(value, b[i]));
    }

    if (a instanceof Date) {
        return b instanceof Date && sameNumber(a.getTime(), b.getTime());
    }

    if (ArrayBuffer.isView(a)) {
        if (!ArrayBuffer.isView(b) || a.byteLength !== b.byteLength || (a.constructor !== b.constructor && !(a instanceof Uint8Array && b instanceof Uint8Array))) {
            return false;
        }

        let left = new Uint8Array(a.buffer, a.byteOffset, a.byteLength),
            right = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);

        return left.every((value, i) => value === right[i]);
    }

    if (Array.isArray(b) || ArrayBuffer.isView(b) || b instanceof Date) {
        return false;
    }

    let keys = Object.keys(a);

    return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && sameValue((a as Row)[key], (b as Row)[key]));
}


// -- Encoder --------------------------------------------------------------------------------------

type Plan = {
    // Fills `cells[column][row]`; false when a row does not have the expected shape or types.
    gather: (rows: readonly Row[], cells: Cells[], find: typeof findNode, trie: unknown, nodes: ShapeNode[]) => boolean;
    nodes: ShapeNode[];
};

type Cells = { states: Uint8Array | null; texts: unknown[]; values: Float64Array };


// 0 = value, 1 = null, 2 = the key is absent.
const ABSENT = 2;


function isRecord(value: unknown): value is Row {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }

    let ctor = (value as { constructor?: unknown }).constructor;

    return ctor === Object || ctor === undefined;
}


function kindOf(value: unknown): number {
    switch (typeof value) {
        case 'boolean': return BOOLEAN;
        case 'number': return NUMBER;
        case 'string': return STRING;
        default: return value instanceof Date ? DATE : OTHER;
    }
}


function createEncoder<T extends object>(options: StreamOptions<T>): StreamEncoder<T> {
    let cells: Cells[] = [],
        index = new Map<Key, number>(),
        out = new Writer(4096),
        plan: Plan | null = null,
        precision = options.precision ?? {},
        shapes = createTrie(),
        // Per path: kinds seen so far. Kept across keyframes so one null does not cause two.
        seen = new Map<string, { kind: number; nullable: boolean }>(),
        state: State | null = null;

    for (let path in precision) {
        if (!(Number.isInteger(precision[path]) && precision[path]! >= 0 && precision[path]! <= MAX_EXPONENT)) {
            throw new Error("@esportsplus/data: stream precision for '" + path + "' must be an integer from 0 to " + MAX_EXPONENT);
        }
    }

    // Works out the columns: nested records become dotted paths, everything else one column.
    function describe(rows: readonly Row[], prefix: string[], target: State): void {
        let names = new Set<string>();

        for (let i = 0, n = rows.length; i < n; i++) {
            for (let name in rows[i]) {
                if (Object.hasOwn(rows[i]!, name)) {
                    names.add(name);
                }
            }
        }

        for (let name of [...names].sort()) {
            let id = JSON.stringify([...prefix, name]),
                kind = -1,
                known = seen.get(id),
                nested = true,
                nullable = false,
                path = [...prefix, name];

            for (let i = 0, n = rows.length; i < n; i++) {
                let value = Object.hasOwn(rows[i]!, name) ? rows[i]![name] : undefined;

                if (value === null || value === undefined) {
                    nested = false;
                    nullable = true;
                    continue;
                }

                if (!isRecord(value)) {
                    nested = false;
                }

                let next = kindOf(value);

                kind = kind < 0 || kind === next ? next : OTHER;
            }

            if (nested && !known) {
                describe(rows.map((row) => row[name] as Row), path, target);
                continue;
            }

            if (kind < 0) {
                kind = known?.kind ?? OTHER;
            }

            if (known) {
                kind = known.kind === kind ? kind : OTHER;
                nullable ||= known.nullable;
            }

            seen.set(id, { kind, nullable });

            if (target.columns.length >= MAX_FIELDS) {
                throw new Error('@esportsplus/data: stream rows have more than ' + MAX_FIELDS + ' fields');
            }

            target.addColumn(path, kind, nullable, kind === NUMBER ? precision[path.join('.')] ?? -1 : -1);
        }
    }

    // Generated reader for the common case of every row sharing one shape.
    function compile(first: Row, columns: Column[]): Plan | null {
        let nodes: ShapeNode[] = [],
            source = '',
            tree = createTree(columns);

        function visit(node: Tree, value: Row, name: string): boolean {
            let shape = findNode(shapes, value);

            if (!shape || Object.keys(value).length !== node.children.size) {
                return false;
            }

            source += `if(F(T,${name})!==N[${nodes.length}])return false;`;
            nodes.push(shape);

            for (let [key, child] of node.children) {
                let c = child.column,
                    read = `${name}[${JSON.stringify(key)}]`;

                if (!Object.hasOwn(value, key)) {
                    return false;
                }

                if (c < 0) {
                    let local = `${name}_${nodes.length}`;

                    source += `let ${local}=${read};if(typeof ${local}!=='object'||${local}===null||(${local}.constructor!==Object&&${local}.constructor!==undefined))return false;`;

                    if (!isRecord(value[key]) || !visit(child, value[key], local)) {
                        return false;
                    }

                    continue;
                }

                let column = columns[c]!,
                    present = '';

                switch (column.kind) {
                    case BOOLEAN:
                        present = `if(typeof v!=='boolean')return false;v${c}[i]=v?1:0;`;
                        break;
                    case DATE:
                        present = `if(!(v instanceof Date))return false;v${c}[i]=v.getTime();`;
                        break;
                    case NUMBER:
                        present = `if(typeof v!=='number')return false;v${c}[i]=${column.precision < 0 ? 'v' : `Math.round(v*${10 ** column.precision})/${10 ** column.precision}`};`;
                        break;
                    case STRING:
                        present = `if(typeof v!=='string')return false;t${c}[i]=v;`;
                        break;
                    default:
                        present = `t${c}[i]=v;`;
                }

                source += column.states
                    ? `v=${read};if(v===null||v===undefined)s${c}[i]=1;else{s${c}[i]=0;${present}}`
                    : `v=${read};${column.kind === OTHER ? 'if(v===null||v===undefined)return false;' : ''}${present}`;
            }

            return true;
        }

        if (!visit(tree, first, 'o')) {
            return null;
        }

        let locals = columns.map((_, c) => `let v${c}=C[${c}].values,t${c}=C[${c}].texts,s${c}=C[${c}].states;`).join('');

        let gather = compileSource<Plan['gather']>([], `return function gather(R,C,F,T,N){${locals}for(let i=0,n=R.length,v;i<n;i++){let o=R[i];${source}}return true;}`, []);

        return gather && { gather, nodes };
    }

    // Handles absent keys and mixed shapes. False when the columns themselves no longer fit.
    function gatherSlow(rows: readonly Row[], columns: Column[], tree: Tree): boolean {
        function visit(node: Tree, value: Row, row: number): boolean {
            let present = 0;

            for (let [key, child] of node.children) {
                let has = Object.hasOwn(value, key),
                    cell = has ? value[key] : undefined;

                present += has ? 1 : 0;

                if (child.column < 0) {
                    if (!isRecord(cell) || !visit(child, cell, row)) {
                        return false;
                    }

                    continue;
                }

                let column = columns[child.column]!,
                    target = cells[child.column]!;

                if (cell === null || cell === undefined) {
                    if (!target.states) {
                        return false;
                    }

                    target.states[row] = has ? 1 : ABSENT;
                    continue;
                }

                if (target.states) {
                    target.states[row] = 0;
                }

                if (column.kind !== OTHER && kindOf(cell) !== column.kind) {
                    return false;
                }

                switch (column.kind) {
                    case BOOLEAN:
                        target.values[row] = cell ? 1 : 0;
                        break;
                    case DATE:
                        target.values[row] = (cell as Date).getTime();
                        break;
                    case NUMBER:
                        target.values[row] = column.precision < 0 ? cell as number : Math.round((cell as number) * POW10[column.precision]!) / POW10[column.precision]!;
                        break;
                    default:
                        target.texts[row] = cell;
                }
            }

            return present === Object.keys(value).length;
        }

        for (let i = 0, n = rows.length; i < n; i++) {
            if (!visit(tree, rows[i]!, i)) {
                return false;
            }
        }

        return true;
    }

    function gather(rows: readonly Row[], target: State): boolean {
        let columns = target.columns;

        for (let i = 0, n = columns.length; i < n; i++) {
            let cell = cells[i];

            if (!cell || cell.values.length < rows.length || (cell.states === null) !== (columns[i]!.states === null)) {
                let capacity = Math.max(64, rows.length * 2);

                cells[i] = { states: columns[i]!.states ? new Uint8Array(capacity) : null, texts: [], values: new Float64Array(capacity) };
            }
        }

        if (rows.length === 0) {
            return true;
        }

        plan ??= compile(rows[0]!, columns);

        return (plan !== null && plan.gather(rows, cells, findNode, shapes, plan.nodes)) || gatherSlow(rows, columns, createTree(columns));
    }

    function keyframe(rows: readonly Row[], sequence: number): State {
        let next = new State();

        next.sequence = sequence;
        plan = null;
        shapes = createTrie();

        // A kind learned from this very frame can widen another path's column, so settle twice.
        for (let attempt = 0; attempt < 3; attempt++) {
            next.columns = [];
            describe(rows, [], next);

            if (gather(rows, next)) {
                next.keyColumn = next.columns.findIndex((column) => column.path.length === 1 && column.path[0] === options.key);

                return next;
            }

            plan = null;
        }

        throw new Error('@esportsplus/data: stream rows could not be described');
    }

    function keyOf(row: Row): Key {
        let key = row?.[options.key];

        if (typeof key !== 'string' && !(typeof key === 'number' && key === key)) {
            throw new Error("@esportsplus/data: stream rows need a number or string '" + options.key + "'");
        }

        return key === 0 ? 0 : key;
    }

    function writeHeader(target: State, isKeyframe: boolean): void {
        out.pos = 0;
        out.u8(VERSION << 4 | (isKeyframe ? KEYFRAME : 0));
        out.u8(target.sequence);

        if (!isKeyframe) {
            return;
        }

        out.uint(target.columns.length);
        out.uint(target.keyColumn + 1);

        for (let i = 0, n = target.columns.length; i < n; i++) {
            let column = target.columns[i]!;

            out.u8(column.flags);
            out.uint(column.path.length);
            column.path.forEach((part) => out.str(part));
        }
    }

    function writeCell(coder: RangeEncoder, target: State, column: Column, c: number, row: number, input: number): boolean {
        let contexts = column.contexts,
            history = column.history[row]!,
            predicted = 0,
            same: boolean,
            source = cells[c]!,
            stateSame = true;

        if (column.states) {
            stateSame = column.states[row] === source.states![input];
        }

        let absent = column.states !== null && source.states![input] !== 0;

        // A null cell keeps its last value, so toggling back to it is free.
        if (absent) {
            same = true;
        }
        else if (column.kind === STRING) {
            same = column.texts[row] === source.texts[input];
        }
        else if (column.kind === OTHER) {
            same = sameValue(column.texts[row], source.texts[input]);
        }
        else {
            predicted = column.kind === BOOLEAN ? column.values[row]! : target.predict(column, row);
            same = sameNumber(predicted, source.values[input]!);
        }

        let changed = same && stateSame ? 0 : 1;

        coder.bit(contexts, COLUMN_CONTEXTS.changed + history, changed);
        column.history[row] = ((history << 1) | changed) & 3;

        if (column.states && changed) {
            coder.tree(contexts, COLUMN_CONTEXTS.state, 2, source.states![input]!);
            column.states[row] = source.states![input]!;
        }

        if (absent) {
            return changed === 1;
        }

        switch (column.kind) {
            case BOOLEAN:
                if (changed) {
                    if (column.states) {
                        coder.bit(contexts, COLUMN_CONTEXTS.held, source.values[input]!);
                    }

                    column.values[row] = source.values[input]!;
                }
                break;

            case OTHER:
                if (changed) {
                    column.texts[row] = table.open(writeOther(coder, target, source.texts[input])).row(0).v;
                }
                break;

            case STRING:
                if (changed) {
                    let value = source.texts[input] as string;

                    writeText(coder, target, column, value);
                    column.texts[row] = value;
                }
                break;

            default: {
                let value = source.values[input]!;

                if (changed) {
                    let previous = column.values[row]!,
                        held = sameNumber(value, previous) ? 1 : 0;

                    // Stopped, or a null cell came back: cheaper than coding the residual.
                    if (!sameNumber(predicted, previous) || column.states) {
                        coder.bit(contexts, COLUMN_CONTEXTS.held + 1, held);
                    }

                    if (!held || (sameNumber(predicted, previous) && !column.states)) {
                        writeNumber(coder, column, 0, value, predicted);
                    }
                }

                if (changed || !sameNumber(value, column.values[row]!)) {
                    target.settle(column, row, value);
                }
            }
        }

        return changed === 1;
    }

    // Flags the rows whose prediction is wrong anywhere, one column at a time.
    function findChanged(target: State, inputs: Uint32Array | null, changed: Uint8Array): void {
        for (let c = 0, n = target.columns.length; c < n; c++) {
            let column = target.columns[c]!,
                source = cells[c]!,
                states = column.states;

            if (c === target.keyColumn) {
                continue;
            }

            if (column.kind === STRING || column.kind === OTHER) {
                let exact = column.kind === STRING,
                    from = source.texts,
                    texts = column.texts;

                for (let row = 0, m = target.count; row < m; row++) {
                    let i = inputs ? inputs[row]! : row;

                    if (states && (states[row] !== source.states![i] || states[row] !== 0)) {
                        changed[row]! |= states[row] === source.states![i] ? 0 : 1;
                    }
                    else if (texts[row] !== from[i] && (exact || !sameValue(texts[row], from[i]))) {
                        changed[row] = 1;
                    }
                }

                continue;
            }

            let from = source.values,
                predicted = column.linear ? column.next : column.values;

            for (let row = 0, m = target.count; row < m; row++) {
                let i = inputs ? inputs[row]! : row,
                    value = from[i]!;

                if (states && (states[row] !== source.states![i] || states[row] !== 0)) {
                    changed[row]! |= states[row] === source.states![i] ? 0 : 1;
                }
                else if ((value !== predicted[row] || value === 0) && !sameNumber(value, predicted[row]!)) {
                    changed[row] = 1;
                }
            }
        }
    }

    function writeAdded(coder: RangeEncoder, target: State, row: number, input: number): void {
        for (let c = 0, n = target.columns.length; c < n; c++) {
            let column = target.columns[c]!,
                contexts = column.contexts,
                source = cells[c]!;

            column.history[row] = 0;
            column.speed[row] = 0;
            column.values[row] = 0;

            if (column.kind === OTHER || column.kind === STRING) {
                column.texts[row] = '';
            }

            if (column.states) {
                coder.tree(contexts, COLUMN_CONTEXTS.state, 2, source.states![input]!);
                column.states[row] = source.states![input]!;

                if (source.states![input] !== 0) {
                    continue;
                }
            }

            switch (column.kind) {
                case BOOLEAN:
                    coder.bit(contexts, COLUMN_CONTEXTS.held, source.values[input]!);
                    column.values[row] = source.values[input]!;
                    break;
                case OTHER:
                    column.texts[row] = table.open(writeOther(coder, target, source.texts[input])).row(0).v;
                    break;
                case STRING:
                    writeText(coder, target, column, source.texts[input] as string);
                    column.texts[row] = source.texts[input];
                    break;
                default:
                    // Ids usually count up, so the key column predicts "one more".
                    writeNumber(coder, column, COLUMN_CONTEXTS.added, source.values[input]!, column.lastAdded + (c === target.keyColumn ? 1 : 0));
                    column.lastAdded = column.values[row] = source.values[input]!;
            }
        }
    }

    return {
        encode(input, encodeOptions) {
            let isKeyframe = encodeOptions?.keyframe === true || state === null,
                rows = input as readonly Row[],
                total = rows.length;

            if (total > MAX_ROWS) {
                throw new Error('@esportsplus/data: stream frame has more than ' + MAX_ROWS + ' rows');
            }

            // Validate keys before touching any state, so a rejected frame leaves the stream usable.
            let inPlace = state !== null && total === state.count,
                keys: Key[] = new Array<Key>(total);

            for (let i = 0; i < total; i++) {
                if (!isRecord(rows[i])) {
                    throw new Error('@esportsplus/data: stream rows must be plain objects');
                }

                let key = keyOf(rows[i]!);

                keys[i] = key;

                if (inPlace && state!.keys[i] !== key) {
                    inPlace = false;
                }
            }

            if (!inPlace && new Set(keys).size !== total) {
                throw new Error("@esportsplus/data: stream rows have duplicate '" + options.key + "' values");
            }

            if (!isKeyframe && !gather(rows, state!)) {
                isKeyframe = true;
            }

            let target = state!;

            if (isKeyframe) {
                target = keyframe(rows, ((state?.sequence ?? -1) + 1) & 255);
                inPlace = false;
                index.clear();
            }
            else {
                target.sequence = (target.sequence + 1) & 255;
            }

            // Until the frame is complete the state is half updated; failing part-way through must
            // force a fresh start.
            state = null;
            writeHeader(target, isKeyframe);

            let changes = new Uint8Array(target.count),
                moves = new Uint8Array(target.count);

            target.startFrame(moves);

            let coder = new RangeEncoder(out),
                contexts = target.contexts,
                inputs: Uint32Array | null = null,
                kept = target.count,
                removed: Uint8Array | null = null;

            // inputs[row] = position in `rows` of a row we already track.
            if (!inPlace) {
                inputs = new Uint32Array(Math.max(total, kept));

                let present = 0,
                    seenRows = new Uint8Array(kept);

                for (let i = 0; i < total; i++) {
                    let row = index.get(keys[i]!);

                    if (row !== undefined) {
                        inputs[row] = i;
                        present++;
                        seenRows[row] = 1;
                    }
                }

                if (present < kept) {
                    removed = seenRows.map((flag) => flag ^ 1);
                }
            }

            findChanged(target, inputs, changes);
            coder.bit(contexts, HISTORY + 1, removed ? 1 : 0);

            for (let row = 0; row < kept; row++) {
                let from = inputs ? inputs[row]! : row;

                if (removed) {
                    coder.bit(contexts, HISTORY, removed[row]!);

                    if (removed[row]) {
                        continue;
                    }
                }

                let changed = changes[row]!,
                    history = target.rowHistory[row]!;

                coder.bit(contexts, history, changed);
                target.rowHistory[row] = ((history << 1) | changed) & 3;

                if (changed) {
                    for (let c = 0, n = target.columns.length; c < n; c++) {
                        if (c !== target.keyColumn) {
                            writeCell(coder, target, target.columns[c]!, c, row, from);
                        }
                    }
                }
                else if (moves[row]) {
                    advance(target, row);
                }
            }

            if (removed) {
                target.remove(removed);
                inputs = inputs!.filter((_, row) => row < kept && !removed![row]);
                index.clear();
                target.keys.forEach((key, row) => index.set(key, row));
            }

            // Added rows go to the end, in input order.
            let added = total - target.count;

            writeInt(coder, contexts, COUNTS, added, false);

            if (added > 0) {
                target.grow(total);

                let order = new Uint32Array(total),
                    row = target.count;

                if (inputs) {
                    order.set(inputs.subarray(0, row));
                }

                for (let i = 0; i < total; i++) {
                    if (index.has(keys[i]!)) {
                        continue;
                    }

                    writeAdded(coder, target, row, i);
                    index.set(keys[i]!, row);
                    order[row] = i;
                    target.keys[row] = keys[i]!;
                    target.rowHistory[row] = 0;
                    row++;
                }

                target.count = total;
                inputs = order;
            }

            // The receiver returns rows in the sender's order.
            let sorted = true;

            for (let row = 0; inputs && sorted && row < total; row++) {
                sorted = inputs[row] === row;
            }

            coder.bit(contexts, HISTORY + 2, sorted ? 0 : 1);

            if (!sorted) {
                let order = new Uint32Array(total);

                for (let row = 0; row < total; row++) {
                    order[inputs![row]!] = row;
                }

                for (let i = 0, last = -1; i < total; i++) {
                    writeInt(coder, target.columns[target.keyColumn]!.contexts, COLUMN_CONTEXTS.misc, order[i]! - last - 1, true);
                    last = order[i]!;
                }

                target.reorder(order);
                index.clear();
                target.keys.forEach((key, row) => index.set(key, row));
            }

            coder.finish();
            state = target;

            return out.finish();
        },
    };
}


// Moves a row that matched its prediction one step along.
function advance(state: State, row: number): void {
    for (let i = 0, n = state.moving.length; i < n; i++) {
        let column = state.moving[i]!,
            next = column.next[row]!;

        if (!sameNumber(next, column.values[row]!)) {
            state.settle(column, row, next);
        }
    }
}


function createTree(columns: Column[]): Tree {
    let root: Tree = { children: new Map(), column: -1 };

    for (let i = 0, n = columns.length; i < n; i++) {
        let node = root,
            path = columns[i]!.path;

        for (let j = 0, m = path.length; j < m; j++) {
            let next = node.children.get(path[j]!);

            if (!next) {
                node.children.set(path[j]!, next = { children: new Map(), column: -1 });
            }

            node = next;
        }

        node.column = i;
    }

    return root;
}


// -- Decoder --------------------------------------------------------------------------------------

let rowPrototype = Object.freeze(Object.create(null) as object);

// Generated `row => object` for the current columns. Fields that may be absent are assigned
// conditionally; every record gets a constructor of its own, hence a stable hidden class.
function compileBuilder(columns: Column[]): (columns: Column[], row: number) => Row {
    let setup = '';

    let constructors = 0;

    function emit(node: Tree): string {
        let id = constructors++,
            source = `let r${id}=new K${id}();`;

        setup += `function K${id}(){}K${id}.prototype=P;`;

        for (let [key, child] of node.children) {
            let c = child.column,
                target = `r${id}[${JSON.stringify(key)}]`;

            if (c < 0) {
                let inner = constructors;

                source += emit(child) + `${target}=r${inner};`;
                continue;
            }

            let column = columns[c]!,
                read = column.kind === STRING || column.kind === OTHER
                    ? `C[${c}].texts[i]`
                    : column.kind === BOOLEAN ? `C[${c}].values[i]===1` : column.kind === DATE ? `new Date(C[${c}].values[i])` : `C[${c}].values[i]`;

            source += column.states
                ? `{let s=C[${c}].states[i];if(s===0)${target}=${read};else if(s===1)${target}=null;}`
                : `${target}=${read};`;
        }

        return source;
    }

    let tree = createTree(columns),
        body = emit(tree);

    return compileSource<(columns: Column[], row: number) => Row>(['P'], `${setup}return function build(C,i){${body}return r0;}`, [rowPrototype])
        ?? ((columns, row) => buildRow(columns, tree, row));
}

// What the generated builder does, for hosts that forbid generated code.
function buildRow(columns: Column[], node: Tree, row: number): Row {
    let out = Object.create(rowPrototype) as Row;

    for (let [key, child] of node.children) {
        if (child.column < 0) {
            out[key] = buildRow(columns, child, row);
            continue;
        }

        let column = columns[child.column]!,
            state = column.states ? column.states[row] : 0;

        if (state === 0) {
            switch (column.kind) {
                case BOOLEAN:
                    out[key] = column.values[row] === 1;
                    break;
                case DATE:
                    out[key] = new Date(column.values[row]!);
                    break;
                case NUMBER:
                    out[key] = column.values[row];
                    break;
                default:
                    out[key] = column.texts[row];
            }
        }
        else if (state === 1) {
            out[key] = null;
        }
    }

    return out;
}


function createDecoder<T>(options?: { maxRows?: number }): StreamDecoder<T> {
    let build: ((columns: Column[], row: number) => Row) | null = null,
        maxRows = Math.min(options?.maxRows ?? MAX_ROWS, MAX_ROWS),
        rows: Row[] = [],
        state: State | null = null;

    function readHeader(frame: Uint8Array): { pos: number; state: State } {
        let header = frame[0]!,
            pos = 2;

        if (frame.length < 2 || header >>> 4 !== VERSION) {
            throw new Error('@esportsplus/data: not a stream frame');
        }

        if (!(header & KEYFRAME)) {
            if (!state) {
                throw new Error('@esportsplus/data: stream needs a keyframe first');
            }

            let expected = (state.sequence + 1) & 255;

            if (frame[1] !== expected) {
                state = null;
                throw new Error('@esportsplus/data: stream lost a frame (expected ' + expected + ', got ' + frame[1] + '); request a keyframe');
            }

            state.sequence = expected;

            return { pos, state };
        }

        function uint(): number {
            let byte = 128,
                value = 0;

            for (let shift = 0; byte > 127; shift += 7) {
                byte = shift > 21 ? 255 : frame[pos++] ?? 255;

                if (shift > 21) {
                    invalid('header');
                }

                value |= (byte & 127) << shift;
            }

            return value;
        }

        let next = new State(),
            total = uint();

        next.keyColumn = uint() - 1;
        next.sequence = frame[1]!;

        if (total > MAX_FIELDS || next.keyColumn >= total) {
            invalid('header');
        }

        for (let i = 0; i < total; i++) {
            let flags = frame[pos++]!,
                kind = flags & 0x7F,
                path: string[] = [];

            for (let j = 0, n = uint(); j < n; j++) {
                let length = uint();

                if (pos + length > frame.length || n > 64) {
                    invalid('header');
                }

                path.push(decodeUtf8(frame, pos, pos + length));
                pos += length;
            }

            if (kind > OTHER || path.length === 0) {
                invalid('header');
            }

            next.addColumn(path, kind, (flags & NULLABLE) !== 0, -1);
        }

        return { pos, state: next };
    }

    function readCell(coder: RangeDecoder, target: State, column: Column, row: number): boolean {
        let contexts = column.contexts,
            history = column.history[row]!,
            changed = coder.bit(contexts, COLUMN_CONTEXTS.changed + history),
            touched = changed === 1;

        column.history[row] = ((history << 1) | changed) & 3;

        if (column.states && changed) {
            column.states[row] = readState(coder, contexts);
        }

        if (column.states && column.states[row] !== 0) {
            return touched;
        }

        switch (column.kind) {
            case BOOLEAN:
                if (changed) {
                    column.values[row] = column.states ? coder.bit(contexts, COLUMN_CONTEXTS.held) : 1 - column.values[row]!;
                }
                break;

            case OTHER:
                if (changed) {
                    column.texts[row] = readOther(coder, target);
                }
                break;

            case STRING:
                if (changed) {
                    column.texts[row] = readText(coder, target, column);
                }
                break;

            default: {
                let predicted = target.predict(column, row),
                    previous = column.values[row]!,
                    value = predicted;

                if (changed) {
                    let moving = !sameNumber(predicted, previous),
                        held = (moving || column.states) && coder.bit(contexts, COLUMN_CONTEXTS.held + 1) === 1;

                    value = held ? previous : readNumber(coder, column, 0, predicted);
                }

                if (changed || !sameNumber(value, previous)) {
                    target.settle(column, row, value);
                    touched = true;
                }
            }
        }

        return touched;
    }

    function readState(coder: RangeDecoder, contexts: Contexts): number {
        let value = coder.tree(contexts, COLUMN_CONTEXTS.state, 2);

        return value > ABSENT ? invalid('null state') : value;
    }

    function readAdded(coder: RangeDecoder, target: State, row: number): void {
        for (let c = 0, n = target.columns.length; c < n; c++) {
            let column = target.columns[c]!,
                contexts = column.contexts;

            column.history[row] = 0;
            column.speed[row] = 0;
            column.values[row] = 0;

            if (column.kind === OTHER || column.kind === STRING) {
                column.texts[row] = '';
            }

            if (column.states) {
                column.states[row] = readState(coder, contexts);

                if (column.states[row] !== 0) {
                    continue;
                }
            }

            switch (column.kind) {
                case BOOLEAN:
                    column.values[row] = coder.bit(contexts, COLUMN_CONTEXTS.held);
                    break;
                case OTHER:
                    column.texts[row] = readOther(coder, target);
                    break;
                case STRING:
                    column.texts[row] = readText(coder, target, column);
                    break;
                default:
                    column.lastAdded = column.values[row] = readNumber(coder, column, COLUMN_CONTEXTS.added, column.lastAdded + (c === target.keyColumn ? 1 : 0));
            }
        }
    }

    return {
        decode(frame) {
            let header = readHeader(frame),
                target = header.state;

            if (target !== state) {
                build = compileBuilder(target.columns);
                rows = [];
            }

            // Any error below leaves half-applied state behind; only a keyframe can recover.
            state = null;

            let moves = new Uint8Array(target.count);

            target.startFrame(moves);

            let coder = new RangeDecoder(frame, header.pos, frame.length),
                columns = target.columns,
                contexts = target.contexts,
                next: Row[] = new Array<Row>(target.count),
                removed = coder.bit(contexts, HISTORY + 1) ? new Uint8Array(target.count) : null;

            for (let row = 0; row < target.count; row++) {
                if (removed && (removed[row] = coder.bit(contexts, HISTORY))) {
                    continue;
                }

                let history = target.rowHistory[row]!,
                    changed = coder.bit(contexts, history),
                    touched = false;

                target.rowHistory[row] = ((history << 1) | changed) & 3;

                if (changed) {
                    for (let c = 0, n = columns.length; c < n; c++) {
                        if (c !== target.keyColumn && readCell(coder, target, columns[c]!, row)) {
                            touched = true;
                        }
                    }
                }
                else if (moves[row]) {
                    advance(target, row);
                    touched = true;
                }

                next[row] = touched ? build!(columns, row) : rows[row]!;
            }

            if (removed) {
                target.remove(removed);
                next = next.filter((_, row) => !removed[row]);
            }

            let added = readInt(coder, contexts, COUNTS, false),
                total = target.count + added;

            if (total > maxRows) {
                throw new Error('@esportsplus/data: stream frame exceeds the maxRows limit');
            }

            for (let row = target.count; row < total; row++) {
                target.grow(row + 1);
                readAdded(coder, target, row);
                target.rowHistory[row] = 0;
                next.push(build!(columns, row));
            }

            target.count = total;
            target.keys.length = total;

            if (coder.bit(contexts, HISTORY + 2)) {
                let order = new Uint32Array(total),
                    key = columns[target.keyColumn] ?? invalid('order'),
                    seen = new Uint8Array(total);

                for (let i = 0, last = -1; i < total; i++) {
                    last += 1 + readInt(coder, key.contexts, COLUMN_CONTEXTS.misc, true);

                    if (!(last >= 0 && last < total) || seen[last]) {
                        invalid('order');
                    }

                    order[i] = last;
                    seen[last] = 1;
                }

                target.reorder(order);
                next = Array.from(order, (row) => next[row]!);
            }

            rows = next;
            state = target;

            // A copy, so callers may sort or splice what they get.
            return next.slice() as T[];
        },
    };
}


const stream = {
    decoder: createDecoder,
    encoder: createEncoder,
};


export { stream };
export type { EncodeOptions as StreamEncodeOptions, StreamDecoder, StreamEncoder, StreamOptions };
