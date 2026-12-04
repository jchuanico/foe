# Road optimizer (planner/optimizer.js)

`window.FoeRoadOptimizer.optimize(input, options)` lays out a city with as few road tiles as it can while every building that needs a road stays connected to the town hall. It has no DOM dependencies, so it runs on the Planner page, in a Worker (`importScripts`) or in Node (`require`). The interface is documented at the top of `planner/optimizer.js`.

How it works:
1. Start layouts: the player's current layout (buildings kept where they are, missing ones inserted, unneeded roads pruned) and a few greedy layouts from scratch. The cheapest one wins.
2. Greedy insertion: a building goes next to an existing road if it fits (the spot that hugs walls and other buildings best, using little road frontage); otherwise the cheapest road extension that makes room for it is built. If no free path exists, the path may run through movable buildings, which are then re-inserted.
3. Ruin and recreate with simulated annealing: clear a random window, re-insert what was removed, prune every road tile no building needs, then accept or reject the result.

Cost = road tiles + 1000 × area of buildings left off the map, so placing every building always comes first.

Assumptions (guesses to check in game):
- A building touching only the town hall is not connected; it needs a road.
- Two-lane roads are 2×2 and connect through any shared tile edge; `streetReq 2` buildings must reach the town hall through two-lane roads only.
- Buildings are never rotated.

Tools:
- `node tools/road-optimizer/test.js`: small correctness tests.
- `node tools/road-optimizer/bench.js [seconds] [seed] [city.json]`: runs a synthetic city (or your own input file), `FILL=0.7` sets how full the synthetic city is, `RENDER=1` prints an ASCII map.
