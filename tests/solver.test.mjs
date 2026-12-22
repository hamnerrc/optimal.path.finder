import { test } from "node:test";
import assert from "node:assert/strict";
import { loadSolver, pageScripts, solverScripts, read } from "./load.mjs";
import { grid, deadEnds, square, everywhere, at } from "./maps.mjs";
import { solve } from "./search.mjs";

const api = loadSolver();
const near = (got, want, share = 0.005) => assert.ok(Math.abs(got - want) <= share * want, `${got} is not within ${share * 100}% of ${want}`);
const closed = (loop) => assert.deepEqual(loop.coords.at(-1), loop.coords[0]);
const blocks = grid(9, 100);
const town = (seed) => grid(25, 120, { wobble: 60, gaps: 0.15, seed });

test("start: the biggest loop on a grid is a square", () => {
    const loop = solve(api, blocks, everywhere, { mode: "start", start: at(0, 0), maxLengthM: 1600.5 });
    closed(loop);
    near(loop.lengthM, 1600);
    near(loop.areaM2, 160000);
    assert.ok(loop.feasible);
});

test("start: never longer than the limit when that leaves spare length", () => {
    const loop = solve(api, blocks, everywhere, { mode: "start", start: at(0, 0), maxLengthM: 850 });
    near(loop.lengthM, 800);
    near(loop.areaM2, 40000);
});

test("start: an uneven town", () => {
    const loop = solve(api, town(1), everywhere, { mode: "start", start: at(10, 10), maxLengthM: 5000 });
    closed(loop);
    assert.ok(loop.feasible && loop.lengthM <= 5000);
    // (1.419 km² when this test was written: raise it if the search gets better.)
    assert.ok(loop.areaM2 >= 1.40e6, `only ${loop.areaM2} m²`);
});

test("area: covers what was asked, as round as a grid allows", () => {
    const loop = solve(api, blocks, everywhere, { mode: "area", target: square(140), coverage: 0.95 });
    closed(loop);
    assert.ok(loop.coverage >= 0.95);
    near(loop.iq, Math.PI / 4);
});

test("area: stays between the least and the most coverage", () => {
    const loop = solve(api, town(5), everywhere, { mode: "area", target: square(700), coverage: 0.4, maxCoverage: 0.5 });
    assert.ok(loop.feasible && loop.coverage >= 0.4 && loop.coverage <= 0.5, `coverage ${loop.coverage}`);
});

test("limits: length and area ranges are all met when they can be", () => {
    const loop = solve(api, town(7), everywhere, { mode: "start", start: at(10, 10), maxLengthM: 6000, minLengthM: 4500, maxAreaM2: 900000 });
    assert.equal(loop.rank, 0);
    assert.ok(loop.lengthM >= 4500 && loop.lengthM <= 6000 && loop.areaM2 <= 900000);
});

test("the same search gives the same loop every time", () => {
    const params = { mode: "start", start: at(10, 10), maxLengthM: 3000 };
    const [a, b] = [1, 2].map(() => JSON.stringify(solve(api, town(3), everywhere, params)));
    assert.equal(a, b);
});

test("no loop: says so", () => {
    assert.throws(() => solve(api, deadEnds(), everywhere, { mode: "start", start: at(0, 0), maxLengthM: 2000 }), /too small to make a loop/);
});

test("the worker loads the same solver files as the page, in the same order", () => {
    const loaded = [];
    const self = { location: { search: "?v=1" } };
    new Function("self", "importScripts", read("js/solver-worker.js"))(self, (...files) => loaded.push(...files));
    assert.deepEqual(loaded, ["geometry.js", ...solverScripts.map(p => p.replace("js/", ""))].map(f => f + "?v=1"));
});

test("one release number everywhere", () => {
    const release = Number(read("js/config.js").match(/release: (\d+)/)[1]);
    assert.deepEqual(pageScripts.filter(s => s.release !== release), []);
});
