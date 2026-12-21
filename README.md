# Papa.

Self-serve creative-production workspace for on-brand static 4:5 paid-social ads — built for agencies, in-house teams, and owner-authorised AI agents via remote MCP.

## New AI agent? Start here

Any AI coding agent (Claude Code, Codex, Cursor, Devin, GitHub Copilot, OpenCode, or another harness) can pick up Papa. from the repository alone:

1. Read [AGENTS.md](AGENTS.md) for the hard security, workflow, copy, and approval rules.
2. Read [docs/progress.md](docs/progress.md) for what is live on `a11-dev` and production, what is in work, and what is next.
3. Follow [docs/agent-setup.md](docs/agent-setup.md) to verify tools, GitHub/AWS sign-in, and test environment variables.
4. Run `npm run preflight` from the repository root, then check `git status -sb`, `git log --oneline -20`, and open pull requests before changing anything.

## Architecture

- **Marketing site (`apps/marketing`):** Astro static site (`heypapa.pro`) with a pre-seeded synthetic interactive demo.
- **Workspace app (`apps/web`):** Vite + React + TypeScript + Tailwind v4 (`app.heypapa.pro`).
- **Shared packages (`packages/domain`, `packages/ui`):** Zod domain contracts, state machines, and design tokens.
- **API & MCP (`services/api`):** Hono HTTP API + stateless Streamable HTTP MCP server + Drizzle ORM on Aurora PostgreSQL 17 (RDS Data API + Row-Level Security).
- **Pixels (`services/pixels`):** Python 3.13 container Lambda for deterministic product fidelity, brand typography, logo compositing, and QA checks.
- **Infrastructure (`infra`):** AWS CDK in `ap-southeast-2` (`a11-dev` and `a11-prod`) with GitHub OIDC deployment roles.

## Quick checks

Read [the agent setup guide](docs/agent-setup.md) and run `npm run preflight` to check your environment.

```bash
npm install
npx playwright install --with-deps --only-shell chromium
npm run check
```

## Licence

Source code is licensed under the [Apache License, Version 2.0](LICENSE). See [NOTICE](NOTICE) for trademark and brand asset exclusions.
