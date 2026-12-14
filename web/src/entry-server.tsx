import { renderToString } from "react-dom/server";
import { I18nextProvider } from "react-i18next";

import { App } from "./App";
import { createI18n } from "./i18n";
import type { Locale } from "./locale";
import { DESCRIPTIONS, type Page, TITLES } from "./pages";
import { createQueryClient, Providers } from "./providers";

export { PUBLIC_ORIGIN } from "./identity";
export { LOCALES } from "./locale";
export { PAGES } from "./pages";

// Renders a page in a language at build time, so the shell the server sends
// carries the page's text before any script runs (design NFR-10). The
// browser then hydrates the same markup (main.tsx). The head's words come
// with it: the title, and the description and the image's text a link
// preview reads (design §6.7). Only the build calls it (web/vite.config.ts).
export function render(
  page: Page,
  locale: Locale,
): {
  html: string;
  title: string;
  description: string;
  siteName: string;
  imageAlt: string;
} {
  const i18n = createI18n(locale);
  const html = renderToString(
    <Providers client={createQueryClient()}>
      <I18nextProvider i18n={i18n}>
        <App page={page} />
      </I18nextProvider>
    </Providers>,
  );
  return {
    html,
    title: i18n.t(TITLES[page]),
    description: i18n.t(DESCRIPTIONS[page]),
    siteName: i18n.t("app.name"),
    imageAlt: i18n.t("app.previewAlt"),
  };
}
