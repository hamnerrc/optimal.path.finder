// Runs a search to the end, one worker, like inlineEngine in js/solve.js.
export function solve(api, map, region, params, maxSweeps = 400) {
    const prep = api.prepareGraph(api.buildRoadNetwork(map, region), params);
    const search = new api.SweepSearch(prep.data, params), tracker = new api.SearchTracker(1);
    for (const step of search.run()) {
        tracker.report(step.improved ? search.result() : null, step.index);
        if (tracker.done || tracker.rounds >= maxSweeps) break;
    }
    return tracker.best && api.expandLoop(prep, tracker.best, params, true);
}
