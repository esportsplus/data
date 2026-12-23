// Seeded generator so a failing case reproduces from its seed alone.
function random(seed: number): () => number {
    let s = seed >>> 0;

    return () => {
        s = (s + 0x6D2B79F5) | 0;

        let t = Math.imul(s ^ (s >>> 15), 1 | s);

        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;

        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}


const EDGE_NUMBERS = [0, -0, 1, -1, 255, 256, 65535, 65536, 2147483647, -2147483648, 4294967295, 2 ** 52, 2 ** 53, -(2 ** 53), 2 ** 53 + 2, 0.1, 0.1 + 0.2, 1e-7, 1e21, 1.7976931348623157e308, 5e-324, NaN, Infinity, -Infinity, 64250.57];

const EDGE_STRINGS = ['', 'a', 'é', '日本', '😀', '\uFEFFbom', '\u0000', 'x'.repeat(200), 'constructor', '__proto__'];


function pick<T>(r: () => number, from: readonly T[]): T {
    return from[Math.floor(r() * from.length)]!;
}

function scalar(r: () => number, kind: number): unknown {
    switch (kind) {
        case 0: return Math.floor(r() * 100);
        case 1: return Math.round(r() * 1e6) / 100;
        case 2: return r() * 1000;
        case 3: return r() < 0.5;
        case 4: return pick(r, ['buy', 'sell', 'hold']);
        case 5: return 'user-' + Math.floor(r() * 1e6);
        case 6: return new Date(1.7e12 + Math.floor(r() * 1e9));
        case 7: return BigInt(Math.floor(r() * 1e15)) * (r() < 0.5 ? -9000n : 9000n);
        case 8: return Uint8Array.from({ length: Math.floor(r() * 6) }, () => r() * 256);
        case 9: return pick(r, EDGE_NUMBERS);
        case 10: return pick(r, EDGE_STRINGS);
        case 11: return Float32Array.from([r(), r()]);
        default: return null;
    }
}

function value(r: () => number, depth: number, kind = Math.floor(r() * 16)): unknown {
    if (depth > 0 && kind === 13) {
        return Array.from({ length: Math.floor(r() * 5) }, () => value(r, depth - 1));
    }

    if (depth > 0 && kind >= 14) {
        return record(r, depth - 1);
    }

    return scalar(r, kind);
}

function record(r: () => number, depth: number): Record<string, unknown> {
    let out: Record<string, unknown> = {};

    for (let i = 0, n = Math.floor(r() * 5); i < n; i++) {
        out[pick(r, ['a', 'b', 'c', 'dd', 'toString', '日本', 'e-f'])] = value(r, depth);
    }

    return out;
}

// Rows with a stable column plan, plus a chance of nulls, missing keys and off-type cells.
function records(r: () => number, count: number, messy: boolean): Record<string, unknown>[] {
    let plan = Array.from({ length: 1 + Math.floor(r() * 6) }, (_, i) => ({ kind: Math.floor(r() * 16), name: 'f' + i, nulls: r() < 0.3, optional: messy && r() < 0.3, wild: messy && r() < 0.2 }));

    return Array.from({ length: count }, () => {
        let row: Record<string, unknown> = {};

        for (let column of plan) {
            if (column.optional && r() < 0.3) {
                continue;
            }

            row[column.name] = column.nulls && r() < 0.2 ? null : value(r, 2, column.wild && r() < 0.1 ? undefined : column.kind);
        }

        return row;
    });
}

// What the row codec documents as its round-trip result: sorted keys, undefined as null.
function normalize(input: unknown): unknown {
    if (input === undefined) {
        return null;
    }

    if (Array.isArray(input)) {
        return Array.from(input, normalize);
    }

    if (input !== null && typeof input === 'object') {
        let ctor = (input as { constructor?: unknown }).constructor;

        if (ctor === Object || ctor === undefined || typeof ctor !== 'function' || Object.hasOwn(input, 'constructor')) {
            let out = Object.create(null) as Record<string, unknown>;

            for (let key of Object.keys(input).sort()) {
                out[key] = normalize((input as Record<string, unknown>)[key]);
            }

            return out;
        }

        // Node's Buffer is a Uint8Array subclass; compare contents.
        if (input instanceof Uint8Array) {
            return new Uint8Array(input);
        }
    }

    return input;
}


export { EDGE_NUMBERS, EDGE_STRINGS, normalize, random, records, value };
