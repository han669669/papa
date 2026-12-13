import { describe, expect, it, vi } from "vitest";
import { checkImportUrl, fetchPublicImage, ImportRefusedError, isPublicAddress } from "./image-import.js";

describe("image import address guards", () => {
  it("tells public addresses from private, loopback, link-local and reserved ones", () => {
    for (const ok of ["93.184.216.34", "8.8.8.8", "2606:4700:4700::1111"]) expect(isPublicAddress(ok)).toBe(true);
    for (const bad of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:169.254.169.254", "::ffff:7f00:1", "not-an-ip"]) {
      expect(isPublicAddress(bad), bad).toBe(false);
    }
  });

  it("makes no request at all for an address that is not public https", async () => {
    const lookup = vi.fn();
    for (const raw of ["http://example.com/a.png", "https://127.0.0.1/a.png", "https://localhost/a.png", "https://example.com:8443/a.png"]) {
      await expect(fetchPublicImage(raw, { lookup: lookup as never })).rejects.toBeInstanceOf(ImportRefusedError);
    }
    // The name lookup is the first step of any connection: it never ran.
    expect(lookup).not.toHaveBeenCalled();
  });

  it("refuses an address that is not public https before any request", () => {
    const code = (raw: string) => {
      try {
        checkImportUrl(raw);
        return "ok";
      } catch (err) {
        return (err as ImportRefusedError).code;
      }
    };
    expect(code("https://brand.example/can.png")).toBe("ok");
    expect(code("http://brand.example/can.png")).toBe("bad_url");
    expect(code("file:///etc/passwd")).toBe("bad_url");
    expect(code("https://brand.example:8443/can.png")).toBe("bad_url");
    expect(code("https://user:pass@brand.example/can.png")).toBe("bad_url");
    expect(code("https://127.0.0.1/can.png")).toBe("not_public");
    expect(code("https://[::1]/can.png")).toBe("not_public");
    expect(code("https://169.254.169.254/latest/meta-data")).toBe("not_public");
    expect(code("https://localhost/can.png")).toBe("not_public");
    expect(code("https://metadata.internal/")).toBe("not_public");
    expect(code("https://intranet/can.png")).toBe("not_public");
    expect(code("nonsense")).toBe("bad_url");
  });

  it("refuses at connect time a name that resolves to a private address, so the name cannot switch after the check", async () => {
    const lookup = (_host: string, _opts: { all: true }, cb: (err: NodeJS.ErrnoException | null, addresses: Array<{ address: string; family: number }>) => void) =>
      cb(null, [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.5", family: 4 }]);
    await expect(fetchPublicImage("https://brand.example/can.png", { lookup })).rejects.toMatchObject({ code: "not_public" });
  });
});
