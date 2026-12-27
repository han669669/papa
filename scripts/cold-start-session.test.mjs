/* global location, sessionStorage */
import * as playwright from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startSession, withoutSecrets } from "./cold-start-session.mjs";

// Made-up addresses that the test answers itself, and a made-up session. CI has Chromium only; PAPA_E2E_ENGINES=yes
// adds WebKit and Firefox.
const WEB = "https://web.papa.test";
const OTHER = "https://other.papa.test";
const AUTH = "https://auth.papa.test";
const KEY = "papa.auth.access_token";
const TOKEN = "made-up-session";
const engines = process.env.PAPA_E2E_ENGINES === "yes" ? ["chromium", "webkit", "firefox"] : ["chromium"];

describe.each(engines)("the test session in %s", (engine) => {
  let browser;
  beforeAll(async () => { browser = await playwright[engine].launch(); }, 30_000);
  afterAll(() => browser?.close());

  /** Every page writes down what it finds when it loads. The workspace shows another site in a frame. */
  const started = async () => {
    const context = await browser.newContext();
    await context.route("**/*", (route) => {
      const { origin, pathname } = new URL(route.request().url());
      const frame = origin === WEB && pathname === "/" ? `<iframe src="${OTHER}/frame"></iframe>` : "";
      return route.fulfill({ contentType: "text/html", body: `<body><script>document.body.dataset.found = sessionStorage.getItem("${KEY}") ?? "nothing"</script>${frame}` });
    });
    const page = await context.newPage();
    await startSession(page, WEB, KEY, TOKEN);
    return page;
  };
  const found = (frame) => frame.evaluate(() => document.body.dataset.found);

  it("is there when the workspace loads, also after a reload and a second page", async () => {
    const page = await started();
    for (const go of [() => page.goto(WEB), () => page.reload(), () => page.goto(`${WEB}/settings`)]) {
      await go();
      expect(await found(page)).toBe(TOKEN);
    }
    await page.context().close();
  });
  it("never reaches another site in a frame, another site or the sign-in service", async () => {
    const page = await started();
    await page.goto(WEB);
    const frame = page.frames().find((f) => f.url().startsWith(OTHER));
    expect(await found(frame)).toBe("nothing");
    for (const site of [OTHER, `${AUTH}/login`]) {
      await page.goto(site);
      expect(await found(page)).toBe("nothing");
      expect(await page.evaluate(() => sessionStorage.length)).toBe(0);
    }
    await page.context().close();
  });
  it.each(["the session alone", "all storage"])("stays gone after a sign-out that clears %s", async (what) => {
    const page = await started();
    await page.goto(WEB);
    await page.evaluate(([key, all]) => (all ? sessionStorage.clear() : sessionStorage.removeItem(key)), [KEY, what === "all storage"]);
    // A frame of the workspace itself shares its storage. It must not write the session again.
    await page.evaluate(() => new Promise((resolve) => {
      const frame = document.createElement("iframe");
      frame.src = `${location.origin}/inner`;
      frame.onload = resolve;
      document.body.append(frame);
    }));
    expect(await page.evaluate((key) => sessionStorage.getItem(key), KEY)).toBeNull();
    for (const go of [() => page.reload(), () => page.goto(`${AUTH}/login`), () => page.goto(WEB)]) {
      await go();
      expect(await found(page)).toBe("nothing");
    }
    await page.context().close();
  });
  it("is not written when the workspace address leads to another site", async () => {
    const page = await (await browser.newContext()).newPage();
    const moved = { route: async () => {}, unroute: async () => {}, goto: () => page.goto("about:blank"), evaluate: (...args) => page.evaluate(...args) };
    await expect(startSession(moved, WEB, KEY, TOKEN)).rejects.toThrow("the test session stays out");
    await page.context().close();
  });
});

describe("text for the log and the report", () => {
  it("hides the session, the password and the parts of an address that can hold a code", () => {
    const text = withoutSecrets(`Command failed: aws --password Made-up1 with ${TOKEN} at ${WEB}/auth/callback?code=abc#x "next"`, [TOKEN, "Made-up1", undefined]);
    expect(text).toBe(`Command failed: aws --password [hidden] with [hidden] at ${WEB}/auth/callback "next"`);
  });
});
