// Decides when a search is done: after enough sweeps in a row (from all
// parallel searches together) that brought no real improvement, and at
// least half as many as it took to find the best loop. A search that is
// still finding better loops late keeps going. Sweeps are counted in
// sequence order, whichever search finishes first, so the same search
// always ends at the same sweep with the same loop.
class SearchTracker {
    constructor(workers, refining = false, rough = false) {
        this.rough = rough;
        this.minStale = refining ? SOLVER.refineSweeps + 2 * workers
            : rough ? SOLVER.roughSweeps + 2 * workers : SOLVER.convergeSweeps + 4 * Math.max(3, workers);
        this.needed = this.minStale;
        this.stale = 0;
        this.rounds = 0;
        this.best = null;
        this.pending = new Map();   // sweep index → result, not yet counted
    }

    // Reports sweep number `index` (in sequence order; any order of
    // arrival) and the reporting search's best loop then (or null if it
    // didn't change). Returns true if the overall best changed.
    report(result, index = this.rounds) {
        this.pending.set(index, result);
        return this.flush();
    }

    // Search `worker` of `workers` has stopped (it found no loop at all):
    // its sweeps count as finding nothing, so the others aren't held up.
    drop(worker, workers) {
        (this.dropped ||= new Set()).add(worker);
        this.workers = workers;
        return this.flush();
    }

    flush() {
        let changed = false;
        for (;;) {
            if (this.done) break;
            if (this.pending.has(this.rounds)) {
                const next = this.pending.get(this.rounds);
                this.pending.delete(this.rounds);
                changed = this.count(next) || changed;
            } else if (this.dropped?.has(this.rounds % this.workers)) {
                changed = this.count(null) || changed;
            } else {
                break;
            }
        }
        return changed;
    }

    count(result) {
        this.rounds++;
        const best = this.best;
        if (!result || !isBetterResult(result, best)) {
            this.stale++;
            return false;
        }
        const significant = !best || rankOf(result) < rankOf(best) ||
            (rankOf(result) === rankOf(best) && offBy(result) < offBy(best) * 0.99) ||
            result.score > best.score + SOLVER.minGain * Math.abs(best.score);
        if (significant) {
            this.stale = 0;
            // (Not for a rough loop: it only sets the shape.)
            this.needed = this.rough ? this.minStale : Math.max(this.minStale, Math.ceil(this.rounds / 2));
        } else {
            this.stale++;
        }
        this.best = result;
        return true;
    }

    get done() {
        return this.best !== null && (this.stale >= this.needed || (this.rough && this.rounds >= SOLVER.roughMaxRounds));
    }

    // Rises toward 1 as the search settles; drops back after an improvement.
    get fraction() {
        return Math.min(1, this.stale / this.needed);
    }
}

// A search that has found no loop at all after this many sweeps gives up.
const MAX_EMPTY_SWEEPS = 12;

// An error for "no loop here" (a start search then looks further out, see
// searchStart in js/pipeline.js).
function noLoopError(message) {
    const err = new Error(message);
    err.noLoop = true;
    return err;
}

const noLoopMessage = (params) => params.mode === "start"
    ? "Couldn't form a loop here. Try a larger distance or a different start point."
    : "Couldn't form a loop here. Try a larger area.";

// Lower rank (limits missed, see limitMisses) first, then (missing the same
// limits) less far off, then higher score.
const rankOf = (r) => r.rank ?? (r.feasible ? 0 : 1);
const offBy = (r) => rankOf(r) > 0 ? r.off ?? 0 : 0;
function isBetterResult(a, b) {
    if (!b) return true;
    const ra = rankOf(a), rb = rankOf(b);
    if (ra !== rb) return ra < rb;
    const oa = offBy(a), ob = offBy(b);
    if (Math.abs(oa - ob) > 1e-9 * (1 + Math.abs(ob))) return oa < ob;
    return a.score > b.score;
}
