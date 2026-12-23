// Deterministic workloads modelled on the two products this library ships in: browser games
// (entity snapshots at 20-60 Hz) and trading (trades, candles), plus ordinary database rows.
export function rng(seed) {
    let s = seed >>> 0;

    return () => {
        s = (s + 0x6D2B79F5) | 0;

        let t = Math.imul(s ^ (s >>> 15), 1 | s);

        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;

        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

// `rng` yields 32 random bits. Raw positions need all 53, or their low mantissa bits are zero and
// compress better than the output of a real physics step would.
function wide(r) {
    return r() + r() / 4294967296;
}

const round = (v, d) => Math.round(v * 10 ** d) / 10 ** d;

const SYMBOLS = ['BTC-USD', 'ETH-USD', 'SOL-USD', 'AAPL', 'MSFT', 'NVDA', 'EUR/USD', 'XAU/USD'];

const FIRST = ['Alice', 'Bob', 'Chloé', 'Diego', 'Emi', 'Farid', 'Grace', 'Hugo', 'Ines', 'Jonas', 'Kira', 'Liam'];

const LAST = ['Smith', 'García', 'Tanaka', 'Müller', 'Okafor', 'Rossi', 'Kim', 'Novak', 'Silva', 'Brown'];

export function trades(n, seed = 1) {
    let r = rng(seed), out = [], price = 64250.5, ts = 1766400000000;

    for (let i = 0; i < n; i++) {
        price = round(price + (r() - 0.5) * 4, 2);
        ts += Math.floor(r() * r() * 40);
        out.push({ id: 918273000 + i, price, qty: round(r() * r() * 3 + 0.0001, 4), side: r() < 0.5 ? 'buy' : 'sell', symbol: SYMBOLS[Math.floor(r() * 3)], ts });
    }

    return out;
}

export function candles(n, seed = 2) {
    let r = rng(seed), out = [], c = 187.42, ts = 1766400000000;

    for (let i = 0; i < n; i++) {
        let open = c, close = round(open + (r() - 0.5) * 0.6, 2);

        out.push({ close, high: round(Math.max(open, close) + r() * 0.2, 2), low: round(Math.min(open, close) - r() * 0.2, 2), open, ts, volume: Math.floor(r() * 90000) });
        c = close;
        ts += 60000;
    }

    return out;
}

export function users(n, seed = 3) {
    let r = rng(seed), out = [], created = 1600000000000;

    for (let i = 0; i < n; i++) {
        let f = FIRST[Math.floor(r() * FIRST.length)], l = LAST[Math.floor(r() * LAST.length)];

        created += Math.floor(r() * 3600000);
        out.push({
            active: r() < 0.8,
            balance: round(r() * 5000, 2),
            country: ['US', 'DE', 'JP', 'BR', 'FR', 'GB'][Math.floor(r() * 6)],
            createdAt: new Date(created),
            email: `${f}.${l}${Math.floor(r() * 9999)}@example.com`.toLowerCase(),
            id: 100000 + i,
            name: `${f} ${l}`,
            plan: ['free', 'pro', 'team'][Math.floor(r() * r() * 3)],
        });
    }

    return out;
}

export function entities(n, seed = 4) {
    let r = rng(seed), out = [];

    for (let i = 0; i < n; i++) {
        out.push({
            alive: true, ammo: Math.floor(r() * 90), hp: 100, id: i + 1, name: 'player_' + (i + 1), rot: wide(r) * Math.PI * 2,
            state: ['idle', 'run', 'shoot'][Math.floor(r() * 3)], vx: (wide(r) - 0.5) * 8, vy: (wide(r) - 0.5) * 8, x: wide(r) * 4000, y: wide(r) * 4000,
        });
    }

    return out;
}

// One simulation step. `activity` is the fraction of entities that move this tick; in most games
// the majority of the world is stationary on any given frame. `steer` is the velocity change per step:
// 0 is the easy case for a predictor (straight lines), anything above it is players at the controls.
export function step(world, r, activity, steer = 0) {
    return world.map((e) => {
        if (r() >= activity) {
            return e;
        }

        let vx = steer ? e.vx + (wide(r) - 0.5) * steer : e.vx,
            vy = steer ? e.vy + (wide(r) - 0.5) * steer : e.vy,
            next = { ...e, vx, vy, x: e.x + vx / 60, y: e.y + vy / 60 };

        if (r() < 0.05) {
            next.hp = Math.max(0, e.hp - Math.floor(r() * 20));
        }

        if (r() < 0.1) {
            next.rot = wide(r) * Math.PI * 2;
        }

        return next;
    });
}

// A watch-list: best bid/ask, last price and running volume per instrument.
export function quotes(n, seed = 5) {
    let r = rng(seed), out = [];

    for (let i = 0; i < n; i++) {
        let bid = round(5 + r() * r() * 900, 2);

        out.push({
            ask: round(bid + 0.01 + r() * 0.05, 2), askSize: 100 * (1 + Math.floor(r() * 40)), bid, bidSize: 100 * (1 + Math.floor(r() * 40)),
            last: bid, symbol: String.fromCharCode(65 + i % 26, 65 + Math.floor(i / 26) % 26, 65 + Math.floor(i / 7) % 26) + i, ts: 1766400000000 + i, volume: Math.floor(r() * 5e6),
        });
    }

    return out;
}

export function tick(book, r, activity) {
    return book.map((q) => {
        if (r() >= activity) {
            return q;
        }

        let next = { ...q, ts: q.ts + 50 + Math.floor(r() * 50) };

        if (r() < 0.4) {
            let move = round((r() - 0.5) * 0.1, 2);

            next.ask = round(q.ask + move, 2);
            next.bid = round(q.bid + move, 2);
        }

        if (r() < 0.5) {
            next.askSize = 100 * (1 + Math.floor(r() * 40));
        }
        else {
            next.bidSize = 100 * (1 + Math.floor(r() * 40));
        }

        if (r() < 0.3) {
            next.last = r() < 0.5 ? next.bid : next.ask;
            next.volume = q.volume + 100 * (1 + Math.floor(r() * 10));
        }

        return next;
    });
}

// One side of an order book as `[price, size]` levels.
export function book(n, seed = 6) {
    let out = [], price = 97_250.5, r = rng(seed);

    for (let i = 0; i < n; i++) {
        price += Math.ceil(r() * 5) / 10;
        out.push([Math.round(price * 10) / 10, Math.round(r() * r() * 5e4) / 1e4]);
    }

    return out;
}
