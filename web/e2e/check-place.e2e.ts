import { createRequire } from "node:module";

import { type Page, expect, test } from "@playwright/test";
import type { AxeResults } from "axe-core";

import { SCRIPT_SRC } from "../src/chat/challenge.ts";
import { SESSION_MARK } from "../src/chat/sessionMark.ts";
import { type Served, serve } from "./server.ts";
import { standIn } from "./stand-ins.ts";

// FR-18, threat model SR-39: the anti-bot check stands in the composer's
// place until it passes (src/chat/Composer.tsx; docs/prototype/chat-check.html,
// chat-check-tick.html, chat-check-failed.html; the owner's choice of
// 2026-12-04). Over the build, in the three languages, at a phone's width, at
// 320 px and at a desktop's: while the check runs, while Cloudflare's box asks for a tick
// and after the check failed, the composer and the line under it stand
// exactly where they stand with the field, so nothing moves when the field
// comes back; and no state of the check has a WCAG 2.2 A or AA violation. A
// browser back within its cookie's life opens with the field and loads
// nothing from Cloudflare.

const AXE = createRequire(import.meta.url).resolve("axe-core/axe.min.js");
const WCAG = [
  "wcag2a",
  "wcag2aa",
  "wcag21a",
  "wcag21aa",
  "wcag22a",
  "wcag22aa",
];
const LOCALES = ["pt-BR", "en", "es"] as const;
// A phone's width, the narrowest WCAG's reflow asks for, and a desktop's.
const WIDTHS = [
  { name: "390 px", width: 390, height: 844 },
  { name: "320 px", width: 320, height: 844 },
  { name: "desktop", width: 1280, height: 900 },
] as const;

// Cloudflare's script, held: the test plays the widget's part through the
// options the page drew it with. Its box, when it asks for a tick, is
// Cloudflare's size (300 x 65 px).
const TURNSTILE = `window.turnstile = {
  render(container, options) { window.__widget = { container, options }; return "check"; },
  reset() {},
  remove() {},
};`;

interface Widget {
  container: HTMLElement;
  options: Record<string, ((value?: string) => void) | undefined>;
}

const widget = (page: Page, act: "ask" | "fail" | "unsupported" | "pass") =>
  page.evaluate((act) => {
    const { container, options } = (window as unknown as { __widget: Widget })
      .__widget;
    if (act === "ask") {
      const box = document.createElement("div");
      box.style.width = "300px";
      box.style.height = "65px";
      container.append(box);
      options["before-interactive-callback"]?.();
    } else if (act === "fail") options["error-callback"]?.("300030");
    else if (act === "unsupported") options["unsupported-callback"]?.();
    else options.callback?.("XXXX.DUMMY.TOKEN.XXXX");
  }, act);

// Where the composer and the line under it stand, to the tenth of a pixel.
const where = (page: Page) =>
  page.evaluate(() => {
    const box = (element: Element | null) => {
      const rect = element?.getBoundingClientRect();
      return rect
        ? [rect.top, rect.height].map((value) => Math.round(value * 10) / 10)
        : null;
    };
    const form = document.querySelector("form");
    return {
      composer: box(form),
      place: box(document.querySelector("[data-place]")),
      line: box(form?.lastElementChild ?? null),
    };
  });

async function violations(page: Page) {
  await page.addScriptTag({ path: AXE });
  const results = await page.evaluate(
    (tags) =>
      (
        window as unknown as {
          axe: { run: (...args: unknown[]) => Promise<AxeResults> };
        }
      ).axe.run(document, { runOnly: { type: "tag", values: tags } }),
    WCAG,
  );
  return results.violations.map(
    (violation) =>
      `${violation.id}: ${violation.nodes.map((node) => node.target.join(" ")).join(", ")}`,
  );
}

let served: Served;
test.beforeAll(async () => {
  served = await serve();
});
test.afterAll(async () => {
  await served.close();
});

async function open(page: Page, locale: string, refuse = false) {
  await page
    .context()
    .addCookies([{ name: "lang", value: locale, url: served.origin }]);
  await standIn(page);
  await page.route(SCRIPT_SRC, (route) =>
    route.fulfill({ contentType: "text/javascript", body: TURNSTILE }),
  );
  if (refuse)
    await page.route("**/api/session", (route) =>
      route.fulfill({
        status: 403,
        contentType: "application/json",
        body: JSON.stringify({ error: "challenge" }),
      }),
    );
  await page.goto(`${served.origin}/chat`);
  await page.locator('[data-check="running"]').waitFor();
  await page.waitForFunction(() => "__widget" in window);
  // Measured in the page's own faces: a fallback face wraps the suggestions
  // otherwise, check or no check.
  await page.evaluate(() => document.fonts.ready);
}

for (const locale of LOCALES)
  for (const size of WIDTHS) {
    test(`FR-18 SR-39 the check in ${locale} at ${size.name}: running and asking for a tick, the composer where the field's is`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: size.width, height: size.height });
      await open(page, locale);
      const running = await where(page);
      expect(await violations(page)).toEqual([]);

      await widget(page, "ask");
      await page.locator('[data-check="asking"]').waitFor();
      const asking = await where(page);
      expect(await violations(page)).toEqual([]);

      await widget(page, "pass");
      await page.locator("textarea").waitFor();
      const field = await where(page);

      expect(field.composer).not.toBeNull();
      expect(running).toEqual(field);
      expect(asking).toEqual(field);
    });

    for (const how of ["fail", "unsupported"] as const)
      test(`FR-18 SR-39 the check in ${locale} at ${size.name}: ${how === "fail" ? "failed" : "a browser it cannot run in"}, the composer where the field's is, the words inside the panel`, async ({
        page,
      }) => {
        await page.setViewportSize({ width: size.width, height: size.height });
        await open(page, locale, true);
        const running = await where(page);

        await widget(page, how);
        await page.locator('[data-check="failed"]').waitFor();
        const failed = await where(page);
        expect(await violations(page)).toEqual([]);
        expect(failed).toEqual(running);
        // The words, and the retry where one can pass, stay inside the panel:
        // each one's top and bottom, from the panel's top, within its height.
        const { height, parts } = await page.evaluate(() => {
          const panel = document.querySelector("[data-place] > :last-child");
          const outer = panel?.getBoundingClientRect();
          return {
            height: Math.round(outer?.height ?? 0),
            parts: [...(panel?.children ?? [])]
              .map((child) => child.getBoundingClientRect())
              .filter((rect) => rect.height > 0)
              .map((rect) => [
                Math.round(rect.top - (outer?.top ?? 0)),
                Math.round(rect.bottom - (outer?.top ?? 0)),
              ]),
          };
        });
        expect(parts).toHaveLength(how === "fail" ? 2 : 1);
        for (const [top, bottom] of parts) {
          expect(top).toBeGreaterThanOrEqual(0);
          expect(bottom).toBeLessThanOrEqual(height);
        }
      });
  }

test("FR-18 SR-39 a browser back within its cookie's life opens with the field and loads nothing from Cloudflare", async ({
  page,
}) => {
  await page.addInitScript((mark) => {
    localStorage.setItem(mark, String(Date.now()));
  }, SESSION_MARK);
  await standIn(page);
  const cloudflare: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).hostname === "challenges.cloudflare.com")
      cloudflare.push(request.url());
  });
  const sessions: unknown[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/session")
      sessions.push(request.postDataJSON());
  });

  await page.goto(`${served.origin}/chat`);
  await page.locator("text=KP3K3K").first().waitFor();

  expect(await page.locator("[data-check]").count()).toBe(0);
  expect(await page.locator("textarea").count()).toBe(1);
  expect(sessions).toEqual([{ language: "pt-BR" }]);
  expect(cloudflare).toEqual([]);
});

// The fix review of pull request #79, R5: at 390 px a check that starts
// under the open drawer is still heard, its status outside the panel the
// drawer hides.
test("FR-18 SR-39 at 390 px a check that starts under the open drawer is a status", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript((mark) => {
    localStorage.setItem(mark, String(Date.now()));
  }, SESSION_MARK);
  await standIn(page);
  await page.route(SCRIPT_SRC, (route) =>
    route.fulfill({ contentType: "text/javascript", body: TURNSTILE }),
  );
  await page.route("**/api/messages", (route) =>
    route.fulfill({
      status: 401,
      contentType: "application/json",
      body: JSON.stringify({ error: "session" }),
    }),
  );
  await page.goto(`${served.origin}/chat`);
  await page.locator("textarea").waitFor();
  await page.locator('button[aria-controls="glass"]').click();
  await page.getByRole("button", { name: "reiniciar" }).click();
  await page.locator('[data-check="running"]').waitFor();
  await page.waitForFunction(() => "__widget" in window);

  await expect(page.locator("main")).toHaveAttribute("data-drawer", "");
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: "verificando se você é uma pessoa…" }),
  ).toHaveCount(1);
});
