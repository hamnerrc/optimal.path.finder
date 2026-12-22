// --------------------------------------------------------------------------
// Coverage: fraction of a target polygon enclosed by the loop.
// Scanline integration with the even-odd rule, so the target can be any
// simple polygon (convex or not) and the loop any closed outline.
// --------------------------------------------------------------------------

const coverageRowCount = (minY, maxY) =>
    Math.round(Math.min(SOLVER.coverageMaxRows, Math.max(SOLVER.coverageRows, (maxY - minY) / SOLVER.coverageRowM)));

function createCoverageMeter(target) {
    let minY = Infinity, maxY = -Infinity;
    for (const p of target) {
        minY = Math.min(minY, p.y);
        maxY = Math.max(maxY, p.y);
    }
    const rows = coverageRowCount(minY, maxY);
    const dy = (maxY - minY) / rows;

    // The target's inside intervals on each scanline: [x0, x1, x2, x3, …].
    const targetRows = Array.from({ length: rows }, () => []);
    eachCrossing(target.map(p => p.x), target.map(p => p.y), minY, dy, rows, (r, x) => targetRows[r].push(x));
    let targetArea = 0;
    for (const row of targetRows) {
        row.sort((a, b) => a - b);
        for (let i = 0; i + 1 < row.length; i += 2) targetArea += (row[i + 1] - row[i]) * dy;
    }

    const buckets = Array.from({ length: rows }, () => []);

    return {
        targetArea,
        measure(xs, ys) {
            for (const b of buckets) b.length = 0;
            eachCrossing(xs, ys, minY, dy, rows, (r, x) => buckets[r].push(x));
            let covered = 0;
            for (let r = 0; r < rows; r++) {
                const loop = buckets[r];
                const tgt = targetRows[r];
                if (loop.length < 2 || tgt.length < 2) continue;
                loop.sort((a, c) => a - c);
                // Overlap of two sorted interval lists.
                let i = 0, j = 0;
                while (i + 1 < loop.length && j + 1 < tgt.length) {
                    const lo = Math.max(loop[i], tgt[j]);
                    const hi = Math.min(loop[i + 1], tgt[j + 1]);
                    if (hi > lo) covered += hi - lo;
                    if (loop[i + 1] < tgt[j + 1]) i += 2;
                    else j += 2;
                }
            }
            return targetArea > 0 ? covered * dy / targetArea : 0;
        }
    };

    function eachCrossing(xs, ys, y0, step, count, visit) {
        const n = xs.length;
        for (let i = 0; i < n; i++) {
            const ax = xs[i], ay = ys[i];
            const bx = xs[(i + 1) % n], by = ys[(i + 1) % n];
            if (ay === by) continue;
            const lo = Math.min(ay, by), hi = Math.max(ay, by);
            const r0 = Math.max(0, Math.ceil((lo - y0) / step - 0.5));
            const r1 = Math.min(count - 1, Math.ceil((hi - y0) / step - 0.5) - 1);
            for (let r = r0; r <= r1; r++) {
                const yy = y0 + (r + 0.5) * step;
                visit(r, ax + (yy - ay) * (bx - ax) / (by - ay));
            }
        }
    }
}

// The target as seen from a centre: for each of `bins` equal angular
// sectors (starting at angle theta0), the stretches of the sector's middle
// ray that are inside the target. covered(bin, r) is then the target area
// in that sector within distance r of the centre.
function polarTarget(target, cx, cy, theta0, bins) {
    const step = 2 * Math.PI / bins;
    const hits = Array.from({ length: bins }, () => []);
    const n = target.length;
    for (let i = 0; i < n; i++) {
        const a = target[i], b = target[(i + 1) % n];
        let ta = Math.atan2(a.y - cy, a.x - cx) - theta0;
        let tb = Math.atan2(b.y - cy, b.x - cx) - theta0;
        ta = ((ta % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
        tb = ((tb % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
        let lo = Math.min(ta, tb), hi = Math.max(ta, tb);
        const wraps = hi - lo > Math.PI;
        const ranges = wraps ? [[hi, 2 * Math.PI], [0, lo]] : [[lo, hi]];
        for (const [r0, r1] of ranges) {
            for (let k = Math.ceil(r0 / step - 0.5); k + 0.5 < r1 / step; k++) {
                const phi = (k + 0.5) * step + theta0;
                const dx = Math.cos(phi), dy = Math.sin(phi);
                const ex = b.x - a.x, ey = b.y - a.y;
                const den = dx * ey - dy * ex;
                if (den === 0) continue;
                const t = ((a.x - cx) * ey - (a.y - cy) * ex) / den;
                if (t > 0) hits[(k + bins) % bins].push(t);
            }
        }
    }
    const off = new Int32Array(bins + 1);
    hits.forEach((h, k) => {
        h.sort((p, q) => p - q);
        // An odd number of crossings: the centre itself is inside.
        if (h.length % 2 === 1) h.unshift(0);
        off[k + 1] = off[k] + h.length;
    });
    const radii = new Float64Array(off[bins]);
    hits.forEach((h, k) => {
        for (let i = 0; i < h.length; i++) radii[off[k] + i] = h[i];
    });
    const half = step / 2;
    return {
        step,
        bins,
        covered(k, r) {
            let sum = 0;
            for (let i = off[k]; i < off[k + 1]; i += 2) {
                const r0 = radii[i];
                if (r <= r0) break;
                const r1 = Math.min(r, radii[i + 1]);
                sum += r1 * r1 - r0 * r0;
            }
            return sum * half;
        }
    };
}

// --------------------------------------------------------------------------
// Scoring
// --------------------------------------------------------------------------

// objective:
//   mode        "start" | "area"
//   maxLengthM  the loop may not be longer (start; area: optional)
//   coverage    (area)   0..1 share of the target the loop must enclose
//   maxCoverage (area)   optional: and at most this share
//   targetArea  (area)   m², for the tiebreak
//   minLengthM, minAreaM2, maxAreaM2, minClimbM, maxClimbM   optional limits
// metrics: { length, area, repeats, coverage?, realArea?, climb? }
//   area is what the goal counts (less the area lost to extra costs, see
//   prepareGraph); realArea, the enclosed area, is what area limits check
//   (area if not given); climb is checked only if given.
//
// Start mode: score = area. Area mode: score = isoperimetric quotient, with
// a small bonus for enclosing more area, so that of two equally round loops
// the bigger one wins. Unmet requirements shrink the score steeply instead of
// ruling the loop out, so the best loop so far can be shown even if none
// meets them. Returns { score, feasible, rank, off }: rank is 0 if every
// limit is met, otherwise the priority of the most important one missed
// (see limitMisses), and off how far off it is; a lower rank, then (at the
// same rank) being less far off, always wins over a better score.
function scoreLoop(metrics, objective) {
    const repeatFactor = 0.8 ** metrics.repeats;
    const { rank, factor: limitFactor, off } = limitMisses(metrics, objective);
    const factor = limitFactor * repeatFactor;
    const feasible = rank === 0 && metrics.repeats === 0;
    if (objective.mode === "start") return { score: metrics.area * factor, feasible, rank, off };
    const iq = 4 * Math.PI * metrics.area / metrics.length ** 2;
    const sizeBonus = SOLVER.areaTiebreak * Math.min(metrics.area / objective.targetArea, 2);
    return { score: (iq + sizeBonus) * factor, feasible, rank, off };
}

// Which limits a loop misses: { rank, log, factor, off }. rank is the priority of the
// most important one missed (0: none), from common sense about what a
// runner can't bend: the longest distance first (it's how far they can
// go), then the most climb, then the shortest distance and the smallest and
// largest area, then the share of the area to cover, then the least climb.
// factor is what the score is multiplied by (log, its log): steeper for
// more important limits, so that the search heads for loops that meet
// them. coverageSteepness: the exponent for the coverage target (the block
// polish pushes harder, see SOLVER.polishShortfall; so does every search
// with a coverage range, which is narrow and comes before roundness).
function limitMisses(m, o, coverageSteepness = o.maxCoverage ? SOLVER.polishShortfall : 6) {
    let rank = 0, log = 0, factor = 1, off = 0;
    // ratio > 1 is how far it's off. off: how far off the loop is on the
    // most important limits it misses (summed logs of the ratios).
    const miss = (priority, ratio, steepness) => {
        if (!(ratio > 1)) return;
        if (priority > rank) {
            rank = priority;
            off = 0;
        }
        if (priority === rank) off += Math.log(ratio);
        log -= steepness * Math.log(ratio);
        factor *= ratio ** -steepness;
    };
    const area = m.realArea ?? m.area;
    if (o.maxLengthM) miss(5, m.length / o.maxLengthM, o.mode === "start" ? 10 : 40);
    if (o.maxClimbM != null && m.climb != null) miss(4, (m.climb + 10) / (o.maxClimbM + 10), 20);
    if (o.minLengthM) miss(3, o.minLengthM / m.length, 8);
    if (o.minAreaM2) miss(3, o.minAreaM2 / Math.max(area, 1), 8);
    if (o.maxAreaM2) miss(3, area / o.maxAreaM2, 8);
    if (o.coverage) miss(2, o.coverage / Math.max(m.coverage, 1e-9), coverageSteepness);
    if (o.maxCoverage) miss(2, m.coverage / o.maxCoverage, coverageSteepness);
    // (Not a limit: a pull toward this coverage, see roughParams.)
    if (o.aimCoverage && m.coverage > 0) {
        const off = SOLVER.aimSteepness * Math.abs(Math.log(m.coverage / o.aimCoverage));
        log -= off;
        factor *= Math.exp(-off);
    }
    if (o.minClimbM && m.climb != null) miss(1, (o.minClimbM + 10) / (m.climb + 10), 6);
    return { rank, log, factor, off };
}

// Whether a search has any of the optional limits (area mode: also the
// length limit).
const hasLimits = (p) => Boolean((p.mode === "area" && p.maxLengthM) || p.maxCoverage || p.minLengthM || p.minAreaM2 || p.maxAreaM2 ||
    p.minClimbM || p.maxClimbM != null);
const hasClimbLimits = (p) => Boolean(p.minClimbM || p.maxClimbM != null);
