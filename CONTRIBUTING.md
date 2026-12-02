# Contributing to Papa.

Thank you for contributing to Papa.

## Developer Certificate of Origin (DCO)

Every commit must include a `Signed-off-by` trailer confirming you have the right to submit the contribution under the Apache License, Version 2.0:

```bash
git commit -s -m "feat(scope): short description"
```

## Pull request rules

1. Work on a feature branch (`feat/`, `fix/`, `docs/`, `chore/`, `ci/`). Never push directly to `main`.
2. Run `npm run check` before pushing (lint, typecheck, tests, web & marketing builds, CDK synth, and public-repo hygiene check).
3. Never commit secrets, AWS account IDs, Cognito pool IDs, live deployment URLs, customer data, or proprietary third-party skills/assets.
4. Keep documentation in plain British English.
