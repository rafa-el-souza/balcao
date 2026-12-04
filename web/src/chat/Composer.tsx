import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";

import { Cross, Icon } from "../ui/Icon";
import parts from "../ui/parts.module.css";
import styles from "./Chat.module.css";
import type { Check } from "./useConversation";

// FR-18: a message holds at most 1,000 characters, and the page says so.
export const MAX_TEXT = 1000;
const COUNT_FROM = 800;

const SUGGESTIONS = ["reserve", "pharmacist"] as const;

// The browsers without `field-sizing` (docs/prototype notes: "needs a plan
// B") grow the field by script, up to the six lines its CSS allows.
const sizesItself = () =>
  typeof CSS !== "undefined" && CSS.supports("field-sizing", "content");

// The anti-bot check stands in the composer's place (design FR-18, threat
// model SR-39; docs/prototype/chat-check*.html): while it runs, the sheet
// says so where the field will be, and the suggestions wait; while it asks
// for a tick or after it failed, the page's panel (Chat.tsx: Cloudflare's
// box, or the failure's words) covers the sheet and the suggestions, which
// keep their room underneath and take nothing. So the composer is as tall
// in every state of the check as with its field, and nothing around it moves
// when the field comes back. Under it, what the page puts there (children):
// the line that says who runs the check.
export function Composer({
  onSend,
  check = null,
  checkSay = "",
  panel,
  children,
}: {
  onSend: (text: string) => void;
  check?: Check;
  // What a screen reader hears of the check (Chat.tsx).
  checkSay?: string;
  panel?: ReactNode;
  children?: ReactNode;
}) {
  const { t, i18n } = useTranslation();
  const [text, setText] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);
  const countId = useId();
  const number = new Intl.NumberFormat(i18n.language);
  const count =
    text.length > COUNT_FROM
      ? t("chat.composer.count", {
          count: number.format(text.length),
          max: number.format(MAX_TEXT),
        })
      : null;
  const full = text.length >= MAX_TEXT;

  // The count is announced when it appears and at the limit, not at every key:
  // the live region changes only when the field crosses one of the two marks.
  const phase = full ? "full" : count !== null ? "counting" : "quiet";
  const [announcedPhase, setAnnouncedPhase] = useState(phase);
  const [announced, setAnnounced] = useState("");
  if (phase !== announcedPhase) {
    setAnnouncedPhase(phase);
    setAnnounced(count ?? "");
  }

  useLayoutEffect(() => {
    const element = field.current;
    if (!element || sizesItself()) return;
    element.style.height = "auto";
    element.style.height = `${String(element.scrollHeight)}px`;
    // A field a check took comes back at its words' height (C5).
  }, [text, check]);

  const submit = () => {
    const message = text.trim();
    if (message === "") return;
    onSend(message);
    setText("");
  };

  // An input method's Enter chooses a word, and sends nothing. The field
  // tracks its composition, since a browser may not say so on the key: in
  // Safari the Enter that ends one comes after compositionend, with
  // isComposing false and the key code 229 that marks a key the input method
  // took (the owner's round at the MVP close, rows 14-FN-ime and Q45).
  const composing = useRef(false);
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      event.key !== "Enter" ||
      event.shiftKey ||
      event.nativeEvent.isComposing ||
      composing.current ||
      // eslint-disable-next-line @typescript-eslint/no-deprecated -- Safari's only mark of an input method's key
      event.keyCode === 229
    )
      return;
    event.preventDefault();
    submit();
  };

  const covered = check === "asking" || check === "failed";

  // A check takes the field's place, even mid-conversation when the cookie
  // is gone: the field comes back with its words and, when the visitor was
  // in it and has not moved elsewhere, with the focus; a composition the
  // check cut off ends with it (the review of pull request #79, C5).
  const hadFocus = useRef(false);
  const placeRef = useRef<HTMLDivElement>(null);
  const placeField = useCallback((element: HTMLTextAreaElement | null) => {
    if (element === null && document.activeElement === field.current)
      hadFocus.current = true;
    field.current = element;
  }, []);
  const held = check !== null;
  useLayoutEffect(() => {
    if (held) {
      composing.current = false;
      return;
    }
    // The focus the check drew into its own panel (a tick in Cloudflare's
    // box) is not the visitor's move elsewhere (the fix review of pull
    // request #79, R4).
    const active = document.activeElement;
    if (
      hadFocus.current &&
      (active === null ||
        active === document.body ||
        placeRef.current?.contains(active))
    )
      field.current?.focus();
    hadFocus.current = false;
  }, [held]);

  return (
    <form
      className={styles.composer}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <div
        ref={placeRef}
        className={styles.place}
        data-place=""
        {...(check !== null ? { "data-check": check } : {})}
      >
        <div className={styles.composerRow} inert={covered}>
          {check !== null ? (
            <p className={styles.checkField}>
              <Cross className={styles.lamp} /> {t("chat.checking")}
            </p>
          ) : (
            <>
              <label className={parts.visuallyHidden} htmlFor="message">
                {t("chat.composer.label")}
              </label>
              <textarea
                ref={placeField}
                id="message"
                rows={1}
                maxLength={MAX_TEXT}
                autoComplete="off"
                placeholder={t("chat.composer.placeholder")}
                value={text}
                {...(count !== null ? { "aria-describedby": countId } : {})}
                onChange={(event) => {
                  setText(event.target.value);
                }}
                onKeyDown={onKeyDown}
                onCompositionStart={() => {
                  composing.current = true;
                }}
                onCompositionEnd={() => {
                  composing.current = false;
                }}
              />
              <div className={styles.composerSide}>
                {count !== null && (
                  <span
                    className={styles.count}
                    id={countId}
                    {...(full ? { "data-full": "" } : {})}
                  >
                    {count}
                  </span>
                )}
                <button type="submit" className={styles.send}>
                  {t("chat.composer.send")} <Icon name="send" />
                </button>
              </div>
            </>
          )}
        </div>
        <p className={styles.suggest} inert={covered}>
          <span className={styles.suggestLabel}>
            {t("chat.composer.suggestions")}
          </span>
          {SUGGESTIONS.map((name) => (
            <button
              key={name}
              type="button"
              className={styles.suggestion}
              disabled={check !== null}
              onClick={() => {
                setText(t(`chat.composer.${name}Text`));
                field.current?.focus();
              }}
            >
              {t(`chat.composer.${name}`)}
            </button>
          ))}
        </p>
        {panel}
      </div>
      <p className={parts.visuallyHidden} role="status">
        {announced}
      </p>
      <p className={parts.visuallyHidden} role="status" data-check-status="">
        {checkSay}
      </p>
      {children}
    </form>
  );
}
