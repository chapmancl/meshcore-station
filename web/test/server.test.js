// The page's server in front of a stand-in API: messages pass through, with the key kept here.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { createApp } from "../server.js";

let api, web, base, asked = [];
const listen = async (server) => {
  server.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  return `http://127.0.0.1:${server.address().port}`;
};

before(async () => {
  api = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    asked.push([req.method, req.url, req.headers["x-api-key"], body]);
    res.writeHead(req.method === "POST" ? 202 : 200).end("{}");
  });
  web = createApp({ apiUrl: await listen(api), radioKey: "radio-key", repeaterPassword: "open sesame" });
  base = await listen(web);
});
after(() => { for (const s of [api, web]) { s.close(); s.closeAllConnections(); } });

const post = (path, body, headers = {}) => fetch(base + path, { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json", ...headers } });

test("repeaters can have a password", async () => {
  const { createLock } = await import("../lock.js");
  const path = "/api/v1/radio/repeaters";
  const count = asked.length;
  assert.deepEqual(await (await fetch(`${base}/api/v1/repeaters/lock`)).json(), { on: true, needed: true, open: false });
  assert.equal((await fetch(base + path)).status, 403);
  assert.equal((await post(path, { repeater: "cc", action: "status" })).status, 403);
  assert.equal((await post(path, { action: "status" }, { cookie: "repeaters=undefined" })).status, 403);
  assert.equal((await post("/api/v1/repeaters/unlock", { password: "nope" })).status, 403);
  assert.equal((await post("/api/v1/repeaters/unlock", { password: "open sesame" }, { "Content-Type": "text/plain" })).status, 415);
  assert.equal(asked.length, count);
  const answer = await post("/api/v1/repeaters/unlock", { password: "open sesame" });
  const given = answer.headers.get("set-cookie");
  assert.match(given, /HttpOnly; SameSite=Strict/);
  const cookie = given.split(";")[0];
  assert.equal((await fetch(base + path, { headers: { cookie } })).status, 200);
  assert.equal((await post(path, { radio: "van", repeater: "cc", action: "login", password: "p", by: "x" }, { cookie })).status, 202);
  assert.deepEqual(asked.at(-1), ["POST", path, "radio-key", '{"radio":"van","repeater":"cc","action":"login","password":"p","via":"web"}']);
  await post("/api/v1/repeaters/close", {}, { cookie });
  assert.equal((await fetch(base + path, { headers: { cookie } })).status, 403);

  let now = 0;
  const lock = createLock("open sesame", () => now);
  const req = { headers: { cookie: lock.unlock("open sesame").cookie } };
  now = 59 * 60000;
  assert.ok(lock.isOpen(req, true));
  now += 59 * 60000;
  assert.ok(lock.isOpen(req)); // looking does not keep it open
  now += 60000;
  assert.ok(!lock.isOpen(req));
  for (let i = 0; i < 5; i++) assert.equal(lock.unlock("x").status, 403);
  assert.equal(lock.unlock("open sesame").status, 429);
  now += 61000;
  assert.ok(lock.unlock("open sesame").cookie);
  assert.equal(createLock("short").unlock("short").status, 403);
  assert.ok(!createLock("short").isOpen(req));
  for (const none of [undefined, ""]) assert.ok(createLock(none).isOpen({ headers: {} }));
});

test("messages pass through, and the key stays on the server", async () => {
  assert.equal((await fetch(`${base}/api/v1/radio`)).status, 200);
  assert.equal((await post("/api/v1/radio/messages", { radio: "van", to: "channel:Public", text: "hi", via: "api", by: "liar" })).status, 202);
  assert.deepEqual(asked.at(-1), ["POST", "/api/v1/radio/messages", "radio-key", '{"radio":"van","to":"channel:Public","text":"hi","via":"web"}']);
  assert.equal((await post("/api/v1/radio/adverts", { radio: "van", flood: true, to: "x" })).status, 202);
  assert.deepEqual(asked.at(-1), ["POST", "/api/v1/radio/adverts", "radio-key", '{"radio":"van","flood":true,"via":"web"}']);
  assert.equal((await post("/api/v1/radio/channels", { radio: "van", action: "leave", name: "Lake", slot: 2, by: "x" })).status, 202);
  assert.deepEqual(asked.at(-1), ["POST", "/api/v1/radio/channels", "radio-key", '{"radio":"van","action":"leave","name":"Lake","slot":2,"via":"web"}']);
  assert.equal((await post("/api/v1/radio/settings", { radio: "van", position: null, tx_power: 5, to: "x" })).status, 202);
  assert.deepEqual(asked.at(-1), ["POST", "/api/v1/radio/settings", "radio-key", '{"radio":"van","position":null,"tx_power":5,"via":"web"}']);
  for (const file of ["radio.js", "contacts.js", "settings.js", "repeaters.js"]) assert.equal((await fetch(`${base}/${file}`)).status, 200);
  const count = asked.length;
  // What another web site could make a browser send without asking first:
  assert.equal((await post("/api/v1/radio/messages", {}, { "Content-Type": "text/plain" })).status, 415);
  for (const path of ["/api/v1/radio/next", "/api/v1/radio/state", "/api/v1/readings", "/login"]) assert.ok((await post(path, {})).status >= 404);
  assert.equal(asked.length, count);
});
