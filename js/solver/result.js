// --------------------------------------------------------------------------
// Results (main thread)
// --------------------------------------------------------------------------

const polylineLength = (coords) => {
    let m = 0;
    for (let i = 1; i < coords.length; i++) m += haversine(coords[i - 1][0], coords[i - 1][1], coords[i][0], coords[i][1]);
    return m;
};

// Turns a search result into road geometry and measurements. For a start
// loop with a stem, the coordinates run start → loop → start.
function expandLoop(prep, res, params, exact) {
    const { oFrom, oTo, chainOff, chainEdge, chainDir } = prep;
    const steps = [];   // [originalEdge, dir]
    res.edges.forEach((e, i) => {
        const a = chainOff[e], b = chainOff[e + 1];
        if (res.dirs[i] === 1) for (let k = a; k < b; k++) steps.push([chainEdge[k], chainDir[k]]);
        else for (let k = b - 1; k >= a; k--) steps.push([chainEdge[k], -chainDir[k]]);
    });
    const tail = ([e, dir]) => dir === 1 ? oFrom[e] : oTo[e];

    let stemM = 0;
    let ordered = steps;
    if (params.mode === "start") {
        // The loop already begins at its join; add the stem from the start.
        const anchor = prep.cOrig[res.join];
        const at = Math.max(0, steps.findIndex(s => tail(s) === anchor));
        const ring = steps.slice(at).concat(steps.slice(0, at));
        const back = [];
        for (let v = anchor; v !== prep.startOrig;) {
            const e = prep.stemPrev[v];
            if (e < 0) break;
            back.push([e, oFrom[e] === v ? 1 : -1]);
            v = oFrom[e] === v ? oTo[e] : oFrom[e];
        }
        const out = back.slice().reverse().map(([e, dir]) => [e, -dir]);
        ordered = out.concat(ring, back);
        stemM = res.metrics.stem;
    }

    // Stretches to check before running: fence hops, railroad tracks,
    // motorways (usually closed to people on foot or bike), roads marked
    // private, and connectors (the rough loop on simplified major roads,
    // see searchStaged), each a run of road geometry.
    const coords = [], flags = [], stepStart = [];
    let hops = 0, railM = 0, motorwayM = 0, privateM = 0, connectorM = 0;
    for (const [e, dir] of ordered) {
        stepStart.push(Math.max(0, coords.length - 1));
        const edge = prep.source[e];
        const kind = edge.highway === "hop" ? "hop" : edge.highway === "railway" ? "rail" : edge.highway === "connector" ? "connector"
            : edge.highway === "motorway" || edge.highway === "motorway_link" ? "motorway" : edge.restricted ? "private" : null;
        if (kind === "hop") hops++;
        else if (kind === "rail") railM += edge.distance;
        else if (kind === "connector") connectorM += edge.distance;
        else if (kind === "motorway") motorwayM += edge.distance;
        else if (kind === "private") privateM += edge.distance;
        const line = edgeCoords(edge);
        if (dir !== 1) line.reverse();
        if (kind) {
            const last = flags[flags.length - 1];
            if (last && last.kind === kind && last.end === coords.length - 1) last.coords.push(...line.slice(1));
            else flags.push({ kind, coords: line.slice() });
        }
        for (let k = coords.length ? 1 : 0; k < line.length; k++) coords.push(line[k]);
        if (kind) flags[flags.length - 1].end = coords.length - 1;
    }
    flags.forEach(flag => delete flag.end);
    // Short private stretches (a loop clipping the edge of a property
    // where roads meet) aren't worth a warning.
    const kept = flags.filter(flag => flag.kind !== "private" || polylineLength(flag.coords) >= SOLVER.minPrivateM);
    privateM = kept.reduce((sum, flag) => sum + (flag.kind === "private" ? polylineLength(flag.coords) : 0), 0);

    // The real length and area (the search's include extra costs, see
    // SOLVER.climbCost).
    let lengthM = 0, cross = 0, climbM = 0;
    for (const [e] of ordered) {
        lengthM += prep.source[e].distance;
        climbM += prep.source[e].climb || 0;
    }
    let prev = prep.project(coords[0][0], coords[0][1]);
    for (let i = 1; i < coords.length; i++) {
        const p = prep.project(coords[i][0], coords[i][1]);
        cross += prev.x * p.y - p.x * prev.y;
        prev = p;
    }
    const areaM2 = Math.abs(cross) / 2;

    const m = res.metrics;
    const result = {
        mode: params.mode,
        coords,                       // closed: first point === last point
        lengthM,
        areaM2,
        iq: 4 * Math.PI * areaM2 / lengthM ** 2,
        repeats: m.repeats,
        stemM,
        hops,                         // fence hops used
        railM,                        // length along railroad tracks
        motorwayM,                    // length on motorways
        privateM,                     // length on roads marked private
        connectorM,                   // length on corridor connectors
        flags: kept,                  // [{ kind: "hop" | "rail" | "connector" | "motorway" | "private", coords }]
        score: res.score,
        feasible: res.feasible,
        rank: res.rank,
        off: res.off,
        climbM,                       // climb, as the search estimated it (0 if not read)
        // (For turn directions: see loopTurns.)
        turns: loopTurns(prep, ordered, stepStart),
        center: res.center,
        anchor: res.anchor
    };

    if (params.mode === "area") {
        // Coverage on the full road geometry for the final answer.
        const targetXY = params.target.map(p => prep.project(p.lat, p.lng));
        const xy = exact ? coords.map(([lat, lng]) => prep.project(lat, lng)) : null;
        result.coverage = xy ? createCoverageMeter(targetXY).measure(xy.map(p => p.x), xy.map(p => p.y)) : m.coverage;
    }
    if (params.mode === "start") {
        result.start = prep.unproject(prep.data.startX, prep.data.startY);
    }
    return result;
}

// What turn directions need (see turnCues in js/loop.js), for a loop of
// steps [edge, dir] whose step k starts at coords index stepStart[k]:
//   junctions  [[coords index, bearing, bearing…]]: each junction the loop
//              passes, with the compass bearings (whole degrees) of the
//              other roads leaving it, which a runner could take by mistake
//              (not fence hops, connectors or railroad tracks)
//   roads      [[first coords index, name, highway]]: the road of each
//              stretch (names from the network's roads where it has them,
//              else null: see nameLoopRoads in js/roadtiles.js)
function loopTurns(prep, ordered, stepStart) {
    const { source, oFrom, oTo } = prep;
    // (Each node's roads, as an index built once per network: by node,
    // the edges at it, as edge * 2 + 1 at its last point.)
    if (!prep.incident) {
        const N = prep.stats.nodes;
        const start = new Int32Array(N + 1);
        for (let e = 0; e < source.length; e++) {
            start[oFrom[e] + 1]++;
            start[oTo[e] + 1]++;
        }
        for (let v = 0; v < N; v++) start[v + 1] += start[v];
        const fill = start.slice(0, N), list = new Int32Array(start[N]);
        for (let e = 0; e < source.length; e++) {
            list[fill[oFrom[e]]++] = 2 * e;
            list[fill[oTo[e]]++] = 2 * e + 1;
        }
        prep.incident = { start, list };
    }
    const { start, list } = prep.incident;
    const n = ordered.length;
    const junctions = [], roads = [];
    for (let k = 0; k < n; k++) {
        const [e, dir] = ordered[k];
        const v = dir === 1 ? oFrom[e] : oTo[e];
        const inE = ordered[(k + n - 1) % n][0];
        const junction = [stepStart[k]];
        for (let j = start[v]; j < start[v + 1]; j++) {
            const f = list[j] >> 1;
            const h = source[f].highway;
            if (f === e || f === inE || h === "hop" || h === "connector" || h === "railway") continue;
            junction.push(edgeBearing(source[f], (list[j] & 1) === 1));
        }
        junctions.push(junction);
        roads.push([stepStart[k], source[e].name || null, source[e].highway || null]);
    }
    return { junctions, roads };
}

// Compass bearing (whole degrees) of an edge leaving one of its ends (the
// first point, or with fromEnd the last), over its first 20 m or so.
function edgeBearing(edge, fromEnd) {
    const p = edge.pts, m = p.length / 2;
    const lat = (i) => p[2 * (fromEnd ? m - 1 - i : i)], lng = (i) => p[2 * (fromEnd ? m - 1 - i : i) + 1];
    const cos = Math.cos(lat(0) * DEG);
    let dx = 0, dy = 0;
    for (let i = 1; i < m; i++) {
        dx = (lng(i) - lng(0)) * cos;
        dy = lat(i) - lat(0);
        if ((dx * dx + dy * dy) * (DEG * EARTH_RADIUS_M) ** 2 >= 400) break;
    }
    return Math.round((Math.atan2(dx, dy) / DEG + 360) % 360);
}
