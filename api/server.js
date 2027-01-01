// The one way in and out of MongoDB for what radios hear, send and report.
//
//   POST /api/v1/log                           store a packet or message heard by a radio (radio key)
//   POST /api/v1/rejected                      record an unusable message (radio key)
//   GET  /api/v1/log                           what the radio heard: ?q=&show=messages|adverts|other&page=&limit=
//   GET  /healthz
// Everything below needs the radio key:
//   GET  /api/v1/radio                         the radios, and one's conversations: ?radio=
//   GET  /api/v1/radio/messages                ?radio=&with=channel:Public&before=&limit=
//   POST /api/v1/radio/messages                queue a message: {radio, to, text}
//   POST /api/v1/radio/channels                {radio, action: join, name, key} or {radio, action: leave, name, slot}
//   POST /api/v1/radio/settings                {radio, name, position, ...}, see toSettings in radio.js, or {radio, restart: true}
//   GET  /api/v1/radio/repeaters               the repeaters a radio knows, logins, and lately given answers: ?radio=
//   POST /api/v1/radio/repeaters               {radio, repeater, action, ...}, see toRequest in repeaters.js
//   POST /api/v1/radio/path                    forget the saved route to a contact: {radio, to: contact:<12 hex>}
//   POST /api/v1/radio/adverts                 announce the radio: {radio, flood: true or false}
//   POST /api/v1/radio/next, /result, /state   used by ingest, for the bridge
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { MongoClient } from "mongodb";
import { readLog } from "./log.js";
import { createRadio, Refused } from "./radio.js";
import { Invalid, toLogEntry } from "./entries.js";

const MAX_BYTES = 128 * 1024;
const REJECTED_KEEP_SECONDS = 30 * 24 * 3600;
const MIN_KEY = 16;

class TooLarge extends Error {}

const digest = (text) => createHash("sha256").update(text).digest();

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    // Keep reading, without storing, so the sender still receives the answer.
    if (size <= MAX_BYTES) chunks.push(chunk);
  }
  if (size > MAX_BYTES) throw new TooLarge();
  return Buffer.concat(chunks).toString("utf8");
}

export function createApp({ radioLog, rejected, ping, radio, radioKey }) {
  if (!radioKey || radioKey.length < MIN_KEY) throw new Error(`RADIO_KEY must be at least ${MIN_KEY} characters`);
  const expected = digest(radioKey);
  let indexed = false;

  const authorized = (req) => {
    const given = req.headers["x-api-key"] ?? req.headers.authorization?.replace(/^Bearer /i, "");
    return typeof given === "string" && timingSafeEqual(digest(given), expected);
  };

  async function ensureIndexes() {
    if (indexed) return;
    await radioLog.createIndex({ ts: -1 });
    await rejected.createIndex({ received_at: 1 }, { expireAfterSeconds: REJECTED_KEEP_SECONDS });
    indexed = true;
  }

  const reject = (reason, payload) =>
    rejected.insertOne({ received_at: new Date(), reason: String(reason).slice(0, 500), ...payload });

  async function postLog(req) {
    const text = await readBody(req);
    let doc;
    try {
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        throw new Invalid("body is not JSON");
      }
      doc = toLogEntry(body);
    } catch (error) {
      if (!(error instanceof Invalid)) throw error;
      await ensureIndexes();
      await reject(error.message, { payload: text.slice(0, 4096) });
      return [400, { error: error.message }];
    }
    await ensureIndexes();
    try {
      const result = await radioLog.insertOne(doc);
      return [201, { stored: true, id: String(result.insertedId) }];
    } catch (error) {
      if (error.code === 11000) return [200, { stored: false, duplicate: true }];
      throw error;
    }
  }

  async function postRejected(req) {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch (error) {
      if (error instanceof TooLarge) throw error;
      return [400, { error: "body is not JSON" }];
    }
    await ensureIndexes();
    const text = (v) => String(v ?? "").slice(0, 4096);
    await reject(text(body?.reason), { topic: text(body?.topic), payload: text(body?.payload) });
    return [201, { stored: true }];
  }

  async function get(url) {
    if (url.pathname === "/healthz") {
      await ping();
      return [200, { ok: true }];
    }
    if (url.pathname === "/api/v1/log") return [200, await readLog(radioLog, url.searchParams)];
    return [404, { error: "not found" }];
  }

  async function radioRoute(req, url) {
    if (!authorized(req)) return [401, { error: "missing or wrong radio key" }];
    const path = url.pathname.slice("/api/v1/radio".length);
    try {
      if (req.method === "GET" && path === "") return [200, await radio.overview(url.searchParams)];
      if (req.method === "GET" && path === "/repeaters") return [200, await radio.repeaters(url.searchParams)];
      if (req.method === "GET" && path === "/contacts") return [200, await radio.heardContacts(url.searchParams)];
      if (req.method === "GET" && path === "/messages") return [200, await radio.messages(url.searchParams)];
      const post = { "/messages": radio.send, "/adverts": radio.advert, "/channels": radio.channel, "/contacts": radio.addContact, "/settings": radio.settings, "/repeaters": radio.askRepeater, "/path": radio.resetPath, "/next": radio.next, "/result": radio.result, "/state": radio.report }[path];
      if (req.method !== "POST" || !post) return [404, { error: "not found" }];
      const text = await readBody(req);
      if (path === "/next") return [200, await radio.next()];
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        throw new Invalid("body is not JSON");
      }
      return [["/messages", "/adverts", "/channels", "/contacts", "/settings", "/repeaters", "/path"].includes(path) ? 202 : 200, await post(body)];
    } catch (error) {
      if (error instanceof Invalid) return [400, { error: error.message }];
      if (error instanceof Refused) return [error.status, { error: error.message }];
      throw error;
    }
  }

  async function route(req) {
    const url = new URL(req.url, "http://localhost");
    if (/^\/api\/v1\/radio(\/|$)/.test(url.pathname)) return radioRoute(req, url);
    if (req.method === "GET") return get(url);
    const post = { "/api/v1/log": postLog, "/api/v1/rejected": postRejected }[url.pathname];
    if (req.method !== "POST" || !post) return [404, { error: "not found" }];
    if (!authorized(req)) return [401, { error: "missing or wrong radio key" }];
    return post(req);
  }

  return createServer(async (req, res) => {
    let status, body;
    try {
      [status, body] = await route(req);
    } catch (error) {
      if (error instanceof TooLarge) {
        [status, body] = [413, { error: `body is larger than ${MAX_BYTES} bytes` }];
      } else {
        // The message can hold the database address, so it goes to the log only.
        console.error(new Date().toISOString(), req.method, req.url, error.message);
        [status, body] = [503, { error: "database unavailable" }];
      }
    }
    req.resume(); // discard a body that was not read, such as after a 401
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(JSON.stringify(body));
  });
}

// After a first connection that failed, the driver does not try again by itself. Later interruptions it repairs.
async function connect(client) {
  for (;;) {
    try {
      return await client.connect();
    } catch (error) {
      console.error(`${new Date().toISOString()} cannot reach the database, trying again: ${error.message}`);
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
}

async function main() {
  const { MONGO_URI: uri } = process.env;
  if (!uri) throw new Error("set MONGO_URI");
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000, appName: "meshcore-station" });
  const db = client.db(process.env.MONGO_DB ?? "meshcore");
  const radioLog = db.collection(process.env.MONGO_LOG_COLLECTION ?? "radio_log");
  const server = createApp({
    radioLog,
    radio: createRadio({
      radioLog, outbox: db.collection("radio_outbox"), state: db.collection("radio_state"),
      perMinute: Number(process.env.RADIO_PER_MINUTE || 6), perHour: Number(process.env.RADIO_PER_HOUR || 60),
    }),
    radioKey: process.env.RADIO_KEY,
    rejected: db.collection(process.env.MONGO_REJECTED_COLLECTION ?? "rejected"),
    ping: () => db.command({ ping: 1 }),
  });
  const host = process.env.API_HOST ?? "127.0.0.1";
  const port = Number(process.env.API_PORT ?? 8081);
  server.listen(port, host, () => console.log(`listening on http://${host}:${port}`));
  connect(client);
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      server.close();
      server.closeAllConnections();
      client.close().finally(() => process.exit(0));
    });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
