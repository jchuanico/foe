'use strict';
// node tools/road-optimizer/test.js
const assert = require('assert');
const path = require('path');
const Opt = require(path.join(__dirname, '../../planner/optimizer.js'));

function apply(input, res) {
    const pos = new Map(res.buildings.map(b => [b.key, b]));
    return {
        areas: input.areas, streets: res.streets,
        buildings: input.buildings.map(b => Object.assign({}, b, pos.has(b.key) ? pos.get(b.key) : { x: null, y: null }))
    };
}

const tests = {
    async 'two buildings beside the town hall share one road tile row'() {
        // 7x4 map: TH 3x2 at (0,0); two 2x2 buildings. Optimum: a single road tile.
        const input = {
            areas: [{ x: 0, y: 0, width: 7, length: 4 }],
            buildings: [
                { key: 'th', type: 'main_building', width: 3, height: 2, streetReq: 0, x: 0, y: 0 },
                { key: 'a', width: 2, height: 2, streetReq: 1 },
                { key: 'b', width: 2, height: 2, streetReq: 1 }
            ],
            streets: []
        };
        const res = await Opt.optimize(input, { timeLimitMs: 300, seed: 3 });
        const chk = Opt.check(apply(input, res));
        assert.ok(chk.ok, JSON.stringify(chk));
        assert.deepStrictEqual(res.unplaced, []);
        assert.strictEqual(chk.roadTiles, 1);
    },

    async 'streetReq 2 gets a two-lane road from the town hall'() {
        const input = {
            areas: [{ x: 0, y: 0, width: 12, length: 12 }],
            buildings: [
                { key: 'th', type: 'main_building', width: 4, height: 4, streetReq: 0, x: 0, y: 0 },
                { key: 'big', width: 4, height: 4, streetReq: 2 },
                { key: 'small', width: 2, height: 2, streetReq: 1 }
            ],
            streets: []
        };
        const res = await Opt.optimize(input, { timeLimitMs: 300, seed: 1 });
        const chk = Opt.check(apply(input, res));
        assert.ok(chk.ok, JSON.stringify(chk));
        assert.ok(res.streets.some(s => s.size === 2));
        assert.strictEqual(chk.roadTiles, 4); // one 2x2 block serves both
    },

    async 'locked buildings do not move and are connected'() {
        const input = {
            areas: [{ x: 0, y: 0, width: 16, length: 16 }],
            buildings: [
                { key: 'th', type: 'main_building', width: 4, height: 4, streetReq: 0, x: 0, y: 0 },
                { key: 'gb', width: 3, height: 3, streetReq: 1, x: 10, y: 10, locked: true },
                { key: 'c', width: 3, height: 3, streetReq: 1 }
            ],
            streets: []
        };
        const res = await Opt.optimize(input, { timeLimitMs: 400, seed: 2 });
        const gb = res.buildings.find(b => b.key === 'gb');
        assert.deepStrictEqual([gb.x, gb.y], [10, 10]);
        const chk = Opt.check(apply(input, res));
        assert.ok(chk.ok, JSON.stringify(chk));
    },

    async 'never worse than a valid current layout'() {
        // current layout: one long road with buildings on one side only
        const input = {
            areas: [{ x: 0, y: 0, width: 14, length: 10 }],
            buildings: [{ key: 'th', type: 'main_building', width: 2, height: 2, streetReq: 0, x: 0, y: 0 }],
            streets: []
        };
        for (let i = 0; i < 6; i++) input.buildings.push({ key: 'h' + i, width: 2, height: 2, streetReq: 1, x: 2 + 2 * i, y: 0 });
        for (let x = 0; x < 14; x++) input.streets.push({ x, y: 2, size: 1 });
        const before = Opt.check(input);
        assert.ok(before.ok);
        const res = await Opt.optimize(input, { timeLimitMs: 500, seed: 5, start: 'current' });
        const chk = Opt.check(apply(input, res));
        assert.ok(chk.ok, JSON.stringify(chk));
        assert.ok(chk.roadTiles <= before.roadTiles, chk.roadTiles + ' > ' + before.roadTiles);
        assert.ok(chk.roadTiles < before.roadTiles);
    },

    async 'full re-layout can move the town hall and every building'() {
        // town hall jammed in a corner with a wasteful current layout
        const input = {
            areas: [{ x: 0, y: 0, width: 20, length: 20 }],
            buildings: [{ key: 'th', type: 'main_building', width: 4, height: 4, streetReq: 0, x: 0, y: 0, locked: false }],
            streets: []
        };
        for (let i = 0; i < 4; i++) input.buildings.push({ key: 'h' + i, width: 3, height: 3, streetReq: 1, x: 4 + 3 * i, y: 0 });
        for (let x = 0; x < 20; x++) input.streets.push({ x, y: 4, size: 1 });
        for (let i = 0; i < 12; i++) input.buildings.push({ key: 'n' + i, width: 3, height: 3, streetReq: 1 });
        const res = await Opt.optimize(input, { timeLimitMs: 1500, seed: 4, start: 'scratch' });
        const chk = Opt.check(apply(input, res));
        assert.ok(chk.ok, JSON.stringify(chk));
        assert.deepStrictEqual(res.unplaced, []);
        assert.strictEqual(res.stats.start, 'scratch');
        const th = res.buildings.find(b => b.key === 'th');
        assert.ok(th.x !== 0 || th.y !== 0, 'town hall stayed in the corner');
    },

    async 'leftover space goes to the far edge in one piece'() {
        // 10x2 strip, town hall on the left, two 2x2 decorations: the 4 spare tiles
        // should end up together at the right end.
        const input = {
            areas: [{ x: 0, y: 0, width: 10, length: 2 }],
            buildings: [
                { key: 'th', type: 'main_building', width: 2, height: 2, streetReq: 0, x: 0, y: 0 },
                { key: 'd1', width: 2, height: 2, streetReq: 0, x: 2, y: 0 },
                { key: 'd2', width: 2, height: 2, streetReq: 0, x: 6, y: 0 }
            ],
            streets: []
        };
        const res = await Opt.optimize(input, { timeLimitMs: 400, seed: 1 });
        assert.deepStrictEqual(res.stats.emptyAfter.pockets, 1);
        const xs = res.buildings.filter(b => b.key !== 'th').map(b => b.x).sort((a, b) => a - b);
        assert.deepStrictEqual(xs, [2, 4]);
    },

    async 'empty start rebuilds around a fixed town hall'() {
        // a valid current layout exists, but 'empty' must ignore it and keep the town hall
        const input = {
            areas: [{ x: 0, y: 0, width: 16, length: 16 }],
            buildings: [{ key: 'th', type: 'main_building', width: 4, height: 4, streetReq: 0, x: 6, y: 6 }],
            streets: []
        };
        for (let i = 0; i < 5; i++) input.buildings.push({ key: 'h' + i, width: 2, height: 2, streetReq: 1, x: 2 * i, y: 0 });
        for (let x = 0; x < 16; x++) input.streets.push({ x, y: 2, size: 1 });
        for (let y = 3; y < 6; y++) input.streets.push({ x: 7, y, size: 1 });
        input.buildings.push({ key: 'bar', width: 3, height: 3, streetReq: 0, x: 0, y: 13 });
        assert.ok(Opt.check(input).ok);
        const res = await Opt.optimize(input, { timeLimitMs: 600, seed: 2, start: 'empty' });
        assert.strictEqual(res.stats.start, 'scratch');
        const th = res.buildings.find(b => b.key === 'th');
        assert.deepStrictEqual([th.x, th.y], [6, 6]);
        const chk = Opt.check(apply(input, res));
        assert.ok(chk.ok, JSON.stringify(chk));
        assert.deepStrictEqual(res.unplaced, []);
        assert.ok(chk.roadTiles < 19, 'roads ' + chk.roadTiles);
    },

    async 'abort signal stops early'() {
        const input = {
            areas: [{ x: 0, y: 0, width: 30, length: 30 }],
            buildings: [{ key: 'th', type: 'main_building', width: 4, height: 4, streetReq: 0, x: 13, y: 13 }],
            streets: []
        };
        for (let i = 0; i < 30; i++) input.buildings.push({ key: 'b' + i, width: 3, height: 3, streetReq: 1 });
        const ac = new AbortController();
        setTimeout(() => ac.abort(), 200);
        const t = Date.now();
        const res = await Opt.optimize(input, { timeLimitMs: 20000, signal: ac.signal, seed: 1 });
        assert.ok(Date.now() - t < 2000);
        assert.ok(Opt.check(apply(input, res)).ok);
    }
};

(async () => {
    let fail = 0;
    for (const [name, fn] of Object.entries(tests)) {
        try { await fn(); console.log('ok  ', name); } catch (e) { fail++; console.log('FAIL', name, '\n   ', e.message); }
    }
    process.exit(fail ? 1 : 0);
})();
