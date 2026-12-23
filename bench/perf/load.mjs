// Bundles two builds of the library side by side so every number in the report is an A/B on the
// same machine, same process and same data: `baseline` is the source at BASELINE_REF, `current` is
// the working tree. `browser: true` hides `Buffer` while the module initialises, which selects the
// DataView/TextDecoder bindings a real browser gets.
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';


export const BASELINE_REF = process.env.BASELINE_REF ?? '1f3bee4';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

const OUT = join(ROOT, 'node_modules/.perf');


let id = 0;


function checkoutBaseline() {
    let dir = join(OUT, 'baseline-src'),
        files = execFileSync('git', ['ls-tree', '-r', '--name-only', BASELINE_REF, 'src'], { cwd: ROOT, encoding: 'utf8' }).trim().split('\n');

    rmSync(dir, { force: true, recursive: true });

    for (let file of files) {
        let target = join(dir, file);

        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, execFileSync('git', ['show', `${BASELINE_REF}:${file}`], { cwd: ROOT }));
    }

    return join(dir, 'src/index.ts');
}


export async function load(which, { browser = false } = {}) {
    let entry = which === 'baseline' ? checkoutBaseline() : join(ROOT, 'src/index.ts'),
        outfile = join(OUT, `${which}-${process.pid}-${id++}.mjs`);

    await build({ bundle: true, entryPoints: [entry], format: 'esm', logLevel: 'error', outfile, platform: 'neutral', target: 'es2024' });

    let saved = globalThis.Buffer;

    if (browser) {
        delete globalThis.Buffer;
    }

    try {
        return await import(pathToFileURL(outfile).href);
    }
    finally {
        globalThis.Buffer = saved;
        rmSync(outfile, { force: true });
    }
}
