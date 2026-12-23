// Runs the working tree in a real, headless Chromium browser: round-trips every format, then times it.
// `node bench/perf/browser.mjs [path to chrome or edge]`
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';


const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

const OUT = join(ROOT, 'node_modules/.perf/browser');

const PAGE = `
import { codec, createCache, stream, table } from './src/index.ts';
import { candles, entities, quotes, rng, step, tick, trades, users } from './bench/perf/data.mjs';

let lines = [navigator.userAgent, 'Buffer: ' + typeof Buffer], failed = 0;

function check(name, a, b) {
    let ok = JSON.stringify(a) === JSON.stringify(b);

    failed += ok ? 0 : 1;
    lines.push((ok ? 'ok   ' : 'FAIL ') + name);
}

function time(fn) {
    let best = Infinity;

    for (let i = 0; i < 40; i++) {
        let start = performance.now();

        for (let k = 0; k < 4; k++) {
            fn();
        }

        best = Math.min(best, (performance.now() - start) / 4);
    }

    return (best * 1000).toFixed(0) + ' us';
}

try {
    for (let [name, data] of Object.entries({ candles: candles(5000), entities: entities(200), trades: trades(5000), users: users(5000) })) {
        let c = codec({ cache: createCache() }), encoded = c.encode(data);

        check(name + ' ' + encoded.length + ' B', c.decode(encoded), data);
        lines.push('     encode ' + time(() => c.encode(data)) + ', decode ' + time(() => c.decode(encoded)));

        for (let i = 0; i < 100; i++) {
            if (JSON.stringify(c.decode(c.encode(data[i]))) !== JSON.stringify(data[i])) {
                check(name + ' single record ' + i, 0, 1);
            }
        }

        let opened = table.open(table.encode(data));

        check(name + ' table.row', opened.row(data.length - 1), data[data.length - 1]);
        check(name + ' table.scan', opened.scan({ limit: 5 }), data.slice(0, 5));
    }

    for (let [name, first, advance, key] of [['game', entities(200), (w, r) => step(w, r, 0.3, 0.5), 'id'], ['quotes', quotes(500), (b, r) => tick(b, r, 0.3), 'symbol']]) {
        let bad = 0, frame = first, r = rng(3), rx = stream.decoder(), tx = stream.encoder({ key });

        for (let i = 0; i < 300; i++) {
            bad += JSON.stringify(rx.decode(tx.encode(frame))) === JSON.stringify(frame) ? 0 : 1;
            frame = advance(frame, r);
        }

        check(name + ' stream, 300 frames', bad, 0);
    }

    let c = codec({ cache: createCache() });

    check('leading U+FEFF survives', c.decode(c.encode({ text: '\\uFEFFhello \\u{1F600} ' + 'x'.repeat(80) })), { text: '\\uFEFFhello \\u{1F600} ' + 'x'.repeat(80) });
}
catch (error) {
    failed++;
    lines.push('THROWN ' + error.stack);
}

document.body.textContent = lines.join('\\n') + '\\nRESULT ' + (failed ? failed + ' failed' : 'all passed');
`;


let browser = [
        process.argv[2],
        'C:/Program Files/Google/Chrome/Application/chrome.exe',
        'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
        '/usr/bin/google-chrome',
        '/usr/bin/chromium',
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ].find((path) => path && existsSync(path));

if (!browser) {
    throw new Error('No Chromium-based browser found; pass its path as the first argument');
}

mkdirSync(OUT, { recursive: true });

let { outputFiles } = await build({ bundle: true, format: 'iife', logLevel: 'error', stdin: { contents: PAGE, resolveDir: ROOT }, target: 'es2024', write: false }),
    page = join(OUT, 'index.html');

writeFileSync(page, `<!doctype html><meta charset="utf-8"><body><script>${outputFiles[0].text.replaceAll('</script', '<\\/script')}</script>`);

let html = execFileSync(browser, ['--headless=new', '--disable-gpu', '--no-first-run', `--user-data-dir=${join(OUT, 'profile')}`, '--dump-dom', pathToFileURL(page).href], { encoding: 'utf8', maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'ignore'], timeout: 90_000 });

console.log(html.slice(html.lastIndexOf('<body>') + 6, html.lastIndexOf('</body>')));
rmSync(OUT, { force: true, maxRetries: 5, recursive: true, retryDelay: 200 });

if (!html.includes('RESULT all passed')) {
    process.exitCode = 1;
}
