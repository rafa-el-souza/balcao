import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { Cost, RateContext, useTicking, useTurnLine } from "../trace/Rows";
import { cx } from "../ui/cx";
import { Icon } from "../ui/Icon";
import { LanguageSwitch } from "../ui/LanguageSwitch";
import parts from "../ui/parts.module.css";
import { createChallenge } from "./challenge";
import styles from "./Chat.module.css";
import { Composer } from "./Composer";
import { glassOf, GlassRows, useSummary } from "./GlassBox";
import { Thread } from "./Thread";
import { useConversation } from "./useConversation";

// How long after the page's first answer the glass box starts announcing
// its rows (below).
export const LIVE_AFTER_MS = 500;

// The layout with the glass box beside the counter, which Chat.module.css
// opens at the same width; below it the glass box is a drawer.
const WIDE = "(width >= 52rem)";

// The chat, `/chat` (design §6.7, §6.8; docs/prototype/chat*.html): the
// counter and, beside it, the instrument. The glass box shows the turn's rows
// as the server traces them (FR-12), each cost in dollars and in reais at the
// server's rate, and its head names the budget's mode (FR-14); at 390 px it
// folds into one line above the composer, which opens it as a drawer over the
// lower half. Cloudflare Turnstile's check stands in the composer's place
// until it passes (Composer.tsx): Cloudflare's box shows itself there only
// when the check wants the visitor to tick it; under the composer, the line
// that says who runs the check (FR-18, threat model SR-39). Hidden until
// their source exists: the pharmacist's presence (M2) and the "agendar"
// suggestion (FR-08, M2); and the mode and the reais while the server names
// none. While a turn waits the thread says "pensando…", and past twelve
// seconds that the answer is taking longer (NFR-03, Thread.tsx).
export function Chat() {
  const { t, i18n } = useTranslation();
  // The page's one widget, drawn when the first session asks for a token.
  const [challenge] = useState(() => createChallenge(() => i18n.language));
  const placeWidget = useCallback(
    (element: HTMLDivElement | null) => {
      challenge.attach(element);
    },
    [challenge],
  );
  const {
    state,
    check,
    checkRuns,
    early,
    offline,
    refused,
    send,
    sendCommand,
    sendOpener,
    retry,
    retryChallenge,
    changeLanguage,
  } = useConversation(challenge);
  const glass = glassOf(state);
  const summary = useSummary(glass);
  const line = useTurnLine();
  useTicking(glass.open.some((turn) => turn.running));
  const empty = glass.last === null && glass.leading.length === 0;
  const [drawer, setDrawer] = useState(false);
  // The check's panel, Cloudflare's box or the refusal with its retry, is
  // where the visitor must act, and the drawer would cover the composer's
  // place: the drawer closes when the check asks for a tick or fails, and
  // opens on neither (the review of pull request #79, C3). Adjusted as the
  // page draws, as React's guide does for state that follows a value.
  const needsVisitor = check === "asking" || check === "failed";
  const [neededVisitor, setNeededVisitor] = useState(needsVisitor);
  if (needsVisitor !== neededVisitor) {
    setNeededVisitor(needsVisitor);
    if (needsVisitor) setDrawer(false);
  }
  const opener = useRef<HTMLButtonElement>(null);
  const closer = useRef<HTMLButtonElement>(null);
  const rows = useRef<HTMLDivElement>(null);
  const foot = useRef<HTMLDivElement>(null);
  const instrument = useRef<HTMLElement>(null);
  // Read when the thread scrolls, so the reveal's identity never changes
  // with the drawer and a toggle scrolls nothing by itself.
  const drawerOpen = useRef(false);
  useEffect(() => {
    drawerOpen.current = drawer;
  }, [drawer]);
  // How much of the window's bottom stays over the thread, which the thread
  // keeps clear when it brings an entry into view: stacked, the counter's
  // foot, and the drawer while it is open (review findings V1 and R1 of pull
  // request #18). Beside the glass box neither covers the thread's column.
  const covered = useCallback(() => {
    const over = [foot.current, drawerOpen.current ? instrument.current : null]
      .filter((element) => element !== null)
      .map((element) => element.getBoundingClientRect().top);
    return over.length === 0
      ? 0
      : Math.max(0, window.innerHeight - Math.min(...over));
  }, []);

  useEffect(() => {
    document.title = t("chat.title");
  }, [t]);

  // The glass box's body is the live region of its rows, there before the
  // first of them, since a live region speaks only of what changes in it: the
  // conversation's first row is heard too. It starts announcing a while
  // after the page's first answer has drawn what the conversation already
  // had, once the browser has taken those rows in as they are, so a
  // returning visitor's history is not read out as the page opens (the
  // owner's round at the MVP close, row IR-W11; the finder's C1 on pull
  // request #38). React does not hold the attribute, so it stays.
  const answered = state.phase !== "loading";
  useEffect(() => {
    if (!answered) return;
    const timer = window.setTimeout(() => {
      rows.current?.setAttribute("aria-live", "polite");
    }, LIVE_AFTER_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [answered]);

  // A new row scrolls the glass box to itself.
  const count = glass.open.reduce(
    (sum, turn) => sum + turn.rows.length + turn.local.length,
    glass.earlier.length + glass.leading.length,
  );
  useEffect(() => {
    const last = rows.current?.querySelector("ol")?.lastElementChild;
    if (last && "scrollIntoView" in last) last.scrollIntoView({ block: "end" });
  }, [count]);

  const command = (name: "resetCommand" | "deleteCommand") => {
    sendCommand(t(`chat.glass.${name}`));
  };

  // The drawer opens over the lower half, so the conversation scrolls its
  // last entry into the upper one; closing it gives the focus back.
  const openDrawer = () => {
    if (needsVisitor) return;
    setDrawer(true);
    window.requestAnimationFrame(() => {
      closer.current?.focus();
      const last = [...document.querySelectorAll("[data-voice]")].at(-1);
      if (last && typeof window.scrollBy === "function") {
        const { bottom } = last.getBoundingClientRect();
        window.scrollBy({ top: bottom - window.innerHeight / 2 });
      }
    });
  };
  const closeDrawer = () => {
    setDrawer(false);
    opener.current?.focus();
  };
  // Wide, the glass box is the second column and there is no drawer, so a
  // drawer left open when the window widens (a tablet turned) is closed: the
  // reveal would otherwise keep the glass box's height clear beside the
  // thread (the MVP close's verifier, X3 on pull request #42).
  useEffect(() => {
    if (!drawer || typeof window.matchMedia !== "function") return;
    const wide = window.matchMedia(WIDE);
    const onChange = () => {
      if (wide.matches) setDrawer(false);
    };
    onChange();
    wide.addEventListener("change", onChange);
    return () => {
      wide.removeEventListener("change", onChange);
    };
  }, [drawer]);
  // The drawer the check closed held the focus: the opener takes it, as
  // when the visitor closes it (C3).
  useEffect(() => {
    const wide =
      typeof window.matchMedia === "function" &&
      window.matchMedia(WIDE).matches;
    if (
      needsVisitor &&
      !wide &&
      instrument.current?.contains(document.activeElement)
    )
      opener.current?.focus();
  }, [needsVisitor]);
  // Escape closes the open drawer.
  useEffect(() => {
    if (!drawer) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setDrawer(false);
      opener.current?.focus();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
    };
  }, [drawer]);

  return (
    <RateContext value={state.brl}>
      <main className={styles.chat} {...(drawer ? { "data-drawer": "" } : {})}>
        <section className={styles.counter} aria-labelledby="chat-title">
          <h1 className={parts.visuallyHidden} id="chat-title">
            {t("chat.heading")}
          </h1>
          <header className={styles.counterHead}>
            <a className={styles.back} href="/">
              <Icon name="back" /> {t("app.name")}
            </a>
            <LanguageSwitch
              className={styles.counterLangs}
              onSwitch={changeLanguage}
            />
          </header>

          <Thread
            state={state}
            offline={offline}
            refused={refused}
            covered={covered}
            onOpener={sendOpener}
            onRetry={retry}
            early={early}
          />

          <div className={styles.counterFoot} ref={foot}>
            <button
              ref={opener}
              type="button"
              className={styles.summary}
              aria-controls="glass"
              aria-expanded={drawer}
              onClick={() => {
                if (drawer) closeDrawer();
                else openDrawer();
              }}
            >
              <span className={styles.summaryLine}>
                {summary.turn !== null && (
                  <span className={styles.summaryTurn}>
                    {summary.turn}
                    {t("separator")}
                  </span>
                )}
                <span className={styles.summaryRest}>
                  <span>
                    {summary.events}
                    {summary.figure !== null && t("separator")}
                  </span>
                  {summary.figure !== null && (
                    <span className={styles.summaryFigure}>
                      {summary.figure}
                    </span>
                  )}
                </span>
              </span>
              <span className={styles.summaryOpen}>
                {/* What a press does, as the drawer stands (the owner's round
                    at the MVP close, row IR-S2). */}
                <span className={parts.visuallyHidden}>
                  {t(drawer ? "chat.glass.hide" : "chat.glass.open")}
                </span>
              </span>
            </button>
            <Composer
              onSend={(text) => {
                void send({ text }, text);
              }}
              check={check}
              panel={
                // Over the sheet and the suggestions while the check asks
                // for a tick or failed. Cloudflare's box is drawn in it from
                // the first ask and shows itself only for a tick; the words
                // are a status, heard when they change.
                <div className={styles.panel}>
                  <div className={styles.widget} ref={placeWidget} />
                  <div className={styles.checkSay} role="status">
                    {/* The sheet says it where the field will be; a screen
                        reader hears it here, once the check runs in the
                        browser: the server's HTML leaves it empty, so the
                        words come as a change (the reviews of pull request
                        #79, C7 and R1). */}
                    {check === "running" && checkRuns && (
                      <span className={parts.visuallyHidden}>
                        {t("chat.checking")}
                      </span>
                    )}
                    {check === "asking" && (
                      <span className={parts.visuallyHidden}>
                        {t("chat.checkTick")}
                      </span>
                    )}
                    {check === "failed" && (
                      <p>
                        {t(
                          state.challenged === "unsupported"
                            ? "chat.challengeUnsupported"
                            : "chat.challenge",
                        )}
                      </p>
                    )}
                  </div>
                  {/* The refusal's retry, never a running check's (the fix
                      review of pull request #79, R3). */}
                  {check === "failed" && state.challenged === "refused" && (
                    <button
                      type="button"
                      className={cx(styles.suggestion, styles.checkRetry)}
                      onClick={retryChallenge}
                    >
                      {t("chat.challengeRetry")}
                    </button>
                  )}
                </div>
              }
            >
              <p className={styles.antibot}>{t("chat.antibot")}</p>
            </Composer>
          </div>
        </section>

        <section
          ref={instrument}
          className={styles.glass}
          id="glass"
          aria-labelledby="glass-title"
        >
          <header className={styles.glassHead}>
            <h2 id="glass-title">{t("chat.glass.title")}</h2>
            <LanguageSwitch
              variant="instrument"
              className={styles.glassLangs}
              onSwitch={changeLanguage}
            />
            {state.mode && (
              <span className={styles.mode} data-mode={state.mode}>
                <span className={parts.visuallyHidden}>
                  {t("instrument.modeLabel")}{" "}
                </span>
                {t(`instrument.modes.${state.mode}`)}
              </span>
            )}
            <button
              ref={closer}
              type="button"
              className={styles.glassClose}
              onClick={closeDrawer}
            >
              {t("chat.glass.close")}
            </button>
          </header>
          <div className={styles.glassBody} ref={rows}>
            {empty ? (
              <p className={styles.glassEmpty}>{t("chat.glass.empty")}</p>
            ) : (
              <GlassRows glass={glass} />
            )}
          </div>
          {glass.last && (
            <dl className={styles.totals}>
              <div>
                <dt>{line.number(glass.last)}</dt>
                <dd>{line.time(glass.last)}</dd>
              </div>
              {glass.last.cost !== null && glass.last.cost > 0 && (
                <div>
                  <dt>{t("instrument.turnCost")}</dt>
                  <dd>
                    <Cost cost={glass.last.cost} />
                  </dd>
                </div>
              )}
            </dl>
          )}
          <div className={styles.glassActions}>
            <button
              type="button"
              className={styles.toolButton}
              onClick={(event) => {
                // A double click's second press sends nothing (review finding R6).
                if (event.detail <= 1) command("resetCommand");
              }}
            >
              <Icon name="reset" /> {t("chat.glass.reset")}
            </button>
            <button
              type="button"
              className={styles.toolButton}
              onClick={(event) => {
                if (event.detail <= 1) command("deleteCommand");
              }}
            >
              <Icon name="bin" /> {t("chat.glass.delete")}
            </button>
            {state.traceToken && (
              <a
                className={styles.toolButton}
                href={`/trace#${encodeURIComponent(state.traceToken)}`}
              >
                <Icon name="receipt" /> {t("chat.glass.openTrace")}
              </a>
            )}
          </div>
        </section>
      </main>
    </RateContext>
  );
}
