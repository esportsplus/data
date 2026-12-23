// Codec — a compact, self-describing binary encoding for JavaScript values.
//
// Each value starts with a byte that says what it is (constants.ts), and small integers and short
// strings fit inside that byte's range. Records replace their keys with a 32-bit shape hash, arrays
// of numbers, strings and records are stored by column. Encoders and decoders for shapes in regular
// use are generated at runtime; see encode.ts and decode.ts.

import { MAX_CELLS, MAX_MESSAGE_CELLS } from '../columnar/table';
import { decodeField, decodeValue } from './decode';
import { begin, end, writeValue } from './encode';
import { allocBuf, allocUnsafe, copyBuf } from './platform';
import { deserializeRegistry, serializeRegistry } from './registry';
import { conform, createContract, sameSpecs } from './schema';
import { createRegistry, define } from './shapes';

import type { CodecOptions, Encodable, EncodeOptions, FieldSpec } from './types';
import type { Contract } from './schema';

import cache from './cache';


const INITIAL_BUFFER = 65536;

const MAX_BUFFER = 0x7fffffff;

const MAX_HINTS = 16;


const codec = (options?: CodecOptions): {
    /** Exact size of `encode(value)`. Encodes the value to find out, but allocates nothing. */
    computeSize<T>(value: T & Encodable<T>): number;
    /**
     * Decodes a buffer. `T` is an UNCHECKED assertion: it is erased at runtime and never
     * validated against the bytes, so the result has the shape actually present on the wire
     * regardless of `T`. Pass `T` only when the caller already knows the wire shape; use the
     * default `unknown` (or validate the result) when the source is untrusted.
     *
     * The value must fill the buffer. Pass `length` when only its first bytes hold the message.
     */
    decode<T = unknown>(buffer: Uint8Array, length?: number): T;
    /** Decodes the value at `offset`, ignoring what follows. Same caveat as {@link decode}. */
    decodeAt<T = unknown>(buffer: Uint8Array, offset: number): T;
    /**
     * Declares the fields of a record, to check values against with `EncodeOptions.schema` and to
     * have its shape in `serializeRegistry()` and the `store` before the first one is encoded.
     */
    defineSchema(fields: FieldSpec[]): number;
    deserializeRegistry(data: Uint8Array): void;
    encode<T>(value: T & Encodable<T>, viewOrOptions?: boolean | EncodeOptions): Uint8Array;
    extractField<T = unknown>(buffer: Uint8Array, fieldName: string): T;
    serializeRegistry(): Uint8Array
} => {
    let buffer = allocBuf(INITIAL_BUFFER),
        busy = false,
        contracts = new Map<number, Contract>(),
        hints: { contract: Contract; specs: FieldSpec[] }[] = [],
        maxCells = Math.min(options?.maxCells ?? MAX_MESSAGE_CELLS, MAX_CELLS),
        registry = createRegistry(options?.cache ?? cache, options?.store ?? null);


    function contractOf(schema: number | FieldSpec[]): Contract {
        if (typeof schema === 'number') {
            let contract = contracts.get(schema);

            if (!contract) {
                throw new Error('@esportsplus/data: codec unknown schema hash ' + schema);
            }

            return contract;
        }

        // Inline literals are a new array on every call; comparing beats parsing them again.
        for (let i = 0, n = hints.length; i < n; i++) {
            if (sameSpecs(schema, hints[i]!.specs)) {
                return hints[i]!.contract;
            }
        }

        let contract = createContract(schema);

        if (hints.length === MAX_HINTS) {
            hints.shift();
        }

        hints.push({ contract, specs: schema.map((spec) => ({ ...spec })) });

        return contract;
    }

    function defineSchema(fields: FieldSpec[]): number {
        let contract = createContract(fields),
            known = contracts.get(contract.hash);

        if (known && !sameSpecs(known.specs, contract.specs)) {
            throw new Error('@esportsplus/data: codec schema hash collision — two distinct definitions share hash ' + contract.hash);
        }

        if (!known) {
            contracts.set(contract.hash, contract);

            // Registered before the first record exists, so the registry can be shared at startup.
            define(registry, contract.fields.map((field) => field.name));
        }

        return contract.hash;
    }

    function copyOut(size: number): Uint8Array {
        let out = allocUnsafe(size);

        copyBuf(buffer, out, 0, 0, size);

        return out;
    }

    function sizeOnly(size: number): number {
        return size;
    }

    function viewOf(size: number): Uint8Array {
        return buffer.subarray(0, size);
    }

    // Encodes into `buffer` and returns what `take` makes of it.
    function write<T>(value: unknown, take: (size: number) => T): T {
        // A getter on the value called back into this codec: leave the outer message its buffer.
        let outer = busy ? buffer : null,
            state = begin(registry);

        if (outer) {
            buffer = allocBuf(INITIAL_BUFFER);
        }

        busy = true;

        try {
            for (;;) {
                let size = writeValue(buffer, 0, value);

                if (size <= buffer.length) {
                    return take(size);
                }

                if (size > MAX_BUFFER) {
                    throw new Error('@esportsplus/data: codec message exceeds 2 GB');
                }

                buffer = allocBuf(Math.min(size * 2, MAX_BUFFER));
            }
        }
        finally {
            end(state);

            if (outer) {
                buffer = outer;
            }
            else {
                busy = false;
            }
        }
    }


    return {
        computeSize: (value: unknown) => write(value, sizeOnly),

        decode<T = unknown>(data: Uint8Array, length?: number): T {
            return decodeValue(registry, maxCells, data, 0, typeof length === 'number' ? Math.min(length, data.length) : data.length, true) as T;
        },

        decodeAt<T = unknown>(data: Uint8Array, offset: number): T {
            return decodeValue(registry, maxCells, data, offset, data.length, false) as T;
        },

        defineSchema,

        deserializeRegistry: (data: Uint8Array) => deserializeRegistry(registry, data),

        encode(value: unknown, viewOrOptions?: boolean | EncodeOptions): Uint8Array {
            let view = viewOrOptions === true;

            if (typeof viewOrOptions === 'object') {
                view = viewOrOptions.view === true;

                if (viewOrOptions.schema !== undefined) {
                    value = conform(contractOf(viewOrOptions.schema), value as Record<string, unknown>, '', (hash) => contracts.get(hash));
                }
            }

            return write(value, view ? viewOf : copyOut);
        },

        extractField: <T = unknown>(data: Uint8Array, fieldName: string): T => decodeField(registry, maxCells, data, fieldName) as T,

        serializeRegistry: () => serializeRegistry(registry),
    };
};


export { codec };
export { createAsyncCache } from './async';
export { createCache } from './cache';
export { SchemaMissError } from './errors';
export { resolvable } from './resolve';
export { stream } from '../columnar/stream';
export { table } from '../columnar/table';
export type { CodecOptions, Encodable, EncodeOptions, FieldSpec, PersistentStore } from './types';
export type { AsyncCache } from './async';
export type { Cache, SchemaCache, StoredSchema } from './cache';
export type { StreamDecoder, StreamEncodeOptions, StreamEncoder, StreamOptions } from '../columnar/stream';
export type { Filter, Predicate, ScanOptions, Table, TableOptions } from '../columnar/table';
