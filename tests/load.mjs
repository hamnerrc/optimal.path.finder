// Loads the page's own scripts (the ones index.html lists, in its order) into
// one shared scope, as the browser does, without the page or the map.
import { readFileSync } from "node:fs";
import vm from "node:vm";

const root = new URL("../", import.meta.url);
export const read = (path) => readFileSync(new URL(path, root), "utf8");
export const pageScripts = [...read("index.html").matchAll(/<script defer src="(js\/[^"?]+)\?v=(\d+)"/g)]
    .map(([, path, release]) => ({ path, release: Number(release) }));
export const solverScripts = pageScripts.map(s => s.path).filter(p => /^js\/solver(\/|\.js)/.test(p));

export function loadSolver() {
    const context = vm.createContext({ console, performance, TextDecoder, URL });
    const paths = pageScripts.map(s => s.path);
    for (const path of paths.slice(0, paths.indexOf(solverScripts.at(-1)) + 1)) {
        vm.runInContext(read(path), context, { filename: path });
    }
    // (const and class declarations aren't properties of the scope.)
    return vm.runInContext(`({ SOLVER, buildRoadNetwork, prepareGraph, SweepSearch, SearchTracker, expandLoop,
        createCoverageMeter, scoreLoop, haversine })`, context);
}
