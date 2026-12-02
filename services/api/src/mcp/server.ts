import {
  AddBrandFactInputSchema,
  CreateBrandInputSchema,
  CreateProductInputSchema,
} from "@papa/domain";
import type { PapaStore } from "../store/repository.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const SERVER_INFO = { name: "papa", version: "0.2.0" } as const;

export const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
] as const;

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface McpContext {
  orgId: string;
  actorSub: string;
  grantId: string;
  scopeMode: string;
  store?: PapaStore;
}

const MCP_TOOLS = [
  {
    name: "workspace_ping",
    description: "Verify authenticated MCP connectivity for the active organisation.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "brands_list",
    description: "List all brands in the active organisation.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "brand_create",
    description: "Create a brand inside the active organisation.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" }, slug: { type: "string" } },
      required: ["name", "slug"],
      additionalProperties: false,
    },
  },
  {
    name: "products_list",
    description: "List products in the active organisation, optionally filtered by brandId.",
    inputSchema: {
      type: "object",
      properties: { brandId: { type: "string" } },
      additionalProperties: false,
    },
  },
  {
    name: "product_create",
    description: "Create a product under a brand in the active organisation.",
    inputSchema: {
      type: "object",
      properties: {
        brandId: { type: "string" },
        name: { type: "string" },
        slug: { type: "string" },
        productUrl: { type: "string" },
        summary: { type: "string" },
      },
      required: ["brandId", "name", "slug"],
      additionalProperties: false,
    },
  },
  {
    name: "brand_facts_list",
    description: "List verified and unverified facts for a brand in the active organisation.",
    inputSchema: {
      type: "object",
      properties: { brandId: { type: "string" } },
      required: ["brandId"],
      additionalProperties: false,
    },
  },
  {
    name: "brand_fact_add",
    description: "Record a brand or product fact with optional source URL and exact quote.",
    inputSchema: {
      type: "object",
      properties: {
        brandId: { type: "string" },
        productId: { type: "string" },
        claim: { type: "string" },
        sourceUrl: { type: "string" },
        sourceQuote: { type: "string" },
        verified: { type: "boolean" },
      },
      required: ["brandId", "claim"],
      additionalProperties: false,
    },
  },
  {
    name: "byok_status",
    description: "List configured BYOK provider key hints (never returns raw API keys).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
] as const;

function textResult(id: string | number | null, data: unknown) {
  return {
    status: 200 as const,
    body: {
      jsonrpc: "2.0",
      id,
      result: { content: [{ type: "text", text: JSON.stringify(data) }] },
    },
  };
}

function rpcError(id: string | number | null, code: number, message: string) {
  return {
    status: 200 as const,
    body: { jsonrpc: "2.0", id, error: { code, message } },
  };
}

export async function handleMcpMessage(
  body: unknown,
  ctx?: McpContext,
): Promise<{ status: 200 | 202 | 400; body: Record<string, unknown> | null }> {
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
      body: { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } },
    };
  }

  if (req.method === "tools/call") {
    const name = req.params?.name;
    const args = (req.params?.arguments ?? {}) as Record<string, unknown>;

    if (name === "workspace_ping") {
      return textResult(id, { ok: true, server: SERVER_INFO.name, orgId: ctx?.orgId ?? null });
    }

    if (!ctx?.store) {
      return rpcError(id, -32603, "Workspace store is not configured.");
    }

    const isReadOnly = ctx.scopeMode === "read_only";

    if (name === "brands_list") {
      return textResult(id, { brands: await ctx.store.listBrands(ctx.orgId) });
    }
    if (name === "brand_create") {
      if (isReadOnly) return rpcError(id, -32001, "Agent grant is read-only.");
      const parsed = CreateBrandInputSchema.safeParse(args);
      if (!parsed.success) return rpcError(id, -32602, parsed.error.issues[0]?.message ?? "Invalid arguments.");
      return textResult(id, { brand: await ctx.store.createBrand(ctx.orgId, ctx.actorSub, parsed.data) });
    }
    if (name === "products_list") {
      const brandId = typeof args.brandId === "string" ? args.brandId : undefined;
      if (brandId && !UUID_RE.test(brandId)) return rpcError(id, -32602, "brandId must be a valid UUID.");
      return textResult(id, { products: await ctx.store.listProducts(ctx.orgId, brandId) });
    }
    if (name === "product_create") {
      if (isReadOnly) return rpcError(id, -32001, "Agent grant is read-only.");
      const parsed = CreateProductInputSchema.safeParse(args);
      if (!parsed.success) return rpcError(id, -32602, parsed.error.issues[0]?.message ?? "Invalid arguments.");
      const product = await ctx.store.createProduct(ctx.orgId, ctx.actorSub, parsed.data);
      if (!product) return rpcError(id, -32602, "Brand not found in active organisation.");
      return textResult(id, { product });
    }
    if (name === "brand_facts_list") {
      const brandId = typeof args.brandId === "string" ? args.brandId : "";
      if (!UUID_RE.test(brandId)) return rpcError(id, -32602, "brandId must be a valid UUID.");
      return textResult(id, { facts: await ctx.store.listFacts(ctx.orgId, brandId) });
    }
    if (name === "brand_fact_add") {
      if (isReadOnly) return rpcError(id, -32001, "Agent grant is read-only.");
      const parsed = AddBrandFactInputSchema.safeParse(args);
      if (!parsed.success) return rpcError(id, -32602, parsed.error.issues[0]?.message ?? "Invalid arguments.");
      const fact = await ctx.store.addFact(ctx.orgId, ctx.actorSub, parsed.data);
      if (!fact) return rpcError(id, -32602, "Brand or product not found in active organisation.");
      return textResult(id, { fact });
    }
    if (name === "byok_status") {
      if (isReadOnly) return rpcError(id, -32001, "Agent grant is read-only; BYOK vault status requires owner_equivalent grant.");
      return textResult(id, { providers: await ctx.store.listByokKeys(ctx.orgId) });
    }

    return rpcError(id, -32602, `Unknown tool: ${String(name ?? "")}`);
  }

  return rpcError(id, -32601, `Method not found: ${req.method}`);
}
