'use strict';

/*
 * "Export PDF": saves the current plan as a print-quality PDF that can be
 * shared with someone who does not have the extension.
 *
 * Page 1: header (plan, player, date), road summary, legend and the whole
 *         city map with building names, roads and the unlocked area.
 * Page 2+: list of every building on the map, grouped by name.
 *
 * Each page is rendered to a canvas at high resolution and embedded as a
 * lossless (Flate) image, so names in any language render exactly as in the
 * planner. The PDF file itself is written by hand: no library needed.
 */

window.PlannerApp = window.PlannerApp || {};

(function (app) {
    const state = app.state;
    const SIZE = 30;
    const t = (k, f) => (app.t ? app.t(k, f) : f);
    const fmt = (s, ...a) => String(s).replace(/\{(\d+)\}/g, (m, i) => (a[i] !== undefined ? a[i] : m));

    // Resolution: tile size in pixels on the page image. Capped so that huge
    // cities stay within canvas and memory limits.
    const MAX_TILE_PX = 72;      // ~ 3.4 mm per tile on an A3-wide page at 300 dpi
    const MAX_MAP_PX = 6000;     // longest map side in pixels
    const PAGE_W_PT = 1191;      // A3 long side in points; height follows content
    const LIST_W_PX = 2480;      // A4 width at 300 dpi
    const LIST_H_PX = 3508;

    const FONT = 'Arial, Helvetica, sans-serif';

    // --- data ----------------------------------------------------------------

    function isStreet(b) { return b.meta && b.meta.type === 'street'; }

    function tilesOf(meta) {
        const d = app.getMetaSize ? app.getMetaSize(meta) : { width: 1, height: 1 };
        return (d.width || 1) * (d.height || 1);
    }

    function originalRoadTiles() {
        let n = 0, found = false;
        for (const e of Object.values(state.cityData || {})) {
            if (!e || e.type !== 'street') continue;
            const meta = app.getMeta ? app.getMeta(e.cityentity_id) : null;
            n += meta ? tilesOf(meta) : 1;
            found = true;
        }
        return found ? n : null;
    }

    function unlockedTiles() {
        let n = 0;
        for (const a of state.mapData || []) n += (a.width || 0) * (a.length || 0);
        return n;
    }

    function collectSummary() {
        const roads = state.mapBuildings.filter(isStreet);
        let roadTiles = 0;
        for (const r of roads) roadTiles += tilesOf(r.meta);

        let check = null;
        if (window.FoeRoadConnectivity && app.buildRoadInput) {
            try { check = window.FoeRoadConnectivity.check(app.buildRoadInput().input); } catch (e) { check = null; }
        }
        if (check && typeof check.roadTiles === 'number') roadTiles = check.roadTiles;

        const buildings = state.mapBuildings.filter(b => !isStreet(b));
        let usedTiles = 0;
        for (const b of state.mapBuildings) usedTiles += (b.width / SIZE) * (b.height / SIZE);

        return {
            planName: state.planName || '',
            playerName: state.playerName || '',
            date: new Date(),
            original: originalRoadTiles(),
            roadTiles,
            roadPieces: roads.length,
            buildings: buildings.length,
            needRoad: buildings.filter(b => (b.streetReq || 0) > 0).length,
            disconnected: check ? check.disconnected.length : null,
            hasTownHall: check ? check.hasTownHall : buildings.some(b => b.meta.type === 'main_building'),
            unlocked: unlockedTiles(),
            freeTiles: Math.max(0, unlockedTiles() - usedTiles),
            population: app.calculatePopulation ? app.calculatePopulation() : null
        };
    }

    function buildingList() {
        const groups = new Map();
        for (const b of state.mapBuildings) {
            if (isStreet(b)) continue;
            const dims = app.getMetaSize(b.meta);
            const key = b.displayName + '|' + dims.height + 'x' + dims.width;
            const g = groups.get(key) || { name: b.displayName, size: dims.height + 'x' + dims.width, count: 0, fill: b.fill, stroke: b.stroke, road: b.streetReq || 0 };
            g.count++;
            groups.set(key, g);
        }
        return [...groups.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    }

    // --- page rendering ------------------------------------------------------

    function legendItems() {
        return [
            ['#ffb300', '#ffb300', t('XPlan.Pdf.TownHall', 'Town hall')],
            ['#7abaff', '#219eff', t('XPlan.Type.Residential', 'Residential')],
            ['#416dff', '#2732ff', t('XPlan.Type.Production', 'Production')],
            ['#7d2a4d', '#6a2a3a', t('XPlan.Pdf.Goods', 'Goods')],
            ['#e6542f', '#af3d2b', t('XPlan.Type.GreatBuilding', 'Great building')],
            ['#fff', '#888', t('XPlan.Type.Military', 'Military')],
            ['#793bc9', '#3d2783', t('XPlan.Pdf.NoRoad', 'Needs no road')],
            ['#888', '#888', t('XPlan.Pdf.Road', 'Road')],
            ['#fffead', '#cbca4a', t('XPlan.Pdf.Free', 'Free tile')]
        ];
    }

    function summaryLines(s) {
        const lines = [];
        if (s.original !== null && s.original !== s.roadTiles) {
            const saved = s.original - s.roadTiles;
            lines.push({
                big: true,
                text: saved > 0
                    ? fmt(t('XPlan.Pdf.RoadsSaved', 'Road tiles: {0} in the city now → {1} in this plan ({2} fewer)'), s.original, s.roadTiles, saved)
                    : fmt(t('XPlan.Pdf.RoadsMore', 'Road tiles: {0} in the city now → {1} in this plan ({2} more)'), s.original, s.roadTiles, -saved)
            });
        } else {
            lines.push({ big: true, text: fmt(t('XPlan.Pdf.Roads', 'Road tiles in this plan: {0}'), s.roadTiles) });
        }

        if (s.disconnected !== null && s.hasTownHall) {
            lines.push(s.disconnected === 0
                ? { ok: true, text: t('XPlan.Pdf.AllConnected', 'Every building that needs a road is connected to the town hall.') }
                : { bad: true, text: fmt(t('XPlan.Pdf.NotConnected', '{0} buildings are not connected to the town hall (outlined in red).'), s.disconnected) });
        }

        const parts = [
            fmt(t('XPlan.Pdf.Buildings', '{0} buildings'), s.buildings),
            fmt(t('XPlan.Pdf.RoadPieces', '{0} road pieces'), s.roadPieces),
            fmt(t('XPlan.Pdf.Unlocked', '{0} unlocked tiles, {1} free'), s.unlocked, s.freeTiles)
        ];
        if (s.population !== null) parts.push(fmt(t('XPlan.Pdf.Population', 'population {0}'), s.population));
        lines.push({ text: parts.join('  ·  ') });
        return lines;
    }

    function withCleanSelection(fn) {
        const selected = state.mapBuildings.filter(b => b.isSelected);
        for (const b of selected) b.isSelected = false;
        try { return fn(); } finally { for (const b of selected) b.isSelected = true; }
    }

    function drawMapInto(ctx, scale, ox, oy) {
        const bounds = app.getMapBoundsPx();
        ctx.save();
        ctx.translate(ox, oy);
        ctx.scale(scale, scale);
        if (state.rotated) ctx.transform(0, 1, -1, 0, bounds.height, 0);

        ctx.textBaseline = 'middle';
        ctx.textAlign = 'center';
        ctx.font = state.font;
        ctx.lineWidth = 1;

        for (const exp of state.mapData || []) app.drawExpansion(exp, ctx);

        withCleanSelection(() => {
            for (const b of state.mapBuildings) b.draw(ctx);
        });
        if (app.drawRoadCheck) app.drawRoadCheck(ctx);
        ctx.restore();
    }

    function wrapText(ctx, text, maxW) {
        const words = String(text).split(' ');
        const out = [];
        let line = '';
        for (const w of words) {
            const next = line ? line + ' ' + w : w;
            if (line && ctx.measureText(next).width > maxW) { out.push(line); line = w; } else line = next;
        }
        if (line) out.push(line);
        return out;
    }

    function renderMapPage(summary) {
        const bounds = app.getMapBoundsPx();
        const mapW = state.rotated ? bounds.height : bounds.width;
        const mapH = state.rotated ? bounds.width : bounds.height;
        if (!mapW || !mapH) throw new Error(t('XPlan.Pdf.NoMap', 'There is no city map to export.'));

        const tilePx = Math.min(MAX_TILE_PX, Math.floor(MAX_MAP_PX * SIZE / Math.max(mapW, mapH)));
        const scale = tilePx / SIZE;
        const mapPxW = Math.round(mapW * scale);
        const mapPxH = Math.round(mapH * scale);

        // Header scales with the map so text has the same physical size.
        const pageW = Math.max(mapPxW + 2 * Math.round(mapPxW * 0.04), 2400);
        const u = pageW / 1000;                 // layout unit
        const margin = Math.round(40 * u);

        const measure = document.createElement('canvas').getContext('2d');
        const titleSize = Math.round(30 * u), bigSize = Math.round(20 * u), textSize = Math.round(15 * u);
        const lines = summaryLines(summary);

        measure.font = '600 ' + bigSize + 'px ' + FONT;
        const textW = pageW - 2 * margin;
        const wrapped = lines.map(l => {
            measure.font = (l.big ? '600 ' + bigSize : textSize) + 'px ' + FONT;
            return wrapText(measure, l.text, textW).map(s => Object.assign({}, l, { text: s }));
        }).flat();

        const legend = legendItems();
        let headerH = margin + titleSize * 1.2 + textSize * 1.6;
        for (const l of wrapped) headerH += (l.big ? bigSize : textSize) * 1.5;
        headerH += textSize * 2.6 + margin * 0.6;
        headerH = Math.round(headerH);

        const pageH = headerH + mapPxH + margin * 2 + textSize * 2;
        const canvas = document.createElement('canvas');
        canvas.width = pageW;
        canvas.height = Math.round(pageH);
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        // Header
        let y = margin;
        ctx.textBaseline = 'top';
        ctx.textAlign = 'left';
        ctx.fillStyle = '#111';
        ctx.font = '700 ' + titleSize + 'px ' + FONT;
        ctx.fillText(summary.planName || t('XPlan.Pdf.Untitled', 'City plan'), margin, y);
        y += titleSize * 1.2;

        ctx.font = textSize + 'px ' + FONT;
        ctx.fillStyle = '#555';
        const sub = [summary.playerName, summary.date.toLocaleDateString()].filter(Boolean).join('  ·  ');
        ctx.fillText(sub, margin, y);
        y += textSize * 1.6;

        for (const l of wrapped) {
            const sz = l.big ? bigSize : textSize;
            ctx.font = (l.big ? '600 ' + sz : sz) + 'px ' + FONT;
            ctx.fillStyle = l.bad ? '#c62828' : l.ok ? '#2e7d32' : '#222';
            ctx.fillText(l.text, margin, y);
            y += sz * 1.5;
        }

        // Legend
        y += textSize * 0.6;
        ctx.font = textSize + 'px ' + FONT;
        ctx.textBaseline = 'middle';
        let x = margin;
        const sw = textSize * 1.1;
        for (const [fill, stroke, label] of legend) {
            const w = sw + textSize * 0.5 + ctx.measureText(label).width + textSize * 1.4;
            if (x + w > pageW - margin) { x = margin; y += textSize * 1.6; }
            ctx.fillStyle = fill;
            ctx.fillRect(x, y, sw, sw);
            ctx.strokeStyle = stroke;
            ctx.lineWidth = Math.max(1, u);
            ctx.strokeRect(x, y, sw, sw);
            ctx.fillStyle = '#222';
            ctx.fillText(label, x + sw + textSize * 0.5, y + sw / 2);
            x += w;
        }

        // Map, centered
        const mapX = Math.round((pageW - mapPxW) / 2);
        const mapY = headerH;
        drawMapInto(ctx, scale, mapX, mapY);

        // Footer
        ctx.textBaseline = 'top';
        ctx.textAlign = 'left';
        ctx.font = Math.round(textSize * 0.8) + 'px ' + FONT;
        ctx.fillStyle = '#888';
        ctx.fillText(t('XPlan.Pdf.Footer', 'Made with the Forge Hammer City Planner'), margin, mapY + mapPxH + margin);

        return canvas;
    }

    function renderListPages(list) {
        const pages = [];
        if (!list.length) return pages;
        const margin = 160, rowH = 64, size = 38;
        const perPage = Math.floor((LIST_H_PX - 2 * margin - 140) / rowH);

        for (let start = 0; start < list.length; start += perPage) {
            const canvas = document.createElement('canvas');
            canvas.width = LIST_W_PX;
            canvas.height = LIST_H_PX;
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = '#fff';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.textBaseline = 'middle';

            let y = margin;
            ctx.fillStyle = '#111';
            ctx.font = '700 56px ' + FONT;
            ctx.fillText(t('XPlan.Pdf.BuildingList', 'Buildings on the map'), margin, y);
            y += 110;

            ctx.font = '600 ' + size + 'px ' + FONT;
            ctx.fillStyle = '#666';
            ctx.fillText(t('XPlan.Pdf.Count', 'Count'), margin, y);
            ctx.fillText(t('XPlan.Pdf.Name', 'Building'), margin + 280, y);
            ctx.textAlign = 'right';
            ctx.fillText(t('XPlan.Pdf.Size', 'Size'), LIST_W_PX - margin - 200, y);
            ctx.fillText(t('XPlan.Pdf.RoadCol', 'Road'), LIST_W_PX - margin, y);
            ctx.textAlign = 'left';
            y += rowH;

            const rows = list.slice(start, start + perPage);
            rows.forEach((r, i) => {
                if (i % 2 === 0) {
                    ctx.fillStyle = '#f4f4f4';
                    ctx.fillRect(margin - 20, y - rowH / 2, LIST_W_PX - 2 * margin + 40, rowH);
                }
                ctx.fillStyle = r.fill;
                ctx.fillRect(margin + 180, y - 18, 36, 36);
                ctx.strokeStyle = r.stroke;
                ctx.lineWidth = 3;
                ctx.strokeRect(margin + 180, y - 18, 36, 36);

                ctx.fillStyle = '#111';
                ctx.font = size + 'px ' + FONT;
                ctx.fillText(r.count + '×', margin, y);
                let name = r.name;
                const maxW = LIST_W_PX - 2 * margin - 280 - 420;
                while (ctx.measureText(name).width > maxW && name.length > 4) name = name.slice(0, -2);
                if (name !== r.name) name = name.slice(0, -1) + '…';
                ctx.fillText(name, margin + 280, y);
                ctx.textAlign = 'right';
                ctx.fillText(r.size, LIST_W_PX - margin - 200, y);
                ctx.fillText(r.road > 1 ? '2' : r.road > 0 ? '1' : '–', LIST_W_PX - margin, y);
                ctx.textAlign = 'left';
                y += rowH;
            });
            pages.push(canvas);
        }
        return pages;
    }

    // --- PDF writer ----------------------------------------------------------

    async function deflate(bytes) {
        const cs = new CompressionStream('deflate');
        const stream = new Blob([bytes]).stream().pipeThrough(cs);
        return new Uint8Array(await new Response(stream).arrayBuffer());
    }

    async function canvasToImage(canvas) {
        const w = canvas.width, h = canvas.height;
        if (typeof CompressionStream === 'function') {
            // Lossless: raw RGB rows, Flate-compressed. Done in strips to keep memory down.
            const ctx = canvas.getContext('2d');
            const rgb = new Uint8Array(w * h * 3);
            const strip = 256;
            for (let y0 = 0; y0 < h; y0 += strip) {
                const sh = Math.min(strip, h - y0);
                const px = ctx.getImageData(0, y0, w, sh).data;
                let o = y0 * w * 3;
                for (let i = 0; i < px.length; i += 4) {
                    rgb[o++] = px[i]; rgb[o++] = px[i + 1]; rgb[o++] = px[i + 2];
                }
            }
            return { w, h, filter: 'FlateDecode', data: await deflate(rgb) };
        }
        const blob = await new Promise(res => canvas.toBlob(res, 'image/jpeg', 0.95));
        if (!blob) throw new Error('Could not encode the page image.');
        return { w, h, filter: 'DCTDecode', data: new Uint8Array(await blob.arrayBuffer()) };
    }

    function pdfString(s) {
        // PDF text string as UTF-16BE hex, so any language survives in the metadata.
        let hex = 'FEFF';
        for (let i = 0; i < s.length; i++) hex += s.charCodeAt(i).toString(16).padStart(4, '0');
        return '<' + hex.toUpperCase() + '>';
    }

    function buildPdf(images, title) {
        const enc = new TextEncoder();
        const chunks = [];
        const offsets = [];
        let length = 0;
        const push = (part) => {
            const bytes = typeof part === 'string' ? enc.encode(part) : part;
            chunks.push(bytes);
            length += bytes.length;
        };
        const obj = (id, body, stream) => {
            offsets[id] = length;
            push(id + ' 0 obj\n' + body);
            if (stream) {
                push('\nstream\n');
                push(stream);
                push('\nendstream');
            }
            push('\nendobj\n');
        };

        push('%PDF-1.4\n');
        push(new Uint8Array([0x25, 0xE2, 0xE3, 0xCF, 0xD3, 0x0A]));

        // 1 catalog, 2 pages, 3 info, then 3 objects per page: page, content, image
        const pageIds = images.map((_, i) => 4 + i * 3);
        obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
        obj(2, '<< /Type /Pages /Kids [' + pageIds.map(id => id + ' 0 R').join(' ') + '] /Count ' + images.length + ' >>');
        obj(3, '<< /Title ' + pdfString(title) + ' /Producer (Forge Hammer City Planner) >>');

        images.forEach((img, i) => {
            const pageId = pageIds[i], contentId = pageId + 1, imageId = pageId + 2;
            // First page: A3-long-side wide; list pages: A4. Height keeps the aspect ratio.
            const wPt = i === 0 ? PAGE_W_PT : 595.28;
            const hPt = +(wPt * img.h / img.w).toFixed(2);
            const content = 'q ' + wPt + ' 0 0 ' + hPt + ' 0 0 cm /Im0 Do Q';
            obj(pageId, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + wPt + ' ' + hPt + '] ' +
                '/Resources << /XObject << /Im0 ' + imageId + ' 0 R >> >> /Contents ' + contentId + ' 0 R >>');
            obj(contentId, '<< /Length ' + content.length + ' >>', enc.encode(content));
            obj(imageId, '<< /Type /XObject /Subtype /Image /Width ' + img.w + ' /Height ' + img.h +
                ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /' + img.filter + ' /Length ' + img.data.length + ' >>', img.data);
        });

        const total = 4 + images.length * 3;
        const xref = length;
        let x = 'xref\n0 ' + total + '\n0000000000 65535 f \n';
        for (let id = 1; id < total; id++) x += String(offsets[id]).padStart(10, '0') + ' 00000 n \n';
        push(x);
        push('trailer\n<< /Size ' + total + ' /Root 1 0 R /Info 3 0 R >>\nstartxref\n' + xref + '\n%%EOF\n');

        return new Blob(chunks, { type: 'application/pdf' });
    }

    // --- entry point ---------------------------------------------------------

    async function renderPdfBlob() {
        const summary = collectSummary();
        const canvases = [renderMapPage(summary)].concat(renderListPages(buildingList()));
        const images = [];
        for (const c of canvases) {
            images.push(await canvasToImage(c));
            c.width = c.height = 0; // free memory early
        }
        return buildPdf(images, summary.planName || t('XPlan.Pdf.Untitled', 'City plan'));
    }

    function filenameFor() {
        const base = String(state.planName || 'city-plan').trim()
            .replace(/[^a-z0-9_\- ]+/gi, '').replace(/\s+/g, '-').slice(0, 60) || 'city-plan';
        return base + '.pdf';
    }

    let busy = false;
    async function exportToPdf() {
        if (busy) return;
        if (!state.mapBuildings.length && !(state.mapData && state.mapData.length)) {
            app.notify && app.notify({ level: 'warn', title: t('XPlan.Pdf.Title', 'Export PDF'), message: t('XPlan.Pdf.NoMap', 'There is no city map to export.') });
            return;
        }
        busy = true;
        if (app.loading) app.loading.show(t('XPlan.Pdf.Running', 'Creating PDF…'));
        // Let the overlay paint before the heavy work starts.
        await new Promise(r => setTimeout(r, 30));
        try {
            const blob = await renderPdfBlob();
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = filenameFor();
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            setTimeout(() => URL.revokeObjectURL(url), 10000);
        } catch (e) {
            console.error('Planner: PDF export failed:', e);
            if (app.notify) app.notify({ level: 'error', title: t('XPlan.Pdf.Failed', 'Could not create the PDF'), message: (e && e.message) || String(e) });
        } finally {
            if (app.loading) app.loading.hide();
            busy = false;
        }
    }

    function bindPdfEvents() {
        const btn = document.getElementById('exportPdf');
        if (btn) btn.addEventListener('click', (e) => { e.preventDefault(); exportToPdf(); });
    }

    app.exportToPdf = exportToPdf;
    app.renderPdfBlob = renderPdfBlob;
    app.bindPdfEvents = bindPdfEvents;
})(window.PlannerApp);
