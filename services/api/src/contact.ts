import { createHash } from "node:crypto";
import type { Context } from "hono";
import { z } from "zod";

const singleLine = z.string().regex(/^[^\r\n]*$/);
const contact = z.object({
  name: singleLine.trim().min(1).max(120),
  email: singleLine.max(254).email(),
  topic: z.enum(["agency-scale", "support", "billing", "privacy-security", "other"]),
  website: singleLine.max(200).trim().optional(),
  message: z.string().trim().min(10).max(4000),
  companyFax: z.string().optional(),
}).strict();

export type ContactMailer = (message: z.infer<typeof contact>) => Promise<boolean>;
export type ContactRateLimiter = (ipHash: string) => Promise<boolean>;

export function contactHandler(allowAttempt?: ContactRateLimiter, send?: ContactMailer) {
  return async (c: Context) => {
    const invalid = () => c.json({ error: "invalid_contact", message: "Check your details and try again." }, 400);
    if (c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") return invalid();
    const body = await c.req.json<unknown>().catch(() => null);
    if (body && typeof body === "object" && "companyFax" in body && typeof body.companyFax === "string" && body.companyFax) {
      return c.json({ ok: true });
    }
    const parsed = contact.safeParse(body);
    if (!parsed.success) return invalid();

    const unavailable = () => c.json({ error: "unavailable", message: "Please email han@heypapa.pro." }, 503);
    // API Gateway supplies the source address independently of client headers.
    const ip = c.env?.requestContext?.http?.sourceIp;
    if (!allowAttempt || !send || !ip) return unavailable();
    const hash = createHash("sha256").update(ip).digest("hex");
    try {
      if (!(await allowAttempt(hash))) {
        return c.json({ error: "rate_limited", message: "Please wait 15 minutes before you send another message." }, 429);
      }
      return (await send(parsed.data)) ? c.json({ ok: true }) : unavailable();
    } catch (err) {
      console.error("contact_unavailable", err instanceof Error ? err.name : "unknown");
      return unavailable();
    }
  };
}
