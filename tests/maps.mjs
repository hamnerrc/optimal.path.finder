// Small made-up towns in OpenStreetMap's format.
const LAT0 = 40, LNG0 = -95;
const M_LAT = 1 / 111195, M_LNG = M_LAT / Math.cos(LAT0 * Math.PI / 180);
export const at = (x, y) => ({ lat: LAT0 + y * M_LAT, lng: LNG0 + x * M_LNG });
export const everywhere = { contains: () => true };

// Repeatable pseudo-random numbers.
function random(seed) {
    return () => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return seed / 2 ** 32;
    };
}

// n × n junctions, `block` meters apart. wobble moves junctions at random (m),
// gaps is the share of streets left out.
export function grid(n, block, { wobble = 0, gaps = 0, seed = 1 } = {}) {
    const rnd = random(seed), id = (i, j) => 1 + i * n + j, points = new Map(), elements = [];
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
        const p = at((i - (n - 1) / 2) * block + (rnd() - 0.5) * wobble, (j - (n - 1) / 2) * block + (rnd() - 0.5) * wobble);
        points.set(id(i, j), { lat: p.lat, lon: p.lng });
    }
    const street = (a, b) => {
        if (rnd() < gaps) return;
        elements.push({ type: "way", id: elements.length + 1, nodes: [a, b], geometry: [points.get(a), points.get(b)], tags: { highway: "residential" } });
    };
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
        if (i + 1 < n) street(id(i, j), id(i + 1, j));
        if (j + 1 < n) street(id(i, j), id(i, j + 1));
    }
    return { elements };
}

// Two streets that never meet again: no loop anywhere.
export const deadEnds = () => {
    const p = [at(0, 0), at(200, 0), at(200, 200), at(-300, 50)].map(q => ({ lat: q.lat, lon: q.lng }));
    return { elements: [{ type: "way", id: 1, nodes: [4, 1, 2, 3], geometry: [p[3], p[0], p[1], p[2]], tags: { highway: "residential" } }] };
};

export const square = (half) => [at(-half, -half), at(half, -half), at(half, half), at(-half, half)];
