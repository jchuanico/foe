'use strict';

window.PlannerApp = window.PlannerApp || {};

/*
 * "Optimize roads" button, before/after summary and the live town hall
 * connectivity check. The optimizer itself sits behind
 * window.FoeRoadOptimizer (see optimizer-stub.js for the interface).
 */
(function (app) {
    const state = app.state;
    const SIZE = 30;
    const TIME_LIMIT_MS = 20000;
    const REBUILD_TIME_LIMIT_MS = 30000;

    const t = (k, f) => app.t(k, f);
    const fmt = (s, ...args) => args.reduce((acc, v, i) => acc.split('{' + i + '}').join(String(v)), s);

    const dom = {
        optimizeBtn: document.querySelector('#optimizeRoads'),
        rebuildBtn: document.querySelector('#rebuildAroundTownHall'),
        badge: document.querySelector('#roadCheckBadge'),
        modal: document.querySelector('#optimizeModal'),
        summary: document.querySelector('#optimizeSummary'),
        keepBtn: document.querySelector('#optimizeKeep'),
        undoBtn: document.querySelector('#optimizeUndo'),
        moveAll: document.querySelector('#optimizeMoveAll'),
        noRoadBtn: document.querySelector('#noRoadSelection')
    };

    // --- "no road" mark ----------------------------------------------------

    function needsRoad(b) {
        return !isStreet(b) && (b.streetReq || 0) > 0;
    }

    // Toggle the mark on the selected buildings that would need a road: set it on all of
    // them, or clear it if every one already has it.
    function toggleNoRoad() {
        const sel = (state.selectedBuildings || []).filter(needsRoad);
        if (!sel.length) {
            app.notify({ level: 'info', title: t('XPlan.NoRoad.Title', 'No road'), message: t('XPlan.NoRoad.SelectFirst', 'Select the buildings to keep off the road first (for example a barracks or a rogue hut).') });
            return;
        }
        const clear = sel.every(b => b.data.noRoad);
        app.pushSnapshot();
        for (const b of sel) {
            if (clear) delete b.data.noRoad; else b.data.noRoad = true;
        }
        updateRoadCheck();
        app.redrawMap();
        app.autoSave();
        app.notify({
            level: 'info',
            title: t('XPlan.NoRoad.Title', 'No road'),
            message: fmt(clear ? t('XPlan.NoRoad.Cleared', '{0} building(s) need a road again.') : t('XPlan.NoRoad.Set', '{0} building(s) will stay off the road. The town hall check and the optimizer leave them unconnected.'), sel.length)
        });
    }

    function drawNoRoadMarks(ctx) {
        ctx.save();
        ctx.strokeStyle = '#ffd54a';
        ctx.lineWidth = 3;
        ctx.setLineDash([3, 5]);
        ctx.fillStyle = '#ffd54a';
        ctx.font = 'bold 16px Arial';
        ctx.textAlign = 'right';
        ctx.textBaseline = 'top';
        for (const b of state.mapBuildings) {
            if (!b.data || !b.data.noRoad || !needsRoad(b)) continue;
            ctx.strokeRect(b.x + 3, b.y + 3, b.width - 6, b.height - 6);
            ctx.fillText('\u2298', b.x + b.width - 5, b.y + 4); // circled slash: no road
        }
        ctx.restore();
    }

    const MOVE_ALL_KEY = 'PlannerOptimizeMoveAll';
    // Full re-layout (every building, town hall included) unless the player turned it off.
    function moveAllEnabled() {
        return dom.moveAll ? dom.moveAll.checked : true;
    }

    let running = false;
    let lastCheck = { disconnected: new Set(), result: null };

    function isStreet(b) {
        return b.meta.type === 'street';
    }

    function streetSize(b) {
        const r = app.getBuildingTileRect(b);
        return Math.max(r.w, r.h) || 1;
    }

    // Snapshot of the map as plain data, keyed by position in state.mapBuildings.
    function buildInput(moveAll = moveAllEnabled()) {
        const byKey = new Map();
        const buildings = [];
        const streets = [];

        state.mapBuildings.forEach((b, i) => {
            const r = app.getBuildingTileRect(b);
            if (isStreet(b)) {
                streets.push({ x: r.x, y: r.y, size: streetSize(b) });
                return;
            }
            const key = String(i);
            byKey.set(key, b);
            buildings.push({
                key,
                metaId: b.meta.id,
                name: b.name,
                type: b.meta.type,
                width: r.w,
                height: r.h,
                // marked "no road" by the player (e.g. a barracks kept off the road on purpose)
                streetReq: b.data.noRoad ? 0 : (b.streetReq || 0),
                x: r.x,
                y: r.y,
                locked: b.meta.type === 'main_building' && !moveAll
            });
        });

        const areas = (state.mapData || []).map(e => ({
            x: Number.isFinite(e.x) ? e.x : 0,
            y: Number.isFinite(e.y) ? e.y : 0,
            width: e.width,
            length: e.length
        }));

        return { input: { areas, buildings, streets }, byKey };
    }

    // --- live connectivity check -------------------------------------------

    function updateRoadCheck() {
        if (!window.FoeRoadConnectivity) return;
        const { input, byKey } = buildInput();
        const result = window.FoeRoadConnectivity.check(input);
        const disconnected = new Set(result.disconnected.map(k => byKey.get(k)));

        const changed = disconnected.size !== lastCheck.disconnected.size
            || [...disconnected].some(b => !lastCheck.disconnected.has(b));
        lastCheck = { disconnected, result };

        renderBadge(result, disconnected);
        if (changed) app.redrawMap();
    }

    function renderBadge(result, disconnected) {
        if (!dom.badge) return;
        const hasBuildings = state.mapBuildings.some(b => !isStreet(b));
        dom.badge.classList.toggle('hidden', !hasBuildings);
        dom.badge.classList.remove('ok', 'bad');

        if (!result.hasTownHall) {
            dom.badge.textContent = t('XPlan.RoadCheck.NoTownHall', 'No town hall');
            dom.badge.title = t('XPlan.RoadCheck.NoTownHallTitle', 'Roads only count when they connect to the town hall, and there is none on the map.');
            dom.badge.classList.add('bad');
            return;
        }
        if (!disconnected.size) {
            dom.badge.textContent = t('XPlan.RoadCheck.AllConnected', 'All connected');
            dom.badge.title = t('XPlan.RoadCheck.AllConnectedTitle', 'Every building that needs a road reaches the town hall.');
            dom.badge.classList.add('ok');
            return;
        }
        dom.badge.textContent = fmt(t('XPlan.RoadCheck.NotConnected', '{0} not connected'), disconnected.size);
        dom.badge.title = t('XPlan.RoadCheck.NotConnectedTitle', 'Outlined in red: these buildings need a road that reaches the town hall. Click to select them.')
            + '\n' + groupNames([...disconnected].map(b => b.name)).join('\n');
        dom.badge.classList.add('bad');
    }

    function drawRoadCheck(ctx) {
        drawNoRoadMarks(ctx);
        if (!lastCheck.disconnected.size) return;
        ctx.save();
        ctx.strokeStyle = '#ff3b3b';
        ctx.lineWidth = 4;
        ctx.setLineDash([8, 6]);
        for (const b of lastCheck.disconnected) {
            if (!state.mapBuildings.includes(b)) continue;
            ctx.strokeRect(b.x + 2, b.y + 2, b.width - 4, b.height - 4);
        }
        ctx.restore();
    }

    function selectDisconnected() {
        const list = [...lastCheck.disconnected].filter(b => state.mapBuildings.includes(b));
        if (!list.length) return;
        app.clearSelection();
        for (const b of list) b.isSelected = true;
        state.selectedBuildings = list;
        if (app.dom.storeSelectionCount) app.dom.storeSelectionCount.textContent = list.length;
        if (app.dom.storeSelectionBtn) app.dom.storeSelectionBtn.classList.add('show');
        if (app.updateSelectionInfo) app.updateSelectionInfo();
        app.redrawMap();
    }

    // --- applying an optimizer result --------------------------------------

    function streetMetasBySize() {
        const bySize = new Map();
        for (const meta of state.metaById.values()) {
            if (meta.type !== 'street') continue;
            const dims = app.getMetaSize(meta);
            const size = Math.max(dims.width, dims.height) || 1;
            if (!bySize.has(size)) bySize.set(size, meta);
        }
        return bySize;
    }

    function validateResult(input, result) {
        const problems = [];
        if (!result || !Array.isArray(result.buildings) || !Array.isArray(result.streets)) {
            return [t('XPlan.Optimize.BadResult', 'The optimizer returned no layout.')];
        }
        const known = new Map(input.buildings.map(b => [b.key, b]));
        const seen = new Set();
        const occupied = new Map();
        const inArea = (x, y) => input.areas.some(a => x >= a.x && x < a.x + a.width && y >= a.y && y < a.y + a.length);
        const occupy = (x, y, w, h, label) => {
            for (let dy = 0; dy < h; dy++) for (let dx = 0; dx < w; dx++) {
                const k = (x + dx) + ',' + (y + dy);
                if (occupied.has(k)) { problems.push(fmt(t('XPlan.Optimize.Overlap', '{0} overlaps {1}'), label, occupied.get(k))); return; }
                occupied.set(k, label);
            }
        };
        const wasInside = new Map(input.buildings.map(b => [b.key, inArea(b.x, b.y)]));

        for (const p of result.buildings) {
            const b = known.get(p.key);
            if (!b) { problems.push('Unknown building ' + p.key); continue; }
            seen.add(p.key);
            if (b.locked && (p.x !== b.x || p.y !== b.y)) problems.push(fmt(t('XPlan.Optimize.MovedLocked', '{0} was moved but must stay put'), b.name));
            if (wasInside.get(p.key) && !inArea(p.x, p.y)) problems.push(fmt(t('XPlan.Optimize.OutOfBounds', '{0} is outside the unlocked area'), b.name));
            occupy(p.x, p.y, b.width, b.height, b.name);
        }
        for (const k of result.unplaced || []) {
            if (seen.has(k)) problems.push('Building ' + k + ' is both placed and unplaced');
            if (known.get(k) && known.get(k).locked) problems.push(fmt(t('XPlan.Optimize.MovedLocked', '{0} was moved but must stay put'), known.get(k).name));
            seen.add(k);
        }
        for (const b of input.buildings) {
            if (!seen.has(b.key)) problems.push(fmt(t('XPlan.Optimize.Missing', '{0} is missing from the result'), b.name));
        }
        for (const s of result.streets) {
            occupy(s.x, s.y, s.size || 1, s.size || 1, t('XPlan.Optimize.Road', 'a road'));
        }
        return problems.slice(0, 10);
    }

    function applyResult(byKey, oldStreets, result) {
        const placed = new Set();
        for (const p of result.buildings) {
            const b = byKey.get(p.key);
            b.data.x = p.x;
            b.data.y = p.y;
            b.x = p.x * SIZE;
            b.y = p.y * SIZE;
            placed.add(b);
        }

        const unplaced = (result.unplaced || []).map(k => byKey.get(k)).filter(Boolean);
        for (const b of unplaced) {
            b.isSelected = false;
            b.x = 0;
            b.y = 0;
            state.storedBuildings.push(b);
        }

        // Keep the original road entities (and their skins) where a road stays.
        const reusable = new Map();
        for (const s of oldStreets) {
            const r = app.getBuildingTileRect(s);
            reusable.set(r.x + ',' + r.y + ',' + streetSize(s), s);
        }
        const metas = streetMetasBySize();
        const newStreets = [];
        for (const s of result.streets) {
            const size = s.size || 1;
            const old = reusable.get(s.x + ',' + s.y + ',' + size);
            if (old) { newStreets.push(old); continue; }
            const meta = metas.get(size) || metas.get(1);
            if (!meta) continue;
            newStreets.push(app.createRotatedBuilding(
                { cityentity_id: meta.id, type: 'street', x: s.x, y: s.y, era: state.currentEra },
                meta
            ));
        }

        state.mapBuildings = state.mapBuildings.filter(b => placed.has(b)).concat(newStreets);
        app.clearSelection();
        app.rebuildOccupiedTiles();
        app.redrawMap();
        app.updateStats();
        app.showStoredBuildings();
        app.autoSave();
        return unplaced;
    }

    // --- summary modal -----------------------------------------------------

    function groupNames(names) {
        const counts = new Map();
        for (const n of names) counts.set(n, (counts.get(n) || 0) + 1);
        return [...counts.entries()]
            .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
            .map(([n, c]) => (c > 1 ? c + '× ' : '') + n);
    }

    function el(tag, attrs, children) {
        const node = document.createElement(tag);
        Object.assign(node, attrs || {});
        for (const c of [].concat(children || [])) {
            node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
        }
        return node;
    }

    function listSection(title, names, cls) {
        if (!names.length) return null;
        return el('div', { className: 'opt-list ' + (cls || '') }, [
            el('div', { className: 'filter-title' }, title + ' (' + names.length + ')'),
            el('ul', {}, groupNames(names).map(n => el('li', {}, n)))
        ]);
    }

    function showSummary(s) {
        if (!dom.modal || !dom.summary) return;
        dom.summary.innerHTML = '';

        const saved = s.before.roadTiles - s.after.roadTiles;
        const headline = saved > 0
            ? fmt(t('XPlan.Optimize.Saved', 'Saved {0} road tiles ({1} → {2}).'), saved, s.before.roadTiles, s.after.roadTiles)
            : t('XPlan.Optimize.NoSavings', 'No roads could be removed without cutting a building off.');
        dom.summary.appendChild(el('p', { className: 'opt-headline' + (saved > 0 ? ' good' : '') }, headline));

        const rows = [
            [t('XPlan.Optimize.RoadTiles', 'Road tiles'), s.before.roadTiles, s.after.roadTiles, true],
            [t('XPlan.Optimize.RoadPieces', 'Road pieces'), s.before.roadPieces, s.after.roadPieces, true],
            [t('XPlan.Optimize.Disconnected', 'Not connected to town hall'), s.before.disconnected.length, s.after.disconnected.length, true],
            [t('XPlan.Optimize.Unreachable', 'Roads not reaching town hall (tiles)'), s.before.roadTilesUnreachable, s.after.roadTilesUnreachable, true],
            [t('XPlan.Optimize.OnMap', 'Buildings on the map'), s.before.onMap, s.after.onMap, false]
        ];
        const table = el('table', { className: 'opt-table' }, [
            el('tr', {}, ['', t('XPlan.Optimize.Before', 'Before'), t('XPlan.Optimize.After', 'After'), t('XPlan.Optimize.Change', 'Change')].map(h => el('th', {}, h)))
        ]);
        for (const [label, a, b, lowerIsBetter] of rows) {
            const d = b - a;
            const cls = d === 0 ? '' : ((d < 0) === lowerIsBetter ? 'good' : 'bad');
            table.appendChild(el('tr', {}, [
                el('td', {}, label), el('td', {}, String(a)), el('td', {}, String(b)),
                el('td', { className: cls }, d === 0 ? '–' : (d > 0 ? '+' : '') + d)
            ]));
        }
        dom.summary.appendChild(table);

        const check = s.after.hasTownHall && s.after.disconnected.length === 0
            ? el('p', { className: 'opt-check good' }, '✓ ' + t('XPlan.Optimize.CheckOk', 'Town hall check passed: every building that needs a road is connected.'))
            : el('p', { className: 'opt-check bad' }, '✗ ' + t('XPlan.Optimize.CheckFail', 'Town hall check: some buildings are not connected. They are outlined in red on the map.'));
        dom.summary.appendChild(check);

        const newlyCut = s.after.disconnectedNames.filter((n, i) => !s.before.disconnectedKeys.has(s.after.disconnected[i]));
        [
            listSection(t('XPlan.Optimize.Unplaced', 'Could not be placed, moved to the sidebar'), s.unplacedNames, 'bad'),
            listSection(t('XPlan.Optimize.NewlyCut', 'Cut off by the new layout'), newlyCut, 'bad'),
            listSection(t('XPlan.Optimize.StillCut', 'Not connected (before and after)'),
                s.after.disconnectedNames.filter((n, i) => s.before.disconnectedKeys.has(s.after.disconnected[i])), '')
        ].forEach(sec => sec && dom.summary.appendChild(sec));

        if (s.optimizerName === 'prune') {
            dom.summary.appendChild(el('p', { className: 'opt-note' },
                t('XPlan.Optimize.BasicNote', 'Basic mode: buildings stay where they are and roads nothing needs are removed. Rearranging buildings comes with the full optimizer.')));
        }

        dom.modal.classList.remove('hidden');
    }

    // --- button ------------------------------------------------------------

    function summarize(input, check) {
        const names = new Map(input.buildings.map(b => [b.key, b.name]));
        return {
            roadTiles: check.roadTiles,
            roadPieces: input.streets.length,
            roadTilesUnreachable: check.roadTilesUnreachable,
            hasTownHall: check.hasTownHall,
            disconnected: check.disconnected,
            disconnectedKeys: new Set(check.disconnected),
            disconnectedNames: check.disconnected.map(k => names.get(k)),
            onMap: input.buildings.length
        };
    }

    // rebuild: start from an empty map with the town hall kept exactly where it is.
    async function optimizeRoads(opts = {}) {
        const rebuild = !!(opts && opts.rebuild);
        if (running) return;
        const optimizer = window.FoeRoadOptimizer;
        if (!optimizer || !window.FoeRoadConnectivity) {
            app.notify({ level: 'error', title: t('XPlan.Optimize.Title', 'Optimize roads'), message: t('XPlan.Optimize.Unavailable', 'The optimizer did not load.') });
            return;
        }

        const { input, byKey } = buildInput(rebuild ? false : moveAllEnabled());
        if (!input.buildings.some(b => b.type === 'main_building')) {
            app.notify({ level: 'warn', title: t('XPlan.Optimize.Title', 'Optimize roads'), message: t('XPlan.RoadCheck.NoTownHallTitle', 'Roads only count when they connect to the town hall, and there is none on the map.') });
            return;
        }

        const oldStreets = state.mapBuildings.filter(isStreet);
        const before = summarize(input, window.FoeRoadConnectivity.check(input));

        running = true;
        if (dom.optimizeBtn) dom.optimizeBtn.disabled = true;
        if (dom.rebuildBtn) dom.rebuildBtn.disabled = true;
        app.loading.show(rebuild ? t('XPlan.Rebuild.Running', 'Rebuilding the city around the town hall…') : t('XPlan.Optimize.Running', 'Optimizing roads…'));
        let result;
        try {
            result = await optimizer.optimize(JSON.parse(JSON.stringify(input)), {
                timeLimitMs: rebuild ? REBUILD_TIME_LIMIT_MS : TIME_LIMIT_MS,
                start: rebuild ? 'empty' : (moveAllEnabled() ? 'scratch' : 'best'),
                onProgress: f => app.loading.step(Math.round(f * 100) + '%')
            });
        } catch (e) {
            console.error('Planner: optimizer failed:', e);
            app.loading.hide();
            app.notify({ level: 'error', title: t('XPlan.Optimize.Failed', 'Optimizing failed'), message: (e && e.message) || String(e) });
            return;
        } finally {
            running = false;
            if (dom.optimizeBtn) dom.optimizeBtn.disabled = false;
            if (dom.rebuildBtn) dom.rebuildBtn.disabled = false;
        }
        app.loading.hide();

        const problems = validateResult(input, result);
        if (problems.length) {
            app.notify({ level: 'error', title: t('XPlan.Optimize.Rejected', 'Layout not applied'), message: t('XPlan.Optimize.RejectedText', 'The optimizer returned a layout the game would not accept. Your city was not changed.'), items: problems });
            return;
        }

        const afterInput = {
            areas: input.areas,
            buildings: result.buildings.map(p => Object.assign({}, input.buildings.find(b => b.key === p.key), { x: p.x, y: p.y })),
            streets: result.streets
        };
        const after = summarize(afterInput, window.FoeRoadConnectivity.check(afterInput));

        app.pushSnapshot();
        const unplaced = applyResult(byKey, oldStreets, result);

        showSummary({ before, after, unplacedNames: unplaced.map(b => b.name), optimizerName: optimizer.name });
    }

    function bindRoadOptEvents() {
        if (dom.optimizeBtn) dom.optimizeBtn.addEventListener('click', () => optimizeRoads());
        if (dom.rebuildBtn) dom.rebuildBtn.addEventListener('click', () => optimizeRoads({ rebuild: true }));
        if (dom.noRoadBtn) dom.noRoadBtn.addEventListener('click', toggleNoRoad);
        if (dom.moveAll) {
            try { const v = localStorage.getItem(MOVE_ALL_KEY); if (v !== null) dom.moveAll.checked = v === '1'; } catch (e) { /* storage off */ }
            dom.moveAll.addEventListener('change', () => {
                try { localStorage.setItem(MOVE_ALL_KEY, dom.moveAll.checked ? '1' : '0'); } catch (e) { /* storage off */ }
            });
        }
        if (dom.badge) dom.badge.addEventListener('click', selectDisconnected);
        if (dom.keepBtn) dom.keepBtn.addEventListener('click', () => dom.modal.classList.add('hidden'));
        if (dom.undoBtn) dom.undoBtn.addEventListener('click', () => {
            dom.modal.classList.add('hidden');
            app.undo();
        });
    }

    app.updateRoadCheck = updateRoadCheck;
    app.drawRoadCheck = drawRoadCheck;
    app.optimizeRoads = optimizeRoads;
    app.toggleNoRoad = toggleNoRoad;
    app.buildRoadInput = buildInput;
    app.bindRoadOptEvents = bindRoadOptEvents;
})(window.PlannerApp);
