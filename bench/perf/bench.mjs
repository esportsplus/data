// A/B benchmark against the source at BASELINE_REF: `node bench/perf/bench.mjs`. Takes about a
// minute, prints every number and writes bench/perf/results.json. Candidates of one row are timed in
// alternating batches, so drift in clock speed or heap state hits all of them; the figure is the
// median batch. Run it on an idle machine.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { buildSync } from 'esbuild';
import { Packr } from 'msgpackr';
import { book, candles, entities, quotes, rng, step, tick, trades, users } from './data.mjs';
import { BASELINE_REF, load } from './load.mjs';


const BATCH_MS = 6;

const BATCHES = 15;

const HERE = dirname(fileURLToPath(import.meta.url));

const MARKET = join(resolve(HERE, '../..'), 'node_modules/.perf/market');

const POSITION_2DP = { rot: 2, vx: 2, vy: 2, x: 2, y: 2 };


let baseline = await load('baseline'),
    current = await load('current'),
    only = process.argv[2],
    results = { baseline: BASELINE_REF, cpu: os.cpus()[0].model.trim(), node: process.version };


// Median time per call in microseconds for each candidate.
function compare(candidates) {
    let entries = Object.entries(candidates).map(([name, fn]) => {
            let calls = 1;

            for (;;) {
                let start = performance.now();

                for (let i = 0; i < calls; i++) {
                    fn();
                }

                let elapsed = performance.now() - start;

                if (elapsed >= BATCH_MS) {
                    return { calls: Math.max(1, Math.round(calls * BATCH_MS / elapsed)), fn, name, samples: [] };
                }

                calls *= elapsed < 1 ? 4 : 2;
            }
        });

    for (let batch = 0; batch < BATCHES; batch++) {
        for (let { calls, fn, samples } of entries) {
            let start = performance.now();

            for (let i = 0; i < calls; i++) {
                fn();
            }

            samples.push((performance.now() - start) * 1000 / calls);
        }
    }

    return Object.fromEntries(entries.map(({ name, samples }) => [name, samples.sort((a, b) => a - b)[BATCHES >> 1]]));
}

function assertEqual(a, b, label) {
    if (JSON.stringify(a) !== JSON.stringify(b)) {
        throw new Error(`${label}: decoded data differs`);
    }
}

function make(lib, options = {}) {
    return lib.codec({ cache: lib.createCache(), ...options });
}

function print(title, rows) {
    console.log('\n' + title);
    console.table(Object.fromEntries(Object.entries(rows).map(([k, row]) => [k, Object.fromEntries(Object.entries(row).map(([c, v]) => [c, typeof v === 'number' ? +v.toPrecision(4) : v && typeof v === 'object' ? Object.values(v).map((n) => n.toFixed(1)).join(' / ') : v]))])));
}

function section(name, run) {
    if (!only || only.split(',').includes(name)) {
        results[name] = run();
    }
}


// --- Single messages --------------------------------------------------------------------------------

const MESSAGES = {
    input: (r) => ({ dx: r() < 0.5 ? 1 : -1, fire: r() < 0.1, seq: 70000 + (r() * 1000 | 0), yaw: r() }),
    order: (r) => ({ id: 918273000 + (r() * 1000 | 0), price: Math.round(r() * 1e6) / 100, qty: Math.round(r() * 1e4) / 1e4, side: r() < 0.5 ? 'buy' : 'sell', symbol: 'BTC-USD', ts: 1766400000000 + (r() * 1e6 | 0) }),
    chat: (r) => ({ from: 'player_' + (r() * 100 | 0), room: 'lobby', text: 'gg well played everyone', ts: 1766400000000 + (r() * 1e6 | 0) }),
    nested: (r) => ({ id: r() * 1000 | 0, pos: { x: r() * 100, y: Math.round(r() * 1000) / 10 }, tags: ['a', 'b'], team: { id: 3, name: 'red' } }),
};

function messages(base, now) {
    let rows = {},
        r = rng(9);

    // Every codec sees a pool of varying messages, not one constant value it could specialise on.
    for (let [name, build] of Object.entries(MESSAGES)) {
        let a = make(base), b = make(now), i = 0, m = new Packr({ structures: [] }),
            pool = Array.from({ length: 1024 }, () => build(r)),
            ea = pool.map((v) => a.encode(v)), eb = pool.map((v) => b.encode(v)), em = pool.map((v) => Buffer.from(m.pack(v))),
            last = Object.keys(pool[0]).at(-1),
            mean = (list) => list.reduce((sum, e) => sum + e.length, 0) / list.length;

        for (let k = 0; k < 1024; k++) {
            assertEqual(b.decode(eb[k]), pool[k], name);
        }

        rows[name + ' encode'] = compare({ baseline: () => a.encode({ ...pool[i++ & 1023] }), current: () => b.encode({ ...pool[i++ & 1023] }), msgpackr: () => m.pack({ ...pool[i++ & 1023] }) });
        rows[name + ' decode'] = compare({ baseline: () => a.decode(ea[i++ & 1023]), current: () => b.decode(eb[i++ & 1023]), msgpackr: () => m.unpack(em[i++ & 1023]) });
        rows[name + ' extractField'] = compare({ baseline: () => a.extractField(ea[i++ & 1023], last), current: () => b.extractField(eb[i++ & 1023], last) });
        rows[name + ' encode'].bytes = { baseline: mean(ea), current: mean(eb), msgpackr: mean(em) };
    }

    {
        let a = make(base), b = make(now), i = 0,
            pool = Array.from({ length: 24 }, (_, k) => ({ ['field' + k]: k, kind: 'k' + k, ok: true, value: k * 1.5 }));

        rows['24 message types, mixed'] = compare({ baseline: () => a.encode({ ...pool[i++ % 24] }), current: () => b.encode({ ...pool[i++ % 24] }) });
    }

    {
        let n = 0;

        rows['first message of a new shape'] = compare({
            baseline: () => make(base).encode({ ['k' + n++]: 1, a: 'x', b: 1.5, c: true }),
            current: () => make(now).encode({ ['k' + n++]: 1, a: 'x', b: 1.5, c: true }),
        });
    }

    for (let row of Object.values(rows)) {
        row.speedup = row.baseline / row.current;
    }

    return rows;
}

section('messages', () => {
    let rows = messages(baseline, current);

    print('Single messages (µs per call)', rows);

    return rows;
});

if (!only || only.split(',').includes('browser')) {
    let options = { browser: true },
        rows = messages(await load('baseline', options), await load('current', options));

    print('Single messages, browser bindings (µs per call)', rows);
    results.browser = rows;
}


// --- Arrays of records ------------------------------------------------------------------------------

let workloads = { book: book(128), candles: candles(10_000), entities: entities(200), prices: trades(10_000).map((t) => t.price), trades: trades(10_000), 'trades, 16 rows': trades(16), users: users(10_000) };

if (existsSync(join(MARKET, 'trades.json'))) {
    workloads['BTCUSDT candles (real)'] = JSON.parse(readFileSync(join(MARKET, 'candles.json'), 'utf8'));
    workloads['BTCUSDT trades (real)'] = JSON.parse(readFileSync(join(MARKET, 'trades.json'), 'utf8'));
}

section('sizes', () => {
    let rows = {};

    for (let [name, data] of Object.entries(workloads)) {
        let json = Buffer.from(JSON.stringify(data)),
            row = Buffer.from(make(baseline).encode(data)),
            now = make(current).encode(data);

        rows[name] = {
            json: json.length,
            'json+brotli5': zlib.brotliCompressSync(json, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } }).length,
            'json+zstd3': zlib.zstdCompressSync(json).length,
            msgpackr: new Packr({ structures: [] }).pack(data).length,
            baseline: row.length,
            'baseline compress:true': make(baseline, { compress: true }).encode(data).length,
            'baseline+zstd3': zlib.zstdCompressSync(row).length,
            current: now.length,
            'current+zstd3': zlib.zstdCompressSync(now).length,
            ratio: row.length / now.length,
        };
    }

    print('Array of records (bytes)', rows);

    return rows;
});

section('tables', () => {
    let rows = {};

    for (let [name, data] of Object.entries(workloads)) {
        let a = make(baseline), b = make(current), m = new Packr({ structures: [] }),
            ea = a.encode(data), eb = b.encode(data), em = m.pack(data), ez = zlib.zstdCompressSync(ea);

        assertEqual(a.decode(ea), b.decode(eb), name);

        let encode = compare({ baseline: () => a.encode(data), 'baseline+zstd3': () => zlib.zstdCompressSync(a.encode(data)), current: () => b.encode(data), msgpackr: () => m.pack(data) }),
            decode = compare({ baseline: () => a.decode(ea), 'baseline+zstd3': () => a.decode(zlib.zstdDecompressSync(ez)), current: () => b.decode(eb), msgpackr: () => m.unpack(em) });

        rows[name + ' encode'] = { ...encode, speedup: encode.baseline / encode.current };
        rows[name + ' decode'] = { ...decode, speedup: decode.baseline / decode.current };
    }

    print('Array of records (µs per call)', rows);

    return rows;
});

section('queries', () => {
    let rows = {},
        add = (name, before, after) => {
            assertEqual(before(), after(), name);

            let time = compare({ baseline: before, current: after });

            rows[name] = { ...time, speedup: time.baseline / time.current };
        },
        tables = { trades: trades(100_000), users: users(100_000) },
        a = make(baseline);

    for (let [name, data] of Object.entries(tables)) {
        let encoded = a.encode(data),
            table = current.table.encode(data),
            into = new Float64Array(data.length),
            field = name === 'trades' ? 'price' : 'balance',
            key = name === 'trades' ? 'ts' : 'id',
            from = data[70_000][key],
            to = data[70_100][key];

        add(`${name}: sum one column`, () => {
            let rows = a.decode(encoded), sum = 0;

            for (let i = 0, n = rows.length; i < n; i++) {
                sum += rows[i][field];
            }

            return sum;
        }, () => {
            let sum = 0, values = current.table.open(table).numbers(field, into);

            for (let i = 0, n = values.length; i < n; i++) {
                sum += values[i];
            }

            return sum;
        });
        add(`${name}: ~100 rows by ${key} range`,
            () => a.decode(encoded).filter((row) => row[key] >= from && row[key] <= to),
            () => current.table.open(table).scan({ where: { [key]: { max: to, min: from } } }));
        add(`${name}: one row by position`, () => a.decode(encoded)[70_000], () => current.table.open(table).row(70_000));
    }

    print('Reads from a 100,000-row block (µs, including opening it)', rows);

    return rows;
});


// --- Streams ----------------------------------------------------------------------------------------

function streamed(first, advance, key, precision) {
    let changed = 0, changedBytes = 0, frames = [first], full = 0, r = rng(7), bytes = 0,
        delta = make(baseline), snapshot = make(baseline), time = { applyChanged: 0, decode: 0, decodeFull: 0, encode: 0, encodeChanged: 0, encodeFull: 0 },
        clock = (name, fn) => {
            let start = performance.now(), out = fn();

            time[name] += performance.now() - start;

            return out;
        };

    for (let i = 0; i < 600; i++) {
        frames.push(advance(frames[i], r));
    }

    // The first pass warms the JIT; only the second is reported.
    for (let pass = 0; pass < 2; pass++) {
        let previous = first, rx = current.stream.decoder(), tx = current.stream.encoder({ key, precision }), world = new Map();

        bytes = changed = changedBytes = full = 0;

        for (let name of Object.keys(time)) {
            time[name] = 0;
        }

        for (let i = 0; i <= 600; i++) {
            let frame = frames[i],
                packed = clock('encode', () => tx.encode(frame)),
                out = clock('decode', () => rx.decode(packed)),
                whole = clock('encodeFull', () => snapshot.encode(frame)),
                // What a careful user of the old codec would do: diff by identity, send whole rows.
                part = clock('encodeChanged', () => delta.encode(i ? frame.filter((row, k) => row !== previous[k]) : frame));

            clock('decodeFull', () => snapshot.decode(whole));
            clock('applyChanged', () => {
                for (let row of delta.decode(part)) {
                    world.set(row[key], row);
                }

                return [...world.values()];
            });
            previous = frame;

            if (!precision && (pass === 0 || i % 60 === 0)) {
                assertEqual(out, frame, 'stream');
            }

            if (i) {
                bytes += packed.length;
                changedBytes += part.length;
                full += whole.length;
            }
        }
    }

    for (let name of Object.keys(time)) {
        time[name] = time[name] * 1000 / 601;
    }

    return {
        'full B': full / 600, 'changed rows B': changedBytes / 600, 'stream B': bytes / 600, 'vs full': full / bytes, 'vs changed': changedBytes / bytes,
        'enc full': time.encodeFull, 'enc changed': time.encodeChanged, 'enc stream': time.encode,
        'dec full': time.decodeFull, 'dec changed': time.applyChanged, 'dec stream': time.decode,
    };
}

// What `permessage-deflate` with a shared window makes of the old codec's frames.
async function deflated(first, advance) {
    let codec = make(baseline), frame = first, r = rng(7), sizes = {};

    let frames = [first];

    for (let i = 0; i < 600; i++) {
        frames.push(frame = advance(frame, r));
    }

    for (let mode of ['full', 'changed']) {
        let deflate = zlib.createDeflateRaw(), first = 0, total = 0;

        deflate.on('data', (chunk) => { total += chunk.length; });

        for (let i = 0; i <= 600; i++) {
            deflate.write(Buffer.from(codec.encode(mode === 'full' || !i ? frames[i] : frames[i].filter((row, k) => row !== frames[i - 1][k]))));
            await new Promise((done) => deflate.flush(zlib.constants.Z_SYNC_FLUSH, done));

            // The spec drops the 4-byte sync marker from every message.
            total -= 4;
            first ||= total;
        }

        sizes[mode] = (total - first) / 600;
        deflate.close();
    }

    return sizes;
}

if (!only || only.split(',').includes('streams')) {
    let board = quotes(500), rows = {}, world = entities(200),
        cases = {
            'game, 5% move, lossless': [world, (w, r) => step(w, r, 0.05), 'id'],
            'game, 30% move, lossless': [world, (w, r) => step(w, r, 0.3), 'id'],
            'game, 30% move, 2 dp': [world, (w, r) => step(w, r, 0.3), 'id', POSITION_2DP],
            'game, 100% move, 2 dp': [world, (w, r) => step(w, r, 1), 'id', POSITION_2DP],
            'game, 30% steering, lossless': [world, (w, r) => step(w, r, 0.3, 0.5), 'id'],
            'game, 30% steering, 2 dp': [world, (w, r) => step(w, r, 0.3, 0.5), 'id', POSITION_2DP],
            'quotes, 5% tick, lossless': [board, (b, r) => tick(b, r, 0.05), 'symbol'],
            'quotes, 30% tick, lossless': [board, (b, r) => tick(b, r, 0.3), 'symbol'],
        };

    for (let [name, args] of Object.entries(cases)) {
        let { changed, full } = await deflated(args[0], args[1]);

        rows[name] = { ...streamed(...args), 'full+deflate B': full, 'changed+deflate B': changed };
    }

    print('Streams, 600 frames (average bytes and µs per frame; keyframe excluded from bytes)', rows);
    results.streams = rows;
}


// --- Bundle size ------------------------------------------------------------------------------------

section('bundle', () => {
    let rows = {},
        size = (dir, contents) => {
            let { outputFiles } = buildSync({ bundle: true, format: 'esm', minify: true, platform: 'neutral', stdin: { contents, resolveDir: dir }, target: 'es2024', write: false });

            return { gzip: zlib.gzipSync(outputFiles[0].contents, { level: 9 }).length, minified: outputFiles[0].contents.length };
        },
        root = resolve(HERE, '../..');

    rows['codec, baseline'] = size(join(root, 'node_modules/.perf/baseline-src'), "export { codec } from './src/index.ts'");
    rows['codec, current'] = size(root, "export { codec } from './src/index.ts'");
    rows['codec + table + stream'] = size(root, "export { codec, stream, table } from './src/index.ts'");
    rows['stream only'] = size(root, "export { stream } from './src/index.ts'");
    print('Bundle size (bytes)', rows);

    return rows;
});


if (!only) {
    writeFileSync(join(HERE, 'results.json'), JSON.stringify(results, null, 4) + '\n');
}
