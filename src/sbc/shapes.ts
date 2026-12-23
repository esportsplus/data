// Shapes — the key list of a record, defined once and referred to by hash.
//
// Values describe themselves on the wire, so a shape is nothing but its sorted keys. A field that is
// an integer in one message, a price in the next and null in a third still has one shape, one
// encoder and one decoder.

import { MAX_SHAPES, WIRE_VERSION } from './constants';
import { createTrie, findNode } from './match';

import type { SchemaCache, StoredSchema } from './cache';
import type { ShapeTrie } from './match';
import type { PersistentStore } from './types';


type Fields = (buf: Uint8Array, pos: number, record: Record<string, unknown>) => number;

type Registry = {
    cache: SchemaCache;
    // The shape decoded last.
    recent: Shape | null;
    shapes: Map<number, Shape>;
    store: PersistentStore | null;
    trie: ShapeTrie;
};


const FNV_OFFSET = 0x811c9dc5 | 0;

const FNV_PRIME = 0x01000193;

// Slots tried when two key lists share a hash.
const PROBES = 8;


// Decoded records inherit from this instead of Object.prototype, so `__proto__` and `constructor`
// are ordinary keys and a missing key never reads an inherited function.
let recordPrototype: object = Object.freeze(Object.create(null) as object);


// A class, and one that declares every property up front, so all shapes share a hidden class.
class Shape {
    // Instances of one shape share this constructor and therefore one hidden class.
    create: new () => Record<string, unknown>;

    // Generated once a shape is used often enough to repay the compile.
    decode: ((buf: Uint8Array) => Record<string, unknown>) | null = null;

    decodes = 0;

    encode: Fields | null = null;

    encodes = 0;

    // The hash as a signed integer. Half of all hashes exceed the engine's small integers, and
    // comparing those means comparing boxed doubles.
    readonly id: number;

    private positions: Map<string, number> | null = null;


    constructor(readonly keys: string[], readonly hash: number) {
        this.create = createConstructor();
        this.id = hash | 0;
    }


    indexOf(key: string): number {
        let positions = this.positions;

        if (!positions) {
            positions = this.positions = new Map();

            for (let i = 0, n = this.keys.length; i < n; i++) {
                positions.set(this.keys[i]!, i);
            }
        }

        return positions.get(key) ?? -1;
    }
}


function createConstructor(): new () => Record<string, unknown> {
    let ctor = function (): void {} as unknown as { new (): Record<string, unknown>; prototype: unknown };

    ctor.prototype = recordPrototype;

    return ctor;
}

function createRegistry(cache: SchemaCache, store: PersistentStore | null): Registry {
    return { cache, recent: null, shapes: new Map(), store, trie: createTrie() };
}

function define(registry: Registry, keys: string[]): Shape | null {
    let hash = hashKeys(keys),
        shapes = registry.shapes;

    // Two key lists sharing a 32-bit hash is improbable but must not lose a record: the later one
    // takes the next free slot, which `isHashOf` accepts on the reading side.
    for (let i = 0; i < PROBES; i++, hash = (hash + 1) >>> 0) {
        let known = shapes.get(hash);

        if (known && !sameKeys(known.keys, keys)) {
            continue;
        }

        if (known) {
            return known;
        }

        if (shapes.size >= MAX_SHAPES) {
            return null;
        }

        let shape = new Shape(keys, hash),
            stored: StoredSchema = { hash, keys };

        shapes.set(hash, shape);
        registry.cache.set(hash, stored);
        registry.store?.set(hash, stored);

        return shape;
    }

    return null;
}

// FNV-1a. Each key is preceded by its length, so no key can imitate a boundary between two others.
function hashKeys(keys: string[]): number {
    let h = Math.imul(FNV_OFFSET ^ WIRE_VERSION, FNV_PRIME);

    for (let i = 0, n = keys.length; i < n; i++) {
        let key = keys[i]!,
            length = key.length;

        h = Math.imul(h ^ length, FNV_PRIME);

        for (let j = 0; j < length; j++) {
            h = Math.imul(h ^ key.charCodeAt(j), FNV_PRIME);
        }
    }

    return h >>> 0;
}

function isHashOf(hash: number, keys: unknown): keys is string[] {
    return Array.isArray(keys) && keys.every((key) => typeof key === 'string') && ((hash - hashKeys(keys)) >>> 0) < PROBES;
}

// The shape behind a hash read from a message, or null when neither this codec, its cache nor its
// store knows it. An entry whose keys do not produce the hash is treated as unknown.
function resolve(registry: Registry, hash: number): Shape | null {
    let shape = registry.shapes.get(hash);

    if (shape) {
        return shape;
    }

    let stored = registry.cache.get(hash);

    if (!stored && registry.store) {
        stored = registry.store.get(hash);

        if (stored) {
            registry.cache.set(hash, stored);
        }
    }

    if (!stored || !isHashOf(hash, stored.keys)) {
        return null;
    }

    registry.shapes.set(hash, shape = new Shape(stored.keys, hash));

    return shape;
}

function sameKeys(a: string[], b: string[]): boolean {
    let n = a.length;

    if (b.length !== n) {
        return false;
    }

    for (let i = 0; i < n; i++) {
        if (a[i] !== b[i]) {
            return false;
        }
    }

    return true;
}

// Null means the record must carry its keys: it has none, or this codec has met too many shapes.
function shapeOf(registry: Registry, record: Record<string, unknown>): Shape | null {
    let node = findNode(registry.trie, record);

    if (node && node.shape !== undefined) {
        return node.shape;
    }

    let keys = Object.keys(record).sort(),
        shape = keys.length > 0 ? define(registry, keys) : null;

    if (node) {
        node.shape = shape;
    }

    return shape;
}


export { createRegistry, define, isHashOf, recordPrototype, resolve, Shape, shapeOf };
export type { Registry };
