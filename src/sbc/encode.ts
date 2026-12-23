// Encoding. Every writer returns the position after its value and never throws for lack of room: a
// write past the end of the buffer is dropped, the position still advances, and the caller grows the
// buffer and starts over when the final position does not fit.

import { ARRAY, BIGINT, BYTES, COLUMN, DATE, EXTENDED, EXTENDED_BIGINT, EXTENDED_MAP, FALSE, INT64_MIN, INT64_OVERFLOW, LONG_STRING, MAX_ARRAY_COUNT, MAX_DEPTH, NULL, RECORD, RECORDS, STRING, TABLE, TRUE, TYPED_ARRAY } from './constants';
import { packColumn, packRecords } from '../columnar/table';
import { writeNumber } from './numbers';
import { byteLen, compile, isBuffer, typedArrayId, writeBI64, writeUtf8 } from './platform';
import { shapeOf } from './shapes';
import { isPlain, unrepresentable } from './values';

import type { Registry, Shape } from './shapes';
import type { Instance } from './values';
import type { Writer } from '../columnar/io';


// Values from which an array is worth encoding as a column, and records from which as a table.
const COLUMN_MIN = 16;

const TABLE_MIN = 16;

// Records of one shape written by the plain loop before a writer is generated for it.
const HOT = 24;

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);


let depth = 0,
    registry: Registry | null = null;


function deeper(): void {
    if (++depth > MAX_DEPTH) {
        throw new Error('@esportsplus/data: codec max depth exceeded — the value is nested too deeply or refers to itself');
    }
}


function writeLength(buf: Uint8Array, pos: number, value: number): number {
    while (value > 127) {
        buf[pos++] = (value % 128) | 128;
        value = Math.floor(value / 128);
    }

    buf[pos++] = value;

    return pos;
}

function writeString(buf: Uint8Array, pos: number, value: string): number {
    let n = value.length;

    if (n < 64) {
        let i = 0,
            start = pos + 1;

        for (; i < n; i++) {
            let c = value.charCodeAt(i);

            if (c > 127) {
                break;
            }

            buf[start + i] = c;
        }

        if (i === n) {
            buf[pos] = STRING | n;

            return start + n;
        }
    }

    let length = byteLen(value);

    if (length < 64) {
        buf[pos++] = STRING | length;
    }
    else {
        buf[pos++] = LONG_STRING;
        pos = writeLength(buf, pos, length);
    }

    if (pos + length <= buf.length) {
        writeUtf8.call(buf, value, pos, length);
    }

    return pos + length;
}

function writeRaw(buf: Uint8Array, pos: number, bytes: Uint8Array): number {
    let end = pos + bytes.length;

    if (end <= buf.length) {
        buf.set(bytes, pos);
    }

    return end;
}

function writePacked(buf: Uint8Array, pos: number, tag: number, body: Writer): number {
    buf[pos] = tag;

    return writeRaw(buf, writeLength(buf, pos + 1, body.pos), body.buf.subarray(0, body.pos));
}


function writeValue(buf: Uint8Array, pos: number, value: unknown): number {
    switch (typeof value) {
        case 'number': return writeNumber(buf, pos, value);
        case 'string': return writeString(buf, pos, value);

        case 'boolean':
            buf[pos] = value ? TRUE : FALSE;

            return pos + 1;

        case 'undefined':
            buf[pos] = NULL;

            return pos + 1;

        case 'object':
            if (value === null) {
                buf[pos] = NULL;

                return pos + 1;
            }

            return writeObject(buf, pos, value);

        case 'bigint':
            if (value <= MAX_SAFE && value >= -MAX_SAFE) {
                buf[pos] = BIGINT;

                return writeNumber(buf, pos + 1, Number(value));
            }

            if (value < INT64_MIN || value >= INT64_OVERFLOW) {
                throw new Error('@esportsplus/data: codec bigint out of int64 range');
            }

            buf[pos] = EXTENDED;
            buf[pos + 1] = EXTENDED_BIGINT;

            if (pos + 10 <= buf.length) {
                writeBI64.call(buf, value, pos + 2);
            }

            return pos + 10;
    }

    return unrepresentable(value);
}

function writeObject(buf: Uint8Array, pos: number, value: Instance): number {
    if (Array.isArray(value)) {
        deeper();
        pos = writeArray(buf, pos, value);
        depth--;

        return pos;
    }

    if (value instanceof Date) {
        buf[pos] = DATE;

        return writeNumber(buf, pos + 1, value.getTime());
    }

    if (value instanceof Uint8Array && !isBuffer(value)) {
        buf[pos] = BYTES;

        return writeRaw(buf, writeLength(buf, pos + 1, value.length), value);
    }

    if (ArrayBuffer.isView(value)) {
        let type = typedArrayId(value) ?? unrepresentable(value);

        buf[pos] = TYPED_ARRAY;
        buf[pos + 1] = type;

        return writeRaw(buf, writeLength(buf, pos + 2, value.byteLength), new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    }

    if (!isPlain(value)) {
        unrepresentable(value);
    }

    let record = value as Record<string, unknown>,
        shape = shapeOf(registry!, record);

    deeper();
    pos = shape ? writeFields(buf, writeShape(buf, pos, RECORD, shape), record, shape) : writeMap(buf, pos, record);
    depth--;

    return pos;
}

function writeShape(buf: Uint8Array, pos: number, tag: number, shape: Shape): number {
    let hash = shape.hash;

    if (tag === RECORD) {
        buf[pos++] = tag;
    }

    buf[pos] = hash;
    buf[pos + 1] = hash >>> 8;
    buf[pos + 2] = hash >>> 16;
    buf[pos + 3] = hash >>> 24;

    return pos + 4;
}

function writeMap(buf: Uint8Array, pos: number, record: Record<string, unknown>): number {
    let keys = Object.keys(record).sort(),
        n = keys.length;

    buf[pos] = EXTENDED;
    buf[pos + 1] = EXTENDED_MAP;
    pos = writeLength(buf, pos + 2, n);

    for (let i = 0; i < n; i++) {
        pos = writeValue(buf, writeString(buf, pos, keys[i]!), record[keys[i]!]);
    }

    return pos;
}


// 0 = null or undefined, -1 = a kind that is never stored as a column of its own.
function columnKind(value: unknown): number {
    switch (typeof value) {
        case 'bigint': return 1;
        case 'boolean': return 2;
        case 'number': return 3;
        case 'string': return 4;
        case 'undefined': return 0;
        case 'object': return value === null ? 0 : Array.isArray(value) ? 5 : value instanceof Date ? 6 : -1;
    }

    return -1;
}

function isUniform(values: unknown[]): boolean {
    let kind = 0;

    for (let i = 0, n = values.length; i < n; i++) {
        let next = columnKind(values[i]);

        if (next !== kind && next !== 0) {
            if (next < 0 || kind !== 0) {
                return false;
            }

            kind = next;
        }
    }

    return true;
}

function writeArray(buf: Uint8Array, pos: number, values: unknown[]): number {
    let n = values.length;

    if (n > MAX_ARRAY_COUNT) {
        throw new Error('@esportsplus/data: codec array count ' + n + ' exceeds limit');
    }

    if (n >= COLUMN_MIN && isUniform(values)) {
        let packed = packColumn(values);

        if (packed) {
            return writePacked(buf, pos, COLUMN, packed);
        }
    }

    let first = values[0];

    if (n > 1 && first !== null && typeof first === 'object' && !Array.isArray(first) && isPlain(first)) {
        if (n >= TABLE_MIN) {
            let packed = packRecords(values);

            if (packed) {
                return writePacked(buf, pos, TABLE, packed);
            }
        }

        let end = writeRecords(buf, pos, values);

        if (end > 0) {
            return end;
        }
    }

    buf[pos] = ARRAY;
    pos = writeLength(buf, pos + 1, n);

    for (let i = 0; i < n; i++) {
        pos = writeValue(buf, pos, values[i]);
    }

    return pos;
}

// Records that all have the same keys share one header. Returns 0 when these do not.
function writeRecords(buf: Uint8Array, pos: number, values: unknown[]): number {
    let n = values.length,
        shape = shapeOf(registry!, values[0] as Record<string, unknown>);

    if (!shape) {
        return 0;
    }

    for (let i = 1; i < n; i++) {
        let value = values[i];

        if (value === null || typeof value !== 'object' || Array.isArray(value) || !isPlain(value) || shapeOf(registry!, value as Record<string, unknown>) !== shape) {
            return 0;
        }
    }

    buf[pos] = RECORDS;
    pos = writeShape(buf, writeLength(buf, pos + 1, n), RECORDS, shape);

    for (let i = 0; i < n; i++) {
        pos = writeFields(buf, pos, values[i] as Record<string, unknown>, shape);
    }

    return pos;
}


function writeFields(buf: Uint8Array, pos: number, record: Record<string, unknown>, shape: Shape): number {
    if (shape.encode !== null) {
        return shape.encode(buf, pos, record);
    }

    let keys = shape.keys,
        n = keys.length;

    if (++shape.encodes === HOT) {
        let types: string[] = [];

        for (let i = 0; i < n; i++) {
            let value = record[keys[i]!];

            types.push(typeof value);
            pos = writeValue(buf, pos, value);
        }

        shape.encode = generate(keys, types);

        return pos;
    }

    for (let i = 0; i < n; i++) {
        pos = writeValue(buf, pos, record[keys[i]!]);
    }

    return pos;
}

// Tests the type each field had when the writer was generated first. The property loads are the
// point: constant names, each with its own inline cache.
function generate(keys: string[], types: string[]): Shape['encode'] {
    let body = '';

    for (let i = 0, n = keys.length; i < n; i++) {
        let miss = 'else p=value(b,p,v);';

        body += `v=o[${JSON.stringify(keys[i])}];`;

        switch (types[i]) {
            case 'boolean':
                body += `if(v===true)b[p++]=${TRUE};else if(v===false)b[p++]=${FALSE};${miss}`;
                break;
            case 'number':
                body += `if(typeof v==='number')p=number(b,p,v);${miss}`;
                break;
            case 'string':
                body += `if(typeof v==='string')p=string(b,p,v);${miss}`;
                break;
            default:
                body += 'p=value(b,p,v);';
        }
    }

    return compile<Shape['encode']>(['value', 'number', 'string'], `return function encode(b,p,o){let v;${body}return p;}`, [writeValue, writeNumber, writeString]);
}


// `begin` hands back what it replaced, for the caller to restore: a getter on a record being encoded
// may itself encode something.
type State = { depth: number; registry: Registry | null };

function begin(source: Registry): State {
    let state = { depth, registry };

    depth = 0;
    registry = source;

    return state;
}

function end(state: State): void {
    depth = state.depth;
    registry = state.registry;
}


export { begin, end, writeValue };
