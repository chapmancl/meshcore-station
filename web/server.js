// Serves the page and passes its requests on to the API. No database access. The only thing it
// writes is what a radio should do. Whoever can open the page can read and send; only repeaters can have a password.
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createLock, MIN_PASSWORD } from "./lock.js";

const root = dirname(fileURLToPath(import.meta.url));

const FILES = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/dom.js": ["dom.js", "text/javascript; charset=utf-8"],
  "/log.js": ["log.js", "text/javascript; charset=utf-8"],
  "/messages.js": ["messages.js", "text/javascript; charset=utf-8"],
  "/view.js": ["view.js", "text/javascript; charset=utf-8"],
  "/radio.js": ["radio.js", "text/javascript; charset=utf-8"],
  "/contacts.js": ["contacts.js", "text/javascript; charset=utf-8"],
  "/settings.js": ["settings.js", "text/javascript; charset=utf-8"],
  "/repeaters.js": ["repeaters.js", "text/javascript; charset=utf-8"],
  "/icon.svg": ["icon.svg", "image/svg+xml"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
};

const HEADERS = {
  "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'; base-uri 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

const MAX_BODY = 4096;
// What the page may ask of a radio, and which fields go along.
const POSTS = {
  "/api/v1/radio/messages": ["to", "text"],
  "/api/v1/radio/adverts": ["flood"],
  "/api/v1/radio/path": ["to"],
  "/api/v1/radio/channels": ["action", "name", "key", "slot"],
  "/api/v1/radio/contacts": ["link", "public_key", "name", "kind"],
  "/api/v1/radio/settings": ["name", "position", "share_position", "tx_power", "auto_add", "params", "restart"],
  "/api/v1/radio/repeaters": ["repeater", "action", "password", "settings", "command"],
};

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) if ((size += chunk.length) <= MAX_BODY) chunks.push(chunk);
  if (size > MAX_BODY) return null;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return null;
  }
}

export function createApp({ apiUrl, radioKey, repeaterPassword }) {
  const lock = createLock(repeaterPassword);
  const api = apiUrl.replace(/\/+$/, "");

  function send(res, status, type, body) {
    res.writeHead(status, { ...HEADERS, "Content-Type": type });
    res.end(res.req.method === "HEAD" ? undefined : body);
  }
  const json = (res, status, value) => send(res, status, "application/json", JSON.stringify(value));

  async function radio(req, res, url) {
    if (!radioKey) return json(res, 503, { error: "Messages are not set up on this server." });
    // Another web page cannot send this type, or read the answer, without the browser asking us first.
    if (req.method === "POST" && !/^application\/json\b/.test(req.headers["content-type"] ?? "")) return json(res, 415, { error: "send JSON" });
    const headers = { "X-API-Key": radioKey, "Content-Type": "application/json" };
    const options = { headers, signal: AbortSignal.timeout(20000) };
    if (req.method === "POST") {
      const fields = POSTS[url.pathname];
      if (!fields) return json(res, 404, { error: "not found" });
      const body = await readJson(req);
      if (!body) return json(res, 400, { error: "that message cannot be read" });
      Object.assign(options, { method: "POST", body: JSON.stringify({ ...Object.fromEntries(["radio", ...fields].map((name) => [name, body[name]])), via: "web" }) });
    }
    const answer = await fetch(api + url.pathname + url.search, options);
    if (answer.status === 401) return json(res, 502, { error: "The server's radio key is wrong." });
    return send(res, answer.status, "application/json", await answer.text());
  }

  /** The password in front of the repeaters: GET .../lock, POST .../unlock and .../close. */
  async function repeaters(req, res, url) {
    if (req.method === "GET" && url.pathname.endsWith("/lock")) return json(res, 200, { on: lock.on && !!radioKey, needed: lock.needed, open: !!radioKey && lock.isOpen(req) });
    if (req.method !== "POST") return json(res, 405, { error: "use POST" });
    if (!/^application\/json\b/.test(req.headers["content-type"] ?? "")) return json(res, 415, { error: "send JSON" });
    const { status = 200, error, cookie } = url.pathname.endsWith("/unlock") ? lock.unlock((await readJson(req))?.password) : lock.close(req);
    if (cookie) res.setHeader("Set-Cookie", cookie);
    return json(res, status, error ? { error } : { ok: true });
  }

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      if (["/api/v1/repeaters/lock", "/api/v1/repeaters/unlock", "/api/v1/repeaters/close"].includes(url.pathname)) return await repeaters(req, res, url);
      if (url.pathname === "/api/v1/radio/repeaters" && !lock.isOpen(req, req.method === "POST")) return json(res, 403, { error: "Enter the password for repeaters first." });
      if ((url.pathname === "/api/v1/radio" || Object.hasOwn(POSTS, url.pathname)) && ["GET", "POST"].includes(req.method)) {
        return await radio(req, res, url);
      }
      if (req.method !== "GET" && req.method !== "HEAD") return json(res, 405, { error: "read-only" });
      if (url.pathname === "/api/v1/log") {
        const answer = await fetch(api + url.pathname + url.search, { signal: AbortSignal.timeout(20000) });
        return send(res, answer.status, "application/json", await answer.text());
      }
      if (Object.hasOwn(FILES, url.pathname)) {
        const [name, type] = FILES[url.pathname];
        return send(res, 200, type, await readFile(join(root, "public", name)));
      }
      return json(res, 404, { error: "not found" });
    } catch (error) {
      console.error(new Date().toISOString(), req.url, error.message);
      return json(res, 502, { error: "could not reach the API" });
    }
  });
}

async function main() {
  const apiUrl = process.env.API_URL ?? "http://localhost:8081";
  const host = process.env.WEB_HOST ?? "127.0.0.1";
  const port = Number(process.env.WEB_PORT ?? 8080);
  const server = createApp({
    apiUrl, radioKey: process.env.RADIO_KEY, repeaterPassword: process.env.REPEATER_PASSWORD,
  }).listen(port, host, () => {
    console.log(`listening on http://${host}:${port}, reading ${apiUrl}`);
  });
  const { REPEATER_PASSWORD: password } = process.env;
  if (password && password.length < MIN_PASSWORD) console.error(`repeaters stay switched off: REPEATER_PASSWORD needs ${MIN_PASSWORD} characters or more`);
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      server.close();
      server.closeAllConnections();
      process.exit(0);
    });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
