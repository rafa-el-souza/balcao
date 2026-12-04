// Whether this browser opened a session lately (design FR-18, threat model
// SR-39). The page keeps the time the last session opened; within the
// cookie's life, seven days unseen and renewed at each session
// (app/models/web_session.rb), the page asks for its session without
// Cloudflare's check first, since its cookie most likely comes back with it,
// and runs the check only when the server answers that it needs one. A time
// and nothing else: the cookie's token stays HttpOnly, and the server knows
// nothing of the mark. A browser that keeps nothing (storage refused, a
// private window closed) runs the check, as a first visit does.
export const SESSION_MARK = "balcao.session";
export const SESSION_LIFE_MS = 7 * 24 * 60 * 60 * 1000;

export function hasRecentSession(now = Date.now()): boolean {
  const value = read();
  if (value === null || !/^\d{1,15}$/.test(value)) return false;
  const age = now - Number(value);
  return age >= 0 && age < SESSION_LIFE_MS;
}

export function markSession(now = Date.now()): void {
  try {
    localStorage.setItem(SESSION_MARK, String(now));
  } catch {
    // Storage refused: the next page load runs the check.
  }
}

export function forgetSession(): void {
  try {
    localStorage.removeItem(SESSION_MARK);
  } catch {
    // Storage refused: there is no mark to forget.
  }
}

function read(): string | null {
  try {
    return localStorage.getItem(SESSION_MARK);
  } catch {
    return null;
  }
}
