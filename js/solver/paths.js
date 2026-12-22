// Dijkstra from `src`, stopping at distance `limit`.
function shortestPaths(N, adjOff, adjEdge, eFrom, eTo, eLen, src, limit) {
    const dist = new Float64Array(N).fill(Infinity);
    const prevEdge = new Int32Array(N).fill(-1);
    const heap = new MinHeap(1024);
    dist[src] = 0;
    heap.push(0, src);
    while (heap.size > 0) {
        const d = heap.keys[0];
        const u = heap.pop();
        if (d > dist[u]) continue;
        for (let k = adjOff[u]; k < adjOff[u + 1]; k++) {
            const e = adjEdge[k];
            const v = eFrom[e] === u ? eTo[e] : eFrom[e];
            const c = d + eLen[e];
            if (c < dist[v] && c <= limit) {
                dist[v] = c;
                prevEdge[v] = e;
                heap.push(c, v);
            }
        }
    }
    return { dist, prevEdge };
}

class MinHeap {
    constructor(capacity) {
        this.keys = new Float64Array(capacity);
        this.vals = new Int32Array(capacity);
        this.size = 0;
    }

    push(key, val) {
        if (this.size === this.keys.length) {
            const keys = new Float64Array(this.size * 2);
            const vals = new Int32Array(this.size * 2);
            keys.set(this.keys);
            vals.set(this.vals);
            this.keys = keys;
            this.vals = vals;
        }
        let i = this.size++;
        while (i > 0) {
            const parent = (i - 1) >> 1;
            if (this.keys[parent] <= key) break;
            this.keys[i] = this.keys[parent];
            this.vals[i] = this.vals[parent];
            i = parent;
        }
        this.keys[i] = key;
        this.vals[i] = val;
    }

    pop() {
        const top = this.vals[0];
        const key = this.keys[--this.size];
        const val = this.vals[this.size];
        let i = 0;
        for (;;) {
            let child = 2 * i + 1;
            if (child >= this.size) break;
            if (child + 1 < this.size && this.keys[child + 1] < this.keys[child]) child++;
            if (this.keys[child] >= key) break;
            this.keys[i] = this.keys[child];
            this.vals[i] = this.vals[child];
            i = child;
        }
        this.keys[i] = key;
        this.vals[i] = val;
        return top;
    }
}

// Nearest junction to (px, py), optionally only among junctions where
// allowed(n) is true. Linear scan: called a few times per sweep at most.
function nearestJunction(g, px, py, allowed) {
    let best = -1, bestD = Infinity;
    for (let n = 0; n < g.N; n++) {
        const d = (g.x[n] - px) ** 2 + (g.y[n] - py) ** 2;
        if (d < bestD && (!allowed || allowed(n))) {
            bestD = d;
            best = n;
        }
    }
    return best;
}

// The same for many points: junctions by grid cell, searched outward from
// the point's cell. Returns nearest(px, py).
function junctionFinder(g) {
    const { N, x, y } = g;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let n = 0; n < N; n++) {
        minX = Math.min(minX, x[n]);
        maxX = Math.max(maxX, x[n]);
        minY = Math.min(minY, y[n]);
        maxY = Math.max(maxY, y[n]);
    }
    // About two junctions per cell.
    const cell = Math.max(1, Math.sqrt((maxX - minX) * (maxY - minY) / Math.max(1, N) * 2));
    const W = Math.floor((maxX - minX) / cell) + 1, H = Math.floor((maxY - minY) / cell) + 1;
    const cellOf = (n) => Math.floor((y[n] - minY) / cell) * W + Math.floor((x[n] - minX) / cell);
    const off = new Int32Array(W * H + 1);
    for (let n = 0; n < N; n++) off[cellOf(n) + 1]++;
    for (let c = 0; c < W * H; c++) off[c + 1] += off[c];
    const fill = off.slice(0, W * H), list = new Int32Array(N);
    for (let n = 0; n < N; n++) list[fill[cellOf(n)]++] = n;
    return (px, py) => {
        const cx = Math.min(W - 1, Math.max(0, Math.floor((px - minX) / cell)));
        const cy = Math.min(H - 1, Math.max(0, Math.floor((py - minY) / cell)));
        let best = -1, bestD = Infinity;
        for (let r = 0; r <= Math.max(W, H); r++) {
            // Cells r rings out are at least (r − 1) cells away.
            if (best >= 0 && ((r - 1) * cell) ** 2 > bestD) break;
            for (let gy = cy - r; gy <= cy + r; gy++) {
                if (gy < 0 || gy >= H) continue;
                const edge = gy === cy - r || gy === cy + r;
                for (let gx = cx - r; gx <= cx + r; gx += edge ? 1 : 2 * r) {
                    if (gx < 0 || gx >= W) continue;
                    const c = gy * W + gx;
                    for (let k = off[c]; k < off[c + 1]; k++) {
                        const n = list[k];
                        const d = (x[n] - px) ** 2 + (y[n] - py) ** 2;
                        if (d < bestD) {
                            bestD = d;
                            best = n;
                        }
                    }
                    if (r === 0) break;
                }
            }
        }
        return best;
    };
}
