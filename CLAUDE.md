# Interval Route Finder

Static web app that finds running/cycling loops enclosing the most (or roundest) area. Plain scripts, no build step, no framework.

- File map and how the search works: `README.md`, under "Layout" and "How the loop search works". Read the section you need, not all of it.
- The search is in `js/solver/`, one stage per file. Open only the stage you're changing; `settings.js` has every tuning number.
- `npm test` (a few seconds) before and after any change to `js/solver/`, `geometry.js` or `network.js`. For a refactor, results must be identical. For an improvement, raise the numbers in `tests/solver.test.mjs`.
- Scripts share one global scope and load in order. A new solver file goes in both `index.html` and `js/solver-worker.js` (a test checks this).
- Each release: raise `release` in `js/config.js` and every `?v=` in `index.html` together.
- Searches must stay deterministic: no `Math.random`, no time-based limits inside the solver.
- Limits are never errors: a loop that misses one is still shown, with a note saying which.
