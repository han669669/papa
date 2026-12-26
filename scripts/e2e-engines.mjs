#!/usr/bin/env node
/* global window, sessionStorage, localStorage, setTimeout */
// The live test's look at the main screens in WebKit (the engine inside Safari) and Firefox.
// It runs as its own process, so a fault inside a browser engine fails one step and not the whole test.
// One engine a run: node scripts/e2e-engines.mjs webkit|firefox.
// In, on stdin: { web, site, kept: { origin, session, local }, must }. Out, on stdout: { ran, faults }.
// `kept` holds a sign-in. It comes on stdin so that it is never in a command line or a log.
import { firefox, webkit } from "playwright";

const WIDTHS = [320, 390, 768, 1024, 1440];
const SITE_PAGES = ["/", "/pricing", "/product", "/examples", "/mcp", "/docs"];

let text = "";
for await (const chunk of process.stdin) text += chunk;
const { web, site, kept, must } = JSON.parse(text);
const faults = [];
const ran = [];

const engines = { webkit: ["WebKit", webkit], firefox: ["Firefox", firefox] };
for (const [name, engine] of [engines[process.argv[2]]]) {
  let browser;
  try {
    browser = await engine.launch();
  } catch (err) {
    // Only a browser that is not on the machine may be left out. One that is there and does not start is a fault.
    const missing = /Executable doesn't exist/.test(String(err.message));
    if (must || !missing) faults.push(`${name} did not start: ${String(err.message).split("\n")[0].slice(0, 160)}`);
    continue;
  }
  ran.push(name);
  try {
    const open = async (signedIn) => {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      // The sign-in is the first browser's own. This one gets a copy of what it keeps, once, as a second tab would.
      if (signedIn) {
        await ctx.addInitScript((k) => {
          if (window.location.origin !== k.origin || sessionStorage.getItem("papa.e2e.copied")) return;
          for (const [key, value] of Object.entries(k.session)) sessionStorage.setItem(key, value);
          for (const [key, value] of Object.entries(k.local)) localStorage.setItem(key, value);
          sessionStorage.setItem("papa.e2e.copied", "1");
        }, kept);
      }
      const page = await ctx.newPage();
      if (process.env.PAPA_E2E_ENGINES_TRACE) {
        page.on("framenavigated", (f) => f === page.mainFrame() && console.error(`${name} goes to ${new URL(f.url()).pathname}`));
        page.on("console", (m) => console.error(`${name} ${m.type()}: ${m.text().slice(0, 200)}`));
      }
      page.on("pageerror", (err) => faults.push(`${name}: ${String(err.message).slice(0, 160)}`));
      return page;
    };
    const look = async (page, screen) => {
      // An image far down the page loads only when it is near. Ask for each one now, so a broken one cannot hide.
      const pending = await page.evaluate(async () => {
        const images = Array.from(document.images).filter((img) => img.getAttribute("src") || img.getAttribute("srcset"));
        for (const img of images) img.loading = "eager";
        const done = (img) => img.complete || new Promise((resolve) => ["load", "error"].forEach((type) => img.addEventListener(type, resolve, { once: true })));
        await Promise.race([Promise.all(images.map(done)), new Promise((resolve) => setTimeout(resolve, 15000))]);
        return images.filter((img) => !img.complete).length;
      });
      if (pending) faults.push(`${name}: ${screen} has ${pending} image(s) that did not load in 15 seconds`);
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 900 });
        await page.waitForTimeout(150);
        const seen = await page.evaluate(() => ({
          sideways: document.documentElement.scrollWidth > window.innerWidth,
          broken: Array.from(document.images).filter((img) => img.complete && img.naturalWidth === 0 && img.getAttribute("src")).length,
        }));
        if (seen.sideways) faults.push(`${name}: ${screen} scrolls sideways at ${width}px`);
        if (seen.broken) faults.push(`${name}: ${screen} has ${seen.broken} broken image(s) at ${width}px`);
      }
      await page.setViewportSize({ width: 1440, height: 900 });
    };
    const part = async (what, run) => {
      try {
        await run();
      } catch (err) {
        faults.push(`${name}: ${what}: ${String(err.message).split("\n")[0].slice(0, 200)}`);
      }
    };

    await part("the signed-in screens", async () => {
      const page = await open(true);
      await page.goto(web, { waitUntil: "networkidle" });
      await page.getByRole("heading", { name: "Add your fal.ai key" }).waitFor({ timeout: 30000 });
      await look(page, "the first steps");
      await page.getByRole("button", { name: "Settings", exact: true }).first().click();
      await page.getByRole("heading", { name: "Plan and billing" }).first().waitFor({ timeout: 30000 });
      await look(page, "Settings");
      await page.context().close();
    });
    await part("the signed-out pages", async () => {
      const page = await open(false);
      const pages = [
        ["the sample workspace", web],
        ["sign in", new URL("/sign-in", web).href],
        ["create your workspace", new URL("/sign-in?mode=signup", web).href],
        ...(site ? SITE_PAGES.map((at) => [`the site's ${at}`, `${site}${at}`]) : []),
      ];
      for (const [screen, url] of pages) {
        const res = await page.goto(url, { waitUntil: "networkidle" });
        if (!res || res.status() >= 400) faults.push(`${name}: ${screen} answers ${res?.status()}`);
        await look(page, screen);
      }
    });
  } finally {
    await browser.close().catch(() => {});
  }
}

process.stdout.write(JSON.stringify({ ran, faults }));
