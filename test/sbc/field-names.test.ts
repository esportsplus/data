import { describe, expect, it } from 'vitest';
import { codec, createAsyncCache, createCache, resolvable } from '../../src/sbc';

import type { StoredSchema } from '../../src/sbc';


describe('field names — arbitrary non-identifier keys', () => {
    describe('round-trip, same instance', () => {
        it('hyphen/dot/space/unicode keys round-trip and computeSize agrees', () => {
            let c = codec(),
                value = { 'a.b': 1, 'c d': 's', 'prompt-stash': { enabled: true }, '日本': 2 };

            let encoded = c.encode(value);

            expect(c.decode(encoded)).toEqual(value);
            expect(c.computeSize(value)).toBe(encoded.length);
        });
    });


    describe('cross-instance (T3 browser realm)', () => {
        it('a second codec sharing a non-evicting cache decodes hyphenated keys', () => {
            let shared = createCache<number, StoredSchema>(Infinity),
                c1 = codec({ cache: shared }),
                c2 = codec({ cache: shared }),
                value = { 'prompt-stash': { enabled: true }, 'source-control-github': { enabled: false } };

            expect(c2.decode(c1.encode(value))).toEqual(value);
        });

        it('async resolvable decode fetches the missing hyphenated schema', async () => {
            let shared = createCache<number, StoredSchema>(Infinity),
                isolated = createCache<number, StoredSchema>(Infinity),
                c1 = codec({ cache: shared }),
                c2 = codec({ cache: isolated }),
                value = { installedPlugins: { 'prompt-stash': { enabled: true }, 'source-control-github': { enabled: false } } };

            let encoded = c1.encode(value),
                schemas = createAsyncCache(isolated, async (hashes: number[]) => {
                    let out = new Map<number, StoredSchema>();

                    for (let i = 0, n = hashes.length; i < n; i++) {
                        let stored = shared.get(hashes[i]!);

                        if (stored) {
                            out.set(hashes[i]!, stored);
                        }
                    }

                    return out;
                });

            let decode = resolvable(c2, schemas);

            expect(await decode(encoded)).toEqual(value);
        });
    });


    describe('nested + array-of', () => {
        it('nested hyphenated-key object cross-instance', () => {
            let shared = createCache<number, StoredSchema>(Infinity),
                c1 = codec({ cache: shared }),
                c2 = codec({ cache: shared }),
                value = { installedPlugins: { 'prompt-stash': { count: 3 }, 'source-control-github': { count: 7 } } };

            expect(c2.decode(c1.encode(value))).toEqual(value);
        });

        it('array of hyphenated-key objects cross-instance', () => {
            let shared = createCache<number, StoredSchema>(Infinity),
                c1 = codec({ cache: shared }),
                c2 = codec({ cache: shared }),
                value = [{ 'x-y': 1 }, { 'x-y': 2 }];

            expect(c2.decode(c1.encode(value))).toEqual(value);
        });

        it('deeply nested list of hyphenated/dotted keys cross-instance', () => {
            let shared = createCache<number, StoredSchema>(Infinity),
                c1 = codec({ cache: shared }),
                c2 = codec({ cache: shared }),
                value = { list: [{ 'k-1': { 'deep.key': true } }] };

            expect(c2.decode(c1.encode(value))).toEqual(value);
        });
    });


    describe('hinted encode/decode', () => {
        it('defineSchema with hyphenated names returns a hash and round-trips by hint', () => {
            let c = codec(),
                schema = c.defineSchema([
                    { name: 'prompt-stash', type: 'object' },
                    { name: 'source-control-github', type: 'object' },
                ]),
                value = { 'prompt-stash': { enabled: true }, 'source-control-github': { enabled: false } };

            expect(typeof schema).toBe('number');

            let encoded = c.encode(value, { schema });

            expect(c.decode(encoded)).toEqual(value);
        });
    });


    describe('registry serialization', () => {
        it('deserializeRegistry accepts hyphenated names and the schema decodes', () => {
            let c1 = codec(),
                c2 = codec(),
                value = { 'prompt-stash': { enabled: true }, 'source-control-github': { enabled: false } };

            let encoded = c1.encode(value);

            c2.deserializeRegistry(c1.serializeRegistry());

            expect(c2.decode(encoded)).toEqual(value);
        });
    });


    describe('field extraction', () => {
        it('extractField reads a hyphenated key', () => {
            let c = codec(),
                value = { 'prompt-stash': { enabled: true }, 'source-control-github': { enabled: false } };

            let encoded = c.encode(value);

            expect(c.extractField(encoded, 'prompt-stash')).toEqual({ enabled: true });
        });
    });




    describe('__proto__ / constructor as own keys', () => {
        it('__proto__ (with a hyphenated sibling) round-trips as an own key on the null-proto result', () => {
            let c = codec(),
                data = Object.create(null) as Record<string, unknown>;

            data['__proto__'] = 'safe';
            data['prompt-stash'] = 'test';

            let decoded = c.decode(c.encode(data)) as Record<string, unknown>;

            expect(decoded['__proto__']).toBe('safe');
            expect(decoded['prompt-stash']).toBe('test');

            let proto = Object.getPrototypeOf(decoded);

            expect(proto).not.toBe(Object.prototype);
            expect(Object.getPrototypeOf(proto)).toBe(null);
        });
    });
});
