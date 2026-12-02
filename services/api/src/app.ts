import { Hono } from "hono";
import { handleMcpMessage, type JsonRpcRequest } from "./mcp/server.js";

export interface AppConfig {
  stage: string;
  region: string;
  cognitoIssuer?: string;
}

export function createApp(config: AppConfig) {
  const app = new Hono();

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

  app.post("/mcp", async (c) => {
    const authHeader = c.req.header("authorization");
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return c.json({ error: "unauthorized", message: "Bearer access token required." }, 401);
    }

    let payload: JsonRpcRequest;
    try {
      payload = (await c.req.json()) as JsonRpcRequest;
    } catch {
      return c.json(
        { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error." } },
        400,
      );
    }

    const res = handleMcpMessage(payload);
    return c.json(res.body, res.status as 200 | 400);
  });

  return app;
}
