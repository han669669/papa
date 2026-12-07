# Security Policy

## Reporting a vulnerability

Report security vulnerabilities privately through GitHub Security Advisories:
https://github.com/han669669/papa/security/advisories/new

Do not open a public issue for an undisclosed vulnerability. Include reproduction steps, affected component, and potential impact.

## Security architecture commitments

- Every tenant-owned database table enforces PostgreSQL Row-Level Security (`FORCE ROW LEVEL SECURITY`) inside explicit transactions.
- Customer media objects live in private S3 buckets encrypted with SSE-KMS under opaque keys.
- Customer BYOK provider credentials use AWS KMS envelope encryption and never reach the browser, MCP responses, logs, prompts, or agent context.
- Remote MCP requires OAuth 2.1 Authorization Code + PKCE via Amazon Cognito and explicit organisation-level agent grants with instant revocation
- On a11-dev, Papa.'s own OAuth layer stands between an AI app and Cognito (proven by script; sign-in inside each real app is not proven yet): an exact list of apps, return addresses read from each app's own client document, issuer identification (RFC 9207), and no open client registration. Passwords and authenticator codes stay in Cognito.
- This repository is public and scanned by `npm run check:public` on every change.
