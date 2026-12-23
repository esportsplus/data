import { describe, expect, it } from 'vitest';
import { codec } from '../../src/sbc';

import type { PersistentStore } from '../../src/sbc';

import * as pkgRoot from '../../src/index';
import * as sbcIndex from '../../src/sbc/index';


type CountingStore = PersistentStore & {
    readonly sets: number;
};

type Stored = Parameters<PersistentStore['set']>[1];


function makeCountingStore(): CountingStore {
    let map = new Map<number, Stored>(),
        sets = 0;

    return {
        get: (hash: number) => map.get(hash) ?? null,
        set(hash: number, schema: Stored) {
            sets++;
            map.set(hash, schema);
        },
        get sets() {
            return sets;
        },
    };
}

function buildRegistryBlob(): { blob: Uint8Array; hashA: number; hashB: number } {
    let c = codec(),
        hashA = c.defineSchema([{ name: 'a', type: 'string' }, { name: 'b', type: 'uint8' }]),
        hashB = c.defineSchema([{ name: 'x', type: 'string' }, { name: 'y', type: 'string' }, { name: 'z', type: 'string' }]);

    return { blob: c.serializeRegistry(), hashA, hashB };
}


describe('deserializeRegistry wire-hash verification', () => {
    it('leaves the receiving registry unchanged when the blob is corrupted', () => {
        let c = codec(),
            hashA = c.defineSchema([{ name: 'a', type: 'string' }, { name: 'b', type: 'uint8' }]),
            corrupted = c.serializeRegistry().slice();

        corrupted[2] = corrupted[2]! ^ 0xFF;

        let store = makeCountingStore(),
            c2 = codec({ store });

        expect(() => c2.deserializeRegistry(corrupted)).toThrow('@esportsplus/data: codec registry hash mismatch');
        expect(store.sets).toBe(0);

        // A single-schema blob throws at index 0 before any registration, so serializing
        // the receiver's registry back out reports zero schemas.
        let reserialized = c2.serializeRegistry();

        expect(reserialized[0]! | (reserialized[1]! << 8)).toBe(0);

        // The schema the producer held never reached the receiver.
        void hashA;
    });

    it('deduplicates: deserializing the same valid blob twice registers each schema once', () => {
        let { blob } = buildRegistryBlob(),
            store = makeCountingStore(),
            c2 = codec({ store });

        expect(() => {
            c2.deserializeRegistry(blob);
            c2.deserializeRegistry(blob);
        }).not.toThrow();

        expect(store.sets).toBe(2);
    });

    it('does not re-export computeShapeHash from the codec surface or the package root', () => {
        expect('computeShapeHash' in sbcIndex).toBe(false);
        expect('computeShapeHash' in pkgRoot).toBe(false);
    });
});
