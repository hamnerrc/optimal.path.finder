// --------------------------------------------------------------------------
// Angular sweep
// --------------------------------------------------------------------------

// The best loop through junction s that winds once counter-clockwise around
// the centre (cx, cy), with every street moving forward in angle as seen
// from the centre, and at most `budget` long.
//
// Junctions are sorted by angle (s first); a path can then only go from a
// junction to a later one, so the paths from s form a DAG and can be
// extended in sorted order. Each junction keeps, per length bucket, the
// path from s with the highest weight
//     area + mu × covered area − lambda × length
// (area is the area swept from the centre; lambda credits shorter paths
// with the area their spare length could enclose). Every path that gets
// back to s is a loop; it is measured with close(area, covered, length,
// climb) → { score, feasible, rank } (climb: with climb limits, else
// undefined), and the best one is returned:
//   { edges, dirs, area, covered, length, climb, score, feasible, rank } or null.
//
// opts: { K, mu, lambda, target (polarTarget, area mode), close,
//         climbWeight (with climb limits: area each meter of climb costs),
//         order, period (go forward along a reference loop instead),
//         end, endAng, theta0 (with order: the best path from s to end
//         instead of a loop; close() gets its totals) }
// scratch: reusable buffers (one object per search).
function sweepLoop(g, s, cx, cy, budget, opts, scratch) {
    // The planar map of buildFaces: a road crossing another without a
    // junction meets it at a vertex the loop can pass only once, straight
    // on, so loops never cross themselves.
    const { V, vX: x, vY: y, vOff, vPiece, vCut, pFrom, pTo, pLen, pCross, pEdge, pCut, pPen, pClimb } = g.faces;
    const climbWeight = pClimb ? opts.climbWeight || 0 : 0;
    const TWO_PI = 2 * Math.PI;
    const theta0 = opts.theta0 ?? Math.atan2(y[s] - cy, x[s] - cx);
    const end = opts.end ?? -1;
    if (!scratch.ang || scratch.ang.length < V) {
        const slots = vOff[V];
        Object.assign(scratch, {
            ang: new Float64Array(V), rank: new Int32Array(V).fill(-1), sel: new Int32Array(V), selCount: 0,
            fOff: new Int32Array(V + 1), dS: new Float32Array(V + 1),
            fTo: new Int32Array(slots), fLen: new Float32Array(slots), fArea: new Float32Array(slots),
            fCov: new Float32Array(slots), fHalf: new Int32Array(slots), fGroup: new Int8Array(slots),
            fClimb: pClimb ? new Float32Array(slots) : null
        });
    }
    const { ang, rank, fOff, dS, fTo, fLen, fArea, fCov, fHalf, fGroup, fClimb } = scratch;
    const order = opts.order;

    // Vertices that can be on a loop through s of this length, by angle
    // (a path to `end`: the vertices between s and end; opts.candidates, if
    // given, lists all that might be, s first).
    for (let i = 0; i < scratch.selCount; i++) rank[scratch.sel[i]] = -1;
    const half = end >= 0 ? budget : budget / 2;
    const candidates = opts.candidates;
    const count = candidates ? candidates.length : V;
    const sel = [];
    for (let c = 0; c < count; c++) {
        const v = candidates ? candidates[c] : c;
        const dx = x[v] - x[s], dy = y[v] - y[s];
        if (v !== s && dx * dx + dy * dy > half * half) continue;
        // The angle around the centre, or (opts.order) the position along a
        // reference loop.
        let a = order ? (order[v] - order[s]) / opts.period * TWO_PI : Math.atan2(y[v] - cy, x[v] - cx) - theta0;
        a %= TWO_PI;
        if (a < 0) a += TWO_PI;
        if (end >= 0 && v !== s && (v === end || a >= opts.endAng)) continue;
        ang[v] = v === s ? 0 : a;
        sel.push(v);
    }
    sortByKey(sel, ang);
    const M = sel.length;
    for (let i = 0; i < M; i++) {
        rank[sel[i]] = i;
        scratch.sel[i] = sel[i];
    }
    scratch.selCount = M;

    // Piece end at vertex v made by a split: the loop must go straight on.
    const cutEnd = (piece, v) => (pFrom[piece] === v ? pCut[piece] & 1 : pCut[piece] & 2) !== 0;
    // Arriving at a split vertex, the way on depends on the way in: paths
    // that arrive along different roads are kept apart (group 0: an ordinary
    // street, 1 and 2: the two roads split there).
    const groupAt = (piece, v) => {
        if (!cutEnd(piece, v)) return 0;
        for (let j = vOff[v]; j < vOff[v + 1]; j++) {
            if (cutEnd(vPiece[j], v)) return pEdge[vPiece[j]] === pEdge[piece] ? 1 : 2;
        }
        return 1;
    };

    // Forward pieces in rank order, with their length, swept area and
    // covered area. Rank M stands for "back at s".
    const { target, mu = 0 } = opts;
    let n = 0;
    for (let i = 0; i < M; i++) {
        fOff[i] = n;
        const v = sel[i];
        const home = end >= 0 ? end : s;
        dS[i] = Math.sqrt((x[v] - x[home]) ** 2 + (y[v] - y[home]) ** 2);
        for (let j = vOff[v]; j < vOff[v + 1]; j++) {
            const p = vPiece[j];
            const forward = pFrom[p] === v;
            const w = forward ? pTo[p] : pFrom[p];
            let r = rank[w];
            if (w === end) {
                r = M;
            } else if (r < 0) {
                continue;
            } else if (w === s) {
                if (end >= 0 || i === 0 || ang[v] < Math.PI) continue;
                r = M;
            } else if (r <= i || ang[w] - ang[v] >= Math.PI) {
                continue;
            }
            fTo[n] = r;
            fLen[n] = pLen[p];
            if (fClimb) fClimb[n] = pClimb[p];
            // Shoelace sum relative to the centre.
            // (Start mode: less the area lost to the piece's extra cost.)
            fArea[n] = ((forward ? pCross[p] : -pCross[p]) - (cx * (y[w] - y[v]) - cy * (x[w] - x[v]))) / 2 - (pPen ? pPen[p] : 0) -
                (climbWeight ? climbWeight * pClimb[p] : 0);
            fCov[n] = target ? fanCover(target, x[v] - cx, y[v] - cy, x[w] - cx, y[w] - cy, theta0) : 0;
            fHalf[n] = 2 * p + (forward ? 0 : 1);
            fGroup[n] = vCut[w] && r < M ? groupAt(p, w) : -1;
            n++;
        }
    }
    fOff[M] = n;
    dS[M] = 0;

    // States: per vertex rank and length bucket, [area, covered, length].
    // A split vertex has a row of buckets per group (see groupAt), others one.
    const rowStart = scratch.rowStart && scratch.rowStart.length > M ? scratch.rowStart : (scratch.rowStart = new Int32Array(V + 1));
    let rows = 0;
    for (let i = 0; i < M; i++) {
        rowStart[i] = rows;
        rows += vCut[sel[i]] && i > 0 ? 3 : 1;
    }
    rowStart[M] = rows;
    const K = Math.max(8, Math.min(opts.K, Math.floor(SOLVER.maxStates / Math.max(1, rows))));
    const size = rows * K;
    // (With climb limits, a fourth value per state: the climb so far.)
    const W = fClimb ? 4 : 3;
    if (!scratch.st || scratch.st.length < W * size) {
        scratch.st = new Float32Array(W * size);
        scratch.pState = new Int32Array(size);
        scratch.pSlot = new Int32Array(size);
    }
    if (!scratch.rowGen || scratch.rowGen.length < rows) {
        scratch.rowGen = new Int32Array(rows);
        scratch.rowLo = new Int32Array(rows);
        scratch.rowHi = new Int32Array(rows);
        scratch.gen = 0;
    }
    const { st, pState, pSlot, rowGen, rowLo, rowHi } = scratch;
    // Each row's states are set up when a path first reaches it, and only
    // its buckets rowLo..rowHi (those reached so far, and any in between)
    // are in use: most rows hold paths of only some of the lengths.
    const gen = ++scratch.gen;
    rowGen[0] = gen;
    rowLo[0] = rowHi[0] = 0;
    for (let k = 0; k < W; k++) st[k] = 0;
    const q = budget / K;
    const lambda = opts.lambda;

    let best = null, bestState = -1, bestSlot = -1;
    for (let i = 0; i < M; i++) {
        const e0 = fOff[i], e1 = fOff[i + 1];
        if (e0 === e1) continue;
        const v = scratch.sel[i];
        const split = vCut[v] !== 0;
        // (Pruning by shorter paths is off at split vertices, so their rows
        // don't need to be told apart here.)
        let top = -Infinity;
        for (let row = rowStart[i]; row < rowStart[i + 1]; row++) {
            if (rowGen[row] !== gen) continue;
            for (let state = row * K + rowLo[row], last = row * K + rowHi[row]; state <= last; state++) {
                const at = W * state;
                const a0 = st[at];
                if (a0 === -Infinity) continue;
                const c0 = st[at + 1];
                // Skip if a shorter path here is at least as good (not where
                // the way on depends on the way in).
                const w0 = a0 + mu * c0;
                if (w0 <= top && !split) continue;
                top = Math.max(top, w0);
                const l0 = st[at + 2];
                const k0 = fClimb ? st[at + 3] : 0;
                const pIn = split && i > 0 ? fHalf[pSlot[state]] >> 1 : -1;
                for (let j = e0; j < e1; j++) {
                    if (split) {
                        const pOut = fHalf[j] >> 1;
                        const ok = pIn < 0 ? !cutEnd(pOut, v)
                            : cutEnd(pIn, v) ? cutEnd(pOut, v) && pEdge[pOut] === pEdge[pIn] : !cutEnd(pOut, v);
                        if (!ok) continue;
                    }
                    const l1 = l0 + fLen[j];
                    const r = fTo[j];
                    if (l1 + dS[r] > budget) continue;
                    const a1 = a0 + fArea[j];
                    const c1 = c0 + fCov[j];
                    if (r === M) {
                        const k1 = fClimb ? k0 + fClimb[j] : undefined;
                        const result = opts.close(a1, c1, l1, k1);
                        if (!best || isBetterResult(result, best)) {
                            best = { area: a1, covered: c1, length: l1, climb: k1, score: result.score, feasible: result.feasible, rank: result.rank, off: result.off };
                            bestState = state;
                            bestSlot = j;
                        }
                        continue;
                    }
                    let kk = (l1 / q) | 0;
                    if (kk >= K) kk = K - 1;
                    const row = rowStart[r] + (fGroup[j] > 0 ? fGroup[j] : 0);
                    const idx = row * K + kk;
                    if (rowGen[row] !== gen) {
                        rowGen[row] = gen;
                        rowLo[row] = rowHi[row] = kk;
                        st[W * idx] = -Infinity;
                    } else if (kk < rowLo[row]) {
                        for (let k = kk; k < rowLo[row]; k++) st[W * (row * K + k)] = -Infinity;
                        rowLo[row] = kk;
                    } else if (kk > rowHi[row]) {
                        for (let k = rowHi[row] + 1; k <= kk; k++) st[W * (row * K + k)] = -Infinity;
                        rowHi[row] = kk;
                    }
                    const old = st[W * idx];
                    if (old === -Infinity || a1 + mu * c1 - lambda * l1 > old + mu * st[W * idx + 1] - lambda * st[W * idx + 2]) {
                        st[W * idx] = a1;
                        st[W * idx + 1] = c1;
                        st[W * idx + 2] = l1;
                        if (fClimb) st[W * idx + 3] = k0 + fClimb[j];
                        pState[idx] = state;
                        pSlot[idx] = j;
                    }
                }
            }
        }
    }
    if (!best) return null;

    // Back to merged edges: runs of pieces of the same edge.
    const halves = [];
    for (let slot = bestSlot, state = bestState; ; slot = pSlot[state], state = pState[state]) {
        halves.push(fHalf[slot]);
        if (state === 0) break;
    }
    halves.reverse();
    const edges = [], dirs = [];
    for (const h of halves) {
        const e = pEdge[h >> 1];
        if (edges[edges.length - 1] !== e) {
            edges.push(e);
            dirs.push(h & 1 ? -1 : 1);
        }
    }
    return { ...best, edges, dirs };
}

// Sorts vertex ids by key[id] (keys in [0, 2π), in steps of 2π / 2³¹),
// ties by id if the ids come in increasing order: a radix sort (three
// passes of 11 bits), several times faster than sorting with a comparator.
const radix = { q: null, q2: null, tmp: null, count: new Int32Array(2048) };
function sortByKey(ids, key) {
    const n = ids.length;
    if (!radix.q || radix.q.length < n) {
        radix.q = new Uint32Array(n);
        radix.q2 = new Uint32Array(n);
        radix.tmp = new Int32Array(n);
    }
    let q = radix.q, q2 = radix.q2, a = ids, b = radix.tmp;
    const scale = 2 ** 31 / (2 * Math.PI), count = radix.count;
    for (let i = 0; i < n; i++) q[i] = Math.floor(key[ids[i]] * scale);
    for (let shift = 0; shift < 33; shift += 11) {
        count.fill(0);
        for (let i = 0; i < n; i++) count[(q[i] >>> shift) & 2047]++;
        let sum = 0;
        for (let d = 0; d < 2048; d++) {
            const c = count[d];
            count[d] = sum;
            sum += c;
        }
        for (let i = 0; i < n; i++) {
            const at = count[(q[i] >>> shift) & 2047]++;
            b[at] = a[i];
            q2[at] = q[i];
        }
        [a, b] = [b, a];
        [q, q2] = [q2, q];
    }
    if (a !== ids) for (let i = 0; i < n; i++) ids[i] = a[i];
}

// Target area inside the fan from the centre to the straight street from
// (ax, ay) to (bx, by) (relative to the centre): the sum over the angular
// bins whose middle ray passes through the street of the target area up to
// where the ray meets it. Negative for a street running clockwise, so that
// over any loop the fans add up to the target area it encloses.
function fanCover(target, ax, ay, bx, by, theta0) {
    const step = target.step, bins = target.bins;
    const TWO_PI = 2 * Math.PI;
    let from = (Math.atan2(ay, ax) - theta0) % TWO_PI;
    if (from < 0) from += TWO_PI;
    const turn = Math.atan2(ax * by - ay * bx, ax * bx + ay * by);   // a → b, counter-clockwise
    const sign = turn < 0 ? -1 : 1;
    const lo = turn < 0 ? from + turn : from, hi = lo + Math.abs(turn);
    const ex = bx - ax, ey = by - ay;
    let sum = 0;
    for (let k = Math.ceil(lo / step - 0.5); (k + 0.5) * step < hi; k++) {
        const phi = (k + 0.5) * step + theta0;
        const dx = Math.cos(phi), dy = Math.sin(phi);
        const den = dx * ey - dy * ex;
        if (den === 0) continue;
        const r = (ax * ey - ay * ex) / den;
        if (r > 0) sum += target.covered(((k % bins) + bins) % bins, r);
    }
    return sign * sum;
}
