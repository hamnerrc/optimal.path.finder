// ==========================================================================
// Helpers for a found loop: distances along it, choosing where it starts,
// and its direction.
//
// A route keeps the loop as the solver returned it (`coords`, closed, first
// point === last point) plus two user choices:
//   startOffsetM  where along `coords` the run starts
//   reversed      run it in the opposite direction
// ==========================================================================

function cumulativeDistances(coords) {
    const cum = new Float64Array(coords.length);
    for (let i = 1; i < coords.length; i++) {
        const [aLat, aLng] = coords[i - 1];
        const [bLat, bLng] = coords[i];
        cum[i] = cum[i - 1] + haversine(aLat, aLng, bLat, bLng);
    }
    return cum;
}

const loopLength = (route) => route.cum[route.cum.length - 1];

const wrapOffset = (route, offset) => {
    const length = loopLength(route);
    return ((offset % length) + length) % length;
};

// Index i such that cum[i] <= offset < cum[i + 1].
function segmentAt(cum, offset) {
    let lo = 0, hi = cum.length - 2;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (cum[mid] <= offset) lo = mid;
        else hi = mid - 1;
    }
    return lo;
}

// [lat, lng] at a distance along the loop (from the loop's own first point).
function pointAtOffset(route, offset) {
    const { coords, cum } = route;
    const d = wrapOffset(route, offset);
    const i = segmentAt(cum, d);
    const span = cum[i + 1] - cum[i];
    const f = span > 0 ? (d - cum[i]) / span : 0;
    return [
        coords[i][0] + (coords[i + 1][0] - coords[i][0]) * f,
        coords[i][1] + (coords[i + 1][1] - coords[i][1]) * f
    ];
}

// Distance along the loop of the point closest to `latlng`.
function nearestOffset(route, latlng) {
    const { coords, cum } = route;
    const cosLat = Math.cos(latlng.lat * DEG);
    const px = latlng.lng * cosLat, py = latlng.lat;
    let best = 0, bestD = Infinity;

    for (let i = 0; i + 1 < coords.length; i++) {
        const ax = coords[i][1] * cosLat, ay = coords[i][0];
        const bx = coords[i + 1][1] * cosLat, by = coords[i + 1][0];
        const dx = bx - ax, dy = by - ay;
        const len2 = dx * dx + dy * dy;
        const t = len2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
        const d = (ax + t * dx - px) ** 2 + (ay + t * dy - py) ** 2;
        if (d < bestD) {
            bestD = d;
            best = cum[i] + t * (cum[i + 1] - cum[i]);
        }
    }
    return best;
}

// Distance along the loop for a distance travelled from the chosen start.
const offsetFromStart = (route, travelled) =>
    wrapOffset(route, route.startOffsetM + (route.reversed ? -travelled : travelled));

// The loop as the user will run it: from the chosen start, in the chosen
// direction, ending back at the start.
function orderedCoords(route) {
    const { coords, cum } = route;
    const start = wrapOffset(route, route.startOffsetM);
    const i = segmentAt(cum, start);
    const startPoint = pointAtOffset(route, start);

    // Points after the start, then wrap around (skipping the duplicate closing point).
    const out = [startPoint];
    for (let k = i + 1; k < coords.length; k++) out.push(coords[k]);
    for (let k = 1; k <= i; k++) out.push(coords[k]);
    out.push(startPoint);
    return route.reversed ? out.reverse() : out;
}

// Compass bearing in degrees from a to b.
function bearing([lat1, lng1], [lat2, lng2]) {
    const y = Math.sin((lng2 - lng1) * DEG) * Math.cos(lat2 * DEG);
    const x = Math.cos(lat1 * DEG) * Math.sin(lat2 * DEG) -
        Math.sin(lat1 * DEG) * Math.cos(lat2 * DEG) * Math.cos((lng2 - lng1) * DEG);
    return (Math.atan2(y, x) / DEG + 360) % 360;
}

// Angle from one compass bearing to another, -180…180 (positive: right).
const turnAngle = (from, to) => ((to - from) % 360 + 540) % 360 - 180;

const PATH_TYPES = new Set(["footway", "path", "cycleway", "bridleway", "pedestrian", "steps", "track"]);

// Where the roads are along the loop as it will be run (see route.turns):
// roadAt(travelled) gives the road there, [index, name, highway];
// namedRoad(travelled, ±1) the first named one within 40 m going on (or
// back), else the road 20 m on.
function loopRoads(route) {
    const { cum } = route;
    const roads = route.turns.roads;
    const length = loopLength(route);
    const start = wrapOffset(route, route.startOffsetM);
    const ahead = route.reversed ? -1 : 1;
    const travelledAt = (offset) => wrapOffset(route, ahead * (offset - start));
    const pointAt = (travelled) => pointAtOffset(route, offsetFromStart(route, travelled));
    const roadAt = (travelled) => {
        const offset = offsetFromStart(route, travelled);
        let seg = segmentAt(cum, offset);
        // (Running backwards, a point exactly on a vertex is on the
        // segment before it.)
        if (ahead === -1 && cum[seg] === offset) seg = seg === 0 ? cum.length - 2 : seg - 1;
        let lo = 0, hi = roads.length - 1;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (roads[mid][0] <= seg) lo = mid;
            else hi = mid - 1;
        }
        return roads[lo];
    };
    const namedRoad = (travelled, step) => {
        for (let d = 5; d <= 40; d += 5) {
            const road = roadAt(Math.min(length, Math.max(0, travelled + step * d)));
            if (road[1]) return road;
        }
        return roadAt(Math.min(length, Math.max(0, travelled + step * 20)));
    };
    return { roadAt, namedRoad, pointAt, travelledAt, length };
}

const COMPASS = ["north", "northeast", "east", "southeast", "south", "southwest", "west", "northwest"];

// Which way to set off: "Head north on Main Street", or null without the
// search's road data.
function startDirection(route) {
    if (!route.turns || !route.turns.roads.length) return null;
    const { namedRoad, pointAt, length } = loopRoads(route);
    const heading = bearing(pointAt(0), pointAt(Math.min(30, length / 4)));
    const road = namedRoad(0, 1);
    return `Head ${COMPASS[Math.round(heading / 45) % 8]}${road[1] ? ` on ${road[1]}` : ""}`;
}

// Turn directions for the loop as it will be run, from the chosen start in
// the chosen direction: [{ travelledM, latlng, text, kind }], from what the
// search found at each junction (route.turns, see loopTurns in
// js/solver/result.js). Each turn is measured from the heading 30 m before a
// junction to the heading 30 m after it, so the little jogs of sidewalks,
// crossings and divided roads don't count, and of turns within 20 m only
// the sharpest is kept. A junction gets a direction where the loop:
//   turns (kind "left", "right", "slight left/right", "sharp left/right",
//   "u-turn"), unless it only follows its road round a gentle bend with no
//   other road going on straight;
//   keeps left or right at a fork onto another road ("keep left/right").
// Two directions within 40 m are one ("Left, then right onto Main Street").
function turnCues(route) {
    const turns = route.turns;
    if (!turns || !turns.junctions.length) return [];
    const { namedRoad, pointAt, travelledAt, length } = loopRoads(route);
    const { cum } = route;
    const W = 30;
    const found = [];
    for (const [i, ...others] of turns.junctions) {
        const t = travelledAt(cum[i]);
        if (t < W || length - t < W) continue;
        const here = pointAt(t);
        const headingIn = bearing(pointAt(t - W), here);
        const turn = turnAngle(headingIn, bearing(here, pointAt(t + W)));
        const dev = Math.abs(turn);
        // The other road nearest to straight on (bearings from the junction).
        let rival = 180;
        for (const b of others) {
            const a = turnAngle(headingIn, b);
            if (Math.abs(a) < Math.abs(rival)) rival = a;
        }
        if (dev < 150 && others.length === 0) continue;
        if (dev < 35 && Math.abs(rival) >= 35) continue;
        found.push({ t, here, turn, dev, rival });
    }
    found.sort((a, b) => a.t - b.t);
    // Of turns within 20 m, the sharpest.
    const kept = found.filter(f => !found.some(g => g !== f && Math.abs(g.t - f.t) < 20 &&
        (g.dev > f.dev || (g.dev === f.dev && g.t < f.t))));

    const cues = [];
    for (const { t, here, turn, dev, rival } of kept) {
        const before = namedRoad(t, -1), after = namedRoad(t, 1);
        const sameRoad = before[1] !== null && before[1] === after[1];
        const side = turn > 0 ? "right" : "left";
        let kind;
        if (dev >= 150) kind = "u-turn";
        else if (dev < 35) {
            // A fork: only onto another road.
            if (sameRoad) continue;
            kind = turn < rival ? "keep left" : "keep right";
        } else if (dev < 60) {
            if (sameRoad && Math.abs(rival) >= dev + 30) continue;   // (The road bends.)
            kind = `slight ${side}`;
        } else {
            kind = dev >= 130 ? `sharp ${side}` : side;
        }
        const label = kind === "u-turn" ? "U-turn" : kind[0].toUpperCase() + kind.slice(1);
        const onto = after[1] ? (sameRoad ? ` on ${after[1]}` : ` onto ${after[1]}`)
            : PATH_TYPES.has(after[2]) && !PATH_TYPES.has(before[2]) ? " onto the path" : "";
        const cue = { travelledM: t, latlng: here, kind, label, text: label + onto };
        const prev = cues[cues.length - 1];
        if (prev && t - prev.travelledM < 40 && !prev.joined) {
            prev.text = `${prev.label}, then ${cue.text[0].toLowerCase()}${cue.text.slice(1)}`;
            prev.joined = true;
        } else {
            cues.push(cue);
        }
    }
    return cues.map(({ travelledM, latlng, text, kind }) => ({ travelledM, latlng, text, kind }));
}

// Direction-of-travel markers: [{ latlng, bearing }] spaced along the loop.
function directionMarkers(route, count) {
    const length = loopLength(route);
    const out = [];
    for (let k = 1; k < count; k++) {
        const travelled = (k / count) * length;
        const here = pointAtOffset(route, offsetFromStart(route, travelled));
        const ahead = pointAtOffset(route, offsetFromStart(route, travelled + Math.min(20, length / 100)));
        out.push({ latlng: here, bearing: bearing(here, ahead) });
    }
    return out;
}
