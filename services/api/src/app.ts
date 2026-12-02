import { CognitoJwtVerifier } from "aws-jwt-verify";
import { Hono } from "hono";
import { handleMcpMessage } from "./mcp/server.js";

export type TokenVerifier = (token: string) => Promise<{ sub: string; scope?: string } | null>;

export interface AppConfig {
  stage: string;
  region: string;
  cognitoIssuer?: string;
  cognitoUserPoolId?: string;
  verifyToken?: TokenVerifier;
}

function buildVerifier(config: AppConfig): TokenVerifier {
  if (config.verifyToken) return config.verifyToken;
  if (!config.cognitoUserPoolId) {
    // Fail closed when no Cognito User Pool is configured.
    return async () => null;
  }
  const verifier = CognitoJwtVerifier.create({
    userPoolId: config.cognitoUserPoolId,
    tokenUse: "access",
    clientId: null,
  });
  return async (token: string) => {
    try {
      const payload = await verifier.verify(token);
      const scope = typeof payload.scope === "string" ? payload.scope : "";
      if (!scope.split(" ").includes("papa/org")) return null;
      return { sub: payload.sub, scope };
    } catch {
      return null;
    }
  };
}

export function createApp(config: AppConfig) {
  const app = new Hono();
  const verifyToken = buildVerifier(config);

  app.get("/health", (c) =>
    c.json({
      ok: true,
      service: "papa-api",
      stage: config.stage,
      region: config.region,
      nodeVersion: process.version,
    }),
  );

  app.get("/.well-known/oauth-protected-resource", (c) => {
    const origin = new URL(c.req.url).origin;
    return c.json({
      resource: `${origin}/mcp`,
      authorization_servers: config.cognitoIssuer ? [config.cognitoIssuer] : [],
      scopes_supported: ["openid", "email", "papa/org"],
      bearer_methods_supported: ["header"],
    });
  });

  app.get("/mcp", (c) => {
    c.header("Allow", "POST");
    return c.text("Method Not Allowed", 405);
  });

  app.post("/mcp", async (c) => {
    const origin = new URL(c.req.url).origin;
    const challenge = `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`;
    const authHeader = c.req.header("authorization");
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      c.header("WWW-Authenticate", challenge);
      return c.json({ error: "unauthorized", message: "Bearer access token required." }, 401);
    }

    const token = authHeader.slice("Bearer ".length).trim();
    const verified = token ? await verifyToken(token) : null;
    if (!verified) {
      c.header("WWW-Authenticate", `${challenge}, error="invalid_token"`);
      return c.json({ error: "invalid_token", message: "Access token verification failed." }, 401);
    }

    let payload: unknown;
    try {
      payload = await c.req.json();
    } catch {
      return c.json(
        { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error." } },
        400,
      );
    }

    const res = handleMcpMessage(payload);
    if (res.status === 202) {
      return c.body(null, 202);
    }
    return c.json(res.body, res.status);
  });

  return app;
}
