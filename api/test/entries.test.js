import assert from "node:assert/strict";
import { test } from "node:test";
import { Invalid, toLogEntry } from "../entries.js";
import { logQuery, readLog } from "../log.js";

test("a log entry keeps what was heard, and the same one gets the same id", () => {
  const now = new Date("2026-01-02T00:00:00Z");
  const sent = { node: "companion", kind: "direct_message", from: "Field mobile", ts: "2026-01-01T23:59:59.500Z", data: { text: "hi", SNR: 11.5 } };
  const entry = toLogEntry(sent, now);
  assert.deepEqual(entry.data, sent.data);
  assert.equal(entry.from, "Field mobile");
  assert.equal(entry.ts.getTime(), Date.parse(sent.ts));
  assert.equal(toLogEntry(sent, new Date(now.getTime() + 5000))._id, entry._id);
  assert.throws(() => toLogEntry({ ...sent, data: "x" }, now), Invalid);
  assert.throws(() => toLogEntry({ ...sent, ts: undefined }, now), Invalid);
});

test("log searches become safe filters", () => {
  const ask = (text) => logQuery(new URLSearchParams(text));
  assert.deepEqual(ask(""), { filter: {}, limit: 25, page: 1 });
  assert.equal(ask("limit=99999").limit, 500);
  assert.equal(ask("limit=-1").limit, 25);
  const { filter } = ask("q=a.b+hill&show=messages&page=3");
  assert.equal(ask("page=3").page, 3);
  assert.equal(filter.$and.length, 3);
  assert.equal(filter.$and[1].$or[0].summary.$regex, "a\\.b");
  assert.deepEqual(ask("show=constructor&page=x").filter, {});
});

test("asking for one entry gives the page that holds it", async () => {
  const ts = new Date("2027-01-02T00:00:00Z");
  const seen = [];
  const collection = {
    countDocuments: async (filter) => (seen.push(filter), filter.$and ? 30 : 100),
    findOne: async ({ _id }) => (_id === "abc" ? { _id, ts } : null),
    find: () => ({ sort: () => ({ skip: (n) => ({ limit: () => ({ toArray: async () => [{ _id: `skipped ${n}`, ts }] }) }) }) }),
  };
  const found = await readLog(collection, new URLSearchParams("entry=abc&limit=25"));
  assert.deepEqual([found.page, found.entries[0].id], [2, "skipped 25"]);
  assert.deepEqual(seen[1].$and[1], { $or: [{ ts: { $gt: ts } }, { ts, _id: { $lt: "abc" } }] });
  assert.equal((await readLog(collection, new URLSearchParams("entry=gone&page=3"))).page, 3);
});
