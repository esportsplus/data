// Registry exchange — the shapes a codec knows, for a peer to load up front.
//
//   [varint shapes] then per shape [u32 hash][varint keys] and each key as [varint bytes][utf8]

import { MAX_SHAPES } from './constants';
import { isHashOf, resolve } from './shapes';
import { Reader, Writer } from '../columnar/io';

import type { Registry } from './shapes';


function deserializeRegistry(registry: Registry, data: Uint8Array): void {
    let from = new Reader(data, 0, data.length, 0),
        count = from.uint();

    if (count > MAX_SHAPES) {
        throw new Error('@esportsplus/data: codec registry holds ' + count + ' shapes, more than the limit of ' + MAX_SHAPES);
    }

    for (let i = 0; i < count; i++) {
        let hash = from.u32(),
            keys: string[] = [];

        for (let j = 0, n = from.uint(); j < n; j++) {
            keys.push(from.str());
        }

        if (!isHashOf(hash, keys)) {
            throw new Error('@esportsplus/data: codec registry hash mismatch for shape ' + hash);
        }

        if (!registry.shapes.has(hash)) {
            registry.cache.set(hash, { hash, keys });
            registry.store?.set(hash, { hash, keys });
            resolve(registry, hash);
        }
    }
}

function serializeRegistry(registry: Registry): Uint8Array {
    let out = new Writer(1024),
        shapes = [...registry.shapes.values()];

    if (shapes.length > MAX_SHAPES) {
        throw new Error('@esportsplus/data: codec registry holds ' + shapes.length + ' shapes, more than the limit of ' + MAX_SHAPES);
    }

    out.uint(shapes.length);

    for (let i = 0, n = shapes.length; i < n; i++) {
        let { hash, keys } = shapes[i]!;

        out.u32(hash);
        out.uint(keys.length);

        for (let j = 0, m = keys.length; j < m; j++) {
            out.str(keys[j]!);
        }
    }

    return out.finish();
}


export { deserializeRegistry, serializeRegistry };
