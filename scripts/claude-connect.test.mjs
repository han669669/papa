import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import * as playwright from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Builds the marketing site and checks the Claude setup a person or an AI agent really gets. Nothing here reaches
// claude.ai. CI has Chromium only; PAPA_E2E_ENGINES=yes adds WebKit and Firefox.
const address = "https://api.heypapa.pro/mcp";
const query = "modal=add-custom-connector&connectorName=Papa.&connectorUrl=https%3A%2F%2Fapi.heypapa.pro%2Fmcp";
const personal = `https://claude.ai/customize/connectors?${query}`;
const owner = `https://claude.ai/admin-settings/connectors?${query}`;
const engines = process.env.PAPA_E2E_ENGINES === "yes" ? ["chromium", "webkit", "firefox"] : ["chromium"];
const types = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".svg": "image/svg+xml" };

let dist;
let server;
let site;

beforeAll(async () => {
  dist = await mkdtemp(path.join(tmpdir(), "papa-marketing-"));
  await promisify(execFile)("npx", ["astro", "build", "--outDir", dist], {
    cwd: "apps/marketing",
    env: { ...process.env, NODE_ENV: "production" },
  });
  server = createServer(async (request, response) => {
    const { pathname } = new URL(request.url, "http://localhost");
    const file = path.join(dist, path.extname(pathname) ? pathname : `${pathname}/index.html`);
    const body = await readFile(file).catch(() => null);
    response.writeHead(body ? 200 : 404, { "content-type": types[path.extname(file)] ?? "application/octet-stream" });
    response.end(body);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  site = `http://127.0.0.1:${server.address().port}`;
}, 90_000);

afterAll(async () => {
  server?.close();
  if (dist) await rm(dist, { recursive: true, force: true });
});

it("gives AI agents every Owner step in /llms.txt", async () => {
  const text = await readFile(path.join(dist, "llms.txt"), "utf8");
  expect(text).toMatch(/Organisation settings, Connectors, Add, Custom, Web\..*Continue.*OAuth.*CIMD.*Add/);
});

it("gives AI agents both Claude links in /llms.txt with nothing stuck to them", async () => {
  const text = await readFile(path.join(dist, "llms.txt"), "utf8");
  const links = text.split(/\s+/).filter((word) => word.startsWith("https://claude.ai/"));
  expect(links).toEqual([personal, owner]);
  const paths = links.map((link) => {
    const url = new URL(link);
    expect(url.origin).toBe("https://claude.ai");
    expect(url.hash).toBe("");
    expect([...url.searchParams]).toEqual([
      ["modal", "add-custom-connector"],
      ["connectorName", "Papa."],
      ["connectorUrl", address],
    ]);
    return url.pathname;
  });
  expect(paths).toEqual(["/customize/connectors", "/admin-settings/connectors"]);
});

describe.each(engines)("in %s", (engine) => {
  let browser;
  beforeAll(async () => { browser = await playwright[engine].launch(); }, 30_000);
  afterAll(() => browser?.close());

  const open = async (route, width = 390) => {
    const context = await browser.newContext({ viewport: { width, height: 900 }, hasTouch: width < 1024 });
    const page = await context.newPage();
    await page.goto(site + route);
    return page;
  };
  const expectClaudeLink = async (link, href) => {
    expect(await link.getAttribute("href")).toBe(href);
    expect(await link.getAttribute("target")).toBe("_blank");
    expect(await link.getAttribute("rel")).toBe("noopener");
  };

  it("offers the personal link, the Owner route and the manual steps on /mcp", async () => {
    const page = await open("/mcp");
    const button = page.getByRole("link", { name: "Connect Papa. to Claude" });
    await expectClaudeLink(button, personal);
    expect((await page.locator("#connector").innerText()).trim()).toBe(address);

    const manual = page.locator("details", { hasText: "No box opens?" });
    await manual.locator("summary").press("Enter");
    expect(await manual.innerText()).toMatch(/Plugins.*Add custom connector.*[Pp]aste the address/s);

    const team = page.locator("details", { hasText: "Team or Enterprise" });
    await team.locator("summary").press("Enter");
    await expectClaudeLink(team.getByRole("link"), owner);
    const steps = await team.innerText();
    expect(steps).toMatch(/Organisation settings.*Connectors.*Add.*Custom.*Web.*Continue.*OAuth.*CIMD.*Add/s);
    expect(steps).toMatch(/[Mm]embers.*Connect/s);

    for (const tab of await page.getByRole("tab").all()) {
      await tab.click();
      const claude = (await tab.innerText()).trim() === "Claude";
      expect([await button.isVisible(), await team.isVisible(), await manual.isVisible()]).toEqual([claude, claude, claude]);
    }
    await page.context().close();
  });

  it("copies the exact address on /mcp", async () => {
    const page = await open("/mcp");
    await page.evaluate(() => {
      Object.defineProperty(globalThis.navigator, "clipboard", { value: { writeText: async (text) => { globalThis.copied = text; } } });
    });
    await page.getByRole("button", { name: "Copy URL" }).click();
    expect(await page.evaluate(() => globalThis.copied)).toBe(address);
    await page.context().close();
  });

  it("offers the personal link and a route to the full steps on /docs", async () => {
    const page = await open("/docs");
    await expectClaudeLink(page.getByRole("link", { name: "Connect Papa. to Claude" }), personal);
    const shown = (await page.locator("article").innerText()).split(/\s+/).filter((word) => word.includes("api.heypapa.pro"));
    expect(shown).toEqual([address]);
    await page.locator("article").getByRole("link", { name: "Use with AI" }).click();
    await page.waitForURL("**/mcp");
    expect(await page.locator("details", { hasText: "Team or Enterprise" }).isVisible()).toBe(true);
    await page.context().close();
  });

  it.each([320, 390, 768, 1024, 1440])("fits both pages at %ipx", async (width) => {
    for (const route of ["/mcp", "/docs"]) {
      const page = await open(route, width);
      for (const summary of await page.locator("article summary").all()) {
        if (!(await summary.isVisible())) continue;
        expect((await summary.boundingBox()).height).toBeGreaterThan(43.9);
        await summary.click();
      }
      const button = page.getByRole("link", { name: "Connect Papa. to Claude" });
      expect((await button.boundingBox()).height).toBeGreaterThan(43.9);
      expect((await button.locator("span").boundingBox()).height).toBeLessThan(30);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - globalThis.innerWidth)).toBeLessThanOrEqual(0);
      await page.context().close();
    }
  });
}, 30_000);
