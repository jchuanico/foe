'use strict';
/*
 * Bench for planner/optimizer.js on synthetic cities.
 *   node tools/road-optimizer/bench.js [seconds=10] [seed=1] [city.json]
 * A city.json is the optimizer input shape ({areas, buildings, streets}).
 * Without one, a synthetic city is generated with a "typical player" layout:
 * horizontal roads every 9 rows, buildings packed between them.
 */
const path = require('path');
const fs = require('fs');
const Opt = require(path.join(__dirname, '../../planner/optimizer.js'));

function rng(seed) {
    let a = seed;
    return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}

function syntheticCity(seed) {
    const r = rng(seed);
    // start area 16x16 at (12,12) plus random 4x4 expansions growing outward
    const areas = [{ x: 12, y: 12, width: 16, length: 16 }];
    const have = new Set();
    for (let y = 12; y < 28; y += 4) for (let x = 12; x < 28; x += 4) have.add(x + ',' + y);
    while (have.size < 150) {
        const keys = Array.from(have);
        const [kx, ky] = keys[Math.floor(r() * keys.length)].split(',').map(Number);
        const d = [[4, 0], [-4, 0], [0, 4], [0, -4]][Math.floor(r() * 4)];
        const nx = kx + d[0], ny = ky + d[1];
        if (nx < 0 || ny < 0 || nx > 60 || ny > 60 || have.has(nx + ',' + ny)) continue;
        have.add(nx + ',' + ny);
        areas.push({ x: nx, y: ny, width: 4, length: 4 });
    }
    const buildings = [{ key: 'th', type: 'main_building', width: 6, height: 5, streetReq: 0, x: 17, y: 17 }];
    const kinds = [
        // [w, h, req, weight]
        [4, 4, 2, 6], [3, 4, 2, 4], [4, 3, 1, 6], [3, 3, 1, 8], [4, 4, 1, 6], [5, 4, 1, 3],
        [2, 2, 1, 6], [2, 3, 1, 4], [5, 5, 1, 2], [6, 6, 1, 1], [3, 5, 1, 2],
        [1, 1, 0, 6], [2, 2, 0, 3], [1, 2, 0, 3]
    ];
    const totalW = kinds.reduce((s, k) => s + k[3], 0);
    const cap = have.size * 16 * Number(process.env.FILL || 0.78); // share of area for buildings
    let used = 30, n = 0;
    while (used < cap) {
        let t = r() * totalW, k = kinds[0];
        for (const kk of kinds) { t -= kk[3]; if (t <= 0) { k = kk; break; } }
        buildings.push({ key: 'b' + (n++), type: 'x', width: k[0], height: k[1], streetReq: k[2] });
        used += k[0] * k[1];
    }
    return { areas, buildings, streets: [] };
}

// "typical player" layout: a vertical spine through the town hall's right side,
// horizontal two-lane roads every 10 rows, buildings packed along them first-fit.
function typicalLayout(city) {
    const occ = new Map();
    const inArea = (x, y) => city.areas.some(a => x >= a.x && x < a.x + a.width && y >= a.y && y < a.y + a.length);
    const free = (x, y, w, h) => { for (let yy = y; yy < y + h; yy++) for (let xx = x; xx < x + w; xx++) if (!inArea(xx, yy) || occ.has(xx + ',' + yy)) return false; return true; };
    const mark = (x, y, w, h, v) => { for (let yy = y; yy < y + h; yy++) for (let xx = x; xx < x + w; xx++) occ.set(xx + ',' + yy, v); };
    const th = city.buildings[0];
    mark(th.x, th.y, th.width, th.height, 'th');
    const streets = [];
    const spineX = th.x + th.width;
    for (let y = 0; y < 66; y += 2) if (free(spineX, y, 2, 2)) { mark(spineX, y, 2, 2, 's'); streets.push({ x: spineX, y, size: 2 }); }
    for (let y = 1; y < 66; y += 10) {
        for (let x = 0; x < 66; x += 2) if (free(x, y, 2, 2)) { mark(x, y, 2, 2, 's'); streets.push({ x, y, size: 2 }); }
    }
    const touchesRoad = (x, y, w, h) => {
        for (let xx = x; xx < x + w; xx++) if (occ.get(xx + ',' + (y - 1)) === 's' || occ.get(xx + ',' + (y + h)) === 's') return true;
        for (let yy = y; yy < y + h; yy++) if (occ.get((x - 1) + ',' + yy) === 's' || occ.get((x + w) + ',' + yy) === 's') return true;
        return false;
    };
    const rest = city.buildings.slice(1).sort((a, b) => b.width * b.height - a.width * a.height);
    for (const b of rest) {
        b.x = null; b.y = null;
        outer: for (let y = 0; y < 66; y++) for (let x = 0; x < 66; x++) {
            if (free(x, y, b.width, b.height) && (!b.streetReq || touchesRoad(x, y, b.width, b.height))) { b.x = x; b.y = y; mark(x, y, b.width, b.height, b.key); break outer; }
        }
    }
    city.streets = streets;
    const chk = Opt.check(city);
    // drop buildings this naive layout left unconnected, so "before" is a valid layout
    for (const b of city.buildings) if (chk.disconnected.includes(b.key)) { b.x = null; b.y = null; }
    return city;
}

if (require.main === module) (async () => {
    const secs = Number(process.argv[2] || 10), seed = Number(process.argv[3] || 1);
    const city = process.argv[4] ? JSON.parse(fs.readFileSync(process.argv[4], 'utf8')) : typicalLayout(syntheticCity(seed));
    const pre = Opt.check(city);
    console.log('buildings', city.buildings.length, 'before: roads', pre.roadTiles, 'disconnected', pre.disconnected.length, 'not on map', pre.unplaced.length);
    for (const start of ['current', 'scratch']) {
        let last = 0;
        const res = await Opt.optimize(city, { timeLimitMs: secs * 1000, seed, start, onProgress: f => { last = f; } });
        const after = Opt.check({ areas: city.areas, streets: res.streets,
            buildings: city.buildings.map(b => { const p = res.buildings.find(q => q.key === b.key); return Object.assign({}, b, p ? { x: p.x, y: p.y } : { x: null, y: null }); }) });
        console.log(start.padEnd(8), JSON.stringify(res.stats), 'check ok', after.ok, 'roads', after.roadTiles, 'unplaced', res.unplaced.length, 'progress', last);
        if (process.env.RENDER) console.log(render(city, res));
    }
})();

// ASCII map of a result: '#' locked, '.' free, '=' road, 'H' two-lane, letters buildings (A req2, b req1, d no road), T town hall
function render(city, res) {
    const inArea = (x, y) => city.areas.some(a => x >= a.x && x < a.x + a.width && y >= a.y && y < a.y + a.length);
    const g = []; for (let y = 0; y < 66; y++) { g.push([]); for (let x = 0; x < 66; x++) g[y].push(inArea(x, y) ? '.' : ' '); }
    for (const s of res.streets) for (let yy = s.y; yy < s.y + s.size; yy++) for (let xx = s.x; xx < s.x + s.size; xx++) g[yy][xx] = s.size === 2 ? 'H' : '=';
    const byKey = new Map(city.buildings.map(b => [b.key, b]));
    for (const p of res.buildings) { const b = byKey.get(p.key); const c = b.type === 'main_building' ? 'T' : b.streetReq === 2 ? 'A' : b.streetReq === 1 ? 'b' : 'd';
        for (let yy = p.y; yy < p.y + b.height; yy++) for (let xx = p.x; xx < p.x + b.width; xx++) g[yy][xx] = (yy === p.y && xx === p.x) ? c.toUpperCase() === c ? c : c : (c === 'T' ? 't' : c === 'A' ? 'a' : c === 'b' ? 'c' : 'e'); }
    return g.map(r => r.join('')).join('\n');
}
module.exports = { render, syntheticCity, typicalLayout };
