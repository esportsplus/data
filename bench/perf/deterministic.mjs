// What a deterministic game would send: player inputs per tick, and exact state at several number
// formats. `node bench/perf/deterministic.mjs` adds its results to results.json. Sizes only.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { entities, rng, step } from './data.mjs';
import { load } from './load.mjs';


const FIELDS = ['rot', 'vx', 'vy', 'x', 'y'];

const FILE = join(dirname(fileURLToPath(import.meta.url)), 'results.json');

const FRAMES = 600;


let { codec, createCache, stream } = await load('current');


// Average bytes per frame for 200 entities of which 30% move.
function state(steer, convert, precision) {
    let bytes = 0, frame = entities(200), r = rng(7), rx = stream.decoder(),
        tx = stream.encoder({ key: 'id', precision: precision && Object.fromEntries(FIELDS.map((name) => [name, precision])) });

    for (let i = 0; i <= FRAMES; i++) {
        let sent = convert ? frame.map((row) => ({ ...row, ...Object.fromEntries(FIELDS.map((name) => [name, convert(row[name])])) })) : frame,
            packed = tx.encode(sent);

        if (JSON.stringify(rx.decode(packed)) !== JSON.stringify(sent) && !precision) {
            throw new Error('state differs');
        }

        bytes += i && packed.length;
        frame = step(frame, r, 0.3, steer);
    }

    return bytes / FRAMES;
}

// Average bytes per tick for every player's input; 30% of players change theirs on a given tick.
async function inputs(players) {
    let c = codec({ cache: createCache() }), deflate = zlib.createDeflateRaw(), out = { codec: 0, 'codec + deflate': 0, stream: 0 }, r = rng(3),
        rx = stream.decoder(), tx = stream.encoder({ key: 'id' }),
        tick = Array.from({ length: players }, (_, id) => ({ buttons: 0, id, mx: 0, my: 0, yaw: Math.floor(r() * 65536) }));

    deflate.on('data', (chunk) => { out['codec + deflate'] += chunk.length; });

    for (let i = 0; i <= FRAMES; i++) {
        let packed = tx.encode(tick), plain = c.encode(tick);

        if (JSON.stringify(rx.decode(packed)) !== JSON.stringify(tick)) {
            throw new Error('inputs differ');
        }

        deflate.write(Buffer.from(plain));
        await new Promise((done) => deflate.flush(zlib.constants.Z_SYNC_FLUSH, done));
        out['codec + deflate'] = i ? out['codec + deflate'] - 4 : 0;
        out.codec += i && plain.length;
        out.stream += i && packed.length;

        tick = tick.map((p) => r() < 0.3
            ? {
                ...p,
                buttons: r() < 0.1 ? Math.floor(r() * 16) : p.buttons,
                mx: r() < 0.1 ? Math.floor(r() * 3) - 1 : p.mx,
                my: r() < 0.1 ? Math.floor(r() * 3) - 1 : p.my,
                yaw: (p.yaw + Math.floor((r() - 0.5) * 600) + 65536) % 65536,
            }
            : p);
    }

    deflate.close();

    return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v / FRAMES]));
}


let formats = {
        'float64, exact': [],
        'float32, exact': [Math.fround],
        'fixed-point integers, 1/65536': [(v) => Math.round(v * 65536)],
        'fixed-point integers, 1/1024': [(v) => Math.round(v * 1024)],
        'rounded to 4 decimals': [null, 4],
        'rounded to 3 decimals': [null, 3],
        'rounded to 2 decimals': [null, 2],
    },
    result = { inputs: {}, state: {} };

for (let [name, args] of Object.entries(formats)) {
    result.state[name] = { steering: state(0.5, ...args), straight: state(0, ...args) };
}

for (let players of [2, 8, 64]) {
    result.inputs[players + ' players'] = await inputs(players);
}

console.table(result.state);
console.table(result.inputs);
writeFileSync(FILE, JSON.stringify({ ...JSON.parse(readFileSync(FILE, 'utf8')), deterministic: result }, null, 4) + '\n');
