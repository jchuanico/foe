'use strict';

/*
 * FoeRoadOptimizer: lays out a Forge of Empires city with as few road tiles as it can,
 * keeping every building that needs a road connected to the town hall.
 *
 * Pure data: no DOM and no PlannerApp access, so it runs on a page, in a Worker
 * (importScripts) and in Node (require).
 *
 *   FoeRoadOptimizer.optimize(input, options) -> Promise<result>
 *
 *   input = {
 *     areas:     [{x, y, width, length}],                       unlocked areas (planner mapData)
 *     buildings: [{key, metaId, type, width, height, streetReq: 0|1|2, x, y, locked}],
 *                type 'main_building' is the town hall; it stays put unless sent with locked: false.
 *                x/y null or undefined means "not on the map yet": the optimizer tries to place it.
 *     streets:   [{x, y, size: 1|2}]                            current roads, size 2 = two-lane 2x2
 *   }
 *   options = { timeLimitMs = 10000, onProgress(fraction), signal: AbortSignal, seed,
 *               start: 'best' | 'current' | 'scratch' }
 *             start 'scratch' is a full re-layout: every unlocked building is placed afresh,
 *             and the town hall too when it is sent with locked: false (it then tries its
 *             current spot and spots near the middle of the map). The current layout is
 *             only kept if every fresh layout leaves more buildings off the map.
 *             start 'empty' rebuilds from an empty map around the town hall (and any locked
 *             buildings) and never keeps the current layout, even if it fits more.
 *             packEmpty (default true): fill the city from the town hall outward and push
 *             leftover empty tiles into one region at the outskirts. Cost adds
 *             emptyWeight (1) x sum of (1 - distance from town hall) over empty tiles and
 *             pocketWeight (4) per empty region beyond the first.
 *   result  = { buildings: [{key, x, y}], unplaced: [key], disconnected: [key], streets: [{x, y, size}],
 *               (disconnected: on the map but no road reaches them, e.g. a locked building walled in)
 *               stats: { roadTilesBefore, roadTilesAfter, unplacedBefore, iterations, start } }
 *
 * Connectivity rule (same as planner/connectivity.js):
 *   - roads are reachable by 4-neighbour BFS from road tiles touching the town hall's edge;
 *   - streetReq 1 needs an edge-adjacent reachable road of any size;
 *   - streetReq 2 needs an edge-adjacent two-lane road reachable from the town hall
 *     through two-lane roads only.
 *   A building touching only the town hall (no road) is NOT connected.
 *
 * Method: build a start layout (the player's current one, and a few greedy layouts
 * from scratch), then improve the best with ruin-and-recreate simulated annealing:
 * clear a random window, re-insert the removed buildings greedily (direct placement
 * along existing roads, otherwise the shortest road extension that makes room), prune
 * every road tile nobody needs, and accept by the annealing rule.
 * Cost = road tiles + 1000 x area of buildings left unplaced or unconnected
 *        + empty-space terms (see packEmpty).
 * Buildings are never rotated (FoE has no rotation).
 */
(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root) root.FoeRoadOptimizer = api;
})(typeof self !== 'undefined' ? self : (typeof window !== 'undefined' ? window : null), function () {

    const LOCKED = -1, FREE = 0, ROAD1 = 1, ROAD2 = 2, BUILD = 3, TOWNHALL = 4;
    const UNMET_PENALTY = 1000;
    const MAX_EXTENSION_UNITS = 80;

    function mulberry32(a) {
        return function () {
            a |= 0; a = a + 0x6D2B79F5 | 0;
            let t = Math.imul(a ^ a >>> 15, 1 | a);
            t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
            return ((t ^ t >>> 14) >>> 0) / 4294967296;
        };
    }

    function num(v) {
        return (v === undefined || v === null || Number.isNaN(Number(v))) ? null : Number(v);
    }

    // ---------------------------------------------------------------- problem

    function buildProblem(input) {
        const areas = (input.areas || []).map(a => ({
            x: num(a.x) ?? 0, y: num(a.y) ?? 0,
            w: num(a.width) ?? 0, h: num(a.length ?? a.height) ?? 0
        })).filter(a => a.w > 0 && a.h > 0);
        if (!areas.length) throw new Error('No unlocked areas in input');

        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const a of areas) {
            minX = Math.min(minX, a.x); minY = Math.min(minY, a.y);
            maxX = Math.max(maxX, a.x + a.w); maxY = Math.max(maxY, a.y + a.h);
        }
        const W = maxX - minX, H = maxY - minY;
        const base = new Int8Array(W * H).fill(LOCKED);
        for (const a of areas) {
            for (let y = a.y; y < a.y + a.h; y++) {
                for (let x = a.x; x < a.x + a.w; x++) base[(y - minY) * W + (x - minX)] = FREE;
            }
        }

        const buildings = (input.buildings || []).map((b, i) => {
            const isTH = b.type === 'main_building';
            const x = num(b.x), y = num(b.y);
            return {
                i,
                key: b.key,
                w: Math.max(1, num(b.width) ?? 1),
                h: Math.max(1, num(b.height ?? b.length) ?? 1),
                req: Math.max(0, Math.min(2, num(b.streetReq) ?? 0)),
                locked: isTH ? b.locked !== false : !!b.locked,
                isTH,
                x0: x === null ? null : x - minX,
                y0: y === null ? null : y - minY
            };
        });
        for (const b of buildings) b.area = b.w * b.h;

        const th = buildings.find(b => b.isTH);
        if (!th) throw new Error('Input has no town hall (type main_building)');
        if (th.x0 === null || th.y0 === null) throw new Error('Town hall has no position');
        th.req = 0;

        const streets = (input.streets || []).map(s => ({
            x: num(s.x) - minX, y: num(s.y) - minY, size: num(s.size) === 2 ? 2 : 1
        })).filter(s => !Number.isNaN(s.x) && !Number.isNaN(s.y));

        return { W, H, ox: minX, oy: minY, base, buildings, th, streets, emptyWeight: 0, pocketWeight: 0 };
    }

    // ---------------------------------------------------------------- state

    class State {
        constructor(P, src) {
            this.P = P;
            const n = P.W * P.H, nb = P.buildings.length;
            if (src) {
                this.grid = src.grid.slice();
                this.owner = src.owner.slice();
                this.block = src.block.slice();
                this.px = src.px.slice();
                this.py = src.py.slice();
                this.placed = src.placed.slice();
            } else {
                this.grid = P.base.slice();
                this.owner = new Int32Array(n).fill(-1);
                this.block = new Int32Array(n).fill(-1);
                this.px = new Int32Array(nb);
                this.py = new Int32Array(nb);
                this.placed = new Uint8Array(nb);
            }
        }
        clone() { return new State(this.P, this); }
    }

    function inBounds(P, x, y) { return x >= 0 && y >= 0 && x < P.W && y < P.H; }

    function rectIsFree(S, x, y, w, h) {
        const P = S.P;
        if (x < 0 || y < 0 || x + w > P.W || y + h > P.H) return false;
        for (let yy = y; yy < y + h; yy++) {
            const row = yy * P.W;
            for (let xx = x; xx < x + w; xx++) if (S.grid[row + xx] !== FREE) return false;
        }
        return true;
    }

    function placeBuilding(S, b, x, y) {
        const P = S.P, v = b.isTH ? TOWNHALL : BUILD;
        for (let yy = y; yy < y + b.h; yy++) {
            for (let xx = x; xx < x + b.w; xx++) {
                const i = yy * P.W + xx;
                S.grid[i] = v; S.owner[i] = b.i;
            }
        }
        S.px[b.i] = x; S.py[b.i] = y; S.placed[b.i] = 1;
    }

    function removeBuilding(S, b) {
        const P = S.P, x = S.px[b.i], y = S.py[b.i];
        for (let yy = y; yy < y + b.h; yy++) {
            for (let xx = x; xx < x + b.w; xx++) {
                const i = yy * P.W + xx;
                S.grid[i] = FREE; S.owner[i] = -1;
            }
        }
        S.placed[b.i] = 0;
    }

    function addRoad1(S, i) { S.grid[i] = ROAD1; }

    function addRoad2(S, x, y) {
        const P = S.P, a = y * P.W + x;
        for (let yy = y; yy < y + 2; yy++) {
            for (let xx = x; xx < x + 2; xx++) {
                const i = yy * P.W + xx;
                S.grid[i] = ROAD2; S.block[i] = a;
            }
        }
    }

    function removeRoadAt(S, i) {
        if (S.grid[i] === ROAD1) { S.grid[i] = FREE; return; }
        if (S.grid[i] !== ROAD2) return;
        const P = S.P, a = S.block[i], ax = a % P.W, ay = (a - ax) / P.W;
        for (let yy = ay; yy < ay + 2; yy++) {
            for (let xx = ax; xx < ax + 2; xx++) {
                const j = yy * P.W + xx;
                S.grid[j] = FREE; S.block[j] = -1;
            }
        }
    }

    // ---------------------------------------------------------------- prefix sums of non-free tiles

    function prefix(S) {
        const P = S.P, W1 = P.W + 1;
        const ps = new Int32Array(W1 * (P.H + 1));
        for (let y = 0; y < P.H; y++) {
            let run = 0;
            for (let x = 0; x < P.W; x++) {
                run += S.grid[y * P.W + x] !== FREE ? 1 : 0;
                ps[(y + 1) * W1 + x + 1] = ps[y * W1 + x + 1] + run;
            }
        }
        return ps;
    }

    function psFree(P, ps, x, y, w, h) {
        if (x < 0 || y < 0 || x + w > P.W || y + h > P.H) return false;
        const W1 = P.W + 1;
        return ps[(y + h) * W1 + x + w] - ps[y * W1 + x + w] - ps[(y + h) * W1 + x] + ps[y * W1 + x] === 0;
    }

    // ---------------------------------------------------------------- reachability

    const DX = [1, -1, 0, 0], DY = [0, 0, 1, -1];

    function reach(S) {
        const P = S.P, n = P.W * P.H, g = S.grid;
        const r1 = new Uint8Array(n), r2 = new Uint8Array(n);
        const q1 = new Int32Array(n), q2 = new Int32Array(n);
        let h1 = 0, t1 = 0, h2 = 0, t2 = 0;
        const th = P.th, tx = S.px[th.i], ty = S.py[th.i];
        // seeds: road tiles edge-adjacent to the town hall
        const seed = (x, y) => {
            if (!inBounds(P, x, y)) return;
            const i = y * P.W + x;
            if (g[i] === ROAD1 || g[i] === ROAD2) {
                if (!r1[i]) { r1[i] = 1; q1[t1++] = i; }
                if (g[i] === ROAD2 && !r2[i]) { r2[i] = 1; q2[t2++] = i; }
            }
        };
        for (let x = tx; x < tx + th.w; x++) { seed(x, ty - 1); seed(x, ty + th.h); }
        for (let y = ty; y < ty + th.h; y++) { seed(tx - 1, y); seed(tx + th.w, y); }
        while (h1 < t1) {
            const i = q1[h1++], x = i % P.W, y = (i - x) / P.W;
            for (let d = 0; d < 4; d++) {
                const nx = x + DX[d], ny = y + DY[d];
                if (!inBounds(P, nx, ny)) continue;
                const j = ny * P.W + nx;
                if (!r1[j] && (g[j] === ROAD1 || g[j] === ROAD2)) { r1[j] = 1; q1[t1++] = j; }
            }
        }
        while (h2 < t2) {
            const i = q2[h2++], x = i % P.W, y = (i - x) / P.W;
            for (let d = 0; d < 4; d++) {
                const nx = x + DX[d], ny = y + DY[d];
                if (!inBounds(P, nx, ny)) continue;
                const j = ny * P.W + nx;
                if (!r2[j] && g[j] === ROAD2) { r2[j] = 1; q2[t2++] = j; }
            }
        }
        return { r1, r2 };
    }

    // does the rect's edge touch a tile in mask?
    function rectTouches(P, mask, x, y, w, h) {
        if (y - 1 >= 0) for (let xx = Math.max(0, x); xx < Math.min(P.W, x + w); xx++) if (mask[(y - 1) * P.W + xx]) return true;
        if (y + h < P.H) for (let xx = Math.max(0, x); xx < Math.min(P.W, x + w); xx++) if (mask[(y + h) * P.W + xx]) return true;
        if (x - 1 >= 0) for (let yy = Math.max(0, y); yy < Math.min(P.H, y + h); yy++) if (mask[yy * P.W + x - 1]) return true;
        if (x + w < P.W) for (let yy = Math.max(0, y); yy < Math.min(P.H, y + h); yy++) if (mask[yy * P.W + x + w]) return true;
        return false;
    }

    function isConnected(S, R, b) {
        if (!S.placed[b.i]) return false;
        if (b.req === 0) return true;
        return rectTouches(S.P, b.req === 2 ? R.r2 : R.r1, S.px[b.i], S.py[b.i], b.w, b.h);
    }

    // Remove roads nobody can reach, then non-locked buildings that lost their connection.
    // Returns the buildings taken off the map.
    function cleanup(S) {
        const P = S.P, R = reach(S), n = P.W * P.H;
        for (let i = 0; i < n; i++) {
            if ((S.grid[i] === ROAD1 || S.grid[i] === ROAD2) && !R.r1[i]) removeRoadAt(S, i);
        }
        const removed = [];
        for (const b of P.buildings) {
            if (!S.placed[b.i] || b.locked || b.req === 0) continue;
            if (!isConnected(S, R, b)) { removeBuilding(S, b); removed.push(b); }
        }
        return removed;
    }

    // ---------------------------------------------------------------- distance from the town hall

    // Walking distance (through unlocked tiles) from the town hall, scaled to 0..1.
    // Cached per town hall spot. Used to keep empty space at the outskirts.
    const distCache = new WeakMap();
    function distMap(S) {
        const P = S.P, th = P.th, tx = S.px[th.i], ty = S.py[th.i], key = tx + ',' + ty;
        let byKey = distCache.get(P);
        if (!byKey) { byKey = new Map(); distCache.set(P, byKey); }
        if (byKey.has(key)) return byKey.get(key);
        const n = P.W * P.H, d = new Int32Array(n).fill(-1), q = new Int32Array(n);
        let h = 0, t = 0;
        for (let y = ty; y < ty + th.h; y++) for (let x = tx; x < tx + th.w; x++) { const i = y * P.W + x; d[i] = 0; q[t++] = i; }
        while (h < t) {
            const i = q[h++], x = i % P.W, y = (i - x) / P.W;
            for (let k = 0; k < 4; k++) {
                const nx = x + DX[k], ny = y + DY[k];
                if (!inBounds(P, nx, ny)) continue;
                const j = ny * P.W + nx;
                if (d[j] === -1 && P.base[j] !== LOCKED) { d[j] = d[i] + 1; q[t++] = j; }
            }
        }
        let max = 1;
        for (let i = 0; i < n; i++) if (d[i] > max) max = d[i];
        const f = new Float32Array(n);
        for (let i = 0; i < n; i++) f[i] = d[i] < 0 ? 1 : d[i] / max;
        if (byKey.size > 64) byKey.clear();
        byKey.set(key, f);
        return f;
    }

    // Empty-space measures: inner = sum over empty tiles of (1 - distance), so empty tiles
    // near the town hall cost most; pockets = number of separate empty regions.
    function emptyStats(S) {
        const P = S.P, g = S.grid, n = P.W * P.H, f = distMap(S);
        let inner = 0, tiles = 0, pockets = 0;
        const seen = new Uint8Array(n), q = new Int32Array(n);
        for (let i = 0; i < n; i++) {
            if (g[i] !== FREE) continue;
            tiles++; inner += 1 - f[i];
            if (seen[i]) continue;
            pockets++;
            let h = 0, t = 0; q[t++] = i; seen[i] = 1;
            while (h < t) {
                const j = q[h++], x = j % P.W, y = (j - x) / P.W;
                for (let k = 0; k < 4; k++) {
                    const nx = x + DX[k], ny = y + DY[k];
                    if (!inBounds(P, nx, ny)) continue;
                    const m = ny * P.W + nx;
                    if (!seen[m] && g[m] === FREE) { seen[m] = 1; q[t++] = m; }
                }
            }
        }
        return { tiles, inner, pockets };
    }

    function scatteredHoles(S) {
        const P = S.P, g = S.grid, n = P.W * P.H;
        const label = new Int32Array(n).fill(-1), q = new Int32Array(n), sizes = [], all = [];
        for (let i = 0; i < n; i++) {
            if (g[i] !== FREE) continue;
            all.push(i);
            if (label[i] !== -1) continue;
            const id = sizes.length;
            let h = 0, t = 0; q[t++] = i; label[i] = id;
            while (h < t) {
                const j = q[h++], x = j % P.W, y = (j - x) / P.W;
                for (let k = 0; k < 4; k++) {
                    const nx = x + DX[k], ny = y + DY[k];
                    if (!inBounds(P, nx, ny)) continue;
                    const m = ny * P.W + nx;
                    if (label[m] === -1 && g[m] === FREE) { label[m] = id; q[t++] = m; }
                }
            }
            sizes.push(t);
        }
        let big = 0;
        for (let k = 1; k < sizes.length; k++) if (sizes[k] > sizes[big]) big = k;
        return { all, scattered: all.filter(i => label[i] !== big) };
    }

    // ---------------------------------------------------------------- cost

    function roadTiles(S) {
        let c = 0;
        for (let i = 0; i < S.grid.length; i++) if (S.grid[i] === ROAD1 || S.grid[i] === ROAD2) c++;
        return c;
    }

    function evaluate(S) {
        const R = reach(S), P = S.P;
        let unmet = 0, unmetCount = 0;
        for (const b of P.buildings) {
            if (!isConnected(S, R, b)) { unmet += b.area; unmetCount++; }
        }
        const roads = roadTiles(S);
        const e = emptyStats(S);
        const cost = roads + UNMET_PENALTY * unmet
            + P.emptyWeight * e.inner + P.pocketWeight * Math.max(0, e.pockets - 1);
        return { cost, roads, unmet, unmetCount, empty: e };
    }

    // ---------------------------------------------------------------- scoring

    // Higher is better: hug walls and other buildings, spend little road frontage.
    function scoreRect(S, x, y, w, h, prm, extraRoad) {
        const P = S.P, g = S.grid;
        let wall = 0, road = 0;
        const t = (xx, yy) => {
            if (!inBounds(P, xx, yy)) { wall++; return; }
            const v = g[yy * P.W + xx];
            if (v === ROAD1 || v === ROAD2) road++;
            else if (v !== FREE) wall++;
            else if (extraRoad && extraRoad(xx, yy)) road++;
        };
        for (let xx = x; xx < x + w; xx++) { t(xx, y - 1); t(xx, y + h); }
        for (let yy = y; yy < y + h; yy++) { t(x - 1, yy); t(x + w, yy); }
        let near = 0;
        if (prm.centerWeight) {
            const f = distMap(S), cx = Math.min(P.W - 1, x + (w >> 1)), cy = Math.min(P.H - 1, y + (h >> 1));
            near = prm.centerWeight * (w + h) * f[cy * P.W + cx];
        }
        return wall - prm.roadWeight * road - near + prm.noise * prm.rng();
    }

    // ---------------------------------------------------------------- insertion

    function directPlacement(S, b, R, ps, prm) {
        const P = S.P, mask = b.req === 2 ? R.r2 : R.r1, w = b.w, h = b.h;
        let best = null, bestScore = -Infinity;
        const tryRect = (x, y) => {
            if (!psFree(P, ps, x, y, w, h)) return;
            const s = scoreRect(S, x, y, w, h, prm);
            if (s > bestScore) { bestScore = s; best = { x, y }; }
        };
        for (let i = 0; i < mask.length; i++) {
            if (!mask[i]) continue;
            const rx = i % P.W, ry = (i - rx) / P.W;
            for (let x = rx - w + 1; x <= rx; x++) { tryRect(x, ry + 1); tryRect(x, ry - h); }
            for (let y = ry - h + 1; y <= ry; y++) { tryRect(rx + 1, y); tryRect(rx - w, y); }
        }
        return best;
    }

    function noRoadPlacement(S, b, ps, prm) {
        const P = S.P;
        let best = null, bestScore = -Infinity;
        for (let y = 0; y + b.h <= P.H; y++) {
            for (let x = 0; x + b.w <= P.W; x++) {
                if (!psFree(P, ps, x, y, b.w, b.h)) continue;
                const s = scoreRect(S, x, y, b.w, b.h, { roadWeight: prm.roadWeight * 2, noise: prm.noise, rng: prm.rng, centerWeight: prm.centerWeight });
                if (s > bestScore) { bestScore = s; best = { x, y }; }
            }
        }
        return best;
    }

    // Cheapest road extension (in road units of size s) after which the building fits,
    // or (for a locked building) after which it touches a road. Each unit costs 1.
    // With allowEvict, the path may run through movable buildings at a penalty; those
    // buildings are taken off the map and returned in hit.evicted for re-insertion.
    function extendRoads(S, b, R, ps, prm, allowEvict) {
        const P = S.P, s = b.req === 2 ? 2 : 1, W = P.W, g = S.grid, B = P.buildings;
        const n = W * P.H;
        const cost = new Int32Array(n).fill(-1);
        const parent = new Int32Array(n).fill(-1);
        const done = new Uint8Array(n);
        const buckets = [];
        const maxCost = MAX_EXTENSION_UNITS * (allowEvict ? 3 : 1);

        // extra cost of a unit, or -1 if it can't hold road
        const unitCost = (x, y) => {
            if (x < 0 || y < 0 || x + s > W || y + s > P.H) return -1;
            let extra = 0, lastOwner = -1;
            for (let yy = y; yy < y + s; yy++) {
                for (let xx = x; xx < x + s; xx++) {
                    const i = yy * W + xx, v = g[i];
                    if (v === FREE) continue;
                    if (v === ROAD1 && s === 2) continue; // upgrade to two-lane
                    if (v === BUILD && allowEvict && !B[S.owner[i]].locked) {
                        if (S.owner[i] !== lastOwner) { extra += prm.evictCost; lastOwner = S.owner[i]; }
                        continue;
                    }
                    return -1;
                }
            }
            return 1 + extra;
        };
        const push = (a, c, par) => {
            if (c > maxCost || done[a] || (cost[a] !== -1 && cost[a] <= c)) return;
            cost[a] = c; parent[a] = par;
            (buckets[c] || (buckets[c] = [])).push(a);
        };
        const addSource = (x, y) => {
            const c = unitCost(x, y);
            if (c > 0) push(y * W + x, c, -1);
        };
        const srcMask = s === 2 ? R.r2 : R.r1;
        for (let i = 0; i < n; i++) {
            if (!(srcMask[i] || g[i] === TOWNHALL)) continue;
            const tx = i % W, ty = (i - tx) / W;
            for (let k = 0; k < s; k++) {
                addSource(tx + 1, ty - k); addSource(tx - s, ty - k);
                addSource(tx - k, ty + 1); addSource(tx - k, ty - s);
            }
        }

        const onPath = (a, x, y, w, h) => {
            for (let u = a; u !== -1; u = parent[u]) {
                const ux = u % W, uy = (u - ux) / W;
                if (x < ux + s && ux < x + w && y < uy + s && uy < y + h) return true;
            }
            return false;
        };

        const bx = S.px[b.i], by = S.py[b.i];
        const goal = (a) => {
            const ux = a % W, uy = (a - ux) / W;
            if (b.locked) {
                const touchX = ux + s === bx || bx + b.w === ux;
                const touchY = uy + s === by || by + b.h === uy;
                const overX = ux < bx + b.w && bx < ux + s;
                const overY = uy < by + b.h && by < uy + s;
                return (touchX && overY) || (touchY && overX) ? { score: prm.rng(), x: bx, y: by } : null;
            }
            const w = b.w, h = b.h;
            let best = null, bestScore = -Infinity;
            const extra = (xx, yy) => onPath(a, xx, yy, 1, 1);
            const tryRect = (x, y) => {
                if (!psFree(P, ps, x, y, w, h) || onPath(a, x, y, w, h)) return;
                const sc = scoreRect(S, x, y, w, h, prm, extra);
                if (sc > bestScore) { bestScore = sc; best = { x, y, score: sc }; }
            };
            for (let x = ux - w + 1; x <= ux + s - 1; x++) { tryRect(x, uy + s); tryRect(x, uy - h); }
            for (let y = uy - h + 1; y <= uy + s - 1; y++) { tryRect(ux + s, y); tryRect(ux - w, y); }
            return best;
        };

        for (let c = 1; c <= maxCost && c < buckets.length + 1; c++) {
            const bucket = buckets[c];
            if (!bucket || !bucket.length) continue;
            let hit = null, hitScore = -Infinity, hitUnit = -1;
            for (let k = 0; k < bucket.length; k++) {
                const a = bucket[k];
                if (done[a] || cost[a] !== c) continue;
                done[a] = 1;
                const r = goal(a);
                if (r && r.score > hitScore) { hit = r; hitScore = r.score; hitUnit = a; }
                if (hit) continue; // finish this cost level only to pick the best goal
                const ax = a % W, ay = (a - ax) / W;
                for (let d = 0; d < 4; d++) {
                    const nx = ax + DX[d] * s, ny = ay + DY[d] * s;
                    const uc = unitCost(nx, ny);
                    if (uc > 0) push(ny * W + nx, c + uc, a);
                }
            }
            if (hit) {
                const evicted = [];
                for (let u = hitUnit; u !== -1; u = parent[u]) {
                    const ux = u % W, uy = (u - ux) / W;
                    for (let yy = uy; yy < uy + s; yy++) {
                        for (let xx = ux; xx < ux + s; xx++) {
                            const i = yy * W + xx;
                            if (g[i] === BUILD) { const e = B[S.owner[i]]; removeBuilding(S, e); evicted.push(e); }
                        }
                    }
                    if (s === 2) addRoad2(S, ux, uy); else addRoad1(S, u);
                }
                hit.evicted = evicted;
                return hit;
            }
        }
        return null;
    }

    // Returns false if it couldn't be placed; otherwise true, or the list of buildings
    // it evicted on the way (which the caller re-inserts).
    function insertBuilding(S, b, prm, allowEvict) {
        if (b.locked) {
            if (!S.placed[b.i]) return false; // locked but couldn't be put down
            if (b.req === 0) return true;
            const R = reach(S);
            if (isConnected(S, R, b)) return true;
            const ps = prefix(S);
            const hit = extendRoads(S, b, R, ps, prm, false) || (allowEvict && extendRoads(S, b, R, ps, prm, true));
            return hit ? (hit.evicted && hit.evicted.length ? hit.evicted : true) : false;
        }
        if (S.placed[b.i]) return true;
        const ps = prefix(S);
        if (b.req === 0) {
            const p = noRoadPlacement(S, b, ps, prm);
            if (!p) return false;
            placeBuilding(S, b, p.x, p.y);
            return true;
        }
        const R = reach(S);
        let p = directPlacement(S, b, R, ps, prm);
        if (!p) p = extendRoads(S, b, R, ps, prm, false);
        if (!p && allowEvict) p = extendRoads(S, b, R, ps, prm, true);
        if (!p) return false;
        placeBuilding(S, b, p.x, p.y);
        return p.evicted && p.evicted.length ? p.evicted : true;
    }

    function orderPending(list, prm) {
        const key = b => (b.locked ? 3e6 : 0) + (b.req === 2 ? 2e6 : b.req === 1 ? 1e6 : 0)
            + b.area * (1 + prm.orderNoise * (prm.rng() - 0.5));
        return list.map(b => [key(b), b]).sort((p, q) => q[0] - p[0]).map(p => p[1]);
    }

    function insertAll(S, pending, prm) {
        let queue = orderPending(pending, prm);
        let evictBudget = Math.max(4, queue.length);
        for (let round = 0; round < 6 && queue.length; round++) {
            const again = [];
            for (const b of queue) {
                const r = insertBuilding(S, b, prm, evictBudget > 0);
                if (Array.isArray(r)) { evictBudget -= r.length; again.push(...r); }
            }
            queue = orderPending(again, prm);
        }
    }

    // ---------------------------------------------------------------- pruning

    function allStillConnected(S, need) {
        const R = reach(S);
        for (const b of need) if (!isConnected(S, R, b)) return false;
        return true;
    }

    // Remove every road unit (inside the window, if given) that no connected building needs;
    // downgrade two-lane blocks no streetReq-2 building needs.
    function prune(S, prm, win) {
        const P = S.P, W = P.W;
        const R0 = reach(S);
        const need = P.buildings.filter(b => b.req > 0 && isConnected(S, R0, b));
        const inWin = (x, y) => !win || (x >= win.x0 && x < win.x1 && y >= win.y0 && y < win.y1);

        // two-lane blocks: remove, else try downgrading to four one-lane tiles
        const anchors = new Set();
        for (let i = 0; i < S.grid.length; i++) {
            if (S.grid[i] === ROAD2) {
                const x = i % W, y = (i - x) / W;
                if (inWin(x, y)) anchors.add(S.block[i]);
            }
        }
        for (const a of shuffle(Array.from(anchors), prm.rng)) {
            if (S.grid[a] !== ROAD2 || S.block[a] !== a) continue;
            const ax = a % W, ay = (a - ax) / W;
            removeRoadAt(S, a);
            if (allStillConnected(S, need)) continue;
            for (let yy = ay; yy < ay + 2; yy++) for (let xx = ax; xx < ax + 2; xx++) addRoad1(S, yy * W + xx);
            if (allStillConnected(S, need)) continue;
            for (let yy = ay; yy < ay + 2; yy++) for (let xx = ax; xx < ax + 2; xx++) S.grid[yy * W + xx] = FREE;
            addRoad2(S, ax, ay);
        }

        // one-lane tiles, dead ends first
        const tiles = [];
        for (let i = 0; i < S.grid.length; i++) {
            if (S.grid[i] !== ROAD1) continue;
            const x = i % W, y = (i - x) / W;
            if (!inWin(x, y)) continue;
            let deg = 0;
            for (let d = 0; d < 4; d++) {
                const nx = x + DX[d], ny = y + DY[d];
                if (inBounds(P, nx, ny)) { const v = S.grid[ny * W + nx]; if (v === ROAD1 || v === ROAD2) deg++; }
            }
            tiles.push([deg + prm.rng() * 0.5, i]);
        }
        tiles.sort((p, q) => p[0] - q[0]);
        for (const [, i] of tiles) {
            if (S.grid[i] !== ROAD1) continue;
            S.grid[i] = FREE;
            if (!allStillConnected(S, need)) S.grid[i] = ROAD1;
        }
        cleanup(S);
    }

    function shuffle(arr, rng) {
        for (let i = arr.length - 1; i > 0; i--) {
            const j = Math.floor(rng() * (i + 1));
            const t = arr[i]; arr[i] = arr[j]; arr[j] = t;
        }
        return arr;
    }

    // ---------------------------------------------------------------- start layouts

    function currentLayout(P, prm) {
        const S = new State(P);
        placeBuilding(S, P.th, P.th.x0, P.th.y0);
        for (const s of P.streets) {
            if (rectIsFree(S, s.x, s.y, s.size, s.size)) {
                if (s.size === 2) addRoad2(S, s.x, s.y); else addRoad1(S, s.y * P.W + s.x);
            }
        }
        const pending = [];
        // locked first so they keep their spot
        const order = P.buildings.filter(b => !b.isTH).sort((a, b) => (b.locked ? 1 : 0) - (a.locked ? 1 : 0));
        for (const b of order) {
            if (b.x0 !== null && b.y0 !== null && rectIsFree(S, b.x0, b.y0, b.w, b.h)) placeBuilding(S, b, b.x0, b.y0);
            else if (!b.locked) pending.push(b);
        }
        const ev0 = evaluate(S);
        const before = { roads: ev0.roads, unmetCount: ev0.unmetCount, empty: ev0.empty };
        pending.push(...cleanup(S));
        insertAll(S, pending.concat(P.buildings.filter(b => b.locked)), prm);
        prune(S, prm);
        insertAll(S, P.buildings.filter(b => !S.placed[b.i]), prm);
        return { S, before };
    }

    // Town hall spot for a from-scratch layout: its current spot, the free spot nearest
    // the middle of the unlocked area, or a random one among the spots near the middle.
    function townHallSpot(P, S, prm, attempt) {
        const th = P.th;
        if (th.locked || attempt === 0) return { x: th.x0, y: th.y0 };
        let sx = 0, sy = 0, c = 0;
        for (let i = 0; i < P.base.length; i++) if (P.base[i] === FREE) { const x = i % P.W; sx += x; sy += (i - x) / P.W; c++; }
        const cx = sx / c - th.w / 2, cy = sy / c - th.h / 2;
        const spots = [];
        for (let y = 0; y + th.h <= P.H; y++) {
            for (let x = 0; x + th.w <= P.W; x++) {
                if (rectIsFree(S, x, y, th.w, th.h)) spots.push([(x - cx) * (x - cx) + (y - cy) * (y - cy), x, y]);
            }
        }
        if (!spots.length) return { x: th.x0, y: th.y0 };
        spots.sort((a, b) => a[0] - b[0]);
        const k = attempt === 1 ? 0 : Math.floor(prm.rng() * Math.min(spots.length, 40));
        return { x: spots[k][1], y: spots[k][2] };
    }

    function scratchLayout(P, prm, attempt) {
        const S = new State(P);
        for (const b of P.buildings) {
            if (b.locked && !b.isTH && b.x0 !== null && rectIsFree(S, b.x0, b.y0, b.w, b.h)) placeBuilding(S, b, b.x0, b.y0);
        }
        const spot = townHallSpot(P, S, prm, attempt || 0);
        placeBuilding(S, P.th, spot.x, spot.y);
        insertAll(S, P.buildings.filter(b => !b.isTH), prm);
        prune(S, prm);
        insertAll(S, P.buildings.filter(b => !S.placed[b.i]), prm);
        return S;
    }

    // ---------------------------------------------------------------- compaction

    // Move buildings, farthest from the town hall first, into spots nearer it (along
    // roads that already exist) whenever that lowers the cost. Fills inner holes and
    // pushes empty space outward. Returns the improved cost.
    function compact(S, prm, cost, stopped) {
        const P = S.P, f = distMap(S);
        const strong = { rng: prm.rng, roadWeight: prm.roadWeight, noise: 0.05, centerWeight: 3 };
        const order = P.buildings
            .filter(b => S.placed[b.i] && !b.locked && !b.isTH)
            .map(b => [f[(S.py[b.i] + (b.h >> 1)) * P.W + S.px[b.i] + (b.w >> 1)], b])
            .sort((a, b) => b[0] - a[0]).map(p => p[1]);
        for (const b of order) {
            if (stopped && stopped()) break;
            const ox = S.px[b.i], oy = S.py[b.i];
            removeBuilding(S, b);
            const ps = prefix(S);
            const spot = b.req === 0 ? noRoadPlacement(S, b, ps, strong) : directPlacement(S, b, reach(S), ps, strong);
            if (spot && (spot.x !== ox || spot.y !== oy)) {
                placeBuilding(S, b, spot.x, spot.y);
                const c = evaluate(S).cost;
                if (c < cost - 1e-9) { cost = c; continue; }
                removeBuilding(S, b);
            }
            placeBuilding(S, b, ox, oy);
        }
        return cost;
    }

    // ---------------------------------------------------------------- ruin and recreate

    function ruin(S, prm) {
        const P = S.P, rng = prm.rng, W = P.W;
        // centre on a random placed building or road tile
        let cx, cy;
        if (P.emptyWeight && rng() < 0.5) {
            // centre on a scattered hole: an empty tile outside the largest empty region,
            // or else the nearer of two random empty tiles
            const holes = scatteredHoles(S);
            let a = -1;
            if (holes.scattered.length) a = holes.scattered[Math.floor(rng() * holes.scattered.length)];
            else if (holes.all.length) {
                const f = distMap(S);
                a = holes.all[Math.floor(rng() * holes.all.length)];
                const b2 = holes.all[Math.floor(rng() * holes.all.length)];
                if (f[b2] < f[a]) a = b2;
            }
            if (a >= 0) { cx = a % W; cy = (a - cx) / W; }
        }
        const movable = P.buildings.filter(b => S.placed[b.i] && !b.locked && !b.isTH);
        if (cx !== undefined) { /* centred on an empty tile */ }
        else if (movable.length && rng() < 0.6) {
            const b = movable[Math.floor(rng() * movable.length)];
            cx = S.px[b.i] + (b.w >> 1); cy = S.py[b.i] + (b.h >> 1);
        } else {
            let tries = 0;
            do { cx = Math.floor(rng() * W); cy = Math.floor(rng() * P.H); tries++; }
            while (tries < 200 && S.grid[cy * W + cx] === LOCKED);
        }
        const rw = 3 + Math.floor(rng() * prm.maxRuin), rh = 3 + Math.floor(rng() * prm.maxRuin);
        const win = { x0: cx - (rw >> 1), y0: cy - (rh >> 1) };
        win.x1 = win.x0 + rw; win.y1 = win.y0 + rh;

        const removed = new Set();
        for (let y = Math.max(0, win.y0); y < Math.min(P.H, win.y1); y++) {
            for (let x = Math.max(0, win.x0); x < Math.min(W, win.x1); x++) {
                const i = y * W + x, v = S.grid[i];
                if (v === ROAD1 || v === ROAD2) removeRoadAt(S, i);
                else if (v === BUILD) {
                    const b = P.buildings[S.owner[i]];
                    if (!b.locked && !b.isTH) { removeBuilding(S, b); removed.add(b); }
                }
            }
        }
        for (const b of cleanup(S)) removed.add(b);
        return { removed: Array.from(removed), win };
    }

    // ---------------------------------------------------------------- driver

    function toResult(S, P, before, stats) {
        const out = { buildings: [], unplaced: [], disconnected: [], streets: [] };
        const R = reach(S);
        for (const b of P.buildings) {
            if (S.placed[b.i]) out.buildings.push({ key: b.key, x: S.px[b.i] + P.ox, y: S.py[b.i] + P.oy });
            if (!S.placed[b.i]) out.unplaced.push(b.key);
            else if (!isConnected(S, R, b)) out.disconnected.push(b.key);
        }
        const seen = new Set();
        for (let i = 0; i < S.grid.length; i++) {
            const x = i % P.W, y = (i - x) / P.W;
            if (S.grid[i] === ROAD1) out.streets.push({ x: x + P.ox, y: y + P.oy, size: 1 });
            else if (S.grid[i] === ROAD2 && !seen.has(S.block[i])) {
                seen.add(S.block[i]);
                const a = S.block[i], ax = a % P.W, ay = (a - ax) / P.W;
                out.streets.push({ x: ax + P.ox, y: ay + P.oy, size: 2 });
            }
        }
        const ev = evaluate(S);
        out.stats = Object.assign({
            emptyBefore: before.empty,
            emptyAfter: ev.empty,
            roadTilesBefore: before.roads,
            unplacedBefore: before.unmetCount,
            roadTilesAfter: ev.roads,
            unplacedAfter: ev.unmetCount
        }, stats);
        return out;
    }

    const tick = () => new Promise(r => setTimeout(r, 0));

    async function optimize(input, options = {}) {
        const timeLimit = options.timeLimitMs ?? 10000;
        const signal = options.signal;
        const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
        const rng = mulberry32(options.seed ?? (Date.now() & 0x7fffffff));
        const startMode = options.start || 'best';
        if (!['best', 'current', 'scratch', 'empty'].includes(startMode)) throw new Error('Unknown start mode: ' + startMode);
        const P = buildProblem(input);
        if (options.packEmpty !== false) {
            P.emptyWeight = options.emptyWeight ?? 1;
            P.pocketWeight = options.pocketWeight ?? 4;
        }
        const t0 = Date.now();
        const elapsed = () => Date.now() - t0;
        const stopped = () => (signal && signal.aborted) || elapsed() >= timeLimit;

        const mkPrm = () => ({
            rng,
            roadWeight: 0.3 + rng() * 0.9,
            noise: 0.2 + rng() * 0.8,
            orderNoise: 0.4,
            evictCost: 2 + Math.floor(rng() * 6),
            maxRuin: 6 + Math.floor(rng() * 8),
            centerWeight: P.emptyWeight ? 0.3 + rng() * 1.2 : 0
        });

        // start layouts
        const cur = currentLayout(P, mkPrm());
        const before = cur.before;
        const curEv = evaluate(cur.S);
        // 'empty' rebuilds from an empty map and never falls back to the current layout
        const fresh = startMode === 'scratch' || startMode === 'empty';
        let start = startMode === 'empty' ? null : { S: cur.S, ev: curEv, from: 'current' };
        if (startMode !== 'current') {
            const tries = fresh ? 8 : 3;
            const budget = timeLimit * (fresh ? 0.35 : 0.2);
            for (let k = 0; k < tries && (!start || (!stopped() && (k < 2 || elapsed() < budget))); k++) {
                const S = scratchLayout(P, mkPrm(), k);
                const ev = evaluate(S);
                // a full re-layout ignores the current layout unless every fresh one leaves more buildings out
                const better = !start ? true : startMode === 'scratch'
                    ? (start.from === 'current' ? ev.unmet <= curEv.unmet : ev.cost < start.ev.cost)
                    : ev.cost < start.ev.cost;
                if (better) start = { S, ev, from: 'scratch' };
                onProgress(Math.min(0.99, elapsed() / timeLimit));
                await tick();
            }
        }

        let curS = start.S, curCost = start.ev.cost;
        let bestS = curS, bestCost = curCost;
        let iterations = 0, accepted = 0, lastYield = Date.now();
        const T0 = 4, T1 = 0.05;

        while (!stopped()) {
            const frac = elapsed() / timeLimit;
            const T = T0 * Math.pow(T1 / T0, frac);
            const prm = mkPrm();
            const cand = curS.clone();
            const { removed, win } = ruin(cand, prm);
            const pending = removed.concat(P.buildings.filter(b => !cand.placed[b.i] && !removed.includes(b)));
            insertAll(cand, pending.concat(P.buildings.filter(b => b.locked && !b.isTH)), prm);
            const m = 8;
            prune(cand, prm, { x0: win.x0 - m, y0: win.y0 - m, x1: win.x1 + m, y1: win.y1 + m });
            const c = evaluate(cand).cost;
            iterations++;
            if (c <= curCost || rng() < Math.exp((curCost - c) / T)) {
                curS = cand; curCost = c; accepted++;
                if (c < bestCost) { bestS = cand; bestCost = c; }
            }
            if (P.emptyWeight && iterations % 150 === 0) {
                const cs = curS.clone();
                const c2 = compact(cs, prm, curCost, stopped);
                if (c2 < curCost) {
                    curS = cs; curCost = c2;
                    if (c2 < bestCost) { bestS = cs; bestCost = c2; }
                }
            }
            if (Date.now() - lastYield > 40) {
                onProgress(Math.min(0.99, frac));
                await tick();
                lastYield = Date.now();
            }
        }

        const final = bestS.clone();
        prune(final, mkPrm());
        if (P.emptyWeight) {
            const fc = compact(final, mkPrm(), evaluate(final).cost);
            prune(final, mkPrm());
            compact(final, mkPrm(), Math.min(fc, evaluate(final).cost));
        }
        const S = evaluate(final).cost <= bestCost ? final : bestS;
        onProgress(1);
        return toResult(S, P, before, { iterations, accepted, start: start.from, elapsedMs: elapsed() });
    }

    // Exposed for tests and tools.
    function check(input) {
        const P = buildProblem(input);
        const S = new State(P);
        placeBuilding(S, P.th, P.th.x0, P.th.y0);
        const overlaps = [];
        for (const s of P.streets) {
            if (rectIsFree(S, s.x, s.y, s.size, s.size)) {
                if (s.size === 2) addRoad2(S, s.x, s.y); else addRoad1(S, s.y * P.W + s.x);
            } else overlaps.push('street@' + (s.x + P.ox) + ',' + (s.y + P.oy));
        }
        const unplaced = [];
        for (const b of P.buildings) {
            if (b.isTH) continue;
            if (b.x0 !== null && rectIsFree(S, b.x0, b.y0, b.w, b.h)) placeBuilding(S, b, b.x0, b.y0);
            else if (b.x0 !== null) overlaps.push(b.key);
            else unplaced.push(b.key);
        }
        const R = reach(S);
        const disconnected = P.buildings.filter(b => S.placed[b.i] && !isConnected(S, R, b)).map(b => b.key);
        return { ok: !overlaps.length && !disconnected.length, overlaps, disconnected, unplaced, roadTiles: roadTiles(S) };
    }

    return { name: 'anneal', optimize, check, version: 1 };
});
