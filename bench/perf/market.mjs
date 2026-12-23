// Downloads a sample of real market data (Binance's public, key-less data API) so the ratios can be
// checked on something other than generated rows: `node bench/perf/market.mjs`, then run bench.mjs.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';


const API = 'https://data-api.binance.vision/api/v3';

const DIR = join(resolve(dirname(fileURLToPath(import.meta.url)), '../..'), 'node_modules/.perf/market');

const PAGES = 10;


async function get(path) {
    let response = await fetch(API + path, { signal: AbortSignal.timeout(20_000) });

    if (!response.ok) {
        throw new Error(`${path}: HTTP ${response.status}`);
    }

    return response.json();
}

async function candles(symbol) {
    let end = '', out = [];

    for (let i = 0; i < PAGES; i++) {
        let page = await get(`/klines?symbol=${symbol}&interval=1m&limit=1000${end}`);

        end = `&endTime=${page[0][0] - 1}`;
        out.unshift(...page.map((k) => ({
            close: +k[4], closeTs: k[6], high: +k[2], low: +k[3], open: +k[1], quoteVolume: +k[7], takerBase: +k[9], takerQuote: +k[10], trades: k[8], ts: k[0], volume: +k[5],
        })));
    }

    return out;
}

async function trades(symbol) {
    let from = '', out = [];

    for (let i = 0; i < PAGES; i++) {
        let page = await get(`/aggTrades?symbol=${symbol}&limit=1000${from}`);

        from = `&fromId=${page[0].a - 1000}`;
        out.unshift(...page.map((t) => ({ firstId: t.f, id: t.a, lastId: t.l, maker: t.m, price: +t.p, qty: +t.q, ts: t.T })));
    }

    return out;
}


mkdirSync(DIR, { recursive: true });

let [candle, trade] = await Promise.all([candles('BTCUSDT'), trades('BTCUSDT')]);

writeFileSync(join(DIR, 'candles.json'), JSON.stringify(candle));
writeFileSync(join(DIR, 'trades.json'), JSON.stringify(trade));
console.log(`${candle.length} candles, ${trade.length} trades -> ${DIR}`);
