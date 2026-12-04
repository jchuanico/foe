'use strict';

/*
 * Town hall road connectivity check.
 *
 * Pure data, no DOM and no PlannerApp access, so the optimizer (and a Worker)
 * can reuse it. Coordinates are tiles.
 *
 * input = {
 *   buildings: [{ key, type, width, height, streetReq: 0|1|2, x, y }],
 *              type 'main_building' is the town hall
 *   streets:   [{ x, y, size: 1|2 }]   size 2 = two-lane road (2x2 tiles)
 * }
 *
 * Rules (as in the game):
 *  - A road is reachable when a 4-neighbour path of road tiles links it to a
 *    road tile that touches an edge of the town hall.
 *  - streetReq 1: some tile touching the building's edge is a reachable road.
 *  - streetReq 2: some tile touching the building's edge is a two-lane road
 *    reachable from the town hall through two-lane roads only.
 */
(function (root) {
    function key(x, y) {
        return x + ',' + y;
    }

    function edgeTiles(b) {
        const out = [];
        for (let dx = 0; dx < b.width; dx++) {
            out.push([b.x + dx, b.y - 1], [b.x + dx, b.y + b.height]);
        }
        for (let dy = 0; dy < b.height; dy++) {
            out.push([b.x - 1, b.y + dy], [b.x + b.width, b.y + dy]);
        }
        return out;
    }

    function roadTileMap(streets) {
        const tiles = new Map(); // key -> lanes (1 or 2)
        for (const s of streets || []) {
            const size = s.size || 1;
            for (let dy = 0; dy < size; dy++) {
                for (let dx = 0; dx < size; dx++) {
                    const k = key(s.x + dx, s.y + dy);
                    tiles.set(k, Math.max(tiles.get(k) || 0, size >= 2 ? 2 : 1));
                }
            }
        }
        return tiles;
    }

    function flood(tiles, starts, minLanes) {
        const seen = new Set();
        const queue = [];
        for (const [x, y] of starts) {
            const k = key(x, y);
            if ((tiles.get(k) || 0) >= minLanes && !seen.has(k)) {
                seen.add(k);
                queue.push([x, y]);
            }
        }
        while (queue.length) {
            const [x, y] = queue.pop();
            for (const [nx, ny] of [[x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]]) {
                const k = key(nx, ny);
                if (seen.has(k) || (tiles.get(k) || 0) < minLanes) continue;
                seen.add(k);
                queue.push([nx, ny]);
            }
        }
        return seen;
    }

    function check(input) {
        const buildings = (input && input.buildings) || [];
        const tiles = roadTileMap(input && input.streets);
        const townHall = buildings.find(b => b.type === 'main_building');

        const result = {
            ok: false,
            hasTownHall: !!townHall,
            disconnected: [],
            checked: 0,
            roadTiles: tiles.size,
            roadTilesUnreachable: 0
        };

        const thEdge = townHall ? edgeTiles(townHall) : [];
        const reach1 = flood(tiles, thEdge, 1);
        const reach2 = flood(tiles, thEdge, 2);

        for (const b of buildings) {
            if (b === townHall || !(b.streetReq > 0)) continue;
            result.checked++;
            const reach = b.streetReq >= 2 ? reach2 : reach1;
            const connected = edgeTiles(b).some(([x, y]) => reach.has(key(x, y)));
            if (!connected) result.disconnected.push(b.key);
        }

        result.roadTilesUnreachable = tiles.size - reach1.size;
        result.ok = !!townHall && result.disconnected.length === 0;
        return result;
    }

    root.FoeRoadConnectivity = { check, roadTileMap };
})(typeof self !== 'undefined' ? self : this);
