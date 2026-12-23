// Table — a self-describing, column-oriented encoding for an array of records.
//
//   [u8 tag][varint byte length][u8 version][varint rows][node tree][per column: directory + vectors]
//
// Rows are cut into vectors of 1024. A column can be read without touching the others, a vector
// without touching the rest of its column, and number/date columns carry min/max per vector so a
// range query skips everything that cannot match.
//
// Any value the row codec accepts is accepted here. Nested objects are shredded into child
// columns, arrays into lengths + one child column, and fields that mix types into one child column
// per type, so nested data compresses as well as flat data. Two layouts cover common special cases:
// arrays of one fixed length (`[price, size]`, `[x, y, z]`) get a column per position, and objects
// used as dictionaries get a column of keys and a column of values.

import { INT64_MIN, INT64_OVERFLOW, MAX_DEPTH, TABLE } from '../sbc/constants';
import { allocUnsafe, compile, TYPED_ARRAY_BPE, TYPED_ARRAY_CTORS, TYPED_ARRAY_IDS } from '../sbc/platform';
import { createTrie, findNode } from '../sbc/match';
import { isPlain, unrepresentable } from '../sbc/values';
import { recordPrototype } from '../sbc/shapes';
import { VECTOR } from './bits';
import { load, readSymbols, trainSymbols, writeSymbols } from './fsst';
import { decodeNumbers, encodeNumbers } from './numbers';
import { buildDictionary, decodeStrings, encodeStrings } from './strings';
import { Reader, TRUNCATED, Writer } from './io';

import type { ShapeNode } from '../sbc/match';
import type { SymbolTable } from './fsst';


type Bound = bigint | Date | number;

type Filter = Record<string, Predicate>;

// Decoded values of one node: doubles stay unboxed until a caller needs JS values.
type Decoded = Float64Array | unknown[];

type Node = {
    build: RowBuilder | null;
    children: Node[];
    // Encode: position of the next value to write.
    cursor: number;
    dictionary: string[] | null;
    kind: number;
    name: string;
    // Encode: position of the next entry of `states`.
    slot: number;
    // Encode: 0 = valid, 1 = null, 2 = missing. Null when every value is present.
    states: Float64Array | null;
    // Set when a string column's text is FSST-compressed.
    symbols: SymbolTable | null;
    // Encode: the present values only. Numbers, dates (ms), booleans (0/1), dictionary codes and
    // list lengths are doubles; everything else is a plain array.
    values: ArrayLike<unknown>;
};

type Predicate = Bound | boolean | string | { max?: Bound; min?: Bound };

type Row = Record<string, unknown>;

type RowBuilder = (count: number, columns: Decoded[]) => Row[];

type ScanOptions = {
    limit?: number;
    select?: string[];
    where?: Filter;
};

type Table<T> = {
    bounds(name: keyof T & string): [number, number] | null;
    column<K extends keyof T & string>(name: K): T[K][];
    readonly length: number;
    readonly names: string[];
    numbers(name: keyof T & string, into?: Float64Array): Float64Array;
    row(index: number): T;
    rows(): T[];
    scan(options?: ScanOptions): T[];
};

type TableOptions = {
    maxCells?: number;
};


const ALL_NULL = 1;

const BIGINT = 5;

const BOOLEAN = 2;

const BYTES = 6;

const DATE = 4;

const COMPRESSED = 0x40;

const DICTIONARY = 0x80;

const LIST = 8;

const MAP = 12;

const MAX_CELLS = 2 ** 27;

// Most values one table or column inside a message may hold. Messages can come from untrusted peers,
// so this is lower than what `table.open` allows for stored data. Encoding respects it too.
const MAX_MESSAGE_CELLS = 2 ** 24;

const MAX_SHAPES = 8;

// Longest fixed-length array that gets a column per position, and the least of them worth it.
const MAX_TUPLE = 16;

const MIN_TUPLES = 8;

const MISSING = Symbol();

const NULL = 0;

const NUMBER = 1;

const OBJECT = 9;

const PRESENT = 0;

const SOME_NULL = 2;

const STRING = 3;

const TUPLE = 11;

const TYPED = 7;

const UNION = 10;

const VERSION = 1;


let bigints = new BigInt64Array(1),
    bigintWords = new Uint32Array(bigints.buffer),
    builders = new Map<string, RowBuilder>(),
    // Values written so far, counted the way a reader charges them against `maxCells`.
    cells = 0,
    gatherers = new WeakMap<ShapeNode, Map<string, Gatherer>>(),
    shapes = createTrie(),
    stateScratch = new Float64Array(VECTOR),
    writer = new Writer(65536);


type Gatherer = (rows: ArrayLike<unknown>, count: number, columns: ArrayLike<unknown>[], shapes: unknown, find: typeof findNode, node: ShapeNode) => boolean;


function corrupt(detail: string): never {
    throw new Error('@esportsplus/data: columnar data is corrupt (' + detail + ')');
}


function createNode(name: string, kind: number): Node {
    return { build: null, children: [], cursor: 0, dictionary: null, kind, name, slot: 0, states: null, symbols: null, values: [] };
}


function kindOf(value: unknown): number {
    switch (typeof value) {
        case 'bigint':
            if (value < INT64_MIN || value >= INT64_OVERFLOW) {
                throw new Error('@esportsplus/data: codec bigint out of int64 range');
            }

            return BIGINT;
        case 'boolean': return BOOLEAN;
        case 'number': return NUMBER;
        case 'object': {
            if (Array.isArray(value)) {
                return LIST;
            }

            if (value instanceof Date) {
                return DATE;
            }

            if (value instanceof Uint8Array) {
                return BYTES;
            }

            if (ArrayBuffer.isView(value)) {
                return TYPED_ARRAY_IDS.has(value.constructor) ? TYPED : unrepresentable(value);
            }

            return isPlain(value as object) ? OBJECT : unrepresentable(value);
        }
        case 'string': return STRING;
        default: return unrepresentable(value);
    }
}


// -- Building the node tree -----------------------------------------------------------------------

function buildNode(name: string, values: ArrayLike<unknown>, count: number, depth: number): Node {
    if (depth > MAX_DEPTH) {
        throw new Error('@esportsplus/data: codec max depth exceeded');
    }

    if (values instanceof Float64Array) {
        return fill(createNode(name, NUMBER), values, count, depth);
    }

    let absent = 0,
        kinds = 0,
        only = 0;

    for (let i = 0; i < count; i++) {
        let value = values[i];

        if (value === null || value === undefined || value === MISSING) {
            absent++;
            continue;
        }

        let kind = kindOf(value);

        if (kind !== only) {
            only = kind;
            kinds |= 1 << kind;
        }
    }

    if (absent > 0) {
        let present = new Array(count - absent),
            states = new Float64Array(count);

        for (let i = 0, p = 0; i < count; i++) {
            let value = values[i];

            if (value === MISSING) {
                states[i] = 2;
            }
            else if (value === null || value === undefined) {
                states[i] = 1;
            }
            else {
                present[p++] = value;
            }
        }

        let node = (kinds & (kinds - 1)) === 0
            ? fill(createNode(name, only), present, count - absent, depth)
            : fillUnion(createNode(name, UNION), present, count - absent, kinds, depth);

        node.states = states;

        return node;
    }

    return (kinds & (kinds - 1)) === 0
        ? fill(createNode(name, only), values, count, depth)
        : fillUnion(createNode(name, UNION), values, count, kinds, depth);
}


function fill(node: Node, values: ArrayLike<unknown>, count: number, depth: number): Node {
    switch (node.kind) {
        case BOOLEAN:
        case NUMBER:
            node.values = values instanceof Float64Array ? values : Float64Array.from(values as ArrayLike<number>);
            break;

        case DATE:
            node.values = values instanceof Float64Array ? values : Float64Array.from(values as ArrayLike<Date>, (value) => value.getTime());
            break;

        case LIST: {
            let fixed = count >= MIN_TUPLES,
                lengths = new Float64Array(count),
                total = 0;

            for (let i = 0; i < count; i++) {
                total += lengths[i] = (values[i] as unknown[]).length;
                fixed &&= lengths[i] === lengths[0];
            }

            if (fixed && lengths[0]! > 0 && lengths[0]! <= MAX_TUPLE) {
                node.kind = TUPLE;

                for (let j = 0, n = lengths[0]!; j < n; j++) {
                    let column: unknown[] = new Array<unknown>(count);

                    for (let i = 0; i < count; i++) {
                        column[i] = (values[i] as unknown[])[j];
                    }

                    node.children.push(buildNode('', column, count, depth + 1));
                }
                break;
            }

            let flat: unknown[] = new Array<unknown>(total);

            for (let i = 0, p = 0; i < count; i++) {
                let list = values[i] as unknown[];

                for (let j = 0, n = list.length; j < n; j++) {
                    flat[p++] = list[j];
                }
            }

            node.children = [buildNode('', flat, total, depth + 1)];
            node.values = lengths;
            break;
        }

        case OBJECT: {
            let shredded = shred(values as ArrayLike<Row>, count, depth === 0);

            if (!shredded) {
                fillMap(node, values as ArrayLike<Row>, count, depth);
                break;
            }

            let { columns, names } = shredded;

            for (let i = 0, n = names.length; i < n; i++) {
                node.children.push(typedColumn(names[i]!, columns[i]!, count) ?? buildNode(names[i]!, columns[i]!.values, count, depth + 1));
            }
            break;
        }

        case STRING: {
            let codes = new Float64Array(count),
                dictionary = buildDictionary(values as string[], count, codes);

            node.dictionary = dictionary;
            node.symbols = dictionary ? null : trainSymbols(values as string[], count);
            node.values = dictionary ? codes : values;
            break;
        }

        default:
            node.values = values;
    }

    return node;
}


// Objects with few keys in common: one column of keys and one of values instead of a mostly empty
// column per key.
function fillMap(node: Node, values: ArrayLike<Row>, count: number, depth: number): void {
    let items: unknown[] = [],
        lengths = new Float64Array(count),
        names: string[] = [];

    for (let i = 0; i < count; i++) {
        let keys = Object.keys(values[i]!).sort();

        lengths[i] = keys.length;

        for (let j = 0, n = keys.length; j < n; j++) {
            items.push(values[i]![keys[j]!]);
            names.push(keys[j]!);
        }
    }

    node.children = [buildNode('', names, names.length, depth + 1), buildNode('', items, items.length, depth + 1)];
    node.kind = MAP;
    node.values = lengths;
}


function fillUnion(node: Node, values: ArrayLike<unknown>, count: number, kinds: number, depth: number): Node {
    let codes = new Float64Array(count),
        groups: unknown[][] = [],
        slots: number[] = [];

    for (let kind = 1; kind < UNION; kind++) {
        if (kinds & (1 << kind)) {
            slots[kind] = groups.length;
            groups.push([]);
        }
    }

    for (let i = 0; i < count; i++) {
        let slot = slots[kindOf(values[i])]!;

        codes[i] = slot;
        groups[slot]!.push(values[i]);
    }

    for (let i = 0, n = groups.length; i < n; i++) {
        node.children.push(buildNode('', groups[i]!, groups[i]!.length, depth + 1));
    }

    node.values = codes;

    return node;
}


type Column = { kind: number; values: ArrayLike<unknown> };

const COLUMN_KINDS: Record<string, number> = { b: BOOLEAN, d: DATE, n: NUMBER, s: STRING };

const GATHER: Record<string, string> = {
    b: `if(typeof v!=='boolean')return false;`,
    d: `if(!(v instanceof Date))return false;v=v.getTime();`,
    n: `if(typeof v!=='number')return false;`,
    o: '',
    s: `if(typeof v!=='string')return false;`,
};


function typedColumn(name: string, column: Column, count: number): Node | null {
    return column.kind === 0 ? null : fill(createNode(name, column.kind), column.values, count, 0);
}


function signatureOf(value: unknown): string {
    switch (typeof value) {
        case 'boolean': return 'b';
        case 'number': return 'n';
        case 'string': return 's';
        default: return value instanceof Date ? 'd' : 'o';
    }
}


function checkRow(row: unknown): void {
    if (row === null || row === undefined || kindOf(row) !== OBJECT) {
        throw new Error('@esportsplus/data: table rows must be plain objects');
    }
}


// Turns rows into columns. When every row shares the first row's key order the copy runs through a
// generated loop with constant property names — one inline-cached load per cell — that also
// verifies the column types, leaving numbers unboxed. Null when the rows are too unlike each other
// for a column per key; the root of a table always gets one.
function shred(rows: ArrayLike<Row>, count: number, root: boolean): { columns: Column[]; names: string[] } | null {
    if (count === 0) {
        return { columns: [], names: [] };
    }

    checkRow(rows[0]);

    let first = rows[0]!,
        names = Object.keys(first).sort(),
        node = findNode(shapes, first);

    if (node) {
        let signature = '';

        for (let i = 0, n = names.length; i < n; i++) {
            signature += signatureOf(first[names[i]!]);
        }

        let cached = gatherers.get(node);

        if (!cached) {
            gatherers.set(node, cached = new Map<string, Gatherer>());
        }

        let gather = cached.get(signature);

        if (!gather) {
            let source = '';

            for (let i = 0, n = names.length; i < n; i++) {
                source += `v=o[${JSON.stringify(names[i])}];${GATHER[signature[i]!]}c${i}[i]=v;`;
            }

            gather = compile<Gatherer>([], `return function gather(rows,n,c,t,find,node){${names.map((_, i) => `let c${i}=c[${i}];`).join('')}for(let i=0,v;i<n;i++){let o=rows[i];if(o===null||typeof o!=='object'||find(t,o)!==node)return false;${source}}return true;}`, []) ?? (() => false);
            cached.set(signature, gather);
        }

        let columns: Column[] = names.map((_, i) => ({
            kind: COLUMN_KINDS[signature[i]!] ?? 0,
            values: signature[i] === 'o' || signature[i] === 's' ? new Array(count) : new Float64Array(count),
        }));

        if (gather(rows, count, columns.map((column) => column.values), shapes, findNode, node)) {
            return { columns, names };
        }
    }

    // Mixed key sets or types: take the union of keys and remember which rows lack which.
    let present = 0,
        seen = new Set<string>();

    for (let i = 0; i < count; i++) {
        checkRow(rows[i]);

        let keys = Object.keys(rows[i]!);

        present += keys.length;

        for (let j = 0, n = keys.length; j < n; j++) {
            seen.add(keys[j]!);
        }
    }

    if (!root && seen.size > 16 && seen.size * count > present * 4) {
        return null;
    }

    names = [...seen].sort();

    return {
        columns: names.map((name) => {
            let values: unknown[] = new Array<unknown>(count);

            for (let i = 0; i < count; i++) {
                values[i] = Object.hasOwn(rows[i]!, name) ? rows[i]![name] : MISSING;
            }

            return { kind: 0, values };
        }),
        names,
    };
}


// -- Writing --------------------------------------------------------------------------------------

function writeTree(node: Node, out: Writer): void {
    out.u8(node.kind | (node.dictionary ? DICTIONARY : 0) | (node.symbols ? COMPRESSED : 0));

    if (node.kind === OBJECT || node.kind === TUPLE || node.kind === UNION) {
        out.uint(node.children.length);
    }

    for (let i = 0, n = node.children.length; i < n; i++) {
        if (node.kind === OBJECT) {
            out.str(node.children[i]!.name);
        }

        writeTree(node.children[i]!, out);
    }

    if (node.dictionary) {
        cells += node.dictionary.length;
        out.uint(node.dictionary.length);
        encodeStrings(node.dictionary, 0, node.dictionary.length, null, out);
    }

    if (node.symbols) {
        writeSymbols(node.symbols, out);
    }
}


function writeDoubles(values: Float64Array, start: number, count: number, out: Writer): void {
    for (let i = 0; i < count; i += VECTOR) {
        encodeNumbers(values, start + i, Math.min(VECTOR, count - i), out);
    }
}


// Writes the next `count` slots of a node.
function writeValues(node: Node, count: number, out: Writer): void {
    // Mirrors readValues: an empty child (every list in the vector is empty) has no bytes at all.
    if (count === 0) {
        return;
    }

    cells += count;

    let present = count;

    if (node.states) {
        let states = node.states,
            start = node.slot;

        node.slot += count;
        present = 0;

        for (let i = 0; i < count; i++) {
            if (states[start + i] === 0) {
                present++;
            }
        }

        if (present === count) {
            out.u8(PRESENT);
        }
        else {
            let nulls = 0;

            for (let i = 0; i < count; i++) {
                if (states[start + i] === 1) {
                    nulls++;
                }
            }

            if (nulls === count) {
                out.u8(ALL_NULL);
            }
            else {
                out.u8(SOME_NULL);
                writeDoubles(states, start, count, out);
            }
        }
    }
    else {
        out.u8(PRESENT);
    }

    if (present === 0) {
        return;
    }

    let start = node.cursor;

    node.cursor += present;

    switch (node.kind) {
        case BIGINT:
            writeBigints(node.values as ArrayLike<bigint>, start, present, out);
            break;

        case BOOLEAN:
        case DATE:
        case NUMBER:
            writeDoubles(node.values as Float64Array, start, present, out);
            break;

        case BYTES:
        case TYPED:
            writeBinary(node, start, present, out);
            break;

        case LIST:
        case MAP: {
            let total = 0;

            writeDoubles(node.values as Float64Array, start, present, out);

            for (let i = 0; i < present; i++) {
                total += node.values[start + i] as number;
            }

            for (let i = 0, n = node.children.length; i < n; i++) {
                writeValues(node.children[i]!, total, out);
            }
            break;
        }

        case OBJECT:
        case TUPLE:
            for (let i = 0, n = node.children.length; i < n; i++) {
                writeValues(node.children[i]!, present, out);
            }
            break;

        case STRING:
            if (node.dictionary) {
                writeDoubles(node.values as Float64Array, start, present, out);
            }
            else {
                // Another column may have trained since this one did.
                if (node.symbols) {
                    load(node.symbols);
                }

                encodeStrings(node.values as string[], start, present, node.symbols, out);
            }
            break;

        case UNION: {
            let counts = new Array<number>(node.children.length).fill(0);

            writeDoubles(node.values as Float64Array, start, present, out);

            for (let i = 0; i < present; i++) {
                counts[node.values[start + i] as number]!++;
            }

            for (let i = 0, n = counts.length; i < n; i++) {
                writeValues(node.children[i]!, counts[i]!, out);
            }
            break;
        }
    }
}


// Split into halves so ids and counters in a BigInt column pack as well as plain integers.
function writeBigints(values: ArrayLike<bigint>, start: number, count: number, out: Writer): void {
    let high = new Float64Array(count),
        low = new Float64Array(count);

    for (let i = 0; i < count; i++) {
        bigints[0] = values[start + i]!;
        low[i] = bigintWords[0]!;
        high[i] = bigintWords[1]! | 0;
    }

    writeDoubles(high, 0, count, out);
    writeDoubles(low, 0, count, out);
}


function writeBinary(node: Node, start: number, count: number, out: Writer): void {
    let lengths = new Float64Array(count),
        types = new Float64Array(count);

    for (let i = 0; i < count; i++) {
        let value = node.values[start + i] as ArrayBufferView;

        lengths[i] = value.byteLength;
        types[i] = node.kind === TYPED ? TYPED_ARRAY_IDS.get(value.constructor)! : 0;
    }

    if (node.kind === TYPED) {
        writeDoubles(types, 0, count, out);
    }

    writeDoubles(lengths, 0, count, out);

    for (let i = 0; i < count; i++) {
        let value = node.values[start + i] as ArrayBufferView;

        out.bytes(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    }
}


// Writes a table for `rows`, without tag and length. The rows are read in full before anything is
// written: a getter among them may encode something itself, which uses the same writer.
function writeTable(rows: ArrayLike<unknown>, count: number, out: Writer): void {
    let root = fill(createNode('', OBJECT), rows, count, 0);

    cells = 0;
    out.pos = 0;
    out.u8(VERSION);
    out.uint(count);
    writeTree(root, out);

    let vectors = Math.ceil(count / VECTOR);

    for (let c = 0, n = root.children.length; c < n; c++) {
        writeColumn(root.children[c]!, count, vectors, out);
    }
}


// Column: [varint byte length] then, for more than one vector, a directory of [u32 end offset] and,
// for number/date columns, [f64 min][f64 max] per vector.
function writeColumn(node: Node, count: number, vectors: number, out: Writer): void {
    let start = out.pos,
        zoned = vectors > 1 && (node.kind === DATE || node.kind === NUMBER),
        entry = zoned ? 20 : 4,
        directory = vectors > 1 ? out.reserve(vectors * entry) : 0,
        data = out.pos;

    for (let v = 0; v < vectors; v++) {
        let from = node.cursor;

        writeValues(node, Math.min(VECTOR, count - v * VECTOR), out);

        if (vectors > 1) {
            out.setU32(directory + v * entry, out.pos - data);
        }

        if (zoned) {
            let max = -Infinity,
                min = Infinity,
                values = node.values as Float64Array;

            for (let i = from, n = node.cursor; i < n; i++) {
                let value = values[i]!;

                if (value < min) {
                    min = value;
                }

                if (value > max) {
                    max = value;
                }
            }

            let end = out.pos;

            out.pos = directory + v * entry + 4;
            out.f64(min);
            out.f64(max);
            out.pos = end;
        }
    }

    out.prefix(start);
}


// -- Reading --------------------------------------------------------------------------------------

function readTree(from: Reader, name: string, depth: number): Node {
    if (depth > MAX_DEPTH + 1) {
        throw new Error('@esportsplus/data: codec max decode depth exceeded');
    }

    let header = from.u8(),
        kind = header & 0x3F,
        node = createNode(name, kind);

    if (kind > MAP) {
        corrupt('unknown column kind ' + kind);
    }

    if (kind === LIST || kind === MAP) {
        for (let i = kind === LIST ? 1 : 2; i > 0; i--) {
            node.children.push(readTree(from, '', depth + 1));
        }
    }
    else if (kind === OBJECT || kind === TUPLE || kind === UNION) {
        for (let i = 0, n = from.uint(); i < n; i++) {
            node.children.push(readTree(from, kind === OBJECT ? from.str() : '', depth + 1));
        }
    }

    if (header & DICTIONARY) {
        let size = from.uint();

        if (kind !== STRING || size > MAX_CELLS) {
            corrupt('dictionary');
        }

        from.take(size);
        node.dictionary = [];
        decodeStrings(from, node.dictionary, 0, size, null);
    }

    if (header & COMPRESSED) {
        node.symbols = readSymbols(from);
    }

    return node;
}


function readDoubles(from: Reader, count: number): Float64Array {
    let out = new Float64Array(count);

    for (let i = 0; i < count; i += VECTOR) {
        decodeNumbers(from, out, i, Math.min(VECTOR, count - i));
    }

    return out;
}


// Lengths, codes and counts come from the payload, so each must be a sane index before use.
function sumLengths(lengths: Float64Array): number {
    let total = 0;

    for (let i = 0, n = lengths.length; i < n; i++) {
        let length = lengths[i]!;

        if (!(length >= 0 && length <= MAX_CELLS && Number.isInteger(length))) {
            corrupt('length');
        }

        total += length;
    }

    return total;
}


// `raw` keeps numbers, dates and booleans as doubles; the row builders convert while assigning.
function readValues(node: Node, from: Reader, count: number): Decoded {
    from.take(count);

    if (count === 0) {
        return [];
    }

    let states: Float64Array | null = null,
        present = count;

    switch (from.u8()) {
        case ALL_NULL:
            return new Array<null>(count).fill(null);

        case PRESENT:
            break;

        case SOME_NULL:
            present = 0;
            states = readDoubles(from, count);

            for (let i = 0; i < count; i++) {
                if (states[i] === 0) {
                    present++;
                }
            }
            break;

        default:
            corrupt('null flag');
    }

    let values = readPresent(node, from, present);

    if (!states) {
        return values;
    }

    let out: unknown[] = new Array<unknown>(count);

    for (let i = 0, p = 0; i < count; i++) {
        out[i] = states[i] === 0 ? values[p++] : states[i] === 1 ? null : MISSING;
    }

    return out;
}


function readPresent(node: Node, from: Reader, count: number): Decoded {
    if (count === 0) {
        return [];
    }

    switch (node.kind) {
        case BIGINT: {
            let high = readDoubles(from, count),
                low = readDoubles(from, count),
                out: bigint[] = new Array<bigint>(count);

            for (let i = 0; i < count; i++) {
                bigintWords[0] = low[i]!;
                bigintWords[1] = high[i]!;
                out[i] = bigints[0]!;
            }

            return out;
        }

        case BOOLEAN: {
            let bits = readDoubles(from, count),
                out: boolean[] = new Array<boolean>(count);

            for (let i = 0; i < count; i++) {
                out[i] = bits[i] === 1;
            }

            return out;
        }

        case BYTES:
        case TYPED:
            return readBinary(node, from, count);

        case DATE: {
            let times = readDoubles(from, count),
                out: Date[] = new Array<Date>(count);

            for (let i = 0; i < count; i++) {
                out[i] = new Date(times[i]!);
            }

            return out;
        }

        case LIST: {
            let lengths = readDoubles(from, count),
                items = readValues(node.children[0]!, from, sumLengths(lengths)),
                out: unknown[][] = new Array<unknown[]>(count);

            for (let i = 0, p = 0; i < count; i++) {
                let list: unknown[] = new Array<unknown>(lengths[i]!);

                for (let j = 0, n = list.length; j < n; j++) {
                    list[j] = items[p++];
                }

                out[i] = list;
            }

            return out;
        }

        case MAP: {
            let lengths = readDoubles(from, count),
                total = sumLengths(lengths),
                keys = readValues(node.children[0]!, from, total),
                items = readValues(node.children[1]!, from, total),
                out: Row[] = new Array<Row>(count);

            for (let i = 0, p = 0; i < count; i++) {
                let row = Object.create(recordPrototype) as Row;

                for (let j = 0, n = lengths[i]!; j < n; j++, p++) {
                    let key = keys[p];

                    if (typeof key !== 'string') {
                        corrupt('key');
                    }

                    row[key as string] = items[p];
                }

                out[i] = row;
            }

            return out;
        }

        case NUMBER:
            return readDoubles(from, count);

        case OBJECT: {
            let columns: Decoded[] = [];

            for (let i = 0, n = node.children.length; i < n; i++) {
                columns.push(readValues(node.children[i]!, from, count));
            }

            return builderOf(node)(count, columns);
        }

        case STRING: {
            let out: string[] = new Array<string>(count);

            if (node.dictionary) {
                let codes = readDoubles(from, count),
                    dictionary = node.dictionary;

                for (let i = 0; i < count; i++) {
                    let value = dictionary[codes[i]!];

                    out[i] = value === undefined ? corrupt('dictionary code') : value;
                }
            }
            else {
                decodeStrings(from, out, 0, count, node.symbols);
            }

            return out;
        }

        case TUPLE: {
            let columns: Decoded[] = [],
                out: unknown[][] = new Array<unknown[]>(count),
                width = node.children.length;

            for (let j = 0; j < width; j++) {
                columns.push(readValues(node.children[j]!, from, count));
            }

            for (let i = 0; i < count; i++) {
                let list: unknown[] = new Array<unknown>(width);

                for (let j = 0; j < width; j++) {
                    list[j] = columns[j]![i];
                }

                out[i] = list;
            }

            return out;
        }

        case UNION: {
            let codes = readDoubles(from, count),
                counts = new Array<number>(node.children.length).fill(0),
                out: unknown[] = new Array<unknown>(count);

            for (let i = 0; i < count; i++) {
                if (counts[codes[i]!] === undefined) {
                    corrupt('union code');
                }

                counts[codes[i]!]!++;
            }

            let groups: Decoded[] = [];

            for (let i = 0, n = node.children.length; i < n; i++) {
                groups.push(readValues(node.children[i]!, from, counts[i]!));
            }

            counts.fill(0);

            for (let i = 0; i < count; i++) {
                let code = codes[i]!;

                out[i] = groups[code]![counts[code]!++];
            }

            return out;
        }

        default:
            return corrupt('value in an all-null column');
    }
}


function readBinary(node: Node, from: Reader, count: number): unknown[] {
    let types = node.kind === TYPED ? readDoubles(from, count) : null,
        lengths = readDoubles(from, count),
        out: unknown[] = new Array<unknown>(count);

    sumLengths(lengths);

    for (let i = 0; i < count; i++) {
        let copy = new Uint8Array(from.bytes(lengths[i]!));

        if (types) {
            let ctor = TYPED_ARRAY_CTORS[types[i]!];

            if (!ctor || copy.length % TYPED_ARRAY_BPE[types[i]!]! !== 0) {
                corrupt('typed array');
            }

            out[i] = new ctor!(copy.buffer, 0, copy.length / TYPED_ARRAY_BPE[types[i]!]!);
        }
        else {
            out[i] = copy;
        }
    }

    return out;
}


// One generated constructor loop per distinct key list, so decoded rows share a hidden class. Rows
// get the same prototype as the row codec's.
function builderOf(node: Node): RowBuilder {
    if (node.build) {
        return node.build;
    }

    let names = node.children.map((child) => child.name),
        key = JSON.stringify(names),
        build = builders.get(key);

    if (!build) {
        let checked = '',
            plain = '';

        for (let i = 0, n = names.length; i < n; i++) {
            // Literal `__proto__` assignment on a null-prototype object creates an own property.
            let assign = `r[${JSON.stringify(names[i])}]=c${i}[i];`;

            checked += `if(c${i}[i]!==M)${assign}`;
            plain += assign;
        }

        let ctor = function (): void {};

        ctor.prototype = recordPrototype;

        let locals = names.map((_, i) => `let c${i}=c[${i}];`).join('');

        build = compile<RowBuilder>(['C', 'M'], `
            function plain(n,c){${locals}let out=new Array(n);for(let i=0;i<n;i++){let r=new C();${plain}out[i]=r;}return out;}
            function checked(n,c){${locals}let out=new Array(n);for(let i=0;i<n;i++){let r=new C();${checked}out[i]=r;}return out;}
            return function build(n,c){for(let i=0;i<c.length;i++){if(Array.isArray(c[i])&&c[i].includes(M))return checked(n,c);}return plain(n,c);};
        `, [ctor, MISSING]) ?? ((count, columns) => buildRows(names, count, columns));

        if (builders.size >= 1024) {
            builders.clear();
        }

        builders.set(key, build);
    }

    return node.build = build;
}


// What the generated builder does, for hosts that forbid generated code.
function buildRows(names: string[], count: number, columns: Decoded[]): Row[] {
    let out: Row[] = new Array<Row>(count);

    for (let i = 0; i < count; i++) {
        let row = out[i] = Object.create(recordPrototype) as Row;

        for (let c = 0, n = names.length; c < n; c++) {
            let value = columns[c]![i];

            if (value !== MISSING) {
                row[names[c]!] = value;
            }
        }
    }

    return out;
}


type ColumnReader = {
    // Absolute offset of the first vector.
    data: number;
    directory: number;
    end: number;
    entry: number;
    node: Node;
    zoned: boolean;
};


function openTable<T>(buf: Uint8Array, offset: number, end: number, maxCells: number): Table<T> {
    let from = new Reader(buf, offset, end, maxCells);

    if (from.u8() !== TABLE) {
        throw new Error('@esportsplus/data: not a table');
    }

    let size = from.uint();

    if (size > end - from.pos) {
        throw new Error(TRUNCATED);
    }

    from.end = from.pos + size;

    let version = from.u8();

    if (version !== VERSION) {
        throw new Error('@esportsplus/data: unsupported table version ' + version);
    }

    let length = from.uint(),
        root = readTree(from, '', 0);

    if (root.kind !== OBJECT) {
        corrupt('root');
    }

    let columns = new Map<string, ColumnReader>(),
        vectors = Math.ceil(length / VECTOR);

    for (let i = 0, n = root.children.length; i < n; i++) {
        let node = root.children[i]!,
            size = from.uint(),
            start = from.skip(size),
            zoned = vectors > 1 && (node.kind === DATE || node.kind === NUMBER),
            entry = zoned ? 20 : 4,
            directory = vectors > 1 ? vectors * entry : 0;

        if (directory > size) {
            corrupt('directory');
        }

        columns.set(node.name, { data: start + directory, directory: start, end: start + size, entry, node, zoned });
    }

    // Column-less rows (`[{}, {}]`) have no directory to bound the count.
    if (columns.size === 0) {
        from.take(length);
    }

    function columnOf(name: string): ColumnReader {
        let column = columns.get(name);

        if (!column) {
            throw new Error("@esportsplus/data: table has no column '" + name + "'");
        }

        return column;
    }

    function offsetOf(column: ColumnReader, vector: number): number {
        let end = column.data;

        if (vector > 0) {
            from.pos = column.directory + (vector - 1) * column.entry;
            from.end = column.end;
            end += from.u32();
        }

        if (end > column.end) {
            corrupt('vector offset');
        }

        return end;
    }

    function seek(column: ColumnReader, vector: number): void {
        let end = vectors > 1 ? offsetOf(column, vector + 1) : column.end,
            start = offsetOf(column, vector);

        from.cells = maxCells;
        from.pos = start;
        from.end = end;
    }

    function sizeOf(vector: number): number {
        return Math.min(VECTOR, length - vector * VECTOR);
    }

    function zone(column: ColumnReader, vector: number): [number, number] {
        from.pos = column.directory + vector * column.entry + 4;
        from.end = column.end;

        return [from.f64(), from.f64()];
    }

    // Numeric view of one vector: null becomes NaN.
    function readNumeric(column: ColumnReader, vector: number, out: Float64Array, start: number): void {
        let count = sizeOf(vector),
            node = column.node;

        seek(column, vector);
        from.take(count);

        let flag = from.u8();

        if (node.kind === NULL || flag === ALL_NULL) {
            out.fill(NaN, start, start + count);

            return;
        }

        if (node.kind !== BOOLEAN && node.kind !== DATE && node.kind !== NUMBER) {
            throw new Error("@esportsplus/data: column '" + node.name + "' is not numeric");
        }

        if (flag === PRESENT) {
            decodeNumbers(from, out, start, count);

            return;
        }

        if (flag !== SOME_NULL) {
            corrupt('null flag');
        }

        decodeNumbers(from, stateScratch, 0, count);

        let present = 0,
            states = stateScratch.slice(0, count);

        for (let i = 0; i < count; i++) {
            if (states[i] === 0) {
                present++;
            }
        }

        let values = readDoubles(from, present);

        for (let i = 0, p = 0; i < count; i++) {
            out[start + i] = states[i] === 0 ? values[p++]! : NaN;
        }
    }

    function readVector(column: ColumnReader, vector: number): Decoded {
        seek(column, vector);

        return readValues(column.node, from, sizeOf(vector));
    }

    // Narrows `selection` (row offsets inside the vector) to rows matching one predicate; returns
    // the new size, or -1 when the zone map proves every row matches.
    function filter(column: ColumnReader, predicate: Predicate, vector: number, selection: Uint32Array, selected: number): number {
        let node = column.node;

        if (typeof predicate === 'string' || typeof predicate === 'bigint') {
            let kept = 0;

            // Compare dictionary codes, not strings.
            if (typeof predicate === 'string' && node.kind === STRING && node.dictionary && !node.dictionary.includes(predicate)) {
                return 0;
            }

            let values = readVector(column, vector);

            for (let i = 0; i < selected; i++) {
                if (values[selection[i]!] === predicate) {
                    selection[kept++] = selection[i]!;
                }
            }

            return kept;
        }

        let range = typeof predicate === 'object' && !(predicate instanceof Date) ? predicate : { max: predicate as Bound, min: predicate as Bound },
            max = range.max === undefined ? Infinity : Number(range.max),
            min = range.min === undefined ? -Infinity : Number(range.min);

        if (column.zoned) {
            let [low, high] = zone(column, vector);

            if (!(high >= min && low <= max)) {
                return 0;
            }
        }

        let kept = 0;

        if (node.kind === BIGINT) {
            let values = readVector(column, vector);

            for (let i = 0; i < selected; i++) {
                let value = values[selection[i]!] as bigint | null;

                if (typeof value === 'bigint' && (range.min === undefined || value >= (range.min as bigint)) && (range.max === undefined || value <= (range.max as bigint))) {
                    selection[kept++] = selection[i]!;
                }
            }

            return kept;
        }

        readNumeric(column, vector, filterScratch, 0);

        for (let i = 0; i < selected; i++) {
            let row = selection[i]!,
                value = filterScratch[row]!;

            // Branch-free append; NaN (null) fails both comparisons.
            selection[kept] = row;
            kept += value >= min && value <= max ? 1 : 0;
        }

        return kept;
    }

    // One vector of every column, narrowed to `selection` when given.
    function readRows(vector: number, readers: ColumnReader[], build: RowBuilder, selection: ArrayLike<number> | null, selected: number): Row[] {
        let columns: Decoded[] = [];

        for (let i = 0, n = readers.length; i < n; i++) {
            let values = readVector(readers[i]!, vector);

            if (selection) {
                let picked: unknown[] = new Array<unknown>(selected);

                for (let j = 0; j < selected; j++) {
                    picked[j] = values[selection[j]!];
                }

                values = picked;
            }

            columns.push(values);
        }

        return build(selected, columns);
    }

    function project(select: string[] | undefined): { build: RowBuilder; readers: ColumnReader[] } {
        let node = select ? createNode('', OBJECT) : root,
            readers: ColumnReader[] = [];

        for (let i = 0, names = select ?? root.children.map((child) => child.name), n = names.length; i < n; i++) {
            readers.push(columnOf(names[i]!));
        }

        if (select) {
            node.children = readers.map((reader) => reader.node);
        }

        return { build: builderOf(node), readers };
    }

    return {
        bounds(name) {
            let column = columnOf(name),
                max = -Infinity,
                min = Infinity;

            if (column.zoned) {
                for (let v = 0; v < vectors; v++) {
                    let [low, high] = zone(column, v);

                    min = Math.min(min, low);
                    max = Math.max(max, high);
                }
            }
            else {
                let values = this.numbers(name);

                for (let i = 0, n = values.length; i < n; i++) {
                    if (values[i]! < min) {
                        min = values[i]!;
                    }

                    if (values[i]! > max) {
                        max = values[i]!;
                    }
                }
            }

            return min > max ? null : [min, max];
        },

        column(name) {
            let column = columnOf(name),
                out: unknown[] = new Array<unknown>(length);

            for (let v = 0; v < vectors; v++) {
                let start = v * VECTOR,
                    values = readVector(column, v);

                for (let i = 0, n = values.length; i < n; i++) {
                    out[start + i] = values[i] === MISSING ? undefined : values[i];
                }
            }

            return out as never;
        },

        length,

        names: root.children.map((child) => child.name),

        numbers(name, into) {
            let column = columnOf(name),
                out = into ?? new Float64Array(length);

            if (out.length < length) {
                throw new RangeError('@esportsplus/data: numbers() needs room for ' + length + ' values');
            }

            for (let v = 0; v < vectors; v++) {
                readNumeric(column, v, out, v * VECTOR);
            }

            return out;
        },

        row(index) {
            if (!(index >= 0 && index < length && Number.isInteger(index))) {
                throw new RangeError('@esportsplus/data: table row ' + index + ' is out of range');
            }

            let { build, readers } = project(undefined),
                vector = Math.floor(index / VECTOR);

            return readRows(vector, readers, build, [index % VECTOR], 1)[0] as T;
        },

        rows() {
            return this.scan();
        },

        scan(options = {}) {
            let { build, readers } = project(options.select),
                limit = options.limit ?? Infinity,
                out: Row[] = [],
                predicates: { column: ColumnReader; predicate: Predicate }[] = [];

            for (let name in options.where) {
                predicates.push({ column: columnOf(name), predicate: options.where[name]! });
            }

            if (readers.length === 0 && predicates.length === 0) {
                return build(Math.min(length, limit), []) as T[];
            }

            for (let v = 0; v < vectors && out.length < limit; v++) {
                let count = sizeOf(v);

                if (predicates.length === 0) {
                    let rows = readRows(v, readers, build, null, count);

                    for (let i = 0, n = Math.min(count, limit - out.length); i < n; i++) {
                        out.push(rows[i]!);
                    }

                    continue;
                }

                let selected = count,
                    selection = selectionScratch;

                for (let i = 0; i < count; i++) {
                    selection[i] = i;
                }

                for (let i = 0, n = predicates.length; i < n && selected > 0; i++) {
                    selected = filter(predicates[i]!.column, predicates[i]!.predicate, v, selection, selected);
                }

                if (selected === 0) {
                    continue;
                }

                selected = Math.min(selected, limit - out.length);

                let rows = readRows(v, readers, build, selection, selected);

                for (let i = 0; i < selected; i++) {
                    out.push(rows[i]!);
                }
            }

            return out as T[];
        },
    };
}


let filterScratch = new Float64Array(VECTOR),
    selectionScratch = new Uint32Array(VECTOR + 1);


// Tables only pay off for records that mostly share a shape.
function isTabular(rows: unknown[]): boolean {
    let distinct = 0,
        last: ShapeNode | null = null,
        seen = new Set<ShapeNode>();

    for (let i = 0, n = rows.length; i < n; i++) {
        let row = rows[i];

        if (row === null || typeof row !== 'object' || Array.isArray(row)) {
            return false;
        }

        if (!isPlain(row)) {
            return false;
        }

        let node = findNode(shapes, row as Row);

        if (!node) {
            return false;
        }

        if (node !== last && !seen.has(node)) {
            if (++distinct > MAX_SHAPES) {
                return false;
            }

            seen.add(node);
        }

        last = node;
    }

    return true;
}


// Codec entry points. Both `pack` functions leave their result in the returned writer, to be copied
// out before the next call, or return null when the values should be encoded one by one instead.
function packColumn(values: unknown[]): Writer | null {
    let count = values.length,
        node = buildNode('', values, count, 0);

    cells = 0;
    writer.pos = 0;
    writer.uint(count);
    writeTree(node, writer);

    for (let i = 0; i < count; i += VECTOR) {
        writeValues(node, Math.min(VECTOR, count - i), writer);
    }

    return cells > MAX_MESSAGE_CELLS ? null : writer;
}

function packRecords(rows: unknown[]): Writer | null {
    if (!isTabular(rows)) {
        return null;
    }

    writeTable(rows, rows.length, writer);

    return cells > MAX_MESSAGE_CELLS ? null : writer;
}

function readColumn(buf: Uint8Array, pos: number, end: number, maxCells: number): unknown[] {
    let from = new Reader(buf, pos, end, maxCells),
        count = from.uint();

    if (count > maxCells) {
        from.take(count);
    }

    let node = readTree(from, '', 0),
        out: unknown[] = new Array<unknown>(count);

    for (let i = 0; i < count; i += VECTOR) {
        let size = Math.min(VECTOR, count - i),
            values = readValues(node, from, size);

        for (let j = 0; j < size; j++) {
            out[i + j] = values[j];
        }
    }

    return out;
}

function readRecords(buf: Uint8Array, pos: number, end: number, maxCells: number): unknown[] {
    return openTable(buf, pos, end, maxCells).rows();
}


const table = {
    /** Encodes an array of plain objects. Lossless; keys come back sorted, as with `codec`. */
    encode<T extends object>(rows: readonly T[]): Uint8Array {
        writeTable(rows, rows.length, writer);

        let head = new Writer(16);

        head.u8(TABLE);
        head.uint(writer.pos);

        let out = allocUnsafe(head.pos + writer.pos);

        out.set(head.buf.subarray(0, head.pos));
        out.set(writer.buf.subarray(0, writer.pos), head.pos);

        return out;
    },

    /** Opens an encoded table without decoding it. `T` is an unchecked assertion. */
    open<T = Record<string, unknown>>(buffer: Uint8Array, options?: TableOptions): Table<T> {
        return openTable<T>(buffer, 0, buffer.length, options?.maxCells ?? MAX_CELLS);
    },
};


export { MAX_CELLS, MAX_MESSAGE_CELLS, packColumn, packRecords, readColumn, readRecords, table };
export type { Filter, Predicate, ScanOptions, Table, TableOptions };
