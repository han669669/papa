# ADR-0001: Papa. Phase 1 Foundation

**Date:** 3 December 2026  
**Status:** Accepted

## Decisions

1. **Public Apache 2.0 monorepo (`han669669/papa`):** Clean-room repository excluding Papa. trademarks/brand assets (`NOTICE`), customer data, and proprietary third-party skills (`transitions-dev`).
2. **Environments (`a11-dev` and `a11-prod`):** Single AWS CDK codebase in `ap-southeast-2`. `a11-dev` deploys from `develop`; `a11-prod` is synthesised in CI and deployed only after explicit owner approval.
3. **Database & Tenant Isolation:** Aurora PostgreSQL 17.11 Serverless v2 (`minCapacity: 0`, RDS Data API, 0 NAT Gateways) with Drizzle ORM and `FORCE ROW LEVEL SECURITY` bound via `set_config('app.org_id', $1, true)` inside transactions.
4. **Media & Encryption:** Private S3 bucket with SSE-KMS and opaque `obj/*` keys. Python 3.13 pixel Lambda has S3 `obj/*` + KMS access only (no DB, no secrets).
5. **Auth & MCP:** Cognito Essentials User Pool with OAuth 2.1 Authorization Code + PKCE and stateless Streamable HTTP `POST /mcp` on Node.js 26 ARM64 Lambda.
