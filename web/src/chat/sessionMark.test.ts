import { afterEach, describe, expect, it, vi } from "vitest";

import {
  forgetSession,
  hasRecentSession,
  markSession,
  SESSION_LIFE_MS,
  SESSION_MARK,
} from "./sessionMark";

// Design FR-18, threat model SR-39: a browser that opened a session within
// the cookie's life asks for its session without the anti-bot check first,
// since its cookie most likely comes back with it. The browser keeps a time
// and nothing else.

const NOW = Date.parse("2026-12-04T12:00:00Z");

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("SR-39 FR-18 the browser's mark of a recent session", () => {
  it("is absent on a first visit", () => {
    expect(hasRecentSession(NOW)).toBe(false);
  });

  it("holds the time a session opened, and nothing else", () => {
    markSession(NOW);

    expect(hasRecentSession(NOW)).toBe(true);
    expect(localStorage.getItem(SESSION_MARK)).toBe(String(NOW));
    expect(localStorage).toHaveLength(1);
  });

  it("lapses with the cookie's seven days unseen", () => {
    expect(SESSION_LIFE_MS).toBe(7 * 24 * 60 * 60 * 1000);
    markSession(NOW);

    expect(hasRecentSession(NOW + SESSION_LIFE_MS - 1)).toBe(true);
    expect(hasRecentSession(NOW + SESSION_LIFE_MS)).toBe(false);
  });

  it("counts for nothing when it is not a time this page wrote, or a time ahead of the clock", () => {
    for (const value of ["", "yes", "1e400", "-5", "12.5", String(NOW + 1)]) {
      localStorage.setItem(SESSION_MARK, value);
      expect(hasRecentSession(NOW)).toBe(false);
    }
  });

  it("is gone once forgotten", () => {
    markSession(NOW);
    forgetSession();

    expect(hasRecentSession(NOW)).toBe(false);
    expect(localStorage.getItem(SESSION_MARK)).toBeNull();
  });

  // Some browsers refuse storage (blocked site data, a full quota): the page
  // then runs the check, as on a first visit, and nothing throws.
  it("reads as absent, and throws nothing, where the browser refuses storage", () => {
    const refuse = () => {
      throw new DOMException("refused", "SecurityError");
    };
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(refuse);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(refuse);
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(refuse);

    expect(() => {
      markSession(NOW);
    }).not.toThrow();
    expect(hasRecentSession(NOW)).toBe(false);
    expect(() => {
      forgetSession();
    }).not.toThrow();
  });
});
