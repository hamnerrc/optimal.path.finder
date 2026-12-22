// --------------------------------------------------------------------------
// Graph preparation (main thread)
// --------------------------------------------------------------------------

// Shrinks the road network to the part that can carry a loop and packs it
// into typed arrays that can be sent to workers.
//
// Returns { data, ... } where `data` is the plain graph the search uses:
//   N, x, y                     junctions (local meters)
//   E, eFrom, eTo, eLen, eCross merged edges; eCross is the shoelace sum
//                               along the edge's road geometry
//   adjOff, adjEdge             adjacency lists
//   nStem                       start mode: distance from the start to each
//                               junction along the roads
//   lat0, lng0, kx, ky          the projection (or equalArea: Lambert
//                               equal-area around lat0, lng0)
//   startX, startY              start mode: the start node
//   faces                       the planar map and its faces (buildFaces)
//   ePen                        start mode, or area mode with a length
//                               limit: area lost to each merged edge's
//                               extra cost (see SOLVER.climbCost); also
//                               faces.pPen per piece, and eRoute, the length
//                               with the extra cost. Otherwise the extra
//                               cost is part of eLen and pLen.
// params.preferSmall: count big roads as a little longer (bigRoadCost).
// params.preferFlat: count the climb along roads as extra length
// (params.climbCost meters per meter, or SOLVER.climbCost).
// params.avoidMotorways: count motorways as much longer (avoidedRoadCost).
// The rest (chains of original edges, stem paths) stays on the main thread
// to turn results back into road geometry (expandLoop).
function prepareGraph(network, params) {
    const N = network.nodes.size;
    const index = new Map();
    for (const id of network.nodes.keys()) index.set(id, index.size);

    // Local flat projection (meters) around the middle of the network.
    let minLat = Infinity, maxLat = -Infinity, minLng = Infinity, maxLng = -Infinity;
    for (const n of network.nodes.values()) {
        if (n.lat < minLat) minLat = n.lat;
        if (n.lat > maxLat) maxLat = n.lat;
        if (n.lng < minLng) minLng = n.lng;
        if (n.lng > maxLng) maxLng = n.lng;
    }
    // (Equal-area for a network more than about 200 km across, see
    // projectionFor: areas there would otherwise be off by percents.)
    const lat0 = (minLat + maxLat) / 2;
    const lng0 = (minLng + maxLng) / 2;
    const ky = DEG * EARTH_RADIUS_M;
    const kx = ky * Math.cos(lat0 * DEG);
    const projection = projectionFor({ minLat, maxLat, minLng, maxLng });
    const equalArea = Boolean(projection.equalArea);
    const project = equalArea ? (lat, lng) => projection.toXY({ lat, lng }) : (lat, lng) => ({ x: (lng - lng0) * kx, y: (lat - lat0) * ky });
    const unproject = equalArea ? projection.toLatLng : (x, y) => ({ lat: y / ky + lat0, lng: x / kx + lng0 });

    const ox = new Float64Array(N);
    const oy = new Float64Array(N);
    let i0 = 0;
    for (const n of network.nodes.values()) {
        const p = project(n.lat, n.lng);
        ox[i0] = p.x;
        oy[i0++] = p.y;
    }

    // Original edges (self-loops are dropped: they can't be part of a ring).
    const source = network.edges.filter(edge => edge.from !== edge.to && index.has(edge.from) && index.has(edge.to));
    const E0 = source.length;
    const oFrom = new Int32Array(E0);
    const oTo = new Int32Array(E0);
    const oLen = new Float64Array(E0);
    const oCross = new Float64Array(E0);
    const oExtra = new Float64Array(E0);   // extra cost, in meters
    const oClimb = new Float64Array(E0);   // climb (see addRoadClimb), in meters
    const oMinor = new Float64Array(E0);   // extra cost of minor roads (minorRoadCost), in meters
    source.forEach((edge, e) => {
        oMinor[e] = (SOLVER.minorRoadCost[edge.service] || 0) * edge.distance;
        oClimb[e] = edge.climb || 0;
        oFrom[e] = index.get(edge.from);
        oTo[e] = index.get(edge.to);
        oLen[e] = edge.distance;
        oExtra[e] = (params.preferFlat ? (params.climbCost ?? SOLVER.climbCost) * (edge.climb || 0) : 0) +
            (params.preferSmall ? (SOLVER.bigRoadCost[edge.highway] || 0) * edge.distance : 0) +
            (params.avoidMotorways && SOLVER.avoidedRoads.includes(edge.highway) ? SOLVER.avoidedRoadCost * edge.distance : 0) +
            (edge.highway === "connector" ? SOLVER.connectorCost * edge.distance : 0) + oMinor[e];
        let cross = 0;
        const c = edge.pts;
        if (equalArea) {
            let a = project(c[0], c[1]);
            for (let i = 2; i < c.length; i += 2) {
                const b = project(c[i], c[i + 1]);
                cross += a.x * b.y - b.x * a.y;
                a = b;
            }
        } else {
            let ax = (c[1] - lng0) * kx, ay = (c[0] - lat0) * ky;
            for (let i = 2; i < c.length; i += 2) {
                const bx = (c[i + 1] - lng0) * kx, by = (c[i] - lat0) * ky;
                cross += ax * by - bx * ay;
                ax = bx;
                ay = by;
            }
        }
        oCross[e] = cross;
    });
    const { adjOff, adjEdge } = buildAdjacency(N, oFrom, oTo);
    const other = (e, u) => oFrom[e] === u ? oTo[e] : oFrom[e];

    const main = largestComponent({ N, eFrom: oFrom, eTo: oTo, adjOff, adjEdge });
    if (main.size < 3) throw noLoopError("The road network here is too small to make a loop.");

    // Steps 1 and 2 repeat while they leave thin "bubbles" (see below).
    const dead = new Uint8Array(E0);   // original edges left out
    let alive, deg, isJunction, chains;
    for (let round = 0; ; round++) {
        // 1. Prune to the 2-core: repeatedly remove nodes with fewer than two
        //    streets. What's left is every junction a ring can pass through.
        alive = Uint8Array.from(main);
        deg = new Int32Array(N);
        for (let e = 0; e < E0; e++) {
            if (alive[oFrom[e]] && !dead[e]) {
                deg[oFrom[e]]++;
                deg[oTo[e]]++;
            }
        }
        const stack = [];
        for (let i = 0; i < N; i++) if (alive[i] && deg[i] < 2) stack.push(i);
        while (stack.length) {
            const u = stack.pop();
            if (!alive[u]) continue;
            alive[u] = 0;
            for (let k = adjOff[u]; k < adjOff[u + 1]; k++) {
                if (dead[adjEdge[k]]) continue;
                const v = other(adjEdge[k], u);
                if (alive[v] && --deg[v] < 2) stack.push(v);
            }
        }

        // 2. Merge chains of two-street nodes into single edges between
        //    junctions. A chain that comes back to its own junction (a loop road
        //    hanging off one corner) or a ring with no junction at all is split
        //    at a middle node, so it can still be used.
        isJunction = new Uint8Array(N);
        let junctions = 0;
        for (let i = 0; i < N; i++) {
            if (alive[i] && deg[i] !== 2) {
                isJunction[i] = 1;
                junctions++;
            }
        }
        // (A ring with no junction on it: the whole 2-core, as it's connected.)
        if (!junctions) for (let i = 0; i < N; i++) if (alive[i]) { isJunction[i] = 1; break; }
        chains = [];
        const usedEdge = new Uint8Array(E0);
        let loops = 0;
        for (let b = 0; b < N; b++) {
            if (!isJunction[b]) continue;
            for (let k = adjOff[b]; k < adjOff[b + 1]; k++) {
                let e = adjEdge[k];
                if (usedEdge[e] || dead[e] || !alive[other(e, b)]) continue;
                const edges = [];
                let at = b;
                for (;;) {
                    usedEdge[e] = 1;
                    edges.push(e);
                    at = other(e, at);
                    if (isJunction[at]) break;
                    let next = -1;
                    for (let j = adjOff[at]; j < adjOff[at + 1]; j++) {
                        const f = adjEdge[j];
                        if (f !== e && !dead[f] && alive[other(f, at)]) next = f;
                    }
                    e = next;
                }
                if (at === b) loops++;
                chains.push({ from: b, to: at, edges });
            }
        }
        if (loops) {
            // Each loop split in two at its middle node, from whichever end
            // comes first, all in the order the chains would be found in with
            // that node a junction too: by first junction, then the place of
            // the chain's first street round it.
            const out = [];
            for (const c of chains) {
                if (c.from !== c.to) {
                    out.push(c);
                    continue;
                }
                const h = (c.edges.length - 1) >> 1;
                let mid = c.from;
                for (let j = 0; j <= h; j++) mid = other(c.edges[j], mid);
                isJunction[mid] = 1;
                const first = c.edges.slice(0, h + 1), second = c.edges.slice(h + 1);
                if (c.from < mid) out.push({ from: c.from, to: mid, edges: first }, { from: c.from, to: mid, edges: second.reverse() });
                else out.push({ from: mid, to: c.from, edges: first.reverse() }, { from: mid, to: c.from, edges: second });
            }
            // (The place in adjEdge, as adjOff rises with the junction.)
            const at = new Int32Array(adjEdge.length).fill(-1);
            out.forEach((c, i) => {
                for (let k = adjOff[c.from]; k < adjOff[c.from + 1]; k++) if (adjEdge[k] === c.edges[0]) at[k] = i;
            });
            chains = [];
            for (let k = 0; k < at.length; k++) if (at[k] >= 0) chains.push(out[at[k]]);
        }

        // Two roads between the same junctions that run (almost) along each
        // other: both carriageways of a divided road, drawn apart by a few
        // meters. A loop gains nothing from the thin "bubble" between them,
        // and junctions on one can't start a loop (see sweepLoop), so one of
        // them is left out, and the pruning above done again: the costlier
        // one (longer, or a parking aisle or drive), so that a loop never has
        // to go round a farmyard or a drive-through to get past it.
        if (round >= 3) break;
        // Chains by their lower-numbered end (in order), then grouped by the
        // other end.
        const C = chains.length;
        const lo = new Int32Array(C), hi = new Int32Array(C);
        const byLo = new Int32Array(N + 1);
        for (let c = 0; c < C; c++) {
            lo[c] = Math.min(chains[c].from, chains[c].to);
            hi[c] = Math.max(chains[c].from, chains[c].to);
            byLo[lo[c] + 1]++;
        }
        for (let i = 0; i < N; i++) byLo[i + 1] += byLo[i];
        const order = new Int32Array(C), fill = byLo.slice(0, N);
        for (let c = 0; c < C; c++) order[fill[lo[c]]++] = c;
        const grouped = new Uint8Array(C);
        let dropped = 0;
        for (let i = 0; i < N; i++) {
            const a = byLo[i], b = byLo[i + 1];
            if (b - a < 2) continue;
            for (let x = a; x < b; x++) {
                const c0 = order[x];
                if (grouped[c0]) continue;
                const group = [c0];
                for (let y = x + 1; y < b; y++) {
                    if (hi[order[y]] === hi[c0]) {
                        group.push(order[y]);
                        grouped[order[y]] = 1;
                    }
                }
                if (group.length < 2) continue;
                const list = [];
                for (const c of group) {
                    const chain = chains[c];
                    let len = 0, cost = 0, cross = 0, at = chain.from;
                    for (const oe of chain.edges) {
                        len += oLen[oe];
                        cost += oLen[oe] + oExtra[oe];
                        cross += (oFrom[oe] === at ? 1 : -1) * oCross[oe];
                        at = other(oe, at);
                    }
                    const mine = { len, cost, cross: chain.from < chain.to ? cross : -cross, chain };
                    const k = list.findIndex(o => Math.abs(o.cross - mine.cross) / 2 < SOLVER.bubbleWidthM * Math.max(o.len, len));
                    if (k >= 0) {
                        const drop = mine.cost < list[k].cost ? list[k] : mine;
                        if (drop !== mine) list[k] = mine;
                        for (const oe of drop.chain.edges) dead[oe] = 1;
                        dropped++;
                    } else {
                        list.push(mine);
                    }
                }
            }
        }
        if (!dropped) break;
    }

    const cid = new Int32Array(N).fill(-1);
    const cOrig = [];
    for (let i = 0; i < N; i++) {
        if (isJunction[i] && alive[i]) {
            cid[i] = cOrig.length;
            cOrig.push(i);
        }
    }
    const M = cOrig.length;
    const E = chains.length;
    if (M < 2 || E < 2) throw noLoopError("There are no roads here that form a loop.");

    const x = new Float64Array(M);
    const y = new Float64Array(M);
    cOrig.forEach((i, c) => {
        x[c] = ox[i];
        y[c] = oy[i];
    });
    const eFrom = new Int32Array(E);
    const eTo = new Int32Array(E);
    const eLen = new Float64Array(E);
    const eCross = new Float64Array(E);
    const eExtra = new Float64Array(E);
    const eClimb = new Float64Array(E);
    const eMinor = new Float64Array(E);
    const chainOff = new Int32Array(E + 1);
    chains.forEach((chain, e) => {
        chainOff[e + 1] = chainOff[e] + chain.edges.length;
    });
    const chainEdge = new Int32Array(chainOff[E]);
    const chainDir = new Int8Array(chainOff[E]);
    chains.forEach((chain, e) => {
        eFrom[e] = cid[chain.from];
        eTo[e] = cid[chain.to];
        let at = chain.from;
        chain.edges.forEach((oe, k) => {
            const dir = oFrom[oe] === at ? 1 : -1;
            chainEdge[chainOff[e] + k] = oe;
            chainDir[chainOff[e] + k] = dir;
            eLen[e] += oLen[oe];
            eExtra[e] += oExtra[oe];
            eClimb[e] += oClimb[oe];
            eMinor[e] += oMinor[oe];
            eCross[e] += dir * oCross[oe];
            at = other(oe, at);
        });
    });
    const adjacency = buildAdjacency(M, eFrom, eTo);

    // 4. The blocks (faces) of the road map, for polishing loops block by
    //    block (FacePolish). Needs each merged edge's full road geometry.
    const lines = chains.map(chain => {
        const pts = [];
        let at = chain.from;
        for (const oe of chain.edges) {
            const c = source[oe].pts, n = c.length / 2;
            const forward = oFrom[oe] === at;
            for (let k = pts.length ? 1 : 0; k < n; k++) {
                const j = 2 * (forward ? k : n - 1 - k);
                if (equalArea) {
                    const p = project(c[j], c[j + 1]);
                    pts.push(p.x, p.y);
                } else {
                    pts.push((c[j + 1] - lng0) * kx, (c[j] - lat0) * ky);
                }
            }
            at = other(oe, at);
        }
        // Exact junction positions at both ends.
        pts[0] = ox[chain.from];
        pts[1] = oy[chain.from];
        pts[pts.length - 2] = ox[chain.to];
        pts[pts.length - 1] = oy[chain.to];
        return pts;
    });
    const targetXY = params.mode === "area" ? params.target.map(p => project(p.lat, p.lng)) : null;
    // Extra cost (SOLVER.climbCost): area mode, as length; with limits
    // (and in start mode) as lost area instead, so the length the search
    // sees is the real one (see below).
    const costAsArea = params.mode === "start" || hasLimits(params);
    const realLen = eLen.slice();
    if (!costAsArea) for (let e = 0; e < E; e++) eLen[e] += eExtra[e];

    const data = {
        N: M, E, x, y, eFrom, eTo, eLen, eCross,
        adjOff: adjacency.adjOff, adjEdge: adjacency.adjEdge,
        nStem: null, ePen: null, eClimb: null, eRoute: null,
        lat0, lng0, kx, ky, equalArea,
        faces: buildFaces(M, eFrom, eTo, eLen, lines, targetXY)
    };
    // A piece's share of a value for its merged edge (by length).
    const { P, pEdge, pLen } = data.faces;
    // (Loops, not TypedArray.from with a function: several times faster.)
    const perPiece = (values) => {
        const out = new Float64Array(P);
        for (let p = 0; p < P; p++) out[p] = realLen[pEdge[p]] > 0 ? values[pEdge[p]] * pLen[p] / realLen[pEdge[p]] : 0;
        return out;
    };
    // Each piece's length with minor roads counted as longer, for finding
    // detours (FacePolish.straighten). (pLen can include other extra costs.)
    const pDet = data.faces.pDet = new Float32Array(P);
    for (let p = 0; p < P; p++) pDet[p] = eLen[pEdge[p]] > 0 ? pLen[p] * (realLen[pEdge[p]] + eMinor[pEdge[p]]) / eLen[pEdge[p]] : 0;
    if (costAsArea) {
        // As area: each meter costs what one more meter of a round loop of
        // the expected length would enclose. (For a round loop that lowers
        // its roundness as much as the same extra length would.)
        const perMeter = 0.8 * expectedLength(params, targetXY) / (2 * Math.PI);
        data.ePen = new Float64Array(E);
        for (let e = 0; e < E; e++) data.ePen[e] = perMeter * eExtra[e];
        data.faces.pPen = perPiece(data.ePen);
        // (Shortest paths, e.g. tracing a rough loop, still go by the length
        // with the extra cost: not along a corridor connector.)
        data.eRoute = new Float64Array(E);
        for (let e = 0; e < E; e++) data.eRoute[e] = eLen[e] + eExtra[e];
    }
    if (hasClimbLimits(params)) {
        // The climb of each road, for the climb limits.
        data.eClimb = eClimb;
        data.faces.pClimb = perPiece(eClimb);
    }
    const prepared = {
        data, network, source, oFrom, oTo, chainOff, chainEdge, chainDir, cOrig, project, unproject,
        stats: { nodes: N, junctions: M, edges: E }
    };

    // 3. Start mode: shortest paths from the start (on the full network, so
    //    the start may be on a dead-end street) to every node within half
    //    the length limit.
    if (params.mode === "start") {
        const p = project(params.start.lat, params.start.lng);
        let startOrig = -1, bestD = Infinity;
        for (let i = 0; i < N; i++) {
            if (!main[i]) continue;
            const d = (ox[i] - p.x) ** 2 + (oy[i] - p.y) ** 2;
            if (d < bestD) {
                bestD = d;
                startOrig = i;
            }
        }
        // (Further if the roads are loaded further: see searchLoop.)
        const reach = Math.max(params.maxLengthM / 2, network.region?.radiusMeters || 0);
        const { dist, prevEdge } = shortestPaths(N, adjOff, adjEdge, oFrom, oTo, oLen, startOrig, reach);
        data.nStem = new Float64Array(M);
        for (let c = 0; c < M; c++) data.nStem[c] = dist[cOrig[c]];
        data.startX = ox[startOrig];
        data.startY = oy[startOrig];
        Object.assign(prepared, { startOrig, stemPrev: prevEdge });
    }
    return prepared;
}

// Length of the loop a search expects: the length limit (start mode), or
// the perimeter of a circle as big as the share of the target area it must
// cover, or the limit if shorter (area mode).
function expectedLength(params, targetXY) {
    if (params.mode === "start") return params.maxLengthM;
    let cross = 0;
    targetXY.forEach((p, i) => {
        const q = targetXY[(i + 1) % targetXY.length];
        cross += p.x * q.y - q.x * p.y;
    });
    return Math.min(2 * Math.PI * Math.sqrt(params.coverage * Math.abs(cross) / 2 / Math.PI), params.maxLengthM || Infinity);
}

function buildAdjacency(N, eFrom, eTo) {
    const E = eFrom.length;
    const adjOff = new Int32Array(N + 1);
    for (let e = 0; e < E; e++) {
        adjOff[eFrom[e] + 1]++;
        adjOff[eTo[e] + 1]++;
    }
    for (let i = 0; i < N; i++) adjOff[i + 1] += adjOff[i];
    const fill = adjOff.slice(0, N);
    const adjEdge = new Int32Array(2 * E);
    for (let e = 0; e < E; e++) {
        adjEdge[fill[eFrom[e]]++] = e;
        adjEdge[fill[eTo[e]]++] = e;
    }
    return { adjOff, adjEdge };
}

// Marks the nodes of the largest connected component.
function largestComponent(g) {
    const comp = new Int32Array(g.N).fill(-1);
    const queue = new Int32Array(g.N);
    let best = -1, bestSize = 0, label = 0;

    for (let s = 0; s < g.N; s++) {
        if (comp[s] !== -1) continue;
        let head = 0, tail = 0;
        queue[tail++] = s;
        comp[s] = label;
        while (head < tail) {
            const u = queue[head++];
            for (let k = g.adjOff[u]; k < g.adjOff[u + 1]; k++) {
                const e = g.adjEdge[k];
                const v = g.eFrom[e] === u ? g.eTo[e] : g.eFrom[e];
                if (comp[v] === -1) {
                    comp[v] = label;
                    queue[tail++] = v;
                }
            }
        }
        if (tail > bestSize) {
            bestSize = tail;
            best = label;
        }
        label++;
    }

    const main = new Uint8Array(g.N);
    for (let i = 0; i < g.N; i++) main[i] = comp[i] === best ? 1 : 0;
    main.size = bestSize;
    return main;
}
