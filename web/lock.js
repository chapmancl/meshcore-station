// The optional password in front of the repeaters. Without one they are open to whoever can reach the page,
// like everything else on it.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

const OPEN_MS = 60 * 60 * 1000; // since the last thing asked of a repeater
const TRIES = 5;
const PAUSE_MS = 60 * 1000;
export const MIN_PASSWORD = 8;
const COOKIE = "repeaters";

const digest = (text) => createHash("sha256").update(text).digest();

export function createLock(password, now = Date.now) {
  const needed = !!password;
  const on = !needed || password.length >= MIN_PASSWORD; // one that is too short lets nobody in
  const wanted = needed && on ? digest(password) : null;
  const open = new Map(); // token: until
  let wrong = []; // when a wrong password was tried

  const tokenOf = (req) => (req.headers.cookie ?? "").split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  const cookie = (token, age) => `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${age}`;
  return {
    on,
    needed,
    /** Is this browser let in? With use, the time starts again. */
    isOpen(req, use = false) {
      if (!needed) return true;
      const token = tokenOf(req);
      for (const [t, until] of open) if (until <= now()) open.delete(t);
      if (!on || !token || !open.has(token)) return false;
      if (use) open.set(token, now() + OPEN_MS);
      return true;
    },
    /** {status, error} or {cookie} */
    unlock(given) {
      if (!on) return { status: 403, error: "Repeaters are switched off on this server." };
      if (!needed) return {};
      wrong = wrong.filter((t) => t > now() - PAUSE_MS);
      if (wrong.length >= TRIES) return { status: 429, error: "Too many wrong passwords. Try again in a minute." };
      if (typeof given !== "string" || !timingSafeEqual(digest(given), wanted)) {
        wrong.push(now());
        return { status: 403, error: "That is not the password." };
      }
      const token = randomBytes(32).toString("hex");
      open.set(token, now() + OPEN_MS);
      return { cookie: cookie(token, 24 * 3600) };
    },
    close(req) {
      open.delete(tokenOf(req));
      return { cookie: cookie("", 0) };
    },
  };
}
