// ==========================================================================
// Loop solver
//
// Finds a closed loop on the road network that encloses as much territory as
// possible. Two objectives are supported:
//
//   "start"  The loop must start at a start point and be no longer than
//            maxLengthM. Maximizes the enclosed area. If the start isn't on
//            a ring of streets (e.g. a dead-end street), the run goes out to
//            the nearest junction of the loop and back the same way (a
//            "lollipop"), and that stem counts twice toward the length.
//   "area"   No start point. Maximizes the isoperimetric quotient
//            (4π·area / length², 1 for a perfect circle) among loops that
//            cover at least `coverage` of a target shape. Ties go to the
//            loop enclosing more area.
//
// The road graph is first shrunk (prepareGraph): dead-end streets and the
// trees of streets hanging off them can never be part of a ring, so they
// are pruned, and the chains of roads left between junctions are merged
// into single edges. Its faces (the blocks between roads) are listed too
// (buildFaces).
//
// The search is an exact "angular sweep" (sweepLoop): pick a centre point
// and a junction s; among all loops through s that wind once around the
// centre, always moving forward in angle (loops that are star-shaped as
// seen from the centre, which the roundest loops are), find the best one.
// Sorting the junctions by angle turns this into a shortest-path-like
// dynamic program over (junction, length so far), which takes well under
// a second even for tens of thousands of junctions. The best loops are then
// polished block by block (FacePolish), which fixes what a sweep can't
// follow, such as winding streets. Different centres find different loops,
// so the search sweeps many centres, spread evenly with a low-discrepancy
// sequence and with every few sweeps re-centred on the best loop so far.
// Several searches run in parallel (one per Web Worker, see js/solve.js),
// each taking its share of the centres; the search ends once a number of
// sweeps in a row haven't found anything better (SearchTracker). The centre
// sequence is fixed, so the same search gives the same loop every time.
// ==========================================================================

const SOLVER = {
    // Loops are kept per length bucket (budget / lengthBuckets wide) at
    // every junction. Within a bucket the shorter path gets credit for the
    // area its spare length could still enclose (see sweepLoop), so a few
    // dozen buckets are about as good as exact lengths.
    lengthBuckets: 64,
    // Junction-bucket states at most, to bound memory on huge graphs
    // (fewer buckets are used on bigger graphs).
    maxStates: 3e6,
    // Angular bins used to measure coverage around a centre (area mode).
    coverageBins: 2048,
    // Scanlines used to measure coverage (createCoverageMeter,
    // faceCoverage): at least coverageRows, and for a big area one every
    // coverageRowM up to coverageMaxRows (a country: rows ~500 m apart, so
    // a narrow area target can be told apart).
    coverageRows: 600,
    coverageRowM: 200,
    coverageMaxRows: 6000,
    // Area mode: weights of covered area over any area tried by the sweep.
    // 0 just maximizes area for each length; higher values make the loop
    // follow the target more closely.
    coverageWeights: [0, 0.6, 1.5, 3, 6],
    // Area mode with an upper bound on coverage: loops are assumed at least
    // this round when setting the sweep's length budget.
    leastRoundness: 0.3,
    // How hard a rough loop is pulled toward the middle of a narrow
    // coverage range (see roughParams): 1% off costs this many % of score.
    aimSteepness: 3,
    // The block polish of a loop that misses a limit: how much getting
    // closer to it outweighs roundness (log units per log of the ratio),
    // so that limits come first (see limitMisses).
    offWeight: 0,
    // Area mode: weight of the "bigger is better" tiebreak between loops of
    // equal roundness. Small, so it only decides near-ties.
    areaTiebreak: 0.005,
    // Block-by-block polish (FacePolish) of sweep results that beat the
    // best sweep so far (area mode: or come within this share of it): at
    // most this many block flips, starting at this temperature (in
    // log-score units).
    polishWithin: 0.03,
    polishMoves: 100000,
    polishHeat: 0.005,
    // How hard the polish pushes toward the coverage target (exponent of
    // the shortfall; scoreLoop uses 6).
    polishShortfall: 40,
    // One in this many polish moves is a reroute (FacePolish.reroute),
    // whose path search gives up after this many steps. (Reroutes find
    // most of what the polish gains: every 10th move rather than every
    // 20th gave better loops for the time; fewer steps lost some badly.)
    rerouteEvery: 10,
    reroutePops: 500,
    // Every this many sweeps, a search re-centres on its best loop so far.
    recentreEvery: 3,
    // Start mode: junctions within this distance (beyond the closest one)
    // are also tried as the place the loop is joined from the start.
    stemSlackM: 400,
    // The search ends after convergeSweeps + 4 × workers (at least 3)
    // sweeps in a row that improve the best loop by less than minGain
    // (relative), and at least half as many as it took to find it; see
    // SearchTracker. (Most searches find their loop early: 16 rather than
    // 40, with a reroute every 10th polish move rather than every 20th,
    // found loops as good in much less time, over 48 test searches.)
    convergeSweeps: 16,
    minGain: 0.001,
    // Improving a rough loop (SweepSearch.refine): rounds are whole passes
    // along the loop, so far fewer are needed.
    refineSweeps: 8,
    // The rough loop of a staged search only sets the shape, so its search
    // settles sooner too.
    roughSweeps: 20,
    roughMaxRounds: 40,
    // ...and the shortest stretch rerouted is at least 1/refineWindows of
    // the loop (see refine).
    refineWindows: 400,
    // What the search adds to a road's cost on top of its length (the
    // loop's real length and area are still what's shown): this many
    // meters per meter of climb along it with "prefer flatter loops", and
    // with "prefer smaller roads" this share of the length of big roads and
    // railroad tracks. In area
    // mode the cost counts as extra length (so as less roundness); in start
    // mode as lost area, as much as one more meter of loop would enclose,
    // so a loop in the hills isn't made shorter than the limit.
    climbCost: 3,
    bigRoadCost: {
        motorway: 0.08, motorway_link: 0.08, trunk: 0.08, trunk_link: 0.08, railway: 0.08,
        primary: 0.03, primary_link: 0.03
    },
    // Parking aisles and driveways count as this much longer too (always):
    // a loop uses them only where that helps a lot, rather than dipping into
    // a parking lot for a little more area (or cutting through one).
    minorRoadCost: { parking_aisle: 1, driveway: 1 },
    // Detours (FacePolish.straighten): a stretch of a loop no more than
    // detourMaxM long that is at least detourMinM and detourRatio times
    // longer than another way between its ends (minor roads counted as
    // longer, see minorRoadCost) is replaced by that way, unless that
    // costs more than detourLoss of the score or misses a limit.
    detourMaxM: 800,
    detourMinM: 50,
    detourRatio: 1.5,
    detourLoss: 0.005,
    // "Avoid motorways" in the rough stage of a big search (see
    // searchStaged): motorways and trunk roads count as this much longer.
    avoidedRoadCost: 0.5,
    avoidedRoads: ["motorway", "motorway_link", "trunk", "trunk_link"],
    // A big search's corridor connector (the rough loop, see searchStaged):
    // counts as this much longer, so it's only used where the roads in the
    // corridor don't get round.
    connectorCost: 1,
    // Private stretches shorter than this aren't flagged (expandLoop).
    minPrivateM: 50,
    // Tracing a rough loop on all roads (traceLoop): a way between two
    // stops longer than traceDetour × the distance + traceGapM is a gap in
    // the roads, skipped by going on to a later stop; and cutting out more
    // than traceCutMin junctions and a third of the way so far means it
    // can't be followed.
    traceDetour: 3,
    traceGapM: 20000,
    traceCutMin: 200,
    // ...and junctions more than traceRecent back along the way so far are
    // avoided (see traceLoop).
    traceRecent: 100,
    // Area mode, a loop with less than spotsBelow × the target's radius
    // (about a fifth of the target or less): spots to centre sweeps on
    // (see SweepSearch.spots), from a grid of about spotGrid points, each
    // checked at spotRing points round it; at most maxSpots.
    spotsBelow: 0.45,
    spotGrid: 1500,
    spotRing: 16,
    maxSpots: 200,
    // Points on a circle followed along the roads (SweepSearch.circleLoop).
    circleStops: 64,
    // Loops grown or traced round a circle (SweepSearch.growLoop,
    // circleLoop): for every sweep that finds no loop (centred on a spot,
    // before any loop is found, or in the rough stage of a big search while
    // the best misses the coverage target); and in that rough stage, while
    // the best loop misses the target after fallbackAfter sweeps, for the
    // next fallbackSweeps sweeps, then every fourth.
    fallbackAfter: 6,
    fallbackSweeps: 12,
    // Two roads between the same junctions enclosing less than this
    // average width are one road twice (see prepareGraph).
    bubbleWidthM: 15
};
