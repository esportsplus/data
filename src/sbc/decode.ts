// Decoding. `readValue` reads any value; shapes that show up often get a generated reader that
// guesses each field's encoding from the messages seen so far and falls back to `readValue` when a
// message disagrees, so a wrong guess costs a comparison and never a wrong result.

import { ARRAY, BIGINT, BYTES, COLUMN, DATE, EXTENDED, EXTENDED_BIGINT, EXTENDED_MAP, FALSE, LONG_STRING, MAX_DEPTH, NULL, RECORD, RECORDS, STRING, TABLE, TRUE, TYPED_ARRAY } from './constants';
import { readColumn, readRecords } from '../columnar/table';
import { SchemaMissError } from './errors';
import { F32, F64, NEGATIVE, POSITIVE, readF32, readF64, readScaled, WIDTH } from './numbers';
import { compile, readBI64, readStr, TYPED_ARRAY_BPE, TYPED_ARRAY_CTORS } from './platform';
import { SHORTEST, Strings } from './strings';
import { recordPrototype, resolve } from './shapes';

import type { Registry, Shape } from './shapes';


// Records of one shape read by the plain loop before a reader is generated for it.
const HOT = 24;


// Read position, shared by the functions here and the generated readers. One message is decoded at a
// time; `nested` covers the one way back in, a store that itself decodes to answer a lookup.
let at = { depth: 0, end: 0, pos: 0 },
    maxCells = 0,
    registry: Registry | null = null;


function truncated(): never {
    throw new Error('@esportsplus/data: codec truncated message');
}

function deeper(): void {
    if (++at.depth > MAX_DEPTH) {
        throw new Error('@esportsplus/data: codec max decode depth exceeded');
    }
}

// Moves past `length` bytes and returns where they start.
function take(length: number): number {
    let start = at.pos;

    if (length > at.end - start) {
        truncated();
    }

    at.pos = start + length;

    return start;
}

function readLength(buf: Uint8Array): number {
    let byte = buf[take(1)]!,
        value = byte & 127;

    for (let scale = 128; byte > 127; scale *= 128) {
        if (scale > 2 ** 28) {
            throw new Error('@esportsplus/data: codec length is too long');
        }

        byte = buf[take(1)]!;
        value += (byte & 127) * scale;
    }

    return value;
}

// An item takes at least one byte, so a count beyond what is left cannot be honest. Checked before
// anything is allocated for it.
function readCount(buf: Uint8Array): number {
    let count = readLength(buf);

    return count > at.end - at.pos ? truncated() : count;
}

// A shape hash as the signed integer `Shape.id` holds.
function idAt(buf: Uint8Array, p: number): number {
    return buf[p]! | (buf[p + 1]! << 8) | (buf[p + 2]! << 16) | (buf[p + 3]! << 24);
}

function readShape(buf: Uint8Array): Shape {
    let id = idAt(buf, take(4)),
        shape = lookup(id);

    if (!shape) {
        throw new SchemaMissError(id >>> 0);
    }

    return shape;
}

function lookup(id: number): Shape | null {
    let recent = registry!.recent;

    // Most connections carry runs of one message type.
    if (recent !== null && recent.id === id) {
        return recent;
    }

    let hash = id >>> 0,
        shape = registry!.shapes.get(hash) ?? nested(() => resolve(registry!, hash));

    if (shape) {
        registry!.recent = shape;
    }

    return shape;
}

function nested<T>(run: () => T): T {
    let cells = maxCells,
        { depth, end, pos } = at,
        outer = registry;

    try {
        return run();
    }
    finally {
        at.depth = depth;
        at.end = end;
        at.pos = pos;
        maxCells = cells;
        registry = outer;
    }
}


function readValue(buf: Uint8Array): unknown {
    let p = at.pos,
        end = at.end;

    if (p >= end) {
        truncated();
    }

    let tag = buf[p++]!;

    if (tag < STRING) {
        at.pos = p;

        return tag;
    }

    if (tag < NULL) {
        let next = p + (tag & 63);

        if (next > end) {
            truncated();
        }

        at.pos = next;

        return readStr(buf, p, tag & 63);
    }

    if (tag >= POSITIVE && tag < 0xFE) {
        let next = p + WIDTH[tag - POSITIVE]!;

        if (next > end) {
            truncated();
        }

        at.pos = next;

        return readScaled(buf, p, tag);
    }

    at.pos = p;

    return readTagged(buf, tag);
}

function readTagged(buf: Uint8Array, tag: number): unknown {
    switch (tag) {
        case NULL: return null;
        case FALSE: return false;
        case TRUE: return true;
        case NEGATIVE: return -1 - buf[take(1)]!;
        case F32: return readF32(buf, take(4));
        case F64: return readF64(buf, take(8));

        case LONG_STRING: {
            let length = readLength(buf);

            return readStr(buf, take(length), length);
        }

        case RECORD: {
            let shape = readShape(buf);

            deeper();

            let out = readRecord(buf, shape);

            at.depth--;

            return out;
        }

        case ARRAY: {
            let count = readCount(buf),
                out: unknown[] = new Array(count);

            deeper();

            for (let i = 0; i < count; i++) {
                out[i] = readValue(buf);
            }

            at.depth--;

            return out;
        }

        case RECORDS: {
            let count = readCount(buf),
                out: unknown[] = new Array(count),
                shape = readShape(buf);

            deeper();

            for (let i = 0; i < count; i++) {
                out[i] = readRecord(buf, shape);
            }

            at.depth--;

            return out;
        }

        case DATE: return new Date(readNumber(buf));
        case BIGINT: {
            let value = readNumber(buf);

            return Number.isSafeInteger(value) ? BigInt(value) : corrupt('bigint');
        }

        case BYTES: {
            let length = readLength(buf),
                start = take(length);

            return new Uint8Array(buf.subarray(start, start + length));
        }

        case TYPED_ARRAY: {
            let type = buf[take(1)]!,
                length = readLength(buf),
                start = take(length),
                ctor = TYPED_ARRAY_CTORS[type],
                size = TYPED_ARRAY_BPE[type]!;

            if (!ctor || length % size !== 0) {
                corrupt('typed array');
            }

            return new ctor!(new Uint8Array(buf.subarray(start, start + length)).buffer, 0, length / size);
        }

        case COLUMN: {
            let length = readLength(buf),
                start = take(length);

            return readColumn(buf, start, start + length, maxCells);
        }

        case TABLE: {
            let start = at.pos - 1,
                length = readLength(buf);

            return readRecords(buf, start, take(length) + length, maxCells);
        }

        case EXTENDED:
            switch (buf[take(1)]) {
                case EXTENDED_BIGINT: return readBI64.call(buf, take(8));
                case EXTENDED_MAP: return readMap(buf);
            }
    }

    return corrupt('unknown tag ' + tag);
}

function corrupt(detail: string): never {
    throw new Error('@esportsplus/data: codec invalid message (' + detail + ')');
}

function readKey(buf: Uint8Array): string {
    let key = readValue(buf);

    return typeof key === 'string' ? key : corrupt('key');
}

function readMap(buf: Uint8Array): Record<string, unknown> {
    let count = readCount(buf),
        out = Object.create(recordPrototype) as Record<string, unknown>;

    deeper();

    for (let i = 0; i < count; i++) {
        let key = readKey(buf);

        out[key] = readValue(buf);
    }

    at.depth--;

    return out;
}

function readNumber(buf: Uint8Array): number {
    let value = readValue(buf);

    return typeof value === 'number' ? value : corrupt('number');
}


function readRecord(buf: Uint8Array, shape: Shape): Record<string, unknown> {
    if (shape.decode !== null) {
        return shape.decode(buf);
    }

    let keys = shape.keys,
        n = keys.length,
        out = new shape.create();

    if (++shape.decodes === HOT) {
        let starts: number[] = [];

        for (let i = 0; i < n; i++) {
            starts.push(at.pos);
            out[keys[i]!] = readValue(buf);
        }

        shape.decode = generate(buf, shape, starts);

        return out;
    }

    // Each value takes a byte or more, which also bounds this loop by the message size.
    for (let i = 0; i < n; i++) {
        out[keys[i]!] = readValue(buf);
    }

    return out;
}

// A record inside a record. `expected` is the shape this field had last, `pos` where its tag is.
function readChild(buf: Uint8Array, pos: number, expected: Shape): unknown {
    at.pos = pos;

    if (buf[pos] !== RECORD || pos + 5 > at.end || idAt(buf, pos + 1) !== expected.id) {
        return readValue(buf);
    }

    at.pos = pos + 5;
    deeper();

    let out = readRecord(buf, expected);

    at.depth--;

    return out;
}

// Integers. k = (z >>> 1) ^ -(z & 1) undoes the zigzag, without leaving int32 up to four bytes.
const INLINE_INTEGERS: Record<number, string> = {
    [POSITIVE]: '128+b[p+1]',
    [POSITIVE + 1]: '(q=b[p+1]|b[p+2]<<8,q>>>1^-(q&1))',
    [POSITIVE + 2]: '(q=b[p+1]|b[p+2]<<8|b[p+3]<<16,q>>>1^-(q&1))',
    [POSITIVE + 3]: '(q=b[p+1]|b[p+2]<<8|b[p+3]<<16|b[p+4]<<24,q>>>1^-(q&1))',
    // Milliseconds since 1970 take six bytes.
    [POSITIVE + 4]: '(q=b[p+1]|b[p+2]<<8|b[p+3]<<16|b[p+4]<<24,t=(b[p+5]|b[p+6]<<8)*2147483648+(q>>>1),q&1?-1-t:t)',
    [NEGATIVE]: '-1-b[p+1]',
};

// The reader for field `i`, given the first byte of its value in a recent message. `p` is the
// position, `e` the end of the message, `t` that byte, `q` scratch. Only strings look at the end, for
// native calls reject a range outside the buffer. Any other read past it yields undefined or bytes
// that do not matter, because the reader checks once, after the last field, and throws.
function generateField(buf: Uint8Array, start: number, i: number): string {
    let miss = `{s.pos=p;v${i}=read(b);p=s.pos;}`,
        tag = buf[start]!,
        // Counters outgrow their width sooner or later and prices vary in it, so all are covered.
        number = `if((t=b[p])<128){v${i}=t;p++;}else if(t>207&&t<254){v${i}=scaled(b,p+1,t);p+=1+width[t-208];}else ${miss}`;

    if (tag < STRING) {
        return number;
    }

    if (tag < NULL) {
        let read = tag < STRING + SHORTEST ? 'text' : `x${i}.read`;

        return `if((t=b[p]-128)>=0&&t<64&&(q=p+1+t)<=e){v${i}=${read}(b,p+1,t);p=q;}else ${miss}`;
    }

    if (INLINE_INTEGERS[tag]) {
        return `if(b[p]===${tag}){v${i}=${INLINE_INTEGERS[tag]};p+=${tag === NEGATIVE ? 2 : 1 + WIDTH[tag - POSITIVE]!};}else ${number}`;
    }

    if (tag >= POSITIVE && tag < 0xFE) {
        return number;
    }

    switch (tag) {
        case FALSE:
        case TRUE:
            return `if((t=b[p])===${TRUE}||t===${FALSE}){v${i}=t===${TRUE};p++;}else ${miss}`;
        case F64:
            return `if(b[p]===${F64}){v${i}=f64(b,p+1);p+=9;}else ${miss}`;
        case RECORD:
            return `v${i}=child(b,p,x${i});p=s.pos;`;
    }

    return miss;
}

function generate(buf: Uint8Array, shape: Shape, starts: number[]): Shape['decode'] {
    let assign = '',
        body = '',
        extras: unknown[] = [],
        keys = shape.keys,
        locals = '',
        params = '';

    for (let i = 0, n = keys.length; i < n; i++) {
        let start = starts[i]!,
            tag = buf[start]!;

        assign += `this[${JSON.stringify(keys[i])}]=v${i};`;
        body += generateField(buf, start, i) + '\n';
        extras.push(tag === RECORD ? lookup(idAt(buf, start + 1)) : tag >= STRING + SHORTEST && tag < NULL ? new Strings() : null);
        locals += `,x${i}=x[${i}]`;
        params += (i > 0 ? ',v' : 'v') + i;
    }

    // The constructor assigns every field, which tells the engine how large a record is.
    return compile<Shape['decode']>(
        ['s', 'read', 'child', 'text', 'scaled', 'width', 'f64', 'end', 'P', 'x'],
        `let _=0${locals};function Record(${params}){${assign}}Record.prototype=P;return function decode(b){let e=s.end,p=s.pos,q=0,t=0,${params};${body}if(p>e)end();s.pos=p;return new Record(${params});}`,
        [at, readValue, readChild, readStr, readScaled, WIDTH, readF64, truncated, recordPrototype, extras]
    );
}


// Moves past one value without building it.
function skipValue(buf: Uint8Array): void {
    let tag = buf[take(1)]!;

    if (tag < STRING) {
        return;
    }

    if (tag < NULL) {
        take(tag & 63);

        return;
    }

    if (tag >= POSITIVE && tag < 0xFE) {
        take(WIDTH[tag - POSITIVE]!);

        return;
    }

    switch (tag) {
        case FALSE:
        case NULL:
        case TRUE:
            return;

        case NEGATIVE:
            take(1);
            return;

        case F32:
            take(4);
            return;

        case F64:
            take(8);
            return;

        case TYPED_ARRAY:
            take(1);
            take(readLength(buf));
            return;

        case BYTES:
        case COLUMN:
        case LONG_STRING:
        case TABLE:
            take(readLength(buf));
            return;

        case BIGINT:
        case DATE:
            skipValue(buf);
            return;

        case ARRAY:
            skipValues(buf, readCount(buf));
            return;

        case RECORD:
            skipValues(buf, readShape(buf).keys.length);
            return;

        case RECORDS: {
            let count = readCount(buf);

            skipValues(buf, count * readShape(buf).keys.length);
            return;
        }

        case EXTENDED:
            switch (buf[take(1)]) {
                case EXTENDED_BIGINT:
                    take(8);
                    return;
                case EXTENDED_MAP:
                    skipValues(buf, readCount(buf) * 2);
                    return;
            }
    }

    corrupt('unknown tag ' + tag);
}

function skipValues(buf: Uint8Array, count: number): void {
    deeper();

    for (let i = 0; i < count; i++) {
        skipValue(buf);
    }

    at.depth--;
}


function begin(source: Registry, cells: number, start: number, end: number): void {
    at.depth = 0;
    at.end = end;
    at.pos = start;
    maxCells = cells;
    registry = source;
}

// A record at the root, the usual case, without the detour through `readTagged`.
function readRoot(buf: Uint8Array, start: number): unknown {
    at.depth = 1;
    at.pos = start + 1;

    return readRecord(buf, readShape(buf));
}

// Decodes the value at `start`. With `whole` it must fill the message exactly: a message of an older
// format begins with a small tag that reads as an integer here, and the bytes left over are what
// gives it away.
function decodeValue(source: Registry, cells: number, buf: Uint8Array, start: number, end: number, whole: boolean): unknown {
    if (start >= end) {
        throw new Error('@esportsplus/data: codec empty buffer');
    }

    begin(source, cells, start, end);

    let recent = source.recent,
        value: unknown;

    // A record of the same shape as the one before: straight to its reader.
    if (recent !== null && recent.decode !== null && buf[start] === RECORD && end - start > 4 && idAt(buf, start + 1) === recent.id) {
        at.depth = 1;
        at.pos = start + 5;
        value = recent.decode(buf);
    }
    else {
        value = buf[start] === RECORD ? readRoot(buf, start) : readValue(buf);
    }

    if (whole && at.pos !== end) {
        throw new Error('@esportsplus/data: codec ' + (end - at.pos) + ' bytes follow the value; the message is corrupt');
    }

    return value;
}

// One field of an encoded record, without decoding the rest. Undefined when the message is not a
// record, the record has no such field, or its shape is unknown.
function decodeField(source: Registry, cells: number, buf: Uint8Array, field: string): unknown {
    begin(source, cells, 0, buf.length);

    if (buf[0] === RECORD) {
        at.pos = 1;

        let shape = lookup(idAt(buf, take(4))),
            index = shape ? shape.indexOf(field) : -1;

        if (index < 0) {
            return undefined;
        }

        for (let i = 0; i < index; i++) {
            skipValue(buf);
        }

        return readValue(buf);
    }

    if (buf[0] === EXTENDED && buf[1] === EXTENDED_MAP) {
        at.pos = 2;

        for (let i = readCount(buf); i > 0; i--) {
            if (readKey(buf) === field) {
                return readValue(buf);
            }

            skipValue(buf);
        }
    }

    return undefined;
}


export { decodeField, decodeValue };
