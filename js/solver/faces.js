// The faces (blocks) of the road map. Roads that cross without a junction
// (bridges, tunnels) are first split at the crossing by a "virtual" vertex,
// so the map is planar; a loop may pass straight through a virtual vertex
// but not turn there. The pieces between vertices keep their order along
// their merged edge.
//
// lines[e]: merged edge e's road geometry, [x, y, x, y, …] from eFrom to eTo.
// target: area mode outline (local meters), to precompute how much of the
// target each face covers.
//
// Returns typed arrays (see FacePolish):
//   V, vX, vY             vertices: junctions 0…N−1, then virtual ones
//   P, pFrom, pTo, pLen   pieces
//   pCut, vCut            piece ends made by a split (bit 1: from, 2: to),
//                         and vertices that have such ends
//   vMain                 vertices of the biggest 2-connected part
//   pEdge                 merged edge of each piece; pieces of edge e are
//                         ePiece[eOff[e]…eOff[e+1]) in order from eFrom
//   vOff, vPiece          pieces at each vertex
//   F, hFace              faces; half-edge 2p runs along piece p, 2p+1 back,
//                         with face hFace[h] on its left
//   faceOff, faceHalf     half-edges around each face (counter-clockwise)
//   faceArea, faceOk      area; whether it can be part of a loop's inside
//   faceCover             area mode: target area inside each face
function buildFaces(N, eFrom, eTo, eLen, lines, target) {
    const E = lines.length;

    // 1. Crossings between segments of different edges (grid of cells). A
    //    road that crosses itself (a footpath or drive looping back over
    //    itself) would make the map non-planar, so its little loop is cut
    //    off at the crossing first (in the map only: a loop on it still
    //    follows the real road), and the crossings found again.
    let { cuts, vx, vy, tangled } = findCrossings(N, eFrom, eTo, lines);
    if (tangled.size) {
        for (const e of tangled) lines[e] = untangleLine(lines[e]);
        ({ cuts, vx, vy } = findCrossings(N, eFrom, eTo, lines));
    }
    const V = N + vx.length;

    // 2. Pieces. pCut marks piece ends made by a split (bit 1: from, 2: to):
    //    there the loop can only go straight on along the same road.
    const pFrom = [], pTo = [], pLen = [], pCross = [], pEdge = [], pLine = [], pCut = [];
    const eOff = new Int32Array(E + 1);
    for (let e = 0; e < E; e++) {
        eOff[e] = pFrom.length;
        const p = lines[e];
        if (cuts[e].length === 0) {
            // (Not split: one piece, the whole line.)
            let len = 0, cross = 0;
            for (let i = 0; i + 3 < p.length; i += 2) {
                len += Math.sqrt((p[i + 2] - p[i]) ** 2 + (p[i + 3] - p[i + 1]) ** 2);
                cross += p[i] * p[i + 3] - p[i + 2] * p[i + 1];
            }
            pFrom.push(eFrom[e]);
            pTo.push(eTo[e]);
            // (Scaled to the edge's geodesic length as below, the same way.)
            pLen.push(len > 0 ? len * (eLen[e] / len) : 0);
            pCross.push(cross);
            pEdge.push(e);
            pLine.push(p);
            pCut.push(0);
            continue;
        }
        const list = [];
        for (let k = 0; k < cuts[e].length; k += 2) list.push([cuts[e][k], cuts[e][k + 1]]);
        list.sort((a, b) => a[0] - b[0]);
        let from = eFrom[e], pts = [p[0], p[1]];
        let seg = 0, cutFrom = 0;
        const finish = (to, cutTo) => {
            let len = 0, cross = 0;
            for (let i = 0; i + 3 < pts.length; i += 2) {
                len += Math.sqrt((pts[i + 2] - pts[i]) ** 2 + (pts[i + 3] - pts[i + 1]) ** 2);
                cross += pts[i] * pts[i + 3] - pts[i + 2] * pts[i + 1];
            }
            pFrom.push(from);
            pTo.push(to);
            pLen.push(len);
            pCross.push(cross);
            pEdge.push(e);
            pLine.push(pts);
            pCut.push(cutFrom | cutTo);
        };
        for (const [pos, v] of list) {
            const i = Math.floor(pos), t = pos - i;
            while (seg < i) {
                seg++;
                pts.push(p[2 * seg], p[2 * seg + 1]);
            }
            const cx = p[2 * i] + t * (p[2 * i + 2] - p[2 * i]), cy = p[2 * i + 1] + t * (p[2 * i + 3] - p[2 * i + 1]);
            pts.push(cx, cy);
            finish(v, 2);
            from = v;
            cutFrom = 1;
            pts = [cx, cy];
        }
        while (seg < p.length / 2 - 1) {
            seg++;
            pts.push(p[2 * seg], p[2 * seg + 1]);
        }
        finish(eTo[e], 0);
        // Piece lengths add up to the edge's (geodesic) length.
        let flat = 0;
        for (let k = eOff[e]; k < pLen.length; k++) flat += pLen[k];
        for (let k = eOff[e]; k < pLen.length; k++) pLen[k] *= flat > 0 ? eLen[e] / flat : 0;
    }
    eOff[E] = pFrom.length;
    const P = pFrom.length;

    // 3. Pieces around each vertex, sorted by the direction they leave in.
    const vOff = new Int32Array(V + 1);
    for (let p = 0; p < P; p++) {
        vOff[pFrom[p] + 1]++;
        vOff[pTo[p] + 1]++;
    }
    for (let v = 0; v < V; v++) vOff[v + 1] += vOff[v];
    const fill = vOff.slice(0, V);
    const vHalf = new Int32Array(2 * P);   // outgoing half-edges per vertex
    const angle = new Float64Array(2 * P);
    for (let p = 0; p < P; p++) {
        // Direction to the first point that isn't the vertex itself.
        const pts = pLine[p], n = pts.length;
        let a = 2, b = n - 4;
        while (a < n - 2 && pts[a] === pts[0] && pts[a + 1] === pts[1]) a += 2;
        while (b > 0 && pts[b] === pts[n - 2] && pts[b + 1] === pts[n - 1]) b -= 2;
        angle[2 * p] = Math.atan2(pts[a + 1] - pts[1], pts[a] - pts[0]);
        angle[2 * p + 1] = Math.atan2(pts[b + 1] - pts[n - 1], pts[b] - pts[n - 2]);
        vHalf[fill[pFrom[p]]++] = 2 * p;
        vHalf[fill[pTo[p]]++] = 2 * p + 1;
    }
    const vPiece = vHalf.map(h => h >> 1);
    const origin = (h) => (h & 1 ? pTo[h >> 1] : pFrom[h >> 1]);

    // 4. A loop never leaves one 2-connected part of the map (where any
    //    two streets lie on a common ring), and in such a part every face
    //    is a simple ring. So faces are traced within each part: a street
    //    hanging off a block by a single road (and everything beyond it)
    //    simply lies inside that block.
    const comp = biconnectedParts(V, P, pFrom, pTo, vOff, vPiece);

    // Around each vertex: by part, then by direction.
    const groupStart = new Int32Array(2 * P), groupSize = new Int32Array(2 * P), pos = new Int32Array(2 * P);
    // Pieces leaving in exactly the same direction (duplicate roads drawn
    // on top of each other) are ordered one way at one end and the other way
    // at the other, so they enclose an empty sliver.
    const tie = (h) => (h & 1 ? -1 : 1) * (h >> 1);
    const order = (a, b) => comp[a >> 1] - comp[b >> 1] || angle[a] - angle[b] || tie(a) - tie(b);
    for (let v = 0; v < V; v++) {
        // (In place: an insertion sort, as there are only a few.)
        const a0 = vOff[v], a1 = vOff[v + 1];
        for (let i = a0 + 1; i < a1; i++) {
            const h = vHalf[i];
            let j = i - 1;
            while (j >= a0 && order(vHalf[j], h) > 0) {
                vHalf[j + 1] = vHalf[j];
                j--;
            }
            vHalf[j + 1] = h;
        }
        let start = 0;
        for (let i = 0; i < a1 - a0; i++) {
            const h = vHalf[a0 + i];
            if (i > 0 && comp[h >> 1] !== comp[vHalf[a0 + i - 1] >> 1]) start = i;
            groupStart[h] = start;
            pos[h] = i;
        }
        for (let i = a1 - a0 - 1, end = a1 - a0; i >= 0; i--) {
            const h = vHalf[a0 + i];
            groupSize[h] = end - groupStart[h];
            if (pos[h] === groupStart[h]) end = groupStart[h];
        }
    }

    // 5. Trace faces: after arriving at a vertex, leave by the next street
    //    of the same part clockwise from the one arrived on, keeping the
    //    face on the left.
    const hFace = new Int32Array(2 * P).fill(-1);
    const faceOff = [0], faceHalf = [], faceArea = [];
    for (let h0 = 0; h0 < 2 * P; h0++) {
        if (hFace[h0] !== -1) continue;
        const f = faceArea.length;
        let cross = 0, h = h0;
        do {
            hFace[h] = f;
            faceHalf.push(h);
            cross += h & 1 ? -pCross[h >> 1] : pCross[h >> 1];
            const t = h ^ 1;
            const v = origin(t);
            const g0 = groupStart[t], d = groupSize[t];
            h = vHalf[vOff[v] + g0 + (pos[t] - g0 - 1 + d) % d];
        } while (h !== h0);
        faceArea.push(cross / 2);
        faceOff.push(faceHalf.length);
    }
    const F = faceArea.length;

    // A face can be inside a loop if it is a proper block: not the outside
    // (negative area; slivers between duplicate roads have none) and no
    // vertex visited twice.
    const faceOk = new Uint8Array(F);
    const seen = new Int32Array(V).fill(-1);
    for (let f = 0; f < F; f++) {
        if (faceArea[f] < 0) continue;
        let simple = true;
        for (let k = faceOff[f]; k < faceOff[f + 1] && simple; k++) {
            const v = origin(faceHalf[k]);
            if (seen[v] === f) simple = false;
            seen[v] = f;
        }
        faceOk[f] = simple ? 1 : 0;
    }

    const vX = new Float64Array(V), vY = new Float64Array(V);
    for (let p = 0; p < P; p++) {
        const pts = pLine[p];
        vX[pFrom[p]] = pts[0];
        vY[pFrom[p]] = pts[1];
        vX[pTo[p]] = pts[pts.length - 2];
        vY[pTo[p]] = pts[pts.length - 1];
    }

    const vCut = new Uint8Array(V);
    for (let p = 0; p < P; p++) {
        if (pCut[p] & 1) vCut[pFrom[p]] = 1;
        if (pCut[p] & 2) vCut[pTo[p]] = 1;
    }

    // The vertices of the biggest 2-connected part (by length of road):
    // where every big loop runs. A sweep started elsewhere (on a pocket of
    // roads hanging off the rest by one junction) finds at most that pocket.
    const partLen = new Float64Array(P);
    let mainPart = 0;
    for (let p = 0; p < P; p++) {
        partLen[comp[p]] += pLen[p];
        if (partLen[comp[p]] > partLen[mainPart]) mainPart = comp[p];
    }
    const vMain = new Uint8Array(V);
    for (let p = 0; p < P; p++) {
        if (comp[p] === mainPart) vMain[pFrom[p]] = vMain[pTo[p]] = 1;
    }

    const faces = {
        V, vX, vY, vCut, vMain, P, pFrom: Int32Array.from(pFrom), pTo: Int32Array.from(pTo), pLen: Float64Array.from(pLen),
        pCut: Uint8Array.from(pCut), pCross: Float64Array.from(pCross),
        pEdge: Int32Array.from(pEdge), eOff, vOff, vPiece,
        F, hFace, faceOff: Int32Array.from(faceOff), faceHalf: Int32Array.from(faceHalf),
        faceArea: Float64Array.from(faceArea), faceOk, faceCover: null
    };
    if (target) faces.faceCover = faceCoverage(faces, pLine, target);
    return faces;
}

// Crossings between the lines of different edges, as cuts per edge
// ([position along the line, vertex], …) and new "virtual" vertices
// (numbered from N) at proper crossings; and the edges that cross
// themselves.
function findCrossings(N, eFrom, eTo, lines) {
    const E = lines.length;
    // Cells about as wide as the average segment is long (at least 100 m),
    // and few enough that cell and segment numbers fit in one number.
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, S = 0, total = 0;
    for (const p of lines) {
        S += p.length / 2 - 1;
        for (let i = 0; i < p.length; i += 2) {
            if (i > 0) total += Math.abs(p[i] - p[i - 2]) + Math.abs(p[i + 1] - p[i - 1]);
            if (p[i] < minX) minX = p[i];
            if (p[i] > maxX) maxX = p[i];
            if (p[i + 1] < minY) minY = p[i + 1];
            if (p[i + 1] > maxY) maxY = p[i + 1];
        }
    }
    const CELL = Math.max(100, total / Math.max(1, S), Math.sqrt((maxX - minX + 1) * (maxY - minY + 1) * S / 2 ** 50));
    // (cell, segment) pairs packed into numbers and sorted, which groups
    // them by cell without a Map of lists (see nodeLines).
    const H = Math.floor((maxY - minY) / CELL) + 1;
    const cellOf = (x, y) => Math.floor((x - minX) / CELL) * H + Math.floor((y - minY) / CELL);
    const segLine = new Int32Array(S), segIndex = new Int32Array(S);
    let pairs = new Float64Array(Math.max(16, Math.ceil(S * 1.5)));
    let np = 0, sg = 0;
    for (let e = 0; e < E; e++) {
        const p = lines[e];
        for (let i = 0; i + 3 < p.length; i += 2, sg++) {
            segLine[sg] = e;
            segIndex[sg] = i;
            const x0 = Math.floor((Math.min(p[i], p[i + 2]) - minX) / CELL), x1 = Math.floor((Math.max(p[i], p[i + 2]) - minX) / CELL);
            const y0 = Math.floor((Math.min(p[i + 1], p[i + 3]) - minY) / CELL), y1 = Math.floor((Math.max(p[i + 1], p[i + 3]) - minY) / CELL);
            for (let cx = x0; cx <= x1; cx++) {
                for (let cy = y0; cy <= y1; cy++) {
                    if (np === pairs.length) {
                        const grown = new Float64Array(2 * np);
                        grown.set(pairs);
                        pairs = grown;
                    }
                    pairs[np++] = (cx * H + cy) * S + sg;
                }
            }
        }
    }
    pairs = pairs.subarray(0, np).sort();

    const cuts = Array.from({ length: E }, () => []);   // [position, vertex]
    const vx = [], vy = [];
    const tangled = new Set();
    const seenCut = new Set();
    // Where three or more roads cross at one point (common at interchanges
    // in simplified tiles), they share one virtual vertex: two at the same
    // spot would leave a piece of no length between them, which breaks the
    // faces around it (and so the block polish of any loop through there).
    const atPoint = new Map();     // rounded position -> virtual vertex
    const cutAt = new Set();       // "edge,vertex" already cut
    const addCut = (e, pos, v) => {
        const key = `${e},${v}`;
        if (cutAt.has(key)) return;
        cutAt.add(key);
        cuts[e].push(pos, v);
    };
    // (The segments of one cell: line, index and bounding box, in typed
    // arrays reused from cell to cell.)
    let cell = new Int32Array(64), box = new Float64Array(128);
    for (let k = 0; k < np;) {
        const key = Math.floor(pairs[k] / S);
        let n = 0;
        for (; k < np && Math.floor(pairs[k] / S) === key; k++) {
            const sgi = pairs[k] - key * S;
            if (2 * n + 2 > cell.length) {
                const grown = new Int32Array(2 * cell.length), grownBox = new Float64Array(4 * cell.length);
                grown.set(cell);
                grownBox.set(box);
                cell = grown;
                box = grownBox;
            }
            const e = segLine[sgi], i = segIndex[sgi], p = lines[e];
            cell[2 * n] = e;
            cell[2 * n + 1] = i;
            box[4 * n] = Math.min(p[i], p[i + 2]);
            box[4 * n + 1] = Math.max(p[i], p[i + 2]);
            box[4 * n + 2] = Math.min(p[i + 1], p[i + 3]);
            box[4 * n + 3] = Math.max(p[i + 1], p[i + 3]);
            n++;
        }
        if (n < 2) continue;
        for (let a = 0; a < 2 * n; a += 2) {
            const ea = cell[a], ia = cell[a + 1], pa = lines[ea];
            const ax = pa[ia], ay = pa[ia + 1], rx = pa[ia + 2] - ax, ry = pa[ia + 3] - ay;
            const x0 = box[2 * a], x1 = box[2 * a + 1], y0 = box[2 * a + 2], y1 = box[2 * a + 3];
            for (let b = a + 2; b < 2 * n; b += 2) {
                // (Boxes apart: they can't cross.)
                if (box[2 * b] > x1 || box[2 * b + 1] < x0 || box[2 * b + 2] > y1 || box[2 * b + 3] < y0) continue;
                const eb = cell[b];
                if (eb === ea) {
                    // Non-adjacent segments of one line crossing.
                    const ib = cell[b + 1];
                    if (Math.abs(ib - ia) > 2 && !tangled.has(ea) && segmentsCross(pa, ia, ib)) tangled.add(ea);
                    continue;
                }
                const ib = cell[b + 1], pb = lines[eb];
                const bx = pb[ib], by = pb[ib + 1], sx = pb[ib + 2] - bx, sy = pb[ib + 3] - by;
                const den = rx * sy - ry * sx;
                if (den === 0) continue;
                const t = ((bx - ax) * sy - (by - ay) * sx) / den;
                const u = ((bx - ax) * ry - (by - ay) * rx) / den;
                if (t < 0 || t > 1 || u < 0 || u > 1) continue;
                const px = ax + t * rx, py = ay + t * ry;
                // Count each crossing once: in the cell that holds it.
                if (cellOf(px, py) !== key) continue;
                const posA = ia / 2 + t, posB = ib / 2 + u;
                const endA = posA < 1e-6 ? eFrom[ea] : posA > pa.length / 2 - 1 - 1e-6 ? eTo[ea] : -1;
                const endB = posB < 1e-6 ? eFrom[eb] : posB > pb.length / 2 - 1 - 1e-6 ? eTo[eb] : -1;
                if (endA >= 0 && endB >= 0) continue;   // junctions of both
                // Also found from the neighbouring segment if it's at a
                // vertex of the road's geometry.
                const id = `${Math.min(ea, eb)},${Math.max(ea, eb)},${px.toFixed(2)},${py.toFixed(2)}`;
                if (seenCut.has(id)) continue;
                seenCut.add(id);
                if (endA >= 0 || endB >= 0) {
                    // One road runs over a junction of the other (e.g. a
                    // bridge right above a crossroads): split it there.
                    if (endB >= 0) cuts[ea].push(posA, endB);
                    else cuts[eb].push(posB, endA);
                    continue;
                }
                const spot = `${Math.round(px * 4)},${Math.round(py * 4)}`;
                let v = atPoint.get(spot);
                if (v === undefined) {
                    v = N + vx.length;
                    vx.push(px);
                    vy.push(py);
                    atPoint.set(spot, v);
                }
                addCut(ea, posA, v);
                addCut(eb, posB, v);
            }
        }
    }
    return { cuts, vx, vy, tangled };
}

// Whether segments i and j (indices into the flat [x, y, …] line p) cross
// at a point inside both.
function segmentsCross(p, i, j) {
    const ax = p[i], ay = p[i + 1], rx = p[i + 2] - ax, ry = p[i + 3] - ay;
    const bx = p[j], by = p[j + 1], sx = p[j + 2] - bx, sy = p[j + 3] - by;
    const den = rx * sy - ry * sx;
    if (den === 0) return false;
    const t = ((bx - ax) * sy - (by - ay) * sx) / den;
    const u = ((bx - ax) * ry - (by - ay) * rx) / den;
    return t > 0 && t < 1 && u > 0 && u < 1;
}

// A line that crosses itself, with each loop it makes cut off at the
// crossing.
function untangleLine(p) {
    let pts = p.slice();
    for (let changed = true; changed;) {
        changed = false;
        search: for (let i = 0; i + 3 < pts.length; i += 2) {
            for (let j = i + 4; j + 3 < pts.length; j += 2) {
                if (!segmentsCross(pts, i, j)) continue;
                const ax = pts[i], ay = pts[i + 1], rx = pts[i + 2] - ax, ry = pts[i + 3] - ay;
                const sx = pts[j + 2] - pts[j], sy = pts[j + 3] - pts[j + 1];
                const t = ((pts[j] - ax) * sy - (pts[j + 1] - ay) * sx) / (rx * sy - ry * sx);
                pts = [...pts.slice(0, i + 2), ax + t * rx, ay + t * ry, ...pts.slice(j + 2)];
                changed = true;
                break search;
            }
        }
    }
    return pts;
}

// Biconnected components of a multigraph (Tarjan, iterative): returns the
// component of each edge. Edges that are bridges get a component of their own.
function biconnectedParts(V, P, eFrom, eTo, vOff, vEdge) {
    const comp = new Int32Array(P).fill(-1);
    const disc = new Int32Array(V).fill(-1);
    const low = new Int32Array(V);
    const next = new Int32Array(V);       // adjacency cursor per vertex
    const parentEdge = new Int32Array(V).fill(-1);
    const edgeStack = [], stack = [];
    const usedEdge = new Uint8Array(P);
    let time = 0, parts = 0;
    for (let root = 0; root < V; root++) {
        if (disc[root] !== -1) continue;
        disc[root] = low[root] = time++;
        next[root] = vOff[root];
        stack.push(root);
        while (stack.length) {
            const u = stack[stack.length - 1];
            if (next[u] < vOff[u + 1]) {
                const e = vEdge[next[u]++];
                if (usedEdge[e]) continue;
                usedEdge[e] = 1;
                const w = eFrom[e] === u ? eTo[e] : eFrom[e];
                edgeStack.push(e);
                if (disc[w] === -1) {
                    disc[w] = low[w] = time++;
                    next[w] = vOff[w];
                    parentEdge[w] = e;
                    stack.push(w);
                } else if (disc[w] < low[u]) {
                    low[u] = disc[w];
                }
            } else {
                stack.pop();
                const pe = parentEdge[u];
                if (pe < 0) continue;
                const p = eFrom[pe] === u ? eTo[pe] : eFrom[pe];
                if (low[u] < low[p]) low[p] = low[u];
                if (low[u] >= disc[p]) {
                    // p separates u's subtree: pop its edges as one part.
                    let e;
                    do {
                        e = edgeStack.pop();
                        comp[e] = parts;
                    } while (e !== pe);
                    parts++;
                }
            }
        }
    }
    return comp;
}

// Target area inside each face, by scanlines shared by all faces (so that
// the faces inside a loop add up to the scanline measure of the loop).
function faceCoverage(faces, pLine, target) {
    const { F, faceOff, faceHalf } = faces;
    let minY = Infinity, maxY = -Infinity;
    for (const p of target) {
        minY = Math.min(minY, p.y);
        maxY = Math.max(maxY, p.y);
    }
    const rows = coverageRowCount(minY, maxY);
    const dy = (maxY - minY) / rows;
    const rowY = (r) => minY + (r + 0.5) * dy;
    const crossings = (xs, ys, visit) => {
        const n = xs.length;
        for (let i = 0; i < n; i++) {
            const ax = xs[i], ay = ys[i], bx = xs[(i + 1) % n], by = ys[(i + 1) % n];
            if (ay === by) continue;
            const r0 = Math.max(0, Math.ceil((Math.min(ay, by) - minY) / dy - 0.5));
            const r1 = Math.min(rows - 1, Math.ceil((Math.max(ay, by) - minY) / dy - 0.5) - 1);
            for (let r = r0; r <= r1; r++) visit(r, ax + (rowY(r) - ay) * (bx - ax) / (by - ay));
        }
    };
    const targetRows = Array.from({ length: rows }, () => []);
    crossings(target.map(p => p.x), target.map(p => p.y), (r, x) => targetRows[r].push(x));
    for (const row of targetRows) row.sort((a, b) => a - b);

    // (Every block, even one whose outline isn't a simple ring, e.g. with a
    // dead-end road inside: the scanlines' crossings along such a road
    // cancel out. Only the outside, and slivers, have no area to cover.)
    const cover = new Float64Array(F);
    const byRow = new Map();
    for (let f = 0; f < F; f++) {
        if (!(faces.faceArea[f] > 0)) continue;
        const xs = [], ys = [];
        for (let k = faceOff[f]; k < faceOff[f + 1]; k++) {
            const h = faceHalf[k], pts = pLine[h >> 1], n = pts.length / 2;
            for (let i = 0; i < n - 1; i++) {
                const j = h & 1 ? n - 1 - i : i;
                xs.push(pts[2 * j]);
                ys.push(pts[2 * j + 1]);
            }
        }
        byRow.clear();
        crossings(xs, ys, (r, x) => {
            let list = byRow.get(r);
            if (!list) byRow.set(r, list = []);
            list.push(x);
        });
        let covered = 0;
        for (const [r, list] of byRow) {
            const tgt = targetRows[r];
            if (list.length < 2 || tgt.length < 2) continue;
            list.sort((a, b) => a - b);
            let i = 0, j = 0;
            while (i + 1 < list.length && j + 1 < tgt.length) {
                const lo = Math.max(list[i], tgt[j]), hi = Math.min(list[i + 1], tgt[j + 1]);
                if (hi > lo) covered += hi - lo;
                if (list[i + 1] < tgt[j + 1]) i += 2;
                else j += 2;
            }
        }
        cover[f] = covered * dy;
    }
    return cover;
}
