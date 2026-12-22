// --------------------------------------------------------------------------
// Search (runs in a worker, or on the main thread as a fallback)
// --------------------------------------------------------------------------

// params:
//   mode            "start" | "area"
//   start           { lat, lng }                 (start)
//   maxLengthM      number                       (start)
//   target          [{ lat, lng }] outline       (area)
//   coverage        0..1                         (area)
//   center, anchor  { lat, lng }                 (optional: improve a rough
//   reference       [{ lat, lng }]               loop found earlier: sweep
//                   around its centre, through the junction nearest
//                   `anchor`, and every other sweep in order along the
//                   rough loop itself)
// data: prepareGraph(…).data. worker, workers: this search takes centres
// worker, worker + workers, worker + 2·workers, … of the shared sequence.
//
// run() is an endless generator that yields { roundDone: true, improved,
// index } after every sweep. leader() is the best loop so far.
class SweepSearch {
    constructor(data, params, worker = 0, workers = 1) {
        const g = this.g = data;
        this.params = params;
        this.worker = worker;
        this.workers = workers;
        this.isStart = params.mode === "start";
        const { mode, maxLengthM, coverage, maxCoverage, aimCoverage, minLengthM, minAreaM2, maxAreaM2, minClimbM, maxClimbM } = params;
        this.objective = { mode, maxLengthM, coverage, maxCoverage, aimCoverage, minLengthM, minAreaM2, maxAreaM2, minClimbM, maxClimbM };
        this.scratch = {};
        this.exact = Boolean(g.eClimb) || hasLimits(params);
        this.random = mulberry32(1 + worker);
        this.rounds = 0;
        this.evaluations = 0;
        this.best = null;
        const projection = g.equalArea ? equalAreaProjection(g.lat0, g.lng0) : null;
        const project = projection ? projection.toXY : (p) => ({ x: (p.lng - g.lng0) * g.kx, y: (p.lat - g.lat0) * g.ky });
        this.toLatLng = projection ? (p) => projection.toLatLng(p.x, p.y) : (p) => ({ lat: p.y / g.ky + g.lat0, lng: p.x / g.kx + g.lng0 });
        this.fixedCenter = params.center ? project(params.center) : null;
        this.reference = params.reference ? params.reference.map(project) : null;
        this.along = this.reference ? positionsAlong(g.faces, this.reference) : null;

        if (this.isStart) {
            // Junctions the loop can be joined at: the closest one to the
            // start along the roads, and others not much further. (Not
            // junctions with a road passing right over them.)
            const nStem = g.nStem, vCut = g.faces.vCut;
            let closest = Infinity;
            for (let n = 0; n < g.N; n++) if (!vCut[n]) closest = Math.min(closest, nStem[n]);
            if (closest === Infinity) throw new Error(noLoopMessage(params));
            this.joins = [...Array(g.N).keys()]
                .filter(n => !vCut[n] && nStem[n] <= closest + SOLVER.stemSlackM)
                .sort((a, b) => nStem[a] - nStem[b])
                .slice(0, 4);
            this.origin = { x: g.startX, y: g.startY };
            this.radius = params.maxLengthM / (2 * Math.PI);
        } else {
            this.targetXY = params.target.map(project);
            const meter = createCoverageMeter(this.targetXY);
            this.targetArea = this.objective.targetArea = meter.targetArea;
            this.origin = polygonCentroidXY(this.targetXY);
            this.radius = Math.sqrt(this.targetArea / Math.PI);
            const hull = convexHull(this.targetXY);
            let perimeter = 0;
            hull.forEach((p, i) => { perimeter += Math.hypot(hull[(i + 1) % hull.length].x - p.x, hull[(i + 1) % hull.length].y - p.y); });
            // Loops longer than this can't be rounder than ones that are
            // shorter and still cover enough (or are over the limit).
            // With an upper bound on coverage (or area), loops much longer
            // than a circle around that much would be too jagged to win, and
            // a tighter budget gives the sweep finer length steps (see
            // lengthBuckets), so it can land in a narrow range.
            const most = Math.min((maxCoverage || Infinity) * this.targetArea, maxAreaM2 || Infinity);
            const bounded = 2 * Math.sqrt(Math.PI * most) / Math.sqrt(SOLVER.leastRoundness);
            this.budget = Math.min(Math.max(1.5 * perimeter, 2.5 * Math.PI * this.radius, 1.2 * (minLengthM || 0)), maxLengthM || Infinity, Math.max(bounded, 1.2 * (minLengthM || 0)));
            // How far out from the middle loops reach, as a share of the
            // target's size: enough to cover the target (and any smallest
            // area), but no more than the length limit or largest area
            // allow.
            const r = this.radius;
            this.reach = Math.min(Math.max(Math.sqrt(coverage), Math.sqrt((minAreaM2 || 0) / this.targetArea)),
                (maxLengthM || Infinity) / (2 * Math.PI * r), Math.sqrt((maxAreaM2 || Infinity) / this.targetArea));
            this.anchor = params.anchor ? project(params.anchor) : null;
            // The radius of a circle as big as the loop asked for. Much
            // smaller than the target, the loop can be anywhere in it: then
            // every other sweep is centred on one of the spots where the
            // roads allow a loop that size (see spots), not near the middle,
            // which can have no roads round it (Siberia, the Amazon).
            const want = (maxCoverage ? (coverage + maxCoverage) / 2 : coverage) * this.targetArea;
            this.loopRadius = Math.min(Math.sqrt(Math.max(want, minAreaM2 || 0) / Math.PI), (maxLengthM || Infinity) / (2 * Math.PI),
                Math.sqrt((maxAreaM2 || Infinity) / Math.PI));
            this.spotted = !params.center && this.loopRadius < SOLVER.spotsBelow * this.radius;
        }
    }

    // Spots for a loop of loopRadius: points of a grid over the target
    // around which a circle that size has roads near most of it, and is at
    // least half inside the target, best first. Computed once.
    spots() {
        if (this.spotList) return this.spotList;
        const { g, targetXY } = this;
        const rc = this.loopRadius, nearest = this.nearestMain();
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const p of targetXY) {
            minX = Math.min(minX, p.x);
            maxX = Math.max(maxX, p.x);
            minY = Math.min(minY, p.y);
            maxY = Math.max(maxY, p.y);
        }
        const step = Math.max(rc / 2, Math.sqrt((maxX - minX) * (maxY - minY) / SOLVER.spotGrid));
        const ring = SOLVER.spotRing, list = [];
        for (let y = minY + step / 2; y < maxY; y += step) {
            for (let x = minX + step / 2; x < maxX; x += step) {
                if (!insideRing(targetXY, x, y)) continue;
                // (Roads round it, and enough of it inside the target: a
                // loop can follow roads outside it for a stretch.)
                let roads = 0, inside = 0;
                for (let k = 0; k < ring; k++) {
                    const px = x + rc * Math.cos(2 * Math.PI * k / ring), py = y + rc * Math.sin(2 * Math.PI * k / ring);
                    if (insideRing(targetXY, px, py)) inside++;
                    const n = nearest(px, py);
                    if (n >= 0 && (g.x[n] - px) ** 2 + (g.y[n] - py) ** 2 < (0.35 * rc) ** 2) roads++;
                }
                list.push({ x, y, roads, inside, score: roads + inside });
            }
        }
        list.sort((a, b) => b.score - a.score);
        // (The ones with roads most of the way round, or the best few.)
        const good = list.filter(p => p.roads >= 0.75 * ring && p.inside >= ring / 2);
        this.spotList = (good.length ? good : list.filter(p => p.roads >= ring / 2).slice(0, 10)).slice(0, SOLVER.maxSpots);
        return this.spotList;
    }

    leader() {
        return this.best;
    }

    *run() {
        for (;;) {
            const before = this.best;
            const index = this.worker + this.workers * this.rounds;
            this.sweep(index);
            this.rounds++;
            yield { roundDone: true, improved: this.best !== before, index };
        }
    }

    // Sweep number i of the shared sequence.
    sweep(i) {
        const { g, isStart } = this;
        if (this.reference && this.rounds === 0) {
            // Improving a rough loop (every search, on its first sweep): start
            // from the rough loop itself, traced on these roads and polished.
            const traced = untangleLoop(g, traceLoop(g, this.reference));
            // (If it can't be polished, e.g. as it crosses itself at an
            // interchange, it is still a loop on the real roads; but then
            // this search's first sweep goes in order along the rough loop
            // too, which can't cross itself, and is preferred if about as
            // good: everything after it can be polished.)
            // (If it can't be traced at all, e.g. where the rough loop comes
            // back close to itself, only that sweep in order along it.)
            const clean = traced && this.polishLoop(traced, true);
            this.alongFirst = !clean;
            const loop = clean || (traced && this.measureLoop(traced));
            if (loop) {
                const cand = this.candidate(loop, loop.join, loop.stem, this.fixedCenter);
                cand.centroid = loopCentroid(g, cand.edges, cand.dirs);
                this.best = cand;
            }
        }
        // Improving a rough loop: after the first sweep, mostly reroute the
        // best loop stretch by stretch.
        const alongFirst = this.alongFirst;
        this.alongFirst = false;
        if (this.reference && this.best && i % 4 !== 0 && !alongFirst) {
            this.refine(i);
            return;
        }

        // Every few sweeps a search re-centres on its best loop so far. The
        // other sweeps of all searches together take consecutive points of
        // the evenly spread sequence: skipping every few points instead
        // would leave whole directions out.
        const every = SOLVER.recentreEvery;
        const recentreSlot = this.rounds % every === every - 1;
        const recentre = this.best && recentreSlot;
        const fresh = this.worker + this.workers * (this.rounds - Math.floor(this.rounds / every));
        const [u, v, w] = r3(recentreSlot ? 1e6 + i : fresh);
        let center, spotted = false;
        if (this.fixedCenter) {
            // Improving a rough loop: its own centre first, then nearby.
            const spread = i === 0 ? 0 : 0.15 * this.radius * Math.sqrt(u);
            center = { x: this.fixedCenter.x + spread * Math.cos(2 * Math.PI * v), y: this.fixedCenter.y + spread * Math.sin(2 * Math.PI * v) };
        } else if (recentre) {
            const c = this.best.centroid;
            const spread = 0.1 * this.radius * Math.sqrt(u);
            center = { x: c.x + spread * Math.cos(2 * Math.PI * v), y: c.y + spread * Math.sin(2 * Math.PI * v) };
        } else if (isStart) {
            // Where a loop through the start is centred: about a loop's
            // radius away (a circle's or a square's, with the start
            // anywhere on it), now and then anywhere nearer.
            const r = this.radius * (i % 5 === 4 ? Math.sqrt(0.04 + 1.1 * u) : 0.6 + 0.6 * u);
            center = { x: this.origin.x + r * Math.cos(2 * Math.PI * v), y: this.origin.y + r * Math.sin(2 * Math.PI * v) };
        } else if (this.spotted && fresh % 2 === 1 && this.spots().length) {
            const spots = this.spots(), spot = spots[Math.floor(u * spots.length)];
            const r = 0.15 * this.loopRadius * Math.sqrt(w);
            center = { x: spot.x + r * Math.cos(2 * Math.PI * v), y: spot.y + r * Math.sin(2 * Math.PI * v) };
            spotted = true;
        } else {
            const r = 0.35 * this.radius * Math.sqrt(u);
            center = { x: this.origin.x + r * Math.cos(2 * Math.PI * v), y: this.origin.y + r * Math.sin(2 * Math.PI * v) };
        }

        let s, budget, stem = 0, mu = 0, target = null;
        if (isStart) {
            // Mostly the closest join; now and then another one.
            const k = this.joins.length > 1 && i % 4 === 3 ? 1 + Math.floor(w * (this.joins.length - 1)) : 0;
            s = this.joins[k];
            stem = g.nStem[s];
            budget = this.params.maxLengthM - 2 * stem;
        } else {
            // A junction on the target's outline (or the rough loop's), in a
            // direction that turns by the golden angle each sweep.
            const phi = 2 * Math.PI * w;
            // (On the outline shrunk to the coverage, or as far out as a
            // little beyond it.)
            // With a climb limit, every other sweep also tries smaller loops
            // (the climb limit comes before the coverage target).
            const k = this.reach, spread = (i * 0.6180339887) % 1;
            // (No further out than the largest share asked for.)
            const top = Math.max(k, Math.min(1.05, Math.sqrt(this.params.maxCoverage || Infinity)));
            const scale = this.params.maxClimbM != null && i % 2 === 1 ? k * (0.25 + 0.75 * spread) : k + (top - k) * spread;
            let at = this.anchor && (this.fixedCenter || i % 2 === 0) ? this.anchor : outlinePoint(this.targetXY, center, phi, scale);
            if (spotted) {
                // (Round a spot: a circle of the size asked for, or a little
                // bigger, within the target.)
                const far = outlinePoint(this.targetXY, center, phi, 1);
                const r = Math.min(this.loopRadius * (1 + 0.25 * spread), 0.97 * Math.hypot(far.x - center.x, far.y - center.y));
                at = { x: center.x + r * Math.cos(phi), y: center.y + r * Math.sin(phi) };
            }
            s = nearestJunction(g, at.x, at.y, n => !g.faces.vCut[n] && g.faces.vMain[n] && straddles(g.faces, n, center));
            budget = this.budget;
            const weights = SOLVER.coverageWeights;
            mu = weights[(i + (i / weights.length | 0)) % weights.length];
            target = polarTarget(this.targetXY, center.x, center.y, Math.atan2(g.y[s] - center.y, g.x[s] - center.x), SOLVER.coverageBins);
        }

        const objective = this.objective;
        // With climb limits, sweeps take turns counting climb as lost area
        // (heavily, lightly, not at all; or as gained area, for the least
        // climb), so some look for flat loops, others ignore hills.
        let climbWeight = 0;
        if (g.eClimb) {
            const weights = this.params.maxClimbM != null ? [0, 1, 4, 16] : [0, -1, -4];
            climbWeight = weights[i % weights.length] * 0.8 * (isStart ? budget : Math.min(2 * Math.PI * this.radius, this.budget)) / (2 * Math.PI);
        }
        const close = isStart
            ? (area, covered, length, climb) => scoreLoop({ length: length + 2 * stem, area, climb, repeats: 0 }, objective)
            : (area, covered, length, climb) => scoreLoop({ length, area, climb, coverage: covered / this.targetArea, repeats: 0 }, objective);
        // Marginal area per meter of length for a round loop of this size.
        // (Area mode: a round loop of the target's size, or with an upper
        // bound on coverage, of the size asked for.)
        const size = spotted ? this.loopRadius
            : this.params.maxCoverage ? Math.sqrt((this.params.coverage + this.params.maxCoverage) / 2 * this.targetArea / Math.PI) : this.radius;
        const lambda = 0.8 * (isStart ? budget : Math.min(2 * Math.PI * size, this.budget)) / (2 * Math.PI) * (1 + mu);
        // Improving a rough loop: the first sweep goes in order along it
        // rather than around the centre, so it can follow its every wiggle.
        const along = this.along && (i === 1 || alongFirst) ? this.along : null;
        let swept = budget > 0 ? sweepLoop(g, s, center.x, center.y, budget,
            { K: SOLVER.lengthBuckets, mu, lambda, target, close, climbWeight, order: along?.order, period: along?.period }, this.scratch) : null;
        this.evaluations++;
        if (swept) this.consider(swept, s, stem, center, alongFirst);
        if (isStart) {
            // Where no loop through the start fits the length (or a sweep
            // finds none on a sparse map), one grown block by block, which
            // may be too long: better than none, and the warning says so.
            if (!swept && (!this.best || rankOf(this.best) > 0)) {
                const grown = this.growLoop(center);
                if (grown) this.consider(grown, grown.join, grown.stem, center, false, true);
            }
            return;
        }
        // Where no loop moves forward in angle all the way round, or none
        // that reaches the coverage target (a long thin country, a sparse
        // map of major roads): also a loop grown block by block.
        // Also, as these sweeps find nothing on such a map, a circle of the
        // size asked for followed along the roads. (While the target is out
        // of reach, after the first few sweeps only now and then: polishing
        // these takes a while, and it may be out of reach for good.)
        const after = this.rounds - SOLVER.fallbackAfter;
        const missing = this.params.rough && this.best && rankOf(this.best) >= 2 && after >= 0 && (after < SOLVER.fallbackSweeps || i % 4 === 0);
        const failed = !swept && (spotted || !this.best || (this.params.rough && rankOf(this.best) >= 2));
        if (!this.fixedCenter && (failed || missing)) {
            // (A little bigger: the roads round it are mostly further in.)
            const r = (spotted ? this.loopRadius : this.radius * this.reach) * (1.05 + 0.3 * ((i * 0.381966) % 1));
            const traced = this.circleLoop(center, r);
            if (traced) this.consider(traced, traced.join, 0, center, false, true);
            const grown = this.growLoop(center);
            if (grown) this.consider(grown, grown.join, 0, center, false, true);
        }
    }

    // A loop along the roads round a circle (see traceLoop), or null.
    circleLoop(center, radius) {
        const ring = Array.from({ length: SOLVER.circleStops }, (_, k) => ({
            x: center.x + radius * Math.cos(2 * Math.PI * k / SOLVER.circleStops),
            y: center.y + radius * Math.sin(2 * Math.PI * k / SOLVER.circleStops)
        }));
        // (Stops a 2000th of the way round apart: a circle across a country
        // mostly far from any road would otherwise take a long while.)
        const loop = untangleLoop(this.g, traceLoop(this.g, ring, this.nearestMain(), Math.max(300, 2 * Math.PI * radius / 2000)));
        return loop && this.measureLoop(loop);
    }

    // Finds the junction of the main part of the map nearest a point.
    nearestMain() {
        if (!this.findMain) {
            const { g } = this, F = g.faces;
            const main = [];
            for (let n = 0; n < g.N; n++) if (F.vMain[n] && !F.vCut[n]) main.push(n);
            const find = junctionFinder({ N: main.length, x: Float64Array.from(main, n => g.x[n]), y: Float64Array.from(main, n => g.y[n]) });
            this.findMain = (px, py) => {
                const k = find(px, py);
                return k < 0 ? -1 : main[k];
            };
        }
        return this.findMain;
    }

    // A loop found by a sweep: polished block by block if it comes close to
    // the best sweep so far (always: a loop grown or traced round a circle,
    // which is rarely good as it is), and kept if it's the best.
    consider(swept, s, stem, center, alongFirst, polish = false) {
        const { isStart, g } = this;
        let cand = this.candidate(swept, s, stem, center);
        const best = this.best;
        const top = this.bestSwept;
        if (!top || isBetterResult(cand, top)) this.bestSwept = cand;
        const within = isStart ? 0 : SOLVER.polishWithin;
        if (polish || !top || rankOf(cand) <= rankOf(top) && cand.score >= top.score * (1 - within)) {
            const polished = this.polishLoop(swept);
            if (polished) {
                const next = this.candidate(polished, isStart ? polished.join : s, polished.stem, center);
                if (isBetterResult(next, cand)) cand = next;
            }
        }
        const cleaner = alongFirst && best && rankOf(cand) <= rankOf(best) && cand.score >= 0.97 * best.score;
        if (!best || isBetterResult(cand, best) || cleaner) {
            cand.centroid = loopCentroid(g, cand.edges, cand.dirs);
            this.best = cand;
        }
    }

    // One pass of rerouting the best loop, stretch by stretch: each stretch
    // between two junctions (a "window", a few km to a few dozen km long)
    // is replaced by the best path between its ends that keeps moving
    // forward along the loop (sweepLoop with an end), if that makes the
    // whole loop better. A stretch that can't be improved (or rerouted at
    // all, e.g. a cloverleaf ramp under its own bridge) stays as it is, so
    // one awkward spot can't block the rest of a very long loop.
    refine(i) {
        const { g, isStart, objective } = this;
        const F = g.faces;
        const c = this.fixedCenter || this.best.centroid;
        const [u, v, w] = r3(i);
        const target = isStart ? null : (this.refineTarget ||= polarTarget(this.targetXY, c.x, c.y, 0, SOLVER.coverageBins));
        let loop = this.best;
        // (Kept while the best loop stays the same.)
        if (this.alongBest !== loop) {
            this.alongBest = loop;
            const along = positionsAlong(F, loopPoints(g, loop.edges, loop.dirs), 0);
            // Vertices by position along the loop, so a window's sweep only
            // looks at the vertices in its stretch.
            const byOrder = Int32Array.from({ length: F.V }, (_, k) => k);
            sortByKey(byOrder, Float64Array.from(along.order, o => o / along.period * 2 * Math.PI * (1 - 1e-12)));
            this.alongLoop = { along, byOrder, sortedPos: Float64Array.from(byOrder, k => along.order[k]) };
        }
        const { along, byOrder, sortedPos } = this.alongLoop;
        const weights = SOLVER.coverageWeights;
        const mu = isStart ? 0 : weights[Math.floor(w * weights.length)];
        const stem = loop.metrics.stem || 0;
        // With climb limits, as in sweep (the same for the whole pass).
        let climbWeight = 0;
        if (g.eClimb) {
            const cw = this.params.maxClimbM != null ? [0, 1, 4, 16] : [0, -1, -4];
            climbWeight = cw[i % cw.length] * 0.8 * loop.metrics.length / (2 * Math.PI);
        }

        // The loop as pieces: start vertex, piece, direction, and the index
        // of its merged edge in loop.edges.
        const unpack = (lp) => {
            const verts = [], pcs = [], dirs = [], edgeAt = [];
            lp.edges.forEach((e, k) => {
                if (lp.dirs[k] === 1) for (let p = F.eOff[e]; p < F.eOff[e + 1]; p++) { verts.push(F.pFrom[p]); pcs.push(p); dirs.push(1); edgeAt.push(k); }
                else for (let p = F.eOff[e + 1] - 1; p >= F.eOff[e]; p--) { verts.push(F.pTo[p]); pcs.push(p); dirs.push(-1); edgeAt.push(k); }
            });
            const n = pcs.length;
            const cumL = new Float64Array(n + 1), cumA = new Float64Array(n + 1), cumC = new Float64Array(n + 1), cumK = new Float64Array(n + 1);
            for (let k = 0; k < n; k++) {
                const a = verts[k], b = verts[(k + 1) % n], p = pcs[k];
                const ax = F.vX[a] - c.x, ay = F.vY[a] - c.y, bx = F.vX[b] - c.x, by = F.vY[b] - c.y;
                cumL[k + 1] = cumL[k] + F.pLen[p];
                cumA[k + 1] = cumA[k] + ((dirs[k] === 1 ? F.pCross[p] : -F.pCross[p]) - (c.x * (F.vY[b] - F.vY[a]) - c.y * (F.vX[b] - F.vX[a]))) / 2 - (F.pPen ? F.pPen[p] : 0) -
                    (climbWeight ? climbWeight * F.pClimb[p] : 0);
                cumC[k + 1] = cumC[k] + (target ? fanCover(target, ax, ay, bx, by, 0) : 0);
                cumK[k + 1] = cumK[k] + (F.pClimb ? F.pClimb[p] : 0);
            }
            return { verts, edgeAt, n, cumL, cumA, cumC, cumK };
        };
        let L = unpack(loop);
        const total = () => L.cumL[L.n];
        const firstAfter = (o) => {
            let lo = 0, hi = F.V;
            while (lo < hi) {
                const mid = (lo + hi) >> 1;
                if (sortedPos[mid] <= o) lo = mid + 1;
                else hi = mid;
            }
            return lo;
        };
        const between = (sV, eV) => {
            const a = firstAfter(along.order[sV]), b = firstAfter(along.order[eV]);
            const out = [sV];
            if (a <= b) for (let k = a; k < b; k++) out.push(byOrder[k]);
            else {
                for (let k = a; k < F.V; k++) out.push(byOrder[k]);
                for (let k = 0; k < b; k++) out.push(byOrder[k]);
            }
            return out;
        };
        // Window length: from 3 km (or a 400th of a very long loop) up to
        // 25 km or a twelfth of the loop (spread evenly on a log scale), at
        // most a third of the loop.
        const wMin = Math.max(3000, total() / SOLVER.refineWindows), wMax = Math.max(25000, total() / 12);
        const W = Math.min(wMin * Math.max(1, wMax / wMin) ** u, total() / 3);
        const isEnd = (vtx) => vtx < g.N && !F.vCut[vtx] && !(isStart && vtx === loop.s);
        const sum = (arr, a, b) => b >= a ? arr[b] - arr[a] : arr[L.n] - arr[a] + arr[b];

        let pos = v * W;
        const stop = pos + total();
        while (pos < stop) {
            // Window ends: the first junctions at or after pos and pos + W.
            const n = L.n;
            const find = (from) => {
                const at = ((from % total()) + total()) % total();
                let k = 0;
                while (k < n && L.cumL[k] < at) k++;
                for (let t = 0; t < n; t++) if (isEnd(L.verts[(k + t) % n])) return (k + t) % n;
                return -1;
            };
            const a = find(pos);
            if (a < 0) break;
            const b = find(L.cumL[a] + W);
            if (b < 0 || b === a) break;
            const winLen = sum(L.cumL, a, b);
            pos += Math.max(W / 2, 1);
            // The join to the start must stay on the loop (start mode).
            if (isStart && (b - a + n) % n > (L.verts.indexOf(loop.s) - a + n) % n) continue;

            // (The rest's coverage is corrected by how far the angular bins
            // are off for the whole loop, when that's measured exactly: a
            // narrow coverage range needs it.)
            const bias = this.params.maxCoverage && loop.metrics.coverage !== undefined ? loop.metrics.coverage * this.targetArea - L.cumC[n] : 0;
            const restL = total() - winLen, restA = L.cumA[n] - sum(L.cumA, a, b), restK = L.cumK[n] - sum(L.cumK, a, b);
            const restC = L.cumC[n] - sum(L.cumC, a, b) + bias;
            const sV = L.verts[a], eV = L.verts[b];
            const startAng = along.order[sV];
            const endAng = ((along.order[eV] - startAng) / along.period * 2 * Math.PI + 2 * Math.PI) % (2 * Math.PI);
            // Paths up to 3× the stretch, but no longer than the length left
            // (unless the loop is already too long: then as long as the
            // stretch, so that shorter ways round can win).
            const room = isStart ? objective.maxLengthM - 2 * stem - restL : this.budget - restL;
            const budget = Math.min(Math.max(room, winLen), 3 * winLen + 2000);
            if (!(budget > 0) || !(endAng > 0)) continue;
            const area = L.cumA[n], length = total();
            const lambda = (isStart ? 0.8 * length / (2 * Math.PI) : 2 * area / length) * (0.6 + 0.8 * w);
            const close = isStart
                ? (pa, pc, pl, pk) => scoreLoop({ length: pl + restL + 2 * stem, area: pa + restA, climb: pk === undefined ? undefined : pk + restK, repeats: 0 }, objective)
                : (pa, pc, pl, pk) => scoreLoop({ length: pl + restL, area: pa + restA, climb: pk === undefined ? undefined : pk + restK, coverage: (pc + restC) / this.targetArea, repeats: 0 }, objective);
            const path = sweepLoop(g, sV, c.x, c.y, budget,
                { K: 24, mu, lambda: lambda * (1 + mu), target, close, climbWeight, order: along.order, period: along.period, end: eV, endAng, theta0: 0, candidates: between(sV, eV) }, this.scratch);
            this.evaluations++;
            if (!path) continue;
            const cand = this.candidate({
                edges: [], dirs: [], length: path.length + restL, area: path.area + restA, covered: path.covered + restC
            }, loop.s, stem, c);
            // (A quick check first; not with climb weights, which this
            // measure includes.)
            if (!climbWeight && (!isBetterResult(cand, loop) || cand.score <= loop.score * (1 + 1e-9))) continue;
            // Splice: the path, then the loop from b on round to a.
            const ea = L.edgeAt[a], eb = L.edgeAt[b];
            const edges = path.edges.slice(), dirs = path.dirs.slice();
            for (let k = eb; k !== ea; k = (k + 1) % loop.edges.length) {
                edges.push(loop.edges[k]);
                dirs.push(loop.dirs[k]);
            }
            if (this.exact) {
                // (Now measured exactly, climb included.)
                const spliced = this.candidate({ edges, dirs, covered: path.covered + restC }, loop.s, stem, c);
                if (!isBetterResult(spliced, loop) || (rankOf(spliced) === rankOf(loop) && spliced.score <= loop.score * (1 + 1e-9))) continue;
                loop = spliced;
            } else {
                cand.edges = edges;
                cand.dirs = dirs;
                if (isStart) cand.s = loop.s;
                loop = cand;
            }
            L = unpack(loop);
        }
        // (Unchanged: polished again only while it misses a limit, e.g. a
        // narrow coverage range that the polish can step into.)
        if (loop === this.best && rankOf(loop) === 0) return;
        // Polish the result block by block (if it doesn't cross itself).
        const polished = this.polishLoop({ edges: loop.edges, dirs: loop.dirs });
        if (polished) {
            const next = this.candidate(polished, isStart ? polished.join : loop.s, polished.stem, c);
            if (isBetterResult(next, loop)) loop = next;
        }
        loop.centroid = loopCentroid(g, loop.edges, loop.dirs);
        if (isBetterResult(loop, this.best)) this.best = loop;
    }

    // A loop as a result. With limits, a loop of edges is measured exactly
    // (the area a sweep gives can include climb weights, and area limits
    // need the enclosed area); otherwise, and for a loop without edges (a
    // stretch's path in refine, not yet spliced), by what's given.
    candidate(loop, s, stem, center) {
        const exact = this.exact && loop.edges.length ? this.exactMetrics(loop.edges, loop.dirs) : null;
        const metrics = { length: (exact ? exact.length : loop.length) + 2 * stem, area: exact ? exact.area : loop.area, repeats: 0, stem };
        if (exact) {
            metrics.realArea = exact.realArea;
            if (this.g.eClimb) metrics.climb = exact.climb;
        }
        // (The area a sweep covers is measured in angular bins: too rough
        // for a narrow range of coverage, so measured again here.)
        // Block by block, as the block polish counts it, if the loop
        // encloses a proper set of blocks; otherwise along its junctions.
        let covered = loop.covered;
        if (exact && this.params.maxCoverage) {
            // (Loading a loop the blocks don't fit fails only after going
            // through all of them: after many failures and no success, it
            // isn't tried any more.)
            this.blocks ||= new FacePolish(this.g, () => 0, () => 0);
            this.blockLoads ||= { ok: 0, failed: 0 };
            const tryBlocks = this.g.faces.faceCover && (this.blockLoads.ok > 0 || this.blockLoads.failed < 20);
            if (tryBlocks && this.blocks.load(loop.edges, loop.dirs)) {
                this.blockLoads.ok++;
                covered = this.blocks.covered;
            } else {
                if (tryBlocks) this.blockLoads.failed++;
                this.meter ||= createCoverageMeter(this.targetXY);
                const pts = loopPoints(this.g, loop.edges, loop.dirs);
                covered = this.meter.measure(pts.map(p => p.x), pts.map(p => p.y)) * this.targetArea;
            }
        }
        if (!this.isStart) metrics.coverage = covered / this.targetArea;
        metrics.iq = 4 * Math.PI * metrics.area / metrics.length ** 2;
        const { score, feasible, rank, off } = scoreLoop(metrics, this.objective);
        return { edges: loop.edges, dirs: loop.dirs, metrics, score, feasible, rank, off, s, center };
    }

    // Length, enclosed area, area less the area lost to extra costs, and
    // climb of a loop of merged edges.
    exactMetrics(edges, dirs) {
        const { g } = this;
        let length = 0, cross = 0, pen = 0, climb = 0;
        edges.forEach((e, i) => {
            length += g.eLen[e];
            cross += dirs[i] * g.eCross[e];
            if (g.ePen) pen += g.ePen[e];
            if (g.eClimb) climb += g.eClimb[e];
        });
        return { length, realArea: cross / 2, area: cross / 2 - pen, climb };
    }

    // Length, area and coverage of a loop of merged edges (coverage from
    // its junctions only), and where it is joined from the start.
    measureLoop({ edges, dirs }) {
        const { g } = this;
        let length = 0, cross = 0, join = -1;
        const xs = [], ys = [];
        edges.forEach((e, i) => {
            length += g.eLen[e];
            cross += dirs[i] * g.eCross[e] - (g.ePen ? 2 * g.ePen[e] : 0);
            const v = dirs[i] === 1 ? g.eFrom[e] : g.eTo[e];
            xs.push(g.x[v]);
            ys.push(g.y[v]);
            if (join < 0 || (g.nStem && g.nStem[v] < g.nStem[join])) join = v;
        });
        this.meter ||= this.isStart ? null : createCoverageMeter(this.targetXY);
        const covered = this.isStart ? 0 : this.meter.measure(xs, ys) * this.targetArea;
        return { edges, dirs, join, length, area: cross / 2, covered, stem: g.nStem ? g.nStem[join] : 0 };
    }

    // The loop polished block by block, or null if that didn't improve it
    // (with keep: the loop as loaded).
    polishLoop(loop, keep = false) {
        this.makePolish();
        if (!this.polish.load(loop.edges, loop.dirs)) return null;
        // (A rough loop only sets the shape: a quarter of the effort.)
        const most = this.params.rough ? SOLVER.polishMoves / 4 : SOLVER.polishMoves;
        // (About 100 moves per street of the loop, and at least an eighth of
        // the most: in tests as good as 200 with reroutes every 10th move,
        // in half the time.)
        const moves = Math.max(most / 8, Math.min(most, 100 * this.polish.bCount));
        return this.polish.anneal(moves, SOLVER.polishHeat, SOLVER.polishHeat / 100, this.random) || (keep ? this.polish.loop() : null);
    }

    // The block polish (FacePolish), scoring as this search does.
    makePolish() {
        if (!this.polish) {
            const { isStart, objective, targetArea } = this;
            const withClimb = Boolean(this.g.eClimb);
            // (One object, reused: this runs for every block flip.)
            const m = { length: 0, area: 0, realArea: 0, climb: undefined, coverage: undefined };
            const measure = (area, length, covered, stem, climb, realArea) => {
                m.length = length + 2 * stem;
                m.area = area;
                m.realArea = realArea;
                if (withClimb) m.climb = climb;
                if (!isStart) m.coverage = covered / targetArea;
                return m;
            };
            const logScore = (area, length, covered, stem, climb, realArea) => {
                if (!(area > 0) || (!isStart && !(covered > 0))) return -Infinity;
                const base = isStart ? Math.log(area)
                    : Math.log(4 * Math.PI * area / (length * length) + SOLVER.areaTiebreak * Math.min(area / targetArea, 2));
                const misses = limitMisses(measure(area, length, covered, stem, climb, realArea), objective, SOLVER.polishShortfall);
                return base + misses.log - SOLVER.offWeight * misses.off;
            };
            const rank = (area, length, covered, stem, climb, realArea) => limitMisses(measure(area, length, covered, stem, climb, realArea), objective).rank;
            this.polish = new FacePolish(this.g, logScore, rank);
        }
        return this.polish;
    }

    // A loop grown block by block around a centre: from the block nearest
    // it (start mode: nearest the start), adding the nearest block next to
    // the inside that keeps it one simple piece, until it covers the share
    // of the target asked for (start mode: while it fits the length limit),
    // or nothing more can be added. For a sweep that found no loop: where
    // the roads are few (a country's major roads), no loop may move forward
    // in angle all the way round. Null if there's no block to start from.
    growLoop(center) {
        const { g } = this;
        const F = g.faces;
        const polish = this.makePolish();
        if (!this.faceMid) {
            // Each block's middle (of its corners), and blocks a loop can
            // start from (proper ones, in the main part of the map).
            this.faceMid = { x: new Float64Array(F.F), y: new Float64Array(F.F), ok: new Uint8Array(F.F) };
            for (let f = 0; f < F.F; f++) {
                let sx = 0, sy = 0, main = true;
                const n = F.faceOff[f + 1] - F.faceOff[f];
                for (let k = F.faceOff[f]; k < F.faceOff[f + 1]; k++) {
                    const h = F.faceHalf[k], v = h & 1 ? F.pTo[h >> 1] : F.pFrom[h >> 1];
                    sx += F.vX[v];
                    sy += F.vY[v];
                    if (!F.vMain[v]) main = false;
                }
                this.faceMid.x[f] = sx / n;
                this.faceMid.y[f] = sy / n;
                this.faceMid.ok[f] = F.faceOk[f] && F.faceArea[f] > 0 && main ? 1 : 0;
            }
        }
        const { x: mx, y: my, ok } = this.faceMid;
        // (Blocks outside the target count as up to three times further.)
        const d2 = (f) => ((mx[f] - center.x) ** 2 + (my[f] - center.y) ** 2) *
            (F.faceCover ? (1 + 2 * (1 - Math.min(1, F.faceCover[f] / F.faceArea[f]))) ** 2 : 1);
        // (Start mode: from the block nearest the start, and no longer than
        // the length limit, if that can be helped.)
        const { isStart } = this;
        const from = isStart ? (f) => (mx[f] - this.origin.x) ** 2 + (my[f] - this.origin.y) ** 2 : d2;
        let seed = -1;
        for (let f = 0; f < F.F; f++) if (ok[f] && (seed < 0 || from(f) < from(seed))) seed = f;
        if (seed < 0) return null;
        const inside = new Uint8Array(F.F);
        inside[seed] = 1;
        polish.setInside(inside);
        const { coverage, maxCoverage, maxLengthM } = this.params;
        const want = isStart ? Infinity : (maxCoverage ? (coverage + maxCoverage) / 2 : coverage * 1.02) * this.targetArea;
        const heap = new MinHeap(1024);
        const offer = (f) => {
            for (let k = F.faceOff[f]; k < F.faceOff[f + 1]; k++) {
                const next = F.hFace[F.faceHalf[k] ^ 1];
                if (!polish.inR[next] && ok[next]) heap.push(d2(next), next);
            }
        };
        offer(seed);
        while (heap.size && polish.covered < want) {
            const f = heap.pop();
            if (polish.inR[f] || !polish.check(f)) continue;
            if (isStart && polish.nextLength + 2 * polish.nextStem > maxLengthM) continue;
            polish.flip(f);
            polish.stem = polish.nextStem;
            offer(f);
        }
        return polish.loop();
    }

    // A loop with its detours replaced (see FacePolish.straighten), if it
    // has any: the loop as reported (see result), worked out once per loop.
    // (Not the rough loop of a big search: it only sets the shape.)
    clean(loop) {
        if (!loop || this.params.rough) return loop;
        if (this.cleaned?.from === loop) return this.cleaned.loop;
        let out = loop;
        const polish = this.makePolish();
        if (polish.load(loop.edges, loop.dirs) && polish.straighten() > 0) {
            const lp = polish.loop();
            const cand = this.candidate(lp, lp.join, lp.stem, loop.center);
            // (Measured exactly, it may come out a little differently.)
            if (rankOf(cand) <= rankOf(loop)) out = cand;
        }
        this.cleaned = { from: loop, loop: out };
        return out;
    }

    // The leader as plain data (for postMessage), detours replaced (see
    // clean). See expandLoop() for the road geometry.
    result() {
        const b = this.clean(this.best);
        if (!b) return null;
        const { g } = this;
        const { toLatLng } = this;
        return {
            edges: b.edges,
            dirs: b.dirs,
            join: b.s,
            center: toLatLng(b.center),
            anchor: toLatLng({ x: g.x[b.s], y: g.y[b.s] }),
            metrics: b.metrics,
            score: b.score,
            feasible: b.feasible,
            rank: b.rank,
            off: b.off
        };
    }
}
