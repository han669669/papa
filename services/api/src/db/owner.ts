// Aurora checks rds-db:connect for the cluster resource ID and the exact database user.
import { Sha256 } from "@aws-crypto/sha256-js";
import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { SignatureV4 } from "@smithy/signature-v4";
import pg from "pg";

/** An RDS IAM sign-in token: a presigned "connect" request, valid for 15 minutes. */
async function iamToken(host: string, port: number, user: string, region: string): Promise<string> {
  const signer = new SignatureV4({ service: "rds-db", region, credentials: defaultProvider(), sha256: Sha256 });
  const signed = await signer.presign(
    {
      method: "GET",
      protocol: "https:",
      hostname: host,
      port,
      path: "/",
      query: { Action: "connect", DBUser: user },
      headers: { host: `${host}:${port}` },
    },
    { expiresIn: 900 },
  );
  const query = Object.entries(signed.query ?? {})
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join("&");
  return `${host}:${port}/?${query}`;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A connection as the owner, from DB_HOST, DB_OWNER_USER and DB_NAME. The caller ends it. */
export function connectAsOwner(): Promise<pg.Client> {
  return connectWithIam(process.env.DB_OWNER_USER ?? "postgres");
}

/** Use a short-lived token for the caller's database role. The caller ends the connection. */
export async function connectWithIam(user: string): Promise<pg.Client> {
  const host = process.env.DB_HOST;
  const region = process.env.AWS_REGION ?? "ap-southeast-2";
  if (!host) throw new Error("DB_HOST is not set.");
  // The cluster pauses when idle. The first sign-in can fail while it resumes, so try five times: about a minute
  // when each try is refused at once, up to about two when each one runs into its 15 seconds.
  for (let attempt = 1; ; attempt += 1) {
    const client = new pg.Client({
      host,
      port: 5432,
      user,
      database: process.env.DB_NAME ?? "papa",
      password: await iamToken(host, 5432, user, region),
      ssl: { rejectUnauthorized: true },
      connectionTimeoutMillis: 15_000,
    });
    // A connection the server drops later comes back as a failed query, not as a fault nobody handles.
    client.on("error", () => {});
    try {
      await client.connect();
      return client;
    } catch (err) {
      await client.end().catch(() => {});
      if (attempt >= 5) throw err;
      await sleep(10_000);
    }
  }
}
