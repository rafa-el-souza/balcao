import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";

import { CableContext } from "../cable";
import { isLocale, DEFAULT_LOCALE, type Locale } from "../locale";
import openers from "../openers.json";
import {
  createApi,
  type Content,
  type Deleted,
  isServerMessage,
  type Outcome,
  serverNow,
  type Session,
  type Snapshot,
  type Span,
} from "./api";
import type { Challenge } from "./challenge";
import { awaiting, initialState, reduce } from "./conversation";
import { forgetSession, hasRecentSession, markSession } from "./sessionMark";

// FR-18: the replies and the trace's spans arrive over Action Cable, on the
// conversation's stream; while the socket is unavailable the page asks
// GET /api/conversations/current every 3 s instead, as long as a turn waits.
// Three seconds keep a waiting page at 20 of the 60 requests a minute FR-14
// allows a visitor. The endpoint is a TanStack Query query (design §6.9). The
// cable's spans and replies go into the conversation's reducer as they come:
// a reply is drawn in the server's order by the time and id it carries, after
// the visitor's message, which the 202 brought as the server stored it, so a
// reply costs no request. The query fetches when the page loads, when the
// stream (re)connects, while a turn waits as below, and when the stream
// brings what the page cannot place: a reset's reply, the reply to another
// tab's message, a message of no known shape (design §10, note of 2026-11-13
// on the chat's stream).
export const POLL_MS = 3000;
// A poll that fails, the edge's refusal included (which the edge counts too),
// doubles the wait, up to half a minute; one that answers brings it back to
// 3 s (review finding C5 of pull request #14).
export const POLL_MAX_MS = 30_000;
// While the cable is live and a turn waits, the page still asks this often: a
// reply whose broadcast failed is stored for the page to fetch
// (app/models/turn_processor.rb).
export const POLL_LIVE_MS = 15_000;
// How long after a glass box command's answer the same button stays quiet.
export const COMMAND_GAP_MS = 1000;
// How long after the server refused a subscription (a limit's minute) the
// page asks for it again (review finding C5 of pull request #17).
export const RESUBSCRIBE_MS = 30_000;

export const CURRENT = ["conversations", "current"] as const;

type OpenerKey = keyof typeof openers;

// What the composer's place shows of the anti-bot check
// (docs/prototype/chat-check*.html): it runs, where the field will be; it
// asks for a tick, Cloudflare's box over the field and the suggestions; it
// failed, with its words and, unless the browser cannot run it, a retry;
// or nothing, and the field is there.
export type Check = "running" | "asking" | "failed" | null;
const LANG = { pt: "pt-BR", en: "en", es: "es" } as const;

export function isOpener(key: string | null): key is OpenerKey {
  return key !== null && Object.hasOwn(openers, key);
}

export function openerLang(key: OpenerKey): string {
  return LANG[openers[key].lang as keyof typeof LANG];
}

// What the conversation's stream carries (app/models/trace_recorder.rb,
// app/models/turn_processor.rb).
type StreamEvent =
  | { type: "span"; span: Span }
  | { type: "message"; message: unknown }
  | { type: "deleted"; text: string };

function isStreamEvent(data: unknown): data is StreamEvent {
  if (typeof data !== "object" || data === null) return false;
  const { type } = data as { type?: unknown };
  if (type === "span") {
    const { span } = data as { span?: unknown };
    return typeof span === "object" && span !== null;
  }
  if (type === "deleted")
    return typeof (data as { text?: unknown }).text === "string";
  return type === "message";
}

// Takes ?say= off the address before anything else, so a reload or the back
// button never sends the opener twice (FR-21); only an allow-listed key is
// kept, anything else is dropped and nothing is sent (SR-34).
function takeSay(): OpenerKey | null {
  const url = new URL(window.location.href);
  if (!url.searchParams.has("say")) return null;
  const key = url.searchParams.get("say");
  url.searchParams.delete("say");
  window.history.replaceState(window.history.state, "", url);
  return isOpener(key) ? key : null;
}

export function useConversation(challenge: Challenge) {
  const { i18n } = useTranslation();
  const cable = useContext(CableContext);
  const queryClient = useQueryClient();
  const [state, dispatch] = useReducer(reduce, initialState);
  // A browser back within its cookie's life asks for its session without the
  // check first (sessionMark.ts); any other page's first session waits for
  // the check, which the composer's place shows from the start. The server's
  // HTML is drawn knowing no mark (entry-server.tsx): the browser reads its
  // own as the page hydrates, before it paints and before the first session
  // is asked for (open, below).
  const resumeFirst = useRef(false);
  // A session that needs the check is on its way: the field waits for it.
  // The server's HTML is drawn so, as most visits begin, and a browser back
  // gets its field as the page hydrates (the review of pull request #79, V2:
  // drawn with the field, a first visit painted a field that turned into the
  // check, losing a tap or words typed before).
  const [checking, setChecking] = useState(true);
  // The page greets before its conversation answers: a first visit's, and
  // one whose resume was refused, has none to show (the review of pull
  // request #79, C1: tied to the check, the greeting went between the
  // session and the conversation's answer).
  const [fresh, setFresh] = useState(false);
  // The opener the address brought (?say=), until a session opens for it.
  const say = useRef<OpenerKey | null>(null);
  // The opener the address brought (?say=), taken off it once, as the page
  // hydrates: a page that came with one greets with no openers of its own,
  // since the visitor chose one already (the review of pull request #79, V1).
  const tookSay = useRef(false);
  useLayoutEffect(() => {
    if (!tookSay.current) {
      tookSay.current = true;
      say.current = takeSay();
    }
    const returning = hasRecentSession();
    resumeFirst.current = returning;
    // A value the server's HTML cannot know, read once as the page hydrates
    // (react.dev, "Displaying different content on the server and the
    // client"), before the browser paints what hydrated.
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the browser's own mark, which the server's HTML cannot know
    if (returning) setChecking(false);
    else setFresh(say.current === null);
  }, []);
  const phase = useSyncExternalStore(
    challenge.subscribe,
    () => challenge.phase,
    () => "idle",
  );
  // The first session answered: the conversation may be asked for.
  const [opened, setOpened] = useState(false);
  // The cable's subscription to the conversation's stream is confirmed.
  const [live, setLive] = useState(false);
  const [pollDelay, setPollDelay] = useState(POLL_MS);
  // Polls failed in a row: from the second, the page says the connection is
  // lost (review finding V1 of pull request #14). A poll the edge refused is
  // the limit, said with its own text (review finding R5).
  const [pollFailures, setPollFailures] = useState(0);
  const [pollRefused, setPollRefused] = useState<string | null>(null);

  // The page's language at the moment of each request: the switch changes it
  // before it tells the conversation.
  const language = useCallback(
    (): Locale => (isLocale(i18n.language) ? i18n.language : DEFAULT_LOCALE),
    [i18n],
  );
  const api = useMemo(() => createApi(language), [language]);

  // One session request at a time, and messages only after the one in
  // flight: two requests without a cookie would mint two visitors, and the
  // last cookie to arrive would leave the page's message under the other
  // (review finding C4 of pull request #14). A session that may mint a
  // visitor (the page's first, and one asked for because the cookie is gone)
  // waits for a token of Turnstile's widget, or for the check to give none;
  // one that only names the page's language brings none (threat model SR-39).
  //
  // Asked for while another that may mint is on its way, it is that one: the
  // polls and a message that find the cookie gone wait on one challenge
  // (review finding C4 of pull request #53). Once the server refused the
  // check, no token means no request, since the server would refuse it again
  // and the edge would count it against the address's twenty an hour (SR-01;
  // C2 and the Rails finder's C1 of #53); the refusal shows its hint, from
  // any session (C3), until a session opens.
  const sessions = useRef<Promise<unknown>>(Promise.resolve());
  const minting = useRef<Promise<Outcome<Session>> | null>(null);
  const refusedCheck = useRef(false);
  // The resume was refused: the page has no cookie, and a session that names
  // the language alone would go out with neither token nor cookie, which the
  // server refuses and the edge counts (SR-01); the check's session names it
  // instead (the review of pull request #79, C4).
  const cookieGone = useRef(false);
  //
  // A browser back within its cookie's life first resumes: a session without
  // a token whose refusal only means the cookie did not come back, so the
  // page runs the check next and says nothing of it. A session that opens
  // marks the browser; one the server answers needs the check forgets the
  // mark (sessionMark.ts).
  const session = useCallback(
    (
      locale: Locale,
      mint = false,
      resume = false,
    ): Promise<Outcome<Session>> => {
      if (mint && minting.current) return minting.current;
      const next = sessions.current.then(
        async (): Promise<Outcome<Session>> => {
          // A switch of language queued before the refusal came asks
          // nothing either (the fix review of #53, R3).
          if (!mint && (refusedCheck.current || cookieGone.current))
            return { kind: "challenge" };
          const token = mint ? await challenge.token() : null;
          if (mint && token === null && refusedCheck.current) {
            dispatch({
              type: "challenged",
              unsupported: challenge.unsupported,
            });
            return { kind: "challenge" };
          }
          const opened = await api.session(locale, token);
          if (opened.kind === "ok") {
            refusedCheck.current = false;
            cookieGone.current = false;
            markSession();
            dispatch({
              type: "session",
              conversationId: opened.value.conversation_id,
              mode: opened.value.mode,
              brl: opened.value.brl,
            });
          } else if (opened.kind === "challenge") {
            forgetSession();
            if (resume) {
              cookieGone.current = true;
              setFresh(say.current === null);
            } else {
              refusedCheck.current = true;
              dispatch({
                type: "challenged",
                unsupported: challenge.unsupported,
              });
            }
          }
          return opened;
        },
      );
      sessions.current = next.catch(() => undefined);
      if (mint) {
        minting.current = next;
        setChecking(true);
        const settled = () => {
          if (minting.current !== next) return;
          minting.current = null;
          setChecking(false);
        };
        next.then(settled, settled);
      }
      return next;
    },
    [api, challenge],
  );

  // Each answer of the conversation's query: the first is the page's load,
  // the others are polls.
  const loaded = useRef(false);
  const answered = useCallback(
    (answer: Outcome<Snapshot | Deleted>) => {
      // The server answered with the cookie: whatever refused the check before,
      // a session stands now (the fix review of pull request #53, R1).
      if (answer.kind === "ok") {
        refusedCheck.current = false;
        cookieGone.current = false;
        dispatch({ type: "snapshot", answer: answer.value });
      }
      if (!loaded.current) {
        loaded.current = true;
        // The edge's refusal is its limit, with its text (review finding R5).
        if (answer.kind === "limit")
          dispatch({ type: "limited", clientId: null, text: answer.text });
        else if (answer.kind !== "ok") dispatch({ type: "loadFailed" });
        dispatch({ type: "loaded" });
        return;
      }
      setPollDelay((delay) =>
        answer.kind === "ok" ? POLL_MS : Math.min(delay * 2, POLL_MAX_MS),
      );
      // An answer that finds nothing, or that the server refuses, is no answer
      // either (review finding C11).
      setPollFailures((failures) =>
        answer.kind === "failed" ||
        answer.kind === "missing" ||
        answer.kind === "refused"
          ? failures + 1
          : 0,
      );
      setPollRefused(answer.kind === "limit" ? answer.text : null);
      // The cookie is gone: a new session, and the polls go on; while the
      // server stands by its refusal of the check, the visitor's own try
      // asks (C2 of #53).
      if (answer.kind === "session" && !refusedCheck.current)
        void session(language(), true);
    },
    [language, session],
  );
  const onAnswer = useRef(answered);
  useEffect(() => {
    onAnswer.current = answered;
  }, [answered]);

  const waiting = awaiting(state);
  useQuery({
    queryKey: CURRENT,
    // A fetch the query gave up for a newer one (a reply on the cable while a
    // poll was on its way) says nothing: the newer one answers.
    queryFn: async ({ signal }) => {
      const answer = await api.current(signal);
      if (!signal.aborted) onAnswer.current(answer);
      return answer;
    },
    enabled: opened,
    refetchInterval: waiting
      ? live
        ? Math.max(POLL_LIVE_MS, pollDelay)
        : pollDelay
      : false,
    refetchIntervalInBackground: true,
    refetchOnWindowFocus: false,
    // The answer is never an error: a failure is an outcome the page says.
    retry: false,
    // A browser that knows it is offline still asks, so the page can say the
    // connection is lost.
    networkMode: "always",
  });

  // The conversation's stream, once the page knows its conversation, and the
  // next one's after a reset or the 24 hours of FR-04 (review finding V3 of
  // pull request #11). Every (re)connection fetches the conversation once,
  // for what the stream carried while it was down.
  const conversationId = state.conversationId;
  const following = useRef(conversationId);
  useEffect(() => {
    following.current = conversationId;
  }, [conversationId]);
  // A reply the stream brought that the page could not place: the
  // conversation's answer brings it, with what it answers.
  const unplaced = state.unplaced;
  useEffect(() => {
    if (unplaced > 0) void queryClient.invalidateQueries({ queryKey: CURRENT });
  }, [unplaced, queryClient]);

  // A refused subscription is asked for again a while later.
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (conversationId === null) return;
    let again: number | undefined;
    const refetch = () => {
      void queryClient.invalidateQueries({ queryKey: CURRENT });
    };
    const stop = cable.subscribe(
      { channel: "ConversationChannel", conversation_id: conversationId },
      {
        connected: () => {
          setLive(true);
          refetch();
        },
        disconnected: () => {
          setLive(false);
        },
        rejected: () => {
          setLive(false);
          again = window.setTimeout(() => {
            setAttempt((count) => count + 1);
          }, RESUBSCRIBE_MS);
        },
        received: (data) => {
          if (!isStreamEvent(data)) return;
          if (data.type === "span") dispatch({ type: "span", span: data.span });
          else if (data.type === "deleted") {
            // A fetch on its way may answer with what was there before.
            void queryClient.cancelQueries({ queryKey: CURRENT });
            dispatch({
              type: "snapshot",
              answer: { deleted: true, text: data.text },
            });
          } else if (isServerMessage(data.message)) {
            // The server answered: what earlier polls met is over, as the
            // answer of the fetch each reply made used to say (review
            // finding C1 of pull request #24). A fetch that follows says
            // its own.
            setPollDelay(POLL_MS);
            setPollFailures(0);
            setPollRefused(null);
            dispatch({ type: "message", message: data.message });
          } else refetch();
        },
      },
    );
    return () => {
      window.clearTimeout(again);
      stop();
      setLive(false);
    };
  }, [cable, conversationId, queryClient, attempt]);

  const deliver = useCallback(
    async (clientId: string, content: Content) => {
      await sessions.current;
      let outcome = await api.send(clientId, content);
      if (outcome.kind === "session") {
        const renewed = await session(language(), true);
        // A refused session is the edge's limit, said with its own text
        // (review finding C6 of pull request #14).
        outcome =
          renewed.kind === "ok"
            ? await api.send(clientId, content)
            : renewed.kind === "limit"
              ? renewed
              : outcome;
      }
      const at = new Date(serverNow()).toISOString();
      if (outcome.kind === "ok") {
        refusedCheck.current = false;
        cookieGone.current = false;
        // A page whose first session failed, or met the edge's limit, has not
        // asked for its conversation: the message's session lets it, and the
        // conversation's answer sets the conversation the page follows (the
        // owner's round at the MVP close, row IR-U1).
        setOpened(true);
        const { message } = outcome.value;
        dispatch({
          type: "accepted",
          clientId,
          conversationId: outcome.value.conversation_id,
          turnId: outcome.value.turn_id,
          at,
          ...(isServerMessage(message) ? { message } : {}),
        });
        // Accepted into a conversation the page does not follow (FR-04's 24
        // hours, a reset): the conversation's answer moves the page and its
        // stream there (review finding C1 of pull request #17).
        if (
          following.current !== null &&
          outcome.value.conversation_id !== following.current
        )
          void queryClient.invalidateQueries({ queryKey: CURRENT });
      } else if (outcome.kind === "limit")
        dispatch({ type: "limited", clientId, text: outcome.text, at });
      // Refused, or answered as missing, the same request would be again: no
      // retry is offered (rows 14-V2V3 and IR-V2).
      else if (outcome.kind === "refused" || outcome.kind === "missing")
        dispatch({ type: "refused", clientId });
      else dispatch({ type: "failed", clientId });
    },
    [api, language, session, queryClient],
  );

  const send = useCallback(
    (content: Content, text: string, lang?: string) => {
      // The visitor's own words come first: an opener the page could not
      // send before them is dropped, never sent after them (the review of
      // pull request #53).
      say.current = null;
      const clientId = crypto.randomUUID();
      dispatch({
        type: "sending",
        clientId,
        content,
        text,
        ...(lang ? { lang } : {}),
      });
      return deliver(clientId, content);
    },
    [deliver],
  );

  // The glass box's commands, once per press: a second press while the first
  // is on its way, or within a second of its answer, sends nothing, or a
  // double click would reset or delete twice (review findings C8 and R6 of
  // pull request #14).
  const commands = useRef(new Set<string>());
  const sendCommand = useCallback(
    (text: string) => {
      if (commands.current.has(text)) return;
      commands.current.add(text);
      void send({ text }, text).finally(() => {
        window.setTimeout(() => {
          commands.current.delete(text);
        }, COMMAND_GAP_MS);
      });
    },
    [send],
  );

  const sendOpener = useCallback(
    (key: OpenerKey) => {
      void send({ say: key }, openers[key].text, openerLang(key));
    },
    [send],
  );

  const retry = useCallback(
    (clientId: string, content: Content) => {
      dispatch({ type: "retrying", clientId });
      void deliver(clientId, content);
    },
    [deliver],
  );

  // The language of a conversation not yet answered follows the page's
  // (FR-02). A page whose check the server refused has no session to tell,
  // and the request would only count against the address (SR-01).
  const changeLanguage = useCallback(
    (locale: Locale) => {
      if (!refusedCheck.current) void session(locale);
    },
    [session],
  );

  // The page's first session, and the one the visitor asks for again after
  // the server refused the check (SR-39). The opener the address brought is
  // sent once a session opens (say, above).
  const open = useCallback(async () => {
    let opened: Outcome<Session> | null = null;
    if (resumeFirst.current) {
      resumeFirst.current = false;
      opened = await session(language(), false, true);
    }
    if (opened === null || opened.kind === "challenge")
      opened = await session(language(), true);
    // A load that ends here has said so: the conversation's answers that a
    // message opens later are polls (row IR-U1).
    if (opened.kind === "limit") {
      loaded.current = true;
      dispatch({ type: "limited", clientId: null, text: opened.text });
      dispatch({ type: "loaded" });
      return;
    }
    // The check gave no token, or one Cloudflare did not vouch for: the page
    // offers to try again (session above), and a message sent meanwhile asks
    // too.
    if (opened.kind === "challenge") return;
    if (opened.kind !== "ok") {
      loaded.current = true;
      dispatch({ type: "loadFailed" });
      return;
    }
    const opener = say.current;
    say.current = null;
    if (opener) sendOpener(opener);
    setOpened(true);
  }, [language, sendOpener, session]);

  // Once per page load, even when React mounts twice in development.
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void open();
  }, [open]);

  // The visitor tries the check again: the page's first session, when none
  // has opened yet, else a new one for the page that lost its cookie, whose
  // conversation is asked for again once it opens.
  const retryChallenge = useCallback(() => {
    dispatch({ type: "rechallenge" });
    if (!opened) {
      void open();
      return;
    }
    void session(language(), true).then((renewed) => {
      if (renewed.kind === "ok")
        void queryClient.invalidateQueries({ queryKey: CURRENT });
    });
  }, [opened, open, session, language, queryClient]);

  const refused = waiting ? pollRefused : null;
  const offline = waiting && refused === null && pollFailures >= 2;
  // A tick keeps the check's panel, Cloudflare's box with its answer, until
  // the session answers: drawn as running again, the box sat over the sheet's
  // words (found verifying the fix review of #79, X1). Adjusted as the page
  // draws, as React's guide does for state that follows a value.
  const [ticked, setTicked] = useState(false);
  if (phase === "asking" && !ticked) setTicked(true);
  if (ticked && phase !== "asking" && !checking) setTicked(false);
  // A check that runs or asks for a tick comes before a refusal it may end:
  // a send after a refusal asks for a new session, and its check is shown
  // (the review of pull request #79, C2).
  const check: Check =
    phase === "asking" || (ticked && checking && phase !== "running")
      ? "asking"
      : checking || phase === "running"
        ? "running"
        : state.challenged !== null
          ? "failed"
          : null;

  return {
    state,
    check,
    // Cloudflare's check itself, in the browser: the server's HTML draws the
    // field waiting with none running (the fix review of #79, R1).
    checkRuns: phase === "running",
    // Greet before the conversation answers (Thread.tsx).
    early: fresh && state.phase === "loading",
    offline,
    refused,
    send,
    sendCommand,
    sendOpener,
    retry,
    retryChallenge,
    changeLanguage,
  };
}
