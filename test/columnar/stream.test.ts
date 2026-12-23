import { describe, expect, it } from 'vitest';
import { stream } from '../../src/columnar/stream';
import { normalize, random, value } from './support';


type Entity = Record<string, unknown> & { id: number };


function pipe<T extends object>(options: Parameters<typeof stream.encoder<T>>[0]) {
    let rx = stream.decoder<T>(),
        tx = stream.encoder<T>(options);

    return (rows: T[]) => {
        let frame = tx.encode(rows),
            decoded = rx.decode(frame);

        expect(normalize(decoded)).toStrictEqual(normalize(rows));

        return { decoded, size: frame.length };
    };
}


describe('stream', () => {
    it('reproduces every frame of a changing world, in order', () => {
        for (let seed = 0; seed < 60; seed++) {
            let r = random(seed),
                messy = seed % 3 === 0,
                next = 1,
                send = pipe<Entity>({ key: 'id' }),
                spawn = (): Entity => {
                    let entity: Entity = {
                        alive: r() < 0.9,
                        at: new Date(1.7e12 + Math.floor(r() * 1e6)),
                        hp: Math.floor(r() * 100),
                        id: next++,
                        name: 'player_' + next,
                        pos: { x: r() * 4000, y: Math.fround(r() * 4000) },
                        price: Math.round(r() * 1e5) / 100,
                        state: ['idle', 'run', 'shoot'][Math.floor(r() * 3)],
                        target: r() < 0.5 ? null : Math.floor(r() * 50),
                    };

                    if (messy && r() < 0.3) {
                        entity.extra = value(r, 2);
                    }

                    return entity;
                },
                world = Array.from({ length: Math.floor(r() * 80) }, spawn);

            for (let tick = 0; tick < 40; tick++) {
                try {
                    send(world);
                }
                catch (cause) {
                    throw new Error('seed ' + seed + ' tick ' + tick, { cause });
                }

                world = world.filter(() => r() > 0.02);

                for (let entity of world) {
                    let pos = entity.pos as { x: number; y: number };

                    // Mutated in place on purpose: callers do not have to copy their state.
                    if (r() < 0.5) {
                        pos.x += 1.37;
                        pos.y += -0.21;
                    }

                    if (r() < 0.1) {
                        entity.price = Math.round(((entity.price as number) + r() - 0.5) * 100) / 100;
                        entity.state = ['idle', 'run', 'shoot'][Math.floor(r() * 3)];
                        entity.target = r() < 0.5 ? null : Math.floor(r() * 50);
                    }

                    if (messy && r() < 0.02) {
                        entity[['hp', 'extra', 'pos', 'new'][Math.floor(r() * 4)]!] = value(r, 2);

                        if (typeof entity.pos !== 'object' || entity.pos === null || !('x' in entity.pos)) {
                            entity.pos = { x: 1, y: -0 };
                        }
                    }
                }

                while (r() < 0.3) {
                    world.push(spawn());
                }

                if (r() < 0.1) {
                    world.sort(() => r() - 0.5);
                }

                if (r() < 0.02) {
                    world = [];
                }
            }
        }
    });

    it('is bit-exact for difficult numbers', () => {
        let numbers = [0, -0, NaN, Infinity, -Infinity, 5e-324, 1.7976931348623157e308, 0.1 + 0.2, 0.3, 2 ** 53, -(2 ** 53), 1e-7, 123456789.123, 64250.57, -1, 1, 1e21],
            r = random(4),
            send = pipe<{ id: number; v: number }>({ key: 'id' });

        for (let tick = 0; tick < 300; tick++) {
            let rows = Array.from({ length: 8 }, (_, id) => ({ id, v: numbers[Math.floor(r() * numbers.length)]! })),
                decoded = send(rows).decoded;

            expect(decoded.every((row, i) => Object.is(row.v, rows[i]!.v))).toBe(true);
        }
    });

    it('costs a few bytes when nothing changes, and when everything moves steadily', () => {
        let send = pipe<{ id: number; x: number }>({ key: 'id' }),
            world = Array.from({ length: 500 }, (_, id) => ({ id, x: id * 1.5 })),
            still = 0,
            steady = 0;

        for (let i = 0; i < 100; i++) {
            still = send(world).size;
        }

        expect(still).toBeLessThan(12);

        for (let i = 0; i < 100; i++) {
            for (let entity of world) {
                entity.x += 0.25;
            }

            steady = send(world).size;
        }

        expect(steady).toBeLessThan(12);
        expect(JSON.stringify(world).length).toBeGreaterThan(steady * 1000);
    });

    it('returns the same object for a row that did not change', () => {
        let rx = stream.decoder<Entity>(),
            tx = stream.encoder<Entity>({ key: 'id' }),
            world = [{ id: 1, v: 1 }, { id: 2, v: 1 }],
            before = rx.decode(tx.encode(world)),
            after = (world[1]!.v = 5, rx.decode(tx.encode(world)));

        expect(after[0]).toBe(before[0]);
        expect(after[1]).not.toBe(before[1]);
        expect(before[1]!.v).toBe(1);
    });

    it('precision rounds the named fields only', () => {
        let rx = stream.decoder<Entity>(),
            tx = stream.encoder<Entity>({ key: 'id', precision: { 'pos.x': 2 } });

        for (let i = 0; i < 20; i++) {
            let row = rx.decode(tx.encode([{ id: 1, pos: { x: Math.PI * i, y: Math.PI * i } }]))[0] as unknown as { pos: { x: number; y: number } };

            expect(row.pos.x).toBe(Math.round(Math.PI * i * 100) / 100);
            expect(row.pos.y).toBe(Math.PI * i);
        }

        expect(() => stream.encoder<Entity>({ key: 'id', precision: { x: -1 } })).toThrow('precision');
    });

    it('a keyframe lets a late receiver join without disturbing the others', () => {
        let early = stream.decoder<Entity>(),
            late = stream.decoder<Entity>(),
            tx = stream.encoder<Entity>({ key: 'id' }),
            world = Array.from({ length: 30 }, (_, id) => ({ hp: 100, id }));

        for (let i = 0; i < 10; i++) {
            world[i]!.hp -= i;
            early.decode(tx.encode(world));
        }

        expect(() => late.decode(tx.encode(world))).toThrow('needs a keyframe');

        // `early` missed the frame `late` rejected, and recovers through the same keyframe.
        let frame = tx.encode(world, { keyframe: true });

        expect(normalize(early.decode(frame))).toStrictEqual(normalize(late.decode(frame)));
        world[3]!.hp = 1;
        frame = tx.encode(world);
        expect(normalize(early.decode(frame))).toStrictEqual(normalize(world));
        expect(normalize(late.decode(frame))).toStrictEqual(normalize(world));
    });

    it('detects a lost, repeated or reordered frame', () => {
        let rx = stream.decoder<Entity>(),
            tx = stream.encoder<Entity>({ key: 'id' }),
            world = [{ hp: 1, id: 1 }],
            first = tx.encode(world);

        rx.decode(first);
        world[0]!.hp = 2;
        tx.encode(world);
        world[0]!.hp = 3;

        let third = tx.encode(world);

        expect(() => rx.decode(third)).toThrow('lost a frame');
        expect(() => rx.decode(third)).toThrow('needs a keyframe');
        expect(rx.decode(tx.encode(world, { keyframe: true }))).toHaveLength(1);
    });

    it('rejects bad rows and stays usable', () => {
        let rx = stream.decoder<Entity>(),
            tx = stream.encoder<Entity>({ key: 'id' });

        rx.decode(tx.encode([{ id: 1 }]));
        expect(() => tx.encode([{ id: 1 }, { id: 1 }])).toThrow('duplicate');
        expect(() => tx.encode([{ id: null as never }])).toThrow("need a number or string 'id'");
        expect(() => tx.encode([5 as never])).toThrow('plain objects');
        expect(() => tx.encode([{ bad: new Map(), id: 1 } as never])).toThrow('unrepresentable');
        expect(normalize(rx.decode(tx.encode([{ id: 1 }, { id: 2 }])))).toStrictEqual(normalize([{ id: 1 }, { id: 2 }]));
    });

    it('string keys, growth past the initial capacity, and shrinking back', () => {
        let send = pipe<{ k: string; n: number }>({ key: 'k' });

        for (let count of [1, 10, 65, 1000, 3, 0, 200]) {
            send(Array.from({ length: count }, (_, i) => ({ k: 'k' + i, n: i * count })));
        }
    });

    it('truncated and corrupted frames throw or decode, and recover on a keyframe', () => {
        let r = random(8),
            tx = stream.encoder<Entity>({ key: 'id' }),
            world = Array.from({ length: 40 }, (_, id) => ({ id, list: [id], name: 'n' + id, x: r() })),
            key = tx.encode(world);

        world.forEach((entity) => { entity.x += r(); });

        let delta = tx.encode(world);

        for (let i = 0; i < 1500; i++) {
            let rx = stream.decoder<Entity>({ maxRows: 1000 }),
                source = i % 2 ? key : delta,
                broken = i % 4 < 2 ? source.slice(0, Math.floor(r() * source.length)) : new Uint8Array(source);

            if (i % 4 >= 2) {
                broken[Math.floor(r() * broken.length)] = r() * 256;
            }

            rx.decode(key);

            try {
                rx.decode(broken);
            }
            catch (error) {
                expect(error).toBeInstanceOf(Error);
            }

            expect(rx.decode(key)).toHaveLength(40);
        }
    });
});
