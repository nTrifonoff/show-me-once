# Sample exports

Only these files, generated manually from real websites with the final release build (M5.4), may
be placed here. The viewer offers a file for download only when it exists, and the build check
(`pnpm check:viewer`) rejects any other file name:

- `pizza-order-recording.json`
- `pizza-order-run.json`
- `todomvc-recording.json`
- `todomvc-run-stopped.json` (stopped with `ambiguous_target`)
- `wikipedia-search-run.json`

Every screenshot must be inspected by hand before a file is added: the automated checks (export
parser, expected kind and outcome, size, text scan) cannot prove that a screenshot is free of
personal data.
