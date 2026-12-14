import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";

/**
 * Fetches one image from a public https address, for a product photo or a logo that an AI found on the brand's own
 * pages. The address is untrusted: only https on port 443, every address the name resolves to must be public (the
 * check runs when the connection opens, so a name cannot switch to a private address after the check), each
 * redirect is checked again, and the body must be a small image. Papa still checks the real bytes afterwards.
 */

export const IMPORT_MAX_BYTES = 15 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const TIMEOUT_MS = 10_000;
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
export type ImportImageType = (typeof IMAGE_TYPES)[number];

// One list per family: an IPv6 rule for mapped IPv4 addresses (::ffff:0:0/96) would otherwise match every IPv4 check.
const PRIVATE_V4 = new BlockList();
const PRIVATE_V6 = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  PRIVATE_V4.addSubnet(net, bits, "ipv4");
}
for (const [net, bits] of [
  ["::", 128],
  ["::1", 128],
  ["::ffff:0:0", 96],
  ["64:ff9b::", 96],
  ["100::", 64],
  ["2001:db8::", 32],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  PRIVATE_V6.addSubnet(net, bits, "ipv6");
}

/** Whether an address is on the open internet. Loopback, private, link-local (the cloud metadata address), shared and reserved ranges are not. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !PRIVATE_V4.check(address, "ipv4");
  if (family === 6) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    if (mapped) return !PRIVATE_V4.check(mapped[1]!, "ipv4");
    return !PRIVATE_V6.check(address, "ipv6");
  }
  return false;
}

export class ImportRefusedError extends Error {
  constructor(readonly code: "bad_url" | "not_public" | "fetch_failed" | "not_an_image" | "too_large" | "too_many_redirects", message: string) {
    super(message);
  }
}

/** Checks the address itself before any request: https, the standard port, a host name or public address, no user name or password. */
export function checkImportUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ImportRefusedError("bad_url", "sourceUrl is not a valid address.");
  }
  if (url.protocol !== "https:") throw new ImportRefusedError("bad_url", "sourceUrl must start with https://.");
  if (url.port && url.port !== "443") throw new ImportRefusedError("bad_url", "sourceUrl must use the standard https port.");
  if (url.username || url.password) throw new ImportRefusedError("bad_url", "sourceUrl must not hold a user name or password.");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && !isPublicAddress(host)) throw new ImportRefusedError("not_public", "sourceUrl points to a private address.");
  if (!isIP(host) && (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || !host.includes("."))) {
    throw new ImportRefusedError("not_public", "sourceUrl points to a private address.");
  }
  return url;
}

type Lookup = (hostname: string, options: { all: true }, callback: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => void;

/** A name lookup that refuses the connection when any address of the name is not public. */
function safeLookup(resolve: Lookup) {
  return (hostname: string, options: object, callback: (err: Error | null, address: string | LookupAddress[], family?: number) => void) => {
    resolve(hostname, { all: true }, (err, addresses) => {
      if (err) return callback(err, "");
      if (addresses.length === 0 || addresses.some((a) => !isPublicAddress(a.address))) {
        return callback(new ImportRefusedError("not_public", "sourceUrl points to a private address."), "");
      }
      if ((options as { all?: boolean }).all) return callback(null, addresses);
      callback(null, addresses[0]!.address, addresses[0]!.family);
    });
  };
}

export interface FetchedImage {
  bytes: Uint8Array;
  contentType: ImportImageType;
  /** The address the image came from, after redirects. */
  finalUrl: string;
}

export interface ImportFetchOptions {
  /** For tests: the name lookup. Defaults to the system's. */
  lookup?: Lookup;
  maxBytes?: number;
  timeoutMs?: number;
}

function formatByteLimit(maxBytes: number): string {
  if (maxBytes % (1024 * 1024) === 0) return `${maxBytes / (1024 * 1024)} MB`;
  if (maxBytes % 1_000_000 === 0) return `${maxBytes / 1_000_000} MB`;
  return `${maxBytes} bytes`;
}

function fetchOnce(url: URL, options: ImportFetchOptions, deadline: number): Promise<{ status: number; location?: string; contentType: string; bytes?: Uint8Array }> {
  const maxBytes = options.maxBytes ?? IMPORT_MAX_BYTES;
  const tooLargeMsg = `The image is larger than ${formatByteLimit(maxBytes)}.`;
  return new Promise((resolvePromise, reject) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return reject(new ImportRefusedError("fetch_failed", "The address did not answer in time."));
    const req = request(
      url,
      {
        method: "GET",
        lookup: safeLookup(options.lookup ?? (dnsLookup as unknown as Lookup)) as never,
        headers: { accept: IMAGE_TYPES.join(", "), "user-agent": "Papa-image-import/1.0" },
        timeout: remaining,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const contentType = String(res.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
        if (status >= 300 && status < 400) {
          // The body of a redirect is never needed: close it at once rather than read it.
          res.destroy();
          return resolvePromise({ status, location: typeof res.headers.location === "string" ? res.headers.location : undefined, contentType });
        }
        if (status !== 200) {
          res.destroy();
          return reject(new ImportRefusedError("fetch_failed", `The address answered HTTP ${status}.`));
        }
        if (!(IMAGE_TYPES as readonly string[]).includes(contentType)) {
          res.destroy();
          return reject(new ImportRefusedError("not_an_image", "The address does not serve a PNG, JPEG or WebP image."));
        }
        const declared = Number(res.headers["content-length"] ?? 0);
        if (declared > maxBytes) {
          res.destroy();
          return reject(new ImportRefusedError("too_large", tooLargeMsg));
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            res.destroy();
            reject(new ImportRefusedError("too_large", tooLargeMsg));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => resolvePromise({ status, contentType, bytes: new Uint8Array(Buffer.concat(chunks)) }));
        res.on("error", (err) => reject(new ImportRefusedError("fetch_failed", `The image could not be read: ${err.message}`)));
      },
    );
    // One whole-fetch deadline: the socket timeout alone restarts each time a byte arrives.
    const timer = setTimeout(() => req.destroy(new ImportRefusedError("fetch_failed", "The address did not answer in time.")), remaining);
    req.on("close", () => clearTimeout(timer));
    req.on("timeout", () => req.destroy(new ImportRefusedError("fetch_failed", "The address did not answer in time.")));
    req.on("error", (err) => reject(err instanceof ImportRefusedError ? err : new ImportRefusedError("fetch_failed", `The address could not be reached: ${err.message}`)));
    req.end();
  });
}

/** Fetches the image, following at most 3 redirects, each one checked as the first address was. */
export async function fetchPublicImage(raw: string, options: ImportFetchOptions = {}): Promise<FetchedImage> {
  let url = checkImportUrl(raw);
  const deadline = Date.now() + (options.timeoutMs ?? TIMEOUT_MS);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await fetchOnce(url, options, deadline);
    if (res.bytes) return { bytes: res.bytes, contentType: res.contentType as ImportImageType, finalUrl: url.toString() };
    if (!res.location) throw new ImportRefusedError("fetch_failed", `The address answered HTTP ${res.status} with no new address.`);
    let next: string;
    try {
      next = new URL(res.location, url).toString();
    } catch {
      throw new ImportRefusedError("fetch_failed", "The address sent a redirect to an address that is not valid.");
    }
    url = checkImportUrl(next);
  }
  throw new ImportRefusedError("too_many_redirects", "The address sent the request on more than 3 times.");
}
