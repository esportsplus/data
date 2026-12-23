// Random round trips through the codec: `node bench/perf/fuzz.mjs [seconds]`. Each value is encoded,
// decoded, sized, read from an offset and field by field, then decoded again after its bytes were
// corrupted or cut short. `BROWSER=1` uses the browser bindings; run node with
// `--disallow-code-generation-from-strings` to cover pages whose CSP forbids generated code.
import { mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { build } from 'esbuild';
import { load } from './load.mjs';


const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');


let support = join(ROOT, `node_modules/.perf/support-${process.pid}.mjs`);

mkdirSync(dirname(support), { recursive: true });
await build({ bundle: true, entryPoints: [join(ROOT, 'test/columnar/support.ts')], external: ['vitest'], format: 'esm', logLevel: 'error', outfile: support, platform: 'node' });

let { normalize, random, records, value } = await import(pathToFileURL(support).href);

rmSync(support);


let lib = await load('current', { browser: !!process.env.BROWSER }),
    codecs = [0, 1].map(() => lib.codec({ cache: lib.createCache() })),
    end = Date.now() + 1000 * (Number(process.argv[2]) || 20),
    result = { values: 0, corrupted: 0, failures: 0 };

function generate(seed, r) {
    switch (seed % 7) {
        case 0: return { items: records(r, Math.floor(r() * 60), seed % 2 === 0), tail: value(r, 2) };
        case 1: return records(r, Math.floor(r() * 60), true);
        case 2: return Array.from({ length: Math.floor(r() * 80) }, () => value(r, 2));
        case 3: return records(r, Math.floor(r() * 1500), r() < 0.3);
        case 4: return Array.from({ length: 20 + Math.floor(r() * 40) }, () => ({ map: Object.fromEntries(Array.from({ length: 3 }, () => ['k' + Math.floor(r() * 999), value(r, 1)])), tuple: [r(), 1, 'x'] }));
        default: return value(r, 4);
    }
}

for (let seed = 1; Date.now() < end && result.failures < 10; seed++) {
    let codec = codecs[seed & 1], r = random(seed),
        fail = (why) => {
            result.failures++;
            console.log(`seed ${seed}: ${why}`);
        },
        input = generate(seed, r),
        same = (a, b) => isDeepStrictEqual(normalize(a), normalize(b));

    try {
        let bytes = codec.encode(input), out = codec.decode(bytes);

        result.values++;
        if (!(same(out, input))) {
            fail('decoded value differs');
        }

        if (!(codec.computeSize(input) === bytes.length)) {
            fail('computeSize differs');
        }

        if (!(same(codec.decodeAt(new Uint8Array([9, ...bytes.subarray(0, 100_000)].concat(bytes.length > 100_000 ? [...bytes.subarray(100_000)] : [])), 1), out))) {
            fail('decodeAt differs');
        }


        if (input && typeof input === 'object' && Object.getPrototypeOf(input) === Object.prototype) {
            for (let key of Object.keys(input)) {
                if (!(same(codec.extractField(bytes, key), input[key]))) {
                    fail(`extractField(${key}) differs`);
                }

            }
        }

        for (let i = 0; i < 3 && bytes.length; i++) {
            let broken = bytes.slice(0, i < 2 ? bytes.length : Math.floor(r() * bytes.length));

            if (i < 2) {
                broken[Math.floor(r() * broken.length)] = r() * 256;
            }

            result.corrupted++;

            try {
                codec.decode(broken);
            }
            catch (error) {
                // Damage may go unnoticed or be reported, but never surface as an engine error.
                if (!(String(error.message).includes('@esportsplus/data'))) {
                    fail(error.stack);
                }

            }
        }
    }
    catch (error) {
        fail(error.stack);
    }
}

console.log(result);

if (result.failures) {
    process.exitCode = 1;
}
