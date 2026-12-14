// @vitest-environment node
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { build } from "vite";
import { beforeAll, describe, expect, it } from "vitest";

import { PUBLIC_HOST, PUBLIC_ORIGIN } from "../src/identity";

// Design §6.7, the link preview: a chat app, a social network or a search
// engine that reads a page's address draws its card from the page's head, the
// title, the description and an image, without running a script. The build
// writes them into each page's shell, in the shell's language, from the
// locale files; the image is one PNG per language, drawn in
// docs/prototype/preview.html and its siblings, under a hashed name.
const web = new URL("..", import.meta.url).pathname;
const LOCALES = ["pt-BR", "en", "es"] as const;
const PAGES = {
  landing: "/",
  chat: "/chat",
  trace: "/trace",
  privacy: "/privacy",
} as const;
type Page = keyof typeof PAGES;

interface Text {
  app: { name: string; previewAlt: string };
  landing: { title: string; description: string };
  chat: { title: string; description: string };
  trace: { title: string; description: string };
  privacy: { title: string; description: string };
}
const textOf = (locale: string) =>
  JSON.parse(
    readFileSync(
      new URL(`../src/locales/${locale}.json`, import.meta.url),
      "utf8",
    ),
  ) as Text;

const imageOf = (locale: string) =>
  readFileSync(new URL(`../src/preview/${locale}.png`, import.meta.url));

const unescape = (text: string) =>
  text
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

// Every <meta> of a shell's head, by its name or property; a name given twice
// is kept twice, so a test sees a duplicate.
const metaOf = (html: string) => {
  const head = /<head>([\s\S]*?)<\/head>/.exec(html)?.[1] ?? "";
  const tags = new Map<string, string[]>();
  for (const [, key, content] of head.matchAll(
    /<meta (?:name|property)="([^"]+)" content="([^"]*)" \/>/g,
  ))
    if (key !== undefined && content !== undefined)
      tags.set(key, [...(tags.get(key) ?? []), unescape(content)]);
  return tags;
};

// A PNG's size is in its header chunk, right after the signature.
const sizeOf = (png: Buffer) => ({
  signature: png.subarray(0, 8).toString("hex"),
  width: png.readUInt32BE(16),
  height: png.readUInt32BE(20),
});

describe("Design §6.7 the link preview, in each page's shell and language", () => {
  const shells = new Map<string, string>();
  const assets = new Map<string, Uint8Array>();

  beforeAll(async () => {
    const result = await build({
      root: web,
      logLevel: "silent",
      build: { write: false },
    });
    const [bundle] = Array.isArray(result) ? result : [result];
    if (!("output" in bundle)) throw new Error("vite build returned a watcher");
    for (const file of bundle.output) {
      if (file.type !== "asset") continue;
      if (file.fileName.startsWith("shells/"))
        shells.set(
          file.fileName,
          typeof file.source === "string"
            ? file.source
            : Buffer.from(file.source).toString("utf8"),
        );
      else if (typeof file.source !== "string")
        assets.set(file.fileName, file.source);
    }
  }, 120_000);

  const cases = LOCALES.flatMap((locale) =>
    (Object.keys(PAGES) as Page[]).map((page) => [page, locale] as const),
  );

  it.each(cases)(
    "gives %s in %s its title and description, as the page and as a card",
    (page, locale) => {
      const meta = metaOf(shells.get(`shells/${page}.${locale}.html`) ?? "");
      const text = textOf(locale);

      expect(meta.get("description")).toEqual([text[page].description]);
      expect(meta.get("og:title")).toEqual([text[page].title]);
      expect(meta.get("og:description")).toEqual([text[page].description]);
      expect(meta.get("og:site_name")).toEqual([text.app.name]);
      expect(meta.get("og:type")).toEqual(["website"]);
    },
  );

  // Facebook and LinkedIn read og:url as the page's canonical address and
  // key the card on it, so a route there would drop the shared address's
  // query: a ?say= opener, a referrer's utm_source, a ?v= that asks for a
  // fresh card (review finding C1 of pull request #90). Without it, each
  // app keys the card on the address it was given.
  it.each(cases)(
    "names no canonical address for %s in %s, so the shared one stands",
    (page, locale) => {
      const html = shells.get(`shells/${page}.${locale}.html`) ?? "";

      expect(metaOf(html).has("og:url")).toBe(false);
      expect(html).not.toMatch(/rel="canonical"/);
    },
  );

  it.each(cases)(
    "names the image of %s's language in %s by its full address, with its size and its text",
    (page, locale) => {
      const meta = metaOf(shells.get(`shells/${page}.${locale}.html`) ?? "");
      const png = imageOf(locale);
      const hash = createHash("sha256").update(png).digest("hex").slice(0, 8);
      const file = `assets/preview-${locale}-${hash}.png`;

      expect(meta.get("og:image")).toEqual([`${PUBLIC_ORIGIN}/${file}`]);
      expect(Buffer.from(assets.get(file) ?? []).equals(png)).toBe(true);
      expect(meta.get("og:image:type")).toEqual(["image/png"]);
      expect(meta.get("og:image:width")).toEqual(["1200"]);
      expect(meta.get("og:image:height")).toEqual(["630"]);
      expect(meta.get("og:image:alt")).toEqual([textOf(locale).app.previewAlt]);
      expect(meta.get("twitter:card")).toEqual(["summary_large_image"]);
    },
  );

  // 1200 x 630 is the large card's frame; a fetcher that gives up on a large
  // file draws no image at all, so each one stays small.
  it.each(LOCALES)(
    "draws the %s image at 1200 x 630, under 150 KB",
    (locale) => {
      const png = imageOf(locale);

      expect(sizeOf(png)).toEqual({
        signature: "89504e470d0a1a0a",
        width: 1200,
        height: 630,
      });
      // Decimal kilobytes, as NFR-10's budget reads them.
      expect(png.length).toBeLessThan(150_000);
    },
  );
});

// The shells are built before any host is known, so the card's addresses
// carry the public name, the one Kamal's proxy serves.
describe("Design §6.7 the link preview's addresses", () => {
  it("are on the name the proxy serves in production", () => {
    const deploy = readFileSync(
      new URL("../../config/deploy.yml", import.meta.url),
      "utf8",
    );

    expect(PUBLIC_ORIGIN).toBe(`https://${PUBLIC_HOST}`);
    expect(deploy).toMatch(
      new RegExp(
        `^proxy:\\n(?:  .*\\n)*?  host: ${PUBLIC_HOST.replace(/\./g, "\\.")}$`,
        "m",
      ),
    );
  });
});
