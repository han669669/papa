export const SERVER_INFO = { name: "papa", version: "0.1.0" } as const;

export const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export function handleMcpMessage(
  body: unknown,
): { status: 200 | 202 | 400; body: Record<string, unknown> | null } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return {
      status: 400,
      body: { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid JSON-RPC 2.0 request." } },
    };
  }

  const req = body as JsonRpcRequest;
  const id = req.id ?? null;

  if (req.jsonrpc !== "2.0" || typeof req.method !== "string") {
    return {
      status: 400,
      body: { jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid JSON-RPC 2.0 request." } },
    };
  }

  if (req.method.startsWith("notifications/")) {
    return { status: 202, body: null };
  }

  if (req.method === "initialize") {
    const requested = typeof req.params?.protocolVersion === "string" ? req.params.protocolVersion : undefined;
    const protocolVersion =
      requested && (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
        ? requested
        : SUPPORTED_PROTOCOL_VERSIONS[0];

    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          serverInfo: SERVER_INFO,
          capabilities: { tools: { listChanged: false } },
          instructions:
            "Papa. is a multi-tenant static ad production workspace. All tool calls are scoped to your authorised organisation.",
        },
      },
    };
  }

  if (req.method === "ping") {
    return { status: 200, body: { jsonrpc: "2.0", id, result: {} } };
  }

  if (req.method === "tools/list") {
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        result: {
          tools: [
            {
              name: "workspace_ping",
              description: "Verify authenticated MCP connectivity for the active organisation.",
              inputSchema: { type: "object", properties: {}, additionalProperties: false },
            },
          ],
        },
      },
    };
  }

  if (req.method === "tools/call") {
    const name = req.params?.name;
    if (name === "workspace_ping") {
      return {
        status: 200,
        body: {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: JSON.stringify({ ok: true, server: SERVER_INFO.name }) }] },
        },
      };
    }
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: `Unknown tool: ${String(name ?? "")}` },
      },
    };
  }

  return {
    status: 200,
    body: {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    },
  };
}
