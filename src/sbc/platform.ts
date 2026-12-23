// Platform bindings — Buffer/DataView decided once at module load
// Node.js: direct Buffer methods; Browser: cached DataView


interface BufferInternal extends Uint8Array {
    readBigInt64LE: (off: number) => bigint;
    utf8Slice: (start: number, end: number) => string;
    utf8Write: (str: string, off: number, len: number) => number;
    writeBigInt64LE: (value: bigint, off: number) => number;
}


let isNode = typeof Buffer !== 'undefined',
    // Without ignoreBOM a string that starts with U+FEFF loses it — in browsers only, since Buffer's
    // utf8Slice keeps it.
    textDecoder = new TextDecoder('utf-8', { ignoreBOM: true }),
    textEncoder = new TextEncoder();


// Short-string ASCII fast path — 3-4x faster than utf8Slice/TextDecoder for pure ASCII ≤ 16 bytes
function readShortStrAscii(buf: Uint8Array, start: number, len: number): string | null {
    if (len > 16) {
        return null;
    }

    let bits = 0;

    for (let i = start, e = start + len; i < e; i++) {
        bits |= buf[i]!;
    }

    if (bits > 127) {
        return null;
    }

    let s = start;

    switch (len) {
        case 0: return '';
        case 1: return String.fromCharCode(buf[s]!);
        case 2: return String.fromCharCode(buf[s]!, buf[s + 1]!);
        case 3: return String.fromCharCode(buf[s]!, buf[s + 1]!, buf[s + 2]!);
        case 4: return String.fromCharCode(buf[s]!, buf[s + 1]!, buf[s + 2]!, buf[s + 3]!);
        case 5: return String.fromCharCode(buf[s]!, buf[s + 1]!, buf[s + 2]!, buf[s + 3]!, buf[s + 4]!);
        case 6: return String.fromCharCode(buf[s]!, buf[s + 1]!, buf[s + 2]!, buf[s + 3]!, buf[s + 4]!, buf[s + 5]!);
        case 7: return String.fromCharCode(buf[s]!, buf[s + 1]!, buf[s + 2]!, buf[s + 3]!, buf[s + 4]!, buf[s + 5]!, buf[s + 6]!);
        case 8: return String.fromCharCode(buf[s]!, buf[s + 1]!, buf[s + 2]!, buf[s + 3]!, buf[s + 4]!, buf[s + 5]!, buf[s + 6]!, buf[s + 7]!);
        case 9: return String.fromCharCode(buf[s]!, buf[s + 1]!, buf[s + 2]!, buf[s + 3]!, buf[s + 4]!, buf[s + 5]!, buf[s + 6]!, buf[s + 7]!, buf[s + 8]!);
        case 10: return String.fromCharCode(buf[s]!, buf[s + 1]!, buf[s + 2]!, buf[s + 3]!, buf[s + 4]!, buf[s + 5]!, buf[s + 6]!, buf[s + 7]!, buf[s + 8]!, buf[s + 9]!);
        case 11: return String.fromCharCode(buf[s]!, buf[s + 1]!, buf[s + 2]!, buf[s + 3]!, buf[s + 4]!, buf[s + 5]!, buf[s + 6]!, buf[s + 7]!, buf[s + 8]!, buf[s + 9]!, buf[s + 10]!);
        case 12: return String.fromCharCode(buf[s]!, buf[s + 1]!, buf[s + 2]!, buf[s + 3]!, buf[s + 4]!, buf[s + 5]!, buf[s + 6]!, buf[s + 7]!, buf[s + 8]!, buf[s + 9]!, buf[s + 10]!, buf[s + 11]!);
        case 13: return String.fromCharCode(buf[s]!, buf[s + 1]!, buf[s + 2]!, buf[s + 3]!, buf[s + 4]!, buf[s + 5]!, buf[s + 6]!, buf[s + 7]!, buf[s + 8]!, buf[s + 9]!, buf[s + 10]!, buf[s + 11]!, buf[s + 12]!);
        case 14: return String.fromCharCode(buf[s]!, buf[s + 1]!, buf[s + 2]!, buf[s + 3]!, buf[s + 4]!, buf[s + 5]!, buf[s + 6]!, buf[s + 7]!, buf[s + 8]!, buf[s + 9]!, buf[s + 10]!, buf[s + 11]!, buf[s + 12]!, buf[s + 13]!);
        case 15: return String.fromCharCode(buf[s]!, buf[s + 1]!, buf[s + 2]!, buf[s + 3]!, buf[s + 4]!, buf[s + 5]!, buf[s + 6]!, buf[s + 7]!, buf[s + 8]!, buf[s + 9]!, buf[s + 10]!, buf[s + 11]!, buf[s + 12]!, buf[s + 13]!, buf[s + 14]!);
        default: return String.fromCharCode(buf[s]!, buf[s + 1]!, buf[s + 2]!, buf[s + 3]!, buf[s + 4]!, buf[s + 5]!, buf[s + 6]!, buf[s + 7]!, buf[s + 8]!, buf[s + 9]!, buf[s + 10]!, buf[s + 11]!, buf[s + 12]!, buf[s + 13]!, buf[s + 14]!, buf[s + 15]!);
    }
}


// Browser dual-path implementations — named module-level so they stay directly
// importable (via `browser` below) and testable under the Node test environment,
// while the isNode ternaries pick the hot-path binding once at module load.
function browserAllocBuf(n: number): Uint8Array {
    return new Uint8Array(n);
}

// Must match TextEncoder/Buffer.byteLength byte-for-byte: a high surrogate is only a 4-byte
// pair when the NEXT code unit is a low surrogate; a lone high surrogate (end of string or
// followed by a non-low-surrogate) is the 3-byte U+FFFD replacement. The old code consumed
// the next code unit unconditionally, so `'\ud800é'` sized as 4 while TextEncoder wrote 5 —
// the length prefix disagreed with the bytes actually written.
function browserByteLen(str: string): number {
    let len = 0;

    for (let i = 0, n = str.length; i < n; i++) {
        let c = str.charCodeAt(i);

        if (c < 0x80) {
            len++;
        }
        else if (c < 0x800) {
            len += 2;
        }
        else if (c >= 0xD800 && c <= 0xDBFF) {
            let next = i + 1 < n ? str.charCodeAt(i + 1) : 0;

            if (next >= 0xDC00 && next <= 0xDFFF) {
                len += 4;
                i++;
            }
            else {
                len += 3;
            }
        }
        else {
            len += 3;
        }
    }

    return len;
}

function browserCopyBuf(src: Uint8Array, dst: Uint8Array, dstOff: number, srcStart: number, srcEnd: number): void {
    dst.set(src.subarray(srcStart, srcEnd), dstOff);
}

function browserReadStr(buf: Uint8Array, start: number, len: number): string {
    return readShortStrAscii(buf, start, len) ?? textDecoder.decode(buf.subarray(start, start + len));
}


let readStr: (buf: Uint8Array, start: number, len: number) => string = isNode
    ? (buf, start, len) => {
        let nodeBuf = buf as BufferInternal;

        return readShortStrAscii(buf, start, len) ?? (typeof nodeBuf.utf8Slice === 'function'
            ? nodeBuf.utf8Slice(start, start + len)
            : textDecoder.decode(buf.subarray(start, start + len)));
    }
    : browserReadStr;


// Bulk UTF-8 decode, without readStr's short-string path.
let decodeUtf8: (buf: Uint8Array, start: number, end: number) => string = isNode
    ? (buf, start, end) => typeof (buf as BufferInternal).utf8Slice === 'function'
        ? (buf as BufferInternal).utf8Slice(start, end)
        : (Buffer.prototype as unknown as BufferInternal).utf8Slice.call(buf, start, end)
    : (buf, start, end) => textDecoder.decode(buf.subarray(start, end));


let allocBuf: (n: number) => Uint8Array = isNode
    ? Buffer.alloc.bind(Buffer) as (n: number) => Uint8Array
    : browserAllocBuf;


let allocUnsafe: (n: number) => Uint8Array = isNode
    ? Buffer.allocUnsafe.bind(Buffer) as (n: number) => Uint8Array
    : browserAllocBuf;


let byteLen: (str: string) => number = isNode
    ? Buffer.byteLength.bind(Buffer) as (str: string) => number
    : browserByteLen;


let copyBuf: (src: Uint8Array, dst: Uint8Array, dstOff: number, srcStart: number, srcEnd: number) => void = isNode
    ? (src, dst, dstOff, srcStart, srcEnd) => (src as Buffer).copy(dst as Buffer, dstOff, srcStart, srcEnd)
    : browserCopyBuf;


// Constructed unconditionally so the browser DataView bindings stay exercisable under the Node
// test environment; getDv is browser-only on the hot path, so Node pays no per-call cost.
let dvCache = new WeakMap<ArrayBuffer, DataView>();

function getDv(buf: Uint8Array): DataView {
    let ab = buf.buffer as ArrayBuffer,
        dv = dvCache.get(ab);

    if (!dv) {
        dv = new DataView(ab);
        dvCache.set(ab, dv);
    }

    return dv;
}

function browserReadBI64(this: Uint8Array, off: number): bigint {
    return getDv(this).getBigInt64(this.byteOffset + off, true);
}

function browserWriteBI64(this: Uint8Array, value: bigint, off: number): number {
    getDv(this).setBigInt64(this.byteOffset + off, value, true);

    return off + 8;
}

function browserWriteUtf8(this: Uint8Array, str: string, off: number, _len: number): number {
    let result = textEncoder.encodeInto(str, this.subarray(off));

    return result.written!;
}


let readBI64: ((off: number) => bigint) = isNode
    ? (Buffer.prototype as unknown as BufferInternal).readBigInt64LE
    : browserReadBI64;

let writeBI64: ((value: bigint, off: number) => number) = isNode
    ? (Buffer.prototype as unknown as BufferInternal).writeBigInt64LE
    : browserWriteBI64;

let writeUtf8: ((str: string, off: number, len: number) => number) = isNode
    ? (Buffer.prototype as unknown as BufferInternal).utf8Write
    : browserWriteUtf8;


// Browser binding set — direct handle on the non-Buffer implementations for tests,
// independent of which branch isNode selected for the module-level exports above.
let browser = {
    allocBuf: browserAllocBuf,
    allocUnsafe: browserAllocBuf,
    byteLen: browserByteLen,
    copyBuf: browserCopyBuf,
    getDv,
    readBI64: browserReadBI64,
    readStr: browserReadStr,
    writeBI64: browserWriteBI64,
    writeUtf8: browserWriteUtf8,
};


let generated = 0,
    generating = true;

// Builds a function from generated source, or returns null where a Content-Security-Policy forbids
// that. Callers then keep using their plain loop, which gives the same result more slowly.
//
// The number makes every source unique. V8 lets functions of equal source share what it learned about
// their types, and two codecs with a shape in common would then slow each other down by half.
function compile<T>(params: string[], body: string, args: unknown[]): T | null {
    if (!generating) {
        return null;
    }

    try {
        // oxlint-disable-next-line typescript/no-implied-eval -- generating code is what this function is for
        return (new Function(...params, `/*${++generated}*/` + body) as (...args: unknown[]) => T)(...args);
    }
    catch (error) {
        if (!(error instanceof EvalError)) {
            throw error;
        }

        generating = false;

        return null;
    }
}


let TYPED_ARRAY_BPE = [4, 8, 1, 2, 4, 1, 1, 2, 4, 8, 8, 1];

let TYPED_ARRAY_CTORS: (new (buf: ArrayBuffer, off: number, len: number) => ArrayBufferView)[] = [
    Float32Array, Float64Array, Int8Array, Int16Array, Int32Array,
    Uint8Array, Uint8ClampedArray, Uint16Array, Uint32Array,
    BigInt64Array, BigUint64Array,
];

let TYPED_ARRAY_IDS = new Map<unknown, number>();

for (let i = 0, n = TYPED_ARRAY_CTORS.length; i < n; i++) {
    TYPED_ARRAY_IDS.set(TYPED_ARRAY_CTORS[i]!, i);
}

// Node's Buffer, so that it comes back as one. Where there is none it is read as a Uint8Array.
const BUFFER_ID = TYPED_ARRAY_CTORS.length;

TYPED_ARRAY_CTORS.push(isNode
    ? function (buf: ArrayBuffer, off: number, len: number): Buffer {
        return Buffer.from(buf, off, len);
    } as unknown as new (buf: ArrayBuffer, off: number, len: number) => ArrayBufferView
    : Uint8Array);

let isBuffer: (value: unknown) => boolean = isNode ? (value) => Buffer.isBuffer(value) : () => false;

function typedArrayId(value: ArrayBufferView): number | undefined {
    return isBuffer(value) ? BUFFER_ID : TYPED_ARRAY_IDS.get(value.constructor);
}


export {
    allocBuf,
    allocUnsafe,
    browser,
    byteLen,
    compile,
    copyBuf,
    decodeUtf8,
    isBuffer,
    readBI64,
    readStr,
    TYPED_ARRAY_BPE,
    TYPED_ARRAY_CTORS,
    typedArrayId,
    writeBI64,
    writeUtf8,
};
