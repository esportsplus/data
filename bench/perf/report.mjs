// Writes PERFORMANCE_REPORT.html from results.json: `node bench/perf/report.mjs`. The numbers come
// from the last full bench.mjs run; the prose is maintained here.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';


const HERE = dirname(fileURLToPath(import.meta.url));


let r = JSON.parse(readFileSync(join(HERE, 'results.json'), 'utf8')),
    int = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });


let B = (v) => int.format(v) + ' B',
    KB = (v) => v < 10_000 ? B(v) : (v / 1000).toFixed(v < 100_000 ? 1 : 0) + ' KB',
    X = (v) => `<b class="${v >= 100 ? 'hit' : v < 0.97 ? 'worse' : ''}">${v >= 20 ? v.toFixed(0) : v.toFixed(v < 2 ? 2 : 1)}x</b>`,
    ns = (us) => us >= 1 ? T(us) : (us * 1000).toFixed(0) + ' ns',
    T = (us) => us >= 1000 ? (us / 1000).toFixed(us < 10_000 ? 2 : 1) + ' ms' : us.toFixed(us < 10 ? 1 : 0) + ' µs';

function table(head, rows) {
    return `<div class="scroll"><table><thead><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${
        rows.map((row) => `<tr>${row.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}

let b = r.bundle, m = r.messages, q = r.queries, s = r.streams, t = r.tables, z = r.sizes;

// Three designs measured side by side: v0.15.1, the first attempt's `compress: 'max'` mode, and the
// format that replaced both. The middle one no longer exists in the source, so these are recorded here.
const DESIGNS = {
    chat: { bytes: [56.9, 52.9, 51.9], decode: [103, 158, 107], encode: [458, 201, 194] },
    flags: { bytes: [14, 8, 10], decode: [26, 54, 30], encode: [343, 199, 172] },
    input: { bytes: [26, 20, 20.5], decode: [27, 60, 37], encode: [268, 221, 153] },
    nested: { bytes: [67, 53.7, 40.2], decode: [117, 206, 148], encode: [610, 443, 364] },
    order: { bytes: [49.5, 37.6, 36.4], decode: [71, 139, 80], encode: [626, 271, 225] }
};

let gain = (row) => row.baseline / row.current,
    lossless = Object.values(s).filter((_, i) => Object.keys(s)[i].endsWith('lossless')),
    deflated = lossless.map((v) => Math.min(v['full+deflate B'], v['changed+deflate B']) / v['stream B']),
    names = Object.keys(DESIGNS),
    ops = (kind) => Object.entries(m).filter(([k]) => k.endsWith(' ' + kind)).map(([, v]) => v),
    range = (list, digits = 1) => Math.min(...list).toFixed(digits) + 'x to ' + Math.max(...list).toFixed(digits) + 'x';


writeFileSync(join(HERE, '../../PERFORMANCE_REPORT.html'), `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>@esportsplus/data performance report</title>
<style>
:root { color-scheme: light dark; --bg: #fff; --fg: #1c2126; --soft: #5b6670; --line: #dde2e7; --card: #f5f7f9; --hit: #0a7a45; --worse: #b3400f; --link: #0b5cad; }
@media (prefers-color-scheme: dark) { :root { --bg: #14171a; --fg: #e4e8eb; --soft: #9aa5ae; --line: #2c3238; --card: #1c2024; --hit: #4cc98a; --worse: #f0905f; --link: #7db8f5; } }
body { background: var(--bg); color: var(--fg); font: 16px/1.6 system-ui, sans-serif; margin: 0 auto; max-width: 1020px; padding: 40px 20px 80px; }
h1 { font-size: 1.9rem; line-height: 1.2; margin: 0 0 4px; } h2 { border-top: 1px solid var(--line); font-size: 1.35rem; margin: 48px 0 12px; padding-top: 24px; } h3 { font-size: 1.05rem; margin: 28px 0 8px; }
p, li { max-width: 74ch; } .soft { color: var(--soft); } a { color: var(--link); }
.scroll { overflow-x: auto; margin: 14px 0; } table { border-collapse: collapse; font-size: .92rem; font-variant-numeric: tabular-nums; width: 100%; }
th, td { border-bottom: 1px solid var(--line); padding: 7px 10px; text-align: right; white-space: nowrap; } th { color: var(--soft); font-weight: 600; } th:first-child, td:first-child { text-align: left; }
.text td, .text th { text-align: left; white-space: normal; vertical-align: top; }
b.hit { color: var(--hit); } b.worse { color: var(--worse); }
code { background: var(--card); border-radius: 4px; font-size: .88em; padding: 1px 5px; } pre { background: var(--card); border-radius: 8px; overflow-x: auto; padding: 14px 16px; } pre code { background: none; padding: 0; }
.box { background: var(--card); border-radius: 8px; padding: 6px 20px; }
</style>
</head>
<body>
<h1>Performance report</h1>
<p class="soft">@esportsplus/data, working tree against v0.15.1 (<code>${r.baseline}</code>). ${r.cpu}, Node ${r.node}.</p>

<div class="box">
<p><b>The encoder and decoder are now fully replaced. There is one format, no <code>compress</code> option, and no support for data written by 0.15 or earlier.</b></p>
<ul>
<li><b>Reading stored data: ${gain(q['trades: sum one column']).toFixed(0)}x to ${gain(q['trades: one row by position']).toFixed(0)}x faster</b> for one column, a range or a row out of a 100,000-row block. Opt-in, through <code>table</code>.</li>
<li><b>Live state over a WebSocket: ${range(Object.values(s).map((v) => v['vs full']), 0)} fewer bytes</b> than sending the full state each time. Opt-in, through <code>stream</code>. Against standard WebSocket compression, exact streams send ${range(deflated)} fewer.</li>
<li><b>Lists of records: ${range(['book', 'candles', 'trades', 'users'].map((k) => z[k].ratio))} smaller</b> for generated order books, candles, trades and users. Real BTCUSDT data: ${z['BTCUSDT trades (real)'].ratio.toFixed(1)}x for trades, ${z['BTCUSDT candles (real)'].ratio.toFixed(1)}x for candles. Now automatic.</li>
<li><b>One small message: encodes ${range(ops('encode').map(gain))} faster and is ${range(ops('encode').map((v) => v.bytes.baseline / v.bytes.current))} smaller, but decodes up to ${((Math.max(...ops('decode').map((v) => v.current / v.baseline)) - 1) * 100).toFixed(0)}% slower.</b> That is at most ${Math.ceil(Math.max(...ops('decode').map((v) => v.current - v.baseline)) * 1000)} ns per message. 100x is not possible here: a message takes well under a microsecond to begin with.</li>
</ul>
</div>

<h2>Was a full replacement worth it?</h2>
<p>Yes. The first version of this work kept the old format readable and added <code>compress: 'max'</code> beside it. Switching to <code>max</code> as it stood would have been the wrong move: it was smaller, but took 1.5 to 2.2 times as long to decode single messages. So I replaced both with a third design.</p>
${table(['Average per message', 'Bytes: 0.15', 'max', 'now', 'Encode: 0.15', 'max', 'now', 'Decode: 0.15', 'max', 'now'], names.map((k) => [k, ...DESIGNS[k].bytes.map((v) => v.toFixed(1)), ...DESIGNS[k].encode.map((v) => v + ' ns'), ...DESIGNS[k].decode.map((v) => v + ' ns')]))}
<p>What dropping compatibility made possible:</p>
<ul>
<li><b>Values describe themselves.</b> The first byte gives the type and often the value too, so small integers take 1 byte, short strings 1 byte plus text, and prices such as 4711.25 take 4 bytes instead of 8.</li>
<li><b>A record's schema is only its list of keys.</b> Before, <code>{ price: 100 }</code> and <code>{ price: 100.5 }</code> were two schemas, each with its own generated code. Now they share one.</li>
<li><b>Generated code starts after 24 uses.</b> The first message of a new shape takes ${ns(m['first message of a new shape'].current)} instead of ${ns(m['first message of a new shape'].baseline)}.</li>
<li><b>It works where generated code is forbidden.</b> Pages with a strict Content Security Policy fall back to plain code.</li>
<li><b>Less code.</b> The codec source went from about 5,700 lines to 2,900, plus the shared column code. The bundle grows by ${KB(b['codec, current'].gzip - b['codec, baseline'].gzip)} gzipped; the first version of this work added 11.6 KB.</li>
</ul>

<h2>What to use for what</h2>
<div class="text">${table(['Use', 'API'], [
    ['Messages: inputs, orders, chat, lists of records', '<code>codec()</code>'],
    ['Database blocks you read in parts: trades, candles, logs', '<code>table.encode(rows)</code>, <code>table.open(bytes)</code>'],
    ['State sent repeatedly: entities, quote boards', '<code>stream.encoder({ key })</code>, <code>stream.decoder()</code>'],
])}</div>
<p><code>codec()</code> and <code>table</code> are not competing formats. For a list of 16 or more records that is smaller as columns, <code>codec()</code> switches to the table layout by itself and writes the same bytes. <code>table</code> adds the ability to read parts of them. <code>stream</code> has to be chosen by hand, because both ends must remember the previous frame.</p>

<h2>Database: tables</h2>
<h3>Reads from a block of 100,000 rows</h3>
${table(['', '0.15: decode, then search', 'Now', 'Faster'], Object.entries(q).map(([k, v]) => [k, T(v.baseline), T(v.current), X(v.speedup)]))}
<p>Times include opening the block. The old codec had to decode a whole array to read any of it. If you store every row under its own key today, single-row reads gain nothing from this; scans and column reads do. Range filters are this fast because the data is sorted by the filtered field; on unsorted fields every block has to be checked.</p>

<h3>Size of lists</h3>
${table(['', 'JSON', 'msgpackr', '0.15', '0.15 + zstd', 'Now', 'vs 0.15', 'vs 0.15 + zstd'], Object.entries(z).map(([k, v]) => [k, KB(v.json), KB(v.msgpackr), KB(v.baseline), KB(v['baseline+zstd3']), KB(v.current), X(v.ratio), X(v['baseline+zstd3'] / v.current)]))}
<p>10,000 items each, except 200 entities, a 128-level order book and the 16-row list. The BTCUSDT rows are real data from Binance's public API; the rest is generated. Generated candles compress better than real ones, so expect about 3x for candles with full volume precision.</p>

<h3>Time to encode and decode the same lists</h3>
${table(['', '0.15', '0.15 + zstd', 'msgpackr', 'Now', 'vs 0.15'], Object.entries(t).map(([k, v]) => [k, T(v.baseline), T(v['baseline+zstd3']), T(v.msgpackr), T(v.current), X(v.speedup)]))}

<h2 id="streams">WebSockets: streams</h2>
<p>Average bytes per frame over 600 frames, with 200 game entities or 500 quoted instruments. “dp” is decimal places kept, the only lossy setting; all other rows are exact.</p>
${table(['', 'Full state', 'Changed rows only', 'Full + deflate', 'Changed + deflate', 'Stream', 'vs full', 'vs best alternative'], Object.entries(s).map(([k, v]) => {
    let best = Math.min(v['changed rows B'], v['full+deflate B'], v['changed+deflate B']);

    return [k, B(v['full B']), B(v['changed rows B']), B(v['full+deflate B']), B(v['changed+deflate B']), B(v['stream B']), X(v['vs full']), X(best / v['stream B'])];
}))}
<ul>
<li>All columns except “Stream” use the 0.15 codec. “Deflate” is standard WebSocket compression (<code>permessage-deflate</code>) with a shared window, the strongest alternative.</li>
<li>In the “dp” rows the alternatives send unrounded numbers, so part of that gain comes from rounding.</li>
<li>“Move” means straight lines at constant speed, the easy case for prediction. “Steering” changes velocity randomly every frame. Real games fall between the two.</li>
<li>These workloads are simulated. Measure with your own recorded sessions before you plan capacity.</li>
</ul>
<h3>Time per frame</h3>
${table(['', 'Encode: full', 'Encode: changed', 'Encode: stream', 'Decode: full', 'Decode: changed', 'Decode: stream'], Object.entries(s).map(([k, v]) => [k, T(v['enc full']), T(v['enc changed']), T(v['enc stream']), T(v['dec full']), T(v['dec changed']), T(v['dec stream'])]))}
<p>Streams trade CPU for bandwidth. The slowest case here takes ${T(Math.max(...Object.values(s).map((v) => v['enc stream'])))} to encode, about 1% of a 60 Hz frame. A server that encodes separately for every client should budget for that; clients that see the same state can share one encoder.</p>

<h2>Deterministic games</h2>
<p>If every peer runs the same simulation, send inputs each tick, not state. This is exact and far smaller. Average bytes per tick for all players together, 30% of them changing their input:</p>
${table(['', 'codec', 'codec + deflate', 'stream'], Object.entries(r.deterministic.inputs).map(([k, v]) => [k, v.codec.toFixed(1) + ' B', v['codec + deflate'].toFixed(1) + ' B', v.stream.toFixed(1) + ' B']))}
<p>State is still needed for joins, resyncs and replays. It must be exact, so leave <code>precision</code> unset: rounded values, at any number of decimals, would make peers drift apart. What makes exact state small is the number format of the simulation itself. Bytes per frame, 200 entities, 30% moving:</p>
${table(['Positions, velocity and rotation as', 'Steering', 'Straight lines', 'Exact'], Object.entries(r.deterministic.state).map(([k, v]) => [k, B(v.steering), B(v.straight), k.startsWith('rounded') ? 'no' : 'yes']))}
<p>Fixed-point integers are ${(r.deterministic.state['float64, exact'].steering / r.deterministic.state['fixed-point integers, 1/65536'].steering).toFixed(1)}x to ${(r.deterministic.state['float64, exact'].steering / r.deterministic.state['fixed-point integers, 1/1024'].steering).toFixed(1)}x smaller than floats when steering, and also avoid differences between browsers in functions such as <code>Math.sin</code>. These inputs are simulated too.</p>

<h2>Single messages</h2>
${table(['', '0.15', 'Now', 'msgpackr', 'vs 0.15', 'vs 0.15, browser code path'], Object.entries(m).map(([k, v]) => [k, ns(v.baseline), ns(v.current), v.msgpackr ? ns(v.msgpackr) : '', X(gain(v)), X(gain(r.browser[k]))]))}
${table(['Average size', '0.15', 'Now', 'msgpackr'], Object.entries(m).filter(([, v]) => v.bytes).map(([k, v]) => [k.replace(' encode', ''), v.bytes.baseline.toFixed(1) + ' B', v.bytes.current.toFixed(1) + ' B', v.bytes.msgpackr.toFixed(1) + ' B']))}
<p>msgpackr is smaller on most of these because it names a record type with 1 to 2 bytes that only mean something within its own session. This codec uses a 4-byte hash, so any receiver or stored row can be matched to its keys later.</p>

<h2>Costs and slower cases</h2>
<ul>
<li><b>Data written by 0.15 or earlier cannot be read.</b> The new project has none.</li>
<li><b>Short lists cost more time.</b> A 16-row list takes ${T(t['trades, 16 rows encode'].current)} to encode instead of ${T(t['trades, 16 rows encode'].baseline)}, and ${T(t['trades, 16 rows decode'].current)} to decode instead of ${T(t['trades, 16 rows decode'].baseline)}, in exchange for ${z['trades, 16 rows'].ratio.toFixed(1)}x fewer bytes. Decoding catches up at roughly 64 to 128 rows.</li>
<li><b>Plain number arrays encode slower.</b> 10,000 prices take ${T(t['prices encode'].current)} instead of ${T(t['prices encode'].baseline)}. They are ${z.prices.ratio.toFixed(1)}x smaller and decode ${gain(t['prices decode']).toFixed(1)}x faster.</li>
<li><b><code>extractField</code> is slower in Node</b>, by up to ${Math.ceil(Math.max(...ops('extractField').map((v) => v.current - v.baseline)) * 1000)} ns, because fields no longer sit at fixed positions.</li>
<li><b>Lists of random numbers gain little.</b> 200 entities shrink only ${z.entities.ratio.toFixed(1)}x. Use a stream for that data.</li>
<li><b>Streams need every frame, in order.</b> A missing frame raises an error, and the client then needs a keyframe. Do not use them over an unreliable channel. They also decode slower than plain messages in most cases above.</li>
<li><b>Bundle size.</b> The codec grows from ${KB(b['codec, baseline'].gzip)} to ${KB(b['codec, current'].gzip)} gzipped. With tables and streams it is ${KB(b['codec + table + stream'].gzip)}.</li>
</ul>

<h2>API changes</h2>
<div class="text">${table(['Changed', 'What to do'], [
    ['<code>codec({ compress })</code> is gone', 'Remove the option; the codec chooses the layout'],
    ['<code>encode(value, { schema })</code> now only checks the value', 'Keep it where you want validation, drop it where you used it for speed. It no longer changes the bytes'],
    ['<code>decode(bytes, { schema })</code> is gone', 'Drop the second argument; one that is still passed is ignored'],
    ['A stored schema is <code>{ hash, keys }</code> instead of <code>{ hash, fields }</code>', 'Clear any <code>PersistentStore</code> and saved registry; they are rebuilt as you encode'],
    ['The build plugin no longer rewrites <code>encode</code> and <code>decode</code> calls', 'Nothing. Its hints had become pure overhead. Validators are unaffected'],
    ['The <code>DecodeOptions</code> and <code>SchemaRegistry</code> types are gone, and <code>Schema</code> now means the validator type', 'Update type imports if you used them'],
])}</div>
<p>Two old limits are also gone: more than 16 nullable fields per record, and empty strings as keys.</p>

<h2>What I found in the existing code</h2>
<ul>
<li><b>Compiler hints made encoding slower.</b> The build plugin added a schema to each call to save work, but the codec processed that schema again every time. A hinted call took about twice as long as an unhinted one.</li>
<li><b>Browsers lost a character.</b> A string starting with U+FEFF came back without it, because of a <code>TextDecoder</code> default. Fixed.</li>
<li><b><code>compress: true</code> made most data larger.</b> ${KB(z.trades.baseline)} of trades became ${KB(z.trades['baseline compress:true'])}.</li>
<li><b>More than 16 message types was slow.</b> Encoding a mix of 24 shapes took ${ns(m['24 message types, mixed'].baseline)} per message; it now takes ${ns(m['24 message types, mixed'].current)}.</li>
</ul>

<h2>What changed in the repository</h2>
<div class="text">${table(['Where', 'What'], [
    ['<code>src/sbc/</code>', 'Rewritten. <code>encode.ts</code>, <code>decode.ts</code>, <code>numbers.ts</code>, <code>shapes.ts</code>, <code>values.ts</code> and <code>match.ts</code> replace <code>codegen.ts</code>, <code>tagged.ts</code>, <code>extract.ts</code> and <code>size.ts</code>'],
    ['<code>src/columnar/</code> (new)', 'Tables: bit-packed decimals and deltas, dictionaries, FSST text compression, min/max per 1,024 rows. Streams: prediction plus an adaptive range coder'],
    ['<code>src/compiler/sbc/</code>', 'Deleted, with its use in the Vite and tsc plugins'],
    ['<code>README.md</code>', 'Codec chapters rewritten for the new format, including a byte-level table'],
    ['<code>test/</code>', 'New suites for the format, tables and streams. Tests of the old byte layout removed'],
    ['<code>bench/perf/</code> (new)', 'The benchmark, fuzz and browser checks behind this report'],
])}</div>
<p>There are no new dependencies. The number and text encodings follow published work: ALP (SIGMOD 2024) for decimals and FSST (VLDB 2020) for text.</p>

<h3>Please review: removed tests</h3>
<p>The suite went from 2,109 tests in v0.15.1 to 1,962, even with the new ones. I removed tests that checked the old bytes, the generated old code or the compiler hints, because none of those exist any more. Seven test files are gone entirely, and single cases are gone from others; <code>git diff HEAD -- test</code> shows all of them. Tests of behaviour, such as round trips, limits and error handling, were kept. Those caught three mistakes in the rewrite, now fixed.</p>

<h2>Verification</h2>
<ul>
<li>Full test suite: 1,962 of 1,962 pass. The production build passes, and the type check is clean for all codec code and its tests. It still reports errors in validator tests and older benchmarks that I did not touch.</li>
<li>Random round trips: 28,802 values, plus 86,403 damaged copies that must fail cleanly, split across Node, the browser code path, and Node with generated code forbidden. No failures.</li>
<li>Every format and both streams round-trip in real Chrome 159. The README examples and its byte table were checked against the code.</li>
<li>Not tested: Firefox and Safari, mobile devices, a live WebSocket, or your real game and database data.</li>
</ul>

<h2>Reproduce</h2>
<pre><code>node bench/perf/market.mjs    # optional: download real market data
node bench/perf/bench.mjs     # about a minute, writes results.json
node bench/perf/deterministic.mjs  # inputs and exact state, adds to results.json
node bench/perf/report.mjs    # rebuilds this file from results.json
node bench/perf/fuzz.mjs      # random round trips and damaged input
node bench/perf/browser.mjs   # round trips in Chrome or Edge
pnpm test</code></pre>
<p class="soft">Figures are median times with the candidates alternating in one process. They vary by roughly 10 to 20% between runs. <code>PERFORMANCE_ANALYSIS.html</code> in the same folder is not part of this work: I did not write it, and its numbers are estimates rather than measurements.</p>
</body>
</html>
`);
