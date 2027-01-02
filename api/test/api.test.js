// Against a real MongoDB, in collections with random names that are dropped afterwards. Skipped unless named:
//   MONGO_TEST_URI=mongodb://... node --test
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { MongoClient } from "mongodb";
import { createApp } from "../server.js";

const uri = process.env.MONGO_TEST_URI;
const radioKey = "test-key-0123456789abcdef";

describe("the log in MongoDB", { skip: !uri && "set MONGO_TEST_URI" }, () => {
  let client, db, server, base;
  // Dropping collections needs only readWrite, unlike dropping the database.
  const mark = `test_${randomBytes(6).toString("hex")}_`; // never the names real data is stored under
  const collection = (name) => db.collection(mark + name);

  before(async () => {
    client = new MongoClient(uri);
    db = client.db(process.env.MONGO_TEST_DB); // left out: the one named in the address
    server = createApp({ radioLog: collection("radio_log"), rejected: collection("rejected"), radio: {}, radioKey, ping: () => db.command({ ping: 1 }) }).listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    server?.close();
    server?.closeAllConnections();
    if (db) await Promise.all(["radio_log", "rejected"].map((name) => collection(name).drop().catch(() => {})));
    await client?.close();
  });

  const post = async (path, body, headers = { "X-API-Key": radioKey }) => {
    const answer = await fetch(base + path, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
    return [answer.status, await answer.json()];
  };
  const get = async (path) => {
    const answer = await fetch(base + path);
    return [answer.status, await answer.json()];
  };
  const entry = { node: "van", kind: "channel_message", ts: new Date().toISOString(), summary: "Public: hello hill", data: { channel: "Public", text: "hello hill" } };

  test("writing needs the key", async () => {
    for (const path of ["/api/v1/log", "/api/v1/rejected"]) assert.equal((await post(path, entry, {}))[0], 401);
    assert.equal(await collection("radio_log").countDocuments(), 0);
  });

  test("an entry is stored once and found again", async () => {
    assert.equal((await post("/api/v1/log", entry))[0], 201);
    assert.deepEqual(await post("/api/v1/log", entry), [200, { stored: false, duplicate: true }]);
    const [status, found] = await get("/api/v1/log?q=hill&show=messages");
    assert.deepEqual([status, found.total, found.entries[0].summary], [200, 1, entry.summary]);
    assert.equal((await get("/api/v1/log?q=valley"))[1].total, 0);
    const older = { ...entry, ts: new Date(Date.now() - 60000).toISOString(), summary: "Public: earlier" };
    assert.equal((await post("/api/v1/log", older))[0], 201);
    const id = (await get("/api/v1/log?q=earlier"))[1].entries[0].id;
    const [, page] = await get(`/api/v1/log?limit=1&entry=${id}`);
    assert.deepEqual([page.page, page.entries[0].id], [2, id]);
  });

  test("refused and unusable messages are recorded, and readings do not belong here", async () => {
    assert.equal((await post("/api/v1/log", "not json"))[0], 400);
    assert.equal((await post("/api/v1/rejected", { topic: "meshcore/x/heard", reason: "not JSON", payload: "?" }))[0], 201);
    assert.equal(await collection("rejected").countDocuments(), 2);
    assert.equal((await post("/api/v1/readings", { sensor: "a", type: "b", t: 1 }))[0], 404);
    assert.equal((await get("/api/v1/sensors"))[0], 404);
    assert.equal((await get("/healthz"))[0], 200);
  });
});
