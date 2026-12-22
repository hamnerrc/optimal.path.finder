// A traced loop (see traceLoop) can cross itself where two roads it uses
// pass over each other (at an interchange: the shortest ways between its
// stops can take both roads). Then it has no proper inside, and can't be
// polished block by block. Each crossing is undone by replacing the shorter
// of the two ways round between the two crossing roads (those roads
// included) by the shortest path between its ends that doesn't use them.
// Returns the loop, untangled as far as that works (null stays null).
function untangleLoop(g, loop, rounds = 30) {
    if (!loop) return loop;
    const F = g.faces;
    let { edges, dirs } = loop;
    const tail = (k) => dirs[k] === 1 ? g.eFrom[edges[k]] : g.eTo[edges[k]];
    const head = (k) => dirs[k] === 1 ? g.eTo[edges[k]] : g.eFrom[edges[k]];
    for (let round = 0; round < rounds; round++) {
        // Two loop edges through the same crossing (virtual vertex).
        const at = new Map();
        let pair = null;
        for (let k = 0; k < edges.length && !pair; k++) {
            for (let p = F.eOff[edges[k]]; p < F.eOff[edges[k] + 1] && !pair; p++) {
                for (const v of [F.pFrom[p], F.pTo[p]]) {
                    if (v < g.N) continue;
                    const other = at.get(v);
                    if (other !== undefined && other !== k) {
                        pair = [other, k];
                        break;
                    }
                    at.set(v, k);
                }
            }
        }
        if (!pair) break;
        const [i, j] = pair, n = edges.length;
        // The two ways round: i…j, or j…i (wrapping), roads i and j in both.
        let inner = 0, total = 0;
        for (let k = 0; k < n; k++) {
            total += g.eLen[edges[k]];
            if (k >= i && k <= j) inner += g.eLen[edges[k]];
        }
        const outer = total - inner + g.eLen[edges[i]] + g.eLen[edges[j]];
        const [from, to, span] = inner <= outer ? [i, j, inner] : [j, i, outer];
        const banned = new Set([edges[i], edges[j]]);
        const path = shortestPathAvoiding(g, tail(from), head(to), banned, 4 * span + 2000);
        if (!path) break;
        // Splice: the path, then the kept way round.
        const keptEdges = [], keptDirs = [];
        for (let k = (to + 1) % n; k !== from; k = (k + 1) % n) {
            keptEdges.push(edges[k]);
            keptDirs.push(dirs[k]);
        }
        edges = path.edges.concat(keptEdges);
        dirs = path.dirs.concat(keptDirs);
        if (edges.length < 3) return loop;
    }
    // Counter-clockwise.
    let cross = 0;
    edges.forEach((e, k) => { cross += dirs[k] * g.eCross[e]; });
    if (cross < 0) return loop;
    return { edges, dirs };
}

// Shortest path from junction a to b on the merged edges, not using any
// edge in `banned` and no longer than `limit`: { edges, dirs } or null.
function shortestPathAvoiding(g, a, b, banned, limit) {
    const dist = new Map([[a, 0]]), prev = new Map();
    const heap = new MinHeap(256);
    heap.push(0, a);
    while (heap.size > 0) {
        const u = heap.pop();
        if (u === b) break;
        const du = dist.get(u);
        if (du > limit) return null;
        for (let k = g.adjOff[u]; k < g.adjOff[u + 1]; k++) {
            const e = g.adjEdge[k];
            if (banned.has(e)) continue;
            const v = g.eFrom[e] === u ? g.eTo[e] : g.eFrom[e];
            const dv = du + g.eLen[e];
            if (dv < (dist.get(v) ?? Infinity)) {
                dist.set(v, dv);
                prev.set(v, e);
                heap.push(dv, v);
            }
        }
    }
    if (!prev.has(b) && a !== b) return null;
    const edges = [], dirs = [];
    for (let v = b; v !== a;) {
        const e = prev.get(v);
        const u = g.eFrom[e] === v ? g.eTo[e] : g.eFrom[e];
        edges.push(e);
        dirs.push(g.eFrom[e] === u ? 1 : -1);
        v = u;
    }
    edges.reverse();
    dirs.reverse();
    return { edges, dirs };
}

// Small seeded random number generator, so runs are repeatable.
function mulberry32(seed) {
    return () => {
        seed |= 0;
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

// A loop of merged edges that follows a ring of points (counter-clockwise):
// shortest paths between the junctions nearest to points every `spacing`
// meters along it, with any detours that come back to the same junction cut
// out. Null if the roads don't connect.
function traceLoop(g, ring, nearest = junctionFinder(g), spacing = 300) {
    const { N, x, y, eFrom, eTo, adjOff, adjEdge } = g;
    const eLen = g.eRoute || g.eLen;
    const stops = [];
    for (let i = 0; i < ring.length; i++) {
        const a = ring[i], b = ring[(i + 1) % ring.length];
        const parts = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / spacing));
        for (let k = 0; k < parts; k++) {
            const n = nearest(a.x + (b.x - a.x) * k / parts, a.y + (b.y - a.y) * k / parts);
            if (stops[stops.length - 1] !== n) stops.push(n);
        }
    }
    if (stops.length > 1 && stops[0] === stops[stops.length - 1]) stops.pop();
    if (stops.length < 3) return null;

    const dist = new Float64Array(N).fill(Infinity);
    const prev = new Int32Array(N);
    const heap = new MinHeap(256);
    const touched = [];
    // Position of each junction on the walk's stack (below), or -1; and
    // whether it was passed long before (not just on a detour now).
    const pos = new Int32Array(N).fill(-1);
    const old = (v) => pos[v] >= 0 && pos[v] < nodes.length - SOLVER.traceRecent;
    // The shortest path between two junctions, or null if it's longer
    // than `limit` (avoiding junctions passed long before: see below).
    const route = (from, to, limit = Infinity, avoidOld = false) => {
        for (const v of touched) dist[v] = Infinity;
        touched.length = 0;
        heap.size = 0;
        dist[from] = 0;
        touched.push(from);
        heap.push(Math.sqrt((x[from] - x[to]) ** 2 + (y[from] - y[to]) ** 2), from);
        while (heap.size > 0) {
            if (heap.keys[0] > limit) return null;
            const u = heap.pop();
            if (u === to) break;
            for (let k = adjOff[u]; k < adjOff[u + 1]; k++) {
                const e = adjEdge[k];
                const v = eFrom[e] === u ? eTo[e] : eFrom[e];
                if (avoidOld && v !== to && old(v)) continue;
                const d = dist[u] + eLen[e];
                if (d < dist[v]) {
                    if (dist[v] === Infinity) touched.push(v);
                    dist[v] = d;
                    prev[v] = e;
                    heap.push(d + Math.sqrt((x[v] - x[to]) ** 2 + (y[v] - y[to]) ** 2), v);
                }
            }
        }
        if (dist[to] === Infinity) return null;
        const path = [];
        for (let v = to; v !== from;) {
            const e = prev[v];
            path.push(e);
            v = eFrom[e] === v ? eTo[e] : eFrom[e];
        }
        return path.reverse();
    };

    // Walk the stops, keeping a stack of (junction, edge in); coming back to
    // a junction already on the stack cuts out everything since (a detour
    // out and back). Near the end, coming back to a junction from the first
    // half closes the ring there instead, and the start of the stack before
    // it is dropped.
    let nodes = [stops[0]], edges = [];
    pos[stops[0]] = 0;
    // (Where the roads along the line are broken, e.g. a road missing from
    // the tiles for a stretch, the way to the next stop can be a detour all
    // the way round the corridor, which would undo the whole walk: then
    // later stops, up to gapM further on, are tried instead. And where the
    // line comes back close to itself, the way on shouldn't run through
    // junctions passed long before, nor head for one, which would cut out
    // everything since: until near the end, where that closes the ring.)
    const detour = (from, to) => SOLVER.traceDetour * Math.hypot(x[from] - x[to], y[from] - y[to]) + SOLVER.traceGapM;
    walk: for (let i = 0; i < stops.length; i++) {
        const from = nodes[nodes.length - 1];
        const closing = i >= 0.9 * stops.length;
        const usable = (t) => closing || t >= stops.length || !old(stops[t]);
        let next = i + 1;
        while (!usable(next)) next++;
        let path = route(from, stops[next % stops.length], detour(from, stops[next % stops.length]), !closing);
        while (!path && next < stops.length) {
            next++;
            if (!usable(next)) continue;
            const to = stops[next % stops.length];
            if (Math.hypot(x[from] - x[to], y[from] - y[to]) > SOLVER.traceGapM) break;
            path = route(from, to, detour(from, to), !closing);
        }
        if (!path) {
            next = i + 1;
            path = route(from, stops[next % stops.length]);
        }
        if (!path) return null;
        i = next - 1;
        for (const e of path) {
            const u = nodes[nodes.length - 1];
            const v = eFrom[e] === u ? eTo[e] : eFrom[e];
            if (pos[v] >= 0) {
                const j = pos[v];
                if ((j === 0 && i === stops.length - 1) || (i >= 0.9 * stops.length && j < nodes.length / 2)) {
                    edges.push(e);
                    nodes = nodes.slice(j);
                    edges = edges.slice(j);
                    break walk;
                }
                // (A cut of a third of the way so far is no detour: the roads
                // are broken here, and following them would collapse the
                // loop to a small one.)
                if (nodes.length - 1 - j > Math.max(SOLVER.traceCutMin, nodes.length / 3)) return null;
                while (nodes.length - 1 > j) {
                    pos[nodes.pop()] = -1;
                    edges.pop();
                }
                continue;
            }
            pos[v] = nodes.length;
            nodes.push(v);
            edges.push(e);
        }
    }
    if (edges.length < 3 || nodes.length !== edges.length) return null;
    const dirs = edges.map((e, i) => eFrom[e] === nodes[i] ? 1 : -1);
    // Counter-clockwise.
    let cross = 0;
    edges.forEach((e, i) => { cross += dirs[i] * g.eCross[e]; });
    if (cross < 0) {
        edges.reverse();
        dirs.reverse();
        for (let i = 0; i < dirs.length; i++) dirs[i] = -dirs[i];
    }
    return { edges, dirs };
}

// Each vertex's position along a reference loop (a ring of points): the
// distance along it to the nearest point, measured on a copy smoothed
// `smooth` times so that positions change gradually around its corners.
function positionsAlong(faces, ring, smooth = 3) {
    // Points closer together than 1/4000 of the way round add nothing.
    let around = 0;
    for (let i = 0; i < ring.length; i++) around += Math.hypot(ring[(i + 1) % ring.length].x - ring[i].x, ring[(i + 1) % ring.length].y - ring[i].y);
    let pts = [ring[0]];
    for (const p of ring) {
        const q = pts[pts.length - 1];
        if (Math.hypot(p.x - q.x, p.y - q.y) >= around / 4000) pts.push(p);
    }
    for (let pass = 0; pass < smooth; pass++) {
        // Chaikin corner cutting.
        const next = [];
        for (let i = 0; i < pts.length; i++) {
            const a = pts[i], b = pts[(i + 1) % pts.length];
            next.push({ x: 0.75 * a.x + 0.25 * b.x, y: 0.75 * a.y + 0.25 * b.y }, { x: 0.25 * a.x + 0.75 * b.x, y: 0.25 * a.y + 0.75 * b.y });
        }
        pts = next;
    }
    const n = pts.length;
    const cum = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) cum[i + 1] = cum[i] + Math.hypot(pts[(i + 1) % n].x - pts[i].x, pts[(i + 1) % n].y - pts[i].y);
    // Segments by grid cell (each listed in every cell its box overlaps).
    const { V, vX, vY } = faces;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const extend = (x, y) => {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
    };
    for (const p of pts) extend(p.x, p.y);
    for (let v = 0; v < V; v++) extend(vX[v], vY[v]);
    const CELL = Math.max(200, cum[n] / 1000, Math.sqrt((maxX - minX) * (maxY - minY) / 4e6));
    const W = Math.floor((maxX - minX) / CELL) + 1, H = Math.floor((maxY - minY) / CELL) + 1;
    const cellX = (x) => Math.floor((x - minX) / CELL), cellY = (y) => Math.floor((y - minY) / CELL);
    const eachCell = (i, fn) => {
        const a = pts[i], b = pts[(i + 1) % n];
        for (let cy = cellY(Math.min(a.y, b.y)); cy <= cellY(Math.max(a.y, b.y)); cy++) {
            for (let cx = cellX(Math.min(a.x, b.x)); cx <= cellX(Math.max(a.x, b.x)); cx++) fn(cy * W + cx);
        }
    };
    const segOff = new Int32Array(W * H + 1);
    for (let i = 0; i < n; i++) eachCell(i, c => segOff[c + 1]++);
    for (let c = 0; c < W * H; c++) segOff[c + 1] += segOff[c];
    const segList = new Int32Array(segOff[W * H]), fill = segOff.slice(0, W * H);
    for (let i = 0; i < n; i++) eachCell(i, c => { segList[fill[c]++] = i; });

    let projT = 0;
    const segDist2 = (i, px, py) => {
        const a = pts[i], b = pts[(i + 1) % n];
        const ex = b.x - a.x, ey = b.y - a.y, len2 = ex * ex + ey * ey;
        projT = len2 > 0 ? Math.max(0, Math.min(1, ((px - a.x) * ex + (py - a.y) * ey) / len2)) : 0;
        return (a.x + projT * ex - px) ** 2 + (a.y + projT * ey - py) ** 2;
    };
    // Calls fn(segment) for the segments in cells up to `reach` from cell
    // (cx, cy) (some more than once); false if there were none.
    const near = (cx, cy, reach, fn) => {
        const rings = Math.ceil(reach / CELL) + 1;
        let any = false;
        // (Far from a short ring, all of it: fewer than the cells.)
        if ((2 * rings + 1) ** 2 > n) {
            for (let i = 0; i < n; i++) fn(i);
            return n > 0;
        }
        for (let gy = Math.max(0, cy - rings); gy <= Math.min(H - 1, cy + rings); gy++) {
            for (let gx = Math.max(0, cx - rings); gx <= Math.min(W - 1, cx + rings); gx++) {
                const c = gy * W + gx;
                for (let k = segOff[c]; k < segOff[c + 1]; k++) {
                    any = true;
                    fn(segList[k]);
                }
            }
        }
        return any;
    };
    // Per grid cell, the segments that can be nearest to some point in it:
    // within d + 2h of its centre, where d is the distance from the centre
    // to the nearest segment and h half the cell's diagonal.
    const candOff = new Int32Array(W * H).fill(-1), candLen = new Int32Array(W * H);
    let cand = new Int32Array(1024), candCount = 0;
    const stamp = new Int32Array(n).fill(-1);
    const candidates = (cx, cy) => {
        const c = cy * W + cx;
        if (candOff[c] >= 0) return c;
        const mx = minX + (cx + 0.5) * CELL, my = minY + (cy + 0.5) * CELL;
        let d = Infinity;
        for (let reach = CELL; ; reach *= 2) {
            const any = near(cx, cy, reach, i => { d = Math.min(d, segDist2(i, mx, my)); });
            const all = (2 * Math.ceil(reach / CELL) + 3) ** 2 > n;
            if ((any && (all || reach * reach >= d)) || reach > 2 * (W + H) * CELL) break;
        }
        const limit = Math.sqrt(d) + CELL * Math.SQRT2;
        candOff[c] = candCount;
        near(cx, cy, limit, i => {
            if (stamp[i] === c || segDist2(i, mx, my) > limit * limit) return;
            stamp[i] = c;
            if (candCount === cand.length) {
                const grown = new Int32Array(2 * cand.length);
                grown.set(cand);
                cand = grown;
            }
            cand[candCount++] = i;
        });
        candLen[c] = candCount - candOff[c];
        return c;
    };
    const order = new Float64Array(V);
    for (let v = 0; v < V; v++) {
        const px = vX[v], py = vY[v];
        const c = candidates(cellX(px), cellY(py));
        let best = Infinity, at = 0;
        for (let k = candOff[c]; k < candOff[c] + candLen[c]; k++) {
            const i = cand[k];
            const d = segDist2(i, px, py);
            if (d < best) {
                best = d;
                at = cum[i] + projT * (cum[i + 1] - cum[i]);
            }
        }
        order[v] = at;
    }
    return { order, period: cum[n] };
}

// Point i of an evenly spread 3D sequence in [0, 1)³ (Roberts' R3).
// Whether junction n of the planar map has roads both ahead of it and
// behind it, going round `center` counter-clockwise: a loop round the
// centre can only start (and end) at such a junction (see sweepLoop). On a
// road running toward the centre, with every other road at the junction
// leaving forward, it can't.
function straddles(F, n, center) {
    const a0 = Math.atan2(F.vY[n] - center.y, F.vX[n] - center.x);
    let ahead = false, behind = false;
    for (let k = F.vOff[n]; k < F.vOff[n + 1]; k++) {
        const p = F.vPiece[k], w = F.pFrom[p] === n ? F.pTo[p] : F.pFrom[p];
        const d = Math.sin(Math.atan2(F.vY[w] - center.y, F.vX[w] - center.x) - a0);
        if (d > 0) ahead = true;
        else if (d < 0) behind = true;
    }
    return ahead && behind;
}

// Whether (x, y) is inside a polygon of {x, y} points (even-odd rule).
function insideRing(ring, x, y) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const a = ring[i], b = ring[j];
        if ((a.y > y) !== (b.y > y) && x < a.x + (y - a.y) * (b.x - a.x) / (b.y - a.y)) inside = !inside;
    }
    return inside;
}

function r3(i) {
    const phi = 1.2207440846057596;
    return [(0.5 + i / phi) % 1, (0.5 + i / phi ** 2) % 1, (0.5 + i / phi ** 3) % 1];
}

// Where a ray from `from` at angle phi last leaves the outline, pulled
// toward `from` by `scale`.
function outlinePoint(outline, from, phi, scale) {
    const dx = Math.cos(phi), dy = Math.sin(phi);
    let far = 0;
    for (let i = 0; i < outline.length; i++) {
        const a = outline[i], b = outline[(i + 1) % outline.length];
        const ex = b.x - a.x, ey = b.y - a.y;
        const den = dx * ey - dy * ex;
        if (den === 0) continue;
        const t = ((a.x - from.x) * ey - (a.y - from.y) * ex) / den;
        const u = ((a.x - from.x) * dy - (a.y - from.y) * dx) / den;
        if (t > far && u >= 0 && u <= 1) far = t;
    }
    return { x: from.x + dx * far * scale, y: from.y + dy * far * scale };
}

// The vertices of a loop of merged edges in order, with every split along
// its roads (so the points follow the roads closely).
function loopPoints(g, edges, dirs) {
    const { vX, vY, pFrom, pTo, eOff } = g.faces;
    const pts = [];
    edges.forEach((e, i) => {
        if (dirs[i] === 1) for (let p = eOff[e]; p < eOff[e + 1]; p++) pts.push({ x: vX[pFrom[p]], y: vY[pFrom[p]] });
        else for (let p = eOff[e + 1] - 1; p >= eOff[e]; p--) pts.push({ x: vX[pTo[p]], y: vY[pTo[p]] });
    });
    return pts;
}

function loopCentroid(g, edges, dirs) {
    return polygonCentroidXY(edges.map((e, i) => {
        const n = dirs[i] === 1 ? g.eFrom[e] : g.eTo[e];
        return { x: g.x[n], y: g.y[n] };
    }));
}
