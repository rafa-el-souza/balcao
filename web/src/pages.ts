// The web app's pages and their routes (design §6.7). Each page is rendered
// at build time into its own shell, once per language, and Rails sends the
// shell of the route (config/routes.rb, app/controllers/spa_controller.rb;
// spec/requests/spa_spec.rb holds the two lists together). A route's
// `:param` is one path segment the page reads itself; the trace page reads
// its token after the "#" instead, which no browser sends (review finding V3
// of pull request #17). The status page joins here with its pull request.
export const PAGES = {
  landing: "/",
  chat: "/chat",
  trace: "/trace",
  privacy: "/privacy",
} as const;

export type Page = keyof typeof PAGES;

export function isPage(value: unknown): value is Page {
  return typeof value === "string" && Object.hasOwn(PAGES, value);
}

const matches = (route: string, path: string) =>
  new RegExp(
    `^${route.replace(/:\w+/g, "[^/]+").replace(/[.]/g, "\\.")}$`,
  ).test(path);

// The page of a path, as the server routes it; the dev server sends the one
// shell for every path, so the browser decides there.
export function pageOf(pathname: string): Page {
  const path = pathname.replace(/\/+$/, "") || "/";
  const found = Object.entries(PAGES).find(([, route]) => matches(route, path));
  return found && isPage(found[0]) ? found[0] : "landing";
}

export const TITLES = {
  landing: "landing.title",
  chat: "chat.title",
  trace: "trace.title",
  privacy: "privacy.title",
} as const satisfies Record<Page, string>;

// A page's description, for search engines and for the card a chat app draws
// from a shared link (design §6.7, the link preview).
export const DESCRIPTIONS = {
  landing: "landing.description",
  chat: "chat.description",
  trace: "trace.description",
  privacy: "privacy.description",
} as const satisfies Record<Page, string>;
