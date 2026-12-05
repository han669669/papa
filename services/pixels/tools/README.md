# Picture tools

Ported unchanged from the owner's internal tool `han669669/a11-adgen` (`scripts/`), on 05-12-2026. See `docs/plans/2026-12-05-engine-port.md`.

- The code is the same as in a11-adgen (same syntax tree; only comments name products generically). So each tool gives the same output on the same input.
- Tests: `services/pixels/tests/test_tools.py` (the a11-adgen suite, 141 tests).
- In the Lambda only `/tmp` is writable: give `headline.py` a `--cache` under `/tmp`.
- To take a later fix from a11-adgen, copy the file again and run the tests.
