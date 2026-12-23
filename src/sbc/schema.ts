// Contracts — the types a caller declares for a record, checked before encoding.
//
// Values describe themselves on the wire, so the types are neither sent nor needed to decode. A
// contract rejects bad data where it is produced, and pins the keys: a nullable field the value
// lacks is sent as null, so every record of the contract has the shape a peer was told about.

import { INT64_MIN, INT64_OVERFLOW } from './constants';
import { isPlain } from './values';

import type { FieldSpec } from './types';


type Contract = {
    fields: Field[];
    hash: number;
    specs: FieldSpec[];
};

type Field = Type & {
    name: string;
    nullable: boolean;
};

type ResolveRef = (hash: number) => Contract | undefined;

type Row = Record<string, unknown>;

type Type = {
    element?: Type;
    ref?: number;
    type: string;
};


const INT_RANGE: Record<string, [number, number]> = {
    int16: [-32768, 32767],
    int32: [-2147483648, 2147483647],
    int8: [-128, 127],
    uint16: [0, 65535],
    uint32: [0, 4294967295],
    uint8: [0, 255],
};

const TYPES = new Set([
    'array', 'boolean', 'bytes', 'date', 'float64', 'int16', 'int32', 'int64', 'int8',
    'mixed', 'object', 'string', 'typedarray', 'uint16', 'uint32', 'uint8',
]);


function createContract(specs: readonly FieldSpec[]): Contract {
    let fields: Field[] = [],
        sorted = specs.map((spec) => ({ ...spec })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

    for (let i = 0, n = sorted.length; i < n; i++) {
        let { name, nullable, type } = sorted[i]!;

        if (i > 0 && name === sorted[i - 1]!.name) {
            throw new Error("@esportsplus/data: codec schema declares field '" + name + "' twice");
        }

        fields.push({ ...parseType(type), name, nullable: nullable === true });
    }

    return { fields, hash: hashSpecs(sorted), specs: sorted };
}

// FNV-1a over the length-prefixed names and types.
function hashSpecs(specs: FieldSpec[]): number {
    let h = 0x811c9dc5 | 0;

    for (let i = 0, n = specs.length; i < n; i++) {
        let { name, nullable, type } = specs[i]!,
            text = name.length + ':' + name + type.length + ':' + type + (nullable ? '?' : '!');

        for (let j = 0, m = text.length; j < m; j++) {
            h = Math.imul(h ^ text.charCodeAt(j), 0x01000193);
        }
    }

    return h >>> 0;
}

function parseType(type: string): Type {
    if (type.startsWith('array<') && type.endsWith('>')) {
        let inner = type.slice(6, -1);

        if (!inner) {
            throw new Error('@esportsplus/data: codec empty array element type');
        }

        return { element: parseType(inner), type: 'array' };
    }

    if (type.startsWith('object(') && type.endsWith(')')) {
        let hashStr = type.slice(7, -1),
            hash = Number(hashStr);

        // Reject out-of-uint32 hashes instead of silently wrapping them via `>>> 0`
        // (object(4294967296) used to alias object(0)).
        if (!hashStr || !Number.isFinite(hash) || !Number.isInteger(hash) || hash < 0 || hash > 0xFFFFFFFF) {
            throw new Error('@esportsplus/data: codec invalid object hash: ' + hashStr);
        }

        return { ref: hash, type: 'object' };
    }

    if (!TYPES.has(type)) {
        throw new Error('@esportsplus/data: codec unknown field type: ' + type);
    }

    return { type };
}

function sameSpecs(a: readonly FieldSpec[], b: readonly FieldSpec[]): boolean {
    let n = a.length;

    if (b.length !== n) {
        return false;
    }

    for (let i = 0; i < n; i++) {
        let x = a[i]!,
            y = b[i]!;

        if (x.name !== y.name || x.type !== y.type || (x.nullable === true) !== (y.nullable === true)) {
            return false;
        }
    }

    return true;
}


// Returns `record`, or a completed copy when declared fields are absent from it or its children.
function conform(contract: Contract, record: Row, path: string, resolveRef: ResolveRef): Row {
    if (record === null || typeof record !== 'object') {
        throw new Error('@esportsplus/data: codec only records can be encoded with a schema, got ' + (record === null ? 'null' : typeof record));
    }

    let fields = contract.fields,
        out = record;

    for (let i = 0, n = fields.length; i < n; i++) {
        let field = fields[i]!,
            name = field.name,
            value = record[name];

        if (value === null || value === undefined) {
            if (!field.nullable) {
                fail(path + name, 'is required (non-nullable)');
            }

            if (value === undefined && !Object.hasOwn(record, name)) {
                out = assign(out, record, name, null);
            }

            continue;
        }

        let checked = check(field, value, path + name, resolveRef);

        if (checked !== value) {
            out = assign(out, record, name, checked);
        }
    }

    // With every declared field accounted for, any surplus key is an undeclared one.
    let keys = Object.keys(out);

    if (keys.length !== fields.length) {
        let declared = new Set(fields.map((field) => field.name));

        for (let i = 0, n = keys.length; i < n; i++) {
            if (!declared.has(keys[i]!)) {
                throw new Error("@esportsplus/data: codec unexpected field '" + path + keys[i] + "' not in schema");
            }
        }
    }

    return out;
}

function assign(out: Row, record: Row, name: string, value: unknown): Row {
    if (out === record) {
        out = { ...record };
    }

    // Not a plain assignment, which `__proto__` would turn into something else.
    Object.defineProperty(out, name, { configurable: true, enumerable: true, value, writable: true });

    return out;
}

function fail(name: string, problem: string): never {
    throw new Error("@esportsplus/data: codec field '" + name + "' " + problem);
}


function check(type: Type, value: unknown, name: string, resolveRef: ResolveRef): unknown {
    switch (type.type) {
        case 'array': {
            if (!Array.isArray(value)) {
                fail(name, 'expected array, got ' + typeof value);
            }

            let element = type.element,
                out = value as unknown[];

            if (!element) {
                return value;
            }

            for (let i = 0, n = (value as unknown[]).length; i < n; i++) {
                let item = (value as unknown[])[i],
                    checked = check(element, item, name + '[' + i + ']', resolveRef);

                if (checked !== item) {
                    if (out === value) {
                        out = out.slice();
                    }

                    out[i] = checked;
                }
            }

            return out;
        }

        case 'object': {
            if (value === null || typeof value !== 'object' || Array.isArray(value) || !isPlain(value)) {
                fail(name, 'expected plain object');
            }

            if (type.ref === undefined) {
                return value;
            }

            let contract = resolveRef(type.ref);

            if (!contract) {
                throw new Error('@esportsplus/data: codec unknown schema hash ' + type.ref);
            }

            return conform(contract, value as Row, name + '.', resolveRef);
        }

        case 'boolean':
        case 'string':
            if (typeof value !== type.type) {
                fail(name, 'expected ' + type.type + ', got ' + typeof value);
            }

            return value;

        case 'bytes':
            if (!(value instanceof Uint8Array)) {
                fail(name, 'expected bytes (Uint8Array)');
            }

            return value;

        case 'date':
            if (!(value instanceof Date)) {
                fail(name, 'expected date (Date)');
            }

            return value;

        case 'float64':
            if (typeof value !== 'number') {
                fail(name, 'expected float64, got ' + typeof value);
            }

            return value;

        case 'int64':
            if (typeof value !== 'bigint') {
                fail(name, 'expected bigint, got ' + typeof value);
            }

            if ((value as bigint) < INT64_MIN || (value as bigint) >= INT64_OVERFLOW) {
                fail(name, 'bigint out of int64 range');
            }

            return value;

        case 'typedarray':
            if (!ArrayBuffer.isView(value) || value instanceof DataView) {
                fail(name, 'expected typedarray');
            }

            return value;
    }

    let range = INT_RANGE[type.type];

    if (range) {
        if (!Number.isInteger(value)) {
            fail(name, 'expected ' + type.type + ', got ' + (typeof value === 'number' ? value : typeof value));
        }

        if ((value as number) < range[0] || (value as number) > range[1]) {
            fail(name, 'value ' + value + ' out of ' + type.type + ' range [' + range[0] + ', ' + range[1] + ']');
        }
    }

    // 'mixed' takes anything the encoder does.
    return value;
}


export { conform, createContract, sameSpecs };
export type { Contract };
