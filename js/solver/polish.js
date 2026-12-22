// --------------------------------------------------------------------------
// Block-by-block polish
// --------------------------------------------------------------------------

// Improves a loop by adding blocks (faces, see buildFaces) to its inside or
// removing them, one at a time, by simulated annealing. The inside always
// stays one piece without holes or pinch points, so its boundary is always
// a single loop that never touches itself, and each change in length, area
// and coverage follows exactly from the block's own streets. This makes the
// changes the sweep can't make (loops that aren't star-shaped, e.g. along
// winding suburban streets, or that need to reach further to cover enough)
// cheap to try: about a microsecond each.
//
// logScore(area, length, covered, stem, climb, realArea) is the log of the
// loop's score, and rank(…) the limits it misses (same arguments; see
// limitMisses). area is less what extra costs take off, realArea not.
class FacePolish {
    constructor(g, logScore, rank) {
        const fc = this.fc = g.faces;
        this.g = g;
        this.logScore = logScore;
        this.rank = rank;
        this.inR = new Uint8Array(fc.F);
        this.onB = new Int32Array(fc.P).fill(-1);   // index in bList, or -1
        this.bList = new Int32Array(fc.P);
        this.bCount = 0;
        this.vB = new Uint8Array(fc.V);              // boundary pieces per vertex
        this.out = new Int32Array(fc.V).fill(-1);
        // Start mode: distance from the start to each vertex where the run
        // can join the loop (not virtual vertices, nor junctions a road
        // passes over); null in area mode.
        this.nStem = null;
        if (g.nStem) {
            this.nStem = new Float64Array(fc.V).fill(Infinity);
            for (let v = 0; v < g.N; v++) if (!fc.vCut[v]) this.nStem[v] = g.nStem[v];
        }
        // Reroute moves: path search state.
        this.dist = new Float64Array(fc.V);
        this.prevPiece = new Int32Array(fc.V);
        this.seen = new Uint32Array(fc.V);
        this.onPath = new Uint32Array(fc.P);
        this.mark = new Uint32Array(fc.F);
        this.stamp = 0;
        this.heap = new MinHeap(256);
    }

    // Sets the inside to the faces inside a counter-clockwise loop of merged
    // edges. False if the loop doesn't enclose a proper set of blocks.
    load(edges, dirs) {
        const { fc, g } = this;
        const onLoop = new Uint8Array(fc.P);
        const stack = [];
        // A face of negative area inside the loop is the outside of a
        // small piece of road map nested in a block (or a sliver between
        // roads drawn on top of each other): it adds nothing, as the block
        // around it already counts that area. Only the outside of the
        // whole map (at least half as big as the loop) means it isn't one.
        let loopArea = 0;
        edges.forEach((e, i) => { loopArea += dirs[i] * g.eCross[e] / 2; });
        edges.forEach((e, i) => {
            for (let p = fc.eOff[e]; p < fc.eOff[e + 1]; p++) {
                onLoop[p] = 1;
                stack.push(fc.hFace[dirs[i] === 1 ? 2 * p : 2 * p + 1]);
            }
        });
        const inside = new Uint8Array(fc.F);
        while (stack.length) {
            const f = stack.pop();
            if (inside[f]) continue;
            // Reached the outside: not a proper loop.
            if (fc.faceArea[f] < -0.5 * Math.abs(loopArea)) return false;
            inside[f] = 1;
            for (let k = fc.faceOff[f]; k < fc.faceOff[f + 1]; k++) {
                const h = fc.faceHalf[k];
                if (!onLoop[h >> 1]) stack.push(fc.hFace[h ^ 1]);
            }
        }
        this.setInside(inside);
        let pieces = 0;
        for (const e of edges) pieces += fc.eOff[e + 1] - fc.eOff[e];
        return this.bCount === pieces;
    }

    setInside(inside) {
        const { fc, g } = this;
        this.inR.set(inside);
        this.onB.fill(-1);
        this.out.fill(-1);
        this.vB.fill(0);
        this.bCount = 0;
        this.area = this.length = this.covered = this.climb = this.pen = 0;
        this.faces = 0;
        for (let f = 0; f < fc.F; f++) {
            if (!inside[f]) continue;
            this.faces++;
            this.area += fc.faceArea[f];
            if (fc.faceCover) this.covered += fc.faceCover[f];
        }
        for (let p = 0; p < fc.P; p++) {
            if (this.inR[fc.hFace[2 * p]] !== this.inR[fc.hFace[2 * p + 1]]) this.addBoundary(p);
        }
        this.stem = this.nStem ? this.scanStem(-1) : 0;
    }

    addBoundary(p) {
        const { fc } = this;
        this.onB[p] = this.bCount;
        this.bList[this.bCount++] = p;
        this.length += fc.pLen[p];
        if (fc.pPen) {
            this.area -= fc.pPen[p];
            this.pen += fc.pPen[p];
        }
        if (fc.pClimb) this.climb += fc.pClimb[p];
        this.vB[fc.pFrom[p]]++;
        this.vB[fc.pTo[p]]++;
        this.setOut(p);
    }

    removeBoundary(p) {
        const { fc, out } = this;
        const i = this.onB[p], last = this.bList[--this.bCount];
        this.bList[i] = last;
        this.onB[last] = i;
        this.onB[p] = -1;
        this.length -= fc.pLen[p];
        if (fc.pPen) {
            this.area += fc.pPen[p];
            this.pen -= fc.pPen[p];
        }
        if (fc.pClimb) this.climb -= fc.pClimb[p];
        this.vB[fc.pFrom[p]]--;
        this.vB[fc.pTo[p]]--;
        if (out[fc.pFrom[p]] === 2 * p) out[fc.pFrom[p]] = -1;
        if (out[fc.pTo[p]] === 2 * p + 1) out[fc.pTo[p]] = -1;
    }

    // out[v]: the boundary half-edge leaving v (inside on its left).
    setOut(p) {
        const { fc } = this;
        if (this.inR[fc.hFace[2 * p]]) this.out[fc.pFrom[p]] = 2 * p;
        else this.out[fc.pTo[p]] = 2 * p + 1;
    }

    // Closest junction of the loop to the start (start mode), ignoring the
    // boundary pieces of face `skip` (about to leave the boundary).
    scanStem(skip) {
        const { fc, nStem } = this;
        let stem = Infinity;
        for (let i = 0; i < this.bCount; i++) {
            const p = this.bList[i];
            if (fc.hFace[2 * p] === skip || fc.hFace[2 * p + 1] === skip) continue;
            stem = Math.min(stem, nStem[fc.pFrom[p]], nStem[fc.pTo[p]]);
        }
        return stem;
    }

    // Whether face f can be flipped (in ↔ out) keeping the inside one simple
    // piece. Sets this.nextLength, this.nextStem, this.dPen (the change in
    // area lost to extra costs, see addBoundary) and this.dClimb.
    check(f) {
        const { fc, inR, vB, nStem } = this;
        if (!fc.faceOk[f]) return false;
        const fin = inR[f];
        if (fin && this.faces <= 1) return false;
        const a = fc.faceOff[f], b = fc.faceOff[f + 1];
        // A street of f is a "contact" if it is on the boundary now (it
        // leaves the boundary when f flips; the others join it). Contacts
        // must form one unbroken run.
        let contacts = 0, runs = 0, dLength = 0, dPen = 0, dClimb = 0;
        let prev = inR[fc.hFace[fc.faceHalf[b - 1] ^ 1]] !== fin;
        let stem = this.stem, stemLeaves = false;
        for (let k = a; k < b; k++) {
            const h = fc.faceHalf[k];
            const p = h >> 1;
            const contact = inR[fc.hFace[h ^ 1]] !== fin;
            const v = h & 1 ? fc.pTo[p] : fc.pFrom[p];   // vertex between the previous street and this one
            if (contact) {
                contacts++;
                if (!prev) runs++;
                dLength -= fc.pLen[p];
                if (fc.pPen) dPen += fc.pPen[p];
                if (fc.pClimb) dClimb -= fc.pClimb[p];
            } else {
                dLength += fc.pLen[p];
                if (fc.pPen) dPen -= fc.pPen[p];
                if (fc.pClimb) dClimb += fc.pClimb[p];
                // A vertex that joins the boundary must not be on it already
                // (the loop would touch itself).
                if (!prev && vB[v]) return false;
            }
            if (fc.vCut[v] && !this.validAfter(v, f)) return false;
            if (nStem) {
                if (prev && contact) {
                    if (nStem[v] === this.stem) stemLeaves = true;
                } else if (nStem[v] < stem) {
                    stem = nStem[v];
                }
            }
            prev = contact;
        }
        if (contacts === 0 || contacts === b - a || runs !== 1) return false;
        if (stemLeaves && stem === this.stem) {
            stem = this.scanStem(f);
            for (let k = a; k < b; k++) {
                const h = fc.faceHalf[k];
                const v = h & 1 ? fc.pTo[h >> 1] : fc.pFrom[h >> 1];
                if (inR[fc.hFace[h ^ 1]] === fin && nStem[v] < stem) stem = nStem[v];
            }
        }
        this.nextLength = this.length + dLength;
        this.nextStem = stem;
        this.dPen = dPen;
        this.dClimb = dClimb;
        return true;
    }

    // At a vertex with split ends (see buildFaces), after flipping face f
    // the loop must miss it, go straight through on the split road, or
    // turn there between roads that really meet.
    validAfter(v, f) {
        const { fc, inR } = this;
        let count = 0, first = -1;
        for (let k = fc.vOff[v]; k < fc.vOff[v + 1]; k++) {
            const p = fc.vPiece[k];
            const left = fc.hFace[2 * p], right = fc.hFace[2 * p + 1];
            if ((inR[left] ^ (left === f ? 1 : 0)) !== (inR[right] ^ (right === f ? 1 : 0))) {
                if (count++ && !this.canPass(first, p, v)) return false;
                first = p;
            }
        }
        return count === 0 || count === 2;
    }

    // Whether the loop can go from piece p to piece q at vertex v.
    canPass(p, q, v) {
        const cutP = this.cutEnd(p, v), cutQ = this.cutEnd(q, v);
        return cutP ? cutQ && this.fc.pEdge[p] === this.fc.pEdge[q] : !cutQ;
    }

    cutEnd(p, v) {
        const { fc } = this;
        return fc.pFrom[p] === v ? (fc.pCut[p] & 1) !== 0 : (fc.pCut[p] & 2) !== 0;
    }

    flip(f) {
        const { fc, inR } = this;
        const sign = inR[f] ? -1 : 1;
        inR[f] ^= 1;
        this.faces += sign;
        this.area += sign * fc.faceArea[f];
        if (fc.faceCover) this.covered += sign * fc.faceCover[f];
        for (let k = fc.faceOff[f]; k < fc.faceOff[f + 1]; k++) {
            const p = fc.faceHalf[k] >> 1;
            const boundary = inR[fc.hFace[2 * p]] !== inR[fc.hFace[2 * p + 1]];
            if (boundary && this.onB[p] < 0) this.addBoundary(p);
            else if (!boundary && this.onB[p] >= 0) this.removeBoundary(p);
        }
    }

    // Anneals from the loaded inside for `moves` flips, cooling from T0 to
    // T1 (in log-score units). Returns the best loop seen as
    // { edges, dirs, join, area, length, covered, stem, feasible } or null
    // if none was better than the start.
    anneal(moves, T0, T1, random) {
        const { fc, inR } = this;
        // (The enclosed area is the area less what extra costs take off,
        // plus those.)
        let current = this.logScore(this.area, this.length, this.covered, this.stem, this.climb, this.area + this.pen);
        let bestRank = this.rank(this.area, this.length, this.covered, this.stem, this.climb, this.area + this.pen);
        let best = current;
        const start = { log: current, rank: bestRank };
        let bestInside = null, atBest = true;
        const cool = Math.log(T1 / T0) / moves;
        for (let m = 0; m < moves; m++) {
            if (m % SOLVER.rerouteEvery === 0) {
                // Reroute a stretch of the loop (see reroute). Counts as
                // many single moves as it flips blocks, roughly.
                const T = T0 * Math.exp(cool * m);
                const move = this.reroute(random);
                if (!move) continue;
                const area = this.area + move.dArea, climb = this.climb + move.dClimb, real = area + this.pen - move.dPen;
                const next = this.logScore(area, this.length + move.dLength, this.covered + move.dCovered, move.stem, climb, real);
                if (next < current && random() >= Math.exp((next - current) / T)) continue;
                const rank = this.rank(area, this.length + move.dLength, this.covered + move.dCovered, move.stem, climb, real);
                const better = rank < bestRank || (rank === bestRank && next > best);
                if (atBest && !better) bestInside = inR.slice();
                this.applyMove(move);
                current = next;
                atBest = better;
                if (better) {
                    best = next;
                    bestRank = rank;
                }
                continue;
            }
            const p = this.bList[Math.floor(random() * this.bCount)];
            const left = fc.hFace[2 * p], right = fc.hFace[2 * p + 1];
            const inner = inR[left] ? left : right;
            const f = random() < 0.5 ? inner : (inner === left ? right : left);
            if (!this.check(f)) continue;
            const sign = inR[f] ? -1 : 1;
            const area = this.area + sign * fc.faceArea[f] + this.dPen;
            const covered = fc.faceCover ? this.covered + sign * fc.faceCover[f] : 0;
            const climb = this.climb + this.dClimb, real = area + this.pen - this.dPen;
            const next = this.logScore(area, this.nextLength, covered, this.nextStem, climb, real);
            if (next < current && random() >= Math.exp((next - current) / (T0 * Math.exp(cool * m)))) continue;
            const rank = this.rank(area, this.nextLength, covered, this.nextStem, climb, real);
            const better = rank < bestRank || (rank === bestRank && next > best);
            if (atBest && !better) bestInside = inR.slice();
            this.flip(f);
            this.stem = this.nextStem;
            current = next;
            atBest = better;
            if (better) {
                best = next;
                bestRank = rank;
            }
        }
        if (!atBest) {
            if (!bestInside) return null;
            this.setInside(bestInside);
        }
        if (best <= start.log && bestRank === start.rank) return null;
        return this.loop();
    }

    // A bigger move: replace the stretch of the loop between two of its
    // vertices a and b (a few streets apart) by the shortest path between
    // them just outside the loop (growing it) or just inside (shrinking it),
    // flipping all the blocks in between. Straightens out jagged stretches
    // that single-block moves are slow to fix. Returns { faces, dArea,
    // dLength, dCovered, dPen, dClimb, stem } or null if there is no such
    // path (dPen: the change in area lost to extra costs).
    reroute(random) {
        const { fc, inR, out, vB } = this;
        const stamp = ++this.stamp;
        const p0 = this.bList[Math.floor(random() * this.bCount)];
        const h0 = inR[fc.hFace[2 * p0]] ? 2 * p0 : 2 * p0 + 1;
        const a = h0 & 1 ? fc.pTo[p0] : fc.pFrom[p0];
        // a and b: vertices where the loop doesn't just run through on a
        // split road.
        if (this.cutEnd(p0, a)) return null;
        const k = 2 + Math.floor(random() * Math.min(30, this.bCount / 3));
        const stretch = [];
        let v = a, lengthS = 0, pen = 0, climb = 0;
        for (let i = 0; ; i++) {
            const h = out[v];
            stretch.push(h);
            lengthS += fc.pLen[h >> 1];
            if (fc.pPen) pen += fc.pPen[h >> 1];
            if (fc.pClimb) climb -= fc.pClimb[h >> 1];
            v = h & 1 ? fc.pFrom[h >> 1] : fc.pTo[h >> 1];
            if (v === a || stretch.length >= this.bCount - 2) return null;
            if (i + 1 >= k && !this.cutEnd(h >> 1, v)) break;
        }
        const b = v;

        // Shortest path a → b using only streets with the same side (both
        // outside, or both inside) and no other vertex of the loop.
        const grow = random() < 0.5;
        const { dist, prevPiece, seen, heap } = this;
        const bx = fc.vX[b], by = fc.vY[b];
        heap.size = 0;
        dist[a] = 0;
        seen[a] = stamp;
        prevPiece[a] = -1;
        // (Math.sqrt rather than Math.hypot here and in other hot loops:
        // several times faster.)
        heap.push(Math.sqrt((fc.vX[a] - bx) ** 2 + (fc.vY[a] - by) ** 2), a);
        const limit = 3 * lengthS;
        let found = false, pops = 0;
        while (heap.size > 0 && pops++ < SOLVER.reroutePops) {
            const u = heap.pop();
            if (u === b) {
                found = true;
                break;
            }
            const du = dist[u];
            if (du > limit) break;
            const via = prevPiece[u];
            for (let j = fc.vOff[u]; j < fc.vOff[u + 1]; j++) {
                const p = fc.vPiece[j];
                if (p === via) continue;
                const inL = inR[fc.hFace[2 * p]], inRt = inR[fc.hFace[2 * p + 1]];
                if (inL !== inRt || (inL === 1) !== !grow) continue;
                if (fc.vCut[u] && (via >= 0 ? !this.canPass(via, p, u) : this.cutEnd(p, u))) continue;
                const w = fc.pFrom[p] === u ? fc.pTo[p] : fc.pFrom[p];
                if (w !== b && vB[w]) continue;
                if (w === b && this.cutEnd(p, b)) continue;
                const dw = du + fc.pLen[p];
                if (seen[w] === stamp && dw >= dist[w]) continue;
                seen[w] = stamp;
                dist[w] = dw;
                prevPiece[w] = p;
                heap.push(dw + Math.sqrt((fc.vX[w] - bx) ** 2 + (fc.vY[w] - by) ** 2), w);
            }
        }
        if (!found) return null;
        return this.pathMove(stretch, a, b, grow, lengthS, pen, climb, dist[b]);
    }

    // The move that replaces `stretch` (the loop's half-edges from a to b,
    // whose length, area lost to extra costs and climb are lengthS, pen and
    // -climb) by the path from a to b of the last path search (prevPiece),
    // of length lengthP, just outside the loop (grow) or just inside,
    // flipping all the blocks in between. Returns { faces, dArea, dLength,
    // dCovered, dPen, dClimb, stem } (dPen: the change in area lost to
    // extra costs), or null if those aren't blocks that can flip.
    pathMove(stretch, a, b, grow, lengthS, pen, climb, lengthP) {
        const { fc, inR, prevPiece } = this;
        const stamp = ++this.stamp;
        for (const h of stretch) this.onPath[h >> 1] = stamp;
        const pathVertices = [];
        for (let w = b; w !== a;) {
            const p = prevPiece[w];
            this.onPath[p] = stamp;
            if (fc.pPen) pen -= fc.pPen[p];
            if (fc.pClimb) climb += fc.pClimb[p];
            w = fc.pFrom[p] === w ? fc.pTo[p] : fc.pFrom[p];
            if (w !== a) pathVertices.push(w);
        }

        // The blocks between the stretch and the path: on the stretch's
        // right (growing) or left (shrinking), up to the path.
        const faces = [];
        const stack = [];
        for (const h of stretch) stack.push(fc.hFace[grow ? h ^ 1 : h]);
        let dArea = 0, dCovered = 0;
        while (stack.length) {
            const f = stack.pop();
            if (this.mark[f] === stamp) continue;
            this.mark[f] = stamp;
            if (fc.faceArea[f] < 0 || inR[f] !== (grow ? 0 : 1)) return null;
            faces.push(f);
            dArea += fc.faceArea[f];
            if (fc.faceCover) dCovered += fc.faceCover[f];
            if (!grow && faces.length >= this.faces) return null;
            for (let i = fc.faceOff[f]; i < fc.faceOff[f + 1]; i++) {
                const p = fc.faceHalf[i] >> 1;
                if (this.onPath[p] !== stamp) stack.push(fc.hFace[fc.faceHalf[i] ^ 1]);
            }
        }
        if (faces.length === 0) return null;
        const sign = grow ? 1 : -1;

        let stem = 0;
        if (this.nStem) {
            // The stretch's inner vertices leave the loop; the path's join it.
            const nStem = this.nStem;
            stem = this.stem;
            for (let i = 1; i < stretch.length; i++) {
                const h = stretch[i];
                if (nStem[h & 1 ? fc.pTo[h >> 1] : fc.pFrom[h >> 1]] === this.stem) stem = Infinity;
            }
            if (stem === Infinity) {
                const leaving = new Set(stretch.slice(1).map(h => h & 1 ? fc.pTo[h >> 1] : fc.pFrom[h >> 1]));
                for (let i = 0; i < this.bCount; i++) {
                    const p = this.bList[i];
                    for (const w of [fc.pFrom[p], fc.pTo[p]]) if (!leaving.has(w) && nStem[w] < stem) stem = nStem[w];
                }
            }
            for (const w of pathVertices) if (nStem[w] < stem) stem = nStem[w];
        }
        return { faces, dArea: sign * dArea + pen, dCovered: sign * dCovered, dLength: lengthP - lengthS, dPen: pen, dClimb: climb, stem };
    }

    // Applies a move (see pathMove).
    applyMove(move) {
        const { fc } = this;
        for (const f of move.faces) this.flip(f);
        // Flipping blocks one by one can pass through states where out[] is
        // overwritten; set it again around them.
        for (const f of move.faces) {
            for (let k = fc.faceOff[f]; k < fc.faceOff[f + 1]; k++) {
                const p = fc.faceHalf[k] >> 1;
                if (this.onB[p] >= 0) this.setOut(p);
            }
        }
        this.stem = move.stem;
    }

    // Replaces detours (see SOLVER.detourMaxM): short stretches of the loop
    // much longer than another way between their ends (minor roads counted
    // as longer: see pDet), such as a dip into a parking lot for a little
    // more area, each by that other way, if that costs no more than
    // detourLoss of the score and misses no more limits. Longest detours
    // first. Returns how many were replaced.
    straighten() {
        const { fc } = this;
        if (!fc.pDet || this.bCount < 4) return 0;
        const maxLoss = Math.log(1 + SOLVER.detourLoss);
        let removed = 0;
        for (let round = 0; round < 200; round++) {
            const move = this.worstDetour(maxLoss);
            if (!move) break;
            this.applyMove(move);
            removed++;
        }
        return removed;
    }

    // The longest detour that can be replaced (see straighten), as a move
    // (see pathMove), or null.
    worstDetour(maxLoss) {
        const { fc, inR, out, vB, dist, prevPiece, seen, heap } = this;
        const { detourMaxM: maxM, detourMinM: minM, detourRatio: ratio } = SOLVER;
        const pDet = fc.pDet;
        // The loop in order: vertices, the half-edges leaving them, and the
        // length so far (twice round, for stretches past the end).
        const p0 = this.bList[0];
        const h0 = inR[fc.hFace[2 * p0]] ? 2 * p0 : 2 * p0 + 1;
        const v0 = h0 & 1 ? fc.pTo[p0] : fc.pFrom[p0];
        const verts = [], halves = [];
        for (let v = v0; ;) {
            const h = out[v];
            if (h < 0 || verts.length > this.bCount) return null;
            verts.push(v);
            halves.push(h);
            v = h & 1 ? fc.pFrom[h >> 1] : fc.pTo[h >> 1];
            if (v === v0) break;
        }
        const n = verts.length;
        const cum = new Float64Array(2 * n + 1);
        for (let k = 0; k < 2 * n; k++) cum[k + 1] = cum[k] + pDet[halves[k % n] >> 1];
        const most = Math.min(maxM, cum[n] / 3);
        if (!this.target || this.target.length < fc.V) this.target = new Uint32Array(fc.V);
        const target = this.target;
        const current = this.logScore(this.area, this.length, this.covered, this.stem, this.climb, this.area + this.pen);
        const rank = this.rank(this.area, this.length, this.covered, this.stem, this.climb, this.area + this.pen);
        let best = null, bestExcess = 0;
        for (let i = 0; i < n; i++) {
            const a = verts[i];
            if (this.cutEnd(halves[i] >> 1, a)) continue;
            // Only where the loop comes back toward itself (no other way can
            // be shorter than a straight line).
            let suspect = false, last = i;
            for (let j = i + 1; j < i + n - 1 && cum[j] - cum[i] <= most; j++) {
                last = j;
                const b = verts[j % n], S = cum[j] - cum[i];
                const straight = Math.sqrt((fc.vX[b] - fc.vX[a]) ** 2 + (fc.vY[b] - fc.vY[a]) ** 2);
                if (S - straight >= minM && S >= ratio * straight) suspect = true;
            }
            if (!suspect) continue;
            for (const grow of [false, true]) {
                // Shortest ways from a to the next vertices of the loop
                // (up to `last`), on one side of it.
                const stamp = ++this.stamp;
                for (let j = i + 1; j <= last; j++) target[verts[j % n]] = stamp;
                heap.size = 0;
                dist[a] = 0;
                seen[a] = stamp;
                prevPiece[a] = -1;
                heap.push(0, a);
                const limit = cum[last] - cum[i] - minM;
                while (heap.size > 0) {
                    const u = heap.pop();
                    const du = dist[u];
                    if (du > limit) break;
                    if (u !== a && target[u] === stamp) continue;
                    const via = prevPiece[u];
                    for (let k = fc.vOff[u]; k < fc.vOff[u + 1]; k++) {
                        const p = fc.vPiece[k];
                        if (p === via) continue;
                        const inL = inR[fc.hFace[2 * p]], inRt = inR[fc.hFace[2 * p + 1]];
                        if (inL !== inRt || (inL === 1) !== !grow) continue;
                        if (fc.vCut[u] && (via >= 0 ? !this.canPass(via, p, u) : this.cutEnd(p, u))) continue;
                        const w = fc.pFrom[p] === u ? fc.pTo[p] : fc.pFrom[p];
                        const isTarget = target[w] === stamp;
                        if (!isTarget && vB[w]) continue;
                        if (isTarget && this.cutEnd(p, w)) continue;
                        const dw = du + pDet[p];
                        if (seen[w] === stamp && dw >= dist[w]) continue;
                        seen[w] = stamp;
                        dist[w] = dw;
                        prevPiece[w] = p;
                        heap.push(dw, w);
                    }
                }
                // Detours ending at each vertex reached, longest first.
                const found = [];
                for (let j = i + 1; j <= last; j++) {
                    const b = verts[j % n];
                    if (seen[b] !== stamp || this.cutEnd(halves[(j - 1) % n] >> 1, b)) continue;
                    const S = cum[j] - cum[i], P = dist[b];
                    if (S - P >= minM && S >= ratio * P && S - P > bestExcess) found.push([S - P, j]);
                }
                found.sort((x, y) => y[0] - x[0]);
                for (const [excess, j] of found) {
                    const b = verts[j % n];
                    const stretch = [];
                    let lengthS = 0, pen = 0, climb = 0;
                    for (let k = i; k < j; k++) {
                        const h = halves[k % n];
                        stretch.push(h);
                        lengthS += fc.pLen[h >> 1];
                        if (fc.pPen) pen += fc.pPen[h >> 1];
                        if (fc.pClimb) climb -= fc.pClimb[h >> 1];
                    }
                    let lengthP = 0;
                    for (let w = b; w !== a;) {
                        const p = prevPiece[w];
                        lengthP += fc.pLen[p];
                        w = fc.pFrom[p] === w ? fc.pTo[p] : fc.pFrom[p];
                    }
                    const move = this.pathMove(stretch, a, b, grow, lengthS, pen, climb, lengthP);
                    if (!move) continue;
                    const area = this.area + move.dArea, climbNext = this.climb + move.dClimb, real = area + this.pen - move.dPen;
                    const next = this.logScore(area, this.length + move.dLength, this.covered + move.dCovered, move.stem, climbNext, real);
                    if (!(current - next <= maxLoss)) continue;
                    if (this.rank(area, this.length + move.dLength, this.covered + move.dCovered, move.stem, climbNext, real) > rank) continue;
                    best = move;
                    bestExcess = excess;
                    break;
                }
            }
        }
        return best;
    }

    // The boundary as a loop of merged edges, starting at the junction
    // closest to the start (start mode) or any junction.
    loop() {
        const { fc, g, inR, nStem, out } = this;
        let first = -1;
        for (let i = 0; i < this.bCount; i++) {
            const p = this.bList[i];
            const h = inR[fc.hFace[2 * p]] ? 2 * p : 2 * p + 1;   // inside on the left
            const v = h & 1 ? fc.pTo[p] : fc.pFrom[p];
            if (v < g.N && !this.cutEnd(p, v) && (first < 0 || (nStem && nStem[v] < nStem[first]))) first = v;
        }
        const edges = [], dirs = [];
        let v = first;
        do {
            const h = out[v];
            const p = h >> 1;
            const e = fc.pEdge[p];
            if (edges[edges.length - 1] !== e) {
                edges.push(e);
                dirs.push(h & 1 ? -1 : 1);
            }
            v = h & 1 ? fc.pFrom[p] : fc.pTo[p];
        } while (v !== first && edges.length <= this.bCount);
        return {
            edges, dirs, join: first,
            area: this.area, length: this.length, covered: this.covered, stem: this.stem, climb: this.climb
        };
    }
}
