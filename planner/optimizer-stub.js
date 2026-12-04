'use strict';

/*
 * Fallback road optimizer behind the FoeRoadOptimizer interface.
 *
 * It keeps every building where it is and removes each road that no
 * connected building needs. The full layout optimizer (planner/optimizer.js)
 * replaces it by defining window.FoeRoadOptimizer before this file loads.
 *
 * FoeRoadOptimizer.optimize(input, options) -> Promise<result>
 *   input   = { areas: [{x, y, width, length}],
 *               buildings: [{key, metaId, type, width, height, streetReq, x, y, locked}],
 *               streets: [{x, y, size}] }
 *   options = { timeLimitMs, onProgress(fraction), signal }
 *   result  = { buildings: [{key, x, y}], unplaced: [key], streets: [{x, y, size}] }
 */
(function (root) {
    if (root.FoeRoadOptimizer) return;

    const nextTick = () => new Promise(r => setTimeout(r, 0));

    function distanceOrder(streets, townHall) {
        if (!townHall) return streets.slice();
        const cx = townHall.x + townHall.width / 2;
        const cy = townHall.y + townHall.height / 2;
        const d = s => Math.abs(s.x + (s.size || 1) / 2 - cx) + Math.abs(s.y + (s.size || 1) / 2 - cy);
        return streets.slice().sort((a, b) => d(b) - d(a));
    }

    async function optimize(input, options) {
        const opts = options || {};
        const check = root.FoeRoadConnectivity.check;
        const buildings = input.buildings || [];
        const deadline = Date.now() + (opts.timeLimitMs || 15000);
        const townHall = buildings.find(b => b.type === 'main_building');

        const baseline = new Set(check(input).disconnected);
        const stillFine = streets => check({ buildings, streets }).disconnected.every(k => baseline.has(k));

        let streets = (input.streets || []).slice();
        let changed = true;
        let pass = 0;

        while (changed && pass < 4 && Date.now() < deadline) {
            changed = false;
            pass++;
            const order = distanceOrder(streets, townHall);
            for (let i = 0; i < order.length; i++) {
                if (opts.signal && opts.signal.aborted) throw new DOMException('Aborted', 'AbortError');
                if (Date.now() >= deadline) break;

                const candidate = order[i];
                const without = streets.filter(s => s !== candidate);
                if (stillFine(without)) {
                    streets = without;
                    changed = true;
                }
                if (i % 25 === 0) {
                    if (opts.onProgress) opts.onProgress(Math.min(0.99, (pass - 1 + i / order.length) / 2));
                    await nextTick();
                }
            }
        }

        if (opts.onProgress) opts.onProgress(1);
        return {
            buildings: buildings.map(b => ({ key: b.key, x: b.x, y: b.y })),
            unplaced: [],
            streets: streets.map(s => ({ x: s.x, y: s.y, size: s.size || 1 }))
        };
    }

    root.FoeRoadOptimizer = { name: 'prune', optimize };
})(typeof self !== 'undefined' ? self : this);
