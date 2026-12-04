import { writeFile } from "node:fs/promises";
import { defineConfig } from "astro/config";
import tailwindcss from "@tailwindcss/vite";

const SITE = "https://heypapa.pro";

// Writes sitemap.xml from the pages the build made, so a new page is listed without a code change.
const sitemap = {
  name: "papa-sitemap",
  hooks: {
    "astro:build:done": async ({ dir, pages }) => {
      const paths = pages
        .map(({ pathname }) => `/${pathname}`.replace(/\/+$/, "") || "/")
        .filter((path) => path !== "/404")
        .sort((a, b) => (a === "/" ? -1 : b === "/" ? 1 : a.localeCompare(b)));
      const urls = paths.map((path) => `  <url><loc>${SITE}${path === "/" ? "/" : path}</loc></url>`).join("\n");
      const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
      await writeFile(new URL("sitemap.xml", dir), xml);
    },
  },
};

export default defineConfig({
  output: "static",
  integrations: [sitemap],
  vite: {
    plugins: [tailwindcss()],
  },
});
